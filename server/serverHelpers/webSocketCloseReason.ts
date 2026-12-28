import { STATUS_CODES } from 'node:http';
import { ClientError } from '../../utility/errors/hdbError.ts';
import { errorToString } from '../../utility/logging/harper_logger.ts';

// A close frame's payload is at most 125 bytes, two of which are the status code, and `ws` throws a
// RangeError past that (node_modules/ws/lib/sender.js). The close sites are reached from a
// rejection handler, where such a throw would surface as an unhandled rejection rather than a failed
// close, so a message Harper does not control — a `server.getUser` override's, for instance — must be
// bounded before it gets there.
const MAX_CLOSE_REASON_BYTES = 123;

/** Bounds `text` to what a close frame accepts, truncating on a code-point boundary. */
export function toCloseReason(text: unknown): string {
	// errorToString passes a thrown object's toString() result through, whatever its type
	const reason = typeof text === 'string' ? text : '';
	// a UTF-16 code unit never encodes to fewer than one byte, so an over-long string is over the byte
	// limit too — testing that first keeps an unbounded message off byteLength's whole-string scan
	if (reason.length <= MAX_CLOSE_REASON_BYTES && Buffer.byteLength(reason, 'utf8') <= MAX_CLOSE_REASON_BYTES)
		return reason;
	let bytes = 0;
	let end = 0;
	// iterating the string yields whole code points, so a surrogate pair is never split
	for (const character of reason) {
		const size = Buffer.byteLength(character, 'utf8');
		if (bytes + size > MAX_CLOSE_REASON_BYTES) break;
		bytes += size;
		end += character.length;
	}
	return reason.slice(0, end);
}

/** The HTTP status an error declares, or 0: a resource can throw any object, one whose reads throw included. */
export function declaredStatus(error: any): number {
	try {
		return Number(error?.statusCode ?? error?.status) || 0;
	} catch {
		return 0;
	}
}

/**
 * The close reason a failed connection's client gets, by the rule `errorBeforeHeaders` (`server/http.ts`) applies to
 * an HTTP error body: the class name, which is its public error code, then the message of an error written for the
 * client (a `ClientError`, or one setting `expose: true`), else its HTTP status's text, since other errors' messages
 * (a blob or filesystem error) can name a server path. `declared` is that status, as the caller read it for the close
 * code, so that the two agree.
 */
export function closeReasonForError(error: any, declared = declaredStatus(error)): string {
	let exposed = false;
	const status = Number.isInteger(declared) && declared >= 400 && declared <= 599 ? declared : 500;
	let name = 'Error';
	try {
		const constructorName = typeof error === 'object' ? error?.constructor?.name : undefined;
		if (typeof constructorName === 'string' && constructorName) name = constructorName;
		exposed = Boolean(error?.expose ?? error instanceof ClientError);
	} catch {
		exposed = false;
	}
	if (exposed) return toCloseReason(errorToString(error));
	return toCloseReason(`${name}: ${STATUS_CODES[status] ?? STATUS_CODES[500]}`);
}
