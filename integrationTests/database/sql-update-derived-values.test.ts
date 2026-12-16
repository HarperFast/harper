/**
 * A SQL `UPDATE ... SET` that the legacy engine runs writes the `@computed` and `@relationship` values its
 * expressions read. Under the default `sql.engine: auto` those are the statements the v2 engine hands back:
 * an unindexed WHERE, `CONCAT`, `CASE` and `->`. Each is run over the operations API and read back by key.
 *
 * Run:
 *   npm run build && npm run test:integration -- "integrationTests/database/sql-update-derived-values.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

import {
	setupHarperWithFixture,
	teardownHarper,
	killHarper,
	startHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient, createHeaders } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sql-update-derived-values');
const skipSuite = process.platform === 'win32';
const PASSWORD = 'Sql-update-pw-5324!';

const OWNER = { id: 'o1', name: 'Olive' };
const ACCOUNT = { id: 'a1', name: 'Acme Corp', tier: 'enterprise', ownerId: 'o1' };
const INVOICE = { accountId: 'a1', status: 'open', amount: 5, label: 'keep', note: 'n' };
const READ = { read: true, insert: false, update: false, delete: false, attribute_permissions: [] };

function config(engine: 'auto' | 'legacy') {
	return { threads: { count: 2 }, sql: { engine, allowFullScan: false } };
}

for (const storageEngine of ['rocksdb', 'lmdb'] as const) {
	const env: Record<string, string> = storageEngine === 'lmdb' ? { HARPER_STORAGE_ENGINE: 'lmdb' } : {};

	suite(
		`SQL UPDATE SET reads @computed and @relationship values [${storageEngine}]`,
		{ skip: skipSuite },
		(ctx: ContextWithHarper) => {
			let client: ReturnType<typeof createApiClient>;
			let headers: Record<'super' | 'editor', Record<string, string>>;
			let nextInvoice = 0;

			function connect() {
				client = createApiClient(ctx.harper);
				headers = { super: client.headers, editor: createHeaders('sql_update_editor', PASSWORD) };
			}
			const sql = (as: 'super' | 'editor', statement: string) =>
				client.reqAs(headers[as]).send({ operation: 'sql', sql: statement });

			// each statement gets a row of its own, so no result depends on an earlier one
			async function invoice() {
				const id = `inv-${++nextInvoice}`;
				await client
					.req()
					.send({
						operation: 'insert',
						database: 'billing',
						table: 'Invoice',
						records: [{ ...INVOICE, id, code: `CODE-${id}` }],
					})
					.expect(200);
				return { id, byId: `id = '${id}'`, byCode: `code = 'CODE-${id}'` };
			}
			async function stored(id: string) {
				const response = await client
					.req()
					.send({
						operation: 'search_by_id',
						database: 'billing',
						table: 'Invoice',
						ids: [id],
						get_attributes: ['label', 'note'],
					})
					.expect(200);
				return response.body[0];
			}
			async function assertWrites(as: 'super' | 'editor', set: string, where: 'byId' | 'byCode', expected: any) {
				const row = await invoice();
				const statement = `UPDATE billing.Invoice SET ${set} WHERE ${row[where]}`;
				const response = await sql(as, statement);
				strictEqual(response.status, 200, `${as} ${statement}: ${JSON.stringify(response.body)}`);
				deepStrictEqual(response.body.update_hashes, [row.id], `${as} ${statement}`);
				deepStrictEqual(
					await stored(row.id),
					{ label: INVOICE.label, note: INVOICE.note, ...expected },
					`${as} ${statement}`
				);
			}

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: config('auto'), env });
				connect();
				const configuration = await client.req().send({ operation: 'get_configuration' }).expect(200);
				strictEqual(configuration.body.sql.engine, 'auto');
				const database = join(
					configuration.body.rootPath,
					'database',
					storageEngine === 'lmdb' ? 'billing.mdb' : 'billing'
				);
				ok(existsSync(database), `expected the billing database at ${database}`);
				await client
					.req()
					.send({
						operation: 'add_role',
						role: 'sql_update_editor',
						permission: {
							super_user: false,
							billing: { tables: { Invoice: { ...READ, insert: true, update: true }, Account: READ } },
						},
					})
					.expect(200);
				await client
					.req()
					.send({
						operation: 'add_user',
						role: 'sql_update_editor',
						username: 'sql_update_editor',
						password: PASSWORD,
						active: true,
					})
					.expect(200);
				for (const [table, record] of [
					['Owner', OWNER],
					['Account', ACCOUNT],
				] as const)
					await client
						.req()
						.send({ operation: 'insert', database: 'billing', table, records: [record] })
						.expect(200);
			});

			after(async () => {
				await teardownHarper(ctx);
			});

			async function assertDerivedValuesAreWritten(wheres: ('byId' | 'byCode')[]) {
				for (const as of ['super', 'editor'] as const) {
					for (const where of wheres) {
						await assertWrites(as, 'label = computedTag', where, { label: 'OPEN' });
						await assertWrites(as, 'label = chainedTag', where, { label: 'TAG:OPEN' });
					}
					await assertWrites(as, "label = CONCAT(label, '-', computedTag)", 'byId', { label: 'keep-OPEN' });
					await assertWrites(as, "label = CASE WHEN amount >= 0 THEN computedTag ELSE 'NONE' END", 'byId', {
						label: 'OPEN',
					});
				}
				for (const where of wheres) {
					await assertWrites('super', 'label = account->name', where, { label: ACCOUNT.name });
					await assertWrites('super', 'label = account->owner->name', where, { label: OWNER.name });
					await assertWrites('super', 'note = account', where, { note: ACCOUNT });
					// a relationship stays unset for any other caller, beside a @computed that resolves
					await assertWrites('editor', 'note = account, label = computedTag', where, { label: 'OPEN', note: null });
				}
			}

			async function assertRefusedAndUnchanged(
				response: { status: number; body: any },
				statement: string,
				id: string,
				attribute: string
			) {
				strictEqual(response.status, 500, `${statement}: ${JSON.stringify(response.body)}`);
				ok(
					String(response.body.error).includes(`the @computed attribute "${attribute}" has no resolver`),
					`${statement}: ${JSON.stringify(response.body)}`
				);
				deepStrictEqual(await stored(id), { label: INVOICE.label, note: INVOICE.note }, statement);
			}

			// no thread has a resolver for `orphanTag`, so the statement is refused wherever it runs
			async function assertUnresolvedIsRefused(where: 'byId' | 'byCode') {
				const row = await invoice();
				const statement = `UPDATE billing.Invoice SET label = orphanTag WHERE ${row[where]}`;
				await assertRefusedAndUnchanged(await sql('super', statement), statement, row.id, 'orphanTag');
			}

			// `resolvedTag` has a resolver only where the application is loaded, which REST is and the thread running a
			// `sql` operation need not be: the statement writes the value or is refused, and never writes the null it read
			async function assertApplicationResolverIsNeverWrittenAsNull(where: 'byId' | 'byCode') {
				const row = await invoice();
				const read = await client.reqRest(`/Invoice/${row.id}`).expect(200);
				strictEqual(read.body.resolvedTag, 'open/5');
				const statement = `UPDATE billing.Invoice SET label = resolvedTag WHERE ${row[where]}`;
				const response = await sql('super', statement);
				if (response.status !== 200) return assertRefusedAndUnchanged(response, statement, row.id, 'resolvedTag');
				deepStrictEqual(await stored(row.id), { label: 'open/5', note: INVOICE.note }, statement);
			}

			test('sql.engine auto: the statements the v2 engine hands back to legacy', async () => {
				await assertDerivedValuesAreWritten(['byCode']);
				await assertUnresolvedIsRefused('byCode');
				await assertApplicationResolverIsNeverWrittenAsNull('byCode');
			});

			test('sql.engine auto: a statement the v2 engine runs writes the same @computed value', async () => {
				await assertWrites('super', 'label = computedTag', 'byId', { label: 'OPEN' });
			});

			test('sql.engine legacy, after a restart: every statement, and what was written before it', async () => {
				const row = await invoice();
				const written = await sql('super', `UPDATE billing.Invoice SET label = chainedTag WHERE ${row.byCode}`);
				strictEqual(written.status, 200, JSON.stringify(written.body));

				await killHarper(ctx);
				await startHarper(ctx, { config: config('legacy'), env });
				connect();
				const configuration = await client.req().send({ operation: 'get_configuration' }).expect(200);
				strictEqual(configuration.body.sql.engine, 'legacy');

				deepStrictEqual(await stored(row.id), { label: 'TAG:OPEN', note: INVOICE.note });
				await assertDerivedValuesAreWritten(['byId', 'byCode']);
				for (const where of ['byId', 'byCode'] as const) {
					await assertUnresolvedIsRefused(where);
					await assertApplicationResolverIsNeverWrittenAsNull(where);
				}
			});
		}
	);
}
