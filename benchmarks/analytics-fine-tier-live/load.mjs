// HTTP load for run.mjs: GET /Route<k>/1 round-robin over the routes at a fixed rate, keep-alive. Counts 2xx
// responses per second of receipt and writes them to --out on SIGTERM or when --seconds have passed.
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
	options: {
		port: { type: 'string' },
		routes: { type: 'string' },
		rate: { type: 'string', default: '10000' },
		connections: { type: 'string', default: '64' },
		seconds: { type: 'string', default: '150' },
		out: { type: 'string' },
	},
});
const routes = Number(options.routes);
const rate = Number(options.rate);
const connections = Number(options.connections);
const agent = new http.Agent({ keepAlive: true, maxSockets: connections });
const started = Date.now();
const perSecond = [];
let ok = 0;
let failed = 0;
let firstOk;
let lastOk;
let running = true;
let next = 0;

function get(route) {
	return new Promise((resolve) => {
		const request = http.get(
			{ host: '127.0.0.1', port: Number(options.port), path: `/Route${route}/1`, agent },
			(response) => {
				response.resume();
				response.on('end', () => resolve(response.statusCode));
				response.on('error', () => resolve(0));
			}
		);
		request.on('error', () => resolve(0));
	});
}

async function loop(index) {
	const interval = (1000 * connections) / rate;
	let due = started + (index * interval) / connections;
	while (running) {
		const status = await get(next++ % routes);
		const now = Date.now();
		if (status >= 200 && status < 300) {
			ok++;
			firstOk ??= now;
			lastOk = now;
			const second = Math.floor((now - started) / 1000);
			perSecond[second] = (perSecond[second] ?? 0) + 1;
		} else failed++;
		due += interval;
		const wait = due - Date.now();
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		else if (wait < -1000) due = Date.now();
	}
}

let finished = false;
function finish() {
	if (finished) return;
	finished = true;
	running = false;
	const result = {
		started,
		firstOk,
		lastOk,
		ok,
		failed,
		rate,
		routes,
		perSecond: Array.from(perSecond, (n) => n ?? 0),
	};
	writeFileSync(options.out, JSON.stringify(result));
	process.exit(0);
}
process.on('SIGTERM', finish);
process.on('SIGINT', finish);
setTimeout(finish, Number(options.seconds) * 1000);
for (let i = 0; i < connections; i++) loop(i);
