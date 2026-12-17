/**
 * The main thread dials peers over fresh sockets (record-lock RPCs, replicated operations, sharding
 * bootstrap), so it must trust every hdb_nodes row's CA, as the worker threads do. A peer whose own row
 * carries no `ca`, while another row carries the CA that signed its certificate, is the shape that
 * failed `record_lock_apply_homes` with "self-signed certificate in certificate chain".
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { X509Certificate } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import mkcert from 'mkcert';
import { WebSocketServer } from 'ws';
import * as coreKeys from '#src/core/security/keys';
import { databases } from '#src/core/resources/databases';
import { getThisNodeName } from '#src/core/server/nodeName';
import { server } from '#src/core/server/Server';
import { getHDBNodeTable, stopNodeUpdateWatcher } from '#src/replication/knownNodes';
import { sendRecordLockOperation } from '#src/replication/recordLockRpc';
import { monitorNodeCAs, replicationCertificateAuthorities, startOnMainThread } from '#src/replication/replicator';

const require = createRequire(import.meta.url);
const replicationConnection = require('#src/replication/replicationConnection');
const subscriptionManager = require('#src/replication/subscriptionManager');
const shardingBootstrap = require('#src/replication/shardingBootstrap');
const shardingConfiguration = require('#src/core/config/shardingConfiguration');
const sshKeyOperations = require('#src/security/sshKeyOperations');
const nodeRemoval = require('#src/replication/nodeRemoval');
const recordLockTransport = require('#src/replication/recordLockTransport');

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

	/** A replication peer on loopback whose certificate `authority` signed, presented with its chain. */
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

	/** Writes the rows, and lists them on `server.nodes` as the main thread's subscription manager does. */
	async function putRows(...records) {
		const nodes = getHDBNodeTable();
		for (const record of records) {
			await nodes.put(record.name, record);
			rows.push(record.name);
		}
		server.nodes = rows.map((name) => nodes.primaryStore.getSync(name));
	}

	before(async () => {
		expect(isMainThread, 'the fresh-socket fallback under test is the main thread').to.equal(true);
		certTable = coreKeys.getCertTable();
		databases.system ??= {};
		databases.system.hdb_certificate ??= certTable;
		savedCerts = [];
		for await (const cert of certTable.search([])) savedCerts.push({ ...cert });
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

		priorNodes = server.nodes;
		priorShards = server.shards;
		sandbox.stub(shardingConfiguration, 'ensureShardingConfiguration').resolves();
		sandbox.stub(sshKeyOperations, 'migrateSSHConfigOnce').resolves();
		sandbox.stub(recordLockTransport, 'admitRecordLocks');
		sandbox.stub(subscriptionManager, 'startOnMainThread').resolves();
		sandbox.stub(nodeRemoval, 'liftFenceForOwnRecovery').resolves();
		sandbox.stub(shardingBootstrap, 'startShardingBootstrap');
		// the real socket must be open before the operation is sent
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
		if (certTable) {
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
		const authority = await createAuthority('Late');
		authorities.push(authority);
		const peer = await startPeer('ca-late-peer.harper.test', authority);
		await putRows(
			{ name: peer.name, url: peer.url },
			{ name: 'ca-late-sibling.harper.test', url: 'wss://127.0.0.1:1', ca: authority.cert }
		);
		const deadline = Date.now() + 5_000;
		while (!replicationCertificateAuthorities.has(authority.cert) && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 10));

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
		const trusted = peers[0];
		await putRows({ name: 'ca-wrong-name.harper.test', url: trusted.url });
		const acceptedBefore = trusted.accepted.length;

		const error = await rejection(sendRecordLockOperation('ca-wrong-name.harper.test', 'data', { ...APPLY }, 5_000));
		expect(error.message).to.match(/does not match certificate's altnames/);
		expect(trusted.accepted).to.have.lengthOf(acceptedBefore);
	});

	// with threads.count 0 the main thread runs both startOnMainThread and start(), whose listener rebuilds the
	// inbound TLS contexts
	it('keeps the CA watcher that has a listener when called again without one', async () => {
		let notified = 0;
		monitorNodeCAs(() => notified++);
		monitorNodeCAs();
		const authority = await createAuthority('Added');
		authorities.push(authority);
		const notifiedBefore = notified;
		await putRows({ name: 'ca-added.harper.test', url: 'wss://127.0.0.1:1', ca: authority.cert });
		const deadline = Date.now() + 5_000;
		while (notified === notifiedBefore && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 10));

		expect(replicationCertificateAuthorities.has(authority.cert)).to.equal(true);
		expect(notified).to.be.greaterThan(notifiedBefore);
	});
});
