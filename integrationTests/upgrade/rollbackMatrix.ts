/**
 * The rows, reads and writes the minor-version rollback suites share: one expected-state model per
 * suite, checked through the operations API, SQL, REST, indexed searches and the audit log after
 * every change of binary. The fixture application must declare the exported `Gadget` table
 * (see `minor-downgrade/schema.graphql`).
 */
import { deepStrictEqual, strictEqual } from 'node:assert';
import { sendOperation, type ContextWithHarper } from '@harperfast/integration-testing';
import {
	SEEDED_AUDIT_IDS,
	seededAuditSubjects,
	seededThings,
	buildWidget,
	buildWidgets,
	seedMinorFixtures,
} from './minorVersionFixtures.ts';

const REQUEST_TIMEOUT_MS = 30_000;
export const NEW_TABLE = 'born_on_current';
export const NEW_TABLE_TARGET_ROW = { id: 'n-2', v: 'target' };

export type Row = { id: string } & Record<string, unknown>;

const byId = (a: Row, b: Row) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function rollbackMatrix(ctx: ContextWithHarper) {
	const expected = new Map<string, Map<string, Row>>();
	const expectedAudit = SEEDED_AUDIT_IDS.map((id) => `upsert:${id}`);
	const track = (table: string, rows: Row[]) => {
		const tableRows = expected.get(table) ?? new Map<string, Row>();
		for (const row of rows) tableRows.set(row.id, row);
		expected.set(table, tableRows);
	};
	const expectedRows = (table: string) => [...(expected.get(table)?.values() ?? [])].sort(byId);

	function adminAuthorization() {
		const { username, password } = ctx.harper.admin;
		return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
	}

	async function restGet(path: string) {
		const response = await fetch(`${ctx.harper.httpURL}${path}`, {
			headers: { Authorization: adminAuthorization() },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		strictEqual(response.status, 200, `GET ${path}`);
		return response.json();
	}

	async function write(table: string, rows: Row[]) {
		const response = await sendOperation(ctx.harper, { operation: 'upsert', table, records: rows });
		deepStrictEqual([...response.upserted_hashes].sort(), rows.map(({ id }) => id).sort(), `upsert into ${table}`);
		track(table, rows);
		if (table === 'audit_subject') expectedAudit.push(`upsert:${rows.map(({ id }) => id).join(',')}`);
	}

	async function readAll(table: string): Promise<Row[]> {
		const rows: Row[] = await sendOperation(ctx.harper, {
			operation: 'search_by_value',
			table,
			search_attribute: 'id',
			search_value: '*',
			get_attributes: ['*'],
		});
		return rows.sort(byId);
	}

	async function readDataVersion(): Promise<string> {
		const records = await sendOperation(ctx.harper, {
			operation: 'search_by_value',
			database: 'system',
			table: 'hdb_info',
			search_attribute: 'info_id',
			search_value: '*',
			get_attributes: ['info_id', 'data_version_num'],
		});
		return records.sort((a, b) => a.info_id - b.info_id).at(-1).data_version_num;
	}

	async function conditionIds(table: string, attribute: string, value: string) {
		const rows: Row[] = await sendOperation(ctx.harper, {
			operation: 'search_by_conditions',
			table,
			conditions: [{ attribute, comparator: 'equals', value }],
		});
		return rows.map(({ id }) => id).sort();
	}
	const expectedIds = (table: string, attribute: string, value: string) =>
		expectedRows(table)
			.filter((row) => row[attribute] === value)
			.map(({ id }) => id)
			.sort();

	async function assertEveryRow(phase: string) {
		for (const table of ['things', 'widgets', 'audit_subject', 'Gadget'])
			deepStrictEqual(await readAll(table), expectedRows(table), `${phase}: search_by_value on ${table}`);

		const sqlRows: Row[] = await sendOperation(ctx.harper, { operation: 'sql', sql: 'SELECT * FROM data.things' });
		deepStrictEqual(
			sqlRows
				.map((row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as Row)
				.sort(byId),
			expectedRows('things'),
			`${phase}: SQL on things`
		);

		for (const gadget of expectedRows('Gadget'))
			deepStrictEqual(await restGet(`/Gadget/${gadget.id}`), gadget, `${phase}: REST GET /Gadget/${gadget.id}`);

		const indexProbes = [
			['widgets', 'name', 'widget-7'],
			['widgets', 'name', 'widget-44'],
			['widgets', 'name', 'widget-45'],
			['widgets', 'category', 'A'],
			['widgets', 'category', 'B'],
			['widgets', 'category', 'C'],
		];
		// searching an attribute the table does not have yet is a 400
		if (expectedRows('things').some((row) => 'extra' in row))
			indexProbes.push(['things', 'extra', 'x-current'], ['things', 'extra', 'x-target']);
		for (const [table, attribute, value] of indexProbes)
			deepStrictEqual(
				await conditionIds(table, attribute, value),
				expectedIds(table, attribute, value),
				`${phase}: indexed search ${table}.${attribute} = ${value}`
			);
		for (const name of ['gadget-0', 'gadget-0-current', 'gadget-6', 'gadget-8']) {
			const rows: Row[] = await restGet(`/Gadget/?name=${name}`);
			deepStrictEqual(
				rows.map(({ id }) => id).sort(),
				expectedIds('Gadget', 'name', name),
				`${phase}: REST GET /Gadget/?name=${name}`
			);
		}

		const audit = await sendOperation(ctx.harper, {
			operation: 'read_audit_log',
			schema: 'data',
			table: 'audit_subject',
		});
		deepStrictEqual(
			audit.map((entry: { operation: string; ids: string[] }) => `${entry.operation}:${entry.ids.join(',')}`),
			expectedAudit,
			`${phase}: read_audit_log on audit_subject`
		);
	}

	/** On the previous minor, freshly installed: the shared fixtures and the first Gadget rows. */
	async function seedOnTarget(phase: string) {
		await seedMinorFixtures(ctx.harper);
		track('things', seededThings());
		track('widgets', buildWidgets());
		track('audit_subject', seededAuditSubjects());
		await write(
			'Gadget',
			Array.from({ length: 5 }, (_, i) => ({ id: `g-${i}`, name: `gadget-${i}`, phase: 'previous' }))
		);
		await assertEveryRow(phase);
	}

	/** On the current build: new rows, overwrites, an attribute and a table. */
	async function writeAsCurrentBuild() {
		await write(
			'things',
			Array.from({ length: 5 }, (_, i) => ({ id: `t-${15 + i}`, label: `thing-${15 + i}-current`, count: 15 + i }))
		);
		await write('things', [{ id: 't-5', label: 'thing-5-current', count: 500 }]);
		await sendOperation(ctx.harper, { operation: 'create_attribute', table: 'things', attribute: 'extra' });
		await write('things', [
			{ id: 't-20', label: 'thing-20-current', count: 20, extra: 'x-current' },
			{ id: 't-6', label: 'thing-6-current', count: 600, extra: 'x-current' },
		]);
		await write(
			'widgets',
			Array.from({ length: 5 }, (_, i) => buildWidget(40 + i))
		);
		await write('widgets', [{ ...buildWidget(1), category: 'A' }]);
		await write('audit_subject', [{ id: 'a-5', value: 'val-5-current' }]);
		await write('audit_subject', [{ id: 'a-1', value: 'val-1-current' }]);
		await write('Gadget', [
			{ id: 'g-0', name: 'gadget-0-current', phase: 'current' },
			...Array.from({ length: 3 }, (_, i) => ({ id: `g-${5 + i}`, name: `gadget-${5 + i}`, phase: 'current' })),
		]);
		await sendOperation(ctx.harper, {
			operation: 'create_table',
			table: NEW_TABLE,
			primary_key: 'id',
			attributes: [
				{ name: 'id', type: 'ID' },
				{ name: 'v', type: 'String' },
			],
		});
		await write(NEW_TABLE, [
			{ id: 'n-0', v: 'current' },
			{ id: 'n-1', v: 'current' },
		]);
	}

	/** Back on the previous minor: writes to every table it could already read. */
	async function writeAsTarget() {
		await write('things', [
			{ id: 't-21', label: 'thing-21-target', count: 21, extra: 'x-target' },
			{ id: 't-7', label: 'thing-7-target', count: 700, extra: 'x-target' },
		]);
		await write('widgets', [buildWidget(45), { ...buildWidget(2), category: 'B' }]);
		await write('audit_subject', [{ id: 'a-6', value: 'val-6-target' }]);
		await write('audit_subject', [{ id: 'a-2', value: 'val-2-target' }]);
		await write('Gadget', [{ id: 'g-8', name: 'gadget-8', phase: 'target' }]);
	}

	return {
		expectedRows,
		write,
		readAll,
		readDataVersion,
		assertEveryRow,
		seedOnTarget,
		writeAsCurrentBuild,
		writeAsTarget,
	};
}
