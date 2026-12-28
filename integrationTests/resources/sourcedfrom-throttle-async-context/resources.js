import { getContext } from 'harper';

const { CachedItem, SideWrite } = tables;

CachedItem.sourcedFrom({
	async get(id, sourceContext) {
		const ambient = getContext();
		const ambientUser = ambient?.requestContext?.user?.username ?? null;
		const paramUser = sourceContext?.requestContext?.user?.username ?? null;

		if (String(id).startsWith('fail-')) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			throw new Error(`intentional source failure for ${id}`);
		}

		// No explicit context on purpose: must join this fill's own transaction.
		await SideWrite.put({
			id: String(id),
			caller: paramUser,
			ambientUser,
		});

		return {
			id: String(id),
			value: `loaded-${id}`,
			contextUser: ambientUser,
			paramUser,
		};
	},
});

export class DeterministicOverlap extends Resource {
	allowRead(user) {
		return Boolean(user?.role?.permission?.super_user);
	}

	async get() {
		const specs = [
			{ id: 'fail-sync-0', username: 'throttle_alice', shouldFail: true },
			{ id: 's-bob-0', username: 'throttle_bob', shouldFail: false },
			{ id: 's-alice-1', username: 'throttle_alice', shouldFail: false },
			{ id: 's-bob-2', username: 'throttle_bob', shouldFail: false },
			{ id: 's-alice-3', username: 'throttle_alice', shouldFail: false },
		];
		// Start all misses synchronously in one turn so every call after the first queues in throttle().
		const promises = specs.map((spec) => CachedItem.get(spec.id, { user: { username: spec.username } }));
		const settled = await Promise.allSettled(promises);
		return specs.map((spec, index) => {
			const outcome = settled[index];
			if (outcome.status === 'rejected') {
				return { ...spec, status: 'rejected', error: outcome.reason?.message ?? String(outcome.reason) };
			}
			const record = outcome.value;
			return {
				...spec,
				status: 'fulfilled',
				contextUser: record?.contextUser ?? null,
				paramUser: record?.paramUser ?? null,
			};
		});
	}
}
