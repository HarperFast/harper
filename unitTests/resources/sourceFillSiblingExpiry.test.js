require('../testUtils');
const assert = require('node:assert');
const { existsSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { createBlob, getFilePathForBlob } = require('#src/resources/blob');
const { getWorkerIndex, setMainIsWorker } = require('#js/server/threads/manageThreads');

const CACHE_EXPIRATION_S = 2;
const SOURCE_DEADLINE_MS = 2000;
const PAST_EXPIRY_MS = 2600;
const FAR_FUTURE_MS = 7 * 24 * 3600 * 1000;

describe('A source fill expires only the cache record it resolves', function () {
	this.timeout(20000);
	let previousMainIsWorker;
	let Cache, SourceDeadlineCache, SameKeyCache, Permanent, Longer;
	const sourceDeadlines = new Map();
	const explicitDeadlines = new Map();

	before(function () {
		previousMainIsWorker = getWorkerIndex() === 0;
		setupTestDBPath();
		setMainIsWorker(true);
		const cacheAttributes = [{ name: 'id', isPrimaryKey: true }, { name: 'name' }];
		Cache = table({
			table: 'SiblingExpiryCache',
			database: 'test',
			expiration: CACHE_EXPIRATION_S,
			eviction: 3600,
			attributes: cacheAttributes,
		});
		SourceDeadlineCache = table({
			table: 'SiblingExpirySourceDeadlineCache',
			database: 'test',
			expiration: 3600,
			eviction: 3600,
			attributes: cacheAttributes,
		});
		SameKeyCache = table({
			table: 'SiblingExpirySameKeyCache',
			database: 'test',
			eviction: 3600,
			attributes: cacheAttributes,
		});
		Permanent = table({
			table: 'SiblingExpiryPermanent',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }, { name: 'blob', type: 'Blob' }],
		});
		Longer = table({
			table: 'SiblingExpiryLonger',
			database: 'test',
			expiration: 3600,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }],
		});
		const siblingWritingSource = (setsExpiresAt) => ({
			async get(id, context) {
				if (setsExpiresAt) {
					const deadline = Date.now() + SOURCE_DEADLINE_MS;
					sourceDeadlines.set(id, deadline);
					context.expiresAt = deadline;
				}
				const blob = await createBlob(randomBytes(20000));
				await Permanent.put(`put-${id}`, { id: `put-${id}`, tag: 'put', blob }, context);
				await Permanent.patch(`patch-${id}`, { tag: 'patched' }, context);
				await Longer.put(`longer-${id}`, { id: `longer-${id}`, tag: 'longer' }, context);
				await Permanent.put(`copy-${id}`, { id: `copy-${id}`, tag: 'copy' }, { ...context });
				const explicitDeadline = Date.now() + FAR_FUTURE_MS;
				explicitDeadlines.set(id, explicitDeadline);
				await Permanent.put(
					`explicit-${id}`,
					{ id: `explicit-${id}`, tag: 'explicit' },
					{ ...context, expiresAt: explicitDeadline }
				);
				return { id, name: 'name ' + id };
			},
		});
		Cache.sourcedFrom(siblingWritingSource(false));
		SourceDeadlineCache.sourcedFrom(siblingWritingSource(true));
		SameKeyCache.sourcedFrom({
			async get(id, context) {
				const deadline = Date.now() + SOURCE_DEADLINE_MS;
				sourceDeadlines.set(id, deadline);
				context.expiresAt = deadline;
				const record = { id, name: 'written by the source' };
				await SameKeyCache.put(id, record, context);
				await SameKeyCache.put(`other-${id}`, { id: `other-${id}`, name: 'neighbor' }, context);
				return record;
			},
		});
	});

	after(function () {
		setMainIsWorker(previousMainIsWorker);
	});

	for (const setsExpiresAt of [false, true]) {
		it(`leaves sibling-table rows on their own expiry when the source ${setsExpiresAt ? 'sets' : 'does not set'} context.expiresAt`, async function () {
			const CacheTable = setsExpiresAt ? SourceDeadlineCache : Cache;
			const id = setsExpiresAt ? 'with-context' : 'no-context';
			await Permanent.put(`patch-${id}`, { id: `patch-${id}`, tag: 'original' });

			const cached = await CacheTable.get(id);
			assert.equal(cached.name, 'name ' + id);
			const putId = `put-${id}`;
			const longerId = `longer-${id}`;
			const explicitId = `explicit-${id}`;
			await waitFor(
				() =>
					CacheTable.primaryStore.getEntry(id) &&
					Permanent.primaryStore.getEntry(putId) &&
					Permanent.primaryStore.getEntry(explicitId) &&
					Permanent.primaryStore.getEntry(`copy-${id}`) &&
					Longer.primaryStore.getEntry(longerId) &&
					Permanent.primaryStore.getEntry(`patch-${id}`)?.value?.tag === 'patched'
			);

			const blobPath = getFilePathForBlob(Permanent.primaryStore.getEntry(putId).value.blob);
			assert.ok(blobPath && existsSync(blobPath), 'precondition: the blob is file-backed');
			if (setsExpiresAt)
				assert.equal(
					CacheTable.primaryStore.getEntry(id).expiresAt,
					sourceDeadlines.get(id),
					'the cache record takes the source deadline, not the table default'
				);

			await delay(PAST_EXPIRY_MS);

			const expiredCacheEntry = CacheTable.primaryStore.getEntry(id);
			assert.ok(!expiredCacheEntry || expiredCacheEntry.expiresAt < Date.now(), 'the cache record itself expires');
			for (const key of [putId, `patch-${id}`, `copy-${id}`]) {
				const entry = Permanent.primaryStore.getEntry(key);
				assert.ok(entry?.expiresAt == undefined || entry.expiresAt < 0, `${key} keeps no expiry`);
				assert.ok(await Permanent.get(key), `${key} is still readable`);
			}
			assert.ok(existsSync(blobPath), 'the sibling row keeps its blob file');
			const longerEntry = Longer.primaryStore.getEntry(longerId);
			assert.ok(
				longerEntry.expiresAt > Date.now() + 1800 * 1000,
				'a sibling with its own expiration keeps it instead of the cache record expiry'
			);
			assert.ok(await Longer.get(longerId), `${longerId} is still readable`);
			assert.equal(
				Permanent.primaryStore.getEntry(explicitId).expiresAt,
				explicitDeadlines.get(id),
				'a sibling write given its own expiresAt keeps it'
			);
		});
	}

	it('still gives the source deadline to a write of the key being filled', async function () {
		const id = 'same-key';
		await SameKeyCache.get(id);
		await waitFor(() => SameKeyCache.primaryStore.getEntry(id)?.expiresAt != undefined);
		assert.equal(SameKeyCache.primaryStore.getEntry(id).expiresAt, sourceDeadlines.get(id));
		await waitFor(() => SameKeyCache.primaryStore.getEntry(`other-${id}`));
		const neighbor = SameKeyCache.primaryStore.getEntry(`other-${id}`);
		assert.ok(
			neighbor.expiresAt == undefined || neighbor.expiresAt < 0,
			'another key of the table takes no source deadline'
		);
	});
});
