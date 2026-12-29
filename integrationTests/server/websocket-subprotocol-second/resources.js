export class SecondProtocol extends Resource {
	get() {
		return { ready: true };
	}
	async *connect() {
		yield { protocol: this.getContext().webSocketProtocol ?? null };
	}
}
