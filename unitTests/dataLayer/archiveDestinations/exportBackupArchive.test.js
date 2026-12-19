'use strict';

const testUtils = require('../../testUtils');
testUtils.preTestPrep();

const assert = require('node:assert');
const { createHash, randomBytes } = require('node:crypto');
const { rmSync } = require('node:fs');
const { Readable } = require('node:stream');
const { CONFIG_PARAMS, SYSTEM_TABLE_NAMES } = require('#src/utility/hdbTerms');
const { closeDatabase, getDatabases, resetDatabases, resolveDatabasePath, table } = require('#src/resources/databases');
const { createBlob, getBlobPathsForDatabaseName } = require('#src/resources/blob');
const { setAnalyticsEnabled } = require('#src/resources/analytics/write');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { getOperationFunction, redactForOperationLog } = require('#src/server/serverHelpers/serverUtilities');
const jobs = require('#src/server/jobs/jobs');
const { backupDirForDatabase, exportBackupArchive, restoreBackup } = require('#src/dataLayer/rocksdbBackup');
const { exportBackupToDestination, sendBackupArchive } = require('#src/dataLayer/backupExport');
const { restoreBackupFromSource, stagePulledArchive } = require('#src/dataLayer/restorePull');
const { destinationAdapterFor, destinationFromCli } = require('#src/dataLayer/archiveDestinations/index');
const {
	MAX_ARCHIVE_BYTES,
	PART_TIERS,
	partSizeFor,
	uploadArchive,
} = require('#src/dataLayer/archiveDestinations/upload');
const { restoreReceiptPath } = require('#src/dataLayer/restoreReceipt');
const { restoringMarkerPath } = require('#src/dataLayer/restoreMarker');
const { HttpsGetError } = require('#src/utility/httpsGet');
const { redactArgsForTool } = require('#src/components/mcp/audit');
const env = require('#src/utility/environment/environmentManager');
const { waitFor } = require('../../waitFor.js');
const { installTestTransport, startDouble } = require('../archiveSources/archiveSourceFixtures.cjs');
const { objectStoreHandler } = require('./archiveDestinationFixtures.cjs');

const describeUnlessLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe;
const SU = { hdb_user: { username: 'admin', role: { permission: { super_user: true } } } };
const S3_SECRET = 'S3-SECRET-ACCESS-KEY-never-logged';
const S3_TOKEN = 'S3-SESSION-TOKEN-never-logged';
// the Azurite development account: a published key, so a test vector can name it
const AZURE_ACCOUNT_KEY = 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==';
const AZURE_SAS = 'sv=2023-11-03&sr=b&sp=cw&sig=AZURE-SAS-SIGNATURE%2Bnever%2Flogged';
const SECRETS = [S3_SECRET, S3_TOKEN, AZURE_ACCOUNT_KEY, 'AZURE-SAS-SIGNATURE', 'STORE-ERROR-BODY'];
const S3_KEY = 'nightly/a/../b//c d/ü%2F+x.tar.gz';
const AZURE_BLOB = 'nightly/ü €.tar.gz';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function assertNoSecret(value, label) {
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	for (const secret of SECRETS) assert.ok(!text.includes(secret), `${label} holds ${secret}`);
}

async function failureOf(promise) {
	try {
		await promise;
	} catch (error) {
		assertNoSecret(`${error.message} ${error.stack}`, 'the error');
		assert.strictEqual(error.cause, undefined);
		return error;
	}
	assert.fail('expected a failure');
}

describe('uploadArchive', function () {
	this.timeout(30000);
	const OPTIONS = {
		timeoutMs: 20000,
		idleTimeoutMs: 20000,
		retryBaseMs: 1,
		partSize: (number) => [8, 4][number - 1] ?? 4,
	};

	function fakeDestination(hooks = {}) {
		const calls = { parts: [], completed: 0, aborted: 0, begun: 0 };
		const adapter = {
			type: 'fake',
			describe: () => 'fake://destination',
			async begin(spec, scope) {
				calls.begun++;
				await hooks.begin?.();
				return {
					async putPart(partNumber, body) {
						await hooks.putPart?.(partNumber, body, scope);
						// the driver reuses its buffer, as a real request has sent it by now
						calls.parts[partNumber - 1] = Buffer.from(body);
					},
					async complete() {
						await hooks.complete?.(scope);
						calls.completed++;
					},
					async abort() {
						calls.aborted++;
						await hooks.abort?.();
					},
				};
			},
		};
		return { adapter, calls };
	}

	it('grows the part size so 10,000 parts hold the documented limit', function () {
		assert.strictEqual(partSizeFor(1), 16 * 1024 * 1024);
		assert.strictEqual(partSizeFor(2000), 16 * 1024 * 1024);
		assert.strictEqual(partSizeFor(2001), 64 * 1024 * 1024);
		assert.strictEqual(partSizeFor(5001), 128 * 1024 * 1024);
		assert.strictEqual(partSizeFor(10000), 128 * 1024 * 1024);
		assert.strictEqual(partSizeFor(10001), undefined);
		assert.strictEqual(PART_TIERS.at(-1).throughPart, 10000);
		assert.strictEqual(MAX_ARCHIVE_BYTES, (2000 * 16 + 3000 * 64 + 5000 * 128) * 1024 * 1024);
	});

	it('sends every byte once, in order, in parts of the scheduled sizes, and reports their hash', async function () {
		const data = randomBytes(19);
		const { adapter, calls } = fakeDestination();
		const progress = [];
		// chunk boundaries that straddle part boundaries
		const archive = Readable.from([data.subarray(0, 3), data.subarray(3, 13), data.subarray(13)]);
		const sent = await uploadArchive(adapter, {}, archive, { ...OPTIONS, onProgress: (p) => progress.push({ ...p }) });
		assert.deepStrictEqual(
			calls.parts.map((part) => part.length),
			[8, 4, 4, 3]
		);
		assert.ok(Buffer.concat(calls.parts).equals(data));
		assert.deepStrictEqual(sent, { bytes: 19, sha256: sha256(data), parts: 4 });
		assert.deepStrictEqual(progress.at(-1), { bytes_written: 19, parts: 4 });
		assert.strictEqual(calls.completed, 1);
		assert.strictEqual(calls.aborted, 0);
	});

	it('sends no empty last part when the archive ends on a part boundary', async function () {
		const { adapter, calls } = fakeDestination();
		const sent = await uploadArchive(adapter, {}, Readable.from([randomBytes(12)]), OPTIONS);
		assert.deepStrictEqual(
			calls.parts.map((part) => part.length),
			[8, 4]
		);
		assert.strictEqual(sent.parts, 2);
	});

	it('sends a part again after a 5xx, a 429 or a dropped connection, with the same bytes', async function () {
		const data = randomBytes(10);
		const failures = [
			new HttpsGetError(undefined, 503),
			new HttpsGetError(undefined, 429),
			Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
		];
		const attempts = [];
		const { adapter, calls } = fakeDestination({
			putPart(partNumber, body) {
				attempts.push([partNumber, Buffer.from(body)]);
				// part 1 fails twice, part 2 once
				if ((partNumber === 1 && attempts.length <= 2) || (partNumber === 2 && attempts.length === 4)) {
					throw failures.shift();
				}
			},
		});
		const sent = await uploadArchive(adapter, {}, Readable.from([data]), OPTIONS);
		assert.deepStrictEqual(
			attempts.map(([partNumber]) => partNumber),
			[1, 1, 1, 2, 2]
		);
		assert.ok(attempts[0][1].equals(attempts[2][1]));
		assert.ok(Buffer.concat(calls.parts).equals(data));
		assert.strictEqual(sent.sha256, sha256(data));
	});

	it('gives up on a part after three attempts, and at once on a refusal; either discards the upload', async function () {
		for (const [status, expectedAttempts, statusCode] of [
			[503, 3, 503],
			[403, 1, 400],
		]) {
			let attempts = 0;
			const { adapter, calls } = fakeDestination({
				putPart() {
					attempts++;
					throw new HttpsGetError(undefined, status);
				},
			});
			const archive = Readable.from([randomBytes(20)]);
			const failure = await failureOf(uploadArchive(adapter, {}, archive, OPTIONS));
			assert.strictEqual(failure.message, `Sending the archive to fake://destination failed: HTTP ${status}`);
			assert.strictEqual(failure.statusCode, statusCode);
			assert.strictEqual(attempts, expectedAttempts);
			assert.strictEqual(calls.completed, 0);
			assert.strictEqual(calls.aborted, 1);
			assert.ok(archive.destroyed);
		}
	});

	it('refuses an empty archive and one past the last part, publishing nothing', async function () {
		const empty = fakeDestination();
		const emptyFailure = await failureOf(uploadArchive(empty.adapter, {}, Readable.from([]), OPTIONS));
		assert.match(emptyFailure.message, /The archive was empty; nothing was written to fake:\/\/destination/);
		assert.deepStrictEqual([empty.calls.completed, empty.calls.aborted], [0, 1]);

		const large = fakeDestination();
		const largeFailure = await failureOf(
			uploadArchive(large.adapter, {}, Readable.from([randomBytes(9)]), {
				...OPTIONS,
				partSize: (number) => (number <= 2 ? 4 : undefined),
			})
		);
		assert.strictEqual(largeFailure.statusCode, 400);
		assert.match(largeFailure.message, /The archive is larger than/);
		assert.deepStrictEqual([large.calls.parts.length, large.calls.completed, large.calls.aborted], [2, 0, 1]);
	});

	it("fails with the archive's own error when the snapshot fails, and discards what was sent", async function () {
		const { adapter, calls } = fakeDestination();
		const snapshotError = new Error('snapshot failed');
		const archive = Readable.from(
			(async function* () {
				yield randomBytes(9);
				throw snapshotError;
			})()
		);
		await assert.rejects(uploadArchive(adapter, {}, archive, OPTIONS), (error) => error === snapshotError);
		assert.deepStrictEqual([calls.parts.length, calls.completed, calls.aborted], [1, 0, 1]);
	});

	it('fails at the deadline, with the store or the snapshot stalled, and destroys the archive', async function () {
		// as a request under the scope does, it ends when the scope does
		const stalled = (partNumber, body, scope) =>
			new Promise((resolve, reject) => scope.signal.addEventListener('abort', () => reject(scope.signal.reason)));
		const stalledStore = fakeDestination({ putPart: stalled });
		const archive = Readable.from([randomBytes(20)]);
		const storeFailure = await failureOf(
			uploadArchive(stalledStore.adapter, {}, archive, { ...OPTIONS, timeoutMs: 100 })
		);
		assert.match(storeFailure.message, /Sending the archive to fake:\/\/destination failed: /);
		assert.ok(archive.destroyed);
		assert.strictEqual(stalledStore.calls.aborted, 1);

		const idle = fakeDestination({ putPart: stalled });
		const idleFailure = await failureOf(
			uploadArchive(idle.adapter, {}, Readable.from([randomBytes(20)]), { ...OPTIONS, idleTimeoutMs: 100 })
		);
		assert.match(idleFailure.message, /failed: /);

		const stalledSnapshot = fakeDestination();
		const never = new Readable({ read() {} });
		// the idle window does not run while the snapshot is being read: only the deadline ends this
		const snapshotFailure = await failureOf(
			uploadArchive(stalledSnapshot.adapter, {}, never, { ...OPTIONS, idleTimeoutMs: 50, timeoutMs: 300 })
		);
		assert.match(snapshotFailure.message, /Sending the archive to fake:\/\/destination failed: /);
		assert.ok(never.destroyed);
		assert.strictEqual(stalledSnapshot.calls.aborted, 1);
	});

	it('reports a refused completion plainly, and an unanswered one as possibly complete', async function () {
		const exists = fakeDestination({
			complete() {
				throw new HttpsGetError('ALREADY_EXISTS');
			},
		});
		const existsFailure = await failureOf(uploadArchive(exists.adapter, {}, Readable.from([randomBytes(5)]), OPTIONS));
		assert.strictEqual(existsFailure.statusCode, 409);
		assert.match(existsFailure.message, /fake:\/\/destination already exists.*'overwrite': true/);
		assert.strictEqual(exists.calls.aborted, 1);

		const refused = fakeDestination({
			complete() {
				throw new HttpsGetError(undefined, 403);
			},
		});
		const refusedFailure = await failureOf(
			uploadArchive(refused.adapter, {}, Readable.from([randomBytes(5)]), OPTIONS)
		);
		assert.strictEqual(refusedFailure.message, 'Sending the archive to fake://destination failed: HTTP 403');

		for (const error of [
			new HttpsGetError(undefined, 500),
			Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
		]) {
			const unknown = fakeDestination({
				complete() {
					throw error;
				},
			});
			const unknownFailure = await failureOf(
				uploadArchive(unknown.adapter, {}, Readable.from([randomBytes(5)]), OPTIONS)
			);
			assert.match(unknownFailure.message, /the store may have completed the archive all the same/);
			assert.strictEqual(unknownFailure.statusCode, 503);
		}

		// a completion the bound cut off is as unknown as one the store dropped
		const stalled = fakeDestination({
			complete: (scope) =>
				new Promise((resolve, reject) => scope.signal.addEventListener('abort', () => reject(scope.signal.reason))),
		});
		const stalledFailure = await failureOf(
			uploadArchive(stalled.adapter, {}, Readable.from([randomBytes(5)]), { ...OPTIONS, commitTimeoutMs: 20 })
		);
		assert.match(stalledFailure.message, /failed: COMMIT_TIMEOUT; the store may have completed the archive/);
		assert.strictEqual(stalled.calls.aborted, 1);
	});

	it('keeps the upload failure when the discard fails too, and fails before sending when begin is refused', async function () {
		const { adapter, calls } = fakeDestination({
			putPart() {
				throw new HttpsGetError(undefined, 403);
			},
			abort() {
				throw new HttpsGetError(undefined, 500);
			},
		});
		const failure = await failureOf(uploadArchive(adapter, {}, Readable.from([randomBytes(20)]), OPTIONS));
		assert.match(failure.message, /HTTP 403$/);
		assert.strictEqual(calls.aborted, 1);

		const refused = fakeDestination({
			begin() {
				throw new HttpsGetError(undefined, 404);
			},
		});
		const archive = Readable.from([randomBytes(20)]);
		const beginFailure = await failureOf(uploadArchive(refused.adapter, {}, archive, OPTIONS));
		assert.match(beginFailure.message, /HTTP 404$/);
		assert.ok(archive.destroyed);
		assert.deepStrictEqual([refused.calls.parts.length, refused.calls.aborted], [0, 0]);
	});
});

describe('archive destinations', function () {
	this.timeout(60000);
	const OPTIONS = { timeoutMs: 30000, idleTimeoutMs: 30000, retryBaseMs: 1, partSize: () => 64 * 1024 };
	let double;
	let store;
	let restoreTransport;

	const destinations = {
		's3': (extra = {}) => ({
			type: 's3',
			bucket: 'backups',
			key: S3_KEY,
			region: 'us-east-1',
			endpoint: `https://s3.test.invalid:${double.port}`,
			credentials: { access_key_id: 'AKIDTEST', secret_access_key: S3_SECRET, session_token: S3_TOKEN },
			...extra,
		}),
		'azure': (extra = {}) => ({
			type: 'azure',
			account: 'acct',
			container: 'backups',
			blob: AZURE_BLOB,
			endpoint_suffix: 'test.invalid',
			credentials: { account_key: AZURE_ACCOUNT_KEY },
			...extra,
		}),
		'azure sas': (extra = {}) => ({
			type: 'azure',
			account: 'acct',
			container: 'backups',
			blob: 'data.tar.gz',
			endpoint_suffix: 'test.invalid',
			sas: `?${AZURE_SAS}`,
			...extra,
		}),
	};

	before(async function () {
		store = objectStoreHandler({
			s3: { secretAccessKey: S3_SECRET, region: 'us-east-1' },
			azure: { account: 'acct', accountKey: AZURE_ACCOUNT_KEY, sas: AZURE_SAS },
		});
		double = await startDouble(store.handler);
	});

	beforeEach(function () {
		const { state } = store;
		state.objects.clear();
		state.uploads.clear();
		state.blocks.clear();
		state.aborted.length = 0;
		state.rejected.length = 0;
		state.intercept = undefined;
		state.ignoresPreconditions = false;
		double.state.requests.length = 0;
		restoreTransport = installTestTransport({ ports: [double.port] });
	});

	afterEach(function () {
		restoreTransport?.();
		env.setProperty(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_ALLOWPRIVATENETWORKS, undefined);
	});

	after(async function () {
		await double?.close();
	});

	function send(destination, data, options = {}) {
		const adapter = destinationAdapterFor(destination);
		const { spec } = adapter.parse(destination);
		return uploadArchive(adapter, spec, Readable.from([data]), { ...OPTIONS, ...options });
	}

	const onlyObject = () => {
		assert.strictEqual(store.state.objects.size, 1);
		return [...store.state.objects.values()][0];
	};

	for (const name of Object.keys(destinations)) {
		describe(name, function () {
			it('writes the archive in parts under requests the store verifies, and nothing reads as an archive before the last', async function () {
				const data = randomBytes(64 * 1024 * 3 + 100);
				let seenBeforeCompletion = 0;
				store.state.intercept = () => void (seenBeforeCompletion += store.state.objects.size);
				const sent = await send(destinations[name](), data);
				assert.deepStrictEqual(store.state.rejected, []);
				assert.deepStrictEqual(sent, { bytes: data.length, sha256: sha256(data), parts: 4 });
				const object = onlyObject();
				assert.ok(object.body.equals(data));
				assert.strictEqual(object.parts, 4);
				assert.strictEqual(seenBeforeCompletion, 0);
				assert.strictEqual(store.state.uploads.size + store.state.blocks.size, 0);
				for (const request of double.state.requests) assert.strictEqual(request.clientCertificate, false);
			});

			it('refuses to replace an existing object unless told to', async function () {
				const first = randomBytes(1000);
				const second = randomBytes(2000);
				await send(destinations[name](), first);
				const failure = await failureOf(send(destinations[name](), second));
				assert.strictEqual(failure.statusCode, 409);
				// the S3 double has a custom endpoint, so Harper looks first; Azure refuses the block list
				assert.match(
					failure.message,
					name === 's3'
						? /already exists, so the archive was not written/
						: /already exists, so the store refused to complete the archive/
				);
				assert.ok(onlyObject().body.equals(first));
				assert.strictEqual(store.state.uploads.size, 0, 'the refused upload was discarded');
				await send(destinations[name]({ overwrite: true }), second);
				assert.ok(onlyObject().body.equals(second));
			});

			it('leaves no object when a part is refused or the connection drops, and says nothing the store said', async function () {
				for (const outcome of [403, 'destroy']) {
					let puts = 0;
					store.state.intercept = (req) => (req.method === 'PUT' && ++puts >= 2 ? outcome : undefined);
					const failure = await failureOf(send(destinations[name](), randomBytes(64 * 1024 * 3)));
					assert.match(failure.message, /^Sending the archive to (s3|azure):\/\/[^?]* failed: (HTTP 403|E[A-Z_]+)$/);
					assert.strictEqual(store.state.objects.size, 0);
					assert.strictEqual(store.state.uploads.size, 0, 'the upload was discarded');
					if (outcome === 'destroy') assert.ok(puts >= 4, 'the dropped part was sent again');
				}
			});

			it('sends a part again when the store answers 503 once', async function () {
				const data = randomBytes(64 * 1024 + 5);
				let failed = false;
				store.state.intercept = (req) => {
					if (req.method !== 'PUT' || failed) return undefined;
					failed = true;
					return 503;
				};
				const sent = await send(destinations[name](), data);
				assert.strictEqual(sent.sha256, sha256(data));
				assert.ok(onlyObject().body.equals(data));
			});

			it('persists and describes the destination without its credentials', function () {
				const destination = destinations[name]({ overwrite: true });
				const adapter = destinationAdapterFor(destination);
				const { spec, transient } = adapter.parse(destination);
				assert.strictEqual(transient.destination.type, destination.type);
				const persisted = adapter.persisted(spec);
				assertNoSecret(persisted, 'the persisted destination');
				assertNoSecret(adapter.describe(spec), 'the description');
				assert.strictEqual(persisted.overwrite, true);
				assert.strictEqual(persisted.credentials, undefined);
				assert.strictEqual(persisted.sas, undefined);
				assert.strictEqual(adapter.persisted(adapter.parse(destinations[name]()).spec).overwrite, undefined);
				// the row's form names the same destination the worker's credentials do
				assert.deepStrictEqual(
					adapter.persisted(adapter.parse(structuredClone(transient.destination)).spec),
					persisted
				);
			});

			it('refuses a private or loopback address before connecting', async function () {
				restoreTransport();
				restoreTransport = installTestTransport({ ports: [] });
				const before = double.state.tcpConnections ?? 0;
				const failure = await failureOf(send(destinations[name](), randomBytes(10)));
				assert.strictEqual(failure.statusCode, 400);
				assert.strictEqual(double.state.tcpConnections ?? 0, before);
			});
		});
	}

	it('reads its limits from storage.backupExport, falling back to the defaults', function () {
		const { exportPolicy } = require('#src/dataLayer/archiveDestinations/upload');
		assert.deepStrictEqual(exportPolicy(), {
			allowPrivateNetworks: false,
			timeoutMs: 24 * 3600_000,
			idleTimeoutMs: 60_000,
		});
		env.setProperty(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_ALLOWPRIVATENETWORKS, true);
		env.setProperty(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_TIMEOUT, '2h');
		env.setProperty(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_IDLETIMEOUT, 30);
		try {
			assert.deepStrictEqual(exportPolicy(), {
				allowPrivateNetworks: true,
				timeoutMs: 7200_000,
				idleTimeoutMs: 30_000,
			});
		} finally {
			env.setProperty(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_TIMEOUT, undefined);
			env.setProperty(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_IDLETIMEOUT, undefined);
		}
	});

	it('looks for the object itself on a store that may ignore the precondition, and refuses when it cannot look', async function () {
		const first = randomBytes(1000);
		await send(destinations.s3(), first);
		store.state.ignoresPreconditions = true;
		double.state.requests.length = 0;
		const failure = await failureOf(send(destinations.s3(), randomBytes(2000)));
		assert.strictEqual(failure.statusCode, 409);
		assert.match(failure.message, /already exists, so the archive was not written/);
		assert.deepStrictEqual(
			double.state.requests.map((request) => request.method),
			['HEAD'],
			'refused before anything was uploaded'
		);
		assert.ok(onlyObject().body.equals(first));

		// written while the upload ran
		store.state.objects.clear();
		store.state.intercept = (req) => {
			if (req.method === 'PUT') store.state.objects.set('/backups/late', { body: first, parts: 1, headers: {} });
			if (req.method === 'HEAD' && store.state.objects.size > 0) return 'found';
			return undefined;
		};
		const late = await failureOf(send(destinations.s3(), randomBytes(2000)));
		assert.strictEqual(late.statusCode, 409);
		assert.strictEqual(store.state.uploads.size, 0, 'the upload was discarded');

		// a look that fails before completion published nothing, and says so
		store.state.objects.clear();
		let looks = 0;
		store.state.intercept = (req) => (req.method === 'HEAD' && ++looks === 2 ? 503 : undefined);
		const unseen = await failureOf(send(destinations.s3(), randomBytes(2000)));
		assert.match(unseen.message, /failed: HTTP 503$/);
		assert.strictEqual(store.state.objects.size, 0);

		// write-only credentials cannot look: refused, unless the caller accepts a replacement
		store.state.objects.clear();
		store.state.intercept = (req) => (req.method === 'HEAD' ? 403 : undefined);
		const blind = await failureOf(send(destinations.s3(), randomBytes(2000)));
		assert.strictEqual(blind.statusCode, 400);
		assert.match(
			blind.message,
			/Could not check whether s3:\/\/backups\/.* already exists \(HTTP 403\).*'overwrite': true/
		);
		assert.strictEqual(store.state.uploads.size, 0);
		double.state.requests.length = 0;
		await send(destinations.s3({ overwrite: true }), first);
		assert.ok(!double.state.requests.some((request) => request.method === 'HEAD'));
		assert.ok(onlyObject().body.equals(first));
	});

	it('takes only a completion the store answered with the object as published', async function () {
		store.state.intercept = (req) => (req.method === 'POST' && req.url.includes('uploadId=') ? 'empty' : undefined);
		const failure = await failureOf(send(destinations.s3(), randomBytes(1000)));
		assert.match(failure.message, /the store may have completed the archive all the same/);
		assert.strictEqual(store.state.objects.size, 0);
	});

	it('reads an Azure precondition failure as an existing blob, and no other conflict', async function () {
		const blockList = (answer) => (req) => (req.url.includes('comp=blocklist') ? answer : undefined);
		store.state.intercept = blockList([412, 'ConditionNotMet']);
		const exists = await failureOf(send(destinations.azure(), randomBytes(1000)));
		assert.strictEqual(exists.statusCode, 409);
		assert.match(exists.message, /already exists, so the store refused to complete the archive/);

		store.state.intercept = blockList([409, 'LeaseIdMissing']);
		const leased = await failureOf(send(destinations.azure(), randomBytes(1000)));
		assert.match(leased.message, /^Sending the archive to azure:\/\/acct\/backups\/.* failed: HTTP 409$/);

		store.state.intercept = blockList([412, 'LeaseIdMissing']);
		const leasedBlob = await failureOf(send(destinations.azure(), randomBytes(1000)));
		assert.match(leasedBlob.message, /failed: HTTP 412$/);

		// with overwrite there is no condition to have failed
		store.state.intercept = blockList([412, 'ConditionNotMet']);
		const unconditional = await failureOf(send(destinations.azure({ overwrite: true }), randomBytes(1000)));
		assert.match(unconditional.message, /failed: HTTP 412$/);
	});

	it('asks S3 for the encryption the destination names, and discards the upload it started', async function () {
		await send(destinations.s3({ server_side_encryption: 'aws:kms', kms_key_id: 'alias/backups' }), randomBytes(50));
		const { headers } = onlyObject();
		assert.strictEqual(headers['x-amz-server-side-encryption'], 'aws:kms');
		assert.strictEqual(headers['x-amz-server-side-encryption-aws-kms-key-id'], 'alias/backups');
		store.state.objects.clear();
		await send(destinations.s3(), randomBytes(50));
		assert.strictEqual(onlyObject().headers['x-amz-server-side-encryption'], undefined);

		store.state.intercept = (req) => (req.method === 'PUT' ? 403 : undefined);
		await failureOf(send(destinations.s3({ overwrite: true }), randomBytes(50)));
		assert.deepStrictEqual(store.state.aborted.length, 1);
	});

	it('sends S3 parts with a signed payload hash and no checksum header an S3-compatible store may refuse', async function () {
		await send(destinations.s3(), randomBytes(70 * 1024));
		const parts = double.state.requests.filter((request) => request.method === 'PUT');
		assert.strictEqual(parts.length, 2);
		for (const { headers } of parts) {
			assert.match(headers['x-amz-content-sha256'], /^[0-9a-f]{64}$/);
			assert.deepStrictEqual(
				Object.keys(headers).filter((header) => header.startsWith('x-amz-checksum') || header === 'x-amz-trailer'),
				[]
			);
		}
	});

	it('stages Azure blocks under ids of one length that no other attempt would produce', async function () {
		const blockIds = [];
		store.state.intercept = (req) => {
			const id = new URL(req.url, 'https://x').searchParams.get('blockid');
			if (id) blockIds.push(Buffer.from(id, 'base64').toString());
		};
		await send(destinations.azure(), randomBytes(64 * 1024 * 2 + 1));
		await send(destinations.azure({ overwrite: true }), randomBytes(10));
		assert.strictEqual(blockIds.length, 4);
		assert.deepStrictEqual([...new Set(blockIds.map((id) => id.length))], [24]);
		assert.deepStrictEqual(
			blockIds.map((id) => id.slice(16)),
			['00000001', '00000002', '00000003', '00000001']
		);
		assert.strictEqual(blockIds[0].slice(0, 16), blockIds[1].slice(0, 16));
		assert.notStrictEqual(blockIds[0].slice(0, 16), blockIds[3].slice(0, 16));
	});

	it('refuses a malformed destination without quoting what it holds', function () {
		const refused = (destination, pattern) => {
			let failure;
			try {
				destinationAdapterFor(destination).parse(destination);
			} catch (error) {
				failure = error;
			}
			assert.ok(failure, `accepted ${JSON.stringify(Object.keys(destination ?? {}))}`);
			assert.strictEqual(failure.statusCode, 400);
			assert.match(failure.message, pattern);
			assertNoSecret(failure.message, 'the refusal');
		};
		refused(undefined, /'destination'/);
		refused({ type: 'url', url: 'https://host/x' }, /'destination.type' must be one of 'azure', 's3'/);
		refused({ ...destinations.s3(), overwrite: 'yes' }, /'destination.overwrite' must be a boolean/);
		refused({ ...destinations.s3(), server_side_encryption: 'DSSE' }, /server_side_encryption/);
		refused({ ...destinations.s3(), kms_key_id: 'alias/x' }, /kms_key_id/);
		refused({ ...destinations.s3(), kms_key_id: 'alias/x', server_side_encryption: 'AES256' }, /kms_key_id/);
		refused({ ...destinations.s3(), storage_class: 'GLACIER' }, /destination/);
		refused({ ...destinations.s3(), credentials: undefined }, /destination/);
		refused({ ...destinations.azure(), overwrite: 1 }, /'destination.overwrite' must be a boolean/);
		refused({ ...destinations.azure(), sas: `?${AZURE_SAS}` }, /destination/);
		refused({ ...destinations.azure(), server_side_encryption: 'AES256' }, /destination/);
	});

	it('builds a destination from a CLI URI, its credentials from the environment', function () {
		const s3Env = { HARPER_DESTINATION_ACCESS_KEY_ID: 'id', HARPER_DESTINATION_SECRET_ACCESS_KEY: 'sk' };
		assert.deepStrictEqual(
			destinationFromCli(
				's3://b/dir/k.tar.gz',
				{ region: 'auto', endpoint: 'https://r2.example', overwrite: true, server_side_encryption: 'AES256' },
				s3Env
			),
			{
				type: 's3',
				bucket: 'b',
				key: 'dir/k.tar.gz',
				region: 'auto',
				endpoint: 'https://r2.example',
				credentials: { access_key_id: 'id', secret_access_key: 'sk' },
				overwrite: true,
				server_side_encryption: 'AES256',
			}
		);
		// an argument the destination's type does not take is refused, as the operation refuses the field
		assert.throws(() => destinationFromCli('s3://b/k', { region: 'us-east-1', endpoint_suffix: 'x.example' }, s3Env), {
			statusCode: 400,
			message: 'endpoint_suffix= does not apply to an s3 destination',
		});
		assert.throws(
			() =>
				destinationFromCli(
					'azure://acct/c/b',
					{ server_side_encryption: 'AES256' },
					{ HARPER_DESTINATION_SAS: 'sv=1' }
				),
			{ statusCode: 400, message: 'server_side_encryption= does not apply to an azure destination' }
		);
		// a query would be recorded as part of the object's name
		for (const uri of ['s3://b/k.tar.gz?X-Amz-Signature=SECRET', 'azure://acct/c/b.tar.gz?sig=SECRET', 's3://b/k#x']) {
			assert.throws(
				() => destinationFromCli(uri, { region: 'us-east-1' }, { ...s3Env, HARPER_DESTINATION_SAS: 'sv=1' }),
				(error) =>
					error.statusCode === 400 && !error.message.includes('SECRET') && /no query or fragment/.test(error.message)
			);
		}
		// the pull's variables are another credential: an export never reads them
		assert.throws(
			() =>
				destinationFromCli(
					's3://b/k',
					{ region: 'us-east-1' },
					{ HARPER_SOURCE_ACCESS_KEY_ID: 'id', HARPER_SOURCE_SECRET_ACCESS_KEY: 'sk' }
				),
			{ statusCode: 400, message: /HARPER_DESTINATION_ACCESS_KEY_ID and HARPER_DESTINATION_SECRET_ACCESS_KEY/ }
		);
		assert.deepStrictEqual(
			destinationFromCli(
				'azure://acct/backups/dir/a b.tar.gz',
				{ overwrite: true },
				{ HARPER_DESTINATION_SAS: 'sv=1&sig=2' }
			),
			{
				type: 'azure',
				account: 'acct',
				container: 'backups',
				blob: 'dir/a b.tar.gz',
				sas: 'sv=1&sig=2',
				overwrite: true,
			}
		);
		assert.deepStrictEqual(
			destinationFromCli('azure://acct/backups/x.tar', {}, { HARPER_DESTINATION_ACCOUNT_KEY: 'a2V5' }),
			{ type: 'azure', account: 'acct', container: 'backups', blob: 'x.tar', credentials: { account_key: 'a2V5' } }
		);
		assert.strictEqual(destinationFromCli('https://host/archive.tar.gz', {}, s3Env), undefined);
		assert.strictEqual(destinationFromCli('/tmp/archive.tar.gz', {}, s3Env), undefined);
	});

	describeUnlessLmdb('export_backup_archive', function () {
		let sequence = 0;
		const databases = [];
		const jobIds = [];

		before(async function () {
			testUtils.setupTestDBPath();
			setMainIsWorker(true);
			setAnalyticsEnabled(false);
			await testUtils.ensureSystemTables();
		});

		after(async function () {
			setAnalyticsEnabled(true);
			const jobTable = getDatabases().system[SYSTEM_TABLE_NAMES.JOB_TABLE_NAME];
			for (const id of jobIds) await jobTable.delete(id).catch(() => {});
			for (const name of databases) {
				await closeDatabase(name).catch(() => {});
				const dir = resolveDatabasePath(name);
				rmSync(restoreReceiptPath(dir), { force: true });
				rmSync(restoringMarkerPath(dir), { force: true });
				for (const root of getBlobPathsForDatabaseName(name)) rmSync(root, { recursive: true, force: true });
				rmSync(backupDirForDatabase(name), { recursive: true, force: true });
			}
		});

		async function snapshot(Items) {
			const records = {};
			for await (const record of Items.search([])) {
				records[record.id] = {
					label: record.label,
					data: record.data ? Buffer.from(await record.data.arrayBuffer()).toString('base64') : undefined,
				};
			}
			return records;
		}

		async function seededDatabase() {
			const name = `export_archive_${process.pid}_${++sequence}`;
			databases.push(name);
			const Items = table({
				table: 'Items',
				database: name,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'label', indexed: true },
					{ name: 'data', type: 'Blob' },
				],
			});
			const data = await createBlob(randomBytes(20000));
			await Items.put({ id: 'a', label: 'exported', data });
			await data.written;
			await Items.put({ id: 'b', label: 'exported' });
			await Items.primaryStore.rootStore.flush();
			return { name, Items };
		}

		/** The request as the main thread admits it, its row created by the real addJob; resolves with what the job's worker is given. */
		async function admit(request) {
			const admitted = {};
			admitted.response = await exportBackupToDestination(request, async (json, transient, onWorkerExit) => {
				const { createdJob } = await jobs.addJob(json);
				jobIds.push(createdJob.id);
				[admitted.row] = await jobs.getJobById(createdJob.id);
				Object.assign(admitted, { queued: json, transient, release: onWorkerExit, jobId: createdJob.id });
				return { message: `Starting job with id ${createdJob.id}`, job_id: createdJob.id };
			});
			return admitted;
		}

		for (const name of ['s3', 'azure']) {
			it(`sends a database to ${name} that restore_backup_archive pulls back whole`, async function () {
				const { name: database, Items } = await seededDatabase();
				const exported = await snapshot(Items);
				const destination = destinations[name]();
				const { response, row, queued, transient, release, jobId } = await admit({
					...SU,
					operation: 'export_backup_archive',
					database,
					destination,
					unknown_field: S3_SECRET,
				});
				try {
					assertNoSecret(row, 'the job row');
					assertNoSecret(response, 'the response');
					assert.strictEqual(row.request.destination, undefined);
					assert.strictEqual(row.type, 'export_backup_archive');
					assert.match(response.exporting_to, name === 's3' ? /^s3:\/\/backups\// : /^azure:\/\/acct\/backups\//);
					assert.strictEqual(response.job_id, jobId);

					const result = await sendBackupArchive(queued, structuredClone(transient), jobId);
					assertNoSecret(result, 'the job result');
					assert.deepStrictEqual(store.state.rejected, []);
					const object = onlyObject();
					assert.deepStrictEqual(result, {
						database,
						destination: response.exporting_to,
						bytes: object.body.length,
						sha256: sha256(object.body),
						gzip: true,
						blobs: true,
					});
					const [recorded] = await jobs.getJobById(jobId);
					assert.deepStrictEqual(recorded.progress, { bytes_written: object.body.length, parts: 1 });
				} finally {
					release();
				}

				await Items.delete('b');
				await Items.put({ id: 'only-live', label: 'live' });
				await Items.primaryStore.rootStore.flush();
				const { overwrite: _overwrite, ...source } = destination;
				const result = (await jobs.getJobById(jobId))[0];
				assert.ok(result);
				let pull;
				let pulled;
				await restoreBackupFromSource(
					{ ...SU, operation: 'restore_backup', database, source, sha256: sha256(onlyObject().body) },
					async (json, credential) => {
						const { createdJob } = await jobs.addJob(json);
						jobIds.push(createdJob.id);
						pull = json;
						pulled = credential;
						return { message: '', job_id: createdJob.id };
					}
				);
				const stagingId = await stagePulledArchive(pull, structuredClone(pulled));
				const staged = { ...pull, staging_id: stagingId };
				delete staged.archive_source;
				await restoreBackup(staged);
				resetDatabases();
				assert.deepStrictEqual(await snapshot(getDatabases()[database].Items), exported);
			});
		}

		it('sends an uncompressed, engine-only archive when asked', async function () {
			const { name: database } = await seededDatabase();
			const { queued, transient, release } = await admit({
				...SU,
				operation: 'export_backup_archive',
				database,
				gzip: false,
				exclude_blobs: true,
				destination: destinations.azure(),
			});
			try {
				const result = await sendBackupArchive(queued, structuredClone(transient));
				assert.strictEqual(result.gzip, false);
				assert.strictEqual(result.blobs, false);
				const { body } = onlyObject();
				assert.notDeepStrictEqual([body[0], body[1]], [0x1f, 0x8b], 'not gzip');
				assert.strictEqual(body.subarray(257, 262).toString(), 'ustar');
			} finally {
				release();
			}
		});

		it('admits one export at a time, until its worker exits or its job fails to start', async function () {
			const { name: database } = await seededDatabase();
			const request = () => ({ ...SU, operation: 'export_backup_archive', database, destination: destinations.s3() });
			const first = await admit(request());
			await assert.rejects(admit(request()), { statusCode: 409, message: /already running on this instance/ });
			first.release();
			const second = await admit(request());
			second.release();
			// a release that arrives late must not free a later export's reservation
			const third = await admit(request());
			second.release();
			await assert.rejects(admit(request()), { statusCode: 409 });
			third.release();

			const notStarted = new Error('no worker');
			await assert.rejects(
				exportBackupToDestination(request(), async () => {
					throw notStarted;
				}),
				(error) => error === notStarted
			);
			(await admit(request())).release();
		});

		it('refuses a request it cannot run before taking the reservation or creating a job', async function () {
			const { name: database } = await seededDatabase();
			const destination = destinations.s3();
			const refused = async (request, expected) => {
				let executed = false;
				await assert.rejects(
					exportBackupToDestination({ operation: 'export_backup_archive', ...request }, async () => {
						executed = true;
						return { message: '', job_id: 'x' };
					}),
					(error) => {
						assertNoSecret(error.message, 'the refusal');
						assert.strictEqual(error.statusCode, expected.statusCode);
						assert.match(error.message, expected.message);
						return true;
					}
				);
				assert.strictEqual(executed, false);
			};
			await refused(
				{ hdb_user: { username: 'reader', role: { permission: { super_user: false } } }, database, destination },
				{ statusCode: 403, message: /restricted to super_user roles/ }
			);
			await refused({ ...SU, database: 'system', destination }, { statusCode: 400, message: /'system' database/ });
			await refused({ ...SU, database, table: 'Items', destination }, { statusCode: 400, message: /whole database/ });
			await refused(
				{ ...SU, database, tables: ['Items'], destination },
				{ statusCode: 400, message: /whole database/ }
			);
			await refused(
				{ ...SU, database, gzip: 'yes', destination },
				{ statusCode: 400, message: /'gzip' must be a boolean/ }
			);
			await refused(
				{ ...SU, database, exclude_blobs: 1, destination },
				{ statusCode: 400, message: /'exclude_blobs' must be a boolean/ }
			);
			await refused(
				{ ...SU, database: 'no_such_database', destination },
				{ statusCode: 404, message: /no_such_database/ }
			);
			await refused({ ...SU, database }, { statusCode: 400, message: /'destination'/ });
			await refused(
				{ ...SU, database, destination: { ...destination, credentials: { access_key_id: 'AKIDTEST' } } },
				{ statusCode: 400, message: /destination/ }
			);
			// nothing above left a reservation behind
			(await admit({ ...SU, operation: 'export_backup_archive', database, destination })).release();
		});

		it('refuses archive_destination from a client, and keeps a destination out of the logs', async function () {
			const { operation_function, job_operation_function } = getOperationFunction({
				operation: 'export_backup_archive',
			});
			assert.strictEqual(job_operation_function, exportBackupArchive);
			await assert.rejects(
				operation_function({ ...SU, operation: 'export_backup_archive', archive_destination: { type: 's3' } }),
				{ statusCode: 400, message: /'archive_destination' is set by the server/ }
			);
			for (const redact of [
				(body) => redactForOperationLog(body),
				(body) => redactArgsForTool(body, 'export_backup_archive'),
			]) {
				const logged = redact({
					operation: 'export_backup_archive',
					database: 'data',
					destination: destinations.s3(),
					archive_destination: destinations['azure sas'](),
				});
				assertNoSecret(logged, 'the logged request');
				assert.strictEqual(logged.database, 'data');
			}
		});

		it('fails closed in a worker that was not handed the destination, or was handed another', async function () {
			const { name: database } = await seededDatabase();
			const { queued, transient, release } = await admit({
				...SU,
				operation: 'export_backup_archive',
				database,
				destination: destinations.s3(),
			});
			release();
			await assert.rejects(sendBackupArchive(queued, undefined), {
				statusCode: 500,
				message: /holds no credentials for its s3 destination.*send the export again/,
			});
			const other = structuredClone(transient);
			other.destination.key = 'another/key.tar.gz';
			await assert.rejects(sendBackupArchive(queued, other), { message: /credentials of a different destination/ });
			const replacing = structuredClone(transient);
			replacing.destination.overwrite = true;
			await assert.rejects(sendBackupArchive(queued, replacing), { message: /credentials of a different destination/ });
			await assert.rejects(sendBackupArchive({ ...queued, archive_destination: undefined }, transient), {
				statusCode: 400,
			});
			assert.strictEqual(double.state.requests.length, 0);
			assert.strictEqual(store.state.objects.size, 0);
		});

		it('fails the job with a scrubbed error and no object when the store refuses the upload', async function () {
			const { name: database } = await seededDatabase();
			const { queued, transient, release, jobId } = await admit({
				...SU,
				operation: 'export_backup_archive',
				database,
				destination: destinations.s3(),
			});
			try {
				store.state.intercept = (req) => (req.method === 'PUT' ? 403 : undefined);
				const failure = await failureOf(sendBackupArchive(queued, structuredClone(transient), jobId));
				assert.match(failure.message, /^Sending the archive to s3:\/\/backups\/.* failed: HTTP 403$/);
				assert.strictEqual(store.state.objects.size, 0);
				assert.strictEqual(store.state.uploads.size, 0);
				// the database is still readable: the snapshot was let go
				await waitFor(() => getDatabases()[database].Items !== undefined);
			} finally {
				release();
			}
		});
	});
});
