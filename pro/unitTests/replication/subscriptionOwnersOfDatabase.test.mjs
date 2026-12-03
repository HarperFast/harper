import assert from 'node:assert';
import { subscriptionOwnersOfDatabase } from '#src/pro/replication/subscriptionManager';

function makeMap(spec) {
	const map = new Map();
	for (const [url, dbs] of Object.entries(spec)) map.set(url, new Map(Object.entries(dbs)));
	return map;
}

describe('subscriptionOwnersOfDatabase', () => {
	const w1 = { threadId: 1 };
	const w2 = { threadId: 2 };
	const w3 = { threadId: 3 };

	it('returns every live worker that owns a peer subscription for the database, each once', () => {
		const map = makeMap({
			'wss://a': { data: { worker: w1 }, other: { worker: w3 } },
			'wss://b': { data: { worker: w2 } },
			'wss://c': { data: { worker: w1 } },
		});
		assert.deepStrictEqual(subscriptionOwnersOfDatabase('data', [w1, w2, w3], map), [w1, w2]);
		assert.deepStrictEqual(subscriptionOwnersOfDatabase('other', [w1, w2, w3], map), [w3]);
	});

	it('skips a dead owner and an unsubscribed entry', () => {
		const map = makeMap({
			'wss://a': { data: { worker: w1 } },
			'wss://b': { data: { worker: w2, unsubscribed: true } },
			'wss://c': { data: { worker: w3 } },
		});
		assert.deepStrictEqual(subscriptionOwnersOfDatabase('data', [w1, w2], map), [w1]);
	});

	it('is empty in single-thread mode, where entries have no worker', () => {
		const map = makeMap({ 'wss://a': { data: { worker: undefined } } });
		assert.deepStrictEqual(subscriptionOwnersOfDatabase('data', [], map), []);
		assert.deepStrictEqual(subscriptionOwnersOfDatabase('missing', [w1], map), []);
	});
});
