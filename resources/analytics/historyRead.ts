import type { Metric } from './write.ts';
import type { Conditions } from '../ResourceInterface.ts';
import { compileConditions } from '../search.ts';
import { EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { get as envGet } from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { PERCENTILE_NAMES } from './historyHistogram.ts';
import { type SeriesState, foldState, newState, stateFromRow, stateToRow } from './historyBlock.ts';
import { type Entry, type HistoryStore, nextDouble, seriesKey } from './historyStore.ts';
import { getHistoryStore } from './history.ts';
import { SERIES_ATTRIBUTES } from './metadata.ts';

// A cycle mints its rows over the time it takes to run; entries overlapping a window are searched from this far back.
const CYCLE_SPAN_ALLOWANCE = 3600000;
const LABEL_ATTRIBUTES = new Set([...SERIES_ATTRIBUTES, 'node']);
const CONDITION_TABLE = Object.freeze({ attributes: [], indices: {}, primaryKey: null, propertyResolvers: null });

export interface HistoryReadOptions {
	getAttributes?: string[];
	startTime?: number;
	endTime?: number;
	bucketMs?: number;
	conditions: Conditions;
	hostname: () => Promise<string | number>;
	// today's read of hdb_analytics, for the intervals the store does not vouch for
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

/** Only conditions on what names a series can be answered from folded entries; any other goes to the table. */
function labelsOnly(conditions: Conditions): boolean {
	for (const condition of conditions as any[]) {
		if (condition?.conditions) {
			if (condition.attribute != null || !labelsOnly(condition.conditions)) return false;
		} else if (typeof condition?.attribute !== 'string' || !LABEL_ATTRIBUTES.has(condition.attribute)) return false;
	}
	return true;
}

/** Which tiers a read may use, coarsest last: with `bucket_ms`, only tiers whose period divides it. */
function usableTiers(store: HistoryStore, bucketMs: number | undefined): number[] {
	const usable = [];
	store.tiers.forEach((tier, index) => {
		if (index === 0 || !bucketMs || (tier.period <= bucketMs && bucketMs % tier.period === 0)) usable.push(index);
	});
	return usable;
}

/** The tier a read starts from, as an index into `usable`. */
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
 * The store's answer for `metric`, or undefined when it cannot give one (the caller reads the table instead): history
 * off, not on the main thread, a metric the store has never held, or a condition on a measure.
 */
export function historyRead(metric: string, options: HistoryReadOptions): AsyncIterable<Metric> | undefined {
	const store = getHistoryStore();
	if (!store || !store.hasMetric(metric) || !labelsOnly(options.conditions)) return undefined;
	return readHistory(store, metric, options);
}

/** The store's rows for `metric`, with `options.tableRead` asked for every interval the store does not vouch for. */
export async function* readHistory(
	store: HistoryStore,
	metric: string,
	options: HistoryReadOptions
): AsyncGenerator<Metric> {
	const { bucketMs, getAttributes } = options;
	const start = options.startTime ?? 0;
	const end = options.endTime ?? Infinity;
	const usable = usableTiers(store, bucketMs);
	const startIndex = chooseTier(store, usable, options.startTime, bucketMs);
	const retention = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATERETENTIONMS) ?? 31536000000;
	// below this the table holds no rows, so the store answers with what it has
	const tableFloor = retention > 0 ? Date.now() - retention : -Infinity;
	const filter = options.conditions.length
		? compileConditions(options.conditions, 'and', CONDITION_TABLE, undefined, undefined)
		: undefined;
	const node = await options.hostname();
	const matches = new Map<number, boolean>();
	const passes = (id: number, labels: Record<string, any>) => {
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
	const context = { store, metric, start, end, bucketMs, usable, tableFloor };
	const budget = new EventLoopBudget();
	if (!bucketMs) {
		for await (const piece of plan(context, start, end, startIndex, budget)) {
			if (piece.entry) {
				const block = piece.entry.blocks.get(metric);
				if (!block) continue;
				for (let i = 0; i < block.ids.length; i++) {
					const labels = store.labels(block.ids[i]);
					if (!labels || !passes(block.ids[i], labels)) continue;
					const row: Metric = { id: piece.entry.key, ...labels };
					block.row(i, row, percentiles);
					if (piece.tier > 0) row.bucketRows = block.rows[i];
					row.node = node;
					yield project(row);
				}
			} else {
				for await (const row of await options.tableRead(piece.from, finite(piece.to), false)) yield row;
			}
			const pause = budget.pause();
			if (pause) await pause;
		}
		return;
	}
	// One fold per (bucket, series) over every piece, store states and table rows alike.
	const open = new Map<number, Map<string, { base: Metric; state: SeriesState }>>();
	const emitBefore = function* (limit: number) {
		for (const bucket of [...open.keys()].sort((a, b) => a - b)) {
			if (bucket >= limit) break;
			for (const { base, state } of open.get(bucket).values()) {
				const row = stateToRow(state, base, percentiles);
				row.bucketRows = state.rows;
				yield project(row);
			}
			open.delete(bucket);
		}
	};
	const fold = (bucket: number, key: string, base: () => Metric, state: SeriesState) => {
		let series = open.get(bucket);
		if (!series) open.set(bucket, (series = new Map()));
		let accumulator = series.get(key);
		if (!accumulator) series.set(key, (accumulator = { base: base(), state: newState() }));
		foldState(accumulator.state, state);
	};
	for await (const piece of plan(context, start, end, startIndex, budget)) {
		if (piece.entry) {
			yield* emitBefore(Math.floor(piece.entry.min / bucketMs) * bucketMs);
			const block = piece.entry.blocks.get(metric);
			if (block) {
				const bucket = Math.floor(piece.entry.key / bucketMs) * bucketMs;
				for (let i = 0; i < block.ids.length; i++) {
					const labels = store.labels(block.ids[i]);
					if (!labels || !passes(block.ids[i], labels)) continue;
					fold(
						bucket,
						JSON.stringify([seriesKey(labels), node]),
						() => ({ id: bucket, ...labels, node }),
						block.states[i]
					);
				}
			}
		} else {
			yield* emitBefore(Math.floor(piece.from / bucketMs) * bucketMs);
			for await (const row of await options.tableRead(piece.from, finite(piece.to), true)) {
				const time = typeof row.id === 'number' ? row.id : NaN;
				if (!Number.isFinite(time)) continue;
				const bucket = Math.floor(time / bucketMs) * bucketMs;
				const labels = {};
				for (const attribute of SERIES_ATTRIBUTES) if (row[attribute] !== undefined) labels[attribute] = row[attribute];
				const state = stateFromRow(row);
				fold(
					bucket,
					JSON.stringify([seriesKey(labels), row.node]),
					() => ({ id: bucket, ...labels, node: row.node }),
					state
				);
				const pause = budget.pause();
				if (pause) await pause;
			}
		}
		const pause = budget.pause();
		if (pause) await pause;
	}
	yield* emitBefore(Infinity);
}

function finite(value: number): number | undefined {
	return Number.isFinite(value) ? value : undefined;
}

interface PlanContext {
	store: HistoryStore;
	metric: string;
	bucketMs?: number;
	usable: number[];
	tableFloor: number;
}

/** The store vouches for an entry inside the window (and one bucket) that is complete and folded without a break. */
function servable(context: PlanContext, entry: Entry, from: number, to: number): boolean {
	if (!(entry.min >= from && entry.max < to)) return false;
	const { bucketMs } = context;
	if (bucketMs && Math.floor(entry.min / bucketMs) !== Math.floor(entry.max / bucketMs)) return false;
	// the table holds nothing below its floor, so there an entry is the best answer there is
	if (entry.max < context.tableFloor) return true;
	if (!entry.continuous) return false;
	const block = entry.blocks.get(context.metric);
	if (entry.blocks.has(context.metric) && !block) return false;
	return !block?.incomplete;
}

/**
 * Splits [from, to) of table-id time into store entries and table intervals so that each cycle is answered once: an
 * interval the tier cannot vouch for goes to the next finer tier, and below tier 1 to the table. Two consecutive
 * served entries need no table read between them only when the later names the earlier as the cycle before it.
 */
async function* plan(
	context: PlanContext,
	from: number,
	to: number,
	usableIndex: number,
	budget: EventLoopBudget
): AsyncGenerator<Piece> {
	if (!(from < to)) return;
	if (usableIndex < 0) {
		const clipped = Math.max(from, context.tableFloor);
		if (clipped < to) yield { from: clipped, to };
		return;
	}
	const { store, metric } = context;
	const tierIndex = context.usable[usableIndex];
	const tier = store.tiers[tierIndex];
	let cursor = from;
	let previous: Entry | undefined;
	let skipped = false;
	// a fold needs the histograms; a row of one entry takes the percentiles stored with it
	const histograms = context.bucketMs !== undefined;
	for (const entry of store.entries(tierIndex, from - tier.period - CYCLE_SPAN_ALLOWANCE, metric, histograms)) {
		if (store.closing) throw new Error('Analytics history is closing');
		if (entry.key >= to) break;
		if (entry.max < from) continue;
		if (!servable(context, entry, from, to)) {
			skipped = true;
		} else {
			const follows = previous !== undefined && !skipped && entry.previous === previous.max;
			if (!follows && cursor < entry.min) yield* plan(context, cursor, entry.min, usableIndex - 1, budget);
			yield { entry, tier: tierIndex };
			cursor = nextDouble(entry.max);
			previous = entry;
			skipped = false;
		}
		const pause = budget.pause();
		if (pause) await pause;
	}
	if (cursor < to) yield* plan(context, cursor, to, usableIndex - 1, budget);
}

/** Custom metrics the store saw within the window; undefined when history is not active here. */
export function historyMetricNames(
	builtins: Set<string>,
	window: number
): { names: string[]; tableSince?: number; tableUntil?: number } | undefined {
	const store = getHistoryStore();
	if (!store) return undefined;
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
export function historyDescribe(metric: string): { attributes: { name: string; type: string }[] } | undefined {
	const attributes = getHistoryStore()?.attributes(metric);
	if (!attributes) return undefined;
	return { attributes: [{ name: 'node', type: 'string' }, ...attributes.map(([name, type]) => ({ name, type }))] };
}
