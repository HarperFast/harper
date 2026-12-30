import { setTimeout as delay } from 'node:timers/promises';
import { Resource } from 'harper';

/** A stream with return() and no end() or close(), which waits for each value. */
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

export class TickerResponse extends Resource {
	allowRead(user) {
		return Boolean(user);
	}
	connect() {
		const events = ticks((n) => Buffer.from(`data: ${n}\n\n`));
		const body = new ReadableStream({
			async pull(controller) {
				controller.enqueue((await events.next()).value);
			},
			cancel: () => void events.return(),
		});
		return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
	}
}
