/**
 * mergeReplicationCAs builds an operation dial's trusted CAs (sendOperationToNode): the replication CA set
 * that monitorNodeCAs keeps, the secure context's own CAs, and the target peer's own CA (its hdb_nodes.ca),
 * which covers a row this thread's CA watcher has not seen yet.
 */

import { expect } from 'chai';
import { mergeReplicationCAs } from '#src/pro/replication/replicationConnection';
import { replicationCertificateAuthorities } from '#src/pro/replication/replicator';

describe('mergeReplicationCAs — replicated-operation per-node CA trust', () => {
	const REPL_CA = '-----BEGIN CERTIFICATE-----\nREPLICATION_SET_CA\n-----END CERTIFICATE-----';
	const STATIC_CA = '-----BEGIN CERTIFICATE-----\nSECURE_CONTEXT_CA\n-----END CERTIFICATE-----';
	const NODE_CA = '-----BEGIN CERTIFICATE-----\nPEER_SPECIFIC_CA\n-----END CERTIFICATE-----';

	beforeEach(() => replicationCertificateAuthorities.add(REPL_CA));
	afterEach(() => replicationCertificateAuthorities.delete(REPL_CA));

	it('combines the replication CA set with the secure context CAs', () => {
		const result = mergeReplicationCAs([STATIC_CA]);
		expect(result).to.include(REPL_CA);
		expect(result).to.include(STATIC_CA);
	});

	it('omits any per-node CA when none is supplied', () => {
		const result = mergeReplicationCAs([STATIC_CA]);
		expect(result).to.not.include(NODE_CA);
	});

	it("adds the peer's specific CA when nodeCA is supplied (the operation-path fix)", () => {
		const result = mergeReplicationCAs([STATIC_CA], NODE_CA);
		expect(result).to.include(REPL_CA);
		expect(result).to.include(STATIC_CA);
		expect(result).to.include(NODE_CA);
	});

	it('does not mutate the shared replication CA set', () => {
		const sizeBefore = replicationCertificateAuthorities.size;
		mergeReplicationCAs([STATIC_CA], NODE_CA);
		expect(replicationCertificateAuthorities.size).to.equal(sizeBefore);
	});

	it('tolerates an absent availableCAs (secure context without availableCAs)', () => {
		expect(() => mergeReplicationCAs(undefined)).to.not.throw();
		const result = mergeReplicationCAs(undefined, NODE_CA);
		expect(result).to.include(REPL_CA);
		expect(result).to.include(NODE_CA);
	});
});
