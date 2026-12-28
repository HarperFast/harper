'use strict';

// Mode 0300 keeps renaming into the marker's directory working but fails its flush, which opens it for reading.
const { chmodSync } = require('node:fs');

if (process.env.HARPER_RESTORE_CHILD_SPEC && process.send) {
	const markerDir = process.env.HARPER_UNFLUSHABLE_MARKER_DIR;
	if (!markerDir) throw new Error('unflushableMarkerRestoreChild.cjs needs HARPER_UNFLUSHABLE_MARKER_DIR');
	const send = process.send.bind(process);
	process.send = (message, ...rest) => {
		if (message?.type === 'destroying') chmodSync(markerDir, 0o300);
		return send(message, ...rest);
	};
}
