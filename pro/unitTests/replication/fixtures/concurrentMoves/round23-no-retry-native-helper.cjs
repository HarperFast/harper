exports.snapshot = (Records, id = 'retry-abort') => {
	const row = Records.primaryStore.getEntry(id);
	return {
		slot: row?.residencySlot,
		version: row?.version,
		flags: row?.metadataFlags,
		value: row?.value,
		indexes: Object.fromEntries(
			['region', 'zone', 'score'].map((name) => [
				name,
				[...Records.indices[name].getRange({})].filter((entry) => entry.value === id),
			])
		),
	};
};
exports.audit = (Records, options = {}) =>
	[...Records.auditStore.getRange({ start: 1, log: 0, ...options })]
		.filter((e) => e.tableId === Records.tableId && e.recordId === 'retry-abort')
		.map((e) => ({
			type: e.type,
			slot: e.residencySlot,
			version: e.version,
			txnLogKey: e.txnLogKey,
			endTxn: e.endTxn,
			value: e.getValue(Records.primaryStore),
		}));
/** Commits a PATCH over a base another node has since replaced, and returns what this node logged. */
exports.commitPatch = async (Records, { transaction, Transaction, setResidencyPlacementGuard }) => {
	const id = 'retry-abort';
	const start = Date.now();
	await transaction({ timestamp: start - 10_000 }, () =>
		Records.put(id, { id, region: 0, zone: 0, score: 1, body: 'original', other: 'original-other' })
	);
	const concurrentRecord = { id, region: 2, zone: 1, score: 2, body: 'concurrent', other: 'concurrent-other' };
	const submitted = process.env.PROBE_PATCH === 'body' ? { body: 'submitted' } : { score: 3, body: 'submitted' };
	const { commit: nativeCommit, abort: nativeAbort } = Transaction.prototype;
	const attempts = [],
		aborts = [];
	let originalId, error;
	Transaction.prototype.abort = function (...args) {
		aborts.push({ id: this.id });
		return nativeAbort.apply(this, args);
	};
	Transaction.prototype.commit = function (...args) {
		if (this.store?.db === Records.primaryStore.store.db) {
			attempts.push(this.id);
			originalId ??= this.id;
		}
		return nativeCommit.apply(this, args);
	};
	setResidencyPlacementGuard(() => {});
	try {
		try {
			await transaction({ timestamp: start }, () => Records.patch(id, submitted));
		} catch (e) {
			error = { statusCode: e.statusCode, retryable: e.retryable, code: e.code, message: e.message };
		}
		return {
			submitted,
			originalId,
			attempts,
			aborts,
			error,
			concurrentRecord,
			concurrent: { version: start - 1000 },
			primary: exports.snapshot(Records),
			committed: exports.audit(Records),
		};
	} finally {
		Transaction.prototype.commit = nativeCommit;
		Transaction.prototype.abort = nativeAbort;
		setResidencyPlacementGuard(undefined);
	}
};
