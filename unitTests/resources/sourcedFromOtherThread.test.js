require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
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
const ATTRIBUTES = [{ name: 'id', isPrimaryKey: true }, { name: 'name' }, { name: 'other' }];

function otherThread(workerIndex = 1) {
	const latch = new Int32Array(new SharedArrayBuffer(4));
	const worker = new Worker(__dirname + '/fixtures/sourcedFromOtherThreadWorker.cjs', {
		workerData: { database: DATABASE, latch, noServerStart: true, addPorts: [], workerIndex, workerCount: 2 },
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
	function call(command, details = {}, timeout = 15000) {
		const id = ++nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => pending.get(id)?.(new Error(`worker command timed out: ${command}`)), timeout);
			pending.set(id, (error, result) => {
				clearTimeout(timer);
				pending.delete(id);
				if (error) reject(error);
				else resolve(result);
			});
			worker.postMessage({ type: CONTROL, id, command, ...details });
		});
	}
	return {
		worker,
		call,
		/** Runs the command while this thread, which reads the log, is held: every commit of it lands in one read. */
		async callBeforeLogIsRead(command, details) {
			const done = call(command, details);
			const id = nextId;
			// a wait that times out throws before the command's own failure is awaited
			done.catch(() => {});
			const deadline = Date.now() + 15000;
			// the latch names the command that finished, so an earlier one finishing late does not end this wait
			for (let finished; (finished = Atomics.load(latch, 0)) !== id;) {
				const outcome = Atomics.wait(latch, 0, finished, Math.max(0, deadline - Date.now()));
				assert.notEqual(outcome, 'timed-out', `${command} did not commit`);
			}
			await done;
		},
	};
}

describe('a table sourced from a table that another thread writes', function () {
	this.timeout(180000);
	let other;
	let pairs = 0;

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		other = otherThread();
		// the worker answers once it has opened every database earlier suites left in the test root
		await other.call('open', {}, 120000);
	});
	after(() => other?.worker.terminate());

	function declarePair() {
		const suffix = ++pairs;
		const Source = table({ database: DATABASE, table: `Source${suffix}`, audit: true, attributes: ATTRIBUTES });
		const Derived = table({ database: DATABASE, table: `Derived${suffix}`, audit: true, attributes: ATTRIBUTES });
		return { Source, Derived };
	}
	// a get() of a missing row would fill it from the source and hide a subscription that delivered nothing
	const stored = (Table, id) => Table.primaryStore.getEntry(id, { uncachedRead: true });
	const history = async (Table, id) => (await Table.getHistoryOfRecord(id)).map((entry) => entry.type);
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

	it('applies only the latest of several writes to a record that commit before the log is read', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		await other.call('put', { table: Source.tableName, key: 'a', record: { name: 'first' } });
		await waitFor(() => stored(Derived, 'a')?.value?.name === 'first');
		const names = Array.from({ length: 20 }, (_, index) => `n${index}`);
		await other.callBeforeLogIsRead('burst', { table: Source.tableName, key: 'a', names });
		await waitFor(() => stored(Derived, 'a') && !stored(Derived, 'a').value);
		assert.equal(stored(Derived, 'a').version, stored(Source, 'a').version);
		await other.call('put', { table: Source.tableName, key: 'b', record: { name: 'after' } });
		await waitFor(() => stored(Derived, 'b')?.value?.name === 'after');
		assert.deepEqual(await history(Derived, 'a'), ['put', 'delete']);
	});

	it('keeps a transaction whole when an earlier write to one of its records is read with it', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		await other.callBeforeLogIsRead('put-then-both', { table: Source.tableName, key: 'a', record: { name: 'both' } });
		await waitFor(() => stored(Derived, 'a')?.value?.name === 'both' && stored(Derived, 'b')?.value?.name === 'both');
		assert.deepEqual(await history(Derived, 'a'), ['put']);
		const [a] = await Derived.getHistoryOfRecord('a');
		const [b] = await Derived.getHistoryOfRecord('b');
		assert.equal(a.localTime, b.localTime, 'both rows were logged by one transaction');
	});

	it('keeps a transaction apart from the one before it when its first row is superseded', async () => {
		const { Source, Derived } = declarePair();
		Derived.sourcedFrom(Source);
		await other.callBeforeLogIsRead('both-then-put', { table: Source.tableName, key: 'a', record: { name: 'both' } });
		await waitFor(() => stored(Derived, 'a')?.value?.name === 'later' && stored(Derived, 'b')?.value?.name === 'both');
		const [b] = await Derived.getHistoryOfRecord('b');
		const [c] = await Derived.getHistoryOfRecord('c');
		assert.notEqual(b.localTime, c.localTime, 'the middle transaction’s row was logged with the transaction before it');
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
		await other.call('source', { table: Source.tableName, derived: Derived.tableName });
		await other.call('put', { table: Source.tableName, key: 'a', record: { name: 'one' } });
		Derived.sourcedFrom(Source);
		await Source.put('c', { name: 'two' });
		await waitFor(() => stored(Derived, 'c')?.value);
		await other.call('delete', { table: Source.tableName, key: 'c' });
		await waitFor(() => stored(Derived, 'c') && !stored(Derived, 'c').value);
		await Source.put('d', { name: 'after' });
		await waitFor(() => stored(Derived, 'd')?.value);
		assert.equal(stored(Derived, 'a'), undefined, 'worker 1 applied the write it made before worker 0 subscribed');
		assert.deepEqual(await history(Derived, 'c'), ['put', 'delete']);
		assert.equal(Source.subscribeOnThisThread(0, {}), true);
		assert.equal(Source.subscribeOnThisThread(1, {}), false);
	});

	it('leaves a thread with no worker index reading its own writes', async () => {
		const { Source, Derived } = declarePair();
		const unindexed = otherThread(null);
		try {
			await unindexed.call('open', {}, 120000);
			await unindexed.call('source', { table: Source.tableName, derived: Derived.tableName });
			await unindexed.call('put', { table: Source.tableName, key: 'a', record: { name: 'one' } });
			await waitFor(() => stored(Derived, 'a')?.value?.name === 'one');
		} finally {
			await unindexed.worker.terminate();
		}
	});

	it('reads the commit log only through a table’s own subscribe and thread choice', async () => {
		const { Source } = declarePair();
		assert.equal(subscribesToTableLog(Source), true);
		assert.equal(subscribesToTableLog(class extends Source {}), true);
		const overrides = {
			getResource: class extends Source {
				static getResource(...args) {
					return super.getResource(...args);
				}
			},
			subscribe: class extends Source {
				subscribe(request) {
					return super.subscribe(request);
				}
			},
			staticSubscribe: class extends Source {
				static subscribe(request) {
					return super.subscribe(request);
				}
			},
			collection: class extends Source {
				static Collection = class extends Source {
					subscribe(request) {
						return super.subscribe(request);
					}
				};
			},
			threadChoice: class extends Source {
				static subscribeOnThisThread() {
					return true;
				}
			},
			accessor: class extends Source {
				get subscribe() {
					throw new Error('not for reading');
				}
			},
			resource: class extends Resource {},
			object: { subscribe() {} },
		};
		for (const [name, source] of Object.entries(overrides)) assert.equal(subscribesToTableLog(source), false, name);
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
		assert.deepEqual(Object.getOwnPropertySymbols(received).map(String), ['Symbol(unlimitedQueue)']);
	});
});
