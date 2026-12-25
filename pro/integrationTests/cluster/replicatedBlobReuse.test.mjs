import { after, before, test } from 'node:test';
import assert from 'node:assert';
import { access, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import {
	logMark,
	readLog,
	readLogSince,
	sendOperation,
	stopAndTeardownNodes,
	waitForCondition,
} from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(import.meta.dirname, '../../../dist/pro/bin/harper.js');

const size = 1024 * 1024;
const REUSE_LIMIT = 256 * 1024;
const nodes = [];
const roots = [];

async function startPair(engine, peerOptions = {}) {
	const pair = [];
	for (const role of ['origin', 'peer']) {
		const name = `blob-reuse-${engine}-${role}`;
		const hostname = await getNextAvailableLoopbackAddress();
		const dataRootDir = await mkdtemp(join(tmpdir(), name + '-'));
		roots.push(dataRootDir);
		const component = join(dataRootDir, 'components', 'blob-reuse');
		await mkdir(component, { recursive: true });
		await writeFile(
			join(component, 'config.yaml'),
			'rest: true\ngraphqlSchema:\n  files: schema.graphql\njsResource:\n  files: resources.js\n'
		);
		await writeFile(
			join(component, 'schema.graphql'),
			`
			type BlobReuseRecord @table {
				id: String @primaryKey
				step: Int
				payload: Blob
				other: Blob
			}`
		);
		await writeFile(
			join(component, 'resources.js'),
			`
			import { createHash } from 'node:crypto';
			export class BlobReuse extends Resource {
				async post({ step, fill, fillOther, size = ${size}, otherSize = ${size} }) {
					const id = this.getId();
					const row = await tables.BlobReuseRecord.get(id);
					const makeBlob = (value, size) => createBlob(Buffer.alloc(size, value), { type: 'application/octet-stream' });
					const payload = fill === undefined ? row?.payload : makeBlob(fill, size);
					const other = fillOther === undefined ? row?.other : makeBlob(fillOther, otherSize);
					await tables.BlobReuseRecord.put({ id, step, payload, other });
					return step;
				}
				async get() {
					const row = await tables.BlobReuseRecord.get(this.getId());
					if (!row?.payload) return { step: row?.step };
					const hash = async (blob) =>
						createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
					return { step: row.step, hash: await hash(row.payload), otherHash: await hash(row.other) };
				}
			}`
		);
		const ctx = { name, harper: { hostname, dataRootDir } };
		await startHarper(ctx, {
			config: {
				analytics: { aggregatePeriod: -1 },
				logging: { colors: false, console: true, file: true, level: 'debug', stdStreams: false },
				replication: { securePort: hostname + ':9933', threads: 0 },
				storage: { engine },
				...(role === 'peer' && peerOptions.config),
			},
			env: role === 'peer' ? peerOptions.env : {},
		});
		nodes.push(ctx.harper);
		pair.push(ctx.harper);
	}
	const [origin, peer] = pair;
	const { operation_token } = await sendOperation(origin, {
		operation: 'create_authentication_tokens',
		authorization: origin.admin,
	});
	await sendOperation(peer, {
		operation: 'add_node',
		hostname: origin.hostname,
		authorization: 'Bearer ' + operation_token,
		rejectUnauthorized: false,
	});
	return { origin, peer };
}

let origin;
let peer;
before(async () => {
	({ origin, peer } = await startPair('rocksdb'));
});

after(async () => {
	try {
		await stopAndTeardownNodes(nodes);
	} finally {
		for (const dataRootDir of roots) await rm(dataRootDir, { recursive: true, force: true });
	}
});

async function call(node, method, data, id = 'test') {
	const response = await fetch(node.httpURL + '/BlobReuse/' + id, {
		method,
		headers: {
			'Authorization': 'Basic ' + Buffer.from(node.admin.username + ':' + node.admin.password).toString('base64'),
			'Content-Type': 'application/json',
		},
		body: data && JSON.stringify(data),
		signal: AbortSignal.timeout(5000),
	});
	if (!response.ok) throw new Error(`BlobReuse ${method} failed (${response.status}): ${await response.text()}`);
	return response.json();
}

async function blobFiles(node) {
	const root = join(node.dataRootDir, 'blobs', 'data');
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

function waitForBlobStep(node, step, id) {
	return waitForCondition(
		async () => {
			const row = await call(node, 'GET', undefined, id).catch(() => undefined);
			return row?.step === step ? row : false;
		},
		{ timeoutMs: 20_000, description: `blob step ${step} is readable on ${node.hostname}` }
	);
}

const reuseReceipt = (file) => new RegExp(`Peer can reuse live blob ${basename(file)}\\b`);

function waitForReuseReceipt(file, node = origin) {
	return waitForCondition(async () => reuseReceipt(file).test(await readLog(node)), {
		timeoutMs: 20_000,
		description: 'origin has received the peer’s completed blob receipt',
	});
}

async function blobBodyCount(node = origin) {
	return (await readLog(node)).split('Sending final blob chunk').length - 1;
}

test(
	'an unchanged live put reuses the peer file, and a missing candidate requests the offered bytes',
	{ timeout: 90_000 },
	async () => {
		await call(origin, 'POST', { step: 0 });
		await waitForBlobStep(peer, 0);
		await call(origin, 'POST', { step: 1, fill: 65, fillOther: 67 });
		const initial = await waitForBlobStep(peer, 1);
		const peerFiles = await blobFiles(peer);
		assert.equal(peerFiles.length, 2);
		for (const sourceFile of await blobFiles(origin)) await waitForReuseReceipt(sourceFile);

		const beforeUpdate = await blobBodyCount();
		await call(origin, 'POST', { step: 2 });
		assert.deepEqual(await waitForBlobStep(peer, 2), { ...initial, step: 2 });
		assert.deepEqual(await blobFiles(peer), peerFiles);
		assert.equal(await blobBodyCount(), beforeUpdate);

		const countReceipts = async () => (await readLog(origin)).split('Peer can reuse live blob ').length - 1;
		const receiptsBeforeMiss = await countReceipts();
		const [removedFile] = peerFiles;
		await unlink(removedFile);
		await call(origin, 'POST', { step: 3 });
		assert.deepEqual(await waitForBlobStep(peer, 3), { ...initial, step: 3 });
		assert.equal(await blobBodyCount(), beforeUpdate + 1);
		assert.ok(!(await blobFiles(peer)).includes(removedFile));
		await waitForCondition(async () => (await countReceipts()) > receiptsBeforeMiss, {
			timeoutMs: 20_000,
			description: 'origin has received the peer’s replacement blob receipt',
		});

		await call(origin, 'POST', { step: 4, fill: 66 });
		const updated = await waitForBlobStep(peer, 4);
		assert.notEqual(updated.hash, initial.hash);
		assert.equal(updated.otherHash, initial.otherHash);
		assert.equal(await blobBodyCount(), beforeUpdate + 2);
	}
);

test('a blob at the size limit is sent every time, and one a byte larger is reused', { timeout: 90_000 }, async () => {
	const existing = await blobFiles(origin);
	const row = { step: 1, fill: 1, size: REUSE_LIMIT, fillOther: 2, otherSize: REUSE_LIMIT + 1 };
	await call(origin, 'POST', row, 'limit');
	const initial = await waitForBlobStep(peer, 1, 'limit');
	const created = (await blobFiles(origin)).filter((file) => !existing.includes(file));
	assert.equal(created.length, 2);
	const [atLimit, aboveLimit] = created;
	await waitForReuseReceipt(aboveLimit);

	const beforeRepeats = await blobBodyCount();
	for (const step of [2, 3]) {
		await call(origin, 'POST', { step }, 'limit');
		assert.deepEqual(await waitForBlobStep(peer, step, 'limit'), { ...initial, step });
	}
	assert.equal(await blobBodyCount(), beforeRepeats + 2, 'only the blob at the limit is sent again, once per repeat');
	assert.doesNotMatch(await readLog(origin), reuseReceipt(atLimit));
});

test(
	'on LMDB, a reused file that is lost before the record is stored is sent again',
	{ timeout: 120_000 },
	async () => {
		const controlDir = await mkdtemp(join(tmpdir(), 'blob-reuse-control-'));
		roots.push(controlDir);
		const loseFile = join(controlDir, 'lose');
		const { origin, peer } = await startPair('lmdb', {
			config: { threads: { preload: [join(import.meta.dirname, 'offeredBlobLossInjector.mjs')] } },
			env: { HARPER_TEST_LOSE_OFFERED_BLOB: loseFile },
		});
		await call(origin, 'POST', { step: 0 });
		await waitForBlobStep(peer, 0); // the link is live, so the next write is not part of the first copy
		await call(origin, 'POST', { step: 1, fill: 65, fillOther: 67 });
		const initial = await waitForBlobStep(peer, 1);
		for (const sourceFile of await blobFiles(origin)) await waitForReuseReceipt(sourceFile, origin);

		const [lostFile] = await blobFiles(peer);
		await writeFile(loseFile, lostFile);
		const beforeLoss = await logMark(peer);
		await call(origin, 'POST', { step: 2 });
		assert.deepEqual(await waitForBlobStep(peer, 2), { ...initial, step: 2 });
		await assert.rejects(access(loseFile), { code: 'ENOENT' }, 'the peer lost the file it had agreed to reuse');
		assert.ok(!(await blobFiles(peer)).includes(lostFile));
		const log = await readLogSince(peer, beforeLoss);
		assert.match(log, /Replicated transaction failed; reconnecting to replay it.*BlobReclamationBusyError/s);
		assert.doesNotMatch(log, /moving past it/);

		await call(origin, 'POST', { step: 3 });
		assert.deepEqual(await waitForBlobStep(peer, 3), { ...initial, step: 3 });
	}
);
