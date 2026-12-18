/**
 * A remove_node tombstone keeps stored bytes, so probeNodeRow can only tell it from a row that will
 * not decode if the store's own encoder decodes those bytes to null.
 */
import assert from 'node:assert';
import { getHDBNodeTable, probeNodeRow, resolveNodeForAuth } from '#src/pro/replication/knownNodes';
import waitForModule from '../../../unitTests/waitFor.js';

const { waitFor } = waitForModule;

const NAME = 'probe-real-store-peer';

function failingPointReads(store) {
	return new Proxy(store, {
		get(target, property) {
			if (property === 'getSync') {
				return () => {
					throw new Error('IO error: point read failed');
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}

// the same preference as probeRawRow
function rawReader(store) {
	return typeof store.getBinarySync === 'function' ? store.getBinarySync : store.getBinary;
}

describe('probeNodeRow raw-byte fallback against the real hdb_nodes store', function () {
	this.timeout(30_000);
	const table = () => getHDBNodeTable();

	after(async () => {
		await table().delete(NAME);
	});

	it('reads raw bytes synchronously, so a cold cache cannot defer the decision', async () => {
		const store = table().primaryStore;
		if (process.env.HARPER_STORAGE_ENGINE !== 'lmdb') assert.strictEqual(typeof store.getBinarySync, 'function');
		const rawRead = rawReader(store);
		assert.strictEqual(typeof rawRead, 'function');
		await table().put({ name: NAME, url: 'wss://probe-real-store-peer:9933', replicates: true });
		await waitFor(() => store.getSync(NAME)?.name === NAME);
		const raw = rawRead.call(store, NAME);
		assert.ok(raw, 'the row has stored bytes');
		assert.notStrictEqual(typeof raw.then, 'function');
	});

	it('a live row read only through its raw bytes is a present record, not a tombstone', async () => {
		await table().put({ name: NAME, url: 'wss://probe-real-store-peer:9933', replicates: true });
		await waitFor(() => table().primaryStore.getSync(NAME)?.name === NAME);
		const probe = probeNodeRow(failingPointReads(table().primaryStore), NAME);
		assert.strictEqual(probe.outcome, 'decode-failure');
		assert.strictEqual(probe.record?.name, NAME);
	});

	it('a remove_node tombstone read only through its raw bytes is deleted, and the gate refuses it', async () => {
		await table().delete(NAME);
		await waitFor(() => table().primaryStore.getSync(NAME) == null);
		const store = failingPointReads(table().primaryStore);
		const raw = rawReader(store).call(store, NAME);
		assert.ok(raw && typeof raw.then !== 'function', 'the tombstone keeps stored bytes');
		assert.strictEqual(probeNodeRow(store, NAME).outcome, 'deleted');
		assert.strictEqual(resolveNodeForAuth(store, NAME), undefined);
	});
});
