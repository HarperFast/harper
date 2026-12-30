import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { copyFile, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	startHarper,
	teardownHarper,
	sendOperation,
	targz,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import { waitForLogMatches } from './waitForLog.ts';

const targets = ['data', 'inventory'];

for (const isolated of [false, true]) {
	const skip =
		process.env.HARPER_STORAGE_ENGINE === 'lmdb' ||
		(isolated && (process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32'));
	suite(`dataLoader on a ${isolated ? 'dedicated' : 'shared'} worker`, { skip }, (ctx: ContextWithHarper) => {
		before(async () => {
			// Keep the isolated worker's socket path within the platform limit.
			const dataRootDir = await mkdtemp(
				join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'seeds-')
			);
			ctx.harper = { dataRootDir } as any;
			await startHarper(ctx, {
				config: { threads: { count: isolated ? 1 : 2 }, ...(isolated && { tls: { unixDomainSockets: true } }) },
			});
			for (const database of [...targets, 'shared']) await op({ operation: 'create_database', database });
		});
		after(async () => teardownHarper(ctx));

		function op(body: Record<string, unknown>) {
			return sendOperation(ctx.harper, body);
		}

		async function hashes(): Promise<{ id: string; hash: string }[]> {
			return op({
				operation: 'search_by_conditions',
				database: 'system',
				table: 'hdb_dataloader_hash',
				conditions: [{ search_attribute: 'id', search_type: 'greater_than', search_value: '0' }],
				get_attributes: ['*'],
			});
		}

		async function deploy(project: string, revision: string) {
			const branch = project !== 'base';
			const source = join(ctx.harper.dataRootDir, revision);
			// Flat, because Windows cannot drop a live component that has a watched subdirectory (harper#4137).
			await mkdir(source, { recursive: true });
			await copyFile(
				join(import.meta.dirname, 'fixtures/branched-data-loader/resources.js'),
				join(source, 'resources.js')
			);
			await writeFile(
				join(source, 'config.yaml'),
				`dataLoader:\n  files: '*.json'\njsResource:\n  files: resources.js\n  urlPath: ${project}\nrest: true\n`
			);
			const loaded: RegExp[] = [];
			async function seed(database: string, table: string, ids: string[]) {
				const name = `${revision}-${database}-${table}.json`;
				await writeFile(
					join(source, name),
					JSON.stringify({
						database: database === 'data' ? undefined : database,
						table,
						records: ids.map((id) => ({ id, label: database + '-' + revision })),
					})
				);
				loaded.push(new RegExp('Data loader processed file: ' + name));
			}
			for (const database of targets) {
				await seed(database, 'Seed', branch ? ['old', 'new'] : ['old']);
				if (branch) await seed(database, 'Added', ['new']);
			}
			if (!isolated && revision === 'recreated') await seed('shared', 'Seed', ['old']);
			await op({
				operation: 'deploy_component',
				project,
				payload: await targz(source),
				restart: true,
				host: project + '.example.test',
				...(branch && { isolated, branchedDatabases: isolated ? true : targets }),
			});
			await waitForLogMatches(join(ctx.harper.logDir ?? join(ctx.harper.dataRootDir, 'log'), 'hdb.log'), loaded, 30000);
		}

		async function read(project: string, path: string) {
			const { admin, httpURL, dataRootDir } = ctx.harper;
			const url = new URL(httpURL);
			const headers = {
				host: project + '.example.test',
				authorization: 'Basic ' + Buffer.from(admin.username + ':' + admin.password).toString('base64'),
			};
			const sockets = join(dataRootDir, 'sockets');
			const mirror =
				isolated &&
				project !== 'base' &&
				(await readdir(sockets)).find((name) => name.startsWith('app-' + project + '-') && name.endsWith(':9927.sock'));
			const address = mirror ? { socketPath: join(sockets, mirror) } : { hostname: url.hostname, port: url.port };
			const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
				get({ ...address, path: '/' + project + path, headers, signal: AbortSignal.timeout(15000) }, resolve).on(
					'error',
					reject
				);
			});
			let body = '';
			for await (const chunk of response) body += chunk;
			assert.strictEqual(response.statusCode, 200, body);
			return JSON.parse(body);
		}

		test('keeps seed writes, subscriber events and hashes with their database copy', { timeout: 180000 }, async () => {
			await deploy('base', 'original');
			const initial = await hashes();
			assert.strictEqual(initial.length, 2);

			async function preview(project: string, revision: string) {
				await deploy(project, revision);
				for (const database of targets) {
					const label = database + '-' + revision;
					assert.deepStrictEqual(await read('base', '/Seeds/' + database), { changed: database + '-original' });
					assert.ok(!('Added' in (await op({ operation: 'describe_database', database }))));
					assert.deepStrictEqual(await read(project, '/Seeds/' + database), {
						changed: label,
						inserted: label,
						inferred: label,
					});
				}
			}
			await preview('p', 'first');
			assert.deepStrictEqual(await hashes(), initial);
			await preview('p', 'reloaded');
			assert.deepStrictEqual(await hashes(), initial);
			await preview('q', 'second');
			assert.deepStrictEqual(await hashes(), initial);
			const dropped = await op({ operation: 'drop_component', project: 'p', restart: !isolated });
			assert.strictEqual(dropped.branchesRemoved, true);
			await preview('p', 'recreated');
			if (isolated) assert.deepStrictEqual(await hashes(), initial);
			else {
				assert.deepStrictEqual(await read('base', '/Seeds/shared'), { changed: 'shared-recreated' });
				const afterShared = await hashes();
				assert.strictEqual(afterShared.length, initial.length + 1);
				for (const entry of initial)
					assert.deepStrictEqual(
						afterShared.find(({ id }) => id === entry.id),
						entry
					);
			}
			await deploy('base', 'production');
			for (const database of targets) {
				assert.deepStrictEqual(await read('base', '/Seeds/' + database), { changed: database + '-production' });
				await op({ operation: 'insert', database, table: 'Seed', records: [{ id: 'end', label: 'end' }] });
				assert.deepStrictEqual((await read('base', '/SeedEvents/' + database)).labels, [
					database + '-original',
					database + '-production',
				]);
			}
		});
	});
}
