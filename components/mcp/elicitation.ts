import { ClientError } from '../../utility/errors/hdbError.ts';
import { isLoopbackHostname } from '../../security/challengeUrl.ts';
import type { JsonRpcErrorObject } from './jsonrpc.ts';
import type { ToolResult } from './toolRegistry.ts';

const MAX_URL_LENGTH = 2048;

/** The MCP 2025-11-25 `URLElicitationRequiredError` code. */
export const URL_ELICITATION_REQUIRED_CODE = -32042;

/** One step the person completes in a browser before the tool call can succeed. */
export interface UrlElicitation {
	/** Unique within one error. */
	elicitationId: string;
	/** Absolute `https`, or `http` for a loopback host. */
	url: string;
	message: string;
}

// Not `instanceof`: an application may load its own copy of this module.
const URL_ELICITATION_BRAND = Symbol.for('harper.mcp.urlElicitationRequired');

/**
 * Thrown by an application `mcpTools` method that needs the person to open one or more URLs before it can finish.
 * The client retries the call afterwards, so the method must check its own state again on every call. The constructor
 * throws a `TypeError` for an entry Harper would not send. Anywhere else it is an ordinary 403 `ClientError`.
 */
export class UrlElicitationRequiredError extends ClientError {
	readonly elicitations: readonly Readonly<UrlElicitation>[];
	constructor(elicitations: UrlElicitation | readonly UrlElicitation[], message?: string) {
		const normalized = normalizeUrlElicitations(elicitations);
		if (message !== undefined && (typeof message !== 'string' || message.length === 0)) {
			throw new TypeError('UrlElicitationRequiredError message must be a non-empty string when given');
		}
		super(message ?? defaultMessage(normalized.length), 403);
		this.elicitations = normalized;
	}
}
Object.defineProperty(UrlElicitationRequiredError.prototype, URL_ELICITATION_BRAND, { value: true });

function defaultMessage(count: number): string {
	return `URL elicitation${count > 1 ? 's' : ''} required`;
}

/** Validate a tool's elicitations into frozen copies, or throw a `TypeError` naming the first problem. */
export function normalizeUrlElicitations(value: unknown): readonly Readonly<UrlElicitation>[] {
	const list: unknown[] = Array.isArray(value) ? value : [value];
	if (list.length === 0) throw new TypeError('UrlElicitationRequiredError needs at least one elicitation');
	const seen = new Set<string>();
	const normalized: UrlElicitation[] = [];
	// An index loop, not `map`: `map` skips the holes of a sparse array, which would reach the wire as `null`.
	for (let index = 0; index < list.length; index++) {
		const entry = list[index];
		const label = `elicitations[${index}]`;
		if (!entry || typeof entry !== 'object') throw new TypeError(`${label} must be an object`);
		const { elicitationId, url, message } = entry as Record<string, unknown>;
		if (typeof elicitationId !== 'string' || elicitationId.length === 0) {
			throw new TypeError(`${label}.elicitationId must be a non-empty string`);
		}
		if (seen.has(elicitationId)) throw new TypeError(`${label}.elicitationId repeats '${elicitationId}'`);
		seen.add(elicitationId);
		const urlProblem = elicitationUrlProblem(url);
		if (urlProblem) throw new TypeError(`${label}.url ${urlProblem}`);
		if (typeof message !== 'string' || message.length === 0) {
			throw new TypeError(`${label}.message must be a non-empty string`);
		}
		normalized.push(Object.freeze({ elicitationId, url: url as string, message }));
	}
	return Object.freeze(normalized);
}

function elicitationUrlProblem(value: unknown): string | undefined {
	const required = 'must be an absolute https URL (http only for a loopback host)';
	if (typeof value !== 'string' || value.length === 0) return required;
	if (value.length > MAX_URL_LENGTH) return `must be at most ${MAX_URL_LENGTH} characters`;
	// URL parsing drops tabs and newlines, trims spaces and reads `\` as `/`, and invisible or bidi characters can
	// disguise a path, so a client could show one URL and open another.
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x21 || code > 0x7e) return 'must contain only printable ASCII (percent-encode anything else)';
		if (code === 0x5c) return 'must not contain a backslash';
	}
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return required;
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) return required;
	if (url.username || url.password) return 'must not carry credentials';
	// `https:host` parses, but a client that resolves the raw string can read it as a relative path
	const authority = url.protocol.length + 2;
	if (value.slice(url.protocol.length, authority) !== '//' || value[authority] === '/') return required;
	// the raw authority must be the canonical host (`127.1`, `%2E`, `127.0.0.1.` and `:0443` parse, but another client
	// may read them otherwise)
	let authorityEnd = authority;
	while (authorityEnd < value.length && !'/?#'.includes(value[authorityEnd])) authorityEnd++;
	if (value.slice(authority, authorityEnd).toLowerCase() !== url.host) return 'must spell its host in canonical form';
	return undefined;
}

export function isUrlElicitationRequired(err: unknown): boolean {
	try {
		return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[URL_ELICITATION_BRAND] === true;
	} catch {
		return false; // a revoked Proxy or a throwing getter
	}
}

type ThrownUrlElicitation =
	{ ok: true; message: string; elicitations: readonly Readonly<UrlElicitation>[] } | { ok: false; problem: string };

/**
 * Read a thrown URL elicitation, validating it again: its fields are plain properties a tool could have replaced
 * after construction. `undefined` when `err` is not one. Never throws.
 */
export function readUrlElicitationRequired(err: unknown): ThrownUrlElicitation | undefined {
	if (!isUrlElicitationRequired(err)) return undefined;
	try {
		const { elicitations: raw, message: rawMessage } = err as { elicitations?: unknown; message?: unknown };
		const elicitations = normalizeUrlElicitations(raw);
		const message =
			typeof rawMessage === 'string' && rawMessage.length > 0 ? rawMessage : defaultMessage(elicitations.length);
		return { ok: true, message, elicitations };
	} catch (problem) {
		let text = 'unreadable elicitation';
		try {
			text = String((problem as Error)?.message ?? problem);
		} catch {}
		return { ok: false, problem: text };
	}
}

/** True when the client declared `elicitation.url` at `initialize`. `elicitation: {}` is form mode only. */
export function clientSupportsUrlElicitation(clientCapabilities: Record<string, unknown> | undefined): boolean {
	const elicitation = clientCapabilities?.elicitation;
	if (!elicitation || typeof elicitation !== 'object') return false;
	const url = (elicitation as Record<string, unknown>).url;
	return !!url && typeof url === 'object' && !Array.isArray(url);
}

export function urlElicitationDelivery(
	setting: unknown,
	stateless: boolean,
	clientCapabilities: Record<string, unknown> | undefined
): 'error' | 'result' {
	if (setting === 'result') return 'result';
	if (stateless) return setting === 'error' ? 'error' : 'result';
	return clientSupportsUrlElicitation(clientCapabilities) ? 'error' : 'result';
}

export function urlElicitationErrorObject(
	message: string,
	elicitations: readonly Readonly<UrlElicitation>[]
): JsonRpcErrorObject {
	return {
		code: URL_ELICITATION_REQUIRED_CODE,
		message,
		data: {
			elicitations: elicitations.map(({ elicitationId, url, message }) => ({
				mode: 'url',
				elicitationId,
				url,
				message,
			})),
		},
	};
}

export function urlElicitationFallbackResult(
	toolName: string,
	message: string,
	elicitations: readonly Readonly<UrlElicitation>[]
): ToolResult {
	const payload = {
		kind: 'url_elicitation_required',
		tool: toolName,
		message,
		nextStep:
			'Show the person each url below with its message and ask them to open it in their browser. ' +
			'Call this tool again once they say they have finished.',
		elicitations: elicitations.map(({ elicitationId, url, message }) => ({ elicitationId, url, message })),
	};
	return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

/** The audit log keeps each URL without its query string or fragment. */
export function auditedElicitations(
	elicitations: readonly Readonly<UrlElicitation>[]
): Array<{ elicitationId: string; url: string }> {
	return elicitations.map(({ elicitationId, url }) => {
		const parsed = new URL(url);
		return { elicitationId, url: `${parsed.origin}${parsed.pathname}` };
	});
}
