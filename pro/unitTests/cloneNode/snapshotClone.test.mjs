import assert from 'node:assert';
import { createServer } from 'node:http';
import { encode } from 'cbor-x';
import {
	leaderSnapshotJoins,
	requestLeaderSnapshot,
	routesRestrictReplication,
	snapshotCloneRefusal,
	snapshotJoinIdentity,
	snapshotRestoreRetries,
} from '#src/pro/cloneNode/snapshotClone';

describe('snapshotCloneRefusal', () => {
	const replicated = { Items: { name: 'Items' }, Orders: { name: 'Orders', replicate: true } };
	const database = (changes) => ({ describe: replicated, sharded: false, existsLocally: false, ...changes });

	it('tries the snapshot for a database whose every table replicates', () => {
		assert.strictEqual(snapshotCloneRefusal(database()), undefined);
	});
	for (const [label, changes, pattern] of [
		['already exists here', { existsLocally: true }, /already exists/],
		['is sharded', { sharded: true }, /sharded/],
		['has no tables', { describe: {} }, /no tables/],
		[
			'holds a table that does not replicate',
			{ describe: { ...replicated, Local: { name: 'Local', replicate: false } } },
			/^Local does not replicate$/,
		],
		[
			'holds several tables that do not replicate',
			{ describe: { A: { replicate: false }, B: { replicate: false } } },
			/^A, B do not replicate$/,
		],
	]) {
		it(`copies a database that ${label}`, () => {
			assert.match(snapshotCloneRefusal(database(changes)), pattern);
		});
	}
});

describe('routesRestrictReplication', () => {
	for (const [label, routes, expected] of [
		['no routes', undefined, false],
		['plain routes', [{ hostname: 'a', port: 9933 }, 'wss://b:9933', { host: 'c', replicates: true }], false],
		['a one-way route', [{ hostname: 'a', replicates: { sends: true, receives: false } }], true],
		['a route that excludes tables', [{ hostname: 'a', sendsTo: [{ target: 'b', excludeTables: ['Private'] }] }], true],
		['a route that names what it receives', [{ hostname: 'a', receivesFrom: ['b'] }], true],
		['a nested restricted route', [{ routes: [{ hostname: 'a', replicates: false }] }], true],
		['node rows that replicate everything', [{ name: 'a', replicates: true, subscriptions: null, sendsTo: [] }], false],
		[
			'a node row with a replicates object',
			[{ name: 'a', replicates: { sendsTo: [{ target: 'b', excludeTables: ['Private'] }] } }],
			true,
		],
	]) {
		it(`is ${expected} for ${label}`, () => {
			assert.strictEqual(routesRestrictReplication(routes), expected);
		});
	}
	it('keeps the snapshot from a cluster with one', () => {
		assert.match(
			snapshotCloneRefusal({ describe: { Items: {} }, sharded: false, existsLocally: false, restrictedRoutes: true }),
			/route limits/
		);
	});
});

describe('leaderSnapshotJoins', () => {
	for (const [leader, own, expected] of [
		['5.5.0', '5.5.0', true],
		['5.5.0', '5.5.3', true],
		['5.6.1', '5.5.3', false],
		['6.0.0', '5.5.3', false],
		['5.5.0-beta.2', '5.5.0', true],
		['5.4.9', '5.5.0', false],
		['4.7.39', '5.5.0', false],
		[undefined, '5.5.0', false],
		['not a version', '5.5.0', false],
	]) {
		it(`${expected ? 'tries' : 'skips'} the snapshot of a ${leader} leader on a ${own} clone`, () => {
			assert.strictEqual(leaderSnapshotJoins(leader, own), expected);
		});
	}
});

describe('snapshotJoinIdentity', () => {
	it('names the leader as the source and never lets a sharded database through', () => {
		const identity = snapshotJoinIdentity('leader', 'clone');
		assert.strictEqual(identity.sourceName, 'leader');
		assert.strictEqual(identity.nodeName, 'clone');
		assert.ok(identity.refusedKeys.includes('shardingOwnedCopyPending'));
		assert.ok(identity.nodeLocalKeys.includes('ownOriginRecovery'));
	});
});

describe('requestLeaderSnapshot', () => {
	let server;
	let answer;
	let received;
	before(async () => {
		server = createServer((request, response) => {
			const chunks = [];
			request.on('data', (chunk) => chunks.push(chunk));
			request.on('end', () => {
				received = JSON.parse(Buffer.concat(chunks).toString());
				answer(response);
			});
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	});
	after(() => server && new Promise((resolve) => server.close(resolve)));
	const target = () => ({
		url: `http://127.0.0.1:${server.address().port}`,
		authorization: 'Bearer test',
		rejectUnauthorized: false,
	});

	for (const contentType of ['application/gzip', 'application/x-tar']) {
		it(`returns the ${contentType} archive as it streams`, async () => {
			answer = (response) => {
				response.writeHead(200, { 'Content-Type': contentType });
				response.end('archive-bytes');
			};
			const stream = await requestLeaderSnapshot(target(), 'data');
			const chunks = [];
			for await (const chunk of stream) chunks.push(chunk);
			assert.strictEqual(Buffer.concat(chunks).toString(), 'archive-bytes');
			assert.deepStrictEqual(received, {
				operation: 'get_backup',
				database: 'data',
				snapshot_join: true,
				gzip: false,
			});
		});
	}

	it('rejects with the leader’s reason when it refuses', async () => {
		answer = (response) => {
			response.writeHead(400, { 'Content-Type': 'application/cbor' });
			response.end(encode({ error: 'get_backup needs a RocksDB database' }));
		};
		await assert.rejects(requestLeaderSnapshot(target(), 'data'), (error) => {
			assert.match(error.message, /400.*get_backup needs a RocksDB database/);
			assert.strictEqual(error.statusCode, 400);
			assert.strictEqual(snapshotRestoreRetries(error), false);
			return true;
		});
	});

	it('retries a leader that is briefly overloaded or slow to answer, as for any other transient failure', () => {
		for (const statusCode of [408, 429]) assert.strictEqual(snapshotRestoreRetries({ statusCode }), true);
		for (const statusCode of [400, 401, 404, 409]) assert.strictEqual(snapshotRestoreRetries({ statusCode }), false);
	});

	it('rejects with a status that asks for a later snapshot when the leader is still receiving a base copy', async () => {
		answer = (response) => {
			response.writeHead(503, { 'Content-Type': 'application/cbor' });
			response.end(encode({ error: "Database 'data' is receiving a base copy" }));
		};
		await assert.rejects(requestLeaderSnapshot(target(), 'data'), (error) => {
			assert.strictEqual(error.statusCode, 503);
			assert.strictEqual(snapshotRestoreRetries(error), true);
			return true;
		});
	});

	it('rejects an answer that is not an archive without reading it', async () => {
		let closed;
		const closedEarly = new Promise((resolve) => (closed = resolve));
		answer = (response) => {
			response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
			response.write(Buffer.alloc(1024));
			response.on('close', closed);
		};
		await assert.rejects(requestLeaderSnapshot(target(), 'data'), (error) => {
			assert.match(error.message, /did not answer get_backup with an archive/);
			assert.strictEqual(snapshotRestoreRetries(error), false);
			return true;
		});
		await closedEarly;
	});
});

describe('snapshotRestoreRetries', () => {
	it('tries a later snapshot after a busy source, a server fault or a lost connection', () => {
		for (const error of [
			Object.assign(new Error('busy'), { statusCode: 503 }),
			Object.assign(new Error('fault'), { statusCode: 500 }),
			Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
			new Error('the restore child exited'),
			undefined,
		])
			assert.strictEqual(snapshotRestoreRetries(error), true, String(error));
	});
	it('copies after a refusal that a later snapshot would meet again', () => {
		for (const statusCode of [400, 409, 415])
			assert.strictEqual(snapshotRestoreRetries(Object.assign(new Error('refused'), { statusCode })), false);
	});
});
