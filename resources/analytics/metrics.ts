import { METHODS } from 'node:http';
import { EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { packageJson } from '../../utility/packageUtils.js';
import { bucketIndex, Buckets } from './historyHistogram.ts';
import {
	DEFAULT_LABEL_NAMES,
	isResponseMetric,
	MetricDeclarations,
	SLOTS,
	UNITS,
	type MetricDeclaration,
} from './declarations.ts';
import {
	MAX_MEASURE_NAME,
	MAX_METRICS,
	METRIC,
	OVERFLOW_PATH,
	SERIES_ATTRIBUTES,
	seriesOverflows,
} from './metadata.ts';
import type { Metric } from './write.ts';

export type MetricsFormat = 'openmetrics' | 'prometheus';
type Kind = 'counter' | 'gauge' | 'histogram';
interface Point {
	value: number;
	buckets?: Buckets;
	threads?: 'sum' | 'max' | 'mean';
	overflowCycle?: number;
	storageCycle?: number;
}
// What a metric's first admission fixes: its label names and overflow label set.
interface Shape {
	labelNames: readonly [string, string, string];
	overflow: string;
	// `,status="<code>"` for a response_<status> metric
	status?: string;
	declaration?: MetricDeclaration;
}
interface Dictionary {
	keys: Set<string>;
	fields: Map<string, Family>;
	closed: boolean;
	shape: Shape;
}
interface Family {
	metric: string;
	kind: Kind;
	points: Map<string, Point>;
	help: string;
	unit?: { suffix: string; divisor: number };
}

interface Candidate {
	field: string;
	value: number;
	family: Family;
	name?: string;
}

const SUFFIXES = {
	histogram: ['', '_bucket', '_count', '_sum', '_created'],
	counter: ['', '_total', '_created'],
	gauge: [''],
};

// Bucket i ends at 4^(i+1). Fold values below 1/64 and above 1048576 into the edge buckets.
const FIRST = -4;
const LAST = 9;
const OTHER = 'path="' + OVERFLOW_PATH + '"';
const RESPONSE_FAMILY = 'harper_response';
const NON_MEASURES = new Set([
	...SERIES_ATTRIBUTES,
	'id',
	'node',
	'hostname',
	'cluster',
	'customer',
	'threadId',
	'period',
	'time',
	'sampledAt',
	'count',
	'total',
]);
const HTTP_METRICS = new Set(['duration', 'request-time', 'success', 'transfer', 'bytes-sent', 'bytes-received']);
const HTTP_METHODS = new Set(METHODS);
const MAX_LABEL_LENGTH = 256;
export const MAX_METRIC_SERIES = 1000;
export const MAX_SCRAPE_SERIES = 4096;
export const MAX_PENDING_ROWS = 16 * MAX_SCRAPE_SERIES;

function escapeLabel(value: string): string {
	if (value.isWellFormed() && !/["\\\n]/.test(value)) return value;
	return value.toWellFormed().replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

const DEFAULT_SHAPE: Shape = { labelNames: DEFAULT_LABEL_NAMES, overflow: OTHER };

function labelsFor(row: Metric, shape: Shape): string {
	if (
		row.method &&
		(!row.type || row.type === 'cache-hit' || row.type === 'cache-miss') &&
		(HTTP_METRICS.has(row.metric) || shape.status) &&
		!HTTP_METHODS.has(row.method)
	)
		return shape.overflow;
	let labels = '';
	for (let i = 0; i < SLOTS.length; i++) {
		const value = row[SLOTS[i]];
		if (value == null || value === '') continue;
		if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return shape.overflow;
		const text = String(value);
		if (text.length > MAX_LABEL_LENGTH) return shape.overflow;
		if (labels) labels += ',';
		labels += shape.labelNames[i] + '="' + escapeLabel(text) + '"';
	}
	if (Buffer.byteLength(labels) > MAX_LABEL_LENGTH) return shape.overflow;
	return shape.status ? (labels ? labels + shape.status : shape.status.slice(1)) : labels;
}

function familyName(metric: string, field: string, unit?: { suffix: string }): string {
	const name = 'harper_' + (metric + (field ? '_' + field : '')).replace(/[^a-zA-Z0-9_]/g, '_');
	return unit ? name + '_' + unit.suffix : name;
}

/** The metric's unit for its observations and the sum of a count/total row, a built-in measure's own, never a count's. */
function unitOf(declaration: MetricDeclaration | undefined, field: string, kind: Kind) {
	const unit =
		kind === 'histogram' || field === 'sum' ? declaration?.unit : field ? declaration?.measures?.[field] : undefined;
	return unit && UNITS[unit];
}

/** `value` as an exact decimal with the point moved `places` to the left */
function shiftDecimal(value: string, places: number): string {
	const [whole, fraction = ''] = value.split('.');
	let digits = whole + fraction;
	let point = whole.length - places;
	if (point < 1) {
		digits = '0'.repeat(1 - point) + digits;
		point = 1;
	}
	const integer = digits.slice(0, point).replace(/^0+(?=\d)/, '');
	const decimals = digits.slice(point).replace(/0+$/, '');
	return decimals ? integer + '.' + decimals : integer;
}

const boundsByScale = new Map<string, string[]>();
// Bucket i ends at 4^(i+1) of the recorded unit; written in the base unit as exact decimals
function bucketBounds(divisor: number, open: boolean): string[] {
	const key = divisor + (open ? 'o' : 'p');
	let bounds = boundsByScale.get(key);
	if (!bounds) {
		bounds = [];
		const places = Math.round(Math.log10(divisor));
		for (let i = FIRST; i <= LAST; i++) {
			const text = shiftDecimal(String(4 ** (i + 1)), places);
			bounds.push(open && !text.includes('.') ? text + '.0' : text);
		}
		bounds.push('+Inf');
		boundsByScale.set(key, bounds);
	}
	return bounds;
}

function header(name: string, family: Family, open: boolean): string {
	const { kind, unit } = family;
	const sample = !open && kind === 'counter' ? name + '_total' : name;
	let help = family.help.replaceAll('\\', '\\\\');
	if (open) help = help.replaceAll('"', '\\"');
	return (
		`# HELP ${sample} ${help}\n# TYPE ${sample} ${kind}\n` + (open && unit ? `# UNIT ${name} ${unit.suffix}\n` : '')
	);
}

function formatValue(value: number): string {
	if (Number.isFinite(value)) return String(value);
	return Number.isNaN(value) ? 'NaN' : value > 0 ? '+Inf' : '-Inf';
}

function formatSample(name: string, labels: string, point: Point, family: Family, open: boolean): string {
	const dimensions = labels ? '{' + labels + '}' : '';
	const divisor = family.unit?.divisor ?? 1;
	const value = formatValue(divisor === 1 ? point.value : point.value / divisor);
	if (!point.buckets) return name + (family.kind === 'counter' ? '_total' : '') + dimensions + ' ' + value + '\n';

	const { indexes, counts } = point.buckets;
	const bounds = bucketBounds(divisor, open);
	const prefix = name + '_bucket{' + (labels ? labels + ',' : '') + 'le="';
	let output = '';
	let cumulative = 0;
	let next = 0;
	for (let i = FIRST; i <= LAST + 1; i++) {
		if (indexes[next] === i) cumulative += counts[next++];
		output += prefix + bounds[i - FIRST] + '"} ' + cumulative + '\n';
	}
	return output + `${name}_count${dimensions} ${cumulative}\n${name}_sum${dimensions} ${value}\n`;
}

function fixedMetrics(open: boolean, dropped: number): string {
	const info = open ? 'harper_build' : 'harper_build_info';
	const loss = open ? 'harper_metrics_dropped' : 'harper_metrics_dropped_total';
	return (
		'# HELP harper_process_start_time_seconds Unix time when Harper started.\n' +
		'# TYPE harper_process_start_time_seconds gauge\n' +
		(open ? '# UNIT harper_process_start_time_seconds seconds\n' : '') +
		`harper_process_start_time_seconds ${performance.timeOrigin / 1000}\n` +
		`# HELP ${info} Harper and metrics schema versions.\n# TYPE ${info} ${open ? 'info' : 'gauge'}\n` +
		`harper_build_info{schema_version="1",harper_version="${escapeLabel(packageJson.version)}"} 1\n` +
		`# HELP ${loss} Analytics measurements discarded at capacity.\n# TYPE ${loss} counter\n` +
		`harper_metrics_dropped_total ${dropped}\n`
	);
}

export class Metrics {
	#series = new Map<string, Dictionary>();
	#families = new Map<string, Family>();
	#reserved = new Set([
		'harper_build',
		'harper_build_info',
		'harper_process_start_time_seconds',
		'harper_metrics_dropped',
		'harper_metrics_dropped_total',
		'harper_metrics_dropped_created',
	]);
	#admitted = 0;
	#dropped = 0;
	#folding?: Promise<void>;
	#foldBudget: EventLoopBudget;
	#pending = 0;
	#cycle = 0;
	#completedCycle = 0;
	#sparse = new Map<number, Map<Point, number>>();
	#threadGauges = new Map<number, Map<Point, number>>();
	#knownOperation: (name: string) => boolean;
	#declarations: MetricDeclarations;
	// All response_<status> metrics share this family; each keeps its own dictionary and cap.
	#response?: Family;
	// Unit-suffixed names of built-in families, by owning metric, so a custom family admitted first cannot take one.
	#builtInNames = new Map<string, string>();

	constructor(knownOperation: (name: string) => boolean, declarations = new MetricDeclarations()) {
		this.#knownOperation = knownOperation;
		this.#declarations = declarations;
		for (const suffix of SUFFIXES.counter) this.#reserved.add(RESPONSE_FAMILY + suffix);
		const suffixes = new Set([...SUFFIXES.histogram, ...SUFFIXES.counter]);
		for (const [metric, { unit, measures }] of declarations.builtIns()) {
			const names = unit ? [familyName(metric, '', UNITS[unit]), familyName(metric, 'sum', UNITS[unit])] : [];
			for (const field in measures) names.push(familyName(metric, field, UNITS[measures[field]]));
			for (const name of names) for (const suffix of suffixes) this.#builtInNames.set(name + suffix, metric);
		}
	}

	/** Whether /metrics already reports `metric`, which fixes its label names until a restart. */
	admitted(metric: string): boolean {
		return this.#series.has(metric);
	}

	#shapeFor(metric: string): Shape {
		if (isResponseMetric(metric)) {
			const status = ',status="' + metric.slice(9) + '"';
			return { labelNames: DEFAULT_LABEL_NAMES, overflow: OTHER + status, status };
		}
		const declaration = this.#declarations.get(metric);
		if (!declaration) return DEFAULT_SHAPE;
		const { labelNames } = declaration;
		return { labelNames, overflow: labelNames[0] + '="' + OVERFLOW_PATH + '"', declaration };
	}

	#record(row: Metric, gauges?: Map<Point, number>, counters?: readonly string[]) {
		const { metric, distribution, count, total } = row;
		if (typeof metric !== 'string' || !metric || metric.length > MAX_LABEL_LENGTH) return;
		let series = this.#series.get(metric);
		const shape = series?.shape ?? this.#shapeFor(metric);
		// A response family point is a count; a response_<status> histogram has no family to join.
		if (shape.status && Array.isArray(distribution)) return;
		const { overflow } = shape;
		let labels = labelsFor(row, shape);
		const known = series?.keys.has(labels) ?? false;
		const remaining = MAX_SCRAPE_SERIES - this.#admitted;
		if (!known && labels !== overflow) {
			if (
				!remaining ||
				series?.closed ||
				seriesOverflows(series?.keys.size ?? 0, MAX_METRIC_SERIES) ||
				// Only registered operations can claim new labels. Already pinned names survive a worker restart.
				(row.type === 'operation' && row.path != null && row.path !== '' && !this.#knownOperation(String(row.path)))
			)
				labels = overflow;
		}

		// A final snapshot can omit native fields. Retire the entire named contribution,
		// even when all that is left of this index is the handle count.
		if (known && metric === METRIC.FULL_TEXT && row.activeHandles === 0 && gauges) {
			for (const family of series.fields.values()) {
				const point = family.points.get(labels);
				if (point?.threads) gauges.set(point, -Infinity);
			}
		}

		let pending: Candidate[] | undefined;
		let reserved: Set<string> | undefined;
		let families = this.#families.size;
		let familyOverflow = false;
		const add = (field: string, kind: Kind, value: number) => {
			if (!Number.isFinite(value) || (kind === 'counter' && value < 0)) return;
			let family = series?.fields.get(field);
			let name: string | undefined;
			if (family) {
				if (family.kind !== kind) return;
				const point = family.points.get(labels);
				if (point) {
					this.#update(point, row, field, kind, value, gauges);
					return;
				}
			} else if (shape.status) {
				family = this.#response;
				if (!family) {
					if (families >= MAX_METRICS) {
						familyOverflow = true;
						this.#dropped++;
						return;
					}
					family = {
						metric: 'response',
						kind,
						points: new Map(),
						help: 'Harper HTTP responses by status code.',
					};
					name = RESPONSE_FAMILY;
					families++;
				}
			} else {
				const unit = unitOf(shape.declaration, field, kind);
				name = familyName(metric, field, unit);
				for (const suffix of SUFFIXES[kind]) {
					const owner = this.#builtInNames.get(name + suffix);
					if (this.#reserved.has(name + suffix) || reserved?.has(name + suffix) || (owner && owner !== metric)) return;
				}
				if (families >= MAX_METRICS) {
					familyOverflow = true;
					this.#dropped++;
					return;
				}
				reserved ??= new Set();
				for (const suffix of SUFFIXES[kind]) reserved.add(name + suffix);
				const help = shape.declaration?.description ?? `Harper analytics ${kind} for ${name.slice(7)}.`;
				family = { metric, kind, points: new Map(), help, unit };
				families++;
			}
			(pending ??= []).push({ field, value, family, name });
		};

		if (Array.isArray(distribution)) {
			if (!Number.isFinite(row.mean) || !Number.isSafeInteger(count) || count <= 0) return;
			const sum = row.mean * count;
			if (!Number.isFinite(sum) || sum < 0) return;
			let observations = 0;
			for (const entry of distribution) {
				const weight = typeof entry === 'number' ? 1 : entry?.count;
				if (
					!Number.isFinite(typeof entry === 'number' ? entry : entry?.value) ||
					!Number.isSafeInteger(weight) ||
					weight <= 0
				)
					return;
				observations += weight;
			}
			if (observations !== count) return;
			add('', 'histogram', sum);
		} else if (shape.status) {
			// Harper records each response as true; any other row under this name is not a response count.
			if (total === count) add('', 'counter', count);
		} else {
			// A count/total row for a histogram metric changes its kind; refuse its sum along with its count.
			if (series?.fields.get('')?.kind === 'histogram') return;
			add('', 'counter', count);
			add('sum', 'counter', total);
			for (const field in row) {
				if (!Object.hasOwn(row, field) || NON_MEASURES.has(field) || !field || field.length > MAX_LABEL_LENGTH)
					continue;
				if (field === 'sum' && Number.isFinite(total) && total >= 0) continue;
				const counter = counters?.includes(field) || (metric === METRIC.RESOURCE_USAGE && field !== 'cpuUtilization');
				add(field, counter ? 'counter' : 'gauge', row[field]);
			}
		}

		if (!pending) return;
		if (familyOverflow || (known && pending.length > remaining)) {
			// Never split a group of additions across named and overflow labels or publish a partial group at capacity.
			this.#dropped += pending.length;
			return;
		}
		if (!series) this.#series.set(metric, (series = { keys: new Set(), fields: new Map(), closed: false, shape }));
		if (labels !== overflow) {
			if (pending.length > remaining) {
				// A smaller future report must not reclaim a label already sent to overflow.
				series.closed = true;
				labels = overflow;
			} else {
				series.keys.add(labels);
				this.#admitted += pending.length;
			}
		}
		if (reserved) for (const name of reserved) this.#reserved.add(name);
		for (const { field, value, family, name } of pending) {
			if (name) {
				this.#families.set(name, family);
				if (name === RESPONSE_FAMILY) this.#response = family;
			}
			if (series.fields.get(field) !== family) series.fields.set(field, family);
			let point = family.points.get(labels);
			if (!point) {
				point = { value: 0 };
				if (family.kind === 'gauge' && labels === overflow) point.overflowCycle = -1;
				family.points.set(labels, point);
			}
			this.#update(point, row, field, family.kind, value, gauges);
		}
	}

	#update(point: Point, row: Metric, field: string, kind: Kind, value: number, gauges?: Map<Point, number>) {
		if (kind !== 'gauge') {
			if (!Number.isFinite(point.value + value)) {
				this.#dropped++;
				return;
			}
			if (kind === 'histogram') {
				const buckets = (point.buckets ??= new Buckets());
				for (const entry of row.distribution) {
					const sample = typeof entry === 'number' ? entry : entry.value;
					const index = sample <= 0 ? FIRST : Math.max(FIRST, Math.min(LAST + 1, bucketIndex(sample, -1)));
					buckets.record(index, typeof entry === 'number' ? 1 : entry.count);
				}
			}
			point.value += value;
			return;
		}
		const metric = row.metric;
		if (metric === METRIC.FULL_TEXT && row.activeHandles === 0 && gauges) {
			// A close is conclusive for a named index only. Other indexes in overflow may still be live.
			point.threads ??= point.overflowCycle === undefined ? 'mean' : 'max';
			if (point.overflowCycle === undefined) gauges.set(point, -Infinity);
			return;
		}
		if (!gauges && row.database != null) point.storageCycle = this.#cycle;
		if (point.overflowCycle !== undefined) {
			if (gauges) {
				point.threads = 'max';
				gauges.set(point, Math.max(gauges.get(point) ?? -Infinity, value));
			} else {
				point.value = point.overflowCycle === this.#cycle ? Math.max(point.value, value) : value;
				point.overflowCycle = this.#cycle;
			}
		} else if (metric === 'memory' && field === 'rss') {
			// RSS is process-wide even when process.memoryUsage() is called from a worker.
			point.value = value;
		} else if (gauges && (row.byThread || row.perThread || metric === METRIC.UTILIZATION)) {
			point.threads = row.byThread ? 'sum' : MAX_MEASURE_NAME.test(field) ? 'max' : 'mean';
			gauges.set(point, value);
		} else point.value = value;
	}

	removeThread(threadId: number) {
		this.#threadGauges.delete(threadId);
		this.#sparse.delete(threadId);
	}

	#liveGauge(point: Point, snapshots: Map<number, Map<Point, number>>): number {
		let result = point.threads === 'max' ? -Infinity : 0;
		let count = 0;
		for (const gauges of snapshots.values()) {
			const value = gauges.get(point);
			if (value === undefined || value === -Infinity) continue;
			result = point.threads === 'max' ? Math.max(result, value) : result + value;
			count++;
		}
		return !count ? 0 : point.threads === 'mean' ? result / count : result;
	}

	// Keep arrival order across yields. Never delay a raw write to drain a slow scrape accumulator.
	report(threadId: number, rows: Metric[], exited: (id: number) => boolean): Promise<void> {
		const previous = this.#folding;
		const cost = Math.max(1, rows.length);
		if (previous && this.#pending + cost > MAX_PENDING_ROWS) {
			this.#dropped += rows.length;
			return Promise.resolve();
		}
		this.#pending += cost;
		if (!previous) this.#foldBudget = new EventLoopBudget();
		const sparse = this.#sparse;
		const fold = () => this.#fold(threadId, rows, exited, sparse);
		const next = previous ? previous.then(fold, fold) : fold();
		this.#folding = next;
		const settled = () => {
			this.#pending -= cost;
			if (this.#folding === next) this.#folding = undefined;
		};
		void next.then(settled, settled);
		return next;
	}

	async #fold(
		threadId: number,
		rows: Metric[],
		exited: (id: number) => boolean,
		sparse: Map<number, Map<Point, number>>
	) {
		const gauges = new Map<Point, number>();
		let updates: Map<Point, number> | undefined;
		for (const row of rows) {
			const pause = this.#foldBudget.pause();
			if (pause) await pause;
			this.#record(row, row.metric === METRIC.FULL_TEXT ? (updates ??= new Map()) : gauges);
		}
		if (threadId < 0 || exited(threadId)) return;
		this.#threadGauges.set(threadId, gauges);
		// A full-text report is incremental. A window without that index says nothing about its gauges.
		if (updates) {
			const live = sparse.get(threadId) ?? new Map<Point, number>();
			for (const [point, value] of updates) {
				if (value === -Infinity) live.delete(point);
				else live.set(point, value);
			}
			sparse.set(threadId, live);
		}
	}

	clearFullText() {
		this.#sparse = new Map();
	}

	beginCollection() {
		this.#cycle++;
	}

	endCollection() {
		this.#completedCycle = this.#cycle;
	}

	collect(row: Metric, counters?: readonly string[]) {
		// Storage rows name database, table and log, which the built-in declarations label as such.
		const { database, table, log } = row;
		this.#record({ ...row, path: database, method: table, type: log }, undefined, counters);
	}

	scrape(format: MetricsFormat): AsyncIterable<string> {
		const state = { cancelled: false };
		const iterator = this.#render(format, state);
		return {
			[Symbol.asyncIterator]() {
				return {
					next: () => iterator.next(),
					return() {
						// An async generator queues return() behind the paused next().
						state.cancelled = true;
						return iterator.return(undefined);
					},
				};
			},
		};
	}

	async *#render(format: MetricsFormat, state: { cancelled: boolean }) {
		const open = format === 'openmetrics';
		const budget = new EventLoopBudget();
		yield fixedMetrics(open, this.#dropped);
		if (state.cancelled) return;
		for (const [name, family] of this.#families) {
			let prefix = header(name, family, open);
			for (const [labels, point] of family.points) {
				const pause = budget.pause();
				if (pause) {
					await pause;
					if (state.cancelled) return;
				}
				if (point.storageCycle !== undefined && point.storageCycle < this.#completedCycle) continue;
				const reading = point.threads
					? { value: this.#liveGauge(point, family.metric === METRIC.FULL_TEXT ? this.#sparse : this.#threadGauges) }
					: point;
				yield prefix + formatSample(name, labels, reading, family, open);
				if (state.cancelled) return;
				prefix = '';
			}
		}
		if (open) yield '# EOF\n';
	}
}
