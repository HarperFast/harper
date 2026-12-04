import { ClientError } from '../utility/errors/hdbError.ts';
import { HDB_ERROR_MSGS } from '../utility/errors/commonErrors.ts';
import { resolveTargetDatabase } from '../utility/common_utils.ts';
import harperLogger from '../utility/logging/harper_logger.ts';
import { validateInvalidateRequest } from '../validation/invalidateValidator.ts';
import { assertDatabaseResidencyAvailable, getDatabases } from './databases.ts';
import { transaction } from './transaction.ts';
import { isReadOnlyMode, readOnlyModeError } from './readOnlyMode.ts';
import { APPLICATION_STATE_MISSING } from '../server/serverHelpers/registeredOperations.ts';
import { EVICTED, INVALIDATED } from './Table.ts';
import type { Context, Id } from './ResourceInterface.ts';

/** Source reloads in flight at once, so a long list does not open a connection per id. */
const REFRESH_CONCURRENCY = 8;

export interface InvalidateResponse {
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
	// invalidating a record of a table without a source would leave only the stub
	if (!Table.isCaching) {
		throw notOnThisWorker(
			new ClientError(
				`Table '${databaseName}.${request.table}' is not a caching table, so it has no source to reload records from`
			)
		);
	}
	const ids: Id[] = [...new Set<Id>(request.ids)];
	return value.refresh
		? refreshRecords(Table, ids, request.hdb_user)
		: invalidateCachedRecords(Table, ids, request.hdb_user);
}

/** An isolated application's worker may hold the table, or its source, that this worker lacks. */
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

async function refreshRecords(Table: any, ids: Id[], user: any): Promise<InvalidateResponse> {
	const outcomes: ('refreshed' | 'skipped' | 'failed')[] = new Array(ids.length);
	let next = 0;
	const refreshNext = async () => {
		while (next < ids.length) {
			const index = next++;
			const id = ids[index];
			try {
				if (!holdsRecord(Table.primaryStore.getEntry(id))) {
					outcomes[index] = 'skipped';
					continue;
				}
				await Table.reloadFromSource(id, { user });
				outcomes[index] = 'refreshed';
			} catch (error) {
				harperLogger.warn(
					`Failed to refresh record ${JSON.stringify(id)} of ${Table.tableName} from its source`,
					error
				);
				outcomes[index] = 'failed';
			}
		}
	};
	const workers = [];
	for (let i = 0; i < Math.min(REFRESH_CONCURRENCY, ids.length); i++) workers.push(refreshNext());
	await Promise.all(workers);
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
