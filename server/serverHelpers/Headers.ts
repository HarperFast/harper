/**
 * Fast implementation of standard Headers
 */
export class Headers extends Map<string, [string, string | string[]]> {
	constructor(init?: Headers | HeadersInit) {
		if (init) {
			if ((init as any)[Symbol.iterator]) {
				super(init as any);
			} else {
				super();
				for (const name in init) this.set(name, init[name]);
			}
		} else super();
	}
	set(name, value) {
		if (typeof name !== 'string') name = '' + name;
		if (Array.isArray(value)) {
			// Ensure all array elements are strings
			value = value.map((v) => (typeof v === 'string' ? v : '' + v));
		} else if (typeof value !== 'string') {
			value = '' + value;
		}
		return super.set(name.toLowerCase(), [name, value]);
	}
	// @ts-ignore
	get(name) {
		if (typeof name !== 'string') name = '' + name;
		return super.get(name.toLowerCase())?.[1];
	}
	has(name) {
		if (typeof name !== 'string') name = '' + name;
		return super.has(name.toLowerCase());
	}
	delete(name) {
		if (typeof name !== 'string') name = '' + name;
		return super.delete(name.toLowerCase());
	}
	setIfNone(name, value) {
		if (typeof name !== 'string') name = '' + name;
		if (typeof value !== 'string') value = '' + value;
		const lowerName = name.toLowerCase();
		if (!super.has(lowerName)) return super.set(lowerName, [name, value]);
	}
	append(name: any, value: any, commaDelimited?: any) {
		if (typeof name !== 'string') name = '' + name;
		if (typeof value !== 'string') value = '' + value;
		const lowerName = name.toLowerCase();
		const existing = super.get(lowerName);
		if (existing) {
			const existingValue = existing[1];
			if (commaDelimited)
				value = (typeof existingValue === 'string' ? existingValue : (existingValue as any).join(', ')) + ', ' + value;
			else if (typeof existingValue === 'string') value = [existingValue, value];
			else {
				(existingValue as any).push(value);
				return;
			}
		}
		return super.set(lowerName, [name, value]);
	}
	// @ts-expect-error return type differs from Map
	[Symbol.iterator]() {
		return super.values()[Symbol.iterator]();
	}
}

/**
 * The headers that bring a browser its session. They stay with the request until the server writes the head of the
 * response, and never go onto the response itself: an application can answer every request with one object, or keep its
 * answers in a cache, while a session belongs to one browser.
 */
export class SessionHeaders {
	/** Never changed, only replaced, so that an update that fails can put back the earlier ones. */
	headers: Headers | undefined;
	sent = false;
	// private, because the request holds this object, and an application can pass its request to JSON.stringify()
	#request: {
		readonly isAborted: boolean;
		readonly protocol: string;
		isWebSocket?: boolean;
		_nodeResponse?: { headersSent: boolean; stream?: { aborted: boolean } } | null;
	};

	constructor(request: SessionHeaders['request']) {
		this.#request = request;
	}

	/** The server's own, because middleware can pass on a copy or a wrapper of it. */
	get request() {
		return this.#request;
	}

	/** For the head that the server writes now, or for that of an error if it cannot write this one. */
	take(): Headers | undefined {
		this.sent = true;
		return this.headers?.size ? this.headers : undefined;
	}
}

/**
 * @param headers in the form that {@link toWriteHeadHeaders} returns
 * @param nodeResponse if it can have headers already, which those given to `writeHead` replace
 */
export function withSessionHeaders(headers: any, sessionHeaders: SessionHeaders | undefined, nodeResponse?: any): any {
	const added = sessionHeaders?.take();
	if (!added) return headers;
	const result = { ...headers }; // it can be the application's own object
	for (const [name, value] of added) {
		const lowerName = name.toLowerCase();
		let present = name;
		for (const key in result) if (key.toLowerCase() === lowerName) present = key; // Node can keep only the last one
		const existing = result[present] ?? nodeResponse?.getHeader(name);
		// a set, because an error's head can replace one for which they were staged
		result[present] = existing === undefined ? value : [...new Set([existing, value].flat())];
	}
	return result;
}

/**
 * Add a field-name token to the `Vary` response header, appending to (and de-duplicating against) any
 * existing value rather than overwriting it. Used to declare cache-partitioning dimensions (Origin,
 * Authorization, Cookie) so a shared cache/CDN keys the response correctly (#1518, #1565).
 */
export function addVaryHeader(
	headers: { get(name: string): any; set(name: string, value: string): any },
	token: string
) {
	const existing = headers.get('Vary');
	if (!existing) {
		headers.set('Vary', token);
		return;
	}
	const existingString = Array.isArray(existing) ? existing.join(', ') : existing;
	let covered = isAscii(token) ? asciiVaryCovers(existingString, token) : undefined;
	if (covered === undefined) covered = varyCovers(existingString, token.toLowerCase());
	if (!covered) headers.set('Vary', existingString + ', ' + token);
}

// a `Vary: *` already covers every dimension, and an exact token match is a no-op
function varyCovers(vary: string, lowerToken: string): boolean {
	for (const part of vary.split(',')) {
		const trimmed = part.trim().toLowerCase();
		if (trimmed === lowerToken || trimmed === '*') return true;
	}
	return false;
}

const ASTERISK = 42;

// Matches varyCovers for an ASCII token without the split/trim/lowercase temporaries. Once a part's ends are
// non-whitespace ASCII, trim() would remove nothing more, and only a part of the token's length can lowercase to
// it; a non-ASCII character at an end or in such a part returns undefined for the caller to fall back.
function asciiVaryCovers(vary: string, token: string): boolean | undefined {
	const length = vary.length;
	const tokenLength = token.length;
	let start = 0;
	while (start <= length) {
		let end = vary.indexOf(',', start);
		if (end === -1) end = length;
		let partStart = start;
		let partEnd = end;
		while (partStart < partEnd && isAsciiWhitespace(vary.charCodeAt(partStart))) partStart++;
		while (partEnd > partStart && isAsciiWhitespace(vary.charCodeAt(partEnd - 1))) partEnd--;
		const partLength = partEnd - partStart;
		if (partLength > 0 && (vary.charCodeAt(partStart) > 127 || vary.charCodeAt(partEnd - 1) > 127)) return undefined;
		if (partLength === 1 && vary.charCodeAt(partStart) === ASTERISK) return true;
		if (partLength === tokenLength) {
			let i = 0;
			for (; i < tokenLength; i++) {
				const code = vary.charCodeAt(partStart + i);
				if (code > 127) return undefined;
				if (asciiLower(code) !== asciiLower(token.charCodeAt(i))) break;
			}
			if (i === tokenLength) return true;
		}
		start = end + 1;
	}
	return false;
}

function isAscii(string: string): boolean {
	for (let i = 0; i < string.length; i++) if (string.charCodeAt(i) > 127) return false;
	return true;
}

function isAsciiWhitespace(code: number): boolean {
	return code === 32 || (code >= 9 && code <= 13);
}

function asciiLower(code: number): number {
	return code >= 65 && code <= 90 ? code + 32 : code;
}

export function appendHeader(headers, name, value, commaDelimited) {
	if (headers.append) {
		headers.append(name, value, commaDelimited);
	} else if (headers.set) {
		const existingValue = headers.get(name);
		if (existingValue) {
			if (commaDelimited)
				value = (typeof existingValue === 'string' ? existingValue : (existingValue as any).join(', ')) + ', ' + value;
			else if (typeof existingValue === 'string') value = [existingValue, value];
			else {
				(existingValue as any).push(value);
				return;
			}
		}
		return headers.set(name, value);
	} else {
		headers[name] = (headers[name] ? headers[name] + ', ' : '') + value;
	}
}

/**
 * Merge headers from source into target, ensuring that target is a Headers object, and avoiding any overwrite
 * of existing headers in target.
 * @param target
 * @param source
 */
export function mergeHeaders(target: any, source: Headers) {
	// ensure target is a Headers object, which could be this Headers class, the global.Headers, or even a Map, which is ok
	if (typeof target.set !== 'function' || typeof target.has !== 'function') target = new Headers(target);
	for (const [name, value] of source) {
		if (!target.has(name)) target.set(name, value);
		else if (name.toLowerCase() === 'set-cookie') {
			// Set-Cookie headers must NEVER be comma-delimited
			// If value is an array, append each one separately; otherwise append the single value
			const values = Array.isArray(value) ? value : [value];
			if (target.append) {
				for (const v of values) target.append(name, v);
			} else {
				// Fallback for Map or objects without append method
				// We know existing exists because we're in the else-if branch (target.has(name) is true)
				const existing = target.get(name);
				const newValue = Array.isArray(existing) ? [...existing, ...values] : [existing, ...values];
				target.set(name, newValue);
			}
		}
	}
	return target;
}

/**
 * Normalize a response's headers into the form `ServerResponse.writeHead` accepts.
 *
 * `writeHead`'s array form is a FLAT `[name, value, name, value]` list, not a list of tuples — so an
 * iterable of `[name, value]` pairs (a `Headers`/`Map`) must be turned into an object. Passing
 * `Array.from(headers)` (nested `[[name, value], …]`) makes Node read a tuple as a header name and throw
 * `TypeError: The "name" argument must be of type string. Received an instance of Array`.
 *
 * Multi-valued headers (notably `Set-Cookie`, which by spec retains its multiple values when iterating
 * a `Headers` object instead of being comma-joined) must be grouped into arrays rather than collapsed
 * via `Object.fromEntries` last-wins. `writeHead` accepts `{name: ['value1', 'value2']}` for that, and
 * emits the values as separate header lines on the wire. A plain object (or a falsy value, e.g. when
 * there are no headers) is returned unchanged.
 */
export function toWriteHeadHeaders(headers: any): any {
	if (!headers) return headers;
	if (!headers[Symbol.iterator]) return headers;
	const result: Record<string, string | string[]> = {};
	for (const [name, value] of headers) {
		const existing = result[name];
		if (existing === undefined) result[name] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else result[name] = [existing, value];
	}
	return result;
}

// RFC 9111 cache-scope directives; boundaries on both sides so a token like `public-foo` doesn't match.
export const SHARED_CACHE_OPTIN = /(^|[,\s])(public|s-maxage)($|[\s,;=])/i;
export const PRIVATE_SCOPE = /(^|[,\s])(private|no-store)($|[\s,;=])/i;

function headerValueString(value: unknown): string {
	if (value == null) return '';
	return Array.isArray(value) ? value.join(', ') : String(value);
}

/**
 * Folds the middleware chain's response headers into the headers a fallback server produced for the
 * same request.
 *
 * Bun and uWS construct a new response from legacy Fastify when the chain declines a request, so the
 * chain's credential-dependent cache policy must be merged explicitly. Fastify wins headers it set,
 * `Vary` is unioned, and private cache scope is re-applied unless the final response explicitly opts
 * into RFC 9111 shared caching with `public` or `s-maxage`.
 */
export function mergeChainHeadersIntoFallback<
	T extends {
		get(name: string): any;
		set(name: string, value: any): any;
		has(name: string): boolean;
		append?(name: string, value: any): any;
	},
>(chainHeaders: any, finalHeaders: T): T {
	if (!chainHeaders?.[Symbol.iterator]) return finalHeaders;
	const chainVary = headerValueString(chainHeaders.get('Vary'));
	const chainCacheControl = headerValueString(chainHeaders.get('Cache-Control'));
	for (const [name, value] of chainHeaders) {
		const lowerName = String(name).toLowerCase();
		if (lowerName === 'vary' || lowerName === 'cache-control') continue;
		if (finalHeaders.has(name)) {
			if (lowerName === 'set-cookie') {
				const existing = (finalHeaders as any).getSetCookie?.() ?? finalHeaders.get(name);
				const existingValues = new Set((Array.isArray(existing) ? existing : [existing]).map(String));
				const values = Array.isArray(value) ? value : [value];
				for (const single of values) {
					if (!existingValues.has(String(single))) appendHeader(finalHeaders, name, single, false);
				}
			}
			continue;
		}
		if (Array.isArray(value)) {
			for (const single of value) appendHeader(finalHeaders, name, single, lowerName !== 'set-cookie');
		} else finalHeaders.set(name, value);
	}
	for (const token of chainVary.split(',')) {
		const trimmed = token.trim();
		if (trimmed) addVaryHeader(finalHeaders as any, trimmed);
	}
	if (chainCacheControl) {
		const finalCacheControl = headerValueString(finalHeaders.get('Cache-Control'));
		if (!finalCacheControl) finalHeaders.set('Cache-Control', chainCacheControl);
		else if (
			PRIVATE_SCOPE.test(chainCacheControl) &&
			!PRIVATE_SCOPE.test(finalCacheControl) &&
			!SHARED_CACHE_OPTIN.test(finalCacheControl)
		)
			finalHeaders.set('Cache-Control', finalCacheControl + ', private');
	}
	return finalHeaders;
}

function nodeResponseHeaders(nodeResponse: any) {
	return {
		get: (name: string) => nodeResponse.getHeader(name),
		set: (name: string, value: any) => nodeResponse.setHeader(name, value),
		has: (name: string) => nodeResponse.hasHeader(name),
		append: (name: string, value: any, commaDelimited?: boolean) => {
			const existing = nodeResponse.getHeader(name);
			if (existing == null) return nodeResponse.setHeader(name, value);
			if (commaDelimited)
				return nodeResponse.setHeader(name, (Array.isArray(existing) ? existing.join(', ') : existing) + ', ' + value);
			return nodeResponse.setHeader(name, Array.isArray(existing) ? [...existing, value] : [existing, value]);
		},
	};
}

/** Not with `appendHeader`, which adds to the application's own array. */
export function stageSessionHeaders(nodeResponse: any, sessionHeaders: SessionHeaders | undefined): void {
	const headers = withSessionHeaders(undefined, sessionHeaders, nodeResponse);
	for (const name in headers) nodeResponse.setHeader(name, headers[name]);
}

export function applyWriteHeadHeaders(nodeResponse: any, headers: any): void {
	const suppliedHeaders = new Map<string, { name: string; value: any }>();
	const addHeader = (name: string, value: any) => {
		const key = String(name).toLowerCase();
		const supplied = suppliedHeaders.get(key);
		if (!supplied) {
			suppliedHeaders.set(key, { name, value });
			return;
		}
		const values = Array.isArray(supplied.value) ? supplied.value : [supplied.value];
		supplied.value = Array.isArray(value) ? values.concat(value) : values.concat([value]);
	};
	if (Array.isArray(headers)) {
		if (Array.isArray(headers[0])) {
			for (const [name, value] of headers) addHeader(name, value);
		} else {
			for (let i = 0; i + 1 < headers.length; i += 2) addHeader(headers[i], headers[i + 1]);
		}
	} else {
		for (const name of Object.keys(headers)) {
			const value = headers[name];
			if (value != null) addHeader(name, value);
		}
	}
	for (const { name, value } of suppliedHeaders.values()) nodeResponse.setHeader(name, value);
}

/**
 * Node's counterpart to the Bun and uWS fallback bridges: the chain's headers go onto the
 * `ServerResponse` before legacy Fastify runs, so a Fastify route that sets `Cache-Control` or `Vary`
 * replaces them outright and can make a credential-dependent response shared-cacheable (#1565).
 * Reconciliation therefore runs at `writeHead` — the last point the header set is still mutable, and
 * the one Node also routes implicit headers through — using the same policy as the other two bridges.
 */
export function bridgeChainHeadersToNodeResponse(
	chainHeaders: any,
	nodeResponse: any,
	sessionHeaders?: SessionHeaders
): void {
	if (chainHeaders?.[Symbol.iterator]) for (const [name, value] of chainHeaders) nodeResponse.setHeader(name, value);
	const originalWriteHead = nodeResponse.writeHead;
	nodeResponse.writeHead = function (statusCode: number, statusMessage?: any, headers?: any) {
		if (this.headersSent) return originalWriteHead.apply(this, arguments as any);
		if (statusMessage != null && typeof statusMessage !== 'string') {
			headers = statusMessage;
			statusMessage = undefined;
		}
		if (headers) applyWriteHeadHeaders(this, headers);
		mergeChainHeadersIntoFallback(chainHeaders, nodeResponseHeaders(this));
		stageSessionHeaders(this, sessionHeaders);
		return statusMessage === undefined
			? originalWriteHead.call(this, statusCode)
			: originalWriteHead.call(this, statusCode, statusMessage);
	};
}
