export class Inbox extends Resource {
	static async *connect(_target, incomingMessages) {
		for await (const message of incomingMessages) {
			await tables.Item.put(message);
			yield { stored: message.id };
		}
	}
}
