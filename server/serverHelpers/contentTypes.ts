import { streamAsJSON, stringify, parse } from './JSONStream.ts';
import { CHECKS_BUDGET } from '../../utility/eventLoopBudget.ts';
import { pack, unpack, Packr, Unpackr } from 'msgpackr';
import { decode, Encoder } from 'cbor-x';
import { createBrotliCompress, brotliCompress, constants } from 'node:zlib';
import { ClientError, ReadSnapshotExpiredError, SubscriptionOverflowError } from '../../utility/errors/hdbError.ts';
import { IterableEventQueue } from '../../resources/IterableEventQueue.ts';
import { METRIC } from '../../resources/analytics/metadata.ts';
import stream, { Readable, Transform } from 'node:stream';
import { server } from '../Server.ts';
import { _assignPackageExport } from '../../globals.js';
import * as envMgr from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import * as YAML from 'yaml';
import { logger } from '../../utility/logging/logger.ts';
import {
	errorToString as harperErrorToString,
	errorForLog as harperErrorForLog,
} from '../../utility/logging/harper_logger.ts';
import { Blob, unpackWithRequestBlobs } from '../../resources/blob.ts';
// TODO: Only load this if fastify is loaded
import fp from 'fastify-plugin';
import { parseMultipartRequest, releaseUnreadUpload } from './multipartParser.ts';
import { deserializeMultipartForm, deserializeMultipartStream } from './multipartForm.ts';
import { onStartup } from '../../utility/lifecycle.ts';
import { EVENT_STREAM_CURSOR, tableEventSerializer, voidsEventId, type EventStreamCursor } from './eventStreamIds.ts';
let JSONStringify: typeof JSON.stringify = stringify;
let JSONParse: typeof JSON.parse = parse;
let COMPRESSION_THRESHOLD: number | undefined;
const streamStartup = Symbol('streamStartup');
const serializedStreamError = Symbol('serializedStreamError');
const RELATIONSHIPS_LISTED = Symbol.for('harper.relationshipsListed');

// `wildcard`: expanded from `*`, so a row holding fewer keys than the schema still gets every declared column
export type ColumnsList = string[] & { scalar?: true; asArray?: true; wildcard?: true };

export function isScalarSelect(select: any): boolean {
	return (typeof select === 'string' && select !== '*') || (!Array.isArray(select) && select?.name !== undefined);
}

export function isTupleSelect(select: any): boolean {
	return Array.isArray(select) && Boolean((select as any).asArray);
}

type AppliedSelect = { select: any; rows: boolean };
// Keyed by the projected value. A primitive needs no entry: its one column is the target's select.
const appliedSelects = new WeakMap<object, AppliedSelect>();
const CSV_TYPE = /text\/csv/i;

export function recordAppliedSelect<T>(context: any, select: any, rows: boolean, value: T): T | Promise<T> {
	// a keyed projection sets every selected key, so its rows name their own columns
	if (!(isScalarSelect(select) || isTupleSelect(select))) return value;
	// the same negotiation input findBestSerializer reads; anything else never reaches the CSV serializer
	const accept = context?.requestedContentType ?? (context?.headers?.asObject || context?.headers)?.accept;
	if (typeof accept !== 'string' || !CSV_TYPE.test(accept)) return value;
	if (typeof (value as any)?.then === 'function')
		return (value as any).then((settled: T) => recordAppliedSelect(context, select, rows, settled));
	if (value && typeof value === 'object') appliedSelects.set(value, { select, rows });
	return value;
}

function appliedSelectFor(data: any, target: any): AppliedSelect | undefined {
	const applied = data && typeof data === 'object' ? appliedSelects.get(data) : undefined;
	return applied && sameColumns(applied.select, target?.select) ? applied : undefined;
}

function sameColumns(select: any, other: any): boolean {
	if (select === other) return true;
	if (!Array.isArray(select) || !Array.isArray(other))
		return !Array.isArray(select) && !Array.isArray(other) && columnName(select) === columnName(other);
	if (select.length !== other.length || isTupleSelect(select) !== isTupleSelect(other)) return false;
	return select.every((column, index) => columnName(column) === columnName(other[index]));
}

function columnName(column: any) {
	return column?.name ?? column;
}

export function buildSelectColumns(currentSelect: any, attributes?: any[]): ColumnsList | undefined {
	if (currentSelect) {
		const columns: ColumnsList = [];
		const asArray = isTupleSelect(currentSelect);
		for (const column of Array.isArray(currentSelect) ? currentSelect : [currentSelect]) {
			if (column === '*' && !asArray) {
				if (!attributes?.length) return undefined;
				for (const attribute of attributes)
					if (!(currentSelect[RELATIONSHIPS_LISTED] && attribute.relationship)) columns.push(attribute.name);
				columns.wildcard = true;
			} else columns.push((column as any).name || column);
		}
		if (columns.wildcard) {
			const unique = [...new Set(columns)];
			columns.length = 0;
			columns.push(...unique);
		}
		if (isScalarSelect(currentSelect)) columns.scalar = true;
		else if (asArray) columns.asArray = true;
		return columns;
	}
	return (attributes || [])
		.filter((attribute) => !attribute.computed && !attribute.relationship)
		.map((attribute) => attribute.name);
}

type StreamStartup = {
	result: Promise<{ failed?: true; error?: unknown }>;
	abort: () => void;
	start: () => void;
	cancel?: () => void;
};

function streamErrorRecord(error: any) {
	let name = 'Error';
	let message;
	try {
		const code = error?.code;
		if (typeof code === 'string' || typeof code === 'number') name = String(code);
		else if (typeof error?.constructor?.name === 'string') name = error.constructor.name;
		else if (typeof error?.name === 'string') name = error.name;
	} catch {}
	try {
		if (typeof error?.message === 'string') message = error.message;
	} catch {}
	message ??= harperErrorToString(error);
	const record: { error: string; message: string; status?: number; replicationUnconfirmed?: true; retryable?: false } =
		{
			error: name,
			message,
		};
	try {
		const status = error?.statusCode ?? error?.status;
		if (typeof status === 'number') record.status = status;
	} catch {}
	try {
		if (error?.replicationUnconfirmed === true) {
			record.replicationUnconfirmed = true;
			record.retryable = false;
		} else if (error?.retryable === false) record.retryable = false;
	} catch {}
	return record;
}

const PUBLIC_ENCODE_OPTIONS = {
	useRecords: false,
	useToJSON: true,
};

type Deserialize = (data: Buffer) => unknown;

const mediaTypes = new Map<
	string,
	{
		serialize?: unknown;
		deserialize?: Deserialize;
		serializeStream?: unknown;
		compressible?: boolean;
		q?: number;
	}
>();

export const contentTypes = mediaTypes;
server.contentTypes = contentTypes as any;
_assignPackageExport('contentTypes', contentTypes);
// TODO: Make these monomorphic for faster access. And use a Map
mediaTypes.set('application/json', {
	serializeStream: streamAsJSON,
	serialize: JSONStringify,
	deserialize(data) {
		return JSONParse(data as any);
	},
	q: 0.8,
});
const cborEncoder = new Encoder(PUBLIC_ENCODE_OPTIONS);
mediaTypes.set('application/cbor', {
	serializeStream: cborStream,
	serialize: cborEncoder.encode,
	deserialize: cborEncoder.decode,
	q: 1,
});
mediaTypes.set('application/x-msgpack', {
	serializeStream: msgpackStream,
	serialize: pack,
	deserialize: unpack,
	q: 0.9,
});
const requestUnpackr = new Unpackr({ useRecords: false, structuredClone: false });
function unpackRequest(data: Buffer): unknown {
	return unpackWithRequestBlobs(requestUnpackr, data);
}
function csvColumns(data: any, target: any, resource: any) {
	if (typeof data?.getColumns === 'function') return { columns: data.getColumns() };
	const applied = appliedSelectFor(data, target);
	if (applied) {
		return { columns: buildSelectColumns(applied.select, resource?.attributes), singleRecord: !applied.rows };
	}
	return { fallbackColumns: target?.select ? buildSelectColumns(target.select, resource?.attributes) : undefined };
}

mediaTypes.set('text/csv', {
	serializeStream(data: any, response: Response, _request?: any, target?: any, resource?: any) {
		response.headers.set('Content-Disposition', 'attachment; filename="data.csv"');
		const { columns, fallbackColumns, singleRecord } = csvColumns(data, target, resource);
		if (singleRecord && data != null) return toCsvStream([data.toJSON ? data.toJSON() : data], columns);
		return toCsvStream(data, columns, fallbackColumns);
	},
	serialize(data: any, response: Response, _request?: any, target?: any, resource?: any) {
		response.headers.set('Content-Disposition', 'attachment; filename="data.csv"');
		const { columns, fallbackColumns, singleRecord } = csvColumns(data, target, resource);
		if (
			data != null &&
			(singleRecord ||
				(!columns && (typeof data !== 'object' || (!data[Symbol.iterator] && !data[Symbol.asyncIterator]))))
		) {
			data = [data.toJSON ? data.toJSON() : data];
		}
		return toCsvStream(data, columns, fallbackColumns);
	},
	q: 0.1,
});
mediaTypes.set('text/plain', {
	serialize(data: any) {
		return data.toString();
	},
	serializeStream(data: any) {
		return Readable.from(
			openOnFirstStep(() => (data.map ? data.map((d) => d.toString()) : data), Boolean(data[Symbol.asyncIterator]))
		);
	},
	deserialize(data: Buffer) {
		return data.toString();
	},
	q: 0.2,
});

mediaTypes.set('text/yaml', {
	serialize(data) {
		return YAML.stringify(data, { aliasDuplicateObjects: false });
	},

	q: 0.7,
});

const ndjsonHandler = {
	serializeStream(data: any, _response?: Response, request?: any) {
		if (data?.[Symbol.iterator] || data?.[Symbol.asyncIterator]) {
			const countsOverflow = countSubscriptionOverflow(data, 'ndjson');
			return errorFrameStream(
				data,
				(msg: any) => JSONStringify(msg) + '\n',
				(error) => {
					if (!countsOverflow && error instanceof SubscriptionOverflowError) recordSubscriptionOverflow('ndjson');
					return JSONStringify({ $harperStreamError: streamErrorRecord(error) }) + '\n';
				},
				request?.method === 'GET',
				carriesOverflow(data) ? isSubscriptionOverflow : undefined
			);
		}
		return JSONStringify(data) + '\n';
	},
	serialize(data: any) {
		return JSONStringify(data) + '\n';
	},
	deserialize(data: Buffer) {
		return data
			.toString()
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => JSONParse(line));
	},
	q: 0.7,
};
mediaTypes.set('application/x-ndjson', ndjsonHandler);
mediaTypes.set('application/ndjson', ndjsonHandler);

function serializeSSEData(data: any) {
	if (typeof data === 'object') return 'data: ' + JSONStringify(data) + '\n';
	return 'data: ' + String(data).replace(/\r\n|\r|\n/g, '\ndata: ') + '\n';
}

const SSE_LINE_BREAK = /[\r\n]/;
const SSE_LINE_BREAKS = /[\r\n]/g;
const SSE_RETRY = /^\d+$/;

// SSE has no escape for a field value: a CR or LF in one would start a new field or event
function serializeSSEFieldValue(value: any) {
	if (typeof value === 'number') return value;
	const text = '' + value;
	return SSE_LINE_BREAK.test(text) ? text.replace(SSE_LINE_BREAKS, '') : text;
}

const eventStreamHandler = {
	// Server-Sent Events (SSE)
	serializeStream: function (iterable, _response?: Response, request?: any) {
		const cursor: EventStreamCursor | undefined = request?.[EVENT_STREAM_CURSOR];
		const countsOverflow = countSubscriptionOverflow(iterable, 'sse');
		// create a readable stream that we use to stream out events from our subscription
		return errorFrameStream(
			iterable,
			cursor ? tableEventSerializer(iterable, cursor, this.serialize) : this.serialize,
			(error) => {
				if (!countsOverflow && error instanceof SubscriptionOverflowError) recordSubscriptionOverflow('sse');
				return this.serialize({
					event: 'harper-error',
					data: streamErrorRecord(error),
					// An empty id clears the client's Last-Event-ID: reconnecting with a position that was just
					// refused would replay to the same refusal on every retry. After a reload re-send the events
					// discarded with an overflow can include the checkpoint that moved the client's position past it.
					id:
						cursor &&
						(voidsEventId(error) ||
							(error instanceof SubscriptionOverflowError && iterable.unresumableThrough === Infinity))
							? ''
							: undefined,
				});
			},
			request?.method === 'GET',
			// a subscription delivers what it closes with as its last event
			cursor
				? (value) => value instanceof Error || (value !== undefined && Object.is(value, iterable.closedWith))
				: carriesOverflow(iterable)
					? isSubscriptionOverflow
					: undefined
		);
	},
	serialize: function (message) {
		if (message.acknowledge) message.acknowledge();
		if (typeof message === 'object' && 'value' in message && message.timestamp) {
			// native messages
			message = {
				data: message.value,
				event: message.type,
				id: message.timestamp,
			};
		}
		// A non-null top-level `data` or truthy `event` is an SSE envelope, even with sibling fields.
		// `id`/`retry` alone do not open it: `id` is too common a literal-payload field name (e.g. a
		// database record) to safely treat as an SSE-envelope signal.
		if (message.data != null || message.event) {
			let serialized = '';
			if (message.event) serialized += 'event: ' + serializeSSEFieldValue(message.event) + '\n';
			if (message.data != null) {
				serialized += serializeSSEData(message.data);
			}
			if (message.id != null) serialized += 'id: ' + serializeSSEFieldValue(message.id) + '\n';
			if (message.retry != null) {
				const retry = '' + message.retry;
				// clients ignore a retry that is not all ASCII digits, so omitting it also keeps out line breaks
				if (SSE_RETRY.test(retry)) serialized += 'retry: ' + retry + '\n';
			}
			return serialized + '\n';
		} else {
			return serializeSSEData(message) + '\n';
		}
	},
	compressible: false,
	q: 0.8,
};
mediaTypes.set('text/event-stream', eventStreamHandler);
const framesSubscriptionOverflow = new Set<object>([ndjsonHandler, eventStreamHandler]);
mediaTypes.set('application/x-www-form-urlencoded', {
	deserialize(data) {
		const stringData = Buffer.isBuffer(data) ? data.toString('utf8') : data;
		const object: Record<string, string | string[]> = {};
		for (const [key, value] of new URLSearchParams(stringData)) {
			if (Object.hasOwn(object, key)) {
				// in case there are multiple query params with the same name, convert them to an array
				const last = object[key];
				if (Array.isArray(last)) last.push(value);
				else object[key] = [last, value];
			} else object[key] = value;
		}
		return object;
	},
	serialize(data) {
		const usp = new URLSearchParams();
		for (const key in data) {
			const value = data[key];
			if (Array.isArray(value)) for (const item of value) usp.append(key, item);
			else usp.set(key, value);
		}
		return usp.toString();
	},
});
const genericHandler = {
	type: 'application/json',
	serializeStream: streamAsJSON,
	serialize: JSONStringify,
	deserialize: tryJSONParse,
	q: 0.5,
};
mediaTypes.set('*/*', genericHandler);
mediaTypes.set('', genericHandler);
// an application's own handler can fail for reasons of its own, so it answers 500 unless it sets a status
const builtInBodyDeserializers = new Map<Deserialize, Deserialize>();
for (const { deserialize } of mediaTypes.values()) {
	if (deserialize)
		builtInBodyDeserializers.set(deserialize, refusingWith400(deserialize === unpack ? unpackRequest : deserialize));
}
function refusingWith400(deserialize: Deserialize): Deserialize {
	return (data) => {
		try {
			return deserialize(data);
		} catch (error) {
			if (error?.statusCode ?? error?.status) throw error;
			const reusable = error instanceof Error && Object.isExtensible(error);
			throw new ClientError(reusable ? error : String(error?.message ?? error), 400);
		}
	};
}
function initializeSerialization() {
	const previousStringify = JSONStringify;
	const useBigInt = envMgr.get(CONFIG_PARAMS.SERIALIZATION_BIGINT) !== false;
	JSONStringify = useBigInt ? stringify : JSON.stringify;
	JSONParse = useBigInt ? parse : JSON.parse;
	for (const codec of mediaTypes.values()) {
		if (codec.serialize === previousStringify) codec.serialize = JSONStringify;
	}
	COMPRESSION_THRESHOLD = envMgr.get(CONFIG_PARAMS.HTTP_COMPRESSIONTHRESHOLD);
}
try {
	initializeSerialization();
} catch (error) {
	if (!(error instanceof ReferenceError)) throw error;
}
onStartup(initializeSerialization);
// try to JSON parse, but since we don't know for sure, this will return the body
// otherwise
function tryJSONParse(input) {
	try {
		if (input?.[0] === 123) return JSONParse(input);
		else return input;
	} catch {
		return input;
	}
}

// These versioned streams are valid only for analytics. Registering them as general serializers
// would let an ordinary REST response select OpenMetrics, and text/plain already means toString().
const metricsTypes = [
	{ type: 'application/openmetrics-text', version: '1.0.0', format: 'openmetrics' },
	{ type: 'text/plain', version: '0.0.4', format: 'prometheus' },
] as const;

export function metricsContentType(accept = '*/*') {
	let best: (typeof metricsTypes)[number];
	let quality = 0;
	let bestSpecificity = -1;
	const ranges = (accept.trim() || '*/*')
		.toLowerCase()
		.split(',')
		.map((range) => range.trim().split(/\s*;\s*/));
	for (const candidate of metricsTypes) {
		let specificity = -1;
		let q = 0;
		for (const [type, ...params] of ranges) {
			let rank =
				type === candidate.type ? 4 : type === candidate.type.split('/')[0] + '/*' ? 2 : type === '*/*' ? 0 : -1;
			if (rank < 0) continue;
			let weight = 1;
			let version;
			for (const param of params) {
				const [name, value] = param.split(/\s*=\s*/);
				if (name === 'version') version = value?.replace(/^"|"$/g, '');
				if (name === 'q') weight = Number(value);
			}
			if (version !== undefined) {
				if (version !== candidate.version) continue;
				rank++;
			}
			if (rank > specificity || (rank === specificity && weight > q)) {
				specificity = rank;
				q = weight;
			}
		}
		if (q > 0 && q <= 1 && (q > quality || (q === quality && specificity > bestSpecificity))) {
			best = candidate;
			quality = q;
			bestSpecificity = specificity;
		}
	}
	if (!best) throw new ClientError('Expected OpenMetrics 1.0.0 or Prometheus text 0.0.4', 406);
	return { format: best.format, contentType: best.type + '; version=' + best.version + '; charset=utf-8' };
}

export function registerContentHandlers(app) {
	app.register(registerFastifySerializers, {
		serializers: [
			{
				regex: /^application\/json$/,
				serializer: streamAsJSON,
			},
			{
				regex: /^application\/cbor$/,
				serializer: cborStream,
			},
			{
				regex: /^application\/(x-)?msgpack$/,
				serializer: msgpackStream,
			},
			{
				regex: /^text\/csv$/,
				serializer: function (data) {
					this.header('Content-Disposition', 'attachment; filename="data.csv"');
					return toCsvStream(data);
				},
			},
		],
	});
	app.addContentTypeParser('application/x-msgpack', { parseAs: 'buffer' }, (req, body, done) => {
		try {
			done(null, unpackRequest(body));
		} catch (error) {
			error.statusCode = 400;
			done(error);
		}
	});

	app.addContentTypeParser('application/cbor', { parseAs: 'buffer' }, (req, body, done) => {
		try {
			done(null, decode(body));
		} catch (error) {
			error.statusCode = 400;
			done(error);
		}
	});

	// multipart/form-data is streamed: we hand the operation handler a Readable for the file
	// part rather than buffering the body, so deploy_component payloads can exceed the 2 GB
	// Node Buffer cap. See multipartParser.ts for the part ordering contract.
	app.addContentTypeParser(/^multipart\/form-data/, (req, payload, done) => {
		parseMultipartRequest(req, payload, done);
	});
	app.addHook('onResponse', releaseUnreadUpload);
}

function recoversRowErrors(contentType: string): boolean {
	return (
		contentType !== 'application/x-ndjson' &&
		contentType !== 'application/ndjson' &&
		contentType !== 'text/event-stream'
	);
}

/** A row's own failure becomes a row value; a lost read snapshot ends the whole read, so it must fail the stream. */
function recoverRowError(error: any) {
	if (error instanceof ReadSnapshotExpiredError) throw error;
	return { error: error?.name ?? 'Error', message: error?.message ?? String(error), ...error?.partialObject };
}

const registerFastifySerializers = fp(
	function (fastify, opts, done) {
		fastify.addHook('preSerialization', async (request, reply) => {
			const contentType = reply.raw.getHeader('content-type');
			if (contentType) return;
			let { serializer, type } = findBestSerializer(request.raw);
			// An error that no route chose to stream is an ordinary response: written as an unnamed event,
			// an SSE client reads it as a stream that ended without a result.
			if (
				type === 'text/event-stream' &&
				reply.statusCode >= 400 &&
				!String(reply.getHeader('content-type') ?? '')
					.toLowerCase()
					.startsWith('text/event-stream')
			) {
				serializer = mediaTypes.get('application/json');
				type = 'application/json';
			}
			reply.type(type);
			reply.serializer(function (data: any) {
				let serialize: (data: any, context: any) => any;
				if (
					typeof data === 'object' &&
					data &&
					(data[Symbol.iterator] || data[Symbol.asyncIterator]) &&
					serializer.serializeStream
				) {
					if (data.mapError && recoversRowErrors(type)) {
						// indicate that we want iterator errors to be returned so we can serialize them in a meaningful way, if possible
						const getColumns = data.getColumns;
						const checked = data[CHECKS_BUDGET];
						data = data.mapError(recoverRowError);
						data.getColumns = getColumns;
						if (checked) data[CHECKS_BUDGET] = true;
					}
					serialize = serializer.serializeStream;
				} else serialize = serializer.serialize;

				return serialize(data, {
					// a small header shim to allow us to set headers in serializers
					headers: {
						set: (key, value) => {
							reply.header(key, value);
						},
					},
				});
			});
		});
		done();
	},
	{ name: 'content-type-negotiation' }
);

/**
 * This is returns the best serializer for the request's Accept header (content negotiation)
 * @param incomingMessage
 * @returns {{serializer, type: string, parameters: {q: number}}|{serializer(): void}}
 */
export function findBestSerializer(incomingMessage) {
	const headersObject = incomingMessage.headers.asObject || incomingMessage.headers;
	const acceptType = incomingMessage.requestedContentType ?? headersObject.accept;
	let bestSerializer;
	let bestQuality = 0;
	let bestType;
	let bestParameters;
	const acceptTypes = acceptType ? acceptType.toLowerCase().split(/\s*,\s*/) : [];
	for (const acceptType of acceptTypes) {
		const [type, ...parameterParts] = acceptType.split(/\s*;\s*/);
		let clientQuality = 1;
		const parameters = { q: 1 };
		for (const part of parameterParts) {
			const equalIndex = part.indexOf('=');
			parameters[part.substring(0, equalIndex)] = part.substring(equalIndex + 1);
		}
		clientQuality = +parameters.q;
		const serializer = mediaTypes.get(type);
		if (serializer?.serialize || serializer?.serializeStream) {
			const quality = (serializer.q || 1) * clientQuality;
			if (quality > bestQuality) {
				bestSerializer = serializer;
				bestType = (serializer as any).type || type;
				bestQuality = quality;
				bestParameters = parameters;
			}
		}
	}
	if (!bestSerializer) {
		if (acceptType) {
			throw new ClientError(
				'No supported content types found in Accept header, supported types include: ' +
					Array.from(mediaTypes)
						.filter(([, handler]) => handler?.serialize || handler?.serializeStream)
						.map(([type]) => type)
						.join(', '),
				406
			);
		} else {
			// default if Accept header is absent
			bestSerializer = mediaTypes.get('application/json');
			bestType = 'application/json';
		}
	}

	return { serializer: bestSerializer, type: bestType, parameters: bestParameters };
}

const brotliParams = (mode: number) => ({
	params: { [constants.BROTLI_PARAM_MODE]: mode, [constants.BROTLI_PARAM_QUALITY]: 2 },
});
const BROTLI_TEXT_OPTIONS = brotliParams(constants.BROTLI_MODE_TEXT);
const BROTLI_GENERIC_OPTIONS = brotliParams(constants.BROTLI_MODE_GENERIC);
export function brotliOptions(contentType: string) {
	return contentType.includes('json') || contentType.includes('text') ? BROTLI_TEXT_OPTIONS : BROTLI_GENERIC_OPTIONS;
}

function isTextOrBytes(data: unknown): data is string | ArrayBufferView {
	return typeof data === 'string' || ArrayBuffer.isView(data);
}

/**
 * Whether a message is a `{ contentType, data }` envelope delivered as its `data`, verbatim. Stored
 * non-JSON payloads have this shape, but so can a table's own records, so `data` must be something a
 * protocol encoder accepts; any other shape is an ordinary record for the negotiated serializer.
 */
export function isPassThroughEnvelope(value: any): value is { contentType: string; data: string | ArrayBufferView } {
	return typeof value?.contentType === 'string' && isTextOrBytes(value.data);
}

/**
 * {@link isPassThroughEnvelope} for an HTTP response, whose body writer also sends a Blob, a stream or other
 * async iterable, and a generator. A table record can hold none of the last three, and an array- or
 * object-valued `data` attribute must stay a record.
 */
export function isHttpPassThroughEnvelope(value: any): boolean {
	if (typeof value?.contentType !== 'string') return false;
	const data = value.data;
	if (typeof data === 'string') return true;
	if (data === null || typeof data !== 'object') return false;
	return (
		ArrayBuffer.isView(data) ||
		data instanceof Blob ||
		typeof data[Symbol.asyncIterator] === 'function' ||
		typeof data.next === 'function'
	);
}

/**
 * Serialize a response
 * @param responseData
 * @param request
 * @param responseObject
 * @returns {Uint8Array|*}
 */
export function serialize(responseData, request, responseObject, target?, resource?) {
	// TODO: Maybe support other compression encodings; browsers basically universally support brotli, but Node's HTTP
	//  client itself actually (just) supports gzip/deflate
	let canCompress = COMPRESSION_THRESHOLD && request.headers.asObject?.['accept-encoding']?.includes('br');
	let responseBody;
	let contentType: string;
	if (isHttpPassThroughEnvelope(responseData)) {
		// we use this as a special marker for blobs of data that are explicitly one content type
		contentType = responseData.contentType;
		responseObject.headers.set('Content-Type', contentType);
		responseObject.headers.set('Vary', 'Accept-Encoding');
		responseBody = responseData.data;
	} else if (responseData instanceof Uint8Array || responseData instanceof Blob) {
		// If a user function or property returns a direct Buffer of binary data, this is the most appropriate content
		// type for it.
		contentType = 'application/octet-stream';
		responseObject.headers.set('Content-Type', contentType);
		responseObject.headers.set('Vary', 'Accept-Encoding');
		responseBody = responseData;
	} else {
		const serializer = findBestSerializer(request);
		if (serializer.serializer.compressible === false) canCompress = false;
		contentType = serializer.type;
		// TODO: If a different content type is preferred, look through resources to see if there is one
		// specifically for that content type (most useful for html).
		responseObject.headers.set('Vary', 'Accept, Accept-Encoding');
		responseObject.headers.set('Content-Type', contentType);
		if (
			typeof responseData === 'object' &&
			responseData &&
			(responseData[Symbol.iterator] || responseData[Symbol.asyncIterator]) &&
			serializer.serializer.serializeStream
		) {
			if (responseData.mapError && recoversRowErrors(contentType)) {
				// indicate that we want iterator errors to be returned so we can serialize them in a meaningful way, if possible
				const getColumns = responseData.getColumns;
				const appliedSelect = contentType === 'text/csv' && appliedSelects.get(responseData);
				const checked = responseData[CHECKS_BUDGET];
				responseData = responseData.mapError((error) => {
					const row = recoverRowError(error);
					logger.warn?.(`Error serializing error ${request?.url || request}: ${error}`);
					return row;
				});
				responseData.getColumns = getColumns;
				if (checked) responseData[CHECKS_BUDGET] = true;
				if (appliedSelect) appliedSelects.set(responseData, appliedSelect);
			}
			const serialized = serializer.serializer.serializeStream(responseData, responseObject, request, target, resource);
			const failsOnOverflow =
				responseData instanceof IterableEventQueue && !framesSubscriptionOverflow.has(serializer.serializer);
			if (failsOnOverflow) countSubscriptionOverflow(responseData, 'http');
			if (!canCompress) return failsOnOverflow ? failOnOverflow(responseData, serialized) : serialized;
			// a handler may return a complete body (msgpack does for arrays)
			if (typeof serialized === 'string' || serialized instanceof Uint8Array) responseBody = serialized;
			else {
				responseObject.headers.set('Content-Encoding', 'br');
				const source = typeof serialized.pipe === 'function' ? serialized : Readable.from(serialized);
				const compressed = pipelineOnRead(source, createBrotliCompress(brotliOptions(contentType)));
				if (source[streamStartup]) compressed[streamStartup] = source[streamStartup];
				return failsOnOverflow ? failOnOverflow(responseData, compressed) : compressed;
			}
		} else responseBody = serializer.serializer.serialize(responseData, responseObject, request, target, resource);
	}
	if (canCompress && responseBody?.length > COMPRESSION_THRESHOLD) {
		// TODO: Only do this if the size is large and we can cache the result (otherwise use logic above)
		responseObject.headers.set('Content-Encoding', 'br');
		// if we have a single buffer (or string) we compress in a single async call
		return new Promise((resolve, reject) =>
			brotliCompress(responseBody, brotliOptions(contentType), (err, data) => {
				if (err) reject(err);
				else resolve(data);
			})
		);
	}
	return responseBody;
}

let asyncSerializations: Promise<void>[];
/**
 * Get the message serializer for a request's negotiated content type, memoized on the request.
 * The returned function is the registered per-content-type serializer, so its identity keys the
 * content type. Caching serialized output across requests under that key is only valid because the
 * built-in serializers are pure functions of their argument — a component registering a serializer
 * into `server.contentTypes` whose output depends on anything else would not be shareable.
 * @param request
 */
export function getMessageSerializer(request?: Request): (message: any) => Buffer | string {
	if (!request) return JSONStringify;
	let serialize = (request as any).serialize;
	if (!serialize) serialize = (request as any).serialize = findBestSerializer(request).serializer.serialize;
	return serialize;
}
/**
 * Serialize a message, may be use multiple times (like with WebSockets)
 * @param message
 * @param request
 * @returns {*}
 */
export function serializeMessage(
	message: any,
	request?: Request,
	inAsyncContinuation?: boolean
): Buffer | string | Promise<Buffer | string> {
	if (isPassThroughEnvelope(message)) {
		const data = message.data;
		// a record read on another thread decodes binary as a plain Uint8Array view, which protocol
		// encoders (mqtt-packet) reject; wrap the same bytes rather than copy them
		return ArrayBuffer.isView(data) && !Buffer.isBuffer(data)
			? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
			: data;
	}
	asyncSerializations = inAsyncContinuation ? undefined : [];
	try {
		const serialized: Buffer | string = getMessageSerializer(request)(message);
		if (asyncSerializations?.length > 0)
			// if there were any serialization attempts that must wait for async work to be done, we wait now and then retry the serialization
			return (asyncSerializations.length === 1 ? asyncSerializations[0] : Promise.all(asyncSerializations)).then(() =>
				serializeMessage(message, request, true)
			);
		return serialized;
	} finally {
		asyncSerializations = undefined;
	}
}

/**
 * This can be called during serialization indicating that an object requires asynchronous serialization (or async completion of a task prior to serialization) to be properly serialized.
 * A promise for when the object is ready to be serialized. Typically serialization will be re-executed and this object should be ready to be synchronously serialized
 * @param promiseToSerialize
 */
export function asyncSerialization(promiseToSerialize: Promise<any>) {
	if (asyncSerializations) asyncSerializations.push(promiseToSerialize);
	else throw new Error('Unable to serialize asynchronously');
}
export function hasAsyncSerialization() {
	return !!asyncSerializations;
}

export function getMaxRequestBodySize(): number {
	return envMgr.get(CONFIG_PARAMS.HTTP_MAXREQUESTBODYSIZE) ?? 10_000_000;
}

type RequestBodyStream = AsyncIterable<Uint8Array> & {
	on(event: string, listener: (...args: any[]) => void): unknown;
};

function streamToBuffer(stream: RequestBodyStream): Promise<Buffer> {
	const MAX_REQUEST_BODY_SIZE = getMaxRequestBodySize();
	return new Promise((resolve, reject) => {
		const buffers = [];
		let size = 0;
		stream.on('data', (data) => {
			size += data.length;
			if (size > MAX_REQUEST_BODY_SIZE) {
				const error = new ClientError(`Request body too large, maximum size is ${MAX_REQUEST_BODY_SIZE} bytes`, 413);
				buffers.length = 0; // free up memory
				reject(error);
				return;
			}
			buffers.push(data);
		});
		stream.on('end', () => resolve(Buffer.concat(buffers)));
		stream.on('error', reject);
	});
}

/**
 * An object based representation of a content-type header string.
 * The parameters `charset` and `boundary` have been added to the type as
 * they are common parameters for the `Content-Type` header, but HTTP specifies
 * that any parameter can be included (hence the `[k: string]: string`).
 *
 * Use `parseContentType(contentType: string)` to create this object.
 */
type ContentType = {
	type: string;
	rawType: string;
	parameters?: { charset?: string; boundary?: string; [k: string]: string };
};

const BUFFER_ENCODINGS = [
	'ascii',
	'utf8',
	'utf-8',
	'utf16le',
	'utf-16le',
	'ucs2',
	'ucs-2',
	'base64',
	'base64url',
	'latin1',
	'binary',
	'hex',
];
function isBufferEncoding(value: string): value is NodeJS.BufferEncoding {
	return BUFFER_ENCODINGS.includes(value.toLowerCase());
}

/**
 * Parse the content-type header for the type and parameters.
 * @param contentType
 */
function parseContentType(contentType: string): ContentType {
	// Get the first `;` character to separate the type from the parameters
	const parametersStart = contentType.indexOf(';');
	let parameters: ContentType['parameters'];

	// If the `;` exists, then parse the parameters
	if (parametersStart > -1) {
		parameters = {};
		// Parameters are separated by `;` and key-value pairs are separated by `=`
		// i.e. `multipart/form-data; charset=UTF-8; boundary=---123`
		const parts = contentType.slice(parametersStart + 1).split(';');
		for (const part of parts) {
			const [key, value] = part.split('=');
			parameters[key.trim()] = value.trim();
		}
		contentType = contentType.slice(0, parametersStart);
	}

	return { type: contentType.trim().toLowerCase(), rawType: contentType, parameters };
}

type SignalSource = AbortSignal | { readonly signal?: AbortSignal };

function signalOf(source: SignalSource | undefined): AbortSignal | undefined {
	if (!source) return undefined;
	if (source instanceof AbortSignal) return source;
	if ('signal' in source) return source.signal;
	return typeof (source as AbortSignal).addEventListener === 'function' ? (source as AbortSignal) : undefined;
}

/**
 * Given a content-type header string, get a deserializer function that can be used to parse the body.
 */
export function getDeserializer(contentTypeString?: string, streaming?: false): Deserialize;
export function getDeserializer(
	contentTypeString: string | undefined,
	streaming: true,
	streamValues?: false
): (stream: Readable) => Promise<unknown>;
export function getDeserializer(
	contentTypeString: string | undefined,
	streaming: true,
	streamValues: boolean
): (stream: RequestBodyStream, signal?: SignalSource) => Promise<unknown> | AsyncIterable<unknown>;
export function getDeserializer(
	contentTypeString: string | undefined,
	streaming?: boolean,
	streamValues?: boolean
): Deserialize | ((stream: RequestBodyStream, signal?: SignalSource) => Promise<unknown> | AsyncIterable<unknown>);
export function getDeserializer(
	contentTypeString: string = '',
	streaming: boolean = false,
	streamValues: boolean = false
): Deserialize | ((stream: RequestBodyStream, signal?: SignalSource) => Promise<unknown> | AsyncIterable<unknown>) {
	const contentType = parseContentType(contentTypeString);
	const handler = contentType.type
		? mediaTypes.get(contentType.rawType) || mediaTypes.get(contentType.type)
		: undefined;
	const multipart = !handler?.deserialize && contentType.type === 'multipart/form-data';
	const deserialize = handler?.deserialize || deserializerUnknownType(contentType);
	if (streaming && streamValues && multipart)
		return (stream, source) => deserializeMultipartStream(stream, contentTypeString, signalOf(source));
	if (!streaming) return deserialize === unpack ? unpackRequest : deserialize;
	const deserializeBody: Deserialize = multipart
		? (data) => deserializeMultipartForm(data, contentTypeString)
		: (builtInBodyDeserializers.get(deserialize) ?? deserialize);
	return (stream: RequestBodyStream) => {
		const body = streamToBuffer(stream).then(deserializeBody);
		if (multipart) body.catch(() => {});
		return body;
	};
}

function deserializerUnknownType(contentType: ContentType): Deserialize {
	// TODO: store the content-disposition too

	if (contentType.type.startsWith('text/')) {
		// convert the data to a string since it is text (using the provided charset if specified)
		const declaredCharset = contentType.parameters?.charset;
		const charset = declaredCharset ? declaredCharset.replace(/^"(.*)"$/, '$1') : 'utf-8';
		const deserializeText: Deserialize = (data) => ({
			contentType: contentType.type,
			// @ts-expect-error We are okay with passing whatever the user has specified as the encoding to the `toString` method
			data: data.toString(charset),
		});
		if (declaredCharset && !isBufferEncoding(charset)) {
			logger.info?.(`Unknown Buffer encoding ${charset} in content-type. Proceeding anyways.`);
			return refusingWith400(deserializeText);
		}
		return deserializeText;
	} else if (contentType.type === 'application/octet-stream') {
		// use this type as a way of directly transferring binary data (since that is what it means)
		return (data) => data;
	} else {
		return (data) => {
			if (contentType.type === '') {
				// try to parse as JSON if no content type
				try {
					// if the first byte is `{` then it is likely JSON
					if (data?.[0] === 123) return JSONParse(data as any);
				} catch {
					// continue if cannot parse as JSON
				}
			}
			// else record the type and binary data as a pair
			return { contentType: contentType.type || 'application/octet-stream', data };
		};
	}
}

const CBOR_STREAM_OPTIONS = { ...PUBLIC_ENCODE_OPTIONS, sequential: true };

function cborStream(data) {
	// an Encoder per stream: encodeAsAsyncIterable keeps its chunking state on the instance
	return Readable.from(
		openOnFirstStep(() => (new Encoder(CBOR_STREAM_OPTIONS) as any).encodeAsAsyncIterable(asyncPreferred(data)), true),
		{ objectMode: false, highWaterMark: 16384 }
	);
}

function msgpackStream(data) {
	if ((data?.[Symbol.iterator] || data?.[Symbol.asyncIterator]) && !Array.isArray(data)) {
		let packr: Packr;
		return Readable.from(
			openOnFirstStep(
				() => {
					packr = new Packr(PUBLIC_ENCODE_OPTIONS);
					return data;
				},
				Boolean(data[Symbol.asyncIterator]),
				(value) => packr.pack(value)
			)
		);
	}
	return pack(data);
}

class AsyncIterableView {
	source: any;
	constructor(source) {
		this.source = source;
	}
	[Symbol.asyncIterator]() {
		return this.source[Symbol.asyncIterator]();
	}
}

// cbor-x prefers Symbol.iterator, whose iteration of search results yields Promises for rows not yet loaded, and
// encodes a plain-object async iterable as a map.
function asyncPreferred(data) {
	return data?.[Symbol.asyncIterator] ? new AsyncIterableView(data) : data;
}

// Readable.from() takes its source's iterator at construction; this one opens the source on the first next(). A sync
// source keeps the sync protocol, under which Readable.from() awaits a value that is a Promise. mapValue applies to each
// step as it comes, so an async source's steps that are already settled are not wrapped in a Promise.
function openOnFirstStep(
	open: () => any,
	async: boolean,
	mapValue?: (value: any) => any
): Iterable<any> | AsyncIterable<any> {
	let iterator;
	let closed = false;
	const mapStep =
		mapValue &&
		((step) => {
			if (closed) return { value: undefined, done: true };
			if (step.done) return step;
			const { value } = step;
			if (!async && typeof value?.then === 'function') {
				return {
					value: value.then((settled) => (closed ? settled : mapValue(settled))),
					done: false,
				};
			}
			const mapped = mapValue(value);
			return mapped === value ? step : { value: mapped, done: false };
		});
	const deferred: any = {
		[async ? Symbol.asyncIterator : Symbol.iterator]() {
			return this;
		},
		next() {
			if (closed) return { value: undefined, done: true };
			if (!iterator) {
				const source = open();
				iterator = async && source[Symbol.asyncIterator] ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
				if (closed) {
					const closing = iterator.return?.();
					if (typeof closing?.then === 'function')
						closing.then(null, (error) => logger.warn?.('Error closing a discarded stream source', error));
					return { value: undefined, done: true };
				}
			}
			const step = iterator.next();
			if (!mapStep) return step;
			return typeof step.then === 'function' ? step.then(mapStep) : mapStep(step);
		},
		return(value) {
			closed = true;
			return iterator?.return?.(value) ?? { value, done: true };
		},
	};
	return deferred;
}

// pipe() reads the source on the next tick, past a discard in this one, and pipeline() destroys the source only on a
// later tick. So connect on the first read, destroy the source synchronously with the transform, and until then
// handle errors as pipeline() would: a source error fails the transform, which is what the HTTP layer reports.
function pipelineOnRead(source: Readable, transform: Transform): Transform {
	source.once('error', (error) => transform.destroy(error));
	transform.on('error', () => {});
	const read = transform._read;
	transform._read = function (size) {
		transform._read = read;
		stream.pipeline(source, transform, () => {});
		return read.call(this, size);
	};
	const destroy = transform._destroy;
	transform._destroy = function (error, callback) {
		source.destroy(error ?? undefined);
		return destroy.call(this, error, callback);
	};
	return transform;
}

const isSubscriptionOverflow = (value: any) => value instanceof SubscriptionOverflowError;
// A subscription arrives as its queue, or through a resource's async generator that forwards it with `yield*`.
// Other sources skip the per-row check: it measured ~3% on an NDJSON export.
const carriesOverflow = (source: any) =>
	source instanceof IterableEventQueue || source?.[Symbol.toStringTag] === 'AsyncGenerator';

/**
 * A subscription that overflows delivers its error as its last value, which an encoder without an error frame would
 * write as a row before ending the response cleanly. Its stream is failed when the subscription closes instead, which
 * also reaches a reader that stopped reading.
 */
function failOnOverflow(queue: IterableEventQueue, output: any) {
	// a complete body has nothing left to fail
	if (typeof output === 'string' || output instanceof Uint8Array) return output;
	if (typeof output?.destroy !== 'function' && !output?.[Symbol.asyncIterator] && !output?.[Symbol.iterator])
		return output;
	const stream = typeof output.destroy === 'function' ? output : Readable.from(output);
	const onClose = () => {
		if (!(queue.closedWith instanceof SubscriptionOverflowError)) return;
		// runs from the subscription's 'close', which must reach its other listeners
		try {
			// nothing may be listening yet: the HTTP layer fails a body that reaches it destroyed, from its `errored`
			if (typeof stream.listenerCount === 'function' && stream.listenerCount('error') === 0)
				stream.once('error', () => {});
			stream.destroy(queue.closedWith);
		} catch (error) {
			logger.warn?.('Could not fail a subscription response', error);
		}
	};
	if (queue.closed) onClose();
	// ahead of the resource's own listeners, so one that throws cannot skip it
	else queue.prependOnceListener('close', onClose);
	return stream;
}

function recordSubscriptionOverflow(transport: string) {
	// through the server: the analytics module's own imports lead back to this one
	try {
		server.recordAnalytics?.(true, METRIC.SUBSCRIPTION_OVERFLOW, transport);
	} catch (error) {
		logger.warn?.('Could not record a subscription overflow', error);
	}
}

/** Counts an overflow when the subscription closes: a stream that stopped reading may never read its error. */
function countSubscriptionOverflow(iterable: any, transport: string): boolean {
	if (!(iterable instanceof IterableEventQueue)) return false;
	const onClose = () => {
		if (iterable.closedWith instanceof SubscriptionOverflowError) recordSubscriptionOverflow(transport);
	};
	if (iterable.closed) onClose();
	else iterable.prependOnceListener('close', onClose);
	return true;
}

function errorFrameStream(iterable, transform, serializeError, eager: boolean, isFailure?: (value: any) => boolean) {
	const transformed = transformIterable(iterable, transform, serializeError, eager, isFailure);
	const readable = Readable.from(transformed);
	const startup: StreamStartup = transformed[streamStartup];
	startup.cancel = () => readable.destroy();
	readable[streamStartup] = startup;
	return readable;
}

// transformIterable's return() opens and closes a source it never started, so destroying the stream closes it
export function closesSourceOnDiscard(stream): boolean {
	return Boolean(stream?.[streamStartup]);
}

export function discardSerializedStream(stream) {
	if (typeof stream?.then === 'function') {
		Promise.resolve(stream)
			.then(discardSerializedStream)
			.catch(() => {});
		return;
	}
	stream?.[streamStartup]?.cancel?.();
	// Nothing else will ever listen to a discarded stream, so its teardown error must not go uncaught.
	if (typeof stream?.on === 'function') stream.on('error', () => {});
	stream?.destroy?.();
	if (typeof stream?.cancel === 'function') Promise.resolve(stream.cancel()).catch(() => {});
}

export function waitForStreamStartup(stream) {
	const startup: StreamStartup | undefined = stream?.[streamStartup];
	if (!startup) return;
	startup.start();
	return startup.result.then((result) => {
		if (result.failed) {
			startup.abort();
			discardSerializedStream(stream);
			throw result.error;
		}
	});
}

// `isFailure` names the values that are the source's failure rather than an item: they end the stream as a thrown
// error does, so one that is the first step is still an HTTP status.
function transformIterable(iterable, transform, serializeError, eager, isFailure?: (value: any) => boolean) {
	let iterator;
	let terminal = false;
	let cancelled = false;
	let first = true;
	let started = false;
	let firstStep;
	let startupSettled = false;
	const startupResult = Promise.withResolvers<{ failed?: true; error?: unknown }>();
	const errorDecision = Promise.withResolvers<boolean>();
	let startupTimer;

	const commit = () => {
		if (startupTimer) clearImmediate(startupTimer);
		if (!startupSettled) {
			startupSettled = true;
			startupResult.resolve({});
		}
		errorDecision.resolve(true);
	};
	const abort = () => {
		if (startupTimer) clearImmediate(startupTimer);
		errorDecision.resolve(false);
	};
	const handleError = async (error) => {
		terminal = true;
		try {
			const returned = iterator.return?.();
			returned?.catch?.(() => {});
		} catch {}
		if (!startupSettled) startupResult.resolve({ failed: true, error });
		if (!startupSettled && !(await errorDecision.promise)) return { done: true };
		logger.warn?.('Error serializing in stream', harperErrorForLog(error));
		return { value: serializeError(error), done: false, [serializedStreamError]: true };
	};
	const transformStep = (step) => {
		if (step?.[serializedStreamError]) return step;
		if (terminal) return { done: true };
		if (step.done) return step;
		try {
			return { value: transform(step.value), done: false };
		} catch (error) {
			return handleError(error);
		}
	};
	// without `isFailure` both are the plain steps, with no added promise
	const failOnFailure = isFailure
		? (step) => (!terminal && !step.done && isFailure(step.value) ? handleError(step.value) : step)
		: undefined;
	const transformRaw = failOnFailure
		? (step) => {
				const checked = failOnFailure(step);
				return checked.then ? checked.then(transformStep) : transformStep(checked);
			}
		: transformStep;
	const getRawNext = () => {
		if (terminal) return { done: true };
		let step;
		try {
			step = iterator.next();
		} catch (error) {
			return handleError(error);
		}
		if (step.then) return step.then(failOnFailure, handleError);
		return failOnFailure ? failOnFailure(step) : step;
	};
	const getNext = () => {
		if (terminal) return { done: true };
		let step;
		try {
			step = iterator.next();
		} catch (error) {
			return handleError(error);
		}
		if (step.then) return step.then(transformRaw, handleError);
		return transformRaw(step);
	};
	const start = () => {
		if (started) return;
		started = true;
		iterator = iterable[Symbol.asyncIterator] ? iterable[Symbol.asyncIterator]() : iterable[Symbol.iterator]();
		firstStep = getRawNext();
		Promise.resolve(firstStep).then(
			() => {
				if (!terminal) commit();
			},
			() => {}
		);
		// After this turn, the HTTP status can no longer wait for a first item without delaying long-lived streams.
		startupTimer = setImmediate(commit);
	};
	if (eager) start();

	return {
		[streamStartup]: {
			result: startupResult.promise,
			abort,
			start,
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (cancelled) return { done: true };
					// an eager first step can fail before it is read, and its error frame is still owed
					if (first) {
						first = false;
						start();
						const step = firstStep;
						firstStep = undefined;
						if (step.then) return step.then(transformStep);
						return transformStep(step);
					}
					if (terminal) return { done: true };
					return getNext();
				},
				return(value) {
					cancelled = true;
					terminal = true;
					started = true;
					if (!iterator)
						iterator = iterable[Symbol.asyncIterator]
							? iterable[Symbol.asyncIterator]()
							: iterable[Symbol.iterator]?.();
					return iterator?.return?.(value) ?? { value, done: true };
				},
				throw(error) {
					return iterator?.throw?.(error) ?? Promise.reject(error);
				},
			};
		},
	};
}

function formatCsvCell(value: any) {
	if (value === null || value === undefined) {
		return '';
	}
	// Serialize objects and arrays as JSON
	if (typeof value === 'object') {
		return value instanceof Date ? (value.toJSON() ?? '') : JSON.stringify(value);
	}
	return value;
}

function withDeclaredColumns(declared: ColumnsList | undefined, rowKeys: string[]): string[] {
	if (!declared?.wildcard) return rowKeys;
	const known = new Set<string>(declared);
	return [...declared, ...rowKeys.filter((key) => !known.has(key))];
}

/**
 * Converts JS objects/arrays/iterators to a CSV stream. Should support iterators with full backpressure handling
 * @param data
 * @returns stream
 */
export function toCsvStream(data, columns?, fallbackColumns?) {
	const isRowIterable =
		typeof data === 'object' && data !== null && Boolean(data[Symbol.iterator] || data[Symbol.asyncIterator]);
	const source = isRowIterable ? data : [data];
	const hint = columns ?? data?.getColumns?.() ?? fallbackColumns;
	const mapNullRow = Boolean(hint?.scalar || data == null || !hint || data?.pendingAuth);
	// Readable.from() in object mode rejects null values with ERR_STREAM_NULL_VALUES.
	const readStream = Readable.from(
		openOnFirstStep(
			() => source,
			Boolean(source[Symbol.asyncIterator]),
			mapNullRow ? (value) => value ?? '' : undefined
		)
	);

	let headerWritten = false;
	let fields = columns || null;
	let rowToValues: ((chunk: any) => any[]) | undefined;

	// Create a transform stream to convert objects to CSV
	const csvTransform = new Transform({
		objectMode: true,
		transform(chunk, encoding, callback) {
			try {
				if (!headerWritten) {
					if (!fields) {
						fields =
							data?.getColumns?.() ||
							(typeof chunk === 'object' && chunk !== null && !Array.isArray(chunk)
								? withDeclaredColumns(fallbackColumns, Object.keys(chunk))
								: fallbackColumns || (Array.isArray(chunk) ? Object.keys(chunk) : null));
					}
					if (fields) {
						const scalar = Boolean(fields.scalar);
						const asArray = Boolean(fields.asArray);
						rowToValues = scalar
							? (row) => [formatCsvCell(row)]
							: asArray
								? (row) =>
										Array.isArray(row) ? fields.map((_, index) => formatCsvCell(row[index])) : [formatCsvCell(row)]
								: (row) => fields.map((field) => formatCsvCell(row[field]));
						this.push(escapeCsvRow(fields, true) + '\n');
						headerWritten = true;
					}
				}

				if (rowToValues) {
					this.push(escapeCsvRow(rowToValues(chunk), false) + '\n');
				}

				callback();
			} catch (error) {
				callback(error);
			}
		},
	});

	return pipelineOnRead(readStream, csvTransform);
}

/**
 * Escapes and formats a row of CSV values
 * @param values - Array of values to format
 * @param quoteAll - If true, quote all values. If false, only quote strings (not numbers)
 */
function escapeCsvRow(values: any[], quoteAll: boolean = false): string {
	if (values.length === 1 && (values[0] === '' || values[0] === null || values[0] === undefined)) {
		return '""';
	}
	return values
		.map((value) => {
			// Handle empty/null values
			if (value === '' || value === null || value === undefined) {
				return '';
			}

			// If it's a number and we're not quoting all, return it unquoted
			if (typeof value === 'number' && !quoteAll) {
				return String(value);
			}

			// For strings or when quoteAll is true, quote and escape
			const stringValue = String(value);
			// Escape quotes by doubling them and wrap in quotes
			return '"' + stringValue.replace(/"/g, '""') + '"';
		})
		.join(',');
}
