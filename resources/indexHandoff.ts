import { RocksDatabase } from '@harperfast/rocksdb-js';

/**
 * What an index store handle knows about the contents of its store (DESIGN.md in indexes/, "An index build
 * that starts from nothing"). Each field is this thread's own; only `clearedBuild` is shared.
 */
export interface IndexHandleState {
	/** The structural options the handle was opened under; a store written under others must not reach it. */
	definition?: string;
	indexFormat?: string;
	buildId?: string;
	/** The store still holds what the claimed build is about to clear. */
	awaitingClear?: boolean;
	/** The `indexEpoch` from which a transaction may use this handle. */
	changedAt?: number;
	isIndexing?: boolean;
	name?: string;
	rootStore?: any;
	clearedBuild?: BigUint64Array;
}

/**
 * Advances whenever a handle on this thread is replaced, fenced or admitted, so a transaction that recorded it
 * at its snapshot can tell whether its index entries were staged for the store as it is now.
 */
export let indexEpoch = 0;

function clearedBuildOf(index: IndexHandleState): BigUint64Array {
	return (index.clearedBuild ??= new BigUint64Array(
		index.rootStore.getUserSharedBuffer(`index-cleared-build:${index.name}`, new ArrayBuffer(8))
	));
}

/** Admits the handles of `buildId`: every thread that reloads from here on finds the store ready. */
export function publishClearedBuild(index: IndexHandleState, buildId: string): void {
	Atomics.store(clearedBuildOf(index), 0, BigInt(`0x${buildId}`));
}

function awaitsClear(index: IndexHandleState, descriptor: any): boolean {
	// A checkpoint is only written past the clear, and a build that has none starts by clearing.
	if (!descriptor.indexingPID || descriptor.lastIndexedKey != null) return false;
	if (!(index.rootStore instanceof RocksDatabase)) return false;
	const { indexingBuildId } = descriptor;
	return !indexingBuildId || Atomics.load(clearedBuildOf(index), 0) !== BigInt(`0x${indexingBuildId}`);
}

export function indexHandleSuperseded(index: IndexHandleState, definition: string, indexFormat?: string): boolean {
	return (
		index.definition !== definition ||
		(indexFormat != null && index.indexFormat != null && index.indexFormat !== indexFormat)
	);
}

/** Brings a handle in line with its catalog row. `previous` is the handle it takes over from on this thread. */
export function adoptIndexDescriptor(
	index: IndexHandleState,
	descriptor: any,
	previous: IndexHandleState | undefined = index
): void {
	const awaitingClear = awaitsClear(index, descriptor);
	const buildId = descriptor.indexingBuildId ?? previous?.buildId;
	const changed =
		!previous ||
		indexHandleSuperseded(previous, index.definition, index.indexFormat) ||
		Boolean(previous.awaitingClear) !== awaitingClear ||
		previous.buildId !== buildId;
	index.changedAt = changed ? ++indexEpoch : previous.changedAt;
	index.awaitingClear = awaitingClear;
	index.buildId = buildId;
	index.isIndexing = Boolean(descriptor.indexingPID);
}

/** Whether `store`'s table has an index whose entries a transaction from `epoch` staged for other contents. */
export function indexesChangedSince(store: any, epoch: number): boolean {
	const indexStores: Record<string, IndexHandleState> | undefined = store?.indexStores;
	for (const name in indexStores) if (indexStores[name].changedAt > epoch) return true;
	return false;
}
