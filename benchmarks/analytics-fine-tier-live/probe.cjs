'use strict';
// Preloaded into Harper with NODE_OPTIONS=--require. On the main thread only: event-loop delay (a 1 ms native
// sampler, so it adds no JavaScript turns), GC pauses, and the event loop's active time per second. Answers `reset`
// and `read` on its own domain socket.
const { isMainThread } = require('node:worker_threads');
const socketPath = process.env.FINE_TIER_PROBE_SOCKET;
if (isMainThread && socketPath) {
	const { monitorEventLoopDelay, PerformanceObserver, performance } = require('node:perf_hooks');
	const net = require('node:net');
	const fs = require('node:fs');
	let histogram = monitorEventLoopDelay({ resolution: 1 });
	histogram.enable();
	let gc = [];
	new PerformanceObserver((list) => {
		for (const entry of list.getEntries()) gc.push(entry.duration);
	}).observe({ entryTypes: ['gc'] });
	let activePerSecond = [];
	let last = performance.eventLoopUtilization();
	setInterval(() => {
		const now = performance.eventLoopUtilization();
		activePerSecond.push(performance.eventLoopUtilization(now, last).active);
		last = now;
	}, 1000).unref();
	try {
		fs.unlinkSync(socketPath);
	} catch {}
	const server = net.createServer((socket) => {
		socket.on('data', (data) => {
			const command = data.toString().trim();
			if (command === 'reset') {
				histogram.disable();
				histogram = monitorEventLoopDelay({ resolution: 1 });
				histogram.enable();
				gc = [];
				activePerSecond = [];
				socket.end('ok');
				return;
			}
			socket.end(
				JSON.stringify({
					pid: process.pid,
					delayMs: {
						p50: histogram.percentile(50) / 1e6,
						p99: histogram.percentile(99) / 1e6,
						p999: histogram.percentile(99.9) / 1e6,
						max: histogram.max / 1e6,
					},
					gcCount: gc.length,
					gcTotalMs: gc.reduce((sum, ms) => sum + ms, 0),
					gcMaxMs: gc.reduce((max, ms) => Math.max(max, ms), 0),
					activePerSecond,
				})
			);
		});
		socket.on('error', () => {});
	});
	server.listen(socketPath);
	server.unref();
}
