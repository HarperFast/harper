import { parentPort, threadId, workerData } from 'node:worker_threads';
import { onStartup } from '../../utility/lifecycle.ts';
import { hasThreadExited, onMessageByType, onThreadExit } from '../../server/threads/manageThreads.ts';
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
import { MAX_MEASURE_NAME, METRIC, SERIES_ATTRIBUTES } from './metadata.ts';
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
import {
	appendHistoryWindow,
	drainHistoryForExit,
	historyKept,
	historyTakesCycle,
	historyWindowMs,
	stopHistoryRollups,
	writeHistoryPeriod,
} from './history.ts';
import { type Cycle, type CycleRow, nextDouble } from './historyStore.ts';
import {
	type SeriesState,
	REPORT_ROW,
	SUMMED,
	UNBINNED,
	addWindow,
	newState,
	periodRowState,
	stateFromRow,
	stateToRow,
} from './historyBlock.ts';
import { type Histogram, HistogramSum, PERCENTILES, PERCENTILE_FRACTIONS, binValues } from './historyHistogram.ts';
import { Metrics, type MetricsFormat } from './metrics.ts';
import {
	metricDeclarations,
	normalizeDeclaration,
	type AnalyticsDeclaration,
	type BuiltInShape,
	type MetricDeclaration,
} from './declarations.ts';

const log = forComponent('analytics').conditional;
const isBun = typeof globalThis.Bun !== 'undefined';

type ActionCallback = (action: Action) => void;
export type Value = number | boolean | ActionCallback;
interface Action {
	total?: number;
	values?: Float32Array;
	count?: number;
	callback?: ActionCallback;
	other?: Action;
	description?: {
		metric: string;
		path: string;
		method: string;
		type: string;
	};
}

let activeActions = new Map<string | Action, Action>();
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

function recordExistingAction(
	value: Value,
	action: Action,
	metric: string,
	path?: string,
	method?: string,
	type?: string
) {
	if ((typeof value === 'number') !== (action.values !== undefined))
		return recordOtherKind(value, action, metric, path, method, type);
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

/** Numbers and counts recorded under one key are two actions, reported as two rows: neither can hold the other's. */
function recordOtherKind(value: Value, action: Action, metric: string, path?: string, method?: string, type?: string) {
	if (action.other) return recordExistingAction(value, action.other, metric, path, method, type);
	action.other = recordNewAction(action, value, metric, path, method, type);
}

function recordNewAction(
	key: string | Action,
	value: Value,
	metric?: string,
	path?: string,
	method?: string,
	type?: string
): Action {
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
	return action;
}

// the least number that rounds to Infinity as a float32
const FLOAT32_OVERFLOW = 2 ** 128 - 2 ** 103;

/** A number no bucket holds is refused: its row would have no histogram, and look like a count. */
function accepts(value: Value): boolean {
	return (
		checkAnalyticsEnabled() && !analyticsExiting && (typeof value !== 'number' || Math.abs(value) < FLOAT32_OVERFLOW)
	);
}

/**
 * Record an action for analytics (like an HTTP request, replication, MQTT message). A number that is not finite as a
 * float32 is ignored.
 * @param value
 * @param metric
 * @param path
 * @param method
 * @param type
 */
export function recordAction(value: Value, metric: string, path?: string, method?: string, type?: string) {
	if (!accepts(value)) return;
	const actionsByPath = actionIndex.get(metric)?.get(method)?.get(type);
	const action = actionsByPath?.get(path);
	if (action !== undefined) {
		recordExistingAction(value, action, metric, path, method, type);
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
		if (accepts(value)) recordKeyedAction(key, value, metric, path, method, type);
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
		recordExistingAction(value, action, metric, path, method, type);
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
	// a cycle in flight stores what it has and rolls nothing up
	if (!parentPort) stopHistoryRollups();
	clearTimeout(sendAnalyticsTimeout);
	sendAnalyticsTimeout = null;
	return (exitAnalyticsFlush = contextStorage.exit(async () => {
		try {
			await runningAnalyticsFlush?.catch(() => {});
			if (checkAnalyticsEnabled(false)) await flushAnalytics(true);
			else for (const listener of [...analyticsListeners]) listener([], true);
		} finally {
			if (!parentPort) await drainAnalyticsForExit();
		}
	}));
}

/**
 * A clean stop, on main, once every report has come in: after the running cycle, each window no cycle appended goes to
 * the store, if the store is its period's sink, before the store closes. No cycle runs and no listener is called; a
 * period whose sink is the table keeps what it waits with, as before.
 */
async function drainAnalyticsForExit(): Promise<void> {
	clearTimeout(aggregationTimer);
	stopHistoryRollups();
	await runningAggregation?.catch(() => {});
	const cycles: Cycle[] = [];
	const windowOf = new Map<Cycle, ReportedWindow>();
	if (gathering?.store && gathering.lastEntry) {
		cycles.push(gathering.lastEntry);
		windowOf.set(gathering.lastEntry, gathering.lastWindow);
	}
	for (const window of waitingWindows.takeAll()) {
		try {
			const period = gatheredPeriod(window.periodStart, window.periodMs, window.end - window.start);
			if (!period.store) continue;
			const cycle = {
				rows: window.aggregate.windowRows(window.aggregate.finish(), window.last),
				min: storeKey(window.start),
			};
			cycles.push(cycle);
			windowOf.set(cycle, window);
		} catch (error) {
			waitingWindows.drop(window, 'Unable to store the analytics that waited at shutdown');
			log.warn?.('Unable to store the analytics that waited at shutdown', error);
		}
	}
	for (const cycle of await drainHistoryForExit(cycles)) {
		const window = windowOf.get(cycle);
		if (window) waitingWindows.drop(window, WINDOW_NOT_STORED);
	}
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

function storeCollectedMetric(table: Table, metric: Metric, counters?: readonly string[]) {
	storeMetric(table, metric);
	if (activeMetrics && !isReadOnlyMode()) {
		try {
			activeMetrics.collect(metric, counters);
		} catch (error) {
			log.warn?.('Unable to update scrape metrics', error);
		}
	}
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
	const time = getNextMonotonicTime();
	if (time > lastTableRowTime) lastTableRowTime = time;
	const metricValue = {
		id: [time, nodeId],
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
		storeCollectedMetric(analyticsTable, metric);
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
				storeCollectedMetric(analyticsTable, metric);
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
				storeCollectedMetric(analyticsTable, metric);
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
				if (!storageStats || analyticsExiting) {
					return;
				}
				const metric = {
					metric: METRIC.STORAGE_VOLUME,
					database: db,
					...storageStats,
				};
				storeCollectedMetric(analyticsTable, metric);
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
				storeCollectedMetric(analyticsTable, tableMetric);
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
				storeCollectedMetric(analyticsTable, dbMetric, ROCKSDB_DB_COUNTERS);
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
					storeCollectedMetric(analyticsTable, logMetric, ROCKSDB_TXNLOG_COUNTERS);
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
// A finished walk's size, which the next cycle stores: a cycle, its history entry and shutdown never wait for a walk
// of the whole root.
let nodeStorageSize: number | undefined;

function storeNodeStorageMetric(analyticsTable: Table) {
	if (nodeStorageSize !== undefined) {
		storeCollectedMetric(analyticsTable, { metric: METRIC.NODE_STORAGE, size: nodeStorageSize });
		nodeStorageSize = undefined;
	}
	if (nodeStorageInterval <= 0 || ++nodeStorageCycleCount % nodeStorageInterval !== 1) return;
	// A walk of a large root can outlast the cadence; overlapping walks would multiply the peak. Logged
	// so a gap in the series reads as "measurement is not keeping up" rather than "storage stopped".
	if (nodeStorageWalkInFlight) {
		log.debug?.('Skipping node storage metric: the previous walk is still running');
		return;
	}
	nodeStorageWalkInFlight = true;
	getDirectorySizeAsync(getHdbBasePath())
		.then(
			(size) => (nodeStorageSize = size),
			(error) => log.warn?.('Error getting node storage metric', error)
		)
		.finally(() => (nodeStorageWalkInFlight = false));
}

// Upper bound on the cold-start reverse scan for this node's newest hdb_analytics row. A healthy node's newest record
// matches at depth 1; this cap only engages when no record near the top is this node's, keeping the one-time
// main-thread decode cost bounded instead of O(table size). See #1538.
const MAX_LAST_AGGREGATION_SCAN = 1000;

/**
 * The time in the id of this node's newest hdb_analytics row, scanning back from the newest entry. The scan is BOUNDED
 * to `maxScan` records: if no composite-id record for this node sits near the top (legacy scalar ids, or a node that
 * has never written one), an unbounded reverse scan would decode the entire table with msgpackr on the main thread.
 * Returns `undefined` when no match is found within the bound. Exported for testing. See #1538.
 */
export function newestLocalRowTime(
	primaryStore: { getRange(options: object): Iterable<{ value?: any }> },
	localNodeId: number,
	maxScan: number = MAX_LAST_AGGREGATION_SCAN
): number | undefined {
	let scanned = 0;
	for (const entry of primaryStore.getRange({ start: Infinity, end: false, reverse: true })) {
		const id = entry.value?.id;
		if (Array.isArray(id) && id[1] === localNodeId && typeof id[0] === 'number') return id[0];
		if (++scanned >= maxScan) break;
	}
	return undefined;
}

let aggregationRunning = false;
let runningAggregation: Promise<boolean> | undefined;
let historyCycle: Cycle | undefined;

/**
 * Takes the windows that are over and works each period that has ended. The scheduler does not await its callback,
 * and a cycle that started inside another would take windows out of order. Resolves whether it worked a period.
 */
export async function runAggregationCycle(_fromPeriod?: number, toPeriod = 60000): Promise<boolean> {
	// a cycle after exit began would find the store closed and write its period to the table
	if (aggregationRunning || analyticsExiting) return false;
	aggregationRunning = true;
	cyclePeriod = toPeriod;
	try {
		return await (runningAggregation = aggregation(toPeriod));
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
	// the keys of `byThread` rows, whose count and measures are gauges, as `finish()` leaves no mark of it
	#gauges = new Set<string>();
	// A measure's weight is the count of only the samples that carried it, per action or thread record.
	#measureCounts = new Map<object, Record<string, number>>();

	constructor(period: number) {
		this.period = period;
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
				action.total = (action.total ?? 0) + total;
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
				action.thread = threadId;
			} else if (action.byThread) {
				action.threads = [];
				action.threads[threadId] = { ...measures };
				this.#threadsToAverage.push(action);
				this.#gauges.add(key);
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

	/**
	 * After `finish()`: each row of the window, stamped `time`, as a finest entry stores it, with what decides how windows
	 * add up to a period (`addWindow`): every row is a report row; one that is not a gauge or cumulative is summed, with
	 * the samples each of its measures was weighed by. The rows are the caller's from here on.
	 */
	windowRows(histograms: Map<string, Histogram>, time: number): WindowRow[] {
		const rows: WindowRow[] = [];
		for (const [key, action] of this.actions) {
			action.time = time;
			let flags = REPORT_ROW;
			let weights: Record<string, number> | undefined;
			if (this.#unbinned.has(key)) flags |= UNBINNED;
			if (!action.cumulative && !this.#gauges.has(key)) {
				flags |= SUMMED;
				weights = this.#measureCounts.get(action);
			}
			rows.push({ key, row: action, histogram: histograms.get(key), flags, weights });
		}
		return rows;
	}
}

interface WindowRow extends CycleRow {
	key: string;
}

export const MAX_WAITING_PERIODS = 10;
export const MAX_WAITING_ROWS = 50000;

interface ReportedWindow {
	aggregate: PeriodAggregate;
	// [start, end) on the clock reports arrive by, a multiple of its length from the epoch
	start: number;
	end: number;
	periodStart: number;
	periodMs: number;
	first: number;
	last: number;
	reports: number;
	// performance.now() when its first report came: a window also closes this long after, for a clock that holds still
	opened: number;
	sealed: boolean;
}

/**
 * The reports no cycle has taken yet, added up as they arrive into windows aligned to the clock: one running aggregate
 * per window, so what waits grows with the series reported and not with the reports. See DESIGN.md.
 */
export class WaitingWindows {
	droppedReports = 0;
	#sealed: ReportedWindow[] = [];
	#sealedRows = 0;
	#sealedMs = 0;
	#open: ReportedWindow | undefined;
	#warn: (message: string) => void;

	constructor(warn = (message: string) => log.warn?.(message)) {
		this.#warn = warn;
	}

	/**
	 * `time` is the report's arrival, which never goes back. `length` is the length of a window that opens now, which
	 * divides `periodMs`, the aggregation period's.
	 */
	add(report: { metrics?: Metric[]; threadId?: number }, time: number, length: number, periodMs: number): void {
		let open = this.#open;
		if (open && (time >= open.end || open.periodMs !== periodMs)) {
			this.#seal(open);
			open = undefined;
		}
		if (!open) {
			const start = Math.floor(time / length) * length;
			open = this.#open = {
				aggregate: new PeriodAggregate(length),
				start,
				end: start + length,
				periodStart: Math.floor(time / periodMs) * periodMs,
				periodMs,
				first: time,
				last: time,
				reports: 0,
				opened: performance.now(),
				sealed: false,
			};
		}
		// Before the fold: a report that throws partway leaves rows behind, which this time and count then cover.
		open.last = time;
		open.reports++;
		open.aggregate.add(report);
	}

	/**
	 * The windows that are over, oldest first: sealed by a later report, or open past its end on the clock or, while the
	 * clock holds still after a step back, for its length since its first report, or opened under another period length.
	 */
	takeDue(now: number, periodMs?: number, elapsed = performance.now()): ReportedWindow[] {
		const due = this.#sealed;
		this.#sealed = [];
		this.#sealedRows = 0;
		this.#sealedMs = 0;
		const open = this.#open;
		if (
			open &&
			(open.end <= now ||
				elapsed - open.opened >= open.end - open.start ||
				(periodMs !== undefined && open.periodMs !== periodMs))
		) {
			due.push(open);
			this.#open = undefined;
		}
		return due;
	}

	takeAll(): ReportedWindow[] {
		return this.takeDue(Infinity);
	}

	get openLength(): number | undefined {
		return this.#open && this.#open.end - this.#open.start;
	}

	get windows(): number {
		return this.#sealed.length + (this.#open ? 1 : 0);
	}

	get rows(): number {
		return this.#sealedRows + (this.#open?.aggregate.actions.size ?? 0);
	}

	#seal(window: ReportedWindow): void {
		window.sealed = true;
		this.#sealed.push(window);
		this.#sealedRows += window.aggregate.actions.size;
		this.#sealedMs += window.end - window.start;
		// the newest sealed one stays whatever its size
		while (
			this.#sealed.length > 1 &&
			(this.#sealedMs > MAX_WAITING_PERIODS * window.periodMs || this.#sealedRows > MAX_WAITING_ROWS)
		) {
			const dropped = this.#sealed.shift();
			this.#sealedRows -= dropped.aggregate.actions.size;
			this.#sealedMs -= dropped.end - dropped.start;
			this.drop(dropped, 'Analytics aggregation is behind');
		}
	}

	/** Counts a window, or a period, whose rows were not all stored: pushed out, or taken by a cycle that failed. */
	drop(window: { reports: number; first: number; last: number }, why: string): void {
		this.droppedReports += window.reports;
		this.#warn(
			`${why}: dropped the ${window.reports} reports received from ${new Date(window.first).toISOString()} to ${new Date(window.last).toISOString()} (${this.droppedReports} dropped since start)`
		);
	}
}

const waitingWindows = new WaitingWindows();
const WINDOW_NOT_STORED = 'Analytics history did not store a window';
let cyclePeriod: number | undefined;
// the window length of the period now open
let windowPlan: { periodEnd: number; length: number } | undefined;

/** The length of a window opening at `time`: the period's, chosen when its first window opens. */
function windowLength(time: number, periodMs: number): number {
	if (windowPlan && time < windowPlan.periodEnd && windowPlan.periodEnd - periodMs <= time) return windowPlan.length;
	const length = historyKept() ? historyWindowMs(periodMs) : periodMs;
	windowPlan = { periodEnd: (Math.floor(time / periodMs) + 1) * periodMs, length };
	return length;
}

/** Reports received and not yet taken by a cycle, and those dropped because no cycle took them in time. */
export function waitingAnalytics(): { windows: number; rows: number; droppedReports: number } {
	return { windows: waitingWindows.windows, rows: waitingWindows.rows, droppedReports: waitingWindows.droppedReports };
}

interface GatheredPeriod {
	start: number;
	end: number;
	// of its windows
	length: number;
	// its sink is the history store
	store: boolean;
	// whether its windows are added up into rows: for the table, or for the listeners there were when it began
	listened: boolean;
	// performance.now() when a cycle first met it: it also ends a period's length after, for a clock that holds still
	opened: number;
	windows: number;
	reports: number;
	first: number;
	last: number;
	// the rows of its only window; from a second one on, `sums`
	single?: WindowRow[];
	sums?: Map<string, { labels: Record<string, any>; state: SeriesState }>;
	// with the store: its last window's entry, which the period work appends with the main thread's own rows
	lastEntry?: Cycle;
	lastWindow?: ReportedWindow;
}

let gathering: GatheredPeriod | undefined;
let workedThrough: number | undefined;
// the end of the newest period an elapsed close worked before the clock reached it
let measuredThrough: number | undefined;
let lastTableRowTime = -Infinity;

function gatheredPeriod(start: number, periodMs: number, length: number): GatheredPeriod {
	if (gathering?.start === start) return gathering;
	return (gathering = emptyPeriod(start, periodMs, length));
}

function emptyPeriod(start: number, periodMs: number, length: number): GatheredPeriod {
	const store = historyTakesCycle();
	return {
		start,
		end: start + periodMs,
		length,
		store,
		listened: !store || analyticsAggregateListeners.length > 0,
		opened: performance.now(),
		windows: 0,
		reports: 0,
		first: start,
		last: start,
	};
}

/**
 * A store entry's key: its window's start, or just past the newest hdb_analytics row so that row stays below the
 * cutover. A period worked after the switch from the table can end before that row, whose id was minted when an earlier
 * period was worked; its entry then lands in a later period.
 */
function storeKey(start: number): number {
	return lastTableRowTime < start ? start : nextDouble(lastTableRowTime);
}

function addRows(sums: Map<string, { labels: Record<string, any>; state: SeriesState }>, rows: WindowRow[]) {
	for (const { key, row, histogram, flags, weights } of rows) {
		const state = stateFromRow(row, histogram, flags, weights);
		const sum = sums.get(key);
		if (sum) addWindow(sum.state, state);
		else {
			const labels: Record<string, any> = {};
			for (const attribute of SERIES_ATTRIBUTES) if (row[attribute] !== undefined) labels[attribute] = row[attribute];
			// copied: the first window's histogram may still be in an entry that is not appended yet
			sums.set(key, { labels, state: addWindow(newState(), state) });
		}
	}
}

function addToPeriod(period: GatheredPeriod, window: ReportedWindow, rows: WindowRow[]): void {
	if (!period.reports) period.first = window.first;
	period.reports += window.reports;
	period.last = window.last;
	period.windows++;
	if (!period.listened) return;
	if (period.windows === 1) {
		period.single = rows;
		return;
	}
	if (period.single) {
		period.sums = new Map();
		addRows(period.sums, period.single);
		period.single = undefined;
	}
	addRows(period.sums, rows);
}

async function storeWindow(cycle: Cycle, window: ReportedWindow): Promise<void> {
	if (!(await appendHistoryWindow(cycle))) waitingWindows.drop(window, WINDOW_NOT_STORED);
}

/** A window that is over: into its period, and with the store, its entry, unless it is the period's last. */
async function takeWindow(window: ReportedWindow, periodMs: number): Promise<void> {
	const period = gatheredPeriod(window.periodStart, periodMs, window.end - window.start);
	let rows: WindowRow[];
	try {
		rows = window.aggregate.windowRows(window.aggregate.finish(), window.last);
	} catch (error) {
		// taken once: its rows are never stored twice
		waitingWindows.drop(window, 'An analytics aggregation cycle failed');
		throw error;
	}
	addToPeriod(period, window, rows);
	if (!period.store) return;
	const cycle: Cycle = { rows, min: storeKey(window.start) };
	if (window.end < period.end) await storeWindow(cycle, window);
	else {
		// a clock that held still can close the period's last window more than once
		if (period.lastEntry) await storeWindow(period.lastEntry, period.lastWindow);
		period.lastEntry = cycle;
		period.lastWindow = window;
	}
}

/**
 * Works the period gathered if it ended by `boundary`, or, once the cycle has taken every window that was over when
 * it started at `startedAt`, if a period's length had passed by then since a cycle met it; then, once, the newest
 * period that ended by `boundary` with no window. Only a period ending at `now`'s boundary takes the main thread's own
 * measurements.
 */
async function workPeriodsBefore(
	boundary: number,
	periodMs: number,
	nowBoundary: number,
	startedAt?: number
): Promise<boolean> {
	let worked = false;
	if (gathering && (gathering.end <= boundary || startedAt - gathering.opened >= periodMs)) {
		const period = gathering;
		gathering = undefined;
		// a period an elapsed close worked is rolled up at the boundary the clock passes next
		workedThrough = Math.max(workedThrough, Math.min(period.end, nowBoundary));
		if (period.end > nowBoundary) measuredThrough = period.end;
		// ended by elapsed time: the clock holds still, and this is the period that ends now; its bucket is rolled up
		// once the clock passes its end, as reports still arrive into it
		await workPeriod(
			period,
			periodMs,
			period.end === nowBoundary || period.end > boundary,
			Math.min(period.end, nowBoundary)
		);
		worked = true;
	}
	if (boundary > workedThrough) {
		workedThrough = boundary;
		const length = historyKept() ? historyWindowMs(periodMs) : periodMs;
		const collect = boundary === nowBoundary && boundary !== measuredThrough;
		await workPeriod(emptyPeriod(boundary - periodMs, periodMs, length), periodMs, collect, boundary);
		worked = true;
	}
	return worked;
}

/** A failure is counted and the cycle goes on with the windows it took; it then rejects with the first failure. */
async function aggregation(periodMs: number): Promise<boolean> {
	const startedAt = performance.now();
	const now = getNextMonotonicTime();
	const nowBoundary = Math.floor(now / periodMs) * periodMs;
	const windows = waitingWindows.takeDue(now, periodMs, startedAt);
	workedThrough ??= Math.min(windows[0]?.periodStart ?? Infinity, nowBoundary);
	let worked = false;
	let failure: unknown;
	const attempt = async (step: () => Promise<unknown>) => {
		try {
			if ((await step()) === true) worked = true;
		} catch (error) {
			failure ??= error;
		}
	};
	for (const window of windows) {
		await attempt(() => workPeriodsBefore(window.periodStart, periodMs, nowBoundary));
		await attempt(() => takeWindow(window, periodMs));
	}
	await attempt(() => workPeriodsBefore(nowBoundary, periodMs, nowBoundary, startedAt));
	if (failure !== undefined) throw failure;
	return worked;
}

/**
 * Once per clock period: its rows to the table (or, with the store, only to the listeners), the aggregate listeners,
 * the main thread's own measurements, and with the store, the period's last entry, the rollups and maintenance. A
 * period worked once exit began (by the cycle in flight) stores what it has, and calls and measures nothing.
 */
async function workPeriod(period: GatheredPeriod, periodMs: number, collect: boolean, through: number): Promise<void> {
	historyCycle = period.store
		? (period.lastEntry ??= { rows: [], min: storeKey(period.end - period.length) })
		: undefined;
	try {
		await periodRowsAndMeasurements(period, periodMs, collect && !analyticsExiting);
	} finally {
		const cycle = historyCycle;
		historyCycle = undefined;
		if (cycle && !(await writeHistoryPeriod(cycle, through)) && period.lastWindow)
			waitingWindows.drop(period.lastWindow, WINDOW_NOT_STORED);
	}
}

async function periodRowsAndMeasurements(period: GatheredPeriod, periodMs: number, collect: boolean): Promise<void> {
	if (collect) activeMetrics?.beginCollection();
	const analyticsTable = getAnalyticsTable();
	const taskQueueLatency =
		collect &&
		(async () => {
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
	// its only window's rows, copied where its store entry holds them too, or its windows added up into the rows the
	// period's reports fold to
	const rows: CycleRow[] = !period.single
		? []
		: period.store || period.length < periodMs
			? period.single.map((cycleRow) => ({ ...cycleRow, row: { ...cycleRow.row, period: periodMs } }))
			: period.single;
	if (period.sums) {
		for (const { labels, state } of period.sums.values()) {
			const summed = periodRowState(state, periodMs);
			rows.push({ row: stateToRow(summed, { ...labels }), histogram: summed.histogram });
		}
	}
	// with the store, the report rows are already in its entries
	try {
		if (!period.store) for (const { row, histogram } of rows) storeMetric(analyticsTable, row, histogram);
	} catch (error) {
		waitingWindows.drop(period, 'An analytics aggregation cycle failed');
		throw error;
	}
	const hasUpdates = period.reports > 0;
	if (rows.length && analyticsAggregateListeners.length && !analyticsExiting) {
		// each listener its own iterator over rows no later period reuses
		const delivered = rows.map(({ row }) => row);
		for (const listener of analyticsAggregateListeners) callListener(listener, 'aggregate', delivered.values());
	}
	// once a cycle, for the period that ends at its boundary: periods a stall left behind are worked without them, so the
	// next measurement covers the whole time since the last
	if (collect) {
		const now = Date.now();
		const { idle, active } = (globalThis as any).Bun
			? { idle: 0, active: 0 }
			: (performance as any).eventLoopUtilization();
		// don't record boring entries
		if (hasUpdates || active * 10 > idle) {
			const latency = await taskQueueLatency;
			if (analyticsExiting) return;
			const value = {
				metric: METRIC.MAIN_THREAD_UTILIZATION,
				idle: idle - lastIdle,
				active: active - lastActive,
				taskQueueLatency: latency,
				time: now,
				...process.memoryUsage(),
			};
			storeCollectedMetric(analyticsTable, value);
		}
		lastIdle = idle;
		lastActive = active;
		if (analyticsExiting) return;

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
		currentResourceUsage.period = lastResourceUsage.time ? now - lastResourceUsage.time : periodMs;
		currentResourceUsage.cpuUtilization = calculateCPUUtilization(currentResourceUsage, currentResourceUsage.period);
		const cruMetric = {
			metric: METRIC.RESOURCE_USAGE,
			...currentResourceUsage,
		};
		storeCollectedMetric(analyticsTable, cruMetric);
		lastResourceUsage = resourceUsage;

		// `system` is set as non-enumerable on the object returned by getDatabases() so most
		// callers skip it; for analytics we want it included, so build a view where it's enumerable.
		const databases = getDatabasesIncludingSystem();

		// database-size & table-size metrics
		storeDBSizeMetrics(analyticsTable, databases);

		// database storage volume metrics
		await storeVolumeMetrics(analyticsTable, databases);
		if (analyticsExiting) return;

		// rocksdb engine stats (only for RocksDB-backed databases)
		const rocksDBPeriod = lastRocksDBStatsTime ? now - lastRocksDBStatsTime : undefined;
		storeRocksDBStatsMetrics(analyticsTable, databases, now, rocksDBPeriod);
		// a sweep a throw cut short is not complete, so it hides no gauge it did not reach
		activeMetrics?.endCollection();
		pruneRocksDBStatsCache(databases);
		lastRocksDBStatsTime = now;

		// node storage metric (total HDB directory size), measured by the walk an earlier cycle started
		storeNodeStorageMetric(analyticsTable);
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

const DESCRIBE_ANALYTICS_TYPE = 'analytics-describe';

/**
 * Declares a metric's label names, unit and description for `/metrics` and `describe_metric`. Throws a `TypeError` for
 * an invalid declaration. The main thread decides, and logs a warning for a declaration it refuses: the metric was
 * declared differently first, or `/metrics` already reported it.
 */
export function describeAnalytics(metric: string, declaration: AnalyticsDeclaration): void {
	declareMetric(metric, declaration);
}

/**
 * `describeAnalytics` for a metric Harper records in `shape`, whose unit-suffixed names are then reserved like core
 * built-ins'.
 */
export function describeBuiltInAnalytics(
	metric: string,
	declaration: AnalyticsDeclaration,
	shape: BuiltInShape = 'histogram'
): void {
	declareMetric(metric, declaration, shape);
}

// The test registeredOperations.ts's mainThreadReachable() makes, inlined: importing that module here changes when
// config loads relative to analyticsEnabled.
const spawnedByMain = Array.isArray(workerData?.mainThreadOperations);
let unreachableLogged = false;
function declareMetric(metric: string, declaration: AnalyticsDeclaration, builtIn?: BuiltInShape) {
	const normalized = normalizeDeclaration(metric, declaration);
	if (!parentPort) declareOnMain(metric, normalized, builtIn);
	// on the port analytics reports use, so it reaches main before this thread's next report
	else if (spawnedByMain)
		parentPort.postMessage({ type: DESCRIBE_ANALYTICS_TYPE, metric, declaration: normalized.declaration, builtIn });
	else if (!unreachableLogged) {
		unreachableLogged = true;
		log.debug?.(`Analytics declarations from thread ${threadId} do not reach /metrics: main did not start this thread`);
	}
}

function declareOnMain(metric: string, declaration: MetricDeclaration, builtIn?: BuiltInShape) {
	metricDeclarations.declare(metric, declaration, activeMetrics, builtIn);
}

if (!parentPort) {
	onMessageByType(ANALYTICS_REPORT_TYPE, recordAnalytics);
	onMessageByType(DESCRIBE_ANALYTICS_TYPE, ({ metric, declaration, builtIn }) => {
		try {
			declareOnMain(
				metric,
				normalizeDeclaration(metric, declaration),
				builtIn === 'histogram' || builtIn === 'sum' ? builtIn : undefined
			);
		} catch (error) {
			log.warn?.(`Analytics metric '${metric}' could not be declared:`, error);
		}
	});
}
let scheduledTasksRunning;
let schedulerStopped = false;
let aggregationTimer: ReturnType<typeof setTimeout> | undefined;
let aggregateRetentionMs: number | undefined;
// a tick runs this long after a window's end, so the clock reports arrive by has passed it
const TICK_LAG = 25;

function startScheduledTasks() {
	scheduledTasksRunning = true;
	void clearStoredReports();
	if (configureAggregation()) scheduleAggregation();
}

/** The aggregation period, and what its windows need before the first is kept. Whether there is a period. */
function configureAggregation(): boolean {
	nodeStorageInterval = envGet(CONFIG_PARAMS.ANALYTICS_STORAGEINTERVAL) ?? DEFAULT_STORAGE_INTERVAL;
	cyclePeriod = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) * 1000;
	if (!(cyclePeriod > 0)) return false;
	aggregateRetentionMs = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATERETENTIONMS) ?? AGGREGATE_EXPIRATION;
	// the store's first entry after a switch is keyed past the rows an earlier process wrote too
	try {
		const newest = newestLocalRowTime(getAnalyticsTable().primaryStore, getHostNodeId(server.hostname));
		if (newest > lastTableRowTime) lastTableRowTime = newest;
	} catch (error) {
		log.warn?.('Unable to read the newest analytics row', error);
	}
	return true;
}

/** The next cycle, just after the next end of the window now open, or of the windows the next period would have. */
function scheduleAggregation(): void {
	if (analyticsExiting || schedulerStopped || !(cyclePeriod > 0)) return;
	const now = getNextMonotonicTime();
	const length = waitingWindows.openLength ?? (historyKept() ? historyWindowMs(cyclePeriod) : cyclePeriod);
	// at least a few ticks' lag: a clock that holds still just before a boundary would otherwise re-run it at once
	const delay = Math.max((Math.floor(now / length) + 1) * length - now + TICK_LAG, Math.min(4 * TICK_LAG, length / 2));
	aggregationTimer = setTimeout(tickAggregation, Math.min(delay, MAX_SET_TIMEOUT_MS)).unref();
}

async function tickAggregation(): Promise<void> {
	aggregationTimer = undefined;
	try {
		const worked = await runAggregationCycle(analyticsDelay, cyclePeriod);
		// 0 means "keep forever" — skip aggregate cleanup, matching storageInterval: 0 convention. Not awaited: its first
		// pass compacts, which must not hold back the next window's entry
		if (worked && aggregateRetentionMs && !analyticsExiting)
			void cleanupTable('aggregate', () => cleanupExpiredAnalytics(getAnalyticsTable(), aggregateRetentionMs));
	} catch (error) {
		log.warn?.('Analytics aggregation failed', error);
	} finally {
		scheduleAggregation();
	}
}

/**
 * Stops the scheduled cycles for the rest of the process, so a test drives every cycle itself: a tick takes the windows
 * a test is building, and sets the period length to the configured one.
 */
export function stopScheduledAggregationForTests(): void {
	schedulerStopped = true;
	clearTimeout(aggregationTimer);
	aggregationTimer = undefined;
}

/**
 * Forgets the newest hdb_analytics row and the window length chosen for the last report's period, as a new process on
 * an empty table: a test's new store keys its entries by their windows, and reports it seeds into a past period open
 * windows of the length the store now gives.
 */
export function forgetAggregationForTests(): void {
	lastTableRowTime = -Infinity;
	windowPlan = undefined;
}

let totalBytesProcessed = 0;
const lastUtilizations = new Map();
const LOG_ANALYTICS = false; // TODO: Make this a config option if we really want this
let activeMetrics: Metrics | undefined;

export function metricsArmedForTests() {
	return activeMetrics !== undefined;
}

export function clearFullTextMetrics() {
	activeMetrics?.clearFullText();
}

export function scrapeMetrics(format: MetricsFormat, knownOperation: (name: string) => boolean) {
	if (!activeMetrics) {
		activeMetrics = new Metrics(knownOperation, metricDeclarations);
		onThreadExit((id: number) => activeMetrics.removeThread(id));
		onAnalyticsReport((threadId, rows, exited) => activeMetrics.report(threadId, rows, exited));
	}
	return activeMetrics.scrape(format);
}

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
	// A report once exit began is kept for the exit drain, not for a cycle: none runs.
	if (!scheduledTasksRunning) {
		if (!analyticsExiting) startScheduledTasks();
		else if (cyclePeriod === undefined) configureAggregation();
	}
	try {
		// With aggregation off no cycle would ever take a period, so nothing is kept for one.
		if (cyclePeriod > 0) waitingWindows.add(report, time, windowLength(time, cyclePeriod), cyclePeriod);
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
server.describeAnalytics = describeAnalytics;
