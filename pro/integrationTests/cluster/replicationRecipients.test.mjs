// The peers a confirmed write counts and `remove_node` waits for are the ones the database is sent to (harper#5726).
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import {
	ensureTableExists,
	postOperation,
	sendOperation,
	stopAndTeardownNodes,
	stopNodeProcess,
	waitForCondition,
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

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const TABLE = 'recipients';
const LOCAL_ONLY = 'local_only';
// a write counted on a peer that can never confirm it answers 504 after this long
const CONFIRMATION_TIMEOUT_MS = 15_000;

async function startPair(started, databases, { directions = [], shards = [], fixture } = {}) {
	const hostnames = [await getNextAvailableLoopbackAddress(), await getNextAvailableLoopbackAddress()];
	// together, so neither waits on a peer that is not up; settled, so a failed start leaves no node behind
	const starts = await Promise.allSettled(
		hostnames.map(async (hostname, i) => {
			const context = { name: 'replication recipients', harper: { hostname } };
			started.push(context);
			const replicates = directions[i];
			context.options = {
				env: {
					HARPER_NO_FLUSH_ON_EXIT: true,
					HARPER_TEST_ORIGIN_FLOOR_INTERVAL_MS: '500',
					HARPER_TEST_BOOT_ID: 'recipients-boot-1',
				},
				config: {
					analytics: { aggregatePeriod: -1 },
					logging: { colors: false, stdStreams: false, console: true },
					replication: {
						port: hostname + ':9933',
						securePort: null,
						databases,
						...(shards[i] !== undefined && { shard: shards[i] }),
						confirmation: 1,
						confirmationTimeout: CONFIRMATION_TIMEOUT_MS,
						routes: [{ hostname: hostnames[1 - i], port: 9933, ...(replicates && { replicates }) }],
					},
				},
			};
			if (fixture && i === 0) {
				// setupHarperWithFixture would take an address of its own, which the other node's route does not name
				const parent = process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir();
				context.harper.dataRootDir = await mkdtemp(join(parent, 'harper-integration-test-'));
				await cp(fixture, join(context.harper.dataRootDir, 'components', basename(fixture)), { recursive: true });
			}
			await startHarper(context, context.options);
			return context.harper;
		})
	);
	const failed = starts.find((start) => start.status === 'rejected');
	if (failed) throw failed.reason;
	return starts.map((start) => start.value);
}

const createTable = (node, database, table = TABLE) =>
	ensureTableExists(node, { database, table, primary_key: 'id', attributes: [{ name: 'id', type: 'ID' }] });

/** `replicatedConfirmation` left out takes the configured default, 1. */
const write = (node, id, options, signal) =>
	postOperation(
		node,
		{ operation: 'upsert', database: 'data', table: TABLE, records: [{ id }], ...options },
		{ signal }
	);

const holds = (node, id) =>
	waitForCondition(
		async (signal) => {
			const { body } = await postOperation(
				node,
				{ operation: 'search_by_id', database: 'data', table: TABLE, ids: [id], get_attributes: ['id'] },
				{ signal }
			);
			return Array.isArray(body) && body.some((record) => record?.id === id);
		},
		{ timeoutMs: 60_000, pollMs: 250, description: `${node.hostname} to hold ${id}` }
	);

const knownNodes = async (node, signal) => {
	const rows = await sendOperation(
		node,
		{
			operation: 'search_by_value',
			database: 'system',
			table: 'hdb_nodes',
			search_attribute: 'name',
			search_value: '*',
			get_attributes: ['name'],
		},
		{ signal }
	);
	return rows.map((row) => row.name).sort();
};

const bothRowsOn = (node, nodes) =>
	waitForCondition(async (signal) => (await knownNodes(node, signal)).length === nodes.length, {
		timeoutMs: 60_000,
		pollMs: 250,
		description: `${node.hostname} to hold a row for each node`,
	});

function assertRefused({ status, body }, confirmations, recipients) {
	assert.strictEqual(status, 400, JSON.stringify(body));
	assert.match(
		body.error,
		new RegExp(`Cannot confirm replication to more nodes \\(${confirmations}\\).* to \\(${recipients} node\\(s\\)`)
	);
}

suite('replication recipients: two nodes that replicate fully', { timeout: 240_000 }, () => {
	const started = [];
	let a, b;

	before(async () => {
		[a, b] = await startPair(started, ['data', 'system']);
		await createTable(a, 'data');
		await createTable(a, LOCAL_ONLY);
		await Promise.all([bothRowsOn(a, [a, b]), bothRowsOn(b, [a, b])]);
		await write(a, 'from-a', { replicatedConfirmation: 0 });
		await holds(b, 'from-a');
	});

	after(() => stopAndTeardownNodes(started.map((context) => context.harper)));

	test('a job confirms its writes with the peers a request does', async () => {
		const request = await write(a, 'by-request');
		assert.strictEqual(request.status, 200, JSON.stringify(request.body));
		const { job_id: id } = await sendOperation(a, {
			operation: 'csv_data_load',
			action: 'upsert',
			database: 'data',
			table: TABLE,
			data: 'id\nby-job\n',
		});
		const job = await waitForCondition(
			async (signal) => {
				const [current] = await sendOperation(a, { operation: 'get_job', id }, { signal });
				return /COMPLETE|ERROR/.test(current?.status) && current;
			},
			{ timeoutMs: 60_000, pollMs: 250, description: `job ${id} to finish` }
		);
		assert.strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
		await holds(b, 'by-job');
	});

	test('a database left out of replication.databases has no peer to confirm a write', async () => {
		assertRefused(await write(a, 'default', { database: LOCAL_ONLY }), 1, 0);
		assertRefused(await write(a, 'explicit', { database: LOCAL_ONLY, replicatedConfirmation: 1 }), 1, 0);
		const local = await write(a, 'local', { database: LOCAL_ONLY, replicatedConfirmation: 0 });
		assert.strictEqual(local.status, 200, JSON.stringify(local.body));
		assertRefused(await write(a, 'two-peers', { replicatedConfirmation: 2 }), 2, 1);
	});

	test(
		'a live node that holds a local-only database is drained and removed without force',
		{ skip: isLMDB && 'RocksDB floors' },
		async () => {
			const removal = await postOperation(
				b,
				{ operation: 'remove_node', hostname: a.hostname, timeout: 60_000 },
				{ signal: AbortSignal.timeout(120_000) }
			);
			assert.strictEqual(removal.status, 200, JSON.stringify(removal.body));
			assert.match(removal.body.message, /its writes reached 1 peer before it was removed/);
			// b's route still names the node it removed
			assert.deepStrictEqual(await knownNodes(b), [b.hostname]);
			assertRefused(await write(b, 'after-removal'), 1, 0);
		}
	);
});

suite('replication recipients: a peer that only sends', { timeout: 180_000 }, () => {
	const started = [];
	let receiver, sender;

	before(async () => {
		// the receiver's own route has no direction, so it learns this one from the sender's row
		[receiver, sender] = await startPair(started, ['data', 'system'], {
			directions: [undefined, { sends: true, receives: false }],
		});
		await createTable(receiver, 'data');
		await createTable(sender, 'data');
		await bothRowsOn(receiver, [receiver, sender]);
		await write(sender, 'from-sender', { replicatedConfirmation: 0 });
		await holds(receiver, 'from-sender');
	});

	after(() => stopAndTeardownNodes(started.map((context) => context.harper)));

	test('is not counted by the node that receives from it', async () => {
		assertRefused(await write(receiver, 'receive-only'), 1, 0);
	});

	test(
		'leaves the receiving node with writes no peer has, so it is not removed',
		{ skip: isLMDB && 'RocksDB floors' },
		async () => {
			const removal = await postOperation(receiver, {
				operation: 'remove_node',
				hostname: receiver.hostname,
				timeout: 10_000,
			});
			assert.strictEqual(removal.status, 409, JSON.stringify(removal.body));
			assert.ok(removal.body.error.includes(sender.hostname), removal.body.error);
			const accepted = await write(receiver, 'after-refusal', { replicatedConfirmation: 0 });
			assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
		}
	);
});

suite('replication recipients: a peer known only through a static route', { timeout: 180_000 }, () => {
	const started = [];
	let edge, core;

	before(async () => {
		// without the system database no hdb_nodes row reaches the other node
		[edge, core] = await startPair(started, ['data'], {
			directions: [
				{ sends: true, receives: false },
				{ sends: false, receives: true },
			],
			fixture: join(import.meta.dirname, 'fixture-replicate-false'),
		});
		await createTable(edge, 'data');
		await createTable(core, 'data');
		await write(edge, 'from-edge', { replicatedConfirmation: 0 });
		await holds(core, 'from-edge');
	});

	after(() => stopAndTeardownNodes(started.map((context) => context.harper)));

	test('is counted, and its acknowledgment is received', async () => {
		assert.deepStrictEqual(await knownNodes(edge), [edge.hostname]);
		const confirmed = await write(edge, 'confirmed', { replicatedConfirmation: 1 });
		assert.strictEqual(confirmed.status, 200, JSON.stringify(confirmed.body));
		await holds(core, 'confirmed');
		assertRefused(await write(edge, 'two-peers', { replicatedConfirmation: 2 }), 2, 1);
	});

	test('confirms a write made beside writes to a table that does not replicate', async () => {
		for (let round = 0; round < 5; round++) {
			const [confirmed, ...local] = await Promise.all([
				write(edge, `beside-${round}`, { replicatedConfirmation: 1 }),
				...Array.from({ length: 10 }, (_, i) => write(edge, `${round}-${i}`, { table: 'LocalKeyspace' })),
			]);
			for (const { status, body } of [confirmed, ...local]) assert.strictEqual(status, 200, JSON.stringify(body));
		}
	});

	test('is not counted in the direction its route does not send', async () => {
		assertRefused(await write(core, 'downstream'), 1, 0);
	});

	test(
		'is waited for by a removal, which it cannot satisfy without force',
		{ skip: isLMDB && 'RocksDB floors' },
		async () => {
			const receipt = await waitForCondition(
				async (signal) => {
					const { databases } = await sendOperation(
						core,
						{ operation: 'get_received_origin_floors', origin: edge.hostname, databases: ['data'] },
						{ signal }
					);
					return databases.data.closedFloor && databases.data;
				},
				{ timeoutMs: 60_000, pollMs: 250, description: `${core.hostname} to record a floor` }
			);
			assert.strictEqual(receipt.fullCoverage, false);
			const removal = await postOperation(edge, {
				operation: 'remove_node',
				hostname: edge.hostname,
				timeout: 3_000,
			});
			assert.strictEqual(removal.status, 504, JSON.stringify(removal.body));
			assert.ok(removal.body.error.includes(core.hostname), removal.body.error);
			await sendOperation(edge, { operation: 'remove_node', hostname: edge.hostname, cancel: true });
			assert.match(removal.body.error, /partial history|does not carry every table/);
			const accepted = await write(edge, 'after-cancel');
			assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
		}
	);

	test(
		'does not hold up recovery after a machine restart, since it never sends anything back',
		{ skip: isLMDB && 'RocksDB floors' },
		async () => {
			const context = started.find(({ harper }) => harper.hostname === edge.hostname);
			await stopNodeProcess(edge);
			context.harper = { hostname: edge.hostname, dataRootDir: edge.dataRootDir };
			const { env, config } = context.options;
			await startHarper(context, { env: { ...env, HARPER_TEST_BOOT_ID: 'recipients-boot-2' }, config });
			const fence = await postOperation(context.harper, {
				operation: 'remove_node_fence',
				node: edge.hostname,
			});
			assert.strictEqual(fence.status, 200, JSON.stringify(fence.body));
			assert.deepStrictEqual(fence.body.databases.data.peers, [core.hostname]);
		}
	);
});

suite('replication recipients: a routed peer that leaves out a table', { timeout: 180_000 }, () => {
	const started = [];
	const LEFT_OUT = 'left_out';
	let sender, receiver;

	before(async () => {
		[sender, receiver] = await startPair(started, ['data'], {
			directions: [undefined, { sends: false, receivesFrom: [{ database: 'data', excludeTables: [LEFT_OUT] }] }],
		});
		await createTable(receiver, 'data');
		await createTable(sender, 'data');
		await write(sender, 'from-sender', { replicatedConfirmation: 0 });
		await holds(receiver, 'from-sender');
	});

	after(() => stopAndTeardownNodes(started.map((context) => context.harper)));

	test('stops counting once the sender has the table, though only the receiver leaves it out', async () => {
		const counted = await write(sender, 'before', { replicatedConfirmation: 1 });
		assert.strictEqual(counted.status, 200, JSON.stringify(counted.body));
		await createTable(sender, 'data', LEFT_OUT);
		const confirmed = [];
		const refused = await waitForCondition(
			async (signal) => {
				const response = await write(sender, 'left-out', { table: LEFT_OUT, replicatedConfirmation: 1 }, signal);
				if (response.status === 200) confirmed.push(response.body);
				return response.status === 400 && response;
			},
			{ timeoutMs: 60_000, pollMs: 250, description: 'the sender to stop counting the receiver' }
		);
		assertRefused(refused, 1, 0);
		assert.deepStrictEqual(confirmed, [], 'no write the receiver never gets is confirmed');
	});

	test('counts again once the sender drops the table', async () => {
		await sendOperation(sender, { operation: 'drop_table', database: 'data', table: LEFT_OUT });
		await waitForCondition(async (signal) => (await write(sender, 'after', {}, signal)).status === 200, {
			timeoutMs: 60_000,
			pollMs: 250,
			description: 'the sender to count the receiver again',
		});
		await holds(receiver, 'after');
	});
});

suite("replication recipients: a shard's only node", { timeout: 180_000, skip: isLMDB && 'RocksDB floors' }, () => {
	const started = [];
	let only, other;

	before(async () => {
		[only, other] = await startPair(started, [{ name: 'data', sharded: true }, 'system'], { shards: [1, 2] });
		await createTable(only, 'data');
		await createTable(other, 'data');
		await Promise.all([bothRowsOn(only, [only, other]), bothRowsOn(other, [only, other])]);
	});

	after(() => stopAndTeardownNodes(started.map((context) => context.harper)));

	test('counts no peer, and is not removed while its writes are nowhere else', async () => {
		const local = await write(only, 'only-here', { replicatedConfirmation: 0 });
		assert.strictEqual(local.status, 200, JSON.stringify(local.body));
		assertRefused(await write(only, 'confirmed'), 1, 0);
		const removal = await postOperation(other, {
			operation: 'remove_node',
			hostname: only.hostname,
			timeout: 10_000,
		});
		assert.strictEqual(removal.status, 409, JSON.stringify(removal.body));
		assert.deepStrictEqual(await knownNodes(other), [only.hostname, other.hostname].sort());
	});
});
