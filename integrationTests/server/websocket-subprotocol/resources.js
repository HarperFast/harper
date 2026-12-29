import { readFileSync } from 'node:fs';

export class Protocol extends Resource {
	async *connect() {
		yield { protocol: this.getContext().webSocketProtocol ?? null };
	}
}

export class Unread extends Resource {
	async *connect(incomingMessages) {
		const closed = new Promise((resolve) => incomingMessages.on('close', resolve));
		yield { ready: true };
		await closed;
	}
}

export class Counted extends Resource {
	async *connect(incomingMessages) {
		yield { ready: true };
		let count = 0;
		for await (const message of incomingMessages) {
			if (message?.done) yield { count };
			else count++;
		}
	}
}

export class Failing extends Resource {
	connect() {
		readFileSync('/srv/websocket-subprotocol-test/settings.json');
	}
}

export class FailingForClient extends Resource {
	connect() {
		throw Object.assign(new Error('No such widget'), { statusCode: 404, expose: true });
	}
}
