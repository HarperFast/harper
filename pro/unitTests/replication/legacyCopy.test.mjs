import assert from 'node:assert';
import { requiresLegacyCopyVerification, verifyLegacyCopyBaseline } from '#src/pro/replication/legacyCopy';
import { LOCAL_ONLY } from '../../../dist/resources/auditStore.js';

describe('base-copy peer safety', () => {
	it('accepts safeCopyAudit without probing the peer', async () => {
		assert.strictEqual(await requiresLegacyCopyVerification(1, () => assert.fail('unexpected version probe')), false);
	});
	for (const version of ['5.0.0', '5.2.15', '5.3.1', 'v5.3.1', '5.0.0-alpha', '5.9.0-beta.2+build.3']) {
		it(`accepts a peer reporting ${version} without the capability`, async () => {
			const result = await requiresLegacyCopyVerification(0, async (operation, timeoutMs) => {
				assert.deepStrictEqual(operation, { operation: 'registration_info' });
				assert.strictEqual(timeoutMs, 30_000);
				return { version };
			});
			assert.strictEqual(result, false);
		});
	}
	for (const version of [
		'4.3.7',
		'v4.9.9',
		'6.0.0',
		'5',
		'5.x',
		'release 5.3.1',
		'5.3.1 trailing',
		5,
		{},
		null,
		undefined,
	]) {
		it(`requires baseline verification for version ${JSON.stringify(version)}`, async () => {
			assert.strictEqual(await requiresLegacyCopyVerification(0, async () => ({ version })), true);
		});
	}
	it('requires verification for a missing response', async () => {
		assert.strictEqual(await requiresLegacyCopyVerification(0, async () => undefined), true);
	});
	it('requires verification when the bounded operation rejects', async () => {
		const error = new Error('registration_info timed out');
		let probeError;
		assert.strictEqual(
			await requiresLegacyCopyVerification(
				0,
				async () => {
					throw error;
				},
				(error) => {
					probeError = error;
				}
			),
			true
		);
		assert.strictEqual(probeError, error);
	});
	it('requires verification when issuing the operation throws synchronously', async () => {
		assert.strictEqual(
			await requiresLegacyCopyVerification(0, () => {
				throw new Error('connection closed');
			}),
			true
		);
	});
});
let nextPeer = 0;
function fixture(entries, remoteEntries = entries) {
	// Real getRange({ versions: true }) reports a live row's value; only a tombstone omits it.
	// Fill that in by default so a test only has to say `value: null` when it means a tombstone.
	// Mutated in place (not replaced) so a test that mutates its own `entries` array — simulating a
	// concurrent write racing the verification RPCs — stays visible to the fixture's live store.
	for (const entry of entries) if (!('value' in entry)) entry.value = 'v';
	const rows = new Map(remoteEntries.map((entry) => [entry.key, entry.version]));
	const requests = [];
	const options = {
		peerName: `legacy-unit-${nextPeer++}`,
		databaseName: 'data',
		tables: {
			test: {
				primaryStore: {
					getRange({ snapshot }) {
						return (snapshot ? entries.slice() : entries).values();
					},
					getEntry(key) {
						return entries.find((entry) => entry.key === key);
					},
				},
			},
		},
		isClosed: () => false,
		async request(operation) {
			requests.push(operation);
			if (operation.operation === 'describe_table')
				return {
					hash_attribute: 'id',
					attributes: [{ attribute: '__updatedtime__' }],
				};
			assert.strictEqual(operation.operation, 'search_by_id');
			assert.deepStrictEqual(operation.get_attributes, ['id', '__updatedtime__']);
			assert.ok(operation.ids.length <= 256);
			return {
				results: operation.ids.filter((key) => rows.has(key)).map((id) => ({ id, __updatedtime__: rows.get(id) })),
			};
		},
	};
	return { options, requests, rows };
}

describe('legacy existing-baseline verification', () => {
	it('verifies every key in bounded projections, accepting newer remote records', async () => {
		const entries = Array.from({ length: 600 }, (_, key) => ({ key, version: key + 10 }));
		const { options, requests } = fixture(
			entries,
			entries.map((entry) => ({ ...entry, version: entry.version + 1 }))
		);
		await verifyLegacyCopyBaseline(options);
		assert.strictEqual(requests.filter((operation) => operation.operation === 'search_by_id').length, 3);
		assert.strictEqual(requests.flatMap((operation) => operation.ids ?? []).length, 600);
	});
	it('accepts a current-build describe_table response, which reports primary_key rather than hash_attribute', async () => {
		const entries = [{ key: 'k', version: 10 }];
		const { options, requests } = fixture(entries);
		const request = options.request;
		options.request = async (operation) => {
			if (operation.operation !== 'describe_table') return request(operation);
			return { primary_key: 'id', attributes: [{ attribute: '__updatedtime__' }] };
		};
		await verifyLegacyCopyBaseline(options);
		assert.strictEqual(requests.filter((operation) => operation.operation === 'search_by_id').length, 1);
	});
	it('pins later tables before a peer request can race concurrent inserts and updates', async () => {
		const entries = [{ key: 'old', version: 10 }];
		const { options, requests } = fixture(entries);
		options.tables.later = options.tables.test;
		const request = options.request;
		options.request = async (operation) => {
			entries[0] = { key: 'old', version: 20 };
			entries.push({ key: 'concurrent', version: 30 });
			return request(operation);
		};
		await verifyLegacyCopyBaseline(options);
		assert.deepStrictEqual(
			requests.filter((request) => request.ids).map((request) => request.ids),
			[['old'], ['old']]
		);
	});
	it('rejects missing, older and unverifiable versions instead of acknowledging an incomplete baseline', async () => {
		for (const remote of [[], [{ key: 'k', version: 9 }], [{ key: 'k', version: NaN }]]) {
			await assert.rejects(
				verifyLegacyCopyBaseline(fixture([{ key: 'k', version: 10 }], remote).options),
				/Historical restoration/
			);
		}
	});
	it('checks the previously missing row first on reconnect, then recovers when that row is present', async () => {
		const entries = Array.from({ length: 600 }, (_, key) => ({ key, version: 10 }));
		const { options, requests, rows } = fixture(entries, entries.slice(0, -1));
		await assert.rejects(verifyLegacyCopyBaseline(options), /Historical restoration/);
		requests.length = 0;
		await assert.rejects(verifyLegacyCopyBaseline(options), /Historical restoration/);
		assert.deepStrictEqual(requests[1].ids, [599]);
		rows.set(599, 10);
		await verifyLegacyCopyBaseline(options);
	});
	it('does not verify local-only records or empty tables', async () => {
		const { options, requests } = fixture([{ key: 'private', version: 10, metadataFlags: LOCAL_ONLY }], []);
		await verifyLegacyCopyBaseline(options);
		assert.strictEqual(requests.length, 0);
	});
	it('passes a tombstone when the peer already lacks the row: both sides agree it is gone', async () => {
		const { options, requests } = fixture([{ key: 'deleted', version: 10, value: null }], []);
		await verifyLegacyCopyBaseline(options);
		assert.deepStrictEqual(
			requests.filter((request) => request.ids).flatMap((request) => request.ids),
			['deleted']
		);
	});
	it('passes a tombstone when the peer already caught up to or past the delete', async () => {
		const { options } = fixture([{ key: 'deleted', version: 10, value: null }], [{ key: 'deleted', version: 15 }]);
		await verifyLegacyCopyBaseline(options);
	});
	it('fails closed on a tombstone when the peer still holds an older live copy: it never received the delete', async () => {
		await assert.rejects(
			verifyLegacyCopyBaseline(
				fixture([{ key: 'deleted', version: 10, value: null }], [{ key: 'deleted', version: 5 }]).options
			),
			/Historical restoration/
		);
	});
	it('fails closed on a tombstone when the peer has a row but its timestamp is unusable', async () => {
		const { options } = fixture([{ key: 'deleted', version: 10, value: null }], []);
		options.request = async (operation) => {
			if (operation.operation === 'describe_table')
				return { hash_attribute: 'id', attributes: [{ attribute: '__updatedtime__' }] };
			return { results: [{ id: 'deleted', __updatedtime__: NaN }] };
		};
		await assert.rejects(verifyLegacyCopyBaseline(options), /Historical restoration/);
	});
	it('does not misread a tombstone as ineligible when it is the first entry of a table', async () => {
		const entries = [
			{ key: 'deleted', version: 10, value: null },
			{ key: 'live', version: 10 },
		];
		const { options, requests } = fixture(entries, [{ key: 'live', version: 10 }]);
		await verifyLegacyCopyBaseline(options);
		assert.deepStrictEqual(
			requests
				.filter((request) => request.ids)
				.flatMap((request) => request.ids)
				.sort(),
			['deleted', 'live']
		);
	});
	it('routes the failed-key memo recheck through the same tombstone rule as the main scan', async () => {
		const entries = [{ key: 'deleted', version: 10, value: null }];
		const { options, rows } = fixture(entries, [{ key: 'deleted', version: 5 }]);
		await assert.rejects(verifyLegacyCopyBaseline(options), /Historical restoration/);
		rows.set('deleted', 15);
		await verifyLegacyCopyBaseline(options);
	});
	it('stops verification when the connection closes during a request', async () => {
		const { options, requests } = fixture([{ key: 'k', version: 10 }]);
		options.isClosed = () => requests.length > 0;
		await assert.rejects(verifyLegacyCopyBaseline(options), /Connection closed/);
		assert.strictEqual(requests.length, 1);
	});
	it('rejects a timestamp projection that cannot prove the stored version', async () => {
		const { options } = fixture([{ key: 'k', version: 10 }]);
		options.request = async () => ({
			hash_attribute: 'id',
			attributes: [{ attribute: 'updatedAt', assigned_updated_time: true, type: 'Date' }],
		});
		await assert.rejects(verifyLegacyCopyBaseline(options), /numeric update timestamps/);
	});
});
