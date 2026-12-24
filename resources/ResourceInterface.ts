import type { User } from '../security/user.ts';
import type { OperationFunctionName } from '../server/serverHelpers/serverUtilities.ts';
import { DatabaseTransaction } from './DatabaseTransaction.ts';
import { IterableEventQueue } from './IterableEventQueue.ts';
import type { Entry, RecordObject } from './RecordEncoder.ts';
import { RequestTarget } from './RequestTarget.ts';
import type { RecordLockOptions } from './recordLock.ts';
import { FULL_TEXT_COMPARATORS, FULL_TEXT_POSITIVE_COMPARATORS } from './indexes/fullTextQueryProtocol.ts';

/**
 * A part has exactly name/value fields; consume each streamed Blob before requesting the next part.
 * Stream-backed Blob read APIs require persistence; delegate to the inherited method to materialize files.
 */
export type ResourceBodyPart<Value = unknown> = { name: string; value: Value };
/**
 * Inherited writes collect named parts before authorization and instance dispatch.
 * Static consumers own destination authorization and must commit staged Blob saves before advancing.
 * Delegate to the inherited static method before reading or returning the iterator, with no concurrent consumer.
 * Direct consumers must finish consuming or return the iterator before responding.
 */
export type ResourceBody<T> = T | AsyncIterable<ResourceBodyPart> | Promise<T | AsyncIterable<ResourceBodyPart>>;

export interface ResourceInterface<Record extends object = any>
	extends Partial<RecordObject>, Pick<UpdatableRecord<Record>, 'addTo' | 'subtractFrom'> {
	allowRead(user: User, target: RequestTarget, context: Context): boolean | Promise<boolean>;
	get?(
		target?: RequestTargetOrId
	):
		| (Record & Partial<RecordObject>)
		| Promise<Record & Partial<RecordObject>>
		| AsyncIterable<Record & Partial<RecordObject>>
		| Promise<AsyncIterable<Record & Partial<RecordObject>>>;
	search?(target: RequestTarget): AsyncIterable<Record & Partial<RecordObject>>;

	allowCreate(user: User, record: Record, context: Context): boolean | Promise<boolean>;
	create?(
		target: RequestTargetOrId,
		newRecord: Partial<Record & RecordObject>
	): void | (Record & Partial<RecordObject>) | Promise<Record & Partial<RecordObject>>;
	post?(
		target: RequestTargetOrId,
		newRecord: Partial<Record & RecordObject>
	): void | (Record & Partial<RecordObject>) | Promise<Record & Partial<RecordObject>>;

	allowUpdate(user: User, record: Record, context: Context): boolean | Promise<boolean>;
	put?(
		record: Record & RecordObject,
		target?: RequestTargetOrId
	): void | (Record & Partial<RecordObject>) | Promise<void | (Record & Partial<RecordObject>)>;
	update?(updates: Record & RecordObject, fullUpdate: true): ResourceInterface<Record & Partial<RecordObject>>;
	update?(
		updates: Partial<Record & RecordObject>,
		fullUpdate?: boolean
	):
		| ResourceInterface<Record & Partial<RecordObject>>
		| Promise<ResourceInterface<Record & Partial<RecordObject>> | UpdatableRecord<Record & Partial<RecordObject>>>;

	allowDelete(user: User, target: RequestTarget, context: Context): boolean | Promise<boolean>;
	delete?(target: RequestTargetOrId): boolean | Promise<boolean>;

	invalidate(target: RequestTargetOrId): void | Promise<void>;

	/** Acquire an exclusive lock on a record and return it ready for updates (see `RecordLockOptions`) */
	lock?(target?: RequestTargetOrId | RecordLockOptions, options?: RecordLockOptions): Promise<WritableRecord<Record>>;
	/** Release the lock this instance holds; resolves true when this call cleared it */
	unlock?(): Promise<boolean>;

	publish?(target: RequestTargetOrId, record: Record, options?: any): void;
	subscribe?(request: SubscriptionRequest): AsyncIterable<Record> | Promise<AsyncIterable<Record>>;

	doesExist(): boolean;

	getCurrentUser(): User | undefined;
}

export interface Session {
	id?: any;
	user?: User;
	/** Numeric metadata for `update()`'s `ifVersion`; preserved application-owned values may have another type. */
	version?: number;
	/**
	 * `ifVersion` rechecks the latest committed local session before writing. Missing, deleted,
	 * expired, changed, or version-reused sessions reject with `.code === 'VERSION_CONFLICT'`.
	 * This is best effort, not compare-and-set: writes in flight at the check, later writes,
	 * and remote writes not yet replicated can still race. The ordinary put uses last-write-wins.
	 * A stored version beyond this node's next local write also rejects with a retryable conflict.
	 * Capture `version` before awaiting external work; it describes the initially loaded session
	 * and is not refreshed.
	 * `retryable: true` requires a fresh load, such as a later request, rather than retrying this
	 * request's version. Reused versions and application-owned `version` fields are non-retryable;
	 * move an application field to another name before using conditional updates.
	 * An explicit options argument requires a finite numeric `ifVersion`; invalid options,
	 * including undefined metadata or a non-numeric application value, throw a 400 synchronously.
	 * Await conditional updates inside try/catch to handle both validation errors and rejections.
	 */
	update: (updatedSession: any, options?: { ifVersion: number }) => unknown;
	delete: (id: any) => Promise<void>;
}

export interface Context {
	/**	 The user making the request */
	user?: User;
	/** The `Last-Event-ID` header an event-stream client sends when it reconnects (HTTP requests only). */
	lastEventId?: string;
	/** The WebSocket subprotocol the handshake answered, when a handler on the port registered it (WebSocket requests only). */
	webSocketProtocol?: string;
	/** Check the username and password against the core user table to verify user identity */
	/** Signs in with a password, or with a Harper or identity-provider token as `token`, and stores the session. */
	login?: (username: string | undefined, password?: string, token?: string) => Promise<void>;
	/** Describes the current cookie-based session if it is present and grants the capacity to delete it. authentication.enableSessions must be turned on in the harperdb-config.yaml  */
	session?: Session;
	/**
	 * The database transaction object. `undefined` means none was ever attached. Once the scope that
	 * attached it completes (`transaction()`, or the static API servicing a call), it releases its
	 * back-reference (DatabaseTransaction.ts's releaseContext()) and the slot holds RELEASED_TRANSACTION, a
	 * shared completed transaction: truthy, never OPEN, always safe to call `commit()`/`abort()` on (both
	 * no-ops) and to read through (latest committed state, no snapshot), so code that commits mid-handler
	 * can keep using its context. This holds on LMDB storage too, because the slot holds the scope's root
	 * DatabaseTransaction rather than an LMDBTransaction; on RocksDB the release waits for any iterator the
	 * scope returned to drain. `null` was the previous released marker and is still accepted defensively.
	 *
	 * A read that resolves a transaction without going through the static-API wrappers (an instance load,
	 * for one) replaces a released or never-set slot with an ImmediateTransaction, which commits every
	 * write as it is made. `transaction()` and the static API start their own scope rather than joining
	 * that, so an explicit `transaction()` is atomic on a released slot as it is on a fresh one.
	 *
	 * A transaction its own handler commits mid-scope is rotated to a fresh open generation, so the rest
	 * of that scope's writes are committed — or rolled back — with the scope's final commit rather than
	 * each committing itself immediately. Two cases keep the older per-write behavior: a commit made
	 * while a read iterator still holds the transaction's handle (that handle is the iterator's until it
	 * drains), and a commit that failed. LMDB has always behaved this way; the RocksDB path now matches.
	 *
	 * The engines still differ on reads. A rotated RocksDB generation is snapshot-free, so the rest of
	 * the scope keeps seeing other writers' committed data — which is what committing mid-scope asks for.
	 * LMDB cannot open a snapshot-free read transaction, so there the scope keeps its snapshot.
	 *
	 * Because the writes after a mid-scope commit stage rather than commit one at a time, a single
	 * mid-scope commit does not bound how much a long handler holds in memory. A handler streaming a
	 * large volume should keep committing (a checkpoint every N records), which commits each batch and
	 * rotates again.
	 */
	transaction?: DatabaseTransaction | null;
	/**	 If the operation that will be performed with this context should check user authorization	 */
	authorize?: boolean;
	/**	 The last modification time of any data that has been accessed with this context	 */
	lastModified?: number;
	/**	 The time	at which a saved record should expire */
	expiresAt?: number;
	/**	 Indicates that caching should not be applied */
	noCache?: boolean;
	/**	 Indicates that values from the source data should be stored as a cached value */
	noCacheStore?: boolean;
	/**	 Only return values from the table, and don't use data from the source */
	onlyIfCached?: boolean;
	/**	 Allows data from a caching table to be used if there is an error retrieving data from the source */
	staleIfError?: boolean;
	/**	 Indicates any cached data must be revalidated */
	mustRevalidate?: boolean;
	/**	 An array of nodes to replicate to */
	replicateTo?: string[];
	replicateFrom?: boolean;
	replicatedConfirmation?: number;
	/** Set when applying a write from a canonical source of truth (replication peer or external
	 * caching source); such commits retry transient conflicts without the request-path retry cap. */
	sourceApply?: boolean;
	originatingOperation?: OperationFunctionName;
	previousResidency?: string[];
	nodeName?: string;
	_freezeRecords?: boolean; // until v5, we conditionally freeze records for back-compat
	timestamp?: number;
	includeExpensiveRecordCountEstimates?: boolean;
	/**
	 * Matched route path of the calling Resource, populated by the HTTP/WS entry points
	 * before they hand the request into `transaction()`. Populated on the Request that
	 * becomes the ALS-bound Context for that path; absent for ops-API, internal jobs,
	 * and replication-driven contexts.
	 */
	handlerPath?: string;
	/**
	 * Abort signal carried through ALS so generator bodies can forward cancellation to
	 * external work (e.g. `scope.models.generateStream({ signal })`). Populated on the
	 * Request that becomes the ALS-bound Context for HTTP/WS paths via #513. Also the request's
	 * lifetime for its writes (harper#2001): once it aborts, no write for the request is admitted
	 * and a write-bearing transaction is aborted at once (`DatabaseTransaction.admitRequestWrite`).
	 */
	signal?: AbortSignal;
}

export interface SourceContext<TRequestContext = Context, Record extends object = any> {
	/** The original request context passed from the caching layer */
	requestContext: TRequestContext;
	/** The existing record, from the existing entry (if any) */
	replacingRecord?: Record;
	/** The existing database entry (if any) */
	replacingEntry?: Entry;
	/** The version/timestamp of the existing record */
	replacingVersion?: number;
	/** Indicates that values from the source data should NOT be stored as a cached value */
	noCacheStore?: boolean;
	/** Reference to the source Resource instance */
	source?: ResourceInterface<Record>;
	/** Database transaction for the context */
	transaction?: DatabaseTransaction;
	/** The time at which the cached entry should expire (ms since epoch) */
	expiresAt?: number;
	/** The last modification time of any data accessed with this context */
	lastModified?: number;
}

export type Operator = 'and' | 'or';

export const COMPARATORS = [
	'between',
	'contains',
	'ends_with',
	'eq',
	'equals',
	'gt',
	'ge',
	'lt',
	'le',
	'greater_than',
	'greater_than_equal',
	'in',
	'less_than',
	'less_than_equal',
	...FULL_TEXT_COMPARATORS,
	'ne',
	'not_equal',
	'starts_with',
] as const;

export type Comparator = (typeof COMPARATORS)[number];

export type DirectCondition<Record extends object = any> = TypedDirectCondition<Record, keyof Record>;

export type FullTextScoringClause = {
	comparator: (typeof FULL_TEXT_POSITIVE_COMPARATORS)[number];
	value: string;
	fields?: string[];
	/** Scale this full-text clause score without changing match eligibility; finite float32 0–100. */
	boost?: number;
	fuzzyDistance?: number;
	fuzzyTranspositions?: boolean;
};

interface TypedDirectCondition<Record extends object, Property extends keyof Record> {
	attribute?: keyof Record | Array<keyof Record> | string | string[];
	search_attribute?: keyof Record | Array<keyof Record> | string | string[];
	comparator?: Comparator;
	search_type?: Comparator;
	value?: Record[Property] | Record[Property][];
	search_value?: Record[Property] | Record[Property][];
	/** Optional source-field restriction for a named full-text index. */
	fields?: string[];
	/** Scale this full-text clause score without changing match eligibility; finite float32 0–100. */
	boost?: number;
	/** Positive same-index clauses add optional score bonuses without admitting additional records. */
	should?: FullTextScoringClause[];
	/** Fuzzy edit distance 0–2, default 1; bounded by storage.fullText.query.maxFuzzyDistance. */
	fuzzyDistance?: number;
	/** Count adjacent swaps as one edit, default true; fuzzy comparators only. */
	fuzzyTranspositions?: boolean;
	/** Return configured full-text match spans and snippets; disabled by default. */
	includeHighlights?: boolean;
	/** Native derived-index coverage tolerance in milliseconds; defaults to 3000, with 0 requiring current coverage. */
	maxIndexLagMilliseconds?: number;
	/** Wait for coverage of prior committed writes, up to 30,000 ms; 0 (default) does not wait. */
	waitForIndexMilliseconds?: number;
	/**
	 * If true, the condition is negated. Phase 1: filter-only — forces a
	 * full scan unless paired with another indexed condition.
	 */
	negated?: boolean;
	/**
	 * Internal (#1241): a `(primaryKey) => boolean` predicate composed by the query executor from
	 * companion conditions and caller `vectorFilter`/`rowFilter` predicates, pushed into a filterable
	 * custom index (HNSW) so filtering happens during traversal. Not part of the public query surface.
	 */
	recordFilter?: (primaryKey: Id, entry?: unknown) => boolean;
}

interface ConditionGroup<Record extends object = any> {
	/**
	 * With an `attribute` naming a relationship (REST `relationship[...]`), conditions on the related table that one
	 * related record must meet; separate conditions on a relationship path may each be met by a different one.
	 */
	conditions?: Conditions<Record>;
	operator?: Operator;
}
export type Condition<Record extends object = any> = DirectCondition<Record> & ConditionGroup<Record>;
export type Conditions<Record extends object = any> = Condition<Record>[];

export interface Sort<Record extends object = any> {
	attribute: keyof Record;
	/** On an HNSW-indexed attribute, the vector to order records by their distance from. */
	target?: number[];
	/** On an `@embed` attribute, text to order records by similarity to; embedded with that attribute's model. Not with `target`. */
	text?: string;
	/** On an HNSW-indexed attribute, overrides the index's distance function for this query. */
	distance?: 'cosine' | 'euclidean' | 'dotProduct';
	/** On an HNSW-indexed attribute, overrides the search exploration budget for this query. */
	ef?: number;
	/** On an HNSW-indexed attribute, the visit-budget multiplier for a filtered search. */
	filterExpansion?: number;
	/** Native HNSW coverage tolerance in milliseconds; defaults to 3000, with 0 requiring current coverage. */
	maxIndexLagMilliseconds?: number;
	/** Wait for coverage of prior committed writes, up to 30,000 ms; 0 (default) does not wait. */
	waitForIndexMilliseconds?: number;
	descending?: boolean;
	next?: Sort<Record>;
}
export interface SubSelect {
	conditions?: Conditions;
	operator?: string;
	limit?: number;
	offset?: number;
	sort?: Sort;
	name: string;
	select?: (string | SubSelect)[];
}
export type Select = (string | SubSelect)[];

import type { SubscriptionCheckpoint } from './subscriptionCheckpoint.ts';
export type { SubscriptionCheckpoint };

export interface SubscriptionRequest extends RequestTarget {
	/** The starting time of events to return (defaults to now) */
	startTime?: number;
	/**
	 * Resume from `startTime` as a position in this database generation: the subscription is refused with
	 * a 409 if the database was replaced (always on LMDB), or a 410 if the history after the position is
	 * no longer retained or is too long to replay for one record, and exposes `resumeVerified`. Requires a
	 * finite `startTime`, where `0` is a position, and no `previousCount`.
	 */
	databaseGeneration?: string;
	/**
	 * Resume from `startTime` and refuse with a 410 when the history after that position is no longer retained:
	 * a collection once the audit floor has passed the position, at admission and while the replay runs; a single
	 * record only when its history walk finds one of its versions missing. Exposes `resumeVerified`. The retention
	 * half of `databaseGeneration`, for LMDB, which has no generation: a restored or replaced database is not
	 * detected. Requires a finite `startTime` and no `previousCount`; refused with a 400 on RocksDB without
	 * `databaseGeneration`, unless with `portablePositions`.
	 */
	checkRetention?: boolean;
	/**
	 * The consumer resumes from the log position of the last event it received without `reportProgress` (on RocksDB,
	 * on this or another node): a reload marker or a failure to build a live event ends the subscription, and no
	 * position is issued at or below where this node's history began when it opened (`unresumableThrough`; a copy
	 * bound raised while it is open is not re-read, so a resume from a later id can be refused). On RocksDB,
	 * `checkRetention` without `databaseGeneration` then checks the position against this node's own history of the
	 * table rather than a generation, and refuses it with a 410 when it is below the start of this database
	 * generation, the table's creation here, or a copy bound (rows a copy wrote with no history), or, for a collection,
	 * below the resume floor. A write that committed or arrived with a key below the position is not replayed. Refused
	 * with a 400 together with `reportProgress`, `resume`, `databaseGeneration` or `rawEvents`, and on an application
	 * branch or a table not replicated whole to every node.
	 */
	portablePositions?: boolean;
	/**
	 * Certify delivery progress (RocksDB): the subscription carries `progress()` and `sentCount`, a reload
	 * marker or a failure to build a live event ends it, and its snapshot keeps every event buffered during the scan.
	 */
	reportProgress?: boolean;
	/**
	 * Resume from a per-origin checkpoint issued by `checkpoint()` on this or another node of the cluster
	 * (RocksDB): refused with a 400 if malformed, a 409 if issued for another scope or on LMDB, and a 410 if
	 * this node cannot serve every origin it certifies completely from its boundary; exposes `resumeVerified`.
	 * Implies `reportProgress`; exclusive with `startTime`, `databaseGeneration` and `previousCount`.
	 */
	resume?: SubscriptionCheckpoint;
	/**
	 * With `reportProgress`: deliver `{ type: 'checkpoint', checkpoint }` events through the subscription's own
	 * queue, at most every this many milliseconds (at least 1000) and only when a boundary advanced.
	 */
	checkpointInterval?: number;
	/**
	 * Names the caller's filter contract for `rowFilter`/`eventFilter`: a checkpoint binds to it, and a
	 * resume under another key starts fresh. Required to issue or resume a checkpoint with a filter.
	 */
	filterKey?: string;
	/** The count of previously recorded events to return */
	previousCount?: number;
	/** If the current record state should be omitted as the first event */
	omitCurrent?: boolean;
	onlyChildren?: boolean;
	includeDescendants?: boolean;
	supportsTransactions?: boolean;
	rawEvents?: boolean;
	/** Include superseded record versions in replay and live delivery. Defaults to rawEvents, otherwise false. */
	includeSuperseded?: boolean;
	listener?: Listener;
	/**
	 * Application-supplied predicate for subscription events, including tombstones and messages that
	 * do not contain an authoritative row. JavaScript API only and synchronous.
	 */
	eventFilter?: (event: ListenerPayload, context: Context) => boolean;
}

export type Query = RequestTarget; // for back-compat
export type RequestTargetOrId = RequestTarget | Id;

export type Id = number | string | (number | string | null)[] | null;

export type UpdatableRecord<Record extends object = any> = TypedUpdatableRecord<Record, keyof Record>;
interface TypedUpdatableRecord<Record extends object, Property extends keyof Record> extends RecordObject {
	set(property: Property, value: Record[Property]): void;
	getProperty(property: Property): Record[Property];
	addTo(property: Property, value: Record[Property]): void;
	subtractFrom(property: Property, value: Record[Property]): void;
}

export type { RecordLockOptions } from './recordLock.ts';

/**
 * What `lock()` resolves with: the locked record, loaded after the lock committed and tracking
 * changes for `save()`. Inside an explicit `transaction()` scope a scoped lock is released when
 * that transaction commits or aborts. Outside any explicit scope (ImmediateTransaction context),
 * a scoped lock persists until `unlock()` is called or the lease expires. A held lock
 * (`{ hold: true }`) is always released by `unlock()` or its lease, regardless of scope.
 * Outside an explicit scope, await each write through the lock before the next: one issued while an
 * earlier one is still committing, or from the pre-commit hook of the record's own commit, is refused
 * with 409 and leaves the lock usable.
 */
export type WritableRecord<Record extends object = any> = UpdatableRecord<Record> & {
	save(): void | Promise<void>;
	update(updates?: Partial<Record>): unknown;
	delete(target?: RequestTargetOrId): boolean | Promise<boolean>;
	lock(target?: RequestTargetOrId | RecordLockOptions, options?: RecordLockOptions): Promise<WritableRecord<Record>>;
	unlock(): Promise<boolean>;
};

export interface Subscription<Event extends object = any> extends IterableEventQueue<Event> {
	new (listener: Listener<Event>);

	listener: Listener<Event>;
	subscriptions: Listener<Event>[];
	startTime?: number;
	/** The generation of the database this subscription reads; undefined on LMDB. */
	databaseGeneration?: string;
	/**
	 * Present only when subscribed with `databaseGeneration` or `checkRetention`. Resolves `true` once the replay after the
	 * position is complete and checked, or `false` if it was refused, cut short or closed first; never rejects.
	 * Events delivered before it resolves `true` are not safe to checkpoint. It does not detect a transaction
	 * that commits after the position was recorded with a key below it.
	 */
	resumeVerified?: Promise<boolean>;
	/**
	 * Present only when subscribed with `reportProgress`: the newest log key at or below which every history
	 * event this subscription will deliver has already been sent to it, or undefined if none is certified.
	 */
	progress?: () => number | undefined;
	/** Present only when subscribed with `reportProgress`: how many events have been sent to this subscription. */
	sentCount?: number;
	/**
	 * Present only when subscribed with `reportProgress`: the lowest log key among the events sent after the first
	 * `consumed`, counting only events sent below a key sent before them (a later event never is), or undefined.
	 * Requires a sequential consumer with at most one event taken from the queue but not yet counted in `consumed`.
	 */
	lowestLateUnconsumed?: (consumed: number) => number | undefined;
	/**
	 * Present only when subscribed with `reportProgress` (RocksDB): the compact per-origin checkpoint every event
	 * below which has been taken from this subscription, or undefined while none can be certified. `holds` lowers
	 * an origin's boundary to a delivery the consumer has not yet consumed, by origin node id.
	 */
	checkpoint?: (holds?: Map<number, number>) => SubscriptionCheckpoint | undefined;
	/** With `checkpoint`: its lowest boundary, below which no event can be delivered anew; cheaper than encoding one. */
	checkpointFloor?: (holds?: Map<number, number>) => number | undefined;

	end(): void;
	toJSON(): { name: 'subscription' };
}

type Listener<Payload extends object = any> = (payload: ListenerPayload<Payload>) => void;

export interface ListenerPayload<Payload extends object = any> {
	id: Id;
	localTime: number;
	value: Payload;
	version: number;
	type: string;
	beginTxn: boolean;
}
