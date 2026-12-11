require('../testUtils');
const { parentPort } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
require('#src/server/serverHelpers/serverUtilities');

setupTestDBPath();
setMainIsWorker(true);
const Counters = table({
	table: 'WithKeysLockedCounters',
	database: 'test',
	attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
});
parentPort
	?.on('message', async (message) => {
		if (message?.type !== 'run') return;
		const { id, count } = message;
		try {
			const observed = [];
			for (let i = 0; i < count; i++) {
				observed.push(
					await Counters.withKeysLocked([id], async (context) => {
						const n = (await Counters.get(id, context))?.n ?? 0;
						await delay(1);
						await Counters.put({ id, n: n + 1 }, context);
						return n + 1;
					})
				);
			}
			parentPort.postMessage({ type: 'done', observed });
		} catch (error) {
			parentPort.postMessage({ type: 'error', message: error.message, stack: error.stack });
		}
	})
	.ref();
parentPort?.postMessage({ type: 'ready' });
