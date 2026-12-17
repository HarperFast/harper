const assert = require('node:assert');
const { existsSync } = require('node:fs');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const { table, databases } = require('#src/resources/databases');
const { replayLogs } = require('#src/resources/replayLogs');
const { asBinary } = require('#src/resources/asBinary');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { getFileId, getFilePathForBlob, isSaving, setDeletionDelay } = require('#src/resources/blob');
const { HAS_BLOBS, LOCAL_ONLY } = require('#src/resources/auditStore');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { server } = require('#src/server/Server');
const { logger } = require('#src/utility/logging/logger');
const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const onRocksDB = isLMDB ? it.skip : it;

function permutations(values) {
	if (values.length === 0) return [[]];
	return values.flatMap((value, index) =>
		permutations(values.filter((_, other) => other !== index)).map((rest) => [value, ...rest])
	);
}

const add = (value) => ({ __op__: 'add', value });
// Ahead of the audit floor RocksDB stamps when the database opens: a write below it skips the walk.
// Taken when the suite starts, not when the file loads, which a long run does many minutes earlier.
let nextTimestamp;

const cases = [
	{
		name: 'drops pre-delete fields beneath a newer patch',
		writes: [['put', { score: 100, label: 'orig' }], ['delete'], ['patch', { label: 'patched' }]],
		expected: { label: 'patched' },
	},
	{
		name: 'restarts a counter beneath a newer addTo',
		writes: [['put', { score: 100, label: 'orig' }], ['delete'], ['patch', { score: add(5) }]],
		expected: { score: 5 },
	},
	{
		name: 'replays every newer patch chronologically',
		writes: [
			['put', { score: 100, label: 'orig' }],
			['delete'],
			['patch', { score: add(5), label: 'first' }],
			['patch', { score: add(7), label: 'last' }],
		],
		expected: { score: 12, label: 'last' },
	},
	{
		name: 'loses to a newer full PUT (control)',
		writes: [['put', { score: 100, label: 'orig' }], ['delete'], ['put', { score: 1 }]],
		expected: { score: 1 },
	},
	{
		name: 'removes the record when it is the newest write',
		writes: [['put', { score: 100, label: 'orig' }], ['patch', { score: add(5) }], ['delete']],
		expected: null,
	},
	{
		name: 'loses to a newer delete',
		writes: [['put', { score: 100, label: 'orig' }], ['delete'], ['patch', { score: add(5) }], ['delete']],
		expected: null,
	},
];

function auditEntries(T, id) {
	return [...T.auditStore.getRange({ start: 1, end: Infinity })].filter(
		(entry) => entry.tableId === T.tableId && entry.recordId === id
	);
}

async function idsWhere(T, attribute, value) {
	const ids = [];
	for await (const record of T.search({ conditions: [{ attribute, comparator: 'equals', value }] }))
		ids.push(record.id);
	return ids;
}

/** Applies a write the way the replication receiver does: as `origin`'s, at the origin's version. */
async function applyFrom(T, origin, id, type, value, version, afterStage, extra) {
	const nodeId = getIdOfRemoteNode(origin, T.auditStore);
	const context = { source: {}, sourceApply: true, timestamp: version };
	await transaction(context, async () => {
		const resource = await T.getResource(id, context);
		const options = { isNotification: true, nodeId, version, ...extra };
		if (type === 'delete') await resource._writeDelete(id, options);
		else await resource._writeUpdate(id, value, type === 'put', options);
		await afterStage?.(context.transaction);
	});
}

for (const loadAsInstance of [true, false]) {
	describe(`Out-of-order delete (loadAsInstance=${loadAsInstance})`, () => {
		let T;

		before(() => {
			setupTestDBPath();
			setMainIsWorker(true);
			nextTimestamp ??= Date.now() + 2_000_000;
			T = table({
				table: `Delete${loadAsInstance}`,
				database: 'outOfOrderDelete',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'label', indexed: true },
				],
				audit: true,
			});
			T.loadAsInstance = loadAsInstance;
		});

		for (const [caseIndex, { name, writes, expected }] of cases.entries()) {
			for (const order of permutations(writes.map((_, index) => index))) {
				onRocksDB(`${name}: arrival ${order.join(',')}`, async () => {
					const id = `${caseIndex}-${order.join('-')}`;
					const timestamp = (nextTimestamp += 1000);
					for (const index of order) {
						const [method, value] = writes[index];
						if (method === 'delete') await T.delete(id, { timestamp: timestamp + index });
						else await T[method](id, structuredClone(value), { timestamp: timestamp + index });
					}
					const record = await T.get(id);
					const stored = T.primaryStore.getEntry(id)?.value;
					if (expected) {
						assert.deepStrictEqual({ ...record }, { id, ...expected });
						assert.deepStrictEqual({ ...stored }, { id, ...expected });
					} else {
						assert.equal(record, undefined);
						assert.equal(stored, undefined);
					}
					for (const label of ['orig', 'first', 'last', 'patched'])
						assert.strictEqual(
							(await idsWhere(T, 'label', label)).includes(id),
							expected?.label === label,
							`index entry for label=${label}`
						);
				});
			}
		}

		it('resolves addTo against no record on a deleted key and on a key that never existed', async () => {
			const timestamp = (nextTimestamp += 1000);
			await T.put('deleted-counter', { score: 100 }, { timestamp });
			await T.delete('deleted-counter', { timestamp: timestamp + 1 });
			for (const id of ['deleted-counter', 'absent-counter']) {
				await T.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
				assert.deepStrictEqual({ ...T.primaryStore.getEntry(id).value }, { id, score: 5 });
				await T.patch(id, { score: add(7) }, { timestamp: timestamp + 3 });
				assert.deepStrictEqual({ ...(await T.get(id)) }, { id, score: 12 });
			}
		});

		onRocksDB('logs the late delete as a bodiless delete and ignores its re-delivery', async () => {
			const id = 'redelivered';
			const timestamp = (nextTimestamp += 1000);
			await T.put(id, { score: 100, label: 'orig' }, { timestamp });
			await T.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
			await T.delete(id, { timestamp: timestamp + 1 });
			const logged = auditEntries(T, id).filter((entry) => entry.type === 'delete');
			assert.strictEqual(logged.length, 1);
			assert.strictEqual(logged[0].version, timestamp + 1);
			await T.put('in-order', { score: 1 }, { timestamp });
			await T.delete('in-order', { timestamp: timestamp + 1 });
			const [inOrder] = auditEntries(T, 'in-order').filter((entry) => entry.type === 'delete');
			assert.deepStrictEqual([...logged[0].getBinaryValue()], [...inOrder.getBinaryValue()]);
			assert.deepStrictEqual([...logged[0].getBinaryValue()], [0xc0]);
			const entry = T.primaryStore.getEntry(id);
			assert.strictEqual(entry.version, timestamp + 2);

			await T.delete(id, { timestamp: timestamp + 1 });
			assert.deepStrictEqual({ ...(await T.get(id)) }, { id, score: 5 });
			assert.strictEqual(auditEntries(T, id).filter((entry) => entry.type === 'delete').length, 1);
		});

		onRocksDB('still loses an older write that arrives after the late delete', async () => {
			const id = 'older-after';
			const timestamp = (nextTimestamp += 1000);
			await T.put(id, { score: 100, label: 'orig' }, { timestamp });
			await T.patch(id, { score: add(5) }, { timestamp: timestamp + 30 });
			await T.delete(id, { timestamp: timestamp + 20 });
			await T.patch(id, { label: 'older patch', score: add(1000) }, { timestamp: timestamp + 10 });
			await T.put(id, { label: 'older put', score: 7 }, { timestamp: timestamp + 5 });
			assert.deepStrictEqual({ ...(await T.get(id)) }, { id, score: 5 });
			assert.deepStrictEqual(await idsWhere(T, 'label', 'older patch'), []);
			assert.deepStrictEqual(await idsWhere(T, 'label', 'older put'), []);
		});

		onRocksDB('removes the record beneath a head that is newer only through a message', async () => {
			const id = 'message-head';
			const timestamp = (nextTimestamp += 1000);
			await T.put(id, { score: 100, label: 'orig' }, { timestamp });
			await T.publish(id, { notice: 'later' }, { timestamp: timestamp + 20 });
			await T.delete(id, { timestamp: timestamp + 10 });
			assert.equal(await T.get(id), undefined);
			assert.ok(!(await idsWhere(T, 'label', 'orig')).includes(id));
			const entry = T.primaryStore.getEntry(id);
			assert.equal(entry.value, null);
			assert.strictEqual(entry.version, timestamp + 20);

			await T.put(id, { label: 'older put' }, { timestamp: timestamp + 5 });
			await T.delete(id, { timestamp: timestamp + 10 });
			assert.equal(await T.get(id), undefined);
			assert.strictEqual(auditEntries(T, id).filter((logged) => logged.type === 'delete').length, 1);
			await T.patch(id, { score: add(5) }, { timestamp: timestamp + 30 });
			assert.deepStrictEqual({ ...(await T.get(id)) }, { id, score: 5 });
		});

		onRocksDB("applies a patch that shares the late delete's transaction", async () => {
			const id = 'delete-then-patch';
			const timestamp = (nextTimestamp += 1000);
			await T.put(id, { score: 100, label: 'orig' }, { timestamp });
			await T.patch(id, { score: add(5) }, { timestamp: timestamp + 20 });
			const context = { timestamp: timestamp + 10 };
			await transaction(context, async () => {
				await T.delete(id, context);
				await T.patch(id, { label: 'recreated', score: add(1) }, context);
			});
			assert.deepStrictEqual({ ...(await T.get(id)) }, { id, label: 'recreated', score: 6 });
			assert.deepStrictEqual(await idsWhere(T, 'label', 'recreated'), [id]);
		});

		onRocksDB('delivers the rebuilt record to a live subscriber', async () => {
			const id = 'subscribed';
			const timestamp = (nextTimestamp += 1000);
			await T.put(id, { score: 100, label: 'orig' }, { timestamp });
			await T.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
			const events = [];
			const subscription = await T.subscribe({ id, omitCurrent: true, listener: (event) => events.push(event) });
			try {
				await T.delete(id, { timestamp: timestamp + 1 });
				await waitFor(() => events.length > 0, { timeout: 5000, message: 'the late delete notified no one' });
				const [event] = events;
				assert.strictEqual(event.type, 'put');
				assert.deepStrictEqual({ ...event.value }, { id, score: 5 });
			} finally {
				subscription.end();
			}
		});

		onRocksDB('keeps the skip when the audit walk reaches its depth cap', async () => {
			const id = 'capped';
			const timestamp = (nextTimestamp += 100_000);
			nextTimestamp += 2000;
			await T.put(id, { label: 'orig' }, { timestamp });
			for (let i = 1; i <= 1010; i++) await T.patch(id, { seq: i }, { timestamp: timestamp + 10 + i });
			const originalWarn = logger.warn;
			const warnings = [];
			logger.warn = (message, detail) => warnings.push({ message, detail });
			try {
				await T.delete(id, { timestamp: timestamp + 5 });
			} finally {
				logger.warn = originalWarn;
			}
			assert(
				warnings.some(
					({ message, detail }) => /exceeded depth cap; skipping the late delete/.test(message) && detail?.id === id
				)
			);
			assert.deepStrictEqual({ ...(await T.get(id)) }, { id, label: 'orig', seq: 1010 });
			assert.strictEqual(auditEntries(T, id).filter((entry) => entry.type === 'delete').length, 0);
		});

		(isLMDB ? it : it.skip)('keeps the skip on LMDB', async () => {
			const id = 'lmdb';
			const timestamp = (nextTimestamp += 1000);
			await T.put(id, { score: 100, label: 'orig' }, { timestamp });
			await T.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
			await T.delete(id, { timestamp: timestamp + 1 });
			assert.deepStrictEqual({ ...(await T.get(id)) }, { id, score: 105, label: 'orig' });
			assert.strictEqual(auditEntries(T, id).filter((entry) => entry.type === 'delete').length, 0);
		});

		// The walk a late delete shares with a late full PUT; only LMDB lets a test rewrite an audit body.
		for (const [name, body, decoded] of [
			['scalar', [0x07], 7],
			['array', [0x91, 0x07], [7]],
		]) {
			(isLMDB ? it : it.skip)(`reads a newer patch body that decodes to a ${name} as missing history`, async () => {
				const id = `${name}-body`;
				const timestamp = (nextTimestamp += 1000);
				await T.put(id, { label: 'orig' }, { timestamp });
				await T.patch(id, { early: 'newer' }, { timestamp: timestamp + 10 });
				const key = T.primaryStore.getEntry(id).localTime;
				const entry = T.auditStore.get(key);
				const header = Buffer.from(entry.encoded.subarray(0, entry.encoded.length - entry.getBinaryValue().length));
				await T.auditStore.put(key, Buffer.concat([header, Buffer.from(body)]));
				assert.deepStrictEqual(T.auditStore.get(key).getValue(T.primaryStore), decoded);
				await T.put(id, { late: name }, { timestamp: timestamp + 5 });
				assert.deepStrictEqual({ ...(await T.get(id)) }, { id, label: 'orig', early: 'newer', late: name });
			});
		}

		it('keeps the skip on a table without an audit log', async () => {
			const NoAudit = table({
				table: `NoAudit${loadAsInstance}`,
				database: 'outOfOrderDelete',
				attributes: [{ name: 'id', isPrimaryKey: true }],
				audit: false,
			});
			NoAudit.loadAsInstance = loadAsInstance;
			const timestamp = (nextTimestamp += 1000);
			await NoAudit.put('kept', { score: 100 }, { timestamp });
			await NoAudit.patch('kept', { score: add(5) }, { timestamp: timestamp + 2 });
			await NoAudit.delete('kept', { timestamp: timestamp + 1 });
			assert.deepStrictEqual({ ...(await NoAudit.get('kept')) }, { id: 'kept', score: 105 });
		});

		describe('replicated writes', () => {
			let Replicated;
			before(function () {
				if (isLMDB) return this.skip();
				Replicated = table({
					table: `Replicated${loadAsInstance}`,
					database: 'outOfOrderDelete',
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'label', indexed: true },
						{ name: 'created', assignCreatedTime: true },
						{ name: 'updated', assignUpdatedTime: true },
					],
					audit: true,
				});
				Replicated.loadAsInstance = loadAsInstance;
			});

			// The bodies are what the writing node logged: its patches landed on the record the delete had
			// not reached yet, so they carry an updated time and no created time.
			const events = (id, timestamp) => [
				['put', 'delete-writer-a', { id, score: 100, label: 'orig', created: timestamp, updated: timestamp }],
				['delete', 'delete-writer-b'],
				['patch', 'delete-writer-a', { score: add(5), updated: timestamp + 2 }],
				['patch', 'delete-writer-a', { score: add(7), label: 'last', updated: timestamp + 3 }],
			];
			for (const order of permutations([0, 1, 2, 3])) {
				it(`rebuilds one record, created by the first patch to follow the delete: arrival ${order.join(',')}`, async () => {
					const id = `replicated-${order.join('-')}`;
					const timestamp = (nextTimestamp += 1000);
					const writes = events(id, timestamp);
					for (const index of order) {
						const [type, origin, value] = writes[index];
						await applyFrom(Replicated, origin, id, type, value, timestamp + index);
					}
					const { created, ...record } = await Replicated.get(id);
					assert.deepStrictEqual(record, { id, score: 12, label: 'last', updated: timestamp + 3 });
					const createdByNewer = order.indexOf(2) > order.indexOf(1) && order.indexOf(2) > order.indexOf(3);
					assert.strictEqual(created, timestamp + (createdByNewer ? 3 : 2));
					assert.deepStrictEqual(await idsWhere(Replicated, 'label', 'orig'), []);
				});
			}

			it("stamps a local late delete's rebuilt record from the patch that survives it", async () => {
				const id = 'local-times';
				const timestamp = (nextTimestamp += 1000);
				await Replicated.put(id, { score: 100, label: 'orig' }, { timestamp });
				await Replicated.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
				await Replicated.delete(id, { timestamp: timestamp + 1 });
				assert.deepStrictEqual(
					{ ...(await Replicated.get(id)) },
					{ id, score: 5, created: timestamp + 2, updated: timestamp + 2 }
				);
			});

			for (const order of permutations([0, 1, 2])) {
				it(`keeps the expiry the newest write carried: arrival ${order.join(',')}`, async () => {
					const id = `expiring-${order.join('-')}`;
					const timestamp = (nextTimestamp += 1000);
					const expiresAt = timestamp + 86_400_000;
					const writes = [
						['put', 'delete-writer-a', { id, score: 100 }, { expiresAt }],
						['delete', 'delete-writer-b'],
						['patch', 'delete-writer-a', { score: add(5) }, { expiresAt: expiresAt + 5000 }],
					];
					for (const index of order) {
						const [type, origin, value, extra] = writes[index];
						await applyFrom(Replicated, origin, id, type, value, timestamp + index, undefined, extra);
					}
					const entry = Replicated.primaryStore.getEntry(id);
					assert.strictEqual(entry.value.score, 5);
					assert.strictEqual(entry.expiresAt, expiresAt + 5000);
				});
			}

			for (const [name, patchLocalOnly, deleteLocalOnly] of [
				['a public delete keeps a local-only head local', true, false],
				['a local-only delete leaves a replicated head replicable', false, true],
			]) {
				it(`separates the rebuilt record's visibility from the delete's: ${name}`, async () => {
					const id = `visibility-${patchLocalOnly}`;
					const timestamp = (nextTimestamp += 1000);
					const local = (localOnly) => (localOnly ? { localOnly: true } : undefined);
					await applyFrom(Replicated, 'delete-writer-a', id, 'put', { id, score: 100 }, timestamp);
					const patch = { score: add(5) };
					await applyFrom(
						Replicated,
						'delete-writer-a',
						id,
						'patch',
						patch,
						timestamp + 2,
						undefined,
						local(patchLocalOnly)
					);
					await applyFrom(
						Replicated,
						'delete-writer-b',
						id,
						'delete',
						undefined,
						timestamp + 1,
						undefined,
						local(deleteLocalOnly)
					);
					const entry = Replicated.primaryStore.getEntry(id);
					assert.strictEqual(entry.value.score, 5);
					assert.strictEqual(Boolean(entry.metadataFlags & LOCAL_ONLY), patchLocalOnly, 'the rebuilt record');
					const [logged] = auditEntries(Replicated, id).filter((audited) => audited.type === 'delete');
					assert.strictEqual(Boolean(logged.extendedType & LOCAL_ONLY), deleteLocalOnly, 'the logged delete');
				});
			}
		});

		for (const [putLocalOnly, deleteLocalOnly] of [
			[false, true],
			[true, false],
		]) {
			onRocksDB(
				`gives the tombstone beneath a message the delete's visibility, as in-order apply does (local-only delete: ${deleteLocalOnly})`,
				async () => {
					const timestamp = (nextTimestamp += 1000);
					const apply = (id, type, offset, localOnly) => {
						const context = { timestamp: timestamp + offset };
						return transaction(context, async () => {
							const resource = await T.getResource(id, context);
							if (type === 'delete') await resource._writeDelete(id, { localOnly });
							else await resource._writeUpdate(id, { label: 'orig' }, true, { localOnly });
						});
					};
					for (const deleteArrivesLate of [false, true]) {
						const id = `tombstone-visibility-${deleteLocalOnly}-${deleteArrivesLate}`;
						await apply(id, 'put', 0, putLocalOnly);
						if (!deleteArrivesLate) await apply(id, 'delete', 10, deleteLocalOnly);
						await T.publish(id, { notice: 'later' }, { timestamp: timestamp + 20 });
						if (deleteArrivesLate) await apply(id, 'delete', 10, deleteLocalOnly);
						const entry = T.primaryStore.getEntry(id);
						assert.equal(entry.value, null, id);
						assert.strictEqual(entry.version, timestamp + 20, id);
						assert.strictEqual(Boolean(entry.metadataFlags & LOCAL_ONLY), deleteLocalOnly, id);
					}
				}
			);
		}

		describe('expiry and placement', () => {
			let Expiring, Placed;
			before(function () {
				if (isLMDB) return this.skip();
				Expiring = table({
					table: `Expiring${loadAsInstance}`,
					database: 'outOfOrderDelete',
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'until', expiresAt: true },
					],
					audit: true,
				});
				Expiring.loadAsInstance = loadAsInstance;
				Placed = table({
					table: `Placed${loadAsInstance}`,
					database: 'outOfOrderDelete',
					attributes: [{ name: 'id', isPrimaryKey: true }],
					audit: true,
				});
				Placed.loadAsInstance = loadAsInstance;
			});

			for (const order of permutations([0, 1, 2])) {
				it(`drops the deadline of an erased @expiresAt field: arrival ${order.join(',')}`, async () => {
					const id = `field-${order.join('-')}`;
					const timestamp = (nextTimestamp += 1000);
					const writes = [
						['put', { score: 100, until: timestamp + 86_400_000 }],
						['delete'],
						['patch', { score: add(5) }],
					];
					for (const index of order) {
						const [method, value] = writes[index];
						if (method === 'delete') await Expiring.delete(id, { timestamp: timestamp + index });
						else await Expiring[method](id, value, { timestamp: timestamp + index });
					}
					const entry = Expiring.primaryStore.getEntry(id);
					assert.deepStrictEqual({ ...entry.value }, { id, score: 5 });
					assert.equal(entry.expiresAt, undefined);
				});
			}

			// Not patch, put, delete: there the late PUT has already put its own deadline in place of the patch's.
			for (const order of permutations([0, 1, 2]).filter((order) => order.join('') !== '201')) {
				it(`keeps a deadline the surviving patch carried over an erased field's: arrival ${order.join(',')}`, async () => {
					const id = `carried-${order.join('-')}`;
					const timestamp = (nextTimestamp += 1000);
					const until = timestamp + 86_400_000;
					const writes = [
						['put', { id, score: 100, until }, { expiresAt: until }],
						['delete'],
						['patch', { score: add(5) }, { expiresAt: until + 5000 }],
					];
					for (const index of order) {
						const [type, value, extra] = writes[index];
						await applyFrom(Expiring, 'expiry-writer', id, type, value, timestamp + index, undefined, extra);
					}
					const entry = Expiring.primaryStore.getEntry(id);
					assert.deepStrictEqual({ ...entry.value }, { id, score: 5 });
					assert.strictEqual(entry.expiresAt, until + 5000);
				});
			}

			it('sends a late delete to the table source once and never the rebuilt record', async () => {
				const Sourced = table({
					table: `Sourced${loadAsInstance}`,
					database: 'outOfOrderDelete',
					attributes: [{ name: 'id', isPrimaryKey: true }],
					audit: true,
				});
				Sourced.loadAsInstance = loadAsInstance;
				const sent = [];
				Sourced.sourcedFrom({
					get() {},
					put: (id) => void sent.push(`put ${id}`),
					patch: (id) => void sent.push(`patch ${id}`),
					delete: (id) => void sent.push(`delete ${id}`),
				});
				const id = 'sourced';
				const timestamp = (nextTimestamp += 1000);
				await Sourced.put(id, { score: 100 }, { timestamp });
				await Sourced.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
				await Sourced.delete(id, { timestamp: timestamp + 1 });
				assert.deepStrictEqual(sent, ['put sourced', 'patch sourced', 'delete sourced']);
				assert.deepStrictEqual({ ...Sourced.primaryStore.getEntry(id).value }, { id, score: 5 });
			});

			it('keeps the skip for a record placed by a residency function', async () => {
				Placed.setResidency(() => [server.hostname, 'another-node']);
				try {
					const id = 'placed';
					const timestamp = (nextTimestamp += 1000);
					await Placed.put(id, { score: 100 }, { timestamp });
					await Placed.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
					assert.ok(Placed.primaryStore.getEntry(id).residencyId, 'premise: the record carries a residency');
					await Placed.delete(id, { timestamp: timestamp + 1 });
					assert.deepStrictEqual({ ...(await Placed.get(id)) }, { id, score: 105 });
				} finally {
					Placed.setResidency();
				}
			});

			it('checks @rowAccess against the removed row, not the record rebuilt from newer patches', async () => {
				const Scoped = table({
					table: `Scoped${loadAsInstance}`,
					database: 'outOfOrderDelete',
					audit: true,
					attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'ownerId', indexed: true }, { name: 'score' }],
				});
				Scoped.loadAsInstance = loadAsInstance;
				Scoped.setRowAccess({ read: 'ownerId==$user.id', write: 'ownerId==$user.id' });
				const scopedUser = (id) => ({
					username: `acme:${id}`,
					id,
					provider: 'acme',
					claims: {},
					_identityProvider: true,
					role: {},
				});
				const id = 'scoped-late-delete';
				const timestamp = (nextTimestamp += 1000);
				await Scoped.put(id, { ownerId: 'alice', score: 100 }, { timestamp });
				await Scoped.patch(id, { score: add(5) }, { timestamp: timestamp + 2 });
				await assert.rejects(
					() => Scoped.delete(id, { timestamp: timestamp + 1, user: scopedUser('bob') }),
					(error) => error.statusCode === 403
				);
				assert.deepStrictEqual({ ...Scoped.primaryStore.getEntry(id).value }, { id, ownerId: 'alice', score: 105 });
				await Scoped.delete(id, { timestamp: timestamp + 1, user: scopedUser('alice') });
				assert.deepStrictEqual({ ...Scoped.primaryStore.getEntry(id).value }, { id, score: 5 });
			});
		});

		describe('across a commit conflict retry', () => {
			before(function () {
				if (isLMDB) this.skip();
			});

			// Lets `concurrent` commit to the key the late delete has staged (a delete saves when it is added),
			// then commits the delete.
			async function lateDeleteAgainst(id, timestamp, concurrent) {
				let native, write;
				await applyFrom(T, 'retry-deleter', id, 'delete', undefined, timestamp + 1, async (txn) => {
					write = txn.writes.find((staged) => staged.key === id);
					native = txn.transaction;
					await concurrent();
				});
				assert.ok(native.retries > 0, 'RocksDB must detect and retry the real conflict');
				return write;
			}
			async function seed(id) {
				const timestamp = (nextTimestamp += 1000);
				await applyFrom(T, 'retry-writer', id, 'put', { id, score: 100, label: 'orig' }, timestamp);
				await applyFrom(T, 'retry-writer', id, 'patch', { score: add(5) }, timestamp + 2);
				return timestamp;
			}

			it('replays a newer patch that won the conflict', async () => {
				const id = 'retry-newer-patch';
				const timestamp = await seed(id);
				const write = await lateDeleteAgainst(id, timestamp, () =>
					applyFrom(T, 'retry-writer', id, 'patch', { score: add(7) }, timestamp + 3)
				);
				assert.ok(!write.skipped);
				assert.deepStrictEqual({ ...(await T.get(id)) }, { id, score: 12 });
				assert.ok(!(await idsWhere(T, 'label', 'orig')).includes(id));
				assert.strictEqual(auditEntries(T, id).filter((entry) => entry.type === 'delete').length, 1);
			});

			it('loses to a newer full PUT that won the conflict', async () => {
				const id = 'retry-newer-put';
				const timestamp = await seed(id);
				const write = await lateDeleteAgainst(id, timestamp, () =>
					applyFrom(T, 'retry-writer', id, 'put', { id, label: 'newest' }, timestamp + 3)
				);
				assert.ok(write.skipped);
				assert.deepStrictEqual({ ...(await T.get(id)) }, { id, label: 'newest' });
			});

			it('skips when a competing delivery committed the same delete', async () => {
				const id = 'retry-duplicate';
				const timestamp = await seed(id);
				const write = await lateDeleteAgainst(id, timestamp, () =>
					applyFrom(T, 'retry-deleter', id, 'delete', undefined, timestamp + 1)
				);
				assert.ok(write.skipped);
				assert.deepStrictEqual({ ...(await T.get(id)) }, { id, score: 5 });
			});
		});

		describe('crash replay', () => {
			let Replayed, replay;
			before(function () {
				if (isLMDB) return this.skip();
				const database = `outOfOrderDeleteReplay${loadAsInstance}`;
				Replayed = table({
					table: 'Replayed',
					database,
					attributes: [{ name: 'id', isPrimaryKey: true }],
					audit: true,
				});
				Replayed.loadAsInstance = loadAsInstance;
				let replayed = false;
				replay = () => {
					// a completed replay keeps its lock for the process; another crash would replay the same log again
					if (replayed) Replayed.primaryStore.rootStore.unlock('replayLogs');
					replayed = true;
					return replayLogs(Replayed.primaryStore.rootStore, databases[database], true);
				};
			});
			const stored = (id) => {
				const { value, version, nodeId, additionalAuditRefs } = Replayed.primaryStore.getEntry(id);
				return { value: value && { ...value }, version, nodeId, additionalAuditRefs };
			};

			for (const [name, newer] of [
				['rebuilt from a newer patch', ['patch', { score: add(5) }]],
				['removed beneath a newer message', ['message']],
			]) {
				it(`keeps a row ${name}, and restores one the crash lost`, async () => {
					const id = `replayed-${newer[0]}`;
					const timestamp = (nextTimestamp += 1000);
					await applyFrom(Replayed, 'replay-writer-a', id, 'put', { id, score: 100 }, timestamp);
					if (newer[0] === 'patch') await applyFrom(Replayed, 'replay-writer-a', id, 'patch', newer[1], timestamp + 2);
					else await Replayed.publish(id, { notice: 'later' }, { timestamp: timestamp + 2 });
					const beforeDelete = Replayed.primaryStore.getBinarySync(id);
					await applyFrom(Replayed, 'replay-writer-b', id, 'delete', undefined, timestamp + 1);
					const expected = stored(id);
					assert.deepStrictEqual(expected.value, newer[0] === 'patch' ? { id, score: 5 } : null);
					assert.strictEqual(expected.version, timestamp + 2);

					await replay();
					assert.deepStrictEqual(stored(id), expected, 'a row that holds the delete');

					// what a crash leaves when the log kept the delete and the store did not
					Replayed.primaryStore.putSync(id, asBinary(beforeDelete));
					assert.strictEqual(Replayed.primaryStore.getEntry(id).value.score, newer[0] === 'patch' ? 105 : 100);
					await replay();
					assert.deepStrictEqual(stored(id), expected, 'a row that lost the delete');
				});
			}
		});

		describe('blobs', () => {
			let Blobs, Sentinel;
			before(function () {
				if (isLMDB) return this.skip();
				const attributes = [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'payload', type: 'Blob' },
				];
				Blobs = table({ table: `Blobs${loadAsInstance}`, database: 'outOfOrderDelete', audit: true, attributes });
				Blobs.loadAsInstance = loadAsInstance;
				Sentinel = table({
					table: `BlobSentinel${loadAsInstance}`,
					database: 'outOfOrderDelete',
					audit: false,
					attributes,
				});
			});

			async function storedBlobPath(T, id) {
				const blob = (await T.get(id)).payload;
				assert.ok(getFileId(blob), 'must use a file-backed blob');
				return getFilePathForBlob(blob);
			}

			// A blob written and deleted after the delete under test: once it is gone, so is anything
			// the delete under test released.
			async function afterReclamation(check) {
				const blob = new Blob(['sentinel'.repeat(4096)]);
				await Sentinel.put('sentinel', { payload: blob });
				await isSaving(blob);
				const sentinelPath = await storedBlobPath(Sentinel, 'sentinel');
				await Sentinel.delete('sentinel');
				await waitFor(() => !existsSync(sentinelPath), {
					timeout: 5000,
					message: 'the reclamation sentinel was not deleted',
				});
				await check();
			}

			for (const patchesBlob of [false, true]) {
				it(`releases the pre-delete blob${patchesBlob ? ' and keeps the newer one' : ''}`, async () => {
					const id = `blob-${patchesBlob}`;
					const timestamp = (nextTimestamp += 1000);
					const original = new Blob(['original'.repeat(4096)]);
					await Blobs.put(id, { score: 100, payload: original }, { timestamp });
					await isSaving(original);
					const originalPath = await storedBlobPath(Blobs, id);
					const newerContent = 'newer'.repeat(4096);
					const newer = new Blob([newerContent]);
					const patch = patchesBlob ? { score: add(5), payload: newer } : { score: add(5) };
					await Blobs.patch(id, patch, { timestamp: timestamp + 2 });
					if (patchesBlob) await isSaving(newer);
					const newerPath = patchesBlob ? await storedBlobPath(Blobs, id) : undefined;
					setDeletionDelay(0);
					try {
						await Blobs.delete(id, { timestamp: timestamp + 1 });
						const record = await Blobs.get(id);
						assert.strictEqual(record.score, 5);
						const [logged] = auditEntries(Blobs, id).filter((entry) => entry.type === 'delete');
						assert.strictEqual(logged.extendedType & HAS_BLOBS, 0, 'the logged delete carries no blob');
						assert.strictEqual(
							Boolean(Blobs.primaryStore.getEntry(id).metadataFlags & HAS_BLOBS),
							patchesBlob,
							'the rebuilt row carries the blob the newer patch wrote'
						);
						await afterReclamation(async () => {
							assert.ok(!existsSync(originalPath), 'the pre-delete blob file is still there');
							if (!patchesBlob) return assert.equal(record.payload, undefined);
							assert.ok(existsSync(newerPath));
							assert.strictEqual(await record.payload.text(), newerContent);
						});
					} finally {
						setDeletionDelay(undefined);
					}
				});
			}
		});
	});
}
