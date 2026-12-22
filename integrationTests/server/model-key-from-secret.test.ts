/**
 * A model entry's `apiKey: ${NAME}` is supplied by a global-tier stored secret (harper#4424).
 *
 * The fixture registers custody under the `secretCustody` name, which the main thread starts before
 * the root config load, as Harper Pro's custody does.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { startHarper, killHarper, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const SECRET_NAME = 'MODEL_KEY_TEST_API_KEY';
const SECRET_VALUE = 'sk-model-key-from-the-secrets-store';

function authHeader(ctx: ContextWithHarper): string {
	return `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`;
}

async function operation(ctx: ContextWithHarper, body: object): Promise<Response> {
	return fetch(ctx.harper.operationsAPIURL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': authHeader(ctx) },
		body: JSON.stringify(body),
	});
}

async function modelIds(ctx: ContextWithHarper): Promise<string[]> {
	const response = await fetch(`${ctx.harper.httpURL}/v1/models`, { headers: { Authorization: authHeader(ctx) } });
	assert.equal(response.status, 200);
	const body = (await response.json()) as { data: Array<{ id: string }> };
	return body.data.map((model) => model.id);
}

// Workers copy the main thread's environment, so only `threads.count: 0` shows what the main thread registered.
for (const threadCount of [0, 2]) {
	suite(
		`model apiKey from a stored secret (threads.count ${threadCount})`,
		{ skip: process.platform === 'win32' },
		(ctx: ContextWithHarper) => {
			let provider: Server;
			let scratchDirectory: string;
			let startOptions: Parameters<typeof startHarper>[1];
			const authorizationsSeen: string[] = [];

			before(async () => {
				provider = createServer((request, response) => {
					authorizationsSeen.push(request.headers.authorization ?? '');
					request.resume();
					request.on('end', () => {
						response.setHeader('Content-Type', 'application/json');
						response.end(
							JSON.stringify({
								id: 'chatcmpl-test',
								object: 'chat.completion',
								model: 'test-model',
								choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
								usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
							})
						);
					});
				});
				await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));

				scratchDirectory = mkdtempSync(join(tmpdir(), 'model-key-from-secret-'));
				const custodyFile = join(scratchDirectory, 'custody.json');
				writeFileSync(
					custodyFile,
					JSON.stringify(
						generateKeyPairSync('rsa', {
							modulusLength: 2048,
							publicKeyEncoding: { type: 'spki', format: 'pem' },
							privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
						})
					)
				);

				startOptions = {
					config: {
						threads: { count: threadCount },
						rest: { webSocket: true },
						modelsGateway: { enabled: true },
						secretCustody: true,
						models: {
							generative: {
								default: {
									backend: 'openai',
									apiKey: `\${${SECRET_NAME}}`,
									baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
									model: 'test-model',
								},
							},
						},
					},
					env: {
						HARPER_BUILTIN_COMPONENTS:
							'secretCustody=@/integrationTests/server/fixtures/model-key-from-secret/custody.js',
						MODEL_KEY_TEST_CUSTODY_FILE: custodyFile,
					},
				};
				await startHarper(ctx, startOptions);
			});

			after(async () => {
				await teardownHarper(ctx);
				if (provider) await new Promise((resolve) => provider.close(resolve));
				if (scratchDirectory) rmSync(scratchDirectory, { recursive: true, force: true });
			});

			test('the entry is not registered while nothing supplies the key', async () => {
				assert.ok(!(await modelIds(ctx)).includes('default'));
			});

			test('after set_secret and a restart, the model serves with the stored key', async () => {
				const stored = await operation(ctx, {
					operation: 'set_secret',
					name: SECRET_NAME,
					value: SECRET_VALUE,
					processEnv: true,
				});
				assert.equal(stored.status, 200, await stored.text());

				await killHarper(ctx);
				await startHarper(ctx, startOptions);

				assert.ok((await modelIds(ctx)).includes('default'), 'the model is registered after the restart');
				const completion = await fetch(`${ctx.harper.httpURL}/v1/chat/completions`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'Authorization': authHeader(ctx) },
					body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hello' }] }),
				});
				assert.equal(completion.status, 200, await completion.text());
				assert.equal(authorizationsSeen.at(-1), `Bearer ${SECRET_VALUE}`);
			});
		}
	);
}

// harper#4471 and harper#5162: a rotated or deleted global secret, applied by restart_service rather than a cold start.
// The main thread keeps running, so its models re-apply on the reload; the HTTP workers are replaced.
suite(
	'model apiKey from a rotated stored secret (threads.count 2)',
	{ skip: process.platform === 'win32' },
	(ctx: ContextWithHarper) => {
		let provider: Server;
		let scratchDirectory: string;
		let portFile: string;
		let startOptions: Parameters<typeof startHarper>[1];
		const requests: Array<{ authorization: string; fromMain: boolean }> = [];
		// hdb.log can stay in the first boot's log directory after a restart, so every candidate is read.
		const logDirectories: string[] = [];
		const noteLogDirectory = () => logDirectories.push(ctx.harper.logDir ?? join(ctx.harper.dataRootDir, 'log'));

		// restart_service answers once its job is queued and then rolls the workers, so until the job completes a
		// request can reach a worker from before it, which would satisfy a wait for the previous step's answer.
		async function restartHttpWorkers() {
			const restarted = await operation(ctx, { operation: 'restart_service', service: 'http_workers' });
			const text = await restarted.text();
			assert.equal(restarted.status, 200, text);
			const jobId = JSON.parse(text).job_id;
			assert.ok(jobId, `no job id in ${text}`);
			const deadline = Date.now() + 60_000;
			let last = '';
			while (Date.now() < deadline) {
				const job = await operation(ctx, { operation: 'get_job', id: jobId });
				last = await job.text();
				const record = [JSON.parse(last)].flat()[0];
				if (record?.status === 'COMPLETE') return;
				assert.notEqual(record?.status, 'ERROR', last);
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
			assert.fail(`restart_service job ${jobId} did not complete: ${last}`);
		}

		/** The bearer the main thread sends, or the reason it sent none. */
		async function mainThreadBearer(): Promise<string> {
			const port = readFileSync(portFile, 'utf8');
			const before = requests.length;
			const result = (await (await fetch(`http://127.0.0.1:${port}/`)).json()) as {
				generated: boolean;
				error?: string;
			};
			if (!result.generated) return `not generated: ${result.error}`;
			return requests.slice(before).find((request) => request.fromMain)?.authorization ?? 'no request';
		}

		/** The bearer an HTTP worker sends, or its status when it does not serve the model. */
		async function workerBearer(): Promise<string> {
			const before = requests.length;
			const completion = await fetch(`${ctx.harper.httpURL}/v1/chat/completions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Authorization': authHeader(ctx), 'Connection': 'close' },
				body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'from-worker' }] }),
			});
			const body = await completion.text();
			if (completion.status !== 200) {
				let code;
				try {
					code = JSON.parse(body)?.error?.code;
				} catch {}
				return `HTTP ${completion.status}${code ? ` ${code}` : ''}`;
			}
			return requests.slice(before).find((request) => !request.fromMain)?.authorization ?? 'no request';
		}

		async function eventually(read: () => Promise<string>, expected: string) {
			const deadline = Date.now() + 60_000;
			let last = '';
			while (Date.now() < deadline) {
				last = await read().catch((error) => `error: ${error.message}`);
				if (last === expected) return;
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
			assert.equal(last, expected);
		}

		before(async () => {
			provider = createServer((request, response) => {
				let body = '';
				request.on('data', (chunk) => (body += chunk));
				request.on('end', () => {
					requests.push({ authorization: request.headers.authorization ?? '', fromMain: body.includes('from-main') });
					response.setHeader('Content-Type', 'application/json');
					response.end(
						JSON.stringify({
							id: 'chatcmpl-test',
							object: 'chat.completion',
							model: 'test-model',
							choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
							usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
						})
					);
				});
			});
			await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));

			scratchDirectory = mkdtempSync(join(tmpdir(), 'model-key-rotation-'));
			const custodyFile = join(scratchDirectory, 'custody.json');
			portFile = join(scratchDirectory, 'main-probe-port');
			writeFileSync(
				custodyFile,
				JSON.stringify(
					generateKeyPairSync('rsa', {
						modulusLength: 2048,
						publicKeyEncoding: { type: 'spki', format: 'pem' },
						privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
					})
				)
			);
			startOptions = {
				config: {
					threads: { count: 2 },
					rest: { webSocket: true },
					modelsGateway: { enabled: true },
					secretCustody: true,
					mainProbe: true,
					models: {
						generative: {
							default: {
								backend: 'openai',
								apiKey: `\${${SECRET_NAME}}`,
								baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
								model: 'test-model',
							},
						},
					},
				},
				env: {
					HARPER_BUILTIN_COMPONENTS:
						'secretCustody=@/integrationTests/server/fixtures/model-key-from-secret/custody.js,' +
						'mainProbe=@/integrationTests/server/fixtures/model-key-from-secret/mainProbe.js',
					MODEL_KEY_TEST_CUSTODY_FILE: custodyFile,
					MODEL_KEY_TEST_MAIN_PROBE_PORT_FILE: portFile,
				},
			};
			await startHarper(ctx, startOptions);
			noteLogDirectory();
			const stored = await operation(ctx, {
				operation: 'set_secret',
				name: SECRET_NAME,
				value: 'sk-v1',
				processEnv: true,
			});
			assert.equal(stored.status, 200, await stored.text());
			await killHarper(ctx);
			rmSync(portFile, { force: true });
			await startHarper(ctx, startOptions);
			noteLogDirectory();
		});

		after(async () => {
			await teardownHarper(ctx);
			if (provider) await new Promise((resolve) => provider.close(resolve));
			if (scratchDirectory) rmSync(scratchDirectory, { recursive: true, force: true });
		});

		test('the main thread and the HTTP workers serve the stored key', async () => {
			await eventually(mainThreadBearer, 'Bearer sk-v1');
			await eventually(workerBearer, 'Bearer sk-v1');
		});

		test('after a rotation and restart_service, the main thread sends the new key as the workers do', async () => {
			const stored = await operation(ctx, { operation: 'set_secret', name: SECRET_NAME, value: 'sk-v2' });
			assert.equal(stored.status, 200, await stored.text());
			await restartHttpWorkers();
			await eventually(workerBearer, 'Bearer sk-v2');
			assert.equal(await mainThreadBearer(), 'Bearer sk-v2');
		});

		test('after the secret is set to an empty value and restart_service, the main thread stops sending the old key', async () => {
			const emptied = await operation(ctx, { operation: 'set_secret', name: SECRET_NAME, value: '' });
			assert.equal(emptied.status, 200, await emptied.text());
			await restartHttpWorkers();
			await eventually(workerBearer, 'HTTP 404 model_not_found');
			assert.equal(await mainThreadBearer(), "not generated: No backend registered for 'generative.default'");

			const restored = await operation(ctx, { operation: 'set_secret', name: SECRET_NAME, value: 'sk-v3' });
			assert.equal(restored.status, 200, await restored.text());
			await restartHttpWorkers();
			await eventually(workerBearer, 'Bearer sk-v3');
			assert.equal(await mainThreadBearer(), 'Bearer sk-v3');
		});

		test('after a delete and restart_service, the main thread stops sending the deleted key', async () => {
			const deleted = await operation(ctx, { operation: 'delete_secret', name: SECRET_NAME });
			assert.equal(deleted.status, 200, await deleted.text());
			await restartHttpWorkers();
			await eventually(workerBearer, 'HTTP 404 model_not_found');
			assert.equal(await mainThreadBearer(), "not generated: No backend registered for 'generative.default'");
		});

		test('no HTTP worker reports the stored value as a pre-existing environment value', () => {
			const logs = [...new Set(logDirectories)].map((directory) => join(directory, 'hdb.log')).filter(existsSync);
			assert.ok(logs.length > 0, `no hdb.log in ${logDirectories.join(', ')}`);
			const falseWarnings = logs
				.flatMap((path) => readFileSync(path, 'utf8').split('\n'))
				.filter((line) => line.includes('the pre-existing environment value wins'));
			assert.deepEqual(falseWarnings, []);
		});
	}
);
