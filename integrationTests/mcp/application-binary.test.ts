/**
 * MCP application profile — binary attributes travel as the base64 strings the generated tools advertise.
 *
 * The SDK client caches each tool's outputSchema at `listTools()` and validates `structuredContent`
 * against it on every later call, throwing -32602 on a mismatch, so `get_*` passing here is the
 * client-side check. What was stored is read back through a REST resource, not through MCP.
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, deepStrictEqual, match } from 'node:assert';
import { resolve } from 'node:path';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const FIXTURE_PATH = resolve(import.meta.dirname, '../fixtures/mcp-binary');
const INLINE_LIMIT = 1024 * 1024;

interface SdkToolResult {
	isError?: boolean;
	content?: Array<{ type: string; text?: string }>;
	structuredContent?: Record<string, unknown>;
}

function authHeader(ctx: ContextWithHarper): string {
	return `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`;
}

function textFrame(result: SdkToolResult): string {
	return (result.content ?? []).map((c) => c.text ?? '').join('');
}

const DATA = Buffer.from([0, 1, 2, 250, 255]);
const CHUNKS = [Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([0xff, 0xfe])];
const BODY = Buffer.from(Array.from({ length: 20000 }, (_, index) => (index * 31) % 256));

const DOC = {
	id: 'doc-1',
	name: 'AAEC',
	data: DATA.toString('base64'),
	chunks: CHUNKS.map((chunk) => chunk.toString('base64')),
	body: BODY.toString('base64'),
};

suite('MCP application profile — binary attributes as base64', (ctx: ContextWithHarper) => {
	let client: Client;
	let transport: StreamableHTTPClientTransport;

	async function storedBytes(id: string): Promise<Response> {
		return fetch(new URL(`/BinaryDocBytes/${id}`, ctx.harper.httpURL), {
			headers: { Authorization: authHeader(ctx), Accept: 'application/json' },
		});
	}

	async function callTool(name: string, args: Record<string, unknown>): Promise<SdkToolResult> {
		return (await client.callTool({ name, arguments: args })) as SdkToolResult;
	}

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { mcp: { application: { mountPath: '/mcp' } } },
			env: {},
		});
		transport = new StreamableHTTPClientTransport(new URL('/mcp', ctx.harper.httpURL), {
			requestInit: { headers: { Authorization: authHeader(ctx) } },
		});
		client = new Client({ name: 'mcp-binary', version: '1.0.0' }, { capabilities: {} });
		await client.connect(transport);
		const { tools } = await client.listTools();
		const getTool = tools.find((tool) => tool.name === 'get_BinaryDoc');
		ok(getTool?.outputSchema, 'get_BinaryDoc advertises an outputSchema the client will validate against');
		const createTool = tools.find((tool) => tool.name === 'create_BinaryDoc');
		const properties = createTool?.inputSchema.properties as Record<string, { contentEncoding?: string }>;
		strictEqual(properties.body.contentEncoding, 'base64');
	});

	after(async () => {
		await transport?.close();
		await teardownHarper(ctx);
	});

	test('create_BinaryDoc stores the bytes the base64 encodes', async () => {
		const result = await callTool('create_BinaryDoc', DOC);
		strictEqual(result.isError, undefined, textFrame(result));
		deepStrictEqual(result.structuredContent, { id: 'doc-1' });

		const response = await storedBytes('doc-1');
		strictEqual(response.status, 200);
		deepStrictEqual(await response.json(), {
			data: DATA.toString('hex'),
			chunks: CHUNKS.map((chunk) => chunk.toString('hex')),
			body: BODY.toString('hex'),
		});
	});

	test('get_BinaryDoc returns the same base64 and passes the client’s outputSchema validation', async () => {
		const result = await callTool('get_BinaryDoc', { id: 'doc-1' });
		strictEqual(result.isError, undefined, textFrame(result));
		deepStrictEqual(result.structuredContent, DOC);
		deepStrictEqual(JSON.parse(textFrame(result)), DOC);
	});

	test('search_BinaryDoc returns the same base64 in its rows', async () => {
		const result = await callTool('search_BinaryDoc', {
			conditions: [{ attribute: 'id', comparator: 'equals', value: 'doc-1' }],
		});
		strictEqual(result.isError, undefined, textFrame(result));
		deepStrictEqual(result.structuredContent, { rows: [DOC] });
	});

	test('invalid base64 is a tool error, and nothing is written', async () => {
		const result = await callTool('create_BinaryDoc', { id: 'doc-bad', data: 'AB==', chunks: ['AA==', 'AA'] });
		strictEqual(result.isError, true);
		const error = JSON.parse(textFrame(result));
		strictEqual(error.tool, 'create_BinaryDoc');
		match(error.message, /"data" is not valid base64/);
		const response = await storedBytes('doc-bad');
		strictEqual(response.status, 404, `doc-bad was not written: ${await response.text()}`);
	});

	test('a Blob over the inline limit is a clear tool error, and get_attributes reads the rest', async () => {
		const big = Buffer.alloc(INLINE_LIMIT + 1, 0xab);
		const created = await callTool('create_BinaryDoc', { id: 'doc-big', name: 'big', body: big.toString('base64') });
		strictEqual(created.isError, undefined, textFrame(created));

		const result = await callTool('get_BinaryDoc', { id: 'doc-big' });
		strictEqual(result.isError, true);
		const { message } = JSON.parse(textFrame(result));
		match(message, /exceeds the 1048576-byte inline limit at "body" \(1048577 bytes\)/);
		match(message, /get_attributes/);

		const projected = await callTool('get_BinaryDoc', { id: 'doc-big', get_attributes: ['id', 'name'] });
		strictEqual(projected.isError, undefined, textFrame(projected));
		deepStrictEqual(projected.structuredContent, { id: 'doc-big', name: 'big' });
	});
});
