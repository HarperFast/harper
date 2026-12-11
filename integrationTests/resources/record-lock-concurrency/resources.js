// Record-lock concurrency fixture (harper#483, Phase 0).
//
// POST /LockedIncrement/ { id, timeout?, mode? }
//   Under `tables.Counter.lock(id)` (transaction-scoped): read n, write n + 1, commit. Responds with
//   the holder interval [start, end] (start after the lock committed, end before the commit that
//   releases it) and the worker thread that served it.
//   mode: 'worker-mutex' replaces the record lock with a per-worker async mutex — the control that
//   proves the assertions can fail: each worker admits one holder at a time, but the workers do not
//   see each other, so holders overlap across threads and increments are lost.
// POST /LockHold/ { id, lease } — take a held lock ({ hold: true }) and return without releasing it;
//   only its lease ends it (the abandoned-holder case).
// POST /LockAcrossCheckpoint/ { id } — two transaction-scoped lock(id) waiters wake while the request's
//   own mid-scope commit is held open on a blob save; responds with what settled before that commit did,
//   then increments n under the lock (harper#4080).
import { threadId } from 'node:worker_threads';
import { PassThrough } from 'node:stream';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

let workerMutex = Promise.resolve();
function withWorkerMutex(fn) {
	const run = workerMutex.then(fn, fn);
	workerMutex = run.then(
		() => undefined,
		() => undefined
	);
	return run;
}

export class LockedIncrement extends Resource {
	static loadAsInstance = false;

	async post(query, body) {
		const id = body?.id ?? 'default';
		const mode = body?.mode ?? 'record-lock';
		const timeout = body?.timeout;
		if (mode === 'worker-mutex') {
			return withWorkerMutex(async () => {
				const start = Date.now();
				const current = (await tables.Counter.get(id))?.n ?? 0;
				await tables.Counter.put({ id, n: current + 1 });
				return { id, start, end: Date.now(), worker: threadId, mode };
			});
		}
		const record = await tables.Counter.lock(id, timeout ? { timeout } : undefined);
		const start = Date.now();
		record.set('n', (record.getProperty('n') ?? 0) + 1);
		await record.save();
		return { id, start, end: Date.now(), worker: threadId, mode };
	}
}

export class LockHold extends Resource {
	static loadAsInstance = false;

	async post(query, body) {
		const id = body?.id ?? 'default';
		const record = await tables.Counter.lock(id, { hold: true, lease: body?.lease ?? 2000 });
		return {
			id,
			worker: threadId,
			n: record.getProperty('n'),
		};
	}
}

function settle(promise) {
	return promise.then(
		(value) => ({ value }),
		(error) => ({ error })
	);
}

async function until(condition) {
	const deadline = Date.now() + 10_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('the checkpoint fixture timed out');
		await sleep(1);
	}
}

export class LockAcrossCheckpoint extends Resource {
	static loadAsInstance = false;

	async post(query, body) {
		const id = body?.id ?? 'checkpoint';
		const context = this.getContext();
		const contender = await tables.Counter.lock(id, { hold: true, lease: 10_000 }, {});
		await tables.Counter.put({ id: `${id}-head`, n: 0 }, context);
		const waiters = [
			settle(tables.Counter.lock(id, { timeout: 5_000 }, context)),
			settle(tables.Counter.lock(id, { timeout: 5_000 }, context)),
		];
		const settledEarly = [];
		for (const waiter of waiters) waiter.then((outcome) => settledEarly.push(outcome.error?.message ?? 'admitted'));
		const slow = new PassThrough();
		await tables.CheckpointBlob.put({ id, blob: createBlob(slow) }, context);
		const txn = context.transaction;
		const committing = txn.commit();
		slow.write(Buffer.alloc(16384, 'a'));
		await until(() => txn.committing);
		await contender.unlock();
		await until(() => settledEarly.length > 0 || (txn.commitSettleWaiters?.length ?? 0) >= 2);
		const beforeCommitSettled = [...settledEarly];
		slow.end(Buffer.alloc(16384, 'b'));
		await committing;
		const [led, followed] = await Promise.all(waiters);
		const failure = led.error ?? followed.error;
		if (failure) return { settledEarly: beforeCommitSettled, error: failure.message, status: failure.statusCode };
		led.value.set('n', (led.value.getProperty('n') ?? 0) + 1);
		return { settledEarly: beforeCommitSettled, worker: threadId };
	}
}

async function waitForBarrier(context, n) {
	const barrierDir = context.headers?.get?.('x-test-barrier');
	if (!barrierDir) return;
	writeFileSync(join(barrierDir, String(n)), '');
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline && readdirSync(barrierDir).length < 16) {
		await sleep(5);
	}
}

export class ConditionalCounter extends tables.Counter {
	async put(data, target) {
		const context = this.getContext();
		context.responseHeaders.set('X-Test-Worker', String(threadId));
		const result = await super.put(data, target);
		await waitForBarrier(context, data?.n);
		return result;
	}

	async patch(data, target) {
		const context = this.getContext();
		context.responseHeaders.set('X-Test-Worker', String(threadId));
		const result = await super.patch(data, target);
		await waitForBarrier(context, data?.n);
		return result;
	}
}

export class ConditionalTrackedCounter extends tables.Counter {
	patch(data) {
		this.addTo('n', data.add);
		this.holders = data.holders;
		return this.save();
	}
}

export class ConditionalShortCircuit extends tables.Counter {
	patch() {
		throw new Response('ok', { status: 200 });
	}
}

// POST /KeysLockedTransfer/ { from, to, reversed? } — `reversed` declares the keys in the opposite order.
export class KeysLockedTransfer extends Resource {
	static loadAsInstance = false;

	async post(query, { from, to, reversed }) {
		return tables.Counter.withKeysLocked(reversed ? [to, from] : [from, to], async (context) => {
			const source = (await tables.Counter.get(from, context))?.n ?? 0;
			const target = (await tables.Counter.get(to, context))?.n ?? 0;
			await tables.Counter.put({ id: from, n: source - 1 }, context);
			await tables.Counter.put({ id: to, n: target + 1 }, context);
			return { source, worker: threadId };
		});
	}
}
