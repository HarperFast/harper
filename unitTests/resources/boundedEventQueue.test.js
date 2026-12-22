const assert = require('assert');
const { BoundedEventQueue } = require('#src/resources/IterableEventQueue');
const { Resource } = require('#src/resources/Resource');
const { SubscriptionOverflowError } = require('#src/utility/errors/hdbError');

describe('BoundedEventQueue', () => {
	it('counts only what it holds unread, by message and by byte', () => {
		const queue = new BoundedEventQueue(2, 10);
		assert.ok(queue.canAccept(100), 'an empty queue takes any one message');
		queue.deliver({ n: 1 }, 6);
		assert.ok(queue.canAccept(4));
		assert.ok(!queue.canAccept(5), 'over the byte limit');
		queue.deliver({ n: 2 }, 1);
		assert.ok(!queue.canAccept(0), 'over the message limit');
		assert.deepEqual(queue.getNextMessage(), { n: 1 });
		assert.strictEqual(queue.queuedBytes, 1);
		assert.ok(queue.canAccept(9));
	});

	it('keeps order and its counts across reads that leave messages unread', () => {
		const queue = new BoundedEventQueue(5000, 1e9);
		let sent = 0;
		let read = 0;
		for (let round = 0; round < 4; round++) {
			for (let i = 0; i < 3000; i++) queue.deliver({ n: sent++ }, 2);
			for (let i = 0; i < 2500; i++) assert.strictEqual(queue.getNextMessage().n, read++);
			assert.strictEqual(queue.unreadCount, sent - read);
			assert.strictEqual(queue.queuedBytes, 2 * (sent - read));
			assert.strictEqual(queue.canAccept(0), sent - read < 5000);
		}
		while (read < sent) assert.strictEqual(queue.getNextMessage().n, read++);
		assert.strictEqual(queue.queue.length, 0, 'emptied once read, so the base still sees no unread message');
		assert.strictEqual(queue.queuedBytes, 0);
		assert.strictEqual(queue.getNextMessage(), undefined);
	});

	it('tells a drain waiter when it hands out a falsy last message, as the base queue does', () => {
		const queue = new BoundedEventQueue(4, 100);
		queue.deliver({ n: 1 }, 1);
		queue.deliver(null, 1);
		const drained = queue.waitForDrain();
		queue.getNextMessage();
		assert.strictEqual(queue.getNextMessage(), null);
		// a waiter not yet told would see the close instead
		queue.close();
		return drained.then((result) => assert.strictEqual(result, true));
	});

	it('still ends a reader whose sender has gone when a drained listener throws', () => {
		const queue = new BoundedEventQueue(4, 100);
		queue.deliver(null, 1);
		queue.endWhenRead();
		queue.drainWaiters++;
		queue.once('drained', () => {
			throw new Error('listener failed');
		});
		const iterator = queue[Symbol.asyncIterator]();
		assert.throws(() => iterator.next(), /listener failed/);
		assert.ok(queue.closed);
		assert.deepStrictEqual(iterator.next(), { value: undefined, done: true });
	});

	it('applies the base class limit to its unread messages, not to the slots it has read', () => {
		const queue = new BoundedEventQueue(100, 1024);
		queue.limitQueued(2);
		queue.send({ n: 1 }, 1);
		queue.send({ n: 2 }, 1);
		assert.deepStrictEqual(queue.getNextMessage(), { n: 1 });
		queue.send({ n: 3 }, 1);
		assert.strictEqual(queue.closed, false);
		queue.send({ n: 4 }, 1);
		assert.ok(queue.closedWith instanceof SubscriptionOverflowError);
	});

	it('counts the bytes of a lone oversized message, so the next one is refused', () => {
		const queue = new BoundedEventQueue(10, 10);
		queue.deliver({ n: 1 }, 50);
		assert.strictEqual(queue.queuedBytes, 50);
		assert.ok(!queue.canAccept(1));
	});

	it('never counts a message handed straight to a waiting reader or a data listener', async () => {
		const queue = new BoundedEventQueue(1, 10);
		const iterator = queue[Symbol.asyncIterator]();
		const reading = iterator.next();
		queue.deliver({ n: 1 }, 8);
		assert.deepEqual((await reading).value, { n: 1 });
		assert.strictEqual(queue.queuedBytes, 0);

		const listened = new BoundedEventQueue(1, 10);
		const received = [];
		listened.on('data', (message) => received.push(message));
		listened.deliver({ n: 1 }, 8);
		listened.deliver({ n: 2 }, 8);
		assert.strictEqual(received.length, 2);
		assert.strictEqual(listened.queuedBytes, 0);
		assert.ok(listened.canAccept(10));
	});

	it('releases a message before a data listener that attaches later is given it', () => {
		const queue = new BoundedEventQueue(5, 100);
		queue.deliver({ n: 1 }, 30);
		queue.deliver({ n: 2 }, 30);
		const seenBytes = [];
		queue.on('data', () => seenBytes.push(queue.queuedBytes));
		assert.deepEqual(seenBytes, [30, 0]);
	});

	it('releases a message before a pulling consumer woken by it reads on', () => {
		const queue = new BoundedEventQueue(5, 100);
		const read = [];
		queue.consumer = {
			wake() {
				let message;
				while ((message = queue.getNextMessage()) !== undefined) read.push([message.n, queue.queuedBytes]);
			},
			closed() {},
		};
		queue.deliver({ n: 1 }, 30);
		assert.deepEqual(read, [[1, 0]]);
	});

	it('counts a message sent without a size toward the message limit only', () => {
		const queue = new BoundedEventQueue(2, 10);
		queue.send({ n: 1 });
		queue.push({ n: 2 });
		assert.strictEqual(queue.queuedBytes, 0);
		assert.ok(!queue.canAccept(0));
		queue.getNextMessage();
		assert.ok(queue.canAccept(10));
	});

	it('keeps its byte count exact across many reads of a queue that never empties', () => {
		const queue = new BoundedEventQueue(4, 1000);
		let expected = 0;
		for (let n = 1; n <= 3; n++) {
			queue.deliver({ n }, n);
			expected += n;
		}
		for (let n = 4; n <= 40; n++) {
			assert.ok(queue.canAccept(n));
			queue.deliver({ n }, n);
			expected += n;
			const read = queue.getNextMessage();
			expected -= read.n;
			assert.strictEqual(queue.queuedBytes, expected, `after reading ${read.n}`);
		}
		const rest = [];
		let message;
		while ((message = queue.getNextMessage()) !== undefined) rest.push(message.n);
		assert.deepEqual(rest, [38, 39, 40]);
		assert.strictEqual(queue.queuedBytes, 0);
	});

	it('delivers the whole backlog to a data listener that throws on part of it, then rethrows, keeping it installed', () => {
		const queue = new BoundedEventQueue(4, 100);
		queue.deliver({ n: 1 }, 5);
		queue.deliver({ n: 2 }, 5);
		const received = [];
		const listener = (message) => {
			received.push(message.n);
			if (message.n === 1) throw new Error('listener failed');
		};
		assert.throws(() => queue.on('data', listener), /listener failed/);
		assert.deepEqual(received, [1, 2]);
		assert.strictEqual(queue.queuedBytes, 0);
		assert.strictEqual(queue.listenerCount('data'), 1);
		queue.deliver({ n: 3 }, 5);
		assert.deepEqual(received, [1, 2, 3]);
	});

	it('gives a data listener added while the backlog is taken the rest of it, in order', () => {
		const queue = new BoundedEventQueue(4, 100);
		for (let n = 1; n <= 3; n++) queue.deliver({ n }, 5);
		const first = [];
		const second = [];
		queue.on('data', (message) => {
			first.push(message.n);
			if (message.n === 1) queue.on('data', (later) => second.push(later.n));
		});
		queue.deliver({ n: 4 }, 5);
		assert.deepEqual(first, [1, 2, 3, 4]);
		assert.deepEqual(second, [2, 3, 4]);
	});

	it('delivers a queued undefined and what follows it, to a data listener and to iteration', async () => {
		const listened = new BoundedEventQueue(4, 100);
		listened.deliver(undefined, 1);
		listened.deliver({ n: 2 }, 5);
		const received = [];
		listened.on('data', (message) => received.push(message?.n ?? 'undefined'));
		assert.deepEqual(received, ['undefined', 2]);
		assert.strictEqual(listened.queuedBytes, 0);

		const iterated = new BoundedEventQueue(4, 100);
		iterated.deliver(undefined, 1);
		iterated.deliver({ n: 2 }, 5);
		iterated.endWhenRead();
		const read = [];
		for await (const message of iterated) read.push(message?.n ?? 'undefined');
		assert.deepEqual(read, ['undefined', 2]);
	});

	it('leaves the rest of the backlog queued when the last data listener removes itself', () => {
		const queue = new BoundedEventQueue(4, 100);
		for (let n = 1; n <= 3; n++) queue.deliver({ n }, 5);
		const received = [];
		queue.once('data', (message) => received.push(message.n));
		assert.deepEqual(received, [1]);
		assert.strictEqual(queue.unreadCount, 2);
		assert.strictEqual(queue.queuedBytes, 10);
		queue.deliver({ n: 4 }, 5);
		assert.strictEqual(queue.unreadCount, 3, 'buffered, not emitted to no one');
	});

	it('keeps a message sent during a backlog drain behind the backlog, when a listener replaces itself', () => {
		const queue = new BoundedEventQueue(8, 100);
		for (let n = 1; n <= 3; n++) queue.deliver({ n }, 5);
		const received = [];
		const replacement = (message) => received.push(message.n);
		const first = (message) => {
			received.push(message.n);
			queue.on('data', replacement);
			queue.removeListener('data', first);
			queue.deliver({ n: 4 }, 5);
		};
		queue.on('data', first);
		assert.deepEqual(received, [1, 2, 3, 4]);
		queue.deliver({ n: 5 }, 5);
		assert.deepEqual(received, [1, 2, 3, 4, 5], 'delivered directly once the drain is done');
	});

	it('gives the backlog to a listener added with addListener or prependListener before anything sent later', () => {
		for (const add of ['addListener', 'prependListener', 'prependOnceListener']) {
			const queue = new BoundedEventQueue(8, 100);
			for (let n = 1; n <= 3; n++) queue.deliver({ n }, 5);
			const received = [];
			queue[add]('data', (message) => received.push(message.n));
			queue.deliver({ n: 4 }, 5);
			assert.deepEqual(received, add === 'prependOnceListener' ? [1] : [1, 2, 3, 4], add);
		}
	});

	it('keeps a prepended data listener first, also when a newListener hook adds another', () => {
		const queue = new BoundedEventQueue(8, 100);
		const order = [];
		let hooked = false;
		queue.on('newListener', (name) => {
			if (name !== 'data' || hooked) return;
			hooked = true;
			queue.on('data', () => order.push('added'));
		});
		queue.prependListener('data', () => order.push('prepended'));
		queue.deliver({ n: 1 }, 5);
		assert.deepEqual(order, ['prepended', 'added']);
	});

	it('buffers what is sent once removeAllListeners takes the last data listener', () => {
		for (const removeAll of [(queue) => queue.removeAllListeners('data'), (queue) => queue.removeAllListeners()]) {
			const queue = new BoundedEventQueue(8, 100);
			queue.addListener('data', () => {});
			removeAll(queue);
			queue.deliver({ n: 1 }, 5);
			const received = [];
			queue.on('data', (message) => received.push(message.n));
			assert.deepEqual(received, [1]);
		}
	});

	it('queues what a removeListener hook sends, also when the hook throws', () => {
		const removers = [
			(queue, listener) => queue.off('data', listener),
			(queue) => queue.removeAllListeners('data'),
			(queue) => queue.removeAllListeners(),
		];
		for (const remove of removers) {
			for (const throws of [false, true]) {
				const queue = new BoundedEventQueue(8, 100);
				const listener = () => {};
				queue.on('data', listener);
				queue.on('removeListener', (name) => {
					if (name !== 'data') return;
					queue.deliver({ n: 1 }, 5);
					if (throws) throw new Error('hook failure');
				});
				if (throws) assert.throws(() => remove(queue, listener), /hook failure/);
				else remove(queue, listener);
				queue.deliver({ n: 2 }, 5);
				assert.strictEqual(queue.queuedBytes, 10);
				const received = [];
				queue.on('data', (message) => received.push(message.n));
				assert.deepEqual(received, [1, 2]);
			}
		}
	});

	it('hands the final message to the data listener left when a removal hook closes the queue', () => {
		const queue = new BoundedEventQueue(8, 100);
		const received = [];
		const leaving = () => {};
		queue.on('data', leaving);
		queue.on('data', (message) => received.push(message.n));
		queue.on('removeListener', (name) => {
			if (name === 'data') queue.close({ n: 'final' });
		});
		queue.on('close', () => queue.removeAllListeners('data'));
		queue.off('data', leaving);
		assert.deepEqual(received, ['final']);
	});

	it('gives the data listener a newListener hook puts in place of another what is sent after', () => {
		const queue = new BoundedEventQueue(8, 100);
		const replaced = () => {};
		queue.on('data', replaced);
		const received = [];
		let hooked = false;
		queue.on('newListener', (name) => {
			if (name !== 'data' || hooked) return;
			hooked = true;
			queue.off('data', replaced);
		});
		queue.on('data', (message) => received.push(message.n));
		queue.deliver({ n: 1 }, 5);
		assert.deepEqual(received, [1]);
		assert.strictEqual(queue.queuedBytes, 0);
	});

	it('throws what a newListener hook throws, also when the backlog it then hands over throws too', () => {
		const queue = new BoundedEventQueue(8, 100);
		queue.deliver({ n: 1 }, 5);
		const handed = [];
		let hooked = false;
		queue.on('newListener', (name) => {
			if (name !== 'data' || hooked) return;
			hooked = true;
			queue.on('data', (message) => {
				handed.push(message.n);
				throw new Error('listener failure');
			});
			throw new Error('hook failure');
		});
		assert.throws(() => queue.on('data', () => {}), /hook failure/);
		assert.deepEqual(handed, [1]);
	});

	it('leaves every listener in place when removeAllListeners is given undefined', () => {
		const queue = new BoundedEventQueue(8, 100);
		const received = [];
		queue.on('data', (message) => received.push(message.n));
		queue.on('close', () => {});
		queue.removeAllListeners(undefined);
		queue.deliver({ n: 1 }, 5);
		assert.deepEqual(received, [1]);
		assert.strictEqual(queue.listenerCount('close'), 1);
	});

	it('gives the backlog to a data listener a newListener hook adds and to the one being added', () => {
		for (const [add, expected] of [
			['on', ['hooked 1', 'added 1']],
			['prependListener', ['added 1', 'hooked 1']],
		]) {
			const queue = new BoundedEventQueue(8, 100);
			queue.deliver({ n: 1 }, 5);
			const received = [];
			let hooked = false;
			queue.on('newListener', (name) => {
				if (name !== 'data' || hooked) return;
				hooked = true;
				queue.on('data', (message) => received.push(`hooked ${message.n}`));
			});
			queue[add]('data', (message) => received.push(`added ${message.n}`));
			assert.deepEqual(received, expected, add);
		}
	});

	it('tells a drain waiter only once a queued undefined leaves the queue empty', () => {
		const queue = new BoundedEventQueue(4, 100);
		queue.deliver(undefined, 1);
		queue.deliver({ n: 2 }, 5);
		let drained = 0;
		queue.on('drained', () => drained++);
		queue.drainWaiters = 1;
		assert.strictEqual(queue.getNextMessage(), undefined);
		assert.strictEqual(drained, 0);
		assert.strictEqual(queue.getNextMessage().n, 2);
		queue.getNextMessage();
		assert.strictEqual(drained, 1);
	});

	it('finishes delivering a backlog message before the next, when a listener adds another as it handles one', () => {
		const queue = new BoundedEventQueue(4, 100);
		for (let n = 1; n <= 3; n++) queue.deliver({ n }, 5);
		const trace = [];
		queue.on('data', (message) => {
			trace.push(`start ${message.n}`);
			if (message.n === 1) queue.on('data', (later) => trace.push(`second ${later.n}`));
			trace.push(`end ${message.n}`);
		});
		assert.deepEqual(trace, ['start 1', 'end 1', 'start 2', 'end 2', 'second 2', 'start 3', 'end 3', 'second 3']);
	});

	it('emits close once and tells its consumer when a queue whose sender went away is closed unread', () => {
		const queue = new BoundedEventQueue(4, 100);
		let closes = 0;
		let consumerClosed = 0;
		queue.on('close', () => closes++);
		queue.consumer = { wake() {}, closed: () => consumerClosed++ };
		queue.deliver({ n: 1 }, 5);
		queue.deliver({ n: 2 }, 5);
		queue.endWhenRead();
		queue.close();
		assert.ok(queue.closed);
		assert.strictEqual(closes, 1);
		assert.strictEqual(consumerClosed, 1);
		assert.strictEqual(queue.getNextMessage(), undefined);

		const read = new BoundedEventQueue(4, 100);
		let readConsumerClosed = 0;
		read.consumer = { wake() {}, closed: () => readConsumerClosed++ };
		read.deliver({ n: 1 }, 5);
		read.endWhenRead();
		assert.strictEqual(read.getNextMessage().n, 1);
		assert.ok(read.closed);
		assert.strictEqual(readConsumerClosed, 1);
	});

	it('ends iteration once its unread messages are read after the sender goes away, emitting close once', async () => {
		const queue = new BoundedEventQueue(4, 100);
		let closes = 0;
		queue.on('close', () => closes++);
		queue.deliver({ n: 1 }, 5);
		queue.deliver({ n: 2 }, 5);
		queue.endWhenRead();
		assert.strictEqual(closes, 1);
		assert.ok(!queue.closed, 'readable until read');
		const read = [];
		for await (const message of queue) read.push(message.n);
		assert.deepEqual(read, [1, 2]);
		assert.ok(queue.closed);
		assert.strictEqual(closes, 1);

		const idle = new BoundedEventQueue(4, 100);
		let idleCloses = 0;
		idle.on('close', () => idleCloses++);
		idle.endWhenRead();
		assert.ok(idle.closed);
		assert.strictEqual(idleCloses, 1);
	});

	it('delivers a message the data listener sends while it takes the backlog after that backlog, in order', () => {
		const queue = new BoundedEventQueue(4, 100);
		queue.deliver({ n: 1 }, 5);
		queue.deliver({ n: 2 }, 5);
		const received = [];
		queue.on('data', (message) => {
			received.push(message.n);
			if (message.n === 1) queue.deliver({ n: 3 }, 5);
		});
		assert.deepEqual(received, [1, 2, 3]);
		assert.strictEqual(queue.queuedBytes, 0);
	});

	it('discards its unread messages and their bytes when it closes', () => {
		const queue = new BoundedEventQueue(2, 10);
		queue.deliver({ n: 1 }, 9);
		queue.close();
		assert.strictEqual(queue.queuedBytes, 0);
		assert.strictEqual(queue.getNextMessage(), undefined);
		assert.strictEqual(queue.deliver({ n: 2 }, 1), false);
		assert.strictEqual(queue.queuedBytes, 0);
	});

	it('counts no bytes for a message sent without them while a delivery is under way', () => {
		const queue = new BoundedEventQueue(10, 10);
		queue.once('data', () => queue.push({ n: 'unsized' }));
		queue.deliver({ n: 'sized' }, 8);
		assert.strictEqual(queue.queue.length, 1);
		assert.strictEqual(queue.queuedBytes, 0);
		assert.ok(queue.canAccept(5));
	});

	it('hands a data listener closing the queue as it takes the backlog its final message', () => {
		const queue = new BoundedEventQueue(10, 100);
		queue.deliver({ n: 1 }, 1);
		queue.deliver({ n: 2 }, 1);
		const seen = [];
		queue.on('close', () => seen.push('close'));
		queue.on('data', (message) => {
			seen.push(message.n);
			if (message.n === 1) queue.close({ n: 'final' });
		});
		// after close: the drain that delivers it is the one the listener closed from
		assert.deepStrictEqual(seen, [1, 'close', 'final']);
	});
});

describe('The default Resource connect()', () => {
	const target = { subscribe: false };

	it('drops what the client sends, which it never reads, for either argument order', () => {
		for (const loadAsInstance of [undefined, false]) {
			class Plain extends Resource {
				static loadAsInstance = loadAsInstance;
			}
			const input = new BoundedEventQueue(2, 100);
			const resource = new Plain(null, {});
			if (loadAsInstance === false) resource.connect(target, input);
			else resource.connect(input, target);
			for (let i = 0; i < 5; i++) input.deliver({ i }, 10);
			assert.strictEqual(input.queue?.length ?? 0, 0, String(loadAsInstance));
			assert.ok(input.canAccept(10));
		}
	});

	it('leaves what the client sends to a connect() that overrides it, static or not', () => {
		class Reading extends Resource {
			connect(input, query) {
				return super.connect(input, query);
			}
		}
		// the base static dispatcher, which this override calls, reaches the instance method called directly below
		class StaticReading extends Resource {
			static connect(...args) {
				return super.connect(...args);
			}
		}
		for (const Overriding of [Reading, StaticReading]) {
			const input = new BoundedEventQueue(10, 100);
			new Overriding(null, {}).connect(input, target);
			input.deliver({ i: 1 }, 10);
			assert.strictEqual(input.queue.length, 1, Overriding.name);
		}
	});
});
