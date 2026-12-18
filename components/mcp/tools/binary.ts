/**
 * The wire form of binary attributes on the generated application verb tools. Their derived schemas
 * advertise `Bytes` and `Blob` values as `{ type: 'string', contentEncoding: 'base64' }`
 * (`schemas/derive.ts`), while Table reads a string written to such an attribute as UTF-8 text and
 * JSON serializes a Buffer as `{ type: 'Buffer', data }`. This module converts at the tool boundary:
 * arguments are decoded where the tool's input schema says base64, and binary values in read results
 * are encoded before serialization, with Blob content bounded per result.
 */
import { ClientError, ServerError } from '../../../utility/errors/hdbError.ts';
import harperLogger from '../../../utility/logging/harper_logger.ts';

/** Raw Blob bytes one tool result may carry inline, summed over every Blob in the record or page. */
export const MAX_INLINE_BLOB_BYTES = 1024 * 1024;

// `FileBackedBlob`'s placeholder for a size not yet known (resources/blob.ts UNKNOWN_SIZE).
const UNKNOWN_BLOB_SIZE = 0xffffffffffff;

export interface Base64Plan {
	base64?: boolean;
	properties?: Map<string, Base64Plan>;
	items?: Base64Plan;
}

interface SchemaNode {
	type?: string | string[];
	contentEncoding?: string;
	properties?: Record<string, unknown>;
	items?: unknown;
	anyOf?: unknown[];
}

function acceptsPlainString(member: unknown): boolean {
	if (!member || typeof member !== 'object') return false;
	const { type, contentEncoding } = member as SchemaNode;
	if (contentEncoding === 'base64') return false;
	return type === undefined || type === 'string' || (Array.isArray(type) && type.includes('string'));
}

function mergePlans(into: Base64Plan | undefined, from: Base64Plan | undefined): Base64Plan | undefined {
	if (!from || !into) return into ?? from;
	if (from.base64) into.base64 = true;
	if (from.properties) {
		into.properties ??= new Map();
		for (const [name, plan] of from.properties) into.properties.set(name, mergePlans(into.properties.get(name), plan)!);
	}
	if (from.items) into.items = mergePlans(into.items, from.items);
	return into;
}

/**
 * The paths of `schema` whose strings are base64, or `undefined` when it has none. A union decodes a
 * string only when every member that accepts a string is a base64 one, so `String | Bytes` decodes nothing.
 */
export function compileBase64Plan(schema: unknown): Base64Plan | undefined {
	if (!schema || typeof schema !== 'object') return undefined;
	const node = schema as SchemaNode;
	let plan: Base64Plan | undefined = node.contentEncoding === 'base64' ? { base64: true } : undefined;
	if (node.properties && typeof node.properties === 'object') {
		for (const [name, propertySchema] of Object.entries(node.properties)) {
			const propertyPlan = compileBase64Plan(propertySchema);
			if (propertyPlan) ((plan ??= {}).properties ??= new Map()).set(name, propertyPlan);
		}
	}
	const itemsPlan = compileBase64Plan(node.items);
	if (itemsPlan) (plan ??= {}).items = itemsPlan;
	if (Array.isArray(node.anyOf)) {
		let union: Base64Plan | undefined;
		for (const member of node.anyOf) union = mergePlans(union, compileBase64Plan(member));
		if (union) {
			union.base64 = union.base64 === true && !node.anyOf.some(acceptsPlainString);
			if (!union.base64) delete union.base64;
			if (union.base64 || union.properties || union.items) plan = mergePlans(plan, union);
		}
	}
	return plan;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === '__proto__')
		Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
	else target[key] = value;
}

function decodeBase64(value: string, path: string): Buffer {
	const bytes = Buffer.from(value, 'base64');
	if (bytes.toString('base64') !== value) {
		throw new ClientError(
			`"${path}" is not valid base64: binary attributes take standard base64 with padding (RFC 4648)`
		);
	}
	return bytes;
}

function decodeValue(value: unknown, plan: Base64Plan, path: string): unknown {
	if (typeof value === 'string') return plan.base64 ? decodeBase64(value, path) : value;
	if (Array.isArray(value)) {
		if (!plan.items) return value;
		let decoded: unknown[] | undefined;
		for (let index = 0; index < value.length; index++) {
			const element = value[index];
			const result = decodeValue(element, plan.items, `${path}[${index}]`);
			if (result !== element) (decoded ??= value.slice())[index] = result;
		}
		return decoded ?? value;
	}
	if (value === null || typeof value !== 'object' || !plan.properties) return value;
	let decoded: Record<string, unknown> | undefined;
	for (const [name, propertyPlan] of plan.properties) {
		if (!Object.hasOwn(value, name)) continue;
		const original = (value as Record<string, unknown>)[name];
		const result = decodeValue(original, propertyPlan, path ? `${path}.${name}` : name);
		if (result !== original) setOwn((decoded ??= { ...value }), name, result);
	}
	return decoded ?? value;
}

/**
 * Decode the base64 strings `plan` marks into Buffers, copying only the containers that change, so the
 * caller's `args` (also what the audit log records) is left as received.
 * @throws ClientError naming the first path that is not canonical base64.
 */
export function decodeBase64Arguments(
	args: Record<string, unknown>,
	plan: Base64Plan | undefined
): Record<string, unknown> {
	return plan ? (decodeValue(args, plan, '') as Record<string, unknown>) : args;
}

function toBase64(view: Uint8Array): string {
	return (Buffer.isBuffer(view) ? view : Buffer.from(view.buffer, view.byteOffset, view.byteLength)).toString('base64');
}

function knownSize(blob: Blob): number | undefined {
	const size = blob.size;
	return Number.isSafeInteger(size) && size >= 0 && size < UNKNOWN_BLOB_SIZE ? size : undefined;
}

function overLimit(path: string, size: number | undefined): ClientError {
	return new ClientError(
		`Blob content in this result exceeds the ${MAX_INLINE_BLOB_BYTES}-byte inline limit at "${path}"` +
			(size === undefined ? '' : ` (${size} bytes)`) +
			'. Leave the attribute out with get_attributes, request fewer rows with limit, or read the Blob over REST.'
	);
}

function unreadable(path: string, error: unknown): ServerError {
	const statusCode = (error as { statusCode?: number } | undefined)?.statusCode;
	harperLogger.warn(`MCP tool result: reading the Blob at "${path}" failed: ${(error as Error)?.message ?? error}`);
	return new ServerError(
		`The Blob at "${path}" could not be read${statusCode ? ` (status ${statusCode})` : ''}`,
		statusCode
	);
}

async function readBlob(blob: Blob, limit: number, path: string, signal: AbortSignal | undefined): Promise<Buffer> {
	signal?.throwIfAborted();
	let reader: ReadableStreamDefaultReader<Uint8Array>;
	try {
		reader = blob.stream().getReader();
	} catch (error) {
		throw unreadable(path, error);
	}
	const cancelOnAbort = () => {
		reader.cancel(signal!.reason).catch(() => {});
	};
	signal?.addEventListener('abort', cancelOnAbort, { once: true });
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		for (;;) {
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await reader.read();
			} catch (error) {
				signal?.throwIfAborted();
				throw unreadable(path, error);
			}
			signal?.throwIfAborted();
			if (chunk.done) break;
			length += chunk.value.byteLength;
			if (length > limit) throw overLimit(path, knownSize(blob));
			chunks.push(chunk.value);
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		signal?.removeEventListener('abort', cancelOnAbort);
	}
	return Buffer.concat(chunks, length);
}

class PendingBlob {
	blob: Blob;
	path: string;
	holder: Record<string, unknown> | unknown[] | undefined;
	key: string | number | undefined;
	constructor(blob: Blob, path: string) {
		this.blob = blob;
		this.path = path;
	}
}

/**
 * A tool result made ready for `JSON.stringify`: the same traversal stringify does (a binary value is
 * recognized before its `toJSON`, `toJSON(key)` runs once and its result is used, then own enumerable
 * keys, arrays by index), with every `Uint8Array` replaced by its base64 text. Containers are copied only
 * where something changed. Each Blob is left as a placeholder until `readBlobs`.
 */
export class PreparedResult {
	#root: { '': unknown };
	#blobs: PendingBlob[] | undefined;
	#ancestors = new Set<object>();
	#keys: Array<string | number> = [];

	constructor(value: unknown) {
		this.#root = this.#walkObject({ '': value }, false) as { '': unknown };
	}

	get value(): unknown {
		return this.#root[''];
	}

	#path(): string {
		let path = '';
		for (let index = 1; index < this.#keys.length; index++) {
			const key = this.#keys[index];
			path += typeof key === 'number' ? `[${key}]` : path ? `.${key}` : key;
		}
		return path;
	}

	#walk(value: unknown, key: string | number, applyToJSON: boolean): unknown {
		if (value === null || typeof value !== 'object') return value;
		if (value instanceof Uint8Array) return toBase64(value);
		if (value instanceof Blob) {
			const pending = new PendingBlob(value, this.#path());
			(this.#blobs ??= []).push(pending);
			return pending;
		}
		const toJSON = (value as { toJSON?: unknown }).toJSON;
		if (applyToJSON && typeof toJSON === 'function') {
			return this.#walk(toJSON.call(value, String(key)), key, false);
		}
		if (this.#ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
		this.#ancestors.add(value);
		try {
			// A hook's own result is serialized without calling its `toJSON`, so it must not keep one.
			const mustCopy = !applyToJSON && typeof toJSON === 'function';
			return Array.isArray(value) ? this.#walkArray(value, mustCopy) : this.#walkObject(value, mustCopy);
		} finally {
			this.#ancestors.delete(value);
		}
	}

	#walkArray(array: unknown[], mustCopy: boolean): unknown[] {
		let copy = mustCopy ? Array.from(array) : undefined;
		for (let index = 0; index < array.length; index++) {
			const element = array[index];
			this.#keys.push(index);
			const result = this.#walk(element, index, true);
			this.#keys.pop();
			if (result === element) continue;
			(copy ??= Array.from(array))[index] = result;
			if (result instanceof PendingBlob) {
				result.holder = copy;
				result.key = index;
			}
		}
		return copy ?? array;
	}

	#walkObject(object: object, mustCopy: boolean): object {
		const keys = Object.keys(object);
		let copy: Record<string, unknown> | undefined;
		for (let index = 0; index < keys.length; index++) {
			const key = keys[index];
			const original = (object as Record<string, unknown>)[key];
			this.#keys.push(key);
			const result = this.#walk(original, key, true);
			this.#keys.pop();
			if (copy === undefined) {
				if (result === original && !mustCopy) continue;
				copy = {};
				for (let earlier = 0; earlier < index; earlier++) {
					const earlierValue = (object as Record<string, unknown>)[keys[earlier]];
					if (typeof earlierValue !== 'function') setOwn(copy, keys[earlier], earlierValue);
				}
			}
			if (typeof result === 'function') continue;
			setOwn(copy, key, result);
			if (result instanceof PendingBlob) {
				result.holder = copy;
				result.key = key;
			}
		}
		return copy ?? (mustCopy ? {} : object);
	}

	/**
	 * Replace each Blob placeholder with the base64 of its content, one Blob at a time, refusing before any
	 * read when the known sizes already pass `MAX_INLINE_BLOB_BYTES` and stopping a read that would.
	 */
	async readBlobs(signal?: AbortSignal): Promise<unknown> {
		const blobs = this.#blobs;
		if (!blobs) return this.value;
		let knownTotal = 0;
		for (const pending of blobs) {
			const size = knownSize(pending.blob);
			if (size !== undefined && (knownTotal += size) > MAX_INLINE_BLOB_BYTES) throw overLimit(pending.path, size);
		}
		let remaining = MAX_INLINE_BLOB_BYTES;
		for (const pending of blobs) {
			const bytes = await readBlob(pending.blob, remaining, pending.path, signal);
			remaining -= bytes.length;
			const encoded = bytes.toString('base64');
			if (Array.isArray(pending.holder)) pending.holder[pending.key as number] = encoded;
			else setOwn(pending.holder!, pending.key as string, encoded);
		}
		return this.value;
	}
}
