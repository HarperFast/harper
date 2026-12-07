import type { TransactionLog } from '@harperfast/rocksdb-js';
import { getThisNodeName } from '../server/nodeName.ts';
import {
	ClientError,
	LogPositionUnusableError,
	ServerError,
	type LogPositionUnusableReason,
} from '../utility/errors/hdbError.ts';
import { getDatabaseGeneration } from './auditStore.ts';
import {
	LOG_START,
	comparePositions,
	loadPosition,
	savePosition,
	type LogPosition,
	type PositionSource,
	type SavedPosition,
} from './subscriptionCheckpoint.ts';

/**
 * One position per transaction log of one node and database generation (`getLogHeads`, `readLogEvents`). A position
 * is `[sequence, offset, timestamp]`: just after the transaction that starts at that place with that timestamp;
 * `[0, 0, 0]` is before a log's first transaction.
 */
export interface LogVector {
	node: string;
	generation: string;
	positions: Map<string, SavedPosition>;
}

interface LogReadPlan {
	logName: string;
	log: TransactionLog;
	start: LogPosition;
	bound: { sequence: number; offset: number };
	/** A read from before every retained transaction is complete only while this file is still retained. */
	retainedFrom?: number;
}

export const NOT_ROCKSDB = 'Transaction log positions require a RocksDB database';

export function positionSource(auditStore: any): PositionSource {
	return { node: getThisNodeName(), generation: getDatabaseGeneration(auditStore)?.id };
}

export function logHeads(auditStore: any): LogVector {
	loadEveryLog(auditStore);
	const positions = new Map<string, SavedPosition>();
	for (const [logName, log] of auditStore.logByName as Map<string, TransactionLog>) {
		const head = auditStore.committedHead(log);
		if (!head) throw new ServerError(`The committed head of transaction log ${logName} could not be read`);
		positions.set(logName, savePosition(head));
	}
	const { node, generation } = positionSource(auditStore);
	// positions bound to no generation could never be read from
	if (generation === undefined)
		throw new ServerError('The database generation is not known, so log positions can not be issued', 503);
	return { node, generation, positions };
}

export interface LogEvent {
	id: any;
	type: string;
	value?: any;
	version?: number;
	localTime: number;
	logName: string;
	/** Just after the event's transaction when it is that transaction's last entry in the log, else just before it. */
	logPosition: SavedPosition;
}

/**
 * Where each log's committed transactions end. A transaction that starts before that was committed already, so heads
 * read after it cover the transaction.
 */
export function committedEnds(auditStore: any): Map<string, { sequence: number; offset: number }> {
	loadEveryLog(auditStore);
	const ends = new Map<string, { sequence: number; offset: number }>();
	for (const [logName, log] of auditStore.logByName as Map<string, TransactionLog>) {
		const end = log.getStats().lastCommittedPosition;
		if (end) ends.set(logName, end);
	}
	return ends;
}

/**
 * Checks every position of a read before anything is read, and returns the logs to read (those `from` names that have
 * something between their two positions) with the end position of each log `from` names. Without `through`, each named
 * log is read to its committed head. Throws `LogPositionUnusableError` naming every log whose position cannot be read
 * from here; a read never falls back to one by key.
 */
export function planLogRead(
	auditStore: any,
	from: LogVector,
	through?: LogVector
): { plans: LogReadPlan[]; through: LogVector } {
	assertVector(from, 'from');
	if (through !== undefined) assertVector(through, 'through');
	const here = positionSource(auditStore);
	if (here.generation === undefined)
		throw new ServerError('The database generation is not known, so log positions can not be read', 503);
	const reasons = new Map<string, LogPositionUnusableReason>();
	const plans: LogReadPlan[] = [];
	const ends = new Map<string, SavedPosition>();
	const boundTo = sourceMismatch(from, here) ?? (through && sourceMismatch(through, here));
	for (const [logName, saved] of from.positions) {
		const start = loadLogPosition(saved);
		if (!start) {
			reasons.set(logName, 'malformed');
			continue;
		}
		if (boundTo) {
			reasons.set(logName, boundTo);
			continue;
		}
		const log = namedLog(auditStore, logName);
		if (!log) {
			reasons.set(logName, 'unknown-log');
			continue;
		}
		let last: LogPosition | undefined;
		if (through) {
			if (!through.positions.has(logName)) throw new ClientError(`through does not name transaction log ${logName}`);
			last = loadLogPosition(through.positions.get(logName));
			if (!last) throw new ClientError(`through has a malformed position for transaction log ${logName}`);
		} else {
			last = auditStore.committedHead(log);
			if (!last) throw new ServerError(`The committed head of transaction log ${logName} could not be read`);
		}
		// one view of retention for both ends, so a purge between two checks can not admit an interval across it
		const stats = log.getStats();
		// before every transaction of the log, or of a file whose earlier ones are gone: read from the oldest retained
		const retainedFrom = start.timestamp === 0 ? Math.max(start.sequence, 1) : undefined;
		// a reader that still maps a purged file can read it, so retention is checked before the transaction
		if (auditStore.filePurged(log, retainedFrom ?? start.sequence, stats)) {
			reasons.set(logName, 'purged');
			continue;
		}
		let startPlace: { sequence: number; offset: number } | undefined;
		if (retainedFrom === undefined) {
			startPlace = auditStore.positionAfter(log, start);
			if (!startPlace) {
				reasons.set(logName, 'not-found');
				continue;
			}
		} else if (start.sequence > 0 && !frontierHolds(stats, start.sequence)) {
			reasons.set(logName, 'not-found');
			continue;
		} else startPlace = { sequence: start.sequence, offset: 0 };
		ends.set(logName, savePosition(last));
		let bound: { sequence: number; offset: number } | undefined;
		if (last.timestamp === 0) {
			if (last.sequence > 0 && !frontierHolds(stats, last.sequence)) {
				reasons.set(logName, auditStore.filePurged(log, last.sequence, stats) ? 'purged' : 'not-found');
				continue;
			}
			bound = { sequence: last.sequence, offset: 0 };
		} else {
			bound = auditStore.filePurged(log, last.sequence, stats) ? undefined : auditStore.positionAfter(log, last);
			if (!bound) {
				reasons.set(logName, auditStore.filePurged(log, last.sequence, stats) ? 'purged' : 'not-found');
				continue;
			}
		}
		const order = comparePositions(startPlace as LogPosition, bound as LogPosition);
		if (order > 0) throw new ClientError(`from is past through for transaction log ${logName}`);
		// nothing between them, or nothing was retained or committed before `through`
		if (order === 0 || last.timestamp === 0) continue;
		plans.push({ logName, log, start: retainedFrom === undefined ? start : LOG_START, bound, retainedFrom });
	}
	if (reasons.size > 0) throw new LogPositionUnusableError(reasons);
	return { plans, through: { node: here.node, generation: here.generation, positions: ends } };
}

/** Every log the database has now, including one another thread created that this one has not been told of yet. */
function loadEveryLog(auditStore: any) {
	auditStore.loadLogs();
	for (const logName of auditStore.rootStore.listLogs()) auditStore.ensureLogExists(logName);
}

/** A log a read names, including one another thread created that this one has not been told of yet. */
function namedLog(auditStore: any, logName: string): TransactionLog | undefined {
	if (!auditStore.logByName.has(logName) && auditStore.rootStore.listLogs().includes(logName))
		auditStore.ensureLogExists(logName);
	return auditStore.logByName.get(logName);
}

function assertVector(vector: LogVector, name: string) {
	if (
		!vector ||
		typeof vector.node !== 'string' ||
		typeof vector.generation !== 'string' ||
		!(vector.positions instanceof Map)
	)
		throw new ClientError(`${name} must be a log vector: { node, generation, positions: Map }`);
	for (const logName of vector.positions.keys())
		if (typeof logName !== 'string') throw new ClientError(`${name} must name each transaction log by a string`);
}

function sourceMismatch(vector: LogVector, here: PositionSource): LogPositionUnusableReason | undefined {
	if (vector.node !== here.node) return 'node';
	if (vector.generation !== here.generation) return 'generation';
}

/**
 * Whether `[sequence, 0, 0]` is a position this log could have been given: no file before `sequence` is retained,
 * and the log has that file or writes it next.
 */
function frontierHolds(stats: any, sequence: number): boolean {
	const { oldestSequenceNumber, currentSequenceNumber } = stats;
	return oldestSequenceNumber === 0 ? sequence === currentSequenceNumber : oldestSequenceNumber === sequence;
}

/** A saved position, or `[sequence, 0, 0]`: before the first transaction of that file (`committedHead`). */
function loadLogPosition(saved: unknown): LogPosition | undefined {
	const position = loadPosition(saved);
	if (position) return position;
	if (Array.isArray(saved) && saved.length === 3 && Number.isSafeInteger(saved[0]) && saved[0] > 0)
		if (saved[1] === 0 && saved[2] === 0) return { sequence: saved[0], offset: 0, timestamp: 0 };
}
