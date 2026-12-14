import { verifyCertificate } from '../../security/certificateVerification/index.ts';
import { getHostnamesFromCertificate } from '../../security/keys.js';
import { isValidNodeRecord, readNodeForAuth } from './knownNodes.ts';

/** What a replication upgrade's transport proved about its peer, captured so a later lookup needs no request. */
export interface ReplicationPeerEvidence {
	authorized: boolean;
	peerCertificate?: any;
	ip?: string;
	hostnames?: string[];
	verification?: Promise<{ valid: boolean; status?: string }>;
	verified?: boolean;
	retryVerificationAt?: number;
}

/** How long a failed certificate check answers for a connection before its next operation checks again. */
const VERIFICATION_RETRY_MS = 30_000;

export type ReplicationPeerIdentity =
	| { outcome: 'certificate' | 'address'; node: any }
	| { outcome: 'unverified'; node: any; status: string }
	| { outcome: 'revoked'; node: any }
	| { outcome: 'unknown-certificate'; hostnames: string[] }
	| { outcome: 'unknown-address' | 'none' };

/**
 * The `hdb_nodes` node a replication peer's connection identifies: a TLS-verified certificate's names, else
 * its source address. A certificate that names no node, fails verification or is revoked never falls back
 * to the address. Synchronous unless the certificate still has to be verified.
 */
export function identifyReplicationPeer(
	evidence: ReplicationPeerEvidence,
	mtls: unknown,
	routeByHostname: Map<string, any>,
	tolerant = true
): ReplicationPeerIdentity | Promise<ReplicationPeerIdentity> {
	const { peerCertificate } = evidence;
	if (evidence.authorized && peerCertificate?.subjectaltname) {
		const hostnames = (evidence.hostnames ??= [...new Set<string>(getHostnamesFromCertificate(peerCertificate))]);
		const read = (hostname: string) => readNodeForAuth(hostname, routeByHostname.get(hostname), tolerant);
		let matchedHostname: string;
		let matched: any;
		for (const hostname of hostnames) {
			if (!hostname) continue;
			matched = read(hostname);
			if (isValidNodeRecord(matched)) {
				matchedHostname = hostname;
				break;
			}
		}
		if (!matchedHostname) return { outcome: 'unknown-certificate', hostnames };
		const unlessRevoked = (node: any): ReplicationPeerIdentity => {
			if (!isValidNodeRecord(node)) return { outcome: 'unknown-certificate', hostnames };
			if (node.revoked_certificates?.includes(peerCertificate.serialNumber)) return { outcome: 'revoked', node };
			return { outcome: 'certificate', node };
		};
		if (evidence.verified) return unlessRevoked(matched);
		if (evidence.retryVerificationAt <= Date.now()) evidence.verification = evidence.retryVerificationAt = undefined;
		const verification = (evidence.verification ??= verifyCertificate(peerCertificate, mtls).then(
			(result) => {
				if (result.valid) evidence.verified = true;
				else evidence.retryVerificationAt = Date.now() + VERIFICATION_RETRY_MS;
				return result;
			},
			(error) => {
				evidence.verification = undefined;
				throw error;
			}
		));
		return verification.then((result): ReplicationPeerIdentity => {
			if (!result.valid) return { outcome: 'unverified', node: matched, status: result.status };
			// a revocation written while verification was in flight applies
			return unlessRevoked(read(matchedHostname));
		});
	}
	if (!evidence.ip) return { outcome: 'none' };
	const node = readNodeForAuth(evidence.ip, routeByHostname.get(evidence.ip), tolerant);
	return isValidNodeRecord(node) ? { outcome: 'address', node } : { outcome: 'unknown-address' };
}
