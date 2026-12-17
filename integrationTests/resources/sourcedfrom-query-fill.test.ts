import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

suite('sourcedFrom fills from REST queries and GraphQL', (ctx: ContextWithHarper) => {
	let headers: Record<string, string>;

	async function request(path: string, method = 'GET', body?: unknown) {
		const response = await fetch(`${ctx.harper.httpURL}${path}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		});
		const text = await response.text();
		assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
		return text ? JSON.parse(text) : undefined;
	}
	const sourceCalls = async (): Promise<string[]> => (await request('/Origin/')).calls;
	const graphql = async (query: string) => {
		const result = await request('/graphql', 'POST', { query });
		assert.equal(result.errors, undefined, JSON.stringify(result.errors));
		return result.data;
	};

	before(async () => {
		await setupHarperWithFixture(ctx, resolve(import.meta.dirname, 'sourcedfrom-query-fill'), {
			config: { threads: { count: 1 } },
			harperBinPath: resolve('dist/bin/harper.js'),
		});
		headers = {
			'Authorization': `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`,
			'Content-Type': 'application/json',
		};
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('a REST query by primary key reads an uncached record from the source', async () => {
		assert.deepEqual(await request('/Node/?id=12&select(id,name)'), [{ id: '12', name: 'by query' }]);
		assert.deepEqual(await sourceCalls(), ['12']);
		// the fill commits after the read resolves
		await waitFor(
			async () =>
				(await fetch(`${ctx.harper.httpURL}/Node/12`, { headers: { ...headers, 'Cache-Control': 'only-if-cached' } }))
					.status === 200,
			{ message: 'the fill of 12 was not committed' }
		);
		assert.deepEqual(await request('/Node/?id=12&select(id,name)'), [{ id: '12', name: 'by query' }]);
		assert.deepEqual(await sourceCalls(), ['12'], 'the second query was served from the cache');
	});

	test('a REST query by another attribute reads only cached records', async () => {
		assert.deepEqual(await request('/Node/?name=root'), []);
		assert.deepEqual(await sourceCalls(), ['12']);
	});

	test('a GraphQL root field by id and its parent edge read uncached records from the source', async () => {
		const data = await graphql('{ Node(id: "21") { id name parent { id name } } }');
		assert.deepEqual(data.Node, [{ id: '21', name: 'by GraphQL', parent: { id: '22', name: 'parent of 21' } }]);
		assert.deepEqual(await sourceCalls(), ['12', '21', '22']);
	});
});
