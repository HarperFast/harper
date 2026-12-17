/**
 * probeNodeRow's raw-byte fallback against the real system hdb_nodes table (RocksDB by default, LMDB
 * on the lmdb run): a remove_node delete must still classify as 'deleted' when both strict point reads
 * fail, which holds only if the store's own raw bytes for a tombstone decode to null through its
 * encoder. A store wrapper forces the point read to throw and leaves the raw read and encoder real.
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

describe('probeNodeRow raw-byte fallback against the real hdb_nodes store', function () {
	this.timeout(30_000);
	const table = () => getHDBNodeTable();

	after(async () => {
		await table().delete(NAME);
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
		assert.ok(store.getBinarySync?.(NAME) ?? store.getBinary?.(NAME), 'the tombstone keeps stored bytes');
		assert.strictEqual(probeNodeRow(store, NAME).outcome, 'deleted');
		assert.strictEqual(resolveNodeForAuth(store, NAME), undefined);
	});
});
