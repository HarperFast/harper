'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { INVALIDATED, setSourceFillLockTimeoutForTesting } = require('#src/resources/Table');
const { timestampBelow } = require('#src/resources/originClosedFloor');
const { setTimeout: delay } = require('node:timers/promises');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

describe('Write after ensureLoaded() on a caching table', function () {
	let Target, OtherDb, sourceGets, reportLastModified, sourceGate, sourceStarted, sourceValue, keepFailurePrivate;
	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		OtherDb = table({
			database: 'write_after_ensure_loaded_other',
			table: 'Other',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'value', indexed: true },
			],
		});
		Target = table({
			database: 'write_after_ensure_loaded',
			table: 'Target',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'value', indexed: true },
			],
		});
		Target.sourcedFrom(
			class extends Resource {
				async get() {
					sourceGets++;
					if (reportLastModified) this.getContext().lastModified = Date.now() + 5;
					if (keepFailurePrivate) this.getContext().noCacheStore = true;
					const value = sourceValue;
					if (sourceGate) {
						sourceStarted();
						await sourceGate;
					}
					return { id: this.getId(), value };
				}
				put() {}
			},
			// no deadline: the overlapping-fills test relies on the fill lock tenure releasing the record
			{ timeout: 0 }
		);
	});

	beforeEach(function () {
		sourceGets = 0;
		reportLastModified = false;
		keepFailurePrivate = false;
		sourceGate = undefined;
		sourceValue = 7;
	});

	// the fill holds the record lock until its background commit settles
	async function settledEntry(id) {
		await waitFor(() => !Target.primaryStore.hasLock(id));
		return Target.primaryStore.getEntry(id);
	}

	async function settledValue(id) {
		return (await settledEntry(id)).value.value;
	}

	function separateTxn(fn) {
		return transaction({}, (txn) => fn(txn.getContext()));
	}

	function writerAfterLoad(beforeWrite, load = (resource) => resource.ensureLoaded()) {
		return class extends Target {
			async put(data, target) {
				await load(this);
				if (beforeWrite) await beforeWrite(this.getId());
				return super.put(data, target);
			}
		};
	}

	it('keeps a write made right after the fill started', async function () {
		await writerAfterLoad().put('immediate', { value: 8 });
		assert.equal(sourceGets, 1);
		assert.equal(await settledValue('immediate'), 8);
		assert.equal((await Target.get('immediate')).value, 8);
	});

	it('keeps a write made after the fill committed', async function () {
		await writerAfterLoad(async (id) => {
			await waitFor(() => !Target.primaryStore.hasLock(id));
			assert.equal(Target.primaryStore.getEntry(id).value.value, 7);
		}).put('after-fill', { value: 8 });
		assert.equal(await settledValue('after-fill'), 8);
		assert.equal((await Target.get('after-fill')).value, 8);
	});

	it('keeps a write over a fill whose source reports its own version', async function () {
		reportLastModified = true;
		await writerAfterLoad().put('reported', { value: 8 });
		assert.equal(await settledValue('reported'), 8);
	});

	it('keeps a write over a fill that refreshes an invalidated record', async function () {
		await Target.put('invalidated', { value: 1 });
		await Target.invalidate('invalidated');
		const invalidatedVersion = Target.primaryStore.getEntry('invalidated').version;
		await writerAfterLoad().put('invalidated', { value: 8 });
		assert.equal(sourceGets, 1);
		assert.equal(await settledValue('invalidated'), 8);
		assert.ok(Target.primaryStore.getEntry('invalidated').version > invalidatedVersion);
	});

	it('keeps a write made after the transaction already wrote another record', async function () {
		const context = {};
		await transaction(context, async () => {
			await Target.put('earlier', { value: 1 }, context);
			await writerAfterLoad().put('later', { value: 8 }, context);
		});
		assert.equal(await settledValue('later'), 8);
		assert.equal(await settledValue('earlier'), 1);
	});

	it("keeps a write made after waiting on another request's fill", async function () {
		// the source gate waits on the other request, so a regression that never starts it fails rather than hangs
		this.timeout(30_000);
		await Target.get('warm');
		await settledValue('warm');
		let releaseSource, otherRequest;
		sourceGate = new Promise((resolve) => (releaseSource = resolve));
		const fetching = new Promise((resolve) => (sourceStarted = resolve));
		try {
			await writerAfterLoad(undefined, async (resource) => {
				await Target.get('warm', resource.getContext());
				const other = {};
				otherRequest = transaction(other, () => Target.get('waited', other));
				await fetching;
				const waiting = resource.ensureLoaded();
				releaseSource();
				await waiting;
			}).put('waited', { value: 8 });
		} finally {
			releaseSource();
			await otherRequest;
		}
		assert.equal(sourceGets, 2);
		assert.equal(await settledValue('waited'), 8);
	});

	for (const shared of [true, false])
		it(`keeps a write made after waiting on a failed fill that ${shared ? 'shares its failure' : 'keeps its failure to itself'} and receiving the stale record`, async function () {
			this.timeout(30_000);
			const id = 'stale-waited-' + shared;
			await Target.get('warm');
			await settledValue('warm');
			await Target.put(id, { value: 1 }, { expiresAt: 1 });
			let failSource, otherRequest;
			sourceGate = new Promise((resolve, reject) => {
				failSource = () => reject(Object.assign(new Error('down'), { statusCode: 503 }));
			});
			sourceGate.catch(() => {});
			const fetching = new Promise((resolve) => (sourceStarted = resolve));
			keepFailurePrivate = !shared;
			sourceGets = 0;
			try {
				await transaction({ staleIfError: true }, async (txn) => {
					const context = txn.getContext();
					await Target.get('warm', context);
					otherRequest = Target.get(id).catch((error) => error);
					await fetching;
					const waiting = Target.get(id, context);
					// committed after this transaction's first read, so its version is above the transaction's clock
					await separateTxn((other) => Target.put(id, { value: 2 }, { ...other, expiresAt: 1 }));
					failSource();
					assert.equal((await waiting).value, 2);
					await Target.put(id, { value: 8 }, context);
				});
			} finally {
				failSource();
				await otherRequest;
			}
			assert.equal(sourceGets, shared ? 1 : 2);
			assert.equal(await settledValue(id), 8);
		});

	it('keeps a write when the transaction writes another record while its fill is in flight', async function () {
		this.timeout(30_000);
		await Target.get('warm');
		await settledValue('warm');
		let releaseSource;
		sourceGate = new Promise((resolve) => (releaseSource = resolve));
		const fetching = new Promise((resolve) => (sourceStarted = resolve));
		try {
			await writerAfterLoad(undefined, async (resource) => {
				await Target.get('warm', resource.getContext());
				const loading = resource.ensureLoaded();
				await fetching;
				sourceGate = undefined;
				await Target.put('pinned-other', { value: 1 }, resource.getContext());
				releaseSource();
				await loading;
			}).put('pinned-mid-fill', { value: 8 });
		} finally {
			releaseSource();
		}
		assert.equal(await settledValue('pinned-mid-fill'), 8);
		assert.equal(await settledValue('pinned-other'), 1);
	});

	async function fillAfterFirstRead(id, context) {
		await Target.get('warm', context);
		assert.equal((await Target.get(id)).value, 7);
		assert.equal(await settledValue(id), 7);
		sourceValue = 9;
		assert.equal((await Target.get(id, context)).value, 9);
	}

	it("caches a fill over one another request committed after this transaction's first read", async function () {
		const context = {};
		await transaction(context, () => fillAfterFirstRead('successive', context));
		assert.equal(await settledValue('successive'), 9);
	});

	it("keeps a write made after a fill over one committed after this transaction's first read", async function () {
		const context = {};
		await transaction(context, async () => {
			await fillAfterFirstRead('successive-write', context);
			await Target.put('successive-write', { value: 8 }, context);
		});
		assert.equal(await settledValue('successive-write'), 8);
	});

	it('keeps a write made after a fill over one committed since, when the transaction already wrote', async function () {
		const context = {};
		await transaction(context, async () => {
			await Target.put('successive-earlier', { value: 1 }, context);
			await fillAfterFirstRead('successive-written', context);
			await Target.put('successive-written', { value: 8 }, context);
		});
		assert.equal(await settledValue('successive-written'), 8);
	});

	it('keeps a write over a refresh fill that loses to one committed after its first read', async function () {
		await Target.put('successive-refresh', { value: 1 });
		await Target.invalidate('successive-refresh');
		const context = {};
		await transaction(context, async () => {
			await Target.get('warm', context);
			assert.equal((await Target.get('successive-refresh')).value, 7);
			assert.equal(await settledValue('successive-refresh'), 7);
			sourceValue = 9;
			assert.equal((await Target.get('successive-refresh', context)).value, 9);
			await Target.put('successive-refresh', { value: 8 }, context);
		});
		assert.equal(await settledValue('successive-refresh'), 8);
	});

	it('keeps the newer of two overlapping fills when the newer one has the older clock', async function () {
		this.timeout(30_000);
		let releaseSource, olderFetch;
		try {
			await Target.get('warm');
			await settledValue('warm');
			sourceGate = new Promise((resolve) => (releaseSource = resolve));
			const fetching = new Promise((resolve) => (sourceStarted = resolve));
			sourceValue = 1;
			const context = {};
			await transaction(context, async () => {
				await Target.getResource('warm', context); // sets this transaction's clock before the other fetch
				const other = {};
				// settledValue() reads a released lock as a landed commit, so only the older fill may lose its lock early
				setSourceFillLockTimeoutForTesting(50);
				olderFetch = transaction(other, () => Target.get('overlapped', other));
				await fetching;
				setSourceFillLockTimeoutForTesting(undefined);
				sourceGate = undefined;
				sourceValue = 2;
				await waitFor(() => !Target.primaryStore.hasLock('overlapped'), {
					message: "the older fill kept 'overlapped' locked past its 50 ms tenure",
				});
				assert.equal((await Target.get('overlapped', context)).value, 2);
			});
			releaseSource();
			await olderFetch;
			// a discarded older fill leaves nothing to wait for, so watch for it landing instead
			assert.equal(await settledValue('overlapped'), 2);
			for (const end = Date.now() + 300; Date.now() < end; await delay(10))
				assert.equal(Target.primaryStore.getEntry('overlapped').value.value, 2);
		} finally {
			setSourceFillLockTimeoutForTesting(undefined);
			releaseSource?.();
			await olderFetch?.catch(() => {});
		}
	});

	it('still caches a fill made by a plain read', async function () {
		assert.equal((await Target.get('read-only')).value, 7);
		assert.equal(await settledValue('read-only'), 7);
		assert.equal((await Target.get('read-only')).value, 7);
		assert.equal(sourceGets, 1);
	});

	it('caches a fill over a concurrent invalidation when a stale-snapshot transaction pins its clock mid-fill', async function () {
		this.timeout(30_000);
		await Target.get('warm');
		await settledValue('warm');
		sourceGets = 0;
		let releaseSource;
		sourceGate = new Promise((resolve) => (releaseSource = resolve));
		const fetching = new Promise((resolve) => (sourceStarted = resolve));
		sourceValue = 9;
		try {
			const context = {};
			await transaction(context, async () => {
				await Target.get('warm', context);
				await separateTxn((other) => Target.put('stale-inv', { value: 1 }, other));
				await separateTxn((other) => Target.invalidate('stale-inv', other));
				assert.ok(Target.primaryStore.getEntry('stale-inv').metadataFlags & INVALIDATED);
				const loading = Target.get('stale-inv', context);
				await fetching;
				sourceGate = undefined;
				const invalidatedEntry = Target.primaryStore.getEntry('stale-inv');
				assert.ok(invalidatedEntry.metadataFlags & INVALIDATED);
				await Target.put('stale-inv-pin', { value: 2 }, context);
				if (!isLMDB)
					assert.ok(
						context.transaction.timestamp > 0 && context.transaction.timestamp < invalidatedEntry.version,
						'the pin must precede the invalidation, or the committed-version probe is not exercised'
					);
				releaseSource();
				assert.equal((await loading).value, 9);
			});
		} finally {
			releaseSource();
		}
		const entry = await settledEntry('stale-inv');
		assert.equal(Boolean(entry.metadataFlags & INVALIDATED), false);
		assert.equal(entry.value.value, 9);
		assert.equal((await Target.get('stale-inv')).value, 9);
		assert.equal(sourceGets, 1);
	});

	it('keeps a write over an uncapped fill when the record that lifted its cap is removed before the fill commits', async function () {
		if (isLMDB) return this.skip();
		this.timeout(30_000);
		// an embed hook is the one await between a fill resolving and its write being staged
		let embedGate, embedStarted;
		const Embedded = table({
			database: 'write_after_ensure_loaded',
			table: 'Embedded',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'value' },
				{ name: 'embedding', type: 'Array', embed: { source: 'value', model: 'default' } },
			],
		});
		Embedded.setEmbedAttribute('embedding', async () => {
			if (embedGate) {
				embedStarted();
				await embedGate;
			}
			return [1];
		});
		Embedded.sourcedFrom(
			class extends Resource {
				async get() {
					if (sourceGate) {
						sourceStarted();
						await sourceGate;
					}
					return { id: this.getId(), value: 9 };
				}
				put() {}
			}
		);
		const store = Embedded.primaryStore;
		await Embedded.get('warm');
		await waitFor(() => !store.hasLock('warm'));
		let releaseSource, releaseEmbed;
		sourceGate = new Promise((resolve) => (releaseSource = resolve));
		const fetching = new Promise((resolve) => (sourceStarted = resolve));
		try {
			const context = {};
			await transaction(context, async () => {
				await Embedded.get('warm', context);
				await separateTxn((other) => Embedded.put('removed', { value: 1 }, other));
				const loading = Embedded.get('removed', context);
				await fetching;
				sourceGate = undefined;
				await Embedded.put('removed-pin', { value: 2 }, context);
				const pin = context.transaction.timestamp;
				assert.ok(pin > 0 && pin < store.getEntry('removed').version);
				embedGate = new Promise((resolve) => (releaseEmbed = resolve));
				const embedding = new Promise((resolve) => (embedStarted = resolve));
				releaseSource();
				const loaded = await loading;
				assert.equal(loaded.value, 9);
				assert.ok(loaded.getUpdatedTime() > pin);
				await embedding;
				embedGate = undefined;
				assert.equal(store.getEntry('removed').value.value, 1);
				store.removeSync('removed');
				releaseEmbed();
				await waitFor(() => !store.hasLock('removed'));
				assert.equal(store.getEntry('removed'), undefined);
				await Embedded.put('removed', { value: 8 }, context);
			});
		} finally {
			sourceGate = embedGate = undefined;
			releaseSource();
			releaseEmbed?.();
		}
		assert.equal(store.getEntry('removed').value.value, 8);
	});

	it('caches a fresher fill over an earlier concurrent put when a stale-snapshot transaction pins its clock mid-fill', async function () {
		this.timeout(30_000);
		await Target.get('warm');
		await settledValue('warm');
		let releaseSource;
		sourceGate = new Promise((resolve) => (releaseSource = resolve));
		const fetching = new Promise((resolve) => (sourceStarted = resolve));
		sourceValue = 9;
		try {
			const context = {};
			await transaction(context, async () => {
				await Target.get('warm', context);
				await separateTxn((other) => Target.put('stale-older-put', { value: 1 }, other));
				assert.equal(Target.primaryStore.getEntry('stale-older-put').value.value, 1);
				const loading = Target.get('stale-older-put', context);
				await fetching;
				sourceGate = undefined;
				const concurrentEntry = Target.primaryStore.getEntry('stale-older-put');
				assert.equal(concurrentEntry.value.value, 1);
				await Target.put('stale-older-put-pin', { value: 2 }, context);
				if (!isLMDB)
					assert.ok(
						context.transaction.timestamp > 0 && context.transaction.timestamp < concurrentEntry.version,
						'the pin must precede the concurrent put, or the committed-version probe is not exercised'
					);
				releaseSource();
				assert.equal((await loading).value, 9);
			});
		} finally {
			releaseSource();
		}
		const entry = await settledEntry('stale-older-put');
		assert.equal(Boolean(entry.metadataFlags & INVALIDATED), false);
		assert.equal(entry.value.value, 9);
	});

	it('keeps a concurrent newer put committed during the source call when the requester pins its clock mid-fill', async function () {
		this.timeout(30_000);
		await Target.get('warm');
		await settledValue('warm');
		let releaseSource;
		sourceGate = new Promise((resolve) => (releaseSource = resolve));
		const fetching = new Promise((resolve) => (sourceStarted = resolve));
		sourceValue = 7;
		try {
			const context = {};
			await transaction(context, async () => {
				await Target.get('warm', context);
				const loading = Target.get('stale-newer-put', context);
				await fetching;
				sourceGate = undefined;
				await separateTxn((other) => Target.put('stale-newer-put', { value: 99 }, other));
				assert.equal(Target.primaryStore.getEntry('stale-newer-put').value.value, 99);
				await Target.put('stale-newer-put-pin', { value: 2 }, context);
				releaseSource();
				await loading;
			});
		} finally {
			releaseSource();
		}
		const entry = await settledEntry('stale-newer-put');
		assert.equal(Boolean(entry.metadataFlags & INVALIDATED), false);
		assert.equal(entry.value.value, 99);
	});

	it('keeps a write when a pinned transaction reads the same cold key twice with the first fill settled in between', async function () {
		this.timeout(30_000);
		let releaseSource;
		try {
			const context = {};
			await transaction(context, async () => {
				await Target.put('repeat-cold-pin', { value: 1 }, context);
				assert.equal((await Target.get('repeat-cold', context)).value, 7);
				const firstEntry = await settledEntry('repeat-cold');
				assert.equal(firstEntry.value.value, 7);
				if (!isLMDB) {
					const pin = context.transaction.timestamp;
					assert.equal(firstEntry.version, timestampBelow(pin));
					sourceGate = new Promise((resolve) => (releaseSource = resolve));
					const fetching = new Promise((resolve) => (sourceStarted = resolve));
					const secondLoad = Target.get('repeat-cold', context);
					await fetching;
					sourceGate = undefined;
					releaseSource();
					await secondLoad;
					assert.equal((await settledEntry('repeat-cold')).version, firstEntry.version);
				} else {
					await Target.get('repeat-cold', context);
				}
				await Target.put('repeat-cold', { value: 8 }, context);
			});
		} finally {
			releaseSource?.();
		}
		const entry = await settledEntry('repeat-cold');
		assert.equal(Boolean(entry.metadataFlags & INVALIDATED), false);
		assert.equal(entry.value.value, 8);
	});

	it('keeps a write after ensureLoaded() in database B after writing database A when the record was concurrently invalidated', async function () {
		await Target.get('warm');
		await settledValue('warm');
		sourceValue = 9;
		const context = {};
		await transaction(context, async () => {
			await OtherDb.put('cross-db-a1', { value: 1 }, context);
			await Target.get('warm', context);
			await separateTxn((other) => Target.put('cross-db-put', { value: 2 }, other));
			await separateTxn((other) => Target.invalidate('cross-db-put', other));
			assert.ok(Target.primaryStore.getEntry('cross-db-put').metadataFlags & INVALIDATED);
			await writerAfterLoad().put('cross-db-put', { value: 8 }, context);
		});
		const entry = await settledEntry('cross-db-put');
		assert.equal(Boolean(entry.metadataFlags & INVALIDATED), false);
		assert.equal(entry.value.value, 8);
		assert.equal((await OtherDb.get('cross-db-a1')).value, 1);
	});

	it('keeps a write after ensureLoaded() in database B after writing database A when invalidated during the source call', async function () {
		this.timeout(30_000);
		let releaseSource;
		sourceGate = new Promise((resolve) => (releaseSource = resolve));
		const fetching = new Promise((resolve) => (sourceStarted = resolve));
		sourceValue = 9;
		try {
			const context = {};
			await transaction(context, async () => {
				await OtherDb.put('cross-db-a2', { value: 1 }, context);
				const putting = writerAfterLoad().put('cross-db-put-during', { value: 8 }, context);
				await fetching;
				sourceGate = undefined;
				await separateTxn((other) => Target.put('cross-db-put-during', { value: 2 }, other));
				await separateTxn((other) => Target.invalidate('cross-db-put-during', other));
				assert.ok(Target.primaryStore.getEntry('cross-db-put-during').metadataFlags & INVALIDATED);
				releaseSource();
				await putting;
			});
		} finally {
			releaseSource();
		}
		const entry = await settledEntry('cross-db-put-during');
		assert.equal(Boolean(entry.metadataFlags & INVALIDATED), false);
		assert.equal(entry.value.value, 8);
	});

	it('caches a read-only fill in database B after writing database A when the record was concurrently invalidated', async function () {
		await Target.get('warm');
		await settledValue('warm');
		sourceGets = 0;
		sourceValue = 9;
		const context = {};
		await transaction(context, async () => {
			await OtherDb.put('cross-db-a3', { value: 1 }, context);
			await Target.get('warm', context);
			await separateTxn((other) => Target.put('cross-db-read', { value: 2 }, other));
			await separateTxn((other) => Target.invalidate('cross-db-read', other));
			assert.ok(Target.primaryStore.getEntry('cross-db-read').metadataFlags & INVALIDATED);
			assert.equal((await Target.get('cross-db-read', context)).value, 9);
		});
		const entry = await settledEntry('cross-db-read');
		assert.equal(Boolean(entry.metadataFlags & INVALIDATED), false);
		assert.equal(entry.value.value, 9);
		assert.equal((await Target.get('cross-db-read')).value, 9);
		assert.equal(sourceGets, 1);
	});

	it('orders a write after ensureLoaded() in database B above its fill after writing database A', async function () {
		if (isLMDB) return this.skip();
		const context = {};
		let inherited, fillVersion;
		await transaction(context, async () => {
			await OtherDb.put('cross-db-a4', { value: 1 }, context);
			inherited = context.transaction.timestamp;
			await writerAfterLoad(async (id) => {
				fillVersion = (await settledEntry(id)).version;
			}).put('cross-db-order', { value: 8 }, context);
		});
		assert.ok(inherited > 0);
		assert.ok(fillVersion > inherited);
		const entry = await settledEntry('cross-db-order');
		assert.equal(entry.value.value, 8);
		assert.ok(entry.version > fillVersion);
	});

	it('honors an explicit context.timestamp on a fill', async function () {
		const explicitTimestamp = Date.now() - 500;
		const context = { timestamp: explicitTimestamp };
		await transaction(context, async () => {
			assert.equal((await Target.get('explicit-ts', context)).value, 7);
		});
		const entry = await settledEntry('explicit-ts');
		assert.equal(entry.value.value, 7);
		assert.equal(entry.version, explicitTimestamp);
	});
});
