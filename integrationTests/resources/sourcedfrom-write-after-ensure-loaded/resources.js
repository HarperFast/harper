const { OtherA } = databases.db_a;
const { CacheB } = databases.db_b;

const INVALIDATED = 1;
const originBase = `http://127.0.0.1:${process.env.ORIGIN_PORT}`;

const parkedWaiters = new Map();
const originalTryLock = CacheB.primaryStore.tryLock;
CacheB.primaryStore.tryLock = function (key, onUnlocked) {
	const acquired = originalTryLock.call(this, key, onUnlocked);
	if (!acquired) parkedWaiters.set(key, (parkedWaiters.get(key) ?? 0) + 1);
	return acquired;
};

CacheB.sourcedFrom(
	class extends Resource {
		async get() {
			const id = this.getId();
			const response = await fetch(`${originBase}/item/${encodeURIComponent(id)}`);
			if (response.status === 404) return undefined;
			if (!response.ok) throw new Error(`Origin returned ${response.status}`);
			return response.json();
		}
		put() {}
	}
);

class CacheBWriter extends CacheB {
	async put(data, target) {
		await this.ensureLoaded();
		return super.put(data, target);
	}
}

async function checkpoint(name) {
	const response = await fetch(`${originBase}/checkpoint/${encodeURIComponent(name)}`);
	if (!response.ok) throw new Error(`Checkpoint ${name} failed with ${response.status}`);
}

export class Inspect extends Resource {
	static loadAsInstance = false;
	async get(target) {
		const id = target?.id;
		const store = CacheB.primaryStore;
		const path = store?.path || store?.rootStore?.path || null;
		const engine = typeof path === 'string' && path.endsWith('.mdb') ? 'lmdb' : 'rocksdb';
		if (!id) return { engine };
		const entry = store.getEntry(id);
		return {
			engine,
			exists: entry != null,
			value: entry?.value?.value ?? null,
			invalidated: Boolean(entry && entry.metadataFlags & INVALIDATED),
			version: entry?.version ?? null,
			hasLock: Boolean(store.hasLock(id)),
			parkedWaiters: parkedWaiters.get(id) ?? 0,
		};
	}
}

export class InvalidateB extends Resource {
	static loadAsInstance = false;
	async post(target) {
		const id = target?.id;
		await CacheB.invalidate(id, this.getContext());
		return { invalidated: id };
	}
}

export class StaleSnapshotMidFillPin extends Resource {
	static loadAsInstance = false;
	async post(_target, data) {
		const context = this.getContext();
		const { id, warmId, pinId } = data;
		await CacheB.get(warmId, context);
		await checkpoint(`${id}:after-snapshot`);
		const loading = CacheB.get(id, context);
		await checkpoint(`${id}:pin-now`);
		await CacheB.put(pinId, { value: 'pinned' }, context);
		const pinTimestamp = context.transaction?.timestamp ?? null;
		await checkpoint(`${id}:pinned`);
		const record = await loading;
		return { value: record?.value ?? null, pinTimestamp };
	}
}

export class CrossDbEnsureLoaded extends Resource {
	static loadAsInstance = false;
	async post(_target, data) {
		const context = this.getContext();
		const { id, otherId, warmId, writeValue, invalidateBeforeFetch } = data;
		await OtherA.put(otherId, { value: 'from-a' }, context);
		if (warmId) await CacheB.get(warmId, context);
		if (invalidateBeforeFetch) await checkpoint(`${id}:before-fetch`);
		if (writeValue !== undefined) {
			await CacheBWriter.put(id, { value: writeValue }, context);
			return { wrote: writeValue };
		}
		const record = await CacheB.get(id, context);
		return { value: record?.value ?? null };
	}
}

export class WaiterEnsureLoaded extends Resource {
	static loadAsInstance = false;
	async post(_target, data) {
		const context = this.getContext();
		const { id, warmId, writeValue } = data;
		await CacheB.get(warmId, context);
		await checkpoint(`${id}:wait-now`);
		await CacheBWriter.put(id, { value: writeValue }, context);
		return { wrote: writeValue };
	}
}

export class SingleDbEnsureLoaded extends Resource {
	static loadAsInstance = false;
	async post(_target, data) {
		const context = this.getContext();
		const { id, writeValue } = data;
		await CacheBWriter.put(id, { value: writeValue }, context);
		return { wrote: writeValue };
	}
}

export class RepeatColdPinned extends Resource {
	static loadAsInstance = false;
	async post(_target, data) {
		const context = this.getContext();
		const { id, pinId, writeValue } = data;
		await CacheB.put(pinId, { value: 'pinned' }, context);
		await CacheB.get(id, context);
		await checkpoint(`${id}:after-first-fill`);
		await CacheB.get(id, context);
		await CacheB.put(id, { value: writeValue }, context);
		return { wrote: writeValue };
	}
}
