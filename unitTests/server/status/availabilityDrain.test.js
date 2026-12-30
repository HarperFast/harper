'use strict';

const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const { waitFor } = require('../../waitFor.js');
const testUtils = require('../../testUtils.js');
testUtils.preTestPrep();

const { internal: statusInternal, statusForComponent, lifecycle } = require('#src/components/status/index');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const status = require('#src/server/status/index');

const { componentStatusRegistry, crossThreadCollector } = statusInternal;
const setDrain = (value) => env.setProperty(CONFIG_PARAMS.STATUS_DRAINONLOADFAILURE, value);
const setThreadCount = (value) => env.setProperty(CONFIG_PARAMS.THREADS_COUNT, value);
const originalThreadCount = env.get(CONFIG_PARAMS.THREADS_COUNT);
const availability = () => status.get({ id: 'availability' });
const freshAvailability = () => {
	status.resetLoadFailuresCache();
	return availability();
};

describe('availability with drainOnLoadFailure', () => {
	beforeEach(async () => {
		componentStatusRegistry.reset();
		setDrain(true);
		setThreadCount(0);
		status.resetLoadFailuresCache();
		await status.set({ id: 'availability', status: 'Available' });
	});

	afterEach(async () => {
		componentStatusRegistry.reset();
		setDrain(undefined);
		setThreadCount(originalThreadCount);
		status.resetLoadFailuresCache();
		await status.clear({ id: 'availability' });
	});

	describe('the load failure mark in this thread', () => {
		it('holds until a load succeeds, whatever else reports on the component', async () => {
			lifecycle.failed('app.jsResource', new Error('boom'));
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable');

			statusForComponent('app.jsResource').healthy('background work finished');
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable', 'after a healthy report');
			componentStatusRegistry.setStatus('app.jsResource', 'error', 'runtime problem', undefined, 'log');
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable', 'after a same-level log report');
			lifecycle.loading('app.jsResource');
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable', 'while a retry loads');

			lifecycle.loaded('app.jsResource');
			assert.strictEqual((await freshAvailability())?.status, 'Available');
		});

		it('clears on a successful load that keeps the status the component reported', async () => {
			lifecycle.failed('app.jsResource', new Error('boom'));
			lifecycle.loading('app.jsResource');
			statusForComponent('app.jsResource').warning('degraded upstream');
			lifecycle.completed('app.jsResource');
			assert.strictEqual(componentStatusRegistry.getStatus('app.jsResource').status, 'warning');
			assert.strictEqual((await freshAvailability())?.status, 'Available');
		});

		it('a dedicated worker failure main records holds until the worker reports running', async () => {
			lifecycle.dedicatedWorkerFailed('isolated-app', new Error('did not become ready in time'));
			assert.strictEqual(componentStatusRegistry.getStatus('isolated-app')?.loadFailedOnWorker, true);
			statusForComponent('isolated-app').healthy('reported anyway');
			assert.strictEqual(componentStatusRegistry.getStatus('isolated-app')?.loadFailedOnWorker, true);
			lifecycle.loaded('isolated-app', 'Dedicated worker is running');
			assert.notStrictEqual(componentStatusRegistry.getStatus('isolated-app')?.loadFailedOnWorker, true);
			assert.notStrictEqual(componentStatusRegistry.getStatus('isolated-app')?.loadFailed, true);
		});

		it('clears a dedicated worker failure when the worker runs, even after another report on its key', async () => {
			const { markDedicatedWorkerRunning } = require('#src/server/threads/socketRouter');
			lifecycle.dedicatedWorkerFailed('isolated-app', new Error('did not become ready in time'));
			statusForComponent('isolated-app').warning('reported by someone else in between');
			markDedicatedWorkerRunning('isolated-app');
			const entry = componentStatusRegistry.getStatus('isolated-app');
			assert.notStrictEqual(entry?.loadFailedOnWorker, true);
			assert.notStrictEqual(entry?.loadFailed, true);
			assert.strictEqual(entry?.status, 'warning', 'the later report is not replaced');
		});

		it('ignores errors that are not load failures', async () => {
			componentStatusRegistry.setStatus('database.write-queue-overloaded', 'error', 'busy', undefined, 'log');
			componentStatusRegistry.setStatus('system.memory', 'error', '97%', undefined, 'health-check');
			statusForComponent('app.upstream').error('upstream down');
			lifecycle.loading('app.jsResource');
			assert.strictEqual((await freshAvailability())?.status, 'Available');
		});
	});

	describe('dedicated workers, as socketRouter records them', () => {
		const router = () => require('#src/server/threads/socketRouter');
		const slot = (ready) => ({
			ready,
			finishStartup() {},
			shutdown: async () => {},
			setHeapShareCount() {},
		});

		beforeEach(() => setThreadCount(2));
		afterEach(() => {
			for (const name of [
				'iso-start-fails',
				'iso-refused',
				'iso-recovers',
				'iso-refused-live',
				'iso-refused-twice',
				'iso-refused-a',
				'iso-replaced',
			])
				router().resetIsolatedApplicationForTests(name);
		});

		it('drains when a dedicated worker fails to start', async () => {
			const failing = slot(Promise.reject(new Error('worker exited before ready')));
			router().setIsolatedSlotForTests('iso-start-fails', failing);
			assert.strictEqual(await router().watchDedicatedStart('iso-start-fails', failing), false);
			const result = await freshAvailability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.match(result.message, /iso-start-fails/);
		});

		it('drains when an isolated application is refused a dedicated worker', async () => {
			router().reportIsolatedRefusal('iso-refused', 'no place left under threads.maxIsolated');
			const result = await freshAvailability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.match(result.message, /iso-refused/);
		});

		it('a replacement that comes up while main still owns the status reports it running', async () => {
			const failing = slot(Promise.reject(new Error('first worker exited')));
			router().setIsolatedSlotForTests('iso-recovers', failing);
			await router().watchDedicatedStart('iso-recovers', failing);
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable');

			const ready = slot(Promise.resolve());
			router().setIsolatedSlotForTests('iso-recovers', ready);
			await router().watchDedicatedStart('iso-recovers', ready);
			assert.strictEqual(componentStatusRegistry.getStatus('iso-recovers')?.status, 'healthy');
			assert.match(componentStatusRegistry.getStatus('iso-recovers').message, /is running/);
			assert.strictEqual((await freshAvailability())?.status, 'Available');
		});

		it('records a refused live release even before the records show the refusal', async () => {
			const running = slot(Promise.resolve());
			router().setIsolatedSlotForTests('iso-refused-live', running);
			await router().watchDedicatedStart('iso-refused-live', running);
			assert.strictEqual((await freshAvailability())?.status, 'Available', 'fixture guard: the worker is running');

			router().setPoolSizeForTests(1);
			try {
				await router().reconcileIsolatedWorkers('iso-refused-live', true);
			} finally {
				router().setPoolSizeForTests(0);
			}
			const result = await freshAvailability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.match(result.message, /iso-refused-live/);
		});

		it('marks a refusal again once its mark is gone', async () => {
			router().reportIsolatedRefusal('iso-refused-twice', 'its live release is refused');
			// A retry clears the entry, and a root reload then records the refusal as main's own failure.
			lifecycle.cleared('iso-refused-twice');
			lifecycle.failed('iso-refused-twice', new Error('root reload refused the release'));
			assert.strictEqual((await freshAvailability())?.status, 'Available', 'fixture guard: main-only failure');
			router().reportIsolatedRefusal('iso-refused-twice', 'its live release is refused');
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable');
		});

		it('keeps a refusal draining through a root reload and a reconcile scoped to another application', async () => {
			router().reportIsolatedRefusal('iso-refused-a', 'its live release is refused');
			lifecycle.failed('iso-refused-a', new Error('root reload recorded the refusal'));
			router().setPoolSizeForTests(1);
			try {
				await router().reconcileIsolatedWorkers('iso-other-b');
			} finally {
				router().setPoolSizeForTests(0);
			}
			const result = await freshAvailability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.match(result.message, /iso-refused-a/);
		});

		it("keeps a worker's failure through main's own later failure on the key", async () => {
			lifecycle.dedicatedWorkerFailed('iso-then-main', new Error('dedicated worker did not start'));
			lifecycle.failed('iso-then-main', new Error('a root reload recorded the same refusal'));
			assert.strictEqual(componentStatusRegistry.getStatus('iso-then-main')?.loadFailedOnWorker, true);
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable');
		});

		it('only the current slot coming up clears the failure', async () => {
			lifecycle.dedicatedWorkerFailed('iso-replaced', new Error('first worker failed'));
			const current = slot(new Promise(() => {}));
			router().setIsolatedSlotForTests('iso-replaced', current);
			await router().watchDedicatedStart('iso-replaced', slot(Promise.resolve()));
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable', 'a stale slot does not clear it');

			const ready = slot(Promise.resolve());
			router().setIsolatedSlotForTests('iso-replaced', ready);
			await router().watchDedicatedStart('iso-replaced', ready);
			assert.strictEqual((await freshAvailability())?.status, 'Available');
		});
	});

	describe('across threads', () => {
		let collections = 0;
		let threadStatuses = [];
		let complete = true;
		let heldCollection;
		const entry = (level, extra) => ({ status: level, lastChecked: new Date(), ...extra });

		before(() => {
			crossThreadCollector.collectReport = async () => {
				collections++;
				if (heldCollection) return heldCollection.promise;
				return { statuses: new Map(threadStatuses), complete };
			};
		});

		beforeEach(() => {
			collections = 0;
			threadStatuses = [];
			complete = true;
			heldCollection = undefined;
		});

		after(() => {
			delete crossThreadCollector.collectReport;
		});

		it('drains on a load failure only another thread recorded', async () => {
			threadStatuses = [
				['app.jsResource@main', entry('healthy')],
				['app.jsResource@worker-1', entry('healthy', { loadFailed: true })],
			];
			const result = await availability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.strictEqual(result.message, 'Failed to load: app.jsResource');
		});

		it('ignores a failure only main recorded when the node has HTTP workers', async () => {
			setThreadCount(2);
			threadStatuses = [
				['app@main', entry('error', { loadFailed: true })],
				['app@worker-1', entry('healthy')],
			];
			assert.strictEqual((await availability())?.status, 'Available');
		});

		it('ignores it even in a collection only main answered', async () => {
			setThreadCount(2);
			threadStatuses = [['app@worker-1', entry('healthy')]];
			assert.strictEqual((await freshAvailability())?.status, 'Available');
			complete = false;
			threadStatuses = [['app@main', entry('error', { loadFailed: true })]];
			await delay(2100);
			await availability();
			await delay(0);
			assert.strictEqual((await availability())?.status, 'Available');
		});

		it('counts a failure main recorded for a worker even when the node has HTTP workers', async () => {
			setThreadCount(2);
			threadStatuses = [
				['isolated-app@main', entry('error', { loadFailed: true, loadFailedOnWorker: true })],
				['app@worker-1', entry('healthy')],
			];
			const result = await availability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.strictEqual(result.message, 'Failed to load: isolated-app');
		});

		it('counts a failure main recorded when main serves requests', async () => {
			threadStatuses = [['app@main', entry('error', { loadFailed: true })]];
			const result = await availability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.strictEqual(result.message, 'Failed to load: app');
		});

		it('does not drain on another thread error that is not a load failure', async () => {
			threadStatuses = [
				['app.jsResource@worker-1', entry('error', { source: 'explicit' })],
				['app.jsResource@worker-2', entry('healthy')],
			];
			assert.strictEqual((await availability())?.status, 'Available');
		});

		it('serves the stored record without collecting when the setting is off', async () => {
			setDrain(undefined);
			threadStatuses = [['app.jsResource@worker-1', entry('error', { loadFailed: true })]];
			assert.strictEqual((await availability())?.status, 'Available');
			assert.strictEqual(collections, 0);
			const all = await status.get({});
			const records = [];
			for await (const record of all.systemStatus) records.push(record);
			assert.strictEqual(records.find((record) => record.id === 'availability')?.status, 'Available');
		});

		it("keeps an operator's Unavailable without collecting", async () => {
			await status.set({ id: 'availability', status: 'Unavailable' });
			assert.strictEqual((await availability())?.status, 'Unavailable');
			assert.strictEqual(collections, 0);
		});

		it('derives Unavailable when no availability record is stored', async () => {
			await status.clear({ id: 'availability' });
			assert.strictEqual((await availability())?.status, undefined);
			threadStatuses = [['app.jsResource@worker-1', entry('error', { loadFailed: true })]];
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable');
		});

		it('collects once per TTL, and serves the last result while a stale one refreshes', async () => {
			threadStatuses = [['app.jsResource@worker-1', entry('error', { loadFailed: true })]];
			const reads = await Promise.all([availability(), availability(), availability()]);
			assert.deepStrictEqual(
				reads.map((record) => record?.status),
				['Unavailable', 'Unavailable', 'Unavailable']
			);
			threadStatuses = [];
			assert.strictEqual((await availability())?.status, 'Unavailable');
			assert.strictEqual(collections, 1);

			await delay(2100);
			assert.strictEqual((await availability())?.status, 'Unavailable', 'the stale result while refreshing');
			assert.strictEqual(collections, 2);
			await delay(0);
			assert.strictEqual((await availability())?.status, 'Available');
		});

		it('keeps a known failure through a collection a thread did not answer, and clears it on a complete one', async () => {
			threadStatuses = [['app.jsResource@worker-1', entry('error', { loadFailed: true })]];
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable');

			complete = false;
			threadStatuses = [['app.other@worker-2', entry('healthy', { loadFailed: true })]];
			await delay(2100);
			await availability();
			await delay(0);
			const partial = await availability();
			assert.strictEqual(partial?.status, 'Unavailable');
			assert.strictEqual(partial.message, 'Failed to load: app.jsResource, app.other');

			complete = true;
			threadStatuses = [];
			await delay(2100);
			await availability();
			await delay(0);
			assert.strictEqual((await availability())?.status, 'Available');
		});

		it('waits for a collection on the next read after a first collection some thread did not answer', async () => {
			complete = false;
			assert.strictEqual((await freshAvailability())?.status, 'Available');
			assert.strictEqual(collections, 1);

			complete = true;
			threadStatuses = [['app.jsResource@worker-1', entry('error', { loadFailed: true })]];
			assert.strictEqual((await availability())?.status, 'Unavailable', 'not the partial result');
			assert.strictEqual(collections, 2);
		});

		it('does not wait again after an incomplete first collection that already found a failure', async () => {
			complete = false;
			threadStatuses = [['app.jsResource@worker-1', entry('error', { loadFailed: true })]];
			assert.strictEqual((await freshAvailability())?.status, 'Unavailable');
			assert.strictEqual((await availability())?.status, 'Unavailable');
			assert.strictEqual(collections, 1, 'served from the cache');
		});

		it('keeps waiting while no collection has been complete, then serves the cached result', async () => {
			complete = false;
			await freshAvailability();
			await availability();
			assert.strictEqual(collections, 2, 'each read collects again');

			complete = true;
			await availability();
			await availability();
			assert.strictEqual(collections, 3, 'cached once a collection was complete');
		});

		it('a summary during a refresh joins it rather than collecting again', async () => {
			const held = (heldCollection = Promise.withResolvers());
			const probe = freshAvailability();
			await waitFor(() => collections > 0, { timeout: 5000, message: 'the refresh must start collecting' });
			heldCollection = undefined;
			const summary = status.get({});
			await delay(0);
			assert.strictEqual(collections, 1);

			held.resolve({
				statuses: new Map([['app.jsResource@worker-1', entry('error', { loadFailed: true })]]),
				complete: true,
			});
			assert.strictEqual((await probe)?.status, 'Unavailable');
			const all = await summary;
			assert.strictEqual(all.systemStatus.find((record) => record.id === 'availability')?.status, 'Unavailable');
			assert.strictEqual(collections, 1);
		});

		it('drops a collection still running when the cache was reset', async () => {
			const held = (heldCollection = Promise.withResolvers());
			const stale = freshAvailability();
			await waitFor(() => collections > 0, { timeout: 5000, message: 'the refresh must start collecting' });
			heldCollection = undefined;
			status.resetLoadFailuresCache();
			const deadline = new AbortController();
			const fresh = await Promise.race([
				availability(),
				delay(2000, undefined, { signal: deadline.signal }).then(
					() => assert.fail('a read after the reset joined the held collection'),
					() => {}
				),
			]).finally(() => deadline.abort());
			assert.strictEqual(fresh?.status, 'Available');

			held.resolve({
				statuses: new Map([['app.jsResource@worker-1', entry('error', { loadFailed: true })]]),
				complete: true,
			});
			assert.strictEqual((await stale)?.status, 'Unavailable');
			assert.strictEqual((await availability())?.status, 'Available');
		});

		it('passes the no-id records through unchanged when nothing failed to load', async () => {
			const all = await status.get({});
			assert.strictEqual(collections, 1);
			assert.ok(!Array.isArray(all.systemStatus));
			const records = [];
			for await (const record of all.systemStatus) records.push(record);
			assert.strictEqual(records.find((record) => record.id === 'availability')?.status, 'Available');
		});

		it('the no-id response says whether every thread answered, with the setting on or off', async () => {
			complete = false;
			assert.strictEqual((await status.get({})).componentStatusComplete, false);
			status.resetLoadFailuresCache();
			complete = true;
			assert.strictEqual((await status.get({})).componentStatusComplete, true);
			setDrain(undefined);
			complete = false;
			assert.strictEqual((await status.get({})).componentStatusComplete, false);
			assert.strictEqual(collections, 3);
		});

		it('the no-id response derives availability from the same single collection', async () => {
			await status.set({ id: 'primary', status: 'testing' });
			threadStatuses = [['app.jsResource@worker-1', entry('error', { loadFailed: true })]];
			const all = await status.get({});
			assert.strictEqual(collections, 1);
			assert.strictEqual(all.componentStatus.find((component) => component.name === 'app.jsResource')?.status, 'error');
			const serialized = JSON.parse(JSON.stringify(all.systemStatus));
			assert.ok(Array.isArray(serialized));
			assert.strictEqual(serialized.find((record) => record.id === 'availability')?.status, 'Unavailable');
			assert.strictEqual(serialized.find((record) => record.id === 'primary')?.status, 'testing');
			await status.clear({ id: 'primary' });
		});
	});
});
