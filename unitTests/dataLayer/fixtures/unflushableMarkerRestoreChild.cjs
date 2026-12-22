'use strict';

// Preloaded (--require) into a real restore child. Just before it announces the purge, it takes read
// permission off the marker's directory: renaming an entry into it still works, but flushing it, which
// opens it for reading, fails.
const { chmodSync } = require('node:fs');

if (process.env.HARPER_RESTORE_CHILD_SPEC && process.send) {
	const send = process.send.bind(process);
	process.send = (message, ...rest) => {
		if (message?.type === 'destroying') chmodSync(process.env.HARPER_UNFLUSHABLE_MARKER_DIR, 0o300);
		return send(message, ...rest);
	};
}
