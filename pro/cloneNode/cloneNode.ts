import { parseArgs } from 'node:util';
import {
	accessSync,
	appendFileSync,
	readFileSync,
	writeFileSync,
	mkdirSync,
	renameSync,
	rmSync,
	unlinkSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Readable } from 'node:stream';
import yaml from 'yaml';

import * as envMgr from '../../utility/environment/environmentManager.js';
import * as logger from '../../utility/logging/harper_logger.js';
import { isHdbInstalled } from '../../utility/installation.js';
import { PRODUCT_NAME, packageJson } from '../../utility/packageUtils.js';
import { getConfiguration, flattenConfig, createConfigFile, updateConfigValue } from '../../config/configUtils.js';
import { composeConfigFromEnv } from '../../config/harperConfigEnvVars.ts';
import assignCMDENVVariables from '../../utility/assignCmdEnvVariables.js';

import {
	SYSTEM_SCHEMA_NAME,
	CONFIG_PARAMS,
	OPERATIONS_ENUM,
	HDB_ROOT_DIR_NAME,
	HDB_CONFIG_FILE,
	DATABASES_DIR_NAME,
	CONFIG_PARAM_MAP,
	HARPER_CONFIG_FILE,
	LICENSE_KEY_DIR_NAME,
	JWT_ENUM,
	SYSTEM_TABLE_NAMES,
} from '../../utility/hdbTerms.ts';
import { fetchJWTKeyWithRetry } from './jwtKeyClone.ts';
import { ApplicationCloneError, cloneFilesystemOnlyApplications, streamsPackages } from './applicationClone.ts';
import {
	isLeaderAuthFailure,
	LeaderAuthenticationError,
	postToLeader,
	readPackageResponse,
	withReplicationPort,
	type LeaderHTTPTarget,
} from './leaderHTTP.ts';
import {
	closeLeaderSession,
	openLeaderSession,
	readSavedLeaderSession,
	readUnclosedLeaderSessions,
	removeSavedLeaderSession,
	renewLeaderSession,
	saveLeaderSession,
	saveUnclosedLeaderSessions,
	sessionCookieFor,
	type OpenedLeaderSession,
	type SavedLeaderSession,
} from './leaderSession.ts';
import {
	leaderSnapshotJoins,
	requestLeaderSnapshot,
	routesRestrictReplication,
	snapshotCloneRefusal,
	snapshotJoinIdentity,
	snapshotRestoreRetries,
} from './snapshotClone.ts';
import { LEADER_PACKAGE_DEADLINE_MS, LEADER_REQUEST_DEADLINE_MS, requestLeader } from './leaderRequest.ts';
import { assertResumedShard, chooseCloneShard, CloneShardRefusedError, requireLeaderMaps } from './cloneShard.ts';
import { cloneSSHKeysFromLeader } from './sshKeyClone.ts';
import { monitorSyncLoop } from './syncMonitor.ts';
import { CLONE_STATUS_ID, createCloneStatus, settleFinishedDatabases, type CloneStatus } from './cloneStatus.ts';
import {
	CLONE_COPY_FAILURE_MESSAGE,
	CLONE_PROOF_PENDING_ENV,
	CLONE_SNAPSHOT_HOLD_ENV,
	CLONE_COMPLETION_GRACE_MS,
	CLONE_COMPLETED_AT_ENV,
	cloneAttemptPath as cloneAttemptFilePath,
	completeCloneAttempt,
	onCloneCopyFailure,
	reusableCloneAttemptId,
} from './cloneAttempt.ts';
import { createBackoff } from '../replication/backoff.ts';
import { CONFIG_TO_EXCLUDE_FROM_CLONE } from './configExclusions.ts';
import { cloneRootEntries, flatCopiedRoots, withInstalledRollbackVersion } from './configEntries.ts';
import {
	isExplicitDatabaseSubscription,
	isReplicatedDatabase as isReplicatedDatabaseUnder,
	tableReplicates,
} from '../replication/replicatedDatabases.ts';

/**
 * Environment Variables:
 *
 * Clone Methods:
 * This script supports two cloning approaches:
 * 1. Certificate-based: Uses pre-setup certs for authentication over WebSocket connections
 * 2. username/password or JWT token cloning: Uses credentials (username/password or token) with fetch calls between nodes
 *
 * Required (if not via CLI):
 * - HDB_LEADER_URL: URL of the leader node to clone from
 *
 * Required for username/password or JWT token cloning:
 * - HDB_LEADER_USERNAME + HDB_LEADER_PASSWORD: Admin credentials for username/password authentication
 * - HDB_LEADER_TOKEN: JWT authentication token for the leader node
 *
 * Optional:
 * - CLONE_SHARD: This node's shard: a number, "auto" or "replica". Required when the leader is sharded, since a clone
 *   never inherits the leader's shard; "auto" picks the shard owning slots with the fewest live members, and "replica"
 *   a spare shard owning no slots
 * - CLONE_SSH_KEYS: Clone SSH keys from leader (default: true)
 * - CLONE_JWT_KEYS: Clone JWT keys from leader (default: true)
 * - CLONE_SKIP_SNAPSHOT: Copy every database row by row instead of restoring the leader's snapshot (default: false)
 * - ALLOW_SELF_SIGNED: Allow self-signed certificates to be used for authentication (default: false)
 * - CLONE_SYNC_TIMEOUT: Sync stall timeout in milliseconds — the clone fails only if no replication
 *   data arrives for this long, not on total elapsed time. Intended for minutes-scale values;
 *   arrival stamps have second precision (default: max(300000, 2 x replication.copyTimeout))
 * - CLONE_MAX_DURATION: Absolute ceiling in milliseconds on the sync wait (default: derived from
 *   the size the leader reports, floored at one hour; 24h when no size is reported)
 * - REPLICATION_PORT: Port for replication
 * - FORCE_CLONE: Force clone even if node exists (default: false)
 * - ROOTPATH: Harper installation root path
 * - NODE_HOSTNAME: Hostname for this node
 *
 * rootPath, node_hostname, and replication.port can also be supplied via HARPER_SET_CONFIG
 * or HARPER_DEFAULT_CONFIG as a fallback when no CLI flag or dedicated env var is set, e.g.
 * HARPER_SET_CONFIG='{"rootPath":"/data/hdb","node_hostname":"node-a","replication":{"port":9933}}'.
 *
 * CLI Arguments:
 * Boolean flags are presence-based: include the flag to enable, omit to disable.
 * --leader-url: URL of the leader node to clone from
 * --leader-username: Admin username for credential-based authentication
 * --leader-password: Admin password for credential-based authentication
 * --rootpath: Harper installation root path
 * --node-hostname: Hostname for this node
 * --replication-port: Port for replication
 * --skip-sync-monitor: Skip monitoring sync status (default: false)
 * --sync-timeout: Sync stall timeout in milliseconds — the clone fails only if no replication
 *   data arrives for this long, not on total elapsed time. Intended for minutes-scale values;
 *   arrival stamps have second precision (default: max(300000, 2 x replication.copyTimeout))
 * --shard: This node's shard, a number, "auto" or "replica"; see CLONE_SHARD
 * --skip-ssh-keys: Skip cloning SSH keys (default: false)
 * --skip-jwt-keys: Skip cloning JWT keys (default: false)
 * --force-clone: Force clone even if node exists (default: false)
 * --allow-self-signed: Allow self-signed certificates (default: false)
 */

const DEFAULT_SYNC_TIMEOUT_MS = 300000;
const DEFAULT_SYNC_CHECK_INTERVAL_MS = 3000;
const VERSION_PROBE_RETRY_DELAY_MS = 1000;
const VERSION_PROBE_MAX_DELAY_MS = 4000;
// Under Central Manager's 30-minute stall rule: a clone waiting on a busy source does not grow on disk.
const SNAPSHOT_WAIT_LIMIT_MS = 20 * 60 * 1000;
const SNAPSHOT_RETRY_MIN_DELAY_MS = 1000;
const SNAPSHOT_PROGRESS_SAMPLE_MS = 2000;
const SNAPSHOT_PROGRESS_LOG_INTERVAL_MS = 30_000;
const SNAPSHOT_RETRY_MAX_DELAY_MS = 30 * 1000;
// Floor for the size-derived sync-wait ceiling, which guarantees the wait terminates even when data
// keeps arriving without ever converging (arrivals slide the stall deadline).
const MIN_MAX_CLONE_DURATION_MS = 3600000;
const DEFAULT_REPLICATION_PORT = '9933';
const CLONE_ATTEMPT_ENV = 'HARPER_CLONE_ATTEMPT';

type ParsedValues = {
	'leader-url'?: string;
	'leader-username'?: string;
	'leader-password'?: string;
	'leader-token'?: string;
	'rootpath'?: string;
	'node-hostname'?: string;
	'replication-port'?: string;
	'skip-sync-monitor'?: boolean;
	'sync-timeout'?: string;
	'shard'?: string;
	'skip-ssh-keys'?: boolean;
	'skip-jwt-keys'?: boolean;
	'force-clone'?: boolean;
	'allow-self-signed'?: boolean;
};

const { values } = parseArgs({
	options: {
		'leader-url': { type: 'string' },
		'leader-username': { type: 'string' },
		'leader-password': { type: 'string' },
		'leader-token': { type: 'string' },
		'rootpath': { type: 'string' },
		'node-hostname': { type: 'string' },
		'replication-port': { type: 'string' },
		'skip-sync-monitor': { type: 'boolean' },
		'sync-timeout': { type: 'string' },
		'shard': { type: 'string' },
		'skip-ssh-keys': { type: 'boolean' },
		'skip-jwt-keys': { type: 'boolean' },
		'force-clone': { type: 'boolean' },
		'allow-self-signed': { type: 'boolean' },
	},
	strict: false,
}) as { values: ParsedValues };

// Compose HARPER_DEFAULT_CONFIG / HARPER_SET_CONFIG so the config-shaped reads below can
// fall back to the JSON config env vars when no CLI flag or dedicated env var is set.
const composedConfig = composeConfigFromEnv();
const leaderURL: string = values['leader-url'] || process.env.HDB_LEADER_URL;
const leaderUsername: string = values['leader-username'] || process.env.HDB_LEADER_USERNAME;
const leaderPassword: string = values['leader-password'] || process.env.HDB_LEADER_PASSWORD;
const leaderToken: string = values['leader-token'] || process.env.HDB_LEADER_TOKEN;
const skipSyncMonitor: boolean = values['skip-sync-monitor'] ?? process.env.CLONE_SKIP_SYNC_MONITOR === 'true';
// undefined (absent or unparseable) means "not explicitly configured": monitorSync then floors the
// default stall window at 2x the replication copy timeout.
const parsedSyncTimeout: number = parseInt(values['sync-timeout'] || process.env.CLONE_SYNC_TIMEOUT, 10);
const explicitSyncTimeoutMs: number | undefined = parsedSyncTimeout > 0 ? parsedSyncTimeout : undefined;
const parsedMaxDuration: number = parseInt(process.env.CLONE_MAX_DURATION, 10);
const explicitMaxCloneDurationMs: number | undefined = parsedMaxDuration > 0 ? parsedMaxDuration : undefined;
// `replication.port` in HARPER_SET_CONFIG / HARPER_DEFAULT_CONFIG accepts both a numeric port
// and a `host:port` string; cloneNode treats `replicationPort` as a port number (substituted
// into the leader URL and written to REPLICATION_PORT), so strip any leading `host:`.
const composedReplicationPort = composedConfig.replication?.port;
const composedReplicationPortFallback =
	composedReplicationPort != null ? String(composedReplicationPort).split(':').pop() : undefined;
const replicationPort: string =
	values['replication-port'] || process.env.REPLICATION_PORT || composedReplicationPortFallback;
const requestedShard: string | undefined = values['shard'] || process.env.CLONE_SHARD;
const skipSSHKeys: boolean = values['skip-ssh-keys'] ?? process.env.CLONE_SKIP_SSH_KEYS === 'true';
const skipJWTKeys: boolean = values['skip-jwt-keys'] ?? process.env.CLONE_SKIP_JWT_KEYS === 'true';
const skipSnapshot: boolean = process.env.CLONE_SKIP_SNAPSHOT === 'true';
const forceClone: boolean = values['force-clone'] ?? process.env.FORCE_CLONE === 'true';
const allowSelfSigned: boolean = values['allow-self-signed'] ?? process.env.ALLOW_SELF_SIGNED === 'true';
const nodeHostname: string =
	values['node-hostname'] ||
	process.env.NODE_HOSTNAME ||
	process.env.REPLICATION_HOSTNAME ||
	composedConfig.node_hostname ||
	composedConfig.replication?.hostname;
let rootPath: string = values['rootpath'] || values['ROOTPATH'] || process.env.ROOTPATH || composedConfig.rootPath;
const usingCertAuth: boolean = !(leaderUsername && leaderPassword) && !leaderToken;
let harperLogger: any;
let leaderReplicationURL: string;
let hdbConfig: Record<string, any> = {};
let localConfig: Record<string, any> = {};
let freshClone: boolean = false;
let shardRecord: Pick<SyncStartedMarker, 'shardAware' | 'shard' | 'shardedDatabases'> = {};
let cloneStatus: CloneStatus | undefined;
let restartPlanned = false;
// Replaces the bootstrap token once set: a token sized for setup expires during a long snapshot restore.
let leaderSessionId: string | undefined;
let leaderSessionReplaceable = false;
// bumped when renewal stops, so a renewal answered afterwards does not adopt its session
let leaderSessionGeneration = 0;
const RENEWAL_STOP_WAIT_MS = 10_000;
let leaderSessionExpiresAt: number | undefined;
let leaderSessionRenewal: ReturnType<typeof setTimeout> | undefined;
let leaderSessionRenewing: Promise<void> | undefined;
const copyFailures = new Map<string, { count: number; message: string }>();

export async function cloneNode(): Promise<void> {
	// Clone using websockets with certificate-based auth, or with credential/token auth if provided
	log(`Starting clone node from leader: ${leaderURL} using ${usingCertAuth ? 'certificate' : 'credential'} auth`);

	// If a root path was provided, use it. Otherwise, check for existing install to get root path or start a fresh clone and generate a new root path.
	resolveRootPath();

	// Make sure rootPath is set in all the places that is could be needed.
	// This is especially important for local testing where multiple Harper versions are running on the same machine.
	envMgr.setHdbBasePath(rootPath);

	// Initial heuristic-based replication URL: convert http(s)→ws(s) and substitute the
	// configured (or default) replication port. This may be wrong against leaders that bind
	// the replication port as TLS only (e.g. Harper v4 default, which binds `securePort: 9933`
	// with no plain WS sibling). For credential/token auth we refine it below once we've fetched
	// the leader's config via HTTP; cert-auth has no other choice but to use this heuristic.
	leaderReplicationURL = withReplicationPort(leaderURL, replicationPort || DEFAULT_REPLICATION_PORT);

	// Check to see if there is an existing config file to read additional config from
	const cfgPath: string = join(rootPath, HARPER_CONFIG_FILE);
	const oldCfgPath: string = join(rootPath, HDB_CONFIG_FILE);
	let harperConfigPath: string | undefined;
	if (pathExists(cfgPath)) {
		harperConfigPath = cfgPath;
		log(`Existing config file found at ${cfgPath}, reading config from this file`);
	} else if (pathExists(oldCfgPath)) {
		harperConfigPath = oldCfgPath;
		log(`Existing config file found at ${oldCfgPath}, reading config from this file`);
	} else {
		log('No existing config file found, starting with empty config');
	}

	if (harperConfigPath) {
		try {
			const yamlContent: string = readFileSync(harperConfigPath, 'utf8');
			const parsedConfig: Record<string, any> = yaml.parse(yamlContent) ?? {};
			hdbConfig = flattenConfig(parsedConfig);
			localConfig = parsedConfig;
		} catch (err) {
			log(`Error reading existing config file ${harperConfigPath} on clone: ${err}`, 'error');
		}
	}

	// If not a fresh clone, and the existing config shows the instance is already cloned, skip clone process and start normally
	if (hdbConfig?.cloned && !forceClone) {
		log(`Skipping clone, instance already marked as cloned. Starting ${PRODUCT_NAME}.`);
		envMgr.initSync();
		const { main } = await import('../../bin/run.js');
		await main();
		await settleFinishedCloneStatus();
		// a clone that stopped between marking itself cloned and logging out
		const saved = readSavedLeaderSession(leaderSessionPath());
		if (saved) retireSavedSession(saved);
		void closeUnclosedSessions();
		return;
	}
	startCloneAttempt();

	// A marker means a previous start completed setup and began the sync wait; setup must not be
	// repeated (full app re-install, worker restart under resumed replication). forceClone overrides,
	// and a marker written against a different leader is discarded rather than resumed.
	if (forceClone) clearSyncStartedMarker();
	// a forced clone, or one now pointed at another leader, opens a new session: the old one is closed later
	const savedForAnyLeader = readSavedLeaderSession(leaderSessionPath());
	// so is one a resume will not use, because it authenticates by password or certificate
	if (savedForAnyLeader && (forceClone || savedForAnyLeader.leaderURL !== leaderURL || !leaderToken)) {
		retireSavedSession(savedForAnyLeader);
		void closeUnclosedSessions();
	}
	let resumeMarker = forceClone ? undefined : readSyncStartedMarker();
	if (resumeMarker && resumeMarker.leaderURL !== leaderURL) {
		log(`Clone sync marker was for leader ${resumeMarker.leaderURL}; running full clone setup for ${leaderURL}`);
		clearSyncStartedMarker();
		resumeMarker = undefined;
	}
	// Before Harper starts: it would come up as whichever shard the configuration now says.
	if (resumeMarker?.shardAware) {
		assertResumedShard({
			durable: resumeMarker.shard,
			requested: requestedShard,
			configured: localShardConfiguration().effective,
			joined: Boolean(resumeMarker.replicationEstablished),
		});
	}
	let savedSessionRejected = false;
	if (leaderToken) {
		const saved = readSavedLeaderSession(leaderSessionPath(), leaderURL);
		if (saved && !retiringSessionIds.has(saved.sessionId)) {
			leaderSessionId = saved.sessionId;
			leaderSessionExpiresAt = saved.expiresAt;
			try {
				await leaderRequest({ operation: OPERATIONS_ENUM.GET_STATUS });
			} catch (error) {
				// an unreachable leader is the resume's problem; only a refused session gives way to the token
				if (isLeaderAuthFailure(error)) {
					// a 401 does not prove the session closed, so it is kept to log out
					retireSavedSession(saved);
					leaderSessionId = undefined;
					leaderSessionExpiresAt = undefined;
					savedSessionRejected = true;
				}
			}
		}
	}
	if (!usingCertAuth && !resumeMarker) {
		// Request to leader to verify connectivity and credentials before proceeding with clone
		// Cannot check if cloning with WS - module initialization order prevents access to required variables
		await leaderRequest({ operation: OPERATIONS_ENUM.GET_STATUS });
	}

	// Install Harper if this is a fresh clone or if the system database does not exist
	const systemDBPath: string = getDBPath(SYSTEM_SCHEMA_NAME);
	const systemExists: boolean = pathExists(systemDBPath);
	if (freshClone || !systemExists) {
		await installHarper();
	}
	// Custody clone gate (#166): latch BEFORE Harper starts (and on every clone-mode boot, resume
	// included) so secretCustody never self-generates an env-secrets keypair that diverges from the
	// cluster key cloned later by cloneEnvSecretsKeys.
	const { setCloneBootstrapInProgress } = await import('../security/custodyState.js');
	setCloneBootstrapInProgress(true);

	// Before any worker exists: one started without it copies a database the snapshot step is still deciding on.
	if (!usingCertAuth && !skipSnapshot && !(resumeMarker?.replicationEstablished && resumeMarker.shardAware))
		process.env[CLONE_SNAPSHOT_HOLD_ENV] = '1';
	// the resumed setup below proves joined databases once workers run, and a peer asking first waits for it
	else if (resumeMarker?.replicationEstablished && resumeMarker.shardAware && !resumeMarker.setupComplete)
		process.env[CLONE_PROOF_PENDING_ENV] = '1';

	// Start Harper to prepare for clone operations
	const { main } = await import('../../bin/run.js');
	await main();

	logger.initLogSettings();
	harperLogger = logger.loggerWithTag('cloneNode');
	// Not before install: a file under a fresh root would make the installer treat the root as pre-existing.
	if (leaderSessionId) {
		log('Using the saved leader session');
		scheduleLeaderSessionRenewal();
	} else if (leaderToken) {
		if (savedSessionRejected)
			log('The leader refused the saved leader session; opening a new one with the leader token');
		await openSessionForClone();
	}
	leaderSessionReplaceable = !savedSessionRejected;

	const noteCopyFailure = ({ database, message }: { database: string; message: string }) => {
		if (!process.env[CLONE_ATTEMPT_ENV]) return; // a worker's inherited copy of it outlives the attempt
		copyFailures.set(database, { count: (copyFailures.get(database)?.count ?? 0) + 1, message });
	};
	onCloneCopyFailure(noteCopyFailure);
	const { onMessageByType } = await import('../../server/threads/manageThreads.js');
	onMessageByType(CLONE_COPY_FAILURE_MESSAGE, noteCopyFailure);

	// An older binary's marker can be long spent, and the ceiling is charged from this time.
	const syncStartedAt: number = (resumeMarker?.shardAware && resumeMarker.startedAt) || Date.now();
	// An older binary's marker stays unaware until a shard is resolved: a refusal must still refuse at the next start.
	shardRecord = {
		shardAware: resumeMarker ? resumeMarker.shardAware : true,
		shard: resumeMarker?.shard,
		shardedDatabases: resumeMarker?.shardedDatabases,
	};
	let targetTimestamps: Record<string, number> | undefined = resumeMarker?.targetsExcludeLocalTables
		? resumeMarker.targetTimestamps
		: undefined;
	if (resumeMarker?.targetTimestamps && !resumeMarker.targetsExcludeLocalTables)
		log('Re-deriving clone sync targets: the resumed marker predates excluding non-replicating tables');
	let totalBytes: number = resumeMarker?.totalBytes ?? 0;
	cloneStatus = await openCloneStatus(syncStartedAt, Boolean(resumeMarker));

	try {
		// A marker that is not shard-aware was written by a binary that copied the leader's shard and pre-created
		// sharded tables as plain ones. Replaying is the only way that root gets the leader's maps.
		if (resumeMarker?.replicationEstablished && resumeMarker.shardAware) {
			// checkSyncStatus matches leaderReplicationURL exactly, and only the marker holds the value
			// refined against a TLS-only (e.g. v4) leader.
			leaderReplicationURL = resumeMarker.leaderReplicationURL ?? leaderReplicationURL;
			log(`Clone sync already in progress; replication already established with ${leaderReplicationURL}`);
			if (!resumeMarker.setupComplete) await proveJoinedDatabases();
		} else {
			// A marker recording only the intent is indeterminate — the crash may have landed either side
			// of setNode(). Replay rather than infer: a local hdb_nodes row is not evidence the leader
			// accepted this node, because setNode() catches a failed exchange, writes the peer anyway and
			// returns success-with-warning. Replay is cheap and safe — ensureNode upserts by node name,
			// and a base copy already running resumes from its durable cursor rather than restarting.
			writeSyncStartedMarker({ startedAt: syncStartedAt, replicationEstablished: false });
			await establishReplicationSetup(syncStartedAt, resumeMarker);
			writeSyncStartedMarker({
				startedAt: syncStartedAt,
				replicationEstablished: true,
				targetTimestamps,
				totalBytes,
				targetsExcludeLocalTables: true,
			});
		}

		if (!targetTimestamps) {
			const snapshot = await fetchAndPersistSnapshot(syncStartedAt);
			if (!snapshot) return;
			({ targetTimestamps, totalBytes } = snapshot);
		}

		if (!resumeMarker?.setupComplete) {
			cloneStatus.update({ step: 'keys' });
			if (!(await finishCloneSetup())) return;
			writeSyncStartedMarker({
				startedAt: syncStartedAt,
				replicationEstablished: true,
				targetsExcludeLocalTables: true,
				targetTimestamps,
				totalBytes,
				setupComplete: true,
			});
		}
	} catch (err) {
		// Contained rather than thrown: a rejection here reaches bin/harper.js, which exits the
		// already-started process instead of leaving it queryable. An application this node could not
		// copy ends the attempt like a missing JWT key; other setup failures keep it for a restart to resume.
		// A refusal has nothing to resume, and a restart may be days away, so it must not inherit this attempt's
		// ceiling; only an older binary's marker stays, since it is what makes the next start refuse too.
		if (err instanceof CloneShardRefusedError && shardRecord.shardAware) clearSyncStartedMarker();
		await stopUnfinishedClone(`Clone from leader node ${leaderURL} failed during setup (${err})`, {
			keepAttempt: !(err instanceof ApplicationCloneError || err instanceof CloneShardRefusedError),
		});
		return;
	}

	// Monitor synchronization after cloning. Only finalize the clone (mark it cloned, log complete)
	// once sync is confirmed and availability has been published as Available — a timeout or failure
	// must not be treated as success.
	cloneStatus.update({ step: 'syncing' });
	let syncOutcome: Awaited<ReturnType<typeof monitorSync>>;
	try {
		syncOutcome = await monitorSync(syncStartedAt, targetTimestamps, totalBytes);
	} catch (err) {
		// outside setup's containment, a rejection would exit the running node
		if (!(err instanceof LeaderAuthenticationError)) throw err;
		await stopUnfinishedClone(`Clone from leader node ${leaderURL} stopped during synchronization (${err})`, {
			keepAttempt: true,
		});
		return;
	}
	if (syncOutcome === 'failed') {
		// Return (don't throw) so Harper stays running and queryable. Clearing `cloned` matters: a forced
		// reclone has already carried the previous `cloned: true` into the rewritten config.
		await stopUnfinishedClone(`Clone from leader node ${leaderURL} did not complete synchronization`);
		return;
	}

	// Delete clone-temp-admin only after monitorSync() so that the account remains valid while
	// the leader establishes replication and syncs real users. Deleting it earlier leaves the
	// node with no users during setNode(), which prevents replication from being established.
	// Runs on retry too (when systemExists but cloned not yet set) via !hdbConfig?.cloned.
	if ((usingCertAuth || leaderToken) && (!systemExists || !hdbConfig?.cloned)) {
		try {
			const { databases } = await import('../../resources/databases.js');
			// Only delete clone-temp-admin if it actually exists. If install used CLI/env args
			// that supplied a real admin username (e.g. integration tests pass
			// --HDB_ADMIN_USERNAME=admin), `clone-temp-admin` was never created and there is
			// nothing to clean up — skip the delete entirely.
			const existing = await databases.system.hdb_user.get('clone-temp-admin');
			if (existing) {
				// Wait until at least one non-clone-temp-admin user is present (replicated from leader)
				// before deleting, so the node still has a super_user available for local-auth.
				const waitDeadline = Date.now() + (explicitSyncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS);
				while (Date.now() < waitDeadline) {
					let foundReplicatedUser = false;
					try {
						for await (const user of databases.system.hdb_user.search([])) {
							if (user?.username && user.username !== 'clone-temp-admin') {
								foundReplicatedUser = true;
								break;
							}
						}
					} catch (err) {
						log(`Error scanning hdb_user while waiting for replicated user: ${err}`, 'error');
					}
					if (foundReplicatedUser) break;
					await sleep(200);
				}
				await databases.system.hdb_user.delete('clone-temp-admin');
			}
		} catch (err) {
			log(`Warning: failed to delete clone-temp-admin: ${err}`, 'error');
		}
	}

	// Set a config value to indicate that this node has been cloned, which can be used by other processes to check clone status and prevent duplicate cloning
	updateConfigValue(CONFIG_PARAMS.CLONED, true);
	clearSyncStartedMarker();
	await endLeaderSession();
	const completedAt = Date.now();
	process.env[CLONE_COMPLETED_AT_ENV] = String(completedAt);
	const completedAttemptId = completeCloneAttempt(rootPath, completedAt);
	if (completedAttemptId) setTimeout(() => clearCloneAttempt(completedAttemptId), CLONE_COMPLETION_GRACE_MS).unref();
	else clearCloneAttempt();

	const copied = syncOutcome === 'synced';
	settleFinishedDatabases(cloneStatus.record.databases, copied, completedAt);
	cloneStatus.update({ status: 'Complete', step: 'complete', completedAt, syncVerified: copied });
	await cloneStatus.flush();
	log(`Clone from leader node ${leaderURL} complete`);
}

async function openCloneStatus(startedAt: number, resumed: boolean): Promise<CloneStatus> {
	const statusTable: any = await import('../../server/status/index.js');
	let prior: any;
	if (resumed) {
		try {
			// a stored record does not spread or clone as a plain object
			prior = JSON.parse(JSON.stringify((await statusTable.get({ id: CLONE_STATUS_ID })) ?? null));
		} catch {}
	}
	const status = createCloneStatus({
		write: (record) => statusTable.setRecord(CLONE_STATUS_ID, record),
		leader: leaderURL,
		otherURLs: [process.env.HDB_LEADER_REPLICATION_URL],
		startedAt,
		prior,
		warn: (message) => harperLogger?.warn?.(message),
	});
	status.update({});
	return status;
}

/** A clone that stopped between marking itself cloned and recording it would report Cloning for good. */
async function settleFinishedCloneStatus(): Promise<void> {
	try {
		const statusTable: any = await import('../../server/status/index.js');
		const record = JSON.parse(JSON.stringify((await statusTable.get({ id: CLONE_STATUS_ID })) ?? null));
		if (record?.status !== 'Cloning') return;
		const { id: _id, ...fields } = record;
		const completedAt = Date.now();
		// the stopped attempt never confirmed it caught up with the leader
		settleFinishedDatabases(fields.databases ?? {}, false, completedAt);
		await statusTable.setRecord(CLONE_STATUS_ID, {
			...fields,
			status: 'Complete',
			step: 'complete',
			syncVerified: false,
			completedAt,
			updatedAt: completedAt,
		});
	} catch (error) {
		log(`Could not settle the clone's status record: ${error}`, 'debug');
	}
}

/**
 * First half of one-time clone setup, through `setNode()` accepting this node onto the leader.
 * Must never be repeated once that succeeds (component re-extract, `npm install`, and a
 * `restartWorkers` that would tear down the replication just resumed). Failures throw uncaught.
 */
async function establishReplicationSetup(syncStartedAt: number, priorMarker?: SyncStartedMarker): Promise<void> {
	// Test hook: appends one line per invocation so a resume test can assert this ran exactly once
	// across a restart. Without it the resume tests pass either way — a replayed setup also converges,
	// so convergence alone proves nothing about whether the marker was honoured.
	const traceFile = process.env.CLONE_SETUP_TRACE_FILE;
	if (traceFile) appendFileSync(traceFile, `${Date.now()}\n`);

	const leaderConfigData = await leaderRequest({ operation: OPERATIONS_ENUM.GET_CONFIGURATION });
	if (!leaderConfigData.hasOwnProperty('rootPath')) {
		throw new Error('Leader config data check failed: rootPath is missing from leader config response');
	}
	const leaderStatus = await leaderClusterStatus();
	const { databases: shardedDatabases, maps } = await readLeaderShardMaps(leaderStatus);
	const { shard, description } = resolveShard(leaderConfigData, leaderStatus, maps, priorMarker);
	log(`Clone shard: ${description}`);

	// Before the config or any application reaches disk. If this fails and the node restarts with them already
	// there, boot activates the @sharded component with a default map that conflicts with a custom one.
	await installLeaderShardMaps(maps);
	shardRecord = { shardAware: true, shard, shardedDatabases };
	writeSyncStartedMarker({ startedAt: syncStartedAt, replicationEstablished: false });

	const clonedConfig = cloneConfig(leaderConfigData, shard);
	const { registerConfirmationDefaults } = await import('../replication/knownNodes.ts');
	const { recordLocksConfiguredFrom } = await import('../replication/recordLockConfig.ts');
	// an environment overlay was already in this thread's settings at startup; the leader's value was not
	const readCloned = (key: string) => envMgr.get(key) ?? clonedConfig[key] ?? clonedConfig[key.toLowerCase()];
	registerConfirmationDefaults(
		readCloned,
		recordLocksConfiguredFrom(readCloned(CONFIG_PARAMS.REPLICATION_RECORDLOCKS))
	);

	// Refine the leader replication URL using the leader's own config. This is the only way to
	// pick the right scheme (ws:// vs wss://) when bootstrapping against a leader whose
	// replication port is TLS-only — most notably v4 leaders, whose default config binds
	// `replication.securePort: 9933` with no plain WS sibling. The initial heuristic above
	// emits `ws://` which v4 silently refuses (TCP-level reset), so the v5 → v4 clone never
	// completes the set_node handshake.
	const refinedLeaderReplicationURL = deriveLeaderReplicationURL(leaderConfigData, leaderReplicationURL);
	if (refinedLeaderReplicationURL !== leaderReplicationURL) {
		log(
			`Adjusted leader replication URL from ${leaderReplicationURL} to ${refinedLeaderReplicationURL} based on leader config`
		);
		leaderReplicationURL = refinedLeaderReplicationURL;
	}

	// Pre-create the leader's user databases (and any tables we don't already have locally) on
	// this clone *before* establishing replication. Replication subscriptions are only set up for
	// databases that already exist locally — see `forEachReplicatedDatabase` in
	// `replication/replicator.ts`, which iterates `databases` and only fires subscriptions for the
	// ones it finds. If we leave the user databases for the leader's incoming push to "create"
	// them, the v5 clone never opens an outgoing subscription to the leader and never asks for
	// the historical data. That manifests as the clone sitting at "Available never reached" with
	// `database 'data' does not exist` errors in the log, because the leader (especially v4) does
	// not push schema for user databases unless this side has explicitly subscribed.
	//
	// Doing this only matters for credential / token auth (HTTP `describe_all` available); cert
	// auth has no way to talk to the leader before replication is up, so we skip there and rely on
	// the existing self-bootstrap (cert-auth users are bootstrapping inside an already-clustered
	// environment that has the cluster CA chain).
	// with certificate auth nothing is restored, but a restore an earlier credential attempt left unfinished still stops setup
	const { getHDBNodeTable } = await import('../replication/knownNodes.ts');
	const restrictedRoutes = async () =>
		[
			leaderConfigData.replication?.routes,
			envMgr.get(CONFIG_PARAMS.REPLICATION_ROUTES),
			// every row, not only the nodes the leader is connected to, which is all its status lists
			await leaderNodeRows(),
			Array.from(getHDBNodeTable().search([])),
		].some(routesRestrictReplication);
	cloneStatus?.update({ step: 'snapshots' });
	await cloneSnapshots(usingCertAuth ? undefined : leaderStatus?.node_name, shardedDatabases, restrictedRoutes);
	// Test hook: holds the window between the snapshots and accepting this node onto the leader
	const snapshotDelayMs = parseInt(process.env.CLONE_SIMULATE_AFTER_SNAPSHOT_DELAY_MS, 10);
	if (snapshotDelayMs > 0) await sleep(snapshotDelayMs);

	// After the snapshots: an application's schema would create its database first, and a retried attempt
	// would then find it existing and copy it.
	cloneStatus?.update({ step: 'applications' });
	await cloneApplications();
	if (!usingCertAuth) await cloneSchemas(shardedDatabases);

	// Base set node request
	type SetNodeRequest = {
		operation: string;
		verify_tls: boolean;
		url: string;
		isLeader: true;
		requirePeerAck: true;
		timeoutMs: number;
		authorization?:
			| {
					username: string;
					password: string;
			  }
			| string;
		cookie?: string;
	};

	const setNodeRequest: SetNodeRequest = {
		operation: OPERATIONS_ENUM.ADD_NODE,
		verify_tls: false, // set node cross-signs the cluster with harper self-signed certs
		url: leaderReplicationURL,
		isLeader: true,
		// setNode writes the local peer row and returns success-with-warning when the leader exchange
		// fails. A clone cannot treat that as success: the marker would record replicationEstablished,
		// every later start would skip setup permanently, and the monitor would poll a leader that never
		// accepted this node until the ceiling expired.
		requirePeerAck: true,
		timeoutMs: LEADER_REQUEST_DEADLINE_MS,
	};

	// Restarting workers to ensure new configuration it loaded.
	log('Restarting workers to apply new configuration');
	cloneStatus?.update({ step: 'joining' });
	// Not before: a worker started while setup can still fail would create the databases the next start's
	// snapshot needs absent.
	delete process.env[CLONE_SNAPSHOT_HOLD_ENV];
	const { restartWorkers } = await import('../../server/threads/manageThreads.js');
	const restarted = await restartWorkers();
	// a worker kept from before the restart still holds new databases off, and would after the join
	if (restarted?.workersKeptOnOldCode || restarted?.replacementsNotStarted)
		throw new Error('Not every worker restarted after cloning; restart this node to finish the clone');

	// Dynamically importing setNode because it was causing early usage of rootpath var install before it was initialized.
	const { setNode } = await import('../replication/setNode.js');

	// Set node will set up replication between this node and the leader,
	// which will trigger the sync of data including some system tables like users and roles.
	// read the credential only now: a session renewed while the workers restarted replaced the earlier cookie
	if (!usingCertAuth) {
		// If cloning using credential/token auth, we need to include the leader credentials in the set node request so that the leader can authenticate this node
		if (leaderSessionId) {
			setNodeRequest.cookie = sessionCookieFor(leaderReplicationURL, leaderSessionId);
		} else if (leaderToken) {
			setNodeRequest.authorization = 'Bearer ' + leaderToken;
		} else {
			setNodeRequest.authorization = {
				username: leaderUsername,
				password: leaderPassword,
			};
		}
	}
	log('Sending set node request to leader to establish replication and trigger data sync');
	const setNodeResponse = await setNode(setNodeRequest);
	log(`Response from set node: ${setNodeResponse}`);
}

/**
 * Second half of one-time clone setup: JWT, custody, and SSH key cloning, idempotent so a resume
 * can re-run just this half. Returns false when the clone is not viable (Harper keeps running,
 * Unavailable and not marked cloned).
 */
async function finishCloneSetup(): Promise<boolean> {
	// Test hook: this half normally finishes in milliseconds, too fast for a test to reliably catch
	// the marker with setupComplete still false. Holds the resume-only-the-remaining-stages window
	// open long enough to interrupt deterministically.
	const simulatedDelayMs = parseInt(process.env.CLONE_SIMULATE_SETUP_DELAY_MS, 10);
	if (simulatedDelayMs > 0) await sleep(simulatedDelayMs);

	try {
		await cloneJWTKeys();
	} catch (err) {
		// A node without the leader's JWT signing keys cannot issue or validate tokens.
		await stopUnfinishedClone(`Clone from leader node ${leaderURL} failed to obtain JWT signing keys (${err})`);
		return false;
	}

	await cloneEnvSecretsKeys();

	try {
		await cloneSSHKeys();
	} catch (err) {
		await stopUnfinishedClone(`Clone from leader node ${leaderURL} failed to clone its SSH keys (${err})`);
		return false;
	}

	return true;
}

/**
 * Keep Harper running so get_status stays queryable, publish Unavailable, clear the cloned flag so a
 * subsequent start retries the clone, and stop before finalizing.
 */
async function stopUnfinishedClone(reason: string, { keepAttempt = false } = {}): Promise<void> {
	const { set: setStatus } = await import('../../server/status/index.js');
	try {
		await setStatus({ id: 'availability', status: 'Unavailable' });
	} catch (statusErr) {
		log(`Failed to set availability status to Unavailable: ${statusErr}`, 'error');
	}
	let unmarked = true;
	try {
		updateConfigValue(CONFIG_PARAMS.CLONED, false);
	} catch (configErr) {
		unmarked = false;
		log(`Failed to clear the cloned flag, so a later start may skip this clone: ${configErr}`, 'error');
	}
	// A clone that stops here keeps running, and both halves of the in-flight signal would stay set,
	// so the replication send path would go on withholding this leader's own records from a base copy
	// back to it for the life of the process (harper-pro#737) — including from a leader that asked for
	// that copy because it had lost them. Retiring the attempt costs a retry a fresh base copy, which is
	// why a stop a restart can resume from keeps it.
	// a kept attempt keeps its session for the restart, but does not renew it while the stopped clone sits idle
	await stopLeaderSessionRenewal();
	if (!keepAttempt) {
		clearCloneAttempt();
		await endLeaderSession();
	}
	// a restart the restore asked for stops setup the same way, and is not a failure to report
	if (!restartPlanned) {
		for (const entry of Object.values(cloneStatus?.record.databases ?? {})) delete entry.restoreStep;
		cloneStatus?.update({ status: 'Failed', message: reason });
	}
	await cloneStatus?.flush();
	log(`${reason}; node is running but Unavailable${unmarked ? ' and not marked as cloned' : ''}`, 'error');
}

/**
 * Records how far one-time clone setup got, so a restart repeats only what did not finish.
 * `replicationEstablished` false means the intent to run `setNode()` was recorded but its outcome is
 * unknown — reconciled against hdb_nodes on the next start. `leaderReplicationURL` is the
 * leader-config-refined value checkSyncStatus matches exactly against cluster_status (the heuristic
 * URL is wrong for a TLS-only leader). `targetTimestamps`/`totalBytes` pin the leader snapshot a
 * resume reuses instead of re-fetching. `setupComplete` covers `finishCloneSetup` (JWT/custody/SSH).
 */
type SyncStartedMarker = {
	leaderURL?: string;
	leaderReplicationURL?: string;
	startedAt?: number;
	replicationEstablished?: boolean;
	targetTimestamps?: Record<string, number>;
	/**
	 * Whether `targetTimestamps` was derived with non-replicating tables excluded. Absent means
	 * re-derive: a marker that kept a database whose every table is local names a socket no side
	 * opens, and a resume reusing it waits out the whole clone ceiling.
	 */
	targetsExcludeLocalTables?: boolean;
	totalBytes?: number;
	setupComplete?: boolean;
	/** Absent means an older binary wrote this marker, so a shard in the config file may be the leader's own. */
	shardAware?: boolean;
	shard?: number;
	/** Databases the leader reports as sharded: the monitor requires each to report ready, across restarts. */
	shardedDatabases?: string[];
};

function syncStartedMarkerPath(): string {
	return join(rootPath, 'tmp', 'clone-sync-started.json');
}

/**
 * Temp-then-rename, and failures propagate: the marker is rewritten at every stage boundary, so an
 * in-place write that tears or fails silently could destroy state already earned and replay setup.
 */
function writeSyncStartedMarker(stage: Omit<SyncStartedMarker, 'leaderURL' | 'leaderReplicationURL'>): void {
	const target = syncStartedMarkerPath();
	const temp = `${target}.tmp`;
	mkdirSync(dirname(target), { recursive: true });
	// Stage flags are always present, never absent-meaning-false, so the file states plainly how far
	// setup got for anyone reading it during an incident.
	const marker: SyncStartedMarker = {
		leaderURL,
		leaderReplicationURL,
		setupComplete: false,
		...shardRecord,
		...stage,
	};
	writeFileSync(temp, JSON.stringify(marker), { mode: 0o600 });
	renameSync(temp, target);
}

function readSyncStartedMarker(): SyncStartedMarker | undefined {
	try {
		return JSON.parse(readFileSync(syncStartedMarkerPath(), 'utf8'));
	} catch {
		return undefined;
	}
}

function clearSyncStartedMarker(): void {
	try {
		rmSync(syncStartedMarkerPath(), { force: true });
		rmSync(`${syncStartedMarkerPath()}.tmp`, { force: true });
	} catch (err) {
		log(`Could not clear clone sync marker: ${err}`, 'error');
	}
}

/**
 * Result of monitoring clone synchronization.
 * - `synced`: sync was confirmed and `availability` was published as Available.
 * - `skipped`: sync monitoring was disabled (skip-sync-monitor); `availability` is left untouched.
 * - `failed`: sync was not confirmed (stall timeout, missing targets, or a failed status write);
 *   `availability` is left Unavailable and the node must not be marked as cloned.
 */
type SyncOutcome = 'synced' | 'skipped' | 'failed';

/**
 * Monitors database synchronization after cloning and drives this node's `availability` status.
 *
 * `availability` is a cooperative, multi-writer status whose contract is owned by core; this is the
 * clone producer upholding it. It is published as Unavailable up front so `get_status` always
 * carries a definite signal for the control plane — never an absent field — and is only flipped to
 * Available once sync is confirmed and that write succeeds. On any failure it is left Unavailable.
 *
 * Polls at regular intervals until sync completes, failing only on a stall — the deadline slides
 * forward whenever replication data arrives — plus an absolute ceiling sized from the leader's
 * reported bytes, so a copy that keeps receiving without converging still reaches a verdict.
 *
 * `targetTimestamps`/`totalBytes` are the snapshot taken when the wait began (fresh attempt) or
 * pinned in the resume marker (restart) — the caller decides which; this function never talks to
 * the leader itself.
 */
async function monitorSync(
	syncStartedAt: number,
	targetTimestamps: Record<string, number> | undefined,
	totalBytes: number
): Promise<SyncOutcome> {
	const { set: setStatus } = await import('../../server/status/index.js');

	if (skipSyncMonitor) {
		// Best-effort Available: also clears an Unavailable persisted by a prior failed attempt
		// (hdb_status is not replicated and survives restarts).
		log('Skipping sync monitor (skip-sync-monitor); marking node Available without verifying sync');
		try {
			await setStatus({ id: 'availability', status: 'Available' });
		} catch (err) {
			log(`Failed to set availability status to Available: ${err}`, 'error');
		}
		return 'skipped';
	}

	const { clusterStatus } = await import('../replication/clusterStatus.js');

	// Publish Unavailable up front so get_status carries a definite signal for the whole wait;
	// best-effort, since the loop still publishes Available on success.
	try {
		await setStatus({ id: 'availability', status: 'Unavailable' });
	} catch (err) {
		log(`Failed to set availability status to Unavailable: ${err}`, 'error');
	}

	// Test hook: loopback replication is too fast to force a real sync timeout, so this makes the
	// failure branch deterministically testable.
	if (process.env.CLONE_SIMULATE_SYNC_FAILURE === 'true') {
		log('CLONE_SIMULATE_SYNC_FAILURE set; treating clone sync as unconfirmed', 'error');
		return 'failed';
	}

	if (!targetTimestamps || Object.keys(targetTimestamps).length === 0) {
		log('No target timestamps available to check synchronization status; leaving availability Unavailable', 'error');
		return 'failed';
	}

	// The default window must outlast the copy layer's own abort+resume recovery cycle; 300000 is
	// COPY_TIMEOUT's own default in replicationConnection.ts.
	const stallTimeoutMs: number =
		explicitSyncTimeoutMs ??
		Math.max(DEFAULT_SYNC_TIMEOUT_MS, 2 * (envMgr.get(CONFIG_PARAMS.REPLICATION_COPYTIMEOUT) ?? 300000));
	// Sized from what the leader holds, assuming a deliberately pessimistic ~350KB/s sustained. A
	// leader reporting no usable sizes gets a generous fixed ceiling instead of the floor — absent
	// data must not shrink the budget. The elapsed subtraction charges time already spent by earlier
	// attempts (syncStartedAt survives restarts via the marker), so restarts cannot renew the budget.
	const ceilingMs: number =
		explicitMaxCloneDurationMs ??
		(totalBytes > 0 ? Math.max(MIN_MAX_CLONE_DURATION_MS, Math.ceil((totalBytes / 350_000) * 1000)) : 86400000);
	const maxDurationMs: number = Math.max(0, ceilingMs - Math.max(0, Date.now() - syncStartedAt));

	log(
		`Starting to monitor sync status. Will check every ${DEFAULT_SYNC_CHECK_INTERVAL_MS}ms and fail if no replication data arrives for ${Math.round(stallTimeoutMs / 1000)}s, or if ${Math.round(totalBytes / 1024 / 1024)}MB has not converged within ${Math.round(maxDurationMs / 1000)}s`
	);

	// Whether the system database's socket is required has two independent gates.
	//
	// Local: this node only ever opens a system socket if its own `replication.databases` covers
	// `system` — `shouldReplicateFromNode` runs every database, system included, through that
	// filter. A node configured with e.g. `databases: ['data']` never subscribes to system, so
	// requiring that socket would wedge the clone Unavailable forever.
	//
	// Leader capability: a legacy (v4) leader never replicates the system database either, while a
	// v5+ leader must have it required up front — otherwise a small user database completing before
	// the system subscription registers could finish the clone with the system copy unverified.
	// Fail CLOSED on the version probe: only a positively-read legacy major version exempts system; a
	// missing/unparseable version or a persistently failing probe requires it, so a transient probe
	// error against a v5 leader cannot reopen the premature-Available race.
	let systemSocketRequired = isReplicatedDatabase(SYSTEM_SCHEMA_NAME);
	if (!systemSocketRequired) {
		log(`'${SYSTEM_SCHEMA_NAME}' is not in this node's replication.databases; not requiring its socket`, 'debug');
	} else {
		// First digit run tolerates prefixed version strings (e.g. "v4.3.7"), which parseInt would NaN.
		const leaderMajorVersion = Number((await leaderVersion())?.match(/\d+/)?.[0] ?? NaN);
		systemSocketRequired = !(leaderMajorVersion >= 1 && leaderMajorVersion < 5);
	}

	const outcome = await monitorSyncLoop({
		targetTimestamps,
		clusterStatus,
		leaderReplicationURL,
		stallTimeoutMs,
		maxDurationMs,
		checkIntervalMs: DEFAULT_SYNC_CHECK_INTERVAL_MS,
		log,
		requiredSocketDatabases: Object.keys(targetTimestamps).filter(
			(database) => database !== 'system' || systemSocketRequired
		),
		sharding: {
			databases: (shardRecord.shardedDatabases ?? []).filter((database) => isReplicatedDatabase(database)),
			shard: shardRecord.shard,
		},
		copyFailures,
	});

	if (outcome === 'synced') {
		log('All databases synchronized');

		// Only report Available — and let the caller finalize the clone — once the status
		// write itself succeeds. A failed write must not be treated as a successful sync,
		// otherwise the node would be marked cloned without a readiness signal.
		try {
			await setStatus({ id: 'availability', status: 'Available' });
		} catch (err) {
			log(`Synchronized but failed to set availability to Available: ${err}; leaving Unavailable`, 'error');
			return 'failed';
		}

		return 'synced';
	}

	if (outcome === 'unconverged') {
		log(
			`Replication data is still arriving after ${Math.round(maxDurationMs / 1000)}s but one or more databases never reached the leader's targets; giving up — leaving availability Unavailable and not marking node as cloned`,
			'error'
		);
		// The ceiling itself (not a transient stall) is what was exhausted, so the budget can never
		// recover on a later restart — every future start would repeat this exact verdict forever.
		// Clear the marker so the next start is a genuinely new attempt with a fresh ceiling, rather
		// than a resume permanently pinned to a spent one.
		clearSyncStartedMarker();
		return 'failed';
	}

	log(
		`No replication data received for ${Math.round(stallTimeoutMs / 1000)}s; sync is stalled — leaving availability Unavailable and not marking node as cloned`,
		'error'
	);
	return 'failed';
}

/**
 * Contained snapshot fetch: an unreachable leader or expired token must not throw out of
 * cloneNode() and exit the already-running process. The marker is retained, so the next start
 * retries only this fetch while replication keeps resuming.
 */
async function fetchSyncSnapshot(): Promise<
	{ targetTimestamps: Record<string, number>; totalBytes: number } | undefined
> {
	try {
		return await getLastUpdatedRecord();
	} catch (err) {
		await stopUnfinishedClone(`Could not fetch sync targets from leader ${leaderURL} (${err})`, { keepAttempt: true });
		return undefined;
	}
}

/** Shared by the fresh and resume-retry call sites: fetch the leader snapshot and, if it
 *  succeeds, persist it right away so a later crash never re-triggers the fetch needlessly. */
async function fetchAndPersistSnapshot(
	syncStartedAt: number
): Promise<{ targetTimestamps: Record<string, number>; totalBytes: number } | undefined> {
	const snapshot = await fetchSyncSnapshot();
	if (!snapshot) return undefined;
	writeSyncStartedMarker({
		startedAt: syncStartedAt,
		replicationEstablished: true,
		targetsExcludeLocalTables: true,
		targetTimestamps: snapshot.targetTimestamps,
		totalBytes: snapshot.totalBytes,
	});
	return snapshot;
}

/**
 * Will loop through a system describe and a describeAll to compare the last updated record for each table
 * and record the most recent timestamp for each database in a JSON file.
 * @returns {Promise<void>}
 */
// A database the clone doesn't subscribe to must not be pre-created (cloneSchemas) or become a
// sync target (getLastUpdatedRecord: its socket never exists, so a target would wedge the sync
// monitor). A sharded entry replicates only from a same-shard leader (`shouldReplicateFromNode`);
// the leader's shard comes from its configuration. Fail closed on an unreadable configuration by
// treating sharded entries as replicated: a wrong inclusion stalls the clone visibly, a wrong
// exclusion would skip verifying a database that is being copied.
function isReplicatedDatabase(dbName: string, shardedReplicates?: (entry: any) => boolean): boolean {
	return isReplicatedDatabaseUnder(envMgr.get(CONFIG_PARAMS.REPLICATION_DATABASES), dbName, shardedReplicates);
}

async function leaderShardedReplicates(): Promise<(entry: any) => boolean> {
	try {
		const leaderConfiguration: any = await leaderRequest({ operation: 'get_configuration' });
		const leaderShard = leaderConfiguration?.replication?.shard;
		const localShard = envMgr.get(CONFIG_PARAMS.REPLICATION_SHARD);
		return () => leaderShard === localShard;
	} catch (err) {
		log(`Could not read the leader configuration for shard matching (${err}); keeping sharded sync targets`);
		return () => true;
	}
}

async function getLastUpdatedRecord(): Promise<{ targetTimestamps: Record<string, number>; totalBytes: number }> {
	log('Getting last updated record timestamp for all database', 'debug');
	const lastUpdated: Record<string, number> = {};
	// The same describe responses carry the leader's on-disk sizes, which size the wait's ceiling.
	let totalBytes = 0;
	const systemDb: Record<string, any> = await leaderRequest({ operation: 'describe_database', database: 'system' });
	lastUpdated['system'] = findMostRecentTimestamp(systemDb);
	totalBytes += sumTableSizes(systemDb);

	const shardedReplicates = await leaderShardedReplicates();
	const { getHDBNodeTable } = await import('../replication/knownNodes.ts');
	let leaderNode: any;
	for (const node of getHDBNodeTable().search([])) {
		if (node?.isLeader || node?.url === leaderReplicationURL) {
			leaderNode = node;
			break;
		}
	}
	const allDb: Record<string, any> = await leaderRequest({ operation: 'describe_all' });
	for (const db in allDb) {
		if (typeof allDb[db] !== 'object') continue;
		if (!isReplicatedDatabase(db, shardedReplicates) && !isExplicitDatabaseSubscription(leaderNode?.subscriptions, db))
			continue;
		// A database whose every table is non-replicating gets no target and no required socket: nothing
		// subscribes it on either side, so a target for it would leave the clone waiting for a socket
		// that is never opened.
		if (!hasReplicatedTable(allDb[db])) continue;
		lastUpdated[db] = findMostRecentTimestamp(allDb[db]);
		totalBytes += sumTableSizes(allDb[db]);
	}

	const lastUpdatedFilePath: string = join(rootPath, 'tmp', 'lastUpdated.json');
	log(`Writing last updated database timestamps to: ${lastUpdatedFilePath}`, 'debug');
	writeJsonSync(lastUpdatedFilePath, lastUpdated);

	return { targetTimestamps: lastUpdated, totalBytes };
}

/**
 * Find the most recent last_updated_record timestamp across all tables in a database
 * @param {Object} dbObj - Database object or describe response containing tables
 * @returns {number} - Most recent timestamp, or 0 if none found
 */
function findMostRecentTimestamp(dbObj: Record<string, any>): number {
	let mostRecent = 0;
	for (const table in dbObj) {
		const tableObj = dbObj[table];
		if (typeof tableObj !== 'object' || tableObj == null || !tableReplicates(tableObj)) continue;
		if (tableObj.last_updated_record > mostRecent) {
			mostRecent = tableObj.last_updated_record;
		}
	}

	return mostRecent;
}

/** Whether a describe response holds any table this node would actually receive. */
function hasReplicatedTable(dbObj: Record<string, any>): boolean {
	for (const table in dbObj) {
		const tableObj = dbObj[table];
		if (typeof tableObj === 'object' && tableObj != null && tableReplicates(tableObj)) return true;
	}
	return false;
}

/** Sum the on-disk table sizes in one describe response, for sizing the sync wait's ceiling. */
function sumTableSizes(dbObj: Record<string, any>): number {
	let total = 0;
	for (const table in dbObj) {
		const tableObj = dbObj[table];
		if (typeof tableObj !== 'object' || tableObj == null || !tableReplicates(tableObj)) continue;
		const size = tableObj.db_size ?? tableObj.table_size;
		if (typeof size === 'number' && size > 0) total += size;
	}
	return total;
}

/**
 * Clones SSH keys from the leader node by requesting a list of keys and then fetching each key's data to add to this node.
 */
async function cloneSSHKeys() {
	if (skipSSHKeys) return;

	const { addSSHKey, localSSHKeyState, removeLocalSSHKey } = await import('../security/sshKeyOperations.js');
	// Test hook: a leader that never answers an SSH key request, to drive setup's containment
	// deterministically; loopback leaders don't fail on cue.
	const simulateFailure = process.env.CLONE_SIMULATE_SSH_KEY_FAILURE === 'true';
	await cloneSSHKeysFromLeader({
		requestLeader: simulateFailure
			? async ({ operation }) => {
					throw new Error(`CLONE_SIMULATE_SSH_KEY_FAILURE set; ${operation} not sent`);
				}
			: leaderRequest,
		addSSHKey,
		localSSHKeyState,
		removeLocalSSHKey,
		log,
	});
}

/**
 * Clones JWT keys from the leader node by requesting each key's data and writing it to the local file system.
 */
async function cloneJWTKeys(): Promise<void> {
	if (skipJWTKeys) return;

	log('Cloning JWT keys');
	const keysDir = join(rootPath, LICENSE_KEY_DIR_NAME);

	// Fetch all three keys before writing any. A partial write — say the private key lands but the
	// passphrase fetch fails — leaves the node unable to read its key set at all (getJWTRSAKeys needs
	// all three), which is harder to diagnose than a clean failure. fetchJWTKeyWithRetry rides out
	// transient leader hiccups and throws if a key can't be obtained, so the caller can contain a
	// non-viable clone rather than finalizing it.
	const publicKey = await fetchJWTKeyWithRetry(
		() => leaderRequest({ operation: 'get_key', name: '.jwtPublic' }),
		'.jwtPublic'
	);
	const privateKey = await fetchJWTKeyWithRetry(
		() => leaderRequest({ operation: 'get_key', name: '.jwtPrivate' }),
		'.jwtPrivate'
	);
	const passphrase = await fetchJWTKeyWithRetry(
		() => leaderRequest({ operation: 'get_key', name: '.jwtPass' }),
		'.jwtPass'
	);

	// Ensure the keys dir exists before writing — a cloned node normally has it from its own install,
	// but don't assume it (a fresh clone path, or a wiped dir, would otherwise fail with ENOENT).
	mkdirSync(keysDir, { recursive: true });
	writeFileSync(join(keysDir, JWT_ENUM.JWT_PUBLIC_KEY_NAME), publicKey);
	writeFileSync(join(keysDir, JWT_ENUM.JWT_PRIVATE_KEY_NAME), privateKey);
	writeFileSync(join(keysDir, JWT_ENUM.JWT_PASSPHRASE_NAME), passphrase);

	// Harper is already running by this point, so the operations API may have served an early Bearer-auth
	// request and cached the install-generated JWT keys in-process. Those just got overwritten on disk;
	// drop the cache so the next token verify/sign reads the cloned leader keys instead of finishing the
	// clone Available while still authing with the pre-clone key set. Dynamically imported to avoid the
	// module's load-time env.initSync() running before rootPath is initialized.
	const { clearJWTRSAKeysCache } = await import('../../security/tokenAuthentication.js');
	clearJWTRSAKeysCache();
}

/**
 * Clones the cluster-shared env-secrets private key (file custody tier) from the leader so this
 * node can decrypt `enc:v1:` secret values. Fetched under the stable active-key alias, then
 * persisted under its per-kid filename (the kid is derived from the key material itself).
 * Best-effort: a leader without file-tier custody has no key to serve. NOTE: the leader serves
 * custody keys only to node-identity (cert-auth) requests, so a credential/token-auth clone
 * cannot fetch this key — without it, this node generates its own keypair on first boot and
 * cannot decrypt secrets encrypted for the cluster.
 */
async function cloneEnvSecretsKeys(): Promise<void> {
	try {
		// dynamic import: keep module-load side effects (rootPath resolution) out of the install path
		const { ACTIVE_CUSTODY_KEY_NAME, privateKeyFileNameFor, kidOfPrivateKeyPem } =
			await import('../security/fileKeyCustody.js');
		const result: Record<string, any> = await leaderRequest({
			operation: 'get_key',
			name: ACTIVE_CUSTODY_KEY_NAME,
		});
		if (result?.message) {
			const kid = kidOfPrivateKeyPem(result.message);
			// the keys dir usually exists by now (boot creates it), but a fresh clone must not
			// depend on that
			mkdirSync(join(rootPath, LICENSE_KEY_DIR_NAME), { recursive: true });
			writeFileSync(join(rootPath, LICENSE_KEY_DIR_NAME, privateKeyFileNameFor(kid)), result.message, {
				mode: 0o600,
			});
			log('Cloned env-secrets key');
			// Component startup ran custody-dormant under the clone gate; lift it and register the
			// cloned key now (core's deferred replay then heals any queued .env values on this
			// thread). Worker threads that started before this point stay dormant until the next
			// restart — they load the key from disk on boot.
			const { setCloneBootstrapInProgress } = await import('../security/custodyState.js');
			setCloneBootstrapInProgress(false);
			const { activateFileCustodyFromDisk } = await import('../security/keyCustody.js');
			if (activateFileCustodyFromDisk()) {
				log('Registered env-secrets custody with the cloned key');
			}
		}
		// no leader key (or fetch refused): the gate stays latched, so this bootstrap session
		// cannot generate a divergent keypair; a normal (post-clone) boot generates if the cluster
		// truly has no key
	} catch (err) {
		if (/Key not found/i.test(String(err))) {
			log('Leader has no env-secrets key to clone');
		} else {
			log(
				`Error cloning env-secrets key: ${err} (custody keys are served to node-identity requests only; ` +
					'credential/token-auth clones cannot fetch them — use certificate auth or provision the key)',
				'error'
			);
		}
	}
}

/**
 * Extract just a port number from a Harper config port value, which may be either a bare port
 * (number/string) or a `host:port` string. Returns undefined for null/undefined/unparseable values.
 */
function extractPort(value: unknown): number | undefined {
	if (value === null || value === undefined || value === '') return undefined;
	const str = String(value);
	const colon = str.lastIndexOf(':');
	const portPart = colon >= 0 ? str.slice(colon + 1) : str;
	const port = parseInt(portPart, 10);
	return Number.isFinite(port) ? port : undefined;
}

/**
 * Pick the correct WebSocket URL for replication against the leader, given the leader's own
 * `get_configuration` response. v5 nodes that use `replication.port` (plain WS) and v4 nodes
 * that use `replication.securePort` (WSS) need different schemes; the previous heuristic
 * always emitted `ws://` against http URLs, which silently fails against v4 because v4 binds
 * 9933 as TLS only and the WS handshake gets cut at TCP level.
 *
 * Precedence:
 *   1. Explicit override via `HDB_LEADER_REPLICATION_URL`.
 *   2. The leader's own `replication.url` if it explicitly set one.
 *   3. Derived from the leader's `replication.port` / `replication.securePort` and the leader's
 *      hostname. If both ports are present we prefer the secure port (matches `connect` behavior
 *      on the rest of the cluster). `REPLICATION_PORT` from this node's env, if set, overrides
 *      the port number but not the scheme decision.
 *   4. Falls back to whatever caller already computed (the http→ws heuristic).
 */
function deriveLeaderReplicationURL(leaderConfig: Record<string, any> | undefined, fallback: string): string {
	const explicit = process.env.HDB_LEADER_REPLICATION_URL;
	if (explicit) return explicit;

	const repl = leaderConfig?.replication ?? {};
	if (typeof repl.url === 'string' && repl.url) return repl.url;

	const securePort = extractPort(repl.securePort);
	const plainPort = extractPort(repl.port);
	const userOverridePort = extractPort(replicationPort);

	let scheme: 'ws' | 'wss' | undefined;
	let port: number | undefined;
	if (securePort != null) {
		scheme = 'wss';
		port = userOverridePort ?? securePort;
	} else if (plainPort != null) {
		scheme = 'ws';
		port = userOverridePort ?? plainPort;
	}

	if (!scheme || port == null) return fallback;

	let hostname: string;
	try {
		hostname = new URL(leaderURL).hostname;
	} catch {
		return fallback;
	}
	return `${scheme}://${hostname}:${port}`;
}

/** v4 leaders have no shard maps; a leader of unknown version is asked, and a failure stops the clone. */
async function leaderClusterStatus(): Promise<any> {
	const leaderMajorVersion = Number((await leaderVersion())?.match(/\d+/)?.[0] ?? NaN);
	if (leaderMajorVersion >= 1 && leaderMajorVersion < 5) return undefined;
	return leaderRequest({ operation: 'cluster_status' });
}

function localShardConfiguration(): { effective: unknown; fileOnly: boolean } {
	const fileShard = hdbConfig[CONFIG_PARAMS.REPLICATION_SHARD];
	const individualShard = assignCMDENVVariables([CONFIG_PARAMS.REPLICATION_SHARD], true)[
		CONFIG_PARAMS.REPLICATION_SHARD
	];
	const belowEnvVars = individualShard ?? fileShard;
	return {
		effective: composeConfigFromEnv(belowEnvVars === undefined ? {} : { replication: { shard: belowEnvVars } })
			.replication?.shard,
		fileOnly:
			fileShard !== undefined && individualShard === undefined && composedConfig.replication?.shard === undefined,
	};
}

function resolveShard(
	leaderConfigData: Record<string, any>,
	leaderStatus: any,
	leaderMaps: any[],
	priorMarker?: SyncStartedMarker
) {
	const { effective, fileOnly } = localShardConfiguration();
	return chooseCloneShard({
		requested: requestedShard,
		// The marker is written before the config, so it alone holds a choice a crash cut off between the two.
		configured: effective ?? priorMarker?.shard,
		configuredUnproven: fileOnly && priorMarker !== undefined && !priorMarker.shardAware,
		leaderShard: leaderConfigData.replication?.shard,
		leaderShards: leaderConfigData.replication?.shards,
		leaderSpareShards: leaderConfigData.replication?.spareShards,
		leaderStatus,
		leaderMaps,
		thisNode: nodeHostname,
	});
}

/**
 * The shard choice reads which shards own slots from these maps, and they are installed before this node declares
 * anything: a declaration with no map would start a default one that conflicts with the leader's, and a plain table
 * left by an earlier attempt could not activate at all. Reading "none" after a failed read would recreate that.
 */
async function readLeaderShardMaps(leaderStatus: any): Promise<{ databases: string[]; maps: any[] }> {
	const databases = Object.keys(leaderStatus?.sharding ?? {});
	if (!databases.length) return { databases, maps: [] };
	const answer = await leaderRequest({
		operation: OPERATIONS_ENUM.SEARCH_BY_ID,
		database: SYSTEM_SCHEMA_NAME,
		table: SYSTEM_TABLE_NAMES.RESIDENCY_SLOTS_TABLE_NAME,
		ids: databases,
		get_attributes: ['*'],
	});
	return { databases, maps: requireLeaderMaps(databases, answer) };
}

async function installLeaderShardMaps(maps: any[]): Promise<void> {
	if (!maps.length) return;
	const { installResidencyMap } = await import('../../resources/residencyMaps.ts');
	for (const map of maps) {
		await installResidencyMap(map);
		log(`Installed the leader's shard map for '${map.database}' (version ${map.version}, ${map.digest})`);
	}
}

function cloneConfig(leaderConfigData: Record<string, any>, shard: number | undefined): Record<string, any> {
	log('Cloning config from leader');

	// Build base configuration with node-specific settings
	const configData: Record<string, any> = {
		rootpath: rootPath,
		node_hostname: nodeHostname,
	};

	if (replicationPort) {
		configData[CONFIG_PARAMS.REPLICATION_PORT] = replicationPort;
	}

	const flattenedLeaderConfig: Record<string, any> = flattenConfig(flatCopiedRoots(leaderConfigData));
	for (const [param, value] of Object.entries(flattenedLeaderConfig)) {
		// Skip objects (except arrays) and explicitly excluded parameters
		const isNonArrayObject = value !== null && typeof value === 'object' && !Array.isArray(value);
		if (isNonArrayObject || CONFIG_TO_EXCLUDE_FROM_CLONE[param]) {
			continue;
		}

		// Skip component packages/ports that reference local leader paths
		if ((param.includes('_package') || param.includes('_port')) && value?.includes?.('hdb/components')) {
			continue;
		}

		// Only add config if not already present in local config
		if (!hdbConfig[param]) {
			configData[param] = flattenedLeaderConfig[param];
		}
	}

	// Override with local config values (excluding nested objects, but including databases array)
	for (const [param, value] of Object.entries(flattenConfig(flatCopiedRoots(localConfig)))) {
		const isNonArrayObject = param !== 'databases' && typeof value === 'object' && !Array.isArray(value);
		if (isNonArrayObject) {
			continue;
		}

		configData[param] = value;
	}

	// Apply command-line and environment variable overrides
	const cliArgs = assignCMDENVVariables(Object.keys(CONFIG_PARAM_MAP), true);
	Object.assign(configData, cliArgs);
	if (shard !== undefined) configData[CONFIG_PARAMS.REPLICATION_SHARD] = shard;

	// Write final configuration to file
	createConfigFile(
		configData,
		true,
		cloneRootEntries(leaderConfigData, withInstalledRollbackVersion(localConfig, readInstalledConfig()))
	);
	return configData;
}

/**
 * Clones applications from the leader that are deployed to the applications directory but not referenced in harper-config.
 * Applications referenced in harper-config are handled by normal config cloning and reinstalled on startup.
 */
async function cloneApplications(): Promise<void> {
	log('Cloning filesystem-only applications from leader');
	await cloneFilesystemOnlyApplications({
		listComponents: () => leaderRequest({ operation: OPERATIONS_ENUM.GET_COMPONENTS }),
		chooseTransfer: async () => {
			// The replication socket carries an operation's answer as one buffered message, so only HTTP streams.
			if (usingCertAuth) return { withNodeModules: false, reason: 'certificate authentication cannot stream it' };
			// Unknown is not older: rebuilding with npm could certify a clone missing a node_modules-only package.
			const version = await leaderVersion();
			const streams = streamsPackages(version);
			if (streams === undefined) throw new Error(`the leader did not report a usable version (${version ?? 'none'})`);
			if (streams) return { withNodeModules: true };
			return { withNodeModules: false, reason: `leader ${version} cannot stream it` };
		},
		requestPackage: requestApplicationPackage,
		prepareApplication: async (name, payload) => {
			const { Application, prepareApplication } = await import('../../components/Application.ts');
			await prepareApplication(new Application({ name, payload }));
		},
		log,
	});
}

/** The leader's `hdb_nodes` rows; a leader that refuses to list them reads as restricted, so nothing is restored. */
async function leaderNodeRows(): Promise<unknown[]> {
	try {
		const rows = await readLeaderForSnapshot("the leader's node rows", () =>
			leaderRequest({
				operation: OPERATIONS_ENUM.SEARCH_BY_VALUE,
				database: SYSTEM_SCHEMA_NAME,
				table: 'hdb_nodes',
				search_attribute: 'name',
				search_value: '*',
				get_attributes: ['*'],
			})
		);
		if (Array.isArray(rows)) return rows;
		log(`The leader's node rows came back in a shape this node cannot read; copying instead of restoring snapshots`);
	} catch (error) {
		if (snapshotRestoreRetries(error)) throw error;
		log(`The leader refused to list its node rows (${error}); copying instead of restoring snapshots`, 'error');
	}
	return [{ replicates: false }];
}

let simulatedLeaderReadFailures = parseInt(process.env.CLONE_SIMULATE_LEADER_READ_FAILURES, 10) || 0;

/** Unlike `leaderVersion`, a passing fault is waited out: an unknown release means every database is copied. */
async function snapshotLeaderVersion(): Promise<string | undefined> {
	if (probedLeaderVersion !== undefined) return probedLeaderVersion;
	try {
		const registration: any = await readLeaderForSnapshot("the leader's release", () =>
			leaderRequest({ operation: 'registration_info' })
		);
		if (registration?.version != null) probedLeaderVersion = String(registration.version);
	} catch (error) {
		if (snapshotRestoreRetries(error)) throw error;
		log(`The leader refused to report its release (${error})`, 'error');
	}
	return probedLeaderVersion;
}

/**
 * A leader read the snapshot step depends on, retried within the snapshot wait while its failure may clear, so a
 * passing fault never turns into a row copy. A refusal (4xx) is the caller's to judge.
 */
async function readLeaderForSnapshot<T>(what: string, read: () => Promise<T>): Promise<T> {
	const backoff = createBackoff({
		initialMs: SNAPSHOT_RETRY_MIN_DELAY_MS,
		minMs: SNAPSHOT_RETRY_MIN_DELAY_MS,
		maxMs: SNAPSHOT_RETRY_MAX_DELAY_MS,
		budgetMs: parseInt(process.env.CLONE_SIMULATE_SNAPSHOT_WAIT_LIMIT_MS, 10) || SNAPSHOT_WAIT_LIMIT_MS,
	});
	for (;;) {
		try {
			// Test hook: fails this many leader reads with a 503 before letting them through
			if (simulatedLeaderReadFailures > 0) {
				simulatedLeaderReadFailures--;
				throw Object.assign(new Error('Simulated leader read failure'), { statusCode: 503 });
			}
			return await read();
		} catch (error) {
			throwIfLeaderAuthFailure(error);
			if (!snapshotRestoreRetries(error)) throw error;
			const delay = backoff.nextDelay();
			if (delay === undefined)
				throw new Error(
					`Could not read ${what} to clone from a snapshot (${error}). Setup resumes on the next start; set CLONE_SKIP_SNAPSHOT=true to copy every database row by row instead`,
					{ cause: error }
				);
			log(`Could not read ${what} to clone from a snapshot (${error}); trying again in ${delay}ms`);
			await sleep(delay);
		}
	}
}

/**
 * Must run before `cloneSchemas` creates the databases empty. A database it does not restore is left to the base
 * copy, unless the restore left it reserved: then setup stops, and the next start finishes that restore.
 */
async function cloneSnapshots(
	leaderName: unknown,
	shardedDatabases: readonly string[],
	readRestrictedRoutes: () => Promise<boolean>
): Promise<void> {
	const { restoreJoinSnapshot, databasesReservedByRestore, SnapshotJoinBlocked } =
		await import('../../dataLayer/restoreArchive.ts');
	const { getThisNodeName } = await import('../../server/nodeName.ts');
	const finish = async (dbName: string, restart: (() => void) | undefined) => {
		if (!restart) return;
		restartPlanned = true;
		// the restart closes the stores shortly after, so the status write must land first
		await cloneStatus?.flush();
		restart();
		throw new Error(`Restarting to load the components an interrupted restore of '${dbName}' kept off`);
	};
	const { databases } = await import('../../resources/databases.ts');
	const { readSnapshotJoin } = await import('../../resources/auditStore.ts');
	// before anything below can skip it: nothing else finishes a restore an earlier attempt left reserving a database
	for (const dbName of databasesReservedByRestore()) {
		if (typeof leaderName !== 'string' || !leaderName)
			throw new SnapshotJoinBlocked(`Database '${dbName}' is reserved by an unfinished restore`);
		const { restart } = await restoreJoinSnapshot(
			dbName,
			() => Promise.reject(new SnapshotJoinBlocked(`Database '${dbName}' is reserved by an unfinished restore`)),
			snapshotJoinIdentity(leaderName, getThisNodeName())
		);
		log(`Finished the interrupted restore of database '${dbName}' from the leader's snapshot`);
		cloneStatus?.database(dbName, {
			method: 'snapshot',
			state: 'restored',
			restoreStep: undefined,
			finishedAt: Date.now(),
		});
		if (!restart) await proveRestored(dbName);
		await finish(dbName, restart);
	}
	const skipped = (reason: string) => {
		// an earlier attempt's unfinished snapshots are copied by this one
		for (const [name, entry] of Object.entries(cloneStatus?.record.databases ?? {}))
			if (entry.state === 'waiting' || entry.state === 'restoring')
				cloneStatus!.database(name, {
					method: 'copy',
					state: 'copying',
					reason,
					bytesReceived: undefined,
					restoreStep: undefined,
				});
		cloneStatus?.update({ snapshotsSkipped: reason });
	};
	if (skipSnapshot) return skipped('CLONE_SKIP_SNAPSHOT is set');
	if (typeof leaderName !== 'string' || !leaderName)
		return skipped('the clone authenticates with a certificate, or the leader reported no node name');
	if ((process.env.HARPER_STORAGE_ENGINE || envMgr.get(CONFIG_PARAMS.STORAGE_ENGINE)) === 'lmdb')
		return skipped('this node uses LMDB');
	const version = await snapshotLeaderVersion();
	if (!leaderSnapshotJoins(version, packageJson.version)) {
		const reason = `the leader runs ${version ?? 'an unknown release'}, and only a leader on this node's release line (${packageJson.version}) serves a snapshot it can join`;
		log(`Databases are copied, not restored from a snapshot: ${reason}`);
		return skipped(reason);
	}
	// cloneSchemas needs the same answer next, so a refusal here would stop setup there anyway
	const allDb = await readLeaderForSnapshot("the leader's databases", () =>
		leaderRequest({ operation: OPERATIONS_ENUM.DESCRIBE_ALL })
	);
	const restrictedRoutes = await readRestrictedRoutes();
	if (cloneStatus?.record.snapshotsSkipped) cloneStatus.update({ snapshotsSkipped: undefined });
	const identity = snapshotJoinIdentity(leaderName, getThisNodeName());
	for (const dbName of Object.keys(allDb ?? {})) {
		const describe = allDb[dbName];
		if (!describe || typeof describe !== 'object' || dbName === SYSTEM_SCHEMA_NAME) continue;
		if (!isReplicatedDatabase(dbName)) continue;
		const refusal = snapshotCloneRefusal({
			describe,
			sharded: shardedDatabases.includes(dbName),
			existsLocally: Object.keys(databases[dbName] ?? {}).length > 0,
			restrictedRoutes,
		});
		const loaded: any = Object.values(databases[dbName] ?? {})[0];
		const joined = loaded?.auditStore && readSnapshotJoin(loaded.auditStore);
		if (joined?.source === identity.sourceName && joined.node === identity.nodeName) {
			log(`Database '${dbName}' was already restored from the leader's snapshot`);
			cloneStatus?.database(dbName, { method: 'snapshot', state: 'restored', restoreStep: undefined });
			await proveRestored(dbName);
			continue;
		}
		if (refusal) {
			log(`Database '${dbName}' is not restored from a snapshot: ${refusal}`);
			cloneStatus?.database(dbName, {
				method: 'copy',
				state: 'copying',
				reason: refusal,
				bytesReceived: undefined,
				restoreStep: undefined,
			});
			continue;
		}
		const started = Date.now();
		let restart: (() => void) | undefined;
		// Test hook: shortens the wait for a source that is still receiving a base copy
		const waitLimitMs = parseInt(process.env.CLONE_SIMULATE_SNAPSHOT_WAIT_LIMIT_MS, 10) || SNAPSHOT_WAIT_LIMIT_MS;
		const backoff = createBackoff({
			initialMs: SNAPSHOT_RETRY_MIN_DELAY_MS,
			minMs: SNAPSHOT_RETRY_MIN_DELAY_MS,
			maxMs: SNAPSHOT_RETRY_MAX_DELAY_MS,
			budgetMs: waitLimitMs,
		});
		for (;;) {
			const progress: { archiveBytes: number; step?: string; stepDone?: number } = { archiveBytes: 0 };
			const attemptStarted = Date.now();
			let sentSessionId = leaderSessionId;
			cloneStatus?.database(dbName, {
				method: 'snapshot',
				state: 'restoring',
				reason: undefined,
				bytesReceived: 0,
				restoreStep: undefined,
				startedAt: started,
			});
			let lastLogged = attemptStarted;
			const sample = setInterval(() => {
				const step = progress.step && `${progress.step}${progress.stepDone ? ` (${progress.stepDone} done)` : ''}`;
				cloneStatus?.progress(dbName, progress.archiveBytes, step);
				if (Date.now() - lastLogged < SNAPSHOT_PROGRESS_LOG_INTERVAL_MS || progress.archiveBytes === 0) return;
				lastLogged = Date.now();
				log(
					`Restoring database '${dbName}' from the leader's snapshot: ${(progress.archiveBytes / 1e6).toFixed(1)} MB received${step ? `, now ${step}` : ''}, ${Math.round((lastLogged - attemptStarted) / 1000)}s in`
				);
			}, SNAPSHOT_PROGRESS_SAMPLE_MS).unref();
			try {
				const restored = await restoreJoinSnapshot(
					dbName,
					async () => {
						// Test hook: holds the download open so a test can stop the clone mid-restore
						const downloadDelayMs = parseInt(process.env.CLONE_SIMULATE_SNAPSHOT_DOWNLOAD_DELAY_MS, 10);
						if (downloadDelayMs > 0) {
							log(`Holding the snapshot download of '${dbName}' for ${downloadDelayMs}ms`);
							await sleep(downloadDelayMs);
						}
						sentSessionId = leaderSessionId;
						return requestLeaderSnapshot(leaderHTTPTarget(), dbName);
					},
					identity,
					progress
				);
				log(`Restored database '${dbName}' from the leader's snapshot in ${Date.now() - started}ms`);
				clearInterval(sample);
				cloneStatus?.database(dbName, {
					state: 'restored',
					bytesReceived: progress.archiveBytes || undefined,
					restoreStep: undefined,
					finishedAt: Date.now(),
				});
				restart = restored.restart;
				if (!restart) await proveRestored(dbName);
				break;
			} catch (err) {
				if (err instanceof SnapshotJoinBlocked) {
					cloneStatus?.database(dbName, { restoreStep: undefined });
					throw err;
				}
				if (await replaceRefusedLeaderSession(err, sentSessionId)) continue;
				throwIfLeaderAuthFailure(err);
				if (!snapshotRestoreRetries(err)) {
					log(`Could not restore database '${dbName}' from the leader's snapshot (${err}); copying instead`, 'error');
					cloneStatus?.database(dbName, {
						method: 'copy',
						state: 'copying',
						reason: String(err),
						bytesReceived: undefined,
						restoreStep: undefined,
					});
					break;
				}
				const delay = backoff.nextDelay();
				cloneStatus?.database(dbName, { state: 'waiting', reason: String(err), restoreStep: undefined });
				if (delay === undefined)
					throw new Error(
						`Could not restore database '${dbName}' from the leader's snapshot in ${Date.now() - started}ms: ${err}. Setup resumes on the next start; set CLONE_SKIP_SNAPSHOT=true to copy every database row by row instead`,
						{ cause: err }
					);
				log(
					`Database '${dbName}' cannot be restored from the leader's snapshot yet (${err}); trying again in ${delay}ms`
				);
				clearInterval(sample);
				await sleep(delay);
			} finally {
				clearInterval(sample);
			}
		}
		await finish(dbName, restart);
	}
	cloneStatus?.listedEveryDatabase();
}

/**
 * Records the own-log proof for a database this clone setup restored, a retried attempt included: since the
 * restore only this setup has written to it.
 */
async function proveRestored(dbName: string): Promise<void> {
	const { databases } = await import('../../resources/databases.ts');
	const { proveOwnLogWhole } = await import('../../resources/auditStore.ts');
	// Test hook: holds the window in which a peer asks before the proof exists
	const simulatedDelayMs = parseInt(process.env.CLONE_SIMULATE_OWN_LOG_PROOF_DELAY_MS, 10);
	if (simulatedDelayMs > 0) await sleep(simulatedDelayMs);
	const tables: any[] = Object.values(databases[dbName] ?? {});
	if (tables.length > 0)
		proveOwnLogWhole(
			tables[0].primaryStore.rootStore,
			tables.every((table) => table.audit === true)
		);
}

/** A resumed attempt skips the snapshot step, so it proves the databases this setup restored here. */
async function proveJoinedDatabases(): Promise<void> {
	const { databases } = await import('../../resources/databases.ts');
	const { readSnapshotJoin } = await import('../../resources/auditStore.ts');
	const { getThisNodeName } = await import('../../server/nodeName.ts');
	for (const [dbName, tables] of Object.entries(databases)) {
		const table: any = Object.values(tables ?? {})[0];
		if (table?.auditStore && readSnapshotJoin(table.auditStore)?.node === getThisNodeName())
			await proveRestored(dbName);
	}
}

/**
 * Pre-create the leader's user databases and tables on this clone so the replication subsystem
 * has them registered locally when `setNode` is called. Without this, the v5 clone never sets
 * up an outgoing subscription for the leader's data databases (replication only iterates over
 * databases that already exist in the local `databases` map) and the full-table-copy from the
 * leader silently never starts. This is the only thing standing between cloneNode and a
 * working bootstrap from a v4 leader, where the leader does not push schemas spontaneously.
 *
 * The system database is intentionally skipped — it already exists on this node from
 * `installHarper`, and its tables are managed by harper itself. Tables we already have locally
 * are also left alone so a re-run of cloneNode is safe.
 *
 * A sharded database gets no tables here: describe_all carries no policy, and a plain table can then
 * never take its `@sharded` declaration or the cluster's schema. Its tables come from those two,
 * policy included, and only the database is needed for the subscription to open.
 */
async function cloneSchemas(shardedDatabases: readonly string[]): Promise<void> {
	log('Cloning database/table schemas from leader');
	let allDb: Record<string, any>;
	try {
		allDb = await leaderRequest({ operation: OPERATIONS_ENUM.DESCRIBE_ALL });
	} catch (err) {
		// Not skippable: setNode would run next, and a later start would not repeat setup to create them.
		throw new Error(`Failed to describe leader databases for schema clone: ${err}`, { cause: err });
	}
	if (!allDb || typeof allDb !== 'object') {
		throw new Error(`Leader returned unexpected describe_all shape (${typeof allDb})`);
	}

	// `describe_all` returns `{ databaseName: { tableName: { name, schema, attributes, hash_attribute, ... } } }`.
	const { createSchema, createTable } = await import('../../dataLayer/schema.js');
	const { databases } = await import('../../resources/databases.js');

	for (const dbName of Object.keys(allDb)) {
		const dbDescribe = allDb[dbName];
		if (!dbDescribe || typeof dbDescribe !== 'object' || dbName === SYSTEM_SCHEMA_NAME) continue;
		if (!isReplicatedDatabase(dbName)) continue;
		const replicatedTableNames = Object.keys(dbDescribe).filter((tableName) => {
			const tableDesc = dbDescribe[tableName];
			return tableDesc && typeof tableDesc === 'object' && tableReplicates(tableDesc);
		});
		if (replicatedTableNames.length === 0 && !shardedDatabases.includes(dbName)) continue;
		if (!databases[dbName]) {
			try {
				await createSchema({ database: dbName, operation: OPERATIONS_ENUM.CREATE_DATABASE });
				log(`Pre-created database '${dbName}' from leader schema`);
			} catch (err) {
				// `already exists` is fine; anything else we surface and continue so the other
				// databases still get a chance.
				const msg = (err as Error)?.message ?? String(err);
				if (!/already exists|database.*exists/i.test(msg)) {
					log(`Failed to pre-create database '${dbName}': ${msg}`, 'error');
					continue;
				}
			}
		}

		if (shardedDatabases.includes(dbName)) continue;

		for (const tableName of replicatedTableNames) {
			const tableDesc = dbDescribe[tableName];
			if (databases[dbName]?.[tableName]) continue;

			// describe_all `attributes` entries use `{ attribute, type, is_primary_key }` — translate to
			// create_table's `{ name, type, isPrimaryKey }` shape. Skip server-managed attributes
			// (created/updated timestamp columns are auto-added).
			const attributes = (tableDesc.attributes ?? [])
				.filter((att: any) => !att.assigned_created_time && !att.assigned_updated_time)
				.map((att: any) => ({
					name: att.attribute ?? att.name,
					type: att.type,
					isPrimaryKey: att.is_primary_key ?? att.isPrimaryKey,
				}));

			const primaryKey = tableDesc.hash_attribute ?? attributes.find((a: any) => a.isPrimaryKey)?.name ?? 'id';
			// describe_all reports it as `<seconds>s`; replication cannot add it once the table exists
			const expiration = parseFloat(tableDesc.expiration);

			try {
				await createTable({
					database: dbName,
					table: tableName,
					primary_key: primaryKey,
					attributes,
					...(expiration > 0 && !Number.isNaN(new Date(Date.now() + expiration * 1000).getTime())
						? { expiration }
						: {}),
					operation: OPERATIONS_ENUM.CREATE_TABLE,
				});
				log(`Pre-created table '${dbName}.${tableName}' from leader schema`);
			} catch (err) {
				const msg = (err as Error)?.message ?? String(err);
				if (!/already exists|table.*exists/i.test(msg)) {
					log(`Failed to pre-create table '${dbName}.${tableName}': ${msg}`, 'error');
				}
			}
		}
	}
}

function leaderSessionPath(): string {
	return join(rootPath, 'tmp', 'clone-leader-session.json');
}

/**
 * Saved so a clone restarted after its token expired can still reach the leader. A leader that cannot issue a
 * session leaves the clone on its token, as before.
 */
async function openSessionForClone(): Promise<void> {
	try {
		const opened = await openLeaderSession(leaderHTTPTarget());
		if ('reason' in opened) {
			log(`Using the leader token for every leader request (${opened.reason}); a clone that outlasts it will fail`);
			return;
		}
		if (!(await adoptLeaderSession(opened))) return;
		log(
			`Opened a leader session for the rest of the clone${opened.expiresAt ? `, renewed before it expires at ${new Date(opened.expiresAt).toISOString()}` : ''}`
		);
	} catch (error) {
		log(`Could not open a leader session (${error}); using the leader token for every leader request`);
	}
}

/**
 * Saves a session before using it, so every session this node uses can be closed after a restart. One that cannot be
 * saved is closed at once and not used; the session it would replace stays recorded until the end.
 */
async function adoptLeaderSession(session: OpenedLeaderSession): Promise<boolean> {
	const record = { leaderURL, createdAt: Date.now(), ...session };
	// the session being replaced is recorded first, so no moment leaves it without a handle on disk
	const replaced =
		leaderSessionId && leaderSessionId !== session.sessionId
			? { leaderURL, sessionId: leaderSessionId, createdAt: Date.now(), expiresAt: leaderSessionExpiresAt }
			: undefined;
	// so is any saved session whose retirement could not be recorded, which is not the one in use
	const onDisk = readSavedLeaderSession(leaderSessionPath());
	const retiring = onDisk && onDisk.sessionId !== leaderSessionId ? onDisk : undefined;
	if ((replaced && !noteUnclosedSession(replaced)) || (retiring && !noteUnclosedSession(retiring))) {
		log('Could not record the leader session being replaced; keeping it and closing the new one', 'error');
		await closeOrRecord(record);
		return false;
	}
	try {
		saveLeaderSession(leaderSessionPath(), record);
	} catch (error) {
		log(`Could not save the leader session (${error}); not using it`, 'error');
		if (replaced) forgetUnclosedSession(replaced.sessionId);
		await closeOrRecord(record);
		return false;
	}
	leaderSessionId = session.sessionId;
	leaderSessionExpiresAt = session.expiresAt;
	scheduleLeaderSessionRenewal();
	return true;
}

function unclosedSessionsPath(): string {
	return join(rootPath, 'tmp', 'clone-leader-sessions-unclosed.json');
}

// kept in memory too, so a session is still closed at the end when its record could not be written
let unclosedSessions: SavedLeaderSession[] | undefined;
// saved sessions being logged out, never chosen as the credential
const retiringSessionIds = new Set<string>();

/** True when the record is on disk. */
function noteUnclosedSession(session: SavedLeaderSession): boolean {
	unclosedSessions ??= readUnclosedLeaderSessions(unclosedSessionsPath());
	if (!unclosedSessions.some(({ sessionId }) => sessionId === session.sessionId)) unclosedSessions.push(session);
	try {
		saveUnclosedLeaderSessions(unclosedSessionsPath(), unclosedSessions);
		return true;
	} catch (error) {
		log(`Could not record a leader session to close (${error})`, 'error');
		return false;
	}
}

/** Recorded before the logout is sent, so a stop during the exchange still leaves the session to close. */
async function closeOrRecord(session: SavedLeaderSession): Promise<void> {
	noteUnclosedSession(session);
	try {
		await closeLeaderSession(session.leaderURL, session.sessionId, !allowSelfSigned);
		forgetUnclosedSession(session.sessionId);
	} catch {
		noteUnclosedSession(session);
	}
}

/**
 * Moves a saved session to the list of sessions to log out. The active file keeps it until the list is written,
 * and meanwhile it is never chosen as the credential.
 */
function retireSavedSession(saved: SavedLeaderSession): void {
	retiringSessionIds.add(saved.sessionId);
	if (!noteUnclosedSession(saved)) return;
	try {
		removeSavedLeaderSession(leaderSessionPath());
	} catch (error) {
		log(`Could not remove the saved leader session (${error})`, 'error');
	}
}

function forgetUnclosedSession(sessionId: string): void {
	unclosedSessions = (unclosedSessions ?? []).filter((session) => session.sessionId !== sessionId);
	try {
		saveUnclosedLeaderSessions(unclosedSessionsPath(), unclosedSessions);
	} catch (error) {
		log(`Could not update the leader sessions left to close (${error})`, 'error');
	}
}

/** Closes every recorded session the leader has not confirmed closed; a failure stays recorded for the next start. */
async function closeUnclosedSessions(): Promise<void> {
	unclosedSessions ??= readUnclosedLeaderSessions(unclosedSessionsPath());
	// a fixed set: a renewal can add the session in use while this runs, and rolls it back if its save fails
	for (const session of unclosedSessions.slice()) {
		if (session.sessionId === leaderSessionId) continue;
		try {
			await closeLeaderSession(session.leaderURL, session.sessionId, !allowSelfSigned);
			unclosedSessions = unclosedSessions.filter(({ sessionId }) => sessionId !== session.sessionId);
		} catch (error) {
			log(`Could not close an earlier leader session (${error}); a later start retries`, 'error');
		}
	}
	try {
		saveUnclosedLeaderSessions(unclosedSessionsPath(), unclosedSessions);
	} catch (error) {
		log(`Could not update the leader sessions left to close (${error})`, 'error');
	}
}

// setTimeout's longest delay; a longer wait is taken in steps
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Renews at half the remaining lifetime, so a failed attempt still has time to retry before the session lapses. */
function scheduleLeaderSessionRenewal(delay?: number): void {
	clearTimeout(leaderSessionRenewal);
	if (!leaderSessionId || leaderSessionExpiresAt === undefined) return;
	delay ??= Math.max(leaderSessionExpiresAt - Date.now(), 0) / 2;
	leaderSessionRenewal = setTimeout(
		() => {
			leaderSessionRenewing = renewLeaderSessionNow().finally(() => (leaderSessionRenewing = undefined));
		},
		Math.min(delay, MAX_TIMER_DELAY_MS)
	).unref();
}

/**
 * A renewal already running can adopt a new session and reschedule, so it is awaited, for a bounded time, before
 * the timer is cleared again. One that answers later closes its new session instead of adopting it.
 */
async function stopLeaderSessionRenewal(): Promise<void> {
	leaderSessionGeneration++;
	clearTimeout(leaderSessionRenewal);
	if (leaderSessionRenewing) {
		const abort = new AbortController();
		await Promise.race([
			leaderSessionRenewing,
			sleep(RENEWAL_STOP_WAIT_MS, undefined, { signal: abort.signal, ref: false }).catch(() => {}),
		]);
		abort.abort();
	}
	clearTimeout(leaderSessionRenewal);
}

async function renewLeaderSessionNow(): Promise<void> {
	if (!leaderSessionId || leaderSessionExpiresAt === undefined) return;
	const remaining = leaderSessionExpiresAt - Date.now();
	if (remaining > 2 * MAX_TIMER_DELAY_MS) return scheduleLeaderSessionRenewal();
	const generation = leaderSessionGeneration;
	try {
		const renewed = await renewLeaderSession(leaderURL, leaderSessionId, !allowSelfSigned);
		if ('reason' in renewed) throw new Error(renewed.reason);
		if (generation !== leaderSessionGeneration)
			return void (await closeOrRecord({ leaderURL, createdAt: Date.now(), ...renewed }));
		// The old session stays open until the clone ends: requests and replication streams it authenticated keep running.
		if (!(await adoptLeaderSession(renewed))) throw new Error('the renewed session could not be saved');
		log(
			`Renewed the leader session until ${renewed.expiresAt ? new Date(renewed.expiresAt).toISOString() : 'it is closed'}`
		);
	} catch (error) {
		if (!leaderSessionId || generation !== leaderSessionGeneration) return;
		const retryIn = Math.min(60_000, Math.max(leaderSessionExpiresAt - Date.now(), 0) / 4);
		log(`Could not renew the leader session (${error}); retrying in ${Math.round(retryIn / 1000)}s`, 'error');
		if (retryIn >= 1000) scheduleLeaderSessionRenewal(retryIn);
	}
}

/** Closes the session in use and, in the background, every earlier one; any the leader does not confirm stays recorded. */
async function endLeaderSession(): Promise<void> {
	await stopLeaderSessionRenewal();
	if (leaderSessionId) {
		const current = { leaderURL, sessionId: leaderSessionId, createdAt: Date.now(), expiresAt: leaderSessionExpiresAt };
		let closed = false;
		try {
			await closeLeaderSession(leaderURL, leaderSessionId, !allowSelfSigned);
			closed = true;
		} catch (error) {
			log(`Could not close the leader session (${error}); a later start retries`, 'error');
		}
		leaderSessionId = undefined;
		if (closed) {
			try {
				removeSavedLeaderSession(leaderSessionPath());
			} catch (error) {
				log(`Could not remove the saved leader session (${error})`, 'error');
			}
		} else retireSavedSession(current);
	}
	// an earlier leader that answers slowly must not hold up completion
	void closeUnclosedSessions();
}

/**
 * Gives way once to the leader token when the leader refuses the session mid-clone, such as a saved session it
 * revoked after an inconclusive startup probe. Not before install, where a saved session file would mark the root
 * as pre-existing.
 */
async function replaceRefusedLeaderSession(error: unknown, sentSessionId: string | undefined): Promise<boolean> {
	if (!leaderSessionId || !isLeaderAuthFailure(error)) return false;
	// a renewal replaced the session the request carried: the current one is tried, and the allowance kept
	if (sentSessionId !== leaderSessionId) return true;
	if (!leaderSessionReplaceable || !leaderToken) return false;
	leaderSessionReplaceable = false;
	log(`The leader refused the leader session (${error}); opening a new one with the leader token`);
	await stopLeaderSessionRenewal();
	// a 401 does not prove the session closed, so it is kept to log out
	retireSavedSession({
		leaderURL,
		sessionId: leaderSessionId,
		createdAt: Date.now(),
		expiresAt: leaderSessionExpiresAt,
	});
	leaderSessionId = undefined;
	leaderSessionExpiresAt = undefined;
	await openSessionForClone();
	return true;
}

function throwIfLeaderAuthFailure(error: unknown): void {
	if (!isLeaderAuthFailure(error)) return;
	throw new LeaderAuthenticationError(
		`The leader rejected this clone's ${leaderSessionId ? 'session' : 'credentials'} (${error}); fix the leader credentials and restart to resume`,
		{ cause: error }
	);
}

/**
 * Send a request to the leader node for the given operation, using either WebSockets or HTTP based on the useWS flag
 * @param operation
 */
async function leaderRequest(
	operation: { operation: string; [key: string]: any },
	deadlineMs?: number
): Promise<Record<string, any>> {
	const send = () =>
		requestLeader(
			usingCertAuth
				? { replicationURL: leaderReplicationURL, rejectUnauthorized: !allowSelfSigned }
				: { http: leaderHTTPTarget() },
			operation,
			deadlineMs
		);
	const sentSessionId = leaderSessionId;
	try {
		return await send();
	} catch (error) {
		if (!(await replaceRefusedLeaderSession(error, sentSessionId))) throw error;
		return send();
	}
}

function leaderHTTPTarget(): LeaderHTTPTarget {
	if (leaderSessionId)
		return {
			url: leaderURL,
			cookie: sessionCookieFor(leaderURL, leaderSessionId),
			rejectUnauthorized: !allowSelfSigned,
		};
	return {
		url: leaderURL,
		authorization: leaderToken
			? `Bearer ${leaderToken}`
			: `Basic ${Buffer.from(`${leaderUsername}:${leaderPassword}`).toString('base64')}`,
		rejectUnauthorized: !allowSelfSigned,
	};
}

async function requestApplicationPackage(project: string, withNodeModules: boolean): Promise<string | Readable> {
	const operation = { operation: OPERATIONS_ENUM.PACKAGE_COMPONENT, project, skip_node_modules: !withNodeModules };
	if (!withNodeModules) return (await leaderRequest(operation, LEADER_PACKAGE_DEADLINE_MS)).payload;
	// Bounded by socket inactivity, not a total: an archive that keeps arriving may legitimately take a long time.
	const fetchPackage = async () =>
		readPackageResponse(await postToLeader(leaderHTTPTarget(), { ...operation, stream: true }));
	const sentSessionId = leaderSessionId;
	try {
		return await fetchPackage();
	} catch (error) {
		if (!(await replaceRefusedLeaderSession(error, sentSessionId))) throw error;
		return fetchPackage();
	}
}

let probedLeaderVersion: string | undefined;

/**
 * The leader's Harper version from `registration_info`, which every leader version answers (see
 * core/bin/cliOperations.ts), or undefined when three attempts get none. Only a version is kept, so a
 * later caller retries a probe that failed.
 */
async function leaderVersion(): Promise<string | undefined> {
	if (probedLeaderVersion !== undefined) return probedLeaderVersion;
	const backoff = createBackoff({
		initialMs: VERSION_PROBE_RETRY_DELAY_MS,
		maxMs: VERSION_PROBE_MAX_DELAY_MS,
		minMs: VERSION_PROBE_RETRY_DELAY_MS,
	});
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			const registration: any = await leaderRequest({ operation: 'registration_info' });
			if (registration?.version != null) {
				probedLeaderVersion = String(registration.version);
				return probedLeaderVersion;
			}
			log(`Leader version probe got no version (attempt ${attempt}/3)`);
		} catch (err) {
			throwIfLeaderAuthFailure(err);
			log(`Leader version probe failed (attempt ${attempt}/3): ${err}`);
		}
		if (attempt < 3) {
			const delay = backoff.nextDelay();
			if (delay !== undefined) await sleep(delay);
		}
	}
	return undefined;
}

/**
 * Log a message to the console and to the Harper logger if it is initialized
 * @param message
 * @param level - 'notify' for general messages, 'error' for error messages
 */
type LogLevel = 'notify' | 'error' | 'debug';
function log(message: string, level: LogLevel = 'notify'): void {
	const isError = level === 'error';
	const isDebug = level === 'debug';
	if (harperLogger) {
		if (isError) harperLogger.error?.(message);
		else if (isDebug) {
			harperLogger.debug?.(message);
			return;
		} else harperLogger.notify?.(message);
	}

	if (isError) console.error(message);
	else console.log(message);
}

function readInstalledConfig(): Record<string, any> | undefined {
	try {
		return getConfiguration();
	} catch (err) {
		log(`Error reading the installed config file on clone: ${err}`, 'error');
	}
}

/**
 * Installs Harper as the base for the clone operation
 */
async function installHarper(): Promise<void> {
	log(`Clone installing ${PRODUCT_NAME} at root path: ${rootPath}`);

	if (usingCertAuth || leaderToken) {
		// Set temporary admin credentials if cloning without username/password to allow installation to complete.
		// These values will be replaced during the clone process after syncing system tables from the leader.
		process.env.HDB_ADMIN_USERNAME = 'clone-temp-admin';
		process.env.HDB_ADMIN_PASSWORD = randomBytes(20).toString('base64').slice(0, 10);
	} else {
		// Use provided leader credentials for this installation
		process.env.HDB_ADMIN_USERNAME = leaderUsername;
		process.env.HDB_ADMIN_PASSWORD = leaderPassword;
	}
	process.env.NODE_HOSTNAME = nodeHostname;
	process.env.TC_AGREEMENT = 'yes';
	process.env.ROOTPATH = rootPath;

	const { install, setIgnoreExisting } = await import('../../utility/install/installer.js');

	setIgnoreExisting(true);
	await install();
}

/**
 * Check if a file or directory exists at the given path
 * @param path
 */
function pathExists(path: string): boolean {
	try {
		accessSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Write the given data as JSON to a file at the specified path
 * @param path
 * @param data
 */
function writeJsonSync(path: string, data: any): void {
	try {
		// Create directory if it doesn't exist
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(data, null, 2), 'utf8');
	} catch (err) {
		log(`Error writing JSON to ${path}: ${err}`, 'error');
	}
}

function cloneAttemptPath(): string {
	return cloneAttemptFilePath(rootPath);
}

function startCloneAttempt(): void {
	delete process.env[CLONE_COMPLETED_AT_ENV];
	const path = cloneAttemptPath();
	let persistedMarker: { attemptId?: unknown; leaderHost?: unknown; completedAt?: unknown } | undefined;
	let persistedLeaderHost: string | undefined;
	if (pathExists(path)) {
		try {
			persistedMarker = JSON.parse(readFileSync(path, 'utf8'));
			if (typeof persistedMarker?.leaderHost === 'string') persistedLeaderHost = persistedMarker.leaderHost;
		} catch (error) {
			log(`Could not read persisted clone attempt at ${path}: ${error}`, 'error');
		}
	}
	// The marker names the host being cloned from, not just the attempt: the replication send path uses
	// it to withhold that host's own records from a base copy back to it (harper-pro#737), and a marker
	// that cannot name the source must not authorize withholding from anyone.
	let leaderHost: string | undefined = persistedLeaderHost;
	try {
		// `new URL('host:9933')` parses as a protocol and yields an empty host, so only a real host is
		// recorded — and never over a good persisted one, which a resumed attempt still needs.
		const derived = leaderURL ? new URL(leaderURL).hostname : undefined;
		if (derived) leaderHost = derived;
	} catch (error) {
		log(`Could not derive the leader host from ${leaderURL}: ${error}`, 'error');
	}
	let attemptId = forceClone ? undefined : reusableCloneAttemptId(persistedMarker, leaderHost);
	if (!attemptId) {
		attemptId = randomBytes(16).toString('hex');
		const temporaryPath = `${path}.${process.pid}.tmp`;
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(temporaryPath, JSON.stringify({ attemptId, leaderHost }), { encoding: 'utf8', mode: 0o600 });
			renameSync(temporaryPath, path);
		} catch (error) {
			try {
				rmSync(temporaryPath, { force: true });
			} catch {}
			// Every clone-mode branch of replication keys on this attempt, so a clone that cannot record it
			// must not start.
			throw new Error(`Could not persist the clone attempt marker at ${path}, so the clone cannot start: ${error}`, {
				cause: error,
			});
		}
	}
	process.env[CLONE_ATTEMPT_ENV] = attemptId;
}

function clearCloneAttempt(expectedAttemptId?: string): void {
	if (expectedAttemptId) {
		if (process.env[CLONE_ATTEMPT_ENV] !== expectedAttemptId) return;
		try {
			if (JSON.parse(readFileSync(cloneAttemptPath(), 'utf8'))?.attemptId !== expectedAttemptId) return;
		} catch {
			return;
		}
	}
	delete process.env[CLONE_ATTEMPT_ENV];
	delete process.env[CLONE_COMPLETED_AT_ENV];
	copyFailures.clear();
	try {
		unlinkSync(cloneAttemptPath());
	} catch (error: any) {
		if (error?.code !== 'ENOENT') log(`Could not remove clone attempt marker: ${error}`, 'error');
	}
}

/**
 * Get the database path for a given database name
 * Checks to see if there is any custom DB pathing else uses the default storage path
 * @param dbName
 */
function getDBPath(dbName: string): string {
	const dbConfig = envMgr.get(CONFIG_PARAMS.DATABASES)?.[dbName];
	return dbConfig?.path || envMgr.get(CONFIG_PARAMS.STORAGE_PATH) || join(rootPath, DATABASES_DIR_NAME);
}

/**
 * Determines the root path for the Harper installation based on the following order of precedence:
 * 1. ROOTPATH provided via CLI or environment variable
 * 2. Existing Harper installation root path (if found)
 * 3. Default root path at ~/harperdb
 * If an existing root path is found but does not exist on the filesystem, it will fall back to a fresh clone with a new root path.
 */
function resolveRootPath(): void {
	if (rootPath) {
		if (pathExists(rootPath)) {
			log(`Using root path: ${rootPath}`);
		} else {
			log(`Root path ${rootPath} does not exist, starting fresh clone`);
			freshClone = true;
		}
	} else if (isHdbInstalled(envMgr, logger)) {
		log(`Existing ${PRODUCT_NAME} install found, getting default root path from config`);
		try {
			// getConfiguration will get the config file name from the boot properties file and then read the harperdb-config file
			const config: Record<string, any> = getConfiguration();
			rootPath = config[CONFIG_PARAMS.ROOTPATH];
		} catch (err) {
			throw new Error(
				`There was an error setting the clone default root path. Please set ROOTPATH using an environment or CLI variable. ${err}`
			);
		}
	} else {
		log(`No ${PRODUCT_NAME} install found, starting fresh clone`);
		freshClone = true;
		rootPath = join(homedir(), HDB_ROOT_DIR_NAME);
		log(`Using default root path: ${rootPath}`);
	}
}
