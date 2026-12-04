'use strict';

// Preloaded (--require) into a real restore child: its exit never finishes, as when a native teardown
// at exit waits on something that will not come. It records its pid so a test can see it killed.
const { writeFileSync } = require('node:fs');

if (process.env.HARPER_RESTORE_CHILD_SPEC && process.send) {
	writeFileSync(process.env.HARPER_STALLED_CHILD_PID_FILE, String(process.pid));
	process.on('exit', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));
}
