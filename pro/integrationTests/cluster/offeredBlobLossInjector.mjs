/**
 * A `threads.preload` for the receiving node that deletes a blob file it has just agreed to reuse, before the record that
 * references it is stored. HARPER_TEST_LOSE_OFFERED_BLOB names a control file holding the path of the file to delete;
 * the control file is removed with it, so each one written loses one file.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { WebSocket } from 'ws';

const LIVE_BLOB_REUSE_RESULT = 157;
const controlFile = process.env.HARPER_TEST_LOSE_OFFERED_BLOB;

if (controlFile) {
	const send = WebSocket.prototype.send;
	WebSocket.prototype.send = function losingSend(data, ...rest) {
		// the encoding of a two-element array that starts with LIVE_BLOB_REUSE_RESULT
		if (data[0] === 0x92 && data[1] === 0xcc && data[2] === LIVE_BLOB_REUSE_RESULT && existsSync(controlFile)) {
			unlinkSync(readFileSync(controlFile, 'utf8'));
			unlinkSync(controlFile);
		}
		return send.call(this, data, ...rest);
	};
}
