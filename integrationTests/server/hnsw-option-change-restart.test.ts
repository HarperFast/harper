/**
 * Changing a structural HNSW option on a populated table with a rolling restart (harper#5724).
 *
 * The redeploy declares the new options on the main thread and starts the rebuild while the outgoing
 * HTTP workers still serve and still hold the index they opened under the old options.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	killHarper,
	startHarper,
	targz,
	teardownHarper,
	type ContextWithHarper,
	type StartedHarperTestContext,
} from '@harperfast/integration-testing';
// @ts-expect-error no type declarations on .mjs utils
import { createApiClient } from '../apiTests/utils/client.mjs';

const PROJECT = 'hnsw-option-change';
const WORKERS = 4;
const ROWS = 150;
const DIMENSIONS = 8;
const ROUNDS = Number(process.env.HNSW_OPTION_CHANGE_ROUNDS || 1);
const RESTART_TIMEOUT_MS = 120_000;
const CONVERGE_TIMEOUT_MS = 60_000;
const START_OPTIONS = { config: { threads: { count: WORKERS } }, env: {} };

type Case = { name: string; from: string; to: string };
const CASES: Case[] = [
	{ name: 'native plane to JS graph', from: 'nativePlane: true', to: 'nativePlane: false' },
	{ name: 'JS graph to native plane', from: 'nativePlane: false', to: 'nativePlane: true' },
	{
		name: 'distance',
		from: 'nativePlane: false, distance: "cosine"',
		to: 'nativePlane: false, distance: "euclidean"',
	},
	{
		name: 'quantization',
		from: 'nativePlane: false, quantization: "int8"',
		to: 'nativePlane: false, quantization: "none"',
	},
];

function schemaOf(options: string): string {
	return `type OptionChange @table(audit: true) @export {
	id: ID! @primaryKey
	note: String
	embedding: [Float] @indexed(type: "HNSW", ${options})
}
`;
}

/** A deterministic vector per (row, revision), so a stale graph node is a wrong answer and not a near miss. */
function vectorOf(row: number, revision: number): number[] {
	let state = (row * 7919 + revision * 104729 + 1) >>> 0;
	return Array.from({ length: DIMENSIONS }, () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.round((state / 2 ** 31 - 1) * 1000) / 1000;
	});
}

for (const { name, from, to } of CASES) {
	for (let round = 0; round < ROUNDS; round++) {
		suite(`HNSW option change with a rolling restart: ${name} (round ${round})`, (ctx: ContextWithHarper) => {
			let client: any;
			// what each row's last acknowledged write left; a row is absent once deleted
			const expected = new Map<string, number[]>();
			const idOf = (row: number) => `row-${row}`;

			async function httpWorkers(): Promise<number[]> {
				const response = await client.req().send({ operation: 'system_information', attributes: ['threads'] });
				strictEqual(response.status, 200, response.text);
				return response.body.threads.filter(({ name }) => name === 'http').map(({ threadId }) => threadId);
			}

			/** Resolves once the rolling restart has replaced every worker; the operation itself answers before that. */
			async function deploy(options: string): Promise<void> {
				const outgoing = new Set(await httpWorkers());
				const stage = await mkdtemp(join(tmpdir(), 'hnsw-option-change-'));
				try {
					await writeFile(join(stage, 'config.yaml'), "graphqlSchema:\n  files: 'schema.graphql'\nrest: true\n");
					await writeFile(join(stage, 'schema.graphql'), schemaOf(options));
					const response = await client
						.req()
						.send({ operation: 'deploy_component', project: PROJECT, payload: await targz(stage), restart: true })
						.timeout(180_000);
					strictEqual(response.status, 200, `deploy_component: ${response.text}`);
				} finally {
					await rm(stage, { recursive: true, force: true });
				}
				const deadline = Date.now() + RESTART_TIMEOUT_MS;
				for (;;) {
					const serving = await httpWorkers();
					if (serving.length === WORKERS && !serving.some((threadId) => outgoing.has(threadId))) return;
					ok(Date.now() < deadline, `workers ${[...outgoing]} were not all replaced: ${serving}`);
					await sleep(100);
				}
			}

			function rest(method: string, path: string, body?: unknown): Promise<Response> {
				return fetch(`${client.restURL}${path}`, {
					method,
					headers: { ...client.headers, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			}

			async function search(target: number[], limit: number): Promise<any[]> {
				const response = await rest('QUERY', '/OptionChange/', {
					sort: { attribute: 'embedding', target, waitForIndexMilliseconds: 10_000 },
					select: ['id', 'embedding'],
					limit,
				});
				const text = await response.text();
				if (response.status !== 200) throw new Error(`QUERY returned ${response.status}: ${text}`);
				return JSON.parse(text);
			}

			async function assertEveryRowFound(when: string): Promise<void> {
				const wanted = [...expected.keys()].sort();
				const deadline = Date.now() + CONVERGE_TIMEOUT_MS;
				for (;;) {
					let found: string[] | undefined;
					let failure: unknown;
					try {
						found = (await search(vectorOf(0, 0), ROWS * 2)).map(({ id }) => id).sort();
					} catch (error) {
						failure = error;
					}
					if (found?.length === wanted.length && found.every((id, i) => id === wanted[i])) break;
					if (Date.now() > deadline) {
						if (failure) throw failure;
						deepStrictEqual(found, wanted, `${when}: vector search misses or invents rows`);
					}
					await sleep(250);
				}
				for (const [id, embedding] of expected) {
					const [nearest] = await search(embedding, 5);
					strictEqual(nearest?.id, id, `${when}: the nearest row to the vector of ${id}`);
				}
			}

			async function patchAndDelete(when: string, revision: number): Promise<void> {
				const rows = [...expected.keys()].map((id) => Number(id.slice(4)));
				const failures: string[] = [];
				for (const row of rows) {
					const id = idOf(row);
					if (row % 5 === revision % 5) {
						const response = await rest('DELETE', `/OptionChange/${id}`);
						if (response.ok) expected.delete(id);
						else failures.push(`DELETE ${id}: ${response.status} ${await response.text()}`);
					} else {
						const embedding = vectorOf(row, revision);
						const response = await rest('PATCH', `/OptionChange/${id}`, { embedding });
						if (response.ok) expected.set(id, embedding);
						else failures.push(`PATCH ${id}: ${response.status} ${await response.text()}`);
					}
				}
				deepStrictEqual(failures.slice(0, 5), [], `${when}: ${failures.length} of ${rows.length} writes failed`);
			}

			before(async () => {
				await startHarper(ctx, START_OPTIONS);
				client = createApiClient(ctx.harper);
				await deploy(from);
				const records = Array.from({ length: ROWS }, (_, row) => ({ id: idOf(row), embedding: vectorOf(row, 0) }));
				const response = await client.req().send({ operation: 'insert', table: 'OptionChange', records });
				strictEqual(response.status, 200, response.text);
				for (const { id, embedding } of records) expected.set(id, embedding);
				await assertEveryRowFound('before the change');
			});

			after(async () => {
				await teardownHarper(ctx as unknown as StartedHarperTestContext);
			});

			test('every row stays searchable and writable', async () => {
				let deploying = true;
				let acknowledged = 0;
				const writer = async (via: 'rest' | 'operations', offset: number) => {
					for (let revision = 1; deploying; revision++) {
						for (let row = offset; row < ROWS && deploying; row += 7) {
							const id = idOf(row);
							const embedding = vectorOf(row, revision);
							let succeeded = false;
							try {
								if (via === 'rest') succeeded = (await rest('PATCH', `/OptionChange/${id}`, { embedding })).ok;
								else {
									const response = await client
										.req()
										.send({ operation: 'update', table: 'OptionChange', records: [{ id, embedding }] });
									succeeded = response.status === 200 && response.body.update_hashes?.length === 1;
								}
							} catch {
								// a worker's listener closes under a rolling restart
							}
							if (succeeded) {
								expected.set(id, embedding);
								acknowledged++;
							} else {
								// an unanswered write may or may not have committed: read the row back
								unsettled.add(id);
							}
							await sleep(2);
						}
					}
				};
				const unsettled = new Set<string>();
				const writers = [writer('rest', 0), writer('rest', 1), writer('operations', 2)];
				try {
					await deploy(to);
				} finally {
					deploying = false;
					await Promise.all(writers);
				}
				ok(acknowledged > 0, 'no write was acknowledged during the restart');
				for (const id of unsettled) {
					const response = await rest('GET', `/OptionChange/${id}`);
					strictEqual(response.status, 200, `GET ${id}`);
					expected.set(id, ((await response.json()) as any).embedding);
				}
				await assertEveryRowFound('after the change');
				await patchAndDelete('after the change', 1001);
				await assertEveryRowFound('after writes');

				await killHarper(ctx as unknown as StartedHarperTestContext);
				await startHarper(ctx, START_OPTIONS);
				client = createApiClient(ctx.harper);
				await assertEveryRowFound('after a cold restart');
				await patchAndDelete('after a cold restart', 1002);
				await assertEveryRowFound('after writes following a cold restart');
			});
		});
	}
}
