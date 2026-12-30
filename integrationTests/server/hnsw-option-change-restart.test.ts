/**
 * Changing a structural HNSW option on a populated table with a rolling restart (harper#5724).
 *
 * The outgoing HTTP workers keep serving writes, and hold the index they opened under the old options, while
 * the rebuild under the new options runs.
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

// One HTTP worker on Windows, so nothing overlaps; see rolling-restart.test.ts for Bun.
const skip = process.platform === 'win32' || process.env.HARPER_RUNTIME === 'bun';

type Distance = 'cosine' | 'euclidean';
type Case = { name: string; from: string; to: string; distance?: Distance };
const CASES: Case[] = [
	{ name: 'native plane to JS graph', from: 'nativePlane: true', to: 'nativePlane: false' },
	{ name: 'JS graph to native plane', from: 'nativePlane: false', to: 'nativePlane: true' },
	{
		name: 'distance',
		from: 'nativePlane: false, distance: "cosine"',
		to: 'nativePlane: false, distance: "euclidean"',
		distance: 'euclidean',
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

const DISTANCES: Record<Distance, (a: number[], b: number[]) => number> = {
	euclidean: (a, b) => Math.hypot(...a.map((component, i) => component - b[i])),
	cosine: (a, b) =>
		1 - a.reduce((sum, component, i) => sum + component * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b)),
};

for (const { name, from, to, distance = 'cosine' } of CASES) {
	for (let round = 0; round < ROUNDS; round++) {
		suite(`HNSW option change with a rolling restart: ${name} (round ${round})`, { skip }, (ctx: ContextWithHarper) => {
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

			/** Queries whose nearest row is another one under the other distance, by a margin quantization cannot blur. */
			async function assertRankedBy(ranking: Distance, when: string): Promise<void> {
				const rankedRows = (target: number[], by: Distance) =>
					[...expected]
						.map(([id, embedding]) => ({ id, distance: DISTANCES[by](target, embedding) }))
						.sort((a, b) => a.distance - b.distance);
				const other = ranking === 'cosine' ? 'euclidean' : 'cosine';
				let compared = 0;
				for (let seed = ROWS; seed < ROWS + 200 && compared < 5; seed++) {
					const target = vectorOf(seed, 0);
					const [first, second] = rankedRows(target, ranking);
					if (first.distance > second.distance * 0.9 || rankedRows(target, other)[0].id === first.id) continue;
					const [nearest] = await search(target, 50);
					strictEqual(nearest?.id, first.id, `${when}: the row nearest to query ${seed} by ${ranking} distance`);
					compared++;
				}
				ok(compared > 0, 'no query tells the distances apart');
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
				await assertRankedBy('cosine', 'before the change');
			});

			after(async () => {
				await teardownHarper(ctx as unknown as StartedHarperTestContext);
			});

			test('every row stays searchable and writable', async () => {
				let deploying = true;
				const acknowledged = { rest: 0, operations: 0 };
				const serverErrors: string[] = [];
				const writer = async (via: 'rest' | 'operations', offset: number) => {
					for (let revision = 1; deploying; revision++) {
						for (let row = offset; row < ROWS && deploying; row += 7) {
							const id = idOf(row);
							const embedding = vectorOf(row, revision);
							let succeeded = false;
							try {
								if (via === 'rest') {
									const response = await rest('PATCH', `/OptionChange/${id}`, { embedding });
									succeeded = response.ok;
									if (response.status === 500) {
										const body = await response.text().catch(() => 'the body was cut off');
										serverErrors.push(`PATCH ${id}: ${body}`);
									}
								} else {
									const response = await client
										.req()
										.send({ operation: 'update', table: 'OptionChange', records: [{ id, embedding }] });
									succeeded = response.status === 200 && response.body.update_hashes?.length === 1;
									if (response.status === 500) serverErrors.push(`update ${id}: ${response.text}`);
								}
							} catch {
								// a worker's listener closes under a rolling restart
							}
							if (succeeded) {
								expected.set(id, embedding);
								acknowledged[via]++;
							} else {
								// it may have committed all the same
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
				ok(acknowledged.rest > 0 && acknowledged.operations > 0, `acknowledged ${JSON.stringify(acknowledged)}`);
				deepStrictEqual(serverErrors.slice(0, 5), [], `${serverErrors.length} writes answered 500 during the change`);
				for (const id of unsettled) {
					const response = await rest('GET', `/OptionChange/${id}`);
					strictEqual(response.status, 200, `GET ${id}`);
					expected.set(id, ((await response.json()) as any).embedding);
				}
				await assertEveryRowFound('after the change');
				await assertRankedBy(distance, 'after the change');
				await patchAndDelete('after the change', 1001);
				await assertEveryRowFound('after writes');

				await killHarper(ctx as unknown as StartedHarperTestContext);
				await startHarper(ctx, START_OPTIONS);
				client = createApiClient(ctx.harper);
				await assertEveryRowFound('after a cold restart');
				await assertRankedBy(distance, 'after a cold restart');
				await patchAndDelete('after a cold restart', 1002);
				await assertEveryRowFound('after writes following a cold restart');
			});
		});
	}
}
