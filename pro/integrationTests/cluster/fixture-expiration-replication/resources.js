import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';

const CHUNK = 1024;
const CHUNKS = 24; // 24 KiB external file-backed Blob (> 8 KiB FILE_STORAGE_THRESHOLD)
const BLOB_BYTES = CHUNK * CHUNKS;
const VALID_TABLES = new Set(['ShortTtlMedia', 'LongTtlMedia', 'PlainExpiryAsset']);

function requiredParam(query, name) {
	if (!query || typeof query.get !== 'function') {
		throw new Error(`Expected RequestTarget with .get() for param "${name}"`);
	}
	const val = query.get(name);
	if (val === null || val === undefined || val === '') {
		throw new Error(`Missing required query parameter "${name}"`);
	}
	return val;
}

function requiredInt(query, name) {
	const raw = requiredParam(query, name);
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || String(parsed) !== raw) {
		throw new Error(`Invalid integer parameter "${name}": ${raw}`);
	}
	return parsed;
}

function blobForSeed(seed, variant) {
	return createBlob(
		Readable.from(
			(function* () {
				for (let c = 0; c < CHUNKS; c++) {
					const buf = Buffer.allocUnsafe(CHUNK);
					for (let i = 0; i < CHUNK; i++) {
						buf[i] = (seed * 131 + variant * 17 + c * 31 + i) & 0xff;
					}
					yield buf;
				}
			})()
		),
		{ size: BLOB_BYTES, saveBeforeCommit: true }
	);
}

export class HealthPing extends Resource {
	static loadAsInstance = false;
	async get() {
		return { ok: true, now: Date.now() };
	}
}

export class ExpiryWriter extends Resource {
	static loadAsInstance = false;

	async get(query) {
		const tableName = requiredParam(query, 'table');
		if (!VALID_TABLES.has(tableName)) throw new Error(`Invalid table: ${tableName}`);
		const id = requiredParam(query, 'id');
		const action = requiredParam(query, 'action');
		const table = tables[tableName];

		if (action === 'delete') {
			await table.delete(id);
			return { ok: true, action, table: tableName, id };
		}

		if (action === 'patch') {
			const tag = requiredParam(query, 'tag');
			const patchBody = tableName === 'PlainExpiryAsset' ? { tag } : { label: tag };
			await table.patch(id, patchBody);
			return { ok: true, action, table: tableName, id, tag };
		}

		if (action !== 'put') {
			throw new Error(`Invalid action: ${action}`);
		}

		const seed = requiredInt(query, 'seed');
		const variant = requiredInt(query, 'variant');
		const tag = requiredParam(query, 'tag');
		const mode = requiredParam(query, 'expiryMode'); // 'default' | 'explicit'
		const context = this.getContext() ?? {};
		if (mode === 'explicit') {
			context.expiresAt = requiredInt(query, 'expiresAt');
		} else if (mode !== 'default') {
			throw new Error(`Invalid expiryMode: ${mode}`);
		}

		const payload = blobForSeed(seed, variant);
		const record = tableName === 'PlainExpiryAsset' ? { id, tag, payload } : { id, label: tag, payload };
		await table.put(id, record, context);

		const entry = table.primaryStore.getEntry(id);
		return {
			ok: true,
			action,
			table: tableName,
			id,
			expiresAt: entry?.expiresAt ?? null,
			metadataFlags: entry?.metadataFlags ?? null,
			version: entry?.version ?? null,
		};
	}
}

export class EntryInspector extends Resource {
	static loadAsInstance = false;

	async get(query) {
		const tableName = requiredParam(query, 'table');
		if (!VALID_TABLES.has(tableName)) throw new Error(`Invalid table: ${tableName}`);
		const id = requiredParam(query, 'id');
		const readBlob = requiredParam(query, 'readBlob');
		if (readBlob !== '0' && readBlob !== '1') {
			throw new Error(`Invalid readBlob parameter: ${readBlob}`);
		}
		const table = tables[tableName];
		const entry = table.primaryStore.getEntry(id);
		if (!entry || entry.value == null) {
			return { present: false, table: tableName, id };
		}

		let blobSha256 = null;
		let blobSize = null;
		let blobError = null;
		if (readBlob === '1' && entry.value.payload) {
			try {
				const buf = Buffer.from(await entry.value.payload.arrayBuffer());
				blobSize = buf.length;
				blobSha256 = createHash('sha256').update(buf).digest('hex');
			} catch (err) {
				blobError = err?.message ?? String(err);
			}
		}

		return {
			present: true,
			table: tableName,
			id,
			label: entry.value.label ?? null,
			tag: entry.value.tag ?? null,
			expiresAt: entry.expiresAt ?? null,
			metadataFlags: entry.metadataFlags ?? null,
			version: entry.version ?? null,
			blobSize,
			blobSha256,
			blobError,
		};
	}
}
