const assert = require('assert');
const { BoundedEventQueue } = require('#src/resources/IterableEventQueue');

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

	it('keeps a data listener that throws on the backlog installed, so a later message reaches it', () => {
		const queue = new BoundedEventQueue(4, 100);
		queue.deliver({ n: 1 }, 5);
		queue.deliver({ n: 2 }, 5);
		const received = [];
		const listener = (message) => {
			received.push(message.n);
			if (message.n === 1) throw new Error('listener failed');
		};
		assert.throws(() => queue.on('data', listener), /listener failed/);
		assert.strictEqual(queue.listenerCount('data'), 1);
		queue.deliver({ n: 3 }, 5);
		assert.deepEqual(received, [1, 3]);
		assert.strictEqual(queue.queuedBytes, 5, 'what the listener never took is still counted');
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
});
