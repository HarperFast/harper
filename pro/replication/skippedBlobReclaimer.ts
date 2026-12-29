// Why a skipped record's minted blob is reclaimed by claim count: replication/DESIGN.md, non-obvious behavior 8.

interface TrackedBlob<G> {
	generation: G;
	stream: object;
	streamKey: string;
	claims: number;
	releases: number;
	settled: boolean;
}

export interface SkippedBlobReclaimer<B extends object, G> {
	track(blob: B, stream: object, streamKey: string, generation: G): void;
	claim(blob: B): void;
	release(blob: B): void;
	settled(blob: B): void;
	sweep(): void;
}

export function createSkippedBlobReclaimer<B extends object, G>(
	reclaim: (blob: B, generation: G) => void,
	onReclaimError: (blob: B, error: unknown) => void,
	transferRetired: (stream: object, streamKey: string) => boolean
): SkippedBlobReclaimer<B, G> {
	const tracked = new WeakMap<B, TrackedBlob<G>>();
	const awaitingRetirement = new Set<B>();
	function reclaimIfUnheld(blob: B, state: TrackedBlob<G>) {
		if (!state.settled || state.releases < state.claims) {
			awaitingRetirement.delete(blob);
			return;
		}
		if (!transferRetired(state.stream, state.streamKey)) {
			awaitingRetirement.add(blob);
			return;
		}
		awaitingRetirement.delete(blob);
		tracked.delete(blob);
		try {
			reclaim(blob, state.generation);
		} catch (error) {
			onReclaimError(blob, error);
		}
	}
	return {
		track(blob, stream, streamKey, generation) {
			tracked.set(blob, { generation, stream, streamKey, claims: 1, releases: 0, settled: false });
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
