import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, match, doesNotMatch } from 'node:assert';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse, value } from 'promtext';
import {
	getNextAvailableLoopbackAddress,
	OPERATIONS_API_PORT,
	startHarper,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';
// @ts-expect-error utils/client.mjs has no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';

const METRICS_PORT = 9929;

function probe(host: string, port: number) {
	return new Promise<string>((resolve) => {
		const socket = connect(port, host);
		socket.once('connect', () => {
			socket.destroy();
			resolve('connected');
		});
		socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
	});
}

suite('metrics listener without credentials', (ctx: ContextWithHarper) => {
	let metricsURL: string;
	let operationsMetricsURL: string;
	let probeURL: string;
	let authorization: string;
	let hostname: string;
	const open = 'application/openmetrics-text; version=1.0.0';
	const plain = 'text/plain; version=0.0.4';
	const poll = { timeout: 60_000, interval: 200 };

	before(async () => {
		hostname = await getNextAvailableLoopbackAddress();
		const dataRootDir = await mkdtemp(
			join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'harper-metrics-listener-')
		);
		await cp(resolve(import.meta.dirname, 'native-metrics'), join(dataRootDir, 'components', 'native-metrics'), {
			recursive: true,
		});
		ctx.harper = { dataRootDir, hostname } as ContextWithHarper['harper'];
		await startHarper(ctx, {
			config: {
				threads: { count: 1 },
				analytics: { aggregatePeriod: 1, history: false, metricsPort: METRICS_PORT, metricsHost: hostname },
			},
			env: {
				AUTHENTICATION_AUTHORIZELOCAL: 'false',
				METRICS_DISPATCH: resolve(import.meta.dirname, '../../dist/server/serverHelpers/serverUtilities.js'),
			},
		});
		const client = createApiClient(ctx.harper);
		metricsURL = `http://${hostname}:${METRICS_PORT}/metrics`;
		operationsMetricsURL = new URL('/metrics', client.operationsURL).href;
		probeURL = new URL('/MetricsProbe/', client.restURL).href;
		authorization = client.headers.Authorization;
		// startup does not wait for this listener to bind
		await waitFor(async () => (await probe(hostname, METRICS_PORT)) === 'connected', poll);
	});
	after(async () => teardownHarper(ctx));

	async function scrape(headers: Record<string, string> = {}, accept = open) {
		const response = await fetch(metricsURL, { headers: { accept, ...headers } });
		const text = await response.text();
		strictEqual(response.status, 200, text.slice(0, 200));
		ok(response.headers.get('content-type')?.startsWith(accept), response.headers.get('content-type') ?? '');
		strictEqual(response.headers.get('cache-control'), 'no-store');
		return text;
	}

	test('serves both formats with no credentials and the same with wrong ones', async () => {
		const anonymous = await scrape();
		match(anonymous, /# EOF\n$/);
		ok(value(parse(anonymous), 'harper_process_start_time_seconds') > 0);
		const wrongCredentials = {
			authorization: 'Basic ' + Buffer.from('nobody:wrong').toString('base64'),
			cookie: 'hdb-session=forged',
		};
		const forged = await scrape(wrongCredentials);
		match(forged, /# EOF\n$/);
		for (const legacy of [await scrape({}, plain), await scrape(wrongCredentials, plain)]) {
			doesNotMatch(legacy, /# EOF/);
			match(legacy, /# TYPE harper_build_info gauge/);
		}
		const compressed = await fetch(metricsURL, { headers: { 'accept': open, 'accept-encoding': 'gzip' } });
		strictEqual(compressed.headers.get('content-encoding'), 'gzip');
		match(await compressed.text(), /# EOF\n$/);
		const head = await fetch(metricsURL, { method: 'HEAD', headers: { accept: plain } });
		strictEqual(head.status, 200);
		ok(head.headers.get('content-type')?.startsWith(plain));
		strictEqual(await head.text(), '');
	});

	test('answers nothing else on that port', async () => {
		const refusals = [
			fetch(`http://${hostname}:${METRICS_PORT}/`, { headers: { authorization } }),
			fetch(`http://${hostname}:${METRICS_PORT}/`, {
				method: 'POST',
				headers: { 'authorization': authorization, 'content-type': 'application/json' },
				body: JSON.stringify({ operation: 'describe_all' }),
			}),
			fetch(`http://${hostname}:${METRICS_PORT}/MetricsProbe/`, { headers: { authorization } }),
			fetch(metricsURL, { method: 'POST', headers: { authorization } }),
		];
		for (const response of await Promise.all(refusals)) {
			ok(response.status === 404 || response.status === 405, `${response.url} answered ${response.status}`);
			strictEqual(await response.text(), '');
		}
	});

	test('leaves the operations route authenticated and reports the same totals', async () => {
		const refused = await fetch(operationsMetricsURL, { headers: { accept: open } });
		strictEqual(refused.status, 401, await refused.text());
		const count = (text: string) => value(parse(text), 'harper_probe_event_total', { path: 'p' }) ?? 0;
		await scrape();
		const posted = await fetch(probeURL, { method: 'POST', headers: { authorization } });
		strictEqual(posted.status, 200, await posted.text());
		await waitFor(async () => count(await scrape()) === 1, poll);
		const authenticated = await fetch(operationsMetricsURL, { headers: { authorization, accept: open } });
		strictEqual(authenticated.status, 200);
		const routed = await authenticated.text();
		strictEqual(count(routed), 1);
		// the component's declaration reaches this listener as it reaches the operations route
		const declared =
			'\n# HELP harper_probe_time_seconds Time the probe resource records.\n# TYPE harper_probe_time_seconds histogram\n# UNIT harper_probe_time_seconds seconds\n';
		for (const text of [await scrape(), routed]) {
			ok(text.includes(declared), text);
			strictEqual(value(parse(text), 'harper_probe_time_seconds_count', { route: 'p' }), 1);
		}
	});

	test('binds only the configured address', async (t) => {
		if (hostname === '127.0.0.1') return t.skip('the instance address is the default loopback address');
		strictEqual(await probe(hostname, METRICS_PORT), 'connected');
		strictEqual(await probe('127.0.0.1', METRICS_PORT), 'ECONNREFUSED');
	});
});

suite('metrics listener on a port Harper already serves', (ctx: ContextWithHarper) => {
	before(async () => {
		const hostname = await getNextAvailableLoopbackAddress();
		const dataRootDir = await mkdtemp(
			join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'harper-metrics-listener-collision-')
		);
		ctx.harper = { dataRootDir, hostname } as ContextWithHarper['harper'];
		await startHarper(ctx, {
			config: { threads: { count: 1 }, analytics: { metricsPort: OPERATIONS_API_PORT, metricsHost: hostname } },
			env: { AUTHENTICATION_AUTHORIZELOCAL: 'false' },
		});
	});
	after(async () => teardownHarper(ctx));

	test('starts, logs the refused bind and leaves the port to the operations API', async () => {
		const log = join(ctx.harper.logDir ?? join(ctx.harper.dataRootDir, 'log'), 'hdb.log');
		await waitFor(async () => (await readFile(log, 'utf8').catch(() => '')).includes('Unable to serve metrics'), {
			timeout: 30_000,
			interval: 200,
		});
		const metricsURL = new URL('/metrics', ctx.harper.operationsAPIURL).href;
		const anonymous = await fetch(metricsURL, { headers: { accept: 'application/openmetrics-text; version=1.0.0' } });
		strictEqual(anonymous.status, 401, await anonymous.text());
		const { headers } = createApiClient(ctx.harper);
		const authorized = await fetch(metricsURL, {
			headers: { authorization: headers.Authorization, accept: 'application/openmetrics-text; version=1.0.0' },
		});
		strictEqual(authorized.status, 200, await authorized.text());
	});
});
