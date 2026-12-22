'use strict';

// Preloaded (--require) into a real restore child: its swap skips blob root 0, as a regression in the
// swap's loop would, with the staged record whole. HARPER_SKIP_BLOB_ROOT_FILE says the patch took.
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
