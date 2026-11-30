import { createHash } from 'node:crypto';
import { PREPARE_DEFAULT_SUBSCRIPTION, Resource } from '../../resources/Resource.ts';
import { isTableSubscribe, RESENDS_RELOAD_IN_BAND } from '../../resources/Table.ts';
import { getDatabaseGeneration } from '../../resources/auditStore.ts';
import { ORIGIN_FLOOR_TICK_MS } from '../../resources/originClosedFloor.ts';
import { positionBefore, validateCheckpoint } from '../../resources/subscriptionCheckpoint.ts';
import { ClientError, DatabaseGenerationChangedError } from '../../utility/errors/hdbError.ts';
import { EVENT_STREAM_CURSOR, parseEventId, type EventStreamCursor } from './eventStreamIds.ts';

/**
 * How a table's event stream resumes (`rest.eventStreamResume`): from checkpoint tokens, or from the log position of
 * each event, which any node of the cluster can resume and which misses a write keyed below it (RocksDB; on LMDB
 * both are positions in the issuing node's log).
 */
export type EventStreamResume = 'checkpoint' | 'position';
export const EVENT_STREAM_RESUME_MODES: readonly EventStreamResume[] = ['checkpoint', 'position'];

// floors are captured once per tick, so a shorter interval finds nothing new
let checkpointInterval = ORIGIN_FLOOR_TICK_MS;
export function setEventStreamCheckpointIntervalForTests(milliseconds: number = ORIGIN_FLOOR_TICK_MS) {
	checkpointInterval = milliseconds;
}

/**
 * What a log key of this table is only a position in: this database generation, and this incarnation of this
 * table. A restored database, another node, another table or one dropped and created again has another. A
 * portable position names the database and the table only, since neither a generation nor a table incarnation is
 * the same on every node; the node it reaches checks it against its own history instead.
 */
function logKeyScope(tableClass: any, portable: boolean): string | undefined {
	if (tableClass.storageEngine !== 'rocksdb') return '';
	const generation = getDatabaseGeneration(tableClass.auditStore)?.id;
	// a portable position is still admitted here, and refused by the history check, which issues none either
	if (!generation && !portable) return;
	const table = createHash('sha256')
		.update(
			portable
				? `${tableClass.databaseName}\0${tableClass.tableName}`
				: `${tableClass.tableName}\0${tableClass.storageGeneration ?? ''}`
		)
		.digest('hex');
	return portable ? `@${table.slice(0, 16)}` : `@${generation}.${table.slice(0, 16)}`;
}

function idOfAnotherStream(): ClientError {
	return new ClientError(
		'Last-Event-ID was issued for another table, or by a stream that resumes another way; reconnect without it to resynchronize',
		409
	);
}

/**
 * Makes the subscription behind a built-in Table event stream report its progress, or in `position` mode keep
 * portable positions, and admits the request's `Last-Event-ID` as the position it resumes from. The subscription
 * itself refuses a position it cannot serve.
 */
function prepareTableSubscription(resource: any, target: any, request: any, mode: EventStreamResume): void {
	// a branch is a node-local copy under its base's names, so its positions stay bound to its generation
	const portable =
		mode === 'position' && resource.constructor.storageEngine === 'rocksdb' && !resource.constructor.isBranch;
	const cursor: EventStreamCursor = { holdsToken: false, logKeyScope: logKeyScope(resource.constructor, portable) };
	if (portable) target.portablePositions = true;
	else {
		target.reportProgress = true;
		target.checkpointInterval = checkpointInterval;
		target[RESENDS_RELOAD_IN_BAND] = true;
	}
	if (request.lastEventId) {
		const id = parseEventId(request.lastEventId);
		// the id is where the client is now, whatever replay a parameter of the route first asked for
		target.previousCount = undefined;
		if ('checkpoint' in id) {
			if (portable) {
				validateCheckpoint(id.checkpoint);
				throw idOfAnotherStream();
			}
			target.startTime = target.databaseGeneration = undefined;
			target.resume = id.checkpoint;
			cursor.holdsToken = true;
		} else {
			if (id.scope !== cursor.logKeyScope) {
				// a generation-scoped id's scope is 50 characters, a portable one's 17
				throw portable || id.scope.length === 17 ? idOfAnotherStream() : new DatabaseGenerationChangedError();
			}
			// every record of a transaction can share the key, and the replay starts after its position
			target.startTime = positionBefore(id.key);
			if (id.scope && !portable) target.databaseGeneration = id.scope.slice(1, 33);
			// LMDB has no generation to name, but it records what it prunes; a portable position names none either
			else target.checkRetention = true;
		}
	}
	request[EVENT_STREAM_CURSOR] = cursor;
}

/**
 * Lets the default `connect()` of an event-stream request prepare a table's own subscription for resuming. An
 * overriding `connect` or `subscribe`, however it is declared, would receive checkpoint events it never asked
 * for, and may issue ids of its own that must not be read as positions. So would any other stream opened with
 * this request, which is why the hook waits for the dispatch of the request's own target on its own resource.
 */
export function resumeTableEventStream(
	matched: any,
	matchedTarget: any,
	request: any,
	mode: EventStreamResume = 'checkpoint'
): void {
	if (matched?.connect !== Resource.connect) return;
	request[PREPARE_DEFAULT_SUBSCRIPTION] = (resource: any, target: any) => {
		if (target !== matchedTarget) return;
		// the receiver the dispatch itself resolves: the resource, or its Collection class for a collection
		const receiver = (resource.isCollection && matched.Collection) || matched;
		if (resource.constructor !== receiver) return;
		request[PREPARE_DEFAULT_SUBSCRIPTION] = undefined;
		if (
			resource.connect === Resource.prototype.connect &&
			isTableSubscribe(resource.subscribe) &&
			// a path extension can choose another format than the Accept header
			(request.requestedContentType ?? 'text/event-stream') === 'text/event-stream'
		) {
			prepareTableSubscription(resource, target, request, mode);
		}
	};
}
