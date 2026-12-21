/**
 * Per-worker in-memory registry of active MCP sessions with open GET-SSE
 * streams. The persistent session record lives in `system.mcp_session`
 * (RocksDB); this registry holds the things that can't be persisted —
 * the live IterableEventQueue, plus per-session snapshots of the last
 * `tools/list` / `resources/list` results so the listChanged dispatcher
 * can suppress no-op notifications.
 *
 * Per-worker only. A session's GET stream is bound to the worker that
 * accepted the GET; cross-worker fan-out isn't attempted in v1.
 *
 * Lifecycle: an entry is created on GET-SSE open and removed via three
 * paths — explicit DELETE (transport calls `deleteSession`), the on-close
 * hook fired when the consumer's async-iterator returns/throws (e.g.
 * client drop), or the idle-prune sweep that catches zombies the close
 * hook missed (e.g. a proxy holding the connection after the client died
 * without a graceful close).
 */
import { IterableEventQueue } from '../../resources/IterableEventQueue.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { processIncarnation } from '../../server/threads/processIncarnation.ts';
import type { McpLogLevel } from './logging.ts';
import type { AuthedUser } from './toolRegistry.ts';
import type { McpProfile } from './transport.ts';

export interface SseEvent {
	event?: string;
	data?: unknown;
	id?: string;
}

export interface RegisteredSession {
	sessionId: string;
	streamToken: string;
	profile: McpProfile;
	user: AuthedUser;
	queue: IterableEventQueue<SseEvent>;
	/** Most recent tools/list payload sent on this session — used for diffing. */
	lastTools?: ReadonlyArray<{ name: string }>;
	/** Most recent resources/list payload sent on this session — used for diffing. */
	lastResources?: ReadonlyArray<{ uri: string }>;
	/** Minimum `notifications/message` severity set via `logging/setLevel`; undefined = none. */
	logLevel?: McpLogLevel;
	/** Wall-clock ms of last activity. Bumped by registerSession + touchSession. */
	lastSeen: number;
	/**
	 * Random id of this GET stream. Every SSE event id is `<streamId>-<n>`, so ids are unique across all of
	 * the session's streams, on any worker (MCP 2025-11-25), and a `Last-Event-ID` names the stream it came from.
	 */
	streamId: string;
	/** Number of the last event sent on this stream (#1349 §3.8 resumability). */
	nextEventId: number;
	/**
	 * Bounded ring of this stream's recent frames (with their event ids), for `Last-Event-ID` replay.
	 * Per-worker + best-effort: a reconnect that lands on another worker starts a new stream with live frames.
	 */
	replayBuffer: SseEvent[];
}

/** Max frames kept per session for `Last-Event-ID` replay. */
const REPLAY_BUFFER_SIZE = 100;

const registry: Map<string, RegisteredSession> = new Map();

const IDLE_PRUNE_MS = 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
let lastPruneAt = 0;

let now: () => number = () => Date.now();
export function _setClockForTest(fn: (() => number) | undefined): void {
	now = fn ?? (() => Date.now());
}

function pruneIdleSessions(): void {
	const t = now();
	if (t - lastPruneAt < PRUNE_INTERVAL_MS) return;
	lastPruneAt = t;
	const cutoff = t - IDLE_PRUNE_MS;
	for (const [id, record] of registry) {
		// Don't prune sessions with a live SSE consumer. The consumer is either
		// awaiting via the async iterator (`resolveNext`) or subscribed via the
		// queue's `'data'` event (`hasDataListeners`, how the MCP SSE stream
		// consumes) — either way the GET stream is open, even if no `tools/call`
		// has refreshed `lastSeen` within the idle window.
		if (record.queue.resolveNext !== null || record.queue.hasDataListeners) continue;
		if (record.lastSeen < cutoff) {
			record.queue.close();
			registry.delete(id);
		}
	}
}

/**
 * `lastEventId` is the GET's `Last-Event-ID`. When it is an id the stream this GET supersedes has sent, the new GET
 * continues that stream: its id, event numbers and replay buffer. Any other GET starts a new stream, so it can never be sent
 * a replay of a different stream's frames.
 */
export function registerSession(
	sessionId: string,
	profile: McpProfile,
	user: AuthedUser,
	lastEventId?: string
): RegisteredSession {
	pruneIdleSessions();
	const existing = registry.get(sessionId);
	if (existing) {
		// A client that opens a second GET on the same session id supersedes the first. `close()`, not an
		// emitted 'close', so a GET whose SSE stream attaches after this still sees the queue closed.
		existing.queue.close();
	}
	const last = lastEventId === undefined ? undefined : parseEventId(lastEventId);
	const resumed =
		existing && last?.streamId === existing.streamId && last.n <= existing.nextEventId ? existing : undefined;
	const queue = new IterableEventQueue<SseEvent>();
	const record: RegisteredSession = {
		sessionId,
		streamToken: `${processIncarnation}:${randomUUID()}`,
		profile,
		user,
		queue,
		lastSeen: now(),
		streamId: resumed?.streamId ?? randomBytes(8).toString('hex'),
		nextEventId: resumed?.nextEventId ?? 0,
		replayBuffer: resumed?.replayBuffer ?? [],
		// The lists this stream's client last saw, so a change the old record had not yet announced is not lost.
		lastTools: resumed?.lastTools,
		lastResources: resumed?.lastResources,
	};
	registry.set(sessionId, record);
	// On-close hook: when the consumer's async-iterator returns/throws (or
	// supersede emits 'close' above), drop the entry so it doesn't leak past
	// the underlying HTTP stream's lifetime. We delete directly rather than
	// calling unregisterSession() — the latter would re-emit 'close', firing
	// any other user-registered 'close' listeners a second time.
	queue.once('close', () => {
		// Only delete if we're still the live record. A racing supersede
		// could have already replaced us in the map.
		if (registry.get(sessionId) === record) {
			registry.delete(sessionId);
		}
	});
	return record;
}

/**
 * Push a frame onto a session's GET stream, assigning the stream's next SSE
 * event id and recording it in the replay buffer (#1349 §3.8). All GET-channel
 * pushes (listChanged, logging, resources/updated) route through here so every
 * frame carries an `id:` and can be replayed on a Last-Event-ID reconnect.
 */
export function pushSessionFrame(record: RegisteredSession, frame: SseEvent): void {
	// A producer that captured the record before an await can outlive it; a resumed stream shares its buffer.
	if (registry.get(record.sessionId) !== record) return;
	const withId: SseEvent = { ...frame, id: `${record.streamId}-${++record.nextEventId}` };
	record.replayBuffer.push(withId);
	if (record.replayBuffer.length > REPLAY_BUFFER_SIZE) record.replayBuffer.shift();
	record.queue.send(withId);
}

/**
 * Frames buffered after `lastEventId` (exclusive), in order — for Last-Event-ID
 * replay on reconnect. An id from another stream, or one Harper did not issue,
 * replays nothing: MCP forbids replaying a different stream's messages.
 */
export function replaySince(record: RegisteredSession, lastEventId: string): SseEvent[] {
	const last = parseEventId(lastEventId);
	if (!last || last.streamId !== record.streamId) return [];
	// The buffer holds this stream's latest frames, numbered consecutively up to `nextEventId`.
	const missed = record.nextEventId - last.n;
	return missed > 0 ? record.replayBuffer.slice(-missed) : [];
}

// Numbering starts at 1, so `-0` names no frame Harper issued.
const EVENT_ID = /^([0-9a-f]{16})-([1-9]\d{0,14})$/;

function parseEventId(id: string): { streamId: string; n: number } | undefined {
	const match = EVENT_ID.exec(id);
	return match ? { streamId: match[1], n: Number(match[2]) } : undefined;
}

export function unregisterSession(sessionId: string): void {
	const record = registry.get(sessionId);
	if (!record) return;
	registry.delete(sessionId);
	record.queue.close();
}

export function getRegisteredSession(sessionId: string): RegisteredSession | undefined {
	return registry.get(sessionId);
}

/**
 * Mark a session as having activity right now (e.g. a `tools/call` came in).
 * Keeps idle-prune from sweeping live sessions whose GET stream is dormant
 * between server-push events. Distinct from `session.touchSession` — that
 * one updates the persistent RocksDB record's `lastActivity`; this one
 * updates the in-memory registry's `lastSeen` (used only by the idle-prune).
 */
export function touchRegisteredSession(sessionId: string): void {
	const record = registry.get(sessionId);
	if (record) record.lastSeen = now();
}

/**
 * Apply a callback to every session matching `profile`. Used by the
 * listChanged dispatcher to recompute lists per-session.
 */
export function forEachSessionByProfile(profile: McpProfile, cb: (record: RegisteredSession) => void): void {
	for (const record of registry.values()) {
		if (record.profile === profile) cb(record);
	}
}

/** Test seam — drop all sessions. */
export function _resetSessionRegistryForTest(): void {
	for (const r of registry.values()) {
		r.queue.emit('close');
	}
	registry.clear();
	lastPruneAt = 0;
}

/** Test seam — peek count. */
export function _sessionRegistrySize(): number {
	return registry.size;
}
