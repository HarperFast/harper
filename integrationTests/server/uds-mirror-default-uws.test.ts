/**
 * With `tls.unixDomainSockets`, each worker's HTTP/1.1 mirror of a secure HTTP port is served by uWS
 * unless `http.domainSocketServer` is `node` (the operations API's mirror always uses Node:
 * unitTests/server/serverGlobalCallerImpact.test.js). uWS answers with a `uWebSockets` response header,
 * which is what tells the two apart here.
 *
 * Reproduction:
 *   npm run test:integration -- "integrationTests/server/uds-mirror-default-uws.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { request } from 'node:http';
import { connect } from 'node:net';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadAddon } from '../../native/lib/addon.ts';

import { startHarper, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

function uwsInstalled() {
	try {
		loadAddon();
		return true;
	} catch {
		return false;
	}
}
const skipSuite =
	process.platform === 'win32'
		? 'the mirrors are Unix domain sockets'
		: process.env.HARPER_RUNTIME === 'bun'
			? 'Bun serves its mirrors with Bun.serve'
			: uwsInstalled()
				? false
				: "Harper's native addon is not installed for this platform";

type Mirror = { socketPath: string; port: string };

/** The published HTTP/1.1 mirrors: each `.sock` with the metadata yaml that names its port. */
async function mirrors(socketsDir: string): Promise<Mirror[]> {
	const found: Mirror[] = [];
	for (const name of await readdir(socketsDir).catch(() => [] as string[])) {
		if (!name.endsWith('.yaml') || name.endsWith('-h2.yaml')) continue;
		const yaml = await readFile(join(socketsDir, name), 'utf8').catch(() => '');
		const port = /\nport: (.+)\n/.exec(yaml)?.[1];
		if (port) found.push({ socketPath: join(socketsDir, name.replace(/\.yaml$/, '.sock')), port });
	}
	return found;
}

function authorization(ctx: ContextWithHarper) {
	return `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`;
}

/** A PROXY v2 header from 203.0.113.7:51000, as a fronting proxy begins each connection to a mirror. */
const PROXY_V2 = Buffer.concat([
	Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x21, 0x11, 0x00, 0x0c]),
	Buffer.from([203, 0, 113, 7, 10, 0, 0, 1, 0xc7, 0x38, 0x01, 0xbb]),
]);

/**
 * The response's status and `uWebSockets` header ('' when it has none), or undefined when nothing answered
 * HTTP; with `proxyHeader`, over a connection that begins with one.
 */
function answer(
	socketPath: string,
	ctx: ContextWithHarper,
	proxyHeader?: Buffer
): Promise<{ status: number; uws: string } | undefined> {
	return new Promise((resolve) => {
		const createConnection = proxyHeader
			? () => {
					const socket = connect(socketPath);
					socket.write(proxyHeader);
					return socket;
				}
			: undefined;
		const req = request(
			{ socketPath, path: '/', headers: { authorization: authorization(ctx) }, timeout: 3000, createConnection },
			(res) => {
				res.resume();
				res.on('end', () => resolve({ status: res.statusCode!, uws: String(res.headers['uwebsockets'] ?? '') }));
			}
		);
		req.on('timeout', () => req.destroy());
		req.on('error', () => resolve(undefined));
		req.end();
	});
}

/** The status a WebSocket handshake over the socket gets (a raw handshake: its path holds a colon). */
function upgradeStatus(socketPath: string, ctx: ContextWithHarper): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath, () =>
			socket.write(
				'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
					'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
					`Authorization: ${authorization(ctx)}\r\n\r\n`
			)
		);
		socket.setEncoding('latin1');
		socket.once('data', (chunk: string) => {
			socket.destroy();
			resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(chunk)?.[1] ?? 0));
		});
		socket.once('error', reject);
		socket.once('close', () => resolve(0));
		socket.setTimeout(5000, () => socket.destroy());
	});
}

/** By port, the mirrors that answer HTTP (MQTT's does not), each with the `uWebSockets` header it answered with. */
async function httpMirrors(socketsDir: string, ctx: ContextWithHarper) {
	const byPort = new Map<string, { socketPath: string; uws: string }[]>();
	for (const { socketPath, port } of await mirrors(socketsDir)) {
		const answered = await answer(socketPath, ctx);
		if (answered === undefined) continue;
		const list = byPort.get(port) ?? [];
		list.push({ socketPath, uws: answered.uws });
		byPort.set(port, list);
	}
	return byPort;
}

function suiteFor(name: string, env: Record<string, string>, expectUws: boolean) {
	suite(name, { skip: skipSuite }, (ctx: ContextWithHarper) => {
		before(async () => {
			await startHarper(ctx, {
				config: { threads: { count: 2 }, tls: { unixDomainSockets: true } },
				// with the HTTP/2 mirror, whose metadata must declare PROXY v2 too
				env: { ...env, HARPER_H2C_UDS: '1' },
			} as any);
		});

		after(async () => {
			await teardownHarper(ctx);
		});

		test(`serves each worker's HTTP mirror with ${expectUws ? 'uWS' : 'Node'}, and WebSockets over it`, async () => {
			const socketsDir = join(ctx.harper.dataRootDir, 'sockets');
			// the HTTP port has a mirror per worker; the operations API's, if there is one, is always Node
			let answered: { socketPath: string; uws: string }[] | undefined;
			await waitFor(async () => {
				const byPort = await httpMirrors(socketsDir, ctx);
				answered = [...byPort.values()].find(
					(list) => list.length >= 2 && list.every(({ uws }) => Boolean(uws) === expectUws)
				);
				return answered !== undefined;
			}, 60_000);
			strictEqual(await upgradeStatus(answered![0].socketPath, ctx), 101);
			// what a proxy reads to send PROXY v2, which every mirror decodes; it sends v2 to a route only when
			// all of the route's sockets declare it
			await waitFor(async () => (await readdir(socketsDir)).some((name) => name.endsWith('-h2.yaml')), 30_000);
			for (const name of await readdir(socketsDir)) {
				if (!name.endsWith('.yaml')) continue;
				const yaml = await readFile(join(socketsDir, name), 'utf8');
				strictEqual(/^proxyProtocolV2: true$/m.test(yaml), true, name);
			}
			// a header the mirror did not read would make the request line unparseable
			const plain = await answer(answered![0].socketPath, ctx);
			// a fresh install serves nothing at /, so an answer that is not a 400 shows the request was parsed
			strictEqual(plain?.status, 404);
			deepStrictEqual(await answer(answered![0].socketPath, ctx, PROXY_V2), plain);
		});
	});
}

suiteFor('UDS mirrors with the default http.domainSocketServer (uws)', {}, true);
suiteFor('UDS mirrors with HTTP_DOMAINSOCKETSERVER=node', { HTTP_DOMAINSOCKETSERVER: 'node' }, false);
