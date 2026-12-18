import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { RocksDatabase } from '@harperfast/rocksdb-js';
import { Packr } from 'msgpackr';
import { createStructon } from 'structon';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { parseDurationMs } from '../../utility/common_utils.ts';
import { SERIES_ATTRIBUTES } from './metadata.ts';
import {
	type Block,
	type DecodedBlock,
	type SeriesState,
	addPercentileColumns,
	decodeBlock,
	encodeBlock,
	foldState,
	newState,
	stateFromRow,
} from './historyBlock.ts';

const log = harperLogger.forComponent('analytics').conditional;

const HOUR = 3600000;
const DAY = 24 * HOUR;

export interface Tier {
	name: string;
	// epoch bucket length in ms; 0 for tier 1, which holds one entry per aggregation cycle
	period: number;
	retention: number;
	// target size of the tier's log files
	maxSize?: number;
}

export const DEFAULT_TIERS: Tier[] = [
	{ name: 'tier-1', period: 0, retention: 48 * HOUR },
	{ name: 'tier-600000', period: 600000, retention: 30 * DAY },
	{ name: 'tier-3600000', period: HOUR, retention: 365 * DAY },
];

export function tiersFrom(config: unknown): Tier[] {
	const tiers = DEFAULT_TIERS.map((tier) => ({ ...tier }));
	if (!Array.isArray(config)) return tiers;
	config.slice(0, tiers.length).forEach((entry, index) => {
		if (!entry || typeof entry !== 'object') return;
		if (index > 0 && Number.isFinite(entry.period) && entry.period > 0) {
			tiers[index].period = entry.period * 1000;
			tiers[index].name = 'tier-' + tiers[index].period;
		}
		const retention = parseDurationMs(entry.retention);
		if (retention > 0) tiers[index].retention = retention;
	});
	return tiers;
}

// Per metric, per entry; the rest fold into the metric's overflow series, which marks the block incomplete
export const MAX_SERIES_PER_ENTRY = 1000;
// Over the store's life; ids are never reclaimed in this release
export const MAX_SERIES_PER_METRIC = 10000;
export const MAX_METRICS = 4096;
export const OVERFLOW_PATH = '(other)';
const LOG_MAX_SIZE = 4 * 1024 * 1024;
// a rollup call folds at most this many buckets; the rest continue on the next cycle
export const MAX_BUCKETS_PER_ROLLUP = 64;
const LAST_SEEN_PERSIST_INTERVAL = HOUR;
const PURGE_INTERVAL = HOUR;
const NO_PREVIOUS = -1;
const ALL = Symbol('all blocks');
const NONE = Symbol('no blocks');

// every key is an array whose first element says what it is: ['s', id], ['m', metric], ['x', name]
const STRUCTURES_KEY = ['x', 'structures'];
const META_KEY = ['x', 'meta'];
const METRIC_KEY_PREFIX = 'm:';
const MIN_FIELD = '#min';
const MAX_FIELD = '#max';
const PREVIOUS_FIELD = '#prev';
const CONTINUOUS_FIELD = '#cont';

const Structon = createStructon(Packr) as unknown as typeof Packr;
const structuresPackr = new Packr({ useRecords: false, moreTypes: false });

export type Labels = Record<string, any>;

export interface Entry {
	key: number;
	// the lowest and highest hdb_analytics id the entry's cycles minted
	min: number;
	max: number;
	// the max id of the cycle that ran before the entry's first cycle, in the same process; NO_PREVIOUS after a start
	previous: number;
	// every source cycle followed the one before it
	continuous: boolean;
	metrics: string[];
	// decoded while the entry's bytes are current; undefined for a metric whose block could not be decoded
	blocks: Map<string, DecodedBlock | undefined>;
}

export interface CycleRow {
	row: Record<string, any>;
	distribution?: ArrayLike<any>;
}

export interface Cycle {
	rows: CycleRow[];
	min: number;
	max: number;
	previous: number | undefined;
}

interface MetricInfo {
	lastSeen: number;
	persistedLastSeen: number;
	attributes: [string, string][];
	attributeKey: string;
	seriesCount: number;
}

export function seriesKey(labels: Labels): string {
	const parts = [];
	for (const attribute of SERIES_ATTRIBUTES) {
		const value = labels[attribute];
		parts.push(typeof value === 'bigint' ? { bigint: String(value) } : (value ?? null));
	}
	return JSON.stringify(parts);
}

function labelsOf(row: Record<string, any>): Labels {
	const labels: Labels = {};
	for (const attribute of SERIES_ATTRIBUTES) if (row[attribute] !== undefined) labels[attribute] = row[attribute];
	return labels;
}

export class HistoryStore {
	readonly path: string;
	readonly tiers: Tier[];
	readonly db: RocksDatabase;
	closing = false;
	firstKey: number | undefined;
	#seriesById = new Map<number, Labels>();
	#seriesIdByKey = new Map<string, number>();
	#nextSeriesId = 1;
	#metrics = new Map<string, MetricInfo>();
	#encoder: any;
	#newest: (number | undefined)[] = [];
	#newestKnown: boolean[] = [];
	#lastPurge = 0;
	#warnedCap = new Set<string>();

	constructor(path: string, tiers: Tier[] = DEFAULT_TIERS) {
		this.path = path;
		this.tiers = tiers;
		const transactionLogOptions = {};
		for (const tier of tiers)
			transactionLogOptions[tier.name] = { retention: tier.retention, maxSize: tier.maxSize ?? LOG_MAX_SIZE };
		mkdirSync(dirname(path), { recursive: true });
		this.db = RocksDatabase.open(path, { transactionLogOptions } as any);
		this.#load();
		this.#rebuildLastSeen();
	}

	#load() {
		this.#seriesById.clear();
		this.#seriesIdByKey.clear();
		this.#metrics.clear();
		let maxId = 0;
		for (const { key, value } of this.db.getRange({ start: ['s'], end: ['t'] })) {
			if (!Array.isArray(key) || key[0] !== 's') continue;
			const id = key[1];
			this.#seriesById.set(id, value);
			this.#seriesIdByKey.set(seriesKey(value), id);
			if (id > maxId) maxId = id;
		}
		this.#nextSeriesId = maxId + 1;
		for (const { key, value } of this.db.getRange({ start: ['m'], end: ['n'] })) {
			if (!Array.isArray(key) || key[0] !== 'm') continue;
			const attributes = value?.attributes ?? [];
			this.#metrics.set(key[1], {
				lastSeen: value?.lastSeen ?? 0,
				persistedLastSeen: value?.lastSeen ?? 0,
				attributes,
				attributeKey: JSON.stringify(attributes),
				seriesCount: 0,
			});
		}
		for (const labels of this.#seriesById.values()) {
			const info = this.#metrics.get(labels.metric);
			if (info) info.seriesCount++;
		}
		this.firstKey = this.db.getSync(META_KEY)?.firstKey;
		this.#encoder = this.#newEncoder();
	}

	#newEncoder() {
		const db = this.db;
		return new Structon({
			structures: [],
			useRecords: false,
			maxOwnStructures: 1024,
			saveStructures(structures) {
				db.putSync(STRUCTURES_KEY, structuresPackr.pack(structures));
				return true;
			},
			getStructures() {
				const saved = db.getSync(STRUCTURES_KEY);
				return saved ? structuresPackr.unpack(saved) : undefined;
			},
		} as any);
	}

	// a restart must not drop a metric from a short `list_metrics` window, and `lastSeen` is persisted only hourly
	#rebuildLastSeen() {
		const since = Date.now() - LAST_SEEN_PERSIST_INTERVAL * 2;
		for (const entry of this.#readEntries(0, since, NONE)) {
			for (const metric of entry.metrics) {
				const info = this.#metrics.get(metric);
				if (info && entry.key > info.lastSeen) info.lastSeen = entry.key;
			}
		}
	}

	labels(id: number): Labels | undefined {
		return this.#seriesById.get(id);
	}

	hasMetric(metric: string): boolean {
		return this.#metrics.has(metric);
	}

	metricNames(): IterableIterator<string> {
		return this.#metrics.keys();
	}

	lastSeen(metric: string): number | undefined {
		return this.#metrics.get(metric)?.lastSeen;
	}

	attributes(metric: string): [string, string][] | undefined {
		return this.#metrics.get(metric)?.attributes;
	}

	/**
	 * Entries of a tier with key ≥ start, in key order (keys strictly increase within a tier). The blocks asked for are
	 * decoded before the iterator moves on, so nothing holds the log's bytes past that.
	 */
	*#readEntries(
		tierIndex: number,
		start: number,
		decode: string | typeof ALL | typeof NONE,
		histograms = true
	): Generator<Entry> {
		const iterator = this.db.useLog(this.tiers[tierIndex].name).query({ start });
		try {
			for (const { timestamp, data } of iterator as Iterable<{ timestamp: number; data: Buffer }>) {
				let record;
				try {
					record = this.#encoder.decode(data);
				} catch (error) {
					log.warn?.(`Skipping an analytics history entry that could not be decoded`, error);
					continue;
				}
				// a read of one metric never lists the others
				const metrics = [];
				if (typeof decode !== 'string') {
					for (const field of Object.keys(record)) {
						if (field.startsWith(METRIC_KEY_PREFIX)) metrics.push(field.slice(METRIC_KEY_PREFIX.length));
					}
				}
				const blocks = new Map<string, DecodedBlock | undefined>();
				for (const metric of decode === ALL ? metrics : decode === NONE ? [] : [decode]) {
					const bytes = record[METRIC_KEY_PREFIX + metric];
					if (!bytes) continue;
					try {
						blocks.set(metric, decodeBlock(bytes, histograms));
					} catch (error) {
						log.warn?.(`Analytics history block for '${metric}' could not be decoded`, error);
						blocks.set(metric, undefined);
					}
				}
				yield {
					key: timestamp,
					min: record[MIN_FIELD],
					max: record[MAX_FIELD],
					previous: record[PREVIOUS_FIELD],
					continuous: record[CONTINUOUS_FIELD] === 1,
					metrics,
					blocks,
				};
			}
		} finally {
			(iterator as any).close?.();
		}
	}

	/** Entries of a tier from `start`, with `metric`'s block decoded (its histograms only if asked for). */
	entries(tierIndex: number, start: number, metric: string, histograms = true): Generator<Entry> {
		return this.#readEntries(tierIndex, start, metric, histograms);
	}

	newestKey(tierIndex: number): number | undefined {
		if (this.#newestKnown[tierIndex]) return this.#newest[tierIndex];
		const committed = this.db.useLog(this.tiers[tierIndex].name).getLastCommitted?.();
		let newest: number | undefined = committed?.transaction?.timestamp;
		if (newest === undefined) {
			const tier = this.tiers[tierIndex];
			// probe back from now in growing windows, so a restart does not read a whole tier forward
			const now = Date.now();
			for (let window = Math.max(tier.period, 60000) * 4; ; window *= 4) {
				const start = window >= tier.retention * 2 ? 0 : now - window;
				const iterator = this.db.useLog(tier.name).query({ start });
				try {
					for (const { timestamp } of iterator as Iterable<{ timestamp: number }>) newest = timestamp;
				} finally {
					(iterator as any).close?.();
				}
				if (newest !== undefined || start === 0) break;
			}
		}
		this.#newest[tierIndex] = newest;
		this.#newestKnown[tierIndex] = true;
		return newest;
	}

	/** Writes one aggregation cycle as a tier-1 entry. */
	async writeCycle(cycle: Cycle): Promise<void> {
		if (!cycle.rows.length || !(cycle.min > 0)) return;
		const budget = new EventLoopBudget();
		const byMetric = new Map<string, Map<string, { labels: Labels; state: SeriesState }>>();
		for (const { row, distribution } of cycle.rows) {
			const metric = row.metric;
			if (typeof metric !== 'string') continue;
			let series = byMetric.get(metric);
			if (!series) byMetric.set(metric, (series = new Map()));
			const labels = labelsOf(row);
			const key = seriesKey(labels);
			const state = stateFromRow(row, distribution);
			const existing = series.get(key);
			if (existing) foldState(existing.state, state);
			else series.set(key, { labels, state });
		}
		const staged = new Staged();
		const fields: Record<string, any> = {};
		for (const [metric, series] of byMetric) {
			const block = this.#prepareBlock(metric, series.values(), staged, cycle.min, cycle.rows);
			if (block) fields[METRIC_KEY_PREFIX + metric] = encodeBlock(block);
			const pause = budget.pause();
			if (pause) await pause;
		}
		const previous = cycle.previous ?? NO_PREVIOUS;
		await this.#append(0, cycle.min, cycle.min, cycle.max, previous, true, fields, staged);
		if (this.firstKey === undefined) {
			this.firstKey = cycle.min;
			this.db.putSync(META_KEY, { firstKey: cycle.min });
		}
	}

	/** Series states of one metric for one entry: ids for new series, the caps, the catalog. */
	#prepareBlock(
		metric: string,
		series: Iterable<{ labels: Labels; state: SeriesState }>,
		staged: Staged,
		time: number,
		rows?: CycleRow[]
	): Block | undefined {
		let info = this.#metrics.get(metric) ?? staged.metrics.get(metric);
		if (!info) {
			if (this.#metrics.size + staged.metrics.size >= MAX_METRICS) {
				this.#warnOnce(`metrics`, `Analytics history keeps at most ${MAX_METRICS} metrics; '${metric}' is left out`);
				return undefined;
			}
			info = { lastSeen: 0, persistedLastSeen: 0, attributes: [], attributeKey: '[]', seriesCount: 0 };
			staged.metrics.set(metric, info);
		}
		let incomplete = false;
		let entries = [...series];
		let overflow: SeriesState | undefined;
		if (entries.length > MAX_SERIES_PER_ENTRY) {
			entries.sort((a, b) => observationsOf(b.state) - observationsOf(a.state));
			overflow = newState();
			for (const extra of entries.slice(MAX_SERIES_PER_ENTRY - 1)) foldState(overflow, extra.state);
			entries = entries.slice(0, MAX_SERIES_PER_ENTRY - 1);
			incomplete = true;
		}
		const ids: number[] = [];
		const states: SeriesState[] = [];
		for (const { labels, state } of entries) {
			let id = this.#seriesIdByKey.get(seriesKey(labels)) ?? staged.seriesIdByKey.get(seriesKey(labels));
			if (id === undefined) {
				if (info.seriesCount + staged.seriesCountFor(metric) >= MAX_SERIES_PER_METRIC) {
					this.#warnOnce(
						`series:${metric}`,
						`Analytics history keeps at most ${MAX_SERIES_PER_METRIC} series of '${metric}'; new ones are counted in '${OVERFLOW_PATH}'`
					);
					overflow = overflow ? foldState(overflow, state) : foldState(newState(), state);
					incomplete = true;
					continue;
				}
				id = this.#stageSeries(labels, staged);
			}
			ids.push(id);
			states.push(state);
		}
		if (overflow) {
			const labels = { metric, path: OVERFLOW_PATH };
			const key = seriesKey(labels);
			const id = this.#seriesIdByKey.get(key) ?? staged.seriesIdByKey.get(key) ?? this.#stageSeries(labels, staged);
			const index = ids.indexOf(id);
			if (index >= 0) foldState(states[index], overflow);
			else {
				ids.push(id);
				states.push(overflow);
			}
		}
		if (rows) this.#stageCatalog(metric, info, rows, time, staged);
		// every block carries its percentiles, so a read that does not fold never decodes a histogram
		for (const state of states) addPercentileColumns(state);
		return { incomplete, ids, states };
	}

	#stageSeries(labels: Labels, staged: Staged): number {
		const id = this.#nextSeriesId + staged.series.size;
		staged.series.set(id, labels);
		staged.seriesIdByKey.set(seriesKey(labels), id);
		return id;
	}

	#stageCatalog(metric: string, info: MetricInfo, rows: CycleRow[], time: number, staged: Staged) {
		// the attributes describe_metric reports: today it describes a stored row, whose id is an array
		const attributes: [string, string][] = [...info.attributes];
		const known = new Set(attributes.map(([name]) => name));
		const add = (name: string, type: string) => {
			if (!known.has(name)) {
				known.add(name);
				attributes.push([name, type]);
			}
		};
		if (!known.has('id')) add('id', 'object');
		for (const { row } of rows) {
			if (row.metric !== metric) continue;
			for (const name in row) {
				if (row[name] != null && name !== 'distribution') add(name, typeof row[name]);
			}
		}
		const attributeKey = JSON.stringify(attributes);
		const lastSeenDue = time - info.persistedLastSeen >= LAST_SEEN_PERSIST_INTERVAL;
		staged.catalog.set(metric, {
			info,
			lastSeen: time,
			attributes,
			attributeKey,
			persist: attributeKey !== info.attributeKey || lastSeenDue || !this.#metrics.has(metric),
		});
	}

	/**
	 * Definitions first, synced, then the entry: a log entry readable after a crash never references a series or a
	 * structure that was not durable before it was appended.
	 */
	async #append(
		tierIndex: number,
		key: number,
		min: number,
		max: number,
		previous: number,
		continuous: boolean,
		fields: Record<string, any>,
		staged: Staged
	): Promise<void> {
		const newest = this.newestKey(tierIndex);
		if (newest !== undefined && key <= newest) {
			// keys strictly increase within a tier, so a reader can stop at the first one past its window
			key = nextDouble(newest);
		}
		const record: Record<string, any> = {};
		record[MIN_FIELD] = min;
		record[MAX_FIELD] = max;
		record[PREVIOUS_FIELD] = previous;
		record[CONTINUOUS_FIELD] = continuous ? 1 : 0;
		for (const field of Object.keys(fields).sort()) record[field] = fields[field];
		let defined = false;
		try {
			for (const [id, labels] of staged.series) {
				this.db.putSync(['s', id], labels);
				defined = true;
			}
			for (const [metric, change] of staged.catalog) {
				if (!change.persist) continue;
				this.db.putSync(['m', metric], { lastSeen: change.lastSeen, attributes: change.attributes });
				defined = true;
			}
			const structuresBefore = this.#encoder.typedStructs?.length ?? 0;
			// the encoder reuses its output buffer
			const encoded = Buffer.from(this.#encoder.encode(record));
			if ((this.#encoder.typedStructs?.length ?? 0) !== structuresBefore) defined = true;
			if (defined) await this.db.syncWal();
			this.#applyStaged(staged);
			await this.db.transaction(async (transaction: any, attempt: number) => {
				if (attempt > 1 && transaction.logWritten?.()) return;
				transaction.setTimestamp(key);
				transaction.useLog(this.tiers[tierIndex].name).addEntry(encoded);
			});
		} catch (error) {
			// in-memory ids and structures may now be ahead of what is durable; take both from the store again
			this.#load();
			throw error;
		}
		this.#newest[tierIndex] = key;
		this.#newestKnown[tierIndex] = true;
	}

	#applyStaged(staged: Staged) {
		for (const [id, labels] of staged.series) {
			this.#seriesById.set(id, labels);
			this.#seriesIdByKey.set(seriesKey(labels), id);
			if (id >= this.#nextSeriesId) this.#nextSeriesId = id + 1;
		}
		for (const [metric, info] of staged.metrics) this.#metrics.set(metric, info);
		for (const [, labels] of staged.series) {
			const info = this.#metrics.get(labels.metric);
			if (info) info.seriesCount++;
		}
		for (const [, change] of staged.catalog) {
			const { info } = change;
			if (change.lastSeen > info.lastSeen) info.lastSeen = change.lastSeen;
			info.attributes = change.attributes;
			info.attributeKey = change.attributeKey;
			if (change.persist) info.persistedLastSeen = change.lastSeen;
		}
	}

	/**
	 * Folds tier n into tier n+1. The next bucket follows the newest tier-(n+1) entry, so a restart neither skips a
	 * bucket nor folds one twice; a bucket is folded only once tier n holds an entry at or past its end.
	 */
	async rollup(tierIndex: number): Promise<number> {
		const target = this.tiers[tierIndex + 1];
		const period = target.period;
		const budget = new EventLoopBudget();
		let folded = 0;
		while (folded < MAX_BUCKETS_PER_ROLLUP && !this.closing) {
			const newest = this.newestKey(tierIndex + 1);
			const from = newest === undefined ? 0 : newest + period;
			let bucketStart: number | undefined;
			let closed = false;
			const sources: Entry[] = [];
			for (const entry of this.#readEntries(tierIndex, from, ALL)) {
				if (bucketStart === undefined) bucketStart = Math.floor(entry.key / period) * period;
				if (entry.key >= bucketStart + period) {
					closed = true;
					break;
				}
				sources.push(entry);
			}
			if (!closed || !sources.length) break;
			await this.#writeRollup(tierIndex + 1, bucketStart, sources, budget);
			folded++;
		}
		return folded;
	}

	async #writeRollup(tierIndex: number, bucketStart: number, sources: Entry[], budget: EventLoopBudget) {
		const byMetric = new Map<string, { incomplete: boolean; series: Map<number, SeriesState> }>();
		let continuous = sources[0].continuous;
		for (let i = 0; i < sources.length; i++) {
			const source = sources[i];
			if (i > 0 && (!source.continuous || source.previous !== sources[i - 1].max)) continuous = false;
			for (const [metric, block] of source.blocks) {
				if (!block) {
					// a source block that cannot be read is not folded, so the bucket cannot vouch for that cycle
					continuous = false;
					continue;
				}
				let folding = byMetric.get(metric);
				if (!folding) byMetric.set(metric, (folding = { incomplete: false, series: new Map() }));
				if (block.incomplete) folding.incomplete = true;
				block.ids.forEach((id, index) => {
					const existing = folding.series.get(id);
					if (existing) foldState(existing, block.states[index]);
					else folding.series.set(id, block.states[index]);
				});
				const pause = budget.pause();
				if (pause) await pause;
			}
		}
		const folded = new Map<string, { incomplete: boolean; series: { labels: Labels; state: SeriesState }[] }>();
		for (const [metric, folding] of byMetric) {
			const series = [];
			for (const [id, state] of folding.series) {
				const labels = this.#seriesById.get(id);
				if (labels) series.push({ labels, state });
			}
			folded.set(metric, { incomplete: folding.incomplete, series });
		}
		const last = sources[sources.length - 1];
		await this.writeFolded(tierIndex, bucketStart, sources[0].min, last.max, sources[0].previous, continuous, folded);
	}

	/** Writes an entry of already folded series, as the rollup does. */
	async writeFolded(
		tierIndex: number,
		key: number,
		min: number,
		max: number,
		previous: number,
		continuous: boolean,
		byMetric: Map<string, { incomplete?: boolean; series: { labels: Labels; state: SeriesState }[] }>
	): Promise<void> {
		const budget = new EventLoopBudget();
		const staged = new Staged();
		const fields: Record<string, any> = {};
		for (const [metric, folding] of byMetric) {
			const block = this.#prepareBlock(metric, folding.series, staged, key);
			if (!block) continue;
			if (folding.incomplete) block.incomplete = true;
			fields[METRIC_KEY_PREFIX + metric] = encodeBlock(block);
			const pause = budget.pause();
			if (pause) await pause;
		}
		await this.#append(tierIndex, key, min, max, previous, continuous, fields, staged);
	}

	/** After each cycle: a flush moves every log's flushed position (log-only commits leave nothing to flush otherwise),
	 * and retention runs only on open and on purgeLogs(). */
	async maintain(now = Date.now()): Promise<void> {
		await this.db.flush();
		if (now - this.#lastPurge >= PURGE_INTERVAL) {
			this.#lastPurge = now;
			this.db.purgeLogs();
		}
	}

	#warnOnce(key: string, message: string) {
		if (this.#warnedCap.has(key)) return;
		this.#warnedCap.add(key);
		harperLogger.forComponent('analytics').warn(message);
	}

	close(): Promise<void> | void {
		this.closing = true;
		return this.db.close();
	}
}

class Staged {
	series = new Map<number, Labels>();
	seriesIdByKey = new Map<string, number>();
	metrics = new Map<string, MetricInfo>();
	catalog = new Map<
		string,
		{ info: MetricInfo; lastSeen: number; attributes: [string, string][]; attributeKey: string; persist: boolean }
	>();
	seriesCountFor(metric: string): number {
		let count = 0;
		for (const labels of this.series.values()) if (labels.metric === metric) count++;
		return count;
	}
}

function observationsOf(state: SeriesState): number {
	const count = state.numbers.get('count');
	return count ? count.value * count.weight : 0;
}

const doubleView = new Float64Array(1);
const bitsView = new BigUint64Array(doubleView.buffer);
/** The next representable double above a positive value: the first id after a cycle's last one. */
export function nextDouble(value: number): number {
	doubleView[0] = value;
	bitsView[0] += 1n;
	return doubleView[0];
}
