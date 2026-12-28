import { suite, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import WebSocket from 'ws';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { ensureTableExists, readLog, sendOperation } from './clusterShared.mjs';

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

const DATABASE = 'data';
const TABLE = 'subscription_auth_logging';
const SUBSCRIPTION_CLOSE_REASON = `Unauthorized database subscription to ${DATABASE}`;
const PRINCIPAL_CLOSE_REASON = 'Unauthorized replication principal';
const LOG_TIMEOUT_MS = 30_000;
const ADMISSION_TIMEOUT_MS = 10_000;

function optionsFor(port, routes = []) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: false, console: true, level: 'warn' },
			replication: {
				port,
				securePort: null,
				databases: [DATABASE],
				routes,
			},
		},
		env: { HARPER_NO_FLUSH_ON_EXIT: true },
	};
}

async function waitForLog(node, expected, timeoutMs = LOG_TIMEOUT_MS) {
	const deadline = Date.now() + timeoutMs;
	let log = '';
	while (Date.now() < deadline) {
		log = await readLog(node);
		if (typeof expected === 'string' ? log.includes(expected) : expected.test(log)) return log;
		await delay(250);
	}
	throw new Error(`Timed out waiting for ${JSON.stringify(expected)} in ${node.hostname}'s log:\n${log}`);
}

function observeReplicationAdmission(url, localAddress, username, password) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(url, 'harperdb-replication-v1', {
			headers: { Authorization: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') },
			localAddress,
		});
		const timeout = setTimeout(() => {
			socket.terminate();
			reject(new Error('Timed out waiting for replication admission to close'));
		}, ADMISSION_TIMEOUT_MS);
		socket.once('error', (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		socket.once('close', (code, reason) => {
			clearTimeout(timeout);
			resolve({ code, reason: reason.toString() });
		});
		socket.once('message', () => {
			clearTimeout(timeout);
			socket.terminate();
			reject(new Error('Received a message before replication admission closed'));
		});
	});
}

async function assertConnectionAdmission(node, url, clientHostname) {
	const role = 'replication-principal-role';
	const username = 'replication-principal-user';
	const password = 'replication-principal-password';
	await sendOperation(node, { operation: 'add_role', role, permission: { super_user: false } });
	await sendOperation(node, { operation: 'add_user', username, password, role, active: true });

	const close = await observeReplicationAdmission(url, clientHostname, username, password);
	assert.deepEqual(close, { code: 1008, reason: PRINCIPAL_CLOSE_REASON });
	await waitForLog(node, `Credential ${JSON.stringify(username)} is not authorized for replication`);
}

suite('replication authorization close logging', { timeout: 120_000 }, (ctx) => {
	before(async () => {
		const sourceHostname = await getNextAvailableLoopbackAddress();
		const subscriberHostname = await getNextAvailableLoopbackAddress();
		const clientHostname = await getNextAvailableLoopbackAddress();
		const sourceContext = { name: ctx.name, harper: { hostname: sourceHostname } };
		const subscriberContext = { name: ctx.name, harper: { hostname: subscriberHostname } };

		await Promise.all([
			startHarper(
				sourceContext,
				optionsFor(sourceHostname + ':9933', [
					{ hostname: subscriberHostname, port: 9933, replicates: { sends: false, receives: false } },
				])
			),
			startHarper(
				subscriberContext,
				optionsFor(subscriberHostname + ':9933', [
					{ hostname: sourceHostname, port: 9933, replicates: { sends: false, receives: true } },
				])
			),
		]);
		ctx.source = sourceContext.harper;
		ctx.subscriber = subscriberContext.harper;
		ctx.sourceHostname = sourceHostname;
		ctx.subscriberHostname = subscriberHostname;
		ctx.clientHostname = clientHostname;

		await Promise.all(
			[ctx.source, ctx.subscriber].map((node) =>
				ensureTableExists(node, {
					database: DATABASE,
					table: TABLE,
					primary_key: 'id',
					attributes: [{ name: 'id', type: 'ID' }],
				})
			)
		);
	});

	after(async () => {
		await Promise.all([ctx.source, ctx.subscriber].filter(Boolean).map((node) => teardownHarper({ harper: node })));
	});

	test('logs when a directional config route denies sending', async () => {
		await waitForLog(
			ctx.source,
			`Config route does not authorize sending ${JSON.stringify(DATABASE)} to declared peer ${JSON.stringify(ctx.subscriberHostname)} (authenticated as ${JSON.stringify(ctx.subscriberHostname)}); closing the subscription`
		);
	});

	test('the rejected subscriber reports the rejection as status and names the reason in cluster_status', async () => {
		const subscriberLog = await waitForLog(
			ctx.subscriber,
			new RegExp(
				`Replication to ${ctx.sourceHostname.replaceAll('.', '\\.')} \\(ws://.*, db: "${DATABASE}"\\) rejected \\d+ times? since .*: code 1008 "${SUBSCRIPTION_CLOSE_REASON}"; next attempt in 30s`
			),
			90_000
		);
		assert.ok(subscriberLog.length > 0);

		const status = await sendOperation(ctx.subscriber, { operation: 'get_status' });
		const key = `replication.connection.${ctx.sourceHostname}/${DATABASE}`;
		const entry = status.componentStatus.find((component) => component.name === key);
		assert.ok(entry, `${key} missing from componentStatus: ${JSON.stringify(status.componentStatus)}`);
		assert.equal(entry.status, 'error');

		const cluster = await sendOperation(ctx.subscriber, { operation: 'cluster_status' });
		const socket = cluster.connections
			.find((connection) => connection.name === ctx.sourceHostname)
			?.database_sockets.find((candidate) => candidate.database === DATABASE);
		assert.ok(socket, `no socket for ${DATABASE} to ${ctx.sourceHostname}: ${JSON.stringify(cluster.connections)}`);
		assert.equal(socket.connected, false);
		assert.deepEqual(
			{ code: socket.lastConnectionError?.code, reason: socket.lastConnectionError?.reason },
			{ code: 1008, reason: SUBSCRIPTION_CLOSE_REASON }
		);
	});

	test('requires a replication principal at setup on the dedicated listener', () =>
		assertConnectionAdmission(ctx.source, `ws://${ctx.source.hostname}:9933`, ctx.clientHostname));

	test('requires a replication principal at setup on the operations listener', async () => {
		const context = {
			name: `${ctx.name}-operations-listener`,
			harper: { hostname: await getNextAvailableLoopbackAddress() },
		};
		try {
			const options = optionsFor(null);
			await startHarper(context, { ...options, config: { ...options.config, threads: { count: 0 } } });
			const node = context.harper;
			await assertConnectionAdmission(node, node.operationsAPIURL.replace(/^http/, 'ws'), ctx.clientHostname);
		} finally {
			await teardownHarper(context);
		}
	});
});
