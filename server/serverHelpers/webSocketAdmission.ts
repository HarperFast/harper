// What a WebSocket peer may send before the server has decided whether to serve it. Until then the
// frames belong to nobody: they are held for a principal that may not exist.
export const PRE_VERDICT_MAX_BYTES = 4 * 1024 * 1024;
export const PRE_VERDICT_MAX_FRAMES = 1024;
// A refused peer gets this long to answer the close frame, and may send this much while it does.
export const REFUSED_CLOSE_GRACE_MS = 2000;
export const REFUSED_MAX_DISCARDED_BYTES = 64 * 1024;

export const WEBSOCKET_INVALID_PAYLOAD = 1007;
export const WEBSOCKET_MESSAGE_TOO_BIG = 1009;
export const PRE_VERDICT_LIMIT_REASON = 'Too much data was sent before the connection was accepted';

const WEBSOCKET_CLOSED = 3;

/** Returns a function that takes each pre-verdict frame's length and returns false once the budget is spent. */
export function preVerdictBudget(): (frameLength: number) => boolean {
	let bytes = 0;
	let frames = 0;
	return (frameLength) => (bytes += frameLength) <= PRE_VERDICT_MAX_BYTES && ++frames <= PRE_VERDICT_MAX_FRAMES;
}

/**
 * Closes a connection the server will not serve and stops taking its frames. `ws` keeps reading until
 * the peer answers the close frame, for up to its 30 s close timeout, so a peer that ignores the close
 * is cut off instead: after a short grace, or as soon as it has sent more than a client that had frames
 * in flight would.
 */
export function refuseWebSocket(ws: any, onMessage: (...args: any[]) => void, code?: number, reason?: string): void {
	ws.removeListener('message', onMessage);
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
