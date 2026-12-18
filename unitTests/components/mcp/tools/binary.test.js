const assert = require('node:assert');
const {
	compileBase64Plan,
	decodeBase64Arguments,
	PreparedResult,
	MAX_INLINE_BLOB_BYTES,
} = require('#src/components/mcp/tools/binary');

const BASE64 = { type: 'string', contentEncoding: 'base64' };

function objectSchema(properties) {
	return { type: 'object', properties };
}

class StreamingBlob extends Blob {
	constructor(chunks) {
		super([]);
		this.chunks = chunks;
		this.pulls = 0;
		this.cancelled = false;
	}
	get size() {
		return undefined;
	}
	stream() {
		let index = 0;
		return new ReadableStream({
			pull: (controller) => {
				this.pulls++;
				if (index < this.chunks.length) controller.enqueue(this.chunks[index++]);
				else controller.close();
			},
			cancel: () => {
				this.cancelled = true;
			},
		});
	}
}

class CountingBlob extends Blob {
	constructor(parts, size) {
		super(parts);
		this.declaredSize = size;
		this.streams = 0;
	}
	get size() {
		return this.declaredSize ?? super.size;
	}
	stream() {
		this.streams++;
		return super.stream();
	}
}

describe('mcp/tools/binary — compileBase64Plan', () => {
	it('is undefined for a schema with no base64 leaf, so such tools pay nothing', () => {
		assert.strictEqual(
			compileBase64Plan(objectSchema({ name: { type: 'string' }, n: { type: 'integer' } })),
			undefined
		);
		assert.strictEqual(compileBase64Plan(undefined), undefined);
	});

	it('marks top-level, array-item and nested-object base64 paths', () => {
		const plan = compileBase64Plan(
			objectSchema({
				name: { type: 'string' },
				data: BASE64,
				chunks: { type: 'array', items: BASE64 },
				meta: objectSchema({ thumb: { ...BASE64, type: ['string', 'null'] }, label: { type: 'string' } }),
			})
		);
		assert.deepStrictEqual([...plan.properties.keys()], ['data', 'chunks', 'meta']);
		assert.strictEqual(plan.properties.get('data').base64, true);
		assert.strictEqual(plan.properties.get('chunks').items.base64, true);
		assert.deepStrictEqual([...plan.properties.get('meta').properties.keys()], ['thumb']);
	});

	it('decodes no string at a union that also accepts plain text', () => {
		const ambiguous = { anyOf: [{ type: 'string' }, BASE64] };
		assert.strictEqual(compileBase64Plan(objectSchema({ value: ambiguous })), undefined);
		const untyped = { anyOf: [{}, BASE64] };
		assert.strictEqual(compileBase64Plan(objectSchema({ value: untyped })), undefined);
		const bytesOrInt = { anyOf: [BASE64, { type: 'integer' }] };
		assert.strictEqual(compileBase64Plan(objectSchema({ value: bytesOrInt })).properties.get('value').base64, true);
	});

	it('decodes no property that another object member of the union types as plain text', () => {
		const schema = objectSchema({
			value: { anyOf: [objectSchema({ raw: { type: 'string' } }), objectSchema({ raw: BASE64, other: BASE64 })] },
		});
		const value = compileBase64Plan(schema).properties.get('value');
		assert.deepStrictEqual([...value.properties.keys()], ['other']);
	});

	it('keeps the structural members of a union', () => {
		const plan = compileBase64Plan(
			objectSchema({
				value: { anyOf: [{ type: 'string' }, objectSchema({ raw: BASE64 }), { type: 'array', items: BASE64 }] },
			})
		);
		const value = plan.properties.get('value');
		assert.strictEqual(value.base64, undefined);
		assert.strictEqual(value.properties.get('raw').base64, true);
		assert.strictEqual(value.items.base64, true);
	});
});

describe('mcp/tools/binary — decodeBase64Arguments', () => {
	const plan = compileBase64Plan(
		objectSchema({
			data: BASE64,
			chunks: { type: 'array', items: BASE64 },
			meta: objectSchema({ thumb: BASE64 }),
		})
	);

	it('decodes canonical base64 into the bytes it encodes', () => {
		const bytes = Buffer.from([0, 1, 2, 250, 255]);
		const decoded = decodeBase64Arguments(
			{ data: bytes.toString('base64'), chunks: ['', 'AA=='], meta: { thumb: 'AAE=' }, other: 'AAEC' },
			plan
		);
		assert.ok(Buffer.isBuffer(decoded.data));
		assert.ok(decoded.data.equals(bytes));
		assert.strictEqual(decoded.chunks[0].length, 0, 'the empty string is zero bytes');
		assert.ok(decoded.chunks[1].equals(Buffer.from([0])));
		assert.ok(decoded.meta.thumb.equals(Buffer.from([0, 1])));
		assert.strictEqual(decoded.other, 'AAEC', 'a property the schema does not mark base64 is left alone');
	});

	for (const [label, text] of [
		['nonzero pad bits', 'AB=='],
		['missing padding', 'AAE'],
		['the base64url alphabet', '-_8='],
		['whitespace', 'AAEC +v8='],
		['a line break', 'AAEC\n+v8='],
		['a data URL', 'data:application/octet-stream;base64,AAE='],
		['plain text', 'hello'],
	]) {
		it(`rejects ${label}, naming the path and not echoing the value`, () => {
			assert.throws(
				() => decodeBase64Arguments({ meta: { thumb: text } }, plan),
				(error) => {
					assert.match(error.message, /"meta\.thumb" is not valid base64/);
					assert.ok(!error.message.includes(text), error.message);
					assert.strictEqual(error.statusCode, 400);
					return true;
				}
			);
		});
	}

	it('checks a multi-megabyte value without exhausting the regex stack', () => {
		const bytes = Buffer.alloc(10 * 1024 * 1024, 0xab);
		assert.ok(decodeBase64Arguments({ data: bytes.toString('base64') }, plan).data.equals(bytes));
		assert.throws(
			() => decodeBase64Arguments({ data: bytes.toString('base64').slice(0, -4) + 'qx==' }, plan),
			/"data"/
		);
	});

	it('names an array element by its index', () => {
		assert.throws(() => decodeBase64Arguments({ chunks: ['AA==', 'AA'] }, plan), /"chunks\[1\]" is not valid base64/);
	});

	it('passes null and non-string values through for Table validation to judge', () => {
		const args = { data: null, chunks: 'AA==', meta: 7 };
		assert.strictEqual(decodeBase64Arguments(args, plan), args);
	});

	it('copies only the containers it changes, leaving the received arguments as they were', () => {
		const untouched = { deep: ['x'] };
		const args = { data: 'AA==', chunks: ['AQ=='], meta: { thumb: 'Ag==' }, untouched };
		const snapshot = structuredClone(args);
		const decoded = decodeBase64Arguments(args, plan);
		assert.deepStrictEqual(args, snapshot, 'the transport and audit log keep the base64 text');
		assert.notStrictEqual(decoded, args);
		assert.strictEqual(decoded.untouched, untouched);
		assert.strictEqual(decodeBase64Arguments({ untouched }, plan).untouched, untouched);
	});

	it('keeps an own __proto__ key as data, not as the prototype', () => {
		const args = JSON.parse('{"__proto__":{"polluted":true},"data":"AA=="}');
		const decoded = decodeBase64Arguments(args, plan);
		assert.strictEqual(Object.getPrototypeOf(decoded), Object.prototype);
		assert.deepStrictEqual(Object.getOwnPropertyDescriptor(decoded, '__proto__').value, { polluted: true });
		assert.strictEqual(decoded.polluted, undefined);
	});

	it('returns the arguments unchanged without a plan', () => {
		const args = { data: 'AA==' };
		assert.strictEqual(decodeBase64Arguments(args, undefined), args);
	});
});

describe('mcp/tools/binary — PreparedResult', () => {
	it('encodes Buffers and Uint8Array views to the base64 of exactly their bytes', () => {
		const backing = Buffer.from([9, 9, 0, 1, 2, 9, 9]);
		const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 3);
		const value = new PreparedResult({ buffer: Buffer.from([250, 255]), view, list: [view] }).value;
		assert.deepStrictEqual(value, { buffer: '+v8=', view: 'AAEC', list: ['AAEC'] });
	});

	it('returns a result with no binary and no toJSON as the same objects', () => {
		const record = { id: 'a', tags: ['x'], missing: NaN, nested: { n: 1, vector: new Float32Array([1, 2]) } };
		const prepared = new PreparedResult(record);
		assert.strictEqual(prepared.value, record);
	});

	it('reads each property once, as JSON.stringify does', () => {
		let reads = 0;
		const record = {
			get counted() {
				reads++;
				return reads === 1 ? 'first' : Buffer.from([1]);
			},
			data: Buffer.from([2]),
		};
		const value = new PreparedResult(record).value;
		assert.strictEqual(reads, 1);
		assert.deepStrictEqual(value, { counted: 'first', data: 'Ag==' });
	});

	it('returns typed arrays other than Uint8Array as they are', () => {
		const vector = new Float32Array([1, 2]);
		const value = new PreparedResult({ vector, data: Buffer.from([1]) }).value;
		assert.strictEqual(value.vector, vector);
		assert.strictEqual(value.data, 'AQ==');
	});

	it('leaves bytes at or inside the primary key as stored', () => {
		const key = Buffer.from([1]);
		const rows = [{ id: ['t', key], data: Buffer.from([2]) }, { id: key }];
		const value = new PreparedResult({ rows }, [['rows', null, 'id']]).value;
		assert.strictEqual(value.rows[0].id[1], key);
		assert.strictEqual(value.rows[0].data, 'Ag==');
		assert.strictEqual(value.rows[1].id, key);
		assert.strictEqual(new PreparedResult({ id: key, other: { id: key } }, [['id']]).value.other.id, 'AQ==');
		const selected = new PreparedResult({ rows: [{ $id: ['t', key] }] }, [
			['rows', null, 'id'],
			['rows', null, '$id'],
		]);
		assert.strictEqual(selected.value.rows[0].$id[1], key);
	});

	it('copies an array by index, not through its iterator', () => {
		const list = ['a', Buffer.from([1])];
		list[Symbol.iterator] = function* () {
			yield* ['a', Buffer.from([1]), Buffer.from([2])];
		};
		assert.deepStrictEqual(new PreparedResult({ list }).value, { list: ['a', 'AQ=='] });
	});

	it('calls toJSON once, with its key, and serializes what it returned', () => {
		let calls = 0;
		const record = {
			toJSON(key) {
				calls++;
				return { key, data: Buffer.from([1]), when: new Date(0) };
			},
		};
		const prepared = new PreparedResult({ rows: [record] });
		assert.strictEqual(calls, 1);
		const text = JSON.stringify(prepared.value);
		assert.strictEqual(calls, 1, 'stringifying the prepared value runs no hook again');
		assert.deepStrictEqual(JSON.parse(text), { rows: [{ key: '0', data: 'AQ==', when: '1970-01-01T00:00:00.000Z' }] });
	});

	it('does not run the hook of an object a toJSON returned, as JSON.stringify does not', () => {
		const inner = { a: 1, toJSON: () => 'should not appear' };
		const outer = { toJSON: () => inner };
		const expected = JSON.stringify({ outer });
		assert.strictEqual(JSON.stringify(new PreparedResult({ outer }).value), expected);
		assert.deepStrictEqual(JSON.parse(expected), { outer: { a: 1 } });
	});

	it('matches JSON.stringify for values with nothing binary in them', () => {
		const value = { a: undefined, f() {}, d: new Date(5), list: [undefined, () => 1, 2], s: Symbol('x'), n: null };
		assert.strictEqual(JSON.stringify(new PreparedResult(value).value), JSON.stringify(value));
	});

	it('throws the TypeError JSON.stringify would on a cycle', () => {
		const record = { data: Buffer.from([1]) };
		record.self = record;
		assert.throws(() => new PreparedResult(record), TypeError);
	});

	it('inlines Blob content as base64 and leaves the placeholders out of the original', async () => {
		const body = new Blob([Buffer.from([0, 1, 2, 250, 255])]);
		const original = { id: 'a', body, list: [body] };
		const prepared = new PreparedResult(original);
		const value = await prepared.readBlobs();
		assert.deepStrictEqual(value, { id: 'a', body: 'AAEC+v8=', list: ['AAEC+v8='] });
		assert.strictEqual(original.body, body);
	});

	it('inlines a Blob at the root', async () => {
		assert.strictEqual(await new PreparedResult(new Blob(['hi'])).readBlobs(), 'aGk=');
	});

	it('allows exactly the limit, summed over every Blob in the result', async () => {
		const half = MAX_INLINE_BLOB_BYTES / 2;
		const value = await new PreparedResult({
			rows: [{ body: new Blob([Buffer.alloc(half)]) }, { body: new Blob([Buffer.alloc(half)]) }],
		}).readBlobs();
		assert.strictEqual(Buffer.from(value.rows[1].body, 'base64').length, half);
	});

	it('refuses before reading anything when the known sizes pass the limit', async () => {
		const first = new CountingBlob([Buffer.alloc(10)]);
		const second = new CountingBlob([Buffer.alloc(10)], MAX_INLINE_BLOB_BYTES);
		await assert.rejects(new PreparedResult({ rows: [{ body: first }, { body: second }] }).readBlobs(), (error) => {
			assert.match(error.message, /passes the 1048576-byte inline limit at "rows\[1\]\.body", reaching 1048586 bytes/);
			assert.match(error.message, /get_attributes/);
			return true;
		});
		assert.strictEqual(first.streams + second.streams, 0);
	});

	it('stops reading a Blob of unknown size once it passes the remaining budget, and cancels it', async () => {
		const chunk = Buffer.alloc(MAX_INLINE_BLOB_BYTES / 4);
		const blob = new StreamingBlob([chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk]);
		await assert.rejects(
			new PreparedResult({ body: blob }).readBlobs(),
			/passes the 1048576-byte inline limit at "body"\. /
		);
		assert.ok(blob.pulls <= 6, `read ${blob.pulls} chunks`);
		assert.strictEqual(blob.cancelled, true);
	});

	it('reads a Blob of unknown size within the budget', async () => {
		const blob = new StreamingBlob([Buffer.from([1, 2]), Buffer.from([3])]);
		assert.deepStrictEqual(await new PreparedResult({ body: blob }).readBlobs(), { body: 'AQID' });
	});

	it('trusts the bytes it reads over a declared size that is too small', async () => {
		const blob = new CountingBlob([Buffer.alloc(MAX_INLINE_BLOB_BYTES + 1)], 1);
		await assert.rejects(new PreparedResult({ body: blob }).readBlobs(), (error) => {
			assert.match(error.message, /inline limit at "body"\. /);
			return true;
		});
	});

	it('uses the size a Blob had before any read, so a second reference to it is not refused', async () => {
		class ResizingBlob extends CountingBlob {
			stream() {
				this.declaredSize = MAX_INLINE_BLOB_BYTES * 2;
				return super.stream();
			}
		}
		const slice = new ResizingBlob([Buffer.from([1, 2])], 2);
		assert.deepStrictEqual(await new PreparedResult({ a: slice, b: slice }).readBlobs(), { a: 'AQI=', b: 'AQI=' });
	});

	it('refuses a Blob of known size that no longer fits, without reading it', async () => {
		const streamed = new StreamingBlob([Buffer.alloc(MAX_INLINE_BLOB_BYTES - 100)]);
		const known = new CountingBlob([Buffer.alloc(200)]);
		await assert.rejects(
			new PreparedResult({ rows: [{ body: streamed }, { body: known }] }).readBlobs(),
			/inline limit at "rows\[1\]\.body", reaching 1048676 bytes/
		);
		assert.strictEqual(known.streams, 0);
	});

	it('cancels a read when the call is aborted, without waiting on a cancel that never settles', async () => {
		const controller = new AbortController();
		const blob = new StreamingBlob([Buffer.from([1])]);
		const stalled = blob.stream.bind(blob);
		blob.stream = () => {
			const source = stalled();
			const reader = source.getReader();
			return new ReadableStream({
				async pull(streamController) {
					const { done, value } = await reader.read();
					if (done) return new Promise(() => {});
					streamController.enqueue(value);
				},
				cancel() {
					blob.cancelled = true;
					return new Promise(() => {});
				},
			});
		};
		const reading = new PreparedResult({ body: blob }).readBlobs(controller.signal);
		setImmediate(() => controller.abort());
		let timer;
		const hung = new Promise((resolve) => {
			timer = setTimeout(() => resolve('still waiting'), 2000);
		});
		await assert.rejects(Promise.race([reading, hung]), { name: 'AbortError' });
		clearTimeout(timer);
		assert.strictEqual(blob.cancelled, true);
	});

	it('reports a failed read by path and status, without the storage error text', async () => {
		class FailingBlob extends Blob {
			stream() {
				return new ReadableStream({
					pull() {
						throw Object.assign(new Error('Blob file not found for /var/harper/blobs/1/2/3'), { statusCode: 404 });
					},
				});
			}
		}
		await assert.rejects(new PreparedResult({ rows: [{ body: new FailingBlob(['x']) }] }).readBlobs(), (error) => {
			assert.strictEqual(error.message, 'The Blob at "rows[0].body" could not be read (status 404)');
			assert.strictEqual(error.statusCode, 404);
			return true;
		});
	});
});
