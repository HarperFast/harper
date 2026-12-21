import { parentPort, threadId } from 'node:worker_threads';
import { onStartup } from '../../utility/lifecycle.ts';
import {
	getProcessExitDeadline,
	hasThreadExited,
	onMessageByType,
	whenWorkersStoppedForExit,
} from '../../server/threads/manageThreads.ts';
import { getDatabases, table, isReadOnlyMode } from '../databases.ts';
import type { Databases, Table, Tables } from '../databases.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { stat, opendir } from 'node:fs/promises';
const { getLogFilePath, forComponent } = harperLogger;
import { dirname, join } from 'node:path';
import { open } from 'node:fs/promises';
import { getNextMonotonicTime } from '../../utility/lmdb/commonUtility.ts';
import { cleanupExpiredAnalytics } from './cleanup.ts';
import { get as envGet, getHdbBasePath } from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS, MAX_SET_TIMEOUT_MS } from '../../utility/hdbTerms.ts';
import { server } from '../../server/Server.ts';
import * as fs from 'node:fs';
import { getAnalyticsHostnameTable, nodeIds, stableNodeId } from './hostnames.ts';
import { MAX_MEASURE_NAME, METRIC } from './metadata.ts';
import { acceptsFullTextTelemetryRow, setFullTextAnalyticsEnabled } from './fullTextTelemetryRuntime.ts';
import {
	readEventLoopDelay,
	resetEventLoopDelay,
	startEventLoopDelayMonitor,
	stopEventLoopDelayMonitor,
} from '../../server/eventLoopDelay.ts';
import { getTransactionQueueDepths, setCommitLatencyRecorder } from '../DatabaseTransaction.ts';
import { contextStorage } from '../transaction.ts';
import { RocksDatabase, type TransactionLogStats } from '@harperfast/rocksdb-js';
import { closeHistoryStore, historyTakesCycle, newestHistoryCycleTime, writeHistoryCycle } from './history.ts';
import type { Cycle, CycleTiming } from './historyStore.ts';
import { type FineTierConfig, fineTier } from './fineTier.ts';
import { historyConfigured } from './historyConfig.ts';
import { type Histogram, HistogramSum, PERCENTILES, PERCENTILE_FRACTIONS, binValues } from './historyHistogram.ts';

const log = forComponent('analytics').conditional;
const isBun = typeof globalThis.Bun !== 'undefined';

type ActionCallback = (action: Action) => void;
export type Value = number | boolean | ActionCallback;
interface Action {
	total?: number;
	values?: Float32Array;
	count?: number;
	callback?: ActionCallback;
	description?: {
		metric: string;
		path: string;
		method: string;
		type: string;
	};
}

let activeActions = new Map<string, Action>();
// activeActions by recordAction's arguments as given. A tuple enters only once activeActions already holds
// its action, so an action recorded once in a window is never indexed.
let actionIndex = new Map<string, Map<string | undefined, Map<string | undefined, Map<string | undefined, Action>>>>();
let analyticsEnabled = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) > -1;
let analyticsReadOnlyChecked = false;
let sendAnalyticsTimeout: NodeJS.Timeout;
let analyticsGeneration = 0;
let analyticsExiting = false;
let runningAnalyticsFlush: Promise<void> | undefined;
let exitAnalyticsFlush: Promise<void> | undefined;

onStartup(() => {
	analyticsEnabled = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) > -1;
	analyticsReadOnlyChecked = false;
	setFullTextAnalyticsEnabled(checkAnalyticsEnabled(false));
});

// Check read-only mode lazily to avoid circular dependency at module load time. The event loop
// sampler starts here rather than at load, so a read-only worker never runs it.
export function checkAnalyticsEnabled(startSampler = true): boolean {
	if (!startSampler) return analyticsEnabled && !isReadOnlyMode();
	if (!analyticsReadOnlyChecked) {
		analyticsReadOnlyChecked = true;
		if (isReadOnlyMode()) analyticsEnabled = false;
		else if (analyticsEnabled) startEventLoopDelayMonitor();
	}
	return analyticsEnabled;
}

/** Resets this thread's analytics window; other threads keep their own. */
export function setAnalyticsEnabled(enabled: boolean) {
	analyticsEnabled = enabled;
	setFullTextAnalyticsEnabled(enabled);
	if (enabled) startEventLoopDelayMonitor();
	else stopEventLoopDelayMonitor();
	clearTimeout(sendAnalyticsTimeout); // reset this
	sendAnalyticsTimeout = null;
	// The cancelled window must not stretch the next one's period, skip its histogram reset, or leak its samples.
	analyticsStart = 0;
	lastFlushAt = 0;
	activeActions = new Map();
	actionIndex = new Map();
	getTransactionQueueDepths(); // restarts the queue high-water marks with the window
	analyticsGeneration++;
}

function recordExistingAction(value: Value, action: Action) {
	if (typeof value === 'number') {
		let values: any = action.values;
		const index = values.index++;
		if (index >= values.length) {
			const oldValues = values;
			action.values = values = new Float32Array(index * 2);
			values.set(oldValues);
			values.index = index + 1;
		}
		values[index] = value;
		action.total += value;
	} else if (typeof value === 'boolean') {
		if (value) action.total++;
		action.count++;
	} else if (typeof value === 'function') {
		// nothing to do except wait for the callback
		action.count++;
	} else throw new TypeError('Invalid metric value type ' + typeof value);
}

function recordNewAction(key: string, value: Value, metric?: string, path?: string, method?: string, type?: string) {
	const action: Action = {};
	if (typeof value === 'number') {
		action.total = value;
		action.values = new Float32Array(4);
		(action.values as any).index = 1;
		action.values[0] = value;
		action.total = value;
	} else if (typeof value === 'boolean') {
		action.total = value ? 1 : 0;
		action.count = 1;
	} else if (typeof value === 'function') {
		action.count = 1;
		action.callback = value;
	} else {
		throw new TypeError('Invalid metric value type ' + typeof value);
	}
	action.description = {
		metric,
		path,
		method,
		type,
	};
	activeActions.set(key, action);
}

/**
 * Record an action for analytics (like an HTTP request, replication, MQTT message)
 * @param value
 * @param metric
 * @param path
 * @param method
 * @param type
 */
export function recordAction(value: Value, metric: string, path?: string, method?: string, type?: string) {
	if (!checkAnalyticsEnabled() || analyticsExiting) return;
	const actionsByPath = actionIndex.get(metric)?.get(method)?.get(type);
	const action = actionsByPath?.get(path);
	if (action !== undefined) {
		recordExistingAction(value, action);
		armFlush();
	} else {
		const existing = recordKeyedAction(actionKey(metric, path, method, type), value, metric, path, method, type);
		if (existing !== undefined && isPrimitive(path) && isPrimitive(method) && isPrimitive(type))
			(actionsByPath ?? indexedActionsByPath(metric, method, type)).set(path, existing);
	}
}

// Keyed by identity, a fresh object per call (a request body's operation) would add an entry per call
function isPrimitive(value: unknown): boolean {
	return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

export function isActionIndexedForTests(metric: string, path?: string, method?: string, type?: string): boolean {
	return actionIndex.get(metric)?.get(method)?.get(type)?.has(path) ?? false;
}

function indexedActionsByPath(metric: string, method?: string, type?: string): Map<string | undefined, Action> {
	let byMethod = actionIndex.get(metric);
	if (byMethod === undefined) actionIndex.set(metric, (byMethod = new Map()));
	let byType = byMethod.get(method);
	if (byType === undefined) byMethod.set(method, (byType = new Map()));
	let byPath = byType.get(type);
	if (byPath === undefined) byType.set(type, (byPath = new Map()));
	return byPath;
}

/** recordAction with the key built once, for a hot path that would otherwise concatenate and hash it per call */
export function actionRecorder(metric: string, path?: string, method?: string, type?: string): (value: Value) => void {
	const key = actionKey(metric, path, method, type);
	return (value) => {
		if (checkAnalyticsEnabled() && !analyticsExiting) recordKeyedAction(key, value, metric, path, method, type);
	};
}

function actionKey(metric: string, path?: string, method?: string, type?: string): string {
	let key = metric + (path ? '-' + path : '');
	if (method !== undefined) key += '-' + method;
	if (type !== undefined) key += '-' + type;
	return key;
}

/** The action the window already held for the key; undefined when this call started it */
function recordKeyedAction(
	key: string,
	value: Value,
	metric: string,
	path?: string,
	method?: string,
	type?: string
): Action | undefined {
	const action = activeActions.get(key);
	if (action) {
		recordExistingAction(value, action);
	} else {
		recordNewAction(key, value, metric, path, method, type);
	}
	armFlush();
	return action;
}

function armFlush() {
	if (!sendAnalyticsTimeout) contextStorage.exit(sendAnalytics);
}

// Let the storage layer emit write-commit latency without statically depending on this module.
setCommitLatencyRecorder((durationMs) => recordAction(durationMs, METRIC.TRANSACTION_COMMIT_TIME));

export function recordActionBinary(value, metric, path?, method?, type?) {
	recordAction(Boolean(value), metric, path, method, type);
}

let analyticsStart = 0;
let lastFlushAt = 0;
export const analyticsDelay = 1000;
const ANALYTICS_REPORT_TYPE = 'analytics-report';
const analyticsListeners = [];
const analyticsAggregateListeners = [];
// Replaced, never changed in place: a listener may stop itself while a report is being handed on.
let analyticsReportListeners: ReportListener[] = [];

export function addAnalyticsListener(callback) {
	analyticsListeners.push(callback);
	return () => {
		const index = analyticsListeners.indexOf(callback);
		if (index >= 0) analyticsListeners.splice(index, 1);
	};
}

export function requestAnalyticsFlush(): void {
	if (!analyticsExiting && checkAnalyticsEnabled() && !sendAnalyticsTimeout) contextStorage.exit(sendAnalytics);
}

/** Deliver the last window after resource owners close, without starting new periodic work. */
export function flushAnalyticsForExit(): Promise<void> {
	if (exitAnalyticsFlush) return exitAnalyticsFlush;
	analyticsExiting = true;
	clearTimeout(sendAnalyticsTimeout);
	sendAnalyticsTimeout = null;
	return (exitAnalyticsFlush = contextStorage.exit(async () => {
		await runningAnalyticsFlush?.catch(() => {});
		if (checkAnalyticsEnabled(false)) await flushAnalytics(true);
		else for (const listener of [...analyticsListeners]) listener([], true);
		if (!parentPort && fineTier().exitDrain) await drainWaitingForExit();
		if (!parentPort) await closeHistoryStore(runningAggregation);
	}));
}

/**
 * Periodically send analytics data back to the main thread for storage. Callers arm it through
 * contextStorage.exit(): the first sample of a period comes from some request, but the flush and the
 * scheduled tasks it starts are process-wide work, which under that request's context would write as
 * its user and, once its client disconnected, have every write rejected by its aborted signal.
 */
function sendAnalytics() {
	if (!analyticsStart) {
		analyticsStart = performance.now();
		// After an idle gap or at boot, the report's delay covers its own window, not the gap. Right
		// after a flush, which already reset the histogram, another reset would only add a blind spot.
		if (!lastFlushAt || analyticsStart - lastFlushAt > analyticsDelay) resetEventLoopDelay();
	}
	sendAnalyticsTimeout = setTimeout(() => {
		// One more timer turn: a stall that ran past the deadline is recorded by the event loop
		// sampler's overdue firing, which libuv runs before a timer armed now, and the read below
		// would otherwise reset that sample away.
		sendAnalyticsTimeout = setTimeout(flushPeriodicAnalytics, 0).unref();
	}, analyticsDelay).unref();
}

function flushPeriodicAnalytics(): void {
	void flushAnalytics().catch((error) => log.error?.('Analytics flush failed', error));
}

function flushAnalytics(final = false): Promise<void> {
	const run = () => collectAnalytics(final);
	const result = runningAnalyticsFlush ? runningAnalyticsFlush.then(run, run) : run();
	runningAnalyticsFlush = result;
	const settled = () => {
		if (runningAnalyticsFlush === result) runningAnalyticsFlush = undefined;
	};
	void result.then(settled, settled);
	return result;
}

async function collectAnalytics(final: boolean) {
	sendAnalyticsTimeout = null;
	const generation = analyticsGeneration;
	// Rotate before the first yield below: a sample recorded mid-flush would otherwise be added to
	// an entry already reported, and dropped with it.
	const reportingActions = activeActions;
	activeActions = new Map();
	actionIndex = new Map();
	const period = analyticsStart ? performance.now() - analyticsStart : 0;
	analyticsStart = 0;
	// Read before the first yield too, so the event loop's samples from the rest of the flush belong
	// to the next report.
	const eventLoopDelay = readEventLoopDelay();
	lastFlushAt = performance.now();
	const metrics: Metric[] = [];
	const report = {
		time: Date.now(),
		period,
		threadId,
		metrics,
	};
	for (const [_name, action] of reportingActions) {
		if (action.values) {
			const values = action.values.subarray(0, (action.values as any).index);
			const count = values.length;
			const entry: Metric = Object.assign(action.description, { mean: action.total / count, count });
			const histogram = binValues(values, action.total);
			if (histogram) entry.histogram = histogram;
			metrics.push(entry);
		} else if (action.callback) {
			metrics.push(Object.assign(action.description, action.callback(action)));
		} else {
			metrics.push(
				Object.assign(action.description, {
					total: action.total,
					count: action.count,
				})
			);
		}
		await rest(); // a series with many values takes a while to bin, so one series an event turn
		if (generation !== analyticsGeneration) return;
	}
	const memoryUsage = process.memoryUsage();
	metrics.push({
		metric: 'memory',
		threadId,
		byThread: true,
		...memoryUsage,
	});
	if (eventLoopDelay) {
		metrics.push({
			metric: METRIC.EVENT_LOOP_DELAY,
			threadId,
			perThread: true,
			...eventLoopDelay,
		});
	}
	// Transaction queue depth gauges. `depth` is the instantaneous depth at emit time; `maxDepth` is
	// the high-water mark over this sampling window (the queue can fill and drain within a single
	// period, so the instantaneous sample alone would miss short spikes). Reported per-thread and
	// summed across threads by the aggregator, mirroring the `memory` gauge above.
	const queueDepths = getTransactionQueueDepths();
	metrics.push({
		metric: METRIC.WRITE_TRANSACTION_QUEUE_DEPTH,
		threadId,
		byThread: true,
		depth: queueDepths.writeDepth,
		maxDepth: queueDepths.writeMaxDepth,
	});
	metrics.push({
		metric: METRIC.READ_TRANSACTION_QUEUE_DEPTH,
		threadId,
		byThread: true,
		depth: queueDepths.readDepth,
		maxDepth: queueDepths.readMaxDepth,
	});
	for (const listener of [...analyticsListeners]) {
		if (generation !== analyticsGeneration) return;
		listener(metrics, final);
	}
	if (generation !== analyticsGeneration) return;
	if (parentPort)
		parentPort.postMessage({
			type: ANALYTICS_REPORT_TYPE,
			report,
		});
	else recordAnalytics({ report });
}

export async function recordHostname() {
	// Skip writes in read-only mode
	if (isReadOnlyMode()) return;
	const hostname = server.hostname;
	log.trace?.('recordHostname server.hostname:', hostname);
	const nodeId = stableNodeId(hostname);
	log.trace?.('recordHostname nodeId:', nodeId);
	const hostnamesTable = getAnalyticsHostnameTable();
	const hostnameRecord = {
		id: nodeId,
		hostname,
	};
	log.trace?.(`recordHostname storing hostname: ${JSON.stringify(hostnameRecord)}`);
	await (hostnamesTable as any).put(hostnameRecord.id, hostnameRecord);
}

export interface Metric {
	[key: string]: any;
}

function getHostNodeId(hostname: string) {
	let nodeId = nodeIds.get(hostname);
	if (nodeId) {
		log.trace?.('storeMetric cached nodeId:', nodeId);
		return nodeId;
	}
	nodeId = stableNodeId(hostname);
	log.trace?.('storeMetric new nodeId:', nodeId);
	nodeIds.set(hostname, nodeId);
	return nodeId;
}

function storeMetric(table: Table, metric: Metric, histogram?: Histogram) {
	// Skip writes in read-only mode
	if (isReadOnlyMode()) return;
	// A cycle that collects for history stores nothing in the table, whether or not the store then takes its entry:
	// reads never look in the table from the store's first entry on.
	if (historyCycle) {
		historyCycle.min ??= getNextMonotonicTime();
		historyCycle.rows.push({ row: { ...metric }, histogram });
		return;
	}
	const nodeId = getHostNodeId(server.hostname);
	const metricValue = {
		id: [getNextMonotonicTime(), nodeId],
		...metric,
	};
	log.trace?.(`storing metric ${JSON.stringify(metricValue)}`);
	try {
		Promise.resolve(table.put(metricValue.id, metricValue)).catch(logMetricWriteError);
	} catch (error) {
		logMetricWriteError(error);
	}
}

function logMetricWriteError(error) {
	log[error?.statusCode === 503 ? 'debug' : 'warn']?.('Unable to save analytics metric', error);
}

interface ResourceUsage extends Partial<NodeJS.ResourceUsage> {
	time?: number;
	period?: number;
	cpuUtilization?: number;
	userCPUTime?: number;
	systemCPUTime?: number;
}

/** calculateCPUUtilization takes a ResourceUsage with at least userCPUTime &
 *  systemCPUTime set with millisecond values and a time period in milliseconds
 *  and returns the percentage of that time the CPU was being utilized as a
 *  decimal value between 0 and 1. So for example, 50% utilization will be
 *  returned as 0.5.
 */
export function calculateCPUUtilization(resourceUsage: ResourceUsage, period: number): number {
	const cpuTime = resourceUsage.userCPUTime + resourceUsage.systemCPUTime;
	log.trace?.(`calculateCPUUtilization cpuTime: ${cpuTime} period: ${period}`);
	return Math.round((cpuTime / period) * 100) / 100;
}

/** diffResourceUsage takes a ResourceUsage representing the last time we stored them and a new
 *  process.resourceUsage() return value and normalizes and diffs the two values to return the
 *  new values for this time period.
 */
export function diffResourceUsage(lastResourceUsage: ResourceUsage, resourceUsage: ResourceUsage): ResourceUsage {
	return {
		userCPUTime: resourceUsage.userCPUTime - (lastResourceUsage?.userCPUTime ?? 0),
		systemCPUTime: resourceUsage.systemCPUTime - (lastResourceUsage?.systemCPUTime ?? 0),
		minorPageFault: resourceUsage.minorPageFault - (lastResourceUsage?.minorPageFault ?? 0),
		majorPageFault: resourceUsage.majorPageFault - (lastResourceUsage?.majorPageFault ?? 0),
		fsRead: resourceUsage.fsRead - (lastResourceUsage?.fsRead ?? 0),
		fsWrite: resourceUsage.fsWrite - (lastResourceUsage?.fsWrite ?? 0),
		voluntaryContextSwitches:
			resourceUsage.voluntaryContextSwitches - (lastResourceUsage?.voluntaryContextSwitches ?? 0),
		involuntaryContextSwitches:
			resourceUsage.involuntaryContextSwitches - (lastResourceUsage?.involuntaryContextSwitches ?? 0),
	};
}

/** storeTableSizeMetrics returns the cumulative size of the tables
 */
function storeTableSizeMetrics(analyticsTable: Table, dbName: string, tables: Tables): number {
	let dbUsedSize = 0;
	for (const [tableName, table] of Object.entries(tables)) {
		const fullTableName = `${dbName}.${tableName}`;
		const tableSize = table.getSize();
		const metric = {
			metric: METRIC.TABLE_SIZE,
			database: dbName,
			table: tableName,
			size: tableSize,
		};
		log.trace?.(`table ${fullTableName} size metric: ${JSON.stringify(metric)}`);
		storeMetric(analyticsTable, metric);
		dbUsedSize += tableSize;
	}
	return dbUsedSize;
}

export function storeDBSizeMetrics(analyticsTable: Table, databases: Databases) {
	for (const [db, tables] of Object.entries(databases)) {
		try {
			const [firstTable] = Object.values(tables);
			const dbAuditSize = firstTable?.getAuditSize();
			if (dbAuditSize == null) {
				continue;
			}
			let metric;
			if (firstTable.primaryStore instanceof RocksDatabase) {
				const dbPath = firstTable.primaryStore.path;
				let dbSize = 0;
				for (const filename of fs.readdirSync(dbPath)) {
					if (filename.endsWith('.sst')) {
						dbSize += fs.statSync(join(dbPath, filename)).size;
					}
				}
				metric = {
					metric: METRIC.DATABASE_SIZE,
					database: db,
					size: dbSize,
					transactionLog: dbAuditSize,
				};
				storeMetric(analyticsTable, metric);
			} else {
				const dbTotalSize = fs.statSync(firstTable.primaryStore.path).size;
				const dbUsedSize = storeTableSizeMetrics(analyticsTable, db, tables);
				const dbFree = dbTotalSize - dbUsedSize;
				metric = {
					metric: METRIC.DATABASE_SIZE,
					database: db,
					size: dbTotalSize,
					used: dbUsedSize,
					free: dbFree,
					audit: dbAuditSize,
				};
				storeMetric(analyticsTable, metric);
			}
		} catch (error) {
			// a table or db was deleted, could get an error here
			log.warn?.(`Error getting DB size metrics`, error);
		}
	}
}

export async function storeVolumeMetrics(analyticsTable: Table, databases: Databases) {
	await Promise.all(
		Object.entries(databases).map(async ([db, tables]) => {
			try {
				const [firstTable] = Object.values(tables);
				const storageStats = await firstTable?.getStorageStats();
				if (!storageStats) {
					return;
				}
				const metric = {
					metric: METRIC.STORAGE_VOLUME,
					database: db,
					...storageStats,
				};
				storeMetric(analyticsTable, metric);
				log.trace?.(`db ${db} storage volume metrics: ${JSON.stringify(metric)}`);
			} catch (error) {
				// a table or db was deleted, could get an error here
				log.warn?.(`Error getting DB volume metrics`, error);
			}
		})
	);
}

// RocksDB stat names are kebab-case with a "rocksdb." prefix (e.g. "rocksdb.block.cache.hit");
// camelCase them to match the field shape used throughout systemInformation.
export function toRocksDBCamelCase(key: string): string {
	return key.replace(/^rocksdb\./, '').replace(/[-.]([a-z])/g, (_, c: string) => c.toUpperCase());
}

// Every column family on the same physical RocksDB shares one Statistics object, so all ticker
// counters returned by getStats() — including memtableHit/memtableMiss — are DB-wide, not per-CF.
// Listing them as DB-level avoids emitting the same delta on every table row.
const ROCKSDB_DB_COUNTERS = [
	'bytesRead',
	'bytesWritten',
	'numberKeysRead',
	'numberKeysWritten',
	'blockCacheHit',
	'blockCacheMiss',
	'blockCacheDataHit',
	'blockCacheDataMiss',
	'blockCacheIndexHit',
	'blockCacheIndexMiss',
	'blockCacheFilterHit',
	'blockCacheFilterMiss',
	'stallMicros',
	'memtableHit',
	'memtableMiss',
	// Transaction log counters, summed across all of a database's logs by getStats(). The summed
	// roll-up rides on the db-level rocksdb-stats row; per-log detail lives on rocksdb-txnlog-stats.
	'txnlogBytesWritten',
	'txnlogTransactionsWritten',
] as const;
// Gauges are scalar values that are not cumulative. They go up and down over time.
const ROCKSDB_DB_GAUGES = [
	'blockCacheUsage',
	'blockCacheCapacity',
	'numRunningFlushes',
	// Transaction log gauges, summed across all of a database's logs by getStats().
	'txnlogLogCount',
	'txnlogFileCount',
	'txnlogTotalSizeBytes',
	'txnlogMappedBytes',
	'txnlogOverlayBytes',
	'txnlogActiveMaps',
	'txnlogPendingTransactions',
	'txnlogUncommittedTransactions',
	'txnlogReplayGapBytes',
] as const;
const ROCKSDB_TABLE_GAUGES = ['numRunningCompactions', 'compactionPending'] as const;

// Per-transaction-log stats (rocksdb-txnlog-stats metric), flattened from log.getStats(), one
// row per log. Sequence numbers, positions, and static config are intentionally dropped as noise
// (see normalizeTxnLogStats).
const ROCKSDB_TXNLOG_GAUGES = [
	'fileCount',
	'totalSizeBytes',
	'currentFileSize',
	'pendingTransactions',
	'uncommittedTransactions',
	'replayGapBytes',
	'memoryMappedBytes',
	'memoryOverlayBytes',
	'memoryActiveMaps',
	'purgeOldestFileAgeMs',
	'purgePurgeableFiles',
	'purgeRetainedUnflushedFiles',
] as const;
// Per-transaction-log lifetime counters (diffed to per-period rates).
const ROCKSDB_TXNLOG_COUNTERS = [
	'totalsTransactionsWritten',
	'totalsEntriesWritten',
	'totalsBytesWritten',
	'totalsRotations',
	'totalsWriteFailures',
] as const;

const lastRocksDBDbStats = new Map<string, Record<string, number>>();
// Per-log counter baselines, nested db name -> log name -> last normalized stats, so a database's
// log baselines can be pruned together when the database is dropped.
const lastRocksDBLogStats = new Map<string, Map<string, Record<string, number>>>();
let lastRocksDBStatsTime = 0;

export function diffRocksDBCounter(curr: number, last: number | undefined): number {
	// A negative delta means RocksDB itself reset the counter mid-process (e.g. an internal
	// statistics reset). Process restarts are handled separately because the module-level
	// last-stats maps are reinitialized, which takes the no-prior-reading path below.
	if (last === undefined || curr < last) return curr;
	return curr - last;
}

/**
 * Filter a raw RocksDB stats record to numeric scalar entries, camelCasing the keys.
 * Histogram entries (objects) are dropped — they don't fit the flat analytics row model.
 * @param raw - The raw RocksDB stats record to normalize.
 * @returns The normalized RocksDB stats record.
 */
export function normalizeRocksDBStats(raw: Record<string, unknown>): Record<string, number> {
	const out: Record<string, number> = {};
	if (!raw) return out;
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === 'number') out[toRocksDBCamelCase(key)] = value;
	}
	return out;
}

/**
 * Flattens a per-log TransactionLogStats snapshot to the flat numeric record used by analytics,
 * selecting only the performance- and resource-relevant fields. Sequence numbers, log positions,
 * the path, and static config are intentionally dropped — they carry no analytic signal as a
 * periodic time series (replayGapBytes already captures the meaningful flushed-vs-written gap).
 * @param raw - The raw per-log stats from log.getStats().
 * @returns The normalized per-log stats record.
 */
export function normalizeTxnLogStats(raw: TransactionLogStats): Record<string, number> {
	const out: Record<string, number> = {};
	if (!raw) return out;
	const setNumber = (key: string, value: unknown) => {
		if (typeof value === 'number') out[key] = value;
	};
	setNumber('fileCount', raw.fileCount);
	setNumber('totalSizeBytes', raw.totalSizeBytes);
	setNumber('currentFileSize', raw.currentFileSize);
	setNumber('pendingTransactions', raw.pendingTransactions);
	setNumber('uncommittedTransactions', raw.uncommittedTransactions);
	setNumber('replayGapBytes', raw.replayGapBytes);
	const { memory, purge, totals } = raw;
	if (memory) {
		setNumber('memoryMappedBytes', memory.mappedBytes);
		setNumber('memoryOverlayBytes', memory.overlayBytes);
		setNumber('memoryActiveMaps', memory.activeMaps);
	}
	if (purge) {
		setNumber('purgeOldestFileAgeMs', purge.oldestFileAgeMs);
		setNumber('purgePurgeableFiles', purge.purgeableFiles);
		setNumber('purgeRetainedUnflushedFiles', purge.retainedUnflushedFiles);
	}
	if (totals) {
		setNumber('totalsTransactionsWritten', totals.transactionsWritten);
		setNumber('totalsEntriesWritten', totals.entriesWritten);
		setNumber('totalsBytesWritten', totals.bytesWritten);
		setNumber('totalsRotations', totals.rotations);
		setNumber('totalsWriteFailures', totals.writeFailures);
	}
	return out;
}

/**
 * Gathers metrics for a RocksDB database.
 * @param dbName - The name of the database.
 * @param stats - The stats to build the metric from.
 * @param lastStats - The last stats to diff the stats from.
 * @param now - The current time.
 * @param period - The period to store the metrics for.
 */
export function buildRocksDBDbMetric(
	dbName: string,
	stats: Record<string, number>,
	lastStats: Record<string, number> | undefined,
	now: number,
	period: number | undefined
): Record<string, unknown> {
	const metric: Record<string, unknown> = {
		metric: METRIC.ROCKSDB_STATS,
		database: dbName,
		time: now,
	};
	if (period !== undefined) metric.period = period;
	for (const field of ROCKSDB_DB_COUNTERS) {
		metric[field] = diffRocksDBCounter(stats[field] ?? 0, lastStats?.[field]);
	}
	for (const field of ROCKSDB_DB_GAUGES) {
		metric[field] = stats[field] ?? 0;
	}
	return metric;
}

/**
 * Gathers metrics for a RocksDB table. Only gauges are reported per-table; ticker counters
 * are DB-wide (see ROCKSDB_DB_COUNTERS comment) and live on the DB-level metric.
 * @param dbName - The name of the database.
 * @param tableName - The name of the table.
 * @param stats - The stats to build the metric from.
 * @param now - The current time.
 * @param period - The period to store the metrics for.
 */
export function buildRocksDBTableMetric(
	dbName: string,
	tableName: string,
	stats: Record<string, number>,
	now: number,
	period: number | undefined
): Record<string, unknown> {
	const metric: Record<string, unknown> = {
		metric: METRIC.ROCKSDB_STATS,
		database: dbName,
		table: tableName,
		time: now,
	};
	if (period !== undefined) metric.period = period;
	for (const field of ROCKSDB_TABLE_GAUGES) {
		metric[field] = stats[field] ?? 0;
	}
	return metric;
}

/**
 * Gathers metrics for a single RocksDB transaction log (rocksdb-txnlog-stats). Counters are
 * diffed against the prior sample (like the DB-level counters); gauges pass through absolute.
 * Carries a `log` dimension alongside `database`.
 * @param dbName - The name of the database the log is attached to.
 * @param logName - The name of the transaction log.
 * @param stats - The normalized per-log stats.
 * @param lastStats - The previous sample's normalized stats, for diffing counters.
 * @param now - The current time.
 * @param period - The period to store the metrics for.
 */
export function buildRocksDBTxnLogMetric(
	dbName: string,
	logName: string,
	stats: Record<string, number>,
	lastStats: Record<string, number> | undefined,
	now: number,
	period: number | undefined
): Record<string, unknown> {
	const metric: Record<string, unknown> = {
		metric: METRIC.ROCKSDB_TXNLOG_STATS,
		database: dbName,
		log: logName,
		time: now,
	};
	if (period !== undefined) metric.period = period;
	for (const field of ROCKSDB_TXNLOG_COUNTERS) {
		metric[field] = diffRocksDBCounter(stats[field] ?? 0, lastStats?.[field]);
	}
	for (const field of ROCKSDB_TXNLOG_GAUGES) {
		metric[field] = stats[field] ?? 0;
	}
	return metric;
}

/**
 * Stores the RocksDB stats metrics for the given databases.
 * @param analyticsTable - The analytics table to store the metrics in.
 * @param databases - The databases to store the metrics for.
 * @param now - The current time.
 * @param period - The period to store the metrics for.
 */
export function storeRocksDBStatsMetrics(
	analyticsTable: Table,
	databases: Databases,
	now: number,
	period: number | undefined
) {
	for (const [db, tables] of Object.entries(databases)) {
		if (!tables) continue; // no tables or not loaded/initialized yet
		const tableEntries = Object.entries(tables);
		const [, firstTable] = tableEntries[0] ?? [];
		// Tables in a database share one root store; check the first to skip non-RocksDB databases.
		const rootStore = firstTable?.primaryStore;
		if (!(rootStore instanceof RocksDatabase)) continue;

		let firstNormalizedStats: Record<string, number> | undefined;
		for (const [tableName, tbl] of tableEntries) {
			try {
				const tableStats = normalizeRocksDBStats(tbl.primaryStore.getStats());
				if (!firstNormalizedStats) firstNormalizedStats = tableStats;
				const tableMetric = buildRocksDBTableMetric(db, tableName, tableStats, now, period);
				storeMetric(analyticsTable, tableMetric);
			} catch (error) {
				// A table may be removed mid-collection — keep iterating siblings.
				log.warn?.(`Error getting RocksDB stats for table ${db}.${tableName}`, error);
			}
		}

		if (firstNormalizedStats) {
			// Any table's getStats() returns the same DB-wide counters; reuse the first one's.
			const lastDbStats = lastRocksDBDbStats.get(db);
			// Skip the first sample for a db — counters are cumulative since process start,
			// so reporting them as a delta would produce a misleading spike.
			if (lastDbStats !== undefined) {
				const dbMetric = buildRocksDBDbMetric(db, firstNormalizedStats, lastDbStats, now, period);
				storeMetric(analyticsTable, dbMetric);
				log.trace?.(`db ${db} rocksdb stats metric: ${JSON.stringify(dbMetric)}`);
			}
			lastRocksDBDbStats.set(db, firstNormalizedStats);
		}

		// Per-transaction-log stats. Logs are attached at the database (root store) level, so we
		// enumerate them once per database rather than per table.
		let logNames: string[];
		try {
			logNames = rootStore.listLogs();
		} catch (error) {
			// The store may have been closed/dropped mid-cycle (e.g. "Database not open"); skip this
			// database's logs rather than letting the throw abort the whole analytics cycle.
			log.warn?.(`Error listing RocksDB logs for ${db}`, error);
			continue;
		}
		let logStatsByName = lastRocksDBLogStats.get(db);
		const seenLogs = new Set<string>();
		for (const logName of logNames) {
			seenLogs.add(logName);
			try {
				const logStats = normalizeTxnLogStats(rootStore.useLog(logName).getStats());
				const lastLogStats = logStatsByName?.get(logName);
				// Skip the first sample for a log — its counters are cumulative since the log was
				// created, so a delta-from-zero would produce a misleading spike (mirrors the
				// DB-level skip above).
				if (lastLogStats !== undefined) {
					const logMetric = buildRocksDBTxnLogMetric(db, logName, logStats, lastLogStats, now, period);
					storeMetric(analyticsTable, logMetric);
					log.trace?.(`db ${db} log ${logName} rocksdb txnlog metric: ${JSON.stringify(logMetric)}`);
				}
				if (!logStatsByName) {
					logStatsByName = new Map();
					lastRocksDBLogStats.set(db, logStatsByName);
				}
				logStatsByName.set(logName, logStats);
			} catch (error) {
				// A log may be removed mid-collection — keep iterating siblings.
				log.warn?.(`Error getting RocksDB stats for log ${db}.${logName}`, error);
			}
		}
		// Drop cached baselines for logs that no longer exist on this database.
		if (logStatsByName) {
			for (const cachedLog of logStatsByName.keys()) {
				if (!seenLogs.has(cachedLog)) logStatsByName.delete(cachedLog);
			}
		}
	}
}

/**
 * Drop cached counter readings for databases that no longer exist, to bound memory
 * growth across drop/recreate cycles and prevent stale baselines from producing wrong diffs.
 * @param databases - The databases to prune the stats cache for.
 */
function pruneRocksDBStatsCache(databases: Databases) {
	const activeDbs = new Set<string>(Object.keys(databases));
	for (const key of lastRocksDBDbStats.keys()) {
		if (!activeDbs.has(key)) lastRocksDBDbStats.delete(key);
	}
	for (const key of lastRocksDBLogStats.keys()) {
		if (!activeDbs.has(key)) lastRocksDBLogStats.delete(key);
	}
}

/**
 * Returns a Databases view that includes the `system` database as an enumerable property.
 * getDatabases() marks `system` non-enumerable so general consumers skip it; analytics
 * needs to iterate over it like any other database.
 */
function getDatabasesIncludingSystem(): Databases {
	const databases = getDatabases();
	if (!databases.system) return databases;
	const all: Databases = Object.create(null);
	Object.assign(all, databases);
	all.system = databases.system;
	return all;
}

/**
 * Total size of everything under `dirPath`, measured with the smallest footprint we can manage rather
 * than the fewest wall-clock seconds: this runs about every ten minutes (`analytics.aggregatePeriod`
 * 60s x `analytics.storageInterval` 10), so it can afford to be slow, and it shares the libuv thread
 * pool with everything else on this thread.
 *
 * Peak live set is O(directories): each directory streams through `opendir` instead of materializing a
 * dirent array, files are stat'd one at a time, and only the directory stack and a running total are
 * retained. The previous implementation fanned out over every entry in the tree with an unbounded
 * `Promise.all`, holding a path string, a dirent and a pending stat per file simultaneously — which
 * grew the main thread's heap until V8 aborted on a root with a large blob store (harper#2240).
 *
 * A per-file stat failure must not zero the tree: the previous `Promise.all` rejected on one bad stat
 * and the outer catch returned 0 for everything under `dirPath`, so a file removed mid-walk erased the
 * whole measurement.
 *
 * `statFile` is a test seam; production always uses `stat`.
 */
export async function getDirectorySizeAsync(
	dirPath: string,
	options?: { statFile?: (path: string) => Promise<{ size: number }> }
): Promise<number> {
	const statFile = options?.statFile ?? stat;
	const directories: string[] = [dirPath];
	let total = 0;
	let statFailures = 0;
	while (directories.length > 0) {
		const directory = directories.pop() as string;
		let handle;
		try {
			handle = await opendir(directory);
		} catch {
			continue; // may not exist or be inaccessible — contributes 0, as before
		}
		try {
			for await (const entry of handle) {
				const fullPath = join(directory, entry.name);
				if (entry.isDirectory()) {
					directories.push(fullPath);
					continue;
				}
				if (!entry.isFile()) continue;
				try {
					total += (await statFile(fullPath)).size;
				} catch {
					statFailures++;
				}
			}
		} catch {
			// Iteration failed partway (permissions, removal mid-walk). `for await` does not run the
			// iterator's return() when next() rejects, so close explicitly rather than relying on Dir
			// internals; a double close throws ERR_DIR_CLOSED, hence the swallow.
			await handle.close().catch(() => {});
		}
	}
	if (statFailures > 0) {
		log.debug?.(`Storage metric: ${statFailures} file(s) could not be stat'd; reported size is an under-count`);
	}
	return total;
}

const DEFAULT_STORAGE_INTERVAL = 10;
let nodeStorageInterval = DEFAULT_STORAGE_INTERVAL;
let nodeStorageCycleCount = 0;
let nodeStorageWalkInFlight = false;

async function storeNodeStorageMetric(analyticsTable: Table) {
	if (nodeStorageInterval <= 0 || ++nodeStorageCycleCount % nodeStorageInterval !== 1) return;
	// A walk of a large root can outlast the cadence; overlapping walks would multiply the peak. Logged
	// so a gap in the series reads as "measurement is not keeping up" rather than "storage stopped".
	if (nodeStorageWalkInFlight) {
		log.debug?.('Skipping node storage metric: the previous walk is still running');
		return;
	}
	nodeStorageWalkInFlight = true;
	try {
		const size = await getDirectorySizeAsync(getHdbBasePath());
		storeMetric(analyticsTable, {
			metric: METRIC.NODE_STORAGE,
			size,
		});
	} catch (error) {
		log.warn?.('Error getting node storage metric', error);
	} finally {
		nodeStorageWalkInFlight = false;
	}
}

// Upper bound on the cold-start reverse scan that seeds `lastAggregationTime`. A healthy node's
// newest record matches at depth 1; this cap only engages in the pathological no-matching-record
// case, keeping the one-time main-thread decode cost bounded instead of O(table size). See #1538.
const MAX_LAST_AGGREGATION_SCAN = 1000;
// Time of this node's last completed aggregation, tracked in O(1) across cycles within a process.
let lastAggregationTime: number | undefined;
// A cycle took a period that later reports had already closed, so the next one skips the cadence
// guard and takes the period after it.
let aggregationBehind = false;

/**
 * Find the time of the local node's most recent aggregation record by scanning back from the
 * newest entry. The scan is BOUNDED to `maxScan` records: if no composite-id record for this node
 * sits near the top — e.g. legacy scalar ids carried across an upgrade, or a node that has never
 * completed an aggregation — an unbounded reverse scan would decode the entire table with msgpackr
 * on the main thread, starving TLS handshakes and other main-thread work. Returns `undefined` when
 * no match is found within the bound, so the caller aggregates now rather than scanning to EOF.
 * Exported for testing. See #1538.
 */
export function findLastAggregationTime(
	primaryStore: { getRange(options: object): Iterable<{ value?: any }> },
	localNodeId: number,
	maxScan: number = MAX_LAST_AGGREGATION_SCAN
): number | undefined {
	let scanned = 0;
	for (const entry of primaryStore.getRange({ start: Infinity, end: false, reverse: true })) {
		if (entry.value?.time && Array.isArray(entry.value.id) && entry.value.id[1] === localNodeId)
			return entry.value.time;
		if (++scanned >= maxScan) break;
	}
	return undefined;
}

let aggregationRunning = false;
let runningAggregation: Promise<void> | undefined;
let historyCycle: Cycle | undefined;

// Benchmarks only, on a synthetic clock: `fine` skips the fine cadence guard, `period` the period's and runs its gauges,
// `key` keys a period entry on that clock.
interface ForcedCycle {
	fine?: boolean;
	period?: boolean;
	key?: number;
}

/** The scheduler does not await its callback, and a cycle that started inside another would take
 * the next period before the cadence marker moved. */
export async function runAggregationCycle(fromPeriod, toPeriod = 60000, forced: ForcedCycle = {}) {
	if (aggregationRunning) return;
	aggregationRunning = true;
	cyclePeriod = activeFine?.mode === 'base' ? activeFine.ms : toPeriod;
	try {
		await (runningAggregation = aggregation(fromPeriod, toPeriod, forced));
	} finally {
		aggregationRunning = false;
		runningAggregation = undefined;
		historyCycle = undefined;
	}
}

const PER_THREAD_METRICS = new Map<string, string>([['duration', METRIC.DURATION_BY_THREAD]]);

/** One period's rows, added up from each report as the object a thread sent. */
export class PeriodAggregate {
	actions = new Map<string, any>();
	period: number;
	#histogramSums = new Map<string, HistogramSum>();
	#unbinned = new Set<string>();
	#threadsToAverage = [];
	// A measure's weight is the count of only the samples that carried it, per action or thread record.
	#measureCounts = new Map<object, Record<string, number>>();
	// fine-tier measurement: every series keeps its reporting thread as a label
	#threadLabel: boolean;

	constructor(period: number, threadLabel = false) {
		this.period = period;
		this.#threadLabel = threadLabel;
	}

	add(report: { metrics?: Metric[]; threadId?: number }): void {
		const { metrics, threadId } = report;
		for (const entry of metrics || []) {
			this.#addEntry(entry, threadId);
			const perThreadMetric = PER_THREAD_METRICS.get(entry.metric);
			if (perThreadMetric)
				this.#addEntry({ metric: perThreadMetric, count: entry.count, mean: entry.mean, perThread: true }, threadId);
		}
	}

	#addEntry(entry: Metric, threadId: number): void {
		let {
			path,
			method,
			type,
			metric,
			count,
			total,
			histogram,
			threads: _threads,
			threadId: _threadId,
			perThread,
			...measures
		} = entry;
		if (!count) count = 1;
		if (this.#threadLabel) perThread = true;
		let key = metric + (path ? '-' + path : '');
		if (method !== undefined) key += '-' + method;
		if (type !== undefined) key += '-' + type;
		// No ordinary key ends in NUL and digits: HTTP methods are token characters, and an operation
		// key, whose action name a request body chooses, always ends in `-operation`.
		if (perThread) key += '\0' + threadId;
		let action = this.actions.get(key);
		if (entry.cumulative) {
			if (!action || entry.sampledAt >= action.sampledAt) {
				const latest: Metric = { ...entry, period: this.period, thread: threadId };
				delete latest.perThread;
				delete latest.threadId;
				delete latest.histogram;
				delete latest.distribution;
				this.actions.set(key, latest);
			}
			return;
		}
		if (action) {
			const byThread = Boolean(action.byThread);
			if (byThread) {
				const actionForThread = action.threads[threadId];
				if (actionForThread) action = actionForThread;
				else {
					action.threads[threadId] = { ...measures };
					return;
				}
			}
			if (!action.count) action.count = 1;
			let counts = this.#measureCounts.get(action);
			if (!counts) {
				// Until its first fold, a target holds only its first sample.
				counts = Object.create(null);
				for (const measureName in action) {
					if (typeof action[measureName] === 'number') counts[measureName] = action.count;
				}
				this.#measureCounts.set(action, counts);
			}
			for (const measureName in measures) {
				const value = measures[measureName];
				if (typeof value !== 'number') continue;
				const measureCount = counts[measureName];
				if (measureCount === undefined) action[measureName] = value;
				else if (MAX_MEASURE_NAME.test(measureName)) action[measureName] = Math.max(action[measureName], value);
				else action[measureName] = (action[measureName] * measureCount + value * count) / (measureCount + count);
				counts[measureName] = (measureCount ?? 0) + count;
			}
			action.count += count;
			// A thread's record is built from measures alone, so it has no total to add to.
			if (total >= 0 && !byThread) {
				action.total += total;
				action.ratio = action.total / action.count;
			}
		} else {
			action = { period: this.period, ...entry };
			delete action.histogram;
			delete action.distribution;
			delete action.threadId;
			this.actions.set(key, action);
			if (perThread) {
				delete action.perThread;
				if (this.#threadLabel) delete action.byThread;
				action.thread = threadId;
			} else if (action.byThread) {
				action.threads = [];
				action.threads[threadId] = { ...measures };
				this.#threadsToAverage.push(action);
			}
		}
		// The count and mean of a report fold whether or not its buckets can be added: a damaged histogram is refused
		// whole, and percentiles over the period's other reports would not cover that count, so the series gets none.
		if (histogram !== undefined) {
			let sum = this.#histogramSums.get(key);
			if (!sum) this.#histogramSums.set(key, (sum = new HistogramSum()));
			if (!sum.add(histogram)) this.#unbinned.add(key);
		}
	}

	/** Settles the rows, and returns each sampled series' summed bucket counts by the key of its row. */
	finish(): Map<string, Histogram> {
		// Peak-named measures sum per-thread peaks, which bounds concurrent depth only over intervals that
		// every relevant thread's samples fully cover; the peaks need not coincide.
		for (const entry of this.#threadsToAverage) {
			// eslint-disable-next-line @typescript-eslint/no-unused-vars
			let { path, method, type, metric, count, total, threads, period, ...measures } = entry;
			threads = threads.filter((thread) => thread);
			for (const measureName in measures) {
				if (typeof entry[measureName] === 'number') entry[measureName] = 0;
			}
			// A thread can carry measures the entry's first sample lacked.
			for (const thread of threads) {
				for (const measureName in thread) {
					if (measureName === 'period') continue;
					const value = thread[measureName];
					if (typeof value === 'number')
						entry[measureName] = (typeof entry[measureName] === 'number' ? entry[measureName] : 0) + value;
				}
			}
			entry.count = threads.length;
			delete entry.threads;
			delete entry.byThread;
		}
		const histograms = new Map<string, Histogram>();
		for (const [key, sum] of this.#histogramSums) {
			const histogram = sum.histogram();
			if (!histogram || this.#unbinned.has(key)) continue;
			histograms.set(key, histogram);
			const action = this.actions.get(key);
			// ranked over the values the buckets hold, which leaves out any that were not finite
			const values = histogram.quantiles(PERCENTILE_FRACTIONS, sum.min, sum.max);
			for (let i = 0; i < PERCENTILES.length; i++) action[PERCENTILES[i][0]] = values[i];
		}
		return histograms;
	}
}

export const MAX_WAITING_PERIODS = 10;
export const MAX_WAITING_ROWS = 50000;

interface ReportedPeriod {
	aggregate: PeriodAggregate;
	first: number;
	last: number;
	reports: number;
	sealed: boolean;
}

/**
 * The reports no cycle has taken yet, added up as they arrive: one running aggregate per period, so
 * what waits grows with the series reported and not with the reports. See DESIGN.md.
 */
export class WaitingPeriods {
	droppedReports = 0;
	threadLabel = false;
	#sealed: ReportedPeriod[] = [];
	#sealedRows = 0;
	#open: ReportedPeriod | undefined;
	#warn: (message: string) => void;

	constructor(warn = (message: string) => log.warn?.(message)) {
		this.#warn = warn;
	}

	/** `time` is the report's arrival, which never goes back; `period` is the length of a period that opens now. */
	add(report: { metrics?: Metric[]; threadId?: number }, time: number, period: number): void {
		let open = this.#open;
		if (open && time > open.first + open.aggregate.period) {
			this.#seal(open);
			open = undefined;
		}
		open ??= this.#open = {
			aggregate: new PeriodAggregate(period, this.threadLabel),
			first: time,
			last: time,
			reports: 0,
			sealed: false,
		};
		// Before the fold: a report that throws partway leaves rows behind, which this time and count then cover.
		open.last = time;
		open.reports++;
		open.aggregate.add(report);
	}

	/** A sealed period has a later report behind it. */
	take(): ReportedPeriod | undefined {
		const taken = this.#sealed.shift();
		if (taken) {
			this.#sealedRows -= taken.aggregate.actions.size;
			return taken;
		}
		const open = this.#open;
		this.#open = undefined;
		return open;
	}

	get periods(): number {
		return this.#sealed.length + (this.#open ? 1 : 0);
	}

	get rows(): number {
		return this.#sealedRows + (this.#open?.aggregate.actions.size ?? 0);
	}

	#seal(period: ReportedPeriod): void {
		period.sealed = true;
		this.#sealed.push(period);
		this.#sealedRows += period.aggregate.actions.size;
		// The newest sealed period stays whatever its size: a cycle always built one period's rows in memory.
		while (
			this.#sealed.length > MAX_WAITING_PERIODS ||
			(this.#sealedRows > MAX_WAITING_ROWS && this.#sealed.length > 1)
		) {
			const dropped = this.#sealed.shift();
			this.#sealedRows -= dropped.aggregate.actions.size;
			this.drop(dropped, 'Analytics aggregation is behind');
		}
	}

	/** Counts a period whose rows were not all stored: pushed out, or taken by a cycle that failed. */
	drop(period: ReportedPeriod, why: string): void {
		this.droppedReports += period.reports;
		this.#warn(
			`${why}: dropped the ${period.reports} reports received from ${new Date(period.first).toISOString()} to ${new Date(period.last).toISOString()} (${this.droppedReports} dropped since start)`
		);
	}
}

const waitingPeriods = new WaitingPeriods();
// The length of a period of reports: that of the cycles that take them, which the scheduler never varies.
let cyclePeriod: number | undefined;

// Fine-tier measurement prototype (fineTier.ts): resolved when the scheduler starts, undefined when off.
let activeFine: FineTierConfig | undefined;
// `side`: the second fold, into fine windows, beside the period's
const fineWaiting = new WaitingPeriods();
let lastFineSideTime: number | undefined;
let fineSideBehind = false;
// with the fine tier as the base, gauges, rollups and maintenance keep the aggregation period
let lastGaugeTime: number | undefined;
let drainingForExit = false;
let schedulerPeriod = 60000;
let fineTimingListener: ((timing: CycleTiming & { kind: string; gauges: boolean }) => void) | undefined;

function resolveFineTier(): FineTierConfig | undefined {
	const config = fineTier();
	const active = config.mode !== 'off' && historyConfigured();
	waitingPeriods.threadLabel = fineWaiting.threadLabel = active && config.threadLabel;
	return active ? config : undefined;
}

/** Benchmarks only: settles once no aggregation cycle is running. */
export function aggregationSettled(): Promise<void> {
	return (runningAggregation ?? Promise.resolve()).catch(() => {});
}

/** Benchmarks only: the timing of every history write the runner makes. */
export function onFineTierTiming(
	listener: ((timing: CycleTiming & { kind: string; gauges: boolean }) => void) | undefined
): void {
	fineTimingListener = listener;
}

/** Benchmarks only: the fine-tier config is read again, as the scheduler does when it starts. */
export function resetFineTierForBenchmarks(periodMs: number): void {
	activeFine = resolveFineTier();
	cyclePeriod = activeFine?.mode === 'base' ? activeFine.ms : periodMs;
	lastGaugeTime = undefined;
	lastFineSideTime = undefined;
	lastAggregationTime = undefined;
	aggregationBehind = false;
	fineSideBehind = false;
	while (waitingPeriods.take());
	while (fineWaiting.take());
}

function newTiming(): CycleTiming | undefined {
	return fineTimingListener ? { encode: 0, append: 0, commitWait: 0, bytes: 0 } : undefined;
}

function reportTiming(cycle: Cycle, kind: string, gauges: boolean): void {
	if (cycle.timing && fineTimingListener) fineTimingListener({ ...cycle.timing, kind, gauges });
}

/** `side`: one fine window per fine period, to the log below the store's base tier. */
async function storeFineSideWindow(fine: FineTierConfig, force: boolean): Promise<void> {
	if (
		!force &&
		!drainingForExit &&
		!fineSideBehind &&
		lastFineSideTime !== undefined &&
		Date.now() - fine.ms < lastFineSideTime
	)
		return;
	const window = fineWaiting.take();
	fineSideBehind = Boolean(window?.sealed);
	lastFineSideTime = Date.now();
	if (!window) return;
	let cycle: Cycle;
	try {
		const histograms = window.aggregate.finish();
		const rows = [];
		for (const [key, value] of window.aggregate.actions) {
			value.time = window.last;
			rows.push({ row: { ...value }, histogram: histograms.get(key) });
		}
		cycle = { rows, min: window.first, timing: newTiming() };
	} catch (error) {
		fineWaiting.drop(window, 'An analytics fine window failed');
		throw error;
	}
	await writeHistoryCycle(cycle, { tier: 0, rollup: false, maintain: fine.flushEach });
	reportTiming(cycle, 'side', false);
}

/** A clean stop: once the workers' last reports are in, every waiting window is stored before the store closes. */
async function drainWaitingForExit(): Promise<void> {
	const deadline = getProcessExitDeadline();
	if (deadline) {
		let timer: NodeJS.Timeout;
		const margin = new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, deadline - Date.now() - 2000))));
		await Promise.race([whenWorkersStoppedForExit(), margin]).finally(() => clearTimeout(timer));
	}
	await runningAggregation?.catch(() => {});
	drainingForExit = true;
	try {
		for (let i = 0; i < 20 && (waitingPeriods.periods > 0 || fineWaiting.periods > 0); i++)
			await runAggregationCycle(analyticsDelay, schedulerPeriod);
	} catch (error) {
		log.warn?.('Storing the analytics waiting at exit failed', error);
	} finally {
		drainingForExit = false;
	}
}

/** Reports received and not yet taken by a cycle, and those dropped because no cycle took them in time. */
export function waitingAnalytics(): { periods: number; rows: number; droppedReports: number } {
	return { periods: waitingPeriods.periods, rows: waitingPeriods.rows, droppedReports: waitingPeriods.droppedReports };
}

async function aggregation(fromPeriod, toPeriod = 60000, forced: ForcedCycle = {}) {
	const analyticsTable = getAnalyticsTable();
	const fine = activeFine;
	if (fine?.mode === 'side') await storeFineSideWindow(fine, Boolean(forced.fine));
	const reportCadence = fine?.mode === 'base' ? fine.ms : toPeriod;
	const forceCadence = fine?.mode === 'base' ? forced.fine || forced.period : forced.period;
	const gauges =
		!drainingForExit &&
		(fine?.mode !== 'base' ||
			forced.period ||
			(!forced.fine && (lastGaugeTime === undefined || Date.now() - lastGaugeTime >= toPeriod)));
	const taskQueueLatency = (async () => {
		if (!gauges) return 0;
		const start = performance.now();
		// measure how long it takes to enqueue and get a callback from a simple/fast task:
		// The result is discarded — only the round trip is being measured — so a missing file is not a
		// failure. It rejects whenever the probe races a rotation, which the write-path size guard
		// makes a routine event rather than a once-a-minute one, and an unhandled rejection here takes
		// the process down over a latency measurement.
		await stat(getLogFilePath()).catch(() => {});
		const delay = performance.now() - start;
		if (delay > 5000) {
			log.warn?.('Unusually high task queue latency on the main thread of ' + Math.round(delay) + 'ms');
		}
		return delay;
	})();
	const localNodeId = getHostNodeId(server.hostname);
	// Find the time of this node's last aggregation. In steady state this is tracked in O(1) via
	// `lastAggregationTime` (set at the end of every completed run below), so cycles after the
	// first never touch the table. On the first cycle after boot we seed it once from the table
	// via a bounded reverse scan (see findLastAggregationTime). Caching the seeded value keeps
	// the next cycle O(1) even when this run early-returns below as "too recent"; a bound-hit
	// (no match) leaves it undefined so we don't early-return, proceed to aggregate, and stamp the
	// cadence marker at the end of the cycle instead (#1538).
	let lastForPeriod = lastAggregationTime;
	if (lastForPeriod === undefined) {
		lastForPeriod = findLastAggregationTime(analyticsTable.primaryStore, localNodeId);
		// with history on no row is written, so the newest cycle is the store's newest base-tier entry
		const stored = newestHistoryCycleTime();
		if (stored !== undefined && !(lastForPeriod >= stored)) lastForPeriod = stored;
		if (lastForPeriod !== undefined) lastAggregationTime = lastForPeriod;
	}
	// was the last aggregation too recent to calculate a whole period?
	if (
		!forceCadence &&
		!aggregationBehind &&
		!drainingForExit &&
		lastForPeriod !== undefined &&
		Date.now() - reportCadence < lastForPeriod
	)
		return;
	historyCycle = historyTakesCycle() ? { rows: [], min: undefined, timing: newTiming() } : undefined;
	// Taken once: a cycle that fails after this does not see the period again, so its rows are never stored twice.
	let reported = waitingPeriods.take();
	aggregationBehind = Boolean(reported?.sealed);
	// a fine entry is keyed by when its reports arrived, as rollups bucket it
	if (fine?.mode === 'base' && reported && historyCycle) historyCycle.min = reported.first;
	// a fine window the store cannot take is a gap, never a second of hdb_analytics rows
	if (fine?.mode === 'base' && reported && !historyCycle) {
		waitingPeriods.drop(reported, 'Analytics history could not take a fine window');
		reported = undefined;
	}
	if (forced.key !== undefined && historyCycle) historyCycle.min ??= forced.key;
	let hasUpdates = false;
	if (reported) {
		const aggregateActions = reported.aggregate.actions;
		try {
			const histograms = reported.aggregate.finish();
			for (const [key, value] of aggregateActions) {
				value.time = reported.last;
				storeMetric(analyticsTable, value, histograms.get(key));
				hasUpdates = true;
			}
		} catch (error) {
			waitingPeriods.drop(reported, 'An analytics aggregation cycle failed');
			throw error;
		}
		if (hasUpdates) {
			for (const listener of analyticsAggregateListeners)
				callListener(listener, 'aggregate', aggregateActions.values());
		}
	}
	const now = Date.now();
	if (!gauges) {
		lastAggregationTime = now;
		const cycle = historyCycle;
		historyCycle = undefined;
		if (cycle) {
			await writeHistoryCycle(cycle, { rollup: false, maintain: Boolean(fine?.flushEach) && !drainingForExit });
			reportTiming(cycle, fine ? 'fine' : 'period', false);
		}
		return;
	}
	lastGaugeTime = now;
	const { idle, active } = (globalThis as any).Bun
		? { idle: 0, active: 0 }
		: (performance as any).eventLoopUtilization();
	// don't record boring entries
	if (hasUpdates || active * 10 > idle) {
		const value = {
			metric: METRIC.MAIN_THREAD_UTILIZATION,
			idle: idle - lastIdle,
			active: active - lastActive,
			taskQueueLatency: await taskQueueLatency,
			time: now,
			...process.memoryUsage(),
		};
		storeMetric(analyticsTable, value);
	}
	lastIdle = idle;
	lastActive = active;

	// resource-usage metrics
	const resourceUsage = process.resourceUsage() as ResourceUsage;
	resourceUsage.time = now;
	// normalize to milliseconds
	resourceUsage.userCPUTime = resourceUsage.userCPUTime / 1000;
	resourceUsage.systemCPUTime = resourceUsage.systemCPUTime / 1000;
	log.trace?.(`process.resourceUsage: ${JSON.stringify(resourceUsage)}`);
	const currentResourceUsage = diffResourceUsage(lastResourceUsage, resourceUsage);
	log.trace?.(`diffed resourceUsage: ${JSON.stringify(currentResourceUsage)}`);
	currentResourceUsage.time = now;
	currentResourceUsage.period = lastResourceUsage.time ? now - lastResourceUsage.time : toPeriod;
	currentResourceUsage.cpuUtilization = calculateCPUUtilization(currentResourceUsage, currentResourceUsage.period);
	const cruMetric = {
		metric: METRIC.RESOURCE_USAGE,
		...currentResourceUsage,
	};
	storeMetric(analyticsTable, cruMetric);
	lastResourceUsage = resourceUsage;
	lastAggregationTime = now;

	// `system` is set as non-enumerable on the object returned by getDatabases() so most
	// callers skip it; for analytics we want it included, so build a view where it's enumerable.
	const databases = getDatabasesIncludingSystem();

	// database-size & table-size metrics
	storeDBSizeMetrics(analyticsTable, databases);

	// database storage volume metrics
	await storeVolumeMetrics(analyticsTable, databases);

	// rocksdb engine stats (only for RocksDB-backed databases)
	const rocksDBPeriod = lastRocksDBStatsTime ? now - lastRocksDBStatsTime : undefined;
	storeRocksDBStatsMetrics(analyticsTable, databases, now, rocksDBPeriod);
	pruneRocksDBStatsCache(databases);
	lastRocksDBStatsTime = now;

	// node storage metric (total HDB directory size)
	await storeNodeStorageMetric(analyticsTable);

	const cycle = historyCycle;
	historyCycle = undefined;
	if (cycle) {
		await writeHistoryCycle(cycle);
		reportTiming(cycle, fine?.mode === 'base' ? 'fine' : 'period', true);
	}
}
let lastIdle = 0;
let lastActive = 0;
let lastResourceUsage: ResourceUsage = {
	userCPUTime: 0,
	systemCPUTime: 0,
};

const rest = () => new Promise(setImmediate);

async function cleanupTable(kind: string, cleanup: () => Promise<void>): Promise<void> {
	try {
		await cleanup();
	} catch (error) {
		log.warn?.(`Cleaning up ${kind} analytics failed`, error);
	}
}

const AGGREGATE_EXPIRATION = 31536000000; // one year

/**
 * Releases before 5.5 stored every report in this system table and read it back each cycle. Nothing
 * reads it now, so the first report a process receives clears what an upgrade left. The table itself
 * stays declared (json/systemSchema.json), which is what keeps it from replicating.
 */
async function clearStoredReports(): Promise<void> {
	try {
		const stored = getDatabases().system?.hdb_raw_analytics;
		if (!stored) return;
		for (const _key of stored.primaryStore.getKeys({ limit: 1 })) {
			await stored.clear();
			log.info?.('Cleared the analytics reports an earlier release stored in hdb_raw_analytics');
		}
	} catch (error) {
		log.warn?.('Unable to clear the analytics reports an earlier release stored in hdb_raw_analytics', error);
	}
}

let AnalyticsTable: Table;
function getAnalyticsTable() {
	return (
		AnalyticsTable ||
		(AnalyticsTable = table({
			table: 'hdb_analytics',
			database: 'system',
			audit: true,
			trackDeletes: false,
			attributes: [
				{
					name: 'id',
					isPrimaryKey: true,
				},
				{
					name: 'metric',
				},
				{
					name: 'path',
				},
				{
					name: 'method',
				},
				{
					name: 'type',
				},
			],
		}))
	);
}

if (!parentPort) onMessageByType(ANALYTICS_REPORT_TYPE, recordAnalytics);
let scheduledTasksRunning;
function startScheduledTasks() {
	scheduledTasksRunning = true;
	nodeStorageInterval = envGet(CONFIG_PARAMS.ANALYTICS_STORAGEINTERVAL) ?? DEFAULT_STORAGE_INTERVAL;
	const AGGREGATE_PERIOD = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) * 1000;
	schedulerPeriod = AGGREGATE_PERIOD;
	activeFine = AGGREGATE_PERIOD > 0 ? resolveFineTier() : undefined;
	cyclePeriod = activeFine?.mode === 'base' ? activeFine.ms : AGGREGATE_PERIOD;
	void clearStoredReports();
	if (AGGREGATE_PERIOD > 0) {
		const aggregateRetentionMs = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATERETENTIONMS) ?? AGGREGATE_EXPIRATION;
		let lastCleanup = 0;
		setInterval(
			async () => {
				if (analyticsExiting) return;
				try {
					await runAggregationCycle(analyticsDelay, AGGREGATE_PERIOD);
				} catch (error) {
					log.warn?.('Analytics aggregation failed', error);
					return;
				}
				// 0 means "keep forever" — skip aggregate cleanup, matching storageInterval: 0 convention
				if (
					aggregateRetentionMs &&
					!analyticsExiting &&
					// at the cadence the period's ticks give it, so a fine tier's faster ticks add no cleanup
					(!activeFine || Date.now() - lastCleanup >= AGGREGATE_PERIOD / 2)
				) {
					lastCleanup = Date.now();
					await cleanupTable('aggregate', () => cleanupExpiredAnalytics(getAnalyticsTable(), aggregateRetentionMs));
				}
			},
			Math.max(0, Math.min(Math.min(AGGREGATE_PERIOD, activeFine?.ms ?? Infinity) / 2, MAX_SET_TIMEOUT_MS))
		).unref();
	}
}

let totalBytesProcessed = 0;
const lastUtilizations = new Map();
const LOG_ANALYTICS = false; // TODO: Make this a config option if we really want this
function recordAnalytics(message, worker?) {
	// Skip writes in read-only mode
	if (isReadOnlyMode()) return;
	const report = message.report;
	report.threadId = worker?.threadId || threadId;
	// Add system information stats as well
	let retained;
	for (let i = 0; i < report.metrics.length; i++) {
		const metric = report.metrics[i];
		if (metric.metric === METRIC.FULL_TEXT && !acceptsFullTextTelemetryRow(metric)) {
			retained ??= report.metrics.slice(0, i);
			continue;
		}
		retained?.push(metric);
		if (metric.metric === 'bytes-sent') {
			totalBytesProcessed += metric.mean * metric.count;
		}
	}
	if (retained) report.metrics = retained;
	report.totalBytesProcessed = totalBytesProcessed;
	if (worker && !isBun) {
		report.metrics.push({
			metric: METRIC.UTILIZATION,
			...worker.performance.eventLoopUtilization(lastUtilizations.get(worker)),
		});
		lastUtilizations.set(worker, worker.performance.eventLoopUtilization());
	}
	addAnalyticsReport(report);
	if (LOG_ANALYTICS) lastAppend = logAnalytics(report);
}

/** Takes a report into the period that is open at `time`, its arrival. Exported for tests, which choose the time. */
export function addAnalyticsReport(
	report: { threadId?: number; metrics?: Metric[]; time?: number; period?: number },
	time = getNextMonotonicTime()
) {
	// The exit flush's report is handed on below and kept for no cycle: none will run.
	if (!scheduledTasksRunning && !analyticsExiting) startScheduledTasks();
	try {
		// With aggregation off no cycle would ever take a period, so nothing is kept for one.
		if (cyclePeriod > 0) waitingPeriods.add(report, time, cyclePeriod);
		if (activeFine?.mode === 'side') fineWaiting.add(report, time, activeFine.ms);
	} catch (error) {
		log.warn?.('Unable to aggregate an analytics report', error);
	}
	// After the fold, so a listener cannot change what was aggregated.
	for (const listener of analyticsReportListeners)
		callListener(listener, 'report', report.threadId, report.metrics ?? [], hasThreadExited, report);
}

/** A listener's throw or rejection is its own: the next listener and the caller carry on. */
function callListener(listener: (...args: any[]) => unknown, kind: string, ...args: unknown[]): void {
	const failed = (error: unknown) => log.warn?.(`An analytics ${kind} listener failed`, error);
	try {
		const pending = listener(...args) as Promise<unknown> | undefined;
		if (typeof pending?.then === 'function') pending.then(undefined, failed);
	} catch (error) {
		failed(error);
	}
}
let lastAppend;
let analyticsLog;
const MAX_ANALYTICS_SIZE = 1000000;
async function logAnalytics(report) {
	await lastAppend;
	if (!analyticsLog) {
		const logDir = dirname(getLogFilePath());
		try {
			analyticsLog = await open(join(logDir, 'analytics.log'), 'r+');
		} catch {
			analyticsLog = await open(join(logDir, 'analytics.log'), 'w+');
		}
	}
	let position = (await analyticsLog.stat()).size;
	if (position > MAX_ANALYTICS_SIZE) {
		let contents = Buffer.alloc(position);
		await analyticsLog.read(contents, { position: 0 });
		contents = contents.subarray(contents.indexOf(10, contents.length / 2) + 1); // find a carriage return to break on after the halfway point
		await analyticsLog.write(contents, { position: 0 });
		await analyticsLog.truncate(contents.length);
		position = contents.length;
	}
	await analyticsLog.write(JSON.stringify(report) + '\n', position);
}

type ReportListener = (
	threadId: number,
	metrics: Metric[],
	hasThreadExited: (threadId: number) => boolean,
	report: { time?: number; period?: number }
) => void | Promise<unknown>;

/**
 * Main thread only: the rows of each thread's report as the main thread recorded them, about once a
 * second per thread, after its own filtering and additions, and last the report they came in. Internal:
 * the rows name every path and operation. A listener that needs more than a turn returns its promise,
 * and limits its own backlog.
 */
export function onAnalyticsReport(callback: ReportListener): () => void {
	analyticsReportListeners = [...analyticsReportListeners, callback];
	return () => {
		const index = analyticsReportListeners.indexOf(callback);
		if (index >= 0) analyticsReportListeners = analyticsReportListeners.filter((_, at) => at !== index);
	};
}

export function onAnalyticsAggregate(callback) {
	if (callback) {
		analyticsAggregateListeners.push(callback);
	}
}
/**
 * This section contains a possible/experimental approach to bucketing values as they come instead of pushing all into an array and sorting.
 *
const BUCKET_COUNT = 100;
function addToBucket(action, value) {
	if (!action.buckets) {
		action.buckets = newBuckets();
	}
	const { counts, values, totalCount } = action.buckets;
	let jump = BUCKET_COUNT >> 1; // amount to jump with each iteration
	let position = jump; // start at halfway point
	while ((jump = jump >> 1) > 0) {
		const bucketValue = values[position];
		if (bucketValue === 0) {
			// unused slot, immediately put our value in
			counts[position] = 1;
			values[position] = value;
		}
		if (value > bucketValue) {
			position += jump;
		} else {
			position -= jump;
		}
	}
	const count = counts[position] + 1;
	if (position === BUCKET_COUNT) {
		// if we go beyond the last item, increase the bucket (max) value
		position--;
		values[position] = value;
	}
	if (count > threshold) {
		rebalance(action.buckets, false);
	} else {
		counts[position] = count;
	}
}

function newBuckets() {
	const ab = new ArrayBuffer(8 * BUCKET_COUNT);
	return {
		values: new Float32Array(ab, 0, BUCKET_COUNT),
		counts: new Uint32Array(ab, BUCKET_COUNT * 4, BUCKET_COUNT),
		totalCount: 0,
	};
}

let balancingBuckets;

 /**
 * Rebalance the buckets, we can reset the counts at the same time, if this occurred after a delivery
 * @param param
 * @param resetCounts
 *
function rebalance({ counts, values, totalCount }, resetCounts: boolean) {
	const countPerBucket = totalCount / BUCKET_COUNT;
	let targetPosition = 0;
	let targetCount = 0;
	let lastTargetValue = 0;
	const { values: targetValues, counts: targetCounts } = balancingBuckets || (balancingBuckets = newBuckets());
	for (let i = 0; i < BUCKET_COUNT; i++) {
		// iterate through the existing buckets, filling up the target buckets in a balanced way
		let count = counts[i];
		while ((countPerBucket - targetCount) < count) {
			const value = values[i];
			lastTargetValue = ((countPerBucket - targetCount) / count) * (value - lastTargetValue) + lastTargetValue;
			targetValues[targetPosition] = lastTargetValue;
			targetCounts[targetPosition] = countPerBucket;
			count -= countPerBucket;
			targetPosition++;
			targetCount = 0;
		}
		targetCount += count;
	}
	// now copy the balanced buckets back into the original buckets
	values.set(targetValues);
	if (resetCounts) counts.fill(0);
	else counts.set(targetCounts);
}
*/

server.recordAnalytics = recordAction;
