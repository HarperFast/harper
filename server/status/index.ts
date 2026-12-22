import { table } from '../../resources/databases.ts';
import { handleHDBError, hdbErrors } from '../../utility/errors/hdbError.ts';
import { loggerWithTag } from '../../utility/logging/logger.ts';
import { validateStatus } from '../../validation/statusValidator.ts';
import { type StatusId, type StatusValueMap, type StatusRecord, DEFAULT_STATUS_ID } from './definitions.ts';
import { internal as statusInternal, type AggregatedComponentStatus } from '../../components/status/index.ts';
import type { ComponentStatusAbnormality, ComponentStatusSummary } from '../../components/status/types.ts';
import { buildHierarchy, type StatusNode } from '../../components/status/hierarchy.ts';
import { restartNeeded } from '../../components/requestRestart.ts';
import {
	featureActivationNeedsRestart,
	getFeatureActivationStatus,
	type FeatureActivationStatus,
} from '../../upgrade/featureActivation.ts';
import { sendItcEvent } from '../threads/itc.ts';
import { onMessageByType, workers } from '../threads/manageThreads.ts';
import { configuredHttpThreadCount } from '../threads/workerPools.ts';
import { CONFIG_PARAMS, ITC_EVENT_TYPES, THREAD_TYPES } from '../../utility/hdbTerms.ts';
import * as env from '../../utility/environment/environmentManager.ts';

export { clearStatus as clear, getStatus as get, setStatus as set };

// Re-export types for convenience
export type { StatusId, StatusRecord, StatusValueMap } from './definitions.ts';

export { STATUS_IDS, DEFAULT_STATUS_ID } from './definitions.ts';

const { HTTP_STATUS_CODES } = hdbErrors;
// For direct function calls, we don't need the operation fields
type StatusRequestBody = {
	id: StatusId;
	components?: boolean;
	// Opt in to the resolved HTTP/upgrade/WebSocket middleware chains in the aggregated (no-id)
	// response (#1573). Off by default so routine polling avoids the cross-thread lookup.
	middleware?: boolean;
};

type StatusWriteRequestBody<T extends StatusId = StatusId> = {
	id?: T;
	status: StatusValueMap[T];
};

// Lazy-initialize the Status table to avoid initialization issues during module import
let _statusTable: ReturnType<typeof table>;

function getStatusTable(): any {
	if (!_statusTable) {
		_statusTable = table({
			database: 'system',
			table: 'hdb_status',
			replicate: false,
			attributes: [
				{
					name: 'id',
					isPrimaryKey: true,
				},
				{
					name: 'status',
				},
				{
					name: '__createdtime__',
				},
				{
					name: '__updatedtime__',
				},
			],
		});
	}
	return _statusTable;
}

/** Stores a record a built-in writer owns, under an id and with fields `set_status` does not accept. */
export function setRecord(id: string, fields: Record<string, unknown>): Promise<void> {
	return getStatusTable().put(id, fields);
}

// Export Status as a getter for compatibility with modules that need direct table access
export const Status = {
	get primaryStore() {
		return getStatusTable().primaryStore;
	},
};

const statusLogger = loggerWithTag('status');

function clearStatus({ id }: StatusRequestBody): Promise<boolean> {
	statusLogger.debug?.('clearStatus', id);
	return getStatusTable().delete(id);
}

type SerializedComponentStatusAbnormality = Omit<ComponentStatusAbnormality, 'error'> & {
	error?: string;
};

interface AggregatedComponentStatusWithName extends Omit<AggregatedComponentStatus, 'error' | 'abnormalities'> {
	name: string;
	error?: string;
	abnormalities?: Record<string, SerializedComponentStatusAbnormality>;
}

function serializeAbnormalities(
	abnormalities: Map<string, ComponentStatusAbnormality> | Record<string, ComponentStatusAbnormality>
): Record<string, SerializedComponentStatusAbnormality> {
	const entries = abnormalities instanceof Map ? abnormalities.entries() : Object.entries(abnormalities);
	const serialized: Record<string, SerializedComponentStatusAbnormality> = {};
	for (const [threadKey, abnormality] of entries) {
		serialized[threadKey] = {
			...abnormality,
			...(abnormality.error !== undefined && {
				error: statusInternal.serializeStatusError(abnormality.error),
			}),
		};
	}
	return serialized;
}

interface AllStatusSummary {
	systemStatus: Promise<AsyncIterable<StatusRecord>> | StatusRecord[];
	componentStatus: AggregatedComponentStatusWithName[];
	// False when a worker did not answer in time or the request to the workers failed.
	componentStatusComplete: boolean;
	components?: Record<string, StatusNode>;
	restartRequired: boolean;
	featureActivation: FeatureActivationStatus;
	// Only present when the request opts in with `middleware: true`.
	middlewareChains?: MiddlewareChainsSummary | null;
}

type MiddlewareChainsSummary = ReturnType<typeof import('../http.ts').describeMiddlewareChains>;

let nextChainsRequestId = 1;
let chainsResponseListenerAttached = false;
const pendingChainsRequests = new Map<number, (chains: MiddlewareChainsSummary) => void>();

function attachChainsResponseListener(): void {
	if (chainsResponseListenerAttached) return;
	onMessageByType(ITC_EVENT_TYPES.MIDDLEWARE_CHAINS_RESPONSE, ({ message }: any) => {
		const resolve = pendingChainsRequests.get(message.requestId);
		if (resolve) {
			pendingChainsRequests.delete(message.requestId);
			resolve(message.chains);
		}
	});
	chainsResponseListenerAttached = true;
}

// App HTTP middleware is only registered on worker threads, so when get_status runs on the main
// thread we ask an HTTP worker for its resolved chains (all workers register identically). Returns
// null if no worker answers within the timeout — mirrors queryWorkerForOpenApi in operationsServer.
function queryWorkerForMiddlewareChains(): Promise<MiddlewareChainsSummary | null> {
	attachChainsResponseListener();
	const requestId = nextChainsRequestId++;
	return new Promise((resolve) => {
		const timeoutHandle = setTimeout(() => {
			pendingChainsRequests.delete(requestId);
			resolve(null);
		}, 5000);
		pendingChainsRequests.set(requestId, (chains) => {
			clearTimeout(timeoutHandle);
			resolve(chains);
		});
		sendItcEvent({ type: ITC_EVENT_TYPES.MIDDLEWARE_CHAINS_REQUEST, message: { requestId } }).catch(() => {
			clearTimeout(timeoutHandle);
			pendingChainsRequests.delete(requestId);
			resolve(null);
		});
	});
}

// Introspect the resolved HTTP/upgrade/WebSocket middleware order (#1573). In a multi-worker
// deployment the app middleware is registered on the HTTP worker threads while the main thread
// carries only the operations-API middleware, so when an HTTP worker exists we fetch the chains from
// one over ITC. With no HTTP worker this thread is the app server itself (single-thread mode, or a
// worker serving the request) and reports locally. Job workers don't serve HTTP, so they're ignored.
async function getMiddlewareChains(): Promise<MiddlewareChainsSummary | null> {
	try {
		if (workers.some((worker: { name?: string }) => worker.name === THREAD_TYPES.HTTP))
			return await queryWorkerForMiddlewareChains();
		const { describeMiddlewareChains } = await import('../http.ts');
		return describeMiddlewareChains();
	} catch (error) {
		statusLogger.debug?.('getMiddlewareChains failed', error);
		return null;
	}
}

async function getAllStatus({ components, middleware }: Partial<StatusRequestBody>): Promise<AllStatusSummary> {
	statusLogger.debug?.('getAllStatus');
	const statusRecords = getStatusTable().search([]);

	const collection = drainOnLoadFailure() ? await refreshLoadFailures() : undefined;
	const { statuses: aggregatedStatuses, complete } = collection
		? { statuses: statusInternal.StatusAggregator.aggregate(collection.statuses), complete: collection.complete }
		: await statusInternal.query.allThreadsReport();
	const componentStatusArray: AggregatedComponentStatusWithName[] = Array.from(aggregatedStatuses.entries()).map(
		([name, status]) => ({
			name,
			...status,
			...(status.error !== undefined && { error: statusInternal.serializeStatusError(status.error) }),
			...(status.abnormalities !== undefined && {
				abnormalities: serializeAbnormalities(status.abnormalities),
			}),
		})
	);

	// The component flag is cleared by a restart of every worker, which leaves a restart-bound feature
	// as its process started it, so that half is derived, from the snapshot the response carries.
	const featureActivation = getFeatureActivationStatus();
	const restartRequired = restartNeeded() || featureActivationNeedsRestart(featureActivation);
	const failureMessage = collection?.message;

	const summary: AllStatusSummary = {
		systemStatus: failureMessage
			? await systemStatusWithAvailability(statusRecords, failureMessage)
			: (statusRecords as Promise<AsyncIterable<StatusRecord>>),
		componentStatus: componentStatusArray,
		componentStatusComplete: complete,
		restartRequired,
		featureActivation,
	};
	if (components === true) summary.components = buildHierarchy(aggregatedStatuses);
	if (middleware === true) summary.middlewareChains = await getMiddlewareChains();
	return summary;
}

function drainOnLoadFailure(): boolean {
	return env.get(CONFIG_PARAMS.STATUS_DRAINONLOADFAILURE) === true;
}

function loadFailureMessage(failed: string[]): string | undefined {
	return failed.length === 0 ? undefined : `Failed to load: ${failed.join(', ')}`;
}

function resolveAvailability(
	stored: StatusRecord<'availability'> | undefined,
	failureMessage: string | undefined
): StatusRecord<'availability'> | undefined {
	if (stored?.status === 'Unavailable' || !failureMessage) return stored;
	return { id: 'availability', status: 'Unavailable', message: failureMessage };
}

async function systemStatusWithAvailability(
	statusRecords: unknown,
	failureMessage: string | undefined
): Promise<StatusRecord[]> {
	const records: StatusRecord[] = [];
	let availabilityIndex = -1;
	for await (const record of statusRecords as AsyncIterable<StatusRecord>) {
		if (record.id === 'availability') availabilityIndex = records.length;
		records.push(record);
	}
	const availability = resolveAvailability(records[availabilityIndex] as StatusRecord<'availability'>, failureMessage);
	if (!availability) return records;
	if (availabilityIndex === -1) records.push(availability);
	else records[availabilityIndex] = availability;
	return records;
}

const LOAD_FAILURES_TTL_MS = 2000;
let loadFailures: { failed: string[]; message: string | undefined; at: number } | undefined;
type LoadFailureCollection = {
	statuses: Map<string, ComponentStatusSummary>;
	message: string | undefined;
	complete: boolean;
};
let loadFailuresRefresh: Promise<LoadFailureCollection> | undefined;

// A collection some thread did not answer cannot show that thread recovered.
function refreshLoadFailures(): Promise<LoadFailureCollection> {
	if (loadFailuresRefresh) return loadFailuresRefresh;
	const refresh: Promise<LoadFailureCollection> = statusInternal.crossThreadCollector
		.collectReport(statusInternal.componentStatusRegistry)
		.then(({ statuses, complete }) => {
			const collected = statusInternal.failedLoads(statuses, configuredHttpThreadCount() === 0);
			if (loadFailuresRefresh !== refresh) return { statuses, message: loadFailureMessage(collected), complete };
			const failed = complete || !loadFailures ? collected : [...new Set([...loadFailures.failed, ...collected])];
			const message = loadFailureMessage(failed);
			// Until one collection has had an answer from every thread, nothing is known of the threads that
			// did not answer, so a result that found no failure is not trusted for the TTL.
			loadFailures = {
				failed,
				message,
				at: complete || failed.length > 0 || Number.isFinite(loadFailures?.at) ? performance.now() : -Infinity,
			};
			return { statuses, message, complete };
		})
		.finally(() => {
			if (loadFailuresRefresh === refresh) loadFailuresRefresh = undefined;
		});
	loadFailuresRefresh = refresh;
	return refresh;
}

// A thread slow to answer must not stall a health probe once a result is cached.
function currentLoadFailures(): string | undefined | Promise<string | undefined> {
	if (!loadFailures || !Number.isFinite(loadFailures.at)) return refreshLoadFailures().then(({ message }) => message);
	if (!loadFailuresRefresh && performance.now() - loadFailures.at > LOAD_FAILURES_TTL_MS)
		refreshLoadFailures().catch((error) => statusLogger.warn?.('Could not refresh component load failures', error));
	return loadFailures.message;
}

export function resetLoadFailuresCache(): void {
	loadFailures = undefined;
	loadFailuresRefresh = undefined;
}

// Reads the other threads because the ones that serve requests are not necessarily this one.
async function getAvailabilityStatus(): Promise<StatusRecord<'availability'> | undefined> {
	const stored = (await getStatusTable().get('availability')) as StatusRecord<'availability'> | undefined;
	if (stored?.status === 'Unavailable') return stored;
	return resolveAvailability(stored, await currentLoadFailures());
}

function getStatus({
	id,
	components,
	middleware,
}: Partial<StatusRequestBody>): Promise<StatusRecord | AllStatusSummary> {
	if (!id) {
		statusLogger.debug?.('getStatus', 'all');
		return getAllStatus({ components, middleware });
	}

	statusLogger.debug?.('getStatus', id);
	if (id === 'availability' && drainOnLoadFailure()) return getAvailabilityStatus() as Promise<StatusRecord>;
	return getStatusTable().get(id) as unknown as Promise<StatusRecord>;
}

function setStatus<T extends StatusId = StatusId>({
	status,
	id = DEFAULT_STATUS_ID as T,
}: StatusWriteRequestBody<T>): Promise<StatusRecord<T>> {
	const validation = validateStatus({ status, id });
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	statusLogger.debug?.('setStatus', id, status);
	return getStatusTable().put(id, { status }) as Promise<StatusRecord<T>>;
}
