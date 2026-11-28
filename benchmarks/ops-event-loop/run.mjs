// Longest main-thread event-loop block per operations-API read, called over the operations domain socket
// (which the main thread serves). See README.md.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { parseArgs } from 'node:util';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const { values: options } = parseArgs({
	allowNegative: true,
	options: {
		'root': { type: 'string', default: '/tmp/ops-event-loop-bench' },
		'rows': { type: 'string', default: '200000' },
		'analytics-rows': { type: 'string', default: '200000' },
		'repeat': { type: 'string', default: '3' },
		'harper': { type: 'string', default: join(REPO_ROOT, 'dist', 'bin', 'harper.js') },
		'port-base': { type: 'string', default: '39900' },
		'only': { type: 'string' },
		'pings': { type: 'boolean', default: true },
		'profile': { type: 'string' },
		'config': { type: 'string', default: '{}' },
		'case': { type: 'string', multiple: true },
		'setup': { type: 'string', multiple: true },
		'rest-seconds': { type: 'string' },
		'rest-concurrency': { type: 'string', default: '16' },
	},
});
const root = options.root;
const rowCount = Number(options.rows);
const analyticsRowCount = Number(options['analytics-rows']);
const portBase = Number(options['port-base']);
const probeSocket = join(root, 'probe.sock');
const AUTH = 'Basic ' + Buffer.from('admin:Abc1234!').toString('base64');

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

function startHarper() {
	mkdirSync(join(root, 'components'), { recursive: true });
	cpSync(join(import.meta.dirname, 'app'), join(root, 'components', 'ops-event-loop-seed'), { recursive: true });
	const args = [
		options.harper,
		`--ROOTPATH=${root}`,
		'--HDB_ADMIN_USERNAME=admin',
		'--HDB_ADMIN_PASSWORD=Abc1234!',
		'--THREADS_COUNT=1',
		'--THREADS_DEBUG=false',
		'--AUTHENTICATION_AUTHORIZELOCAL=true',
		`--HTTP_PORT=127.0.0.1:${portBase + 26}`,
		`--OPERATIONSAPI_NETWORK_PORT=127.0.0.1:${portBase + 25}`,
		`--MQTT_NETWORK_PORT=127.0.0.1:${portBase + 83}`,
		`--MQTT_NETWORK_SECUREPORT=127.0.0.1:${portBase + 84}`,
		'--LOGGING_STDSTREAMS=false',
	];
	const child = spawn(process.execPath, args, {
		env: {
			...process.env,
			HOME: root,
			NODE_OPTIONS: `--require ${join(import.meta.dirname, 'probe.cjs')}`,
			OPS_EVENT_LOOP_PROBE_SOCKET: probeSocket,
			HARPER_SET_CONFIG: JSON.stringify({
				analytics: { aggregatePeriod: -1 },
				logging: { level: 'info' },
				...JSON.parse(options.config),
			}),
		},
		stdio: ['ignore', 'pipe', 'pipe'],
		detached: true,
	});
	let output = '';
	return new Promise((resolve, reject) => {
		let timedOut = false;
		const startup = setTimeout(() => {
			timedOut = true;
			const failure = new Error(`Harper did not start in 120s:\n${output}`);
			stopHarper(child).then(
				() => reject(failure),
				(error) => reject(new AggregateError([failure, error], failure.message))
			);
		}, 120_000);
		const onData = (chunk) => {
			output += chunk;
			if (timedOut || !output.includes('successfully started')) return;
			clearTimeout(startup);
			child.stdout.off('data', onData);
			child.stderr.off('data', onData);
			child.stdout.resume();
			child.stderr.resume();
			resolve(child);
		};
		child.stdout.on('data', onData);
		child.stderr.on('data', onData);
		child.on('error', (error) => {
			clearTimeout(startup);
			reject(error);
		});
		child.on('exit', (code) => {
			clearTimeout(startup);
			reject(new Error(`Harper exited (${code}) before starting:\n${output}`));
		});
	});
}

function stopHarper(child) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	const exited = new Promise((resolve) => child.once('exit', resolve));
	const within = (ms) => {
		let timer;
		const timedOut = new Promise((resolve) => (timer = setTimeout(resolve, ms, false)));
		return Promise.race([exited.then(() => true), timedOut]).finally(() => clearTimeout(timer));
	};
	try {
		process.kill(-child.pid, 'SIGTERM');
	} catch {}
	return within(10_000).then(async (stopped) => {
		if (stopped) return;
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {}
		if (!(await within(10_000))) throw new Error(`Harper (pid ${child.pid}) did not exit after SIGKILL`);
	});
}

let operationsSocket;
function operation(body) {
	const payload = Buffer.from(JSON.stringify(body));
	return new Promise((resolve, reject) => {
		const started = performance.now();
		const request = http.request(
			{
				socketPath: operationsSocket,
				path: '/',
				method: 'POST',
				headers: { 'content-type': 'application/json', 'content-length': payload.length, 'authorization': AUTH },
			},
			(response) => {
				const chunks = [];
				response.on('data', (chunk) => chunks.push(chunk));
				response.on('end', () => {
					const text = Buffer.concat(chunks).toString();
					resolve({ status: response.statusCode, text, bytes: text.length, ms: performance.now() - started });
				});
				response.on('error', reject);
			}
		);
		request.on('error', reject);
		request.end(payload);
	});
}

async function ok(body) {
	const result = await operation(body);
	if (result.status >= 300)
		throw new Error(`${body.operation} failed (${result.status}): ${result.text.slice(0, 500)}`);
	return result;
}

function probe(command) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(probeSocket);
		let text = '';
		socket.on('data', (chunk) => (text += chunk));
		socket.on('end', () => (text.startsWith('error') ? reject(new Error(`probe ${command}: ${text}`)) : resolve(text)));
		socket.on('error', reject);
		socket.end(command);
	});
}

// round trips to the probe while an operation runs: what a metrics scrape served by the main thread would see
function startPings() {
	const latencies = [];
	let running = true;
	const loop = async () => {
		while (running) {
			const started = performance.now();
			await probe('ping');
			latencies.push(performance.now() - started);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const done = loop();
	done.catch(() => {}); // reported when the measurement stops the loop
	return async () => {
		running = false;
		await done;
		return latencies.length ? Math.max(...latencies) : 0;
	};
}

async function seed() {
	const describe = await operation({ operation: 'describe_table', database: 'bench', table: 'big' });
	if (describe.status === 200 && JSON.parse(describe.text).record_count >= rowCount) return;
	await operation({ operation: 'create_database', database: 'bench' });
	await ok({
		operation: 'create_table',
		database: 'bench',
		table: 'big',
		primary_key: 'id',
		attributes: [
			{ name: 'id', type: 'Int', is_primary_key: true },
			{ name: 'category', type: 'String', indexed: true },
			{ name: 'score', type: 'Float' },
			{ name: 'label', type: 'String' },
			{ name: 'payload', type: 'String' },
		],
	});
	const BATCH = 5000;
	for (let start = 0; start < rowCount; start += BATCH) {
		const records = [];
		for (let i = start; i < Math.min(start + BATCH, rowCount); i++) {
			records.push({
				id: i,
				category: 'cat' + (i % 100),
				score: ((i * 7919) % 100003) / 100003,
				label: 'label-' + ((i * 104729) % rowCount).toString(36),
				payload: 'p'.repeat(100),
			});
		}
		await ok({ operation: 'insert', database: 'bench', table: 'big', records });
	}
}

function seedRest(records) {
	const payload = Buffer.from(JSON.stringify(records));
	return new Promise((resolve, reject) => {
		const request = http.request(
			{
				host: '127.0.0.1',
				port: portBase + 26,
				path: '/SeedAnalytics/',
				method: 'POST',
				headers: { 'content-type': 'application/json', 'content-length': payload.length, 'authorization': AUTH },
			},
			(response) => {
				let text = '';
				response.on('data', (chunk) => (text += chunk));
				response.on('end', () =>
					response.statusCode < 300 ? resolve(text) : reject(new Error(`seed failed (${response.statusCode}): ${text}`))
				);
			}
		);
		request.on('error', reject);
		request.end(payload);
	});
}

const METRICS = ['duration', 'db-read', 'db-write', 'utilization', 'memory', 'connection', 'success', 'bytes-sent'];
async function seedAnalytics(now) {
	const count = JSON.parse(
		(await ok({ operation: 'describe_table', database: 'system', table: 'hdb_analytics' })).text
	).record_count;
	if (count >= analyticsRowCount) return;
	const BATCH = 5000;
	const step = Math.floor((7 * 24 * 3600 * 1000) / analyticsRowCount);
	for (let start = 0; start < analyticsRowCount; start += BATCH) {
		const records = [];
		for (let i = start; i < Math.min(start + BATCH, analyticsRowCount); i++) {
			const time = now - 7 * 24 * 3600 * 1000 + i * step;
			records.push({
				id: [time, 1],
				metric: METRICS[i % METRICS.length],
				path: '/Resource/' + (i % 17),
				method: 'GET',
				type: 'cache-hit',
				count: i % 1000,
				mean: (i % 97) / 7,
				p50: (i % 89) / 7,
				p90: (i % 83) / 7,
				p99: (i % 79) / 7,
				period: 60000,
			});
		}
		await seedRest(records);
	}
}

function cases(now) {
	return [
		[
			'search_by_value *',
			{
				operation: 'search_by_value',
				database: 'bench',
				table: 'big',
				search_attribute: 'id',
				search_value: '*',
				get_attributes: ['*'],
			},
		],
		[
			'search_by_conditions, no limit',
			{
				operation: 'search_by_conditions',
				database: 'bench',
				table: 'big',
				get_attributes: ['*'],
				conditions: [{ search_attribute: 'category', search_type: 'starts_with', search_value: 'cat' }],
			},
		],
		[
			'search_by_conditions, unindexed',
			{
				operation: 'search_by_conditions',
				database: 'bench',
				table: 'big',
				get_attributes: ['*'],
				conditions: [{ search_attribute: 'score', search_type: 'greater_than', search_value: 0 }],
			},
		],
		['sql SELECT *', { operation: 'sql', sql: 'SELECT * FROM bench.big' }],
		['sql ORDER BY unindexed', { operation: 'sql', sql: 'SELECT * FROM bench.big ORDER BY score' }],
		['get_analytics, no window', { operation: 'get_analytics', metric: 'duration' }],
		[
			'get_analytics, wide window',
			{ operation: 'get_analytics', metric: 'duration', start_time: now - 8 * 24 * 3600 * 1000, end_time: now + 1000 },
		],
		['describe_all', { operation: 'describe_all' }],
		['describe_all, skip_record_count', { operation: 'describe_all', skip_record_count: true }],
	];
}

const REST_ROWS = 10_000;
const REST_GROUPS = 100;
async function seedRestRows() {
	const groups = Array.from({ length: REST_GROUPS }, (_, i) => ({ id: 'g' + i, kind: 'k' }));
	await ok({ operation: 'upsert', database: 'bench', table: 'RestGroup', records: groups });
	const BATCH = 2000;
	for (let start = 0; start < REST_ROWS; start += BATCH) {
		const records = [];
		for (let i = start; i < start + BATCH; i++)
			records.push({
				id: i,
				category: 'c' + (i % 20),
				groupId: 'g' + (i % REST_GROUPS),
				score: ((i * 7919) % REST_ROWS) / REST_ROWS,
				payload: 'p'.repeat(100),
			});
		await ok({ operation: 'upsert', database: 'bench', table: 'RestRows', records });
	}
}

// keep-alive GET loops against the worker's HTTP port: requests per second and latency percentiles
async function driveRest([path, extraHeaders, total], seconds, concurrency) {
	const latencies = [];
	let failed = 0;
	let inexact = 0;
	let bytes = 0;
	const until = Date.now() + seconds * 1000;
	const url = `http://127.0.0.1:${portBase + 26}${path}`;
	const headers = { authorization: AUTH, ...extraHeaders };
	const loop = async () => {
		while (Date.now() < until) {
			const started = performance.now();
			const response = await fetch(url, { headers });
			bytes = (await response.arrayBuffer()).byteLength;
			if (!response.ok) failed++;
			// the count's time cap can end it early with an unknown total, which did less work
			else if (
				total !== undefined &&
				(response.headers.get('preference-applied') !== extraHeaders?.prefer ||
					!response.headers.get('content-range')?.endsWith(`/${total}`))
			)
				inexact++;
			else latencies.push(performance.now() - started);
		}
	};
	const startedAt = Date.now();
	await Promise.all(Array.from({ length: concurrency }, loop));
	const elapsed = (Date.now() - startedAt) / 1000;
	latencies.sort((a, b) => a - b);
	const percentile = (q) =>
		latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))].toFixed(3) : '-';
	return {
		path: extraHeaders ? `${path} ${JSON.stringify(extraHeaders)}` : path,
		reqPerSec: Math.round(latencies.length / elapsed),
		p50: percentile(0.5),
		p99: percentile(0.99),
		bytes,
		failed,
		...(total !== undefined && { inexact }),
	};
}

const REST_ROUTES = [
	['/RestRows/?category=c1&limit(100)'],
	['/RestRows/?category=c1&score=gt=0.5&limit(100)'],
	['/RestRows/?category=c1&limit(100)', { prefer: 'count=exact' }, REST_ROWS / 20],
	['/RestGroup/?kind=k&select(id,rows{id,score})&limit(5)'],
	['/RestRows/?id=ge=0&limit(100)'],
	['/RestRows/5'],
];
async function measureRest() {
	await seedRestRows();
	const seconds = Number(options['rest-seconds']);
	const concurrency = Number(options['rest-concurrency']);
	for (const route of REST_ROUTES) {
		if (options.only && !route[0].includes(options.only)) continue;
		const [path, extraHeaders, total] = route;
		const response = await fetch(`http://127.0.0.1:${portBase + 26}${path}`, {
			headers: { authorization: AUTH, ...extraHeaders },
		});
		await response.arrayBuffer();
		const applied = response.headers.get('preference-applied');
		if (!response.ok) throw new Error(`${path} failed (${response.status})`);
		if (extraHeaders?.prefer && applied !== extraHeaders.prefer)
			throw new Error(`${path}: asked for ${extraHeaders.prefer}, served ${applied}`);
		const range = response.headers.get('content-range');
		if (total !== undefined && !range?.endsWith(`/${total}`)) throw new Error(`${path}: Content-Range ${range}`);
		await driveRest(route, 3, concurrency); // warm
		for (let i = 0; i < Number(options.repeat); i++)
			console.log(`OPS_EVENT_LOOP_REST ${JSON.stringify(await driveRest(route, seconds, concurrency))}`);
	}
}

async function measureOperations() {
	const now = Date.now();
	await seed();
	await seedAnalytics(now);
	const repeat = Number(options.repeat);
	const rows = [];
	for (const json of options.setup ?? []) await ok(JSON.parse(json));
	const selected = options.case ? options.case.map((json) => [json, JSON.parse(json)]) : cases(now);
	for (const [name, body] of selected) {
		if (options.only && !name.includes(options.only)) continue;
		await ok(body);
		if (options.profile) {
			mkdirSync(options.profile, { recursive: true });
			await probe('profile-start');
			await ok(body);
			await probe(`profile-stop ${join(options.profile, name.replace(/[^a-z0-9]+/gi, '-') + '.cpuprofile')}`);
		}
		const runs = [];
		for (let i = 0; i < repeat; i++) {
			await probe('reset');
			const stopPings = options.pings ? startPings() : async () => 0;
			let result;
			try {
				result = await operation(body);
			} catch (error) {
				await stopPings().catch(() => {});
				throw error;
			}
			const maxPing = await stopPings();
			const sample = JSON.parse(await probe('read'));
			if (result.status >= 300) throw new Error(`${name} failed (${result.status}): ${result.text.slice(0, 300)}`);
			runs.push({
				block: sample.maxGapMs,
				nonGc: sample.maxNonGcGapMs,
				gc: sample.maxGcPauseMs,
				ping: maxPing,
				ms: result.ms,
				bytes: result.bytes,
			});
		}
		const worst = (key) => Math.max(...runs.map((run) => run[key]));
		const median = (key) => runs.map((run) => run[key]).sort((a, b) => a - b)[Math.floor(runs.length / 2)];
		rows.push({
			'operation': name,
			'max block ms': worst('block').toFixed(1),
			'max non-GC block ms': worst('nonGc').toFixed(1),
			'max GC pause ms': worst('gc').toFixed(1),
			'max ping ms': worst('ping').toFixed(1),
			'median total ms': median('ms').toFixed(0),
			'response MB': (median('bytes') / 1e6).toFixed(1),
		});
		console.log(`OPS_EVENT_LOOP ${JSON.stringify(rows.at(-1))}`);
	}
	console.table(rows);
}

const child = await startHarper();
try {
	operationsSocket = findSocket(root, 'operations-server');
	if (!operationsSocket || !existsSync(probeSocket))
		throw new Error(`sockets not found (operations: ${operationsSocket})`);
	if (options['rest-seconds']) await measureRest();
	else await measureOperations();
} finally {
	await stopHarper(child);
}
