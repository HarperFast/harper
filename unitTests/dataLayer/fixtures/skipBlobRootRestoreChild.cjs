'use strict';

// Preloaded (--require) into a real restore child. Its swap skips blob root 0 and installs every other part,
// as a regression in the swap's loop would, while the staged record stays whole. It writes the file named by
// HARPER_SKIP_BLOB_ROOT_FILE once the swap is replaced, so a test can tell the regression was injected.
const { writeFileSync } = require('node:fs');

if (process.env.HARPER_RESTORE_CHILD_SPEC && process.send) {
	process.on('message', (message) => {
		if (message?.type !== 'authorize' || message.command !== 'apply-and-prove') return;
		const staging = require('#js/dataLayer/archiveStaging');
		const applyStagedSwap = staging.applyStagedSwap;
		staging.applyStagedSwap = (record) =>
			applyStagedSwap({ ...record, parts: record.parts.filter((part) => part.index !== 0) });
		writeFileSync(process.env.HARPER_SKIP_BLOB_ROOT_FILE, String(process.pid));
	});
}
