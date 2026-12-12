// RFC 7230 token characters, the grammar of a Sec-WebSocket-Protocol value (RFC 6455 section 4.1)
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const OPTIONAL_WHITESPACE = /^[ \t]+|[ \t]+$/g;

/** The subprotocols a `server.ws()` registration names, checked so a handshake can only ever answer a valid token. */
export function registeredProtocolTokens(subProtocol: string | readonly string[] | undefined): string[] {
	if (subProtocol === undefined) return [];
	const tokens = typeof subProtocol === 'string' ? [subProtocol] : subProtocol;
	for (const token of tokens) {
		if (typeof token !== 'string' || !TOKEN.test(token)) {
			throw new TypeError(`WebSocket subProtocol ${JSON.stringify(token)} is not a valid protocol token`);
		}
	}
	return [...tokens];
}

/**
 * The tokens a client offered, in its order of preference, read from all its header lines; `undefined` for an
 * offer the `ws` library refuses (an empty, invalid or repeated token), so both transports refuse it.
 */
export function offeredProtocols(header: string | readonly string[] | undefined): string[] | undefined {
	if (header === undefined) return [];
	const offered = new Set<string>();
	for (const line of typeof header === 'string' ? [header] : header) {
		for (const token of line.split(',')) {
			// optional whitespace is space and tab only, as ws reads it: trim() would also strip what ws refuses
			const trimmed = token.replace(OPTIONAL_WHITESPACE, '');
			if (!TOKEN.test(trimmed) || offered.has(trimmed)) return undefined;
			offered.add(trimmed);
		}
	}
	return [...offered];
}

/**
 * The subprotocol a handshake answers: the first offered token a handler on the port registered, else the
 * first offered token, so the answer is always one token.
 */
export function selectProtocol(offered: Iterable<string>, registered: ReadonlySet<string>): string | undefined {
	let first: string | undefined;
	for (const token of offered) {
		if (registered.has(token)) return token;
		first ??= token;
	}
	return first;
}
