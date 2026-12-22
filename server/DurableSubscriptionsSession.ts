import { getDatabases, table } from '../resources/databases.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { whenProvidersLoaded } from '../security/authn/jwtProviders/providerRegistry.ts';
import { MAXIMUM_KEY } from 'ordered-binary';
import { processIncarnation } from './threads/processIncarnation.ts';
import { listReplicationPeers } from './replicationMembership.ts';
import { registerShutdownDrain } from '../components/shutdownDrain.ts';
import { onStartup } from '../utility/lifecycle.ts';
import { keyArrayToString, resources } from '../resources/Resources.ts';
import { getNextMonotonicTime } from '../utility/lmdb/commonUtility.ts';
import { warn, trace } from '../utility/logging/harper_logger.ts';
import { contextStorage, transaction } from '../resources/transaction.ts';
import { getWorkerIndex } from '../server/threads/manageThreads.ts';
import { whenComponentsLoaded } from '../server/threads/threadServer.ts';
import { server } from '../server/Server.ts';
import { RequestTarget } from '../resources/RequestTarget.ts';
import { randomBytes } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { IterableEventQueue } from '../resources/IterableEventQueue.ts';
import { routeByIdPattern } from '../resources/transactionBroadcast.ts';
import { isTableSubscribe } from '../resources/Table.ts';
import { Resource, RESOLVED_SUBSCRIBER } from '../resources/Resource.ts';
import { auditRetention, getDatabaseGeneration, isResumablePosition } from '../resources/auditStore.ts';
import { exportIdMapping, getNodeNameForId, getThisNodeId } from '../resources/nodeIdMapping.ts';
import { getThisNodeName } from './nodeName.ts';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { isLocalPrincipal, localPrincipal, type UserProvenance } from '../security/user.ts';
import {
	isProviderPrincipal,
	principalFromStored,
	storedProviderPrincipal,
} from '../security/authn/jwtProviders/providerTokens.ts';
import {
	ARRIVED_AFTER_SAVE,
	LOG_BEFORE,
	LOG_CURSORS,
	LOG_NAME,
	ORIGIN_ID,
	admitCheckpoint,
	positionBefore,
	validateCheckpoint,
	LOG_START,
	comparePositions,
	loadPosition,
	savePosition,
	type LogCursor,
	type LogPosition,
	type PositionSource,
	type SavedPosition,
	type ResumeCursors,
	type SubscriptionCheckpoint,
} from '../resources/subscriptionCheckpoint.ts';
import { LATENCY_SAMPLE_STRIDE, MQTT_REASON, markClose, type BacklogTotals } from './mqttMetrics.ts';

const SETTLED: Promise<void> = Promise.resolve();
const AWAITING_ACKS_HIGH_WATER_MARK = 100;
const PROVIDER_LOAD_WAIT_MS = 30_000;
const PROVIDER_RETRY_WAIT_MS = 10 * 60_000;
/** Inbound QoS 2 exchanges a client may hold open, advertised in the v5 CONNACK. */
export const RECEIVE_MAXIMUM = 1000;
/**
 * Set on a listener's promise that waits only for its message's serialization: the session's socket is free,
 * so only that subscription waits, where socket back-pressure holds the whole session.
 */
export const SERIALIZING = Symbol('serializing');
/** Past this many receipts kept for a session, more are not kept: a replay resends those deliveries instead. */
const RECEIVED_LIMIT = 1000;
/** QoS 1 receipts stop here, so they never take the share QoS 2 needs for exactly-once. */
const QOS1_RECEIVED_LIMIT = RECEIVED_LIMIT / 2;
let _DurableSession: any;
function getDurableSession() {
	if (!_DurableSession) {
		_DurableSession = table({
			database: 'system',
			table: 'hdb_durable_session',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{
					name: 'subscriptions',
					type: 'array',
				},
				{
					name: 'awaitingAcks',
					type: 'array',
				},
				{ name: 'awaitingRelease', type: 'array' },
				{ name: 'awaitingCompletion', type: 'array' },
				{ name: 'incarnation', type: 'string' },
			],
		});
	}
	return _DurableSession;
}
let _LastWill: any;
/**
 * A scoped token's only revocation is expiry, so its will must not publish past it. Keyed off the
 * persisted will principal (not any live session user) so both will paths agree on one source.
 * Fails closed: a scoped will with no recorded expiry is treated as expired rather than published.
 */
function isWillFromExpiredScopedToken(will: any): boolean {
	const user = will?.user;
	if (!user?._scopedToken) return false;
	return !user.authExpiresAt || user.authExpiresAt * 1000 <= Date.now();
}

function isPastBearerExpiry(willUser: any): boolean {
	const exp = willUser?.authExpiresAt;
	return typeof exp === 'number' && exp * 1000 <= Date.now();
}

/** Drops the runtime-only pre-expanded operations Set so the permission set is storage-safe. */
function stripRuntimePermissionState(permission: any): any {
	if (!permission || typeof permission !== 'object') return permission;
	const { _expandedOperations, ...durable } = permission;
	return durable;
}

function getLastWill() {
	if (!_LastWill) {
		_LastWill = table({
			database: 'system',
			table: 'hdb_session_will',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'topic', type: 'string' },
				{ name: 'data' },
				{ name: 'qos', type: 'number' },
				{ name: 'retain', type: 'boolean' },
				{ name: 'user', type: 'any' },
			],
		});
	}
	return _LastWill;
}
// Each worker caches this word after first opening the process-local native store.
let replayComplete: Int32Array;
function replayState() {
	return (replayComplete ??= new Int32Array(
		getLastWill().primaryStore.getUserSharedBuffer('mqtt-will-replay-complete', new ArrayBuffer(4))
	));
}

/** Whether the orphaned will `id` was settled; 'kept' when its replay left it stored for a later recovery. */
async function settleOrphan(
	id: string | [string, string],
	publish: boolean,
	stopping?: () => boolean,
	providerWaitMs?: number
): Promise<boolean | 'kept'> {
	const wills = getLastWill();
	const store = wills.primaryStore;
	const key = [Symbol.for('mqtt-recover-will'), ...(Array.isArray(id) ? id : [id])];
	await new Promise<void>((resolve, reject) => {
		let expired = false;
		const timeout = setTimeout(() => {
			expired = true;
			reject(new ServerError('Timed out waiting for MQTT will recovery', 503));
		}, 10_000);
		function attempt() {
			if (expired) return;
			try {
				if (!store.tryLock(key, attempt)) return;
				clearTimeout(timeout);
				resolve();
			} catch (error) {
				clearTimeout(timeout);
				expired = true;
				reject(error);
			}
		}
		attempt();
	});
	// Every connection writes a key of its own, so once a process has gone, only holders of this lock
	// write its rows: a plain delete cannot remove a replacement.
	try {
		if (stopping?.()) return false;
		const row = await wills.get(id, {});
		if (!row || stopping?.() || row.processIncarnation === processIncarnation) return false;
		if (publish) return (await replayLastWill(row, stopping, providerWaitMs)) || 'kept';
		await wills.delete(id, {});
		return true;
	} finally {
		store.unlock(key);
	}
}

async function cancelOrphanedWills(clientId: string) {
	if (!clientId || !processIncarnation || (replayComplete && Atomics.load(replayComplete, 0))) return;
	const wills = getDatabases().system?.hdb_session_will as any;
	if (!wills || Atomics.load(replayState(), 0)) return;
	// Finish the native cursor before an asynchronous settlement mutates this range.
	const ids = [];
	for (const id of wills.primaryStore.getKeys({ start: clientId, end: [clientId, MAXIMUM_KEY] })) {
		if ((Array.isArray(id) ? id[0] : id) === clientId) ids.push(id);
	}
	for (const id of ids) await settleOrphan(id, false);
}

onStartup(() => {
	if (getWorkerIndex() !== 0) return;
	let stopping = false;
	const unregister = registerShutdownDrain({
		hasWork: () => false,
		drain: async () => {
			stopping = true;
		},
	});
	(async () => {
		await whenComponentsLoaded;
		await delay(2000);
		if (await recoverOrphanedWills(() => stopping)) Atomics.store(replayState(), 0, 1);
	})()
		.catch((error) => warn('MQTT will recovery failed', error))
		.finally(unregister);
});

/** Startup will recovery; true once every orphaned will is settled. */
export async function recoverOrphanedWills(
	stopping: () => boolean,
	providerWaitMs = PROVIDER_LOAD_WAIT_MS,
	retryWaitMs = PROVIDER_RETRY_WAIT_MS
): Promise<boolean> {
	if (stopping()) return false;
	const report: OrphanReplay = { kept: new Set(), failed: false };
	if (await replayOrphanedWills(stopping, providerWaitMs, report)) return true;
	// only a will kept because this thread had not read the providers is replayed again, once it has: another one
	// may have been published already, with its row left behind by a failed delete
	if (report.kept.size === 0 || stopping() || !(await whenProvidersLoaded(retryWaitMs))) return false;
	const retried = !stopping() && (await replayOrphanedWills(stopping, providerWaitMs, { only: report.kept }));
	return retried && !report.failed;
}

interface OrphanReplay {
	/** Filled with the ids (JSON) of the wills kept for a later recovery. */
	kept?: Set<string>;
	failed?: boolean;
	/** Settles only the wills with these ids (JSON). */
	only?: ReadonlySet<string>;
}

export async function replayOrphanedWills(
	stopping = () => false,
	providerWaitMs = PROVIDER_LOAD_WAIT_MS,
	report: OrphanReplay = {}
) {
	if (!processIncarnation) return false;
	const clustered = listReplicationPeers().length > 0;
	let dropped = 0;
	let complete = true;
	for await (const row of getLastWill().search({})) {
		if (stopping()) return false;
		if (row.processIncarnation === processIncarnation) continue;
		const key = report.kept || report.only ? JSON.stringify(row.id) : undefined;
		if (report.only && !report.only.has(key)) continue;
		try {
			const settled = await settleOrphan(row.id, !clustered, stopping, providerWaitMs);
			if (settled === 'kept') {
				complete = false;
				report.kept?.add(key);
			} else if (settled && clustered) dropped++;
		} catch (error) {
			complete = false;
			report.failed = true;
			warn('Failed to recover an MQTT will', error);
		}
	}
	if (dropped) warn(`Dropped ${dropped} leftover MQTT will(s) after restart on a node with replication peers`);
	return complete && !stopping();
}

/** Publishes or drops `will`, and reports whether it did; false when it is kept for a later recovery. */
export async function replayLastWill(
	will: any,
	stopping?: () => boolean,
	providerWaitMs = PROVIDER_LOAD_WAIT_MS
): Promise<boolean> {
	if (stopping?.()) return false;
	const data = will.data;
	const message = { ...will };
	if (message.user?._scopedToken) {
		// A scoped token's username is attribution only; never rehydrate it by name (that could
		// substitute a real principal). The will carries the token's own downgraded role.
		if (!isWillFromExpiredScopedToken(message)) {
			await publishStoredWill(message, data, message);
		} else warn('Dropping will from an expired scoped token');
	} else if (message.user?._identityProvider) {
		// an identity-provider principal has no record to look up by name: rebuild it, or drop the will; until this
		// thread has read the providers, every one looks dropped, so the will is kept for a later recovery
		if (!(await whenProvidersLoaded(providerWaitMs)) || stopping?.()) {
			if (!stopping?.()) warn('Keeping an identity-provider will: the providers have not loaded');
			return false;
		}
		const principal = isPastBearerExpiry(message.user) ? undefined : principalFromStored(message.user);
		if (principal) {
			message.user = principal;
			await publishStoredWill(message, data, message);
		} else warn('Dropping will from an expired or no longer trusted identity-provider principal');
	} else if (isPastBearerExpiry(message.user)) {
		warn('Dropping will from an expired bearer token');
	} else if (isLocalPrincipal(message.user)) {
		message.user = localPrincipal();
		await publishStoredWill(message, data, message);
	} else {
		const persistedUser = message.user;
		if (persistedUser?.username) message.user = await (server as any).getUser(persistedUser.username);
		// The lookup can outlast the bearer or the worker.
		if (stopping?.()) return false;
		if (isPastBearerExpiry(persistedUser)) warn('Dropping will from an expired bearer token');
		else await publishStoredWill(message, data, message);
	}
	await getLastWill().delete(will.id, {});
	return true;
}

/**
 * This is used for durable sessions, that is sessions in MQTT that are not "clean" sessions (and with QoS >= 1
 * subscriptions) and durable AMQP queues, with real-time communication and reliable delivery that requires tracking
 * delivery and acknowledgement. This particular function is used to start or retrieve such a session.
 * A session can be durable (maintains state) or clean (no state). A durable session is stored in a system table as a
 * record that holds a list of subscriptions (topic and QoS), the timestamp of last message, and any unacked messages
 * before the timestamp. Once this is returned, it makes the subscription "live", actively routing data through it. Any
 * catch-up from topics, that is subscriptions to records, need to be performed first.
 * The structure is designed such that no changes need to be made to it while it is at "rest". That means that if there
 * are no active listeners to this session, no active processing of subscriptions and matching messages needs to be
 * performed. All subscription handling can be resumed when the session is reconnected, and can be performed on the
 * node that is active. The timestamps indicate all updates that need to be retrieved prior to being live again.
 * Note, that this could be contrasted with a continuously active session or queue, that is continually monitoring
 * for published messages on subscribed topics. This would require a continuous process to perform routing, and on
 * a distributed network, it could be extremely difficult and unclear who should manage and handle this. This would also
 * involve extra overhead when sessions are not active, and may never be accessed again. With our approach, an
 * abandoned durable session can simply sit idle with no resources taken, and optionally expired by simply deleting the
 * session record at some point.
 * However, because resuming durable sessions requires catch-up on subscriptions, this means we must have facilities in
 * place for being able to query for the log of changes/messages on each of the subscribed records of interest. We do
 * this by querying the audit log, but we will need to ensure the audit log is enabled on any tables/records that receive
 * subscriptions.
 * @param sessionId
 * @param user
 * @param nonDurable
 */
export async function getSession({
	clientId: sessionId,
	user,
	clean: nonDurable,
	properties,
	will,
	keepalive,
}: {
	clientId;
	user;
	listener: Function;
	clean?: boolean;
	properties?: any;
	will: any;
	keepalive?: number;
}) {
	let session;
	if (properties?.sessionExpiryInterval > 0) nonDurable = false;
	if (sessionId && !nonDurable) {
		let sessionResource = await getDurableSession().get(sessionId, { returnNonexistent: true });
		if (sessionResource && !sessionRecordResumable(sessionResource)) {
			warn(`Resetting MQTT session ${sessionId}: a subscription's position can no longer resume here`);
			try {
				await getDurableSession().delete(sessionId);
			} catch (error) {
				error.code ??= 0x80;
				throw error;
			}
			sessionResource = undefined;
		}
		session = new DurableSubscriptionsSession(sessionId, user, sessionResource);
		if (sessionResource) {
			session.sessionWasPresent = true;
			await session.takeOver();
		}
	} else {
		if (sessionId) {
			// connecting with a clean session and session id is how durable sessions are deleted
			const sessionResource = await getDurableSession().get(sessionId);
			if (sessionResource) await getDurableSession().delete(sessionId);
		}
		session = new SubscriptionsSession(sessionId, user);
	}
	await cancelOrphanedWills(sessionId);
	if (will) {
		will.processIncarnation = processIncarnation;
		// keyed by connection, so a connection that is closing can never publish or delete a newer one's will
		will.id = [sessionId, session.incarnation];
		// A scoped-token bearer's will must carry the token's own role and expiry: its username is
		// attribution only and cannot be rehydrated from hdb_user at replay time. Persist only the
		// durable permission fields — not the runtime-only _expandedOperations Set, which is rebuilt
		// on read and would not round-trip through storage.
		will.user = user?._scopedToken
			? {
					username: user.username,
					_scopedToken: true,
					authExpiresAt: user.authExpiresAt,
					role: user.role && {
						role: user.role.role,
						id: user.role.id,
						permission: stripRuntimePermissionState(user.role.permission),
					},
				}
			: isProviderPrincipal(user)
				? storedProviderPrincipal(user)
				: user?._bearerValidator
					? { username: user.username, authExpiresAt: user.authExpiresAt }
					: isLocalPrincipal(user)
						? { username: user.username, _localPrincipal: true }
						: { username: user?.username };
		// Must be durably persisted before CONNACK is sent (getSession() resolving is what lets
		// mqtt.ts send CONNACK). Otherwise a client that connects and then disconnects abruptly
		// (no DISCONNECT packet) can race ahead of this write: SubscriptionsSession.disconnect()
		// reads this same record back to publish the will, finds nothing, and silently drops it.
		await getLastWill().put(will);
		session.willId = will.id;
		session.willDelayMs = (will.properties?.willDelayInterval ?? 0) * 1000;
	}
	if (keepalive) {
		// keep alive is the interval in seconds that the client will send a ping to the server
		// if the server does not receive a ping within 1.5 times the keep alive interval, it will
		// disconnect the client
		session.keepalive = keepalive;
		session.receivedPacket(); // start the keepalive timer
	}
	return session;
}
/**
 * Every subscription's delivery loop on this thread draws on one budget per event turn, so a fan-out to many
 * subscribers, or a backlog behind one, cannot run more than this many deliveries before I/O runs. The loops
 * over budget all wait on one shared turn instead of one each.
 */
const DELIVERIES_PER_TURN = 1000;
/**
 * A QoS 2 delivery counts as this many against the budget, so about 16 go out per turn. Its PUBREL waits for the
 * save its PUBREC starts, and the PUBRECs are read only between turns: sent in one batch, a turn's QoS 2
 * messages come back as one burst of PUBRECs whose saves queue behind each other.
 */
const QOS_2_DELIVERY_WEIGHT = Math.ceil(DELIVERIES_PER_TURN / 16);
let latencyCountdown = LATENCY_SAMPLE_STRIDE;
let latencyWraps = 0;
let deliveriesSinceYield = 0;
let budgetResetScheduled = false;
/** Counts a delivery at `qos` against this turn's budget: true once it is spent. */
function countDelivery(qos: number): boolean {
	if (!budgetResetScheduled) {
		budgetResetScheduled = true;
		// the budget is per turn, whether or not it was spent
		setImmediate(resetDeliveryBudget);
	}
	deliveriesSinceYield += qos === 2 ? QOS_2_DELIVERY_WEIGHT : 1;
	return deliveriesSinceYield >= DELIVERIES_PER_TURN;
}
function resetDeliveryBudget() {
	budgetResetScheduled = false;
	deliveriesSinceYield = 0;
}
let turnEnded: Promise<void> | undefined;
/** True while what a new turn resumed runs: that turn began in a check phase, after a poll phase read sockets. */
let resumingTurn = false;
function endResumingTurn() {
	resumingTurn = false;
}
function nextTurn(): Promise<void> {
	return (turnEnded ??= new Promise((resolve) => {
		const startTurn = () => {
			turnEnded = undefined;
			deliveriesSinceYield = 0;
			resumingTurn = true;
			resolve();
			queueMicrotask(endResumingTurn);
		};
		// Sockets are read in the poll phase, and an immediate queued there runs before the next poll, so a turn spent
		// outside a resumed one takes a second hop to start after they are read again (one a commit's notify pass
		// spent, already in an immediate, waits an iteration more than it needs)
		setImmediate(resumingTurn ? startTurn : () => setImmediate(startTurn));
	}));
}
const MAX_MESSAGE_ID = 65500;
let nextMessageId = 1;
function getNextMessageId() {
	nextMessageId++;
	// MQTT only supports 16-bit message ids, so must roll over before getting beyond 16-bit ids.
	if (nextMessageId > MAX_MESSAGE_ID) nextMessageId = 1;
	return nextMessageId;
}
/** Matches a record id against a topic pattern with single-level (`+`) wildcards; the filter holds only the pattern. */
function topicLevelFilter(matchingPath: string[], mustMatchLength: boolean) {
	return (update) => {
		let updatePath = update.id;
		if (!Array.isArray(updatePath)) {
			if (updatePath?.indexOf?.('/') > -1) {
				// if it is a string with slashes, we can split it into an array
				updatePath = updatePath.split('/');
			} else {
				return false;
			}
		}
		// accepts exactly the ids IdPatternGroup.collect matches
		if (mustMatchLength ? updatePath.length !== matchingPath.length : updatePath.length < matchingPath.length)
			return false;
		for (let i = 0; i < matchingPath.length; i++) {
			if (matchingPath[i] !== '+' && matchingPath[i] !== updatePath[i]) return false;
		}
		return true;
	};
}
const SENDS_PER_TURN = 16;
/** Filtered out, or not a deliverable event: nothing was sent, so nothing counts against the budget. */
const SKIPPED = Symbol('skipped');
/** sendQueued()'s result for a delivery that waits on its own and wakes itself when it can send again. */
const HELD = Symbol('held');

/**
 * One subscription's delivery state. A subscription whose queue the session can pull from has no loop of
 * its own: its queue wakes the delivery, which puts it on the session's ready list, and the session's one
 * drain sends from it inside `scope`, the async context the subscription was started in.
 */
class Delivery {
	session: SubscriptionsSession;
	subscription: any;
	/** The QoS the client subscribed with; the delivery stands in for its SUBSCRIBE entry as the listener's `subscription`. */
	qos: number;
	topic: string;
	resourcePath: string;
	needsAck: boolean;
	filter: ((update: any) => boolean) | undefined;
	/** On the session's ready list, or being sent from. */
	queued = false;
	// every message of a record goes out under one topic string, so its hash is computed once
	topicId: any;
	recordTopic: string | undefined;
	scope: AsyncResource | undefined;
	/**
	 * The iterator this session reads, one of the many an iterable can make, so only its return() releases this read;
	 * null once the read ends or it is returned, and `returned` once return() is called, so it is called at most once.
	 */
	declare iterator: AsyncIterator<any> | null | undefined;
	declare returned: boolean | undefined;
	/** Set when the session releases an iterated subscription: what a read still pending then (a generator's) returns is not sent. */
	declare retired: boolean | undefined;
	declare onClose: (() => void) | undefined;
	constructor(session, subscription, request, topic: string, resourcePath: string, needsAck: boolean, filter) {
		this.session = session;
		this.subscription = subscription;
		this.qos = request.qos;
		this.topic = topic;
		this.resourcePath = resourcePath;
		this.needsAck = needsAck;
		this.filter = filter;
	}
	wake() {
		if (this.queued) return;
		this.queued = true;
		if (this.session.parked) this.session.parked.push(this);
		else ready(this);
	}
	closed() {
		// a consumer blocked on socket back-pressure would not reach a final error for a long time
		const subscription = this.subscription;
		if (subscription.closedWith instanceof Error)
			this.session.subscriptionFailed(subscription, subscription.closedWith);
	}
}

/**
 * Pulled deliveries with messages queued, from every session on this thread, in turn order; `readyHead`
 * is the next to send from. One drain sends from all of them, in a microtask after the notify pass
 * that queued them, so a fan-out to many connections costs one drain rather than one per connection.
 */
let readyDeliveries: Delivery[] = [];
let readyHead = 0;
let drainScheduled = false;
function ready(delivery: Delivery) {
	readyDeliveries.push(delivery);
	if (!drainScheduled) {
		drainScheduled = true;
		// off the sender's stack: a queue is fed from inside a commit notification
		queueMicrotask(drainDeliveries);
	}
}
function drainDeliveries() {
	// taken off the ready list but still marked queued, so if the drain throws over it nothing would wake it again
	let inHand: Delivery | undefined;
	try {
		while (readyHead < readyDeliveries.length) {
			if (deliveriesSinceYield >= DELIVERIES_PER_TURN) {
				// the turn's budget is spent: the rest waits for the next turn, as every other delivery loop does
				nextTurn().then(drainDeliveries);
				return;
			}
			const delivery = readyDeliveries[readyHead];
			readyDeliveries[readyHead++] = undefined;
			const session = delivery.session;
			// a session waiting on its socket or acknowledgements sends nothing until that settles
			if (session.parked) {
				session.parked.push(delivery);
				continue;
			}
			inHand = delivery;
			let more: boolean | Promise<boolean> | typeof HELD;
			// a turn that will send more than one message has the transport hold them, to write them together
			const held = session.holdSends !== undefined && delivery.subscription.queue?.length > 1;
			if (held) session.holdSends();
			try {
				more = delivery.scope.runInAsyncScope(session.sendQueued, session, delivery);
			} catch (error) {
				// sendQueued handles a failed send itself, so this is the pull failing, as a loop over the queue would
				// be rejected: retrying it here would never yield the thread
				session.subscriptionFailed(delivery.subscription, error);
				more = false;
			} finally {
				if (held) session.releaseSends();
			}
			if (more === true) readyDeliveries.push(delivery);
			else if (more === false) delivery.queued = false;
			else if (more !== HELD) session.park(delivery, more);
			inHand = undefined;
			if (readyHead >= 1024 && readyHead * 2 >= readyDeliveries.length) {
				readyDeliveries = readyDeliveries.slice(readyHead);
				readyHead = 0;
			}
		}
		readyDeliveries.length = 0;
		readyHead = 0;
		drainScheduled = false;
	} catch (error) {
		// nothing above should throw; if it does, keep draining rather than strand the queued deliveries
		warn(error);
		if (inHand) {
			// the delivery it threw over fails, as a pull that throws does
			inHand.queued = false;
			try {
				inHand.session.subscriptionFailed(inHand.subscription, error);
			} catch (failure) {
				warn(failure);
			}
		}
		queueMicrotask(drainDeliveries);
	}
}

function isPullable(subscription: any): boolean {
	return (
		subscription instanceof IterableEventQueue &&
		subscription[Symbol.asyncIterator] === IterableEventQueue.prototype[Symbol.asyncIterator] &&
		// a queue reading its messages its own way is iterated, as it would be on its own
		subscription.getNextMessage === IterableEventQueue.prototype.getNextMessage &&
		!subscription.hasDataListeners &&
		!subscription.resolveNext &&
		!subscription.consumer
	);
}

type Acknowledgement = {
	qos?: number;
	topic?: string;
	timestamp?: number;
	acknowledge?: () => any;
};
type InboundExchange = {
	reply: Promise<any>;
	published?: boolean;
	acknowledgement?: any;
	/** Its save failed, so a retransmission tries it again. */
	unsaved?: boolean;
	release?: Promise<boolean>;
};
const ALREADY_RECEIVED = -1;
const MESSAGE_IDS_EXHAUSTED = 'MESSAGE_IDS_EXHAUSTED';

class SubscriptionsSession {
	listener: (topic, message, messageId, subscription, version?, dup?: boolean, latencySample?) => any;
	sessionId: any;
	user: any;
	/** What this connection's CONNECT recorded for `user` (`getTrackedUser`). */
	userProvenance: UserProvenance | undefined;
	request: any;
	socket: any;
	subscriptions = [];
	awaitingAcks: Map<number, Acknowledgement>;
	/** Kept until the PUBREL's removal is saved. */
	awaitingRelease: Map<number, InboundExchange>;
	/** Each settles once its PUBREL may be sent. */
	awaitingCompletion: Map<number, Promise<boolean> | boolean>;
	sessionWasPresent: boolean;
	keepalive: number;
	keepaliveTimer: any;
	keepaliveTimerFor: number | undefined;
	terminated = false;
	incarnation = randomBytes(8).toString('hex');
	willId: [string, string] | undefined;
	willDelayMs: number;
	/** Closes the transport; mqtt.ts supplies it, and sends a v5 DISCONNECT carrying `error` first. */
	closeConnection?: (error?: Error) => void;
	/** Hold the packets sent until released, to write them together; mqtt.ts supplies them for a Node socket. */
	holdSends?: () => void;
	releaseSends?: () => void;
	/** While a send waits on the socket or on acknowledgements, the session's ready deliveries wait here. */
	parked: Delivery[] | null = null;
	/** Per topic, this connection's last publish that has not settled. */
	publishing: Map<string, Promise<any>> | undefined;
	/** Per session, not on the stream: a resource may return one stream to many sessions, each iterating its own iterator. */
	declare iterated: Map<any, Delivery> | undefined;
	constructor(sessionId, user) {
		this.sessionId = sessionId;
		this.user = user;
	}
	consumed(_subscription) {}
	subscribed(_subscription) {}
	subscriptionFailed(subscription, error) {
		if (this.terminated || subscription.failed) return;
		subscription.failed = true;
		warn(`MQTT subscription to ${subscription.topic ?? 'a topic'} ended`, error);
		this.terminated = true;
		this.closeConnection?.(error);
	}
	async addSubscription(subscriptionRequest, needsAck, filter?) {
		const { topic, rh: retainHandling, startTime } = subscriptionRequest;
		const searchIndex = topic.indexOf('?');
		let path;
		if (searchIndex > -1) {
			path = topic.slice(0, searchIndex);
		} else path = topic;
		if (!path) throw new Error('No topic provided');
		if (path.indexOf('.') > -1) throw new Error('Dots are not allowed in topic names');
		// might be faster to somehow modify existing subscription and re-get the retained record, but this should work for now
		const existingSubscription = this.subscriptions.find((subscription) => subscription.topic === topic);
		let omitCurrent = subscriptionRequest.omitCurrent === true;
		if (existingSubscription) {
			omitCurrent ||= retainHandling > 0;
			this.subscriptions.splice(this.subscriptions.indexOf(existingSubscription), 1);
			this.releaseSubscription(existingSubscription);
		} else {
			omitCurrent ||= retainHandling === 2;
		}
		if (startTime) trace('Resuming subscription from', topic, 'from', startTime);
		const entry = resources.getMatch(path, 'mqtt');
		if (!entry) {
			const notFoundError = new Error(
				`The topic ${topic} does not exist, no resource has been defined to handle this topic`
			);
			(notFoundError as any).statusCode = 404;
			throw notFoundError;
		}
		let url = entry.relativeURL;
		let isCollection;
		let onlyChildren;
		let idPattern: string | undefined;
		let hashIndex: number;
		if (url.indexOf('+') > -1 || (hashIndex = url.indexOf('#')) > -1) {
			const path = url.slice(1); // remove leading slash
			hashIndex--; // adjust accordingly
			if (hashIndex > -1 && hashIndex !== path.length - 1)
				throw new Error('Multi-level wildcards can only be used at the end of a topic');
			// treat as a collection to get all children, but we will need to filter out any that are not direct children or matching the pattern
			isCollection = true; // used by Resource to determine if the resource should be treated as a collection
			if (path.indexOf('+') === path.length - 1) {
				// if it is only a trailing single-level wildcard, we can treat it as a shallow wildcard
				// and use the optimized onlyChildren option, which will be faster, and does not require any filtering
				onlyChildren = true;
				url = '/' + path.slice(0, path.length - 1);
			} else {
				// otherwise we have a potentially complex wildcard, so we will need to filter out any that are not direct children or matching the pattern
				const matchingPath = path.split('/');
				let needsFilter;
				for (let i = 0; i < matchingPath.length; i++) {
					if (matchingPath[i].indexOf('+') > -1) {
						if (matchingPath[i] === '+') needsFilter = true;
						else throw new Error('Single-level wildcards can only be used as a topic level (between or after slashes)');
					}
				}
				if (filter && needsFilter) throw new Error('Filters can not be combined');

				let mustMatchLength = true;
				if (matchingPath[matchingPath.length - 1] === '#') {
					// only for any extra topic levels beyond the matching path
					matchingPath.length--;
					mustMatchLength = false;
				}
				if (needsFilter) {
					idPattern = path;
					filter = topicLevelFilter(matchingPath, mustMatchLength);
				}
				const firstWildcard = matchingPath.indexOf('+');
				url = '/' + (firstWildcard > -1 ? matchingPath.slice(0, firstWildcard) : matchingPath).concat('').join('/');
			}
		} else isCollection = false; // must explicitly turn this off so topics that end in a slash are not treated as collections
		const request = new RequestTarget(url);
		Object.assign(request, {
			// bind parameterised path segments (e.g. :id, *rest) first, so a route param can never override a
			// framework-controlled field below — most importantly checkPermission (matches REST.ts / publishMessage)
			...entry.params,
			isCollection,
			onlyChildren,
			startTime,
			omitCurrent,
			databaseGeneration: subscriptionRequest.databaseGeneration,
			reportProgress: subscriptionRequest.reportProgress,
			resume: subscriptionRequest.resume,
			filterKey: subscriptionRequest.filterKey,
			includeSuperseded: this instanceof DurableSubscriptionsSession && subscriptionRequest.qos > 0 ? true : undefined,
			checkPermission: this.user?.role?.permission ?? {},
		});
		// log positions are kept for a wildcard topic only: a single record resumes by its own history
		if (isCollection && subscriptionRequest[LOG_CURSORS] !== undefined)
			request[LOG_CURSORS] = subscriptionRequest[LOG_CURSORS];
		const resourcePath = entry.path;
		const resource = entry.Resource;
		const context = this.createContext();
		context.topic = topic;
		context.retainHandling = retainHandling;
		context.isCollection = request.isCollection;
		// the subscribe the default static subscribe runs for this request; only its first, as an override's own call to
		// a table's static subscribe runs another
		let subscribeMethod: unknown;
		if (idPattern !== undefined)
			context[RESOLVED_SUBSCRIBER] = (resolved: any, target: unknown, method: unknown) => {
				// another dispatch on this context, such as one an allowRead makes, has another target or class
				if (target !== request || resolved?.constructor !== ((request.isCollection && resource.Collection) || resource))
					return;
				context[RESOLVED_SUBSCRIBER] = undefined;
				subscribeMethod = method;
			};
		const subscription = await transaction(context, async () => {
			const subscription = await resource.subscribe(request, context);
			// only where it was set: a new key on the context, which the subscription keeps, costs every subscription
			if (idPattern !== undefined) context[RESOLVED_SUBSCRIBER] = undefined;
			if (!subscription) {
				return; // if no subscription, nothing to return
			}
			if (!subscription[Symbol.asyncIterator])
				throw new Error(`Subscription is not (async) iterable for topic ${topic}`);
			if (this.terminated) {
				this.releaseSubscription(subscription);
				return;
			}
			// an override can narrow, filter or rewrite what it hands on, which the pattern would bypass, so only a
			// subscription the dispatch got from a table's own subscribe() moves
			if (
				subscribeMethod !== undefined &&
				resource.subscribe === Resource.subscribe &&
				isTableSubscribe(subscribeMethod)
			)
				routeByIdPattern(subscription, idPattern);
			subscription.topic = topic;
			subscription.qos = subscriptionRequest.qos;
			// The session reads an event only in sendUpdate, and its one write there (topic, for the acknowledgement)
			// is read back before sendUpdate returns, so a table's live listener may hand it the event object it
			// built for the record's other sessions. Set on the subscription the resource returned: a resource that
			// wraps the table's subscription consumes the events itself, and its table subscription keeps its own.
			subscription.sharesLiveEvents = true;
			this.subscriptions.push(subscription);
			this.subscribed(subscription);
			this.startDelivery(subscription, subscriptionRequest, topic, resourcePath, needsAck, filter);
			return subscription;
		});
		return subscription;
	}
	/**
	 * Starts sending a subscription's messages to the client. What it builds lives as long as the subscription,
	 * so it must not hold addSubscription()'s scope (its request target among it). It runs in the subscription's
	 * async context, and a pulled delivery's scope keeps that context for every later send.
	 */
	startDelivery(subscription, request, topic: string, resourcePath: string, needsAck, filter?) {
		const delivery = new Delivery(this, subscription, request, topic, resourcePath, needsAck, filter);
		if (!isPullable(subscription)) return this.deliverMessages(delivery);
		delivery.scope = new AsyncResource('MqttDelivery');
		subscription.consumer = delivery;
		if (subscription.closed) delivery.closed();
		// messages a replay queued before the delivery existed
		if (subscription.queue?.length > 0) delivery.wake();
	}
	/**
	 * Holds this session's deliveries until `pending`, a send's wait on the socket or on acknowledgements,
	 * settles; the delivery that waited comes back unless it ended.
	 */
	park(delivery: Delivery, pending: Promise<boolean>) {
		this.parked = [delivery];
		const resume = (more?: boolean) => {
			const parked = this.parked;
			this.parked = null;
			// the others first: under an acknowledgement backlog the delivery that waited parks again after one
			// send, so woken first it would hold the session ahead of them every time
			for (let index = 1; index < parked.length; index++) {
				parked[index].queued = false;
				parked[index].wake();
			}
			delivery.queued = false;
			if (more !== false) delivery.wake();
		};
		pending.then(resume, (error) => {
			warn(error);
			resume();
		});
	}
	/**
	 * Sends a pulled subscription's queued messages until it runs dry, must wait, or has had its turn, in
	 * the subscription's async context; returns true when the drain should come back to it.
	 */
	sendQueued(delivery: Delivery): boolean | Promise<boolean> | typeof HELD {
		const subscription = delivery.subscription;
		for (let sent = 0; sent < SENDS_PER_TURN;) {
			const update = subscription.getNextMessage();
			if (update === undefined) return false;
			let result;
			try {
				result = this.sendUpdate(delivery, update);
				// only a pending serialization or socket back-pressure returns a promise
				if (typeof result?.then === 'function') {
					// counted when issued, so a turn's sends stay within the budget however many of them wait
					countDelivery(delivery.qos);
					return result[SERIALIZING] ? this.holdDelivery(delivery, result) : this.finishSend(delivery, result);
				}
			} catch (error) {
				result = this.sendFailed(delivery, error);
			}
			this.consumed(subscription);
			if (result === false) return this.stopDelivery(delivery);
			if (result !== SKIPPED) {
				sent++;
				const spent = countDelivery(delivery.qos);
				const backlog = this.acknowledgementBacklog();
				if (backlog) return backlog.then(() => true);
				// the budget is the thread's: the subscriptions sent from before this one can have spent most of it
				if (spent) return true;
			}
		}
		return true;
	}
	/** Waits out one delivery's serialization without the session, then wakes the delivery to send on. */
	holdDelivery(delivery: Delivery, pending: Promise<any>): typeof HELD {
		// still queued, so a message queued meanwhile does not put it on the ready list ahead of this one
		this.finishSend(delivery, pending).then(
			(more) => {
				delivery.queued = false;
				if (more !== false) delivery.wake();
			},
			(error) => {
				delivery.queued = false;
				this.subscriptionFailed(delivery.subscription, error);
			}
		);
		return HELD;
	}
	async finishSend(delivery: Delivery, pending: Promise<any>): Promise<boolean> {
		let result;
		try {
			result = await pending;
		} catch (error) {
			result = this.sendFailed(delivery, error);
		}
		this.consumed(delivery.subscription);
		if (result === false) return this.stopDelivery(delivery);
		// counted against the budget when it was issued
		if (result !== SKIPPED) {
			const backlog = this.acknowledgementBacklog();
			if (backlog) await backlog;
		}
		return true;
	}
	/** Ends a pulled delivery the way leaving a loop over the subscription does: by closing its queue. */
	stopDelivery(delivery: Delivery): false {
		delivery.subscription.close();
		return false;
	}
	pace(qos: number): Promise<void> | undefined {
		const backlog = this.acknowledgementBacklog();
		if (backlog) return backlog;
		if (countDelivery(qos)) return nextTurn();
	}
	acknowledgementBacklog(): Promise<void> | undefined {
		const pending = this.pendingDeliveries();
		// slow it down if we are getting too far ahead in acks
		if (pending > AWAITING_ACKS_HIGH_WATER_MARK) {
			return new Promise((resolve) => setTimeout(resolve, pending - AWAITING_ACKS_HIGH_WATER_MARK));
		}
	}
	/** Only running out of packet identifiers fails the subscription: any other send error skips that one message. */
	sendFailed(delivery: Delivery, error): false | typeof SKIPPED {
		if (error?.code === MESSAGE_IDS_EXHAUSTED) {
			this.subscriptionFailed(delivery.subscription, error);
			return false;
		}
		warn(error);
		return SKIPPED;
	}
	/**
	 * Sends one message from a subscription to the client: false ends the subscription, a promise means
	 * wait for it, and SKIPPED means nothing was sent.
	 */
	sendUpdate(delivery: Delivery, update) {
		if (update instanceof Error) {
			this.subscriptionFailed(delivery.subscription, update);
			return false;
		}
		if (!update || typeof update !== 'object') return SKIPPED;
		if (
			update.type &&
			update.type !== 'put' &&
			update.type !== 'delete' &&
			update.type !== 'message' &&
			update.type !== 'patch'
		)
			return SKIPPED;
		if (delivery.filter && !delivery.filter(update)) return SKIPPED;
		let messageId;
		let dup = false;
		if (delivery.needsAck) {
			// the topic goes alongside: the event may be shared with other sessions' subscriptions (sharesLiveEvents)
			const priorMessageId = this.priorDelivery(update, delivery.topic);
			if (priorMessageId === ALREADY_RECEIVED) {
				update.acknowledge?.();
				return SKIPPED;
			}
			messageId = this.needsAcknowledge(update, delivery.qos, priorMessageId, delivery.topic);
			dup = priorMessageId !== undefined;
		} else {
			// There is no ack to wait for. We can immediately notify any interested source
			// that we have sent the message
			update.acknowledge?.();
			messageId = getNextMessageId();
		}
		// an array id is compared by identity, which a producer reusing one array would defeat, so only a
		// primitive id is cached
		if (delivery.recordTopic === undefined || update.id !== delivery.topicId || typeof update.id === 'object') {
			delivery.topicId = update.id;
			let path = update.id;
			if (Array.isArray(path)) path = keyArrayToString(path);
			if (path == null) path = '';
			delivery.recordTopic = delivery.resourcePath + '/' + path;
		}
		// the version is forwarded so the delivery side can tell a store-sourced event (whose
		// value is a fresh object per version) from an app-yielded one that may be a reused
		// mutable envelope — only the former is safe to encode once and share
		let latencySample;
		if (--latencyCountdown === 0) {
			// alternating strides of 31 and 30 move the phase; their sum, 61, is prime, so small fan-outs are all sampled
			latencyCountdown = LATENCY_SAMPLE_STRIDE - (++latencyWraps & 1);
			latencySample = update;
		}
		return this.listener(delivery.recordTopic, update.value, messageId, delivery, update.version, dup, latencySample);
	}
	/** Iterates a subscription the session can not pull from, with a loop of its own. */
	async deliverMessages(delivery: Delivery) {
		const subscription = delivery.subscription;
		// a consumer blocked on socket back-pressure would not reach a final error for a long time
		const onClose = () => {
			if (!delivery.retired && subscription.closedWith instanceof Error)
				this.subscriptionFailed(subscription, subscription.closedWith);
		};
		subscription.on?.('close', onClose);
		delivery.onClose = onClose;
		let ended = false;
		try {
			(this.iterated ??= new Map()).set(subscription, delivery);
			const iterator = (delivery.iterator = subscription[Symbol.asyncIterator]());
			// not `for await`: leaving one returns the iterator, which a release may already have returned
			while (!delivery.retired) {
				let update;
				try {
					const step = await iterator.next();
					if ((typeof step !== 'object' && typeof step !== 'function') || step === null)
						throw new TypeError('An MQTT subscription iterator returned a result that is not an object');
					if (step.done) {
						ended = true;
						break;
					}
					if (delivery.retired) break;
					update = step.value;
				} catch (error) {
					ended = true;
					throw error;
				}
				try {
					let result = this.sendUpdate(delivery, update);
					if (typeof result?.then === 'function') result = await result;
					if (result === false || delivery.retired) break;
					if (result !== SKIPPED) {
						const pause = this.pace(delivery.qos);
						if (pause) await pause;
					}
				} catch (error) {
					if (delivery.retired || this.sendFailed(delivery, error) === false) break;
				} finally {
					this.consumed(subscription);
				}
			}
		} catch (error) {
			if (delivery.retired) trace('A released MQTT subscription ended with an error', error);
			else this.subscriptionFailed(subscription, error);
		} finally {
			settleRelease(subscription, stopListening, delivery);
			if (ended || !delivery.iterator) delivery.iterator = null;
			else settleRelease(subscription, returnIterator, delivery);
		}
	}
	/**
	 * Best effort for a well-behaved stream, and isolated: a stream whose own methods misbehave can at worst leak itself,
	 * never keep the session from releasing the rest or from ending. Never awaited, since a generator's return() waits
	 * for the read it is suspended at.
	 */
	releaseSubscription(subscription) {
		const iterated = this.iterated?.get(subscription);
		if (iterated) {
			iterated.retired = true;
			this.iterated.delete(subscription);
			settleRelease(subscription, stopListening, iterated);
		}
		settleRelease(subscription, releaseStream, iterated);
		settleRelease(subscription, closePulled, this);
	}
	resume() {
		// nothing to do in a clean session
	}
	newMessageId() {
		for (let attempt = 0; attempt < MAX_MESSAGE_ID; attempt++) {
			const messageId = getNextMessageId();
			if (!this.messageIdInUse(messageId)) return messageId;
		}
		const error: any = new Error(`Every MQTT packet identifier is in flight for session ${this.sessionId}`);
		error.code = MESSAGE_IDS_EXHAUSTED;
		throw error;
	}
	messageIdInUse(messageId: number): boolean {
		return this.awaitingAcks?.has(messageId) || this.awaitingCompletion?.has(messageId);
	}
	pendingDeliveries(): number {
		return (this.awaitingAcks?.size ?? 0) + (this.awaitingCompletion?.size ?? 0);
	}
	addBacklogTo(totals: BacklogTotals) {
		totals.subscriptions += this.subscriptions.length;
		const unacknowledged = this.pendingDeliveries();
		totals.unacknowledged += unacknowledged;
		if (unacknowledged > totals.maxUnacknowledged) totals.maxUnacknowledged = unacknowledged;
		let queued = 0;
		for (const subscription of this.subscriptions) {
			const length = subscription.queue?.length;
			if (length > 0) queued += length;
		}
		totals.queued += queued;
		if (queued > totals.maxQueued) totals.maxQueued = queued;
	}
	priorDelivery(_update, _topic?: string): number | undefined {
		return undefined;
	}
	needsAcknowledge(update, qos: number, messageId = this.newMessageId(), _topic?: string) {
		if (update.acknowledge || qos === 2) {
			if (!this.awaitingAcks) this.awaitingAcks = new Map();
			this.awaitingAcks.set(messageId, { qos, acknowledge: update.acknowledge });
		}
		return messageId;
	}
	acknowledge(messageId) {
		const acknowledgement = this.awaitingAcks?.get(messageId);
		if (acknowledgement) {
			this.awaitingAcks.delete(messageId);
			acknowledgement.acknowledge?.();
		}
	}
	/**
	 * Until its PUBREL, a QoS 2 PUBLISH with a packet id already received is a retransmission: it gets
	 * the first one's PUBREC, once that is saved, and is not published again.
	 */
	receiveExactlyOnce(messageId: number, publish: () => Promise<any>) {
		const exchanges = (this.awaitingRelease ??= new Map());
		const known = exchanges.get(messageId);
		if (known?.unsaved) {
			known.unsaved = false;
			known.reply = this.saveExchange(known);
		}
		if (known) return known.reply;
		if (exchanges.size >= RECEIVE_MAXIMUM) {
			const error: any = new Error(`MQTT client ${this.sessionId} exceeded its Receive Maximum of ${RECEIVE_MAXIMUM}`);
			error.mqttReasonCode = 0x93;
			return Promise.reject(error);
		}
		const exchange: InboundExchange = { reply: undefined };
		exchange.reply = publish().then(
			async (acknowledgement) => {
				if (acknowledgement.reasonCode >= 0x80) {
					// a failed PUBLISH ends its exchange at the PUBREC, so a retry publishes
					if (exchanges.get(messageId) === exchange) exchanges.delete(messageId);
					return acknowledgement;
				}
				exchange.published = true;
				exchange.acknowledgement = acknowledgement;
				return this.saveExchange(exchange);
			},
			(error) => {
				if (exchanges.get(messageId) === exchange) exchanges.delete(messageId);
				throw error;
			}
		);
		exchanges.set(messageId, exchange);
		return exchange.reply;
	}
	async saveExchange(exchange: InboundExchange) {
		try {
			await this.saveExchanges();
		} catch (error) {
			exchange.unsaved = true;
			throw error;
		}
		return exchange.acknowledgement;
	}
	/** The client may reuse the id once it has the PUBCOMP, so the removal is saved first. */
	release(messageId: number): Promise<boolean> | boolean {
		const exchange = this.awaitingRelease?.get(messageId);
		if (!exchange) return false;
		exchange.release ??= (async () => {
			try {
				await exchange.reply;
				await this.saveExchanges();
			} catch (error) {
				// kept in the next save, and a retransmitted PUBREL tries again
				exchange.release = undefined;
				throw error;
			}
			if (this.awaitingRelease.get(messageId) === exchange) this.awaitingRelease.delete(messageId);
			return true;
		})();
		return exchange.release;
	}
	received(messageId: number, failed: boolean): Promise<boolean> | boolean {
		const owed = this.awaitingCompletion?.get(messageId);
		if (owed !== undefined) return owed;
		if (this.awaitingAcks?.get(messageId)?.qos !== 2) return false;
		this.acknowledge(messageId);
		if (!failed) (this.awaitingCompletion ??= new Map()).set(messageId, true);
		return true;
	}
	completed(messageId: number) {
		this.awaitingCompletion?.delete(messageId);
	}
	saveExchanges(): Promise<void> | void {}
	async removeSubscription(topic) {
		// might be faster to somehow modify existing subscription and re-get the retained record, but this should work for now
		const existingSubscription = this.subscriptions.find((subscription) => subscription.topic === topic);
		if (existingSubscription) {
			this.subscriptions.splice(this.subscriptions.indexOf(existingSubscription), 1);
			this.releaseSubscription(existingSubscription);
			return true;
		}
	}
	/** One connection's publishes to a topic commit, and so are delivered, in the order received [MQTT-4.6.0-5]. */
	async publish(message, data) {
		const topic = message.topic;
		const context = this.createContext();
		const previous = this.publishing?.get(topic);
		const published = previous
			? this.publishQueued(previous, message, data, context)
			: publishMessage(message, data, context);
		(this.publishing ??= new Map()).set(topic, published);
		try {
			return await published;
		} finally {
			if (this.publishing.get(topic) === published) this.publishing.delete(topic);
		}
	}
	publishQueued(previous: Promise<any>, message, data, context): Promise<any> {
		const publishNext = () => publishMessage(message, data, context);
		return previous.then(publishNext, publishNext);
	}
	createContext(): any {
		const context: any = {
			session: this,
			socket: this.socket,
			user: this.user,
			authorize: true, // authorize each action
		};
		if (this.request) {
			context.request = this.request;
			context.url = this.request.url;
			context.headers = this.request.headers;
		}
		return context;
	}
	/** `latencySample`, on one delivery in LATENCY_SAMPLE_STRIDE, is the event to pass to sampleDeliveryLatency once written. */
	setListener(listener: (topic, message, messageId, subscription, version?, dup?: boolean, latencySample?) => any) {
		this.listener = listener;
	}
	stopKeepalive() {
		if (this.keepaliveTimer) {
			clearTimeout(this.keepaliveTimer);
			// a packet after this starts a timer of its own, rather than reviving this one
			this.keepaliveTimer = undefined;
		}
	}
	disconnect(clientTerminated, drainOwnsWill = false) {
		// a SUBSCRIBE whose resource resolves after this is released rather than started
		this.terminated = true;
		this.stopKeepalive();
		const willId = this.willId;
		if (willId && !drainOwnsWill) {
			this.willId = undefined;
			this.settleWill(willId, !clientTerminated).catch((error) => {
				warn(`Error publishing MQTT will for ${this.sessionId}`, error);
			});
		}

		const subscriptions = this.subscriptions;
		this.subscriptions = [];
		for (const subscription of subscriptions) this.releaseSubscription(subscription);
	}
	/** The will row is session bookkeeping on contexts of its own; only the publish runs as the session (server/DESIGN.md). */
	async settleWill(willId: [string, string], publish: boolean) {
		try {
			if (publish) await this.publishWill(willId);
		} finally {
			await getLastWill().delete(willId, {});
		}
	}
	async publishWill(willId: [string, string], confirmations?: number, signal?: AbortSignal) {
		const will = await getLastWill().get(willId, {});
		if (signal?.aborted) return false;
		// an identity-provider will acts as its principal rebuilt now, and is dropped when it can no longer be built
		const providerUser = will?.user?._identityProvider ? principalFromStored(will.user) : undefined;
		if (will?.user?._identityProvider && !providerUser) return true;
		if (will && !isWillFromExpiredScopedToken(will) && !isPastBearerExpiry(will.user)) {
			const contextFor = (replicatedConfirmation?: number) => {
				const context = this.createContext();
				if (signal) context.signal = signal;
				if (replicatedConfirmation !== undefined) context.replicatedConfirmation = replicatedConfirmation;
				// A scoped will authorizes under its own embedded role, never the disconnecting
				// session's user (which may be a later same-clientId reconnect).
				if (will.user?._scopedToken) context.user = will.user;
				else if (providerUser) context.user = providerUser;
				else if (isLocalPrincipal(will.user)) context.user = localPrincipal();
				return context;
			};
			if (confirmations === undefined) await publishMessage(will, will.data, contextFor());
			else await publishShutdownWill(will, contextFor, confirmations, signal);
		}
		return true;
	}
	deleteShutdownWill(willId: [string, string]) {
		return getLastWill().delete(willId, {});
	}
	receivedPacket() {
		if (this.keepalive) {
			if (this.keepaliveTimer && this.keepaliveTimerFor === this.keepalive) this.keepaliveTimer.refresh();
			else {
				clearTimeout(this.keepaliveTimer);
				this.keepaliveTimerFor = this.keepalive;
				this.keepaliveTimer = setTimeout(() => {
					markClose(this.socket, MQTT_REASON.KEEPALIVE_TIMEOUT);
					if (this.socket?.destroy) this.socket.destroy(new Error('Keepalive timeout'));
					else this.socket?.terminate();
				}, this.keepalive * 1500);
			}
		}
	}
}
/** The stream's own release, in the order MCP releases a custom one (harper#3257). */
function releaseStream(subscription: any, delivery: Delivery | undefined) {
	if (typeof subscription.end === 'function') return subscription.end();
	if (delivery) {
		const iterator = delivery.iterator;
		if (iterator) {
			if (typeof iterator.return === 'function') return returnIterator(subscription, delivery);
		} else if (iterator === undefined || delivery.returned) return;
	} else if (typeof subscription.return === 'function') return subscription.return();
	if (typeof subscription.close === 'function') return subscription.close();
}

function returnIterator(_subscription: any, delivery: Delivery) {
	const iterator = delivery.iterator;
	delivery.iterator = null;
	if (typeof iterator?.return !== 'function') return;
	delivery.returned = true;
	return iterator.return();
}

function stopListening(subscription: any, delivery: Delivery) {
	const onClose = delivery.onClose;
	if (!onClose) return;
	delivery.onClose = undefined;
	subscription.removeListener?.('close', onClose);
}

/** A pulled delivery stops only when its queue closes, whatever the stream's own release did. */
function closePulled(subscription: any, session: SubscriptionsSession) {
	const consumer = subscription.consumer;
	if (consumer instanceof Delivery && consumer.session === session && !subscription.closed) return subscription.close();
}

function settleRelease(subscription: any, release: (subscription: any, argument?: any) => any, argument?: any) {
	try {
		const releasing = release(subscription, argument);
		if (typeof releasing?.then === 'function') releasing.then(undefined, (error) => releaseFailed(subscription, error));
	} catch (error) {
		releaseFailed(subscription, error);
	}
}

function releaseFailed(subscription: any, error: unknown) {
	try {
		// a topic's query string, and so an application's error text, can carry a client's lookup values
		const topic = String(subscription.topic ?? 'a topic').split('?')[0];
		const kind = String(error instanceof Error ? error.name : typeof error);
		warn(`Failed to release the MQTT subscription to ${topic}: ${kind}`);
		trace('MQTT subscription release failure', error);
	} catch {
		warn('Failed to release an MQTT subscription');
	}
}

async function publishStoredWill(message: any, data: any, context: any) {
	try {
		await publishMessage(message, data, context);
	} catch (error) {
		if (![401, 403, 404].includes(error?.statusCode)) throw error;
		warn('Dropping MQTT will rejected by its target', error.statusCode);
	}
}

async function publishShutdownWill(
	will: any,
	contextFor: (confirmations: number) => any,
	confirmations: number,
	signal?: AbortSignal
) {
	for (let count = confirmations; ; count--) {
		try {
			return await publishStoredWill(will, will.data, contextFor(count));
		} catch (error) {
			// Only the peers' acknowledgement failed: the will is already published here.
			if (error?.replicationUnconfirmed) return warn('MQTT will published without replication confirmation');
			// Replication refuses, before committing, a count above the peers that hold this topic's records.
			if (count === 0 || error?.statusCode !== 400 || signal?.aborted) throw error;
		}
	}
}

async function publishMessage(message: any, data: any, context: any) {
	const { topic, retain } = message;
	message = { ...message, data, async: true };
	context.authorize = true;
	const entry = resources.getMatch(topic, 'mqtt');
	if (!entry) {
		// Typed like addSubscription's identical miss, so a protocol layer can map it to a specific
		// code rather than a generic failure.
		const notFoundError: any = new Error(
			`Can not publish to topic ${topic} as it does not exist, no resource has been defined to handle this topic`
		);
		notFoundError.statusCode = 404;
		throw notFoundError;
	}
	message.url = entry.relativeURL;
	const target = new RequestTarget(entry.relativeURL);
	if (entry.params) Object.assign(target, entry.params); // bind parameterised path segments (e.g. :id, *rest)
	target.checkPermission = context.user?.role?.permission ?? {};

	const resource = entry.Resource;

	return transaction(context, () => {
		return retain
			? data === undefined
				? resource.delete(target, context)
				: resource.put(target, message.data, context)
			: resource.publish(target, message.data, context);
	});
}
/**
 * A delivery is identified by its log key, its ordinal among the deliveries sharing that key (a
 * transaction's events share one, and a record can recur in it), and its record id as a check.
 */
type DeliveryIdentity = [key: number, ordinal: number, id: unknown];
/** A QoS 0 entry has no position: QoS 0 promises no delivery while the client is away, so it resumes live. */
type DurableEntry = {
	qos: number;
	topic: string;
	startTime?: number;
	databaseGeneration?: string;
	/** Deliveries above `startTime` that the client has taken (PUBACK, or PUBREC at QoS 2), which a replay skips. */
	received?: DeliveryIdentity[];
	/** `[key, count]`: the first `count` deliveries sharing `key`, taken in order, kept as one entry. */
	receivedRuns?: [number, number][];
	/** Every delivery with a key above `startTime` and at or below this was taken. */
	receivedThrough?: number;
	/**
	 * QoS 2 deliveries sent and not yet PUBREC'd, with their packet ids, which a replay sends again as DUPs; with a
	 * checkpoint, each names its origin so a resume on another node can hold that origin's boundary.
	 */
	inFlight?: [...DeliveryIdentity, number, string?][];
	/** The database generation whose log keys the receipts and in-flight deliveries name. */
	receiptsGeneration?: string;
	/**
	 * The per-origin checkpoint: what a resume from another database generation (another node's, or a restored
	 * copy's) replays from, since the scalar names keys only within its own. It stops advancing while floors are
	 * unavailable, and a resume it can no longer satisfy resets the session (410).
	 */
	checkpoint?: SubscriptionCheckpoint;
	/**
	 * In memory only: the other generation a restored scalar is bound to, so it names nothing here. It is saved back
	 * as `databaseGeneration` until this node certifies a position of its own, so a reconnect still knows it is foreign.
	 */
	foreignGeneration?: string;
	/**
	 * While the topic holds a delivery not yet taken: just below the lowest key among them, so every delivery sent
	 * with a key at or below this was taken. A late entry of another origin can sit below the scalar, which never
	 * moves back for it.
	 */
	takenThrough?: number;
	/**
	 * The topic's position in each origin's transaction log (see `SavedCursors`): the logs it differs in from its
	 * database's shared vector, or its whole vector with the node and generation that saved it.
	 */
	cursors?: SavedCursor[] | SavedCursors;
};
/**
 * Positions in each origin's transaction log (`LogPosition`, stored by `savePosition`): `readThrough` is just before
 * the topic's earliest delivery never sent, and `cursor` just before its earliest not yet taken. A resume in `generation`
 * (the database generation that saved them) reads each log from its cursor in arrival order, so an entry that
 * arrived late, with a key below `startTime`, is delivered. Keyed by origin node name: the record replicates,
 * and this node's own log has another name on every other node.
 */
type SavedCursors = PositionSource & { logs: SavedCursor[] };
/** `readThrough` is left out when it is the cursor, and both when the cursor is not known: that log is read by key. */
type SavedCursor = [origin: string, cursor?: SavedPosition, readThrough?: SavedPosition];
/** A record's `cursors`, by database name: the read-through its live topics share. */
type SharedCursors = {
	[database: string]: PositionSource & { logs: [origin: string, readThrough?: SavedPosition][] };
};
function saveCursor(origin: string, { cursor, readThrough }: LogCursor): SavedCursor {
	if (!cursor) return [origin];
	if (!readThrough || comparePositions(readThrough, cursor) === 0) return [origin, savePosition(cursor)];
	return [origin, savePosition(cursor), savePosition(readThrough)];
}
/** One log of a saved vector, or undefined when it is not what `saveCursor` writes. */
function loadCursor(saved: unknown): [origin: string, cursor: LogCursor] | undefined {
	if (!Array.isArray(saved) || typeof saved[0] !== 'string' || saved.length > 3) return;
	const cursor = saved.length > 1 ? loadPosition(saved[1]) : undefined;
	const readThrough = saved.length > 2 ? loadPosition(saved[2]) : cursor;
	if ((saved.length > 1 && !cursor) || (saved.length > 2 && !readThrough)) return;
	return [saved[0], { cursor, readThrough }];
}
function samePosition(a: LogPosition | undefined, b: LogPosition | undefined): boolean {
	return a === b || (a !== undefined && b !== undefined && comparePositions(a, b) === 0);
}
const MAX_CURSOR_LOGS = 1024;
function isLogKey(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
/** A saved topic vector by origin name, or undefined when any part of it is not what a save writes. */
function loadCursors(
	saved: unknown,
	shared: SharedCursors[string] | undefined
): { source: PositionSource; logs: Map<string, LogCursor> } | undefined {
	const logs = new Map<string, LogCursor>();
	let from: any;
	let own: unknown;
	if (Array.isArray(saved)) {
		if (!shared || !Array.isArray(shared.logs) || shared.logs.length > MAX_CURSOR_LOGS) return;
		from = shared;
		for (const log of shared.logs) {
			const loaded = Array.isArray(log) && log.length < 3 ? loadCursor(log) : undefined;
			if (!loaded) return;
			logs.set(loaded[0], loaded[1]);
		}
		own = saved;
	} else if (saved && typeof saved === 'object') {
		from = saved;
		own = from.logs;
	}
	const { node, generation } = from ?? {};
	if (typeof generation !== 'string' || typeof node !== 'string') return;
	if (!Array.isArray(own) || own.length > MAX_CURSOR_LOGS) return;
	for (const log of own) {
		const loaded = loadCursor(log);
		if (!loaded) return;
		logs.set(loaded[0], loaded[1]);
	}
	if (logs.size === 0 || logs.size > MAX_CURSOR_LOGS) return;
	return { source: { node, generation }, logs };
}
function sameCursors(a: Map<string, LogCursor> | undefined, b: Map<string, LogCursor>): boolean {
	if (a?.size !== b.size) return false;
	for (const [origin, position] of b) {
		const other = a.get(origin);
		if (
			!other ||
			!samePosition(other.cursor, position.cursor) ||
			!samePosition(other.readThrough, position.readThrough)
		)
			return false;
	}
	return true;
}
function deliveryId(id: unknown) {
	if (Array.isArray(id)) return keyArrayToString(id);
	if (id instanceof Uint8Array) return Buffer.from(id).toString('base64');
	return id ?? null;
}
const slotOf = (key: number, ordinal: number) => key + '/' + ordinal;
type TopicState = {
	entry: DurableEntry;
	subscription?: any;
	/** False while a resumed replay awaits its verdict; nothing is checkpointed past the resumed position until then. */
	verified: boolean;
	deliveredKey?: number;
	keyBefore?: number;
	highestKey?: number;
	/** Each event has its own log key, as on LMDB; a RocksDB transaction's events share one. */
	keysPerEntry?: boolean;
	/**
	 * In delivery order: `needsAcknowledge` is its only writer and runs as each message is sent. NOTHING_UNACKED
	 * while it is empty.
	 */
	unacked: Map<
		number,
		{
			key: number;
			ordinal: number;
			id: unknown;
			previousKey?: number;
			late?: boolean;
			origin?: number;
			/**
			 * Its transaction log, and that log's position just before its transaction: what the log's cursor holds at.
			 * With a log and no position, it came from a log read by key.
			 */
			log?: string;
			before?: LogPosition;
		}
	>;
	received?: Map<string, DeliveryIdentity>;
	receivedRuns?: Map<number, number>;
	receivedThrough?: number;
	resend?: Map<string, [...DeliveryIdentity, number, string?]>;
	ordinalKey?: number;
	ordinal: number;
	/** Unacked deliveries that arrived below a key delivered before them. */
	lateUnacked: number;
	consumed: number;
	currentCheckpoint?: SubscriptionCheckpoint;
	checkpointComputedAt?: number;
	/** At or below this a receipt may be missing (pruned, never kept, or before the topic's start). */
	prunedThrough?: number;
	/** By origin node name: the topic's position in each transaction log, and the database generation they are of. */
	cursors?: Map<string, LogCursor>;
	cursorSource?: PositionSource;
	/** The positions were read from this connection's subscription; otherwise they are the ones the record held. */
	cursorsLive?: boolean;
};
/**
 * The empty Map or Set every idle topic or session shares, so it keeps none of its own. A write to one would reach every
 * holder, so it throws: each writer takes a collection of its own first.
 */
class SharedEmptyMap<K, V> extends Map<K, V> {
	set(): this {
		throw new ServerError('A durable session wrote to the empty Map its idle topics share');
	}
}
class SharedEmptySet<T> extends Set<T> {
	add(): this {
		throw new ServerError('A durable session wrote to the empty Set its idle sessions share');
	}
}
/** The `unacked` of every topic with nothing unacknowledged, so an idle topic keeps no Map of its own. */
const NOTHING_UNACKED: TopicState['unacked'] = new SharedEmptyMap();
/** The `reservedIds` of every session that has reserved none, so most keep no Set of their own. */
const NO_RESERVED_IDS: Set<number> = new SharedEmptySet<number>();

/** Only pruned history resets a session: a position from another generation resumes unchecked instead. */
const RESETTING_REFUSALS = new Set(['RESUME_HISTORY_UNAVAILABLE']);

function logKeysPerEntry(topic: string): boolean {
	const auditStore = resources.getMatch(topic.split('?')[0], 'mqtt')?.Resource?.auditStore;
	return Boolean(auditStore) && !auditStore.reusableIterable;
}

let checkpointIntervalOverride: number | undefined;
export function setCheckpointIntervalForTests(milliseconds: number | undefined): number | undefined {
	const previous = checkpointIntervalOverride;
	checkpointIntervalOverride = milliseconds;
	return previous;
}
function checkpointInterval(): number {
	return checkpointIntervalOverride ?? Math.min(auditRetention / 10, 3_600_000);
}

/**
 * Durable sessions with positions to checkpoint: one interval on the thread checkpoints them all, in batches
 * across turns, rather than one timer per session.
 */
const checkpointing = new Set<DurableSubscriptionsSession>();
let checkpointSweep: NodeJS.Timeout | undefined;
let sweepInterval: number | undefined;
const CHECKPOINT_SWEEP_BATCH = 500;
function sweepCheckpoints() {
	const sessions = [...checkpointing];
	let index = 0;
	const next = () => {
		for (const end = Math.min(index + CHECKPOINT_SWEEP_BATCH, sessions.length); index < end; index++) {
			const session = sessions[index];
			if (!checkpointing.has(session)) continue;
			try {
				session.checkpoint();
			} catch (error) {
				warn(error);
			}
		}
		if (index < sessions.length) setImmediate(next);
	};
	next();
}

/** Sessions whose acknowledgements call for a checkpoint this turn; one immediate runs them all. */
let dueCheckpoints: DurableSubscriptionsSession[] = [];
function runDueCheckpoints() {
	const sessions = dueCheckpoints;
	dueCheckpoints = [];
	try {
		for (const session of sessions) {
			const settle = session.checkpointSettle;
			session.checkpointScheduled = session.checkpointSettle = undefined;
			try {
				session.checkpoint();
			} catch (error) {
				warn(error);
			}
			settle(session.writes);
		}
	} finally {
		// the saves these checkpoints started commit now, with any others waiting, unless a commit is in flight
		commitIdleSaveGroup();
	}
}

type GroupedSave = { session: DurableSubscriptionsSession; resolve: () => void; reject: (error: unknown) => void };
/**
 * A group's saves all wait for its commit, which takes longer the more records it writes, so the cap bounds how
 * long the saves that joined it first wait.
 */
const MAX_GROUPED_SAVES = 32;
let saveGroup: GroupedSave[] | undefined;
let savesCommitting = 0;
/**
 * A save with no commit ahead of it commits once the code that started it has run, so it waits for no event
 * turn; saves started while a commit is in flight wait for it and then share the next one, so a load heavy
 * enough to keep commits in flight is saved in groups as large as that load. A full group commits at once.
 */
function joinSaveGroup(save: GroupedSave) {
	if (!saveGroup) {
		saveGroup = [];
		// outside the context of the save that opened it, which is any session's
		if (savesCommitting === 0) contextStorage.exit(() => queueMicrotask(commitIdleSaveGroup));
	}
	if (saveGroup.push(save) >= MAX_GROUPED_SAVES) commitOpenSaveGroup();
}
function commitIdleSaveGroup() {
	// a commit started since (a full group's) takes this group along when it finishes
	if (savesCommitting === 0) commitOpenSaveGroup();
}
function commitOpenSaveGroup() {
	const group = saveGroup;
	saveGroup = undefined;
	if (!group) return;
	savesCommitting++;
	contextStorage.exit(() =>
		commitSaveGroup(group).then(saveGroupCommitted, (error) => {
			// still counted out, or every later save would wait on this one
			warn(error);
			saveGroupCommitted();
		})
	);
}
function saveGroupCommitted() {
	// the saves started while this one committed go next
	if (--savesCommitting === 0 && saveGroup) commitOpenSaveGroup();
}

/**
 * Commits a group of saves in one transaction. If the shared commit fails, each session saves alone, so one
 * failure cannot fail the others. Settles, never rejecting, once every save in the group has.
 */
function commitSaveGroup(group: GroupedSave[]): Promise<unknown> {
	if (group.length === 1) {
		const [{ session, resolve, reject }] = group;
		return session.saveAlone().then(resolve, reject);
	}
	const context: any = { source: true };
	const wrote = new Array<number>(group.length);
	const stage = async () => {
		// every write settles before the transaction ends, or one still reading could put alone after the fallback
		const outcomes = await Promise.allSettled(group.map(({ session }) => session.write(context)));
		for (let index = 0; index < outcomes.length; index++) {
			const outcome = outcomes[index];
			if (outcome.status === 'rejected') throw outcome.reason;
			wrote[index] = outcome.value;
		}
	};
	return new Promise((resolve) => resolve(transaction(context, stage))).then(
		() =>
			group.forEach(({ session, resolve }, index) => {
				if (wrote[index]) session.saved(wrote[index]);
				resolve();
			}),
		() => Promise.all(group.map(({ session, resolve, reject }) => session.saveAlone().then(resolve, reject)))
	);
}

/**
 * Whether every entry can still resume from what it resumes from, checked from metadata before CONNACK. A
 * collection entry bound to the current generation is checked against the floor, and a record's own history walk
 * decides after CONNACK; a checkpoint names origin keys, so one an entry resumes from is checked here whichever
 * node issued it, record topics too. A resource that is not a table is left to its own subscribe.
 */
function sessionRecordResumable(record: any): boolean {
	for (const entry of record.subscriptions || []) {
		const match = resources.getMatch(entry.topic.split('?')[0], 'mqtt');
		if (resumesFromCheckpoint(entry)) {
			if (checkpointAdmission(match?.Resource, entry.checkpoint) === 'refused') return false;
			continue;
		}
		if (!/[+#]/.test(match?.relativeURL ?? '')) continue;
		if (!boundToCurrentGeneration(entry)) continue;
		if (!isResumablePosition(match.Resource.auditStore, entry.databaseGeneration, entry.startTime)) return false;
	}
	return true;
}

/**
 * Only a 410 refuses before CONNACK; a malformed or re-scoped checkpoint falls back to the scalar after it. A
 * topic's other scope parts (target, collection, filter key) follow from the topic itself.
 */
function checkpointAdmission(Resource: any, checkpoint: unknown): 'admitted' | 'fallback' | 'refused' {
	if (!Resource?.auditStore?.reusableIterable || !Resource.dbisDB) return 'fallback';
	try {
		const token = validateCheckpoint(checkpoint);
		// a token for another table, or a recreated one, is a 409 and a scalar fallback after CONNACK, not a reset
		const [database, table, tableGeneration] = JSON.parse(token.scope);
		if (
			database !== Resource.databaseName ||
			table !== Resource.name ||
			tableGeneration !== (Resource.storageGeneration ?? null)
		) {
			return 'fallback';
		}
		admitCheckpoint(Resource.auditStore, Resource.dbisDB, token);
		return 'admitted';
	} catch (error) {
		return error?.statusCode === 410 ? 'refused' : 'fallback';
	}
}

/** The lowest key the checkpoint certifies everything below: the common boundary, or the lowest exception. */
function checkpointFloor(checkpoint: SubscriptionCheckpoint): number {
	let floor = checkpoint.time - checkpoint.overlap;
	const exceptions = checkpoint.exceptions;
	for (const name in exceptions) if (exceptions[name] < floor) floor = exceptions[name];
	return floor;
}

function auditStoreOf(topic: string): any {
	return resources.getMatch(topic.split('?')[0], 'mqtt')?.Resource?.auditStore;
}

function databaseOf(topic: string): string | undefined {
	return resources.getMatch(topic.split('?')[0], 'mqtt')?.Resource?.databaseName;
}

function originNameOf(auditStore: any, origin: number | undefined): string | undefined {
	if (origin === undefined) return;
	if (origin === getThisNodeId(auditStore)) return getThisNodeName();
	if (!auditStore) return;
	return getNodeNameForId(auditStore, origin, true);
}

/**
 * Only a position from the database's current generation can be checked. One from another node's
 * generation (the record replicates), or from before a restore or copy, resumes unchecked instead.
 */
function currentGeneration(topic: string): string | undefined {
	const auditStore = resources.getMatch(topic.split('?')[0], 'mqtt')?.Resource?.auditStore;
	return auditStore ? getDatabaseGeneration(auditStore)?.id : undefined;
}

function boundToCurrentGeneration(entry: DurableEntry): boolean {
	if (entry.databaseGeneration === undefined) return false;
	const auditStore = resources.getMatch(entry.topic.split('?')[0], 'mqtt')?.Resource?.auditStore;
	return Boolean(auditStore) && getDatabaseGeneration(auditStore)?.id === entry.databaseGeneration;
}

/**
 * A scalar saved in this generation covers what the session reached, and the checkpoint trails it by the floor
 * cadence; only a scalar bound to another generation, which names nothing here, defers to the checkpoint.
 */
function resumesFromCheckpoint(entry: DurableEntry): boolean {
	if (entry.checkpoint === undefined || boundToCurrentGeneration(entry)) return false;
	return (entry.foreignGeneration ?? entry.databaseGeneration) !== undefined;
}

/**
 * Resumes from the topic's scalar and, when its log positions were saved in this database generation, from them:
 * each log is then read after its cursor in arrival order, and the start is the key every earlier delivery at or
 * below which was taken. From here on the subscription keeps log positions either way.
 */
function fromScalar(request: any, state: TopicState): any {
	const entry = state.entry;
	request.startTime = entry.startTime;
	request[LOG_CURSORS] = true;
	const bound = boundToCurrentGeneration(entry);
	if (bound) request.databaseGeneration = entry.databaseGeneration;
	// a start no pass has certified yet came from this node's clock, and the positions bind it to their generation;
	// one of another generation resumes unchecked, by key
	if (!bound && (entry.databaseGeneration ?? entry.foreignGeneration) !== undefined) return request;
	// positions are places in the logs of the node that saved them, in its generation: any others name nothing here
	const thisNode = getThisNodeName();
	const source = state.cursorSource;
	if (!state.cursors || source?.node !== thisNode || source.generation !== currentGeneration(entry.topic))
		return request;
	// nothing certified this start, so it is never refused: below the resume floor it resumes by key alone, as before
	const auditStore = resources.getMatch(entry.topic.split('?')[0], 'mqtt')?.Resource?.auditStore;
	if (!bound && !isResumablePosition(auditStore, source.generation, entry.startTime)) return request;
	request.databaseGeneration = source.generation;
	const logs = new Map<string, LogCursor>();
	for (const [origin, position] of state.cursors) logs.set(origin === thisNode ? 'local' : origin, position);
	request[LOG_CURSORS] = {
		takenThrough: entry.takenThrough ?? entry.startTime,
		logs,
		savedBy: source,
	} satisfies ResumeCursors;
	return request;
}

export class DurableSubscriptionsSession extends SubscriptionsSession {
	committed: Promise<void> | void;
	/** Only a session that found no record may create one; any other updates only a record it owns. */
	mayCreate: boolean;
	discarded = false;
	/** An ended session saves nothing after its final save, so it cannot overwrite a newer connection's record. */
	sealed = false;
	topics = new Map<string, TopicState>();
	/** Settles once the latest save or deletion has, and never rejects. */
	writes: Promise<void> = SETTLED;
	saving: Promise<void> | undefined;
	dirty = false;
	checkpointScheduled: Promise<void> | undefined;
	declare checkpointSettle: ((writes: Promise<void>) => void) | undefined;
	/** Packets are handled concurrently, so SUBSCRIBE, UNSUBSCRIBE and resume change `topics` one at a time. */
	changes: Promise<unknown> = SETTLED;
	/** NO_RESERVED_IDS until the session first reserves one (`reserveId`). */
	reservedIds = NO_RESERVED_IDS;
	receivedCount = 0;
	inFlightChanged = false;
	/** Bumped per `advancePositions`, so each topic computes its checkpoint once per pass. */
	advanceCount = 0;
	qos1ReceiptsUnsaved = false;
	receiptsReclaimedAt?: number;
	/** Set while the final save waits for inbound publishes; `sealed` follows once it is taken. */
	sealing = false;
	fencedTopics: Set<string> | undefined;
	/** Packet ids of inbound QoS 2 publishes still waiting behind another publish to their topic. */
	unstarted: Set<number> | undefined;
	savesStarted = 0;
	saveWaiters: { needed: number; resolve: () => void; reject: (error: Error) => void }[] = [];
	constructor(sessionId, user, record?) {
		super(sessionId, user);
		this.mayCreate = !record;
		for (const messageId of record?.awaitingRelease || []) {
			(this.awaitingRelease ??= new Map()).set(messageId, {
				reply: Promise.resolve({ cmd: 'pubrec', messageId, reasonCode: 0 }),
				published: true,
			});
		}
		for (const messageId of record?.awaitingCompletion || []) {
			(this.awaitingCompletion ??= new Map()).set(messageId, true);
		}
		const sharedCursors: SharedCursors | undefined =
			record?.cursors && typeof record.cursors === 'object' ? record.cursors : undefined;
		for (const entry of record?.subscriptions || []) {
			const { qos, topic, startTime, databaseGeneration, checkpoint } = entry;
			const state = newTopicState(
				qos > 0
					? {
							qos,
							topic,
							startTime,
							databaseGeneration: boundToCurrentGeneration(entry) ? databaseGeneration : undefined,
							checkpoint,
							foreignGeneration: boundToCurrentGeneration(entry) ? undefined : databaseGeneration,
						}
					: { qos, topic }
			);
			if (qos > 0 && entry.cursors !== undefined) {
				const cursors = loadCursors(entry.cursors, sharedCursors?.[databaseOf(topic)!]);
				if (cursors) {
					state.cursors = cursors.logs;
					state.cursorSource = cursors.source;
					if (isLogKey(entry.takenThrough)) state.entry.takenThrough = entry.takenThrough;
				}
			}
			// keys from another node's log, or from before a restore or copy, name nothing here; receipts kept with
			// a checkpoint name origin keys, which are the same on every node
			if (entry.receiptsGeneration === currentGeneration(topic) || checkpoint !== undefined) {
				state.receivedThrough = entry.receivedThrough;
				for (const [key, count] of entry.receivedRuns || []) {
					(state.receivedRuns ??= new Map()).set(key, count);
					this.receivedCount++;
				}
				for (const identity of entry.received || []) this.addReceived(state, identity);
				for (const delivery of entry.inFlight || []) {
					(state.resend ??= new Map()).set(slotOf(delivery[0], delivery[1]), delivery);
					this.reserveId(delivery[3]);
				}
			}
			this.topics.set(topic, state);
		}
	}
	/** Claim the record for this connection before CONNACK, so an older connection's writes stop. */
	async takeOver() {
		await getDurableSession().put(this.recordToWrite(), { source: true });
	}
	inOrder<T>(change: () => Promise<T>): Promise<T> {
		const result = this.changes.then(change);
		this.changes = result.catch(() => {});
		return result;
	}
	resume() {
		return this.inOrder(() => this.resumeTopics());
	}
	async resumeTopics() {
		if (this.topics.size > 0) this.startCheckpoints();
		for (const state of [...this.topics.values()]) {
			if (this.terminated) return;
			const { qos, topic, checkpoint } = state.entry;
			const durable = qos > 0;
			try {
				if (durable && resumesFromCheckpoint(state.entry)) {
					try {
						await this.resumeSubscription(
							{
								topic,
								qos,
								rh: 2,
								resume: checkpoint,
								filterKey: topic,
								reportProgress: true,
								[LOG_CURSORS]: true,
							},
							durable
						);
						continue;
					} catch (error) {
						// a checkpoint for another scope (the table was recreated) resumes from the scalar it kept
						if (error?.statusCode !== 409 && error?.statusCode !== 400) throw error;
						warn(
							`Durable session ${this.sessionId} resumes ${topic} from its position; its checkpoint was refused: ${error.message}`
						);
						delete state.entry.checkpoint;
						this.dropForeignReceipts(state);
						if (this.terminated) return;
					}
				}
				await this.resumeSubscription(
					durable
						? fromScalar({ topic, qos, rh: 2, reportProgress: true, filterKey: topic }, state)
						: { topic, qos, rh: 2 },
					durable
				);
			} catch (error) {
				this.subscriptionFailed({ topic }, error);
				return;
			}
		}
	}
	resumeSubscription(subscription, needsAck, filter?) {
		return super.addSubscription(subscription, needsAck, filter);
	}
	subscribed(subscription) {
		let state = this.topics.get(subscription.topic);
		if (!(subscription.qos > 0)) {
			if (state) this.forgetTopic(state);
			state = newTopicState({ qos: 0, topic: subscription.topic });
			state.subscription = subscription;
			this.topics.set(subscription.topic, state);
			return;
		}
		if (!state || !(state.entry.qos > 0)) {
			const startTime = subscription.registeredThrough ?? subscription.localResumeStart ?? getNextMonotonicTime();
			const databaseGeneration =
				subscription.registeredThrough === undefined ? undefined : subscription.databaseGeneration;
			state = newTopicState({ qos: subscription.qos, topic: subscription.topic, startTime, databaseGeneration });
			this.topics.set(subscription.topic, state);
		} else {
			const replaced = state;
			state = newTopicState({ ...state.entry, qos: subscription.qos });
			state.cursors = replaced.cursors;
			state.cursorSource = replaced.cursorSource;
			this.topics.set(subscription.topic, state);
			if (subscription.qos === 2) {
				state.received = replaced.received;
				state.receivedRuns = replaced.receivedRuns;
				state.receivedThrough = replaced.receivedThrough;
				state.resend = replaced.resend;
				// the replacement replays from the position, so a delivery still awaiting its PUBREC keeps its id
				const auditStore = auditStoreOf(subscription.topic);
				for (const [messageId, sent] of replaced.unacked) {
					if (this.awaitingAcks?.get(messageId)?.qos !== 2) continue;
					const originName = originNameOf(auditStore, sent.origin);
					(state.resend ??= new Map()).set(
						slotOf(sent.key, sent.ordinal),
						originName === undefined
							? [sent.key, sent.ordinal, sent.id, messageId]
							: [sent.key, sent.ordinal, sent.id, messageId, originName]
					);
					this.reserveId(messageId);
				}
			} else if (replaced.entry.qos === 1) {
				state.received = replaced.received;
				state.receivedRuns = replaced.receivedRuns;
				state.receivedThrough = replaced.receivedThrough;
			} else {
				this.forgetTopic(replaced);
				lackReceipts(state, replaced);
			}
			lackReceipts(state, { prunedThrough: replaced.prunedThrough });
		}
		state.subscription = subscription;
		if (subscription.progress === undefined) state.keysPerEntry = logKeysPerEntry(subscription.topic);
		// a new topic's first save names where it registered in each log
		if (!subscription.resumeVerified) this.advanceCursors(state);
		if (subscription.resumeVerified) {
			state.verified = false;
			subscription.resumeVerified
				.then((verified) => {
					if (!verified || state.subscription !== subscription) return;
					state.verified = true;
					this.scheduleCheckpoint();
				})
				.catch((error) => warn(error));
		} else if (state.entry.databaseGeneration !== undefined && subscription.progress === undefined) {
			// the resource did not check the position, so the entry no longer claims a checked one
			state.entry.databaseGeneration = undefined;
		}
	}
	messageIdInUse(messageId: number): boolean {
		return super.messageIdInUse(messageId) || this.reservedIds.has(messageId);
	}
	reserveId(messageId: number) {
		if (this.reservedIds === NO_RESERVED_IDS) this.reservedIds = new Set();
		this.reservedIds.add(messageId);
	}
	addReceived(state: TopicState, identity: DeliveryIdentity) {
		const [key, ordinal] = identity;
		const runs = (state.receivedRuns ??= new Map());
		let run = runs.get(key) ?? 0;
		if (ordinal < run) return;
		if (ordinal === run) {
			if (run === 0) {
				if (this.receivedCount >= RECEIVED_LIMIT) return;
				this.receivedCount++;
			}
			run++;
			while (state.received?.delete(slotOf(key, run))) {
				this.receivedCount--;
				run++;
			}
			runs.set(key, run);
			return;
		}
		const slot = slotOf(key, ordinal);
		if (!state.received?.has(slot)) {
			if (this.receivedCount >= RECEIVED_LIMIT) return;
			this.receivedCount++;
		}
		(state.received ??= new Map()).set(slot, identity);
	}
	forgetTopic(state: TopicState) {
		this.receivedCount -= (state.received?.size ?? 0) + (state.receivedRuns?.size ?? 0);
		for (const delivery of state.resend?.values() ?? []) this.reservedIds.delete(delivery[3]);
	}
	priorDelivery(update, topic = update.topic) {
		const state = this.topics.get(topic);
		if (!(state?.entry.qos > 0) || update.fromScan || typeof update.localTime !== 'number') return;
		const key = update.localTime;
		// a transaction's events arrive together and in the same order when replayed
		if (key === state.ordinalKey) state.ordinal++;
		else {
			state.ordinalKey = key;
			state.ordinal = 0;
		}
		if (
			!state.received?.size &&
			!state.resend?.size &&
			!state.receivedRuns?.size &&
			state.receivedThrough === undefined
		)
			return;
		const slot = slotOf(key, state.ordinal);
		const id = deliveryId(update.id);
		const resend = state.resend?.get(slot);
		if (resend?.[2] === id) {
			state.resend.delete(slot);
			this.reservedIds.delete(resend[3]);
			return resend[3];
		}
		// A key range is consulted only for a log read by key, where a transaction below what was delivered before
		// it committed late: new, not a replay. An event replayed from a saved position was either never sent, or
		// has a key at or above the lowest held delivery's (`takenThrough`), where a range compacted before that
		// delivery arrived can cover one never taken: exact receipts alone say whether it was.
		if (key <= state.receivedThrough && update[ARRIVED_AFTER_SAVE] === undefined && !(key < state.highestKey))
			return ALREADY_RECEIVED;
		if (state.ordinal < (state.receivedRuns?.get(key) ?? 0)) return ALREADY_RECEIVED;
		if (state.received?.get(slot)?.[2] === id) return ALREADY_RECEIVED;
	}
	/**
	 * Every key below the deliveries still awaiting PUBREC, and below the last delivered key (whose
	 * transaction may have more queued), was taken whole, so its entries collapse into `receivedThrough`.
	 */
	compactReceived(state: TopicState, checkpointFloor?: number) {
		let bound = state.deliveredKey;
		if (bound === undefined) return;
		if (state.entry.checkpoint !== undefined) {
			// an origin can commit below the scalar watermark but never below its own certified floor, which the
			// checkpoint's lowest boundary is at or below; without a current checkpoint nothing is compacted
			const floor = checkpointFloor ?? state.subscription?.checkpointFloor?.();
			if (floor === undefined) return;
			if (floor < bound) bound = floor;
		} else if (state.subscription?.progress !== undefined) {
			// a transaction that took a key below the delivered ones can still commit until progress passes it; a
			// resumed replay reads the log in commit order, so before its verdict a lower key can still be unread
			if (!state.verified) return;
			const progress = state.subscription.progress();
			if (progress === undefined) return;
			if (progress < bound) bound = progress;
		}
		for (const { key } of state.unacked.values()) {
			if (key < bound) bound = key;
			// with none late, the oldest unacknowledged delivery has the lowest key
			if (state.lateUnacked === 0) break;
		}
		const late = this.lateUnconsumed(state);
		if (late < bound) bound = late;
		for (const [key] of state.resend?.values() ?? []) if (key < bound) bound = key;
		let through = state.receivedThrough;
		for (const key of state.receivedRuns?.keys() ?? []) {
			if (key >= bound) continue;
			if (!(through >= key)) through = key;
			state.receivedRuns.delete(key);
			this.receivedCount--;
		}
		for (const [slot, [key]] of state.received ?? []) {
			if (key >= bound) continue;
			if (!(through >= key)) through = key;
			state.received.delete(slot);
			this.receivedCount--;
		}
		state.receivedThrough = through;
	}
	needsAcknowledge(update, qos: number, messageId = this.newMessageId(), topic = update.topic) {
		if (!this.awaitingAcks) this.awaitingAcks = new Map();
		const ackInfo: Acknowledgement = {
			qos,
			topic,
			timestamp: update.localTime,
		};
		if (update.acknowledge) ackInfo.acknowledge = update.acknowledge;
		this.awaitingAcks.set(messageId, ackInfo);
		const state = this.topics.get(topic);
		// scan deliveries are state, not history: their keys follow no transaction order
		if (state && !update.fromScan && typeof update.localTime === 'number') {
			const key = update.localTime;
			if (key !== state.deliveredKey) {
				// a transaction can commit after one with a higher key, so it arrives below the last delivered key;
				// one that committed while the subscription registered can arrive below the start
				const previous =
					state.deliveredKey === undefined || state.deliveredKey < state.entry.startTime
						? state.entry.startTime
						: state.deliveredKey;
				state.keyBefore = key < previous ? positionBefore(key) : previous;
				state.deliveredKey = key;
			}
			if (qos === 2) this.inFlightChanged = true;
			const late = key < state.highestKey;
			if (late) state.lateUnacked++;
			else state.highestKey = key;
			if (state.unacked === NOTHING_UNACKED) state.unacked = new Map();
			state.unacked.set(messageId, {
				key,
				ordinal: state.ordinal,
				id: qos === 2 ? deliveryId(update.id) : update.id,
				previousKey: state.keyBefore,
				late,
				origin: typeof update[ORIGIN_ID] === 'number' ? update[ORIGIN_ID] : undefined,
				log: update[LOG_NAME],
				before: update[LOG_BEFORE],
			});
		}
		return messageId;
	}
	acknowledge(messageId) {
		const update = this.awaitingAcks?.get(messageId);
		if (!update) return;
		this.awaitingAcks.delete(messageId);
		update.acknowledge?.();
		const state = this.topics.get(update.topic);
		const sent = state?.unacked.get(messageId);
		if (sent?.late) state.lateUnacked--;
		state?.unacked.delete(messageId);
		if (sent && state.unacked.size === 0) state.unacked = NOTHING_UNACKED;
		if (sent && update.qos === 1) {
			if (this.receivedCount >= QOS1_RECEIVED_LIMIT && this.receiptsReclaimedAt !== this.advanceCount)
				this.reclaimQoS1Receipts();
			// a checkpoint replay revisits it, and a replay here while the position stays below it
			const replayed =
				state.entry.checkpoint !== undefined ||
				state.currentCheckpoint !== undefined ||
				this.positionMayStayBelow(state, sent.key);
			if (replayed && this.receivedCount < QOS1_RECEIVED_LIMIT) {
				this.addReceived(state, [sent.key, sent.ordinal, deliveryId(sent.id)]);
				if (!(sent.key <= state.entry.startTime) || state.entry.foreignGeneration !== undefined)
					this.qos1ReceiptsUnsaved = true;
			} else if (!(state.prunedThrough >= sent.key)) state.prunedThrough = sent.key;
		}
		// mqtt.ts reports the acknowledgement once this settles, so what it allows is saved by then
		return this.scheduleCheckpoint();
	}
	/** Whether `nextPosition`, by the holds it has now, may stop below `key`; a later late delivery is not foreseen. */
	positionMayStayBelow(state: TopicState, key: number): boolean {
		const subscription = state.subscription;
		if (!state.verified) return true;
		if (subscription?.progress === undefined) {
			if (!state.keysPerEntry) return true;
		} else if (subscription.sentCount !== state.consumed || !(subscription.progress() >= key)) return true;
		for (const { previousKey } of state.unacked.values()) {
			if (!(previousKey >= key)) return true;
			if (state.lateUnacked === 0) break;
		}
		return false;
	}
	keepsUnsavedReceipts() {
		return this.qos1ReceiptsUnsaved && this.receivedCount > 0;
	}
	/**
	 * At the QoS 1 share, receipts at or below a scalar this node saved, which only a checkpoint replay on another
	 * node reads, give way to ones a replay here reads; once per position pass, which is what can free more.
	 */
	reclaimQoS1Receipts() {
		this.receiptsReclaimedAt = this.advanceCount;
		for (const state of this.topics.values()) {
			if (state.entry.qos !== 1 || state.entry.foreignGeneration !== undefined) continue;
			this.pruneReceipts(state, state.entry.startTime);
			if (!(state.prunedThrough >= state.entry.startTime)) state.prunedThrough = state.entry.startTime;
		}
	}
	/** Its PUBREL waits for a save that keeps the message from being sent again and records the PUBREL owed. */
	received(messageId: number, failed: boolean) {
		const owed = this.awaitingCompletion?.get(messageId);
		// false: its save failed, so a repeated PUBREC tries it again
		if (owed === false) return this.owePubrel(messageId);
		if (owed !== undefined) return owed;
		const delivery = this.awaitingAcks?.get(messageId);
		if (delivery && delivery.qos !== 2) return false;
		let state = delivery && this.topics.get(delivery.topic);
		const sent = state?.unacked.get(messageId);
		let identity: DeliveryIdentity | undefined = sent && [sent.key, sent.ordinal, sent.id];
		const held = sent ? undefined : this.takeResend(messageId);
		if (held) ({ state, identity } = held);
		if (!delivery && !identity) return false;
		this.dirty = true;
		this.acknowledge(messageId);
		this.scheduleCheckpoint();
		if (state) {
			// compacted first, so the receipt limit counts only what is still kept; the boundary vector built here
			// is the one the position advance below reuses
			this.advanceCount++;
			const checkpoint = state.entry.checkpoint === undefined ? undefined : this.currentCheckpoint(state);
			const floor = checkpoint === undefined ? undefined : checkpointFloor(checkpoint);
			this.compactReceived(state, floor);
			// the position cannot pass it while an older delivery, or the rest of its transaction, is unacknowledged
			if (identity) {
				this.addReceived(state, identity);
				this.compactReceived(state, floor);
			}
		}
		if (failed) return true;
		this.advancePositions(false);
		return this.owePubrel(messageId);
	}
	takeResend(messageId: number): { state: TopicState; identity: DeliveryIdentity } | undefined {
		if (!this.reservedIds.has(messageId)) return;
		for (const state of this.topics.values()) {
			for (const [slot, resend] of state.resend ?? []) {
				if (resend[3] !== messageId) continue;
				state.resend.delete(slot);
				this.reservedIds.delete(messageId);
				return { state, identity: [resend[0], resend[1], resend[2]] };
			}
		}
	}
	owePubrel(messageId: number) {
		const awaitingCompletion = (this.awaitingCompletion ??= new Map());
		// in the map before the save starts, which reads it at once
		awaitingCompletion.set(messageId, true);
		const saved = this.saveExchanges().then(
			() => true,
			(error) => {
				if (awaitingCompletion.get(messageId) === saved) awaitingCompletion.set(messageId, false);
				throw error;
			}
		);
		awaitingCompletion.set(messageId, saved);
		return saved;
	}
	completed(messageId: number) {
		// one not yet saved only has its PUBREL sent again after a reconnect, which the client completes again
		if (this.awaitingCompletion?.delete(messageId)) {
			this.dirty = true;
			this.scheduleCheckpoint();
		}
	}
	receiveExactlyOnce(messageId: number, publish: () => Promise<any>) {
		if (this.terminated) return Promise.reject(this.endedError());
		return super.receiveExactlyOnce(messageId, publish);
	}
	/**
	 * A QoS 2 publish still waiting its turn when the session ends is not started: another thread may already have
	 * resumed the session, where the client's retransmission publishes it. The rest of its topic's queue is refused
	 * with it, so nothing commits ahead of the retransmission.
	 */
	publishQueued(previous: Promise<any>, message, data, context): Promise<any> {
		const exactlyOnce = message.qos === 2;
		if (exactlyOnce) (this.unstarted ??= new Set()).add(message.messageId);
		let readRecord = exactlyOnce;
		const publishNext = () => {
			// A session resumed on another thread while this socket stayed open is found only by reading its record.
			// A save in flight does that, so only an idle session reads it here.
			if (readRecord && !this.saving && !this.hasEnded()) {
				readRecord = false;
				return this.endIfClaimed().then(publishNext, publishNext);
			}
			if (exactlyOnce) this.unstarted.delete(message.messageId);
			if (this.hasEnded()) {
				if (exactlyOnce) (this.fencedTopics ??= new Set()).add(message.topic);
				if (this.fencedTopics?.has(message.topic)) throw this.endedError();
			}
			return publishMessage(message, data, context);
		};
		return previous.then(publishNext, publishNext);
	}
	async endIfClaimed() {
		let stored;
		try {
			stored = await getDurableSession().get(this.sessionId);
		} catch (error) {
			// the publish goes ahead unverified, as it would with a save in flight
			warn(`Could not read MQTT session ${this.sessionId} before a queued publish`, error);
			return;
		}
		if (stored ? stored.incarnation !== this.incarnation : !this.mayCreate) this.supersede();
	}
	/** Settles once a save that read the session after this call has landed: later saves are not waited for. */
	saveExchanges(): Promise<void> {
		// an ended session's last save has been taken, so nothing it would acknowledge can be kept
		if (this.sealed || this.discarded) return Promise.reject(this.endedError());
		const needed = this.savesStarted + 1;
		return new Promise((resolve, reject) => {
			this.saveWaiters.push({ needed, resolve, reject });
			this.persist();
		});
	}
	/** The final save waits for inbound QoS 2 publishes still committing, so it keeps their ids; nothing saves after it. */
	seal(save: boolean) {
		if (this.sealing || this.sealed) return;
		const publishing = [];
		for (const [messageId, exchange] of this.awaitingRelease ?? []) {
			// bounded within the takeover deadline: one that misses it is saved as not published, so a retransmission publishes
			if (!exchange.published && !exchange.release && !this.unstarted?.has(messageId))
				publishing.push(Promise.race([exchange.reply.catch(() => {}), sealWait()]));
		}
		if (publishing.length === 0) {
			if (save) this.persist().catch(() => {});
			this.sealed = true;
			return;
		}
		// a takeover waits on `writes`, so it reads the record only after this save
		this.sealing = true;
		this.writes = Promise.all([this.writes, ...publishing]).then(() => {
			const saved = this.persist().catch(() => {});
			this.sealed = true;
			return saved;
		});
	}
	/** Defensive against any future end path or direct `seal()` call setting a terminal flag without `terminated`. */
	hasEnded() {
		return this.terminated || this.sealing || this.sealed || this.discarded;
	}
	hasInFlight() {
		for (const state of this.topics.values()) if (state.entry.qos === 2 && state.unacked.size > 0) return true;
		return false;
	}
	consumed(subscription) {
		const state = this.topics.get(subscription.topic);
		if (state?.subscription === subscription) state.consumed++;
	}
	addSubscription(subscription, needsAck) {
		return this.inOrder(() => this.subscribeTopic(subscription, needsAck));
	}
	async subscribeTopic(subscription, needsAck) {
		if (this.hasEnded()) throw this.endedError();
		const { topic } = subscription;
		const durable = subscription.qos > 0;
		const existing = this.topics.get(topic);
		const replaced = existing?.subscription;
		let request = subscription;
		if (durable) {
			request = { ...subscription, reportProgress: true, filterKey: topic };
			if (existing?.entry.qos > 0) {
				// replacing a subscription must lose nothing, so the new one continues the topic's position
				this.advancePositions();
				if (resumesFromCheckpoint(existing.entry)) {
					request.resume = existing.entry.checkpoint;
				} else fromScalar(request, existing);
			}
			request[LOG_CURSORS] ??= true;
		}
		let started;
		try {
			if (request.resume !== undefined) {
				try {
					started = await this.resumeSubscription(request, needsAck);
				} catch (error) {
					if (error?.statusCode !== 409 && error?.statusCode !== 400) throw error;
					// another scope, or LMDB: continue from the scalar the topic kept, as a resume does
					warn(
						`Durable session ${this.sessionId} continues ${topic} from its position; its checkpoint was refused: ${error.message}`
					);
					delete existing.entry.checkpoint;
					this.dropForeignReceipts(existing);
					if (this.hasEnded()) throw this.endedError();
					delete request.resume;
					started = await this.resumeSubscription(fromScalar(request, existing), needsAck);
				}
			} else started = await this.resumeSubscription(request, needsAck);
			if (durable) this.startCheckpoints();
			if (durable || started) await this.saveExchanges();
			if (this.hasEnded()) {
				if (!started) throw this.endedError();
				this.endSubscription(started);
			}
		} catch (error) {
			// a continued position that can no longer resume resets the session, as it would at reconnect
			if (RESETTING_REFUSALS.has(error?.code)) this.subscriptionFailed({ topic }, error);
			// the client is told this SUBSCRIBE failed, so it must not keep receiving or come back saved
			else
				this.dropFailedSubscription(
					topic,
					started,
					replaced,
					Boolean(existing) && (this.hasEnded() || error instanceof SessionEndedError)
				);
			throw error;
		}
		return subscription;
	}
	endSubscription(subscription) {
		const index = subscription ? this.subscriptions.indexOf(subscription) : -1;
		// one no longer listed was released by what removed it
		if (index === -1) return;
		this.subscriptions.splice(index, 1);
		this.releaseSubscription(subscription);
	}
	/** Replacing ends the old subscription before the new one can fail, so a failed SUBSCRIBE leaves its topic unsubscribed. */
	dropFailedSubscription(topic, started, replaced, keepTopic = false) {
		this.endSubscription(started);
		if (keepTopic) return;
		const owner = this.topics.get(topic)?.subscription;
		if (owner && (owner === started || (owner === replaced && !this.subscriptions.includes(owner)))) {
			this.forgetTopic(this.topics.get(topic));
			this.topics.delete(topic);
			this.persist().catch(() => {});
		}
	}
	removeSubscription(topic) {
		return this.inOrder(async () => {
			if (this.hasEnded()) throw this.endedError();
			const result = await super.removeSubscription(topic);
			const state = this.topics.get(topic);
			if (state) this.forgetTopic(state);
			const saved = this.topics.delete(topic);
			// a retry after a failed save reports that save, not a removal already made in memory
			if (saved || this.dirty || this.saving) await this.saveExchanges();
			return result || saved;
		});
	}
	saveSubscriptions() {
		return this.persist();
	}
	/**
	 * The newest position this topic can resume from with nothing it has delivered and not been acked
	 * after it: `progress()` bounds what the subscription has sent, and every unacked delivery bounds
	 * what the client has taken. A transaction's deliveries share its key, so an unacked one holds the
	 * position before its whole transaction.
	 */
	nextPosition(state: TopicState): number | undefined {
		const subscription = state.subscription;
		if (!subscription || !state.verified) return;
		// a resource that certifies nothing (LMDB, or not a table) advances on acknowledgements alone
		const certified = subscription.progress !== undefined;
		// a message still queued can share the last delivered key, unless every event has its own
		let boundary = certified
			? subscription.sentCount === state.consumed
				? Infinity
				: state.keyBefore
			: state.keysPerEntry
				? state.deliveredKey
				: state.keyBefore;
		for (const { previousKey } of state.unacked.values()) {
			if (previousKey === undefined) return;
			if (previousKey < boundary) boundary = previousKey;
			// with none late, every unacked key is at or above the oldest's, so the oldest's bound holds for all
			if (state.lateUnacked === 0) break;
		}
		if (boundary === undefined || !certified) return boundary;
		const late = this.lateUnconsumed(state);
		if (late !== undefined) {
			const before = positionBefore(late);
			if (before < boundary) boundary = before;
		}
		const progress = subscription.progress();
		// nothing certifies an advance yet, but holding below an unacknowledged delivery needs no certificate
		if (progress === undefined) return boundary < state.entry.startTime ? boundary : undefined;
		return boundary < progress ? boundary : progress;
	}
	/**
	 * The lowest key sent to the topic's subscription and not yet consumed, among events sent below a key sent before
	 * them (a late commit, or a replay reading the log in commit order): one can wait in the queue behind deliveries
	 * of higher keys. Every other queued event is at or above the last delivered key.
	 */
	lateUnconsumed(state: TopicState): number | undefined {
		const subscription = state.subscription;
		if (subscription?.sentCount === state.consumed) return;
		return subscription?.lowestLateUnconsumed?.(state.consumed);
	}
	/** `fresh`: false reuses the checkpoints a `received` computed for this pass. */
	advancePositions(fresh = true): boolean {
		let changed = false;
		if (fresh) this.advanceCount++;
		for (const state of this.topics.values()) {
			if (!(state.entry.qos > 0)) continue;
			// the scalar and the log positions are saved as of one moment, so neither moves without the other
			const positions = this.readCursors(state);
			if (positions === null) {
				// a start no node certified, saved with no positions, is still lowered; nothing else moves
				const { databaseGeneration, foreignGeneration } = state.entry;
				if ((databaseGeneration ?? foreignGeneration) === undefined && !state.cursors) {
					const next = this.nextPosition(state);
					if (next < state.entry.startTime) {
						state.entry.startTime = next;
						changed = true;
					}
				}
				continue;
			}
			if (this.advanceScalar(state)) {
				changed = true;
				// positions saved for an earlier scalar would replay, as never sent, what has been taken since
				if (!positions && state.cursors) {
					state.cursors = state.cursorSource = state.entry.takenThrough = undefined;
					state.cursorsLive = false;
				}
			}
			if (positions && this.setCursors(state, positions)) changed = true;
		}
		for (const state of this.topics.values()) {
			if (!(state.entry.qos > 0)) continue;
			const checkpoint = this.currentCheckpoint(state);
			if (checkpoint && !sameCheckpoint(checkpoint, state.entry.checkpoint)) {
				if (state.entry.checkpoint === undefined) {
					// a replay from it would resend what lacks a receipt, or what preceded the topic: it waits for floors above
					lackReceipts(state, { prunedThrough: state.receivedThrough });
					if (!(checkpointFloor(checkpoint) > state.prunedThrough)) continue;
				}
				state.entry.checkpoint = checkpoint;
				// a checkpoint replay starts at its floor, but a resume here starts at the scalar, which an
				// unacknowledged delivery can hold below a late one acknowledged under the floor
				let through = positionBefore(checkpointFloor(checkpoint));
				if (state.entry.startTime < through) through = state.entry.startTime;
				this.pruneReceipts(state, through);
				changed = true;
			}
		}
		return changed;
	}
	advanceScalar(state: TopicState): boolean {
		const next = this.nextPosition(state);
		if (next === undefined) return false;
		const bound = state.entry.databaseGeneration !== undefined;
		// an unbound start came from a clock, so a certified position replaces it rather than racing it
		if (bound && !(next > state.entry.startTime)) return false;
		if (!bound && next === state.entry.startTime) return false;
		state.entry.startTime = next;
		// a checkpoint replay revisits receipts below the scalar, so once one is certified only its floor prunes them
		if ((this.currentCheckpoint(state) ?? state.entry.checkpoint) === undefined) {
			this.pruneReceipts(state, next);
			if (!(state.prunedThrough >= next)) state.prunedThrough = next;
		}
		// only a certified position may be checked on resume, and only that one replaces a foreign scalar
		state.entry.databaseGeneration =
			state.subscription.progress?.() === undefined ? undefined : state.subscription.databaseGeneration;
		if (state.entry.databaseGeneration !== undefined) state.entry.foreignGeneration = undefined;
		return true;
	}
	/**
	 * The topic's position in each transaction log as of now, by origin node name, with the lowest key among its
	 * deliveries not yet taken. A log's cursor is just before the earliest delivery from it that is unacknowledged or
	 * still queued, and its `readThrough` just before the earliest still queued, so everything after that was never
	 * sent; with none, both are what the subscription has read. Deliveries of one log arrive in that log's order, so
	 * the first found is the earliest. Undefined for a topic that keeps none or whose replay has no verdict yet; null
	 * when they cannot be read now.
	 */
	readCursors(state: TopicState): { logs: Map<string, LogCursor>; lowest: number } | null | undefined {
		const subscription = state.subscription;
		// only a pulled queue hands each message from the queue to `unacked` in one step
		if (
			!state.verified ||
			!subscription?.logCursors ||
			!(subscription.consumer instanceof Delivery || isPullable(subscription))
		)
			return;
		const positions: Map<string, LogPosition | undefined> | undefined = subscription.logCursors();
		if (!positions) return null;
		const thisNode = getThisNodeName();
		const logs = new Map<string, LogCursor>();
		for (const [log, readThrough] of positions)
			logs.set(log === 'local' ? thisNode : log, { cursor: readThrough, readThrough });
		const held = new Set<string>();
		let lowest = Infinity;
		let unplaced = false;
		const queued = new Set<string>();
		const hold = (key: number, log: string | undefined, before: LogPosition | undefined, sent: boolean) => {
			if (key < lowest) lowest = key;
			const origin = log === 'local' ? thisNode : log;
			const position = origin === undefined ? undefined : logs.get(origin);
			if (!position) {
				unplaced = true;
				return;
			}
			if (!held.has(origin!)) {
				held.add(origin!);
				position.cursor = before;
			}
			if (!sent && !queued.has(origin!)) {
				queued.add(origin!);
				position.readThrough = before;
			}
		};
		for (const sent of state.unacked.values()) hold(sent.key, sent.log, sent.before, true);
		for (const event of subscription.queue ?? []) {
			const key = event?.localTime;
			if (typeof key === 'number' && !event.fromScan) hold(key, event[LOG_NAME], event[LOG_BEFORE], false);
		}
		// a delivery from no known log holds every log where it was
		if (unplaced) return null;
		return { logs, lowest };
	}
	setCursors(state: TopicState, positions: { logs: Map<string, LogCursor>; lowest: number }): boolean {
		const entry = state.entry;
		// whatever was sent with a key below the lowest held one is not among the held, so it was taken
		const takenThrough = positions.lowest === Infinity ? undefined : positionBefore(positions.lowest);
		const generation = state.subscription.databaseGeneration;
		const changed =
			!state.cursorsLive ||
			state.cursorSource?.generation !== generation ||
			entry.takenThrough !== takenThrough ||
			!sameCursors(state.cursors, positions.logs);
		state.cursors = positions.logs;
		if (changed) state.cursorSource = { node: getThisNodeName(), generation };
		state.cursorsLive = true;
		entry.takenThrough = takenThrough;
		return changed;
	}
	advanceCursors(state: TopicState): boolean {
		const positions = this.readCursors(state);
		return Boolean(positions) && this.setCursors(state, positions!);
	}
	/** The checkpoint the topic's subscription certifies now, computed once per `advancePositions` pass. */
	currentCheckpoint(state: TopicState): SubscriptionCheckpoint | undefined {
		if (state.checkpointComputedAt === this.advanceCount) return state.currentCheckpoint;
		state.checkpointComputedAt = this.advanceCount;
		state.currentCheckpoint = undefined;
		if (!state.verified || !state.subscription?.checkpoint) return;
		const holds = this.holdsOf(state);
		if (holds) state.currentCheckpoint = state.subscription.checkpoint(holds);
		return state.currentCheckpoint;
	}
	/** Drops receipts and resends at or below `through`, which no replay from this topic's position reaches. */
	pruneReceipts(state: TopicState, through: number) {
		for (const [slot, [key]] of state.received ?? []) {
			if (key <= through) {
				state.received.delete(slot);
				this.receivedCount--;
			}
		}
		if (state.receivedThrough <= through) state.receivedThrough = undefined;
		for (const key of state.receivedRuns?.keys() ?? []) {
			if (key <= through) {
				state.receivedRuns.delete(key);
				this.receivedCount--;
			}
		}
		for (const [slot, delivery] of state.resend ?? []) {
			if (delivery[0] <= through) {
				state.resend.delete(slot);
				this.reservedIds.delete(delivery[3]);
			}
		}
	}
	/** Receipts kept for a checkpoint name origin keys that a scalar replay in this generation may not. */
	dropForeignReceipts(state: TopicState) {
		if (state.entry.databaseGeneration !== undefined) return;
		this.receivedCount -= (state.received?.size ?? 0) + (state.receivedRuns?.size ?? 0);
		state.received = undefined;
		state.receivedRuns = undefined;
		state.receivedThrough = undefined;
	}
	/**
	 * The lowest key per origin among deliveries the client has not taken, which hold that origin's boundary;
	 * undefined when a delivery's origin is unknown (restored by a build that did not record it), so the
	 * checkpoint keeps its last value.
	 */
	holdsOf(state: TopicState): Map<number, number> | undefined {
		const holds = new Map<number, number>();
		for (const { key, origin } of state.unacked.values()) {
			if (origin === undefined) return;
			if (!(holds.get(origin) <= key)) holds.set(origin, key);
		}
		if (state.resend?.size) {
			const nameToId = exportIdMapping(auditStoreOf(state.entry.topic)) ?? {};
			for (const delivery of state.resend.values()) {
				const name = delivery[4];
				const origin = name === undefined ? undefined : nameToId[name];
				if (typeof origin !== 'number') return;
				if (!(holds.get(origin) <= delivery[0])) holds.set(origin, delivery[0]);
			}
		}
		return holds;
	}
	/** Settles once the scheduled checkpoint's save has, and never rejects. */
	scheduleCheckpoint(): Promise<void> {
		if (this.terminated) return Promise.resolve();
		if (!this.checkpointScheduled) {
			this.checkpointScheduled = new Promise<void>((resolve) => (this.checkpointSettle = resolve));
			if (dueCheckpoints.push(this) === 1) setImmediate(runDueCheckpoints);
		}
		return this.checkpointScheduled;
	}
	checkpoint() {
		if (this.terminated) return;
		if (this.advancePositions() || this.dirty || this.inFlightChanged || this.keepsUnsavedReceipts())
			this.persist().catch(() => {});
	}
	startCheckpoints() {
		if (this.terminated || checkpointing.has(this)) return;
		// the interval follows the audit retention, which can change while the sweep runs
		const interval = checkpointInterval();
		if (checkpointSweep && sweepInterval !== interval) {
			// a restarted sweep's next tick is a whole interval away, so the sessions it holds checkpoint now
			clearInterval(checkpointSweep);
			checkpointSweep = undefined;
			sweepCheckpoints();
		}
		checkpointing.add(this);
		if (checkpointSweep) return;
		sweepInterval = interval;
		checkpointSweep = setInterval(sweepCheckpoints, interval);
		checkpointSweep.unref?.();
	}
	stopCheckpoints() {
		if (checkpointing.delete(this) && checkpointing.size === 0 && checkpointSweep) {
			clearInterval(checkpointSweep);
			checkpointSweep = undefined;
		}
	}
	get checkpointing(): boolean {
		return checkpointing.has(this);
	}
	recordToWrite() {
		const subscriptions = [];
		this.inFlightChanged = false;
		this.qos1ReceiptsUnsaved = false;
		let sharedCursors: Map<string, { source: PositionSource; logs: Map<string, LogCursor> }> | undefined;
		for (const state of this.topics.values()) {
			const { qos, topic, startTime, databaseGeneration, foreignGeneration } = state.entry;
			const saved: DurableEntry = { qos, topic };
			if (startTime !== undefined) saved.startTime = startTime;
			if (qos > 0 && state.cursors && state.cursorSource?.generation !== undefined) {
				if (state.entry.takenThrough !== undefined) saved.takenThrough = state.entry.takenThrough;
				const database = state.cursorsLive ? databaseOf(topic) : undefined;
				let shared = database === undefined ? undefined : sharedCursors?.get(database);
				if (database !== undefined && !shared) {
					// the database's live topics have read the same broadcast, so the first one's read-through is shared
					shared = { source: state.cursorSource, logs: state.cursors };
					(sharedCursors ??= new Map()).set(database, shared);
				}
				if (shared?.source.generation === state.cursorSource.generation) {
					// every log it differs in is written out whole, so it takes nothing else from the shared vector
					const own: SavedCursor[] = [];
					for (const [origin, position] of state.cursors) {
						const through = shared.logs.get(origin);
						const same =
							through &&
							samePosition(position.cursor, through.readThrough) &&
							samePosition(position.readThrough, through.readThrough);
						if (!same) own.push(saveCursor(origin, position));
					}
					// a log the topic has no position in is one it reads from the start
					for (const origin of shared.logs.keys())
						if (!state.cursors.has(origin)) own.push([origin, savePosition(LOG_START)]);
					saved.cursors = own;
				} else {
					const logs: SavedCursor[] = [];
					for (const [origin, position] of state.cursors) logs.push(saveCursor(origin, position));
					saved.cursors = { ...state.cursorSource, logs };
				}
			}
			if ((databaseGeneration ?? foreignGeneration) !== undefined)
				saved.databaseGeneration = databaseGeneration ?? foreignGeneration;
			// QoS 1 receipts at or below a scalar of this generation are read only by a checkpoint replay on another node,
			// so only the final save writes them
			const kept = qos === 1 && !this.terminated && foreignGeneration === undefined ? startTime : undefined;
			for (const identity of state.received?.values() ?? []) {
				if (!(identity[0] <= kept)) (saved.received ??= []).push(identity);
			}
			for (const run of state.receivedRuns ?? []) if (!(run[0] <= kept)) (saved.receivedRuns ??= []).push(run);
			if (state.receivedThrough !== undefined) saved.receivedThrough = state.receivedThrough;
			if (qos === 2) {
				const inFlight: [...DeliveryIdentity, number, string?][] = [...(state.resend?.values() ?? [])];
				const auditStore = state.unacked.size > 0 ? auditStoreOf(topic) : undefined;
				for (const [messageId, { key, ordinal, id, origin }] of state.unacked) {
					const originName = originNameOf(auditStore, origin);
					inFlight.push(
						originName === undefined ? [key, ordinal, id, messageId] : [key, ordinal, id, messageId, originName]
					);
				}
				if (inFlight.length > 0) saved.inFlight = inFlight;
			}
			if (saved.received || saved.receivedRuns || saved.receivedThrough !== undefined || saved.inFlight)
				saved.receiptsGeneration = currentGeneration(topic);
			if (state.entry.checkpoint !== undefined) saved.checkpoint = state.entry.checkpoint;
			subscriptions.push(saved);
		}
		const record: any = { id: this.sessionId, incarnation: this.incarnation, subscriptions };
		if (sharedCursors) {
			const cursors: SharedCursors = (record.cursors = {});
			for (const [database, { source, logs }] of sharedCursors) {
				cursors[database] = { ...source, logs: [] };
				for (const [origin, { readThrough }] of logs)
					cursors[database].logs.push(readThrough ? [origin, savePosition(readThrough)] : [origin]);
			}
		}
		const awaitingRelease = [];
		for (const [messageId, exchange] of this.awaitingRelease ?? []) {
			// one still publishing must publish again if retransmitted, and one being released is gone once saved
			if (exchange.published && !exchange.release) awaitingRelease.push(messageId);
		}
		if (awaitingRelease.length > 0) record.awaitingRelease = awaitingRelease;
		if (this.awaitingCompletion?.size > 0) record.awaitingCompletion = [...this.awaitingCompletion.keys()];
		return record;
	}
	persist(): Promise<void> {
		if (this.sealed) return this.writes;
		this.dirty = true;
		if (this.discarded) return Promise.resolve();
		if (!this.saving) {
			this.saving = this.saveWhileDirty();
			const writes = this.saving.catch((error) => warn(`Failed to save MQTT session ${this.sessionId}`, error));
			// while sealing, `writes` is the final save a takeover waits on, which joins this one
			if (!this.sealing) this.writes = writes;
		}
		return this.saving;
	}
	async saveWhileDirty() {
		let failure: Error | undefined;
		try {
			while (this.dirty && !this.discarded) {
				this.dirty = false;
				await this.saveOnce();
			}
		} catch (error) {
			failure = error;
			// the next checkpoint retries
			this.dirty = true;
			this.startCheckpoints();
			throw error;
		} finally {
			// cleared with the last dirty check, so a later persist() starts a new save rather than joining this one
			this.saving = undefined;
			// a waiter is left only when no save will run for it
			if (this.saveWaiters.length > 0) this.settleSaveWaiters(Infinity, failure ?? this.endedError());
		}
	}
	saveOnce(): Promise<void> {
		return new Promise((resolve, reject) => joinSaveGroup({ session: this, resolve, reject }));
	}
	async saveAlone() {
		const saveNumber = await this.write();
		if (saveNumber) this.saved(saveNumber);
	}
	/**
	 * Writes the session's record, in `context`'s transaction or one of its own, if this connection still
	 * owns it: the save's number if it wrote, which is settled (`saved`) once that transaction commits.
	 */
	async write(context?: any): Promise<number> {
		const saveNumber = ++this.savesStarted;
		// a grouped save builds its record when its group commits, so it carries what was marked dirty meanwhile
		this.dirty = false;
		const record = this.recordToWrite();
		try {
			const stored = await getDurableSession().get(this.sessionId, context);
			if (this.discarded) {
				this.settleSaveWaiters(saveNumber, this.endedError());
				return 0;
			}
			if (stored ? stored.incarnation !== this.incarnation : !this.mayCreate) {
				this.settleSaveWaiters(saveNumber, this.endedError());
				this.supersede();
				return 0;
			}
			await getDurableSession().put(record, context ?? { source: true });
		} catch (error) {
			// a grouped write that fails is saved again alone, which settles its waiters
			if (!context) this.settleSaveWaiters(saveNumber, error);
			throw error;
		}
		return saveNumber;
	}
	saved(saveNumber: number) {
		this.mayCreate = false;
		this.settleSaveWaiters(saveNumber);
	}
	endedError() {
		return new SessionEndedError(this.sessionId);
	}
	settleSaveWaiters(saveNumber: number, error?: Error) {
		if (this.saveWaiters.length === 0) return;
		const waiting = [];
		for (const waiter of this.saveWaiters) {
			if (waiter.needed > saveNumber) waiting.push(waiter);
			else if (error) waiter.reject(error);
			else waiter.resolve();
		}
		this.saveWaiters = waiting;
	}
	/** Hands the session to a newer connection on this thread: its positions are saved, in `writes`, and it saves nothing after. */
	yieldTo() {
		if (!this.terminated) {
			const changed = this.advancePositions();
			this.terminated = true;
			markClose(this.socket, MQTT_REASON.TAKEOVER);
			this.stopCheckpoints();
			this.seal(changed || this.dirty || this.hasInFlight() || this.receivedCount > 0);
			this.closeConnection?.();
		} else this.seal(false);
	}
	supersede() {
		if (this.terminated) return;
		markClose(this.socket, MQTT_REASON.TAKEOVER);
		this.terminated = true;
		// the record is another connection's now, or a clean start deleted it
		this.discarded = true;
		this.stopCheckpoints();
		this.closeConnection?.();
	}
	subscriptionFailed(subscription, error) {
		if (this.terminated || subscription.failed) return;
		subscription.failed = true;
		this.stopCheckpoints();
		if (!RESETTING_REFUSALS.has(error?.code)) {
			// the client can reconnect and resume from what this session saves now
			this.advancePositions();
			this.terminated = true;
			this.persist().catch(() => {});
			warn(`Closing MQTT session ${this.sessionId}: its subscription to ${subscription.topic} failed`, error);
			try {
				this.closeConnection?.(error);
			} catch (closeError) {
				warn(closeError);
			}
			return;
		}
		this.discarded = true;
		this.terminated = true;
		warn(`Resetting MQTT session ${this.sessionId}: ${error.message}`);
		const subscriptions = this.subscriptions;
		this.subscriptions = [];
		for (const other of subscriptions) this.releaseSubscription(other);
		try {
			this.closeConnection?.(error);
		} catch (closeError) {
			warn(closeError);
		}
		const deletion = (this.saving ?? Promise.resolve())
			.catch(() => {})
			.then(async () => {
				const stored = await getDurableSession().get(this.sessionId);
				if (stored?.incarnation === this.incarnation) await getDurableSession().delete(this.sessionId);
			});
		this.writes = deletion.catch((deleteError) =>
			warn(`Failed to delete the reset MQTT session ${this.sessionId}`, deleteError)
		);
	}
	disconnect(clientTerminated, drainOwnsWill = false) {
		this.stopCheckpoints();
		// ending a subscription clears its queue, which would read as idle, so positions are taken first
		const changed = !this.terminated && this.advancePositions();
		this.terminated = true;
		super.disconnect(clientTerminated, drainOwnsWill);
		// a SUBSCRIBE still in flight would otherwise save after a reconnect has claimed the record
		this.seal((changed || this.dirty || this.hasInFlight() || this.receivedCount > 0) && !this.discarded);
	}
}

export class SessionEndedError extends ClientError {
	constructor(sessionId: string) {
		super(`MQTT session ${sessionId} has ended`, 409);
		this.name = 'SessionEndedError';
	}
}

const SEAL_WAIT = 5_000;
function sealWait() {
	return new Promise<void>((resolve) => setTimeout(resolve, SEAL_WAIT).unref());
}

/** Raises the topic's missing-receipt bound over `from`'s bound and every receipt `from` holds. */
function lackReceipts(
	state: TopicState,
	from: Pick<TopicState, 'prunedThrough'> & Partial<Pick<TopicState, 'received' | 'receivedRuns' | 'receivedThrough'>>
) {
	let through = state.prunedThrough;
	const raise = (key: number | undefined) => {
		if (key !== undefined && !(through >= key)) through = key;
	};
	raise(from.prunedThrough);
	raise(from.receivedThrough);
	for (const [key] of from.received?.values() ?? []) raise(key);
	for (const key of from.receivedRuns?.keys() ?? []) raise(key);
	state.prunedThrough = through;
}

function sameCheckpoint(a: SubscriptionCheckpoint, b: SubscriptionCheckpoint | undefined): boolean {
	if (!b) return false;
	if (a.time !== b.time || a.overlap !== b.overlap || a.members !== b.members || a.scope !== b.scope) return false;
	const names = Object.keys(a.exceptions);
	if (names.length !== Object.keys(b.exceptions).length) return false;
	for (const name of names) if (a.exceptions[name] !== b.exceptions[name]) return false;
	return true;
}

function newTopicState(entry: DurableEntry): TopicState {
	return {
		entry,
		prunedThrough: entry.startTime,
		verified: true,
		unacked: NOTHING_UNACKED,
		ordinal: 0,
		lateUnacked: 0,
		consumed: 0,
	};
}
