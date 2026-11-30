const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table, databases } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { getSession, replayOrphanedWills } = require('#src/server/DurableSubscriptionsSession');
const { processIncarnation } = require('#src/server/threads/processIncarnation');
const env = require('#src/utility/environment/environmentManager');
const { localPrincipal } = require('#src/security/user');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { setTimeout: delay } = require('node:timers/promises');

const { listReplicationPeers } = require('#src/server/replicationMembership');
const { replicationConfirmation } = require('#src/resources/DatabaseTransaction');
const { ClientError } = require('#src/utility/errors/hdbError');

const PREVIOUS_PROCESS = 'previous-process';
const LOCAL_WILL_USER = { username: 'local', _localPrincipal: true };

let sequence = 0;
function topicTable() {
	const name = `WillReplayTopic${++sequence}`;
	const T = table({
		table: name,
		database: `will_replay_${name}`,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
	Resources.resources.set(name, T, { mqtt: true });
	return { T, name };
}

const wills = () => databases.system.hdb_session_will;

async function willRows(clientId) {
	const rows = [];
	for await (const will of wills().search({})) if (will.id[0] === clientId) rows.push(will);
	return rows;
}

const willFor = (name, clientId, value) => ({ topic: `${name}/${clientId}`, data: { value }, qos: 0, retain: true });

const connectWithWill = (name, clientId, value) =>
	getSession({ clientId, user: localPrincipal(), clean: true, will: willFor(name, clientId, value) });

/** A stored will from a previous process. */
async function crashedConnection(name, clientId, value) {
	const session = await connectWithWill(name, clientId, value);
	const [row] = await willRows(clientId);
	assert.strictEqual(row.processIncarnation, processIncarnation, 'a will row records the process that wrote it');
	await wills().put({ ...row, processIncarnation: PREVIOUS_PROCESS });
	return session;
}

describe('MQTT will replay at startup', function () {
	this.timeout(30_000);
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
	});

	it('publishes the will a crashed process left once, when its client has not connected since', async () => {
		const { T, name } = topicTable();
		await crashedConnection(name, 'gone', 1);
		await replayOrphanedWills();
		assert.strictEqual((await T.get('gone'))?.value, 1);
		assert.deepStrictEqual(await willRows('gone'), []);
		await replayOrphanedWills();
		assert.deepStrictEqual(await willRows('gone'), []);
	});

	it('discards the old will of a client that reconnected here, and leaves the new connection’s will alone', async () => {
		const { T, name } = topicTable();
		await crashedConnection(name, 'back', 1);
		const live = await connectWithWill(name, 'back', 2);
		await replayOrphanedWills();
		assert.equal(await T.get('back'), null, 'neither will is published while the client is connected');
		assert.deepStrictEqual(
			(await willRows('back')).map((row) => row.id),
			[['back', live.incarnation]]
		);
		live.disconnect(false);
		await waitFor(async () => (await T.get('back'))?.value === 2, {
			message: 'the new connection’s will is published',
		});
		await waitFor(async () => (await willRows('back')).length === 0, { message: 'its row is deleted' });
	});

	it('holds a reconnect until the old will it races has been published and removed', async () => {
		const { name, T } = topicTable();
		const clientId = 'reconnect-during-publication';
		await crashedConnection(name, clientId, 1);
		const started = Promise.withResolvers();
		const resume = Promise.withResolvers();
		class DelayedTopic extends T {
			static async put(...args) {
				started.resolve();
				await resume.promise;
				return super.put(...args);
			}
		}
		Resources.resources.set(name, DelayedTopic, { mqtt: true });
		const replay = replayOrphanedWills();
		let connected = false;
		let reconnect;
		try {
			await started.promise;
			reconnect = connectWithWill(name, clientId, 2).then((session) => {
				connected = true;
				return session;
			});
			await delay(100);
			assert.strictEqual(connected, false, 'CONNECT waits while the old will publishes');
		} finally {
			resume.resolve();
			await replay;
			Resources.resources.set(name, T, { mqtt: true });
		}
		const live = await reconnect;
		assert.strictEqual((await T.get(clientId)).value, 1);
		assert.deepStrictEqual(
			(await willRows(clientId)).map((row) => row.id),
			[live.willId]
		);
	});

	describe('shutdown confirmation', () => {
		afterEach(() => replicationConfirmation(undefined));

		for (const retain of [false, true]) {
			it(`waits for every peer to confirm a ${retain ? 'retained' : 'transient'} shutdown will`, async () => {
				const { T, name } = topicTable();
				const clientId = `confirm-${retain}`;
				const session = await getSession({
					clientId,
					user: localPrincipal(),
					clean: true,
					will: { ...willFor(name, clientId, 1), retain },
				});
				const requested = [];
				const confirmed = Promise.withResolvers();
				replicationConfirmation((database, version, count) => {
					requested.push({ database, version, count });
					return confirmed.promise;
				});
				let settled = false;
				const publication = session.publishWill(session.willId, 2).then(() => (settled = true));
				await waitFor(() => requested.length === 1, { message: 'the will commit waits for confirmation' });
				const audit = [...T.auditStore.getRange({ start: 1 })].find((entry) => entry.recordId === clientId);
				assert(audit, 'the topic database contains the published will');
				assert.deepStrictEqual(requested[0], { database: T.databaseName, version: audit.txnLogKey, count: 2 });
				assert.strictEqual(settled, false, 'the publication waits for its peers');
				confirmed.resolve();
				await publication;
				if (retain) assert.strictEqual((await T.get(clientId)).value, 1);
				await session.deleteShutdownWill(session.willId);
			});
		}

		it('keeps a shutdown will published when its peers never confirm it', async () => {
			const { T, name } = topicTable();
			const session = await connectWithWill(name, 'unconfirmed', 3);
			replicationConfirmation(() => Promise.reject(new Error('no peer answered')));
			assert(await session.publishWill(session.willId, 1));
			assert.strictEqual((await T.get('unconfirmed')).value, 3);
			await session.deleteShutdownWill(session.willId);
		});

		it('publishes a shutdown will unconfirmed when its database replicates to fewer peers', async () => {
			const { T, name } = topicTable();
			const session = await connectWithWill(name, 'fewer-peers', 4);
			const counts = [];
			replicationConfirmation(
				() => Promise.resolve(),
				(_database, count) => {
					counts.push(count);
					if (count > 1) throw new ClientError('Cannot confirm replication to more nodes than this database has');
				}
			);
			assert(await session.publishWill(session.willId, 3));
			assert.deepStrictEqual(counts, [3]);
			assert.strictEqual((await T.get('fewer-peers')).value, 4);
			await session.deleteShutdownWill(session.willId);
		});

		it('does not retry a refused shutdown will once the drain deadline has passed', async () => {
			const { T, name } = topicTable();
			const session = await connectWithWill(name, 'refused-at-deadline', 5);
			const stop = new AbortController();
			let attempts = 0;
			replicationConfirmation(
				() => Promise.resolve(),
				() => {
					attempts++;
					stop.abort();
					throw new ClientError('Cannot confirm replication to more nodes than this database has');
				}
			);
			await assert.rejects(session.publishWill(session.willId, 2, stop.signal), { statusCode: 400 });
			assert.strictEqual(attempts, 1);
			assert.equal(await T.get('refused-at-deadline'), null);
			await session.deleteShutdownWill(session.willId);
		});
	});

	it('keeps the shutdown publisher in charge if the client drops during its will delay', async () => {
		const { T, name } = topicTable();
		const session = await connectWithWill(name, 'during-drain', 7);
		const id = session.willId;
		session.disconnect(false, true);
		assert.deepStrictEqual(session.willId, id);
		assert.equal(await T.get('during-drain'), null);
		assert(await session.publishWill(id));
		await session.deleteShutdownWill(id);
		assert.strictEqual((await T.get('during-drain')).value, 7);
	});

	it('settles a crashed will rejected by a missing target', async () => {
		await crashedConnection('AbsentWillReplayTarget', 'no-target', 1);
		assert(await replayOrphanedWills());
		assert.deepStrictEqual(await willRows('no-target'), []);
	});

	it('does not start a shutdown publication after the drain deadline', async () => {
		const { T, name } = topicTable();
		const session = await connectWithWill(name, 'past-deadline', 1);
		assert.strictEqual(await session.publishWill(session.willId, 0, AbortSignal.abort()), false);
		assert.equal(await T.get('past-deadline'), null);
		await session.deleteShutdownWill(session.willId);
	});

	it('counts a configured route to a known node once for shutdown confirmation', async () => {
		const nodes =
			databases.system?.hdb_nodes ||
			table({
				database: 'system',
				table: 'hdb_nodes',
				attributes: [{ name: 'name', isPrimaryKey: true }],
			});
		const name = 'will-confirmation-peer';
		const host = 'will-peer.example:9932';
		const urlNode = 'will-url-peer';
		const previous = env.get('replication_routes');
		try {
			await nodes.put({ name, host });
			await nodes.put({ name: urlNode, url: 'wss://will-url-peer.example:9933' });
			env.setProperty('replication_routes', [
				name,
				host,
				host,
				'wss://will-url-peer.example:9933',
				'will-url-peer.example:9933',
				{ hostname: 'will-url-peer.example', port: 9933 },
				'will-url-peer.example:19933',
				'second-peer',
				'second-peer',
			]);
			const peers = listReplicationPeers();
			assert.deepStrictEqual(
				peers.filter((peer) => peer.includes('will-') || peer.includes('second-peer')).sort(),
				['route second-peer', 'route will-url-peer.example:19933', name, urlNode].sort(),
				'a peer on another port of the same host is its own peer'
			);
		} finally {
			await nodes.delete(name);
			await nodes.delete(urlNode);
			env.setProperty('replication_routes', previous);
		}
	});

	it('drops dead process rows without publication when a peer route is configured', async () => {
		const { T, name } = topicTable();
		await crashedConnection(name, 'peer', 1);
		const live = await connectWithWill(name, 'sibling', 2);
		const previous = env.get('replication_routes');
		try {
			env.setProperty('replication_routes', ['peer']);
			await replayOrphanedWills();
		} finally {
			env.setProperty('replication_routes', previous);
		}
		assert.equal(await T.get('peer'), null);
		assert.deepStrictEqual(await willRows('peer'), []);
		assert.deepStrictEqual(
			(await willRows('sibling')).map((row) => row.id),
			[live.willId]
		);
	});

	it('a will-less reconnect cancels a scalar will left by an earlier release', async () => {
		const { T, name } = topicTable();
		await wills().put({ id: 'legacy-scalar', ...willFor(name, 'legacy-scalar', 1), user: LOCAL_WILL_USER });
		await getSession({ clientId: 'legacy-scalar', clean: true, user: localPrincipal() });
		await replayOrphanedWills();
		assert.equal(await T.get('legacy-scalar'), null);
		assert.equal(await wills().get('legacy-scalar'), null);
	});

	it('never touches a will row the running process wrote', async () => {
		const { T, name } = topicTable();
		const live = await connectWithWill(name, 'live', 1);
		await replayOrphanedWills();
		assert.equal(await T.get('live'), null);
		assert.deepStrictEqual(
			(await willRows('live')).map((row) => row.id),
			[['live', live.incarnation]]
		);
		live.disconnect(false);
		await waitFor(async () => (await T.get('live'))?.value === 1, { message: 'its own disconnect publishes it' });
	});

	it('recovers an unstamped will from an older release unless its client has reconnected', async () => {
		const { T, name } = topicTable();
		await wills().put({ id: ['legacy', 'old-connection'], ...willFor(name, 'legacy', 1), user: LOCAL_WILL_USER });
		await wills().put({
			id: ['legacy-back', 'old-connection'],
			...willFor(name, 'legacy-back', 2),
			user: LOCAL_WILL_USER,
		});
		const live = await connectWithWill(name, 'legacy-back', 3);
		await replayOrphanedWills();
		assert.strictEqual((await T.get('legacy'))?.value, 1);
		assert.equal(await T.get('legacy-back'), null);
		assert.deepStrictEqual(await willRows('legacy'), []);
		assert.deepStrictEqual(
			(await willRows('legacy-back')).map((row) => row.id),
			[['legacy-back', live.incarnation]]
		);
	});

	it('replays a crashed connection’s will that has no client id', async () => {
		const { T, name } = topicTable();
		await wills().put({
			id: ['', 'anonymous-connection'],
			processIncarnation: PREVIOUS_PROCESS,
			...willFor(name, 'anonymous', 1),
			user: LOCAL_WILL_USER,
		});
		await replayOrphanedWills();
		assert.strictEqual((await T.get('anonymous'))?.value, 1);
		assert.deepStrictEqual(await willRows(''), []);
	});

	it('leaves an orphan for the next boot when recovery is stopping', async () => {
		const { T, name } = topicTable();
		await crashedConnection(name, 'stopping', 1);
		await replayOrphanedWills(() => true);
		assert.equal(await T.get('stopping'), null);
		assert.strictEqual((await willRows('stopping')).length, 1);
	});
});
