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

/** One log of a positional read: read after `start`, up to the place `bound` (never past it). */
export interface LogReadPlan {
	logName: string;
	log: TransactionLog;
	start: LogPosition;
	bound: { sequence: number; offset: number };
}

export const NOT_ROCKSDB = 'Transaction log positions require a RocksDB database';

export function positionSource(auditStore: any): PositionSource {
	return { node: getThisNodeName(), generation: getDatabaseGeneration(auditStore)?.id };
}

/** The committed head of every log of the database, as `getLogHeads()` returns it. */
export function logHeads(auditStore: any): LogVector {
	auditStore.loadLogs();
	const positions = new Map<string, SavedPosition>();
	for (const [logName, log] of auditStore.logByName as Map<string, TransactionLog>) {
		const head = auditStore.committedHead(log);
		// a log whose head cannot be found has no position a later read could start from
		if (!head) throw new ServerError(`The committed head of transaction log ${logName} could not be read`);
		positions.set(logName, savePosition(head));
	}
	const { node, generation } = positionSource(auditStore);
	return { node, generation, positions };
}

/**
 * Checks every position of a read before anything is read, and returns the logs to read: those `from` names that
 * have something between their two positions. Throws `LogPositionUnusableError` naming every log whose position
 * cannot be read from here; a read never falls back to one by key.
 */
export function planLogRead(auditStore: any, from: LogVector, through: LogVector): LogReadPlan[] {
	assertVector(from, 'from');
	assertVector(through, 'through');
	const here = positionSource(auditStore);
	auditStore.loadLogs();
	const reasons = new Map<string, LogPositionUnusableReason>();
	const plans: LogReadPlan[] = [];
	const boundTo = sourceMismatch(from, here) ?? sourceMismatch(through, here);
	for (const [logName, saved] of from.positions) {
		const start = loadPosition(saved);
		if (!start) {
			reasons.set(logName, 'malformed');
			continue;
		}
		if (boundTo) {
			reasons.set(logName, boundTo);
			continue;
		}
		const log: TransactionLog | undefined = auditStore.logByName.get(logName);
		if (!log) {
			reasons.set(logName, 'unknown-log');
			continue;
		}
		if (!through.positions.has(logName)) throw new ClientError(`through does not name transaction log ${logName}`);
		const last = loadPosition(through.positions.get(logName));
		if (!last) throw new ClientError(`through has a malformed position for transaction log ${logName}`);
		let startPlace: { sequence: number; offset: number } | undefined;
		if (start.sequence === 0) {
			// what was written before the oldest retained file is gone, and a read from the start would skip it
			if (auditStore.startPurged(log)) {
				reasons.set(logName, 'purged');
				continue;
			}
		} else {
			startPlace = auditStore.positionAfter(log, start);
			if (!startPlace) {
				reasons.set(logName, isPurged(log, start) ? 'purged' : 'not-found');
				continue;
			}
		}
		// nothing was committed to the log when `through` was read
		if (last.sequence === 0) continue;
		const bound = auditStore.positionAfter(log, last);
		if (!bound) {
			reasons.set(logName, isPurged(log, last) ? 'purged' : 'not-found');
			continue;
		}
		if (startPlace) {
			const order = comparePositions(startPlace as LogPosition, bound);
			if (order > 0) throw new ClientError(`from is past through for transaction log ${logName}`);
			if (order === 0) continue;
		}
		plans.push({ logName, log, start, bound });
	}
	if (reasons.size > 0) throw new LogPositionUnusableError(reasons);
	return plans;
}

/** `through` as a read returns it: only the logs `from` names. */
export function throughForRead(from: LogVector, through: LogVector): LogVector {
	const positions = new Map<string, SavedPosition>();
	for (const logName of from.positions.keys()) {
		const position = through.positions.get(logName);
		if (position) positions.set(logName, position);
	}
	return { node: through.node, generation: through.generation, positions };
}

function assertVector(vector: LogVector, name: string) {
	if (
		!vector ||
		typeof vector.node !== 'string' ||
		typeof vector.generation !== 'string' ||
		!(vector.positions instanceof Map)
	)
		throw new ClientError(`${name} must be a log vector: { node, generation, positions: Map }`);
}

function sourceMismatch(vector: LogVector, here: PositionSource): LogPositionUnusableReason | undefined {
	if (vector.node !== here.node) return 'node';
	if (vector.generation !== here.generation) return 'generation';
}

function isPurged(log: TransactionLog, position: LogPosition): boolean {
	return position.sequence < log.getStats().oldestSequenceNumber;
}
