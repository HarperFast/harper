'use strict';
// A log's committed head (`getStats().lastCommittedPosition`) is what `getLogHeads()` reads, and a plugin reads current
// state after it: every transaction below a head another thread committed must already be visible to that read.
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { RocksDatabase } = require('@harperfast/rocksdb-js');

const WRITER = `
const { workerData, parentPort } = require('node:worker_threads');
const { RocksDatabase } = require('@harperfast/rocksdb-js');
const db = new RocksDatabase(workerData.path).open();
(async () => {
	for (let i = 1; i <= workerData.count; i++) {
		await db.transaction(async (txn) => {
			txn.useLog('visibility').addEntry(Buffer.from(String(i)));
			txn.putSync('counter', i);
		});
	}
	db.close();
	parentPort.postMessage('done');
})();
`;

describe('Transaction log committed head visibility', function () {
	this.timeout(60000);
	let path;
	let db;
	before(() => {
		path = mkdtempSync(join(tmpdir(), 'log-head-visibility-'));
		db = new RocksDatabase(path).open();
	});
	after(() => {
		db?.close();
		rmSync(path, { recursive: true, force: true });
	});

	it('shows every transaction below a head committed on another thread to a read started after it', async () => {
		const count = 3000;
		const log = db.useLog('visibility');
		const worker = new Worker(WRITER, {
			eval: true,
			workerData: { path, count },
			env: { ...process.env },
		});
		let done = false;
		let writerError;
		const finished = new Promise((resolve) => {
			worker.on('message', () => resolve());
			worker.on('error', (error) => {
				writerError = error;
				resolve();
			});
		}).then(() => (done = true));
		let checks = 0;
		// a failed check must not leave the writer running into a directory `after` removes
		try {
			let from = log.getStats().lastCommittedPosition;
			while (!done) {
				const head = log.getStats().lastCommittedPosition;
				if (!head || !from) {
					from ??= head;
					await new Promise((resolve) => setImmediate(resolve));
					continue;
				}
				// the state read starts after the head was read
				const visible = db.getSync('counter') ?? 0;
				// the last transaction below the head, read forward from the previous head
				const reader = log.query({ startPosition: from });
				let below = 0;
				for (;;) {
					const position = reader.position;
					if (
						position.sequence > head.sequence ||
						(position.sequence === head.sequence && position.offset >= head.offset)
					)
						break;
					const { value, done: ended } = reader.next();
					if (ended) break;
					below = Number(value.data.toString());
				}
				reader.close?.();
				if (below) {
					checks++;
					assert(visible >= below, `transaction ${below} is below the head but the state read saw ${visible}`);
				}
				from = head;
				await new Promise((resolve) => setImmediate(resolve));
			}
			await finished;
			if (writerError) throw writerError;
		} finally {
			await worker.terminate();
		}
		assert(checks > 50, `only ${checks} heads were checked while the writer ran`);
	});
});
