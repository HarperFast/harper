/**
 * A record written once has no later write to resend its blob, so a transfer cut by a dropped link heals only if the
 * resumed stream repairs the file in place. Several cut transfers sit above the receiver's resume cursor, with
 * committed records between and after them, so repair must outlast the first record past that cursor.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { logMark, readLogSince, sendOperation, stopAndTeardownNodes, waitForCondition } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(import.meta.dirname, '../../../dist/pro/bin/harper.js');

const RECORDS = 24;
const CUT = [3, 7, 8, 14, 19];
// three chunks on the wire, or one, on either side of the size above which a peer reports a blob for reuse
const blobBytes = (id) => (id % 2 ? 200 : 600) * 1024;
const ids = Array.from({ length: RECORDS }, (_, id) => id);
const nodes = [];
const roots = [];
let origin;
let peer;
let controlDir;

before(async () => {
	controlDir = await mkdtemp(join(tmpdir(), 'link-cut-control-'));
	roots.push(controlDir);
	for (const name of ['link-cut-origin', 'link-cut-peer']) {
		const hostname = await getNextAvailableLoopbackAddress();
		const dataRootDir = await mkdtemp(join(tmpdir(), name + '-'));
		roots.push(dataRootDir);
		const component = join(dataRootDir, 'components', 'link-cut');
		await mkdir(component, { recursive: true });
		await writeFile(
			join(component, 'config.yaml'),
			'rest: true\ngraphqlSchema:\n  files: schema.graphql\njsResource:\n  files: resources.js\n'
		);
		await writeFile(
			join(component, 'schema.graphql'),
			`
			type LinkCutRecord @table {
				id: Int @primaryKey
				payload: Blob
			}`
		);
		await writeFile(
			join(component, 'resources.js'),
			`
			import { createHash } from 'node:crypto';
			export class LinkCut extends Resource {
				async post({ id, cut }) {
					const body = Buffer.alloc((${blobBytes})(id), 'record ' + id + ' ');
					if (cut) body.write('lost in transit');
					await tables.LinkCutRecord.put({ id, payload: createBlob(body, { type: 'application/octet-stream' }) });
					return id;
				}
				async get() {
					const row = await tables.LinkCutRecord.get(Number(this.getId()));
					if (!row) return { missing: true };
					try {
						return { hash: createHash('sha256').update(await row.payload.bytes()).digest('hex') };
					} catch (error) {
						return { status: error.statusCode, message: error.message };
					}
				}
			}`
		);
		const cutsLink = name === 'link-cut-origin';
		const ctx = { name, harper: { hostname, dataRootDir } };
		await startHarper(ctx, {
			config: {
				analytics: { aggregatePeriod: -1 },
				logging: { colors: false, console: true, file: true, level: 'debug', stdStreams: false },
				replication: { securePort: hostname + ':9933' },
				...(cutsLink && { threads: { preload: [join(import.meta.dirname, 'replicationLinkCutInjector.mjs')] } }),
			},
			env: cutsLink ? { HARPER_TEST_LINK_CUT_DIR: controlDir } : {},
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
		for (const root of roots) await rm(root, { recursive: true, force: true });
	}
});

async function call(node, id, data, signal = AbortSignal.timeout(10_000)) {
	const response = await fetch(`${node.httpURL}/LinkCut/${id}`, {
		method: data ? 'POST' : 'GET',
		headers: {
			'Authorization': 'Basic ' + Buffer.from(node.admin.username + ':' + node.admin.password).toString('base64'),
			'Content-Type': 'application/json',
		},
		body: data && JSON.stringify(data),
		signal,
	});
	if (!response.ok) throw new Error(`LinkCut/${id} failed (${response.status}): ${await response.text()}`);
	return response.json();
}

const write = (id) => call(origin, id, { id, cut: CUT.includes(id) });

const pollPeer = (id, signal) =>
	call(peer, id, undefined, signal).catch((error) => {
		if (signal.aborted) throw error;
		return { error: error.message };
	});

async function waitForSameBlobs(recordIds, timeoutMs, description) {
	const expected = new Map();
	for (const id of recordIds) {
		const { hash } = await call(origin, id);
		assert.ok(hash, `record ${id} is unreadable on the origin`);
		expected.set(id, hash);
	}
	let different;
	await waitForCondition(
		async (signal) => {
			different = [];
			for (const id of recordIds) {
				const read = await pollPeer(id, signal);
				if (read.hash !== expected.get(id)) different.push({ id, ...read });
			}
			return different.length === 0;
		},
		{ timeoutMs, description: () => `${description}; still different: ${JSON.stringify(different)}` }
	);
}

test('a dropped link leaves no unreadable blob on a record written once', { timeout: 180_000 }, async () => {
	const FIRST = RECORDS;
	const AFTER_RECONNECT = RECORDS + 1;
	await write(FIRST);
	await waitForSameBlobs([FIRST], 30_000, 'the link to replicate a first record');

	await writeFile(join(controlDir, 'holding'), '');
	for (const id of ids) await write(id);
	await waitForSameBlobs(
		ids.filter((id) => !CUT.includes(id)),
		30_000,
		'the records around the cut transfers to commit on the peer'
	);
	const stored = await sendOperation(peer, {
		operation: 'search_by_id',
		table: 'LinkCutRecord',
		ids: CUT,
		get_attributes: ['id'],
	});
	assert.equal(stored.length, CUT.length, 'the peer has not committed every record whose blob is in transit');
	await waitForCondition(
		async () => (await readdir(controlDir)).filter((name) => name.startsWith('lost-')).length === CUT.length,
		{ timeoutMs: 10_000, pollMs: 50, description: 'the origin to have every chosen transfer in flight' }
	);

	const beforeCut = await logMark(peer);
	await writeFile(join(controlDir, 'down'), '');
	const cutReads = new Map();
	await waitForCondition(
		async (signal) => {
			for (const id of CUT) cutReads.set(id, await pollPeer(id, signal));
			return [...cutReads.values()].every(({ status }) => status === 503);
		},
		{
			timeoutMs: 30_000,
			description: () => `the cut transfers to read as pending: ${JSON.stringify([...cutReads])}`,
		}
	);

	await rm(join(controlDir, 'holding'));
	await rm(join(controlDir, 'down'));
	await write(AFTER_RECONNECT);
	await waitForSameBlobs([AFTER_RECONNECT], 60_000, 'the link to replicate again');
	await waitForSameBlobs(ids, 30_000, 'every blob to match the origin after the reconnect');

	const resumeLog = await readLogSince(peer, beforeCut);
	assert.match(resumeLog, /armed leading-duplicate fast-skip \S+ \d+ data /, 'the peer did not resume from its cursor');
	assert.doesNotMatch(
		resumeLog,
		/Requesting full copy of database data |Route coverage widened to full for \S+ on database data /,
		'a full copy delivered the blobs instead'
	);
});
