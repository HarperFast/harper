import { createHash } from 'node:crypto';

const DATABASE = 'restored';

// Tables are looked up per request rather than declared, so the component never holds the database open and an
// online restore can close it, and a request after the restore reaches the reloaded table.
export class RestoreAddNode extends Resource {
	static loadAsInstance = false;

	async post(query, body) {
		const Items = databases[DATABASE]?.Items;
		if (!Items) return { missing: true };
		switch (body.action) {
			case 'put': {
				const data = body.blob ? createBlob(Buffer.from(body.blob.repeat(4096))) : undefined;
				await Items.put({ id: body.id, value: body.value, data });
				return { ok: true };
			}
			case 'snapshot': {
				const records = {};
				for await (const record of Items.search([])) {
					const bytes = record.data ? Buffer.from(await record.data.arrayBuffer()) : undefined;
					records[record.id] = {
						value: record.value,
						sha256: bytes && createHash('sha256').update(bytes).digest('hex'),
					};
				}
				return records;
			}
			default:
				throw new Error(`unknown action ${body.action}`);
		}
	}
}

export class RestoreAddNodeEvents extends Resource {
	static loadAsInstance = false;

	subscribe(target) {
		target.omitCurrent = true;
		return databases[DATABASE].Items.subscribe(target);
	}
}
