import type { IncomingMessage } from 'node:http';
import { coerce, gte } from 'semver';
import type { Readable } from 'node:stream';
import type { SnapshotJoinIdentity } from '../../resources/auditStore.ts';
import { OPERATIONS_ENUM } from '../../utility/hdbTerms.ts';
import { postToLeader, readLeaderResponse, type LeaderHTTPTarget } from './leaderHTTP.ts';
import { tableReplicates } from '../replication/replicatedDatabases.ts';

/** Catalogue state of the leader as a node, which a copy of its database must not carry into this one. */
const LEADER_OWN_KEYS = [
	'ownOriginRecovery',
	'ownOriginRecovered',
	'ownOriginPurged',
	'ownOriginDurableFloor',
	'ownOriginLogVouch',
	'cloneCopyComplete',
];

/** Catalogue state that marks a database as sharded or mid-conversion, which only a base copy joins correctly. */
const SHARDING_KEYS = [
	'shardingProjectionComplete',
	'shardingOwnedCopyPending',
	'sharding-origin-start',
	'sharding-bootstrap-history',
	'sharding-initial-baseline',
	'sharding-complete-baseline',
	'sharding-origin-recovery-bound',
	'sharding-origin-recovery-source',
	'sharding-existing-owner',
	'sharding-converted-table',
	'sharding-peer-recovery',
];

export function snapshotJoinIdentity(leaderName: string, nodeName: string): SnapshotJoinIdentity {
	return { sourceName: leaderName, nodeName, nodeLocalKeys: LEADER_OWN_KEYS, refusedKeys: SHARDING_KEYS };
}

/**
 * Why this database is base-copied instead of restored from the leader's snapshot, or undefined when the
 * snapshot is tried. A snapshot holds every table and row of the database, so it stands in for a copy only
 * where a copy would have brought all of it.
 */
export function snapshotCloneRefusal(database: {
	describe: Record<string, any>;
	sharded: boolean;
	existsLocally: boolean;
}): string | undefined {
	if (database.existsLocally) return 'it already exists here';
	if (database.sharded) return 'it is sharded';
	const tables = Object.entries(database.describe).filter(([, table]) => table && typeof table === 'object');
	if (tables.length === 0) return 'it has no tables';
	const local = tables.filter(([, table]) => !tableReplicates(table)).map(([name]) => name);
	if (local.length > 0) return `${local.join(', ')} ${local.length > 1 ? 'do' : 'does'} not replicate`;
	return undefined;
}

/**
 * Whether the leader's snapshot can become this node's database: its release line must be this node's or newer,
 * since an earlier one writes a database this build's join does not accept, and that is only found after the
 * whole archive has arrived.
 */
export function leaderSnapshotJoins(leaderVersion: string | undefined, ownVersion: string): boolean {
	const leader = coerce(leaderVersion ?? '');
	const own = coerce(ownVersion);
	return leader !== null && own !== null && gte(leader, `${own.major}.${own.minor}.0`);
}

/** The leader's `get_backup` of one database as it streams; rejects with the leader's reason when it refuses. */
export async function requestLeaderSnapshot(target: LeaderHTTPTarget, database: string): Promise<Readable> {
	const response: IncomingMessage = await postToLeader(target, { operation: OPERATIONS_ENUM.GET_BACKUP, database });
	const statusCode = response.statusCode ?? 0;
	if (statusCode >= 200 && statusCode < 300 && /\b(gzip|x-tar)\b/.test(response.headers['content-type'] ?? '')) {
		return response;
	}
	if (statusCode >= 200 && statusCode < 300) {
		// an engine or release that answers with something else may be streaming a whole database
		response.destroy();
		throw new Error(`The leader did not answer get_backup with an archive (${response.headers['content-type']})`);
	}
	await readLeaderResponse(response);
	throw new Error(`The leader refused get_backup with status ${statusCode}`);
}
