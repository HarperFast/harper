import type { Metric } from './write.ts';
import type { Conditions } from '../ResourceInterface.ts';
import { compileConditions } from '../search.ts';
import { EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { PERCENTILE_NAMES } from './historyHistogram.ts';
import { type SeriesState, foldState, newState, stateFromRow, stateToRow, storedRowState } from './historyBlock.ts';
import { type Entry, type HistoryStore, closingError, nextDouble, seriesKey } from './historyStore.ts';
import { SERIES_ATTRIBUTES } from './metadata.ts';

const LABEL_ATTRIBUTES = new Set([...SERIES_ATTRIBUTES, 'node']);
const CONDITION_TABLE = Object.freeze({ attributes: [], indices: {}, primaryKey: null, propertyResolvers: null });

interface HistoryReadOptions {
	getAttributes?: string[];
	startTime?: number;
	endTime?: number;
	bucketMs?: number;
	conditions: Conditions;
	hostname: () => Promise<string | number>;
	// hdb_analytics, for the time before the store's first entry
	tableRead: (startTime: number, endTime: number | undefined, withNode: boolean) => Promise<AsyncIterable<Metric>>;
}

interface Piece {
	// a store entry, or else the table interval [from, to)
	entry?: Entry;
	tier?: number;
	from?: number;
	to?: number;
}

function selectsAll(getAttributes: string[] | undefined): boolean {
	return !getAttributes?.length || getAttributes.includes('*');
}

/** Conditions as a predicate on a row that carries its `node`. */
export function rowFilterFor(conditions: Conditions): (row: Record<string, any>, entry: undefined) => boolean {
	return compileConditions(conditions, 'and', CONDITION_TABLE, undefined, undefined);
}

/** Whether every condition names only what identifies a series, so one evaluation per series answers it. */
function labelsOnly(conditions: Conditions): boolean {
	for (const condition of conditions as any[]) {
		if (condition?.conditions) {
			if (condition.attribute != null || !labelsOnly(condition.conditions)) return false;
		} else if (typeof condition?.attribute !== 'string' || !LABEL_ATTRIBUTES.has(condition.attribute)) return false;
	}
	return true;
}

/**
 * Which tiers a read may use, coarsest last: with `bucket_ms`, only tiers whose period divides it. Only a `bucket_ms`
 * shorter than the aggregation period reads the finest tier: any other read has period rows, the one running in none.
 */
function usableTiers(store: HistoryStore, bucketMs: number | undefined): number[] {
	const usable = [];
	store.tiers.forEach((tier, index) => {
		if (index < store.periodTier && !(bucketMs < store.tiers[store.periodTier].period)) return;
		if (!usable.length || !bucketMs || (tier.period <= bucketMs && bucketMs % tier.period === 0)) usable.push(index);
	});
	return usable;
}

/**
 * The tier a read starts from, as an index into `usable`: without `bucket_ms` the finest whose retention reaches
 * `startTime`, with it the coarsest; the coarsest when none reaches. Coarser tiers answer the time it does not hold
 * (`heldEntries`).
 */
export function chooseTier(
	store: HistoryStore,
	usable: number[],
	startTime: number | undefined,
	bucketMs: number | undefined,
	now = Date.now()
): number {
	if (startTime == null) return usable.length - 1;
	const reaching = [];
	usable.forEach((tier, index) => startTime >= now - store.tiers[tier].retention && reaching.push(index));
	if (!reaching.length) return usable.length - 1;
	return bucketMs ? reaching[reaching.length - 1] : reaching[0];
}

/**
 * The tiers a read may use, coarsest last, and the one it starts from. A `bucket_ms` that no tier keeping data back to
 * `start_time` divides is answered from the coarsest tier that fits in a bucket and does, each entry in the bucket its
 * timestamp falls in. Of the tiers coarser than the one it starts from, every one that fits may answer.
 */
function tiersFor(
	store: HistoryStore,
	startTime: number | undefined,
	bucketMs: number | undefined,
	now = Date.now()
): { usable: number[]; startIndex: number } {
	const dividing = usableTiers(store, bucketMs);
	const startIndex = chooseTier(store, dividing, startTime, bucketMs, now);
	const startTier = dividing[startIndex];
	if (!bucketMs || (startTime == null && startTier >= store.periodTier)) return { usable: dividing, startIndex };
	// the period tier too, whatever its length: it is the finest that keeps more than the last hour
	const fitting = [];
	store.tiers.forEach(
		(tier, index) =>
			(index === dividing[0] || (index >= dividing[0] && (index <= store.periodTier || tier.period <= bucketMs))) &&
			fitting.push(index)
	);
	// a read from the start, or from before the chosen tier's reach, falls back to the period tier too
	if (startTime == null || startTime < now - store.tiers[startTier].retention)
		return { usable: fitting, startIndex: chooseTier(store, fitting, startTime, bucketMs, now) };
	return {
		usable: [...dividing.slice(0, startIndex + 1), ...fitting.filter((tier) => tier > startTier)],
		startIndex,
	};
}

/**
 * The store's answer for `metric`, or undefined when the table answers the whole read: a store that has written nothing
 * yet, or a window that ends before the store's first entry.
 */
export function historyRead(
	store: HistoryStore,
	metric: string,
	options: HistoryReadOptions
): AsyncIterable<Metric> | undefined {
	const cutover = store.firstKey;
	if (cutover === undefined || (options.endTime != null && options.endTime <= cutover)) return undefined;
	return readHistory(store, metric, options);
}

/**
 * Rows for `metric`: the store's for every time from its first entry on, and `options.tableRead`'s for the time before.
 * An entry is in the window, and in a bucket, by its timestamp; a cycle the store does not hold is a gap.
 */
export async function* readHistory(
	store: HistoryStore,
	metric: string,
	options: HistoryReadOptions
): AsyncGenerator<Metric> {
	const { bucketMs, getAttributes } = options;
	const start = options.startTime ?? 0;
	const end = options.endTime ?? Infinity;
	const filter = options.conditions.length ? rowFilterFor(options.conditions) : undefined;
	// a condition on a measure is checked on each row the store produces; the table checks its own rows
	const rowFilter = filter && !labelsOnly(options.conditions) ? filter : undefined;
	const { usable, startIndex } = tiersFor(store, options.startTime, bucketMs);
	const node = await options.hostname();
	const matches = new Map<number, boolean>();
	const passes = (id: number, labels: Record<string, any>) => {
		if (rowFilter) return true;
		let pass = matches.get(id);
		if (pass === undefined) {
			pass = !filter || Boolean(filter({ ...labels, node }, undefined));
			matches.set(id, pass);
		}
		return pass;
	};
	const percentiles = selectsAll(getAttributes) || getAttributes.some((attribute) => PERCENTILE_NAMES.has(attribute));
	const project = (row: Metric) => {
		if (selectsAll(getAttributes)) return row;
		for (const attribute in row) {
			if (attribute !== 'id' && attribute !== 'bucketRows' && !getAttributes.includes(attribute)) delete row[attribute];
		}
		return row;
	};
	const context: PlanContext = {
		store,
		metric,
		usable,
		// a fold needs the histograms; a row of one entry takes the percentiles stored with it
		folds: bucketMs !== undefined,
	};
	// a condition on a measure is checked on the finest rows kept, and a `bucket_ms` shorter than the period asks for them
	const finestFirst = rowFilter !== undefined || bucketMs < store.tiers[store.periodTier].period;
	const sources = plan(context, start, end, finestFirst ? 0 : startIndex, new EventLoopBudget());
	const budget = new EventLoopBudget();
	if (!bucketMs) {
		for await (const piece of sources) {
			if (piece.entry) {
				const block = piece.entry.blocks.get(metric);
				if (!block) continue;
				for (let i = 0; i < block.ids.length; i++) {
					const labels = store.labels(block.ids[i]);
					if (!labels || !passes(block.ids[i], labels)) continue;
					const row: Metric = { id: piece.entry.key, ...labels };
					block.row(i, row, percentiles || rowFilter !== undefined);
					if (piece.tier > store.periodTier) row.bucketRows = block.rows[i];
					row.node = node;
					if (rowFilter && !rowFilter(row, undefined)) continue;
					yield project(row);
				}
			} else {
				for await (const row of await options.tableRead(piece.from, piece.to, false)) yield row;
			}
			const pause = budget.pause();
			if (pause) await pause;
		}
		return;
	}
	// One fold per (bucket, series) over both sources; pieces arrive in time order, so a bucket is emitted once a later
	// one starts.
	const open = new Map<number, Map<string, { base: Metric; state: SeriesState }>>();
	const holdOpenFrom = store.firstKey - Math.max(...usable.map((tier) => store.tiers[tier].period));
	let current = -Infinity;
	const advance = function* (bucket: number) {
		if (bucket <= current) return;
		current = bucket;
		for (const openBucket of [...open.keys()].sort((a, b) => a - b)) {
			if (openBucket >= bucket) break;
			for (const { base, state } of open.get(openBucket).values()) {
				const row = stateToRow(state, base, percentiles, true);
				row.bucketRows = state.rows;
				yield project(row);
			}
			open.delete(openBucket);
		}
	};
	const fold = (bucket: number, key: string, base: () => Metric, state: SeriesState) => {
		let series = open.get(bucket);
		if (!series) open.set(bucket, (series = new Map()));
		let accumulator = series.get(key);
		if (!accumulator) series.set(key, (accumulator = { base: base(), state: newState() }));
		foldState(accumulator.state, state);
	};
	for await (const piece of sources) {
		if (piece.entry) {
			const bucket = Math.floor(piece.entry.key / bucketMs) * bucketMs;
			yield* advance(bucket);
			const block = piece.entry.blocks.get(metric);
			if (block) {
				for (let i = 0; i < block.ids.length; i++) {
					const labels = store.labels(block.ids[i]);
					if (!labels || !passes(block.ids[i], labels)) continue;
					if (rowFilter) {
						const row: Metric = block.row(i, { id: piece.entry.key, ...labels }, true);
						if (piece.tier > store.periodTier) row.bucketRows = block.rows[i];
						row.node = node;
						if (!rowFilter(row, undefined)) continue;
					}
					const state = block.state(i);
					fold(
						bucket,
						JSON.stringify([seriesKey(labels), node]),
						() => ({ id: bucket, ...labels, node }),
						// a window weighs as one stored row, as a period does
						piece.tier < store.periodTier ? storedRowState(state) : state
					);
				}
			}
		} else {
			for await (const row of await options.tableRead(piece.from, piece.to, true)) {
				const time = typeof row.id === 'number' ? row.id : NaN;
				if (!Number.isFinite(time)) continue;
				const bucket = Math.floor(time / bucketMs) * bucketMs;
				// a coarse entry keyed up to one period before the cutover is still to come, so its bucket stays open
				yield* advance(Math.floor(Math.min(time, holdOpenFrom) / bucketMs) * bucketMs);
				const labels = {};
				for (const attribute of SERIES_ATTRIBUTES) if (row[attribute] !== undefined) labels[attribute] = row[attribute];
				fold(
					bucket,
					JSON.stringify([seriesKey(labels), row.node]),
					() => ({ id: bucket, ...labels, node: row.node }),
					stateFromRow(row)
				);
				const pause = budget.pause();
				if (pause) await pause;
			}
		}
		const pause = budget.pause();
		if (pause) await pause;
	}
	yield* advance(Infinity);
}

interface PlanContext {
	store: HistoryStore;
	metric: string;
	usable: number[];
	folds: boolean;
}

/**
 * The window's sources: the table for [start, cutover), and the store's entries with timestamps in [start, end). A
 * coarse bucket that began before the cutover holds only cycles from it on. Rows go out in id order, so the table
 * interval is split at that entry; a fold takes the table first, so the store's newer cycles win the newest values.
 */
async function* plan(
	context: PlanContext,
	start: number,
	end: number,
	usableIndex: number,
	budget: EventLoopBudget
): AsyncGenerator<Piece> {
	const { store } = context;
	let tableFrom = start;
	const tableTo = Math.min(end, store.firstKey ?? Infinity);
	if (context.folds && tableFrom < tableTo) {
		yield { from: tableFrom, to: tableTo };
		tableFrom = tableTo;
	}
	if (store.hasMetric(context.metric)) {
		for await (const piece of heldEntries(context, start, end, usableIndex, budget)) {
			if (tableFrom < tableTo) {
				const until = Math.min(piece.entry.key, tableTo);
				if (tableFrom < until) yield { from: tableFrom, to: until };
				tableFrom = until;
			}
			// a piece held across the reader's await is not handed on once the store has started closing
			if (store.closing) throw closingError();
			yield piece;
		}
	}
	if (tableFrom < tableTo) yield { from: tableFrom, to: tableTo };
}

/**
 * The time an entry of a tier covers: its bucket, which takes whole aggregation periods by their keys. Beside windows of
 * the finest tier, a longer period it holds counts whole, since its windows are keyed past the bucket.
 */
function entrySpan({ store, usable }: PlanContext, tierIndex: number): number {
	const { period } = store.tiers[tierIndex];
	return tierIndex > store.periodTier && usable[0] < store.periodTier
		? Math.max(period, store.tiers[store.periodTier].period)
		: period;
}

/**
 * The window's entries from the tier at `usableIndex` on, whatever the retention settings say: where neither it nor the
 * finer tiers that fill its gaps (`storeEntries`) reach back to `start`, the next coarser tier that holds entries of the
 * time before answers it. The finer side takes over at an edge of that tier's buckets, so its last one covers what the
 * finer tiers had expired of it and overlaps none of their entries (periods nest).
 */
async function* heldEntries(
	context: PlanContext,
	start: number,
	end: number,
	usableIndex: number,
	budget: EventLoopBudget
): AsyncGenerator<Piece> {
	const { store, usable } = context;
	if (usableIndex === usable.length - 1) return yield* storeEntries(context, start, end, usableIndex, budget);
	// nothing is missing before the first entry the tier can have in the window, nor, of its oldest bucket, before the cutover
	const grid = store.tiers[usable[usableIndex]].period || 1;
	const reach = Math.max(Math.ceil(start / grid) * grid, store.firstKey);
	let oldest = Infinity;
	for (let index = usableIndex; index >= 0 && oldest > reach; index--)
		oldest = Math.min(oldest, store.oldestKey(usable[index]) ?? Infinity);
	const parts = [{ index: usableIndex, from: start }];
	for (let index = usableIndex + 1; index < usable.length && oldest > reach; index++) {
		const older = store.oldestKey(usable[index], start);
		if (!(older < Math.min(oldest, end))) continue;
		const span = entrySpan(context, usable[index]);
		parts[parts.length - 1].from = Math.ceil(oldest / span) * span;
		parts.push({ index, from: start });
		oldest = older;
	}
	let from = start;
	for (let part = parts.length - 1; part >= 0; part--) {
		const to = part ? Math.max(from, parts[part - 1].from) : end;
		if (from < Math.min(to, end)) yield* storeEntries(context, from, Math.min(to, end), parts[part].index, budget);
		from = to;
	}
}

/**
 * A tier's entries in [from, to), with what its buckets do not cover inside the window from the next finer usable
 * tier: the part of the window before its first bucket, a bucket it lacks, the bucket that runs past `to`, and the
 * newest cycles, which the rollup has not folded yet. Tier 1 holds every cycle. A bucket that runs past `to` is still
 * in the window by its key, so it stands in when no finer tier holds any of its part inside the window any more.
 */
async function* storeEntries(
	context: PlanContext,
	from: number,
	to: number,
	usableIndex: number,
	budget: EventLoopBudget
): AsyncGenerator<Piece> {
	const { store, metric } = context;
	const tierIndex = context.usable[usableIndex];
	const span = entrySpan(context, tierIndex);
	const finer = usableIndex > 0;
	let cursor = from;
	for (const entry of store.entries(tierIndex, from, metric, context.folds, to)) {
		const entryEnd = span ? entry.key + span : nextDouble(entry.key);
		if (finer && entry.key > cursor) yield* storeEntries(context, cursor, entry.key, usableIndex - 1, budget);
		// a held entry is not handed on once the store has started closing during a delegation
		if (store.closing) throw closingError();
		if (finer && entryEnd > to) {
			const finerTiers = context.usable.slice(0, usableIndex);
			if (finerTiers.some((finerTier) => store.holds(finerTier, entry.key, to)))
				yield* storeEntries(context, entry.key, to, usableIndex - 1, budget);
			else yield { entry, tier: tierIndex };
			return;
		}
		yield { entry, tier: tierIndex };
		cursor = entryEnd;
		const pause = budget.pause();
		if (pause) await pause;
	}
	if (finer && cursor < to) yield* storeEntries(context, cursor, to, usableIndex - 1, budget);
}

function finite(value: number): number | undefined {
	return Number.isFinite(value) ? value : undefined;
}

/** Custom metrics the store saw within the window; undefined when history is not active here. */
export function historyMetricNames(
	store: HistoryStore,
	builtins: Set<string>,
	window: number
): { names: string[]; tableSince?: number; tableUntil?: number } {
	const since = Date.now() - window;
	const names = [];
	for (const name of store.metricNames()) {
		if (!builtins.has(name) && store.lastSeen(name) > since) names.push(name);
	}
	// before the store's first entry, only the table knows which metrics were recorded
	const until = store.firstKey ?? Infinity;
	return since < until ? { names, tableSince: since, tableUntil: finite(until) } : { names };
}

/** describe_metric from the store's catalog; undefined when the store does not hold the metric. */
export function historyDescribe(
	store: HistoryStore,
	metric: string
): { attributes: { name: string; type: string }[] } | undefined {
	const attributes = store.attributes(metric);
	if (!attributes) return undefined;
	return { attributes: [{ name: 'node', type: 'string' }, ...attributes.map(([name, type]) => ({ name, type }))] };
}
