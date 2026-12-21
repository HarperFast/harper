require('../testUtils');
const assert = require('node:assert');
const { existsSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { createBlob, getFilePathForBlob } = require('#src/resources/blob');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');

const CACHE_EXPIRATION_S = 1;
const PAST_EXPIRY_MS = CACHE_EXPIRATION_S * 1000 + 300;

describe('A source fill expires only the cache record it resolves', function () {
	this.timeout(20000);
	let Cache, SourceDeadlineCache, Permanent, Longer;

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		Cache = table({
			table: 'SiblingExpiryCache',
			database: 'test',
			expiration: CACHE_EXPIRATION_S,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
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
		SourceDeadlineCache = table({
			table: 'SiblingExpirySourceDeadlineCache',
			database: 'test',
			expiration: 3600,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		const siblingWritingSource = (setsExpiresAt) => ({
			async get(id, context) {
				if (setsExpiresAt) context.expiresAt = Date.now() + CACHE_EXPIRATION_S * 1000;
				const blob = await createBlob(randomBytes(20000)); // over the file-storage threshold
				await Permanent.put(`put-${id}`, { id: `put-${id}`, tag: 'put', blob }, context);
				await Permanent.patch(`patch-${id}`, { tag: 'patched' }, context);
				await Longer.put(`longer-${id}`, { id: `longer-${id}`, tag: 'longer' }, context);
				return { id, name: 'name ' + id };
			},
		});
		Cache.sourcedFrom(siblingWritingSource(false));
		SourceDeadlineCache.sourcedFrom(siblingWritingSource(true));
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
			await waitFor(() => Permanent.primaryStore.getEntry(putId) && Longer.primaryStore.getEntry(longerId));
			await waitFor(() => Permanent.primaryStore.getEntry(`patch-${id}`)?.value?.tag === 'patched');

			const blobPath = getFilePathForBlob(Permanent.primaryStore.getEntry(putId).value.blob);
			assert.ok(blobPath && existsSync(blobPath), 'precondition: the blob is file-backed');
			const cacheEntry = CacheTable.primaryStore.getEntry(id);
			assert.ok(cacheEntry.expiresAt > Date.now() - 1, 'precondition: the cache record carries a live expiry');

			await delay(PAST_EXPIRY_MS);

			const expiredCacheEntry = CacheTable.primaryStore.getEntry(id);
			assert.ok(!expiredCacheEntry || expiredCacheEntry.expiresAt < Date.now(), 'the cache record itself expires');
			for (const key of [putId, `patch-${id}`]) {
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
		});
	}
});
