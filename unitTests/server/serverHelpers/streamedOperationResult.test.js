'use strict';

require('../../testUtils');
const assert = require('node:assert');
const { MessageChannel } = require('node:worker_threads');
const { serveStreamedResult, readStreamedResult } = require('#src/server/serverHelpers/registeredOperations');
const { ClientError } = require('#src/utility/errors/hdbError');
const { waitFor } = require('../../waitFor.js');

function streamed(result) {
	const { port1, port2 } = new MessageChannel();
	serveStreamedResult(result, port1);
	return readStreamedResult(port2);
}

describe('an operation result streamed between threads', () => {
	it('delivers every row of an async iterable in chunks pulled by the reader', async () => {
		let produced = 0;
		async function* rows() {
			for (let i = 0; i < 1234; i++) {
				produced++;
				yield { id: i, value: i * 2 };
			}
		}
		const received = [];
		const iterable = streamed(rows());
		for await (const row of iterable) {
			received.push(row);
			// the producer runs at most one chunk ahead of the reader
			assert.ok(produced - received.length <= 500, `${produced} produced, ${received.length} read`);
		}
		assert.strictEqual(received.length, 1234);
		assert.deepStrictEqual(received[1233], { id: 1233, value: 2466 });
	});

	it('bounds a message of text chunks by length, as a scrape streams them', async () => {
		let produced = 0;
		function* chunks() {
			for (let i = 0; i < 100; i++) {
				produced++;
				yield 'x'.repeat(16 * 1024);
			}
		}
		let received = 0;
		for await (const chunk of streamed(chunks())) {
			received++;
			assert.strictEqual(chunk.length, 16 * 1024);
			assert.ok(produced - received <= 16, `${produced} produced, ${received} read`);
		}
		assert.strictEqual(received, 100);
	});

	it('carries a text chunk that would cross the limit into the next message', async () => {
		const { port1, port2 } = new MessageChannel();
		serveStreamedResult([200, 100, 300, 10].map((kilo) => 'x'.repeat(kilo * 1024)).values(), port1);
		const messages = [];
		try {
			for (;;) {
				const message = new Promise((resolve, reject) => {
					port2.once('message', resolve);
					port2.once('close', () => reject(new Error('the producer closed the port')));
				});
				port2.postMessage({ type: 'next' });
				const { items, done, error } = await message;
				assert.strictEqual(error, undefined);
				messages.push(items.map((item) => item.length / 1024));
				if (done) break;
			}
		} finally {
			port2.close();
		}
		assert.deepStrictEqual(messages, [[200], [100], [300], [10]]);
	});

	it('sends a message that reached the limit without waiting for the next item', async () => {
		let release;
		const gate = new Promise((resolve) => (release = resolve));
		async function* chunks() {
			for (let i = 0; i < 16; i++) yield 'x'.repeat(16 * 1024);
			await gate;
			yield 'y';
		}
		const iterator = streamed(chunks())[Symbol.asyncIterator]();
		let timer;
		const first = await Promise.race([
			iterator.next(),
			new Promise((resolve, reject) => (timer = setTimeout(() => reject(new Error('no message')), 2000))),
		]);
		clearTimeout(timer);
		assert.strictEqual(first.value.length, 16 * 1024);
		release();
		let rest = 0;
		for (let step = await iterator.next(); !step.done; step = await iterator.next()) rest++;
		assert.strictEqual(rest, 16);
	});

	it('resolves rows that are promises, as a search result yields them', async () => {
		const received = [];
		for await (const row of streamed([Promise.resolve({ a: 1 }), { a: 2 }].values())) received.push(row);
		assert.deepStrictEqual(received, [{ a: 1 }, { a: 2 }]);
	});

	it('ends the producer when the reader stops early', async () => {
		let finished = false;
		async function* rows() {
			try {
				for (let i = 0; ; i++) yield { i };
			} finally {
				finished = true;
			}
		}
		for await (const row of streamed(rows())) {
			if (row.i === 10) break;
		}
		await waitFor(() => finished, { timeout: 5000, message: 'the producer was returned' });
	});

	it('rethrows a producer error under its class name', async () => {
		class NotFoundHere extends ClientError {}
		async function* rows() {
			yield { i: 1 };
			throw new NotFoundHere('missing', 404);
		}
		const received = [];
		await assert.rejects(
			(async () => {
				for await (const row of streamed(rows())) received.push(row);
			})(),
			(error) => error.constructor.name === 'NotFoundHere' && error.statusCode === 404 && error.message === 'missing'
		);
		assert.deepStrictEqual(received, [{ i: 1 }]);
	});

	it('fails the reader when the producing side goes away', async () => {
		const { port1, port2 } = new MessageChannel();
		const iterable = readStreamedResult(port2);
		port1.close();
		await assert.rejects(async () => {
			for await (const _row of iterable);
		}, /stopped before it finished/);
	});
});
