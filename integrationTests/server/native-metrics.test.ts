import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, match, doesNotMatch } from 'node:assert';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { parse, value } from 'promtext';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';
// @ts-expect-error utils/client.mjs has no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';

suite('native analytics scrape with history disabled', (ctx: ContextWithHarper) => {
	let url: string;
	let probe: string;
	let authorization: string;
	const open = 'application/openmetrics-text; version=1.0.0';
	const plain = 'text/plain; version=0.0.4';
	const poll = { timeout: 60_000, interval: 200 };

	before(async () => {
		await setupHarperWithFixture(ctx, resolve(import.meta.dirname, 'native-metrics'), {
			config: { threads: { count: 1 }, analytics: { aggregatePeriod: 1, history: false } },
			env: {
				AUTHENTICATION_AUTHORIZELOCAL: 'false',
				METRICS_DISPATCH: resolve(import.meta.dirname, '../../dist/server/serverHelpers/serverUtilities.js'),
			},
		});
		const client = createApiClient(ctx.harper);
		url = new URL('/metrics', client.operationsURL).href;
		probe = new URL('/MetricsProbe/', client.restURL).href;
		authorization = client.headers.Authorization;
	});
	after(async () => teardownHarper(ctx));

	async function operation(body: object) {
		const response = await createApiClient(ctx.harper).req().send(body);
		strictEqual(response.status, 200, response.text);
		return response.body;
	}

	async function scrape(accept = open) {
		const response = await fetch(url, { headers: { authorization, accept } });
		const text = await response.text();
		strictEqual(response.status, 200, text.slice(0, 200));
		ok(response.headers.get('content-type')?.startsWith(accept), response.headers.get('content-type'));
		return text;
	}

	async function worker(method: string) {
		const response = await fetch(probe, { method, headers: { authorization } });
		const text = await response.text();
		strictEqual(response.status, 200, text.slice(0, 200));
		return JSON.parse(text);
	}

	test('opens no metrics listener while analytics.metricsPort is unset', async () => {
		const code = await new Promise<string>((done) => {
			const socket = connect(9929, ctx.harper.hostname);
			socket.once('connect', () => {
				socket.destroy();
				done('connected');
			});
			socket.once('error', (error: NodeJS.ErrnoException) => done(error.code ?? error.message));
		});
		strictEqual(code, 'ECONNREFUSED');
	});

	test('refuses anonymous callers and enforces the get_analytics role allowlist', async () => {
		for (const accept of [open, plain]) {
			const response = await fetch(url, { headers: { accept } });
			strictEqual(response.status, 401, await response.text());
		}
		const invalid = 'Basic ' + Buffer.from('metrics_missing:invalid').toString('base64');
		const rejected = await fetch(url, { headers: { authorization: invalid, accept: open } });
		strictEqual(rejected.status, 401, await rejected.text());
		const rejectedHead = await fetch(url, { method: 'HEAD', headers: { authorization: invalid, accept: open } });
		strictEqual(rejectedHead.status, 401);
		const role = 'metrics_disallowed';
		await operation({ operation: 'add_role', role, permission: { operations: ['describe_all'] } });
		const password = 'Scrape-probe-123!';
		await operation({ operation: 'add_user', role, username: role, password, active: true });
		const denied = 'Basic ' + Buffer.from(role + ':' + password).toString('base64');
		const response = await fetch(url, { headers: { authorization: denied, accept: open } });
		strictEqual(response.status, 403, await response.text());
	});

	test('negotiates both formats and keeps the scrape variant off the POST body', async () => {
		const unsupported = await fetch(url, { headers: { authorization, accept: 'application/json' } });
		strictEqual(unsupported.status, 406, await unsupported.text());
		const post = await createApiClient(ctx.harper)
			.req()
			.send({ operation: 'get_analytics', metricsFormat: 'openmetrics' });
		strictEqual(post.status, 400, post.text);
		const head = await fetch(url, { method: 'HEAD', headers: { authorization, accept: open } });
		strictEqual(head.status, 200);
		ok(head.headers.get('content-type')?.startsWith(open), head.headers.get('content-type'));
		// HEAD was the first authorized scrape, so it started the totals: a report main receives after it is counted
		await worker('PUT');
		await waitFor(
			async () => (await operation({ operation: 'get_analytics', metric: 'probe-armed' })).length > 0,
			poll
		);
		const first = await scrape();
		match(first, /# EOF\n$/);
		strictEqual(value(parse(first), 'harper_probe_armed_total', { path: 'p' }), 1);
		const compressed = await fetch(url, { headers: { authorization, 'accept': open, 'accept-encoding': 'gzip' } });
		match(await compressed.text(), /# EOF\n$/);
		strictEqual(compressed.headers.get('content-encoding'), 'gzip');
		ok(value(parse(first), 'harper_process_start_time_seconds') > 0);
		const legacy = await scrape(plain);
		doesNotMatch(legacy, /# EOF/);
		match(legacy, /# TYPE harper_build_info gauge/);
	});

	test('worker scrapes share main totals across traffic and a worker replacement', async () => {
		const count = (text: string) => value(parse(text), 'harper_probe_event_total', { path: 'p' }) ?? 0;
		const first = await worker('GET');
		strictEqual(first.isMainThread, false);
		strictEqual(count(first.text), 0);
		const registered = await operation({ operation: 'worker_metrics_probe' });
		strictEqual(registered.threadId, first.threadId);
		await worker('POST');
		await waitFor(async () => count((await worker('GET')).text) === 1, poll);
		strictEqual(count(await scrape(plain)), 1);
		const { job_id } = await operation({ operation: 'restart_service', service: 'http_workers' });
		await waitFor(async () => {
			const [job] = await operation({ operation: 'get_job', id: job_id });
			ok(job?.status !== 'ERROR', JSON.stringify(job));
			return job?.status === 'COMPLETE';
		}, poll);
		const replacement = await worker('GET');
		ok(replacement.threadId !== first.threadId);
		strictEqual(count(replacement.text), 1);
		await worker('POST');
		await waitFor(async () => count((await worker('GET')).text) === 2, poll);
		await waitFor(async () => /\nharper_resource_usage_userCPUTime_seconds_total [0-9]/.test(await scrape()), poll);
		const direct = await scrape();
		strictEqual(count(direct), 2);
		strictEqual(
			value(parse(direct), 'harper_probe_operation_total', { path: 'worker_metrics_probe', type: 'operation' }),
			1
		);
		strictEqual(value(parse(direct), 'harper_probe_time_seconds_count', { route: 'p' }), 2);
		strictEqual(value(parse(direct), 'harper_probe_time_seconds_sum', { route: 'p' }), 0.008);
	});

	test('a component declaration names labels, unit and help in both formats; status codes share one family', async () => {
		await worker('POST');
		const help = '# HELP harper_probe_time_seconds Time the probe resource records.\n';
		await waitFor(async () => (await scrape()).includes(help), poll);
		const open = await scrape();
		const legacy = await scrape(plain);
		for (const text of [open, legacy]) {
			ok(text.includes(help), text);
			ok(value(parse(text), 'harper_probe_time_seconds_count', { route: 'p' }) >= 1);
			ok(value(parse(text), 'harper_response_total', { status: '200' }) >= 1);
			doesNotMatch(text, /harper_response_200|harper_probe_time_(count|sum|bucket)/);
		}
		match(open, /\n# UNIT harper_probe_time_seconds seconds\n/);
		doesNotMatch(legacy, /# UNIT/);
		const declaration = JSON.stringify({
			labels: { path: 'route' },
			unit: 'milliseconds',
			description: 'Time the probe resource records.',
		});
		const described = await operation({ operation: 'describe_metric', metric: 'probe-time' });
		strictEqual(JSON.stringify(described.declaration), declaration);
		// a worker holds no component declarations, so its describe_metric is answered on main
		const fromWorker = await worker('GET');
		strictEqual(fromWorker.isMainThread, false);
		strictEqual(JSON.stringify(fromWorker.declaration), declaration);
		await waitFor(async () => {
			const rows = await operation({ operation: 'get_analytics', metric: 'probe-time' });
			return rows.some((row: { path?: string; route?: string }) => row.path === 'p' && row.route === undefined);
		}, poll);
	});
});
