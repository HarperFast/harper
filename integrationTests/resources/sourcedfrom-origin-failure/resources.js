const { OriginCache, HangingOriginCache } = tables;

const burstWaiters = Number(process.env.ORIGIN_FAILURE_BURST_WAITERS);
const parked = new Map();
const held = new Set();
for (const Table of [OriginCache, HangingOriginCache]) {
	const { primaryStore } = Table;
	const tryLock = primaryStore.tryLock;
	primaryStore.tryLock = function (key, onUnlocked) {
		const acquired = tryLock.call(this, key, onUnlocked);
		if (!acquired) parked.set(key, (parked.get(key) ?? 0) + 1);
		return acquired;
	};
}
async function holdFirstCall(id) {
	if (!id.startsWith('burst-') || held.has(id)) return;
	held.add(id);
	const deadline = Date.now() + 5_000;
	while ((parked.get(id) ?? 0) < burstWaiters) {
		if (Date.now() > deadline)
			throw new Error(`only ${parked.get(id) ?? 0} of ${burstWaiters} reads parked on the record lock`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
const origin = {
	async get(id, context) {
		await holdFirstCall(id);
		const response = await fetch(`http://127.0.0.1:${process.env.ORIGIN_FAILURE_PORT}/item/${encodeURIComponent(id)}`, {
			headers: { 'x-origin-user': context.requestContext.headers.get('x-origin-user') ?? '' },
		});
		if (!response.ok) {
			const body = await response.text();
			const error = Object.assign(new Error(`The origin answered ${response.status}: ${body}`), {
				statusCode: response.status,
			});
			if (response.status === 405) Object.assign(error, { method: 'get', allow: ['get', 'put'] });
			throw error;
		}
		return response.json();
	},
};
OriginCache.sourcedFrom(origin);
HangingOriginCache.sourcedFrom(origin, { timeout: Number(process.env.ORIGIN_FAILURE_TIMEOUT) });
