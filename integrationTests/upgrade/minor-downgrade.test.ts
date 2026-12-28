/**
 * Minor-version rollback: previous minor → current build → previous minor again → current build,
 * all on one data directory.
 *
 * `dataLayer/DESIGN.md` ("Version gate at startup: downgrades prompt, and only the minor direction is
 * confirmable") makes a confirmed minor downgrade a supported path, so the older binary must read
 * and write everything the newer build wrote, and the data must survive going forward again. Each
 * install in HARPER_PREVIOUS_MINOR_PATH (see minorVersionFixtures.ts) is a rollback target. Rolling
 * back to an older minor must refuse without CONFIRM_DOWNGRADE when there is no TTY; rolling back
 * within a minor (5.3.x while `package.json` says 5.3.x) must boot without it.
 *
 * A table created on 5.3.0 or later is unreadable on 5.2.x (#3102). The checks on that table report
 * TODO when they observe exactly that defect and fail on anything else; the runner fails a run on
 * any failing test, TODO or not.
 */
import { suite, test, before, after, type TestContext } from 'node:test';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import {
	HarperStartupError,
	killHarper,
	setupHarperWithFixture,
	startHarper,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import {
	CURRENT_VERSION,
	FIRST_BOOT_ENV,
	NO_PREVIOUS_MINOR,
	SUITE_TIMEOUT_MS,
	previousMinorInstalls,
	skipCrossVersion,
} from './minorVersionFixtures.ts';
import { NEW_TABLE, NEW_TABLE_TARGET_ROW, rollbackMatrix, type Row } from './rollbackMatrix.ts';

const FIXTURE_PATH = resolve(import.meta.dirname, 'minor-downgrade');
const KNOWN_ISSUE = 'https://github.com/HarperFast/harper/issues/3102';
// The gate exits about 2 s into boot; an absolute deadline also catches a gate that keeps logging while it waits.
const REFUSAL_DEADLINE_MS = 30_000;
const majorMinor = (version: string) => version.split('.').slice(0, 2).map(Number);

if (previousMinorInstalls.length === 0) suite('minor-version rollback', { skip: NO_PREVIOUS_MINOR }, () => {});

for (const target of previousMinorInstalls) {
	const [currentMajor, currentMinor] = majorMinor(CURRENT_VERSION);
	const [targetMajor, targetMinor] = majorMinor(target.version);
	const minorDowngrade = targetMajor === currentMajor && targetMinor < currentMinor;
	const knownIssueApplies = targetMajor === 5 && targetMinor < 3;
	const v = `v${target.version}`;

	suite(
		`rollback ${v} → current (${CURRENT_VERSION}) → ${v} → current: every binary's rows survive`,
		{ skip: skipCrossVersion, timeout: SUITE_TIMEOUT_MS },
		(ctx: ContextWithHarper) => {
			const {
				expectedRows,
				write,
				readAll,
				readDataVersion,
				assertEveryRow,
				seedOnTarget,
				writeAsCurrentBuild,
				writeAsTarget,
			} = rollbackMatrix(ctx);

			/**
			 * #3102: on a target before 5.3.0, the table the current build created reads as exactly
			 * `defect`. Anything else is an ordinary failure.
			 */
			function assertNewTable(t: TestContext, actual: Row[], defect: Row[], phase: string) {
				const rows = expectedRows(NEW_TABLE);
				if (knownIssueApplies && !isDeepStrictEqual(actual, rows) && isDeepStrictEqual(actual, defect)) {
					t.todo(`${KNOWN_ISSUE}: ${phase}`);
					t.diagnostic(`${phase}: read ${JSON.stringify(actual)}, expected ${JSON.stringify(rows)}`);
					return;
				}
				deepStrictEqual(actual, rows, `${phase}: search_by_value on ${NEW_TABLE}`);
			}

			before(
				async () => {
					await setupHarperWithFixture(ctx, FIXTURE_PATH, {
						config: {},
						env: FIRST_BOOT_ENV,
						harperBinPath: target.binPath,
					});
					await seedOnTarget(`${v} before upgrade`);
				},
				{ timeout: SUITE_TIMEOUT_MS }
			);

			after(async () => {
				await teardownHarper(ctx);
			});

			test(`upgrade: the current build reads ${v} data, records ${CURRENT_VERSION}, and takes new rows, an attribute and a table`, async () => {
				await killHarper(ctx);
				await startHarper(ctx, { config: {}, env: {} });
				strictEqual(await readDataVersion(), CURRENT_VERSION, 'the current build records its version');
				await assertEveryRow('current build after upgrade');

				await writeAsCurrentBuild();

				await assertEveryRow('current build after its own writes');
				deepStrictEqual(await readAll(NEW_TABLE), expectedRows(NEW_TABLE), `current build: ${NEW_TABLE}`);
			});

			test(
				minorDowngrade
					? `gate: with no TTY and no CONFIRM_DOWNGRADE, ${v} exits within ${REFUSAL_DEADLINE_MS} ms naming the override`
					: `gate: ${v} shares the current minor and boots without CONFIRM_DOWNGRADE`,
				async (t) => {
					strictEqual(targetMajor, currentMajor, 'HARPER_PREVIOUS_MINOR_PATH must name installs of the current major');
					await killHarper(ctx);
					const options = { config: {}, env: { CONFIRM_DOWNGRADE: undefined }, harperBinPath: target.binPath };
					if (!minorDowngrade) {
						await startHarper(ctx, options);
						return;
					}
					const startedAt = Date.now();
					const refusal = await startHarper(ctx, { ...options, startupMaxMs: REFUSAL_DEADLINE_MS }).then(
						() => undefined,
						(error: unknown) => error
					);
					t.diagnostic(`${v} refused after ${Date.now() - startedAt} ms`);
					ok(
						refusal instanceof HarperStartupError,
						`${v} booted over ${CURRENT_VERSION} data without CONFIRM_DOWNGRADE`
					);
					match(
						refusal.message,
						/^Harper process failed with exit code\/signal [1-9]/,
						'the gate must refuse by exiting non-zero, not by waiting until the startup deadline'
					);
					match(refusal.message, /CONFIRM_DOWNGRADE=yes/, 'the refusal must name the override');
				}
			);

			test(`rollback: ${v} boots with CONFIRM_DOWNGRADE=yes and reads every row both binaries wrote`, async () => {
				await killHarper(ctx);
				await startHarper(ctx, { config: {}, env: { CONFIRM_DOWNGRADE: 'yes' }, harperBinPath: target.binPath });
				strictEqual(
					await readDataVersion(),
					minorDowngrade ? target.version : CURRENT_VERSION,
					minorDowngrade ? 'a confirmed downgrade records the older version' : 'a same-minor rollback keeps the stamp'
				);
				await assertEveryRow(`${v} after rollback`);
			});

			test(`rollback: ${v} writes to every table it can already read`, async () => {
				await writeAsTarget();
				await assertEveryRow(`${v} after its own writes`);
			});

			test(`rollback: ${v} reads the rows the current build wrote to the table it created`, async (t) => {
				assertNewTable(t, await readAll(NEW_TABLE), [], `${v} reading ${NEW_TABLE}`);
			});

			test(`rollback: ${v} writes to the table the current build created and reads the row back`, async (t) => {
				await write(NEW_TABLE, [NEW_TABLE_TARGET_ROW]);
				assertNewTable(
					t,
					await readAll(NEW_TABLE),
					[NEW_TABLE_TARGET_ROW],
					`${v} reading ${NEW_TABLE} after writing to it`
				);
			});

			test('round trip: the current build reads every row all three phases wrote', async () => {
				await killHarper(ctx);
				await startHarper(ctx, { config: {}, env: {} });
				strictEqual(await readDataVersion(), CURRENT_VERSION, 'the re-upgrade records the current version');
				await assertEveryRow('current build after round trip');
			});

			test(`round trip: the current build reads the row ${v} wrote to the table the current build created`, async (t) => {
				assertNewTable(
					t,
					await readAll(NEW_TABLE),
					expectedRows(NEW_TABLE).filter(({ id }) => id !== NEW_TABLE_TARGET_ROW.id),
					`current build reading ${NEW_TABLE} after round trip`
				);
			});
		}
	);
}
