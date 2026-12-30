'use strict';

const { parentPort, threadId, workerData } = require('node:worker_threads');

if (parentPort && workerData?.name) run();

function run() {
	const { CONTROL_TYPE, MESSAGE_TYPE } = require('./indexHandoffWorkers.js');
	const { setupTestDBPath } = require('../testUtils');
	const { resetDatabases } = require('#src/resources/databases');
	const { trackOutstandingCommit } = require('#src/resources/DatabaseTransaction');
	const { broadcastToEveryThread, onMessageByType, setMainIsWorker } = require('#src/server/threads/manageThreads');
	require('#src/server/threads/itc');
	const { DATABASE, failFinishedReloads, rowId, vectorOf } = require('./indexHandoffFixture.js');

	let writing = false;
	let releaseCommit;
	let releaseFence;
	// This thread never declares the table: it knows only what the catalog and the schema messages tell it.
	const tableNamed = (name) => resetDatabases()[DATABASE][name];
	const opened = new Map();
	const commands = {
		open: ({ table }) => void opened.set(table, tableNamed(table)),
		// through the handle this thread already holds, without a reload of its own
		async searchOpened({ table, seed }) {
			const ids = [];
			const sort = { attribute: 'vec', target: vectorOf(seed) };
			for await (const { id } of opened.get(table).search({ sort, select: ['id'], limit: 100 })) ids.push(id);
			return ids;
		},
		put: ({ table, id, seed }) => tableNamed(table).put({ id, vec: vectorOf(seed) }),
		putOpened: ({ table, id, seed, ...fields }) => opened.get(table).put({ id, vec: vectorOf(seed), ...fields }),
		deleteOpened: ({ table, id }) => opened.get(table).delete(id),
		async startWriting({ table, part, parts, rows }) {
			const Table = tableNamed(table);
			writing = true;
			let resolveFirst;
			const first = new Promise((resolve) => (resolveFirst = resolve));
			writing = (async () => {
				const state = { writes: 0 };
				for (let step = 0; writing; step++) {
					const id = rowId((step * parts + part) % rows);
					const seed = 1000 * (part + 1) + step;
					if (step % 5 === 4) await Table.delete(id);
					else await Table.put({ id, vec: vectorOf(seed) });
					state.writes++;
					resolveFirst();
					await new Promise(setImmediate);
				}
				return state;
			})();
			await Promise.race([first, writing]);
		},
		async stopWriting() {
			const finished = writing;
			writing = false;
			return finished;
		},
		holdCommit({ table }) {
			const { primaryStore } = tableNamed(table);
			const commit = new Promise((resolve) => (releaseCommit = resolve));
			trackOutstandingCommit(commit, primaryStore, undefined, { indexEpoch: 0 });
		},
		releaseCommit: () => releaseCommit(),
		failReloads({ table, times }) {
			const Table = tableNamed(table);
			const { dbisDB } = Table;
			const { getSync } = dbisDB;
			dbisDB.getSync = function (key, ...rest) {
				if (key !== `${table}/vec` || times-- <= 0) return getSync.call(this, key, ...rest);
				const entries = [...Table.indices.vec.getKeys({ start: true })].length;
				parentPort.postMessage({ type: MESSAGE_TYPE, event: 'reload-failed', entries });
				throw new Error('reload failed for the test');
			};
		},
		failFinishedReloads({ table, times }) {
			const onFailure = () => parentPort.postMessage({ type: MESSAGE_TYPE, event: 'reload-failed' });
			failFinishedReloads(opened.get(table), times, onFailure);
		},
		// fails every reload that would admit this thread to the cleared index, until `releaseFence`
		holdFence({ table }) {
			const { dbisDB, indices } = opened.get(table);
			const { getRange } = dbisDB;
			releaseFence = () => delete dbisDB.getRange;
			dbisDB.getRange = function (...args) {
				const { awaitingClear, clearedBuild, buildId } = indices.vec;
				if (!awaitingClear || Atomics.load(clearedBuild, 0) !== BigInt(`0x${buildId}`))
					return getRange.apply(this, args);
				parentPort.postMessage({ type: MESSAGE_TYPE, event: 'fence-held' });
				throw new Error('reload failed for the test');
			};
		},
		releaseFence: () => void releaseFence(),
		block: () => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0),
		broadcast: ({ timeout }) => broadcastToEveryThread({ type: 'schema', message: { originator: threadId } }, timeout),
	};

	setupTestDBPath();
	setMainIsWorker(true);
	onMessageByType(CONTROL_TYPE, async ({ command, request, ...details }) => {
		try {
			const result = await commands[command](details);
			parentPort.postMessage({ type: MESSAGE_TYPE, request, result });
		} catch (error) {
			parentPort.postMessage({ type: MESSAGE_TYPE, request, error: error.stack });
		}
	});
	setInterval(() => {}, 1000);
	parentPort.postMessage({ type: MESSAGE_TYPE, event: 'started' });
}
