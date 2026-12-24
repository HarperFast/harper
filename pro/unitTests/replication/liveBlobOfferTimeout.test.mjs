/** When a sender gives up on an unanswered blob offer. A real `ws` pair, so the kernel buffers and pings are real. */
import assert from 'node:assert';
import { once } from 'node:events';
import { decode, encode } from 'msgpackr';
import { WebSocket, WebSocketServer } from 'ws';
import { getBlobHoldStateForTesting, getFileId } from '#src/resources/blob';
import { databases } from '#src/resources/databases';
import { loadGQLSchema } from '#src/resources/graphql';
import { getThisNodeName } from '#src/server/nodeName';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { databaseSubscriptions, PING_TIMEOUT, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const NODE_NAME = 140;
const BLOB_CHUNK = 146;
const LIVE_BLOB_REUSE_FRAME = 156;
const LIVE_BLOB_REUSE_RESULT = 157;
const LIVE_BLOB_REUSE_READY = 158;
const DATABASE = 'liveBlobOfferTimeout';
const PEER = 'offer-timeout-peer';
const SWEEP_INTERVAL = 60_000;

async function until(predicate, what) {
	const end = Date.now() + 10_000;
	while (!predicate()) {
		assert.ok(Date.now() < end, `timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe('the timeout of an unanswered live blob offer', function () {
	this.timeout(30_000);
	let Rows, server, fileId;
	// per test: both ends of the link, the sender's periodic sweep and its receive watchdog
	let sender,
		peer,
		runSweep,
		runReceiveWatchdog,
		elapsed,
		offersSent,
		offers,
		answering,
		answerWithPong,
		pongsPerPing,
		closed;

	before(async () => {
		setHdbBasePath(process.env.STORAGE_PATH);
		await loadGQLSchema(
			`type OfferRows @table(database: "${DATABASE}", audit: true) { id: ID @primaryKey step: Int filler: String payload: Blob }`
		);
		Rows = databases[DATABASE].OfferRows;
		setReplicator(DATABASE, Rows, {});
		await until(() => databaseSubscriptions.get(DATABASE)?.auditStore, 'the database subscription');
		server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
		await once(server, 'listening');
	});
	after(() => server.close());

	const subscribe = (nodes) => peer.send(encode([SUBSCRIPTION_REQUEST, nodes, []]));
	const answer = (offerIds) => peer.send(encode([LIVE_BLOB_REUSE_RESULT, offerIds.map((id) => [id, false])]));
	// 'close' is not emitted until a paused peer reads the close frame
	const isOpen = () => sender.readyState === WebSocket.OPEN;
	const holds = () => {
		const { table, slot } = getBlobHoldStateForTesting(Rows.primaryStore.rootStore, fileId);
		return Atomics.load(table, slot);
	};
	/** Everything each side sent before this has been handled, pongs included. */
	async function exchange() {
		const payload = `exchange-${Math.random()}`;
		const answered = new Promise((resolve) =>
			sender.on('pong', function onPong(data) {
				if (data.toString() !== payload) return;
				sender.off('pong', onPong);
				resolve();
			})
		);
		sender.ping(payload);
		await answered;
		await new Promise(setImmediate);
	}
	/** Runs the sender's next sweep as if its interval had passed. */
	function sweep() {
		elapsed += SWEEP_INTERVAL;
		const realNow = Date.now;
		Date.now = () => realNow() + elapsed;
		try {
			runSweep();
		} finally {
			Date.now = realNow;
		}
	}
	/** Writes the row again with the blob it already has. */
	async function putAgain(step, filler) {
		const { payload } = await Rows.get('row');
		await Rows.put({ id: 'row', step, filler, payload });
	}
	/** Holds the sender in back-pressure behind a paused peer, with one more offer encoded in a frame it has not sent. */
	async function holdInBackPressure() {
		peer.pause();
		let puts = 0;
		while (!sender._socket.writableNeedDrain) {
			assert.ok(puts < 100, 'the paused peer never caused back-pressure');
			await putAgain(++puts, 'f'.repeat(1 << 20));
			await until(() => holds() === puts, 'the offer to be encoded');
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await putAgain(++puts);
		await until(() => holds() === puts, 'the last offer to be encoded');
		assert.strictEqual(offersSent, puts - 1, 'the last offer must still be unsent');
		assert.strictEqual(offers.length, 0, 'the peer must not have read an offer');
		return puts;
	}

	beforeEach(async () => {
		await Rows.put({ id: 'before', step: 0 }); // the subscription must not start before retained history
		await new Promise((resolve) => setTimeout(resolve, 5));
		const startTime = Date.now();
		await new Promise((resolve) => setTimeout(resolve, 5));

		elapsed = 0;
		offersSent = 0;
		offers = [];
		answering = true;
		closed = undefined;
		const accepted = once(server, 'connection');
		peer = new WebSocket(`ws://127.0.0.1:${server.address().port}`, { autoPong: false });
		answerWithPong = false;
		pongsPerPing = 1;
		peer.on('ping', (payload) => {
			peer._socket.cork(); // one write, so the sender reads both at once
			if (answerWithPong) answer(offers);
			for (let i = 0; i < pongsPerPing; i++) peer.pong(payload);
			peer._socket.uncork();
		});
		[sender] = await accepted;
		sender.on('close', () => (closed = true));
		const send = sender.send;
		sender.send = function (data, ...args) {
			if (data[0] > 127 && decode(data)[0] === LIVE_BLOB_REUSE_FRAME) offersSent++;
			return send.call(this, data, ...args);
		};
		const completed = [];
		peer.on('message', (data) => {
			const [command, body, sentOffers] = data[0] > 127 ? decode(data) : [];
			if (command === BLOB_CHUNK && body.finished) completed.push(body.fileId);
			if (command !== LIVE_BLOB_REUSE_FRAME) return;
			const offerIds = sentOffers.map(([, , offerId]) => offerId);
			offers.push(...offerIds);
			if (answering) answer(offerIds);
		});
		if (peer.readyState !== WebSocket.OPEN) await once(peer, 'open');

		const realSetInterval = globalThis.setInterval;
		const realSetTimeout = globalThis.setTimeout;
		globalThis.setInterval = (callback, delay, ...args) => {
			if (delay === SWEEP_INTERVAL) runSweep = callback;
			return realSetInterval(callback, delay, ...args);
		};
		globalThis.setTimeout = (callback, delay, ...args) => {
			if (delay === PING_TIMEOUT) runReceiveWatchdog = callback;
			return realSetTimeout(callback, delay, ...args);
		};
		try {
			replicateOverWS(sender, {}, { name: PEER, replicates: true });
		} finally {
			globalThis.setInterval = realSetInterval;
			globalThis.setTimeout = realSetTimeout;
		}
		peer.send(encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
		await exchange();
		subscribe([{ name: getThisNodeName(), startTime, tables: [], replicateByDefault: true }]);
		await Rows.put({ id: 'row', step: 0, payload: await createBlob(Buffer.alloc(20_000, 'a')) });
		await until(() => completed.length > 0, 'the first transfer');
		fileId = getFileId((await Rows.get('row')).payload);
		assert.deepStrictEqual(completed, [fileId]);
		peer.send(encode([LIVE_BLOB_REUSE_READY, fileId]));
		await exchange();
		await until(() => holds() === 0, 'the first transfer to release the file');
	});
	afterEach(async () => {
		sender.terminate();
		peer.terminate();
		await until(() => closed, 'the link to close');
		await until(() => holds() === 0, 'the closed link to release the file');
	});

	it('stays open while the peer is paused and this side is held in back-pressure', async () => {
		const puts = await holdInBackPressure();
		for (let i = 0; i < 6; i++) sweep();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(isOpen(), 'six minutes of back-pressure must not close the link');
		assert.strictEqual(holds(), puts);

		peer.resume();
		await until(() => offers.length === puts && holds() === 0, 'every offer to complete');
		assert.ok(isOpen(), 'the link must stay open');
	});

	it('stays open while an offer waits in kernel buffers with no back-pressure to see', async () => {
		peer.pause();
		await putAgain(1);
		await until(() => offersSent === 1, 'the offer to be sent');
		assert.ok(!sender._socket.writableNeedDrain);
		for (let i = 0; i < 6; i++) sweep();
		// a paused peer keeps pinging, which is what keeps the receive watchdog from closing a healthy link
		peer.ping();
		await once(sender, 'ping');
		runReceiveWatchdog();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(isOpen(), 'the link must stay open');
		assert.strictEqual(offers.length, 0, 'the peer must not have read the offer');
		assert.strictEqual(holds(), 1);

		peer.resume();
		await until(() => offers.length === 1 && holds() === 0, 'the offer to complete');
		assert.ok(isOpen(), 'the link must stay open');
	});

	it('closes the link and releases the file when a reading peer never answers', async () => {
		answering = false;
		await putAgain(1);
		await until(() => offers.length === 1, 'the peer to read the offer');
		for (let i = 0; i < 3; i++) {
			sweep();
			await exchange();
			assert.ok(isOpen(), `closed after ${i + 1} sweeps`);
			assert.strictEqual(holds(), 1);
		}
		const closing = once(peer, 'close');
		sweep();
		const [code, reason] = await closing;
		assert.deepStrictEqual([code, reason.toString()], [1011, 'Live blob offer timed out']);
		await until(() => holds() === 0, 'the file to be released');
	});

	it('does not count a pause that follows an answered ping', async () => {
		answering = false;
		await putAgain(1);
		await until(() => offers.length === 1, 'the peer to read the offer');
		for (let i = 0; i < 2; i++) {
			sweep();
			await exchange();
		}
		peer.pause();
		for (let i = 0; i < 6; i++) sweep();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(isOpen(), 'the link must stay open');
		assert.strictEqual(holds(), 1);

		peer.resume();
		answer(offers);
		await until(() => holds() === 0, 'the late answer to settle the offer');
		sweep();
		await exchange();
		assert.ok(isOpen(), 'the link must stay open');
	});

	it('does not count a pong while the answer ahead of it is still queued on this side', async () => {
		answering = false;
		await putAgain(1);
		await until(() => offers.length === 1, 'the peer to read the offer');
		for (let i = 0; i < 2; i++) {
			sweep();
			await exchange();
		}
		answerWithPong = true;
		let heldAtPong;
		sender.once('pong', () => {
			heldAtPong = holds();
			sweep();
		});
		sweep();
		await until(() => holds() === 0, 'the answer to settle the offer');
		assert.strictEqual(heldAtPong, 1, 'the answer must still be queued when its pong arrives');
		assert.ok(isOpen(), 'the link must stay open');
	});

	it('refuses an answer to an offer it has not sent', async () => {
		answering = false;
		await holdInBackPressure();
		const closing = once(peer, 'close');
		answer([-offersSent - 1]);
		peer.resume();
		const [code, reason] = await closing;
		assert.deepStrictEqual([code, reason.toString()], [1011, 'Error handling incoming replication message']);
		assert.strictEqual(offers.length, offersSent, 'the unsent offer was never published');
	});

	it('counts a repeated pong once', async () => {
		answering = false;
		pongsPerPing = 3;
		await putAgain(1);
		await until(() => offers.length === 1, 'the peer to read the offer');
		for (let i = 0; i < 3; i++) {
			sweep();
			await exchange();
			assert.ok(isOpen(), `closed after ${i + 1} sweeps`);
		}
	});

	it('leaves a peer that stops reading and sending to the receive watchdog, which releases the file', async () => {
		peer.pause();
		await putAgain(1);
		await until(() => holds() === 1, 'the offer');
		for (let i = 0; i < 6; i++) sweep();
		assert.ok(isOpen(), 'the link must stay open');
		// its first check may only see bytes that arrived since it was armed
		runReceiveWatchdog();
		if (isOpen()) runReceiveWatchdog();
		await until(() => closed && holds() === 0, 'the watchdog to close the link and release the file');
	});

	it('releases an offer whose frame was never sent when its subscription ends', async () => {
		const puts = await holdInBackPressure();
		subscribe([]);
		await until(() => holds() === puts - 1, 'the unsent offer to be released');
		peer.resume();
		await until(() => holds() === 0, 'the sent offers to be answered');
		assert.strictEqual(offers.length, puts - 1, 'the released offer was never sent');
		assert.ok(isOpen(), 'the link must stay open');
	});
});
