/**
 * Reclaims the blob files decode minted for a record the leading-duplicate fast-skip dropped. Every taker of a
 * minted blob holds a claim and each skipped record releases its own; a file goes only once its save has settled,
 * every claim is released, and its transfer can no longer hand it to another record.
 */

interface TrackedBlob {
	stream: object;
	streamKey: string;
	claims: number;
	releases: number;
	settled: boolean;
}

interface SkippedBlobReclaimer<B extends object> {
	track(blob: B, stream: object, streamKey: string): void;
	claim(blob: B): void;
	release(blob: B): void;
	settled(blob: B): void;
	/** Re-check reclaims that were waiting for their transfer to retire. */
	sweep(): void;
}

export function createSkippedBlobReclaimer<B extends object>(
	reclaim: (blob: B) => void,
	onReclaimError: (blob: B, error: unknown) => void,
	transferRetired: (stream: object, streamKey: string) => boolean
): SkippedBlobReclaimer<B> {
	const tracked = new WeakMap<B, TrackedBlob>();
	const awaitingRetirement = new Set<B>();
	function reclaimIfUnheld(blob: B, state: TrackedBlob) {
		if (!state.settled || state.releases < state.claims) {
			awaitingRetirement.delete(blob);
			return;
		}
		// A save that failed before its transfer's final chunk leaves the destroyed stream registered, still able to
		// hand this blob to a later record: that record must adopt the failed save, not a deleted file.
		if (!transferRetired(state.stream, state.streamKey)) {
			awaitingRetirement.add(blob);
			return;
		}
		awaitingRetirement.delete(blob);
		tracked.delete(blob);
		try {
			reclaim(blob);
		} catch (error) {
			onReclaimError(blob, error);
		}
	}
	return {
		track(blob, stream, streamKey) {
			tracked.set(blob, { stream, streamKey, claims: 1, releases: 0, settled: false });
		},
		claim(blob) {
			const state = tracked.get(blob);
			if (state) state.claims++;
		},
		release(blob) {
			const state = tracked.get(blob);
			if (!state) return;
			state.releases++;
			reclaimIfUnheld(blob, state);
		},
		settled(blob) {
			const state = tracked.get(blob);
			if (!state) return;
			state.settled = true;
			reclaimIfUnheld(blob, state);
		},
		sweep() {
			for (const blob of awaitingRetirement) reclaimIfUnheld(blob, tracked.get(blob)!);
		},
	};
}
