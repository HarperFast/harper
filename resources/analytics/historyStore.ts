import { constants, mkdirSync } from 'node:fs';
import { access, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RocksDatabase } from '@harperfast/rocksdb-js';
import { Packr } from 'msgpackr';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { parseDurationMs } from '../../utility/common_utils.ts';
import { ServerError } from '../../utility/errors/hdbError.ts';
import { isReadOnlyMode } from '../readOnlyMode.ts';
import { MAX_METRICS, MAX_SERIES_PER_METRIC, OVERFLOW_PATH, SERIES_ATTRIBUTES, seriesOverflows } from './metadata.ts';
export { MAX_SERIES_PER_METRIC, OVERFLOW_PATH } from './metadata.ts';
import type { Histogram } from './historyHistogram.ts';
import {
	type Block,
	type DecodedBlock,
	type SeriesState,
	MAX_BLOCK_SERIES,
	addPercentileColumns,
	decodeBlock,
	encodeBlock,
	foldState,
	addWindow,
	cloneState,
	mergeSeries,
	newState,
	periodRowState,
	stateFromRow,
} from './historyBlock.ts';

const log = harperLogger.forComponent('analytics').conditional;

const HOUR = 3600000;
const DAY = 24 * HOUR;

export interface Tier {
	// the tier's log. A log is purged by the retention of the tier that opens it, so no other tier may ever open it: the
	// name holds the tier's number as well as its period.
	name: string;
	// epoch bucket length in ms: a window's for the finest tier, the aggregation period's for the period tier
	period: number;
	retention: number;
	// target size of the tier's log files
	maxSize?: number;
	// the finest tier, finer than the aggregation period: its windows add up to periods (`addWindow`) when rolled up
	finest?: boolean;
}

interface TierOptions {
	// the aggregation period
	periodMs?: number;
	// equal to the period, there is no finest tier and the period tier is tier 0
	finestMs?: number;
	finestRetention?: unknown;
}

const tierName = (number: number, periodMs: number) => `tier-${number}-${periodMs}`;

/**
 * The store's tiers: the finest (when finer than the aggregation period), tier 1 (one entry per aggregation period,
 * `historyTiers[0]`), and the two coarse tiers. Each is named by its place and its period (`tier-<n>-<ms>`, and
 * `finest-<ms>` outside that numbering), so changing either starts that tier empty: a tier's entries are read and
 * rolled up by the length it has now, and kept by its own retention, never by another tier's.
 */
export function tiersFrom(
	config: unknown,
	{ periodMs = 60000, finestMs = 5000, finestRetention }: TierOptions = {}
): Tier[] {
	const coarse: Tier[] = [
		{ name: tierName(1, Math.max(0, periodMs)), period: Math.max(0, periodMs), retention: 48 * HOUR },
		{ name: tierName(2, 600000), period: 600000, retention: 30 * DAY },
		{ name: tierName(3, HOUR), period: HOUR, retention: 365 * DAY },
	];
	if (Array.isArray(config)) {
		config.slice(0, coarse.length).forEach((entry, index) => {
			if (!entry || typeof entry !== 'object') return;
			if (index > 0 && Number.isFinite(entry.period) && entry.period > 0) {
				coarse[index].period = entry.period * 1000;
				coarse[index].name = tierName(index + 1, coarse[index].period);
			}
			// RocksDB takes whole milliseconds
			const retention = Math.round(parseDurationMs(entry.retention));
			if (retention > 0) coarse[index].retention = retention;
		});
	}
	const tiers = coarse;
	if (finestMs > 0 && finestMs < periodMs) {
		const retention = Math.round(parseDurationMs(finestRetention));
		tiers.unshift({
			name: 'finest-' + finestMs,
			period: finestMs,
			retention: retention > 0 ? retention : Math.max(HOUR, 2 * periodMs),
			finest: true,
		});
	}
	// a tier keeps a bucket's entries until the next tier has rolled the bucket up, as the config validator requires
	for (let index = 0; index < tiers.length - 1; index++)
		tiers[index].retention = Math.max(tiers[index].retention, 2 * tiers[index + 1].period);
	return tiers;
}

export const DEFAULT_TIERS: Tier[] = tiersFrom(undefined);

// Per metric, per entry; the rest fold into the metric's overflow series
export const MAX_SERIES_PER_ENTRY = MAX_BLOCK_SERIES;
// Over the store's life, every metric together: the dictionary lives on the main thread, and is rebuilt there at open
export const MAX_SERIES = 100000;
const LOG_MAX_SIZE = 4 * 1024 * 1024;
// a rollup call folds at most this many buckets; the rest continue on the next cycle
export const MAX_BUCKETS_PER_ROLLUP = 64;
const LAST_SEEN_PERSIST_INTERVAL = HOUR;
const PURGE_INTERVAL = HOUR;
// real bytes, since a full disk still creates an empty file
const PROBE_SIZE = 64 * 1024;
const ALL = Symbol('all blocks');
const NONE = Symbol('no blocks');
// the keys alone: the record is not decoded at all
const KEYS = Symbol('keys');

// every key is an array whose first element says what it is: ['s', id], ['m', metric], ['x', name]
const META_KEY = ['x', 'meta'];

// An entry is a plain map of metric name to block bytes: no learned structures, so no dictionary beside the series and
// the catalog that an entry depends on, and nothing written when a cycle's set of metrics changes.
const entryPackr = new Packr({ useRecords: false, moreTypes: false });

type Labels = Record<string, any>;

export interface Entry {
	// a tier-1 entry: the first time its cycle minted; a rollup entry: its bucket's start
	key: number;
	metrics: string[];
	// decoded while the entry's bytes are current; undefined for a metric whose block could not be decoded
	blocks: Map<string, DecodedBlock | undefined>;
	// why the entry, or some of its blocks, could not be decoded; only a read of every block (a rollup) gets one
	damage?: unknown;
}

export interface CycleRow {
	row: Record<string, any>;
	// the series' bucket counts for the window, which the entry takes over
	histogram?: Histogram;
	// REPORT_ROW, SUMMED, UNBINNED (historyBlock.ts), and a summed row's samples per mean
	flags?: number;
	weights?: Record<string, number>;
}

export interface Cycle {
	rows: CycleRow[];
	// the entry's key: its window's start (or its period's, when the period is tier 0)
	min: number;
}

interface MetricInfo {
	lastSeen: number;
	persistedLastSeen: number;
	attributes: [string, string][];
	attributeKey: string;
	seriesCount: number;
}

/** A read cut off by shutdown, which the caller may retry against the restarted node. */
export function closingError(): ServerError {
	return new ServerError('Analytics history is closing; try again shortly', 503);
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
	// shutdown has begun: no new rollup slice starts, though the cycle in flight still writes its entry
	stopping = false;
	firstKey: number | undefined;
	#seriesById = new Map<number, Labels>();
	#seriesIdByKey = new Map<string, number>();
	#nextSeriesId = 1;
	#metrics = new Map<string, MetricInfo>();
	#newest: (number | undefined)[] = [];
	#newestKnown: boolean[] = [];
	#lastPurge = 0;
	#warnedCap = new Set<string>();
	#iterators = new Set<any>();
	// whether the cutover record is durable, and with it the entry it names
	#cutoverSealed = false;
	// definitions (series, catalog rows) written but not yet synced; an entry that follows syncs them
	#syncOwed = false;

	constructor(path: string, tiers: Tier[] = DEFAULT_TIERS) {
		this.path = path;
		this.tiers = tiers;
		const transactionLogOptions = {};
		for (const tier of tiers)
			transactionLogOptions[tier.name] = { retention: tier.retention, maxSize: tier.maxSize ?? LOG_MAX_SIZE };
		// a read-only node only reads a store a writable start left, so nothing writes to it while it is open
		const readOnly = isReadOnlyMode();
		if (!readOnly) mkdirSync(dirname(path), { recursive: true });
		this.db = RocksDatabase.open(path, { transactionLogOptions, readOnly } as any);
		try {
			// asked only here: a record this process wrote is readable before it is synced
			this.firstKey = this.db.getSync(META_KEY)?.firstKey;
			this.#cutoverSealed = this.firstKey !== undefined;
			this.#load();
			this.#rebuildLastSeen();
		} catch (error) {
			this.db.close();
			throw error;
		}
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
		if (!this.#cutoverSealed) this.firstKey = this.#oldestCycleKey();
	}

	#oldestCycleKey(): number | undefined {
		const iterator = this.db.useLog(this.tiers[0].name).query({ start: 0 });
		try {
			const step = iterator.next();
			return step.done ? undefined : step.value.timestamp;
		} finally {
			iterator.close();
		}
	}

	/**
	 * Records the cutover (`firstKey`: reads take hdb_analytics rows below it and the store from it on) once the flush
	 * has made tier 1 durable, so a power loss cannot keep the record and lose the entry it names. Until then the key is
	 * tier 1's oldest, which is everything the store holds: nothing is rolled up before the record is durable.
	 */
	async #sealCutover() {
		if (this.#cutoverSealed || this.firstKey === undefined) return;
		const cycles = this.db.useLog(this.tiers[0].name);
		// undefined until this process commits one
		const committed = cycles.getLastCommitted()?.endPosition;
		if (!committed) return;
		const flushed = cycles.getStats().lastFlushedPosition;
		if (
			flushed.sequence < committed.sequence ||
			(flushed.sequence === committed.sequence && flushed.offset < committed.offset)
		) {
			this.#warnOnce('seal', 'Analytics history is not rolled up until its first entries are synced to storage');
			return;
		}
		this.db.putSync(META_KEY, { firstKey: this.firstKey });
		await this.db.syncWal();
		this.#cutoverSealed = true;
	}

	// a restart must not drop a metric from a short `list_metrics` window, and `lastSeen` is persisted only hourly
	#rebuildLastSeen() {
		const since = (this.newestKey(0) ?? Date.now()) - LAST_SEEN_PERSIST_INTERVAL * 2;
		for (const entry of this.#readEntries(0, since, NONE)) {
			for (const metric of entry.metrics) {
				const info = this.#metrics.get(metric);
				if (info && entry.key > info.lastSeen) info.lastSeen = entry.key;
			}
		}
	}

	/** The index of the tier with one entry per aggregation period: 1 under a finest tier, else 0. */
	get periodTier(): number {
		return this.tiers[0].finest ? 1 : 0;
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
	 * decoded before the iterator moves on, so nothing holds the log's bytes past that. A read of one metric skips an
	 * entry it cannot decode it from, so a finer tier answers its span; a rollup (`ALL`, or the metrics to fold again) is
	 * told, as it writes for good what it folds.
	 */
	*#readEntries(
		tierIndex: number,
		start: number,
		decode: string | Set<string> | typeof ALL | typeof NONE | typeof KEYS,
		histograms = true,
		end = Infinity
	): Generator<Entry> {
		if (this.closing) throw closingError();
		const iterator = this.db.useLog(this.tiers[tierIndex].name).query({ start });
		this.#iterators.add(iterator);
		const toFold = decode === ALL || decode instanceof Set;
		try {
			nextEntry: for (;;) {
				// a reader can resume after close() has ended its iterator
				if (this.closing) throw closingError();
				const step = iterator.next();
				if (step.done) break;
				const { timestamp, data } = step.value as { timestamp: number; data: Buffer };
				// keys strictly increase within a tier, so nothing past `end` is decoded
				if (timestamp >= end) break;
				if (decode === KEYS) {
					yield { key: timestamp, metrics: [], blocks: new Map() };
					continue;
				}
				let record;
				try {
					record = entryPackr.unpack(data);
					if (!record || typeof record !== 'object' || Array.isArray(record))
						throw new RangeError('Analytics history entry is not a record');
				} catch (error) {
					if (toFold) {
						// definitions are durable before the entry that uses them, so this damage is the entry's own
						yield { key: timestamp, metrics: [], blocks: new Map(), damage: error };
					} else log.warn?.(`Skipping an analytics history entry that could not be decoded`, error);
					continue;
				}
				// a read of one metric never lists the others
				const metrics = typeof decode === 'string' ? [] : Object.keys(record);
				const blocks = new Map<string, DecodedBlock | undefined>();
				let damage: unknown;
				for (const metric of typeof decode === 'string' ? [decode] : decode === NONE ? [] : metrics) {
					if (decode instanceof Set && !decode.has(metric)) continue;
					try {
						const bytes = record[metric];
						if (bytes === undefined && !toFold) continue;
						blocks.set(metric, decodeBlock(bytes, histograms));
					} catch (error) {
						if (!toFold) {
							log.warn?.(`Analytics history block for '${metric}' could not be decoded`, error);
							continue nextEntry;
						}
						damage ??= error;
						blocks.set(metric, undefined);
					}
				}
				yield { key: timestamp, metrics, blocks, damage };
			}
		} finally {
			if (this.#iterators.delete(iterator)) iterator.close();
		}
	}

	entries(tierIndex: number, start: number, metric: string, histograms = true, end = Infinity): Generator<Entry> {
		return this.#readEntries(tierIndex, start, metric, histograms, end);
	}

	/** The key of the oldest entry a tier holds; nothing is decoded. */
	oldestKey(tierIndex: number): number | undefined {
		for (const entry of this.#readEntries(tierIndex, 0, KEYS)) return entry.key;
		return undefined;
	}

	/** Whether a tier holds an entry keyed in [from, to); nothing is decoded. */
	holds(tierIndex: number, from: number, to: number): boolean {
		for (const entry of this.#readEntries(tierIndex, from, KEYS)) return entry.key < to;
		return false;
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

	async writeCycle(cycle: Cycle): Promise<void> {
		if (!cycle.rows.length || !(cycle.min > 0)) return;
		const budget = new EventLoopBudget();
		const byMetric = new Map<
			string,
			{ series: Map<string, { labels: Labels; state: SeriesState }>; rows: CycleRow[] }
		>();
		// what cannot be stored costs its own metric this window, and no other
		const leftOut = new Map<string, unknown>();
		for (const cycleRow of cycle.rows) {
			const { row, histogram } = cycleRow;
			const metric = row.metric;
			if (typeof metric !== 'string') continue;
			let forMetric = byMetric.get(metric);
			if (!forMetric) byMetric.set(metric, (forMetric = { series: new Map(), rows: [] }));
			forMetric.rows.push(cycleRow);
			try {
				const labels = labelsOf(row);
				const key = seriesKey(labels);
				// a window is a period without a finest tier: stored as the period row, which coarser tiers fold as such
				const state = this.tiers[0].finest
					? stateFromRow(row, histogram, cycleRow.flags, cycleRow.weights)
					: stateFromRow(row, histogram);
				const existing = forMetric.series.get(key);
				// a copy: the row's histogram is the listeners' fold's too
				if (existing) existing.state = addWindow(cloneState(existing.state), state);
				else forMetric.series.set(key, { labels, state });
			} catch (error) {
				leftOut.set(metric, error);
			}
			const pause = budget.pause();
			if (pause) await pause;
		}
		const staged = new Staged();
		const fields: Record<string, any> = {};
		let periods = 1;
		for (const { series } of byMetric.values())
			for (const { state } of series.values()) if (state.rows > periods) periods = state.rows;
		for (const [metric, { series, rows }] of byMetric) {
			if (leftOut.has(metric)) continue;
			try {
				const block = await this.#prepareBlock(metric, series.values(), staged, cycle.min, budget, periods, rows);
				if (block) {
					const encoded = encodeBlock(block);
					this.#checkDefinitions(metric, staged);
					fields[metric] = encoded;
				}
			} catch (error) {
				staged.forget(metric);
				leftOut.set(metric, error);
			}
			const pause = budget.pause();
			if (pause) await pause;
		}
		if (leftOut.size) {
			const names = [...leftOut.keys()]
				.slice(0, 5)
				.map((name) => `'${name.length > 80 ? name.slice(0, 80) + '…' : name}'`);
			if (leftOut.size > names.length) names.push(`${leftOut.size - names.length} more`);
			log.warn?.(
				`Analytics history cannot encode ${names.join(', ')}; this window is stored without`,
				leftOut.values().next().value
			);
		}
		await this.#append(0, cycle.min, fields, staged);
	}

	/** Throws if a definition staged for the metric cannot be encoded, before `#append` puts any. */
	#checkDefinitions(metric: string, staged: Staged) {
		this.db.store.encodeKey(['m', metric]);
		for (const id of staged.newestIds(metric)) entryPackr.pack(staged.series.get(id));
	}

	async #prepareBlock(
		metric: string,
		series: Iterable<{ labels: Labels; state: SeriesState }>,
		staged: Staged,
		time: number,
		budget: EventLoopBudget,
		periods: number,
		rows?: CycleRow[]
	): Promise<Block | undefined> {
		let info = this.#metrics.get(metric) ?? staged.metrics.get(metric);
		if (!info) {
			if (this.#metrics.size + staged.metrics.size >= MAX_METRICS) {
				this.#warnOnce(`metrics`, `Analytics history keeps at most ${MAX_METRICS} metrics; '${metric}' is left out`);
				return undefined;
			}
			info = { lastSeen: 0, persistedLastSeen: 0, attributes: [], attributeKey: '[]', seriesCount: 0 };
			staged.metrics.set(metric, info);
		}
		let entries = [...series];
		let overflow: SeriesState | undefined;
		if (entries.length > MAX_SERIES_PER_ENTRY) {
			entries.sort((a, b) => observationsOf(b.state) - observationsOf(a.state));
			overflow = newState();
			for (const extra of entries.slice(MAX_SERIES_PER_ENTRY - 1)) {
				mergeSeries(overflow, extra.state, periods);
				const pause = budget.pause();
				if (pause) await pause;
			}
			entries = entries.slice(0, MAX_SERIES_PER_ENTRY - 1);
		}
		const ids: number[] = [];
		const states: SeriesState[] = [];
		for (const { labels, state } of entries) {
			let id = this.#seriesIdByKey.get(seriesKey(labels)) ?? staged.seriesIdByKey.get(seriesKey(labels));
			if (id === undefined) {
				const full = seriesOverflows(info.seriesCount + staged.seriesCountFor(metric))
					? `series:${metric}`
					: this.#seriesById.size + staged.series.size >= MAX_SERIES
						? 'series'
						: undefined;
				if (full) {
					this.#warnOnce(
						full,
						full === 'series'
							? `Analytics history keeps at most ${MAX_SERIES} series; each metric's new ones are counted in its '${OVERFLOW_PATH}' series`
							: `Analytics history keeps at most ${MAX_SERIES_PER_METRIC} series of '${metric}'; new ones are counted in '${OVERFLOW_PATH}'`
					);
					overflow = mergeSeries(overflow ?? newState(), state, periods);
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
			if (index >= 0) mergeSeries((states[index] = cloneState(states[index])), overflow, periods);
			else {
				ids.push(id);
				states.push(overflow);
			}
		}
		if (rows) await this.#stageCatalog(metric, info, rows, time, staged, budget);
		// every block carries its percentiles, so a read that does not fold never decodes a histogram
		for (const state of states) addPercentileColumns(state);
		return { ids, states };
	}

	#stageSeries(labels: Labels, staged: Staged): number {
		const id = this.#nextSeriesId + staged.series.size;
		staged.series.set(id, labels);
		staged.lastId = id;
		staged.seriesIdByKey.set(seriesKey(labels), id);
		staged.seriesCounts.set(labels.metric, staged.seriesCountFor(labels.metric) + 1);
		return id;
	}

	async #stageCatalog(
		metric: string,
		info: MetricInfo,
		rows: CycleRow[],
		time: number,
		staged: Staged,
		budget: EventLoopBudget
	) {
		// the attributes describe_metric reports, as it describes a stored row, whose id is an array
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
			for (const name in row) {
				if (row[name] != null) add(name, typeof row[name]);
			}
			const pause = budget.pause();
			if (pause) await pause;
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
	 * Definitions first, synced, then the entry: a log entry readable after a crash never references a series that was
	 * not durable before it was appended.
	 */
	async #append(tierIndex: number, key: number, fields: Record<string, any>, staged: Staged): Promise<number> {
		const newest = this.newestKey(tierIndex);
		if (newest !== undefined && key <= newest) {
			// keys strictly increase within a tier, so a reader can stop at the first one past its window
			key = nextDouble(newest);
		}
		const record: Record<string, any> = {};
		for (const field of Object.keys(fields).sort()) record[field] = fields[field];
		try {
			// owed from the first put: whatever this attempt defines stays in the memtable if it fails, so the next append
			// syncs it even when it defines nothing new. An id staged here and not applied is staged again, and put again,
			// by the next append that needs one.
			for (const [id, labels] of staged.series) {
				this.#syncOwed = true;
				this.db.putSync(['s', id], labels);
			}
			// the catalog is what tells a read the store holds a metric, so it is durable before the entry too
			for (const [metric, change] of staged.catalog) {
				if (!change.persist) continue;
				this.#syncOwed = true;
				this.db.putSync(['m', metric], { lastSeen: change.lastSeen, attributes: change.attributes });
			}
			const encoded = entryPackr.pack(record);
			if (this.#syncOwed) {
				await this.db.syncWal();
				this.#syncOwed = false;
			}
			// the next start folds the bucket again
			if (tierIndex > 0 && this.stopping) return key;
			this.#applyStaged(staged);
			await this.db.transaction(async (transaction: any, attempt: number) => {
				if (attempt > 1 && transaction.logWritten?.()) return;
				transaction.setTimestamp(key);
				transaction.useLog(this.tiers[tierIndex].name).addEntry(encoded);
			});
		} catch (error) {
			// a commit that failed after logging can leave the entry in the log; the next append reads the newest key back
			this.#newestKnown[tierIndex] = false;
			throw error;
		}
		this.#newest[tierIndex] = key;
		this.#newestKnown[tierIndex] = true;
		if (tierIndex === 0 && this.firstKey === undefined) this.firstKey = key;
		return key;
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
	 * bucket nor folds one twice; a bucket is folded, and its entries decoded, only once it is complete: once it ends at
	 * or before `through`, which the writer passes when it has appended every window before it, else once tier n holds
	 * an entry at or past its end. Nothing is folded before the cutover is sealed, so a coarser tier never holds what a
	 * lost cutover record would leave below the one read back from tier 0. The finest tier's windows add up to periods
	 * (`addWindow`); every later tier folds as `foldState` does.
	 */
	async rollup(tierIndex: number, through?: number): Promise<number> {
		if (!this.#cutoverSealed) return 0;
		const period = this.tiers[tierIndex + 1].period;
		const budget = new EventLoopBudget();
		let folded = 0;
		while (folded < MAX_BUCKETS_PER_ROLLUP && !this.closing && !this.stopping) {
			const newest = this.newestKey(tierIndex + 1);
			let bucketStart: number | undefined;
			for (const entry of this.#readEntries(tierIndex, newest === undefined ? 0 : newest + period, KEYS)) {
				bucketStart = Math.floor(entry.key / period) * period;
				break;
			}
			if (bucketStart === undefined || !((through ?? this.newestKey(tierIndex)) >= bucketStart + period)) break;
			// folded as read, so a bucket's decoded entries are not all held at once
			const byMetric = new Map<string, Map<number, SeriesState>>();
			const damage: Damage = { entries: 0, rebuilt: 0 };
			await this.#foldEntries(tierIndex, bucketStart, bucketStart + period, byMetric, budget, damage);
			// the fold ends early at shutdown; the next start folds the bucket again
			if (this.stopping) break;
			await this.#writeRollup(tierIndex + 1, bucketStart, byMetric);
			if (this.stopping) break;
			if (damage.entries)
				log.warn?.(
					`Analytics history could not decode ${damage.entries} entries of the ${this.tiers[tierIndex + 1].name} bucket at ${new Date(bucketStart).toISOString()}; ${damage.rebuilt} were folded from a finer tier instead, the rest are left out`,
					damage.error
				);
			folded++;
		}
		return folded;
	}

	#sums(tierIndex: number): boolean {
		return tierIndex === 0 && this.tiers[0].finest === true;
	}

	/**
	 * Folds a tier's entries in [from, to) into `byMetric`, `only` those metrics when given. What an entry has lost is
	 * folded from the next finer tier's entries for the same span instead; returns how many blocks were folded.
	 */
	async #foldEntries(
		tierIndex: number,
		from: number,
		to: number,
		byMetric: Map<string, Map<number, SeriesState>>,
		budget: EventLoopBudget,
		damage: Damage,
		only?: Set<string>
	): Promise<number> {
		const fold = this.#sums(tierIndex) ? addWindow : foldState;
		const into = (metric: string, id: number, state: SeriesState) => {
			let folding = byMetric.get(metric);
			if (!folding) byMetric.set(metric, (folding = new Map()));
			const existing = folding.get(id);
			if (existing) fold(existing, state);
			else folding.set(id, state);
		};
		let folded = 0;
		for (const entry of this.#readEntries(tierIndex, from, only ?? ALL, true, to)) {
			let lost: Set<string> | undefined;
			for (const [metric, block] of entry.blocks) {
				if (!block) {
					(lost ??= new Set()).add(metric);
					continue;
				}
				block.ids.forEach((id, index) => into(metric, id, block.states[index]));
				folded++;
			}
			if (entry.damage !== undefined) {
				damage.entries++;
				damage.error ??= entry.damage;
				const { period } = this.tiers[tierIndex];
				if (tierIndex > 0) {
					// the entry as it was written: its span's finer entries, which windows add up to, then folded as it would be
					const rebuilt = new Map<string, Map<number, SeriesState>>();
					if (
						await this.#foldEntries(tierIndex - 1, entry.key, entry.key + period, rebuilt, budget, damage, lost ?? only)
					) {
						damage.rebuilt++;
						const windows = this.#sums(tierIndex - 1);
						for (const [metric, states] of rebuilt)
							for (const [id, state] of states) into(metric, id, windows ? periodRowState(state, period) : state);
					}
				}
			}
			const pause = budget.pause();
			if (pause) await pause;
			if (this.stopping) break;
		}
		return folded;
	}

	// A missing source window is a gap in the bucket, as a missing row is in a table fold.
	async #writeRollup(tierIndex: number, bucketStart: number, byMetric: Map<string, Map<number, SeriesState>>) {
		const windows = this.#sums(tierIndex - 1);
		const { period } = this.tiers[tierIndex];
		const folded = new Map<string, { labels: Labels; state: SeriesState }[]>();
		for (const [metric, folding] of byMetric) {
			const series = [];
			for (const [id, state] of folding) {
				const labels = this.#seriesById.get(id);
				if (labels) series.push({ labels, state: windows ? periodRowState(state, period) : state });
			}
			folded.set(metric, series);
		}
		// written even when nothing folded, so the cursor moves past the bucket
		await this.writeFolded(tierIndex, bucketStart, folded);
	}

	async writeFolded(
		tierIndex: number,
		key: number,
		byMetric: Map<string, { labels: Labels; state: SeriesState }[]>
	): Promise<void> {
		const budget = new EventLoopBudget();
		const staged = new Staged();
		const fields: Record<string, any> = {};
		// what `(other)` is a mean over: the periods the entry covers, as many as its busiest series of any metric folded
		let periods = 1;
		for (const series of byMetric.values())
			for (const { state } of series) if (state.rows > periods) periods = state.rows;
		for (const [metric, series] of byMetric) {
			if (this.stopping) return;
			const block = await this.#prepareBlock(metric, series, staged, key, budget, periods);
			if (!block) continue;
			fields[metric] = encodeBlock(block);
			const pause = budget.pause();
			if (pause) await pause;
		}
		await this.#append(tierIndex, key, fields, staged);
	}

	/**
	 * Throws unless the store can create files, which a cycle asks before it writes. RocksDB does not recover a handle
	 * whose flush could not create the next WAL: `resume()` and the flush in `close()` fail too, and the path cannot be
	 * opened again in this process. A log that cannot create its next segment skips the segment's number, and every read
	 * across the hole throws. A full disk rejects with `ENOSPC`; RocksDB recovers from it, and it needs the purge.
	 */
	async assertWritable(): Promise<void> {
		const probe = join(this.path, 'write-probe');
		try {
			await writeFile(probe, Buffer.alloc(PROBE_SIZE));
		} finally {
			await rm(probe, { force: true });
		}
		const logs = join(this.path, 'transaction_logs');
		for (const directory of [logs, ...this.tiers.map((tier) => join(logs, tier.name))]) {
			try {
				await access(directory, constants.W_OK | constants.X_OK);
			} catch (error) {
				// a log's directory is created with its first entry
				if (error.code !== 'ENOENT') throw error;
			}
		}
	}

	/** After each cycle: a flush moves every log's flushed position (log-only commits leave nothing to flush otherwise),
	 * and retention runs only on open and on purgeLogs(). A full disk fails the flush, and needs the purge all the more. */
	async maintain(now = Date.now()): Promise<void> {
		try {
			await this.db.flush();
			await this.#sealCutover();
		} finally {
			if (now - this.#lastPurge >= PURGE_INTERVAL && !this.closing && !this.stopping) {
				// each log's recorded retention, a retired tier's log included; a tier expires by age whatever its rollup did
				this.db.purgeLogs();
				this.#lastPurge = now;
			}
		}
	}

	/** A clean stop: what was appended is synced, and a first entry's cutover sealed; no purge. */
	async flushForExit(): Promise<void> {
		await this.db.flush();
		await this.#sealCutover();
	}

	/** Once in a store's life, before its first rollup, so its first period is rolled up as it ends. */
	async seal(): Promise<void> {
		if (!this.#cutoverSealed && this.firstKey !== undefined) await this.flushForExit();
	}

	#warnOnce(key: string, message: string) {
		if (this.#warnedCap.has(key)) return;
		this.#warnedCap.add(key);
		harperLogger.forComponent('analytics').warn(message);
	}

	close(): void {
		this.closing = true;
		// a read suspended between entries must not step a log iterator of a closed database
		for (const iterator of this.#iterators) iterator.close();
		this.#iterators.clear();
		this.db.close();
	}
}

interface Damage {
	// entries that did not decode, or lost a block
	entries: number;
	// those a finer tier made up for
	rebuilt: number;
	error?: unknown;
}

class Staged {
	series = new Map<number, Labels>();
	seriesIdByKey = new Map<string, number>();
	metrics = new Map<string, MetricInfo>();
	catalog = new Map<
		string,
		{ info: MetricInfo; lastSeen: number; attributes: [string, string][]; attributeKey: string; persist: boolean }
	>();
	seriesCounts = new Map<string, number>();
	lastId = 0;
	seriesCountFor(metric: string): number {
		return this.seriesCounts.get(metric) ?? 0;
	}
	/** The ids staged for the metric prepared last, which are contiguous. */
	newestIds(metric: string): number[] {
		const count = this.seriesCountFor(metric);
		return Array.from({ length: count }, (_, index) => this.lastId - index);
	}
	/** Takes back what the metric prepared last staged: ids are numbered by `series.size`, so only the newest may go. */
	forget(metric: string) {
		for (const id of this.newestIds(metric)) {
			this.seriesIdByKey.delete(seriesKey(this.series.get(id)));
			this.series.delete(id);
		}
		this.seriesCounts.delete(metric);
		this.metrics.delete(metric);
		this.catalog.delete(metric);
	}
}

function observationsOf(state: SeriesState): number {
	const count = state.numbers.get('count');
	return count ? count.value * count.weight : 0;
}

const doubleView = new Float64Array(1);
const bitsView = new BigUint64Array(doubleView.buffer);
export function nextDouble(value: number): number {
	doubleView[0] = value;
	bitsView[0] += 1n;
	return doubleView[0];
}
