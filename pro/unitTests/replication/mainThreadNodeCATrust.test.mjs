import { expect } from 'chai';
import sinon from 'sinon';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { X509Certificate } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import mkcert from 'mkcert';
import { WebSocketServer } from 'ws';
import * as coreKeys from '#src/security/keys';
import { databases } from '#src/resources/databases';
import { getThisNodeName } from '#src/server/nodeName';
import { server } from '#src/server/Server';
import { getHDBNodeTable, stopNodeUpdateWatcher } from '#src/pro/replication/knownNodes';
import { sendRecordLockOperation } from '#src/pro/replication/recordLockRpc';
import { monitorNodeCAs, replicationCertificateAuthorities, startOnMainThread } from '#src/pro/replication/replicator';

const require = createRequire(import.meta.url);
const replicationConnection = require('#src/pro/replication/replicationConnection');
const subscriptionManager = require('#src/pro/replication/subscriptionManager');
const shardingBootstrap = require('#src/pro/replication/shardingBootstrap');
const shardingConfiguration = require('#src/config/shardingConfiguration');
const sshKeyOperations = require('#src/pro/security/sshKeyOperations');
const nodeRemoval = require('#src/pro/replication/nodeRemoval');
const recordLockTransport = require('#src/pro/replication/recordLockTransport');
const knownNodes = require('#src/pro/replication/knownNodes');

const APPLY = { operation: 'record_lock_apply_homes', database: 'data' };

async function createAuthority(label) {
	const authority = await mkcert.createCA({
		organization: `Harper-MainThreadTrust-${label}-${Date.now()}`,
		countryCode: 'US',
		state: 'CO',
		locality: 'Denver',
		validity: 1,
	});
	return { ...authority, name: new X509Certificate(authority.cert).subject.match(/CN=(.*)/)[1] };
}

async function waitFor(condition) {
	const deadline = Date.now() + 5_000;
	while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function rejection(promise) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected a rejection');
}

describe('main-thread replication trust of hdb_nodes CAs', function () {
	this.timeout(20_000);
	const sandbox = sinon.createSandbox();
	const keyName = `main-thread-ca-trust-${process.pid}-${Date.now()}.pem`;
	const peers = [];
	const rows = [];
	const authorities = [];
	const sent = [];
	let certTable;
	let savedCerts;
	let priorNodes;
	let priorShards;

	async function startPeer(name, authority) {
		const leaf = await mkcert.createCert({ domains: [name, '127.0.0.1'], validity: 1, ca: authority });
		const httpsServer = createServer({ key: leaf.key, cert: leaf.cert + authority.cert });
		const socketServer = new WebSocketServer({ server: httpsServer });
		const peer = { name, httpsServer, socketServer, accepted: [] };
		socketServer.on('connection', (socket) => peer.accepted.push(socket));
		await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
		peer.url = `wss://127.0.0.1:${httpsServer.address().port}`;
		peers.push(peer);
		return peer;
	}

	async function putRows(...records) {
		const nodes = getHDBNodeTable();
		for (const record of records) {
			await nodes.put(record.name, record);
			rows.push(record.name);
		}
		server.nodes = rows.map((name) => nodes.primaryStore.getSync(name));
	}

	async function peerTrustedBySibling(label, encodeCA = (pem) => pem) {
		await startOnMainThread({});
		const authority = await createAuthority(label);
		authorities.push(authority);
		const peer = await startPeer(`ca-${label}-peer.harper.test`, authority);
		await putRows(
			{ name: peer.name, url: peer.url },
			{ name: `ca-${label}-sibling.harper.test`, url: 'wss://127.0.0.1:1', ca: encodeCA(authority.cert) }
		);
		await waitFor(() => replicationCertificateAuthorities.has(authority.cert));
		return peer;
	}

	before(async () => {
		priorNodes = server.nodes;
		priorShards = server.shards;
		expect(isMainThread, 'the fresh-socket fallback under test is the main thread').to.equal(true);
		certTable = coreKeys.getCertTable();
		databases.system ??= {};
		databases.system.hdb_certificate ??= certTable;
		const snapshot = [];
		for await (const cert of certTable.search([])) snapshot.push({ ...cert });
		savedCerts = snapshot;
		await certTable.clear();

		const nodeName = getThisNodeName();
		const localAuthority = await createAuthority('Local');
		const localCert = await mkcert.createCert({
			domains: [nodeName, '127.0.0.1', 'localhost'],
			validity: 1,
			ca: localAuthority,
		});
		coreKeys.getPrivateKeys().set(keyName, localCert.key);
		await coreKeys.setCertTable({
			name: nodeName,
			uses: ['replication'],
			certificate: localCert.cert,
			private_key_name: keyName,
			is_authority: false,
			is_self_signed: false,
		});
		await coreKeys.setCertTable({
			name: localAuthority.name,
			uses: [],
			certificate: localAuthority.cert,
			is_authority: true,
			is_self_signed: true,
		});

		sandbox.stub(shardingConfiguration, 'ensureShardingConfiguration').resolves();
		sandbox.stub(sshKeyOperations, 'migrateSSHConfigOnce').resolves();
		sandbox.stub(recordLockTransport, 'admitRecordLocks');
		sandbox.stub(subscriptionManager, 'startOnMainThread').resolves();
		sandbox.stub(nodeRemoval, 'liftFenceForOwnRecovery').resolves();
		sandbox.stub(shardingBootstrap, 'startShardingBootstrap');
		sandbox.stub(replicationConnection, 'replicateOverWS').callsFake((socket) => ({
			async sendOperation(operation) {
				sent.push({ operation, open: socket.readyState === 1 });
				return { applied: true };
			},
		}));
	});

	after(async () => {
		sandbox.restore();
		stopNodeUpdateWatcher('ca-monitor');
		for (const authority of authorities) replicationCertificateAuthorities.delete(authority.cert);
		server.nodes = priorNodes;
		server.shards = priorShards;
		const nodes = getHDBNodeTable();
		for (const name of rows) await nodes.delete(name);
		for (const peer of peers) {
			for (const socket of peer.accepted) socket.terminate();
			peer.socketServer.close();
			await new Promise((resolve) => peer.httpsServer.close(resolve));
		}
		coreKeys.getPrivateKeys().delete(keyName);
		if (certTable && savedCerts) {
			await certTable.clear();
			for (const cert of savedCerts) await certTable.put(cert);
		}
	});

	it('trusts a peer whose CA is only on another hdb_nodes row once the main thread has started', async () => {
		const authority = await createAuthority('Peer');
		authorities.push(authority);
		const peer = await startPeer('ca-peer.harper.test', authority);
		await putRows(
			{ name: peer.name, url: peer.url },
			{ name: 'ca-sibling.harper.test', url: 'wss://127.0.0.1:1', ca: authority.cert }
		);

		await startOnMainThread({});

		expect(await sendRecordLockOperation(peer.name, 'data', { ...APPLY }, 5_000)).to.deep.equal({ applied: true });
		expect(peer.accepted).to.have.lengthOf(1);
		expect(sent).to.have.lengthOf(1);
		expect(sent[0]).to.deep.include({ open: true });
		expect(sent[0].operation).to.include({ operation: 'record_lock_apply_homes' });
	});

	it('trusts a CA whose row arrives after startup', async () => {
		// a dial first, so this thread's cached replication TLS context predates the late CA
		const early = await peerTrustedBySibling('early');
		expect(await sendRecordLockOperation(early.name, 'data', { ...APPLY }, 5_000)).to.deep.equal({ applied: true });
		const authority = await createAuthority('Late');
		authorities.push(authority);
		const peer = await startPeer('ca-late-peer.harper.test', authority);
		await putRows(
			{ name: peer.name, url: peer.url },
			{ name: 'ca-late-sibling.harper.test', url: 'wss://127.0.0.1:1', ca: authority.cert }
		);
		await waitFor(() => replicationCertificateAuthorities.has(authority.cert));

		expect(await sendRecordLockOperation(peer.name, 'data', { ...APPLY }, 5_000)).to.deep.equal({ applied: true });
		expect(peer.accepted).to.have.lengthOf(1);
	});

	it('still rejects a peer whose issuer is on no hdb_nodes row', async () => {
		const peer = await startPeer('ca-stranger.harper.test', await createAuthority('Stranger'));
		await putRows({ name: peer.name, url: peer.url });

		const error = await rejection(sendRecordLockOperation(peer.name, 'data', { ...APPLY }, 5_000));
		expect(error.message).to.match(/self-signed certificate in certificate chain/);
		expect(peer.accepted).to.have.lengthOf(0);
	});

	it("still checks the peer's hostname against its certificate", async () => {
		const trusted = await peerTrustedBySibling('hostname');
		await putRows({ name: 'ca-wrong-name.harper.test', url: trusted.url });
		const acceptedBefore = trusted.accepted.length;

		const error = await rejection(sendRecordLockOperation('ca-wrong-name.harper.test', 'data', { ...APPLY }, 5_000));
		expect(error.message).to.match(/does not match certificate's altnames/);
		expect(trusted.accepted).to.have.lengthOf(acceptedBefore);
	});

	it('ignores a ca that is neither text nor bytes, so other peers stay trusted', async () => {
		const peer = await peerTrustedBySibling('malformed');
		await putRows({ name: 'ca-malformed.harper.test', url: 'wss://127.0.0.1:1', ca: ['not', 'a', 'pem'] });
		stopNodeUpdateWatcher('ca-monitor');
		monitorNodeCAs();

		expect([...replicationCertificateAuthorities].every((ca) => typeof ca === 'string')).to.equal(true);
		expect(await sendRecordLockOperation(peer.name, 'data', { ...APPLY }, 5_000)).to.deep.equal({ applied: true });
	});

	it('trusts a CA stored as PEM bytes', async () => {
		const peer = await peerTrustedBySibling('bytes', (pem) => Buffer.from(pem));

		expect(await sendRecordLockOperation(peer.name, 'data', { ...APPLY }, 5_000)).to.deep.equal({ applied: true });
	});

	it('finishes startup when loading the CAs throws, and loads them on a retry', async () => {
		const authority = await createAuthority('Retry');
		authorities.push(authority);
		await putRows({ name: 'ca-retry.harper.test', url: 'wss://127.0.0.1:1', ca: authority.cert });
		stopNodeUpdateWatcher('ca-monitor');
		replicationCertificateAuthorities.delete(authority.cert);
		const subscribe = sandbox.stub(knownNodes, 'subscribeToNodeUpdates').callThrough();
		subscribe.onFirstCall().throws(new Error('scan failed'));
		recordLockTransport.admitRecordLocks.resetHistory();
		shardingBootstrap.startShardingBootstrap.resetHistory();
		try {
			await startOnMainThread({});
			expect(recordLockTransport.admitRecordLocks.callCount).to.equal(1);
			expect(shardingBootstrap.startShardingBootstrap.callCount).to.equal(1);
			expect(replicationCertificateAuthorities.has(authority.cert)).to.equal(false);

			await waitFor(() => replicationCertificateAuthorities.has(authority.cert));
			expect(replicationCertificateAuthorities.has(authority.cert)).to.equal(true);
		} finally {
			subscribe.restore();
		}
	});

	it("loads every row's CA before monitorNodeCAs returns", async () => {
		const authority = await createAuthority('Sync');
		authorities.push(authority);
		await putRows({ name: 'ca-sync.harper.test', url: 'wss://127.0.0.1:1', ca: authority.cert });
		stopNodeUpdateWatcher('ca-monitor');
		replicationCertificateAuthorities.delete(authority.cert);

		monitorNodeCAs();
		expect(replicationCertificateAuthorities.has(authority.cert)).to.equal(true);
	});

	async function notifiedOfNewCA(label, notifications) {
		const authority = await createAuthority(label);
		authorities.push(authority);
		const before = notifications();
		await putRows({ name: `ca-${label.toLowerCase()}.harper.test`, url: 'wss://127.0.0.1:1', ca: authority.cert });
		const deadline = Date.now() + 5_000;
		while (notifications() === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
		return replicationCertificateAuthorities.has(authority.cert) && notifications() > before;
	}

	it('keeps a listener whose initial scan threw when called again without one', async () => {
		let notified = 0;
		const subscribe = knownNodes.subscribeToNodeUpdates;
		const failingScan = sandbox.stub(knownNodes, 'subscribeToNodeUpdates').callsFake((listener, key) => {
			subscribe(listener, key);
			throw new Error('scan failed');
		});
		try {
			expect(() => monitorNodeCAs(() => notified++)).to.throw('scan failed');
		} finally {
			failingScan.restore();
		}

		monitorNodeCAs();
		expect(await notifiedOfNewCA('AfterThrow', () => notified)).to.equal(true);
	});

	it('refreshes server.nodes and keeps the listener when called again without one', async () => {
		let notified = 0;
		monitorNodeCAs(() => notified++);
		await putRows({ name: 'registry.harper.test', url: 'wss://127.0.0.1:1' });
		server.nodes = [];

		monitorNodeCAs();
		expect(server.nodes.map((node) => node.name)).to.include('registry.harper.test');
		expect(await notifiedOfNewCA('Added', () => notified)).to.equal(true);
	});

	it('notifies the listener only for a CA a refresh adds', async () => {
		let notified = 0;
		monitorNodeCAs(() => notified++);
		const before = notified;

		monitorNodeCAs();
		expect(notified).to.equal(before);
		expect(await notifiedOfNewCA('Refresh', () => notified)).to.equal(true);
	});

	it('retries through a refresh a notification that threw', async () => {
		let calls = 0;
		let failNext = false;
		monitorNodeCAs(() => {
			calls++;
			if (failNext) {
				failNext = false;
				throw new Error('listener failed');
			}
		});
		failNext = true;
		const authority = await createAuthority('Pending');
		authorities.push(authority);
		const before = calls;
		await putRows({ name: 'ca-pending.harper.test', url: 'wss://127.0.0.1:1', ca: authority.cert });
		await waitFor(() => calls > before);
		expect(failNext, 'the live delivery threw').to.equal(false);
		const afterThrow = calls;

		monitorNodeCAs();
		expect(calls).to.be.greaterThan(afterThrow);
	});

	it('keeps one pending CA-load retry, and drops it once a load succeeds', async () => {
		const subscribe = sandbox.stub(knownNodes, 'subscribeToNodeUpdates').callThrough();
		subscribe.onCall(0).throws(new Error('scan failed'));
		subscribe.onCall(1).throws(new Error('scan failed'));
		subscribe.onCall(3).throws(new Error('scan failed'));
		try {
			await startOnMainThread({});
			await startOnMainThread({});
			await new Promise((resolve) => setTimeout(resolve, 1_100));
			expect(subscribe.callCount, 'two failed loads arm one retry').to.equal(3);

			await startOnMainThread({});
			monitorNodeCAs();
			await new Promise((resolve) => setTimeout(resolve, 1_100));
			expect(subscribe.callCount, 'a load that succeeds drops the retry').to.equal(5);
		} finally {
			subscribe.restore();
		}
	});

	it('notifies the listener again after a notification throws', async () => {
		const certs = [];
		for (const label of ['ThrowA', 'ThrowB']) {
			const authority = await createAuthority(label);
			authorities.push(authority);
			certs.push(authority.cert);
			await putRows({ name: `ca-${label.toLowerCase()}.harper.test`, url: 'wss://127.0.0.1:1', ca: authority.cert });
		}
		monitorNodeCAs();
		expect(certs.every((cert) => replicationCertificateAuthorities.has(cert))).to.equal(true);
		let calls = 0;

		monitorNodeCAs(() => {
			if (++calls === 1) throw new Error('listener failed');
		});
		expect(calls).to.be.greaterThan(1);
	});
});
