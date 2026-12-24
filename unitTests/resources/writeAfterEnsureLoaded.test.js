'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { setSourceFillLockTimeoutForTesting } = require('#src/resources/Table');
const { setTimeout: delay } = require('node:timers/promises');

describe('Write after ensureLoaded() on a caching table', function () {
<<<<<<< HEAD
	let Target, sourceGets, reportLastModified, sourceGate, sourceStarted, sourceValue;
=======
	let Target, OtherDb, sourceGets, reportLastModified, sourceGate, sourceStarted, sourceValue, keepFailurePrivate;
>>>>>>> 1bac57dd5 (Keep a retried waiter's write after its own fetch fails, and name the same-id lock case in the upgrade notes)
	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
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
	async function settledValue(id) {
		await waitFor(() => !Target.primaryStore.hasLock(id));
		return Target.primaryStore.getEntry(id).value.value;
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
});
