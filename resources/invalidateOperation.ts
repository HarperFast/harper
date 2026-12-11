import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { HDB_ERROR_MSGS } from '../utility/errors/commonErrors.ts';
import { resolveTargetDatabase } from '../utility/common_utils.ts';
import { inspect } from 'node:util';
import harperLogger from '../utility/logging/harper_logger.ts';
import { validateInvalidateRequest } from '../validation/invalidateValidator.ts';
import { assertDatabaseResidencyAvailable, getDatabases } from './databases.ts';
import { transaction } from './transaction.ts';
import { isReadOnlyMode, readOnlyModeError } from './readOnlyMode.ts';
import {
	APPLICATION_STATE_MISSING,
	configuredExecuteTimeoutMs,
	operationForwardedAt,
} from '../server/serverHelpers/registeredOperations.ts';
import { operationLogViewOf } from '../utility/operationLogView.ts';
import { EVICTED, INVALIDATED, sourceCanGet } from './Table.ts';
import { releaseSearchOpening, searchOpening } from './Resource.ts';
import { writeKeyId } from './DatabaseTransaction.ts';
import type { Context, Id } from './ResourceInterface.ts';

// bounds the source calls one request makes at once
const REFRESH_CONCURRENCY = 8;
// bounds the records one transaction invalidates, so a selection of any size commits in steps
const INVALIDATE_BATCH_SIZE = 1000;
// a scan, or a run of records with nothing to refresh, settles synchronously and would otherwise hold the worker
const YIELD_INTERVAL = 1024;
// setTimeout fires at once for a delay past this
const MAX_TIMER_DELAY = 2 ** 31 - 1;
const DEADLINE_PASSED = Symbol('deadlinePassed');

interface InvalidateResponse {
	message: string;
	invalidated_hashes?: Id[];
	refreshed_hashes?: Id[];
	skipped_hashes: Id[];
	failed_hashes?: Id[];
	unconfirmed_hashes?: Id[];
}

export async function invalidateRecords(request: any): Promise<InvalidateResponse> {
	// leaves the work in flight time to finish before a forwarding caller stops waiting
	const deadline = (operationForwardedAt(request) ?? Date.now()) + configuredExecuteTimeoutMs() * 0.8;
	if (request.ids === undefined && request.hash_values !== undefined) request.ids = request.hash_values;
	const { error, value } = validateInvalidateRequest(request);
	if (error) throw new ClientError(error.message);
	if (isReadOnlyMode()) throw readOnlyModeError();
	const databaseName = resolveTargetDatabase(request);
	const tables = getDatabases()[databaseName];
	if (!tables) throw notOnThisWorker(new ClientError(HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(databaseName), 404));
	assertDatabaseResidencyAvailable(databaseName);
	const Table: any = Object.hasOwn(tables, request.table) ? tables[request.table] : undefined;
	if (!Table) throw notOnThisWorker(new ClientError(HDB_ERROR_MSGS.TABLE_NOT_FOUND(databaseName, request.table), 404));
	// only the canonical source reloads a record; an intermediate one, such as replication, does not
	if (!sourceCanGet(Table.source)) {
		throw notOnThisWorker(
			new ClientError(
				`Table '${databaseName}.${request.table}' is not a caching table, so it has no source to reload records from`
			)
		);
	}
	let ids: Id[];
	if (value.conditions) {
		const unsupported = unsupportedConditionAttribute(Table, value.conditions);
		if (unsupported !== undefined) {
			throw new ClientError(
				`Attribute '${unsupported}' is not a stored attribute of '${databaseName}.${request.table}'; invalidate conditions can only test the table's own stored attributes`
			);
		}
		ids = await selectCachedIds(Table, value.conditions, value.operator, request.hdb_user, deadline);
	} else ids = distinctIds(request.ids);
	const sealed = operationLogViewOf(request) !== undefined;
	return value.refresh
		? refreshRecords(Table, ids, request.hdb_user, sealed, deadline)
		: invalidateCachedRecords(Table, ids, request.hdb_user, sealed, deadline);
}

/** Whether this worker lacks the caching table a request names, which another worker's application may hold. */
export function lacksCachingTable(request: any): boolean {
	const tables = getDatabases()[resolveTargetDatabase(request)];
	const Table: any = tables && Object.hasOwn(tables, request.table) ? tables[request.table] : undefined;
	return !Table || !sourceCanGet(Table.source);
}

// a relationship or computed attribute is not stored on the record, so a stored copy can not be judged by it
function unsupportedConditionAttribute(Table: any, conditions: any[]): string | undefined {
	const pending = [...conditions];
	while (pending.length > 0) {
		const condition = pending.pop();
		if (condition.conditions) {
			for (const child of condition.conditions) pending.push(child);
			continue;
		}
		const attribute = Table.attributes.find((declared: any) => declared.name === condition.attribute);
		if (!attribute || attribute.relationship || attribute.computed) return condition.attribute;
	}
}

/**
 * The keys of the records that match the conditions and whose complete copy this node holds. The search runs over the
 * stored copies only, never the source, and finishes before anything is invalidated.
 */
async function selectCachedIds(Table: any, conditions: any[], operator: string, user: any, deadline: number) {
	const primaryKey = Table.primaryKey;
	// one replaceable waker: a race per read would leave a reaction on a shared timer promise for every match
	let wake: ((value: typeof DEADLINE_PASSED) => void) | undefined;
	// a timer can fire just before the clock reaches the deadline, and while no read is waiting to be woken
	let timedOut = false;
	const delay = Math.max(0, deadline - Date.now());
	// a deadline too far off for a timer is still checked between steps
	const timer =
		delay <= MAX_TIMER_DELAY
			? setTimeout(() => {
					timedOut = true;
					wake?.(DEADLINE_PASSED);
				}, delay)
			: undefined;
	const untilDeadline = (pending: PromiseLike<any>) =>
		new Promise<any>((resolve, reject) => {
			pending.then(resolve, reject);
			if (timedOut) resolve(DEADLINE_PASSED);
			else wake = resolve;
		});
	const outOfTime = () => timedOut || Date.now() >= deadline;
	let results: any;
	let opening: ReturnType<typeof searchOpening>;
	let iterator: Iterator<any> | AsyncIterator<any> | undefined;
	let finished = false;
	const ids: Id[] = [];
	// a range over a multi-valued index yields a key once for each value that matches
	const selected = new Set<unknown>();
	try {
		if (outOfTime()) throw selectionTimedOut(Table);
		let searching: any;
		try {
			searching = Table.search(
				{ conditions, operator, select: [primaryKey], allowFullScan: true },
				{ user, onlyIfCached: true, noCacheStore: true }
			);
			results = typeof searching?.then === 'function' ? await untilDeadline(searching) : searching;
		} catch (error) {
			// a plan refused after the deadline is answered as late, as a plan that succeeded after it is
			if (outOfTime()) throw selectionTimedOut(Table);
			throw error;
		}
		if (results === DEADLINE_PASSED) {
			searching.then(releaseLateSearch, () => {});
			throw selectionTimedOut(Table);
		}
		if (outOfTime()) throw selectionTimedOut(Table);
		opening = searchOpening(results);
		if (opening && (await untilDeadline(opening)) === DEADLINE_PASSED) throw selectionTimedOut(Table);
		if (outOfTime()) throw selectionTimedOut(Table);
		iterator = (results[Symbol.asyncIterator] ?? results[Symbol.iterator]).call(results);
		let scanned = 0;
		while (!outOfTime()) {
			let step: any = iterator.next();
			if (typeof step?.then === 'function') step = await untilDeadline(step);
			if (step === DEADLINE_PASSED || outOfTime()) break;
			if (step.done) {
				finished = true;
				return ids;
			}
			const id = step.value?.[primaryKey];
			const identity = id === undefined ? undefined : writeKeyId(id);
			// a stub keeps only its indexed values, so a condition on any other attribute can not judge it
			if (identity !== undefined && !selected.has(identity) && holdsCachedCopy(Table.primaryStore.getEntry(id))) {
				selected.add(identity);
				ids.push(id);
			}
			if (++scanned % YIELD_INTERVAL === 0) await new Promise((resolve) => setImmediate(resolve));
		}
		throw selectionTimedOut(Table);
	} finally {
		clearTimeout(timer);
		if (!finished) {
			if (iterator) {
				try {
					Promise.resolve(iterator.return?.()).catch(() => {});
				} catch {}
			} else if (results !== undefined && !opening && results !== DEADLINE_PASSED) releaseLateSearch(results);
		}
		if (opening) releaseSearchOpening(opening, finished);
	}
}

// a result nothing will read still holds its read snapshot until it is closed
function releaseLateSearch(results: any): void {
	try {
		if (results?.onDone !== undefined) {
			Promise.resolve(results.onDone?.()).catch(logLateSearchCloseFailure);
			return;
		}
		const opening = searchOpening(results);
		if (opening) return releaseSearchOpening(opening, false);
		// a result with neither closes only through an iterator, which is taken here just to close it
		const iterator = (results?.[Symbol.asyncIterator] ?? results?.[Symbol.iterator])?.call(results);
		Promise.resolve(iterator?.return?.()).catch(() => {});
	} catch (error) {
		logLateSearchCloseFailure(error);
	}
}
function logLateSearchCloseFailure(error: unknown) {
	harperLogger.warn('Closing a search that answered after its deadline failed', error);
}

function selectionTimedOut(Table: any): ServerError {
	return new ServerError(
		`Selecting the records of ${Table.tableName} that match the conditions ran out of time, so no record was changed`,
		503
	);
}

// by stored key, which is not JS value identity: [0] and [-0] are two keys, 'a' and ['a'] one
function distinctIds(ids: Id[]): Id[] {
	const seen = new Set<unknown>();
	return ids.filter((id) => {
		let identity: unknown;
		try {
			identity = writeKeyId(id);
		} catch {
			throw new ClientError('Primary key size is too large to encode as a key', 400);
		}
		return !seen.has(identity) && Boolean(seen.add(identity));
	});
}

// an isolated application registers its tables' sources only on its own worker
function notOnThisWorker(error: ClientError): ClientError {
	(error as any).code = APPLICATION_STATE_MISSING;
	return error;
}

function holdsCachedCopy(entry: any): boolean {
	return entry?.value != null && !(entry.metadataFlags & (INVALIDATED | EVICTED));
}

// a refresh reloads a stub too, so its next read does not wait for the source
function holdsRecord(entry: any): boolean {
	return Boolean(entry && (entry.value != null || entry.metadataFlags & (INVALIDATED | EVICTED)));
}

async function invalidateCachedRecords(
	Table: any,
	ids: Id[],
	user: any,
	sealed: boolean,
	deadline: number
): Promise<InvalidateResponse> {
	const invalidated: Id[] = [];
	const skipped: Id[] = [];
	const unconfirmed: Id[] = [];
	let committed = 0;
	let batchFailed = false;
	while (committed < ids.length && Date.now() < deadline) {
		let end = Math.min(committed + INVALIDATE_BATCH_SIZE, ids.length);
		const batchInvalidated: Id[] = [];
		const batchSkipped: Id[] = [];
		const context: Context = { user };
		try {
			await transaction(context, async () => {
				for (let index = committed; index < end; index++) {
					if (Date.now() >= deadline) {
						end = index;
						break;
					}
					const id = ids[index];
					if (!holdsCachedCopy(Table.primaryStore.getEntry(id))) {
						batchSkipped.push(id);
						continue;
					}
					// as every key read back from storage is dispatched, so a composite key is never split
					await Table.invalidate({ id }, context);
					batchInvalidated.push(id);
				}
			});
		} catch (error) {
			// the batch landed here, and only its replication is unknown; a peer that did not answer would hold the next
			if (error?.replicationUnconfirmed === true) {
				if (sealed)
					harperLogger.warn(`Replication did not confirm a batch of invalidated records of ${Table.tableName}`);
				else
					harperLogger.warn(`Replication did not confirm a batch of invalidated records of ${Table.tableName}`, error);
				for (const id of batchInvalidated) {
					invalidated.push(id);
					unconfirmed.push(id);
				}
				for (const id of batchSkipped) skipped.push(id);
				committed = end;
				batchFailed = true;
				break;
			}
			// with nothing committed the request fails as a whole; after a commit, the response says what changed
			if (committed === 0) throw error;
			// a sealed request's ids stay out of the log, and the error can name one
			if (sealed) harperLogger.warn(`Failed to invalidate a batch of records of ${Table.tableName}`);
			else harperLogger.warn(`Failed to invalidate a batch of records of ${Table.tableName}`, error);
			batchFailed = true;
			break;
		}
		for (const id of batchInvalidated) invalidated.push(id);
		for (const id of batchSkipped) skipped.push(id);
		committed = end;
	}
	const failed = ids.slice(committed);
	if (failed.length > 0 && !batchFailed) {
		harperLogger.warn(
			`An invalidation of ${Table.tableName} ran out of time and did not reach ${failed.length} of its records`
		);
	}
	const response: InvalidateResponse = {
		message:
			`${invalidated.length} of ${countOf(ids)} successfully invalidated` +
			(failed.length > 0 ? `, ${failed.length} could not be invalidated` : '') +
			unconfirmedNote(unconfirmed),
		invalidated_hashes: invalidated,
		skipped_hashes: skipped,
		failed_hashes: failed,
	};
	if (unconfirmed.length > 0) response.unconfirmed_hashes = unconfirmed;
	return response;
}

async function refreshRecords(
	Table: any,
	ids: Id[],
	user: any,
	sealed: boolean,
	startBy: number
): Promise<InvalidateResponse> {
	const outcomes: ('refreshed' | 'skipped' | 'failed')[] = new Array(ids.length);
	let unreached = 0;
	let next = 0;
	let examined = 0;
	const refreshNext = async () => {
		while (next < ids.length) {
			const index = next++;
			const id = ids[index];
			if (Date.now() > startBy) {
				outcomes[index] = 'failed';
				unreached++;
			} else {
				try {
					if (holdsRecord(Table.primaryStore.getEntry(id))) {
						await Table.reloadFromSource(id, { user }, startBy);
						outcomes[index] = 'refreshed';
					} else outcomes[index] = 'skipped';
				} catch (error) {
					// a sealed request's ids stay out of the log, and the error names its id
					if (sealed) harperLogger.warn(`Failed to refresh a record of ${Table.tableName} from its source`);
					else
						harperLogger.warn(`Failed to refresh record ${inspect(id)} of ${Table.tableName} from its source`, error);
					outcomes[index] = 'failed';
				}
			}
			if (++examined % YIELD_INTERVAL === 0) await new Promise((resolve) => setImmediate(resolve));
		}
	};
	const workers = [];
	for (let i = 0; i < Math.min(REFRESH_CONCURRENCY, ids.length); i++) workers.push(refreshNext());
	await Promise.all(workers);
	if (unreached > 0) {
		harperLogger.warn(`A refresh of ${Table.tableName} ran out of time and did not reach ${unreached} of its records`);
	}
	const refreshed = ids.filter((_id, index) => outcomes[index] === 'refreshed');
	const failed = ids.filter((_id, index) => outcomes[index] === 'failed');
	return {
		message:
			`${refreshed.length} of ${countOf(ids)} successfully refreshed` +
			(failed.length > 0 ? `, ${failed.length} could not be refreshed` : ''),
		refreshed_hashes: refreshed,
		skipped_hashes: ids.filter((_id, index) => outcomes[index] === 'skipped'),
		failed_hashes: failed,
	};
}

function unconfirmedNote(unconfirmed: Id[]): string {
	return unconfirmed.length > 0 ? `, ${unconfirmed.length} not confirmed by replication` : '';
}

function countOf(ids: Id[]): string {
	return `${ids.length} ${ids.length === 1 ? 'record' : 'records'}`;
}
