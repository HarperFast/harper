import { Readable } from 'node:stream';
import { ClientError } from '../../utility/errors/hdbError.ts';
import { assertAwsSdkInstalled, requireAwsSdk } from '../../utility/AWS/awsSdkLoader.ts';
import { httpsSend, HttpsGetError, readReceipt, type HttpsGetScope } from '../../utility/httpsGet.ts';
import { pullPolicy, refuseStatus } from './feed.ts';
import { assertOnlyFields, requireObject, requireString } from './spec.ts';
import type { ArchiveSourceAdapter } from './types.ts';

/** An object in Amazon S3 or an S3-compatible store, and the explicit keys that reach it. */
export interface S3Location {
	bucket: string;
	key: string;
	region: string;
	endpoint?: string;
	credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

const BUCKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const REGION = /^[a-z0-9-]{1,64}$/;
const LOCATION_FIELDS = ['type', 'bucket', 'key', 'region', 'endpoint', 'credentials'];

function parseEndpoint(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	const hint = 'an https: URL with no user name, path, query or fragment';
	requireString(value, `${field}.endpoint`, undefined, hint);
	let url: URL;
	try {
		url = new URL(value as string);
	} catch {
		throw new ClientError(`'${field}.endpoint' must be ${hint}`);
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
		throw new ClientError(`'${field}.endpoint' must be ${hint}`);
	}
	return url.origin;
}

/**
 * Reads the fields an `s3` source and an `s3` destination share from `raw`, named `field` in a refusal.
 * `complete` is the object again, normalized and with its credentials: never persisted or logged.
 */
export function parseS3Location(
	raw: Record<string, unknown>,
	field: string,
	ownFields: readonly string[] = []
): { location: S3Location; complete: Record<string, unknown> } {
	assertOnlyFields(raw, [...LOCATION_FIELDS, ...ownFields], field);
	const bucket = requireString(raw.bucket, `${field}.bucket`, BUCKET, 'a bucket name');
	const key = requireString(raw.key, `${field}.key`);
	if (Buffer.byteLength(key) > 1024) throw new ClientError(`'${field}.key' must be at most 1024 bytes`);
	const region = requireString(raw.region, `${field}.region`, REGION, 'a region name such as us-east-1');
	const endpoint = parseEndpoint(raw.endpoint, field);
	const credentials = requireObject(raw.credentials, `${field}.credentials`);
	assertOnlyFields(credentials, ['access_key_id', 'secret_access_key', 'session_token'], `${field}.credentials`);
	const accessKeyId = requireString(credentials.access_key_id, `${field}.credentials.access_key_id`);
	const secretAccessKey = requireString(credentials.secret_access_key, `${field}.credentials.secret_access_key`);
	const sessionToken =
		credentials.session_token === undefined
			? undefined
			: requireString(credentials.session_token, `${field}.credentials.session_token`);
	// a missing SDK is the request's 501, not a job that fails later; only the job loads it
	assertAwsSdkInstalled('@aws-sdk/client-s3');
	const complete: Record<string, unknown> = { type: 's3', bucket, key, region, credentials: { ...credentials } };
	if (endpoint) complete.endpoint = endpoint;
	return {
		location: { bucket, key, region, endpoint, credentials: { accessKeyId, secretAccessKey, sessionToken } },
		complete,
	};
}

export function persistedS3Location({ bucket, key, region, endpoint }: S3Location): Record<string, unknown> {
	return endpoint ? { type: 's3', bucket, key, region, endpoint } : { type: 's3', bucket, key, region };
}

export function describeS3Location({ bucket, key, endpoint }: S3Location): string {
	return `s3://${bucket}/${key}${endpoint ? ` at ${endpoint}` : ''}`;
}

/** The location for a CLI `<field>=s3://<bucket>/<key>`, its keys from `<envPrefix>_*`; undefined for any other URI. */
export function s3LocationFromCli(
	uri: string,
	args: Record<string, unknown>,
	env: Record<string, string | undefined>,
	field: string,
	envPrefix: string
): Record<string, unknown> | undefined {
	const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
	if (!match) return undefined;
	const accessKeyId = env[`${envPrefix}_ACCESS_KEY_ID`];
	const secretAccessKey = env[`${envPrefix}_SECRET_ACCESS_KEY`];
	if (!accessKeyId || !secretAccessKey) {
		throw new ClientError(
			`${field}=s3:// reads its credentials from ${envPrefix}_ACCESS_KEY_ID and ${envPrefix}_SECRET_ACCESS_KEY; set both`
		);
	}
	const credentials: Record<string, unknown> = { access_key_id: accessKeyId, secret_access_key: secretAccessKey };
	if (env[`${envPrefix}_SESSION_TOKEN`]) credentials.session_token = env[`${envPrefix}_SESSION_TOKEN`];
	const location: Record<string, unknown> = {
		type: 's3',
		bucket: match[1],
		key: match[2],
		region: args.region,
		credentials,
	};
	if (args.endpoint !== undefined) location.endpoint = args.endpoint;
	return location;
}

// RFC 3986 unreserved characters only, as the SDK's own query builder writes them
function escapeQuery(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function queryString(query: Record<string, string | string[] | null> | undefined): string {
	const parts: string[] = [];
	for (const name of Object.keys(query ?? {}).sort()) {
		const value = query![name];
		if (value == null) parts.push(escapeQuery(name));
		else
			for (const each of Array.isArray(value) ? value : [value])
				parts.push(`${escapeQuery(name)}=${escapeQuery(each)}`);
	}
	return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function requestBody(body: unknown): Buffer | undefined {
	if (body == null) return undefined;
	if (Buffer.isBuffer(body)) return body;
	if (typeof body === 'string') return Buffer.from(body);
	if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	// a stream has no length to send, and nothing here hands the SDK one
	throw new HttpsGetError('TRANSPORT_ERROR');
}

/** What a request of the SDK's goes out under; `scope` may be replaced between requests. */
export interface S3Transport {
	scope: HttpsGetScope;
	allowPrivateNetworks: boolean;
	onBodyProgress?: (bytes: number) => void;
	/** Refuses a request the SDK serialized without what the caller relies on it carrying. */
	inspect?: (request: { method: string; query: Record<string, unknown>; headers: Record<string, string> }) => void;
}

/**
 * The SDK's transport, structurally (no `@smithy/*` import): the signed request goes out through
 * `httpsSend` byte for byte as signed — the path as the SDK escaped it, never re-parsed, since S3 forbids
 * normalizing it — and follows no redirect, since its headers carry the credential.
 */
function s3RequestHandler(transport: S3Transport) {
	return {
		async handle(request: any) {
			if (request.protocol !== 'https:') throw new HttpsGetError('NOT_HTTPS');
			transport.inspect?.(request);
			const hostname = String(request.hostname).replace(/^\[(.*)\]$/, '$1');
			const response = await httpsSend(
				{
					hostname,
					port: request.port ? Number(request.port) : undefined,
					path: request.path + queryString(request.query),
					headers: request.headers,
					method: request.method,
					body: requestBody(request.body),
				},
				{
					scope: transport.scope,
					allowPrivateNetworks: transport.allowPrivateNetworks,
					followRedirects: false,
					onBodyProgress: transport.onBodyProgress,
				}
			);
			const status = response.statusCode!;
			// refused here, as url and azure refuse it: the SDK's error parsing would see the store's body
			if (request.method === 'GET' ? status !== 200 : status < 200 || status > 299) {
				return refuseStatus(status, response);
			}
			const headers: Record<string, string> = {};
			for (const [name, value] of Object.entries(response.headers)) {
				if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
			}
			// only a GET answers with the archive; any other success is a receipt, taken whole or not at all
			const body = request.method === 'GET' ? response : Readable.from([await readReceipt(response)]);
			return { response: { statusCode: status, headers, body } };
		},
		destroy() {},
	};
}

/** A client that reads `location` with its explicit keys, never the SDK's ambient chain, one attempt a request. */
export function s3Client(
	sdk: any,
	location: S3Location,
	transport: S3Transport,
	settings: Record<string, unknown> = {}
): any {
	return new sdk.S3Client({
		region: location.region,
		// the default comes from the SDK's partition rules (amazonaws.com.cn for cn-*); every endpoint
		// setting is explicit, so AWS_ENDPOINT_URL_S3, AWS_USE_DUALSTACK_ENDPOINT and profiles never apply
		endpoint: location.endpoint,
		ignoreConfiguredEndpointUrls: true,
		useFipsEndpoint: false,
		useDualstackEndpoint: false,
		forcePathStyle: location.endpoint !== undefined,
		credentials: location.credentials,
		maxAttempts: 1,
		...settings,
		requestHandler: s3RequestHandler(transport),
	});
}

export const s3Source: ArchiveSourceAdapter<S3Location> = {
	type: 's3',
	parse(raw) {
		const { location, complete } = parseS3Location(raw, 'source');
		return { spec: location, transient: { source: complete } };
	},
	persisted: persistedS3Location,
	describe: describeS3Location,
	async open(spec, scope) {
		const sdk = requireAwsSdk('@aws-sdk/client-s3');
		const client = s3Client(sdk, spec, { scope, allowPrivateNetworks: pullPolicy().allowPrivateNetworks });
		try {
			const output = await client.send(new sdk.GetObjectCommand({ Bucket: spec.bucket, Key: spec.key }));
			const contentLength = Number(output.ContentLength);
			return {
				stream: output.Body as Readable,
				contentLength: Number.isFinite(contentLength) ? contentLength : undefined,
			};
		} finally {
			client.destroy?.();
		}
	},
	fromCli(uri, args, env) {
		return s3LocationFromCli(uri, args, env, 'source', 'HARPER_SOURCE');
	},
};
