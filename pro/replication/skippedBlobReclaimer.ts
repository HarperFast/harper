/**
 * Reclaims the blob files the replication receive path minted for a record the leading-duplicate fast-skip then
 * dropped. Decode saves a record's blobs before the skip decision is made, and nothing commits a reference to a
 * skipped record's files, so without this every blob-carrying record in a resume tail leaves one file behind.
 *
 * Live transfers are keyed by the source file id, so a later record carrying the same source file while the
 * transfer is in flight gets the same minted blob back. Every taker holds a claim and each skipped record
 * releases its own; a blob is reclaimed only once its save has settled and every claim is released, so a file
 * an applied record or a fetch took is never touched. Untracked blobs (an in-place repair target, a mint outside
 * a resume window) are ignored.
 */

export interface ReclaimableStream<B> {
	blob?: B;
}

interface TrackedBlob<B> {
	stream: ReclaimableStream<B>;
	claims: number;
	releases: number;
	settled: boolean;
}

export interface SkippedBlobReclaimer<B extends object> {
	/** `receiveBlobs` minted `blob` from `stream`; the minting record holds the first claim. */
	track(blob: B, stream: ReclaimableStream<B>): void;
	/** Another `receiveBlobs` call returned the same minted blob. */
	claim(blob: B): void;
	/** The fast-skip dropped one record holding a claim on `blob`. */
	release(blob: B): void;
	/** The blob's save settled, either way. */
	settled(blob: B): void;
}

export function createSkippedBlobReclaimer<B extends object>(
	reclaim: (blob: B) => void,
	onReclaimError: (blob: B, error: unknown) => void
): SkippedBlobReclaimer<B> {
	const tracked = new WeakMap<B, TrackedBlob<B>>();
	function reclaimIfUnheld(blob: B, state: TrackedBlob<B>) {
		if (!state.settled || state.releases < state.claims) return;
		tracked.delete(blob);
		// A failed save can leave its destroyed stream registered until the transfer's final chunk; a record
		// arriving meanwhile must mint a fresh blob from it rather than adopt this condemned one.
		if (state.stream.blob === blob) state.stream.blob = undefined;
		try {
			reclaim(blob);
		} catch (error) {
			onReclaimError(blob, error);
		}
	}
	return {
		track(blob, stream) {
			tracked.set(blob, { stream, claims: 1, releases: 0, settled: false });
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
	};
}
