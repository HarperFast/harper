export class Protocol extends Resource {
	async *connect() {
		yield { protocol: this.getContext().webSocketProtocol ?? null };
	}
}
