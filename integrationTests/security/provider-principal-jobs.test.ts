/**
 * An identity-provider principal cannot start a job, even from application code that calls
 * `server.operation()` without `authorize`: a job process loads no application schema, so a table's
 * `@rowAccess` rules do not exist there. Database users start the same jobs as before.
 *
 * The principal is a real one: a token signed here, verified against a key set served over HTTPS.
 *
 * Run: npm run build && npm run test:integration -- "integrationTests/security/provider-principal-jobs.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { createServer, type Server } from 'node:https';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import forge from 'node-forge';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient, createHeaders } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'fixtures/provider-principal-jobs');
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

const ISSUER = 'https://idp.example.com';
const AUDIENCE = 'provider-principal-jobs';
const ROLE = 'provider_jobs_role';
const DATABASE_USER = { username: 'provider_jobs_user', password: 'Provider-jobs-5725!' };
const NOTES = [
	{ id: 'alice-1', ownerId: 'alice', body: 'hers' },
	{ id: 'bob-1', ownerId: 'bob', body: 'his' },
];
const LONG_AFTER_THE_WRITES = '2099-01-01T00:00:00.000Z';

function selfSignedCertificate() {
	const keys = forge.pki.rsa.generateKeyPair(2048);
	const certificate = forge.pki.createCertificate();
	certificate.publicKey = keys.publicKey;
	certificate.serialNumber = '01';
	certificate.validity.notBefore = new Date(Date.now() - 86_400_000);
	certificate.validity.notAfter = new Date(Date.now() + 86_400_000);
	const name = [{ name: 'commonName', value: 'localhost' }];
	certificate.setSubject(name);
	certificate.setIssuer(name);
	certificate.setExtensions([
		{ name: 'basicConstraints', cA: true },
		{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] },
	]);
	certificate.sign(keys.privateKey, forge.md.sha256.create());
	return { cert: forge.pki.certificateToPem(certificate), key: forge.pki.privateKeyToPem(keys.privateKey) };
}

suite('jobs started for an identity-provider principal', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const aliceToken = `Bearer ${jwt.sign({ sub: 'alice' }, signing.privateKey, {
		algorithm: 'RS256',
		keyid: 'key-1',
		issuer: ISSUER,
		audience: AUDIENCE,
		expiresIn: 3600,
	})}`;
	const databaseUser = createHeaders(DATABASE_USER.username, DATABASE_USER.password).Authorization;
	let superUser: string;
	let client: ReturnType<typeof createApiClient>;
	let keyServer: Server;
	let workDir: string;

	async function admin(operation: Record<string, unknown>) {
		const { body } = await client.req().send(operation).expect(200);
		return body;
	}
	async function readNotes(authorization: string) {
		const response = await fetch(`${ctx.harper.httpURL}/Note/`, { headers: { authorization } });
		return { status: response.status, body: await response.json() };
	}
	async function runAs(authorization: string, operation: Record<string, unknown>, authorize?: boolean) {
		const response = await fetch(`${ctx.harper.httpURL}/RunOperation/`, {
			method: 'POST',
			headers: { authorization, 'content-type': 'application/json' },
			body: JSON.stringify({ operation, authorize }),
		});
		return { status: response.status, text: await response.text() };
	}
	async function finishedJob(started: { status: number; text: string }) {
		strictEqual(started.status, 200, started.text);
		const { job_id } = JSON.parse(started.text);
		const deadline = Date.now() + 60_000;
		let job: any;
		while (Date.now() < deadline) {
			[job] = await admin({ operation: 'get_job', id: job_id });
			if (job?.status === 'COMPLETE' || job?.status === 'ERROR') break;
			await sleep(200);
		}
		strictEqual(job?.status, 'COMPLETE', JSON.stringify(job));
	}
	const jobRows = () =>
		admin({ operation: 'search_by_value', database: 'system', table: 'hdb_job', attribute: 'id', value: '*' });
	const storedNotes = async () =>
		(await admin({
			operation: 'search_by_value',
			database: 'data',
			table: 'Note',
			attribute: 'id',
			value: '*',
			get_attributes: ['id', 'ownerId', 'body'],
		})) as typeof NOTES;
	const exportNotes = (filename: string) => ({
		operation: 'export_local',
		path: workDir,
		filename,
		format: 'json',
		search_operation: {
			operation: 'search_by_value',
			database: 'data',
			table: 'Note',
			attribute: 'id',
			value: '*',
			get_attributes: ['id'],
		},
	});
	const loadNotes = (id: string) => ({
		operation: 'csv_data_load',
		action: 'insert',
		database: 'data',
		table: 'Note',
		data: `id,ownerId,body\n${id},bob,loaded\n`,
	});

	before(async () => {
		workDir = mkdtempSync(join(tmpdir(), 'provider-principal-jobs-'));
		const { cert, key } = selfSignedCertificate();
		const caFile = join(workDir, 'ca.pem');
		writeFileSync(caFile, cert);
		const jwk = { ...signing.publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'RS256' };
		keyServer = createServer({ cert, key }, (_request, response) => {
			response.setHeader('content-type', 'application/json');
			response.end(JSON.stringify({ keys: [jwk] }));
		});
		await new Promise<void>((listening) => keyServer.listen(0, '127.0.0.1', listening));

		await setupHarperWithFixture(ctx, FIXTURE_PATH, { env: { NODE_EXTRA_CA_CERTS: caFile } });
		client = createApiClient(ctx.harper);
		superUser = client.headers.Authorization;
		await admin({
			operation: 'add_role',
			role: ROLE,
			permission: {
				super_user: false,
				data: {
					tables: { Note: { read: true, insert: true, update: true, delete: true, attribute_permissions: [] } },
				},
			},
		});
		await admin({ operation: 'add_user', role: ROLE, active: true, ...DATABASE_USER });
		await admin({ operation: 'insert', database: 'data', table: 'Note', records: NOTES });
		await admin({
			operation: 'add_identity_provider',
			name: 'acme',
			issuer: ISSUER,
			audience: AUDIENCE,
			algorithms: ['RS256'],
			jwksUri: `https://127.0.0.1:${(keyServer.address() as AddressInfo).port}/jwks.json`,
			roles: { default: ROLE },
		});
		const deadline = Date.now() + 30_000;
		while ((await readNotes(aliceToken)).status !== 200 && Date.now() < deadline) await sleep(100);
	});

	after(async () => {
		await teardownHarper(ctx);
		keyServer?.close();
		if (workDir) rmSync(workDir, { recursive: true, force: true });
	});

	test('the principal reads only its own rows', async () => {
		const { status, body } = await readNotes(aliceToken);
		strictEqual(status, 200, JSON.stringify(body));
		deepStrictEqual(
			body.map((note: { id: string }) => note.id),
			['alice-1']
		);
	});

	test('an operation that runs in the calling thread keeps to its rows', async () => {
		const { search_operation } = exportNotes('unused');
		const { status, text } = await runAs(aliceToken, search_operation);
		strictEqual(status, 200, text);
		deepStrictEqual(JSON.parse(text), [{ id: 'alice-1' }]);
	});

	test('it cannot start a job, whatever authorize is', async () => {
		const jobsBefore = (await jobRows()).length;
		const csvFile = join(workDir, 'notes.csv');
		writeFileSync(csvFile, 'id,ownerId,body\nfrom-file,bob,loaded\n');
		const load = { action: 'insert', database: 'data', table: 'Note' };
		const s3 = {
			aws_access_key_id: 'id',
			aws_secret_access_key: 'secret',
			bucket: 'notes',
			key: 'notes.csv',
			region: 'us-east-1',
		};
		const jobs = [
			exportNotes('as-alice'),
			{ ...exportNotes('as-alice'), operation: 'export_to_s3', s3 },
			loadNotes('from-data'),
			{ operation: 'csv_file_load', ...load, file_path: csvFile },
			{ operation: 'csv_url_load', ...load, csv_url: 'https://127.0.0.1:1/notes.csv' },
			{ operation: 'import_from_s3', ...load, s3 },
			{ operation: 'delete_records_before', database: 'data', table: 'Note', date: LONG_AFTER_THE_WRITES },
		];
		for (const job of jobs) {
			for (const authorize of [undefined, false, true]) {
				const { status, text } = await runAs(aliceToken, job, authorize);
				strictEqual(status, 403, `${job.operation} with authorize ${authorize}: ${status} ${text}`);
				match(text, new RegExp(`'${job.operation}' is not available to identity-provider principals`));
			}
		}
		strictEqual((await jobRows()).length, jobsBefore, 'no job was created');
		ok(!existsSync(join(workDir, 'as-alice.json')), 'nothing was exported');
		deepStrictEqual(
			(await storedNotes()).sort((a, b) => a.id.localeCompare(b.id)),
			NOTES
		);
	});

	for (const [who, authorization] of [
		['a database user', () => databaseUser],
		['a super user', () => superUser],
	] as const) {
		test(`${who} still starts jobs`, async () => {
			const name = who.replaceAll(' ', '-');
			await finishedJob(await runAs(authorization(), loadNotes(name)));
			ok((await storedNotes()).some((note) => note.id === name));
			await finishedJob(await runAs(authorization(), exportNotes(name)));
			const exported = JSON.parse(readFileSync(join(workDir, `${name}.json`), 'utf8'));
			for (const id of ['alice-1', 'bob-1', name]) {
				ok(
					exported.some((note: { id: string }) => note.id === id),
					`${id} is exported`
				);
			}
		});
	}
});
