// Reads what BinaryDoc stored, as hex, so the test checks the bytes without going through MCP.
export class BinaryDocBytes extends Resource {
	static loadAsInstance = false;
	async get(target) {
		const doc = await tables.BinaryDoc.get(target.id);
		if (!doc) return null;
		const hex = (bytes) => (bytes == null ? null : Buffer.from(bytes).toString('hex'));
		return {
			data: hex(doc.data),
			chunks: doc.chunks ? doc.chunks.map(hex) : null,
			body: doc.body ? hex(await doc.body.bytes()) : null,
		};
	}
}
