import { setTimeout as sleep } from 'node:timers/promises';

export const CLONE_STATUS_ID = 'clone';
const PROGRESS_WRITE_INTERVAL_MS = 5000;
const WRITE_WARNING_INTERVAL_MS = 60_000;
const MAX_TEXT_LENGTH = 512;
const MAX_DATABASES = 200;

export type CloneStep = 'config' | 'snapshots' | 'applications' | 'joining' | 'keys' | 'syncing' | 'complete';

export interface CloneDatabaseStatus {
	method: 'snapshot' | 'copy';
	state: 'waiting' | 'restoring' | 'restored' | 'copying' | 'copied';
	/** Why this database is copied, or what a snapshot is waiting on. */
	reason?: string;
	/** Archive bytes read so far in the current restore. */
	bytesReceived?: number;
	/** What the restore is doing once the archive is received, such as checking every row. */
	restoreStep?: string;
	startedAt?: number;
	finishedAt?: number;
}

export interface CloneStatusRecord {
	status: 'Cloning' | 'Complete' | 'Failed';
	step: CloneStep;
	leader?: string;
	startedAt: number;
	updatedAt: number;
	completedAt?: number;
	/** False when the clone finished without confirming it had caught up with the leader. */
	syncVerified?: boolean;
	message?: string;
	/** Why no database was offered a snapshot. */
	snapshotsSkipped?: string;
	databases: Record<string, CloneDatabaseStatus>;
	/** Databases past the cap, which the log still reports. */
	databasesOmitted?: number;
}

/** A URL's origin, so no credentials, path or query of the leader's reach a status record. */
export function leaderOrigin(url: string | undefined): string | undefined {
	try {
		const origin = url ? new URL(url).origin : undefined;
		return origin && origin !== 'null' ? origin : undefined;
	} catch {
		return undefined;
	}
}

/** The userinfo of a configured URL exactly as written, which a URL parser would percent-encode. */
function configuredUserinfo(url: string | undefined): string | undefined {
	if (!url) return undefined;
	const schemeEnd = url.indexOf('://');
	if (schemeEnd < 0) return undefined;
	// read from the raw authority: the parser lowercases or punycodes the host, which can change its length
	const rest = url.slice(schemeEnd + 3);
	const authorityEnd = rest.search(/[/\\?#]/);
	const authority = authorityEnd < 0 ? rest : rest.slice(0, authorityEnd);
	const at = authority.lastIndexOf('@');
	return at > 0 ? authority.slice(0, at) : undefined;
}

/** One bounded line with the credentials and query of any URL in it removed. */
export function safeStatusText(text: unknown): string | undefined {
	if (text === undefined || text === null) return undefined;
	const line = String(text)
		.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, '$1')
		.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/gi, '$1')
		.replace(/\s+/g, ' ')
		.trim();
	return line.length > MAX_TEXT_LENGTH ? `${line.slice(0, MAX_TEXT_LENGTH - 1)}…` : line;
}

/**
 * Settles the per-database entries of a finished clone: a copy is marked done only when the sync was verified,
 * and an earlier attempt's entry for a database this attempt never visited is dropped.
 */
export function settleFinishedDatabases(
	databases: Record<string, CloneDatabaseStatus>,
	syncVerified: boolean,
	completedAt: number
): void {
	for (const [name, entry] of Object.entries(databases)) {
		if (entry.state === 'waiting' || entry.state === 'restoring') delete databases[name];
		else if (syncVerified && entry.state === 'copying')
			Object.assign(entry, { state: 'copied', finishedAt: completedAt });
		delete entry.restoreStep;
	}
}

export interface CloneStatus {
	readonly record: CloneStatusRecord;
	update(fields: Partial<Omit<CloneStatusRecord, 'databases'>>): void;
	database(name: string, fields: Partial<CloneDatabaseStatus>): void;
	/** Byte progress: written at most every few seconds, never on its own schedule ahead of a transition. */
	progress(name: string, bytesReceived: number, restoreStep?: string): void;
	/** Every database the leader lists has been reported: the omitted count is now this attempt's own. */
	listedEveryDatabase(): void;
	/** Waits, up to `timeoutMs`, for the latest record to be written: before a restart or a terminal state. */
	flush(timeoutMs?: number): Promise<void>;
}

/**
 * Publishes what a clone is doing. Advisory only: one write is in flight at a time, later updates coalesce
 * into the next, and a write that fails or never settles costs the clone nothing but its status.
 */
export function createCloneStatus(options: {
	write: (record: CloneStatusRecord) => unknown;
	leader?: string;
	/** Other configured URLs, such as an explicit replication one, whose userinfo is scrubbed too. */
	otherURLs?: (string | undefined)[];
	startedAt: number;
	/** The record an unfinished attempt left, whose per-database entries a resumed one keeps. */
	prior?: Partial<CloneStatusRecord> | null;
	warn?: (message: string) => void;
	now?: () => number;
}): CloneStatus {
	const now = options.now ?? Date.now;
	const leader = leaderOrigin(options.leader);
	const prior = options.prior;
	// a Failed attempt can be resumed too, and its setup, already done, will not report these again
	const resumed = prior?.status !== 'Complete' && prior?.leader === leader && prior?.databases;
	const record: CloneStatusRecord = {
		status: 'Cloning',
		step: 'config',
		leader,
		startedAt: options.startedAt,
		updatedAt: now(),
		databases: resumed ? structuredClone(prior.databases!) : {},
	};
	if (resumed && prior.snapshotsSkipped) record.snapshotsSkipped = prior.snapshotsSkipped;
	const priorOmitted = resumed ? (prior.databasesOmitted ?? 0) : 0;
	if (priorOmitted) record.databasesOmitted = priorOmitted;
	// The URL as configured can hold userinfo no pattern would recognize, such as a password with a space, and
	// URLs derived from it (the replication one) carry the same userinfo with another scheme or port.
	// longest first: one configured userinfo can end with another, and removing the shorter would break the longer
	const userinfos = (
		[options.leader, ...(options.otherURLs ?? [])].map(configuredUserinfo).filter(Boolean) as string[]
	).sort((a, b) => b.length - a.length);
	const scrub = (text: unknown) => {
		if (text === undefined || text === null || !options.leader) return safeStatusText(text);
		let line = String(text).replaceAll(options.leader, leader ?? 'the leader');
		for (const userinfo of userinfos) line = line.replaceAll(`${userinfo}@`, '');
		return safeStatusText(line);
	};
	const omitted = new Set<string>();
	let dirty = false;
	let writing: Promise<void> | undefined;
	let timer: NodeJS.Timeout | undefined;
	let lastWarning = 0;

	const pump = (): Promise<void> => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		writing ??= (async () => {
			// a writer that throws at once must not finish this before it is assigned
			await undefined;
			try {
				while (dirty) {
					dirty = false;
					try {
						await options.write(structuredClone(record));
					} catch (error) {
						if (now() - lastWarning >= WRITE_WARNING_INTERVAL_MS) {
							lastWarning = now();
							try {
								options.warn?.(`Could not record the clone's status: ${error}`);
							} catch {}
						}
					}
				}
			} finally {
				writing = undefined;
			}
		})();
		return writing;
	};
	const changed = (soon: boolean) => {
		record.updatedAt = now();
		dirty = true;
		if (soon) void pump();
		else timer ??= setTimeout(pump, PROGRESS_WRITE_INTERVAL_MS).unref();
	};

	return {
		record,
		update(fields) {
			Object.assign(record, fields);
			if ('message' in fields) record.message = scrub(fields.message);
			if ('snapshotsSkipped' in fields) record.snapshotsSkipped = scrub(fields.snapshotsSkipped);
			changed(true);
		},
		database(name, fields) {
			let entry = record.databases[name];
			if (!entry) {
				if (Object.keys(record.databases).length >= MAX_DATABASES) {
					// until this attempt has listed every database, an earlier attempt's count still stands
					record.databasesOmitted = Math.max(priorOmitted, omitted.add(name).size);
					return changed(true);
				}
				entry = record.databases[name] = { method: 'copy', state: 'copying' };
			}
			Object.assign(entry, fields);
			if ('reason' in fields) entry.reason = scrub(fields.reason);
			changed(true);
		},
		listedEveryDatabase() {
			if (omitted.size) record.databasesOmitted = omitted.size;
			else delete record.databasesOmitted;
			changed(true);
		},
		progress(name, bytesReceived, restoreStep) {
			const entry = record.databases[name];
			if (!entry || (entry.bytesReceived === bytesReceived && entry.restoreStep === restoreStep)) return;
			entry.bytesReceived = bytesReceived;
			entry.restoreStep = restoreStep;
			changed(false);
		},
		async flush(timeoutMs = 5000) {
			if (!dirty && !writing) return;
			const abort = new AbortController();
			await Promise.race([pump(), sleep(timeoutMs, undefined, { signal: abort.signal, ref: false }).catch(() => {})]);
			abort.abort();
		},
	};
}
