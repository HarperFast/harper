/**
 * `rest.eventStreamResume: position` (harper#4676) through a running server: a table's event stream gives every
 * change a log position as its id and sends no checkpoint, a reconnect with the last id replays what followed it,
 * and an id this stream could not have issued is refused before the stream starts. Whether another node resumes the
 * same id needs replication, which this repository's harness does not run.
 */
import { suite, test, before, after } from 'node:test';
import { strictEqual, ok, match, deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error client.mjs has no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const POSITION_ID = isLMDB ? /^\d+(\.\d+)?$/ : /^\d+(\.\d+)?@[0-9a-f]{16}$/;

interface Frame {
	event?: string;
	id?: string;
	data?: any;
}

suite('Event stream resume from log positions', { skip: process.platform === 'win32' }, (ctx: ContextWithHarper) => {
	let base: string;
	let auth: string;
	const open = new Set<AbortController>();

	before(async () => {
		await setupHarperWithFixture(ctx, resolve(import.meta.dirname, 'event-stream-position-resume'), { env: {} });
		base = ctx.harper.httpURL;
		auth = createApiClient(ctx.harper).headers.Authorization;
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const probe = await fetch(`${base}/PositionFeed/`, { headers: { Authorization: auth } }).catch(() => undefined);
			await probe?.text();
			if (probe && probe.status !== 404) break;
			await sleep(250);
		}
	});
	after(async () => {
		for (const controller of open) controller.abort();
		await teardownHarper(ctx);
	});

	async function connect(lastEventId?: string) {
		const controller = new AbortController();
		open.add(controller);
		const headers: Record<string, string> = { Authorization: auth, Accept: 'text/event-stream' };
		if (lastEventId) headers['Last-Event-ID'] = lastEventId;
		// the response goes out with the first frame, so a stream that sends none must not hold the test
		const headersDue = setTimeout(() => controller.abort(), 15_000);
		const response = await fetch(`${base}/PositionFeed/`, { headers, signal: controller.signal }).finally(() =>
			clearTimeout(headersDue)
		);
		const frames: Frame[] = [];
		if (response.status === 200 && response.body) {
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
							const value = line.slice(colon + 1).replace(/^ /, '');
							const field = line.slice(0, colon);
							if (field === 'data') frame.data = JSON.parse(value);
							else if (field === 'id' || field === 'event') frame[field] = value;
						}
						frames.push(frame);
					}
				}
			})().catch(() => {});
		} else await response.text();
		const valued = (value: string) => frames.find((frame) => frame.data?.value?.value === value);
		const waitForValue = async (value: string) => {
			const deadline = Date.now() + 15_000;
			while (!valued(value) && Date.now() < deadline) await sleep(25);
			ok(valued(value), `the stream delivered ${value}`);
			return valued(value)!;
		};
		return { status: response.status, frames, valued, waitForValue, close: () => controller.abort() };
	}

	const put = async (id: string) => {
		const response = await fetch(`${base}/PositionFeed/${id}`, {
			method: 'PUT',
			headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
			body: JSON.stringify({ value: id }),
		});
		strictEqual(response.status, 204, await response.text());
	};

	test('gives each change a position, resumes from it and refuses an id of another stream', async () => {
		// an empty collection stream writes nothing, and the response goes out with its first frame
		await put('seed');
		const stream = await connect();
		strictEqual(stream.status, 200);
		strictEqual((await stream.waitForValue('seed')).id, undefined, 'a current record carries no position');
		await put('a');
		await put('b');
		match((await stream.waitForValue('a')).id!, POSITION_ID);
		const id = (await stream.waitForValue('b')).id!;
		match(id, POSITION_ID);
		stream.close();
		await put('c');
		const resumed = await connect(id);
		strictEqual(resumed.status, 200);
		await resumed.waitForValue('c');
		deepStrictEqual(
			// a transport can send comment blocks (keep-alives), which parse to no field at all
			resumed.frames.filter((frame) => Object.keys(frame).length > 0).map((frame) => frame.data?.value?.value),
			['b', 'c'],
			'the replay starts at the id and takes no snapshot'
		);
		resumed.close();
		if (!isLMDB) strictEqual((await connect(`${id.split('@')[0]}@0123456789abcdef`)).status, 409);
		ok(
			[...stream.frames, ...resumed.frames].every((frame) => frame.event !== 'harper-checkpoint'),
			'no checkpoint event'
		);
	});
});
