import { Readable } from 'node:stream';

// Authoritative large-blob fixture for QA-177: TTL-evicted-orphan × full-copy scenario.
// BlobAsset is a plain @table @export (no sourcedFrom), so blobs are authoritative —
// they can only be recovered via replication re-stream (no re-source fallback).
// Each id maps to a fixed ~50 KB payload (above FILE_STORAGE_THRESHOLD so file-backed).
const CHUNK = 1024;
const CHUNKS = 50; // 50 KB

function blobForId(id) {
	const seed = Number(id) | 0;
	return createBlob(
		Readable.from(
			(function* () {
				for (let c = 0; c < CHUNKS; c++) {
					const buf = Buffer.allocUnsafe(CHUNK);
					for (let i = 0; i < CHUNK; i++) buf[i] = (seed * 131 + c * 31 + i) & 0xff;
					yield buf;
				}
			})()
		)
	);
}

// Seed endpoint: GET /SeedBlobAsset/{id} writes record {id} (with its deterministic
// file-backed blob) into the authoritative BlobAsset table.
export class SeedBlobAsset extends Resource {
	static loadAsInstance = false;

	async get(target) {
		target.checkPermission = false;
		const id = Number(target.id);
		await tables.BlobAsset.put(id, { id, name: 'blob asset ' + id, data: blobForId(id) });
		return { seeded: id };
	}
}

// GET /SeedDeploymentRows/{count}?from={n} writes `count` system.hdb_deployment rows, each with a file-backed
// payload_blob, the way a long deploy history accumulates them.
export class SeedDeploymentRows extends Resource {
	static loadAsInstance = false;

	async get(target) {
		target.checkPermission = false;
		const count = Number(target.id);
		const from = Number(target.get?.('from') ?? 0);
		const table = databases.system.hdb_deployment;
		for (let i = from; i < from + count; i++) {
			await table.put({
				deployment_id: 'seed-' + i,
				project: 'seed',
				status: 'success',
				payload_blob: blobForId(10_000 + i),
			});
		}
		return { seeded: count, from };
	}
}

// GET /PadDeploymentRows/{count} writes `count` payload-less hdb_deployment rows keyed after every seeded row, so a
// full copy of system takes long enough to interrupt past the seeded ones.
export class PadDeploymentRows extends Resource {
	static loadAsInstance = false;

	async get(target) {
		target.checkPermission = false;
		const count = Number(target.id);
		const table = databases.system.hdb_deployment;
		for (let i = 0; i < count; i++) {
			await table.put({ deployment_id: 'seed-pad-' + String(i).padStart(6, '0'), project: 'pad', status: 'success' });
		}
		return { padded: count };
	}
}

// GET /CountDeploymentRows/ counts this node's seeded and padding system.hdb_deployment rows.
export class CountDeploymentRows extends Resource {
	static loadAsInstance = false;

	async get(target) {
		target.checkPermission = false;
		let count = 0;
		let pad = 0;
		for await (const row of databases.system.hdb_deployment.search([])) {
			if (row?.project === 'seed') count++;
			else if (row?.project === 'pad') pad++;
		}
		return { count, pad };
	}
}
