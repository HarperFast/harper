export class Protocol extends Resource {
	async *connect() {
		yield { protocol: this.getContext().webSocketProtocol ?? null };
	}
}

export class Unread extends Resource {
	async *connect(target, incomingMessages) {
		yield { ready: true };
		await new Promise((resolve) => incomingMessages.on('close', resolve));
	}
}
