/**
 * The WAF's input normalization on a live server: path and query decode to the same depth (harper#4870), a
 * rule written with an IPv4-mapped IPv6 address blocks the IPv4 client it names (harper#4869), a decoded CR/LF in
 * the path cannot add a log line (harper#4879), and a rule the engine would compile out is refused rather than
 * stored (harper#4867). Each rule answers a status nothing else in Harper sends, so a probe's status names the
 * rule that decided it.
 */
import { suite, test, before, after } from 'node:test';
import { deepEqual, equal, ok } from 'node:assert';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { logMark, postOperation, readLogSince, sendOperation, waitForCondition } from '../cluster/clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname ?? new URL('.', import.meta.url).pathname,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const PATH_STATUS = 451;
const QUERY_STATUS = 452;
const IP_STATUS = 453;
const LOG_STATUS = 454;

function blockRule(id, blockStatus, match) {
	return { id, enabled: true, priority: 1, phase: 'request', action: 'block', blockStatus, match };
}

function probeStatus(node, path, { localAddress, signal } = {}) {
	return new Promise((resolve, reject) => {
		const probe = httpRequest(new URL(path, node.httpURL), { agent: false, localAddress, signal }, (response) => {
			response.resume();
			response.on('end', () => resolve(response.statusCode));
			response.on('error', reject);
		});
		probe.on('error', reject);
		probe.end();
	});
}

suite('WAF input normalization', { timeout: 180000 }, (ctx) => {
	before(async () => {
		ctx.clientAddress = await getNextAvailableLoopbackAddress();
		const hostname = await getNextAvailableLoopbackAddress();
		const nodeContext = { name: ctx.name, harper: { hostname } };
		await startHarper(nodeContext, {
			config: {
				analytics: { aggregatePeriod: -1 },
				logging: { colors: false, stdStreams: false, level: 'info' },
				threads: { count: 1 },
			},
			env: { HARPER_NO_FLUSH_ON_EXIT: true },
		});
		ctx.node = nodeContext.harper;
		const { node, clientAddress } = ctx;
		await sendOperation(node, {
			operation: 'add_waf_rule',
			rule: blockRule('path-quote', PATH_STATUS, { path: { prefix: "/waf-path'" } }),
		});
		await sendOperation(node, {
			operation: 'add_waf_rule',
			rule: blockRule('query-quote', QUERY_STATUS, {
				path: { prefix: '/waf-query' },
				query: [{ name: 'q', op: 'contains', value: "'" }],
			}),
		});
		await sendOperation(node, {
			operation: 'add_waf_rule',
			rule: blockRule('mapped-client', IP_STATUS, { ip: `::ffff:${clientAddress}`, path: { prefix: '/waf-ip' } }),
		});
		await sendOperation(node, {
			operation: 'add_waf_rule',
			rule: blockRule('log-probe', LOG_STATUS, { path: { prefix: '/waf-log' } }),
		});
		await waitForCondition(async (signal) => (await probeStatus(node, '/waf-log', { signal })) === LOG_STATUS, {
			timeoutMs: 30000,
			description: 'the WAF to compile the rules',
		});
	});

	after(async () => {
		if (ctx.node) await teardownHarper({ harper: ctx.node });
	});

	test('a double-encoded payload blocks the same in the path and in the query', async () => {
		const { node } = ctx;
		equal(await probeStatus(node, '/waf-path%2527'), PATH_STATUS);
		equal(await probeStatus(node, '/waf-query?q=%2527'), QUERY_STATUS);
		equal(await probeStatus(node, '/waf-query?q=%27%ZZ'), QUERY_STATUS);
		ok((await probeStatus(node, '/waf-query?q=plain')) !== QUERY_STATUS);
	});

	test('a rule anchored at an IPv4-mapped address blocks the IPv4 client', async () => {
		const { node, clientAddress } = ctx;
		equal(await probeStatus(node, '/waf-ip', { localAddress: clientAddress }), IP_STATUS);
		ok((await probeStatus(node, '/waf-ip')) !== IP_STATUS, 'another client address must pass');
	});

	test('a CR/LF in the path is escaped and writes exactly one log line', async () => {
		const { node } = ctx;
		const marker = `forged-${process.pid}-${Date.now()}`;
		const mark = await logMark(node);
		equal(await probeStatus(node, `/waf-log%0d%0a[notify]%20${marker}`), LOG_STATUS);
		let lines;
		await waitForCondition(
			async () => {
				lines = (await readLogSince(node, mark)).split('\n').filter((line) => line.includes(marker));
				return lines.length > 0;
			},
			{ timeoutMs: 15000, description: () => `the WAF block line for ${marker}` }
		);
		equal(lines.length, 1, lines.join('\n'));
		ok(lines[0].includes(`WAF blocked GET "/waf-log\\r\\n[notify] ${marker}"`), lines[0]);
		ok(!lines[0].includes('\r'), 'no raw CR may reach the log');
	});

	test('add_waf_rule refuses a rule the engine would not enforce, and list_waf_rules agrees', async () => {
		const { node } = ctx;
		const { status, body } = await postOperation(node, {
			operation: 'add_waf_rule',
			rule: { ...blockRule('challenge-rule', 403, { path: { prefix: '/waf-challenge' } }), action: 'challenge' },
		});
		equal(status, 400, JSON.stringify(body));
		ok(/action 'challenge' is not enforced/.test(JSON.stringify(body)), JSON.stringify(body));
		const rules = await sendOperation(node, { operation: 'list_waf_rules' });
		deepEqual(rules.map((rule) => rule.id).sort(), ['log-probe', 'mapped-client', 'path-quote', 'query-quote']);
		ok(
			rules.every((rule) => rule.deferred === undefined),
			'every listed rule is enforced'
		);
	});
});
