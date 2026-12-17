/**
 * The key codec stores a BigInt a double holds exactly (100, 2^53, -2^63, 2^70) as that double. The ids are read as
 * text: a parsed number would hide a lost digit.
 */
import { suite, test, before, after } from 'node:test';
import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import mqtt, { type MqttClient } from 'mqtt';
import WebSocket from 'ws';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error client.mjs has no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';

const KEYS = ['100', String(2n ** 53n), String(-(2n ** 63n)), String(2n ** 70n), String(2n ** 53n + 1n)];
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

interface Frame {
	id?: string;
	event?: string;
	data?: string;
}

suite('Subscriptions to a table with a BigInt primary key', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	let base: string;
	let auth: string;
	const closers = new Set<() => void>();

	before(async () => {
		await setupHarperWithFixture(ctx, resolve(import.meta.dirname, 'bigint-key-subscriptions'), { env: {} });
		base = ctx.harper.httpURL;
		auth = createApiClient(ctx.harper).headers.Authorization;
		const deadline = Date.now() + 30_000;
		let ready = false;
		while (!ready && Date.now() < deadline) {
			const probe = await fetch(`${base}/BigKey/`, {
				headers: { Authorization: auth },
				signal: AbortSignal.timeout(5_000),
			}).catch(() => undefined);
			const body = await probe?.text().catch(() => undefined);
			ready = probe?.ok === true && body?.startsWith('[') === true && Date.now() < deadline;
			if (!ready) await sleep(250);
		}
		ok(ready, 'the BigKey table is served within 30 s');
	});
	after(async () => {
		for (const close of closers) close();
		await teardownHarper(ctx);
	});

	async function until<T>(read: () => T | undefined, what: string): Promise<T> {
		const deadline = Date.now() + 15_000;
		let found: T | undefined;
		while ((found = read()) === undefined && Date.now() < deadline) await sleep(25);
		ok(found !== undefined, what);
		return found;
	}
	const put = async (id: string, value: string) => {
		const response = await fetch(`${base}/BigKey/${id}`, {
			method: 'PUT',
			headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
			body: JSON.stringify({ value }),
			signal: AbortSignal.timeout(15_000),
		});
		strictEqual(response.status, 204, await response.text());
	};
	const remove = async (id: string) => {
		const response = await fetch(`${base}/BigKey/${id}`, {
			method: 'DELETE',
			headers: { Authorization: auth },
			signal: AbortSignal.timeout(15_000),
		});
		ok(response.status < 300, await response.text());
	};
	const carrying = (texts: string[], id: string, value: string) =>
		texts.find((text) => text.includes(`"id":${id},`) && text.includes(`"value":"${value}"`));

	async function sse(path: string, lastEventId?: string) {
		const controller = new AbortController();
		const close = () => controller.abort();
		closers.add(close);
		const headers: Record<string, string> = { Authorization: auth, Accept: 'text/event-stream' };
		if (lastEventId) headers['Last-Event-ID'] = lastEventId;
		// the response goes out with the first frame, so a stream that sends none must not hold the test; the
		// deadline stays armed until a stream is handed over or an error body is read
		const due = setTimeout(close, 15_000);
		let response: Response;
		try {
			response = await fetch(`${base}${path}`, { headers, signal: controller.signal });
		} catch (error) {
			clearTimeout(due);
			throw error;
		}
		const frames: Frame[] = [];
		let failure = '';
		if (response.status === 200 && response.body) {
			clearTimeout(due);
			const decoder = new TextDecoder();
			let buffer = '';
			(async () => {
				for await (const chunk of response.body as any) {
					buffer += decoder.decode(chunk, { stream: true });
					for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
						const frame: Frame = {};
						for (const line of buffer.slice(0, end).split('\n')) {
							const colon = line.indexOf(':');
							if (colon <= 0) continue;
							const field = line.slice(0, colon);
							if (field === 'data' || field === 'id' || field === 'event')
								frame[field] = line.slice(colon + 1).replace(/^ /, '');
						}
						// a keep-alive comment is not an event, and the tests count frames
						if (Object.keys(frame).length > 0) frames.push(frame);
					}
				}
			})().catch(() => {});
		} else
			failure = await response
				.text()
				.catch(() => 'no error body before the deadline')
				.finally(() => clearTimeout(due));
		const texts = () => frames.map((frame) => frame.data ?? '');
		return { status: response.status, failure, frames, texts, close };
	}

	test('one record over SSE: current record, live events, and a replay from the last event id', async () => {
		for (const key of KEYS) {
			await put(key, `seed${key}`);
			const stream = await sse(`/BigKey/${key}`);
			strictEqual(stream.status, 200, stream.failure);
			await until(() => carrying(stream.texts(), key, `seed${key}`), `the current record of ${key}`);
			await put(key, `live${key}`);
			const live = await until(
				() => stream.frames.find((frame) => frame.data && frame.data === carrying(stream.texts(), key, `live${key}`)),
				`a live event for ${key}`
			);
			ok(live.id, 'a live event carries a resume id');
			stream.close();
			await put(key, `missed${key}`);
			const resumed = await sse(`/BigKey/${key}`, live.id);
			strictEqual(resumed.status, 200, resumed.failure);
			const replayed = await until(
				() =>
					resumed.frames.find((frame) => frame.data && frame.data === carrying(resumed.texts(), key, `missed${key}`)),
				`the replayed event for ${key}`
			);
			ok(replayed.id && !replayed.data!.includes('"fromScan"'), 'the event is replayed from the log, not a snapshot');
			resumed.close();
		}
	});

	test('the collection over SSE gives every event its exact id', async () => {
		for (const key of KEYS) await put(key, `current${key}`);
		const stream = await sse('/BigKey/');
		strictEqual(stream.status, 200, stream.failure);
		for (const key of KEYS) await until(() => carrying(stream.texts(), key, `current${key}`), `the record ${key}`);
		for (const key of KEYS) await put(key, `collection${key}`);
		for (const key of KEYS) await until(() => carrying(stream.texts(), key, `collection${key}`), `a put of ${key}`);
		const removed = String(2n ** 70n + 2n ** 20n);
		await put(removed, 'removed');
		await remove(removed);
		await until(
			() => stream.texts().find((text) => text.includes(`"id":${removed},`) && text.includes('"type":"delete"')),
			'a delete with its exact id'
		);
		stream.close();
	});

	test('one record and the collection over WebSocket', async () => {
		const listen = (path: string) => {
			const socket = new WebSocket(`${base.replace(/^http/, 'ws')}${path}`, { headers: { Authorization: auth } });
			closers.add(() => socket.close());
			const texts: string[] = [];
			socket.on('message', (data) => texts.push(data.toString()));
			socket.on('error', () => {});
			return texts;
		};
		for (const key of KEYS) {
			await put(key, `held${key}`);
			const record = listen(`/BigKey/${key}`);
			await until(() => carrying(record, key, `held${key}`), `the current record of ${key}`);
			await put(key, `socket${key}`);
			await until(() => carrying(record, key, `socket${key}`), `a live event for ${key}`);
		}
		const collection = listen('/BigKey/');
		for (const key of KEYS) await until(() => carrying(collection, key, `socket${key}`), `the record ${key}`);
		for (const key of KEYS) await put(key, `all${key}`);
		for (const key of KEYS) await until(() => carrying(collection, key, `all${key}`), `a put of ${key}`);
	});

	test('a durable MQTT session subscribes to one record and to the collection', async () => {
		const client: MqttClient = mqtt.connect(`mqtt://${ctx.harper.hostname}:1883`, {
			protocolVersion: 5,
			clean: false,
			clientId: 'bigint-key-subscriptions',
			reconnectPeriod: 0,
			properties: { sessionExpiryInterval: 60 },
			username: ctx.harper.admin.username,
			password: ctx.harper.admin.password,
		});
		closers.add(() => client.end(true));
		const messages: string[] = [];
		client.on('message', (topic, payload) => messages.push(`${topic} ${payload.toString()}`));
		await new Promise<void>((connected, refused) => {
			const due = setTimeout(() => refused(new Error('no CONNACK within 15 s')), 15_000);
			client.once('connect', () => (clearTimeout(due), connected()));
			client.once('error', (error) => (clearTimeout(due), refused(error)));
			client.once('close', () => (clearTimeout(due), refused(new Error('closed before CONNACK'))));
		});
		client.on('error', () => {});
		const topics = [...KEYS.map((key) => `BigKey/${key}`), 'BigKey/#'];
		const granted: any[] = await new Promise((subscribed, refused) => {
			const due = setTimeout(() => refused(new Error('no SUBACK within 15 s')), 15_000);
			client.subscribe(topics, { qos: 1 }, (error, grants) => {
				clearTimeout(due);
				if (error) refused(error);
				else subscribed(grants!);
			});
		});
		deepStrictEqual(
			granted.map((grant) => grant.qos),
			topics.map(() => 1)
		);
		for (const key of KEYS) await put(key, `mqtt${key}`);
		for (const key of KEYS) {
			const delivery = `BigKey/${key} {"value":"mqtt${key}","id":${key}}`;
			await until(
				() => (messages.filter((message) => message === delivery).length >= 2 ? true : undefined),
				`${key} on its own topic and on the wildcard`
			);
		}
	});
});
