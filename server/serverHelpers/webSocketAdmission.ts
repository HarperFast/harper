// These count complete messages: the transport assembles a fragmented one first, bounded by its own maxPayload
// (server/http.ts). The pre-verdict byte bound also bounds the bytes an admitted connection leaves unread, except
// that one unread message is held whatever its size.
export const PRE_VERDICT_MAX_BYTES = 4 * 1024 * 1024;
export const PRE_VERDICT_MAX_FRAMES = 1024;
// An admitted connection's unread messages: above what Node's ws emits from one read before a reader can resume
// (10,923 empty masked frames in a 64 KiB TCP read, about 13,650 when TLS completes a buffered record), after the
// 1,024 held before admission.
export const UNREAD_MAX_FRAMES = 16 * PRE_VERDICT_MAX_FRAMES;
export const REFUSED_CLOSE_GRACE_MS = 2000;
export const REFUSED_MAX_DISCARDED_BYTES = 64 * 1024;

export const WEBSOCKET_INVALID_PAYLOAD = 1007;
export const WEBSOCKET_MESSAGE_TOO_BIG = 1009;
export const PRE_VERDICT_LIMIT_REASON = 'Too much data was sent before the connection was accepted';
export const UNDECODABLE_MESSAGE_REASON = 'A message could not be decoded';
export const UNREAD_LIMIT_REASON = 'Too much data was sent that the server has not read';

export const WEBSOCKET_OPEN = 1;
const WEBSOCKET_CLOSED = 3;

/** The returned function is given each pre-verdict frame's length, and returns false once the budget is spent. */
export function preVerdictBudget(): (frameLength: number) => boolean {
	let bytes = 0;
	let frames = 0;
	return (frameLength) => (bytes += frameLength) <= PRE_VERDICT_MAX_BYTES && ++frames <= PRE_VERDICT_MAX_FRAMES;
}

/**
 * Closes a connection the server is done with and stops taking its frames. `ws` keeps reading until
 * the peer answers the close frame, for up to its 30 s close timeout, so a peer that ignores the close
 * is cut off instead: after a short grace, or as soon as it has sent more than a client that had frames
 * in flight would.
 */
export function closeAndStopReading(
	ws: any,
	code?: number,
	reason?: string,
	onMessage?: (...args: any[]) => void
): void {
	if (onMessage) ws.removeListener('message', onMessage);
	if (code == null) ws.close();
	else ws.close(code, reason);
	if (ws.readyState === WEBSOCKET_CLOSED) return;
	let discardedBytes = 0;
	const discard = (body) => {
		discardedBytes += body?.length ?? 0;
		if (discardedBytes > REFUSED_MAX_DISCARDED_BYTES) ws.terminate();
	};
	const graceTimer = setTimeout(() => ws.terminate(), REFUSED_CLOSE_GRACE_MS);
	graceTimer.unref();
	ws.on('message', discard);
	ws.once('close', () => {
		clearTimeout(graceTimer);
		ws.removeListener('message', discard);
	});
}
