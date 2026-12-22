import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';

// Deterministic large-blob source: each id maps to a fixed ~50 KB payload (content
// seeded by the id), so the same id always yields the same blob bytes -> the same
// content-addressed fileId -> the same on-disk path. This is what lets the
// transient blob-fail injector (fail the first save per path, succeed on retry)
// model a recoverable fault: the receiver's repair re-fetch streams the same blob
// to the same path, where the second save attempt succeeds. (The randomBytes-based
// fixture-large-blob-source is unsuitable here — re-sourcing a record would mint new
// content and a new path, so the injector would fail every attempt.)
const CHUNK = 1024;
const CHUNKS = 50; // 50 KB, above FILE_STORAGE_THRESHOLD (8192) so it is file-backed

const seedOf = (id) => (Array.isArray(id) ? id[id.length - 1] : id);

function imageFor(id) {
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

tables.LargeLocation.sourcedFrom({
	get(id) {
		return { id, name: 'large location ' + id, image: imageFor(id) };
	},
});

async function held(stagedFile, releaseFile) {
	writeFileSync(stagedFile, '');
	while (!existsSync(releaseFile)) await new Promise((resolve) => setTimeout(resolve, 50));
}

// POST { id, stagedFile, releaseFile }: writes record `id` in a transaction, creates `stagedFile` once the write is
// staged, and holds the transaction open until `releaseFile` exists. The
// transaction's log key is fixed when it stages the write, so transactions committed meanwhile append before it
// with later keys: a log inversion.
export class HeldLocationWrite extends Resource {
	static loadAsInstance = false;
	async post(target, { table = 'LargeLocation', id, stagedFile, releaseFile }) {
		const context = {};
		await transaction(context, async () => {
			await tables[table].put({ id, name: 'large location ' + id, image: imageFor(seedOf(id)) }, context);
			await held(stagedFile, releaseFile);
		});
		return { id };
	}
}

// POST { id, from, stagedFile, releaseFile }: publishes to `id` a message carrying record `from`'s stored image, in a
// transaction held open like HeldLocationWrite's.
export class HeldLocationPublish extends Resource {
	static loadAsInstance = false;
	async post(target, { id, from, stagedFile, releaseFile }) {
		let source;
		// a range read decodes a fresh value, so publishing its blob does not bind the cached row's Blob to `id`
		for (const entry of tables.LargeLocation.primaryStore.getRange({ start: from, end: from + 1 }))
			source = entry.value;
		const context = {};
		await transaction(context, async () => {
			await tables.LargeLocation.publish(id, { id, name: 'notice', image: source.image }, context);
			await held(stagedFile, releaseFile);
		});
		return { id };
	}
}

// POST { id, otherImage, stagedFile, releaseFile, restoreFile }: one held transaction writes record `id` with its own
// image and then with record `otherImage`'s; once `restoreFile` exists, writes the first Blob to `id` again and
// answers the hash of the image the record then holds.
export class HeldLocationRewrite extends Resource {
	static loadAsInstance = false;
	async post(target, { id, otherImage, stagedFile, releaseFile, restoreFile }) {
		const first = imageFor(id);
		const context = {};
		await transaction(context, async () => {
			const name = 'large location ' + id;
			await tables.LargeLocation.put({ id, name, image: first }, context);
			await tables.LargeLocation.put({ id, name, image: imageFor(otherImage) }, context);
			await held(stagedFile, releaseFile);
		});
		while (!existsSync(restoreFile)) await new Promise((resolve) => setTimeout(resolve, 50));
		await tables.LargeLocation.put({ id, name: 'restored', image: first });
		const { image } = await tables.LargeLocation.get(id);
		return {
			id,
			hash: createHash('sha1')
				.update(Buffer.from(await image.arrayBuffer()))
				.digest('hex'),
		};
	}
}

export class LocationWrite extends Resource {
	static loadAsInstance = false;
	async post(target, { table, id }) {
		await tables[table].put({ id, name: 'large location ' + id, image: imageFor(seedOf(id)) });
		return { id };
	}
}

// POST { from, to, name }: writes record `to` with record `from`'s stored blob, so both reference one file and the
// replication frame for `to` carries `from`'s file id.
export class ShareLocationImage extends Resource {
	static loadAsInstance = false;
	async post(target, { from, to, name = 'large location ' + to }) {
		const source = await tables.LargeLocation.get(from);
		await tables.LargeLocation.put({ id: to, name, image: source.image });
		return { id: to };
	}
}

export class LargeLocationLogOrder extends Resource {
	static loadAsInstance = false;
	get(target) {
		const entries = [];
		for (const entry of tables[target.get('table') ?? 'LargeLocation'].auditStore.getRange({
			start: 0,
			log: 'local',
			snapshot: false,
		}))
			if (entry.recordId !== undefined) entries.push([entry.recordId, entry.txnLogKey]);
		return entries;
	}
}
