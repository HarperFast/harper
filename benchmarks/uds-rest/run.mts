/**
 * REST GET and PUT over Harper's per-worker Unix domain socket mirrors (the path a TLS-terminating proxy
 * forwards to), with each mirror served by uWS or by Node's server (http.domainSocketServer). Keep-alive
 * clients send PROXY v2 headers, as the proxy does, and spread across every worker's socket.
 *
 * Harper and the load generators run on disjoint CPU sets, so Harper's CPU per request is Harper alone.
 * Reports requests/s, Harper CPU µs per request, and p50/p99 latency for each server and operation.
 *
 * Usage (after `npm run build`):
 *   node benchmarks/uds-rest/run.mts --threads=2 --conns=64 --seconds=20 --rounds=3
 */
import { parseArgs } from 'node:util';
import { fork, execFileSync, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import net from 'node:net';
import { createHarperContext, setupHarperWithFixture, teardownHarper } from '@harperfast/integration-testing';

const APP_DIR = join(import.meta.dirname, '..', 'ws-scale', 'app');
const CLK_TCK = 100;
const PAYLOAD = 'x'.repeat(200);

const { values: args } = parseArgs({
	options: {
		threads: { type: 'string', default: '2' },
		conns: { type: 'string', default: '64' },
		clients: { type: 'string', default: '4' },
		seconds: { type: 'string', default: '20' },
		rounds: { type: 'string', default: '3' },
		records: { type: 'string', default: '1000' },
		servers: { type: 'string', default: 'node,uws' },
		ops: { type: 'string', default: 'get,put' },
		// internal: a load generator process
		client: { type: 'boolean', default: false },
	},
});

/** A PROXY v2 header from 203.0.113.<n>:<port>, as a TLS-terminating proxy begins each connection. */
function proxyHeader(n: number): Buffer {
	return Buffer.concat([
		Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x21, 0x11, 0x00, 0x0c]),
		Buffer.from([203, 0, 113, n & 0xff, 10, 0, 0, 1, (40000 + n) >> 8, (40000 + n) & 0xff, 0x01, 0xbb]),
	]);
}

if (args.client) {
	// load generator: { socketPaths, conns, op, records, seconds, auth } in, latencies (µs) and errors out
	process.once('message', async (job: any) => {
		const latencies: number[] = [];
		let errors = 0;
		let stop = false;
		const deadline = Date.now() + job.seconds * 1000;
		const loop = async (i: number) => {
			const socketPath = job.socketPaths[i % job.socketPaths.length];
			const header = proxyHeader(i);
			const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
			(agent as any).createConnection = () => {
				const socket = net.connect(socketPath);
				socket.write(header);
				return socket;
			};
			let n = i * 7919;
			while (!stop) {
				const id = n++ % job.records;
				const started = process.hrtime.bigint();
				const ok = await new Promise<boolean>((resolve) => {
					const body = job.op === 'put' ? JSON.stringify({ id: String(id), p: PAYLOAD, s: n }) : undefined;
					const req = http.request(
						{
							agent,
							method: job.op === 'put' ? 'PUT' : 'GET',
							path: `/Bench/${id}`,
							headers: {
								authorization: job.auth,
								host: 'localhost',
								...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
							},
						},
						(res) => {
							res.resume();
							res.on('end', () => resolve(res.statusCode! < 300));
						}
					);
					req.on('error', () => resolve(false));
					req.end(body);
				});
				if (ok) latencies.push(Number(process.hrtime.bigint() - started) / 1000);
				else errors++;
				if (Date.now() > deadline) stop = true;
			}
			agent.destroy();
		};
		await Promise.all(Array.from({ length: job.conns }, (_, i) => loop(job.start + i)));
		process.send!({ latencies, errors }, () => process.exit(0));
	});
} else {
	await main();
}

function parseCpuList(list: string) {
	return list.split(',').flatMap((range) => {
		const [from, to = from] = range.split('-').map(Number);
		return Array.from({ length: to - from + 1 }, (_, i) => from + i);
	});
}
function cpuTicks(pid: number) {
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
	return Number(fields[11]) + Number(fields[12]);
}
function pin(pid: number, cpus: number[]) {
	execFileSync('taskset', ['-a', '-p', '-c', cpus.join(','), String(pid)], { stdio: 'ignore' });
}
function percentile(sorted: Float64Array, p: number) {
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

async function measure(harperPid: number, socketPaths: string[], op: string, auth: string, clientCpus: number[]) {
	const clientCount = Number(args.clients);
	const conns = Number(args.conns);
	const seconds = Number(args.seconds);
	const children: ChildProcess[] = [];
	const results: Promise<{ latencies: number[]; errors: number }>[] = [];
	for (let c = 0; c < clientCount; c++) {
		const child = fork(import.meta.filename, ['--client'], { stdio: 'inherit' });
		pin(child.pid!, clientCpus);
		children.push(child);
		results.push(new Promise((resolve) => child.once('message', resolve as any)));
	}
	const ticks0 = cpuTicks(harperPid);
	const started = Date.now();
	// every connection gets its own index, which picks its worker's socket and its client address
	let start = 0;
	children.forEach((child, c) => {
		const share = Math.floor(conns / clientCount) + (c < conns % clientCount ? 1 : 0);
		child.send({ socketPaths, conns: share, start, op, records: Number(args.records), seconds, auth });
		start += share;
	});
	const all = await Promise.all(results);
	const elapsed = (Date.now() - started) / 1000;
	const cpuSeconds = (cpuTicks(harperPid) - ticks0) / CLK_TCK;
	const latencies = Float64Array.from(all.flatMap((r) => r.latencies)).sort();
	const errors = all.reduce((sum, r) => sum + r.errors, 0);
	return {
		requestsPerSecond: Math.round(latencies.length / elapsed),
		cpuUsPerRequest: Math.round(((cpuSeconds * 1e6) / latencies.length) * 10) / 10,
		p50Ms: Math.round(percentile(latencies, 0.5) / 10) / 100,
		p99Ms: Math.round(percentile(latencies, 0.99) / 10) / 100,
		errors,
	};
}

async function main() {
	if (process.platform !== 'linux') throw new Error('uds-rest needs Linux: it reads /proc and pins CPUs with taskset');
	const threads = Number(args.threads);
	const allowed = parseCpuList(/Cpus_allowed_list:\s*(\S+)/.exec(readFileSync('/proc/self/status', 'utf8'))![1]);
	const harperCpus = allowed.slice(0, threads);
	const clientCpus = allowed.slice(threads);
	if (clientCpus.length === 0) throw new Error('no CPUs left for the load generators');
	pin(process.pid, clientCpus);
	const rows: any[] = [];
	for (const serverName of args.servers!.split(',')) {
		const ctx: any = createHarperContext(`uds-rest-${serverName}`);
		await setupHarperWithFixture(ctx, APP_DIR, {
			config: {
				threads: { count: threads },
				logging: { level: 'warn' },
				http: { securePort: 9927 },
				tls: { unixDomainSockets: true },
			},
			env: { HTTP_DOMAINSOCKETSERVER: serverName },
			startupTimeoutMs: 120_000,
		});
		try {
			const harperPid = ctx.harper.process.pid;
			pin(harperPid, harperCpus);
			const auth =
				'Basic ' + Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64');
			const socketsDir = join(ctx.harper.dataRootDir, 'sockets');
			let socketPaths: string[] = [];
			for (let waited = 0; socketPaths.length < threads; waited += 250) {
				if (waited > 30_000) throw new Error(`only ${socketPaths.length} of ${threads} mirrors bound`);
				await delay(250);
				socketPaths = (existsSync(socketsDir) ? readdirSync(socketsDir) : [])
					.filter((file) => /^\d+-9927\.sock$/.test(file))
					.map((file) => join(socketsDir, file));
			}
			// which server answers: uWS adds a uWebSockets header
			const servedBy = await new Promise<string>((resolve, reject) =>
				http
					.get({ socketPath: socketPaths[0], path: '/Bench/0', headers: { authorization: auth } }, (res) => {
						res.resume();
						resolve(res.headers['uwebsockets'] ? 'uws' : 'node');
					})
					.on('error', reject)
			);
			if (servedBy !== serverName) throw new Error(`expected ${serverName}, the mirror is served by ${servedBy}`);
			// PUT creates the records GET reads; these runs are also the warmup
			const savedSeconds = args.seconds;
			args.seconds = '5';
			await measure(harperPid, socketPaths, 'put', auth, clientCpus);
			await measure(harperPid, socketPaths, 'get', auth, clientCpus);
			args.seconds = savedSeconds;
			for (let round = 1; round <= Number(args.rounds); round++) {
				for (const op of args.ops!.split(',')) {
					const row = {
						server: serverName,
						op,
						round,
						...(await measure(harperPid, socketPaths, op, auth, clientCpus)),
					};
					console.log(JSON.stringify(row));
					rows.push(row);
				}
			}
		} finally {
			await teardownHarper(ctx);
		}
	}
	console.log('\nserver op  req/s  CPU µs/req  p50 ms  p99 ms  errors (median round)');
	for (const serverName of args.servers!.split(',')) {
		for (const op of args.ops!.split(',')) {
			const runs = rows.filter((row) => row.server === serverName && row.op === op);
			const median = (key: string) => runs.map((row) => row[key]).sort((a, b) => a - b)[Math.floor(runs.length / 2)];
			console.log(
				[
					serverName,
					op,
					median('requestsPerSecond'),
					median('cpuUsPerRequest'),
					median('p50Ms'),
					median('p99Ms'),
					median('errors'),
				].join('  ')
			);
		}
	}
}
