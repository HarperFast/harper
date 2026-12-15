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
import { strictEqual } from 'node:assert';
import { request } from 'node:http';
import { connect } from 'node:net';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { startHarper, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

function uwsInstalled() {
	try {
		createRequire(import.meta.url)('@harperfast/uws');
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
				: '@harperfast/uws is not installed for this platform';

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

/** The response's `uWebSockets` header, '' when it has none, or undefined when nothing answered HTTP. */
function servedBy(socketPath: string, ctx: ContextWithHarper): Promise<string | undefined> {
	return new Promise((resolve) => {
		const req = request(
			{ socketPath, path: '/', headers: { authorization: authorization(ctx) }, timeout: 3000 },
			(res) => {
				res.resume();
				res.on('end', () => resolve(String(res.headers['uwebsockets'] ?? '')));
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
	});
}

/** By port, the mirrors that answer HTTP (MQTT's does not), each with the `uWebSockets` header it answered with. */
async function httpMirrors(socketsDir: string, ctx: ContextWithHarper) {
	const byPort = new Map<string, { socketPath: string; uws: string }[]>();
	for (const { socketPath, port } of await mirrors(socketsDir)) {
		const uws = await servedBy(socketPath, ctx);
		if (uws === undefined) continue;
		const list = byPort.get(port) ?? [];
		list.push({ socketPath, uws });
		byPort.set(port, list);
	}
	return byPort;
}

function suiteFor(name: string, env: Record<string, string>, expectUws: boolean) {
	suite(name, { skip: skipSuite }, (ctx: ContextWithHarper) => {
		before(async () => {
			await startHarper(ctx, {
				config: { threads: { count: 2 }, tls: { unixDomainSockets: true } },
				env,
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
			// what a proxy reads to send PROXY v2: only a mirror that decodes it (until uWS does, the Node one) declares it
			const yaml = await readFile(answered![0].socketPath.replace(/\.sock$/, '.yaml'), 'utf8');
			strictEqual(/^proxyProtocolV2: true$/m.test(yaml), !expectUws);
		});
	});
}

suiteFor('UDS mirrors with the default http.domainSocketServer (uws)', {}, true);
suiteFor('UDS mirrors with HTTP_DOMAINSOCKETSERVER=node', { HTTP_DOMAINSOCKETSERVER: 'node' }, false);
