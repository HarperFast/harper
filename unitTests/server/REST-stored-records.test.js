const assert = require('node:assert');
const { decode } = require('cbor-x');
const { Packr } = require('msgpackr');
const { createStructon } = require('structon');
const { setupTestDBPath } = require('../testUtils.js');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { Resource, searchOpening, SEARCH_OPENING } = require('#src/resources/Resource');
const { Resources } = require('#src/resources/Resources');
const { transaction } = require('#src/resources/transaction');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { handleApplication } = require('#src/server/REST');
const { Headers: HarperHeaders } = require('#src/server/serverHelpers/Headers');
require('#src/server/serverHelpers/serverUtilities');

const admin = { role: { permission: { super_user: true } } };
const JSON_ONLY = { accept: 'application/json' };
const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
let sequence = 0;

function rest(resources, options = {}) {
	let handler;
	handleApplication({
		resources,
		appName: 'stored-records',
		options: { getAll: () => ({ webSocket: false, lastModified: true, ...options }) },
		routeFor: () => ({ urlPath: `/stored-records-${sequence++}` }),
		server: { http: (listener) => (handler = listener) },
	});
	return async (method, url, headers = JSON_ONLY, { user = admin, data } = {}) => {
		const request = { method, url, user, headers: new HarperHeaders(headers), data };
		request.headers.asObject = headers;
		return handler(request, () => ({ status: 404, headers: new HarperHeaders() }));
	};
}

async function bytesOf(response) {
	if (typeof response.body === 'string') return Buffer.from(response.body);
	if (Buffer.isBuffer(response.body)) return response.body;
	const chunks = [];
	if (response.body) for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}
const jsonOf = async (response) => JSON.parse(await bytesOf(response));

function makeTable(name, attributes = [], database = 'stored_records', options = {}) {
	return table({
		table: `${name}${++sequence}`,
		database,
		attributes: [{ name: 'id', isPrimaryKey: true }, ...attributes],
		...options,
	});
}

function serve(classes, options) {
	const resources = new Resources();
	for (const name in classes) resources.set(name, classes[name], { rest: true, sse: true });
	return rest(resources, options);
}

const RECORDS = {
	object: { headers: { 'x-stored': 'yes', 'ETag': '"stored"', 'Cache-Control': 'public', 'Vary': 'Stored' } },
	empty: { headers: {}, status: 418 },
	string: { headers: 'plain text' },
	array: { headers: ['a', 'b'] },
	pairs: { headers: [['x-stored', 'yes']] },
	status: { headers: { 'x-stored': 'yes' }, status: 418 },
	textStatus: { headers: { 'x-stored': 'yes' }, status: 'open' },
	data: { headers: { 'x-stored': 'yes' }, status: 500, data: { only: 'this' } },
	body: { headers: { 'x-stored': 'yes' }, status: 404, body: 'raw body' },
	noHeaders: { status: 418, data: { only: 'this' }, body: 'raw body' },
	constructorAttribute: { headers: { 'x-stored': 'yes' }, status: 418, constructor: 'text' },
};

function assertServedAsData(response, label = 'response') {
	assert.strictEqual(response.status, 200, label);
	assert.strictEqual(response.headers.get('x-stored') ?? null, null, label);
	assert.ok(response.headers.get('ETag'), label);
	assert.notStrictEqual(response.headers.get('ETag'), '"stored"', label);
	assert.strictEqual(response.headers.get('Vary'), 'Accept, Accept-Encoding', label);
	assert.strictEqual(response.headers.get('Cache-Control') ?? null, null, label);
}

describe('REST serves stored records as data', () => {
	let Records, classes, request;
	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		Records = makeTable('Records', [{ name: 'name' }, { name: 'meta', type: 'Any' }]);
		classes = {
			Default: Records,
			False: class extends Records {
				static loadAsInstance = false;
			},
			True: class extends Records {
				static loadAsInstance = true;
			},
			Mutable: class extends Records {
				static loadAsInstance = true;
				static getReturnMutable = true;
			},
			PassThrough: class extends Records {
				static async get(target) {
					return await super.get(target);
				}
			},
			InstancePassThrough: class extends Records {
				static loadAsInstance = false;
				async get(target) {
					return await super.get(target);
				}
			},
			Unrelated: class extends Resource {
				static get(target) {
					return Records.get(target.id);
				}
			},
		};
		request = serve(classes);
		for (const id in RECORDS) await Records.put({ id, name: 'kept', ...RECORDS[id] });
		await Records.put({
			id: 'nested',
			name: 'kept',
			meta: { headers: { 'x-stored': 'yes' }, status: 418, body: 'raw' },
		});
		await Records.put({ id: 'deeper', meta: { inner: { headers: { 'x-stored': 'yes' }, status: 418 } } });
	});

	it('returns the whole record, with its own validators, for GET', async () => {
		for (const name in classes) {
			for (const id in RECORDS) {
				const response = await request('GET', `/${name}/${id}`);
				assertServedAsData(response, `${name} ${id}`);
				assert.deepStrictEqual(await jsonOf(response), { id, name: 'kept', ...RECORDS[id] }, `${name} ${id}`);
			}
		}
	});

	it('answers HEAD and conditional reads from the record', async () => {
		for (const name in classes) {
			for (const id in RECORDS) {
				const label = `${name} ${id}`;
				const etag = (await request('GET', `/${name}/${id}`)).headers.get('ETag');
				const head = await request('HEAD', `/${name}/${id}`);
				assertServedAsData(head, label);
				assert.strictEqual(head.headers.get('ETag'), etag, label);
				assert.strictEqual(head.body, undefined, label);
				const unchanged = await request('GET', `/${name}/${id}`, { ...JSON_ONLY, 'if-none-match': etag });
				assert.strictEqual(unchanged.status, 304, label);
				assert.strictEqual(unchanged.headers.get('x-stored') ?? null, null, label);
				const failed = await request('GET', `/${name}/${id}`, { ...JSON_ONLY, 'if-match': '"other"' });
				assert.strictEqual(failed.status, 412, label);
			}
		}
	});

	it('serializes the record as CBOR and CSV', async () => {
		for (const id in RECORDS) {
			const cbor = await request('GET', `/Default/${id}`, { accept: 'application/cbor' });
			assertServedAsData(cbor, id);
			assert.deepStrictEqual(decode(await bytesOf(cbor)), { id, name: 'kept', ...RECORDS[id] }, id);
			const csv = await request('GET', `/Default/${id}`, { accept: 'text/csv' });
			assertServedAsData(csv, id);
			const [columns, row] = (await bytesOf(csv)).toString().split('\n');
			for (const column of ['id', 'name', ...Object.keys(RECORDS[id])]) assert.ok(columns.includes(column), columns);
			assert.ok(row.includes('kept'), row);
		}
	});

	it('emits the declared Cache-Control on an anonymous read', async () => {
		class Public extends Records {
			static cacheControl = 'public, max-age=60';
			static loadAsInstance = false;
			allowRead() {
				return true;
			}
		}
		const response = await serve({ Public })('GET', '/Public/object', JSON_ONLY, { user: null });
		assert.strictEqual(response.status, 200);
		assert.strictEqual(response.headers.get('Cache-Control'), 'public, max-age=60');
	});

	it('returns the selected attributes for every form of select', async () => {
		for (const name of ['Default', 'False', 'True', 'Mutable', 'PassThrough', 'InstancePassThrough']) {
			for (const id in RECORDS) {
				const record = { id, name: 'kept', ...RECORDS[id] };
				const keyed = await request('GET', `/${name}/${id}?select(id,headers,status,data,body)`);
				assertServedAsData(keyed, `${name} ${id}`);
				const { headers, status, data, body } = record;
				assert.deepStrictEqual(await jsonOf(keyed), JSON.parse(JSON.stringify({ id, headers, status, data, body })));
				const all = await request('GET', `/${name}/${id}?select(*)`);
				assertServedAsData(all, `${name} ${id}`);
				assert.deepStrictEqual(await jsonOf(all), record);
				const tuple = await request('GET', `/${name}/${id}?select([headers,name])`);
				assertServedAsData(tuple, `${name} ${id}`);
			}
			for (const url of [`/${name}/nested?select(meta)`, `/${name}/nested.meta`]) {
				const nested = await request('GET', url);
				assertServedAsData(nested, url);
				assert.deepStrictEqual(await jsonOf(nested), { headers: { 'x-stored': 'yes' }, status: 418, body: 'raw' }, url);
			}
		}
	});

	it('returns what a select takes out of an attribute read by itself', async () => {
		const inner = { headers: { 'x-stored': 'yes' }, status: 418 };
		for (const name of ['Default', 'True']) {
			const response = await request('GET', `/${name}/deeper.meta?select(inner)`);
			assertServedAsData(response, name);
			assert.deepStrictEqual(await jsonOf(response), name === 'True' ? inner : { inner }, name);
		}
	});

	it('returns a stored object that code reads from the instance', async () => {
		const inner = { headers: { 'x-stored': 'yes' }, status: 418 };
		const meta = { ...inner, constructor: 'text' };
		await Records.put({ id: 'own', meta });
		await Records.put({ id: 'ownObject', meta: { constructor: inner } });
		const send = serve({
			Own: class extends Records {
				get(target) {
					if (target.id === 'own') assert.strictEqual(this.meta.constructor, 'text');
					return target.id === 'ownObject' ? this.meta.constructor : this.meta;
				}
			},
		});
		for (const [id, expected] of [
			['nested', { headers: { 'x-stored': 'yes' }, status: 418, body: 'raw' }],
			['own', meta],
			['ownObject', inner],
		]) {
			const response = await send('GET', `/Own/${id}`);
			assert.strictEqual(response.status, 200, id);
			assert.strictEqual(response.headers.get('x-stored') ?? null, null, id);
			assert.deepStrictEqual(await jsonOf(response), expected, id);
		}
	});

	it('returns an object without a prototype that code reads from the instance', async () => {
		const meta = Object.assign(Object.create(null), { headers: { 'x-stored': 'yes' }, status: 418 });
		const Filled = makeTable('Filled');
		Filled.sourcedFrom({ get: () => ({ meta }) });
		const send = serve({
			Filled: class extends Filled {
				get() {
					return this.meta;
				}
			},
		});
		for (const read of ['filled', 'cached']) {
			const response = await send('GET', '/Filled/one');
			assert.strictEqual(response.status, 200, read);
			assert.strictEqual(response.headers.get('x-stored') ?? null, null, read);
			assert.deepStrictEqual(await jsonOf(response), { ...meta }, read);
		}
	});

	it('saves a change to a stored attribute named constructor', async () => {
		const update = (id, change) =>
			transaction(async (context) => {
				const record = await Records.update(id, {}, context);
				change(record.meta);
			});
		await Records.put({ id: 'renamed', meta: { constructor: 'text', kept: 1 } });
		await update('renamed', (meta) => {
			meta.constructor = 'assigned';
			assert.strictEqual(meta.constructor, 'assigned');
		});
		assert.deepStrictEqual((await Records.get('renamed')).meta, { constructor: 'assigned', kept: 1 });
		await update('renamed', (meta) => {
			meta.set('constructor', 'set');
			assert.strictEqual(meta.constructor, 'set');
		});
		assert.deepStrictEqual((await Records.get('renamed')).meta, { constructor: 'set', kept: 1 });
		await update('renamed', (meta) => {
			meta.delete('constructor');
			assert.strictEqual(meta.constructor, undefined);
		});
		const { meta } = await Records.get('renamed');
		assert.strictEqual(meta.kept, 1);
		assert.strictEqual(Object.getOwnPropertyDescriptor(meta, 'constructor')?.value, undefined);
	});

	it('serves a select that resolves asynchronously', async () => {
		const Computed = makeTable('Computed', [{ name: 'headers', computed: true }]);
		Computed.setComputedAttribute('headers', async () => ({ 'x-stored': 'yes' }));
		await Computed.put({ id: 'one', status: 418 });
		const response = await serve({ Computed })('GET', '/Computed/one?select(id,headers,status)');
		assertServedAsData(response);
		assert.deepStrictEqual(await jsonOf(response), { id: 'one', headers: { 'x-stored': 'yes' }, status: 418 });
	});

	it('returns every record of a collection read whole', async () => {
		for (const name of ['Default', 'False', 'True']) {
			for (const query of ['', '?select(*)']) {
				const response = await request('GET', `/${name}/${query}`);
				assert.strictEqual(response.status, 200);
				assert.strictEqual(response.headers.get('x-stored') ?? null, null);
				const rows = await jsonOf(response);
				for (const id in RECORDS)
					assert.deepStrictEqual(
						rows.find((row) => row.id === id),
						{ id, name: 'kept', ...RECORDS[id] }
					);
			}
		}
	});

	it('serves records whose fields are read on demand', async () => {
		const Typed = makeTable('Typed', [{ name: 'name' }, { name: 'meta', type: 'Any' }], undefined, {
			randomAccessFields: true,
		});
		class True extends Typed {
			static loadAsInstance = true;
		}
		const send = serve({ Typed, True });
		const meta = { headers: { 'x-stored': 'yes' }, status: 418 };
		for (const id in RECORDS) await Typed.put({ id, name: 'kept', ...RECORDS[id], meta });
		for (const name of ['Typed', 'True']) {
			for (const id in RECORDS) {
				const record = { id, name: 'kept', ...RECORDS[id], meta };
				for (const [query, expected] of [
					['', record],
					['?select(*)', record],
					['?select(id,headers)', { id, headers: record.headers }],
					['?select(meta)', meta],
					['.meta', meta],
				]) {
					const response = await send('GET', `/${name}/${id}${query}`);
					assertServedAsData(response, `${name} ${id}${query}`);
					assert.deepStrictEqual(await jsonOf(response), JSON.parse(JSON.stringify(expected)), `${name} ${id}${query}`);
				}
			}
		}
	});

	it('does not compute a headers attribute that nothing asked for', async () => {
		const Computed = makeTable('ComputedHeaders', [{ name: 'headers', computed: true }]);
		let calls = 0;
		Computed.setComputedAttribute('headers', () => {
			calls++;
			return { 'x-stored': 'yes' };
		});
		await Computed.put({ id: 'one', name: 'kept' });
		calls = 0;
		assert.strictEqual((await Computed.get('one')).name, 'kept');
		const send = serve({ Computed });
		const selected = await send('GET', '/Computed/one?select(id,name)');
		assert.deepStrictEqual(await jsonOf(selected), { id: 'one', name: 'kept' });
		assert.strictEqual(calls, 0);
		const whole = await send('GET', '/Computed/one');
		assertServedAsData(whole);
		await bytesOf(whole);
		calls = 0;
		const revalidate = { ...JSON_ONLY, 'if-none-match': whole.headers.get('ETag') };
		assert.strictEqual((await send('GET', '/Computed/one', revalidate)).status, 304);
		assert.strictEqual(calls, 0);
	});

	it('serves an attribute that code computed as it was built', async () => {
		const Computed = makeTable('ComputedValues', [
			{ name: 'bare', computed: true },
			{ name: 'shaped', computed: true },
			{ name: 'thenable', type: 'Any' },
		]);
		const headers = { 'x-stored': 'yes' };
		Computed.setComputedAttribute('bare', () => Object.assign(Object.create(null), { headers, status: 418 }));
		Computed.setComputedAttribute('shaped', () =>
			Object.defineProperty({ headers, status: 418, hidden: true }, 'toJSON', { value: () => ({ headers }) })
		);
		await Computed.put({ id: 'one', thenable: { then: true, headers } });
		const send = serve({ Computed });
		for (const [query, expected] of [
			['?select(bare)', { headers, status: 418 }],
			['.bare', { headers, status: 418 }],
			['?select(shaped)', { headers }],
			['.shaped', { headers }],
			['.thenable', { then: true, headers }],
		]) {
			const response = await send('GET', `/Computed/one${query}`);
			assertServedAsData(response, query);
			assert.deepStrictEqual(await jsonOf(response), expected, query);
		}
	});

	it('serves a record read back after a write to it', async () => {
		const meta = { headers: { 'x-stored': 'yes' }, status: 418 };
		const readBack = (Base, target) =>
			class extends Base {
				async patch(...args) {
					await super.patch(...args);
					return super.get(args[target]);
				}
				async put(...args) {
					await super.put(...args);
					return super.get(args[target]);
				}
			};
		const modes = {
			Default: readBack(Records, 1),
			False: readBack(classes.False, 0),
			True: readBack(classes.True, 1),
			Static: class extends Records {
				static async patch(target, data) {
					await super.patch(target, data);
					return super.get(target);
				}
				static async put(target, data) {
					await super.put(target, data);
					return super.get(target);
				}
			},
		};
		await Records.put({ id: 'written', headers: { 'x-stored': 'yes' }, status: 418, meta });
		await Records.put({ id: 'nestedOnly', name: 'kept', meta });
		modes.WithoutTarget = class extends classes.True {
			async get() {
				await super.patch({ name: 'seen' });
				return super.get();
			}
		};
		const send = serve(modes);
		delete modes.WithoutTarget;
		const nested = await send('GET', '/WithoutTarget/nestedOnly?select(meta)');
		assertServedAsData(nested);
		assert.deepStrictEqual(await jsonOf(nested), meta);
		// it is stored without a copy, so on RocksDB the read finds the object itself
		modes.OfClass = class extends Records {
			async put(data, target) {
				await super.put(Object.assign(new (class Order {})(), data));
				return super.get(target);
			}
		};
		const ofClass = await serve({ OfClass: modes.OfClass })('PUT', '/OfClass/written', JSON_ONLY, {
			data: { id: 'written', headers: { 'x-stored': 'yes' }, status: 418 },
		});
		delete modes.OfClass;
		assert.strictEqual(ofClass.headers.get('x-stored') ?? null, null);
		if (isRocksDB) {
			assert.strictEqual(ofClass.status, 200);
			assert.deepStrictEqual(await jsonOf(ofClass), { id: 'written', headers: { 'x-stored': 'yes' }, status: 418 });
		} else assert.ok(ofClass.status === 204 || (await bytesOf(ofClass)).toString() === '{}');
		for (const name in modes) {
			for (const method of ['PUT', 'PATCH']) {
				for (const headers of [{ 'x-stored': 'yes' }, 'plain text']) {
					// loadAsInstance = true applies a select to reads only
					for (const query of name === 'True' ? [''] : ['', '?select(id,headers,status)', '?select(meta)']) {
						const label = `${name} ${method} ${JSON.stringify(headers)} ${query}`;
						const data = { id: 'written', name: 'kept', headers, status: 418, meta };
						const response = await send(method, `/${name}/written${query}`, JSON_ONLY, { data });
						assert.strictEqual(response.headers.get('x-stored') ?? null, null, label);
						// LMDB does not show the write inside its own transaction: a read finds the earlier row, or after a
						// put through an instance nothing
						if (!isRocksDB && response.status === 204) continue;
						assert.strictEqual(response.status, 200, label);
						const body = await jsonOf(response);
						if (query === '?select(meta)') assert.deepStrictEqual(body, meta, label);
						else if (isRocksDB) assert.deepStrictEqual(body.headers, headers, label);
						else if (method === 'PUT' && (name === 'Default' || name === 'True'))
							assert.deepStrictEqual(body, {}, label);
						else {
							assert.strictEqual(body.id, 'written', label);
							if (body.headers !== 'plain text') assert.deepStrictEqual(body.headers, { 'x-stored': 'yes' }, label);
						}
					}
				}
			}
		}
	});

	it('delivers the record in an event-stream snapshot', async () => {
		const response = await request('GET', '/Default/data', { accept: 'text/event-stream' });
		assert.strictEqual(response.status, 200);
		assert.strictEqual(response.headers.get('x-stored') ?? null, null);
		let text = '';
		response.body.on('data', (chunk) => (text += chunk));
		try {
			await waitFor(() => text.includes('\n\n'));
		} finally {
			response.body.destroy();
		}
		const data = text.split('\n').find((line) => line.startsWith('data: '));
		assert.deepStrictEqual(JSON.parse(data.slice(6)).value, { id: 'data', name: 'kept', ...RECORDS.data });
	});

	it('keeps serving a stored contentType and data pair as that content', async () => {
		await Records.put({ id: 'asset', headers: { 'x-stored': 'yes' }, contentType: 'text/x-custom', data: 'plain' });
		const response = await request('GET', '/Default/asset');
		assert.strictEqual(response.status, 200);
		assert.strictEqual(response.headers.get('x-stored') ?? null, null);
		assert.strictEqual(response.headers.get('Content-Type'), 'text/x-custom');
		assert.strictEqual((await bytesOf(response)).toString(), 'plain');
	});

	it('does not take the status of a returned record for that of a conditional write', async () => {
		class ReturnsRecord extends Records {
			static async put() {
				return Records.get('data');
			}
		}
		class Required extends Records {
			static loadAsInstance = false;
			async put() {
				return Records.get('data');
			}
		}
		const send = serve({ ReturnsRecord, Required });
		const optional = await send('PUT', '/ReturnsRecord/data', { ...JSON_ONLY, 'if-match': '*' }, { data: {} });
		assert.strictEqual(optional.status, 200);
		assert.deepStrictEqual(await jsonOf(optional), { id: 'data', name: 'kept', ...RECORDS.data });
		// the stored 500 must not pass for a refusal that explains why the precondition was not applied
		const required = await send('PUT', '/Required/data', { ...JSON_ONLY, 'if-match': '*' }, { data: {} });
		assert.strictEqual(required.status, 501);
	});
});

describe('REST serves what code built as a response', () => {
	let Records, request;
	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		Records = makeTable('Responses', [{ name: 'name' }, { name: 'saved', type: 'Any' }]);
		const envelope = (data) => ({ status: 202, headers: { 'x-built': 'yes' }, data });
		request = serve({
			Default: class extends Records {
				async get(target) {
					return envelope(await super.get(target));
				}
			},
			False: class extends Records {
				static loadAsInstance = false;
				async get(target) {
					return envelope(await super.get(target));
				}
			},
			Static: class extends Records {
				static async get(target) {
					return envelope(await super.get(target));
				}
			},
			Copied: class extends Records {
				static async get(target) {
					return { ...(await super.get(target)), headers: { 'x-built': 'yes' }, status: 202 };
				}
			},
			Plain: Records,
			Saved: class extends Records {
				static async get(target) {
					return (await Records.get(target.id)).saved;
				}
			},
		});
		await Records.put({
			id: 'one',
			name: 'kept',
			headers: { 'x-stored': 'yes' },
			status: 418,
			saved: { headers: { 'x-built': 'yes' }, status: 202, data: { from: 'saved' } },
		});
	});

	it('honors { status, headers, data } from a table subclass, with and without a select', async () => {
		for (const name of ['Default', 'False', 'Static']) {
			for (const query of ['', '?select(id,name,headers)', '?select(*)']) {
				const response = await request('GET', `/${name}/one${query}`);
				assert.strictEqual(response.status, 202, name + query);
				assert.strictEqual(response.headers.get('x-built'), 'yes', name + query);
				assert.strictEqual(response.headers.get('x-stored') ?? null, null, name + query);
				const body = await jsonOf(response);
				assert.strictEqual(body.name, 'kept', name + query);
				assert.deepStrictEqual(body.headers, { 'x-stored': 'yes' }, name + query);
			}
		}
	});

	it('honors headers on an object built from a record', async () => {
		for (const query of ['', '?select(id,name,headers)']) {
			const response = await request('GET', `/Copied/one${query}`);
			assert.strictEqual(response.status, 202);
			assert.strictEqual(response.headers.get('x-built'), 'yes');
		}
	});

	it('sends every cookie of a frozen response', async () => {
		const headers = new Headers();
		headers.append('Set-Cookie', 'a=1');
		headers.append('Set-Cookie', 'b=2');
		const frozen = Object.freeze({ status: 202, headers, data: { from: 'code' } });
		const send = serve({
			Frozen: class extends Resource {
				static get() {
					return frozen;
				}
			},
		});
		for (let read = 0; read < 2; read++) {
			const response = await send('GET', '/Frozen/one');
			assert.deepStrictEqual(response.headers.get('set-cookie'), ['a=1', 'b=2']);
		}
		assert.deepStrictEqual([...headers.keys()], ['set-cookie', 'set-cookie']);
	});

	it('honors headers that an object only has a getter for', async () => {
		class Reply {
			#headers = new Map([['x-built', 'yes']]);
			status = 202;
			body = 'built';
			get headers() {
				return this.#headers;
			}
		}
		const send = serve({
			Getter: class extends Resource {
				static get() {
					return new Reply();
				}
			},
		});
		const response = await send('GET', '/Getter/one');
		assert.strictEqual(response.status, 202);
		assert.strictEqual(response.headers.get('x-built'), 'yes');
	});

	it('does not let a select of a stored value change what code returning that value means', async () => {
		for (const url of ['/Plain/one?select(saved)', '/Plain/one.saved'])
			assert.strictEqual((await request('GET', url)).status, 200);
		const response = await request('GET', '/Saved/one');
		assert.strictEqual(response.status, 202);
		assert.strictEqual(response.headers.get('x-built'), 'yes');
		assert.deepStrictEqual(await jsonOf(response), { from: 'saved' });
	});
});

describe('searchOpening', () => {
	it('returns an opening the result carries without reading its headers', () => {
		const opening = Promise.resolve();
		const result = {
			[SEARCH_OPENING]: opening,
			get headers() {
				throw new Error('read');
			},
		};
		assert.strictEqual(searchOpening(result), opening);
	});
});

describe('REST reads of tables with a source', () => {
	const committed = (Table, id) => waitFor(() => Table.primaryStore.getEntry(id)?.value);
	const sourceResponse = (data, source = 'yes', status = 200) =>
		new Response(JSON.stringify(data), {
			status,
			headers: { 'x-source': source, 'content-type': 'application/json' },
		});
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	it('replays the response an application source built from the cached row', async () => {
		const Cache = makeTable('Cache', [
			{ name: 'headers', type: 'Any' },
			{ name: 'data', type: 'Any' },
			{ name: 'body', type: 'Blob' },
		]);
		let calls = 0;
		Cache.sourcedFrom({
			get(id) {
				calls++;
				if (id === 'sibling') return { headers: { 'x-source': 'yes' }, name: 'sibling' };
				return sourceResponse({ from: 'source' }, 'yes', 203);
			},
		});
		const request = serve({ Cache });
		for (const [id, status, body] of [
			['response', 203, { from: 'source' }],
			['sibling', 200, { name: 'sibling' }],
		]) {
			for (const read of ['filled', 'cached']) {
				const response = await request('GET', `/Cache/${id}`);
				assert.strictEqual(response.status, status, `${id} ${read}`);
				assert.strictEqual(response.headers.get('x-source'), 'yes', `${id} ${read}`);
				const received = await jsonOf(response);
				for (const key in body) assert.deepStrictEqual(received[key], body[key], `${id} ${read}`);
				await committed(Cache, id);
			}
		}
		assert.strictEqual(calls, 2);
	});

	it("returns a source's answer that is not a record as it is", async () => {
		const Cache = makeTable('CacheOfOther');
		const answers = {
			array: () => [{ name: 'kept' }],
			map: () => new Map([['name', 'kept']]),
			bytes: () => new Uint8Array([1, 2, 3]),
		};
		Cache.sourcedFrom({ get: (id) => answers[id]() });
		for (const id in answers) {
			const { constructor } = answers[id]();
			for (const read of ['filled', 'cached']) {
				const answer = await Cache.get(id);
				assert.ok(answer instanceof constructor, `${id} ${read}`);
				if (id === 'array') assert.deepStrictEqual([...answer], answers.array(), read);
				await committed(Cache, id);
			}
		}
		const response = await serve({ Cache })('GET', '/Cache/array');
		assert.deepStrictEqual(await jsonOf(response), [{ name: 'kept' }]);
	});

	it('keeps the headers of one response out of the cached row', async () => {
		const Cache = makeTable('CacheOfMap', [{ name: 'headers', type: 'Any' }]);
		Cache.sourcedFrom({ get: () => ({ headers: new Map([['x-source', 'yes']]), name: 'kept' }) });
		const built = new Map([['x-built', 'yes']]);
		const Computed = makeTable('CacheOfComputed', [{ name: 'headers', computed: true }]);
		Computed.setComputedAttribute('headers', () => built);
		Computed.sourcedFrom({ get: () => ({ name: 'kept' }) });
		const request = serve({
			Cache,
			Returned: class extends Cache {
				get() {
					return this;
				}
			},
			Computed: class extends Computed {
				get() {
					return this;
				}
			},
			Getter: class extends Cache {
				get headers() {
					return built;
				}
				get() {
					return this;
				}
			},
		});
		await request('GET', '/Cache/one');
		await committed(Cache, 'one');
		for (const url of ['/Cache/one', '/Cache/one', '/Returned/one', '/Returned/one', '/Cache/one?select(id,headers)']) {
			const response = await request('GET', url);
			assert.strictEqual(response.headers.get('x-source'), 'yes', url);
			assert.ok(response.headers.get('Vary'), url);
			const { value } = await Cache.primaryStore.getEntry('one');
			assert.deepStrictEqual([...value.headers], [['x-source', 'yes']], url);
		}
		const replayed = decode(await bytesOf(await request('GET', '/Cache/one', { accept: 'application/cbor' })));
		assert.ok(replayed.headers instanceof Map);
		for (const url of ['/Getter/one', '/Computed/one']) {
			const response = await request('GET', url);
			assert.strictEqual(response.status, 200, url);
			assert.strictEqual(response.headers.get('x-built'), 'yes', url);
			assert.ok(response.headers.get('Vary'), url);
			assert.deepStrictEqual([...built], [['x-built', 'yes']], url);
			const cbor = decode(await bytesOf(await request('GET', url, { accept: 'application/cbor' })));
			assert.ok(cbor.headers instanceof Map && !cbor.headers.has('Vary'), url);
		}
	});

	it('does not take response fields from a __proto__ attribute', async () => {
		const Cache = makeTable('CacheOfProto', [{ name: 'headers', type: 'Any' }]);
		const stored =
			'{"headers":{"x-source":"yes"},"name":"kept","__proto__":{"status":418,"data":{"from":"prototype"}}}';
		Cache.sourcedFrom({ get: () => JSON.parse(stored) });
		const request = serve({
			Cache,
			Frozen: class extends Resource {
				static get() {
					return Object.freeze(JSON.parse(stored));
				}
			},
		});
		const { ['__proto__']: attribute } = JSON.parse(stored);
		// storing the row renames the attribute, so only the first read of each id has it
		for (const url of ['/Cache/one', '/Cache/two?select(id,name,headers,__proto__)', '/Frozen/one']) {
			const response = await request('GET', url);
			assert.strictEqual(response.status, 200, url);
			assert.strictEqual(response.headers.get('x-source'), 'yes', url);
			const body = await jsonOf(response);
			assert.strictEqual(body.name, 'kept', url);
			assert.deepStrictEqual(Object.getOwnPropertyDescriptor(body, '__proto__')?.value, attribute, url);
		}
	});

	it('replays it from an instance that code returns', async () => {
		const Base = makeTable('InstanceCache', [
			{ name: 'headers', type: 'Any' },
			{ name: 'data', type: 'Any' },
		]);
		Base.sourcedFrom({ get: () => sourceResponse({ from: 'source' }, 'yes', 203) });
		const request = serve({
			Returned: class extends Base {
				get() {
					return this;
				}
			},
			Mutable: class extends Base {
				static loadAsInstance = true;
				static getReturnMutable = true;
			},
			Removed: class extends Base {
				get() {
					this.headers.delete('x-source');
					return this;
				}
			},
		});
		for (const name of ['Returned', 'Mutable']) {
			for (const read of ['filled', 'cached']) {
				const response = await request('GET', `/${name}/${name}`);
				assert.strictEqual(response.status, 203, `${name} ${read}`);
				assert.strictEqual(response.headers.get('x-source'), 'yes', `${name} ${read}`);
				assert.deepStrictEqual(await jsonOf(response), { from: 'source' }, `${name} ${read}`);
				await committed(Base, name);
			}
		}
		const removed = await request('GET', '/Removed/Returned');
		assert.strictEqual(removed.status, 203);
		assert.strictEqual(removed.headers.get('x-source') ?? null, null);
	});

	it('replays it for each class that gives one store a source of its own', async () => {
		const Base = makeTable('SharedStore', [
			{ name: 'headers', type: 'Any' },
			{ name: 'data', type: 'Any' },
		]);
		const sourced = (name) => {
			class Sourced extends Base {}
			Sourced.sourcedFrom({
				name,
				get: () => sourceResponse({ name }, name),
			});
			return Sourced;
		};
		const classes = { First: sourced('first'), Second: sourced('second') };
		const request = serve(classes);
		for (const name in classes) {
			for (let read = 0; read < 2; read++) {
				const response = await request('GET', `/${name}/${name}`);
				assert.strictEqual(response.headers.get('x-source'), name.toLowerCase());
				await committed(Base, name);
			}
		}
	});

	it('serves rows cached from another table as data, until that table has an application source', async () => {
		// in one RocksDB database, chained fills of the same key wait on each other's record lock
		const Origin = makeTable('Origin', [], 'stored_records_origin');
		const Cache = makeTable('CacheOfOrigin');
		Cache.sourcedFrom(Origin);
		const request = serve({ Cache });
		for (const id of ['status', 'data', 'constructorAttribute']) {
			await Origin.put({ id, ...RECORDS[id] });
			for (const read of ['filled', 'cached']) {
				const response = await request('GET', `/Cache/${id}`);
				assertServedAsData(response, `${id} ${read}`);
				assert.deepStrictEqual(await jsonOf(response), { id, ...RECORDS[id] }, `${id} ${read}`);
				await committed(Cache, id);
			}
		}
		Origin.sourcedFrom({ get: () => sourceResponse({ from: 'source' }) });
		const response = await request('GET', '/Cache/replayed');
		assert.strictEqual(response.headers.get('x-source'), 'yes');
		assert.deepStrictEqual(await jsonOf(response), { from: 'source' });
	});

	it('replays what a source table with a getResource of its own answers', async () => {
		class Origin extends makeTable('OriginOverride', [], 'stored_records_origin') {
			static getResource() {
				return { get: () => ({ headers: { 'x-source': 'yes' }, name: 'kept' }) };
			}
		}
		const Cache = makeTable('CacheOfOverride', [{ name: 'headers', type: 'Any' }]);
		Cache.sourcedFrom(Origin);
		const response = await serve({ Cache })('GET', '/Cache/one');
		assert.strictEqual(response.headers.get('x-source'), 'yes');
	});

	it('serves rows as data where tables are each a source of the other', async () => {
		const Left = makeTable('Left');
		const Right = makeTable('Right');
		await Left.put({ id: 'one', ...RECORDS.status });
		Left.sourcedFrom(Right);
		Right.sourcedFrom(Left);
		const response = await serve({ Left })('GET', '/Left/one');
		assertServedAsData(response);
		assert.deepStrictEqual(await jsonOf(response), { id: 'one', ...RECORDS.status });
	});

	const typed = new (createStructon(Packr))({ typedStructs: [], structures: [], freezeData: true });

	it('gives a cached record its table methods when a replication decoder produced it', async () => {
		const Cache = makeTable('CacheOfDecoded', [{ name: 'name' }]);
		Cache.sourcedFrom({ get: (id) => typed.unpack(typed.pack({ id, name: 'kept' })) });
		const record = await Cache.get('one');
		assert.strictEqual(record.name, 'kept');
		assert.strictEqual(typeof record.getUpdatedTime, 'function');
	});

	it('replays a response stored on another node without changing the record it received', async () => {
		const Far = makeTable('Far');
		Far.getResidencyById = () => ['another-node'];
		const received = { id: 'one', headers: { 'x-source': 'yes' }, status: 203, data: { from: 'source' } };
		Far.sourcedFrom({ load: async ({ key }) => ({ key, version: 1, value: received }) }, { intermediateSource: true });
		Far.sourcedFrom({ get: () => sourceResponse({ from: 'source' }) });
		const response = await serve({ Far })('GET', '/Far/one');
		assert.strictEqual(response.status, 203);
		assert.strictEqual(response.headers.get('x-source'), 'yes');
		assert.deepStrictEqual(received.headers, { 'x-source': 'yes' });
	});

	describe('serves a row loaded from another node as data', () => {
		const stored = (id) => ({ id, ...RECORDS.data, meta: { headers: { 'x-stored': 'yes' }, status: 418 } });
		for (const [form, received] of [
			['frozen', (id) => Object.freeze(stored(id))],
			['typed', (id) => typed.unpack(typed.pack(stored(id)))],
			['with fields read on demand', (id) => typed.unpack(typed.pack(stored(id)), { lazy: true })],
		]) {
			it(form, async () => {
				if (form === 'with fields read on demand') assert.deepStrictEqual(Object.keys(received('far')), []);
				const Remote = makeTable('Remote', [{ name: 'meta', type: 'Any' }]);
				Remote.getResidencyById = () => ['another-node'];
				let loaded;
				Remote.sourcedFrom(
					{ load: async ({ key }) => ({ key, version: Date.now(), value: (loaded = received(key)) }) },
					{ intermediateSource: true }
				);
				class False extends Remote {
					static loadAsInstance = false;
				}
				class True extends Remote {
					static loadAsInstance = true;
				}
				const request = serve({ Remote, False, True });
				for (const name of ['Remote', 'False', 'True']) {
					for (const [query, expected] of [
						['', stored('far')],
						['?select(id,headers,status)', { id: 'far', headers: { 'x-stored': 'yes' }, status: 500 }],
						['?select(meta)', stored('far').meta],
						['.meta', stored('far').meta],
					]) {
						const url = `/${name}/far${query}`;
						const response = await request('GET', url);
						assert.strictEqual(response.status, 200, url);
						assert.strictEqual(response.headers.get('x-stored') ?? null, null, url);
						assert.deepStrictEqual(await jsonOf(response), expected, url);
					}
				}
				assert.strictEqual(await False.get('far'), loaded);
			});
		}
	});
});
