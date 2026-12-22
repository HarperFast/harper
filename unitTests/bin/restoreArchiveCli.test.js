'use strict';

const assert = require('node:assert');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const { saveCredentials } = require('#js/bin/cliCredentials');
const cliOperationsModule = require('#src/bin/cliOperations');
const cliOperationsJs = require('#js/bin/cliOperations');
const { Readable } = require('node:stream');
const { runBackupCommand } = require('#src/bin/backup');
const commonUtilsModule = require('#src/utility/common_utils');
const tokenAuthModule = require('#src/security/tokenAuthentication');

class ProcessExitSignal extends Error {
	constructor(code) {
		super(`process.exit(${code})`);
		this.code = code;
	}
}

describe('restore_backup file= from the CLI', () => {
	const testDir = path.join(os.tmpdir(), `harper-test-restore-archive-cli-${process.pid}`);
	const target = 'https://example.com:9925/';
	const archive = path.join(testDir, 'orders.tar.gz');
	const archiveBytes = Buffer.from('not really gzip, the server is mocked'.repeat(100));
	let saved;
	let errorLines;

	before(() => {
		saved = {
			home: process.env.HOME,
			httpRequest: commonUtilsModule.httpRequest,
			isJWTExpired: tokenAuthModule.isJWTExpired,
		};
		process.env.HOME = testDir;
		fs.ensureDirSync(testDir);
		fs.writeFileSync(archive, archiveBytes);
	});

	after(() => {
		if (saved) {
			process.env.HOME = saved.home;
			commonUtilsModule.httpRequest = saved.httpRequest;
			tokenAuthModule.isJWTExpired = saved.isJWTExpired;
		}
		fs.removeSync(testDir);
	});

	beforeEach(() => {
		saved.exit = process.exit;
		saved.consoleError = console.error;
		saved.argv = process.argv;
		errorLines = [];
		process.exit = (code) => {
			throw new ProcessExitSignal(code);
		};
		console.error = (...args) => errorLines.push(args.join(' '));
		saveCredentials(target, { operation_token: 'valid-token', refresh_token: 'refresh-token' });
		tokenAuthModule.isJWTExpired = () => false;
	});

	afterEach(() => {
		if (!saved) return;
		process.exit = saved.exit;
		console.error = saved.consoleError;
		process.argv = saved.argv;
		process.env.HOME = testDir;
	});

	it('says an older server refused the upload, whichever way it refuses, and restored nothing', async () => {
		for (const [release, statusCode, reply] of [
			['5.1 to 5.4', 400, { error: "Operation 'restore_backup_archive' not found" }],
			['5.0, with no multipart parser', 415, { error: 'Unsupported Media Type' }],
		]) {
			errorLines = [];
			const operations = [];
			commonUtilsModule.httpRequest = async (options, body) => {
				const chunks = [];
				for await (const chunk of body) chunks.push(chunk);
				operations.push(/name="operation"\r\n\r\n([^\r]*)\r\n/.exec(Buffer.concat(chunks).toString('latin1'))[1]);
				return { statusCode, body: JSON.stringify(reply) };
			};
			await assert.rejects(
				cliOperationsModule.cliOperations(
					{ operation: 'restore_backup', database: 'orders', file: archive, target: 'example.com' },
					true
				),
				ProcessExitSignal
			);
			assert.deepStrictEqual(operations, ['restore_backup_archive'], release);
			assert.match(
				errorLines.join('\n'),
				new RegExp(`predates archive restore and refused the upload \\(status ${statusCode}\\); it restored nothing`),
				release
			);
		}
	});

	it('reports any other refusal of the upload as the server gave it', async () => {
		for (const [statusCode, reply] of [
			[403, { error: 'not for you' }],
			[400, { error: "Operation 'something_else' not found" }],
		]) {
			errorLines = [];
			commonUtilsModule.httpRequest = async (options, body) => {
				for await (const _chunk of body);
				return { statusCode, body: JSON.stringify(reply) };
			};
			await assert.rejects(
				cliOperationsModule.cliOperations(
					{ operation: 'restore_backup', database: 'orders', file: archive, target: 'example.com' },
					true
				),
				ProcessExitSignal
			);
			const printed = errorLines.join('\n');
			assert.ok(printed.includes(reply.error), printed);
			assert.doesNotMatch(printed, /predates archive restore/);
		}
	});

	it('reports an archive that cannot be opened once the upload starts as the archive, with nothing left erroring', async () => {
		const vanishing = path.join(testDir, 'vanishing.tar.gz');
		fs.writeFileSync(vanishing, archiveBytes);
		const escapes = [];
		const onEscape = (error) => escapes.push(error);
		process.on('uncaughtException', onEscape);
		commonUtilsModule.httpRequest = async (options, body) => {
			// gone after the CLI sized it, before the body reaches it
			fs.removeSync(vanishing);
			// let any stream opened ahead of the body report its failure first
			await new Promise((resolve) => setTimeout(resolve, 20));
			for await (const _chunk of body);
			return { statusCode: 200, body: '{}' };
		};
		try {
			await assert.rejects(
				cliOperationsModule.cliOperations(
					{ operation: 'restore_backup', database: 'orders', file: vanishing, target: 'example.com' },
					true
				),
				ProcessExitSignal
			);
			await new Promise((resolve) => setImmediate(resolve));
		} finally {
			process.off('uncaughtException', onEscape);
		}
		assert.deepStrictEqual(escapes, []);
		assert.match(errorLines.join('\n'), /Cannot read the archive '.*vanishing\.tar\.gz': ENOENT/);
	});

	it('uploads the file as the last multipart part, with the body length the server sizes it by', async () => {
		const calls = [];
		commonUtilsModule.httpRequest = async (options, body) => {
			const chunks = [];
			for await (const chunk of body) chunks.push(chunk);
			calls.push({ options, sent: Buffer.concat(chunks) });
			return { statusCode: 200, body: JSON.stringify({ job_id: 'j', archive_sha256: 'a'.repeat(64) }) };
		};
		const result = await cliOperationsModule.cliOperations(
			{ operation: 'restore_backup', database: 'orders', file: archive, on_restart: true, target: 'example.com' },
			true
		);
		assert.strictEqual(result.job_id, 'j');
		const [upload] = calls;
		assert.strictEqual(calls.length, 1, 'the upload is the only request');
		assert.strictEqual(upload.options.headers['Content-Length'], upload.sent.length);
		assert.match(upload.options.headers['Content-Type'], /^multipart\/form-data; boundary=/);
		const text = upload.sent.toString('latin1');
		assert.match(text, /name="operation"\r\n\r\nrestore_backup_archive\r\n/);
		assert.match(text, /name="on_restart"\r\n\r\ntrue\r\n/);
		assert.doesNotMatch(text, /name="file"/, 'the local path never reaches the server');
		const payloadAt = text.indexOf('name="payload"; filename="orders.tar.gz"');
		assert.ok(payloadAt > text.indexOf('name="on_restart"'), 'the file part comes after every field');
		assert.ok(upload.sent.includes(archiveBytes));
	});

	it('reads file= and out= as the path typed, never as a number', () => {
		process.argv = ['node', 'harper', 'restore_backup', 'database=orders', 'file=1e3', 'out=0x10'];
		const request = cliOperationsModule.buildRequest();
		assert.strictEqual(request.file, '1e3');
		assert.strictEqual(request.out, '0x10');
	});

	it('uploads the archive file=1e3 names, not a file named 1000', async () => {
		const cwd = process.cwd();
		process.chdir(testDir);
		try {
			fs.writeFileSync('1e3', archiveBytes);
			fs.writeFileSync('1000', 'the wrong archive');
			let filename;
			commonUtilsModule.httpRequest = async (options, body) => {
				const chunks = [];
				for await (const chunk of body) chunks.push(chunk);
				filename = /filename="([^"]*)"/.exec(Buffer.concat(chunks).toString('latin1'))[1];
				return { statusCode: 200, body: JSON.stringify({ job_id: 'j', archive_sha256: 'a'.repeat(64) }) };
			};
			process.argv = ['node', 'harper', 'restore_backup', 'database=orders', 'file=1e3', 'target=example.com'];
			const request = cliOperationsModule.buildRequest();
			await cliOperationsModule.cliOperations(request, true);
			assert.strictEqual(filename, '1e3');
		} finally {
			process.chdir(cwd);
		}
	});

	it('refuses file= with cancel=true with Harper stopped, leaving a pending archive restore and its staging', async () => {
		const { resolveDatabasePath } = require('#src/resources/databases');
		const { restoreReceiptPath } = require('#src/dataLayer/restoreReceipt');
		const name = `restore_archive_cli_cancel_${process.pid}`;
		const databaseDir = resolveDatabasePath(name);
		const receiptPath = restoreReceiptPath(databaseDir);
		const stagingDir = path.join(testDir, 'staging-cancel');
		fs.ensureDirSync(stagingDir);
		fs.ensureDirSync(path.dirname(receiptPath));
		const receipt = JSON.stringify({
			version: 2,
			operation_id: 'op',
			route: 'on_restart',
			state: 'pending',
			database: name,
			database_path: databaseDir,
			source_database: name,
			backup_dir: path.join(testDir, 'backups'),
			source_kind: 'staged_tree',
			staging_dir: stagingDir,
			attempts: 0,
			options: {},
		});
		fs.writeFileSync(receiptPath, receipt);
		process.env.HOME = path.join(testDir, 'no-credentials');
		try {
			process.argv = ['node', 'harper', 'restore_backup', `database=${name}`, `file=${archive}`, 'cancel=true'];
			await assert.rejects(runBackupCommand('restore_backup'), /'cancel' withdraws a restore by its record/);
			assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), receipt);
			assert.ok(fs.existsSync(stagingDir));
		} finally {
			fs.removeSync(receiptPath);
			fs.removeSync(stagingDir);
		}
	});

	it('refuses an archive given as a bare word, which the parser would otherwise drop', async () => {
		process.argv = ['node', 'harper', 'restore_backup', 'orders.tar.gz', 'database=orders'];
		await assert.rejects(runBackupCommand('restore_backup'), /pass file=orders.tar.gz/);
	});

	it('refuses a bare word after a flag, which the parser ignores along with the flag', async () => {
		process.argv = ['node', 'harper', 'restore_backup', '--verbose', 'orders.tar.gz', 'database=orders'];
		await assert.rejects(runBackupCommand('restore_backup'), /pass file=orders.tar.gz/);
	});

	it('reads the word after --ROOTPATH as the install path, not a stray word', async () => {
		let uploaded = false;
		commonUtilsModule.httpRequest = async (options, body) => {
			for await (const _chunk of body);
			uploaded = true;
			return { statusCode: 200, body: JSON.stringify({ job_id: 'j', archive_sha256: 'a'.repeat(64) }) };
		};
		process.argv = [
			'node',
			'harper',
			'restore_backup',
			'--ROOTPATH',
			testDir,
			'database=orders',
			`file=${archive}`,
			'target=example.com',
		];
		await runBackupCommand('restore_backup');
		assert.ok(uploaded);
		process.argv = ['node', 'harper', 'restore_backup', '--ROOTPATH', testDir, 'orders.tar.gz', 'database=orders'];
		await assert.rejects(runBackupCommand('restore_backup'), /pass file=orders.tar.gz/);
	});

	it('refuses options offline resume would ignore', async () => {
		const { resolveDatabasePath } = require('#src/resources/databases');
		const { restoreReceiptPath } = require('#src/dataLayer/restoreReceipt');
		const name = `restore_archive_cli_resume_${process.pid}`;
		const databaseDir = resolveDatabasePath(name);
		const receiptPath = restoreReceiptPath(databaseDir);
		fs.ensureDirSync(path.dirname(receiptPath));
		fs.writeFileSync(
			receiptPath,
			JSON.stringify({
				version: 2,
				operation_id: 'op',
				route: 'online',
				state: 'applying',
				database: name,
				database_path: databaseDir,
				source_database: name,
				backup_dir: path.join(testDir, 'backups'),
				source_kind: 'staged_tree',
				staging_dir: path.join(testDir, 'staging'),
				attempts: 1,
				options: {},
			})
		);
		// no saved target, so the CLI finds the local server stopped and restores offline
		process.env.HOME = path.join(testDir, 'no-credentials');
		try {
			for (const [extra, refusal] of [
				['backup_id=1', /omit 'backup_id' and 'on_restart'/],
				['on_restart=true', /omit 'backup_id' and 'on_restart'/],
				['accept_unverified_blobs=true', /takes no 'accept_unverified_blobs'/],
				[`sha256=${'a'.repeat(64)}`, /this request uploads none/],
			]) {
				process.argv = ['node', 'harper', 'restore_backup', `database=${name}`, 'resume=true', extra];
				await assert.rejects(runBackupCommand('restore_backup'), refusal, extra);
			}
			// and with no archive at all: a managed restore, and a cancel
			for (const action of [[], ['cancel=true']]) {
				process.argv = ['node', 'harper', 'restore_backup', `database=${name}`, `sha256=${'a'.repeat(64)}`, ...action];
				await assert.rejects(runBackupCommand('restore_backup'), /this request uploads none/, action.join());
			}
		} finally {
			fs.removeSync(receiptPath);
		}
	});

	it('names what works when offline resume finds an archive restore scheduled for startup', async () => {
		const { resolveDatabasePath } = require('#src/resources/databases');
		const { restoreReceiptPath } = require('#src/dataLayer/restoreReceipt');
		const name = `restore_archive_cli_restart_${process.pid}`;
		const databaseDir = resolveDatabasePath(name);
		const receiptPath = restoreReceiptPath(databaseDir);
		fs.ensureDirSync(path.dirname(receiptPath));
		process.env.HOME = path.join(testDir, 'no-credentials');
		try {
			for (const [state, guidance] of [
				['applying', /had begun replacing it; start Harper, which retries it/],
				['pending', /start Harper, or withdraw it with restore_backup cancel=true/],
				[
					'terminal',
					/start Harper and rerun restore_backup resume=true, or withdraw it with restore_backup cancel=true/,
				],
			]) {
				fs.writeFileSync(
					receiptPath,
					JSON.stringify({
						version: 2,
						operation_id: 'op',
						route: 'on_restart',
						state,
						database: name,
						database_path: databaseDir,
						source_database: name,
						backup_dir: path.join(testDir, 'backups'),
						source_kind: 'staged_tree',
						staging_dir: path.join(testDir, 'staging'),
						attempts: 1,
						options: {},
					})
				);
				process.argv = ['node', 'harper', 'restore_backup', `database=${name}`, 'resume=true'];
				await assert.rejects(
					runBackupCommand('restore_backup'),
					(error) =>
						guidance.test(error.message) &&
						!/omitting/.test(error.message) &&
						(state !== 'applying' || !/cancel/.test(error.message)),
					state
				);
			}
		} finally {
			fs.removeSync(receiptPath);
		}
	});

	it('leaves a stray word alone on the other backup commands, where dropping it misreads nothing', async () => {
		const out = path.join(testDir, 'download.tar.gz');
		process.argv = ['node', 'harper', 'get_backup', 'stray', 'database=orders', `out=${out}`];
		const savedResolve = cliOperationsJs.resolveRequestOptions;
		const savedLog = console.log;
		cliOperationsJs.resolveRequestOptions = async () => ({ options: {} });
		console.log = () => {};
		commonUtilsModule.httpRequest = async () =>
			Object.assign(Readable.from([Buffer.from('archive')]), { statusCode: 200, headers: {} });
		try {
			await runBackupCommand('get_backup');
		} finally {
			cliOperationsJs.resolveRequestOptions = savedResolve;
			console.log = savedLog;
		}
		assert.strictEqual(fs.readFileSync(out, 'utf8'), 'archive');
	});

	describe('export_backup_archive destination=', () => {
		const DESTINATION_ENV = [
			'HARPER_DESTINATION_ACCESS_KEY_ID',
			'HARPER_DESTINATION_SECRET_ACCESS_KEY',
			'HARPER_DESTINATION_SESSION_TOKEN',
			'HARPER_DESTINATION_ACCOUNT_KEY',
			'HARPER_DESTINATION_SAS',
		];
		let savedEnv;
		let savedLog;

		beforeEach(() => {
			savedEnv = Object.fromEntries(DESTINATION_ENV.map((name) => [name, process.env[name]]));
			for (const name of DESTINATION_ENV) delete process.env[name];
			savedLog = console.log;
			console.log = () => {};
		});

		afterEach(() => {
			console.log = savedLog;
			for (const [name, value] of Object.entries(savedEnv ?? {})) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});

		async function sent(request) {
			const bodies = [];
			commonUtilsModule.httpRequest = async (options, body) => {
				bodies.push(typeof body === 'string' ? JSON.parse(body) : body);
				return { statusCode: 200, body: JSON.stringify({ job_id: 'j' }) };
			};
			await cliOperationsModule.cliOperations(
				{ operation: 'export_backup_archive', database: 'orders', target: 'example.com', ...request },
				true
			);
			assert.strictEqual(bodies.length, 1);
			return bodies[0];
		}

		it('sends the destination as an object, its options folded in and its credentials from the environment', async () => {
			process.env.HARPER_DESTINATION_ACCESS_KEY_ID = 'AKID';
			process.env.HARPER_DESTINATION_SECRET_ACCESS_KEY = 'S3-SECRET';
			const byS3 = await sent({
				destination: 's3://bucket/backups/orders.tar.gz',
				region: 'eu-west-1',
				overwrite: true,
				server_side_encryption: 'aws:kms',
				kms_key_id: 'alias/backups',
				exclude_blobs: true,
			});
			assert.strictEqual(byS3.operation, 'export_backup_archive');
			assert.deepStrictEqual(byS3.destination, {
				type: 's3',
				bucket: 'bucket',
				key: 'backups/orders.tar.gz',
				region: 'eu-west-1',
				credentials: { access_key_id: 'AKID', secret_access_key: 'S3-SECRET' },
				overwrite: true,
				server_side_encryption: 'aws:kms',
				kms_key_id: 'alias/backups',
			});
			assert.strictEqual(byS3.exclude_blobs, true);
			for (const folded of ['region', 'overwrite', 'server_side_encryption', 'kms_key_id']) {
				assert.strictEqual(byS3[folded], undefined, `${folded} is the destination's, not the request's`);
			}

			process.env.HARPER_DESTINATION_SAS = 'sv=1&sig=2';
			const byAzure = await sent({
				destination: 'azure://acct/backups/orders.tar.gz',
				endpoint_suffix: 'core.chinacloudapi.cn',
			});
			assert.deepStrictEqual(byAzure.destination, {
				type: 'azure',
				account: 'acct',
				container: 'backups',
				blob: 'orders.tar.gz',
				endpoint_suffix: 'core.chinacloudapi.cn',
				sas: 'sv=1&sig=2',
			});
		});

		it('refuses a destination it cannot read, or one without its credentials, before anything is sent', async () => {
			let requests = 0;
			commonUtilsModule.httpRequest = async () => {
				requests++;
				return { statusCode: 200, body: '{}' };
			};
			for (const [destination, refusal] of [
				['https://store.example/orders.tar.gz', /destination= must be s3:\/\/<bucket>\/<key> or azure:/],
				[undefined, /destination= must be s3:/],
				['s3://bucket/orders.tar.gz', /HARPER_DESTINATION_ACCESS_KEY_ID and HARPER_DESTINATION_SECRET_ACCESS_KEY/],
			]) {
				errorLines = [];
				await assert.rejects(
					cliOperationsModule.cliOperations(
						{ operation: 'export_backup_archive', database: 'orders', destination, target: 'example.com' },
						true
					),
					ProcessExitSignal
				);
				assert.match(errorLines.join('\n'), refusal);
			}
			assert.strictEqual(requests, 0);
		});
	});

	describe('source=', () => {
		const SOURCE_ENV = [
			'HARPER_SOURCE_ACCESS_KEY_ID',
			'HARPER_SOURCE_SECRET_ACCESS_KEY',
			'HARPER_SOURCE_SESSION_TOKEN',
			'HARPER_SOURCE_ACCOUNT_KEY',
			'HARPER_SOURCE_SAS',
		];
		let savedEnv;

		beforeEach(() => {
			savedEnv = Object.fromEntries(SOURCE_ENV.map((name) => [name, process.env[name]]));
			for (const name of SOURCE_ENV) delete process.env[name];
		});

		afterEach(() => {
			for (const [name, value] of Object.entries(savedEnv ?? {})) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});

		async function sent(...args) {
			const bodies = [];
			commonUtilsModule.httpRequest = async (options, body) => {
				bodies.push(typeof body === 'string' ? JSON.parse(body) : body);
				return { statusCode: 200, body: JSON.stringify({ job_id: 'j' }) };
			};
			process.argv = ['node', 'harper', 'restore_backup', 'database=orders', 'target=example.com', ...args];
			await runBackupCommand('restore_backup');
			assert.strictEqual(bodies.length, 1);
			return bodies[0];
		}

		it('sends each source form as restore_backup_archive, with credentials from the environment', async () => {
			const savedLog = console.log;
			console.log = () => {};
			try {
				const url = 'https://store.example/redeem/TOKEN/orders.tar.gz?sig=a%2Bb';
				const byUrl = await sent(`source=${url}`, 'on_restart=true');
				assert.strictEqual(byUrl.operation, 'restore_backup_archive');
				assert.deepStrictEqual(byUrl.source, { type: 'url', url });
				assert.strictEqual(byUrl.on_restart, true);

				process.env.HARPER_SOURCE_ACCESS_KEY_ID = 'AKID';
				process.env.HARPER_SOURCE_SECRET_ACCESS_KEY = 'S3-SECRET';
				const byS3 = await sent('source=s3://bucket/backups/orders.tar.gz', 'region=eu-west-1');
				assert.deepStrictEqual(byS3.source, {
					type: 's3',
					bucket: 'bucket',
					key: 'backups/orders.tar.gz',
					region: 'eu-west-1',
					credentials: { access_key_id: 'AKID', secret_access_key: 'S3-SECRET' },
				});
				assert.strictEqual(byS3.region, undefined, "region is the source's, not the request's");

				process.env.HARPER_SOURCE_ACCOUNT_KEY = 'QUNDT1VOVC1LRVk=';
				const byAzure = await sent('source=https://acct.blob.core.windows.net/backups/dir/orders%201.tar.gz');
				assert.deepStrictEqual(byAzure.source, {
					type: 'azure',
					account: 'acct',
					container: 'backups',
					blob: 'dir/orders 1.tar.gz',
					credentials: { account_key: 'QUNDT1VOVC1LRVk=' },
				});

				const bySuffix = await sent(
					'source=azure://acct/backups/orders.tar.gz',
					'endpoint_suffix=core.chinacloudapi.cn'
				);
				assert.strictEqual(bySuffix.source.endpoint_suffix, 'core.chinacloudapi.cn');
				assert.strictEqual(bySuffix.endpoint_suffix, undefined, "endpoint_suffix is the source's, not the request's");
			} finally {
				console.log = savedLog;
			}
		});

		it('refuses a source it cannot read, and source= with file, cancel or resume, before anything is sent', async () => {
			let requests = 0;
			commonUtilsModule.httpRequest = async () => {
				requests++;
				return { statusCode: 200, body: '{}' };
			};
			process.argv = [
				'node',
				'harper',
				'restore_backup',
				'database=orders',
				'source=ftp://host/x',
				'target=example.com',
			];
			await assert.rejects(runBackupCommand('restore_backup'), ProcessExitSignal);
			assert.match(errorLines.join('\n'), /source= must be an https:\/\/ URL/);
			for (const [args, refusal] of [
				[[`source=https://store.example/x`, `file=${archive}`], /takes source= or file, not both/],
				[[`source=https://store.example/x`, 'cancel=true'], /takes source= or cancel, not both/],
				[[`source=https://store.example/x`, 'resume=true'], /takes source= or resume, not both/],
			]) {
				for (const where of [['target=example.com'], []]) {
					process.env.HOME = path.join(testDir, where.length ? testDir : 'no-credentials');
					process.argv = ['node', 'harper', 'restore_backup', 'database=orders', ...args, ...where];
					await assert.rejects(runBackupCommand('restore_backup'), refusal, `${args} ${where}`);
				}
			}
			assert.strictEqual(requests, 0);
		});

		it('refuses source= with Harper stopped, rather than restoring the latest managed backup', async () => {
			const { resolveDatabasePath } = require('#src/resources/databases');
			const { restoreReceiptPath } = require('#src/dataLayer/restoreReceipt');
			const name = `restore_archive_cli_source_${process.pid}`;
			const receiptPath = restoreReceiptPath(resolveDatabasePath(name));
			fs.ensureDirSync(path.dirname(receiptPath));
			const receipt = JSON.stringify({ version: 2, operation_id: 'op', route: 'on_restart', state: 'pending' });
			fs.writeFileSync(receiptPath, receipt);
			process.env.HOME = path.join(testDir, 'no-credentials');
			try {
				process.argv = ['node', 'harper', 'restore_backup', `database=${name}`, 'source=https://store.example/x'];
				await assert.rejects(runBackupCommand('restore_backup'), /source= needs the server running/);
				assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), receipt);
			} finally {
				fs.removeSync(path.dirname(receiptPath));
			}
		});

		it('keeps a bearer out of the redacted request, as typed and as sent', () => {
			const typed = cliOperationsModule.redactCredentials({
				operation: 'restore_backup',
				source: 'https://store.example/redeem/SECRET/orders.tar.gz?sig=SECRET',
				sas: 'SECRET',
				account_key: 'SECRET',
				secret_access_key: 'SECRET',
				session_token: 'SECRET',
			});
			assert.ok(!JSON.stringify(typed).includes('SECRET'), JSON.stringify(typed));
			assert.match(typed.source, /^https:\/\/store\.example/);
			const sent = cliOperationsModule.redactCredentials({
				operation: 'restore_backup_archive',
				source: { type: 's3', credentials: { secret_access_key: 'SECRET' } },
			});
			assert.ok(!JSON.stringify(sent).includes('SECRET'));
			const exported = cliOperationsModule.redactCredentials({
				operation: 'export_backup_archive',
				destination: { type: 's3', credentials: { secret_access_key: 'SECRET' } },
			});
			assert.ok(!JSON.stringify(exported).includes('SECRET'));
			assert.strictEqual(
				cliOperationsModule.redactCredentials({ destination: 's3://bucket/dir/orders.tar.gz' }).destination,
				's3://bucket/***'
			);
		});
	});
});
