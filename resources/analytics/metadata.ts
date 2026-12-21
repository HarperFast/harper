import { get as envGet } from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';

/**
 * Whether `hdb_analytics` replicates: unless `analytics.replicate` is `false`. A config without the key replicates;
 * 4.6 added it to new installs as `false`, but an in-place upgrade whose config already had an `analytics` block keeps
 * the block as it was.
 */
export function analyticsReplicates(): boolean {
	return envGet(CONFIG_PARAMS.ANALYTICS_REPLICATE) !== false;
}

export const METRIC = {
	FULL_TEXT: 'fulltext',
	TABLE_SIZE: 'table-size',
	DATABASE_SIZE: 'database-size',
	STORAGE_VOLUME: 'storage-volume',
	MAIN_THREAD_UTILIZATION: 'main-thread-utilization',
	RESOURCE_USAGE: 'resource-usage',
	UTILIZATION: 'utilization',
	NODE_STORAGE: 'node-storage',
	ROCKSDB_STATS: 'rocksdb-stats',
	ROCKSDB_TXNLOG_STATS: 'rocksdb-txnlog-stats',
	TRANSACTION_COMMIT_TIME: 'transaction-commit-time',
	WRITE_TRANSACTION_QUEUE_DEPTH: 'write-transaction-queue-depth',
	READ_TRANSACTION_QUEUE_DEPTH: 'read-transaction-queue-depth',
	EVENT_LOOP_DELAY: 'event-loop-delay',
	REQUEST_TIME: 'request-time',
	DURATION_BY_THREAD: 'duration-by-thread',
	SUBSCRIPTION_OVERFLOW: 'subscription-overflow',
} as const;

export type BuiltInMetricName = (typeof METRIC)[keyof typeof METRIC];

// A mean of per-sample peaks is not a peak, so peak-named measures fold with max.
export const MAX_MEASURE_NAME = /^max[A-Z]/;

/** The attributes that name a series; every other attribute of a row is a measure. */
export const SERIES_ATTRIBUTES = ['metric', 'path', 'method', 'type', 'thread', 'database', 'table', 'log', 'series'];

// How a measure folds across rows: the newest value, the maximum, a mean weighted by observations (`count`), or a
// mean over rows.
export const NEWEST = 0;
export const MAX = 1;
export const PER_OBSERVATION = 2;
export const PER_ROW = 3;
const measureKinds = new Map<string, number>();

export function measureKind(attribute: string): number {
	let kind = measureKinds.get(attribute);
	if (kind === undefined) {
		if (attribute === 'time' || attribute === 'node' || SERIES_ATTRIBUTES.includes(attribute)) kind = NEWEST;
		else if (MAX_MEASURE_NAME.test(attribute)) kind = MAX;
		else if (/^(mean|median|p\d+)$/.test(attribute)) kind = PER_OBSERVATION;
		else kind = PER_ROW;
		if (measureKinds.size < 4096) measureKinds.set(attribute, kind);
	}
	return kind;
}
