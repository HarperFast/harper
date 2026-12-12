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
