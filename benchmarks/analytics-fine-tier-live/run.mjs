// harper#5438 measurement, live: Harper from dist/ with 4 workers under HTTP load, for today's period fold and the
// fine-tier prototype (resources/analytics/fineTier.ts). See README.md. Prints `RESULT {json}` lines.
//
//   npm run build && node benchmarks/analytics-fine-tier-live/run.mjs --phase calibrate,load,loss,read
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const { values: options } = parseArgs({
	options: {
		'phase': { type: 'string', default: 'load' },
		// short: the probe's and the operations API's domain sockets must fit in 107 bytes
		'root': { type: 'string', default: join(tmpdir(), 'fl') },
		'harper-cpus': { type: 'string', default: '0-7' },
		'load-cpus': { type: 'string', default: '8-11' },
		'seconds': { type: 'string', default: '150' },
		'rate': { type: 'string', default: '10000' },
		// routes giving about 76 and 764 series per aggregation period (calibrate phase)
		// 12 routes gave 85 series per period and 150 gave 499 (calibrate phase): 49 of the node's own, 3 per route
		'scales': { type: 'string', default: 'idle:0,76:9,764:238' },
		'loss-seconds': { type: 'string', default: '150,185' },
		'seed-seconds': { type: 'string', default: '3600' },
		'designs': { type: 'string' },
		'port-base': { type: 'string', default: '41900' },
	},
});
const phases = new Set(options.phase.split(','));
const portBase = Number(options['port-base']);
const HTTP_PORT = portBase + 26;
const OPS_PORT = portBase + 25;
const AUTH = 'Basic ' + Buffer.from('admin:Abc1234!').toString('base64');
const SECONDS = Number(options.seconds);
const RATE = Number(options.rate);
const SCALES = options.scales.split(',').map((spec) => {
	const [name, routes] = spec.split(':');
	return { name, routes: Number(routes) };
});
const PERIOD_CONFIG = { aggregatePeriod: 60, history: true, replicate: false };
const DESIGNS = {
	'current': { analytics: PERIOD_CONFIG },
	'current-drain': { analytics: PERIOD_CONFIG, fine: { mode: 'off', exitDrain: true } },
	'A-1s': { analytics: PERIOD_CONFIG, fine: { mode: 'base', ms: 1000 } },
	'A-5s': { analytics: PERIOD_CONFIG, fine: { mode: 'base', ms: 5000 } },
	'A-10s': { analytics: PERIOD_CONFIG, fine: { mode: 'base', ms: 10000 } },
	'B-1s': { analytics: PERIOD_CONFIG, fine: { mode: 'side', ms: 1000 } },
	'control-aggregatePeriod-1': {
		analytics: {
			...PERIOD_CONFIG,
			aggregatePeriod: 1,
			historyTiers: [{ retention: '1h' }, { period: 60, retention: '48h' }, { period: 600, retention: '30d' }],
		},
	},
};

// run directories stay short for the same 107 bytes
const SHORT = { 'current': 'c', 'current-drain': 'cd', 'A-1s': 'a1', 'A-5s': 'a5', 'A-10s': 'a10', 'B-1s': 'b1' };
const shortName = (design) => SHORT[design] ?? 'ctl';

function result(name, value) {
	console.log('RESULT ' + JSON.stringify({ name, ...value }));
}

function findSocket(directory, name) {
	for (const entry of readdirSync(directory)) {
		const path = join(directory, entry);
		const stat = statSync(path, { throwIfNoEntry: false });
		if (!stat) continue;
		if (stat.isSocket() && entry === name) return path;
		if (stat.isDirectory() && entry !== 'node_modules' && entry !== 'database') {
			const found = findSocket(path, name);
			if (found) return found;
		}
	}
}

function writeApp(root, routes) {
	const directory = join(root, 'components', 'fine-tier-bench');
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, 'config.yaml'), "jsResource:\n  files: 'resources.js'\nrest: true\n");
	const lines = ["import { isMainThread } from 'node:worker_threads';"];
	for (let i = 0; i < Math.max(routes, 1); i++)
		lines.push(
			`export class Route${i} extends Resource { static loadAsInstance = false; get() { return { route: ${i} }; } }`
		);
	// a worker's own call of get_analytics, which is forwarded to the main thread and streamed back
	lines.push(`export class HistoryRead extends Resource {
	static loadAsInstance = false;
	get() {
		return { isMainThread };
	}
	async post(_target, body) {
		return server.operation({ ...(await body), operation: 'get_analytics' }, { user: this.getContext()?.user }, true);
	}
}`);
	writeFileSync(join(directory, 'resources.js'), lines.join('\n') + '\n');
}

let current;
let interrupted = false;
const loads = new Set();
// a directory this harness created; nothing else under --root is deleted
const MARKER = '.fine-tier-bench';
async function startHarper(root, design, { fresh = true, routes } = {}) {
	if (interrupted) throw new Error('interrupted');
	if (fresh && existsSync(root)) {
		if (!existsSync(join(root, MARKER))) throw new Error(`${root} exists and was not created by this harness`);
		rmSync(root, { recursive: true, force: true });
	}
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, MARKER), '');
	if (routes !== undefined) writeApp(root, routes);
	const probeSocket = join(root, 'probe.sock');
	const args = [
		'-c',
		options['harper-cpus'],
		process.execPath,
		join(REPO_ROOT, 'dist', 'bin', 'harper.js'),
		`--ROOTPATH=${root}`,
		'--HDB_ADMIN_USERNAME=admin',
		'--HDB_ADMIN_PASSWORD=Abc1234!',
		'--THREADS_COUNT=4',
		'--THREADS_DEBUG=false',
		'--AUTHENTICATION_AUTHORIZELOCAL=true',
		`--HTTP_PORT=127.0.0.1:${HTTP_PORT}`,
		`--OPERATIONSAPI_NETWORK_PORT=127.0.0.1:${OPS_PORT}`,
		`--MQTT_NETWORK_PORT=127.0.0.1:${portBase + 83}`,
		`--MQTT_NETWORK_SECUREPORT=127.0.0.1:${portBase + 84}`,
		'--LOGGING_STDSTREAMS=false',
	];
	const inherited = { ...process.env };
	// the node's paths and settings are this run's alone
	for (const name of Object.keys(inherited))
		if (/^(HDB_|HARPER_|ROOTPATH|STORAGE|SCHEMAS_DATA_PATH)/.test(name)) delete inherited[name];
	const env = {
		...inherited,
		HOME: root,
		NODE_OPTIONS: `--require ${join(import.meta.dirname, 'probe.cjs')}`,
		FINE_TIER_PROBE_SOCKET: probeSocket,
		HARPER_SET_CONFIG: JSON.stringify({ analytics: design.analytics, logging: { level: 'warn' } }),
	};
	if (design.fine) env.HARPER_ANALYTICS_FINE_TIER = JSON.stringify(design.fine);
	else delete env.HARPER_ANALYTICS_FINE_TIER;
	const child = spawn('taskset', args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
	// recorded at once, so a failed start or an interrupt still stops this process group
	current = { child, root, probeSocket };
	let output = '';
	const began = Date.now();
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`Harper did not start in 120s:\n${output}`)), 120000);
		const onData = (chunk) => {
			output += chunk;
			if (!output.includes('successfully started')) return;
			clearTimeout(timer);
			child.stdout.off('data', onData);
			child.stderr.off('data', onData);
			child.stdout.resume();
			child.stderr.resume();
			resolve();
		};
		child.stdout.on('data', onData);
		child.stderr.on('data', onData);
		child.on('exit', (code) => {
			clearTimeout(timer);
			reject(new Error(`Harper exited (${code}) before starting:\n${output}`));
		});
	});
	const startMs = Date.now() - began;
	const pid = JSON.parse(await probe(probeSocket, 'read')).pid;
	current = { child, root, probeSocket, pid, operationsSocket: findSocket(root, 'operations-server'), startMs };
	return current;
}

async function stopHarper(signal = 'SIGTERM') {
	const { child } = current;
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once('exit', resolve));
	const began = Date.now();
	try {
		process.kill(-child.pid, signal);
	} catch {}
	const stopped = await Promise.race([exited.then(() => true), delay(30000, false)]);
	if (!stopped) {
		process.kill(-child.pid, 'SIGKILL');
		await exited;
	}
	return Date.now() - began;
}

function probe(socketPath, command) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(socketPath);
		let text = '';
		socket.setTimeout(30000, () => socket.destroy(new Error(`probe ${command} timed out`)));
		socket.on('data', (chunk) => (text += chunk));
		socket.on('end', () => resolve(text));
		socket.on('error', reject);
		socket.end(command);
	});
}

function request({ socketPath, port, path = '/', body, method = 'POST' }) {
	const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
	return new Promise((resolve, reject) => {
		const started = performance.now();
		let firstByte;
		const req = http.request(
			{
				socketPath,
				host: socketPath ? undefined : '127.0.0.1',
				port,
				path,
				method,
				headers: { 'content-type': 'application/json', 'content-length': payload.length, 'authorization': AUTH },
			},
			(response) => {
				const chunks = [];
				response.on('data', (chunk) => {
					firstByte ??= performance.now() - started;
					chunks.push(chunk);
				});
				response.on('end', () => {
					const text = Buffer.concat(chunks).toString();
					resolve({
						status: response.statusCode,
						text,
						bytes: text.length,
						ms: performance.now() - started,
						firstByte,
					});
				});
				response.on('error', reject);
			}
		);
		req.setTimeout(300000, () => req.destroy(new Error(`${path} timed out`)));
		req.on('error', reject);
		req.end(payload);
	});
}

async function operation(body) {
	const response = await request(
		current.operationsSocket ? { socketPath: current.operationsSocket, body } : { port: OPS_PORT, body }
	);
	if (response.status >= 300)
		throw new Error(`${body.operation} failed (${response.status}): ${response.text.slice(0, 400)}`);
	return JSON.parse(response.text);
}

function schedstatNs(pid) {
	return Number(readFileSync(`/proc/${pid}/task/${pid}/schedstat`, 'utf8').split(' ')[0]);
}

function summary(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
	const round = (value) => (value === undefined ? undefined : Math.round(value * 1000) / 1000);
	return {
		n: sorted.length,
		mean: round(sorted.reduce((sum, value) => sum + value, 0) / (sorted.length || 1)),
		median: round(at(0.5)),
		p99: round(at(0.99)),
		max: round(sorted[sorted.length - 1]),
	};
}

function startLoad(routes, seconds, out) {
	const child = spawn(
		'taskset',
		[
			'-c',
			options['load-cpus'],
			process.execPath,
			join(import.meta.dirname, 'load.mjs'),
			'--port',
			String(HTTP_PORT),
			'--routes',
			String(routes),
			'--rate',
			String(RATE),
			'--seconds',
			String(seconds),
			'--out',
			out,
		],
		{ stdio: 'inherit' }
	);
	loads.add(child);
	const done = new Promise((resolve) => child.once('exit', resolve)).finally(() => loads.delete(child));
	return {
		stop: async () => {
			try {
				child.kill('SIGTERM');
			} catch {}
			await done;
			return JSON.parse(readFileSync(out, 'utf8'));
		},
		done: done.then(() => JSON.parse(readFileSync(out, 'utf8'))),
	};
}

function directoryStats(directory) {
	let bytes = 0;
	let files = 0;
	if (!existsSync(directory)) return { bytes, files };
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			const inner = directoryStats(path);
			bytes += inner.bytes;
			files += inner.files;
		} else {
			bytes += statSync(path).size;
			files++;
		}
	}
	return { bytes, files };
}

const historyPath = (root) => join(root, 'database', '`analytics`', 'history');

/** Rows of get_analytics for a metric over [start, end), from the operations socket (main thread). */
async function analyticsRows(metric, start, end, extra = {}) {
	return operation({ operation: 'get_analytics', metric, start_time: start, end_time: end, ...extra });
}

// series per aggregation period, from the store's newest period-tier entry: every series of every metric
async function seriesPerPeriod() {
	const metrics = await operation({ operation: 'list_metrics', metric_types: ['builtin', 'custom'] });
	const now = Date.now();
	let series = 0;
	for (const metric of metrics) {
		const rows = await analyticsRows(metric, now - 150000, now);
		const byTime = new Map();
		for (const row of rows) {
			const id = Array.isArray(row.id) ? row.id[0] : row.id;
			byTime.set(id, (byTime.get(id) ?? 0) + 1);
		}
		series += Math.max(0, ...byTime.values());
	}
	return { metrics: metrics.length, series };
}

async function loadRun(designName, scale) {
	const design = DESIGNS[designName];
	const root = join(options.root, `${shortName(designName)}-${scale.name}`);
	await startHarper(root, design, { routes: scale.routes });
	const { pid } = current;
	await delay(5000);
	const load = scale.routes > 0 ? startLoad(scale.routes, SECONDS + 75, join(root, 'load.json')) : undefined;
	// past the first aggregation cycle, which opens the store, then measure
	await delay(70000);
	await probe(current.probeSocket, 'reset');
	const perSecond = [];
	let last = schedstatNs(pid);
	const measureFrom = Date.now();
	for (let s = 0; s < SECONDS; s++) {
		await delay(1000);
		const now = schedstatNs(pid);
		perSecond.push((now - last) / 1e6);
		last = now;
	}
	const measureTo = Date.now();
	const probed = JSON.parse(await probe(current.probeSocket, 'read'));
	const client = load ? await load.stop() : undefined;
	await delay(1000);
	let stored;
	let jitter;
	try {
		stored = await seriesPerPeriod();
		if (client && (design.fine?.mode === 'base' || design.analytics.aggregatePeriod === 1)) {
			// request counts per stored entry (one per finest period), against the client's per second
			const rows = await analyticsRows('duration', measureFrom, measureTo);
			const bySecond = new Map();
			for (const row of rows) {
				const id = Array.isArray(row.id) ? row.id[0] : row.id;
				bySecond.set(id, (bySecond.get(id) ?? 0) + row.count);
			}
			const counts = [...bySecond.values()];
			const mean = counts.reduce((a, b) => a + b, 0) / (counts.length || 1);
			const sd = Math.sqrt(counts.reduce((a, b) => a + (b - mean) ** 2, 0) / (counts.length || 1));
			const clientCounts = client.perSecond.slice(75, -5);
			const clientMean = clientCounts.reduce((a, b) => a + b, 0) / (clientCounts.length || 1);
			const clientSd = Math.sqrt(
				clientCounts.reduce((a, b) => a + (b - clientMean) ** 2, 0) / (clientCounts.length || 1)
			);
			jitter = {
				entries: counts.length,
				storedPerSecond: summary(counts),
				storedCv: Math.round((sd / mean) * 1000) / 1000,
				clientPerSecond: summary(clientCounts),
				clientCv: Math.round((clientSd / clientMean) * 1000) / 1000,
			};
		}
	} catch (error) {
		stored = { error: error.message };
	}
	const stopMs = await stopHarper();
	const disk = directoryStats(historyPath(root));
	result('load', {
		design: designName,
		scale: scale.name,
		routes: scale.routes,
		seconds: perSecond.length,
		startMs: current.startMs,
		stopMs,
		mainCpuMsPerSecond: summary(perSecond),
		eluActiveMsPerSecond: summary(probed.activePerSecond),
		eventLoopDelayMs: probed.delayMs,
		gc: { count: probed.gcCount, totalMs: Math.round(probed.gcTotalMs), maxMs: Math.round(probed.gcMaxMs * 100) / 100 },
		client: client && { ok: client.ok, failed: client.failed, ratePerSecond: summary(client.perSecond.slice(75, -5)) },
		stored,
		jitter,
		store: { megabytes: Math.round((disk.bytes / 1048576) * 100) / 100, files: disk.files },
	});
}

async function storedCount(from, to) {
	const rows = await analyticsRows('duration', from, to);
	let count = 0;
	let rowsSeen = 0;
	let newest = 0;
	for (const row of rows) {
		if (!row.path?.startsWith?.('Route')) continue;
		count += row.count * (row.bucketRows ?? 1);
		rowsSeen++;
		const id = Array.isArray(row.id) ? row.id[0] : row.id;
		if (id > newest) newest = id;
	}
	return { count, rows: rowsSeen, newest };
}

async function lossRun(designName, signal, loadSeconds) {
	const design = DESIGNS[designName];
	const scale = SCALES.find((s) => s.name === '76') ?? SCALES[1];
	const root = join(options.root, `l-${shortName(designName)}-${signal === 'SIGKILL' ? 'k' : 't'}${loadSeconds}`);
	await startHarper(root, design, { routes: scale.routes });
	await delay(3000);
	const load = startLoad(scale.routes, loadSeconds + 60, join(root, 'load.json'));
	await delay(loadSeconds * 1000);
	const stoppedAt = Date.now();
	let stopMs;
	let client;
	if (signal === 'SIGKILL') {
		process.kill(-current.child.pid, 'SIGKILL');
		client = await load.stop();
		stopMs = await stopHarper('SIGKILL');
	} else {
		// the clients stop first, then the server: what was answered is what a clean stop has to keep
		client = await load.stop();
		stopMs = await stopHarper('SIGTERM');
	}
	await startHarper(root, design, { fresh: false });
	await delay(2000);
	const stored = await storedCount(client.started - 10000, stoppedAt + 30000);
	await stopHarper();
	const lost = client.ok - stored.count;
	result('loss', {
		design: designName,
		signal,
		loadSeconds,
		rate: client.ok / ((client.lastOk - client.firstOk) / 1000),
		clientOk: client.ok,
		storedCount: stored.count,
		storedRows: stored.rows,
		lost,
		lostSeconds: Math.round((lost / (client.ok / ((client.lastOk - client.firstOk) / 1000))) * 100) / 100,
		newestStoredBeforeStopMs: stored.newest ? stoppedAt - stored.newest : undefined,
		stopMs,
		restartMs: current.startMs,
	});
}

async function readRun(scale) {
	const routes = 0;
	const root = join(options.root, `r-${scale}`);
	const design = DESIGNS['A-1s'];
	// install, then seed the stopped node's store with an hour of real 1 s entries, rolled up; the install's own entries
	// would be newer than every seeded key, and keys only increase within a tier
	await startHarper(root, design, { routes });
	await stopHarper();
	rmSync(historyPath(root), { recursive: true, force: true });
	const seedOut = execFileSync('npx', ['mocha', join(import.meta.dirname, 'seed.cjs')], {
		cwd: REPO_ROOT,
		env: {
			...process.env,
			FINE_SEED_PATH: historyPath(root),
			FINE_SEED_SCALE: String(scale),
			FINE_SEED_SECONDS: options['seed-seconds'],
		},
		encoding: 'utf8',
	});
	const seeded = JSON.parse(
		seedOut
			.split('\n')
			.find((line) => line.startsWith('SEED '))
			.slice(5)
	);
	await startHarper(root, design, { fresh: false });
	await delay(3000);
	const served = JSON.parse((await request({ port: HTTP_PORT, path: '/HistoryRead', method: 'GET' })).text);
	if (served.isMainThread !== false) throw new Error('/HistoryRead was not served by a worker');
	// windows end at the newest seeded entry; the hour is 59 minutes, so it starts inside the 1 s tier's 1 h retention
	// for the whole minute these reads take, and the read stays on that tier
	const now = seeded.end + 1;
	const seededMs = Number(options['seed-seconds']) * 1000;
	const windows = { '1 h': now - Math.min(3540000, seededMs - 5000), '5 min': now - Math.min(300000, seededMs - 5000) };
	const paths = {
		'operations socket (main)': (body) => request({ socketPath: current.operationsSocket, body }),
		'operations port (main)': (body) => request({ port: OPS_PORT, body }),
		'worker, forwarded to main': (body) => request({ port: HTTP_PORT, path: '/HistoryRead', body }),
	};
	let first = true;
	for (const [windowName, start] of Object.entries(windows))
		for (const [pathName, send] of Object.entries(paths))
			for (let rep = 0; rep < 3; rep++) {
				await probe(current.probeSocket, 'reset');
				const body = { operation: 'get_analytics', metric: 'bench-duration', start_time: start, end_time: now };
				const response = await send(body);
				const probed = JSON.parse(await probe(current.probeSocket, 'read'));
				if (response.status >= 300) throw new Error(`${pathName}: ${response.status} ${response.text.slice(0, 300)}`);
				const rows = JSON.parse(response.text);
				// one row per latency series per second of the window: anything less was answered from a coarser tier
				// the newest seeded entry is a second before the seed's end
				const expected = Math.round(scale * 0.12) * (Math.floor((now - start) / 1000) - 1);
				if (rows.length < expected * 0.997)
					throw new Error(
						`${windowName} via ${pathName}: ${rows.length} rows, expected about ${expected} from the 1 s tier`
					);
				result('read', {
					scale,
					window: windowName,
					path: pathName,
					rep,
					firstReadOfProcess: first,
					ms: Math.round(response.ms * 10) / 10,
					firstByteMs: Math.round(response.firstByte * 10) / 10,
					rows: rows.length,
					megabytes: Math.round((response.bytes / 1048576) * 100) / 100,
					mainMaxDelayMs: probed.delayMs.max,
					mainGcMaxMs: Math.round(probed.gcMaxMs * 100) / 100,
				});
				first = false;
			}
	await stopHarper();
	result('seed', seeded);
}

for (const signal of ['SIGINT', 'SIGTERM'])
	process.on(signal, async () => {
		interrupted = true;
		for (const load of loads) load.kill('SIGKILL');
		if (current) await stopHarper('SIGKILL');
		process.exit(130);
	});

try {
	if (phases.has('calibrate')) {
		for (const scale of SCALES.filter((s) => s.routes > 0)) {
			const root = join(options.root, `cal-${scale.name}`);
			await startHarper(root, DESIGNS.current, { routes: scale.routes });
			const load = startLoad(scale.routes, 140, join(root, 'load.json'));
			await delay(135000);
			await load.stop();
			result('calibrate', { scale: scale.name, routes: scale.routes, ...(await seriesPerPeriod()) });
			await stopHarper();
		}
	}
	if (phases.has('load')) {
		const names = options.designs?.split(',') ?? ['current', 'A-1s', 'B-1s', 'control-aggregatePeriod-1'];
		for (const scale of SCALES)
			for (const name of names) {
				if (scale.routes === 0 && (name === 'B-1s' || name.startsWith('control'))) continue;
				await loadRun(name, scale);
			}
	}
	if (phases.has('loss')) {
		const [first, second] = options['loss-seconds'].split(',').map(Number);
		const runs = [
			['current', 'SIGKILL', first],
			['current', 'SIGKILL', second],
			['A-1s', 'SIGKILL', first],
			['A-1s', 'SIGKILL', second],
			['B-1s', 'SIGKILL', first],
			['current', 'SIGTERM', first],
			['current-drain', 'SIGTERM', first],
			['A-1s', 'SIGTERM', first],
			['A-5s', 'SIGKILL', first],
			['A-5s', 'SIGKILL', second],
		];
		const only = options.designs?.split(',');
		for (const [name, signal, seconds] of runs) if (!only || only.includes(name)) await lossRun(name, signal, seconds);
	}
	if (phases.has('read')) for (const scale of [76, 764]) await readRun(scale);
} catch (error) {
	console.error(error);
	if (current) await stopHarper('SIGKILL');
	process.exitCode = 1;
}
