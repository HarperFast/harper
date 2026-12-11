'use strict';
// Preloaded into a benchmark Harper with NODE_OPTIONS=--require. On the main thread only, it ticks every 1 ms and
// records the longest gap between ticks (the longest event-loop block), how much of that gap was garbage
// collection, and answers `reset` / `read` / `profile-start` / `profile-stop <file>` on its own domain socket,
// which the main thread also serves.
const { isMainThread } = require('node:worker_threads');
const socketPath = process.env.OPS_EVENT_LOOP_PROBE_SOCKET;
if (isMainThread && socketPath) {
	const { PerformanceObserver } = require('node:perf_hooks');
	const net = require('node:net');
	const fs = require('node:fs');
	let gcPauses = [];
	new PerformanceObserver((list) => {
		for (const entry of list.getEntries()) gcPauses.push([entry.startTime, entry.startTime + entry.duration]);
	}).observe({ entryTypes: ['gc'] });
	let lastTick = performance.now();
	let lastTickHr = process.hrtime.bigint();
	let longGaps = [];
	let profileGaps;
	const ticker = setInterval(() => {
		const now = performance.now();
		const nowHr = process.hrtime.bigint();
		if (now - lastTick > 2) longGaps.push([lastTick, now]);
		// while profiling, keep the long gaps on the profiler's clock (microseconds of the monotonic clock)
		if (profileGaps && now - lastTick > 5) profileGaps.push([Number(lastTickHr / 1000n), Number(nowHr / 1000n)]);
		lastTick = now;
		lastTickHr = nowHr;
	}, 1);
	ticker.unref();
	function summarize() {
		let maxGap = 0;
		let maxNonGc = 0;
		let maxGc = 0;
		for (const [start, end] of longGaps) {
			let gc = 0;
			for (const [gcStart, gcEnd] of gcPauses) gc += Math.max(0, Math.min(end, gcEnd) - Math.max(start, gcStart));
			maxGap = Math.max(maxGap, end - start);
			maxNonGc = Math.max(maxNonGc, end - start - gc);
		}
		for (const [gcStart, gcEnd] of gcPauses) maxGc = Math.max(maxGc, gcEnd - gcStart);
		return { pid: process.pid, maxGapMs: maxGap, maxNonGcGapMs: maxNonGc, maxGcPauseMs: maxGc };
	}
	try {
		fs.unlinkSync(socketPath);
	} catch {}
	let session;
	const server = net.createServer((socket) => {
		socket.on('data', (data) => {
			const command = data.toString().trim();
			if (command === 'profile-start') {
				const inspector = require('node:inspector');
				session = new inspector.Session();
				session.connect();
				const step = (method, params, next) =>
					session.post(method, params, (error) => {
						if (!error) return next();
						session.disconnect();
						session = undefined;
						socket.end(`error: ${error.message}`);
					});
				step('Profiler.enable', {}, () =>
					step('Profiler.setSamplingInterval', { interval: 200 }, () =>
						step('Profiler.start', {}, () => {
							profileGaps = [];
							socket.end('ok');
						})
					)
				);
			} else if (command.startsWith('profile-stop ')) {
				if (!session) return socket.end('error: no profile started');
				session.post('Profiler.stop', (stopError, result) => {
					let error = stopError;
					if (!error) {
						try {
							fs.writeFileSync(
								command.slice('profile-stop '.length),
								JSON.stringify({ ...result.profile, gaps: profileGaps })
							);
						} catch (writeError) {
							error = writeError;
						}
					}
					profileGaps = undefined;
					session.disconnect();
					session = undefined;
					socket.end(error ? `error: ${error.message}` : 'ok');
				});
			} else if (command === 'ping') {
				socket.end('ok');
			} else if (command === 'reset') {
				longGaps = [];
				gcPauses = [];
				lastTick = performance.now();
				lastTickHr = process.hrtime.bigint();
				socket.end('ok');
			} else {
				socket.end(JSON.stringify(summarize()));
			}
		});
		socket.on('error', () => {});
	});
	server.listen(socketPath);
	server.unref();
}
