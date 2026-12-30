'use strict';

const assert = require('node:assert');
const { randomBytes } = require('node:crypto');
const { Readable, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { deflateSync, gzipSync } = require('node:zlib');
const { ArchiveGunzip } = require('#src/dataLayer/archiveGunzip');
const { waitFor } = require('../waitFor.js');

function* chunksOf(bytes, size) {
	for (let start = 0; start < bytes.length; start += size) yield bytes.subarray(start, start + size);
}

async function through(chunks) {
	const out = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			out.push(chunk);
			setImmediate(callback);
		},
	});
	await pipeline(Readable.from(chunks, { objectMode: false }), new ArchiveGunzip(), sink);
	return Buffer.concat(out);
}

describe('the decompression stage of an archive extraction', function () {
	this.timeout(20000);

	const escapes = [];
	const onEscape = (error) => escapes.push(error);

	before(function () {
		process.on('unhandledRejection', onEscape);
		process.on('uncaughtException', onEscape);
	});

	after(function () {
		process.off('unhandledRejection', onEscape);
		process.off('uncaughtException', onEscape);
	});

	afterEach(async function () {
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepStrictEqual(escapes.splice(0), [], 'nothing threw or rejected outside the stream');
	});

	const plain = Buffer.concat([Buffer.from('plain'), randomBytes(300 * 1024), Buffer.alloc(300 * 1024, 7)]);
	const gzipped = gzipSync(plain);

	for (const size of [1000, 16 * 1024, 1024 * 1024]) {
		it(`gives back the same bytes from either form in chunks of ${size}`, async function () {
			assert.ok((await through(chunksOf(plain, size))).equals(plain));
			assert.ok((await through(chunksOf(gzipped, size))).equals(plain));
		});
	}

	it('recognizes gzip when its first bytes arrive one at a time, empty chunks between them', async function () {
		const chunks = [
			Buffer.alloc(0),
			gzipped.subarray(0, 1),
			Buffer.alloc(0),
			gzipped.subarray(1, 2),
			gzipped.subarray(2),
		];
		assert.ok((await through(chunks)).equals(plain));
	});

	it('inflates every member of a gzip file, and accepts zero padding after the last', async function () {
		const members = [gzipped, gzipSync('second'), Buffer.alloc(512)];
		const whole = Buffer.concat([plain, Buffer.from('second')]);
		assert.ok((await through(members)).equals(whole));
		assert.ok((await through([Buffer.concat(members)])).equals(whole));
	});

	it('passes through what is too short to be gzip, and unwraps no other or second compression', async function () {
		for (const bytes of [Buffer.alloc(0), Buffer.from([0x1f]), Buffer.from('ab'), deflateSync(plain)]) {
			assert.ok((await through([bytes])).equals(bytes));
		}
		assert.ok((await through([gzipSync(gzipped)])).equals(gzipped));
	});

	it('fails with zlib’s own error on a gzip stream cut short or followed by other bytes', async function () {
		await assert.rejects(through(chunksOf(gzipped.subarray(0, -9), 16 * 1024)), { code: 'Z_BUF_ERROR' });
		await assert.rejects(through([gzipped.subarray(0, 2)]), { code: 'Z_BUF_ERROR' });
		await assert.rejects(through([gzipped, Buffer.from('garbage')]), { code: 'Z_DATA_ERROR' });
	});

	const large = Buffer.concat([Buffer.alloc(8 * 1024 * 1024, 1), randomBytes(8 * 1024 * 1024)]);
	for (const [form, archive] of [
		['a plain archive', large],
		['gzip whose first bytes inflate a thousandfold', gzipSync(large)],
	]) {
		it(`stops taking ${form} while nothing reads it, and resumes when something does`, async function () {
			const stage = new ArchiveGunzip();
			let taken = 0;
			const source = Readable.from(chunksOf(archive, 4 * 1024), { objectMode: false });
			source.on('data', (chunk) => (taken += chunk.length));
			const piped = pipeline(source, stage);
			piped.catch(() => {});
			await waitFor(() => stage.readableLength >= stage.readableHighWaterMark);
			// time for a stage that ignored its reader to run on
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.ok(stage.readableLength < 1024 * 1024, `${stage.readableLength} bytes buffered unread`);
			assert.ok(taken < 1024 * 1024 && !stage.writableFinished, `${taken} of ${archive.length} bytes taken unread`);
			let read = 0;
			for await (const chunk of stage) read += chunk.length;
			await piped;
			assert.strictEqual(read, large.length);
		});
	}

	describe('destroyed, settles the pipeline it is in', function () {
		const premature = () => Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
		const tail = Buffer.alloc(8 * 1024, 1);
		const idle = async () => {
			for (let turns = 0; turns < 10; turns++) await new Promise((resolve) => setImmediate(resolve));
		};
		const writeBlocked = (stage) =>
			waitFor(() => stage.readableLength >= stage.readableHighWaterMark && stage.writableLength > 0);
		const tailBuffered = (stage) => waitFor(() => stage.writableFinished && stage.readableLength > 0);
		const states = {
			'before any byte': { chunks: [], reached: idle },
			'holding one byte': { chunks: [Buffer.from([0x1f])], reached: idle },
			'with a write waiting for its reader': { chunks: [plain, plain, plain], reached: writeBlocked },
			'with a gzip write waiting for its reader': {
				chunks: [gzipSync(Buffer.alloc(4 * 1024 * 1024))],
				reached: writeBlocked,
			},
			'with the rest of a plain archive buffered': { chunks: [tail, tail, null], reached: tailBuffered },
			'with the rest of a gzip archive buffered': {
				chunks: [gzipSync(Buffer.alloc(24 * 1024)), null],
				reached: tailBuffered,
			},
		};
		for (const [state, { chunks, reached }] of Object.entries(states)) {
			it(state, async function () {
				for (const reason of [undefined, premature(), new Error('refused')]) {
					const source = new Readable({ read() {} });
					for (const chunk of chunks) source.push(chunk);
					const stage = new ArchiveGunzip();
					const sink = new Writable({ highWaterMark: 1, write() {} });
					const settled = assert.rejects(pipeline(source, stage, sink));
					await reached(stage);
					sink.destroy(reason);
					await settled;
					assert.ok(source.destroyed && stage.destroyed);
				}
			});
		}
	});
});
