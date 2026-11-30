/**
 * A schema's `@deprecated` field directive reaches the OpenAPI document and MCP tool schemas (#4681).
 *
 * Skipped on Windows for the same reason as the sibling static-properties suite: `restart_service
 * http_workers` after a component install crashes Harper on the single-worker model (HarperFast/harper#549).
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import request from 'supertest';
import { setupHarperWithFixture, teardownHarper } from '@harperfast/integration-testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, '../fixtures/deprecated-fields');
const NAME_SCHEMA = {
	type: 'string',
	description: 'The display name.\n\nDeprecated (sunset 2027-06-01): renamed to title',
	deprecated: true,
};

suite('@deprecated fields in OpenAPI and MCP', { skip: process.platform === 'win32' }, (ctx) => {
	let client;
	let mcpClient;
	let mcpTransport;

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { mcp: { application: { mountPath: '/mcp' } } },
			env: {},
		});
		client = createApiClient(ctx.harper);
		mcpTransport = new StreamableHTTPClientTransport(new URL('/mcp', ctx.harper.httpURL), {
			requestInit: {
				headers: {
					Authorization: `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`,
				},
			},
		});
		mcpClient = new Client({ name: 'deprecated-fields-e2e', version: '1.0.0' }, { capabilities: {} });
		await mcpClient.connect(mcpTransport);
	});

	after(async () => {
		await mcpTransport?.close();
		await teardownHarper(ctx);
	});

	test('the OpenAPI document marks the property and its query parameter deprecated', async () => {
		const { body } = await client.reqRest('/openapi').expect(200);
		const { properties } = body.components.schemas.DeprecatedProduct;
		assert.deepEqual(properties.name, NAME_SCHEMA);
		assert.deepEqual(properties.legacyCode, { type: 'string', deprecated: true });
		assert.equal(properties.title.deprecated, undefined);
		const parameters = body.paths['/DeprecatedProduct/'].get.parameters;
		assert.equal(parameters.find((parameter) => parameter.name === 'name').deprecated, true);
		assert.equal(parameters.find((parameter) => parameter.name === 'title').deprecated, undefined);
	});

	test('MCP tool schemas mark the field deprecated', async () => {
		const { tools } = await mcpClient.listTools();
		const create = tools.find((tool) => tool.name === 'create_DeprecatedProduct');
		assert.ok(create, `create_DeprecatedProduct missing from tools/list: ${tools.map((tool) => tool.name).join(', ')}`);
		assert.deepEqual(create.inputSchema.properties.name, NAME_SCHEMA);
		assert.equal(create.inputSchema.properties.legacyCode.deprecated, true);
		assert.equal(create.inputSchema.properties.title.deprecated, undefined);
	});

	test('a deprecated field still reads, writes and indexes as before', async () => {
		await request(client.restURL)
			.put('/DeprecatedProduct/p1')
			.set(client.headers)
			.send({ sku: 'p1', name: 'old', legacyCode: 'L1' })
			.expect(204);
		const { body } = await client.reqRest('/DeprecatedProduct/?legacyCode=L1').expect(200);
		assert.deepEqual(
			body.map((record) => [record.sku, record.name]),
			[['p1', 'old']]
		);
	});
});
