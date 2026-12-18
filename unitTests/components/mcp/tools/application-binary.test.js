const assert = require('node:assert');
const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/ajv');
const { setupTestDBPath } = require('../../../testUtils');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { table } = require('#src/resources/databases');
const { createBlob } = require('#src/resources/blob');
const {
	registerApplicationTools,
	_setResourcesForTest,
	_resetApplicationToolsRegisteredForTest,
} = require('#src/components/mcp/tools/application');
const { getTool, _resetRegistryForTest } = require('#src/components/mcp/toolRegistry');
const { MAX_INLINE_BLOB_BYTES } = require('#src/components/mcp/tools/binary');

const SUPER = { username: 'admin', role: { permission: { super_user: true } } };
const validator = new AjvJsonSchemaValidator();

function register(entries) {
	_resetRegistryForTest();
	_resetApplicationToolsRegisteredForTest();
	const registry = new Map();
	for (const [path, Resource] of entries) {
		registry.set(path, { path, Resource, hasSubPaths: false, relativeURL: '' });
	}
	_setResourcesForTest(registry);
	registerApplicationTools();
}

function call(name, args) {
	const tool = getTool(name);
	assert.ok(tool, `${name} is registered`);
	return tool.handler(args, { user: SUPER });
}

function payload(result) {
	return JSON.parse(result.content.map((frame) => frame.text).join(''));
}

function assertMatchesOutputSchema(name, result) {
	const check = validator.getValidator(getTool(name).outputSchema);
	const verdict = check(result.structuredContent);
	assert.ok(verdict.valid, `${name} structuredContent fails its outputSchema: ${verdict.errorMessage}`);
}

function cleanup() {
	_setResourcesForTest(undefined);
	_resetApplicationToolsRegisteredForTest();
	_resetRegistryForTest();
}

const BYTES = Buffer.from([0, 1, 2, 250, 255]);
const CHUNK_A = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const CHUNK_B = Buffer.from([0xff, 0xfe]);
const THUMB = Buffer.from([7, 8, 9]);
const BODY = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00]);
// Over FILE_STORAGE_THRESHOLD (8 KiB), so the Blob is file-backed rather than kept in the record.
const LARGE_BODY = Buffer.from(Array.from({ length: 20000 }, (_, index) => (index * 31) % 256));

describe('mcp/tools/application — binary attributes on generated verb tools', () => {
	let Doc;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		Doc = table({
			table: 'McpBinaryDoc',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'ID' },
				{ name: 'data', type: 'Bytes' },
				{ name: 'chunks', type: 'array', elements: { type: 'Bytes' } },
				{ name: 'body', type: 'Blob' },
				{
					name: 'meta',
					properties: [
						{ name: 'thumb', type: 'Bytes' },
						{ name: 'label', type: 'String' },
					],
				},
				{ name: 'note', type: 'String' },
			],
		});
		register([['McpBinaryDoc', Doc]]);
	});
	after(cleanup);

	const input = () => ({
		id: 'round-trip',
		data: BYTES.toString('base64'),
		chunks: [CHUNK_A.toString('base64'), CHUNK_B.toString('base64')],
		body: BODY.toString('base64'),
		meta: { thumb: THUMB.toString('base64'), label: 'AAEC' },
		note: 'AAEC',
	});

	it('create_* stores the decoded bytes, and leaves the received arguments as base64', async () => {
		const args = input();
		const result = await call('create_McpBinaryDoc', args);
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		assert.deepStrictEqual(result.structuredContent, { id: 'round-trip' });
		assert.deepStrictEqual(args, input(), 'the arguments the audit log records are unchanged');

		const stored = await Doc.get('round-trip');
		assert.ok(Buffer.from(stored.data).equals(BYTES));
		assert.ok(Buffer.from(stored.chunks[0]).equals(CHUNK_A));
		assert.ok(Buffer.from(stored.chunks[1]).equals(CHUNK_B));
		assert.ok(Buffer.from(await stored.body.bytes()).equals(BODY));
		assert.ok(Buffer.from(stored.meta.thumb).equals(THUMB));
		assert.strictEqual(stored.meta.label, 'AAEC', 'a String attribute is not decoded');
		assert.strictEqual(stored.note, 'AAEC');
	});

	it('get_* returns the same base64 strings, and its result passes the advertised outputSchema', async () => {
		const result = await call('get_McpBinaryDoc', { id: 'round-trip' });
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		const expected = input();
		assert.deepStrictEqual(result.structuredContent, expected);
		assert.deepStrictEqual(payload(result), expected, 'the text frame says the same');
		assertMatchesOutputSchema('get_McpBinaryDoc', result);
	});

	it('search_* returns the same base64 strings in its rows', async () => {
		const result = await call('search_McpBinaryDoc', {
			conditions: [{ attribute: 'id', comparator: 'equals', value: 'round-trip' }],
		});
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		assert.deepStrictEqual(result.structuredContent, { rows: [input()] });
		assert.deepStrictEqual(payload(result), { rows: [input()] });
	});

	it('get_* with get_attributes returns only the projected binary values', async () => {
		const result = await call('get_McpBinaryDoc', { id: 'round-trip', get_attributes: ['id', 'chunks'] });
		assert.deepStrictEqual(result.structuredContent, { id: 'round-trip', chunks: input().chunks });
		assertMatchesOutputSchema('get_McpBinaryDoc', result);
	});

	it('round-trips a file-backed Blob', async () => {
		const body = LARGE_BODY.toString('base64');
		assert.strictEqual((await call('create_McpBinaryDoc', { id: 'large', body })).isError, undefined);
		const stored = await Doc.get('large');
		assert.ok(Buffer.from(await stored.body.bytes()).equals(LARGE_BODY));
		const result = await call('get_McpBinaryDoc', { id: 'large' });
		assert.strictEqual(result.structuredContent.body, body);
		assertMatchesOutputSchema('get_McpBinaryDoc', result);
	});

	it('update_* decodes the same way', async () => {
		const result = await call('update_McpBinaryDoc', { id: 'round-trip', data: CHUNK_B.toString('base64') });
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		const stored = await Doc.get('round-trip');
		assert.ok(Buffer.from(stored.data).equals(CHUNK_B));
		assert.strictEqual(stored.body, undefined, 'PUT replaced the record');
	});

	it('rejects invalid base64 before anything is written, naming the attribute', async () => {
		for (const [args, path] of [
			[{ id: 'bad-top', data: 'not base64' }, 'data'],
			[{ id: 'bad-pad', data: 'AB==' }, 'data'],
			[{ id: 'bad-late', data: 'AA==', chunks: ['AA==', 'AA'] }, 'chunks[1]'],
			[{ id: 'bad-nested', meta: { thumb: '-_8=' } }, 'meta.thumb'],
			[{ id: 'bad-blob', body: 'aGVsbG8' }, 'body'],
		]) {
			const result = await call('create_McpBinaryDoc', args);
			assert.strictEqual(result.isError, true, JSON.stringify(result));
			const error = payload(result);
			assert.strictEqual(error.tool, 'create_McpBinaryDoc');
			assert.ok(error.message.includes(`"${path}" is not valid base64`), error.message);
			assert.equal(await Doc.get(args.id), undefined, `${args.id} was not written`);
		}
		const update = await call('update_McpBinaryDoc', { id: 'round-trip', data: 'AQ' });
		assert.strictEqual(update.isError, true);
		assert.ok(Buffer.from((await Doc.get('round-trip')).data).equals(CHUNK_B), 'the record is unchanged');
	});

	it('encodes values written by other callers, whose strings Table still stores as UTF-8', async () => {
		await Doc.put('utf8', { data: 'AAEC', body: 'hello' });
		const stored = await Doc.get('utf8');
		assert.ok(Buffer.from(stored.data).equals(Buffer.from('AAEC')), 'Table keeps its UTF-8 coercion');
		const result = await call('get_McpBinaryDoc', { id: 'utf8' });
		assert.strictEqual(result.structuredContent.data, Buffer.from('AAEC').toString('base64'));
		assert.strictEqual(result.structuredContent.body, Buffer.from('hello').toString('base64'), 'a text Blob too');
		assertMatchesOutputSchema('get_McpBinaryDoc', result);
	});
});

describe('mcp/tools/application — inline Blob limit', () => {
	let Asset;
	const HALF = MAX_INLINE_BLOB_BYTES / 2;
	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		Asset = table({
			table: 'McpBinaryAsset',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'ID' },
				{ name: 'name', type: 'String' },
				{ name: 'body', type: 'Blob' },
			],
		});
		await Asset.put('a-exact', { name: 'exact', body: createBlob(Buffer.alloc(MAX_INLINE_BLOB_BYTES, 1)) });
		await Asset.put('b-over', { name: 'over', body: createBlob(Buffer.alloc(MAX_INLINE_BLOB_BYTES + 1, 2)) });
		await Asset.put('c-half', { name: 'half', body: createBlob(Buffer.alloc(HALF + 1, 3)) });
		await Asset.put('d-half', { name: 'half', body: createBlob(Buffer.alloc(HALF + 1, 4)) });
		register([['McpBinaryAsset', Asset]]);
	});
	after(cleanup);

	it('inlines a Blob of exactly the limit', async () => {
		const result = await call('get_McpBinaryAsset', { id: 'a-exact' });
		assert.strictEqual(result.isError, undefined);
		assert.strictEqual(Buffer.from(result.structuredContent.body, 'base64').length, MAX_INLINE_BLOB_BYTES);
	});

	it('refuses a Blob over the limit with an error that names it and the way around it', async () => {
		const result = await call('get_McpBinaryAsset', { id: 'b-over' });
		assert.strictEqual(result.isError, true);
		const { message } = payload(result);
		assert.match(message, /passes the 1048576-byte inline limit at "body", reaching 1048577 bytes/);
		assert.match(message, /get_attributes/);
		const projected = await call('get_McpBinaryAsset', { id: 'b-over', get_attributes: ['id', 'name'] });
		assert.deepStrictEqual(projected.structuredContent, { id: 'b-over', name: 'over' });
	});

	it('counts every Blob on a search page against one limit', async () => {
		const result = await call('search_McpBinaryAsset', {
			conditions: [{ attribute: 'name', comparator: 'equals', value: 'half' }],
		});
		assert.strictEqual(result.isError, true);
		assert.match(payload(result).message, /inline limit at "rows\[1\]\.body"/);
		const one = await call('search_McpBinaryAsset', {
			conditions: [{ attribute: 'name', comparator: 'equals', value: 'half' }],
			limit: 1,
		});
		assert.strictEqual(one.isError, undefined, 'the look-ahead row past the page is not read');
		assert.strictEqual(one.structuredContent.rows.length, 1);
		assert.ok(one.structuredContent.nextCursor);
	});
});

describe('mcp/tools/application — where binary conversion does not apply', () => {
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});
	after(cleanup);

	function customResource({ statics, verbs, attributes }) {
		class Custom {}
		Custom.attributes = attributes ?? [
			{ name: 'id', isPrimaryKey: true, type: 'ID' },
			{ name: 'data', type: 'Bytes' },
		];
		Custom.primaryKey = 'id';
		for (const verb of verbs) Custom.prototype[verb] = function () {};
		Object.assign(Custom, statics);
		return Custom;
	}

	it('patch_* decodes for a resource that implements patch but not put', async () => {
		let received;
		const Patchable = customResource({
			verbs: ['patch'],
			statics: {
				patch: async (_target, body) => {
					received = body;
				},
			},
		});
		register([['Patchable', Patchable]]);
		const result = await call('patch_Patchable', { id: 'x', data: 'AAE=' });
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		assert.ok(Buffer.isBuffer(received.data) && received.data.equals(Buffer.from([0, 1])));
		assert.strictEqual(received.id, undefined);
	});

	it('treats update_* id as the record address even when an attribute is named id', async () => {
		let receivedId;
		let received;
		const Renamed = customResource({
			verbs: ['put'],
			attributes: [
				{ name: 'key', isPrimaryKey: true, type: 'ID' },
				{ name: 'id', type: 'Bytes' },
				{ name: 'data', type: 'Bytes' },
			],
			statics: {
				primaryKey: 'key',
				put: async (target, body) => {
					receivedId = target.id;
					received = body;
				},
			},
		});
		register([['Renamed', Renamed]]);
		assert.strictEqual(getTool('update_Renamed').inputSchema.properties.id.contentEncoding, undefined);
		const result = await call('update_Renamed', { id: 'k1', data: 'AAE=' });
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		assert.strictEqual(receivedId, 'k1');
		assert.ok(received.data.equals(Buffer.from([0, 1])));
	});

	it('passes a compound key with Bytes parts to update_* as given', async () => {
		let receivedId;
		let received;
		const Compound = customResource({
			verbs: ['put'],
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'array', elements: { type: 'Bytes' } },
				{ name: 'data', type: 'Bytes' },
			],
			statics: {
				put: async (target, body) => {
					receivedId = target.id;
					received = body;
				},
			},
		});
		register([['Compound', Compound]]);
		const result = await call('update_Compound', { id: ['a', 'AAE='], data: 'AAE=' });
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		assert.deepStrictEqual(receivedId, ['a', 'AAE=']);
		assert.ok(received.data.equals(Buffer.from([0, 1])));
	});

	it('does not dispatch a get_* whose call was already cancelled', async () => {
		let dispatched = false;
		const Cancelled = customResource({
			verbs: ['get'],
			statics: {
				get: async () => {
					dispatched = true;
					return { id: 'x' };
				},
			},
		});
		register([['Cancelled', Cancelled]]);
		const controller = new AbortController();
		controller.abort();
		const result = await getTool('get_Cancelled').handler({ id: 'x' }, { user: SUPER, signal: controller.signal });
		assert.strictEqual(result.isError, true);
		assert.strictEqual(dispatched, false);
	});

	it('stops draining search_* rows when the call is cancelled, closing the iterator', async () => {
		const controller = new AbortController();
		let pulled = 0;
		let closed = false;
		const Draining = customResource({
			verbs: ['search'],
			statics: {
				search: async () =>
					(async function* () {
						try {
							for (;;) {
								pulled++;
								if (pulled === 2) controller.abort();
								yield { id: String(pulled), data: Buffer.from([pulled]) };
							}
						} finally {
							closed = true;
						}
					})(),
			},
		});
		register([['Draining', Draining]]);
		const result = await getTool('search_Draining').handler({}, { user: SUPER, signal: controller.signal });
		assert.strictEqual(result.isError, true);
		assert.strictEqual(pulled, 2);
		assert.strictEqual(closed, true);
	});

	it('leaves a get_* result alone when the author declared its outputSchema', async () => {
		const Authored = customResource({
			verbs: ['get'],
			statics: {
				outputSchemas: { get: { type: 'object', properties: { data: { type: 'object' } } } },
				get: async () => ({ id: 'x', data: Buffer.from([1]) }),
			},
		});
		register([['Authored', Authored]]);
		const result = await call('get_Authored', { id: 'x' });
		assert.deepStrictEqual(payload(result), { id: 'x', data: { type: 'Buffer', data: [1] } });
	});

	it('does not decode the arguments of a request-contract tool', async () => {
		let received;
		const Contract = customResource({
			verbs: ['post'],
			statics: {
				requestContract: {},
				inputSchemas: { post: { body: { type: 'object', properties: { data: { type: 'string' } } } } },
				post: async (_target, body) => {
					received = body;
					return { ok: true };
				},
			},
		});
		register([['Contract', Contract]]);
		const result = await call('create_Contract', { data: 'AAE=' });
		assert.strictEqual(result.isError, undefined, JSON.stringify(result));
		assert.strictEqual(received.data, 'AAE=');
	});

	it('passes a Bytes primary key through as the string Table stores it as', async () => {
		const Keyed = table({
			table: 'McpBinaryKeyed',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Bytes' },
				{ name: 'data', type: 'Bytes' },
			],
		});
		register([['McpBinaryKeyed', Keyed]]);
		assert.strictEqual(getTool('get_McpBinaryKeyed').inputSchema.properties.id.contentEncoding, undefined);
		const created = await call('create_McpBinaryKeyed', { id: 'key-1', data: 'AAE=' });
		assert.deepStrictEqual(created.structuredContent, { id: 'key-1' });
		assertMatchesOutputSchema('create_McpBinaryKeyed', created);
		const result = await call('get_McpBinaryKeyed', { id: 'key-1' });
		assert.deepStrictEqual(result.structuredContent, { id: 'key-1', data: 'AAE=' });
		assertMatchesOutputSchema('get_McpBinaryKeyed', result);
	});
});
