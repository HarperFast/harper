const { workerData } = require('node:worker_threads');
const { setupTestDBPath } = require('../testUtils');
const { resetDatabases } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

// A second thread that commits one write each time the test releases it. The test releases it from inside
// a chunk of the index build on the declaring thread, which waits there until the write has committed.
const { turn, done, failed, database, tableName, writes } = workerData ?? {};
if (turn) run();

async function run() {
	setupTestDBPath();
	setMainIsWorker(true);
	let Table;
	for (let step = 0; ; step++) {
		Atomics.wait(turn, 0, step);
		try {
			// loaded from the catalog once the index is declared, as a thread that handled the schema change is
			Table ??= resetDatabases()[database][tableName];
			const write = writes[step % writes.length];
			if (write.delete) await Table.delete(write.delete);
			else await Table.put(write.put);
		} catch (error) {
			console.error('the writer thread failed', error);
			Atomics.store(failed, 0, 1);
		}
		Atomics.store(done, 0, step + 1);
		Atomics.notify(done, 0);
	}
}
