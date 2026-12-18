import { after, before, test } from 'node:test';
import assert from 'node:assert';
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { readLog, sendOperation, stopAndTeardownNodes, waitForCondition } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(import.meta.dirname, '../../../dist/pro/bin/harper.js');

const size = 1024 * 1024;
const nodes = [];
const roots = [];
let origin;
let peer;

before(async () => {
	for (const name of ['blob-reuse-origin', 'blob-reuse-peer']) {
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
				async post({ step, fill, fillOther }) {
					const id = 'test';
					const row = await tables.BlobReuseRecord.get(id);
					const makeBlob = (value) => createBlob(Buffer.alloc(${size}, value), { type: 'application/octet-stream' });
					const payload = fill === undefined ? row?.payload : makeBlob(fill);
					const other = fillOther === undefined ? row?.other : makeBlob(fillOther);
					await tables.BlobReuseRecord.put({ id, step, payload, other });
					return step;
				}
				async get() {
					const row = await tables.BlobReuseRecord.get('test');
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
			},
		});
		nodes.push(ctx.harper);
	}
	[origin, peer] = nodes;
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
});

after(async () => {
	try {
		await stopAndTeardownNodes(nodes);
	} finally {
		for (const dataRootDir of roots) await rm(dataRootDir, { recursive: true, force: true });
	}
});

async function call(node, method, data) {
	const response = await fetch(node.httpURL + '/BlobReuse/test', {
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

function waitForBlobStep(node, step) {
	return waitForCondition(
		async () => {
			const row = await call(node, 'GET').catch(() => undefined);
			return row?.step === step ? row : false;
		},
		{ timeoutMs: 20_000, description: `blob step ${step} is readable on ${node.hostname}` }
	);
}

function waitForReuseReceipt(file) {
	return waitForCondition(async () => (await readLog(origin)).includes('Peer can reuse live blob ' + basename(file)), {
		timeoutMs: 20_000,
		description: 'origin has received the peer’s completed blob receipt',
	});
}

async function blobBodyCount() {
	return (await readLog(origin)).split('Sending final blob chunk').length - 1;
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
