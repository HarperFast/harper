/**
 * Accounting for records the send loop deliberately does not send to a peer (harper#4819). A skipped record still
 * lets the skip timer advance the peer's durable resume cursor with `SEQUENCE_ID_UPDATE`, so to the peer a skip is
 * indistinguishable from a delivery: these counters are what tells "current" apart from "current but skipping".
 * Must stay dependency-free apart from the slot registry: `clusterStatus.ts` reads the counters.
 */
import { SKIP_REASONS, SKIPPED_RECORD_COUNT_BASE_POSITION } from './sharedStatusSlots.ts';

export type SkipReason = (typeof SKIP_REASONS)[number];

const SKIP_COUNTER_POSITIONS = Object.fromEntries(
	SKIP_REASONS.map((reason, index) => [reason, SKIPPED_RECORD_COUNT_BASE_POSITION + index])
) as Record<SkipReason, number>;

export function skipCounterPosition(reason: SkipReason): number {
	return SKIP_COUNTER_POSITIONS[reason];
}

/** Undefined when the link has skipped nothing. */
export function readSkipCounters(status: Float64Array | undefined): Partial<Record<SkipReason, number>> | undefined {
	if (!status) return;
	let counters: Partial<Record<SkipReason, number>> | undefined;
	for (const reason of SKIP_REASONS) {
		const position = skipCounterPosition(reason);
		if (status.length <= position || !status[position]) continue;
		(counters ??= {})[reason] = status[position];
	}
	return counters;
}

/**
 * The key a skip-driven `SEQUENCE_ID_UPDATE` may advertise, or undefined when none should go out. Only a key the send
 * loop has walked past is safe: the peer resumes exclusively after it, so advertising the key of a transaction still
 * being read (its leading records skipped, the rest not yet framed) would lose the rest on a reconnect.
 */
export function skippedSequenceUpdateTarget(
	sentSequenceId: number | undefined,
	walkedSequenceId: number | undefined,
	minimumGap: number
): number | undefined {
	if (!(walkedSequenceId > 0) || !isFinite(walkedSequenceId)) return;
	if ((sentSequenceId || 0) + minimumGap < walkedSequenceId) return walkedSequenceId;
}

/**
 * The reason for a record skipped by the origin filter: `uncovered-own-write` for a write made on this node that the
 * peer's subscription to this node's own data does not cover at all, `origin` for everything else. A deliberate
 * exclusion of this node's origin (after its own-log read failed, on a sharding-restricted subscription, or on a
 * failover proxy's subscription to another member) is an ordinary `origin` skip.
 */
export function originSkipReason(
	timeRange: unknown,
	nodeId: number,
	ownId: number | undefined,
	context: { ownLogRangeFailed: boolean; restrictedSendingOrigins: boolean; subscribesOwnData: boolean }
): 'uncovered-own-write' | 'origin' {
	return typeof timeRange !== 'object' &&
		nodeId === ownId &&
		!context.ownLogRangeFailed &&
		!context.restrictedSendingOrigins &&
		context.subscribesOwnData
		? 'uncovered-own-write'
		: 'origin';
}

/**
 * Whether a range's scan stopped short: at a corrupt frame, at a failed log, or (on a boundary range, the only one
 * where the start is checked) at a failed exact start. A key read from such a range may belong to a cut transaction.
 */
export function scanFailed(range: any, boundary: boolean): boolean {
	return (
		range?.corruptFrameStop?.breaks > 0 ||
		range?.failedLogs?.size > 0 ||
		(boundary && range?.exactStartFailures?.size > 0)
	);
}

/**
 * The highest key the send loop has read past, which is all a skip-driven `SEQUENCE_ID_UPDATE` may advertise
 * (harper#4819). It is built only from keys a pass actually read: mid-pass from a key-ordered range, where a greater
 * key proves every lower one was read, and at the end of a clean pass from the highest key that pass read. A pass
 * that stops short gives back what it promoted, and a dropped range holds the cursor until a clean pass reads again.
 */
export class WalkedCursor {
	walked = 0;
	held = false;
	private passKey = 0;
	private atPassStart = 0;

	startPass(): void {
		this.passKey = 0;
		this.atPassStart = this.walked;
	}

	read(key: number, keyOrdered: boolean): void {
		if (key > this.passKey) {
			if (keyOrdered && this.passKey > this.walked) this.walked = this.passKey;
			this.passKey = key;
		}
	}

	endPass(clean: boolean): void {
		if (!clean) {
			this.walked = this.atPassStart;
			return;
		}
		if (this.passKey > this.walked) this.walked = this.passKey;
		if (this.passKey > 0) this.held = false;
	}

	dropRange(): void {
		this.walked = this.atPassStart;
		this.held = true;
	}
}

/**
 * Removes this node's own name from a peer's exclusion list unless the peer also lists it, which wins anyway. Returns
 * whether it was there: only this node sends its own writes, so excluding it can only come from a stale name.
 */
export function dropOwnOriginExclusion(
	excludedNodes: string[] | undefined,
	nodeSubscriptions: Array<{ name: string }>,
	ownName: string | undefined
): boolean {
	if (!ownName || !Array.isArray(excludedNodes) || !excludedNodes.includes(ownName)) return false;
	if (nodeSubscriptions.some(({ name }) => name === ownName)) return false;
	for (let index = excludedNodes.indexOf(ownName); index !== -1; index = excludedNodes.indexOf(ownName))
		excludedNodes.splice(index, 1);
	return true;
}

/**
 * Whether a subscription asks for this node's own data rather than relaying another member's, as a failover proxy
 * does: it names this node, or only names with no address of their own apart from this node's, as a stale name has.
 */
export function subscribesThisNode(
	names: string[],
	ownName: string | undefined,
	urlOf: (name: string) => string | undefined,
	ownConfiguredUrl?: string
): boolean {
	if (!ownName || names.includes(ownName)) return true;
	if (names.length === 0) return false;
	const ownHosts = [urlOf(ownName), ownConfiguredUrl].map(hostOf).filter(Boolean);
	return names.every((name) => {
		const url = urlOf(name);
		return !url || ownHosts.includes(hostOf(url));
	});
}

// compared by host and port, so a scheme or path spelled differently does not make a stale name read as a relay
function hostOf(url: string | undefined): string | undefined {
	if (!url) return;
	try {
		return new URL(url.includes('://') ? url : `wss://${url}`).host;
	} catch {
		return url;
	}
}

/**
 * An outbound session dialed under one node's name to subscribe to another member's data: a failover proxy. The member
 * must have an address of its own, so a session whose subscription names a stale name of the dialed node is not one.
 */
export function servesFailoverProxy(
	connection: { url?: string; configuredNodeName?: string; nodeSubscriptions?: Array<{ name?: string }> } | undefined,
	urlOf: (name: string) => string | undefined
): boolean {
	const subscribed = connection?.nodeSubscriptions?.[0]?.name;
	if (!connection?.configuredNodeName || !subscribed || subscribed === connection.configuredNodeName) return false;
	const subscribedHost = hostOf(urlOf(subscribed));
	return !!subscribedHost && subscribedHost !== hostOf(connection.url);
}

/**
 * Whether a peer's subscription covers writes that originate on this node. `false` in `subscribedNodeIds` is an
 * excluded origin, an object a listed one, and undefined an unlisted one, which only an exclusion list sends.
 */
export function ownOriginCoverage(
	subscribedNodeIds: Array<boolean | object> | undefined,
	ownId: number | undefined,
	includesUnlisted: boolean
): 'covered' | 'excluded' | 'unlisted' {
	if (ownId === undefined || !subscribedNodeIds) return 'covered';
	const entry = subscribedNodeIds[ownId];
	if (entry === false) return 'excluded';
	if (entry === undefined && !includesUnlisted) return 'unlisted';
	return 'covered';
}
