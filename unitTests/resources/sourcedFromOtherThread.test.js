require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { subscribesToTableLog } = require('#src/resources/Table');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');

// not one of the databases testUtils aliases onto one path: each alias would load its own class
const DATABASE = 'sourcedFromOtherThread';
const CONTROL = 'sourced-from-other-thread-control';
const REPLY = 'sourced-from-other-thread-reply';
const ATTRIBUTES = [{ name: 'id', isPrimaryKey: true }, { name: 'name' }];

function otherThread() {
	const worker = new Worker(__dirname + '/fixtures/sourcedFromOtherThreadWorker.cjs', {
		workerData: { database: DATABASE, noServerStart: true, addPorts: [], workerIndex: 1, workerCount: 2 },
	});
	let nextId = 0;
	const pending = new Map();
	worker.on('message', (message) => {
		if (message.type !== REPLY) return;
		pending.get(message.id)?.(message.error ? new Error(message.error) : null, message.result);
	});
	const fail = (error) => {
		for (const settle of pending.values()) settle(error);
	};
	worker.on('error', fail);
	worker.on('exit', (code) => fail(new Error(`fixture worker exited: ${code}`)));
	return {
		worker,
		call(command, details = {}) {
			const id = ++nextId;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => pending.get(id)?.(new Error(`worker command timed out: ${command}`)), 15000);
				pending.set(id, (error, result) => {
					clearTimeout(timer);
					pending.delete(id);
					if (error) reject(error);
					else resolve(result);
				});
				worker.postMessage({ type: CONTROL, id, command, ...details });
			});
		},
	};
}

// A table sourced from another table is kept current by one subscription to the source's commit log, on the
// application's worker 0, whichever thread commits (resources/DESIGN.md).
describe('a table sourced from a table that another thread writes', function () {
	this.timeout(60000);
	let other;
	let pairs = 0;

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		other = otherThread();
	});
	after(() => other?.worker.terminate());

	function declarePair() {
		const suffix = ++pairs;
		const Source = table({ database: DATABASE, table: `Source${suffix}`, audit: true, attributes: ATTRIBUTES });
		const Derived = table({ database: DATABASE, table: `Derived${suffix}`, audit: true, attributes: ATTRIBUTES });
		return { Source, Derived };
	}
	// the stored row: a get() of a missing row would fill it from the source and hide a subscription that delivered nothing
	const stored = (Derived, id) => Derived.primaryStore.getEntry(id, { uncachedRead: true });
	async function eventsOf(Derived, id) {
		const subscription = await Derived.subscribe({ id, omitCurrent: true });
		const events = [];
		subscription.on('data', (event) => events.push(`${event.type}:${event.value?.name ?? ''}`));
		return { events, end: () => subscription.end() };
	}

	it('applies the other thread’s put, update, delete and publish, each once', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		const { events, end } = await eventsOf(Derived, 'a');
		try {
			await other.call('put', { table: Source.tableName, key: 'a', record: { name: 'one' } });
			await waitFor(() => stored(Derived, 'a')?.value?.name === 'one');
			assert.equal(stored(Derived, 'a').version, stored(Source, 'a').version);
			await other.call('put', { table: Source.tableName, key: 'a', record: { name: 'two' } });
			await waitFor(() => stored(Derived, 'a')?.value?.name === 'two');
			await other.call('publish', { table: Source.tableName, key: 'a', record: { name: 'said' } });
			await waitFor(() => events.includes('message:said'));
			await other.call('delete', { table: Source.tableName, key: 'a' });
			await waitFor(() => events.includes('delete:'));
			assert.ok(!stored(Derived, 'a').value);
			// a later write on the same key is the sentinel: nothing for the earlier ones can still be in flight behind it
			await other.call('put', { table: Source.tableName, key: 'a', record: { name: 'three' } });
			await waitFor(() => events.includes('put:three'));
			assert.deepEqual(events, ['put:one', 'put:two', 'message:said', 'delete:', 'put:three']);
		} finally {
			end();
		}
	});

	it('applies this thread’s own writes once', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		const { events, end } = await eventsOf(Derived, 'a');
		try {
			await Source.put('a', { name: 'one' });
			await waitFor(() => events.includes('put:one'));
			await Source.publish('a', { name: 'said' });
			await waitFor(() => events.includes('message:said'));
			await Source.delete('a');
			await waitFor(() => events.includes('delete:'));
			await Source.put('a', { name: 'two' });
			await waitFor(() => events.includes('put:two'));
			assert.deepEqual(events, ['put:one', 'message:said', 'delete:', 'put:two']);
			assert.equal(stored(Derived, 'a').value.name, 'two');
		} finally {
			end();
		}
	});

	// A publish moves the record's version without changing the record, so a reader that takes only the write at
	// the current version never sees a put that a publish followed before the log was read.
	it('applies a put that a publish to the same record follows before the log is read', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		const { events, end } = await eventsOf(Derived, 'a');
		try {
			const written = other.call('put-publish', { table: Source.tableName, key: 'a', record: { name: 'one' } });
			// this thread reads the log, so holding it until both have committed puts both in one read
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
			await written;
			await waitFor(() => events.includes('message:one'));
			assert.equal(stored(Derived, 'a')?.value?.name, 'one');
			assert.equal(stored(Derived, 'a').version, stored(Source, 'a').version);
		} finally {
			end();
		}
	});

	it('applies every write of a burst to one record, in order', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		const { events, end } = await eventsOf(Derived, 'a');
		try {
			const names = Array.from({ length: 20 }, (_, index) => `n${index}`);
			for (const name of names) await other.call('put', { table: Source.tableName, key: 'a', record: { name } });
			await other.call('delete', { table: Source.tableName, key: 'a' });
			await waitFor(() => events.includes('delete:'));
			assert.deepEqual(events, [...names.map((name) => `put:${name}`), 'delete:']);
			assert.ok(!stored(Derived, 'a').value);
		} finally {
			end();
		}
	});

	it('applies the rows of one transaction on the other thread', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		await other.call('put-both', { table: Source.tableName, key: 'a', record: { name: 'one' } });
		await waitFor(() => stored(Derived, 'a')?.value?.name === 'one' && stored(Derived, 'b')?.value?.name === 'one');
		assert.equal(stored(Derived, 'a').version, stored(Source, 'a').version);
		assert.equal(stored(Derived, 'b').version, stored(Source, 'b').version);
	});

	it('subscribes only on the application’s worker 0', async () => {
		const { Source, Derived } = declarePair();
		// only the other thread, worker 1, relates the pair
		await other.call('source', { table: Source.tableName, derived: Derived.tableName });
		await other.call('put', { table: Source.tableName, key: 'a', record: { name: 'one' } });
		await Source.put('b', { name: 'two' });
		// a non-event: there is no later write to Derived to wait on
		await delay(500);
		assert.equal(stored(Derived, 'a'), undefined);
		assert.equal(stored(Derived, 'b'), undefined);
		assert.equal(Source.subscribeOnThisThread(0, {}), true);
		assert.equal(Source.subscribeOnThisThread(1, {}), false);
	});

	it('reads the commit log only through a table’s own subscribe', async () => {
		const { Source } = declarePair();
		assert.equal(subscribesToTableLog(Source), true);
		assert.equal(subscribesToTableLog(class extends Source {}), true);
		assert.equal(
			subscribesToTableLog(
				class extends Source {
					subscribe(request) {
						return super.subscribe(request);
					}
				}
			),
			false
		);
		assert.equal(
			subscribesToTableLog(
				class extends Source {
					static subscribe(request) {
						return super.subscribe(request);
					}
				}
			),
			false
		);
		class Narrowed extends Source {
			static Collection = class extends Source {
				subscribe(request) {
					return super.subscribe(request);
				}
			};
		}
		assert.equal(subscribesToTableLog(Narrowed), false);
		assert.equal(subscribesToTableLog(class extends Resource {}), false);
		assert.equal(subscribesToTableLog({ subscribe() {} }), false);
	});

	it('still tells any other source that each subscribing thread delivers its own writes', async () => {
		const { Derived } = declarePair();
		let received;
		Derived.sourcedFrom(
			class extends Resource {
				static subscribe(options) {
					received = options;
				}
			}
		);
		await waitFor(() => received);
		assert.strictEqual(received.crossThreads, false);
	});
});
