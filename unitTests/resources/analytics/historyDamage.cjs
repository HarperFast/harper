'use strict';

const { decodeBlock } = require('#src/resources/analytics/historyBlock');

/** Passes the bytes of each entry appended to `tier` through `change` before they reach the log. */
function changeAppends(store, tier, change) {
	const { transaction } = store.db;
	store.db.transaction = function (work, ...rest) {
		const changed = (txn, attempt) =>
			work(
				{
					logWritten: () => txn.logWritten?.(),
					setTimestamp: (key) => txn.setTimestamp(key),
					useLog: (name) => ({
						addEntry: (bytes) => txn.useLog(name).addEntry(name === tier ? change(bytes) : bytes),
					}),
				},
				attempt
			);
		return transaction.call(this, changed, ...rest);
	};
	return () => (store.db.transaction = transaction);
}

/** Where the first block starts in an entry's bytes: a block opens with its version, then its series count. */
function blockOffset(bytes) {
	for (let at = 0; at < bytes.length - 2; at++) {
		if (bytes[at] !== 1) continue;
		try {
			if (decodeBlock(bytes.subarray(at)).columns.length) return at;
		} catch {}
	}
	throw new Error('no block found');
}

/** An entry's bytes with its first block's version changed, so that block alone cannot be decoded. */
function damageFirstBlock(bytes) {
	const damaged = Buffer.from(bytes);
	damaged[blockOffset(damaged)] = 0xff;
	return damaged;
}

module.exports = { changeAppends, damageFirstBlock };
