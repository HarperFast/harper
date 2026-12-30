require('../../testUtils');
const { parentPort, workerData } = require('node:worker_threads');
const { randomBytes } = require('node:crypto');
const { setupTestDBPath } = require('../../testUtils');
const { resetDatabases } = require('#src/resources/databases');
const {
	createBlob,
	deleteBlobAndWait,
	getBlobHoldStateForTesting,
	getFileId,
	getFilePathForBlob,
	setDeletionDelay,
} = require('#src/resources/blob');
const { onMessageByType } = require('#src/server/threads/manageThreads');
const { realExit } = require('#src/server/threads/workerProcessGuard');

const { database } = workerData;
const CONTROL = 'blob-reclamation-control';
const REPLY = 'blob-reclamation-reply';
let Records;
const watches = new Map();

setupTestDBPath();
onMessageByType(CONTROL, () => {});

const store = () => Records.primaryStore.rootStore;

async function putBlob(key) {
	const blob = createBlob(randomBytes(20000));
	await Records.put({ id: key, blob });
	return { fileId: getFileId(blob), filePath: getFilePathForBlob(blob) };
}

async function handle({ command, table, key, fromKey, fileId, fileIds, deletionDelay }) {
	switch (command) {
		case 'init':
			Records = resetDatabases()[database][table];
			setDeletionDelay(deletionDelay);
			return {};
		case 'put':
			return putBlob(key);
		case 'copy':
			await Records.put({ id: key, blob: (await Records.get(fromKey)).blob });
			return {};
		case 'evict': {
			const entry = Records.primaryStore.getEntry(key);
			await Records.evict(key, entry.value, entry.version);
			return {};
		}
		case 'delete':
			await Records.delete(key);
			return {};
		// the call a worker's own shutdown ends with (threadServer.ts)
		case 'exit':
			setImmediate(() => realExit(0));
			return {};
		case 'drain': {
			await putBlob(key);
			const stored = await Records.get(key);
			await Records.delete(key);
			await deleteBlobAndWait(stored.blob);
			return {};
		}
		case 'watch': {
			const reports = [];
			for (const watched of fileIds) {
				const watch = getBlobHoldStateForTesting(store(), watched).watch();
				watches.set(watched, watch);
				reports.push({ fileId: watched, registered: watch.registered, segment: watch.segment });
			}
			return { reports };
		}
		case 'referenced':
			return { referenced: watches.get(fileId).referenced() };
		case 'unwatch':
			for (const watch of watches.values()) watch.release();
			watches.clear();
			return {};
		default:
			throw new Error(`Unknown fixture command ${command}`);
	}
}

parentPort.on('message', async (message) => {
	if (message.type !== CONTROL) return;
	try {
		parentPort.postMessage({ type: REPLY, id: message.id, result: await handle(message) });
	} catch (error) {
		parentPort.postMessage({ type: REPLY, id: message.id, error: error.stack });
	}
});
parentPort.ref();
