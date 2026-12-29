'use strict';

const testUtils = require('../../testUtils');
testUtils.preTestPrep();

const assert = require('node:assert');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { CONFIG_PARAMS, SYSTEM_TABLE_NAMES } = require('#src/utility/hdbTerms');
const { closeDatabase, getDatabases, resetDatabases, resolveDatabasePath, table } = require('#src/resources/databases');
const { createBlob, getBlobPathsForDatabaseName } = require('#src/resources/blob');
const { setAnalyticsEnabled } = require('#src/resources/analytics/write');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { getOperationFunction, redactForOperationLog } = require('#src/server/serverHelpers/serverUtilities');
const jobs = require('#src/server/jobs/jobs');
const {
	backupDirForDatabase,
	createBackupStream,
	restoreBackup,
	validateRestoreBackup,
} = require('#src/dataLayer/rocksdbBackup');
const { restoreBackupFromSource, stagePulledArchive } = require('#src/dataLayer/restorePull');
const { readStagedRecord, stagingDirFor, STAGED_SUFFIX } = require('#src/dataLayer/archiveStaging');
const { extractionLockPath } = require('#src/dataLayer/archiveExtractionLock');
const { openArchiveFeed, sourceFailure } = require('#src/dataLayer/archiveSources/feed');
const { MissingAwsSdkError } = require('#src/utility/AWS/awsSdkLoader');
const { AcquisitionScope } = require('#src/dataLayer/archiveSources/scope');
const { blobPath, sharedKeyAuthorization } = require('#src/dataLayer/archiveSources/azure');
const { sourceFromCli } = require('#src/dataLayer/archiveSources/index');
const { readRestoreReceipt, restoreReceiptPath } = require('#src/dataLayer/restoreReceipt');
const { restoringMarkerPath } = require('#src/dataLayer/restoreMarker');
const env = require('#src/utility/environment/environmentManager');
const { waitFor } = require('../../waitFor.js');
const { installTestTransport, startDouble, verifySharedKey, verifySigV4 } = require('./archiveSourceFixtures.cjs');

const describeUnlessLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe;
const SU = { hdb_user: { username: 'admin', role: { permission: { super_user: true } } } };
const BLOB_BYTES = 20000;
const S3_SECRET = 'S3-SECRET-ACCESS-KEY-never-logged';
const S3_TOKEN = 'S3-SESSION-TOKEN-never-logged';
// the Azurite development account: a published key, so a test vector can name it
const AZURE_ACCOUNT_KEY = 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==';
const AZURE_SAS = 'sv=2023-11-03&sr=b&sp=r&sig=AZURE-SAS-SIGNATURE%2Bnever%2Flogged';
const URL_BEARER = 'URL-BEARER-IN-PATH-never-logged';
const URL_SIGNATURE = 'URL-SIGNATURE-never-logged';
const SECRETS = [S3_SECRET, S3_TOKEN, AZURE_ACCOUNT_KEY, 'AZURE-SAS-SIGNATURE', URL_BEARER, URL_SIGNATURE];

function assertNoSecret(value, label) {
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	for (const secret of SECRETS) assert.ok(!text.includes(secret), `${label} holds ${secret}`);
}

describeUnlessLmdb('restore_backup_archive pulling from a source', function () {
	this.timeout(180000);
	let sequence = 0;
	const databases = [];
	const jobIds = [];
	let double;
	let elsewhere;
	let restoreTransport;
	let route = () => {};

	before(async function () {
		testUtils.setupTestDBPath();
		setMainIsWorker(true);
		setAnalyticsEnabled(false);
		await testUtils.ensureSystemTables();
		double = await startDouble((req, res, state) => route(req, res, state));
		elsewhere = await startDouble((req, res) => res.writeHead(500).end());
	});

	beforeEach(function () {
		double.state.requests.length = 0;
		double.state.connections = 0;
		restoreTransport = installTestTransport({ ports: [double.port, elsewhere.port] });
	});

	afterEach(function () {
		restoreTransport?.();
		env.setProperty(CONFIG_PARAMS.STORAGE_RESTOREPULL_TIMEOUT, undefined);
		env.setProperty(CONFIG_PARAMS.STORAGE_RESTOREPULL_IDLETIMEOUT, undefined);
		assert.strictEqual(existsSync(extractionLockPath()), false, 'every extraction released its lock');
	});

	after(async function () {
		setAnalyticsEnabled(true);
		await double?.close();
		await elsewhere?.close();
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
		const name = `restore_pull_${process.pid}_${++sequence}`;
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
		const data = await createBlob(randomBytes(BLOB_BYTES));
		await Items.put({ id: 'a', label: 'archived', data });
		await data.written;
		await Items.put({ id: 'only-in-archive', label: 'archived' });
		await Items.primaryStore.rootStore.flush();
		const archived = await snapshot(Items);
		const chunks = [];
		for await (const chunk of createBackupStream(Items.primaryStore.rootStore, name, true, false)) chunks.push(chunk);
		await Items.delete('only-in-archive');
		await Items.put({ id: 'only-live', label: 'live' });
		await Items.primaryStore.rootStore.flush();
		return { name, dir: resolveDatabasePath(name), archive: Buffer.concat(chunks), archived };
	}

	function loadedItems(name) {
		resetDatabases();
		return getDatabases()[name]?.Items;
	}

	function stagingLeft(name) {
		const roots = [resolveDatabasePath(name), ...getBlobPathsForDatabaseName(name)];
		return roots.flatMap((root) => {
			const parent = dirname(root);
			return existsSync(parent) ? readdirSync(parent).filter((entry) => entry.includes(STAGED_SUFFIX)) : [];
		});
	}

	/**
	 * The request as the main thread admits it, with the job row created by the real addJob, then the job as
	 * its first worker runs it: stage with the transient source, then restore the staged archive.
	 */
	async function pullAndRun(name, source, options = {}) {
		let queued;
		let transient;
		let row;
		const response = await restoreBackupFromSource(
			{ ...SU, operation: 'restore_backup', database: name, ...options, source },
			async (json, credential) => {
				const { createdJob } = await jobs.addJob(json);
				jobIds.push(createdJob.id);
				[row] = await jobs.getJobById(createdJob.id);
				queued = json;
				transient = credential;
				return { message: `Starting job with id ${createdJob.id}`, job_id: createdJob.id };
			}
		);
		assertNoSecret(row, 'the job row');
		assertNoSecret(response, 'the response');
		assert.strictEqual(row.request.source, undefined);
		// as the job's worker runs it, so the row it names its area on is its own, and settles when it ends
		const savedProcessName = process.env.PROCESS_NAME;
		process.env.PROCESS_NAME = `JOB-${row.id}`;
		let status = 'ERROR';
		try {
			const stagingId = await stagePulledArchive(queued, structuredClone(transient));
			const [stagedRow] = await jobs.getJobById(row.id);
			assert.strictEqual(stagedRow.staging_id, stagingId, 'the job row names the area its job staged');
			const stagingDir = stagingDirFor(resolveDatabasePath(name), stagingId);
			const record = readStagedRecord(stagingDir, name);
			assertNoSecret(record, 'the staged record');
			const staged = { ...queued, staging_id: stagingId };
			delete staged.archive_source;
			const result = await restoreBackup(staged);
			assertNoSecret(result, 'the job result');
			status = 'COMPLETE';
			return { queued, transient, row, response, record, result };
		} finally {
			if (savedProcessName === undefined) delete process.env.PROCESS_NAME;
			else process.env.PROCESS_NAME = savedProcessName;
			await jobs.updateJob({ id: row.id, status });
		}
	}

	async function refusedPull(name, source, check) {
		let failure;
		try {
			await pullAndRun(name, source);
		} catch (error) {
			failure = error;
		}
		assert.ok(failure, 'the pull failed');
		assertNoSecret(failure.message, 'the error');
		assert.strictEqual(failure.cause, undefined);
		check(failure);
		assert.deepStrictEqual(stagingLeft(name), [], 'no staging is left');
		return failure;
	}

	function serveArchive(archive, { verify } = {}) {
		route = (req, res) => {
			const refusal = verify?.(req);
			if (refusal) return res.writeHead(403).end(`<Error><Message>${refusal}</Message></Error>`);
			res.writeHead(200, { 'content-length': archive.length }).end(archive);
		};
	}

	const sources = {
		'url': () => ({
			type: 'url',
			url: `https://archive.test.invalid:${double.port}/redeem/${URL_BEARER}/a/../data.tar.gz?X-Signature=${URL_SIGNATURE}`,
		}),
		's3': () => ({
			type: 's3',
			bucket: 'backups',
			key: 'nightly/a/../b//c d/ü%2F+x.tar.gz',
			region: 'us-east-1',
			endpoint: `https://s3.test.invalid:${double.port}`,
			credentials: { access_key_id: 'AKIDTEST', secret_access_key: S3_SECRET, session_token: S3_TOKEN },
		}),
		'azure': () => ({
			type: 'azure',
			account: 'acct',
			container: 'backups',
			blob: 'nightly/ü €.tar.gz',
			endpoint_suffix: 'test.invalid',
			credentials: { account_key: AZURE_ACCOUNT_KEY },
		}),
		'azure sas': () => ({
			type: 'azure',
			account: 'acct',
			container: 'backups',
			blob: 'data.tar.gz',
			endpoint_suffix: 'test.invalid',
			sas: `?${AZURE_SAS}`,
		}),
	};
	// independent checks that the request on the wire is the one the source signs
	const verifiers = {
		'url': (req) =>
			req.url === `/redeem/${URL_BEARER}/a/../data.tar.gz?X-Signature=${URL_SIGNATURE}` ? undefined : 'target',
		's3': (req) =>
			verifySigV4(req, { secretAccessKey: S3_SECRET, region: 'us-east-1' }) ??
			(req.url.startsWith('/backups/nightly/a/../b//c%20d/%C3%BC%252F%2Bx.tar.gz?') ? undefined : 'path') ??
			(req.headers['x-amz-security-token'] === S3_TOKEN ? undefined : 'token'),
		'azure': (req) =>
			verifySharedKey(req, { account: 'acct', accountKey: AZURE_ACCOUNT_KEY }) ??
			(req.url === '/backups/nightly/%C3%BC%20%E2%82%AC.tar.gz' ? undefined : 'path'),
		'azure sas': (req) =>
			req.url === `/backups/data.tar.gz?${AZURE_SAS}` && !req.headers.authorization ? undefined : 'sas',
	};
	const descriptions = {
		'url': /^https:\/\/archive\.test\.invalid:\d+ \(url [0-9a-f]{8}\)$/,
		's3': /^s3:\/\/backups\/nightly\/a\/\.\.\/b\/\/c d\/ü%2F\+x\.tar\.gz at https:\/\/s3\.test\.invalid:\d+$/,
		'azure': /^azure:\/\/acct\/backups\/nightly\/ü €\.tar\.gz at test\.invalid$/,
		'azure sas': /^azure:\/\/acct\/backups\/data\.tar\.gz at test\.invalid$/,
	};

	for (const type of Object.keys(sources)) {
		describe(`the ${type} source`, function () {
			it('pulls and restores the archive, holding no credential in the row, staging, receipt or result', async function () {
				const fixture = await seededDatabase();
				serveArchive(fixture.archive, { verify: verifiers[type] });
				const outcome = await pullAndRun(fixture.name, sources[type](), {
					sha256: createHash('sha256').update(fixture.archive).digest('hex'),
				});
				assert.match(outcome.result.restored_from, descriptions[type]);
				assert.match(outcome.response.pulling_from, descriptions[type]);
				assert.strictEqual(outcome.row.request.archive_source.type, type.split(' ')[0]);
				assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
				assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
				assert.deepStrictEqual(stagingLeft(fixture.name), []);
				assert.strictEqual(double.state.requests.length, 1, 'one attempt');
			});

			it('reports 403, 404 and any other non-200 from the store by status, a 5xx as unavailable, and echoes no body', async function () {
				const fixture = await seededDatabase();
				for (const status of [206, 403, 404, 500]) {
					route = (req, res) => res.writeHead(status).end(`<Error><Message>${URL_SIGNATURE}</Message></Error>`);
					await refusedPull(fixture.name, sources[type](), (error) => {
						assert.match(error.message, new RegExp(`failed: HTTP ${status}$`));
						assert.strictEqual(error.statusCode, status >= 500 ? 503 : 400);
					});
				}
				assert.deepStrictEqual((await snapshot(loadedItems(fixture.name)))['only-live'], {
					label: 'live',
					data: undefined,
				});
			});

			it('fails a body cut mid-stream, leaving no staging and the database unchanged', async function () {
				const fixture = await seededDatabase();
				route = (req, res) => {
					res.writeHead(200, { 'content-length': fixture.archive.length });
					res.write(fixture.archive.subarray(0, 1000), () => res.socket.destroy());
				};
				await refusedPull(fixture.name, sources[type](), (error) => assert.ok(error.statusCode >= 400));
				assert.ok((await snapshot(loadedItems(fixture.name)))['only-live']);
			});

			it('fails a source that stops sending at the idle timeout, and one that never answers at the deadline', async function () {
				const fixture = await seededDatabase();
				env.setProperty(CONFIG_PARAMS.STORAGE_RESTOREPULL_IDLETIMEOUT, '1s');
				route = (req, res) => {
					res.writeHead(200, { 'content-length': fixture.archive.length });
					res.write(fixture.archive.subarray(0, 1000));
				};
				await refusedPull(fixture.name, sources[type](), (error) => {
					assert.match(error.message, /failed: IDLE_TIMEOUT$/);
					assert.strictEqual(error.statusCode, 503);
				});
				env.setProperty(CONFIG_PARAMS.STORAGE_RESTOREPULL_IDLETIMEOUT, '1h');
				env.setProperty(CONFIG_PARAMS.STORAGE_RESTOREPULL_TIMEOUT, '1s');
				route = () => {};
				await refusedPull(fixture.name, sources[type](), (error) => assert.match(error.message, /failed: DEADLINE$/));
			});

			it('refuses from its Content-Length an archive larger than the space beside the database, reading none of it', async function () {
				const fixture = await seededDatabase();
				let closed;
				route = (req, res) => {
					res.writeHead(200, { 'content-length': String(2 ** 52) });
					res.write(Buffer.alloc(1024));
					closed = once(res, 'close', { signal: AbortSignal.timeout(10000) });
				};
				await refusedPull(fixture.name, sources[type](), (error) => assert.strictEqual(error.statusCode, 507));
				await closed;
			});
		});
	}

	describe('the s3 source', function () {
		it('makes no connection to AWS_ENDPOINT_URL_S3, and follows no redirect to another origin', async function () {
			const fixture = await seededDatabase();
			const saved = process.env.AWS_ENDPOINT_URL_S3;
			process.env.AWS_ENDPOINT_URL_S3 = `https://other.test.invalid:${elsewhere.port}`;
			try {
				serveArchive(fixture.archive);
				await pullAndRun(fixture.name, sources.s3());
				route = (req, res) =>
					res.writeHead(307, { location: `https://other.test.invalid:${elsewhere.port}/backups/x` }).end();
				await refusedPull(fixture.name, sources.s3(), (error) => assert.match(error.message, /HTTP 307$/));
			} finally {
				if (saved === undefined) delete process.env.AWS_ENDPOINT_URL_S3;
				else process.env.AWS_ENDPOINT_URL_S3 = saved;
			}
			assert.strictEqual(elsewhere.state.tcpConnections ?? 0, 0);
		});

		it("defaults to the region's partition endpoint, whatever the environment sets", async function () {
			const fixture = await seededDatabase();
			const host = 'backups.s3.cn-north-1.amazonaws.com.cn';
			restoreTransport();
			restoreTransport = installTestTransport({
				ports: [double.port, elsewhere.port],
				extraHosts: { [host]: `127.0.0.1:${double.port}` },
			});
			const ambient = {
				AWS_ENDPOINT_URL_S3: `https://other.test.invalid:${elsewhere.port}`,
				AWS_ENDPOINT_URL: `https://other.test.invalid:${elsewhere.port}`,
				AWS_USE_DUALSTACK_ENDPOINT: 'true',
				AWS_USE_FIPS_ENDPOINT: 'true',
			};
			const saved = Object.fromEntries(Object.keys(ambient).map((name) => [name, process.env[name]]));
			Object.assign(process.env, ambient);
			const source = { ...sources.s3(), region: 'cn-north-1' };
			delete source.endpoint;
			try {
				serveArchive(fixture.archive, {
					verify: (req) => verifySigV4(req, { secretAccessKey: S3_SECRET, region: 'cn-north-1' }),
				});
				await pullAndRun(fixture.name, source);
			} finally {
				for (const [name, value] of Object.entries(saved)) {
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				}
			}
			assert.strictEqual(double.state.requests.at(-1).headers.host, host);
			assert.strictEqual(elsewhere.state.tcpConnections ?? 0, 0);
		});

		it('refuses an endpoint that is not a bare https: origin, without echoing it', async function () {
			for (const endpoint of [
				'http://s3.test.invalid',
				'https://user:pass@s3.test.invalid',
				'https://s3.test.invalid/?x=SECRET',
			]) {
				await assert.rejects(
					restoreBackupFromSource({ ...SU, database: 'x', source: { ...sources.s3(), endpoint } }, () =>
						assert.fail('queued')
					),
					(error) =>
						error.statusCode === 400 &&
						/'source\.endpoint' must be/.test(error.message) &&
						!error.message.includes('pass')
				);
			}
		});
	});

	describe('the azure source', function () {
		// computed with @azure/storage-blob 12.34.0's Shared Key policy for these exact requests
		const vectors = [
			['/backups/data.tar.gz', 'ygle3SERvdPt9j6X1jSTrbXna5BMLfSvEvQ+Ueszp6Y='],
			['/backups/dir/a%20b%2Bc%23d.tar.gz', '6mdrw4pecuUs8HG/X5Aw9hExv+geCxgeR1uEmXXWyJk='],
			['/backups/%C3%BC%E2%82%AC%F0%9F%93%A6.tar.gz', 'EU8k4hrFFY/EaJAKCGivkeRDDZ95UMu2V//r+3ff51g='],
			['/%24root/x.tar', 'EDVAm8adn6BdoUQHBkRGcHyfTU+8JFvvHzSph97KVwY='],
		];

		it('signs Shared Key as the Azure SDK does, escaping each segment of the blob name', function () {
			const headers = { 'x-ms-version': '2023-11-03', 'x-ms-date': 'Fri, 04 Dec 2026 10:22:53 GMT' };
			for (const [path, signature] of vectors) {
				assert.strictEqual(
					sharedKeyAuthorization('devstoreaccount1', AZURE_ACCOUNT_KEY, path, headers),
					`SharedKey devstoreaccount1:${signature}`
				);
			}
			assert.strictEqual(blobPath('backups', 'dir/a b+c#d.tar.gz'), vectors[1][0]);
			assert.strictEqual(blobPath('backups', 'ü€📦.tar.gz'), vectors[2][0]);
			assert.strictEqual(blobPath('$root', 'x.tar'), vectors[3][0]);
		});

		it('takes exactly one of a SAS and an account key', async function () {
			const { sas, ...base } = sources['azure sas']();
			for (const source of [base, { ...base, sas, credentials: { account_key: AZURE_ACCOUNT_KEY } }]) {
				await assert.rejects(
					restoreBackupFromSource({ ...SU, database: 'x', source }, () => assert.fail('queued')),
					/exactly one of 'sas' and 'credentials'/
				);
			}
		});

		it('refuses a SAS with a character it cannot send, before queuing', async function () {
			const base = sources['azure sas']();
			for (const sas of ['sv=1&sig=\x01', 'sv=1&sig=\u00fc', 'sv=1#sig=2']) {
				await assert.rejects(
					restoreBackupFromSource({ ...SU, database: 'x', source: { ...base, sas } }, () => assert.fail('queued')),
					(error) => error.statusCode === 400 && /'source\.sas' must be a SAS token/.test(error.message)
				);
			}
		});
	});

	describe('the job', function () {
		it('fails closed without the credential its first worker is handed, or with another source’s', async function () {
			const fixture = await seededDatabase();
			serveArchive(fixture.archive);
			const queued = {
				...SU,
				operation: 'restore_backup',
				database: fixture.name,
				archive_source: { type: 'url', description: 'x' },
			};
			await assert.rejects(restoreBackup(queued), /holds no credentials/);
			await assert.rejects(stagePulledArchive(queued, { source: sources.url() }), /credentials of a different source/);
			assert.strictEqual(double.state.requests.length, 0);
		});

		it('admits the target again, so a change since the request refuses the pull before it connects', async function () {
			const name = `restore_pull_moved_${process.pid}`;
			databases.push(name);
			let queued;
			let transient;
			await restoreBackupFromSource({ ...SU, database: name, source: sources.url() }, async (json, credential) => {
				queued = json;
				transient = credential;
				return { job_id: 'x', message: '' };
			});
			// an LMDB database appeared under the name since the request
			const dir = resolveDatabasePath(name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'Items.mdb'), 'lmdb');
			try {
				await assert.rejects(stagePulledArchive(queued, transient), /uses the LMDB storage engine/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
			assert.strictEqual(double.state.requests.length, 0);
		});

		it("leaves a sibling LMDB file that appeared since the request to the pull's own refusal", async function () {
			const name = `restore_pull_sibling_${process.pid}`;
			databases.push(name);
			let queued;
			let transient;
			await restoreBackupFromSource({ ...SU, database: name, source: sources.url() }, async (json, credential) => {
				queued = json;
				transient = credential;
				return { job_id: 'x', message: '' };
			});
			const sibling = `${resolveDatabasePath(name)}.mdb`;
			writeFileSync(sibling, 'lmdb');
			try {
				// the job's entry reaches the pull, whose credential check comes first, not the managed-backup 409
				await assert.rejects(restoreBackup({ ...queued }), /holds no credentials/);
				await assert.rejects(
					stagePulledArchive(queued, transient),
					(error) => error.statusCode === 400 && /uses the LMDB storage engine/.test(error.message)
				);
			} finally {
				rmSync(sibling, { force: true });
			}
			assert.strictEqual(double.state.requests.length, 0);
		});
	});

	describe('the feed', function () {
		it('pauses the source while extraction is not reading, and the idle timer with it', async function () {
			const source = new PassThrough({ highWaterMark: 1024 });
			const scope = new AcquisitionScope({ deadline: Date.now() + 60000, idleTimeoutMs: 200 });
			const adapter = { type: 'test', describe: () => 'test source', open: async () => ({ stream: source }) };
			const { stream } = await openArchiveFeed(adapter, {}, scope);
			let received = 0;
			stream.on('data', (chunk) => {
				if (received === 0) stream.pause();
				received += chunk.length;
			});
			// more than the feed holds, so the source must be held back
			const written = 3 << 20;
			for (let offset = 0; offset < written; offset += 65536) source.write(Buffer.alloc(65536));
			await waitFor(
				() => received > 0 && source.isPaused() && stream.readableLength >= stream.readableHighWaterMark,
				5000
			);
			await new Promise((resolve) => setTimeout(resolve, 400));
			assert.strictEqual(scope.signal.aborted, false, 'a paused consumer is not an idle source');
			assert.ok(stream.readableLength < stream.readableHighWaterMark + 65536, 'nothing buffers past the feed');
			assert.ok(source.readableLength > 0, 'the source holds what the paused feed would not take');
			source.end();
			stream.resume();
			await new Promise((resolve) => stream.once('end', resolve));
			assert.strictEqual(received, written);
			await scope.settle();
		});

		it('fails a source that failed before extraction read it, at once and without an uncaught error', async function () {
			const reset = () => Object.assign(new Error('socket hang up at https://h/SECRET'), { code: 'ECONNRESET' });
			const failedEarly = async () => {
				const source = new PassThrough();
				source.on('error', () => {});
				source.destroy(reset());
				return { stream: source };
			};
			let late;
			const failedLate = async () => {
				late = new PassThrough();
				return { stream: late };
			};
			for (const [open, afterOpen] of [
				[failedEarly, () => {}],
				[failedLate, () => late.destroy(reset())],
			]) {
				const scope = new AcquisitionScope({ deadline: Date.now() + 60000, idleTimeoutMs: 60000 });
				const { stream } = await openArchiveFeed({ type: 'test', describe: () => 'test source', open }, {}, scope);
				afterOpen();
				await new Promise((resolve) => setImmediate(resolve));
				const started = Date.now();
				await assert.rejects(
					pipeline(stream, new Writable({ write: (chunk, encoding, callback) => callback() })),
					(error) => error.message === 'Fetching the archive from test source failed: ECONNRESET'
				);
				assert.ok(Date.now() - started < 5000);
				const settling = Date.now();
				await scope.settle();
				assert.ok(Date.now() - settling < 4000, 'a closed source does not hold settle() for its fallback');
			}
		});

		it('ends with a source that had already ended when it was opened', async function () {
			const open = async () => {
				const source = new PassThrough();
				source.end('whole');
				source.resume();
				await once(source, 'end');
				source.pause();
				return { stream: source };
			};
			const scope = new AcquisitionScope({ deadline: Date.now() + 60000, idleTimeoutMs: 60000 });
			const { stream } = await openArchiveFeed({ type: 'test', describe: () => 'test source', open }, {}, scope);
			const started = Date.now();
			await pipeline(stream, new Writable({ write: (chunk, encoding, callback) => callback() }));
			assert.ok(Date.now() - started < 5000, 'it ends rather than idling to IDLE_TIMEOUT');
			await scope.settle();
		});

		it('reports a missing AWS SDK as the 501 it is, and scrubs any other SDK error', function () {
			const missing = new MissingAwsSdkError('npm install @aws-sdk/client-s3');
			assert.strictEqual(sourceFailure('s3://b/k', missing), missing);
			const echoed = Object.assign(new Error('denied for https://b.s3/k?X-Amz-Signature=SECRET'), {
				$metadata: { httpStatusCode: 403 },
			});
			const failure = sourceFailure('s3://b/k', echoed);
			assert.strictEqual(failure.message, 'Fetching the archive from s3://b/k failed: HTTP 403');
			assert.strictEqual(failure.statusCode, 400);
			assert.strictEqual(failure.cause, undefined);
		});
	});

	describe('the CLI forms', function () {
		it('reads each URI as the source it names, with credentials from the environment', function () {
			const blobUrl = 'https://acct.blob.core.windows.net/backups/dir/a%20b.tar.gz';
			assert.strictEqual(sourceFromCli('ftp://host/x', {}, {}), undefined);
			assert.deepStrictEqual(sourceFromCli('https://host/x?sig=1', {}, {}), {
				type: 'url',
				url: 'https://host/x?sig=1',
			});
			assert.deepStrictEqual(sourceFromCli(blobUrl, {}, {}), { type: 'url', url: blobUrl });
			const azure = { type: 'azure', account: 'acct', container: 'backups', blob: 'dir/a b.tar.gz' };
			assert.deepStrictEqual(sourceFromCli(blobUrl, {}, { HARPER_SOURCE_SAS: 'sv=1&sig=2' }), {
				...azure,
				sas: 'sv=1&sig=2',
			});
			assert.deepStrictEqual(sourceFromCli(blobUrl, {}, { HARPER_SOURCE_ACCOUNT_KEY: 'a2V5' }), {
				...azure,
				credentials: { account_key: 'a2V5' },
			});
			assert.strictEqual(
				sourceFromCli('https://acct.blob.core.chinacloudapi.cn/backups/x.tar', {}, { HARPER_SOURCE_SAS: 'sv=1&sig=2' })
					.endpoint_suffix,
				'core.chinacloudapi.cn'
			);
			// a stray environment credential never reaches a host outside an Azure cloud
			const elsewhere = 'https://acct.blob.example.com/backups/x.tar';
			for (const env of [{ HARPER_SOURCE_SAS: 'sv=1&sig=2' }, { HARPER_SOURCE_ACCOUNT_KEY: 'a2V5' }]) {
				assert.deepStrictEqual(sourceFromCli(elsewhere, {}, env), { type: 'url', url: elsewhere });
			}
			// both reach the server, which refuses the pair rather than picking one
			const both = sourceFromCli(blobUrl, {}, { HARPER_SOURCE_SAS: 'sv=1&sig=2', HARPER_SOURCE_ACCOUNT_KEY: 'a2V5' });
			assert.ok(both.sas && both.credentials);
			assert.strictEqual(
				sourceFromCli('https://acct.blob.core.windows.net/%24root/x.tar', {}, { HARPER_SOURCE_ACCOUNT_KEY: 'a2V5' })
					.container,
				'$root'
			);
			assert.throws(
				() =>
					sourceFromCli('https://acct.blob.core.windows.net/c/%E0%A4%A.tar', {}, { HARPER_SOURCE_ACCOUNT_KEY: 'a2V5' }),
				{ statusCode: 400 }
			);
			assert.strictEqual(
				sourceFromCli('azure://acct/%24root/a%20b.tar', {}, { HARPER_SOURCE_SAS: 'sv=1&sig=2' }).container,
				'$root'
			);
			assert.throws(() => sourceFromCli('azure://acct/backups/dir/x.tar.gz', {}, {}), {
				statusCode: 400,
				message: /HARPER_SOURCE_ACCOUNT_KEY or HARPER_SOURCE_SAS/,
			});
			assert.deepStrictEqual(
				sourceFromCli(
					'azure://acct/backups/dir/x.tar.gz',
					{ endpoint_suffix: 'core.chinacloudapi.cn' },
					{ HARPER_SOURCE_SAS: 'sv=1&sig=2' }
				),
				{
					type: 'azure',
					account: 'acct',
					container: 'backups',
					blob: 'dir/x.tar.gz',
					endpoint_suffix: 'core.chinacloudapi.cn',
					sas: 'sv=1&sig=2',
				}
			);
			assert.throws(
				() => sourceFromCli(blobUrl, { endpoint_suffix: 'core.chinacloudapi.cn' }, { HARPER_SOURCE_SAS: 'sv=1&sig=2' }),
				{ statusCode: 400, message: /a blob URL names its own/ }
			);
			for (const env of [{}, { HARPER_SOURCE_ACCESS_KEY_ID: 'id' }, { HARPER_SOURCE_SECRET_ACCESS_KEY: 'sk' }]) {
				assert.throws(() => sourceFromCli('s3://b/k', { region: 'us-east-1' }, env), {
					statusCode: 400,
					message: /HARPER_SOURCE_ACCESS_KEY_ID and HARPER_SOURCE_SECRET_ACCESS_KEY/,
				});
			}
			assert.deepStrictEqual(
				sourceFromCli(
					's3://b/dir/k.tar.gz',
					{ region: 'auto', endpoint: 'https://r2.example' },
					{ HARPER_SOURCE_ACCESS_KEY_ID: 'id', HARPER_SOURCE_SECRET_ACCESS_KEY: 'sk' }
				),
				{
					type: 's3',
					bucket: 'b',
					key: 'dir/k.tar.gz',
					region: 'auto',
					endpoint: 'https://r2.example',
					credentials: { access_key_id: 'id', secret_access_key: 'sk' },
				}
			);
		});
	});

	describe('request validation', function () {
		it('refuses a source on restore_backup, and archive_source from a client on either operation', async function () {
			const managed = getOperationFunction({ operation: 'restore_backup' }).operation_function;
			const archive = getOperationFunction({ operation: 'restore_backup_archive' }).operation_function;
			await assert.rejects(
				managed({ ...SU, operation: 'restore_backup', database: 'x', source: sources.url() }),
				(error) => error.statusCode === 400 && /'restore_backup_archive'/.test(error.message)
			);
			for (const call of [managed, archive]) {
				await assert.rejects(
					call({ ...SU, operation: 'restore_backup_archive', database: 'x', archive_source: { type: 'url' } }),
					/'archive_source' is set by the server/
				);
			}
			await assert.rejects(
				archive({
					...SU,
					operation: 'restore_backup_archive',
					database: 'x',
					archive_source: { type: 'url' },
					source: sources.url(),
				}),
				/'archive_source' is set by the server/
			);
		});

		it('closes a supplied payload on every refusal before dispatch, and refuses a non-stream payload as a 400', async function () {
			const archive = getOperationFunction({ operation: 'restore_backup_archive' }).operation_function;
			for (const fields of [{ staging_id: 'x' }, { archive_source: { type: 'url' } }, { source: sources.url() }]) {
				const payload = new PassThrough();
				await assert.rejects(
					archive({ ...SU, operation: 'restore_backup_archive', database: 'x', payload, ...fields }),
					(error) => error.statusCode === 400
				);
				assert.ok(payload.destroyed, JSON.stringify(Object.keys(fields)));
			}
			await assert.rejects(
				archive({
					...SU,
					operation: 'restore_backup_archive',
					database: 'x',
					source: sources.url(),
					payload: { destroy: true },
				}),
				(error) => error.statusCode === 400 && /not both/.test(error.message)
			);
			const payload = new PassThrough();
			await assert.rejects(
				restoreBackupFromSource(
					{ hdb_user: { role: { permission: {} } }, database: 'x', source: sources.url(), payload },
					() => assert.fail('queued')
				),
				/not both/
			);
			assert.ok(payload.destroyed, 'a non-super-user payload is closed too');
		});

		it('refuses a payload and a source together, an unknown type, a stray field, and a non-super-user', async function () {
			const queue = () => assert.fail('nothing is queued');
			const payload = new PassThrough();
			await assert.rejects(
				restoreBackupFromSource({ ...SU, database: 'x', source: sources.url(), payload }, queue),
				/not both/
			);
			assert.ok(payload.destroyed, 'the refused payload is not left open');
			await assert.rejects(
				restoreBackupFromSource({ ...SU, database: 'x', source: { type: 'ftp' } }, queue),
				/'source\.type' must be one of 'azure', 's3', 'url'/
			);
			await assert.rejects(
				restoreBackupFromSource({ ...SU, database: 'x', source: { ...sources.s3(), secret: S3_SECRET } }, queue),
				(error) => /'source\.secret' is not a field/.test(error.message) && !error.message.includes(S3_SECRET)
			);
			const { credentials } = sources.s3();
			for (const stray of [{ type: S3_SECRET }, { [S3_SECRET]: 'x' }]) {
				await assert.rejects(
					restoreBackupFromSource(
						{ ...SU, database: 'x', source: { ...sources.s3(), credentials: { ...credentials, ...stray } } },
						queue
					),
					(error) => error.statusCode === 400 && !error.message.includes(S3_SECRET)
				);
			}
			await assert.rejects(
				restoreBackupFromSource(
					{
						...SU,
						database: 'x',
						source: { ...sources.s3(), credentials: { access_key_id: 'a', secret_access_key: 7 } },
					},
					queue
				),
				/'source\.credentials\.secret_access_key' must be/
			);
			await assert.rejects(
				restoreBackupFromSource(
					{ hdb_user: { role: { permission: {} } }, database: 'x', source: sources.url() },
					queue
				),
				(error) => error.statusCode === 403
			);
		});

		it('queues a pull into a new database without a managed backup, and refuses archive_source with staging_id', async function () {
			const name = `restore_pull_new_${process.pid}`;
			await validateRestoreBackup({
				...SU,
				operation: 'restore_backup',
				database: name,
				archive_source: { type: 'url', description: 'x' },
			});
			await assert.rejects(
				validateRestoreBackup({
					...SU,
					operation: 'restore_backup',
					database: name,
					archive_source: { type: 'url' },
					staging_id: 'x',
				}),
				/not both/
			);
			await assert.rejects(
				validateRestoreBackup({
					...SU,
					operation: 'restore_backup',
					database: name,
					archive_source: { type: 'gopher' },
				}),
				/'archive_source\.type' must be one of/
			);
		});

		it('keeps the source out of the operations log for both operations', function () {
			for (const operation of ['restore_backup', 'restore_backup_archive']) {
				assertNoSecret(redactForOperationLog({ operation, database: 'x', source: sources.s3() }), operation);
				assertNoSecret(redactForOperationLog({ operation, database: 'x', source: sources.url() }), operation);
			}
		});
	});
});
