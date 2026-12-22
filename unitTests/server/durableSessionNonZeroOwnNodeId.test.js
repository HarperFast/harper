const assert = require('node:assert');
const { pack } = require('msgpackr');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { commitAuditMetadata } = require('#src/resources/auditStore');
const { invalidateNodeNames } = require('#src/resources/nodeIdMapping');
const { transaction } = require('#src/resources/transaction');
const { getSession } = require('#src/server/DurableSubscriptionsSession');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { clearThisNodeName } = require('#src/server/nodeName');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
const user = { username: 'mqtt-own-id-test', role: { permission: { super_user: true } } };
const SELF = 'durable-own-id-node';
const SOURCE = 'durable-own-id-source';
const OWN_ID = 5;

describe('MQTT durable sessions in a database whose own node id is not 0', function () {
	if (!isRocksDB) return;
	this.timeout(30_000);
	const previousHostname = env.get(CONFIG_PARAMS.NODE_HOSTNAME);
	let sequence = 0;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, SELF);
		clearThisNodeName();
	});
	after(() => {
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, previousHostname);
		clearThisNodeName();
	});

	function activatedTopicTable() {
		const name = `OwnIdTopic${++sequence}`;
		const T = table({
			table: name,
			database: `own_id_${name}`,
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		commitAuditMetadata(
			T.auditStore,
			() => [[Symbol.for('remote-ids'), pack({ remoteNameToId: { [SOURCE]: 0, [SELF]: OWN_ID }, ownNodeId: OWN_ID })]],
			'node id mapping'
		);
		invalidateNodeNames(T.auditStore);
		Resources.resources.set(name, T, { mqtt: true });
		return { T, name };
	}
	async function connect(clientId) {
		const session = await getSession({ clientId, user, clean: false });
		const received = [];
		session.setListener((topic, message, messageId) => {
			received.push({ topic, message, messageId });
			return true;
		});
		session.closeConnection = () => {};
		return { session, received };
	}
	function applyFromSource(T, id, value, version) {
		const context = { source: {}, sourceApply: true, timestamp: version };
		return transaction(context, async () => {
			const resource = await T.getResource(id, context);
			return resource._writeUpdate(id, { id, value }, true, { isNotification: true, nodeId: 0, version });
		});
	}
	const values = (received) => received.map(({ message }) => message?.value);
	const delivery = (received, value) => received.find(({ message }) => message?.value === value);

	it('names the origin of each delivery by its id, and holds each origin at its own unacknowledged key', async () => {
		const { T, name } = activatedTopicTable();
		await T.put('seed', { value: 0 });
		const topic = `${name}/#`;
		const { session, received } = await connect(`own-id-${name}`);
		await session.addSubscription({ topic, qos: 1, rh: 2 }, true);
		await T.put('local', { value: 'local' });
		await applyFromSource(T, 'remote', 'remote', Date.now() + 1000);
		await waitFor(() => values(received).includes('local') && values(received).includes('remote'));
		const state = session.topics.get(topic);
		const local = state.unacked.get(delivery(received, 'local').messageId);
		const remote = state.unacked.get(delivery(received, 'remote').messageId);
		assert.strictEqual(local.origin, OWN_ID, 'a local write is this node, whatever its id');
		assert.strictEqual(remote.origin, 0, 'a write from the origin that holds id 0 is not');
		const holds = session.holdsOf(state);
		assert.strictEqual(holds.get(OWN_ID), local.key);
		assert.strictEqual(holds.get(0), remote.key);
		session.disconnect(true);
	});

	it('carries a QoS 2 receipt’s origin across a resubscribe by name, and holds the same ids after it', async () => {
		const { T, name } = activatedTopicTable();
		await T.put('seed', { value: 0 });
		const topic = `${name}/#`;
		const { session, received } = await connect(`own-id-resend-${name}`);
		await session.addSubscription({ topic, qos: 2, rh: 2 }, true);
		await T.put('local', { value: 'local' });
		await applyFromSource(T, 'remote', 'remote', Date.now() + 1000);
		await waitFor(() => values(received).includes('local') && values(received).includes('remote'));
		const before = session.topics.get(topic);
		const localKey = before.unacked.get(delivery(received, 'local').messageId).key;
		const remoteKey = before.unacked.get(delivery(received, 'remote').messageId).key;
		session.subscribed({ topic, qos: 2 });
		const after = session.topics.get(topic);
		assert.notStrictEqual(after, before, 'precondition: the topic state was replaced');
		const names = [...(after.resend?.values() ?? [])].map((resend) => resend[4]).sort();
		assert.deepStrictEqual(names, [SELF, SOURCE].sort());
		const holds = session.holdsOf(after);
		assert.strictEqual(holds.get(OWN_ID), localKey);
		assert.strictEqual(holds.get(0), remoteKey);
		session.disconnect(true);
	});
});
