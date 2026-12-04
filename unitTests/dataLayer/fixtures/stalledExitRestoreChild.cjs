'use strict';

// Preloaded (--require) into a real restore child: its exit never finishes.
const { writeFileSync } = require('node:fs');

if (process.env.HARPER_RESTORE_CHILD_SPEC && process.send) {
	writeFileSync(process.env.HARPER_STALLED_CHILD_PID_FILE, String(process.pid));
	const lateMessage = process.env.HARPER_STALLED_CHILD_LATE_MESSAGE;
	if (lateMessage) {
		const send = process.send.bind(process);
		process.send = (message, ...rest) =>
			send(message, ...(message?.type === 'result' ? [] : rest)) &&
			(message?.type !== 'result' || send({ type: lateMessage }, ...rest));
	}
	process.on('exit', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));
}
