import type { Metric } from './write.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
const { forComponent } = harperLogger;
import { getAnalyticsHostnameTable, stableNodeId } from './hostnames.ts';
import type { Condition, Conditions } from '../ResourceInterface.ts';
import {
	MAX,
	METRIC,
	NEWEST,
	PER_OBSERVATION,
	SERIES_ATTRIBUTES,
	measureKind,
	type BuiltInMetricName,
} from './metadata.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { get as envGet } from '../../utility/environment/environmentManager.ts';
import { validateGetAnalytics } from '../../validation/analyticsValidator.ts';
import { handleHDBError, hdbErrors } from '../../utility/errors/hdbError.ts';
import { getThisNodeName } from '../../server/nodeName.ts';
import { historyDescribe, historyMetricNames, historyRead, rowFilterFor } from './historyRead.ts';
import { historyStoreForRead } from './history.ts';
import { metricDeclarations, type AnalyticsDeclaration } from './declarations.ts';

// default to one week time window for finding custom metrics
const defaultCustomMetricWindow = 1000 * 60 * 60 * 24 * 7;

const logger = forComponent('analytics');
const log = logger.conditional;

async function lookupHostname(nodeId: number): Promise<string | undefined> {
	const result = await getAnalyticsHostnameTable().get(nodeId);
	if (result?.hostname) return result.hostname;
	if (nodeId === stableNodeId(server.hostname)) return server.hostname;
	return undefined;
}

function isSelected(querySelect: string[], attr: string) {
	return selectsAll(querySelect) || querySelect.includes(attr);
}

interface GetAnalyticsRequest {
	operation?: string;
	metric: string;
	start_time?: number;
	end_time?: number;
	get_attributes?: string[];
	coalesce_time?: boolean;
	bucket_ms?: number;
	conditions?: Conditions;
	// Convenience filter for the rocksdb-txnlog-stats metric: restrict results to a single
	// transaction log by name (equivalent to a `log` equals condition).
	log?: string;
	// When true, fan the query out to every peer node and merge the results into one
	// cluster-wide response. Cleared before forwarding so peers only return their own.
	replicated?: boolean;
}

type GetAnalyticsResponse = AsyncIterable<Metric> | Metric[];

/**
 * Validates the `get_analytics` request and returns the analytics results.
 * @param req
 * @returns
 */
export async function getOp(req: GetAnalyticsRequest): Promise<GetAnalyticsResponse> {
	log.trace?.('get_analytics request:', req);
	const validationError = validateGetAnalytics(req);
	if (validationError) {
		throw handleHDBError(
			validationError,
			validationError.message,
			hdbErrors.HTTP_STATUS_CODES.BAD_REQUEST,
			undefined,
			undefined,
			true
		);
	}
	// `log` only identifies a row on the per-log rocksdb-txnlog-stats metric. Reject it for any
	// other metric rather than silently returning zero rows (no other metric has a `log` attribute).
	if (req.log !== undefined && req.metric !== METRIC.ROCKSDB_TXNLOG_STATS) {
		throw handleHDBError(
			new Error('invalid get_analytics request'),
			`The 'log' filter is only supported for the '${METRIC.ROCKSDB_TXNLOG_STATS}' metric`,
			hdbErrors.HTTP_STATUS_CODES.BAD_REQUEST,
			undefined,
			undefined,
			true
		);
	}
	// `replicated` fans the query out to every peer node and merges each node's
	// analytics into one cluster-wide result set. Fan-out is skipped when:
	//  - the request did not ask for it;
	//  - this is standalone core, which has no `server.nodes` (harper-pro populates it);
	//  - `hdb_analytics` already replicates across the cluster, in which case a local
	//    query already holds every node's rows and fanning out would double-count.
	//    The DB layer marks the table `replicate === false` only when it is *not*
	//    replicated (`analytics.replicate` is not `true`), which is exactly when fan-out helps.
	const analyticsReplicatedByDb = databases.system.hdb_analytics.replicate !== false;
	const peers = req.replicated && !analyticsReplicatedByDb && server.nodes?.length ? server.nodes : undefined;

	// When merging across the cluster, make sure every row keeps its origin `node`
	// attribute so callers can tell the nodes apart. An empty/absent `get_attributes`
	// already selects everything (including `node`), so only an explicit list needs it.
	let getAttributes = req.get_attributes;
	if (peers && getAttributes?.length && !isSelected(getAttributes, 'node')) {
		getAttributes = [...getAttributes, 'node'];
	}

	const localResults = await get(req.metric, {
		getAttributes,
		startTime: req.start_time,
		endTime: req.end_time,
		coalesceTime: req.coalesce_time,
		bucketMs: req.bucket_ms,
		additionalConditions: req.conditions,
		log: req.log,
	});

	if (!peers) return localResults;
	return mergeAnalyticsFromPeers(localResults, { ...req, get_attributes: getAttributes }, peers);
}

/**
 * Streams the local analytics, then appends each peer node's analytics. The same
 * query is forwarded to every peer with `replicated` cleared so each returns only
 * its own local metrics (no recursive fan-out). Best-effort: a peer that fails is
 * logged and omitted rather than failing the whole query.
 */
async function* mergeAnalyticsFromPeers(
	localResults: AsyncIterable<Metric> | Iterable<Metric>,
	req: GetAnalyticsRequest,
	peers: { name: string }[]
): AsyncGenerator<Metric> {
	const thisNode = getThisNodeName();
	const peerReq = { ...req, replicated: false };
	if (req.bucket_ms) {
		peerReq.get_attributes = withBucketInputs(req.get_attributes);
		// a peer that predates bucket_ms would still coalesce, moving rows across bucket edges
		delete peerReq.coalesce_time;
	}
	// `sendOperationToNode` is typed for a node name string, but the replication
	// implementation expects the full node object (the stub-vs-impl mismatch that
	// `restart` works around the same way).
	const sendOperationToNode = server.replication.sendOperationToNode as unknown as (
		node: { name: string },
		operation: unknown
	) => Promise<{ results?: Metric[] } | Metric[]>;

	const peerResults = peers
		.filter((node) => node.name !== thisNode)
		.map((node) =>
			sendOperationToNode(node, peerReq).then(
				// an array response is wrapped as `{ results }` over the replication channel;
				// fall back to an empty list for any other (malformed) shape so a bad peer
				// can't break the merge
				(response): Metric[] =>
					Array.isArray(response) ? response : Array.isArray(response?.results) ? response.results : [],
				(error: Error): Metric[] => {
					logger.warn(`get_analytics replication to node '${node.name}' failed; omitting its results`, error);
					return [];
				}
			)
		);

	yield* localResults;
	for (const peerResult of peerResults) {
		const rows = await peerResult;
		// A peer that predates `bucket_ms` ignores it and returns stored rows, so every peer's rows are
		// folded here too; rows a peer already bucketed fold into themselves.
		if (req.bucket_ms) {
			// only a peer that bucketed returns every row on a bucket edge; a raw row's bucketRows is a measure
			const bucketed = rows.length > 0 && rows.every((row) => Number.isFinite(row?.id) && row.id % req.bucket_ms === 0);
			for await (const row of bucketResults(rows, req.bucket_ms, false, bucketed))
				yield projectBucketedRow(row, req.get_attributes);
		} else yield* rows;
	}
}

const BUCKET_INPUT_ATTRIBUTES = [...SERIES_ATTRIBUTES, 'count', 'total', 'cumulative'];

function selectsAll(getAttributes: string[] | undefined): boolean {
	return !getAttributes?.length || getAttributes.includes('*');
}

function withBucketInputs(getAttributes: string[] | undefined): string[] | undefined {
	if (selectsAll(getAttributes)) return getAttributes;
	return [...new Set([...getAttributes, ...BUCKET_INPUT_ATTRIBUTES])];
}

function projectBucketedRow(row: Metric, getAttributes: string[] | undefined): Metric {
	if (selectsAll(getAttributes)) return row;
	for (const attribute in row) {
		if (attribute !== 'id' && attribute !== 'bucketRows' && !getAttributes.includes(attribute)) delete row[attribute];
	}
	return row;
}

interface BucketAccumulator {
	row: Metric;
	latest: number;
	rows: number;
	sums: Record<string, number>;
	weights: Record<string, number>;
	total: number;
	count: number;
}

/**
 * Folds rows into one per (`bucketMs` epoch bucket, node, series), as described in DESIGN.md. Rows are
 * stored rows (`id` = [time, nodeId]) or a peer's response (`id` = time, with `node`). With
 * `ordered`, the rows must arrive in time order; otherwise they are all read and sorted first, since a
 * cumulative switch folds differently out of order. `bucketed` marks peer rows whose `bucketRows` is a weight.
 */
export async function* bucketResults(
	rows: AsyncIterable<Metric> | Iterable<Metric>,
	bucketMs: number,
	ordered: boolean,
	bucketed = false
): AsyncGenerator<Metric> {
	if (!ordered) {
		const held: Metric[] = [];
		for await (const input of rows) if (Number.isFinite(rowTime(input))) held.push(input);
		held.sort((a, b) => rowTime(a) - rowTime(b));
		rows = held;
	}
	const open = new Map<string, BucketAccumulator>();
	let openBucket: number | undefined;
	const keyParts: unknown[] = [];
	for await (const input of rows) {
		const time = rowTime(input);
		if (!Number.isFinite(time)) continue;
		const stored = Array.isArray(input.id);
		const nodeKey = stored ? input.id[1] : input.node;
		const bucket = Math.floor(time / bucketMs) * bucketMs;
		if (bucket !== openBucket) {
			for (const accumulator of open.values()) yield finishBucket(accumulator);
			open.clear();
			openBucket = bucket;
		}
		keyParts.length = 0;
		keyParts.push(bucket, keyPart(nodeKey));
		for (const attribute of SERIES_ATTRIBUTES) keyParts.push(keyPart(input[attribute]));
		const key = JSON.stringify(keyParts);
		let accumulator = open.get(key);
		if (!accumulator) {
			accumulator = {
				row: { id: stored ? [bucket, nodeKey] : bucket },
				latest: -Infinity,
				rows: 0,
				sums: Object.create(null),
				weights: Object.create(null),
				total: 0,
				count: 0,
			};
			open.set(key, accumulator);
		}
		foldIntoBucket(accumulator, input, time, bucketed && !stored);
	}
	for (const accumulator of open.values()) yield finishBucket(accumulator);
}

function rowTime(input: Metric): number {
	if (input === null || typeof input !== 'object') return NaN;
	return Array.isArray(input.id) ? input.id[0] : input.id;
}

// Harper's BigInt.prototype.toJSON throws
function keyPart(value: unknown) {
	return typeof value === 'bigint' ? { bigint: String(value) } : (value ?? null);
}

function foldIntoBucket(accumulator: BucketAccumulator, input: Metric, time: number, folded: boolean) {
	const weight = folded && Number.isFinite(input.bucketRows) && input.bucketRows > 0 ? input.bucketRows : 1;
	const isLatest = time >= accumulator.latest;
	if (isLatest) accumulator.latest = time;
	const cumulative = input.cumulative === true;
	const switched = cumulative !== (accumulator.row.cumulative === true);
	if (switched && !isLatest && accumulator.rows > 0) return;
	if (switched && isLatest) {
		accumulator.row = { id: accumulator.row.id };
		accumulator.sums = Object.create(null);
		accumulator.weights = Object.create(null);
		accumulator.total = accumulator.count = accumulator.rows = 0;
	}
	accumulator.rows += weight;
	if (cumulative) {
		if (isLatest) {
			const { bucketRows: _bucketRows, ...newest } = input;
			accumulator.row = { ...newest, id: accumulator.row.id };
		}
		return;
	}
	const { row, sums, weights } = accumulator;
	// `ratio` is total over count, and a period with one sample is stored without one; a peer's folded
	// row has averaged its total and count over different rows, so its own ratio carries the sum
	const observations = Number.isFinite(input.count) && input.count > 0 ? input.count * weight : 0;
	if (observations > 0 && weight > 1 && Number.isFinite(input.ratio)) {
		accumulator.total += input.ratio * observations;
		accumulator.count += observations;
	} else if (observations > 0 && Number.isFinite(input.total)) {
		accumulator.total += input.total * weight;
		accumulator.count += observations;
	}
	for (const attribute in input) {
		if (attribute === 'id' || attribute === 'bucketRows') continue;
		const value = input[attribute];
		const kind = measureKind(attribute);
		if (kind === MAX) {
			if (Number.isFinite(value))
				row[attribute] = Number.isFinite(row[attribute]) ? Math.max(row[attribute], value) : value;
			continue;
		}
		if (kind === NEWEST || typeof value !== 'number' || !Number.isFinite(value)) {
			if (isLatest) row[attribute] = value;
			continue;
		}
		// the newest value stands in when no row weighs in, e.g. a percentile with no `count`
		if (isLatest) row[attribute] = value;
		const measureWeight = kind === PER_OBSERVATION ? observations : weight;
		if (measureWeight === 0) continue;
		sums[attribute] = (sums[attribute] ?? 0) + value * measureWeight;
		weights[attribute] = (weights[attribute] ?? 0) + measureWeight;
	}
}

function finishBucket({ row, rows, sums, weights, total, count }: BucketAccumulator): Metric {
	for (const attribute in sums) row[attribute] = sums[attribute] / weights[attribute];
	if (count > 0) row.ratio = total / count;
	row.bucketRows = rows;
	return row;
}

function conformCondition(condition: Condition): Condition {
	if ('conditions' in condition) {
		return {
			...condition,
			conditions: condition.conditions.map(conformCondition),
		};
	}
	return {
		attribute: condition.search_attribute ?? condition.attribute,
		comparator: condition.search_type ?? condition.comparator,
		value: condition.search_value ?? condition.value,
	};
}

async function* coalesceResults(
	results: Iterable<Metric> | AsyncIterable<Metric>,
	window: number
): AsyncGenerator<Metric> {
	let coalesceId: any;
	for await (const result of results) {
		const id = result.id;
		if (!coalesceId) {
			coalesceId = id;
		}
		const delta = Math.abs(id - coalesceId);
		if (delta < window) {
			yield { ...result, id: coalesceId };
		} else {
			yield result;
			coalesceId = id;
		}
	}
}

interface GetAnalyticsOpts {
	getAttributes?: string[];
	startTime?: number;
	endTime?: number;
	coalesceTime?: boolean;
	bucketMs?: number;
	additionalConditions?: Conditions;
	log?: string;
}

const ALWAYS = Symbol('always');

/** A condition with each one on `node` taken as true: a superset of what it matches, as no group negates. */
function withoutNode(condition: Condition): Condition | typeof ALWAYS {
	if ('conditions' in condition) {
		const kept = [];
		for (const inner of condition.conditions) {
			const simplified = withoutNode(inner);
			if (simplified !== ALWAYS) kept.push(simplified);
			else if (condition.operator === 'or') return ALWAYS;
		}
		return kept.length ? { ...condition, conditions: kept } : ALWAYS;
	}
	return condition.attribute === 'node' ? ALWAYS : condition;
}

async function* checkedRows(
	rows: AsyncIterable<Metric>,
	filter: (row: Metric, entry: undefined) => boolean,
	getAttributes: string[] | undefined
): AsyncGenerator<Metric> {
	for await (const row of rows) {
		if (!filter(row, undefined)) continue;
		if (!selectsAll(getAttributes)) {
			for (const attribute in row) if (attribute !== 'id' && !getAttributes.includes(attribute)) delete row[attribute];
		}
		yield row;
	}
}

export async function get(metric: string, opts?: GetAnalyticsOpts): Promise<GetAnalyticsResponse> {
	const store = historyStoreForRead();
	if (!store) return tableGet(metric, opts);
	const { getAttributes, additionalConditions, log: logName } = opts ?? {};
	const conditions: Conditions = [];
	if (logName !== undefined) conditions.push({ attribute: 'log', comparator: 'equals', value: logName });
	if (additionalConditions) conditions.push(...additionalConditions.map(conformCondition));
	// The store's rows carry `node`; a stored table row does not until its hostname is resolved, so a search would match
	// none of them. The table half then searches without those conditions and checks them all on the resolved rows.
	const searchConditions = conditions.map(withoutNode).filter((condition) => condition !== ALWAYS) as Conditions;
	const checkNode = JSON.stringify(searchConditions) !== JSON.stringify(conditions);
	const history = historyRead(store, metric, {
		getAttributes,
		startTime: opts?.startTime,
		endTime: opts?.endTime,
		bucketMs: opts?.bucketMs,
		conditions,
		hostname: () => lookupHostname(stableNodeId(server.hostname)).then((hostname) => hostname ?? server.hostname),
		tableRead: async (startTime, endTime, withNode) => {
			const rows = (await tableGet(metric, {
				...opts,
				startTime,
				endTime,
				bucketMs: undefined,
				// coalesced once, below, over both sources
				coalesceTime: undefined,
				...(checkNode
					? { log: undefined, additionalConditions: searchConditions, getAttributes: undefined }
					: {
							getAttributes:
								withNode && !selectsAll(getAttributes) ? [...withBucketInputs(getAttributes), 'node'] : getAttributes,
						}),
			})) as AsyncIterable<Metric>;
			// a bucketed read projects after its fold
			return checkNode ? checkedRows(rows, rowFilterFor(conditions), withNode ? undefined : getAttributes) : rows;
		},
	});
	if (!history) return tableGet(metric, opts);
	// a bucketed read does not coalesce, as today's table path does not
	if (opts?.coalesceTime && !opts.bucketMs)
		return coalesceResults(history, envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) * 1000);
	return history;
}

async function tableGet(metric: string, opts?: GetAnalyticsOpts): Promise<GetAnalyticsResponse> {
	const { getAttributes, startTime, additionalConditions, log: logName, bucketMs } = opts ?? {};
	// A bucketed read streams only when the window pins the scan to time order, so an open end is closed.
	const endTime = opts?.endTime ?? (bucketMs && startTime != null ? Number.MAX_SAFE_INTEGER : undefined);

	// A two-sided time window bounds the primary-key (`id` = [time, nodeId]) range on both ends. When we
	// have one, lead with it and pin execution order (below) so it drives the scan. `Table.search`
	// otherwise reorders conditions by estimated cost, but the planner estimates a primary-key `between`
	// as a flat 10% of the table (search.ts BETWEEN_ESTIMATE) rather than from the actual range width —
	// so on a large `hdb_analytics` table a narrow window looks costlier than `metric equals`, iteration
	// is driven off the metric index, and the metric's entire history is decoded instead of the window
	// (#1796). The proper long-term fix is a range-width-aware cost estimate in search.ts.
	const boundedWindow = startTime != null && endTime != null;
	const conditions: Conditions = [];
	if (boundedWindow) {
		conditions.push({ attribute: 'id', comparator: 'between', value: [startTime, endTime] });
	}
	conditions.push({ attribute: 'metric', comparator: 'equals', value: metric });
	if (logName !== undefined) {
		conditions.push({ attribute: 'log', comparator: 'equals', value: logName });
	}
	if (additionalConditions) {
		conditions.push(...additionalConditions.map(conformCondition));
	}
	// An open-ended range (only start or only end) can span the whole table, so we append it and leave
	// ordering to the planner rather than forcing an unbounded range to drive — which could scan the
	// full table for a selective metric.
	if (!boundedWindow) {
		if (startTime != null) {
			conditions.push({ attribute: 'id', comparator: 'greater_than_equal', value: startTime });
		}
		if (endTime != null) {
			conditions.push({ attribute: 'id', comparator: 'less_than', value: endTime });
		}
	}

	let select = (bucketMs ? withBucketInputs(getAttributes) : getAttributes) ?? [];

	// ensure we're always selecting id (an empty select array already selects everything, including id)
	if (!isSelected(select, 'id')) {
		select = [...select, 'id'];
	}

	// `snapshot: false` lets these (potentially long-running) analytics scans read against the
	// latest committed data without holding a consistent read snapshot open, so they stay easier
	// on the rest of the system (a pinned snapshot would block compaction for the scan's duration).
	const request: any = { conditions, allowConditionsOnDynamicAttributes: true, snapshot: false };
	if (boundedWindow) {
		request.enforceExecutionOrder = true;
	}
	if (select.length > 0) {
		request['select'] = select;
	}
	log.trace?.('get_analytics hdb_analytics.search request:', JSON.stringify(request));
	const searchResults = await databases.system.hdb_analytics.search(request);

	const selectsNode = isSelected(select, 'node');
	const toResult = async (result: Metric) => {
		// remove nodeId from 'id' attr and resolve it to the actual hostname and
		// add back in as 'node' attr if selected
		const nodeId = result.id[1];
		result = { ...result, id: result.id[0] };
		if (selectsNode) {
			log.trace?.(`get_analytics lookup hostname for nodeId: ${nodeId}`);
			const hostname = await lookupHostname(nodeId);
			result['node'] = hostname ?? nodeId;
		}
		log.trace?.(`get_analytics result:`, JSON.stringify(result));
		return result;
	};

	if (bucketMs) {
		return projectBuckets(bucketResults(searchResults, bucketMs, boundedWindow), getAttributes, toResult);
	}
	let results = searchResults.map(toResult);
	if (opts?.coalesceTime) {
		// coalescing window is the aggregate period converted to milliseconds
		const window = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) * 1000;
		results = coalesceResults(results, window);
	}

	return results;
}

async function* projectBuckets(
	buckets: AsyncIterable<Metric>,
	getAttributes: string[] | undefined,
	toResult: (row: Metric) => Promise<Metric>
): AsyncGenerator<Metric> {
	for await (const row of buckets) yield await toResult(projectBucketedRow(row, getAttributes));
}

type MetricType = 'builtin' | 'custom';

interface ListMetricsRequest {
	metric_types: MetricType[];
	custom_metrics_window?: number;
}

type ListMetricsResponse = string[];

export function listMetricsOp(req: ListMetricsRequest): Promise<ListMetricsResponse> {
	return listMetrics(req.metric_types, req.custom_metrics_window);
}

export async function listMetrics(
	metricTypes: MetricType[] = ['builtin'],
	customWindow: number = defaultCustomMetricWindow
): Promise<string[]> {
	let metrics: string[] = [];

	const builtins: BuiltInMetricName[] = Object.values(METRIC);

	if (metricTypes.includes('builtin')) {
		metrics = builtins;
	}

	if (metricTypes.includes('custom')) {
		const store = historyStoreForRead();
		const fromHistory = store ? historyMetricNames(store, new Set<string>(builtins), customWindow) : undefined;
		if (fromHistory && fromHistory.tableSince === undefined) {
			metrics.push(...fromHistory.names);
			return metrics;
		}
		const oldestCustomId = Date.now() - customWindow;
		const conditions: Conditions = [
			{
				attribute: 'id',
				comparator: 'greater_than',
				value: oldestCustomId,
			},
		];
		const metricConditions = builtins.map((c) => {
			return {
				attribute: 'metric',
				comparator: 'not_equal',
				value: c,
			} as Condition;
		});
		conditions.push(...metricConditions);
		// with history, the table is asked only about the part of the window before the store's first entry
		if (fromHistory?.tableUntil !== undefined)
			conditions.push({ attribute: 'id', comparator: 'less_than', value: fromHistory.tableUntil });
		const customMetricsSearch: any = {
			select: ['metric'],
			conditions: conditions,
		};
		const customMetrics = new Set<string>(fromHistory?.names);
		const searchResults = await databases.system.hdb_analytics.search(customMetricsSearch);
		for await (const record of searchResults) {
			customMetrics.add(record.metric);
		}

		metrics.push(...Array.from(customMetrics.values()));
	}

	return metrics;
}

interface DescribeMetricRequest {
	metric: string;
}

interface MetricDescription {
	name: string;
	type: string;
}

interface DescribeMetricResponse {
	attributes?: MetricDescription[];
	// a built-in metric's units for its named measures
	declaration?: AnalyticsDeclaration & { measures?: Readonly<Record<string, string>> };
}

export function describeMetricOp(req: DescribeMetricRequest): Promise<DescribeMetricResponse> {
	return describeMetric(req.metric);
}

export async function describeMetric(metric: string): Promise<DescribeMetricResponse> {
	const described = await describeRecorded(metric);
	const declared = metricDeclarations.get(metric);
	if (declared)
		described.declaration = declared.measures
			? { ...declared.declaration, measures: declared.measures }
			: declared.declaration;
	return described;
}

async function describeRecorded(metric: string): Promise<DescribeMetricResponse> {
	const store = historyStoreForRead();
	const described = store ? historyDescribe(store, metric) : undefined;
	if (described) return described;
	const lastEntrySearch: any = {
		conditions: [{ attribute: 'metric', comparator: 'equals', value: metric }],
		sort: {
			attribute: 'id',
			descending: true,
		},
		limit: 1,
	};
	const results = databases.system.hdb_analytics.search(lastEntrySearch);
	// node is a synthetic attribute, so make sure it's included
	const attributes = [{ name: 'node', type: 'string' }];
	for await (const result of results) {
		for (const attr in result) {
			if (result[attr] != null) attributes.push({ name: attr, type: typeof result[attr] });
		}
		const desc: DescribeMetricResponse = {
			attributes,
		};
		log.trace?.('describe_metric result:', JSON.stringify(desc));
		return desc;
	}
	// if no results, return empty object
	return {};
}
