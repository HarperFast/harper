import assert from 'node:assert';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { transaction } from '#src/resources/transaction';
import { getHDBNodeTable } from '#src/pro/replication/knownNodes';

const PEER = 'keep-node-ca-peer';
const URL = 'wss://keep-node-ca-peer.test:9933';
const CA = '-----BEGIN CERTIFICATE-----\nkeep-node-ca original\n-----END CERTIFICATE-----';
const ROTATED_CA = '-----BEGIN CERTIFICATE-----\nkeep-node-ca rotated\n-----END CERTIFICATE-----';
const CA_INFO = { subject: 'CN=keep-node-ca original' };

// The shape replication's apply loop gives a received write: a source context, and the origin's node id and version.
async function applyFromOrigin(record, { fullUpdate = true } = {}) {
	const Nodes = getHDBNodeTable();
	// just newer than the stored row, so the next local write is newer still
	const version = Nodes.primaryStore.getEntry(PEER).version + 0.001;
	while (Date.now() <= version) await new Promise((resolve) => setTimeout(resolve, 1));
	const nodeId = getIdOfRemoteNode('keep-node-ca-origin', Nodes.auditStore);
	const context = { source: {}, sourceApply: true, timestamp: version };
	return transaction(context, async () => {
		const resource = await Nodes.getResource(PEER, context, { ensureLoaded: false });
		return resource._writeUpdate(PEER, record, fullUpdate, { isNotification: true, nodeId, version });
	});
}

const stored = () => getHDBNodeTable().primaryStore.getSync(PEER);

describe('an hdb_nodes write without a ca keeps the ca the row already has (host-manager#419)', function () {
	this.timeout(20_000);
	beforeEach(async () => {
		await getHDBNodeTable().put(PEER, { name: PEER, url: URL, replicates: true, ca: CA, ca_info: CA_INFO });
	});
	afterEach(async () => {
		await getHDBNodeTable().delete(PEER);
	});

	it('keeps it through a local full put of { name, replicates, url }', async () => {
		await getHDBNodeTable().put(PEER, { name: PEER, replicates: true, url: URL });
		assert.strictEqual(stored().ca, CA);
		assert.deepEqual({ ...stored().ca_info }, CA_INFO);
		assert.strictEqual(stored().replicates, true);
	});

	it('keeps it through a local put or patch whose ca is null or undefined', async () => {
		await getHDBNodeTable().put(PEER, { name: PEER, url: URL, ca: null });
		assert.strictEqual(stored().ca, CA);
		await getHDBNodeTable().patch({ name: PEER, url: URL, ca: undefined });
		assert.strictEqual(stored().ca, CA);
		await getHDBNodeTable().patch({ name: PEER, ca: null });
		assert.strictEqual(stored().ca, CA);
	});

	it('keeps the stored ca_info with the kept ca, whatever ca_info the write carries', async () => {
		await getHDBNodeTable().put(PEER, { name: PEER, url: URL, ca_info: { subject: 'CN=another' } });
		assert.strictEqual(stored().ca, CA);
		assert.deepEqual({ ...stored().ca_info }, CA_INFO);
	});

	it('keeps the pair through a patch that sets only ca_info', async () => {
		await getHDBNodeTable().patch({ name: PEER, ca_info: null });
		assert.strictEqual(stored().ca, CA);
		assert.deepEqual({ ...stored().ca_info }, CA_INFO);
		await getHDBNodeTable().patch({ name: PEER, ca_info: { subject: 'CN=another' } });
		assert.deepEqual({ ...stored().ca_info }, CA_INFO);
	});

	it('keeps a ca stored as bytes', async () => {
		const bytes = Buffer.from(CA);
		await getHDBNodeTable().put(PEER, { name: PEER, url: URL, ca: bytes });
		await getHDBNodeTable().put(PEER, { name: PEER, replicates: true, url: URL });
		assert.strictEqual(Buffer.from(stored().ca).toString(), CA);
	});

	it("does not carry one row's ca to another through a reused put body", async () => {
		const other = `${PEER}-other`;
		await getHDBNodeTable().put(other, { name: other, url: URL, ca: ROTATED_CA });
		try {
			const body = { replicates: true, url: URL };
			await getHDBNodeTable().put(PEER, body);
			await getHDBNodeTable().put(other, body);
			assert.strictEqual(body.ca, undefined, 'the caller body is left as it was');
			assert.strictEqual(stored().ca, CA);
			assert.strictEqual(getHDBNodeTable().primaryStore.getSync(other).ca, ROTATED_CA);
		} finally {
			await getHDBNodeTable().delete(other);
		}
	});

	it('leaves a body that is not a record for core to refuse', async () => {
		await assert.rejects(async () => getHDBNodeTable().put(PEER, Buffer.from('not a record')));
		await assert.rejects(async () => getHDBNodeTable().put(PEER, new ArrayBuffer(8)));
		assert.strictEqual(stored().ca, CA);
	});

	// the harper-pro#352 misread: the point read throws or decodes to a non-record while the row is on disk
	async function withMisreadRow(misread, { scanFails = false } = {}, write) {
		const store = getHDBNodeTable().primaryStore;
		const { getSync, getRange } = store;
		store.getSync = function (id, ...rest) {
			if (id !== PEER) return getSync.call(this, id, ...rest);
			if (misread instanceof Error) throw misread;
			return misread;
		};
		if (scanFails)
			store.getRange = function () {
				throw new Error('simulated scan failure');
			};
		try {
			await write();
		} finally {
			store.getSync = getSync;
			store.getRange = getRange;
		}
	}

	it('keeps it through a point read that throws or misreads, using the scan read', async () => {
		for (const misread of [new Error('simulated read failure'), [], { url: URL }, null]) {
			await withMisreadRow(misread, {}, () => getHDBNodeTable().put(PEER, { name: PEER, replicates: true, url: URL }));
			assert.strictEqual(stored().ca, CA);
			assert.deepStrictEqual(stored().ca_info, CA_INFO);
			await withMisreadRow(misread, {}, () => applyFromOrigin({ name: PEER, replicates: false, url: URL }));
			assert.strictEqual(stored().ca, CA);
			assert.strictEqual(stored().replicates, false);
		}
	});

	it('refuses a local ca-less write when neither read decodes the row, and lets a replicated one through, losing the ca', async () => {
		for (const misread of [new Error('simulated read failure'), []]) {
			await withMisreadRow(misread, { scanFails: true }, () =>
				assert.rejects(
					async () => getHDBNodeTable().put(PEER, { name: PEER, replicates: false, url: URL }),
					/did not decode/
				)
			);
			assert.strictEqual(stored().replicates, true);
			assert.strictEqual(stored().ca, CA);
			await withMisreadRow(misread, { scanFails: true }, () =>
				applyFromOrigin({ name: PEER, replicates: false, url: URL })
			);
			assert.strictEqual(stored().replicates, false);
			assert.strictEqual(stored().ca, undefined);
			await getHDBNodeTable().put(PEER, { name: PEER, replicates: true, url: URL, ca: CA, ca_info: CA_INFO });
		}
	});

	it('refuses a local ca-less write after a null point read when the scan fails or lists an undecodable value', async () => {
		await withMisreadRow(null, { scanFails: true }, () =>
			assert.rejects(
				async () => getHDBNodeTable().put(PEER, { name: PEER, replicates: false, url: URL }),
				/did not decode/
			)
		);
		const store = getHDBNodeTable().primaryStore;
		const { getSync, getRange } = store;
		store.getSync = function (id, ...rest) {
			return id === PEER ? null : getSync.call(this, id, ...rest);
		};
		store.getRange = function* () {
			yield { key: PEER, value: [] };
		};
		try {
			await assert.rejects(
				async () => getHDBNodeTable().put(PEER, { name: PEER, replicates: false, url: URL }),
				/did not decode/
			);
		} finally {
			store.getSync = getSync;
			store.getRange = getRange;
		}
		assert.strictEqual(stored().replicates, true);
		assert.strictEqual(stored().ca, CA);
	});

	it("clears it with an explicit ca: ''", async () => {
		await getHDBNodeTable().patch({ name: PEER, ca: '' });
		assert.strictEqual(stored().ca, '');
	});

	it('keeps it through a replicated full put of { name, replicates, url }', async () => {
		await applyFromOrigin({ name: PEER, replicates: true, url: URL });
		assert.strictEqual(stored().ca, CA);
		assert.deepEqual({ ...stored().ca_info }, CA_INFO);
	});

	it('keeps it through a replicated frozen record and a replicated patch with a null ca', async () => {
		await applyFromOrigin(Object.freeze({ name: PEER, replicates: true, url: URL }));
		assert.strictEqual(stored().ca, CA);
		await applyFromOrigin({ ca: null, replicates: false }, { fullUpdate: false });
		assert.strictEqual(stored().ca, CA);
		assert.strictEqual(stored().replicates, false);
	});

	it('replaces it with a ca the write carries, locally and through replication', async () => {
		await getHDBNodeTable().put(PEER, { name: PEER, url: URL, ca: ROTATED_CA });
		assert.strictEqual(stored().ca, ROTATED_CA);
		assert.strictEqual(stored().ca_info, undefined, 'a put that carries its own ca keeps none of the old row');
		await applyFromOrigin({ name: PEER, url: URL, ca: CA });
		assert.strictEqual(stored().ca, CA);
		await getHDBNodeTable().patch({ name: PEER, ca: ROTATED_CA });
		assert.strictEqual(stored().ca, ROTATED_CA);
	});

	it('still deletes the row, and a later ca-less put after the delete has no ca', async () => {
		await getHDBNodeTable().delete(PEER);
		assert.strictEqual(stored(), null);
		await getHDBNodeTable().put(PEER, { name: PEER, replicates: true, url: URL });
		assert.strictEqual(stored().ca, undefined);
	});
});
