import * as uws from '../dist/index.js';
import { connect } from 'node:net';

export { uws };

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
