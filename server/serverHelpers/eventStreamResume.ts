import { createHash } from 'node:crypto';
import { PREPARE_DEFAULT_SUBSCRIPTION, Resource } from '../../resources/Resource.ts';
import { isTableSubscribe, MARKS_KEYS_AHEAD_OF_CLOCK, RESENDS_RELOAD_IN_BAND } from '../../resources/Table.ts';
import { getDatabaseGeneration } from '../../resources/auditStore.ts';
import { isClusterReplicatedTable, tableIncarnation } from '../../resources/databases.ts';
import { getThisNodeName } from '../nodeName.ts';
import { ORIGIN_FLOOR_TICK_MS } from '../../resources/originClosedFloor.ts';
import { positionBefore, validateCheckpoint } from '../../resources/subscriptionCheckpoint.ts';
import { ClientError, DatabaseGenerationChangedError } from '../../utility/errors/hdbError.ts';
import { EVENT_STREAM_CURSOR, parseEventId, type EventStreamCursor } from './eventStreamIds.ts';

/**
 * `rest.eventStreamResume`: `position` misses a write keyed below the id, in exchange for any node resuming it (RocksDB,
 * a table every node holds whole, outside an application branch; LMDB positions stay the issuing node's).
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
 * portable position names the database, the table and the incarnation every node derives from the drops it has
 * applied (`tableIncarnation`), since a generation is not the same on every node; the node it reaches checks it
 * against its own history too. A table this node cannot place gets a scope no other node issues.
 */
function logKeyScope(tableClass: any, portable: boolean): string | undefined {
	if (tableClass.storageEngine !== 'rocksdb') return '';
	const generation = getDatabaseGeneration(tableClass.auditStore)?.id;
	// without a generation a portable id still parses, so the history check can answer it with a 410
	if (!generation && !portable) return;
	const table = createHash('sha256')
		.update(
			portable
				? `${tableClass.databaseName}\0${tableClass.tableName}\0${tableIncarnation(tableClass) ?? unplacedIncarnation(tableClass)}`
				: `${tableClass.tableName}\0${tableClass.storageGeneration ?? ''}`
		)
		.digest('hex');
	return portable ? `@${table.slice(0, 16)}` : `@${generation}.${table.slice(0, 16)}`;
}

/** Distinct for each state of the table on this node as well. */
function unplacedIncarnation(tableClass: any): string {
	return `?${getThisNodeName()}\0${tableClass.storageGeneration ?? ''}\0${tableClass.createdTime ?? ''}`;
}

function idOfAnotherStream(): ClientError {
	return new ClientError(
		'Last-Event-ID was issued for another table, another incarnation of this one, or by a stream that resumes another way; reconnect without it to resynchronize',
		409
	);
}

/**
 * Admits the request's `Last-Event-ID` as the position a built-in Table event stream resumes from; the
 * subscription itself refuses a position it cannot serve.
 */
function prepareTableSubscription(resource: any, target: any, request: any, mode: EventStreamResume): void {
	// a branch, and a table not held whole on every node, differs between nodes under the same names
	const table = resource.constructor;
	const portable =
		mode === 'position' && table.storageEngine === 'rocksdb' && !table.isBranch && isClusterReplicatedTable(table);
	const cursor: EventStreamCursor = { holdsToken: false, logKeyScope: logKeyScope(table, portable) };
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
				throw portable || id.scope.length === 17 ? idOfAnotherStream() : new DatabaseGenerationChangedError();
			}
			// every record of a transaction can share the key, and the replay starts after its position
			target.startTime = positionBefore(id.key);
			if (id.scope && !portable) target.databaseGeneration = id.scope.slice(1, 33);
			// LMDB has no generation to name, but it records what it prunes; a portable position names none either
			else target.checkRetention = true;
		}
	}
	// a checkpoint stream withholds the log keys a reload marker can be below until its first token; a portable stream,
	// which gets none, relies on the nodes' clocks agreeing instead
	if (!portable && !cursor.holdsToken) target[MARKS_KEYS_AHEAD_OF_CLOCK] = true;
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
