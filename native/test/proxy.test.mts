import { decodeProxyHeader } from '../../server/serverHelpers/proxyProtocol.ts';
import { listen, uws } from './helpers.mts';
import assert from 'node:assert';
import { connect } from 'node:net';
import { after, before, describe, it } from 'node:test';

const V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

function v2Header(command: number, family: number, payload: Buffer): Buffer {
	const fixed = Buffer.alloc(4);
	fixed[0] = 0x20 | command;
	fixed[1] = family;
	fixed.writeUInt16BE(payload.length, 2);
	return Buffer.concat([V2_SIGNATURE, fixed, payload]);
}

function tlv(type: number, value: Buffer): Buffer {
	const head = Buffer.alloc(3);
	head[0] = type;
	head.writeUInt16BE(value.length, 1);
	return Buffer.concat([head, value]);
}

/** PROXY v2 from 203.0.113.7:51000 with SSL and two client-certificate TLVs, over 4 KiB in all. */
function v2WithTlvs(): Buffer {
	const addresses = Buffer.from([203, 0, 113, 7, 10, 0, 0, 1, 0xc7, 0x38, 0x01, 0xbb]);
	const ssl = Buffer.concat([Buffer.from([0x03, 0, 0, 0, 0]), tlv(0x21, Buffer.from('TLSv1.3'))]);
	return v2Header(
		0x1,
		0x11,
		Buffer.concat([addresses, tlv(0x20, ssl), tlv(0xe2, Buffer.alloc(3000, 0x41)), tlv(0xe2, Buffer.alloc(2500, 0x42))])
	);
}

const V1 = Buffer.from('PROXY TCP4 198.51.100.4 10.0.0.1 40000 443\r\n');

function request(path: string, method = 'GET', body = ''): Buffer {
	const length = body || method === 'POST' ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : '';
	return Buffer.from(`${method} ${path} HTTP/1.1\r\nHost: x\r\n${length}\r\n${body}`);
}

/**
 * Writes each piece in its own read, then collects the reply until `count` responses (or a WebSocket
 * handshake) have arrived or the server closes the connection.
 */
function exchange(port: number, pieces: Buffer[], count = 1): Promise<{ data: string; closed: boolean }> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1');
		socket.setNoDelay(true);
		let data = '';
		let closed = false;
		const finish = () => {
			clearTimeout(timer);
			socket.destroy();
			resolve({ data, closed });
		};
		const timer = setTimeout(finish, 5000);
		const responses = () => (data.match(/HTTP\/1\.1 \d{3}[^]*?\r\n\r\n/g) ?? []).length;
		socket.on('data', (chunk) => {
			data += chunk;
			if (responses() >= count && /\r\n\r\n[^]*\}$|101 Switching/.test(data)) finish();
		});
		socket.on('end', () => {
			closed = true;
			finish();
		});
		socket.on('error', reject);
		socket.on('connect', async () => {
			for (const piece of pieces) {
				socket.write(piece);
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
		});
	});
}

function bodies(data: string): { req?: string; res?: string; method?: string; body?: number }[] {
	return [...data.matchAll(/\r\n\r\n(\{[^}]*\})/g)].map((match) => JSON.parse(match[1]));
}

const hex = (header: ArrayBuffer | undefined) =>
	header === undefined ? undefined : Buffer.from(header).toString('hex');

describe('PROXY protocol', () => {
	const app = uws.App({ proxyProtocol: true });
	const plain = uws.App();
	let port: number;
	let plainPort: number;
	const upgrades: { header?: string; afterUpgrade?: string }[] = [];

	app.any('/compat', (res, req) => {
		const method = req.getMethod();
		const header = { req: hex(req.getProxyHeader()), res: hex(res.getProxyHeader()), method };
		res.end(JSON.stringify(header));
	});
	app.post('/body', (res) => {
		let length = 0;
		res.onAborted(() => {});
		res.onData((chunk, isLast) => {
			length += chunk.byteLength;
			if (isLast) res.end(JSON.stringify({ res: hex(res.getProxyHeader()), body: length }));
		});
	});
	app.route('any', '/batch', (res) => {
		res.end(JSON.stringify({ res: hex(res.getProxyHeader()) }));
	});
	app.ws('/ws', {
		upgrade: (res, req, context) => {
			const seen: { header?: string; afterUpgrade?: string } = { header: hex(req.getProxyHeader()) };
			upgrades.push(seen);
			res.upgrade({}, req.getHeader('sec-websocket-key'), '', '', context);
			try {
				req.getProxyHeader();
			} catch (error) {
				seen.afterUpgrade = (error as Error).message;
			}
		},
	});
	plain.get('/*', (res) => res.end('plain'));

	before(async () => {
		({ port } = await listen(app));
		({ port: plainPort } = await listen(plain));
	});
	after(() => {
		app.close();
		plain.close();
	});

	it('strips a v1 header and gives every accessor its bytes', async () => {
		const { data } = await exchange(port, [Buffer.concat([V1, request('/compat')])]);
		assert.deepStrictEqual(bodies(data), [{ req: V1.toString('hex'), res: V1.toString('hex'), method: 'get' }]);
	});

	it("keeps a v2 header's whole TLV vector, which Harper's decoder reads", async () => {
		const header = v2WithTlvs();
		assert(header.length > 4096);
		const { data } = await exchange(port, [Buffer.concat([header, request('/batch')])]);
		const [{ res }] = bodies(data);
		assert.strictEqual(res, header.toString('hex'));
		const decoded = decodeProxyHeader(Buffer.from(res!, 'hex'));
		assert(decoded.kind === 'header');
		assert.strictEqual(decoded.headerLength, header.length);
		assert.strictEqual(decoded.srcIp, '203.0.113.7');
		assert.strictEqual(decoded.srcPort, 51000);
		assert.deepStrictEqual(
			decoded.connectionInfo?.clientCertChain?.map((cert) => cert.length),
			[3000, 2500]
		);
	});

	it('frames a header split across reads, the signature included', async () => {
		const header = v2WithTlvs();
		const v2 = await exchange(port, [
			header.subarray(0, 5),
			header.subarray(5, 14),
			header.subarray(14, 2000),
			Buffer.concat([header.subarray(2000), request('/batch').subarray(0, 10)]),
			request('/batch').subarray(10),
		]);
		assert.deepStrictEqual(bodies(v2.data), [{ res: header.toString('hex') }]);
		const v1 = await exchange(port, [...[...V1].map((byte) => Buffer.from([byte])), request('/batch')]);
		assert.deepStrictEqual(bodies(v1.data), [{ res: V1.toString('hex') }]);
	});

	it('gives every request on a kept-alive connection the same header', async () => {
		const header = v2WithTlvs();
		const { data } = await exchange(
			port,
			[Buffer.concat([header, request('/batch')]), request('/compat'), request('/body', 'POST', 'abc')],
			3
		);
		const expected = header.toString('hex');
		assert.deepStrictEqual(bodies(data), [
			{ res: expected },
			{ req: expected, res: expected, method: 'get' },
			{ res: expected, body: 3 },
		]);
	});

	it('serves a header sent alone, and pipelined requests with bodies sent with one', async () => {
		const alone = await exchange(port, [V1, request('/batch')]);
		assert.deepStrictEqual(bodies(alone.data), [{ res: V1.toString('hex') }]);
		const body = 'x'.repeat(10_000);
		const pipelined = await exchange(
			port,
			[Buffer.concat([V1, request('/body', 'POST', body), request('/body', 'POST', 'yz')])],
			2
		);
		assert.deepStrictEqual(bodies(pipelined.data), [
			{ res: V1.toString('hex'), body: 10_000 },
			{ res: V1.toString('hex'), body: 2 },
		]);
	});

	it('accepts a v2 LOCAL header with no addresses', async () => {
		const local = v2Header(0x0, 0x00, Buffer.alloc(0));
		const { data } = await exchange(port, [Buffer.concat([local, request('/batch')])]);
		assert.deepStrictEqual(bodies(data), [{ res: local.toString('hex') }]);
	});

	it('parses a connection with no header as HTTP, its first bytes held while they could begin one', async () => {
		const none = await exchange(port, [request('/compat')]);
		assert.deepStrictEqual(bodies(none.data), [{ method: 'get' }]);
		const propfind = await exchange(port, [Buffer.from('PRO'), request('/compat', 'PROPFIND').subarray(3)]);
		assert.deepStrictEqual(bodies(propfind.data), [{ method: 'propfind' }]);
		const emptyLine = await exchange(port, [Buffer.from('\r\n'), request('/compat')]);
		assert.deepStrictEqual(bodies(emptyLine.data), [{ method: 'get' }]);
		const body = 'y'.repeat(6000);
		const large = await exchange(port, [Buffer.from('P'), request('/body', 'POST', body).subarray(1)]);
		assert.deepStrictEqual(bodies(large.data), [{ body: 6000 }]);
	});

	it('closes a connection whose header cannot be framed, without a response', async () => {
		const longV1 = await exchange(port, [Buffer.from(`PROXY ${'A'.repeat(120)}`)]);
		assert.deepStrictEqual(longV1, { data: '', closed: true });
		const badVersion = Buffer.concat([V2_SIGNATURE, Buffer.from([0x11, 0x11, 0x00, 0x00]), request('/batch')]);
		assert.deepStrictEqual(await exchange(port, [badVersion]), { data: '', closed: true });
	});

	it('gives a WebSocket upgrade handler the header until the response upgrades', async () => {
		const upgrade = Buffer.from(
			'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
		);
		const { data } = await exchange(port, [Buffer.concat([V1, upgrade])]);
		assert.match(data, /^HTTP\/1\.1 101 /);
		assert.strictEqual(upgrades.length, 1);
		assert.strictEqual(upgrades[0].header, V1.toString('hex'));
		assert.match(upgrades[0].afterUpgrade ?? 'nothing thrown', /after its response closed or upgraded/);
	});

	it('closes a connection that stops partway through a header at the receive deadline', async () => {
		const started = Date.now();
		const closed = await new Promise<boolean>((resolve) => {
			const socket = connect(port, '127.0.0.1', () => socket.write(v2WithTlvs().subarray(0, 100)));
			const timer = setTimeout(() => {
				socket.destroy();
				resolve(false);
			}, 30_000);
			socket.on('close', () => {
				clearTimeout(timer);
				resolve(true);
			});
			socket.on('error', () => {});
		});
		assert(closed, `still open after ${Date.now() - started} ms`);
	});

	it('leaves an app without the option reading a PROXY line as HTTP', async () => {
		const { data } = await exchange(plainPort, [Buffer.concat([V1, request('/')])]);
		assert.match(data, /^HTTP\/1\.1 400 /);
	});
});
