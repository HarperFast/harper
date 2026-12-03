const { PaddedBlob } = databases.paddedblob;

export class paddedblob extends PaddedBlob {
	async get() {
		return { status: 200, headers: { 'Content-Type': 'application/octet-stream' }, body: this.payload };
	}
	async put(content) {
		const blob = await createBlob(Buffer.from(content.body));
		return super.put({ id: this.getId(), payload: blob });
	}
}
