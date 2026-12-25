import type { IncomingMessage } from 'node:http';
import { coerce } from 'semver';
import type { Readable } from 'node:stream';
import type { SnapshotJoinIdentity } from '../../resources/auditStore.ts';
import { OPERATIONS_ENUM } from '../../utility/hdbTerms.ts';
import { postToLeader, readLeaderResponse, type LeaderHTTPTarget } from './leaderHTTP.ts';
import { tableReplicates } from '../replication/replicatedDatabases.ts';
import { UNNAMED_ORIGIN_PREFIX } from '../replication/unnamedOrigins.ts';

/** Catalogue state of the leader as a node, which a copy of its database must not carry into this one. */
const LEADER_OWN_KEYS = [
	'ownOriginRecovery',
	'ownOriginRecovered',
	'ownOriginPurged',
	'ownOriginDurableFloor',
	'ownOriginLogVouch',
	'cloneCopyComplete',
	'baseCopyComplete',
	'snapshotCompared',
	'lockEverRecloned',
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
	return {
		sourceName: leaderName,
		nodeName,
		nodeLocalKeys: LEADER_OWN_KEYS,
		refusedKeys: SHARDING_KEYS,
		// an origin a sender had no name for could be this node under its name's earlier use
		refusedNamePrefixes: [UNNAMED_ORIGIN_PREFIX],
	};
}

/**
 * Whether any of `routes` (configured routes, or `hdb_nodes` rows) limits what replicates over it: a
 * direction, a database, or excluded tables. A snapshot holds everything the leader has, so only an
 * unrestricted cluster can take one in place of a copy.
 */
export function routesRestrictReplication(routes: unknown): boolean {
	if (!Array.isArray(routes)) return false;
	const listed = (value: unknown) => (Array.isArray(value) ? value.length > 0 : value != null);
	return routes.some(
		(route) =>
			route &&
			typeof route === 'object' &&
			((route.replicates != null && route.replicates !== true) ||
				listed(route.sendsTo) ||
				listed(route.receivesFrom) ||
				listed(route.subscriptions) ||
				routesRestrictReplication(route.routes))
	);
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
	restrictedRoutes?: boolean;
}): string | undefined {
	if (database.existsLocally) return 'it already exists here';
	if (database.restrictedRoutes) return 'a replication route limits what replicates';
	if (database.sharded) return 'it is sharded';
	const tables = Object.entries(database.describe).filter(([, table]) => table && typeof table === 'object');
	if (tables.length === 0) return 'it has no tables';
	const local = tables.filter(([, table]) => !tableReplicates(table)).map(([name]) => name);
	if (local.length > 0) return `${local.join(', ')} ${local.length > 1 ? 'do' : 'does'} not replicate`;
	return undefined;
}

/**
 * Only a leader on this node's release line: an earlier one writes a database this build's join refuses once
 * the whole archive has arrived, and a later one may keep node state this build does not know to clear.
 */
export function leaderSnapshotJoins(leaderVersion: string | undefined, ownVersion: string): boolean {
	const leader = coerce(leaderVersion ?? '');
	const own = coerce(ownVersion);
	return leader !== null && own !== null && leader.major === own.major && leader.minor === own.minor;
}

export async function requestLeaderSnapshot(target: LeaderHTTPTarget, database: string): Promise<Readable> {
	const response: IncomingMessage = await postToLeader(target, {
		operation: OPERATIONS_ENUM.GET_BACKUP,
		database,
		snapshot_join: true,
		// RocksDB files are already compressed, so single-threaded gzip saves ~27% of the bytes at ~45 MB/s
		gzip: false,
	});
	const statusCode = response.statusCode ?? 0;
	if (statusCode >= 200 && statusCode < 300 && /\b(gzip|x-tar)\b/.test(response.headers['content-type'] ?? '')) {
		return response;
	}
	if (statusCode >= 200 && statusCode < 300) {
		// an engine or release that answers with something else may be streaming a whole database
		response.destroy();
		throw Object.assign(
			new Error(`The leader did not answer get_backup with an archive (${response.headers['content-type']})`),
			{ statusCode: 415 }
		);
	}
	try {
		await readLeaderResponse(response);
	} catch (error) {
		throw Object.assign(error as Error, { statusCode });
	}
	throw Object.assign(new Error(`The leader refused get_backup with status ${statusCode}`), { statusCode });
}

/**
 * Whether a failed snapshot restore is worth another snapshot later: a refusal under 500 says this database's
 * snapshot cannot join, except a timeout or rate limit (408, 429), which may clear like a busy source, a server
 * fault or a lost connection. A rejected credential (401) stops setup before this is asked.
 */
export function snapshotRestoreRetries(error: unknown): boolean {
	const statusCode = (error as { statusCode?: unknown } | undefined)?.statusCode;
	if (statusCode === 408 || statusCode === 429) return true;
	return !(typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500);
}
