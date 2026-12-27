import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { decode, encode, pack, unpack } from 'msgpackr';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { table } from '#src/resources/databases';
import { transaction } from '#src/resources/transaction';
import { getIdOfRemoteNode, getThisNodeId, invalidateNodeNames } from '#src/resources/nodeIdMapping';
import { getThisNodeName } from '#src/server/nodeName';
import { commitAuditMetadata, Decoder, readAuditEntry } from '#src/resources/auditStore';
import { FULL_WRITE_HEAD } from '#src/resources/Table';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	boundaryOutranksHead,
	databaseSubscriptions,
	replicateOverWS,
} from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const NODE_NAME = 140;
const OPERATION_REQUEST = 136;
const OPERATION_RESPONSE = 137;
const COPY_START = 148;
const COPY_COMPLETE = 149;
const DATABASE = 'copyTombstoneWire';
const OWN_ID_DATABASE = 'copyTombstoneWireOwnId';
const PEER = 'copy-tombstone-wire-peer';

class Socket extends EventEmitter {
	readyState = 1;
	sent = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000, reason = '') {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.emit('close', code, Buffer.from(reason));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

async function until(predicate) {
	const deadline = Date.now() + 15_000;
	while (!predicate()) {
		assert.ok(Date.now() < deadline, 'replication response timed out');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe('delete tombstones in a base copy', function () {
	this.timeout(30_000);
	let Records, socket, boundaryVersion, nativeDeleteVersion, newerDeleteVersion, aheadVersion, laterBoundaryVersion;

	before(async function () {
		// FULL_WRITE_HEAD and copy-apply are RocksDB-only
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return this.skip();
		setHdbBasePath(process.env.STORAGE_PATH);
		Records = table({
			database: DATABASE,
			table: 'Records',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		await Records.put('live', { id: 'live', name: 'live' });
		await Records.put('deleted', { id: 'deleted', name: 'gone' });
		await Records.delete('deleted');
		await Records.publish('published', { message: 'no record' });
		const takeCopiedDelete = async (key, version) => {
			const context = { source: {}, sourceApply: true, timestamp: version };
			await transaction(context, async () => {
				const resource = await Records.getResource(key, context, { ensureLoaded: false });
				await resource._writeDelete(key, {
					isNotification: true,
					isCopyApply: true,
					nodeId: getIdOfRemoteNode('copy-tombstone-origin', Records.auditStore),
					version,
				});
			});
		};
		await takeCopiedDelete('copied-deleted', Date.now() - 1000);
		boundaryVersion = Date.now() - 2000;
		await takeCopiedDelete('published-over-delete', boundaryVersion);
		await Records.publish('published-over-delete', { message: 'no record' });
		// a copied delete older than a newer delete from another origin stamps its boundary under that head
		newerDeleteVersion = Date.now() - 4000;
		const newerDelete = { source: {}, sourceApply: true, timestamp: newerDeleteVersion };
		await transaction(newerDelete, async () => {
			const row = await Records.getResource('head-over-boundary', newerDelete, { ensureLoaded: false });
			await row._writeDelete('head-over-boundary', {
				isNotification: true,
				nodeId: getIdOfRemoteNode('copy-tombstone-newer', Records.auditStore),
				version: newerDeleteVersion,
			});
		});
		await takeCopiedDelete('head-over-boundary', newerDeleteVersion - 3000);
		await Records.put('native-covered', { id: 'native-covered', name: 'gone' });
		await Records.delete('native-covered');
		nativeDeleteVersion = Records.primaryStore.getEntry('native-covered').version;
		await Records.publish('native-covered', { message: 'no record' });
		// a delete from an origin whose clock runs ahead of this node's log, under a later local publish
		aheadVersion = Date.now() + 60_000;
		await takeCopiedDelete('ahead-under-publish', aheadVersion);
		await Records.publish('ahead-under-publish', { message: 'no record' });
		// a publish keyed past this node's own log, from such an origin, over an older delete
		laterBoundaryVersion = Date.now() - 3000;
		await takeCopiedDelete('under-later-publish', laterBoundaryVersion);
		const laterPublish = { source: {}, sourceApply: true, timestamp: Date.now() + 60_000 };
		await transaction(laterPublish, async () => {
			const row = await Records.getResource('under-later-publish', laterPublish, { ensureLoaded: false });
			await row._writePublish(
				'under-later-publish',
				{ message: 'm' },
				{
					isNotification: true,
					nodeId: getIdOfRemoteNode('copy-tombstone-origin', Records.auditStore),
					version: laterPublish.timestamp,
				}
			);
		});
		setReplicator(DATABASE, Records, {});
		await until(() => databaseSubscriptions.get(DATABASE)?.auditStore);
		const tombstone = Records.primaryStore.getEntry('deleted');
		assert.equal(tombstone.value, null);
		assert.ok(tombstone.metadataFlags & FULL_WRITE_HEAD, 'premise: a flagged tombstone');
		const published = Records.primaryStore.getEntry('published');
		assert.equal(published.value, null);
		assert.equal(published.metadataFlags & FULL_WRITE_HEAD, 0, 'premise: a publish-only head is unflagged');
		const covered = Records.primaryStore.getEntry('published-over-delete');
		assert.equal(covered.value, null);
		assert.equal(covered.metadataFlags & FULL_WRITE_HEAD, 0, 'premise: a publish clears the flag');
		assert.equal(covered.copiedDeleteBoundary?.version, boundaryVersion, 'premise: the delete outlives the publish');
		assert.ok(covered.version > boundaryVersion);
		const head = Records.primaryStore.getEntry('head-over-boundary');
		assert.ok(head.metadataFlags & FULL_WRITE_HEAD, 'premise: a flagged tombstone');
		assert.equal(head.version, newerDeleteVersion, 'premise: the newer delete stays the head');
		assert.equal(head.copiedDeleteBoundary?.version, newerDeleteVersion - 3000, 'premise: the older boundary is kept');
		const nativeCovered = Records.primaryStore.getEntry('native-covered');
		assert.equal(nativeCovered.metadataFlags & FULL_WRITE_HEAD, 0);
		assert.deepEqual(nativeCovered.copiedDeleteBoundary, { version: nativeDeleteVersion, nodeId: 0 });
	});

	afterEach(() => socket?.close());

	async function connect(bag, database = DATABASE) {
		socket = new Socket();
		replicateOverWS(socket, bag ? {} : { database }, { name: PEER, replicates: true });
		if (bag) {
			socket.emit('message', encode([NODE_NAME, PEER, database, [], bag]));
			await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME));
		}
	}

	async function copiedRecords(unlearned = false, subscriptions = [], Table = Records) {
		socket.emit(
			'message',
			encode([
				SUBSCRIPTION_REQUEST,
				[{ name: PEER, startTime: 0, tables: [], replicateByDefault: true }, ...subscriptions],
				[],
			])
		);
		if (unlearned) {
			// no safeCopyAudit either, so the copy first asks for the peer's version
			await until(() => socket.sent.some((frame) => frame[0] === OPERATION_REQUEST));
			const { requestId } = socket.sent.find((frame) => frame[0] === OPERATION_REQUEST)[1];
			socket.emit('message', encode([OPERATION_RESPONSE, { requestId, version: '5.3.0' }]));
		}
		await until(() => socket.sent.some((frame) => frame[0] === COPY_COMPLETE));
		const start = socket.sent.findIndex((frame) => frame[0] === COPY_START);
		const end = socket.sent.findIndex((frame) => frame[0] === COPY_COMPLETE);
		assert.ok(start >= 0 && end > start, 'must exercise the base-copy row walk');
		const records = new Map();
		records.sent = new Map();
		records.anchor = socket.sent[start][1];
		for (const frame of socket.sent.slice(start + 1, end)) {
			if (!Buffer.isBuffer(frame)) continue;
			const frameKey = frame.readDoubleBE(0);
			const decoder = new Decoder(frame.buffer, frame.byteOffset, frame.byteLength);
			decoder.position = 8;
			while (decoder.position < frame.length) {
				const length = decoder.readInt();
				const offset = decoder.position;
				decoder.position += length;
				if (length === 9 && frame[offset] === 11) continue;
				const entry = readAuditEntry(frame, offset, offset + length);
				if (entry.tableId === Table.tableId)
					records.sent.set(entry.recordId, (records.sent.get(entry.recordId) ?? 0) + 1);
				if (entry.tableId === Table.tableId)
					records.set(entry.recordId, {
						entry,
						frameKey,
						bytes: Buffer.from(frame.subarray(offset, offset + length)),
					});
			}
		}
		return records;
	}

	it('sends a tombstone as a bodyless delete at its version', async () => {
		await connect(buildLocalCapabilities(90_000, false, true));
		const records = await copiedRecords();
		const deleted = records.get('deleted')?.entry;
		assert.equal(deleted?.type, 'delete');
		assert.equal(deleted.version, Records.primaryStore.getEntry('deleted').version);
		assert.equal(deleted.getValue(Records.primaryStore), undefined, 'a delete carries no body');
		assert.equal(deleted.extendedType & FULL_WRITE_HEAD, 0, 'a record-only bit must not reach the audit flags');
		const copiedDeleted = records.get('copied-deleted')?.entry;
		assert.equal(copiedDeleted?.type, 'delete', 'a tombstone this node took from a copy is copied on');
		assert.equal(copiedDeleted.version, Records.primaryStore.getEntry('copied-deleted').version);
		assert.equal(records.get('live')?.entry.type, 'put');
		assert.equal(records.get('published')?.entry.type, 'put', 'a publish-only head is not a delete');
		const covered = records.get('published-over-delete')?.entry;
		assert.equal(covered?.type, 'delete', 'a delete under a later publish is copied as that delete');
		assert.equal(covered.version, boundaryVersion, "at the delete's version, not the publish's");
		assert.equal(covered.nodeId, copiedDeleted.nodeId, "from the delete's origin");
		assert.equal(covered.getValue(Records.primaryStore), undefined);
		assert.equal(records.sent.get('published-over-delete'), 1, 'one entry stands for the key');
		const headWins = records.get('head-over-boundary')?.entry;
		assert.equal(headWins?.type, 'delete');
		assert.equal(headWins.version, newerDeleteVersion, 'the head stands when it outranks its retained boundary');
		const native = records.get('native-covered')?.entry;
		assert.equal(native?.type, 'delete', 'a delete this node made, under a later publish, is copied as that delete');
		assert.equal(native.version, nativeDeleteVersion);
		assert.equal(native.nodeId, records.get('live').entry.nodeId, 'from this node');
		assert.equal(records.sent.get('native-covered'), 1);
	});

	it("keys a delete it sends for a publish over it at the delete's own clock", async () => {
		await connect(buildLocalCapabilities(90_000, false, true));
		const records = await copiedRecords();
		// past the anchor, so the receiver logs it and the replay of a delete made during the copy ties with it
		const ahead = records.get('ahead-under-publish');
		assert.ok(aheadVersion > records.anchor, "premise: the delete's version is past the anchor");
		assert.equal(ahead?.entry.type, 'delete');
		assert.equal(ahead.frameKey, aheadVersion);
		const later = records.get('under-later-publish');
		assert.ok(
			Records.primaryStore.getEntry('under-later-publish').localTime > records.anchor,
			'premise: the publish is past the anchor'
		);
		assert.equal(later?.entry.type, 'delete');
		assert.equal(later.frameKey, laterBoundaryVersion, "the delete's clock, not the publish's");
		assert.equal(records.get('published-over-delete').frameKey, boundaryVersion);
	});

	it("selects that delete for this node's subscription at either its own clock or the publish's", async () => {
		const laterHead = Records.primaryStore.getEntry('under-later-publish').localTime;
		const windows = [
			{ startTime: Date.now() },
			{ startTime: laterBoundaryVersion - 1, endTime: laterBoundaryVersion + 1 },
			{ startTime: laterHead - 1, endTime: laterHead + 1 },
		];
		for (const window of windows) {
			await connect(buildLocalCapabilities(90_000, false, true));
			// the peer's start of 0 forces a copy, where only startCutoff filters this node's rows
			const records = await copiedRecords(false, [
				{ name: getThisNodeName(), tables: [], replicateByDefault: true, startCutoff: window.startTime, ...window },
			]);
			assert.equal(records.get('published-over-delete'), undefined, 'premise: the window filters copy rows');
			assert.equal(records.get('under-later-publish')?.entry.type, 'delete', JSON.stringify(window));
			socket.close();
		}
	});

	it('logs nothing for a replayed delete that ties with a copy-applied one, so a copy must not apply a live one', async () => {
		const origin = getIdOfRemoteNode('copy-tombstone-origin', Records.auditStore);
		const version = Date.now() - 500;
		const deleteAs = async (key, isCopyApply) => {
			const context = { source: {}, sourceApply: true, timestamp: version };
			await transaction(context, async () => {
				const row = await Records.getResource(key, context, { ensureLoaded: false });
				await row._writeDelete(key, { isNotification: true, isCopyApply, nodeId: origin, version });
			});
		};
		const logged = (key) =>
			[...Records.auditStore.getRange({ start: 0 })].filter(
				(entry) => entry.tableId === Records.tableId && entry.recordId === key && entry.type === 'delete'
			).length;
		await deleteAs('replayed-after-copy', true);
		await deleteAs('replayed-after-copy', false);
		await deleteAs('replayed-after-live', false);
		await deleteAs('replayed-after-live', false);
		await until(() => logged('replayed-after-live') === 1);
		assert.equal(logged('replayed-after-copy'), 0);
	});

	for (const [peer, bag] of [
		['an LMDB capability bag', buildLocalCapabilities(90_000, false, false)],
		['unlearned capabilities', undefined],
	]) {
		it(`sends a tombstone as a delete to a peer with ${peer}`, async () => {
			await connect(bag);
			const records = await copiedRecords(!bag);
			const deleted = records.get('deleted')?.entry;
			assert.equal(deleted?.type, 'delete');
			assert.equal(deleted.version, Records.primaryStore.getEntry('deleted').version);
			assert.equal(records.get('published')?.entry.type, 'put', 'a publish-only head is not a delete');
			const covered = records.get('published-over-delete')?.entry;
			assert.equal(covered?.type, 'delete');
			assert.equal(covered.version, boundaryVersion);
			const native = records.get('native-covered')?.entry;
			assert.equal(native?.type, 'delete');
			assert.equal(native.version, nativeDeleteVersion);
		});
	}

	it('keeps node 0 as the origin of a retained delete on a sender whose own id is not 0', async () => {
		const Copied = table({
			database: OWN_ID_DATABASE,
			table: 'Records',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		const source = 'copy-tombstone-own-id-source';
		const mapping = { remoteNameToId: { [source]: 0, [getThisNodeName()]: 5 }, ownNodeId: 5 };
		commitAuditMetadata(Copied.auditStore, () => [[Symbol.for('remote-ids'), pack(mapping)]], 'node id mapping');
		invalidateNodeNames(Copied.auditStore);
		assert.equal(getThisNodeId(Copied.auditStore), 5, 'premise: this node is not id 0');
		const version = Date.now() - 1000;
		const context = { source: {}, sourceApply: true, timestamp: version };
		await transaction(context, async () => {
			const row = await Copied.getResource('theirs', context, { ensureLoaded: false });
			await row._writeDelete('theirs', { isNotification: true, isCopyApply: true, nodeId: 0, version });
		});
		await Copied.publish('theirs', { message: 'no record' });
		assert.deepEqual(Copied.primaryStore.getEntry('theirs').copiedDeleteBoundary, { version, nodeId: 0 });
		setReplicator(OWN_ID_DATABASE, Copied, {});
		await until(() => databaseSubscriptions.get(OWN_ID_DATABASE)?.auditStore);

		await connect(buildLocalCapabilities(90_000, false, true), OWN_ID_DATABASE);
		const copied = (await copiedRecords(false, [], Copied)).get('theirs')?.entry;
		assert.equal(copied?.type, 'delete');
		assert.equal(copied.nodeId, 0, "the source's id, not this node's");
	});

	it('orders a retained boundary against a head by version, then origin name', () => {
		// minted z first, so id order disagrees with name order
		const [high, low] = ['copy-tombstone-tie-z', 'copy-tombstone-tie-a'].map((name) =>
			getIdOfRemoteNode(name, Records.auditStore)
		);
		const store = Records.auditStore;
		assert.equal(boundaryOutranksHead(store, { version: 2, nodeId: low }, { version: 1, nodeId: high }), true);
		assert.equal(boundaryOutranksHead(store, { version: 1, nodeId: high }, { version: 2, nodeId: low }), false);
		assert.equal(boundaryOutranksHead(store, { version: 1, nodeId: high }, { version: 1, nodeId: low }), true);
		assert.equal(boundaryOutranksHead(store, { version: 1, nodeId: low }, { version: 1, nodeId: high }), false);
		assert.equal(boundaryOutranksHead(store, { version: 1, nodeId: low }, { version: 1, nodeId: low }), false);
	});

	it('ranks a name another thread added since the cached lookup', () => {
		const store = Records.auditStore;
		const known = getIdOfRemoteNode('copy-tombstone-tie-z', store);
		const added = 1000;
		// fills the cache, then maps the new id without invalidating it, as another worker's mint would
		boundaryOutranksHead(store, { version: 1, nodeId: known }, { version: 1, nodeId: added });
		const record = unpack(store.getBinary(Symbol.for('remote-ids')));
		record.remoteNameToId['copy-tombstone-tie-zz'] = added;
		commitAuditMetadata(store, () => [[Symbol.for('remote-ids'), pack(record)]], 'node id mapping');
		assert.equal(boundaryOutranksHead(store, { version: 1, nodeId: known }, { version: 1, nodeId: added }), false);
	});
});
