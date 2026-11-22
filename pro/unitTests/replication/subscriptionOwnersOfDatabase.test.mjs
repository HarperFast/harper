/**
 * `subscriptionOwnersOfDatabase` tells the main thread which workers hold a database's (peer, database)
 * subscription connections, so `repair_blob_data` can sweep where those connections are (harper-pro#684).
 */

import { expect } from 'chai';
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
		expect(subscriptionOwnersOfDatabase('data', [w1, w2, w3], map)).to.deep.equal([w1, w2]);
		expect(subscriptionOwnersOfDatabase('other', [w1, w2, w3], map)).to.deep.equal([w3]);
	});

	it('skips a dead owner and an unsubscribed entry', () => {
		const map = makeMap({
			'wss://a': { data: { worker: w1 } },
			'wss://b': { data: { worker: w2, unsubscribed: true } },
			'wss://c': { data: { worker: w3 } },
		});
		expect(subscriptionOwnersOfDatabase('data', [w1, w2], map)).to.deep.equal([w1]);
	});

	it('is empty in single-thread mode, where entries have no worker', () => {
		const map = makeMap({ 'wss://a': { data: { worker: undefined } } });
		expect(subscriptionOwnersOfDatabase('data', [], map)).to.deep.equal([]);
		expect(subscriptionOwnersOfDatabase('missing', [w1], map)).to.deep.equal([]);
	});
});
