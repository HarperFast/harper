const assert = require('node:assert');
const { rmSync } = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const { pack, unpack } = require('msgpackr');
const { setupTestDBPath } = require('../testUtils.js');
const { waitFor } = require('../waitFor.js');
const { table, database, closeDatabase, databases, resolveDatabasePath } = require('#src/resources/databases');
const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
const { replayLogs } = require('#src/resources/replayLogs');
const { Resource } = require('#src/resources/Resource');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { clearThisNodeName } = require('#src/server/nodeName');
const {
	getThisNodeId,
	exportIdMapping,
	getNodeNameForId,
	getIdOfRemoteNode,
	invalidateNodeNames,
} = require('#src/resources/nodeIdMapping');
const {
	commitAuditMetadata,
	auditHistoryAbortMarked,
	getDatabaseGeneration,
	persistOriginClosedFloor,
} = require('#src/resources/auditStore');
const { certifyOriginFloor, publishOriginFloor, getOriginClosedFloor } = require('#src/resources/originClosedFloor');
const { MAX_OVERLAP_MS, membersDigest } = require('#src/resources/subscriptionCheckpoint');
const { setOriginCaptureIntervalForTests } = require('#src/resources/transactionBroadcast');
require('#src/server/serverHelpers/serverUtilities');

// Origin ids and logs are a RocksDB feature; LMDB keeps one audit log keyed by local time.
const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
const REMOTE_NODE_IDS = Symbol.for('remote-ids');
const SELF = 'own-id-node';
const SOURCE = 'own-id-source';
const OWN_ID = 5;

describe('A node id for this node that is not 0', function () {
	if (!isRocksDB) return;
	this.timeout(30_000);
	const previousHostname = env.get(CONFIG_PARAMS.NODE_HOSTNAME);
	let sequence = 0;
	let logKey = Date.now() - 3_600_000;
	const nextLogKey = () => (logKey += 10_000);

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});
	after(() => {
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, previousHostname);
		clearThisNodeName();
	});
	function useNodeName(name) {
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, name);
		clearThisNodeName();
	}
	function openTable(database, { audit = true } = {}) {
		return table({
			database,
			table: 'Node',
			audit,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }, { name: 'extra' }],
		});
	}
	function storeMapping(auditStore, record) {
		commitAuditMetadata(auditStore, () => [[REMOTE_NODE_IDS, pack(record)]], 'node id mapping');
		invalidateNodeNames(auditStore);
	}
	// The state an activated copy has before its first write: the source's names keep their ids, this node
	// holds its own non-zero id.
	function activated({ audit = true, mapping } = {}) {
		useNodeName(SELF);
		const Node = openTable(`ownid${++sequence}`, { audit });
		storeMapping(Node.auditStore, {
			remoteNameToId: mapping ?? { [SOURCE]: 0, [SELF]: OWN_ID },
			ownNodeId: OWN_ID,
		});
		return Node;
	}
	function defaulted({ audit = true } = {}) {
		useNodeName(SELF);
		return openTable(`ownid${++sequence}`, { audit });
	}
	const storedMapping = (auditStore) => unpack(auditStore.getBinary(REMOTE_NODE_IDS));
	const entriesIn = (Node, log) => [...Node.auditStore.getRange({ start: 1, log })];
	const recordEntries = (Node, log, id) => entriesIn(Node, log).filter((entry) => entry.recordId === id);
	function applyFromOrigin(Node, id, record, nodeId, version, { remove = false, patch = false } = {}) {
		const context = { source: {}, sourceApply: true, timestamp: version };
		return transaction(context, async () => {
			const resource = await Node.getResource(id, context);
			const options = { isNotification: true, nodeId, version };
			return remove ? resource._writeDelete(id, options) : resource._writeUpdate(id, record, !patch, options);
		});
	}

	describe('opening the database', () => {
		it('gives this node the stored id and leaves every other name where it was', () => {
			const Node = activated();
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			assert.deepStrictEqual(exportIdMapping(Node.auditStore), { [SOURCE]: 0, [SELF]: OWN_ID });
			assert.strictEqual(getNodeNameForId(Node.auditStore, 0), SOURCE);
			assert.strictEqual(getNodeNameForId(Node.auditStore, OWN_ID), SELF);
		});

		it('maps this node to the stored id when the mapping does not name it yet', () => {
			const Node = activated({ mapping: { [SOURCE]: 0 } });
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			assert.deepStrictEqual(exportIdMapping(Node.auditStore), { [SOURCE]: 0, [SELF]: OWN_ID });
		});

		it('moves the name that holds the stored id to a new one', () => {
			const Node = activated({ mapping: { [SOURCE]: 0, 'someone-else': OWN_ID } });
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			const mapping = exportIdMapping(Node.auditStore);
			assert.strictEqual(mapping[SELF], OWN_ID);
			assert.strictEqual(mapping[SOURCE], 0);
			assert.ok(mapping['someone-else'] > OWN_ID);
		});

		it('keeps the stored own id when the mapping gains names', () => {
			const Node = activated();
			const minted = getIdOfRemoteNode('a-new-peer', Node.auditStore);
			assert.ok(minted > OWN_ID, `a minted id must not collide with the own id, got ${minted}`);
			assert.strictEqual(storedMapping(Node.auditStore).ownNodeId, OWN_ID);
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
		});

		it('caches the confirmed id like id 0', () => {
			const Node = activated();
			const getBinary = Node.auditStore.getBinary;
			let reads = 0;
			Node.auditStore.getBinary = function (key, ...rest) {
				if (key === REMOTE_NODE_IDS) reads++;
				return getBinary.call(this, key, ...rest);
			};
			try {
				for (let i = 0; i < 50; i++) assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			} finally {
				Node.auditStore.getBinary = getBinary;
			}
			assert.ok(reads <= 1, `${reads} mapping reads for 50 lookups`);
		});

		it('leaves a database with no stored own id at 0, with no stored own id added', () => {
			const Node = defaulted();
			assert.strictEqual(getThisNodeId(Node.auditStore), 0);
			assert.strictEqual('ownNodeId' in storedMapping(Node.auditStore), false);
		});

		for (const [label, invalid] of [
			['negative', -1],
			['fractional', 1.5],
			['past the largest id it accepts', 0x10000],
			['not a number', '5'],
			['null', null],
			['not a safe integer', 2 ** 53],
		]) {
			it(`refuses a stored own id that is ${label}`, () => {
				useNodeName(SELF);
				const Node = openTable(`ownid${++sequence}`);
				storeMapping(Node.auditStore, { remoteNameToId: { [SOURCE]: 0 }, ownNodeId: invalid });
				assert.throws(() => getThisNodeId(Node.auditStore), /own node id/);
				assert.deepStrictEqual(storedMapping(Node.auditStore).remoteNameToId, { [SOURCE]: 0 });
			});
		}

		for (const [label, record] of [
			['an unusable stored own id', { remoteNameToId: { [SOURCE]: 0 }, ownNodeId: -1 }],
			['this name held by another id', { remoteNameToId: { [SOURCE]: 0, [SELF]: 7 }, ownNodeId: OWN_ID }],
		]) {
			it(`fails the open itself on ${label}, on every attempt`, async () => {
				useNodeName(SELF);
				const name = `ownid${++sequence}`;
				const Node = openTable(name);
				storeMapping(Node.auditStore, record);
				assert.strictEqual(await closeDatabase(name, { requireClosed: true }), true);
				try {
					for (let attempt = 0; attempt < 2; attempt++)
						assert.throws(() => database({ database: name }), /own node id/);
				} finally {
					// every later catalogue scan would fail on this directory
					rmSync(resolveDatabasePath(name), { recursive: true, force: true });
				}
			});
		}

		it('answers a read-only database from the stored id without writing the mapping', async () => {
			useNodeName(SELF);
			const Node = openTable(`ownid${++sequence}`, { audit: false });
			const legacy = { remoteNameToId: { [SOURCE]: 0 } };
			storeMapping(Node.auditStore, legacy);
			Node.auditStore.nodeLogs = undefined;
			Node.sourcedFrom(
				class extends Resource {
					get() {
						return { id: this.getId(), value: 'from-source' };
					}
				}
			);
			__setReadOnlyModeForTest(true);
			try {
				assert.strictEqual((await Node.get('cold')).value, 'from-source');
				assert.strictEqual(getThisNodeId(Node.auditStore), 0);
				assert.strictEqual(Node.auditStore.logById(0), Node.auditStore.log);
				assert.deepStrictEqual(storedMapping(Node.auditStore).remoteNameToId, legacy.remoteNameToId);
				storeMapping(Node.auditStore, { remoteNameToId: { [SOURCE]: 0, [SELF]: 7 }, ownNodeId: OWN_ID });
				assert.throws(() => getThisNodeId(Node.auditStore), /own node id/);
			} finally {
				storeMapping(Node.auditStore, legacy);
				__setReadOnlyModeForTest(undefined);
			}
		});

		it('lists the logs in full once a stored own id that failed the listing is repaired', () => {
			useNodeName(SELF);
			const Node = openTable(`ownid${++sequence}`);
			const auditStore = Node.auditStore;
			auditStore.nodeLogs = undefined;
			storeMapping(auditStore, { remoteNameToId: { [SOURCE]: 0 }, ownNodeId: -1 });
			assert.throws(() => auditStore.loadLogs(), /own node id/);
			storeMapping(auditStore, { remoteNameToId: { [SOURCE]: 0, [SELF]: OWN_ID }, ownNodeId: OWN_ID });
			assert.strictEqual(auditStore.logById(OWN_ID), auditStore.log);
		});

		it('is 0 for a table that has no audit store', () => {
			assert.strictEqual(getThisNodeId(undefined), 0);
		});

		it('refuses a name change onto a name that already holds another id', () => {
			const Node = activated({ mapping: { [SOURCE]: 0, [SELF]: OWN_ID, 'taken-name': 7 } });
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			useNodeName('taken-name');
			assert.throws(() => getThisNodeId(Node.auditStore), /taken-name/);
			assert.deepStrictEqual(storedMapping(Node.auditStore).remoteNameToId, {
				[SOURCE]: 0,
				[SELF]: OWN_ID,
				'taken-name': 7,
			});
		});

		it('hands the stored id to a renamed node and moves the previous name aside', async () => {
			const Node = activated();
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			useNodeName('own-id-renamed');
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			const mapping = exportIdMapping(Node.auditStore);
			assert.strictEqual(mapping['own-id-renamed'], OWN_ID);
			assert.strictEqual(mapping[SOURCE], 0);
			assert.ok(mapping[SELF] > OWN_ID, `the previous name keeps a different id, got ${mapping[SELF]}`);
			await Node.put('after-rename', { value: 1 });
			assert.strictEqual(Node.primaryStore.getEntry('after-rename').nodeId, OWN_ID);
		});
	});

	describe('local writes', () => {
		it('store the own id on the row and in the audit entry, and append to the local log', async () => {
			const Node = activated();
			await Node.put('a', { value: 1 });
			await Node.patch('a', { value: 2 });
			await Node.put('gone', { value: 1 });
			await Node.delete('gone');
			assert.strictEqual(Node.primaryStore.getEntry('a').nodeId, OWN_ID);
			const own = recordEntries(Node, 'local', 'a');
			assert.deepStrictEqual(
				own.map((entry) => [entry.type, entry.nodeId]),
				[
					['put', OWN_ID],
					['patch', OWN_ID],
				]
			);
			assert.deepStrictEqual(
				recordEntries(Node, 'local', 'gone').map((entry) => [entry.type, entry.nodeId]),
				[
					['put', OWN_ID],
					['delete', OWN_ID],
				]
			);
			assert.strictEqual(entriesIn(Node, SOURCE).length, 0, 'nothing of this node goes to the source log');
			assert.strictEqual((await Node.get('a')).value, 2);
		});

		it('store the own id on an unaudited table too, where an absent id would read as the source', async () => {
			const Node = activated({ audit: false });
			await Node.put('a', { value: 1 });
			await Node.patch('a', { value: 2 });
			assert.strictEqual(Node.primaryStore.getEntry('a').nodeId, OWN_ID);
			await Node.delete('a');
		});

		it('keep today’s stored bytes at own id 0: an explicit 0 audited, no id unaudited', async () => {
			const audited = defaulted();
			const unaudited = defaulted({ audit: false });
			await audited.put('a', { value: 1 });
			await unaudited.put('a', { value: 1 });
			assert.strictEqual(audited.primaryStore.getEntry('a').nodeId, 0);
			assert.strictEqual(unaudited.primaryStore.getEntry('a').nodeId, undefined);
			assert.strictEqual(recordEntries(audited, 'local', 'a')[0].nodeId, 0);
		});

		it('survive a restart of the database', async () => {
			const database = `ownid${++sequence}`;
			useNodeName(SELF);
			const first = openTable(database);
			storeMapping(first.auditStore, { remoteNameToId: { [SOURCE]: 0, [SELF]: OWN_ID }, ownNodeId: OWN_ID });
			await first.put('before', { value: 1 });
			assert.ok(await closeDatabase(database), 'precondition: the database was open');
			const reopened = openTable(database);
			assert.notStrictEqual(reopened.auditStore, first.auditStore, 'precondition: a fresh store');
			assert.strictEqual(getThisNodeId(reopened.auditStore), OWN_ID);
			assert.deepStrictEqual(exportIdMapping(reopened.auditStore), { [SOURCE]: 0, [SELF]: OWN_ID });
			await reopened.put('after', { value: 2 });
			assert.strictEqual(reopened.primaryStore.getEntry('before').nodeId, OWN_ID);
			assert.strictEqual(reopened.primaryStore.getEntry('after').nodeId, OWN_ID);
			assert.strictEqual(recordEntries(reopened, 'local', 'after')[0].nodeId, OWN_ID);
			assert.strictEqual(entriesIn(reopened, SOURCE).length, 0);
		});
	});

	describe('rows with no stored id', () => {
		// An unaudited table of the source stored its own rows with no id, which reads as id 0.
		async function unauditedRowFromSource() {
			useNodeName('own-id-before-activation');
			const Node = openTable(`ownid${++sequence}`, { audit: false });
			await Node.put('old', { value: 'source' });
			assert.strictEqual(Node.primaryStore.getEntry('old').nodeId, undefined, 'precondition: no id is stored');
			useNodeName(SELF);
			storeMapping(Node.auditStore, { remoteNameToId: { [SOURCE]: 0 }, ownNodeId: OWN_ID });
			assert.strictEqual(getThisNodeId(Node.auditStore), OWN_ID);
			return Node;
		}

		it('read as the origin that holds id 0', async () => {
			const Node = await unauditedRowFromSource();
			assert.strictEqual(getNodeNameForId(Node.auditStore, Node.primaryStore.getEntry('old').nodeId ?? 0), SOURCE);
		});

		it('stay the origin\u2019s when an older local write only adds to them', async () => {
			const Node = await unauditedRowFromSource();
			const version = Node.primaryStore.getEntry('old').version;
			await Node.patch('old', { value: 'stale', extra: 'added' }, { timestamp: version - 1000 });
			const record = await Node.get('old');
			assert.strictEqual(record.value, 'source');
			assert.strictEqual(record.extra, 'added', 'precondition: the older write merged');
			assert.notStrictEqual(Node.primaryStore.getEntry('old').nodeId, OWN_ID, 'the row is still the source\u2019s');
		});

		it('become this node\u2019s when a local write replaces them', async () => {
			const Node = await unauditedRowFromSource();
			await Node.put('old', { value: 'mine' });
			assert.strictEqual(Node.primaryStore.getEntry('old').nodeId, OWN_ID);
		});
	});

	describe('a record filled from a source', () => {
		it('is this node\u2019s write: the own id on the row, its log pointer and its audit entry', async () => {
			const Node = activated();
			const reportedVersion = Date.now() - 60_000;
			Node.sourcedFrom(
				class extends Resource {
					get() {
						this.getContext().lastModified = reportedVersion;
						return { id: this.getId(), value: 'from-source' };
					}
				}
			);
			await Node.get('filled');
			await waitFor(() => !Node.primaryStore.hasLock('filled'), { message: 'the fill should finish committing' });
			const row = Node.primaryStore.getEntry('filled');
			assert.strictEqual(row.version, reportedVersion);
			assert.strictEqual(row.nodeId, OWN_ID);
			const [entry] = recordEntries(Node, 'local', 'filled');
			assert.strictEqual(entry.nodeId, OWN_ID);
			assert.ok(entry.txnLogKey > reportedVersion, 'precondition: the log key is not the version');
			assert.ok(
				row.additionalAuditRefs?.some((ref) => ref.version === entry.txnLogKey && ref.nodeId === OWN_ID),
				'the row points at its audit head under this node\u2019s id'
			);
			assert.strictEqual(entriesIn(Node, SOURCE).length, 0);
		});
	});

	describe('writes received from the origin that holds id 0', () => {
		it('append to that origin’s log, never to the local one, and read back as its own', async () => {
			const Node = activated();
			await Node.put('mine', { value: 'mine' });
			await applyFromOrigin(Node, 'theirs', { id: 'theirs', value: 'theirs' }, 0, nextLogKey());
			assert.deepStrictEqual(
				entriesIn(Node, SOURCE).map((entry) => [entry.recordId, entry.nodeId]),
				[['theirs', 0]]
			);
			assert.deepStrictEqual(
				entriesIn(Node, 'local').map((entry) => [entry.recordId, entry.nodeId]),
				[['mine', OWN_ID]]
			);
			const row = Node.primaryStore.getEntry('theirs');
			assert.strictEqual(getNodeNameForId(Node.auditStore, row.nodeId ?? 0), SOURCE);
			assert.strictEqual(getNodeNameForId(Node.auditStore, Node.primaryStore.getEntry('mine').nodeId), SELF);
			assert.strictEqual((await Node.get('theirs')).value, 'theirs');
		});

		it('are not taken for this node’s own: the origin is remote and the history chains to its entries', async () => {
			const Node = activated();
			const version = nextLogKey();
			await applyFromOrigin(Node, 'doc', { id: 'doc', value: 'v1' }, 0, version);
			await applyFromOrigin(Node, 'doc', { id: 'doc', value: 'v2' }, 0, version + 1000);
			assert.strictEqual((await Node.get('doc')).value, 'v2');
			assert.strictEqual(recordEntries(Node, SOURCE, 'doc').length, 2);
			assert.strictEqual(recordEntries(Node, 'local', 'doc').length, 0);
			assert.strictEqual(Node.auditStore.isLocalOrigin(0), false);
			assert.strictEqual(Node.auditStore.isLocalOrigin(OWN_ID), true);
			assert.strictEqual(Node.auditStore.isLocalOrigin(undefined), true);
			const history = [];
			for await (const entry of await Node.getHistoryOfRecord('doc')) history.push(entry);
			assert.deepStrictEqual(
				history.map((entry) => entry.value?.value),
				['v1', 'v2']
			);
		});

		it('apply a delete from that origin once and leave a local write after it alone', async () => {
			const Node = activated();
			const version = nextLogKey();
			await applyFromOrigin(Node, 'doc', { id: 'doc', value: 'v1' }, 0, version);
			await applyFromOrigin(Node, 'doc', undefined, 0, version + 1000, { remove: true });
			assert.strictEqual(await Node.get('doc'), null);
			assert.deepStrictEqual(
				recordEntries(Node, SOURCE, 'doc').map((entry) => entry.type),
				['put', 'delete']
			);
			await Node.put('doc', { value: 'again' });
			assert.strictEqual((await Node.get('doc')).value, 'again');
			assert.deepStrictEqual(
				recordEntries(Node, 'local', 'doc').map((entry) => [entry.type, entry.nodeId]),
				[['put', OWN_ID]]
			);
		});

		it('break an equal-version tie by node name, as for any two nodes', async () => {
			// the source name sorts after this node's, so it wins a tie either way round
			const Node = activated();
			const tied = nextLogKey();
			await Node.put('local-first', { value: 'mine' }, { timestamp: tied });
			await applyFromOrigin(Node, 'local-first', { id: 'local-first', value: 'theirs' }, 0, tied);
			assert.strictEqual((await Node.get('local-first')).value, 'theirs');
			assert.strictEqual(Node.primaryStore.getEntry('local-first').nodeId, 0);

			await applyFromOrigin(Node, 'remote-first', { id: 'remote-first', value: 'theirs' }, 0, tied);
			await Node.put('remote-first', { value: 'mine' }, { timestamp: tied });
			assert.strictEqual((await Node.get('remote-first')).value, 'theirs');
			assert.strictEqual(Node.primaryStore.getEntry('remote-first').nodeId, 0);
		});

		it('lose an equal-version tie to a local write when the source name sorts first', async () => {
			useNodeName('own-id-zzz');
			const Node = openTable(`ownid${++sequence}`);
			storeMapping(Node.auditStore, {
				remoteNameToId: { 'own-id-aaa': 0, 'own-id-zzz': OWN_ID },
				ownNodeId: OWN_ID,
			});
			const tied = nextLogKey();
			await Node.put('a', { value: 'mine' }, { timestamp: tied });
			await applyFromOrigin(Node, 'a', { id: 'a', value: 'theirs' }, 0, tied);
			assert.strictEqual((await Node.get('a')).value, 'mine');
			assert.strictEqual(Node.primaryStore.getEntry('a').nodeId, OWN_ID);
		});

		it('are applied to an unaudited table as the origin’s, beside local writes that store the own id', async () => {
			const Node = activated({ audit: false });
			await Node.put('mine', { value: 'mine' });
			await applyFromOrigin(Node, 'theirs', { id: 'theirs', value: 'theirs' }, 0, nextLogKey());
			assert.strictEqual(Node.primaryStore.getEntry('mine').nodeId, OWN_ID);
			assert.strictEqual(Node.primaryStore.getEntry('theirs').nodeId, 0);
			assert.strictEqual((await Node.get('theirs')).value, 'theirs');
		});

		it('checks the log of the origin holding id 0 for abort markers, not this node\u2019s', async () => {
			const Node = activated();
			await Node.put('mine', { value: 'mine' });
			await applyFromOrigin(Node, 'theirs', { id: 'theirs', value: 'theirs' }, 0, nextLogKey());
			const markedFor = (nodeId) => {
				Node.auditStore.abortMarkedHistory = { baseline: new Map([[SOURCE, 1]]), recheckAt: new Map() };
				return auditHistoryAbortMarked(Node.auditStore, nodeId);
			};
			assert.strictEqual(markedFor(0), false, 'id 0 is the source, whose log predates the markers');
			assert.strictEqual(markedFor(OWN_ID), true);
			assert.strictEqual(markedFor(undefined), true);
		});
	});

	describe('publishes received from the origin that holds id 0', () => {
		it('are delivered once when re-delivered at the origin key', async () => {
			useNodeName(SELF);
			const Topics = openTable(`ownid${++sequence}`);
			storeMapping(Topics.auditStore, { remoteNameToId: { [SOURCE]: 0, [SELF]: OWN_ID }, ownNodeId: OWN_ID });
			const received = [];
			const subscription = await Topics.subscribe({ isCollection: true, omitCurrent: true });
			subscription.on('data', (event) => {
				if (event.type === 'message') received.push(`${event.id}:${event.value?.n}`);
			});
			const applyPublish = (id, n, key) => {
				const context = { source: {}, sourceApply: true, timestamp: key };
				return transaction(context, async () => {
					const resource = await Topics.getResource(id, context);
					resource._writePublish(id, { n }, { isNotification: true, nodeId: 0, version: key });
				});
			};
			const key = nextLogKey();
			await applyPublish('sensor/1', 1, key);
			for (let i = 0; i < 3; i++) await applyPublish('sensor/1', 1, key);
			await applyPublish('marker', 0, nextLogKey());
			await waitFor(() => received.includes('marker:0'), { timeout: 5000, message: 'the marker was not delivered' });
			subscription.end();
			assert.deepStrictEqual(
				received.filter((delivery) => delivery.startsWith('sensor/1')),
				['sensor/1:1']
			);
			assert.strictEqual(
				recordEntries(Topics, SOURCE, 'sensor/1').filter((entry) => entry.type === 'message').length,
				1
			);
			assert.strictEqual(entriesIn(Topics, 'local').length, 0);
		});
	});

	describe('crash replay', () => {
		it('finds this node\u2019s writes in the local log and the source\u2019s in its own, and re-applies neither', async () => {
			const Node = activated();
			const database = `ownid${sequence}`;
			await Node.put('put', { value: 1 });
			await Node.put('patched', { value: 1 });
			await Node.patch('patched', { extra: 2 });
			await Node.put('added', { value: 1 });
			await Node.patch('added', { value: { __op__: 'add', value: 1 } });
			await Node.put('recreated', { value: 1 });
			await transaction({}, async () => {
				await Node.delete('recreated');
				await Node.put('recreated', { value: 2 });
			});
			await Node.put('published', { value: 1 });
			await Node.publish('published', { value: 'message' });
			await Node.put('deleted', { value: 1 });
			await Node.delete('deleted');
			await applyFromOrigin(Node, 'theirs', { id: 'theirs', value: 'theirs' }, 0, nextLogKey());
			// an id no name maps to is logged in `local`, beside this node's own entries
			const unnamed = nextLogKey();
			await applyFromOrigin(Node, 'unnamed', { id: 'unnamed', value: 1 }, 77, unnamed);
			await applyFromOrigin(Node, 'unnamed', { value: { __op__: 'add', value: 1 } }, 77, unnamed + 1000, {
				patch: true,
			});
			await applyFromOrigin(Node, 'unnamedGone', { id: 'unnamedGone', value: 1 }, 77, unnamed + 2000);
			await applyFromOrigin(Node, 'unnamedGone', undefined, 77, unnamed + 3000, { remove: true });
			const ids = ['put', 'patched', 'added', 'recreated', 'published', 'deleted', 'theirs', 'unnamed', 'unnamedGone'];
			const rows = () =>
				ids.map((id) => {
					const entry = Node.primaryStore.getEntry(id);
					return [
						id,
						entry?.version,
						entry?.nodeId,
						entry?.localTime,
						entry?.additionalAuditRefs,
						entry?.value && { ...entry.value },
					];
				});
			const logged = () => [entriesIn(Node, 'local').length, entriesIn(Node, SOURCE).length];
			const rowsBefore = rows();
			const loggedBefore = logged();
			await replayLogs(Node.primaryStore.rootStore, databases[database], true);
			assert.deepStrictEqual(rows(), rowsBefore);
			assert.deepStrictEqual(logged(), loggedBefore);
		});
	});

	describe('subscription checkpoints', () => {
		const SEQ = Symbol.for('seq');
		const valuesOf = (events) => events.map((event) => event.value?.value).filter((value) => value !== undefined);
		function certify(Node) {
			const rootStore = Node.primaryStore.rootStore;
			let floor = certifyOriginFloor(rootStore);
			for (let retry = 0; floor === null && retry < 100; retry++) floor = certifyOriginFloor(rootStore);
			if (floor) {
				persistOriginClosedFloor(Node.auditStore, floor);
				publishOriginFloor(rootStore, floor);
			}
			return getOriginClosedFloor(rootStore)?.floor ?? 0;
		}
		before(() => setOriginCaptureIntervalForTests(100));
		after(() => setOriginCaptureIntervalForTests());

		it('wait for this node\u2019s own floor to pass a reload marker before issuing one', async () => {
			const Node = activated();
			await Node.put('copied', { value: 'copied' });
			await Node.writeReloadMarker();
			let markerKey;
			for (const entry of Node.auditStore.getRange({ start: 1 })) {
				if (entry.type === 'reload' && entry.tableId === Node.tableId) markerKey = entry.txnLogKey;
			}
			const subscription = await Node.subscribe({ omitCurrent: true, reportProgress: true });
			assert.strictEqual(subscription.unresumableThrough, markerKey);
			assert.strictEqual(subscription.checkpoint(), undefined);
			await sleep(2);
			assert.ok(certify(Node) > markerKey);
			let checkpoint;
			await waitFor(() => (checkpoint = subscription.checkpoint()) !== undefined, 10_000);
			assert.ok(checkpoint.time - checkpoint.overlap > markerKey);
			subscription.end();
		});

		it('certify this node under its own id and the source under 0, and resume each from its own log', async () => {
			const Node = activated();
			const events = [];
			const subscription = await Node.subscribe({
				omitCurrent: true,
				reportProgress: true,
				listener: (event) => events.push(event),
			});
			await Node.put('a', { value: 'a' });
			await waitFor(() => valuesOf(events).includes('a'));
			await sleep(2);
			const ownFloor = certify(Node);
			const sourceFloor = ownFloor + MAX_OVERLAP_MS + 60_000;
			const p1Key = ownFloor + MAX_OVERLAP_MS / 2;
			await applyFromOrigin(Node, 'p1', { id: 'p1', value: 'p1' }, 0, p1Key);
			await waitFor(() => valuesOf(events).includes('p1'));
			Node.dbisDB.putSync([SEQ, 0], {
				seqId: 1,
				nodes: [
					{
						id: 0,
						closedFloor: sourceFloor,
						originGeneration: 'source-generation',
						fullCoverage: true,
						certifiedFrom: 0,
					},
				],
			});
			const members = membersDigest([
				[SELF, getDatabaseGeneration(Node.auditStore).id],
				[SOURCE, 'source-generation'],
			]);
			let checkpoint;
			await waitFor(() => (checkpoint = subscription.checkpoint())?.members === members, 10_000);
			subscription.end();
			assert.deepStrictEqual(Object.keys(checkpoint.exceptions), [SELF], 'only the lagging origin is named');
			assert.strictEqual(checkpoint.time, sourceFloor);

			await Node.put('b', { value: 'b' });
			await applyFromOrigin(Node, 'p2', { id: 'p2', value: 'p2' }, 0, sourceFloor + 1000);
			const replayed = [];
			const resumed = await Node.subscribe({
				resume: checkpoint,
				omitCurrent: true,
				listener: (event) => replayed.push(event),
			});
			assert.strictEqual(await resumed.resumeVerified, true);
			await waitFor(() => valuesOf(replayed).includes('b') && valuesOf(replayed).includes('p2'));
			assert.ok(!valuesOf(replayed).includes('p1'), 'the source resumes from the common boundary');
			resumed.end();
		});
	});
});
