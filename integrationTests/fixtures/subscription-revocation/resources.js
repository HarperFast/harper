import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { Resource } from 'harper';

async function* ticks(render) {
	for (let n = 1; ; n++) {
		await delay(100);
		yield render ? render(n) : { type: 'message', id: 'tick', value: { n } };
	}
}

export class Ticker extends Resource {
	allowRead(user) {
		return Boolean(user);
	}
	subscribe() {
		return ticks();
	}
}

const eventFrames = () => ticks((n) => Buffer.from(`data: ${n}\n\n`));

export class TickerBody extends Resource {
	allowRead(user) {
		return Boolean(user);
	}
	connect() {
		const body = Readable.from(eventFrames(), { objectMode: false });
		return { status: 200, headers: { 'content-type': 'text/event-stream' }, body };
	}
}

export class TickerResponse extends Resource {
	allowRead(user) {
		return Boolean(user);
	}
	connect() {
		const events = eventFrames();
		const body = new ReadableStream({
			async pull(controller) {
				controller.enqueue((await events.next()).value);
			},
			cancel: () => void events.return(),
		});
		return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
	}
}

let released = 0;
/** Its stream waits for good after one message, and counts how often Harper lets go of one. */
export class Held extends Resource {
	allowRead(user) {
		return Boolean(user);
	}
	get() {
		return { released };
	}
	connect() {
		const stream = (async function* () {
			yield { type: 'message', id: 'held', value: { n: 1 } };
			await new Promise(() => {});
		})();
		return Object.assign(stream, { end: () => released++ });
	}
}
