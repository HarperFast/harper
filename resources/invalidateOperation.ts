import { ClientError } from '../utility/errors/hdbError.ts';
import { HDB_ERROR_MSGS } from '../utility/errors/commonErrors.ts';
import { resolveTargetDatabase } from '../utility/common_utils.ts';
import { inspect } from 'node:util';
import harperLogger from '../utility/logging/harper_logger.ts';
import { validateInvalidateRequest } from '../validation/invalidateValidator.ts';
import { assertDatabaseResidencyAvailable, getDatabases } from './databases.ts';
import { transaction } from './transaction.ts';
import { isReadOnlyMode, readOnlyModeError } from './readOnlyMode.ts';
import { APPLICATION_STATE_MISSING, configuredExecuteTimeoutMs } from '../server/serverHelpers/registeredOperations.ts';
import { operationLogViewOf } from '../utility/operationLogView.ts';
import { EVICTED, INVALIDATED } from './Table.ts';
import type { Context, Id } from './ResourceInterface.ts';

// bounds the source calls one request makes at once
const REFRESH_CONCURRENCY = 8;

interface InvalidateResponse {
	message: string;
	invalidated_hashes?: Id[];
	refreshed_hashes?: Id[];
	skipped_hashes: Id[];
	failed_hashes?: Id[];
}

export async function invalidateRecords(request: any): Promise<InvalidateResponse> {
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
	// an invalidated record of a table without a source, or with only an intermediate one, could not be reloaded
	if (!Table.isCaching || !Table.source) {
		throw notOnThisWorker(
			new ClientError(
				`Table '${databaseName}.${request.table}' is not a caching table, so it has no source to reload records from`
			)
		);
	}
	const ids = distinctIds(request.ids);
	return value.refresh
		? refreshRecords(Table, ids, request.hdb_user, operationLogViewOf(request) !== undefined)
		: invalidateCachedRecords(Table, ids, request.hdb_user);
}

// composite keys are arrays, so equal ones are distinct objects
function distinctIds(ids: Id[]): Id[] {
	const seen = new Set<unknown>();
	const seenComposite = new Set<string>();
	return ids.filter((id) => {
		if (!Array.isArray(id)) return !seen.has(id) && Boolean(seen.add(id));
		const identity = JSON.stringify(id.map((part) => [typeof part, String(part)]));
		return !seenComposite.has(identity) && Boolean(seenComposite.add(identity));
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

function invalidateCachedRecords(Table: any, ids: Id[], user: any): Promise<InvalidateResponse> {
	const context: Context = { user };
	return transaction(context, async () => {
		const invalidated: Id[] = [];
		const skipped: Id[] = [];
		for (const id of ids) {
			if (!holdsCachedCopy(Table.primaryStore.getEntry(id))) {
				skipped.push(id);
				continue;
			}
			await Table.invalidate(id, context);
			invalidated.push(id);
		}
		return {
			message: `${invalidated.length} of ${countOf(ids)} successfully invalidated`,
			invalidated_hashes: invalidated,
			skipped_hashes: skipped,
		};
	});
}

async function refreshRecords(Table: any, ids: Id[], user: any, sealed: boolean): Promise<InvalidateResponse> {
	const outcomes: ('refreshed' | 'skipped' | 'failed')[] = new Array(ids.length);
	// leaves the reloads in flight time to finish before a forwarding caller stops waiting
	const startBy = Date.now() + configuredExecuteTimeoutMs() * 0.8;
	let unreached = 0;
	let next = 0;
	const refreshNext = async () => {
		while (next < ids.length) {
			const index = next++;
			const id = ids[index];
			if (Date.now() > startBy) {
				outcomes[index] = 'failed';
				unreached++;
				continue;
			}
			try {
				if (!holdsRecord(Table.primaryStore.getEntry(id))) {
					outcomes[index] = 'skipped';
					continue;
				}
				await Table.reloadFromSource(id, { user });
				outcomes[index] = 'refreshed';
			} catch (error) {
				// a sealed request's ids stay out of the log, and the error names its id
				if (sealed) harperLogger.warn(`Failed to refresh a record of ${Table.tableName} from its source`);
				else harperLogger.warn(`Failed to refresh record ${inspect(id)} of ${Table.tableName} from its source`, error);
				outcomes[index] = 'failed';
			}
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
			(failed.length > 0 ? `, ${failed.length} failed to load from the source` : ''),
		refreshed_hashes: refreshed,
		skipped_hashes: ids.filter((_id, index) => outcomes[index] === 'skipped'),
		failed_hashes: failed,
	};
}

function countOf(ids: Id[]): string {
	return `${ids.length} ${ids.length === 1 ? 'record' : 'records'}`;
}
