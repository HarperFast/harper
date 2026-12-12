import * as uws from '../dist/index.js';
import { connect } from 'node:net';

export { uws };

/**
 * Sends `body` with tryEnd a piece at a time and stops at the first send that backs up. Winsock takes
 * a whole non-blocking send while little is queued, however large, so one tryEnd of the body can
 * finish the response there.
 */
export function tryEndBackedUp(res: uws.HttpResponse, body: Buffer, pieces = 4): [boolean, boolean] {
	const size = Math.ceil(body.length / pieces);
	let result: [boolean, boolean];
	do {
		const offset = res.getWriteOffset();
		result = res.tryEnd(body.subarray(offset, offset + size), body.length);
	} while (result[0] && !result[1]);
	return result;
}

/** Writes `body` a piece at a time and stops at the first write that backs up, as `tryEndBackedUp` does. */
export function writeBackedUp(res: uws.HttpResponse, body: Buffer, pieces = 4): boolean {
	const size = Math.ceil(body.length / pieces);
	for (let offset = 0; offset < body.length; offset += size) {
		if (!res.write(body.subarray(offset, offset + size))) {
			return false;
		}
	}
	return true;
}

/** Sends `body` as binary messages a piece at a time until some of it stays queued; returns the bytes sent. */
export function sendBackedUp(ws: uws.WebSocket<any>, body: Buffer, pieces = 4): number {
	const size = Math.ceil(body.length / pieces);
	let sent = 0;
	while (sent < body.length && ws.getBufferedAmount() === 0) {
		ws.send(body.subarray(sent, sent + size), true);
		sent += Math.min(size, body.length - sent);
	}
	return sent;
}

/** Starts listening on an ephemeral loopback port. */
export function listen(app: uws.TemplatedApp): Promise<{ port: number; socket: uws.ListenSocket }> {
	return new Promise((resolve, reject) => {
		app.listen('127.0.0.1', 0, (socket) => {
			if (socket === false) {
				reject(new Error('listen failed'));
				return;
			}
			resolve({ port: uws.us_socket_local_port(socket)!, socket });
		});
	});
}

/** Polls until `condition` holds, failing after `timeoutMs`. */
export async function waitFor(condition: () => boolean, timeoutMs = 5000, state?: () => string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`condition not met within ${timeoutMs} ms: ${condition}${state ? ` (${state()})` : ''}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/**
 * Sends raw bytes and collects the reply until the server closes the connection, `until` matches
 * what arrived, or `holdMs` passes (then the client disconnects).
 */
export function rawRequest(
	port: number,
	text: string,
	{ until, holdMs = 2000 }: { until?: RegExp; holdMs?: number } = {}
): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1', () => socket.write(text));
		let data = '';
		const finish = () => {
			clearTimeout(timer);
			socket.destroy();
			resolve(data);
		};
		const timer = setTimeout(finish, holdMs);
		socket.on('data', (chunk) => {
			data += chunk;
			if (until?.test(data)) {
				finish();
			}
		});
		socket.on('end', finish);
		socket.on('error', reject);
	});
}
