/**
 * A record's expiry crosses base copy and live replication unchanged, on RocksDB and LMDB.
 *
 *   T1: control. The base copy itself (blob save faults healed, a blob missing at the source skipped and
 *       reported in cluster_status, blob bytes equal, no uncaught errors), so T2 to T6 fail only for expiry.
 *   T2: plain @table, add_node copy. A future expiresAt arrives unchanged, a near one expires, an
 *       already-expired row not yet evicted stays hidden from REST, SSE and WS, a row with none keeps none.
 *   T3: @table(expiration), add_node copy. A custom short TTL is not stretched to the table's, a custom
 *       long one is not cut to it (the row and its blob outlive eviction), an expired row stays hidden.
 *   T4: expiresAt -1 on @table(expiration), add_node copy: the row has no expiry on the joiner.
 *   T5: expiresAt -1 on @table(expiration), live replication, beside a default-TTL row that does expire.
 *   T6: the joiner keeps all of it through a Last-Event-ID resume and a full restart.
 */

// requires-isolation
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, deepStrictEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { mkdtemp, readdir, rm, writeFile, unlink, cp } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import WebSocket from 'ws';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import {
	sendOperation,
	fetchWithRetry,
	readLog,
	stopNodeProcess,
	waitForCondition,
	workerFaultInjectorThreads,
} from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const FIXTURE_DIR = join(import.meta.dirname, 'fixture-expiration-replication');
const CHUNK = 1024;
const CHUNKS = 24;
const BLOB_BYTES = CHUNK * CHUNKS;
const HEADER_SIZE = 8;
const UNCOMPRESSED_TYPE = 0;

function generateBlobBuffer(seed, variant) {
	const buf = Buffer.allocUnsafe(BLOB_BYTES);
	for (let c = 0; c < CHUNKS; c++) {
		for (let i = 0; i < CHUNK; i++) {
			buf[c * CHUNK + i] = (seed * 131 + variant * 17 + c * 31 + i) & 0xff;
		}
	}
	return buf;
}

function expectedBlobHash(seed, variant) {
	return createHash('sha256').update(generateBlobBuffer(seed, variant)).digest('hex');
}

function walkBlobFiles(dataRootDir, db = 'data') {
	const root = join(dataRootDir, 'blobs', db);
	if (!existsSync(root)) return [];
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, entry.name);
			if (entry.isDirectory()) walk(p);
			else files.push(p);
		}
	};
	walk(root);
	return files;
}

function parseBlobFile(filePath) {
	let buf;
	try {
		buf = readFileSync(filePath);
	} catch {
		return null;
	}
	if (buf.length < HEADER_SIZE) return null;
	const headerValue = buf.readBigUInt64BE(0);
	const type = Number(headerValue >> 48n);
	const size = Number(headerValue & 0xffffffffffffn);
	if (type !== UNCOMPRESSED_TYPE) return null;
	if (buf.length < HEADER_SIZE + size) return null;
	const body = buf.subarray(HEADER_SIZE, HEADER_SIZE + size);
	return { path: filePath, size, hash: createHash('sha256').update(body).digest('hex') };
}

function applyToClientModel(model, data) {
	const id = data.id ?? data.value?.id;
	if (id === undefined) return;
	const type = data.type;
	if (type === 'delete') {
		model.delete(id);
	} else if (type === 'patch') {
		model.set(id, { ...model.get(id), ...data.value });
	} else if (type === 'put' || !type) {
		model.set(id, data.value ?? data);
	}
}

function openSseSubscriber(node, path, { lastEventId } = {}) {
	const events = [];
	const errors = [];
	const model = new Map();
	let latestEventId = lastEventId ?? null;
	let statusCode = null;
	let bodyOnError = '';
	let req = null;
	let res = null;
	let settled = false;

	const connected = new Promise((resolve, reject) => {
		const u = new URL(path, node.httpURL);
		const auth = 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');
		const headers = { Accept: 'text/event-stream', Authorization: auth };
		if (lastEventId) headers['Last-Event-ID'] = lastEventId;
		req = httpRequest(
			{ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: 'GET', headers },
			(incoming) => {
				res = incoming;
				statusCode = incoming.statusCode;
				if (statusCode !== 200) {
					incoming.setEncoding('utf8');
					incoming.on('data', (chunk) => {
						bodyOnError += chunk;
					});
					incoming.on('close', () => {
						if (!settled) {
							settled = true;
							resolve({ statusCode, bodyOnError });
						}
					});
					return;
				}
				if (!settled) {
					settled = true;
					resolve({ statusCode });
				}
				let buf = '';
				incoming.setEncoding('utf8');
				incoming.on('data', (chunk) => {
					buf += chunk;
					const frames = buf.split('\n\n');
					buf = frames.pop() ?? '';
					for (const frame of frames) {
						let evType = null;
						let evId = null;
						const dataLines = [];
						for (const line of frame.split('\n')) {
							if (line.startsWith('event:')) evType = line.slice(6).trim();
							else if (line.startsWith('id:')) evId = line.slice(3).trim();
							else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
						}
						if (dataLines.length > 0) {
							let parsed;
							try {
								parsed = JSON.parse(dataLines.join('\n'));
							} catch {
								continue;
							}
							events.push({ event: evType, id: evId, data: parsed });
							if (evType === 'harper-error') errors.push(parsed);
							applyToClientModel(model, parsed);
							if (evId !== null) latestEventId = evId || null;
						}
					}
				});
			}
		);
		req.on('error', (err) => {
			if (!settled) {
				settled = true;
				reject(err);
			}
		});
		req.end();
	});

	return {
		connected,
		events,
		errors,
		model,
		get latestEventId() {
			return latestEventId;
		},
		close() {
			try {
				res?.destroy();
				req?.destroy();
			} catch {
				// ignore
			}
		},
	};
}

function openWsSubscriber(node, path) {
	const events = [];
	const model = new Map();
	const wsUrl = node.httpURL.replace(/^http/, 'ws') + path;
	const auth = 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');
	const ws = new WebSocket(wsUrl, {
		headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
		rejectUnauthorized: false,
	});
	const connected = new Promise((resolve, reject) => {
		ws.once('open', () => resolve());
		ws.once('error', (err) => reject(err));
	});
	ws.on('message', (raw) => {
		try {
			const parsed = JSON.parse(raw.toString('utf8'));
			events.push(parsed);
			applyToClientModel(model, parsed);
		} catch {
			// ignore non-JSON frames
		}
	});
	return {
		connected,
		events,
		model,
		close() {
			try {
				ws.terminate();
			} catch {
				// ignore
			}
		},
	};
}

async function waitHealth(baseUrl) {
	await waitForCondition(
		async (signal) => {
			try {
				const r = await fetchWithRetry(`${baseUrl}/HealthPing/`, { retries: 0, signal });
				return r.status === 200;
			} catch {
				return false;
			}
		},
		{ timeoutMs: 30_000, pollMs: 200, description: `HealthPing on ${baseUrl}` }
	);
}

async function writeRec(baseUrl, params) {
	const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
	const r = await fetchWithRetry(`${baseUrl}/ExpiryWriter/?${qs.toString()}`);
	const body = await r.json();
	strictEqual(r.status, 200, `ExpiryWriter failed: ${JSON.stringify(body)}`);
	strictEqual(body.ok, true, `ExpiryWriter body not ok: ${JSON.stringify(body)}`);
	return body;
}

async function inspectRec(baseUrl, table, id, readBlob = 1, signal) {
	const r = await fetchWithRetry(
		`${baseUrl}/EntryInspector/?table=${encodeURIComponent(table)}&id=${encodeURIComponent(id)}&readBlob=${readBlob}`,
		signal && { retries: 0, signal }
	);
	strictEqual(r.status, 200, `EntryInspector HTTP ${r.status} for ${table}/${id}`);
	return r.json();
}

function withDeadline(promise, description, timeoutMs = 15_000) {
	const controller = new AbortController();
	return Promise.race([
		promise,
		delay(timeoutMs, undefined, { signal: controller.signal }).then(() => {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
		}),
	]).finally(() => controller.abort());
}

const COPIED_ROWS = [
	['PlainExpiryAsset', 'plain-future'],
	['PlainExpiryAsset', 'plain-immortal'],
	['LongTtlMedia', 'long-custom-exact'],
	['LongTtlMedia', 'long-immortal-copy'],
	['ShortTtlMedia', 'short-custom-long'],
	['ShortTtlMedia', 'short-immortal-copy'],
];
const SHORT_LIVED_ROWS = [
	['PlainExpiryAsset', 'plain-short'],
	['PlainExpiryAsset', 'plain-expired'],
	['LongTtlMedia', 'long-expired'],
	['LongTtlMedia', 'long-custom-short'],
];

function assertNoUncaughtErrors(logText, label) {
	const bad = logText.split('\n').filter((l) => /uncaughtException|unhandledRejection/i.test(l));
	deepStrictEqual(bad, [], `${label} logged uncaughtException/unhandledRejection:\n${bad.join('\n')}`);
}

for (const engine of ['rocksdb', 'lmdb']) {
	suite(`record expiry across base copy and replication [${engine}]`, { timeout: 240_000 }, (ctx) => {
		let nodeCtxA;
		let nodeCtxB;
		let nodeA;
		let nodeB;
		let configA;
		let configB;
		let envA;
		let envB;
		let faultDir;
		let sseLong;
		let ssePlain;
		let wsLong;
		let wsPlain;
		let baseNow;
		let plainFutureExp;
		let plainShortExp;
		let plainExpiredExp;
		let longExpiredExp;
		let longCustomShortExp;
		let longCustomExactExp;
		let shortCustomLongExp;
		// each row as the joiner first held it, before it could be evicted there
		const copiedBeforeExpiry = {};

		const sharedConfig = (hostname) => ({
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, console: true, level: 'debug' },
			replication: {
				securePort: `${hostname}:9933`,
				databases: ['data'],
				blobGapReconnectMs: 2500,
			},
		});

		before(async () => {
			const parentTmp = process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir();
			faultDir = await mkdtemp(join(parentTmp, `expiration-replication-${engine}-faults-`));

			const [hostnameA, hostnameB] = await Promise.all([
				getNextAvailableLoopbackAddress(),
				getNextAvailableLoopbackAddress(),
			]);

			configA = { ...sharedConfig(hostnameA), threads: { count: 2 } };
			envA = {
				HARPER_NO_FLUSH_ON_EXIT: 'true',
				...(engine === 'lmdb' ? { HARPER_STORAGE_ENGINE: 'lmdb' } : {}),
			};

			configB = { ...sharedConfig(hostnameB), threads: workerFaultInjectorThreads({ count: 2 }) };
			envB = {
				HARPER_NO_FLUSH_ON_EXIT: 'true',
				HARPER_TEST_BLOB_FAULT_DIR: faultDir,
				HARPER_TEST_BLOB_FAIL_SAVES: '105:1,208:1',
				HARPER_TEST_BLOB_SLOW_MS: '150',
				...(engine === 'lmdb' ? { HARPER_STORAGE_ENGINE: 'lmdb' } : {}),
			};

			const dataRootDirPrefix = join(parentTmp, 'harper-integration-test-');
			const [dataRootDirA, dataRootDirB] = await Promise.all([mkdtemp(dataRootDirPrefix), mkdtemp(dataRootDirPrefix)]);
			await Promise.all([
				cp(FIXTURE_DIR, join(dataRootDirA, 'components', 'expiration-replication'), {
					recursive: true,
					dereference: true,
				}),
				cp(FIXTURE_DIR, join(dataRootDirB, 'components', 'expiration-replication'), {
					recursive: true,
					dereference: true,
				}),
			]);

			nodeCtxA = { name: ctx.name, harper: { hostname: hostnameA, dataRootDir: dataRootDirA } };
			nodeCtxB = { name: ctx.name, harper: { hostname: hostnameB, dataRootDir: dataRootDirB } };

			await Promise.all([
				startHarper(nodeCtxA, { config: configA, env: envA }),
				startHarper(nodeCtxB, { config: configB, env: envB }),
			]);
			nodeA = nodeCtxA.harper;
			nodeB = nodeCtxB.harper;

			await Promise.all([waitHealth(nodeA.httpURL), waitHealth(nodeB.httpURL)]);

			baseNow = Date.now();
			plainFutureExp = baseNow + 180_000;
			plainShortExp = baseNow + 5_000;
			plainExpiredExp = baseNow - 50_000;
			longExpiredExp = baseNow - 2_000;
			longCustomShortExp = baseNow + 5_000;
			longCustomExactExp = baseNow + 90_000;
			shortCustomLongExp = baseNow + 3_600_000;

			await writeRec(nodeA.httpURL, {
				table: 'PlainExpiryAsset',
				id: 'plain-future',
				action: 'put',
				seed: 101,
				variant: 0,
				tag: 'future',
				expiryMode: 'explicit',
				expiresAt: plainFutureExp,
			});
			await writeRec(nodeA.httpURL, {
				table: 'PlainExpiryAsset',
				id: 'plain-short',
				action: 'put',
				seed: 102,
				variant: 0,
				tag: 'short',
				expiryMode: 'explicit',
				expiresAt: plainShortExp,
			});
			await writeRec(nodeA.httpURL, {
				table: 'PlainExpiryAsset',
				id: 'plain-expired',
				action: 'put',
				seed: 103,
				variant: 0,
				tag: 'expired',
				expiryMode: 'explicit',
				expiresAt: plainExpiredExp,
			});
			await writeRec(nodeA.httpURL, {
				table: 'PlainExpiryAsset',
				id: 'plain-immortal',
				action: 'put',
				seed: 104,
				variant: 0,
				tag: 'immortal',
				expiryMode: 'default',
			});
			await writeRec(nodeA.httpURL, {
				table: 'PlainExpiryAsset',
				id: 'plain-fault-1',
				action: 'put',
				seed: 105,
				variant: 0,
				tag: 'faulted',
				expiryMode: 'default',
			});
			await writeRec(nodeA.httpURL, {
				table: 'PlainExpiryAsset',
				id: 'plain-patch-me',
				action: 'put',
				seed: 106,
				variant: 0,
				tag: 'initial',
				expiryMode: 'default',
			});

			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-expired',
				action: 'put',
				seed: 201,
				variant: 0,
				tag: 'expired',
				expiryMode: 'explicit',
				expiresAt: longExpiredExp,
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-custom-short',
				action: 'put',
				seed: 202,
				variant: 0,
				tag: 'short',
				expiryMode: 'explicit',
				expiresAt: longCustomShortExp,
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-custom-exact',
				action: 'put',
				seed: 203,
				variant: 0,
				tag: 'exact',
				expiryMode: 'explicit',
				expiresAt: longCustomExactExp,
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-immortal-copy',
				action: 'put',
				seed: 204,
				variant: 0,
				tag: 'immortal',
				expiryMode: 'explicit',
				expiresAt: -1,
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-overwrite',
				action: 'put',
				seed: 205,
				variant: 0,
				tag: 'active',
				expiryMode: 'default',
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-delete',
				action: 'put',
				seed: 206,
				variant: 0,
				tag: 'to-delete',
				expiryMode: 'default',
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-missing-blob',
				action: 'put',
				seed: 207,
				variant: 0,
				tag: 'missing-blob',
				expiryMode: 'default',
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-fault-2',
				action: 'put',
				seed: 208,
				variant: 0,
				tag: 'faulted',
				expiryMode: 'default',
			});

			await writeRec(nodeA.httpURL, {
				table: 'ShortTtlMedia',
				id: 'short-custom-long',
				action: 'put',
				seed: 301,
				variant: 0,
				tag: 'long-override',
				expiryMode: 'explicit',
				expiresAt: shortCustomLongExp,
			});
			await writeRec(nodeA.httpURL, {
				table: 'ShortTtlMedia',
				id: 'short-immortal-copy',
				action: 'put',
				seed: 302,
				variant: 0,
				tag: 'immortal-override',
				expiryMode: 'explicit',
				expiresAt: -1,
			});
			await writeRec(nodeA.httpURL, {
				table: 'ShortTtlMedia',
				id: 'short-default',
				action: 'put',
				seed: 303,
				variant: 0,
				tag: 'default-ttl',
				expiryMode: 'default',
			});

			// Unlink long-missing-blob's backing blob file on Node A to force permanent source ENOENT
			const targetHash = expectedBlobHash(207, 0);
			const blobFilesA = walkBlobFiles(nodeA.dataRootDir, 'data');
			let unlinked = false;
			for (const bf of blobFilesA) {
				const parsed = parseBlobFile(bf);
				if (parsed && parsed.hash === targetHash) {
					await unlink(bf);
					unlinked = true;
					break;
				}
			}
			strictEqual(unlinked, true, 'Must locate and unlink long-missing-blob on Node A');

			await writeFile(join(faultDir, 'armed'), '1');

			sseLong = openSseSubscriber(nodeB, '/LongTtlMedia/');
			ssePlain = openSseSubscriber(nodeB, '/PlainExpiryAsset/');
			wsLong = openWsSubscriber(nodeB, '/LongTtlMedia/');
			wsPlain = openWsSubscriber(nodeB, '/PlainExpiryAsset/');
			// On LMDB an SSE response starts with its first event, so only RocksDB can wait for that handshake here.
			const sseConnections = Promise.all([sseLong.connected, ssePlain.connected]);
			sseConnections.catch(() => {});
			const [, , preJoinSse] = await withDeadline(
				Promise.all([wsLong.connected, wsPlain.connected, ...(engine === 'rocksdb' ? [sseConnections] : [])]),
				'the subscribers on Node B to connect before the join'
			);
			for (const connection of preJoinSse ?? []) strictEqual(connection.statusCode, 200, 'SSE must connect 200');
			await delay(250);

			const tokenResp = await sendOperation(nodeA, {
				operation: 'create_authentication_tokens',
				username: nodeA.admin.username,
				password: nodeA.admin.password,
			});
			ok(tokenResp?.operation_token, 'Node A must issue an operation_token');

			await sendOperation(nodeB, {
				operation: 'add_node',
				hostname: nodeA.hostname,
				rejectUnauthorized: false,
				isLeader: true,
				authorization: 'Bearer ' + tokenResp.operation_token,
			});

			// Writes on Node A once the join has started: each reaches B in the copy or in the live stream after it
			await delay(100);
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-overwrite',
				action: 'put',
				seed: 205,
				variant: 1,
				tag: 'overwritten',
				expiryMode: 'default',
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-delete',
				action: 'delete',
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-midcopy-new',
				action: 'put',
				seed: 209,
				variant: 0,
				tag: 'midcopy',
				expiryMode: 'default',
			});
			await writeRec(nodeA.httpURL, {
				table: 'PlainExpiryAsset',
				id: 'plain-patch-me',
				action: 'patch',
				tag: 'patched-tag',
			});

			await waitForCondition(
				async (signal) => {
					for (const [table, id] of SHORT_LIVED_ROWS) {
						if (copiedBeforeExpiry[id]) continue;
						const copied = await inspectRec(nodeB.httpURL, table, id, 0, signal);
						if (copied.present) copiedBeforeExpiry[id] = copied;
					}
					const mNew = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-midcopy-new', 1, signal);
					const mOvr = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-overwrite', 1, signal);
					const mDel = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-delete', 0, signal);
					const pPat = await inspectRec(nodeB.httpURL, 'PlainExpiryAsset', 'plain-patch-me', 1, signal);
					const f2 = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-fault-2', 1, signal);
					const f1 = await inspectRec(nodeB.httpURL, 'PlainExpiryAsset', 'plain-fault-1', 1, signal);
					for (const [table, id] of COPIED_ROWS)
						if (!(await inspectRec(nodeB.httpURL, table, id, 0, signal)).present) return false;
					const aStatus = await sendOperation(nodeA, { operation: 'cluster_status' }, { signal }).catch(
						() => undefined
					);
					const dataSockets = (aStatus?.connections ?? [])
						.flatMap((connection) => connection.database_sockets ?? [])
						.filter((socket) => socket.database === 'data');
					const copying = dataSockets.length === 0 || dataSockets.some((socket) => socket.sendingMessage === 'Copying');
					return (
						mNew.present &&
						mNew.blobSha256 === expectedBlobHash(209, 0) &&
						mOvr.present &&
						mOvr.blobSha256 === expectedBlobHash(205, 1) &&
						!mDel.present &&
						pPat.present &&
						pPat.tag === 'patched-tag' &&
						pPat.blobSha256 === expectedBlobHash(106, 0) &&
						f2.present &&
						f2.blobSha256 === expectedBlobHash(208, 0) &&
						f1.present &&
						f1.blobSha256 === expectedBlobHash(105, 0) &&
						SHORT_LIVED_ROWS.every(([, id]) => copiedBeforeExpiry[id]) &&
						!copying
					);
				},
				{ timeoutMs: 45_000, pollMs: 400, description: `Node B full-copy convergence (${engine})` }
			);

			const [sseLongConnection, ssePlainConnection] = await withDeadline(
				sseConnections,
				'the SSE subscribers on Node B to connect'
			);
			strictEqual(sseLongConnection.statusCode, 200, 'SSE /LongTtlMedia/ must connect 200');
			strictEqual(ssePlainConnection.statusCode, 200, 'SSE /PlainExpiryAsset/ must connect 200');

			// Wait past ShortTtlMedia eviction window (expiration: 2s + eviction: 1s) & plain-short/long-custom-short (5s)
			await waitForCondition(
				async (signal) => {
					const rA = await fetchWithRetry(`${nodeA.httpURL}/ShortTtlMedia/short-default`, { retries: 0, signal });
					const rB = await fetchWithRetry(`${nodeB.httpURL}/ShortTtlMedia/short-default`, { retries: 0, signal });
					return rA.status === 404 && rB.status === 404 && Date.now() > plainShortExp + 500;
				},
				{ timeoutMs: 20_000, pollMs: 300, description: `ShortTtlMedia default expiry & eviction (${engine})` }
			);
			await delay(2500);
		});

		after(async () => {
			sseLong?.close();
			ssePlain?.close();
			wsLong?.close();
			wsPlain?.close();
			if (nodeCtxB) await teardownHarper(nodeCtxB).catch(() => {});
			if (nodeCtxA) await teardownHarper(nodeCtxA).catch(() => {});
			if (faultDir) await rm(faultDir, { recursive: true, force: true }).catch(() => {});
		});

		test('T1: control: the copy heals blob save faults, skips a blob missing at the source, and reports it', async () => {
			if (engine === 'lmdb') {
				ok(existsSync(join(nodeA.dataRootDir, 'database', 'data.mdb')), 'LMDB Node A must have database/data.mdb');
				ok(existsSync(join(nodeB.dataRootDir, 'database', 'data.mdb')), 'LMDB Node B must have database/data.mdb');
			} else {
				ok(existsSync(join(nodeA.dataRootDir, 'database', 'data')), 'RocksDB Node A must have database/data/');
				ok(existsSync(join(nodeB.dataRootDir, 'database', 'data')), 'RocksDB Node B must have database/data/');
			}

			const faultFiles = (await readdir(faultDir)).filter((f) => f.startsWith('failed-'));
			ok(faultFiles.length >= 1, `Expected >=1 injected blob fault file, got ${faultFiles.length}`);

			const logB = await readLog(nodeB);
			ok(
				/unrecoverable at source|advancing the resume cursor past it/i.test(logB),
				'Node B log must record advancing past source-missing ENOENT blob'
			);

			const cs = await sendOperation(nodeB, { operation: 'cluster_status' });
			const conn = cs.connections.find((c) => c.name === nodeA.hostname);
			ok(conn, `cluster_status must include Node A connection: ${JSON.stringify(cs)}`);
			const dataSock = conn.database_sockets.find((s) => s.database === 'data');
			ok(dataSock, 'cluster_status must include data database socket');
			strictEqual(dataSock.connected, true, 'data socket must be connected after convergence');
			ok(
				typeof dataSock.blobReplicationFailures === 'number' && dataSock.blobReplicationFailures >= 1,
				`Expected blobReplicationFailures >= 1, got ${JSON.stringify(dataSock.blobReplicationFailures)}`
			);
			ok(
				typeof dataSock.lastBlobFailure === 'string' && dataSock.lastBlobFailure.length > 0,
				`Expected non-empty lastBlobFailure, got ${JSON.stringify(dataSock.lastBlobFailure)}`
			);

			const idxOvr = await fetchWithRetry(`${nodeB.httpURL}/LongTtlMedia/?label=overwritten`);
			strictEqual(idxOvr.status, 200);
			const ovrRows = await idxOvr.json();
			deepStrictEqual(
				ovrRows.map((r) => r.id),
				['long-overwrite'],
				'Indexed search for overwritten label must match'
			);

			const idxPat = await fetchWithRetry(`${nodeB.httpURL}/PlainExpiryAsset/?tag=patched-tag`);
			strictEqual(idxPat.status, 200);
			const patRows = await idxPat.json();
			deepStrictEqual(
				patRows.map((r) => r.id),
				['plain-patch-me'],
				'Indexed search for patched tag must match'
			);

			assertNoUncaughtErrors(await readLog(nodeA), `Node A (${engine})`);
			assertNoUncaughtErrors(logB, `Node B (${engine})`);
		});

		test('T2: plain @table: expiresAt is the same after an add_node copy, and an expired row stays hidden', async () => {
			const pFutureB = await inspectRec(nodeB.httpURL, 'PlainExpiryAsset', 'plain-future', 1);
			strictEqual(pFutureB.present, true);
			strictEqual(
				pFutureB.expiresAt,
				plainFutureExp,
				`plain-future expiresAt must be preserved (${plainFutureExp}), got ${pFutureB.expiresAt}`
			);
			strictEqual(pFutureB.blobSha256, expectedBlobHash(101, 0));

			strictEqual(copiedBeforeExpiry['plain-short']?.present, true, 'plain-short must be copied to Node B');
			strictEqual(
				copiedBeforeExpiry['plain-short'].expiresAt,
				plainShortExp,
				`plain-short expiresAt must be the source's (${plainShortExp}), got ${copiedBeforeExpiry['plain-short'].expiresAt}`
			);
			const rShortB = await fetchWithRetry(`${nodeB.httpURL}/PlainExpiryAsset/plain-short`, { retries: 0 });
			strictEqual(rShortB.status, 404, `Expired plain-short must return 404 on Node B, got ${rShortB.status}`);

			strictEqual(copiedBeforeExpiry['plain-expired']?.present, true, 'plain-expired must be copied to Node B');
			strictEqual(
				copiedBeforeExpiry['plain-expired'].expiresAt,
				plainExpiredExp,
				`plain-expired expiresAt must be the source's (${plainExpiredExp}), got ${copiedBeforeExpiry['plain-expired'].expiresAt}`
			);
			const rExpB = await fetchWithRetry(`${nodeB.httpURL}/PlainExpiryAsset/plain-expired`, { retries: 0 });
			strictEqual(rExpB.status, 404, `Expired plain-expired must return 404 on Node B, got ${rExpB.status}`);
			// Fresh post-copy SSE & WS subscribers on BOTH engines run initial scan and must filter expired rows
			const freshSsePlain = openSseSubscriber(nodeB, '/PlainExpiryAsset/');
			const freshWsPlain = openWsSubscriber(nodeB, '/PlainExpiryAsset/');
			try {
				await freshWsPlain.connected;
				const freshSseConn = await freshSsePlain.connected;
				strictEqual(freshSseConn.statusCode, 200);
				await waitForCondition(
					() => freshSsePlain.model.has('plain-future') && freshWsPlain.model.has('plain-future'),
					{ timeoutMs: 10_000, pollMs: 100, description: `Fresh post-copy PlainExpiryAsset subscribers (${engine})` }
				);
				strictEqual(
					freshSsePlain.model.has('plain-expired'),
					false,
					'Already-expired plain-expired must NOT leak into fresh SSE ClientModel on Node B'
				);
				strictEqual(
					freshWsPlain.model.has('plain-expired'),
					false,
					'Already-expired plain-expired must NOT leak into fresh WebSocket ClientModel on Node B'
				);
			} finally {
				freshSsePlain.close();
				freshWsPlain.close();
			}
			// On RocksDB, pre-copy subscribers receive copy rows via emitCopyReloadMarkers -> reload scan
			if (engine === 'rocksdb') {
				strictEqual(
					ssePlain.model.has('plain-future'),
					true,
					'Control: live pre-copy SSE ClientModel on RocksDB Node B must receive non-expired plain-future'
				);
				strictEqual(
					wsPlain.model.has('plain-future'),
					true,
					'Control: live pre-copy WebSocket ClientModel on RocksDB Node B must receive non-expired plain-future'
				);
				strictEqual(
					ssePlain.model.has('plain-expired'),
					false,
					'Already-expired plain-expired must NOT leak into pre-copy SSE reload ClientModel on RocksDB Node B'
				);
				strictEqual(
					wsPlain.model.has('plain-expired'),
					false,
					'Already-expired plain-expired must NOT leak into pre-copy WebSocket reload ClientModel on RocksDB Node B'
				);
			}

			const pImmB = await inspectRec(nodeB.httpURL, 'PlainExpiryAsset', 'plain-immortal', 1);
			strictEqual(pImmB.present, true);
			strictEqual(pImmB.expiresAt, null, `plain-immortal must have null expiresAt, got ${pImmB.expiresAt}`);
			strictEqual(pImmB.blobSha256, expectedBlobHash(104, 0));
		});

		test('T3: @table(expiration): custom short and long TTLs and an expired row keep their expiresAt after an add_node copy', async () => {
			strictEqual(copiedBeforeExpiry['long-expired']?.present, true, 'long-expired must be copied to Node B');
			strictEqual(
				copiedBeforeExpiry['long-expired'].expiresAt,
				longExpiredExp,
				`long-expired expiresAt must be the source's (${longExpiredExp}), got ${copiedBeforeExpiry['long-expired'].expiresAt}`
			);
			const rLExpB = await fetchWithRetry(`${nodeB.httpURL}/LongTtlMedia/long-expired`, { retries: 0 });
			strictEqual(rLExpB.status, 404, `long-expired must return 404 on Node B, got ${rLExpB.status}`);
			// Fresh post-copy SSE & WS subscribers on BOTH engines run initial scan and must filter expired rows
			const freshSseLong = openSseSubscriber(nodeB, '/LongTtlMedia/');
			const freshWsLong = openWsSubscriber(nodeB, '/LongTtlMedia/');
			try {
				await freshWsLong.connected;
				const freshSseConn = await freshSseLong.connected;
				strictEqual(freshSseConn.statusCode, 200);
				await waitForCondition(
					() => freshSseLong.model.has('long-midcopy-new') && freshWsLong.model.has('long-midcopy-new'),
					{ timeoutMs: 10_000, pollMs: 100, description: `Fresh post-copy LongTtlMedia subscribers (${engine})` }
				);
				strictEqual(
					freshSseLong.model.has('long-expired'),
					false,
					'Already-expired long-expired must NOT leak into fresh SSE ClientModel on Node B'
				);
				strictEqual(
					freshWsLong.model.has('long-expired'),
					false,
					'Already-expired long-expired must NOT leak into fresh WebSocket ClientModel on Node B'
				);
			} finally {
				freshSseLong.close();
				freshWsLong.close();
			}
			// On RocksDB, pre-copy subscribers receive copy rows via emitCopyReloadMarkers -> reload scan
			if (engine === 'rocksdb') {
				strictEqual(
					sseLong.model.has('long-midcopy-new'),
					true,
					'Control: live pre-copy SSE ClientModel on RocksDB Node B must receive non-expired long-midcopy-new'
				);
				strictEqual(
					wsLong.model.has('long-midcopy-new'),
					true,
					'Control: live pre-copy WebSocket ClientModel on RocksDB Node B must receive non-expired long-midcopy-new'
				);
				strictEqual(
					sseLong.model.has('long-expired'),
					false,
					'Already-expired long-expired must NOT leak into pre-copy SSE reload ClientModel on RocksDB Node B'
				);
				strictEqual(
					wsLong.model.has('long-expired'),
					false,
					'Already-expired long-expired must NOT leak into pre-copy WebSocket reload ClientModel on RocksDB Node B'
				);
			}

			strictEqual(copiedBeforeExpiry['long-custom-short']?.present, true, 'long-custom-short must be copied to Node B');
			strictEqual(
				copiedBeforeExpiry['long-custom-short'].expiresAt,
				longCustomShortExp,
				`long-custom-short expiresAt must be the source's (${longCustomShortExp}), got ${copiedBeforeExpiry['long-custom-short'].expiresAt}`
			);
			const rLShortB = await fetchWithRetry(`${nodeB.httpURL}/LongTtlMedia/long-custom-short`, { retries: 0 });
			strictEqual(rLShortB.status, 404, `long-custom-short must expire (404) on Node B, got ${rLShortB.status}`);

			const lExactB = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-custom-exact', 1);
			strictEqual(lExactB.present, true);
			strictEqual(
				lExactB.expiresAt,
				longCustomExactExp,
				`long-custom-exact expiresAt must stay ${longCustomExactExp}, got ${lExactB.expiresAt}`
			);
			strictEqual(lExactB.blobSha256, expectedBlobHash(203, 0));

			const sLongA = await inspectRec(nodeA.httpURL, 'ShortTtlMedia', 'short-custom-long', 1);
			strictEqual(sLongA.present, true, 'Control: short-custom-long must survive on Node A');
			strictEqual(sLongA.expiresAt, shortCustomLongExp);

			const sLongB = await inspectRec(nodeB.httpURL, 'ShortTtlMedia', 'short-custom-long', 1);
			strictEqual(sLongB.present, true, 'short-custom-long on ShortTtlMedia must NOT be prematurely evicted on Node B');
			strictEqual(
				sLongB.expiresAt,
				shortCustomLongExp,
				`short-custom-long expiresAt must stay ${shortCustomLongExp}, got ${sLongB.expiresAt}`
			);
			strictEqual(sLongB.blobSha256, expectedBlobHash(301, 0));
			const rSLongB = await fetchWithRetry(`${nodeB.httpURL}/ShortTtlMedia/short-custom-long`, { retries: 0 });
			strictEqual(rSLongB.status, 200, `short-custom-long REST GET on Node B must be 200, got ${rSLongB.status}`);
		});

		test('T4: expiresAt -1 on @table(expiration) has no expiry on the joiner after an add_node copy', async () => {
			const lImmA = await inspectRec(nodeA.httpURL, 'LongTtlMedia', 'long-immortal-copy', 1);
			strictEqual(lImmA.present, true);
			strictEqual(lImmA.expiresAt, null, 'Control: long-immortal-copy on Node A has null expiresAt');

			const lImmB = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-immortal-copy', 1);
			strictEqual(lImmB.present, true);
			strictEqual(
				lImmB.expiresAt,
				null,
				`long-immortal-copy on Node B must remain immortal (null expiresAt), got ${lImmB.expiresAt}`
			);
			strictEqual(lImmB.blobSha256, expectedBlobHash(204, 0));

			const sImmA = await inspectRec(nodeA.httpURL, 'ShortTtlMedia', 'short-immortal-copy', 1);
			strictEqual(sImmA.present, true, 'Control: short-immortal-copy must survive on Node A');
			strictEqual(sImmA.expiresAt, null);

			const sImmB = await inspectRec(nodeB.httpURL, 'ShortTtlMedia', 'short-immortal-copy', 1);
			strictEqual(sImmB.present, true, 'short-immortal-copy must NOT be evicted on Node B after full copy');
			strictEqual(
				sImmB.expiresAt,
				null,
				`short-immortal-copy on Node B must remain immortal (null expiresAt), got ${sImmB.expiresAt}`
			);
			strictEqual(sImmB.blobSha256, expectedBlobHash(302, 0));
			const rSImmB = await fetchWithRetry(`${nodeB.httpURL}/ShortTtlMedia/short-immortal-copy`, { retries: 0 });
			strictEqual(rSImmB.status, 200, `short-immortal-copy REST GET on Node B must be 200, got ${rSImmB.status}`);
		});

		test('T5: expiresAt -1 on @table(expiration) has no expiry on the peer after live replication', async () => {
			await writeRec(nodeA.httpURL, {
				table: 'ShortTtlMedia',
				id: 'short-immortal-live',
				action: 'put',
				seed: 310,
				variant: 0,
				tag: 'immortal-live',
				expiryMode: 'explicit',
				expiresAt: -1,
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-immortal-live',
				action: 'put',
				seed: 210,
				variant: 0,
				tag: 'immortal-live',
				expiryMode: 'explicit',
				expiresAt: -1,
			});
			await writeRec(nodeA.httpURL, {
				table: 'ShortTtlMedia',
				id: 'short-live-default',
				action: 'put',
				seed: 311,
				variant: 0,
				tag: 'default-live',
				expiryMode: 'default',
			});

			await waitForCondition(
				async (signal) => {
					const a = await inspectRec(nodeB.httpURL, 'ShortTtlMedia', 'short-immortal-live', 1, signal);
					const b = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-immortal-live', 1, signal);
					const c = await inspectRec(nodeB.httpURL, 'ShortTtlMedia', 'short-live-default', 0, signal);
					return a.present && b.present && c.present;
				},
				{ timeoutMs: 15_000, pollMs: 200, description: `Live replication of immortal & control records (${engine})` }
			);

			await waitForCondition(
				async (signal) => {
					const rA = await fetchWithRetry(`${nodeA.httpURL}/ShortTtlMedia/short-live-default`, { retries: 0, signal });
					const rB = await fetchWithRetry(`${nodeB.httpURL}/ShortTtlMedia/short-live-default`, { retries: 0, signal });
					return rA.status === 404 && rB.status === 404;
				},
				{ timeoutMs: 15_000, pollMs: 250, description: `short-live-default control expiration (${engine})` }
			);
			await delay(2500);

			const sLiveA = await inspectRec(nodeA.httpURL, 'ShortTtlMedia', 'short-immortal-live', 1);
			strictEqual(sLiveA.present, true, 'Control: short-immortal-live must survive on Node A');
			strictEqual(sLiveA.expiresAt, null);

			const sLiveB = await inspectRec(nodeB.httpURL, 'ShortTtlMedia', 'short-immortal-live', 1);
			strictEqual(sLiveB.present, true, 'short-immortal-live must NOT be evicted on Node B after live replication');
			strictEqual(
				sLiveB.expiresAt,
				null,
				`short-immortal-live on Node B must remain immortal (null expiresAt), got ${sLiveB.expiresAt}`
			);
			strictEqual(sLiveB.blobSha256, expectedBlobHash(310, 0));
			const rSLiveB = await fetchWithRetry(`${nodeB.httpURL}/ShortTtlMedia/short-immortal-live`, { retries: 0 });
			strictEqual(rSLiveB.status, 200, `short-immortal-live REST GET on Node B must be 200, got ${rSLiveB.status}`);

			const lLiveB = await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-immortal-live', 1);
			strictEqual(lLiveB.present, true);
			strictEqual(
				lLiveB.expiresAt,
				null,
				`long-immortal-live on Node B must remain immortal (null expiresAt), got ${lLiveB.expiresAt}`
			);
			strictEqual(lLiveB.blobSha256, expectedBlobHash(210, 0));
		});

		test('T6: the joiner keeps expiresAt and blobs through a Last-Event-ID resume and a restart', async () => {
			const postSse = openSseSubscriber(nodeB, '/LongTtlMedia/');
			const conn1 = await postSse.connected;
			strictEqual(conn1.statusCode, 200);
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-resume-anchor',
				action: 'put',
				seed: 220,
				variant: 0,
				tag: 'anchor',
				expiryMode: 'default',
			});
			await waitForCondition(() => postSse.model.has('long-resume-anchor') && postSse.latestEventId !== null, {
				timeoutMs: 15_000,
				pollMs: 200,
				description: `Post-copy SSE anchor (${engine})`,
			});
			const resumeId = postSse.latestEventId;
			postSse.close();

			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-gap-create',
				action: 'put',
				seed: 221,
				variant: 0,
				tag: 'gap-created',
				expiryMode: 'explicit',
				expiresAt: -1,
			});
			await writeRec(nodeA.httpURL, {
				table: 'LongTtlMedia',
				id: 'long-resume-anchor',
				action: 'delete',
			});

			await waitForCondition(
				async (signal) =>
					(await inspectRec(nodeB.httpURL, 'LongTtlMedia', 'long-gap-create', 0, signal)).present &&
					(await fetchWithRetry(`${nodeB.httpURL}/LongTtlMedia/long-resume-anchor`, { retries: 0, signal })).status ===
						404,
				{ timeoutMs: 15_000, pollMs: 200, description: `gap writes on Node B before the resume (${engine})` }
			);
			const resumed = openSseSubscriber(nodeB, '/LongTtlMedia/', { lastEventId: resumeId });
			const conn2 = await resumed.connected;
			strictEqual(conn2.statusCode, 200, `Resumed SSE must return 200, got ${conn2.statusCode}`);
			await waitForCondition(
				() => {
					if (resumed.errors.length > 0) throw new Error(`the resume was refused: ${JSON.stringify(resumed.errors)}`);
					return (
						resumed.events.some((e) => (e.data?.id ?? e.data?.value?.id) === 'long-gap-create') &&
						resumed.events.some(
							(e) => (e.data?.id ?? e.data?.value?.id) === 'long-resume-anchor' && e.data?.type === 'delete'
						)
					);
				},
				{ timeoutMs: 15_000, pollMs: 200, description: `Resumed SSE gap delivery (${engine})` }
			);
			strictEqual(resumed.model.has('long-gap-create'), true);
			strictEqual(resumed.model.has('long-resume-anchor'), false);
			resumed.close();

			sseLong.close();
			ssePlain.close();
			wsLong.close();
			wsPlain.close();
			await stopNodeProcess(nodeB);
			const restartConfigB = { ...sharedConfig(nodeB.hostname), threads: { count: 2 } };
			const restartEnvB = {
				HARPER_NO_FLUSH_ON_EXIT: 'true',
				...(engine === 'lmdb' ? { HARPER_STORAGE_ENGINE: 'lmdb' } : {}),
			};
			await startHarper(nodeCtxB, { config: restartConfigB, env: restartEnvB });
			nodeB = nodeCtxB.harper;
			await waitHealth(nodeB.httpURL);

			const pFutureAfter = await inspectRec(nodeB.httpURL, 'PlainExpiryAsset', 'plain-future', 1);
			strictEqual(pFutureAfter.present, true);
			strictEqual(pFutureAfter.expiresAt, plainFutureExp, 'plain-future expiresAt must survive nodeB restart');
			strictEqual(pFutureAfter.blobSha256, expectedBlobHash(101, 0));

			const sImmAfter = await inspectRec(nodeB.httpURL, 'ShortTtlMedia', 'short-immortal-copy', 1);
			strictEqual(sImmAfter.present, true, 'short-immortal-copy must survive nodeB restart');
			strictEqual(sImmAfter.expiresAt, null);
			strictEqual(sImmAfter.blobSha256, expectedBlobHash(302, 0));

			const sLiveImmAfter = await inspectRec(nodeB.httpURL, 'ShortTtlMedia', 'short-immortal-live', 1);
			strictEqual(sLiveImmAfter.present, true, 'short-immortal-live must survive nodeB restart');
			strictEqual(sLiveImmAfter.expiresAt, null);
			strictEqual(sLiveImmAfter.blobSha256, expectedBlobHash(310, 0));

			const rExpAfter = await fetchWithRetry(`${nodeB.httpURL}/LongTtlMedia/long-expired`, { retries: 0 });
			strictEqual(rExpAfter.status, 404, 'long-expired must remain 404 after nodeB restart');

			assertNoUncaughtErrors(await readLog(nodeB), `Node B post-restart (${engine})`);
		});
	});
}
