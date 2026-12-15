import { serializeMessage, getMessageSerializer, isPassThroughEnvelope } from './contentTypes.ts';
import { logger } from '../../utility/logging/logger.ts';

/**
 * The encoding work that every subscriber of a topic would otherwise redo for the same message.
 * `payload` is the serialized message body; `frames` holds fully encoded protocol frames that are
 * byte-identical across subscribers (MQTT QoS 0 PUBLISH packets), keyed by whatever the frame
 * still varies on. `next` chains the encodings for any further content types the same message was
 * delivered in — a chain rather than a map because a topic's subscribers realistically negotiate
 * one or two content types, and this keeps the single-content-type case to one allocation.
 *
 * `hits` counts the subscribers after the first, so a caller can skip caching anything derived
 * from the payload until a fan-out is known to exist. `failed` is a distinct state from an
 * undefined `payload`, which a serializer can legitimately return (JSON of `undefined`).
 * `bytes` is everything this entry holds — payload plus frames — and `epoch` records which
 * generation those bytes are charged to, so work that lands after a rotation (a serialization that
 * resolves late) is not charged to a budget it does not belong to, and a promotion re-charges the
 * entry exactly once. That is what makes the budget an actual accounting rather than an estimate.
 */
export interface SharedMessageEncoding {
	serializer: Function;
	version: number | undefined;
	payload: Buffer | string | Promise<Buffer | string> | undefined;
	failed: boolean;
	hits: number;
	bytes: number;
	epoch: number;
	frames: Map<number, Map<string, Buffer>> | undefined;
	/** The payload's encoded byte length, once a consumer has measured it. */
	payloadBytes: number | undefined;
	next: SharedMessageEncoding | undefined;
}

// A message that carries its own content type is passed through verbatim and never negotiated, so
// every subscriber shares one entry no matter what it negotiated. This sentinel stands in for the
// serializer that was deliberately not consulted.
const PASS_THROUGH = function passThrough() {};

// THE IDENTITY CONTRACT. A fan-out has a single shared origin: the same message object instance is
// dispatched to every subscription of a key (resources/transactionBroadcast.ts), so identity is
// what lets the first subscriber to encode do the work for all of them. This is only sound because
// every internal producer yields a *fresh object per version* — transactionBroadcast hands one
// auditRecord to every subscription, auditStore's getValue memoizes the decode on the entry, and
// primaryStore.getEntry is guarded by a version check — so identity implies equal content, and a
// miss (a primitive message, or a store cache eviction between subscribers) only costs the
// redundant encode we have today rather than yielding stale bytes.
//
// A custom Resource is not bound by that, so identity alone is not trusted: the event's record
// version is part of the key (see getSharedMessageEncoding), which makes reusing one envelope
// across publishes correct as long as the version advances, and refuses to share at all when there
// is no version to tell one publish from the next.
//
// Retention is bounded by rotating generations rather than by the message object's lifetime: for
// record events the message IS the store's cached record, so hanging encodings off it alone would
// keep serialized copies and whole PUBLISH buffers resident for as long as the record stays cached,
// while sharing is only ever needed for the duration of one fan-out. Two generations are kept so a
// fan-out spanning a rotation still hits; dropping a generation releases all of it at once.
const ROTATE_INTERVAL_MS = 10_000;
// Time alone bounds how LONG an entry is retained, not how MUCH: at high throughput on
// single-subscriber topics the interval's worth of payloads would all be live at once, for no
// benefit. The byte budget puts a ceiling on that, at the cost of a fan-out that spans an early
// rotation falling back to re-encoding — slower, never wrong. Note this is the ceiling for ONE
// generation; the previous generation can hold as much again, so steady-state retention is up to
// twice this per worker thread.
export const MAX_RETAINED_BYTES = 4_000_000;
let currentGeneration = new WeakMap<object, SharedMessageEncoding>();
let previousGeneration = new WeakMap<object, SharedMessageEncoding>();
// Rotation runs on a timer, not on a delivery counter: the bound has to hold when traffic stops,
// which is exactly when a delivery-gated check would never fire again. Insert counts only decide
// when the timer can stop — a WeakMap can not be asked whether it is empty.
let rotationTimer: ReturnType<typeof setInterval> | undefined;
let currentInserts = 0;
let currentBytes = 0;
// Identifies the generation an entry's bytes are charged to. Work can land after a rotation — a
// serialization that resolves late, a frame generated by a subscriber that arrived slowly — and
// charging that to the current budget would bill a generation the bytes do not belong to, then bill
// them again when a promotion re-charges the entry.
const UNRETAINED = -1;
// starts at 1 so UNRETAINED can never collide with `currentEpoch - 1`, which would make charge()
// treat a never-retained entry as one still live in the previous generation
let currentEpoch = 1;

/** Retire the older generation. Exported for the rotation timer and for tests. */
export function rotateSharedEncodings() {
	previousGeneration = currentGeneration;
	currentGeneration = new WeakMap();
	currentEpoch++;
	const rotatedInserts = currentInserts;
	currentInserts = 0;
	currentBytes = 0;
	if (rotatedInserts === 0 && rotationTimer !== undefined) {
		// nothing is retained in either generation, so stop ticking until the next insert
		clearInterval(rotationTimer);
		rotationTimer = undefined;
	}
}

/** Whether the rotation timer is currently armed. Introspection for tests. */
export function isRotationScheduled(): boolean {
	return rotationTimer !== undefined;
}

/** Bytes charged to the live generation. Introspection so tests can pin the accounting exactly. */
export function getRetainedBytes(): number {
	return currentBytes;
}

function retainedSize(payload: SharedMessageEncoding['payload']): number {
	// a pending promise is accounted for when it resolves
	if (typeof payload === 'string') return Buffer.byteLength(payload);
	return (payload as Buffer)?.byteLength ?? 0;
}

/** Add to an entry's footprint, and to the budget if the entry is live. */
function charge(encoding: SharedMessageEncoding, bytes: number) {
	encoding.bytes += bytes;
	if (encoding.epoch === currentEpoch) currentBytes += bytes;
	else if (encoding.epoch === currentEpoch - 1) {
		// Bytes can land after a rotation — a serialization resolving late, or a frame generated by a
		// subscriber whose await spanned one. The entry is still live in the previous generation, so
		// fold its whole footprint into the live budget; charging only the new bytes would leave the
		// rest counted by no generation at all, and charging nothing would under-report the ceiling.
		encoding.epoch = currentEpoch;
		currentBytes += encoding.bytes;
	}
}

/** Give back everything a chain holds, for an entry that is being discarded rather than refilled. */
function release(encoding: SharedMessageEncoding) {
	for (let node = encoding; node !== undefined; node = node.next) {
		if (node.epoch === currentEpoch) currentBytes -= node.bytes;
		node.epoch = UNRETAINED;
	}
}

function retain(message: object, encoding: SharedMessageEncoding) {
	if (currentBytes >= MAX_RETAINED_BYTES) rotateSharedEncodings();
	currentGeneration.set(message, encoding);
	currentInserts++;
	// charges the whole chain: on a promotion this re-charges everything the entry holds, since
	// rotation zeroed the counter but the bytes are still live
	for (let node = encoding; node !== undefined; node = node.next) {
		if (node.epoch !== currentEpoch) {
			node.epoch = currentEpoch;
			currentBytes += node.bytes;
		}
	}
	if (rotationTimer === undefined) {
		rotationTimer = setInterval(rotateSharedEncodings, ROTATE_INTERVAL_MS);
		rotationTimer.unref?.();
	}
}

function fill(encoding: SharedMessageEncoding, message: any, request: any) {
	// whatever this entry was holding is being replaced, so give the bytes back before re-charging
	if (encoding.epoch === currentEpoch) currentBytes -= encoding.bytes;
	encoding.bytes = 0;
	encoding.frames = undefined;
	encoding.payloadBytes = undefined;
	// Pessimistic: an entry is only valid once a payload is actually in hand. Set optimistically,
	// a synchronous throw here would leave an already-retained entry claiming success with no
	// payload, and every later subscriber would send an empty PUBLISH instead of erroring.
	encoding.failed = true;
	encoding.payload = undefined;
	const payload = serializeMessage(message, request);
	encoding.payload = payload;
	encoding.failed = false;
	// A pass-through payload IS the message's own data (or a Buffer over the same memory), already
	// reachable from the WeakMap key, so caching it retains nothing extra and must not be billed
	// against the budget.
	if (encoding.serializer === PASS_THROUGH) return;
	if (typeof (payload as any)?.then === 'function')
		// collapse an async serialization in place so later subscribers, and frame sharing, see the
		// finished buffer rather than re-entering the async path
		encoding.payload = (payload as Promise<Buffer | string>).then(
			(resolved) => {
				charge(encoding, retainedSize(resolved));
				return (encoding.payload = resolved);
			},
			(error) => {
				// mark for retry rather than memoize the failure: a shared rejected promise would turn
				// one transient serialization error into a permanent one for every later subscriber
				encoding.failed = true;
				encoding.payload = undefined;
				throw error;
			}
		);
	else charge(encoding, retainedSize(payload));
}

function encode(message: any, request: any, serializer: Function, version?: number): SharedMessageEncoding {
	const encoding: SharedMessageEncoding = {
		serializer,
		version,
		payload: undefined,
		failed: false,
		hits: 0,
		bytes: 0,
		epoch: UNRETAINED,
		frames: undefined,
		payloadBytes: undefined,
		next: undefined,
	};
	fill(encoding, message, request);
	return encoding;
}

function reuse(encoding: SharedMessageEncoding, message: any, request: any): SharedMessageEncoding {
	encoding.hits++;
	if (encoding.failed) fill(encoding, message, request);
	return encoding;
}

/**
 * Get the encoding shared by every subscriber that negotiated the same content type. Keyed on the
 * message object's identity, the serializer function (which is what `serializeMessage` output
 * varies on), and the event's record `version`.
 *
 * The version is part of the key, not a permission to share. Identity alone would be unsafe for a
 * producer that reuses one mutable envelope across publishes — an app Resource wrapping a table
 * subscription to enrich events can easily do that, and copies the version straight through with a
 * spread — so a cached entry whose version does not match is treated as a miss and re-encoded.
 * That leaves only same-object-and-same-version mutation, which is indistinguishable from "the same
 * message". An event with no version at all is not shared: nothing then distinguishes one publish
 * from the next.
 */
export function getSharedMessageEncoding(message: any, request?: any, version?: number): SharedMessageEncoding {
	// Negotiation must not run for a pass-through message: an Accept header naming only unsupported
	// types throws 406, which would kill a delivery that used to succeed by returning message.data.
	const serializer = isPassThroughEnvelope(message) ? PASS_THROUGH : getMessageSerializer(request);
	// primitives can not key a WeakMap, and are cheap to encode anyway; these stay per-subscriber
	if (message === null || typeof message !== 'object' || typeof version !== 'number')
		return encode(message, request, serializer);
	let encoding = currentGeneration.get(message);
	if (encoding === undefined) {
		encoding = previousGeneration.get(message);
		// promote a surviving entry so it lives through the next rotation
		if (encoding !== undefined && encoding.version === version) retain(message, encoding);
	}
	if (encoding !== undefined && encoding.version !== version) {
		// the same object carrying a new version: every content type on the chain is stale, so give
		// back what the whole chain held and start over rather than serving the earlier message
		release(encoding);
		encoding = undefined;
	}
	if (encoding === undefined) {
		retain(message, (encoding = encode(message, request, serializer, version)));
		return encoding;
	}
	let last: SharedMessageEncoding;
	do {
		if (encoding.serializer === serializer) return reuse(encoding, message, request);
		last = encoding;
		encoding = encoding.next;
	} while (encoding !== undefined);
	// a second content type on an already-retained message is retained with it, so it is charged too
	const chained = encode(message, request, serializer, version);
	chained.epoch = last.epoch;
	if (chained.epoch === currentEpoch) currentBytes += chained.bytes;
	return (last.next = chained);
}

/**
 * Resolve a still-pending shared serialization, retrying once through a fresh lookup if it failed.
 * Every subscriber currently in the fan-out awaits the same promise, so without this one transient
 * failure would disconnect all of them, where before the encoding was shared each subscriber
 * serialized — and so retried — on its own.
 */
export async function resolveSharedPayload(
	encoding: SharedMessageEncoding,
	message: any,
	request: any,
	version?: number
): Promise<Buffer | string> {
	try {
		return await (encoding.payload as Promise<Buffer | string>);
	} catch (error) {
		// otherwise a failure that the retry recovers from leaves no trace at all
		logger.debug?.('Shared message serialization failed, retrying for this subscriber', error);
		// The entry is marked for retry, or a peer in this same wave has already refilled it — either
		// way, ask again. The first subscriber here re-encodes and the rest share that attempt; if it
		// fails too, that rejection propagates and the caller handles it as it did before sharing.
		return await getSharedMessageEncoding(message, request, version).payload;
	}
}

/**
 * Look up a fully encoded frame shared across subscribers, or undefined if it has not been
 * generated yet. Split from `setSharedFrame` so a cache hit — the whole point on a fan-out —
 * allocates nothing, not even a generator closure.
 */
export function getSharedFrame(encoding: SharedMessageEncoding, version: number, topic: string): Buffer | undefined {
	return encoding.frames?.get(version)?.get(topic);
}

/**
 * Store a generated frame for reuse by the remaining subscribers, and return it. Call only when
 * `encoding.hits > 0`: a frame stored for a fan-out of one is never read, and would keep a whole
 * PUBLISH buffer reachable from the message object for the rest of its retention window.
 */
export function setSharedFrame(encoding: SharedMessageEncoding, version: number, topic: string, frame: Buffer): Buffer {
	let frames = encoding.frames;
	if (frames === undefined) encoding.frames = frames = new Map();
	let byTopic = frames.get(version);
	if (byTopic === undefined) frames.set(version, (byTopic = new Map()));
	// concurrent subscribers can each generate before any of them stores; only the retained buffer
	// is charged, or the budget would bill every duplicate that is immediately garbage
	if (!byTopic.has(topic)) charge(encoding, frame.byteLength);
	byTopic.set(topic, frame);
	return frame;
}
