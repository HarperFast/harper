import { EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { packageJson } from '../../utility/packageUtils.js';
import { bucketIndex, Buckets } from './historyHistogram.ts';
import { MAX_METRICS, METRIC, OVERFLOW_PATH, SERIES_ATTRIBUTES, seriesOverflows } from './metadata.ts';
import type { Metric } from './write.ts';

export type MetricsFormat = 'openmetrics' | 'prometheus';
type Kind = 'counter' | 'gauge' | 'histogram';
interface Point {
	value: number;
	buckets?: Buckets;
}
interface Family {
	metric: string;
	field: string;
	kind: Kind;
	points: Map<string, Point>;
}

// Bucket i ends at 4^(i+1). The edge buckets include everything below 1/64 and above 1 MiB.
const FIRST = -4;
const LAST = 9;
const OTHER = 'path="' + OVERFLOW_PATH + '"';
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
const LABELS = ['path', 'method', 'type'];
const MAX_LABEL_LENGTH = 256;
export const MAX_METRIC_SERIES = 1000;
export const MAX_SCRAPE_SERIES = 4096;

function escapeLabel(value: string): string {
	return value.toWellFormed().replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

function labelsFor(row: Metric, knownOperation: (name: string) => boolean): string {
	const labels = [];
	for (const key of LABELS) {
		const value = row[key];
		if (value == null || value === '') continue;
		if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return OTHER;
		const text = String(value);
		if (text.length > MAX_LABEL_LENGTH || (key === 'path' && row.type === 'operation' && !knownOperation(text)))
			return OTHER;
		labels.push(key + '="' + escapeLabel(text) + '"');
	}
	const key = labels.join(',');
	return Buffer.byteLength(key) > MAX_LABEL_LENGTH ? OTHER : key;
}

function header(name: string, family: Family, open: boolean): string {
	const { metric, kind } = family;
	let unit = '';
	if (kind === 'histogram') {
		if (metric === 'bytes-sent' || metric === 'bytes-received') unit = ' in bytes';
		if (
			metric === 'duration' ||
			metric === 'transfer' ||
			metric === METRIC.REQUEST_TIME ||
			metric === METRIC.TRANSACTION_COMMIT_TIME
		)
			unit = ' in milliseconds';
	}
	const sample = !open && kind === 'counter' ? name + '_total' : name;
	return `# HELP ${sample} Harper analytics ${kind} for ${name.slice(7)}${unit}.\n# TYPE ${sample} ${kind}\n`;
}

function formatSample(name: string, labels: string, point: Point, kind: Kind, open: boolean): string {
	const dimensions = labels ? '{' + labels + '}' : '';
	if (!point.buckets) return name + (kind === 'counter' ? '_total' : '') + dimensions + ' ' + point.value + '\n';

	const { indexes, counts } = point.buckets;
	const prefix = name + '_bucket{' + (labels ? labels + ',' : '') + 'le="';
	let output = '';
	let cumulative = 0;
	let next = 0;
	for (let i = FIRST; i <= LAST + 1; i++) {
		if (indexes[next] === i) cumulative += counts[next++];
		const bound = 4 ** (i + 1);
		const le = i > LAST ? '+Inf' : open && bound >= 1 ? bound.toFixed(1) : String(bound);
		output += prefix + le + '"} ' + cumulative + '\n';
	}
	return output + `${name}_count${dimensions} ${cumulative}\n${name}_sum${dimensions} ${point.value}\n`;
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
		`# HELP ${loss} Measurements dropped at the analytics family limit.\n# TYPE ${loss} counter\n` +
		`harper_metrics_dropped_total ${dropped}\n`
	);
}

export class Metrics {
	#series = new Map<string, Set<string>>();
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
	#threadGauges = new Map<number, Map<Point, number>>();
	#knownOperation: (name: string) => boolean;

	constructor(knownOperation: (name: string) => boolean) {
		this.#knownOperation = knownOperation;
	}

	#point(metric: string, field: string, kind: Kind, labels: string): Point | undefined {
		const name = 'harper_' + (metric + (field ? '_' + field : '')).replace(/[^a-zA-Z0-9_]/g, '_');
		let family = this.#families.get(name);
		if (!family) {
			if (this.#families.size >= MAX_METRICS) {
				this.#dropped++;
				return;
			}
			// A second family cannot claim an existing sample name, including a histogram's derived names.
			const suffixes =
				kind === 'histogram'
					? ['', '_bucket', '_count', '_sum', '_created']
					: kind === 'counter'
						? ['', '_total', '_created']
						: [''];
			if (suffixes.some((suffix) => this.#reserved.has(name + suffix))) return;
			for (const suffix of suffixes) this.#reserved.add(name + suffix);
			this.#families.set(name, (family = { metric, field, kind, points: new Map() }));
		} else if (family.metric !== metric || family.field !== field || family.kind !== kind) return;
		const existing = family.points.get(labels);
		if (existing) return existing;
		// Charge every output point, including separate fields on a single input row. Overflow
		// has its own reserved slot per family and must keep accumulating after either cap.
		if (labels !== OTHER) {
			let series = this.#series.get(metric);
			if (
				this.#admitted >= MAX_SCRAPE_SERIES ||
				seriesOverflows(series?.has(labels) ?? false, series?.size ?? 0, MAX_METRIC_SERIES)
			)
				labels = OTHER;
			else {
				if (!series) this.#series.set(metric, (series = new Set()));
				series.add(labels);
				this.#admitted++;
			}
		}
		let point = family.points.get(labels);
		if (!point) family.points.set(labels, (point = { value: 0 }));
		return point;
	}

	#record(row: Metric, gauges?: Map<Point, number>, counters?: readonly string[]) {
		const { metric, distribution, count, total } = row;
		if (typeof metric !== 'string' || !metric || metric.length > MAX_LABEL_LENGTH) return;
		const labels = labelsFor(row, this.#knownOperation);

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
			const point = this.#point(metric, '', 'histogram', labels);
			if (!point) return;
			const buckets = (point.buckets ??= new Buckets());
			for (const entry of distribution) {
				const value = typeof entry === 'number' ? entry : entry.value;
				const index = value <= 0 ? FIRST : Math.max(FIRST, Math.min(LAST + 1, bucketIndex(value, -1)));
				buckets.record(index, typeof entry === 'number' ? 1 : entry.count);
			}
			point.value += sum;
			return;
		}
		const add = (field: string, value: number) => {
			if (!Number.isFinite(value) || value < 0) return;
			const point = this.#point(metric, field, 'counter', labels);
			if (point) point.value += value;
		};
		add('', count);
		add('sum', total);
		for (const [field, value] of Object.entries(row)) {
			if (NON_MEASURES.has(field) || !Number.isFinite(value) || !field || field.length > MAX_LABEL_LENGTH) continue;
			if (counters?.includes(field) || (metric === METRIC.RESOURCE_USAGE && field !== 'cpuUtilization')) {
				add(field, value);
				continue;
			}
			const point = this.#point(metric, field, 'gauge', labels);
			if (!point) continue;
			if (row.byThread && gauges) gauges.set(point, (gauges.get(point) ?? 0) + value);
			else point.value = value;
		}
	}

	removeThread(threadId: number) {
		const previous = this.#threadGauges.get(threadId);
		if (!previous) return;
		for (const [point, value] of previous) point.value -= value;
		this.#threadGauges.delete(threadId);
	}

	async report(threadId: number, rows: Metric[], exited: (id: number) => boolean) {
		const budget = new EventLoopBudget();
		const gauges = new Map<Point, number>();
		for (const row of rows) {
			const pause = budget.pause();
			if (pause) await pause;
			this.#record(row, gauges);
		}
		this.removeThread(threadId);
		if (!exited(threadId)) {
			this.#threadGauges.set(threadId, gauges);
			for (const [point, value] of gauges) point.value += value;
		}
	}

	collect(row: Metric, counters?: readonly string[]) {
		const path = [row.database, row.table, row.log].filter((part) => part != null).join('.');
		this.#record({ ...row, path }, undefined, counters);
	}

	async *scrape(format: MetricsFormat): AsyncIterable<string> {
		const open = format === 'openmetrics';
		const budget = new EventLoopBudget();
		yield fixedMetrics(open, this.#dropped);
		for (const [name, family] of this.#families) {
			let prefix = header(name, family, open);
			for (const [labels, point] of family.points) {
				const pause = budget.pause();
				if (pause) await pause;
				yield prefix + formatSample(name, labels, point, family.kind, open);
				prefix = '';
			}
		}
		if (open) yield '# EOF\n';
	}
}
