import harperLogger from '../../utility/logging/harper_logger.ts';
import { METRIC } from './metadata.ts';

type MetricUnit = 'seconds' | 'milliseconds' | 'bytes' | 'ratio';
type Unit = MetricUnit | 'microseconds';
type LabelSlot = 'path' | 'method' | 'type';

export interface AnalyticsDeclaration {
	labels?: { path?: string; method?: string; type?: string };
	unit?: MetricUnit;
	description?: string;
}

export interface MetricDeclaration {
	readonly declaration: Readonly<AnalyticsDeclaration>;
	readonly labelNames: readonly [string, string, string];
	readonly unit?: Unit;
	readonly description?: string;
	readonly measures?: Readonly<Record<string, Unit>>;
	readonly key: string;
}

export const UNITS: Readonly<Record<Unit, { suffix: string; divisor: number }>> = {
	seconds: { suffix: 'seconds', divisor: 1 },
	milliseconds: { suffix: 'seconds', divisor: 1000 },
	microseconds: { suffix: 'seconds', divisor: 1e6 },
	bytes: { suffix: 'bytes', divisor: 1 },
	ratio: { suffix: 'ratio', divisor: 1 },
};

export const SLOTS: readonly LabelSlot[] = ['path', 'method', 'type'];
export const SUFFIXES = {
	histogram: ['', '_bucket', '_count', '_sum', '_created'],
	counter: ['', '_total', '_created'],
	gauge: [''],
} as const;
/** Names `/metrics` writes outside any declaration: the fixed families and the shared HTTP response family. */
export const FIXED_NAMES = [
	'harper_build',
	'harper_build_info',
	'harper_process_start_time_seconds',
	'harper_metrics_dropped',
	'harper_metrics_dropped_total',
	'harper_metrics_dropped_created',
	'harper_response',
	'harper_response_total',
	'harper_response_created',
];

interface Reported {
	admitted(metric: string): boolean;
	writes(name: string): boolean;
}

export function familyName(metric: string, field: string, unit?: { suffix: string }): string {
	const name = 'harper_' + (metric + (field ? '_' + field : '')).replace(/[^a-zA-Z0-9_]/g, '_');
	return unit ? name + '_' + unit.suffix : name;
}
export const DEFAULT_LABEL_NAMES = SLOTS as unknown as readonly [string, string, string];
const PUBLIC_UNITS = new Set<string>(['seconds', 'milliseconds', 'bytes', 'ratio']);
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/;
const MAX_METRIC_NAME = 256;
const MAX_DESCRIPTION = 1000;
// eslint-disable-next-line no-control-regex -- deliberate: reject control characters
const LINE_BREAKING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MAX_DECLARATIONS = 4096;

/** `response_<status>`: the built-in HTTP status counters, rendered as one family. */
export function isResponseMetric(metric: string): boolean {
	if (metric.length !== 12 || !metric.startsWith('response_')) return false;
	for (let i = 9; i < 12; i++) {
		const code = metric.charCodeAt(i);
		if (code < 48 || code > 57) return false;
	}
	return true;
}

function fail(metric: unknown, problem: string): never {
	throw new TypeError(`describeAnalytics(${JSON.stringify(String(metric).slice(0, 64))}): ${problem}`);
}

/**
 * Validates and normalizes a declaration; throws `TypeError`. Labels equal to their slot's default name are dropped, so
 * equivalent declarations compare equal.
 */
export function normalizeDeclaration(
	metric: unknown,
	input: unknown,
	measures?: Record<string, Unit>
): MetricDeclaration {
	if (typeof metric !== 'string' || !metric || metric.length > MAX_METRIC_NAME)
		fail(metric, `metric must be a string of 1 to ${MAX_METRIC_NAME} characters`);
	if (isResponseMetric(metric)) fail(metric, 'response_<status> metrics are built in');
	if (input === null || typeof input !== 'object' || Array.isArray(input))
		fail(metric, 'the declaration must be an object');
	for (const key of Object.keys(input)) {
		if (key !== 'labels' && key !== 'unit' && key !== 'description') fail(metric, `unknown property '${key}'`);
	}
	const { labels, unit, description } = input as AnalyticsDeclaration;
	const labelNames: [string, string, string] = [...DEFAULT_LABEL_NAMES];
	let declaredLabels: AnalyticsDeclaration['labels'];
	if (labels !== undefined) {
		if (labels === null || typeof labels !== 'object' || Array.isArray(labels))
			fail(metric, 'labels must be an object');
		for (const [slot, name] of Object.entries(labels)) {
			const index = SLOTS.indexOf(slot as LabelSlot);
			if (index < 0) fail(metric, `labels can only name the path, method and type slots, not '${slot}'`);
			if (name === undefined) continue;
			if (typeof name !== 'string' || !LABEL_NAME.test(name))
				fail(metric, `the ${slot} label name must match [a-zA-Z_][a-zA-Z0-9_]* and be at most 32 characters`);
			if (name === 'le' || name === 'quantile' || name.startsWith('__'))
				fail(metric, `the ${slot} label name '${name}' is reserved`);
			labelNames[index] = name;
			if (name !== slot) (declaredLabels ??= {})[slot] = name;
		}
		if (new Set(labelNames).size < labelNames.length)
			fail(metric, `label names must be distinct: ${labelNames.join(', ')}`);
	}
	if (unit !== undefined && !PUBLIC_UNITS.has(unit as string))
		fail(metric, "unit must be 'seconds', 'milliseconds', 'bytes' or 'ratio'");
	if (
		description !== undefined &&
		(typeof description !== 'string' ||
			!description ||
			description.length > MAX_DESCRIPTION ||
			!description.isWellFormed() ||
			LINE_BREAKING.test(description))
	)
		fail(metric, `description must be one line of 1 to ${MAX_DESCRIPTION} characters`);
	const declaration: AnalyticsDeclaration = {};
	if (declaredLabels) declaration.labels = Object.freeze(declaredLabels);
	if (unit !== undefined) declaration.unit = unit;
	if (description !== undefined) declaration.description = description;
	return Object.freeze({
		declaration: Object.freeze(declaration),
		labelNames: Object.freeze(labelNames),
		unit,
		description,
		measures: measures && Object.freeze(measures),
		key: JSON.stringify([labelNames, unit ?? null, description ?? null]),
	});
}

const ms = 'milliseconds';
const bytes = (...fields: string[]): Record<string, Unit> =>
	Object.fromEntries(fields.map((field) => [field, 'bytes']));
const MEMORY = bytes('rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers');
// main-thread collect() puts database, table and log in the path, method and type slots
const STORAGE_LABELS = { path: 'database', method: 'table', type: 'log' };

// Built-in metrics whose unit is known, and slots that always hold one kind of thing. Harper Pro declares its own.
// Built-in histograms without a unit: they record a size, or 1 where the size is unknown.
const UNITLESS_HISTOGRAMS = new Set(['db-read', 'db-write', 'db-message']);
const BUILT_IN: Record<string, [AnalyticsDeclaration, Record<string, Unit>?]> = {
	'duration': [{ unit: ms }],
	[METRIC.REQUEST_TIME]: [{ unit: ms }],
	'transfer': [{ unit: ms }],
	[METRIC.TRANSACTION_COMMIT_TIME]: [{ unit: ms }],
	'mqtt-delivery-latency': [{ unit: ms }],
	'bytes-sent': [{ unit: 'bytes' }],
	'bytes-received': [{ unit: 'bytes' }],
	'tls-handshake': [{ unit: ms, labels: { path: 'port' } }],
	'tls-reused': [{ labels: { path: 'port' } }],
	'service-unavailable': [{ labels: { path: 'port' } }],
	'cache-hit': [{ labels: { path: 'table' } }],
	'cache-resolution': [{ unit: ms, labels: { path: 'table', type: 'outcome' } }],
	'db-read': [{ labels: { path: 'table' } }],
	'db-write': [{ labels: { path: 'table' } }],
	'db-message': [{ labels: { path: 'table' } }],
	'model-calibrate': [{ unit: ms, labels: { method: 'outcome' } }],
	'connection': [{ labels: { path: 'protocol', method: 'event' } }],
	[METRIC.SUBSCRIPTION_OVERFLOW]: [{ labels: { path: 'transport' } }],
	'mqtt-refused': [{ labels: { path: 'reason', method: 'action' } }],
	'mqtt-disconnect': [{ labels: { path: 'cause' } }],
	[METRIC.FULL_TEXT]: [{ labels: { path: 'index', method: 'role' } }, { observationAgeMilliseconds: ms }],
	'memory': [{}, MEMORY],
	[METRIC.MAIN_THREAD_UTILIZATION]: [{}, { idle: ms, active: ms, taskQueueLatency: ms, ...MEMORY }],
	[METRIC.UTILIZATION]: [{}, { idle: ms, active: ms, utilization: 'ratio' }],
	// cpuUtilization is CPU time over wall time for the process, above 1 with several cores busy, so not a ratio
	[METRIC.RESOURCE_USAGE]: [{}, { userCPUTime: ms, systemCPUTime: ms }],
	[METRIC.EVENT_LOOP_DELAY]: [{}, { mean: ms, maxDelay: ms }],
	[METRIC.NODE_STORAGE]: [{}, bytes('size')],
	[METRIC.TABLE_SIZE]: [{ labels: STORAGE_LABELS }, bytes('size')],
	[METRIC.DATABASE_SIZE]: [{ labels: STORAGE_LABELS }, bytes('size', 'used', 'free', 'audit', 'transactionLog')],
	[METRIC.STORAGE_VOLUME]: [{ labels: STORAGE_LABELS }, bytes('available', 'free', 'size')],
	[METRIC.ROCKSDB_STATS]: [
		{ labels: STORAGE_LABELS },
		{
			...bytes(
				'bytesRead',
				'bytesWritten',
				'txnlogBytesWritten',
				'blockCacheUsage',
				'blockCacheCapacity',
				'txnlogTotalSizeBytes',
				'txnlogMappedBytes',
				'txnlogOverlayBytes',
				'txnlogReplayGapBytes'
			),
			stallMicros: 'microseconds',
		},
	],
	[METRIC.ROCKSDB_TXNLOG_STATS]: [
		{ labels: STORAGE_LABELS },
		{
			...bytes(
				'totalSizeBytes',
				'currentFileSize',
				'replayGapBytes',
				'memoryMappedBytes',
				'memoryOverlayBytes',
				'totalsBytesWritten'
			),
			purgeOldestFileAgeMs: ms,
		},
	],
};

// Built-ins with nothing to declare, and the measures of those that are gauges; the others are counts.
const UNDECLARED_BUILT_IN: Record<string, string[]> = {
	'success': [],
	'connections': [],
	'mqtt-backpressure': [],
	'decode-missing-structure': [],
	'ws-connections': ['connections'],
	'mqtt-connections': ['connections'],
	'mqtt-subscriptions': ['subscriptions'],
	'mqtt-backlog': ['unacknowledged', 'queued', 'waitingOnDrain'],
	'mqtt-backlog-peak': ['maxUnacknowledged', 'maxQueued'],
	[METRIC.WRITE_TRANSACTION_QUEUE_DEPTH]: ['depth', 'maxDepth'],
	[METRIC.READ_TRANSACTION_QUEUE_DEPTH]: ['depth', 'maxDepth'],
};

/** What a built-in records under its unit: observations, rendered as a histogram, or a count and total. */
export type BuiltInShape = 'histogram' | 'sum';
/** `unsampled`: counts or named measures without a unit of their own, and never observations. */
type RecordedShape = BuiltInShape | 'unsampled';
/** What decides the names a metric's families write. */
interface Named {
	readonly unit?: Unit;
	readonly measures?: Readonly<Record<string, Unit | undefined>>;
}

/**
 * The process's metric declarations, which the main thread's `/metrics` renderer and `describe_metric` read. A metric
 * keeps its first declaration, and a declaration that arrives after the metric's first admission is refused, so a
 * family's names never change within a process.
 */
export class MetricDeclarations {
	#declarations = new Map<string, MetricDeclaration>();
	// built-in families' unit-suffixed sample names by the metric and field that own them, so another metric admitted
	// first cannot take one
	#owners = new Map<string, string>();
	#shapes = new Map<string, RecordedShape>();
	#warned = new Set<string>();
	#capacityWarned = false;
	#warn: (message: string) => void;

	constructor(warn = (message: string) => harperLogger.forComponent('analytics').warn(message)) {
		this.#warn = warn;
		for (const name of FIXED_NAMES) this.#owners.set(name, '');
		for (const [metric, [declaration, measures]] of Object.entries(BUILT_IN))
			this.declare(metric, normalizeDeclaration(metric, declaration, measures), undefined, 'histogram');
		for (const [metric, fields] of Object.entries(UNDECLARED_BUILT_IN)) {
			const measures = fields.length ? Object.fromEntries(fields.map((field) => [field, undefined])) : undefined;
			this.#builtIn(metric, { measures }, {}, 'histogram');
		}
	}

	/** The `metric` and `field`, joined by a NUL, whose unit-suffixed family writes the sample `name`. */
	ownerOf(name: string): string | undefined {
		return this.#owners.get(name);
	}

	/** What the built-in `metric` records; `/metrics` refuses rows of another shape, only sampled ones if `unsampled`. */
	shapeOf(metric: string): RecordedShape | undefined {
		return this.#shapes.get(metric);
	}

	// A measure is a counter or a gauge only per row, so it reserves the counter's names, which cover the gauge's.
	*#ownedNames(metric: string, { unit, measures }: Named, shape: RecordedShape): Iterable<[string, string][]> {
		const families: [string, Unit | undefined, readonly string[]][] = [];
		if (shape === 'histogram') families.push(['', unit, SUFFIXES.histogram]);
		else if (shape === 'sum' || !measures)
			families.push(['', undefined, SUFFIXES.counter], ['sum', unit, SUFFIXES.counter]);
		for (const field in measures) families.push([field, measures[field], SUFFIXES.counter]);
		for (const [field, fieldUnit, suffixes] of families) {
			const name = familyName(metric, field, fieldUnit && UNITS[fieldUnit]);
			yield suffixes.map((suffix): [string, string] => [name + suffix, metric + '\0' + field]);
		}
	}

	// A family another metric already writes stays theirs, so none of its names is reserved.
	#reserve(metric: string, declared: Named, shape: RecordedShape, reported?: Reported) {
		for (const names of this.#ownedNames(metric, declared, shape)) {
			if (reported && names.some(([name]) => reported.writes(name))) continue;
			for (const [name, owner] of names) if (!this.#owners.has(name)) this.#owners.set(name, owner);
		}
	}

	get(metric: string): MetricDeclaration | undefined {
		return this.#declarations.get(metric);
	}

	/**
	 * Whether `declaration` is the one in effect for `metric` afterwards. A `builtIn` declaration, for a metric Harper
	 * itself records in that shape, also reserves the names the declaration in effect gives it.
	 */
	declare(metric: string, declaration: MetricDeclaration, reported?: Reported, builtIn?: BuiltInShape): boolean {
		const existing = this.#declarations.get(metric);
		// a component may have declared the metric before the module that records the built-in loaded
		if (existing && builtIn) this.#builtIn(metric, existing, declaration, builtIn, reported);
		if (existing) {
			if (existing.key === declaration.key) return true;
			this.#warnOnce(metric, `Analytics metric '${metric}' keeps its first declaration; a different one was ignored`);
			return false;
		}
		if (reported?.admitted(metric)) {
			this.#warnOnce(
				metric,
				`Analytics metric '${metric}' was declared after /metrics began reporting it; the declaration takes effect after a restart`
			);
			return false;
		}
		if (this.#declarations.size >= MAX_DECLARATIONS + Object.keys(BUILT_IN).length) {
			if (!this.#capacityWarned) {
				this.#capacityWarned = true;
				this.#warn(
					`Harper keeps at most ${MAX_DECLARATIONS} analytics declarations; '${metric}' and any declared after it were ignored`
				);
			}
			return false;
		}
		this.#declarations.set(metric, declaration);
		if (builtIn) this.#builtIn(metric, declaration, declaration, builtIn, reported);
		return true;
	}

	// Names /metrics already writes for an admitted metric stay as they are.
	#builtIn(metric: string, effective: Named, declared: Named, shape: BuiltInShape, reported?: Reported) {
		if (reported?.admitted(metric)) return;
		const recorded = declared.unit || UNITLESS_HISTOGRAMS.has(metric) ? shape : 'unsampled';
		this.#shapes.set(metric, recorded);
		this.#reserve(metric, effective, recorded, reported);
	}

	collided(metric: string, family: string, name: string) {
		const key = metric + '\0' + family;
		if (this.#warned.has(key)) return;
		this.#warnOnce(
			key,
			`Analytics metric '${metric}' has no ${family} on /metrics: another metric already writes ${name}`
		);
	}

	misshapen(metric: string, shape: RecordedShape) {
		this.#warnOnce(
			'\0\0' + metric,
			shape === 'unsampled'
				? `Analytics metric '${metric}' is a Harper metric that records no observations; /metrics leaves out numbers recorded under its name`
				: `Analytics metric '${metric}' is a Harper metric recorded as a ${shape}; /metrics leaves out rows of another shape`
		);
	}

	#warnOnce(key: string, message: string) {
		if (this.#warned.has(key) || this.#warned.size >= MAX_DECLARATIONS) return;
		this.#warned.add(key);
		this.#warn(message);
	}
}

/** This thread's declarations. Only the main thread's hold what components declare; workers send theirs there. */
export const metricDeclarations = new MetricDeclarations();
