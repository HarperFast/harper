/** The restart is graceful, so it does not prove recovery from a crash. */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import {
	setupHarperWithFixture,
	teardownHarper,
	killHarper,
	startHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-derived-index-revalidation');
// The native HNSW plane is not built for Bun; uWS HTTP aborts on shutdown (harper#3176), and this suite restarts.
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || !!process.env.HARPER_UWS_HTTP;

const OPTIONS = {
	config: { threads: { count: 1 }, storage: { engine: 'rocksdb' } },
	env: { HARPER_STORAGE_ENGINE: 'rocksdb' },
	harperBinPath: resolve('dist/bin/harper.js'),
};
const HOUR = 3_600_000;
const NORTH = [1, 0, 0, 0];
const EAST = [0, 1, 0, 0];

suite('sourcedFrom revalidation of a table with derived indexes', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	let headers: Record<string, string>;

	async function request(path: string, method = 'GET', body?: unknown) {
		const response = await fetch(`${ctx.harper.httpURL}${path}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(45_000),
		});
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : undefined };
	}
	async function ok(path: string, method = 'GET', body?: unknown) {
		const response = await request(path, method, body);
		assert.strictEqual(response.status, 200, `${method} ${path}: ${JSON.stringify(response.body)}`);
		return response.body;
	}
	const setOrigin = (answer: { id: string; text?: string; vector?: number[]; keepFor?: number }) =>
		ok('/Origin/', 'POST', answer);
	const stored = (id: string) => ok(`/Stored/${id}`);

	async function fullTextReady() {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers,
			body: JSON.stringify({ operation: 'describe_table', database: 'data', table: 'Passage' }),
			signal: AbortSignal.timeout(30_000),
		});
		const description = await response.json();
		return description.full_text_indexes?.every(({ readiness }) => readiness.state === 'ready');
	}
	const indexesReady = () =>
		waitFor(async () => (await fullTextReady()) && (await stored('none')).vectorReadiness === 'ready', {
			timeout: 60_000,
			message: 'the derived indexes did not become ready',
		});

	async function matching(term: string) {
		const records = await ok('/Passage/', 'QUERY', {
			conditions: [
				{
					attribute: 'textSearch',
					comparator: 'matches',
					value: term,
					maxIndexLagMilliseconds: 0,
					waitForIndexMilliseconds: 30_000,
				},
			],
			select: ['id'],
		});
		return records.map(({ id }) => id);
	}
	const found = (term: string, ids: string[]) =>
		waitFor(async () => String(await matching(term)) === String(ids), {
			timeout: 30_000,
			message: `'${term}' should match [${ids}]`,
		});
	const vectorIndexCurrent = (id: string) =>
		waitFor(
			async () => {
				const { row, vectorMapping } = await stored(id);
				return row?.text == null
					? vectorMapping === undefined
					: vectorMapping?.version === row.version && !vectorMapping.pending;
			},
			{ timeout: 30_000, message: `the vector index does not hold the stored version of ${id}` }
		);

	async function cachedThenExpired(id: string, text: string) {
		await setOrigin({ id, text, vector: NORTH });
		assert.strictEqual((await ok(`/Passage/${id}`)).text, text);
		await waitFor(async () => !(await stored(id)).filling && (await stored(id)).row?.text === text);
		// for its wait on index coverage: the record may already be expired, which a search leaves out
		await matching(text);
		await vectorIndexCurrent(id);
		await waitFor(async () => (await stored(id)).row.expiresAt < Date.now(), {
			timeout: 10_000,
			message: `${id} did not expire`,
		});
		return stored(id);
	}
	async function revalidated(id: string, before: { calls: number; row: { version: number } }) {
		await waitFor(async () => {
			const { filling, row } = await stored(id);
			return !filling && row.version !== before.row.version;
		});
		const after = await stored(id);
		assert.strictEqual(after.calls, before.calls + 1, 'the read went to the source once');
		return after;
	}

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, OPTIONS);
		headers = {
			'Authorization': `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`,
			'Content-Type': 'application/json',
		};
		await indexesReady();
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	// each case runs once, so the restart case seeds whatever was not run before it
	const once = (run: () => Promise<void>) => {
		let done: Promise<void>;
		return () => (done ??= run());
	};
	const changedValue = once(async () => {
		const before = await cachedThenExpired('changed', 'alphaword');
		await setOrigin({ id: 'changed', text: 'betaword', vector: EAST, keepFor: HOUR });
		assert.strictEqual((await ok('/Passage/changed')).text, 'betaword');
		await revalidated('changed', before);
		await found('betaword', ['changed']);
		assert.deepStrictEqual(await matching('alphaword'), []);
		await vectorIndexCurrent('changed');
		assert.notStrictEqual((await stored('changed')).vectorMapping.signature, before.vectorMapping.signature);
	});
	const sameValue = once(async () => {
		const before = await cachedThenExpired('same', 'gammaword');
		await setOrigin({ id: 'same', text: 'gammaword', vector: NORTH, keepFor: HOUR });
		assert.strictEqual((await ok('/Passage/same')).text, 'gammaword');
		await revalidated('same', before);
		await found('gammaword', ['same']);
		await vectorIndexCurrent('same');
	});
	const removedRecord = once(async () => {
		const before = await cachedThenExpired('removed', 'deltaword');
		await setOrigin({ id: 'removed' });
		assert.strictEqual((await request('/Passage/removed')).status, 404);
		const after = await revalidated('removed', before);
		assert.strictEqual(after.row.text, null);
		await found('deltaword', []);
		await vectorIndexCurrent('removed');
	});

	test('indexes the value an expired record revalidates to', { timeout: 120_000 }, changedValue);
	test('keeps a record revalidated to the same value searchable', { timeout: 120_000 }, sameValue);
	test('drops the entries of a record the source no longer has', { timeout: 120_000 }, removedRecord);

	test('holds all of it after a restart', { timeout: 300_000 }, async () => {
		await changedValue();
		await sameValue();
		await removedRecord();
		const changed = await stored('changed');
		await killHarper(ctx);
		await startHarper(ctx, OPTIONS);
		await indexesReady();
		assert.deepStrictEqual(await matching('betaword'), ['changed']);
		assert.deepStrictEqual(await matching('alphaword'), []);
		assert.deepStrictEqual(await matching('gammaword'), ['same']);
		assert.deepStrictEqual(await matching('deltaword'), []);
		for (const id of ['changed', 'same', 'removed']) await vectorIndexCurrent(id);
		const restarted = await stored('changed');
		assert.strictEqual(restarted.row.version, changed.row.version);
		assert.strictEqual(restarted.calls, 0, 'nothing was read from the source again');
	});
});
