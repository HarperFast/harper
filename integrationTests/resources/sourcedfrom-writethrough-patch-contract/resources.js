import { createHash } from 'node:crypto';
import { threadId } from 'node:worker_threads';

const { OfferObjPutOnly, OfferClassFull, OfferClassPutOnly, OfferReadOnly, OfferStaticPutOnly } = tables;
const FIELDS = ['sku', 'tier', 'price', 'title', 'versionTag', 'bannerSha256'];

function originUrl() {
	const url = process.env.SOURCEDFROM_WT_PATCH_ORIGIN_URL;
	if (!url) throw new Error('SOURCEDFROM_WT_PATCH_ORIGIN_URL env var is required');
	return url;
}

async function fetchOrigin(method, bucket, id, body) {
	const res = await fetch(`${originUrl()}/${encodeURIComponent(bucket)}/${encodeURIComponent(String(id))}`, {
		method,
		headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	if (res.status === 404) return undefined;
	if (!res.ok) {
		const error = new Error(`Origin ${method} ${bucket}/${id} HTTP ${res.status}: ${await res.text()}`);
		error.statusCode = res.status;
		throw error;
	}
	if (res.status === 204) return undefined;
	return res.json();
}

function payloadToRecord(payload) {
	if (!payload) return undefined;
	const record = { id: BigInt(payload.id) };
	for (const name of FIELDS) {
		if (payload[name] !== undefined) record[name] = payload[name];
	}
	if (payload.bannerBase64 !== undefined) {
		record.bannerBlob = createBlob(Buffer.from(payload.bannerBase64, 'base64'), { type: 'application/octet-stream' });
	}
	return record;
}

async function recordToPayload(id, record) {
	const payload = { id: String(id) };
	for (const name of FIELDS) {
		if (record?.[name] !== undefined) payload[name] = record[name];
	}
	if (typeof record?.bannerBlob?.bytes === 'function') {
		payload.bannerBase64 = Buffer.from(await record.bannerBlob.bytes()).toString('base64');
	}
	return payload;
}

// the documented write-through shape: a plain object with get, put and delete
function plainPutOnlySource(bucket) {
	return {
		async get(id) {
			return payloadToRecord(await fetchOrigin('GET', bucket, id));
		},
		async put(id, record) {
			await fetchOrigin('PUT', bucket, id, await recordToPayload(id, record));
		},
		async delete(id) {
			await fetchOrigin('DELETE', bucket, id);
		},
	};
}

OfferObjPutOnly.sourcedFrom(plainPutOnlySource('objPutOnly'));

class ClassFullSource extends Resource {
	async get() {
		return payloadToRecord(await fetchOrigin('GET', 'classFull', this.getId()));
	}
	async put(record) {
		await fetchOrigin('PUT', 'classFull', this.getId(), await recordToPayload(this.getId(), record));
	}
	async patch(update) {
		await fetchOrigin('PATCH', 'classFull', this.getId(), await recordToPayload(this.getId(), update));
	}
	async delete() {
		await fetchOrigin('DELETE', 'classFull', this.getId());
	}
}
OfferClassFull.sourcedFrom(ClassFullSource);

class ClassPutOnlySource extends Resource {
	async get() {
		return payloadToRecord(await fetchOrigin('GET', 'classPutOnly', this.getId()));
	}
	async put(record) {
		await fetchOrigin('PUT', 'classPutOnly', this.getId(), await recordToPayload(this.getId(), record));
	}
	async delete() {
		await fetchOrigin('DELETE', 'classPutOnly', this.getId());
	}
}
OfferClassPutOnly.sourcedFrom(ClassPutOnlySource);

class ReadOnlySource extends Resource {
	async get() {
		return payloadToRecord(await fetchOrigin('GET', 'readOnly', this.getId()));
	}
}
OfferReadOnly.sourcedFrom(ReadOnlySource);

OfferStaticPutOnly.sourcedFrom(plainPutOnlySource('staticPutOnly'));

export class StaticOfferEndpoint extends OfferStaticPutOnly {
	static loadAsInstance = false;
}

const TABLES = { OfferObjPutOnly, OfferClassFull, OfferClassPutOnly, OfferReadOnly, OfferStaticPutOnly };

/** Reads through the table API so a BigInt key and the Blob's bytes reach the test unchanged. */
export class ContractAdmin extends Resource {
	static loadAsInstance = false;

	async get(query) {
		const table = TABLES[query.get('table')];
		if (!table || !query.get('id')) throw new Error('ContractAdmin.get requires table and id');
		const record = await table.get(BigInt(query.get('id')));
		if (!record) return { present: false };
		let blobSha = null;
		let blobLen = null;
		if (typeof record.bannerBlob?.bytes === 'function') {
			const bytes = Buffer.from(await record.bannerBlob.bytes());
			blobSha = createHash('sha256').update(bytes).digest('hex');
			blobLen = bytes.length;
		}
		return {
			present: true,
			id: String(record.id),
			sku: record.sku ?? null,
			tier: record.tier ?? null,
			price: record.price ?? null,
			title: record.title ?? null,
			versionTag: record.versionTag ?? null,
			bannerSha256: record.bannerSha256 ?? null,
			blobSha,
			blobLen,
		};
	}

	async post(query, body) {
		if (body?.action === 'invalidate') {
			await TABLES[body.table].invalidate(BigInt(body.id));
			return { ok: true };
		}
		if (body?.action === 'workerSql') {
			const result = await server.operation({ operation: 'sql', sql: body.sql }, this.getContext(), true);
			return { threadId, result };
		}
		throw new Error(`Unknown action ${body?.action}`);
	}
}
