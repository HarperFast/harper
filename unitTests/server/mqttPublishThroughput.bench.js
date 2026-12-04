/**
 * Benchmark: one connection's pipelined publish throughput: QoS 1 on a clean session to ONE topic and across MANY
 * topics, and QoS 2 on a durable session to ONE topic. The real MQTT TCP listener runs in this process; the client
 * runs in a child process over loopback and keeps PUBLISH_BENCH_WINDOW publishes awaiting their PUBACK or PUBCOMP
 * (the v5 Receive Maximum the server advertises is 1,000), so the server, not the client, sets the pace. A case
 * sends PUBLISH_BENCH_MESSAGES publishes and is timed from the first PUBLISH to the last PUBACK or PUBCOMP; each
 * case runs PUBLISH_BENCH_RUNS times and reports the median.
 * Run via: npm run build && npx mocha unitTests/server/mqttPublishThroughput.bench.js
 * PUBLISH_BENCH_MESSAGES (20000), PUBLISH_BENCH_WINDOW (1000), PUBLISH_BENCH_TOPICS (topics in the MANY case, 1000),
 * PUBLISH_BENCH_RUNS (5); PUBLISH_BENCH_OUT appends one JSON line per case, for A/B runs.
 */
const CONNACK = 2;
const PUBACK = 4;
const PUBREC = 5;
const PUBCOMP = 7;

function runClient() {
	const net = require('node:net');
	const { generate } = require('mqtt-packet');
	process.on('message', async ({ port, topics, messages, window, qos, clientId, durable }) => {
		const socket = net.connect({ port, host: '127.0.0.1', noDelay: true });
		let sent = 0;
		let acknowledged = 0;
		let start;
		let failures = 0;
		const packets = [];
		for (let i = 0; i < messages; i++) {
			packets.push(
				generate(
					{
						cmd: 'publish',
						topic: topics[i % topics.length],
						payload: Buffer.from(JSON.stringify({ seq: i })),
						qos,
						messageId: (i % 65000) + 1,
						retain: false,
						dup: false,
					},
					{ protocolVersion: 5 }
				)
			);
		}
		const fill = () => {
			const batch = [];
			while (sent < messages && sent - acknowledged < window) batch.push(packets[sent++]);
			if (batch.length) socket.write(Buffer.concat(batch));
		};
		let pending = null;
		socket.on('data', (data) => {
			const buffer = pending ? Buffer.concat([pending, data]) : data;
			let offset = 0;
			for (;;) {
				if (buffer.length - offset < 2) break;
				let length = 0;
				let multiplier = 1;
				let index = offset + 1;
				let byte;
				do {
					if (index >= buffer.length) break;
					byte = buffer[index++];
					length += (byte & 0x7f) * multiplier;
					multiplier *= 128;
				} while (byte & 0x80);
				if (byte & 0x80 || index + length > buffer.length) break;
				const type = buffer[offset] >> 4;
				if (type === PUBACK || type === PUBREC) {
					// a v5 PUBACK or PUBREC with no reason code is a success
					const failed = length > 2 && buffer[index + 2] >= 0x80;
					if (failed) failures++;
					if (type === PUBACK || failed) acknowledged++;
					else socket.write(Buffer.from([0x62, 2, buffer[index], buffer[index + 1]]));
				} else if (type === PUBCOMP) acknowledged++;
				else if (type === CONNACK) {
					start = performance.now();
					fill();
				}
				offset = index + length;
			}
			pending = offset < buffer.length ? buffer.subarray(offset) : null;
			if (acknowledged === messages) {
				const elapsed = performance.now() - start;
				socket.end();
				process.send({ elapsed, failures });
			} else fill();
		});
		socket.on('error', (error) => process.send({ failed: error.message }));
		socket.write(
			generate(
				{
					cmd: 'connect',
					protocolId: 'MQTT',
					protocolVersion: 5,
					clientId,
					clean: !durable,
					properties: durable ? { sessionExpiryInterval: 300 } : undefined,
				},
				{ protocolVersion: 5 }
			)
		);
	});
}

if (process.env.PUBLISH_BENCH_CLIENT) runClient();
else {
	const net = require('node:net');
	const { fork } = require('node:child_process');
	const { appendFileSync } = require('node:fs');
	const { EventEmitter } = require('node:events');
	const { setupTestDBPath } = require('../testUtils.js');
	const { table } = require('#src/resources/databases');
	const Resources = require('#src/resources/Resources');
	const { handleApplication, bypassAuth } = require('#src/server/mqtt');
	const { setMainIsWorker } = require('#src/server/threads/manageThreads');
	require('#src/server/serverHelpers/serverUtilities');

	const MESSAGES = Number(process.env.PUBLISH_BENCH_MESSAGES ?? 20000);
	const WINDOW = Number(process.env.PUBLISH_BENCH_WINDOW ?? 1000);
	const MANY = Number(process.env.PUBLISH_BENCH_TOPICS ?? 1000);
	const RUNS = Number(process.env.PUBLISH_BENCH_RUNS ?? 5);

	describe('MQTT pipelined publish throughput, one connection (bench)', function () {
		this.timeout(600_000);
		let port;
		let socketServer;
		let restoreAuth;
		let tableCount = 0;
		before(async () => {
			setupTestDBPath();
			setMainIsWorker(true);
			if (!Resources.resources) Resources.resetResources();
			restoreAuth = bypassAuth();
			let listener;
			handleApplication({
				options: { getAll: () => ({ network: { port: 1 } }) },
				server: {
					ws: () => [],
					socket: (fn) => ((listener = fn), {}),
					mqtt: { sessions: new Set(), events: new EventEmitter() },
				},
			});
			socketServer = net.createServer({ noDelay: true, keepAlive: true }, (socket) => listener(socket));
			await new Promise((resolve) => socketServer.listen(0, '127.0.0.1', resolve));
			port = socketServer.address().port;
		});
		after(() => {
			restoreAuth?.();
			socketServer?.close();
		});

		for (const [name, topicCount, qos, durable] of [
			['ONE topic', 1, 1, false],
			['MANY topics', MANY, 1, false],
			['ONE topic, durable session, QoS 2', 1, 2, true],
		]) {
			it(`${name}: ${MESSAGES} publishes, ${WINDOW} awaiting ${qos === 2 ? 'PUBCOMP' : 'PUBACK'}`, async () => {
				const rates = [];
				for (let run = 0; run < RUNS + 1; run++) {
					const tableName = `PublishThroughput${++tableCount}`;
					const T = table({
						table: tableName,
						database: 'mqtt_publish_throughput',
						audit: true,
						attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'seq' }],
					});
					Resources.resources.set(tableName, T, { mqtt: true });
					const topics = Array.from({ length: topicCount }, (_, i) => `${tableName}/r${i}`);
					const child = fork(__filename, [], { env: { ...process.env, PUBLISH_BENCH_CLIENT: '1' }, execArgv: [] });
					const result = await new Promise((resolve, reject) => {
						child.once('message', resolve);
						child.once('error', reject);
						const clientId = `publish-bench-${tableName}`;
						child.send({ port, topics, messages: MESSAGES, window: WINDOW, qos, clientId, durable });
					});
					child.kill();
					if (result.failed) throw new Error(result.failed);
					if (result.failures) throw new Error(`${result.failures} publishes failed`);
					if (run > 0) rates.push(MESSAGES / (result.elapsed / 1000));
				}
				rates.sort((a, b) => a - b);
				const row = {
					'case': name,
					'topics': topicCount,
					'messages': MESSAGES,
					'window': WINDOW,
					'median msg/s': Math.round(rates[rates.length >> 1]),
					'min msg/s': Math.round(rates[0]),
					'max msg/s': Math.round(rates[rates.length - 1]),
				};
				console.table([row]);
				if (process.env.PUBLISH_BENCH_OUT) appendFileSync(process.env.PUBLISH_BENCH_OUT, JSON.stringify(row) + '\n');
			});
		}
	});
}
