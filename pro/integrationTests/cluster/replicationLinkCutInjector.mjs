/**
 * A `threads.preload` for the sending node that drops its replication link while blob bodies are in transit.
 * The test creates and removes two files in HARPER_TEST_LINK_CUT_DIR:
 *   holding — a blob whose body starts with `lost in transit` gets its first chunk to the peer and loses the rest,
 *             or loses its only chunk, while every other frame is delivered. Each such transfer leaves a
 *             `lost-<file id>` file.
 *   down    — every socket is destroyed without a close frame, and a new one is destroyed at its first send.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decode } from 'msgpackr';
import { WebSocket } from 'ws';

const BLOB_CHUNK = 146;
const LOST_BODY = Buffer.from('lost in transit');
const controlDir = process.env.HARPER_TEST_LINK_CUT_DIR;

if (controlDir) {
	const send = WebSocket.prototype.send;
	const lostTransfers = new Map();
	const isDown = () => existsSync(join(controlDir, 'down'));
	const blobChunkOf = (data) => {
		// the encoding of a three-element array that starts with BLOB_CHUNK
		if (typeof data === 'string' || data[0] !== 0x93 || data[1] !== 0xcc || data[2] !== BLOB_CHUNK) return undefined;
		const [, { fileId, finished }, body] = decode(data);
		return { fileId, finished, body };
	};
	WebSocket.prototype.send = function cuttableSend(data, ...rest) {
		if (this.readyState > WebSocket.OPEN) return send.call(this, data, ...rest);
		if (!lostTransfers.has(this)) {
			lostTransfers.set(this, new Set());
			this.once('close', () => lostTransfers.delete(this));
		}
		if (isDown()) return void this._socket?.destroy();
		const chunk = blobChunkOf(data);
		if (chunk) {
			const lost = lostTransfers.get(this);
			if (lost.has(chunk.fileId)) return;
			if (existsSync(join(controlDir, 'holding')) && LOST_BODY.equals(chunk.body.subarray(0, LOST_BODY.length))) {
				lost.add(chunk.fileId);
				writeFileSync(join(controlDir, `lost-${chunk.fileId}`), '');
				if (chunk.finished) return;
			}
		}
		return send.call(this, data, ...rest);
	};
	setInterval(() => {
		if (isDown()) for (const socket of lostTransfers.keys()) socket._socket?.destroy();
	}, 20).unref();
}
