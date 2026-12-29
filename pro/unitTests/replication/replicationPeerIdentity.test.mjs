import assert from 'node:assert';
import { getHDBNodeTable } from '#src/pro/replication/knownNodes';
import { identifyReplicationPeer } from '#src/pro/replication/replicationPeerIdentity';

const SERIAL = 'ABCDEF0123';
const NO_VERIFICATION = false;

function certificateFor(...names) {
	return {
		subject: { CN: names[0] },
		subjectaltname: names.map((name) => `DNS:${name}`).join(', '),
		serialNumber: SERIAL,
	};
}

describe('identifyReplicationPeer', function () {
	this.timeout(30_000);
	const routes = new Map();
	// Once an earlier suite in the run has turned auditing on, a delete (even of an absent row) leaves its key
	// visible to a key scan, which the upgrade's key-only fallback reads as a node; so every test takes fresh names.
	let CERT_NODE;
	let ADDRESS_NODE;
	let testNumber = 0;

	beforeEach(() => {
		testNumber++;
		CERT_NODE = `peer-identity-cert-${process.pid}-${Date.now()}-${testNumber}`;
		ADDRESS_NODE = `peer-identity-address-${process.pid}-${Date.now()}-${testNumber}`;
	});
	afterEach(async () => {
		await getHDBNodeTable().delete(CERT_NODE);
		await getHDBNodeTable().delete(ADDRESS_NODE);
	});

	it('identifies a verified certificate by the first name with a node row', async () => {
		const evidence = { authorized: true, peerCertificate: certificateFor('unknown-name', CERT_NODE), ip: ADDRESS_NODE };
		assert.deepStrictEqual(await identifyReplicationPeer(evidence, NO_VERIFICATION, routes), {
			outcome: 'unknown-certificate',
			hostnames: ['unknown-name', CERT_NODE],
		});
		await getHDBNodeTable().put(CERT_NODE, { name: CERT_NODE, replicates: true });
		const identity = await identifyReplicationPeer(evidence, NO_VERIFICATION, routes);
		assert.strictEqual(identity.outcome, 'certificate');
		assert.strictEqual(identity.node.name, CERT_NODE);
	});

	it('never falls back to the source address when a verified certificate names no node', async () => {
		await getHDBNodeTable().put(ADDRESS_NODE, { name: ADDRESS_NODE, replicates: true });
		const evidence = { authorized: true, peerCertificate: certificateFor('unknown-name'), ip: ADDRESS_NODE };
		assert.strictEqual(
			(await identifyReplicationPeer(evidence, NO_VERIFICATION, routes)).outcome,
			'unknown-certificate'
		);
	});

	it('identifies a peer without a verified certificate by its source address', async () => {
		const evidence = { authorized: false, peerCertificate: certificateFor(CERT_NODE), ip: ADDRESS_NODE };
		assert.strictEqual((await identifyReplicationPeer(evidence, NO_VERIFICATION, routes)).outcome, 'unknown-address');
		await getHDBNodeTable().put(CERT_NODE, { name: CERT_NODE, replicates: true });
		assert.strictEqual(
			(await identifyReplicationPeer(evidence, NO_VERIFICATION, routes)).outcome,
			'unknown-address',
			'an unverified certificate proves nothing'
		);
		await getHDBNodeTable().put(ADDRESS_NODE, { name: ADDRESS_NODE, replicates: true });
		const identity = await identifyReplicationPeer(evidence, NO_VERIFICATION, routes);
		assert.strictEqual(identity.outcome, 'address');
		assert.strictEqual(identity.node.name, ADDRESS_NODE);
		assert.deepStrictEqual(await identifyReplicationPeer({ authorized: false }, NO_VERIFICATION, routes), {
			outcome: 'none',
		});
	});

	it('refuses a certificate whose serial the node row revokes', async () => {
		await getHDBNodeTable().put(CERT_NODE, { name: CERT_NODE, replicates: true, revoked_certificates: [SERIAL] });
		const evidence = { authorized: true, peerCertificate: certificateFor(CERT_NODE) };
		const identity = await identifyReplicationPeer(evidence, NO_VERIFICATION, routes);
		assert.strictEqual(identity.outcome, 'revoked');
		assert.strictEqual(identity.node.name, CERT_NODE);
	});

	it("verifies a connection's certificate once, and still reads its revocations on every later lookup", async () => {
		await getHDBNodeTable().put(CERT_NODE, { name: CERT_NODE, replicates: true });
		const evidence = { authorized: true, peerCertificate: certificateFor(CERT_NODE) };
		const first = identifyReplicationPeer(evidence, NO_VERIFICATION, routes, false);
		assert.ok(first instanceof Promise);
		assert.strictEqual((await first).outcome, 'certificate');

		const later = identifyReplicationPeer(evidence, NO_VERIFICATION, routes, false);
		assert.ok(!(later instanceof Promise));
		assert.strictEqual(later.outcome, 'certificate');

		await getHDBNodeTable().put(CERT_NODE, { name: CERT_NODE, replicates: true, revoked_certificates: [SERIAL] });
		assert.strictEqual(identifyReplicationPeer(evidence, NO_VERIFICATION, routes, false).outcome, 'revoked');
	});

	it('keeps a failed certificate check for a while before checking again', async () => {
		await getHDBNodeTable().put(CERT_NODE, { name: CERT_NODE, replicates: true });
		const evidence = {
			authorized: true,
			peerCertificate: certificateFor(CERT_NODE),
			verification: Promise.resolve({ valid: false, status: 'revoked' }),
			retryVerificationAt: Date.now() + 60_000,
		};
		assert.strictEqual((await identifyReplicationPeer(evidence, NO_VERIFICATION, routes, false)).outcome, 'unverified');
		evidence.retryVerificationAt = Date.now();
		assert.strictEqual(
			(await identifyReplicationPeer(evidence, NO_VERIFICATION, routes, false)).outcome,
			'certificate'
		);
		assert.strictEqual(evidence.retryVerificationAt, undefined);
	});

	it('stops identifying a node once its row is removed', async () => {
		await getHDBNodeTable().put(CERT_NODE, { name: CERT_NODE, replicates: true });
		const evidence = { authorized: true, peerCertificate: certificateFor(CERT_NODE) };
		assert.strictEqual(
			(await identifyReplicationPeer(evidence, NO_VERIFICATION, routes, false)).outcome,
			'certificate'
		);
		await getHDBNodeTable().delete(CERT_NODE);
		assert.strictEqual(
			(await identifyReplicationPeer(evidence, NO_VERIFICATION, routes, false)).outcome,
			'unknown-certificate'
		);
	});

	it('identifies a node from a configured route before its row exists', async () => {
		const evidence = { authorized: true, peerCertificate: certificateFor(CERT_NODE) };
		const identity = await identifyReplicationPeer(
			evidence,
			NO_VERIFICATION,
			new Map([[CERT_NODE, { name: CERT_NODE, url: `wss://${CERT_NODE}:9933` }]])
		);
		assert.strictEqual(identity.outcome, 'certificate');
		assert.strictEqual(identity.node.url, `wss://${CERT_NODE}:9933`);
	});
});
