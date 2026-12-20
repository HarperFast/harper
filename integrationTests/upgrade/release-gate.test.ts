/**
 * Release gate for one-way features (harper#5174): previous minor → this build, not activated →
 * previous minor again, on one data directory. A node upgraded in place writes nothing the minor it
 * came from cannot read until an operator runs `activate_features`, so the previous minor must boot
 * and read everything this build wrote before activation. A feature that turns itself on before
 * activation, or a default-on change that leaves data the previous minor cannot read, fails here.
 *
 * The target is the HARPER_PREVIOUS_MINOR_PATH install (see minorVersionFixtures.ts) one minor
 * below `package.json`. HARPER_TEST_REQUIRE_PREVIOUS_MINOR=1, set on the Linux Node job, makes a
 * missing target a failure instead of a skip. The cross-version suite skips under Bun and on
 * Windows (`skipCrossVersion`); the new-install suite runs everywhere.
 *
 * `release-gate/gatedFeature.js` registers the test-only feature in this build's process; nothing
 * on `main` is registered yet.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
	killHarper,
	sendOperation,
	setupHarperWithFixture,
	startHarper,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import {
	CURRENT_VERSION,
	FIRST_BOOT_ENV,
	SUITE_TIMEOUT_MS,
	previousMinorInstalls,
	skipCrossVersion,
} from './minorVersionFixtures.ts';
import { NEW_TABLE, NEW_TABLE_TARGET_ROW, rollbackMatrix } from './rollbackMatrix.ts';
import { FEATURE_NAME, WRITTEN_FILE } from './release-gate/gatedFeature.js';

const FIXTURE_PATH = resolve(import.meta.dirname, 'release-gate');
const STATE_FILE = 'feature-activation.json';
const REQUEST_TIMEOUT_MS = 30_000;
const LIMITED = { role: 'release_gate_limited_role', username: 'release_gate_limited', password: 'ReleaseGate-pw!1' };
const WITH_FIXTURE_FEATURE = {
	HARPER_BUILTIN_COMPONENTS: 'releaseGateFeature=@/integrationTests/upgrade/release-gate/gatedFeature.js',
};
const majorMinor = (version: string) => version.split('.').slice(0, 2).map(Number);
const minorOf = (version: string) => majorMinor(version).join('.');
const [currentMajor, currentMinor] = majorMinor(CURRENT_VERSION);
const RUNNING_MINOR = minorOf(CURRENT_VERSION);

type FeatureStatus = { name: string; version: string; restartRequired: boolean; enabled: boolean; state: string };
type Status = {
	restartRequired: boolean;
	featureActivation: { runningVersion: string; activatedVersion: string | null; features: FeatureStatus[] };
};

const isAfter = (version: string, activated: string) => {
	const [major, minor] = majorMinor(version);
	const [activatedMajor, activatedMinor] = majorMinor(activated);
	return major > activatedMajor || (major === activatedMajor && minor > activatedMinor);
};

function gate(ctx: ContextWithHarper) {
	const status = (): Promise<Status> => sendOperation(ctx.harper, { operation: 'get_status' });
	const fixtureOf = ({ featureActivation }: Status) => {
		const fixture = featureActivation.features.find(({ name }) => name === FEATURE_NAME);
		ok(fixture, `${FEATURE_NAME} must be registered, or the checks on registered features pass on nothing`);
		return fixture;
	};
	/** Through a Resource on a worker thread, which has to hand the operation to the main thread. */
	async function activateFromWorker(username = ctx.harper.admin.username, password = ctx.harper.admin.password) {
		const response = await fetch(`${ctx.harper.httpURL}/ActivateFromWorker/`, {
			method: 'POST',
			headers: {
				'Authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
				'Content-Type': 'application/json',
			},
			body: '{}',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		strictEqual(response.status, 200, 'POST /ActivateFromWorker/');
		const answer = await response.json();
		strictEqual(answer.isMainThread, false, 'the request must be served by a worker thread');
		return answer;
	}
	const written = () => existsSync(join(ctx.harper.dataRootDir, WRITTEN_FILE));
	const stateFile = () => JSON.parse(readFileSync(join(ctx.harper.dataRootDir, STATE_FILE), 'utf8'));
	const writeStateFile = (content: { activatedVersion: string }) =>
		writeFileSync(join(ctx.harper.dataRootDir, STATE_FILE), JSON.stringify(content));
	return { status, fixtureOf, activateFromWorker, written, stateFile, writeStateFile };
}

const target = previousMinorInstalls.find(({ version }) => {
	const [major, minor] = majorMinor(version);
	return major === currentMajor && minor === currentMinor - 1;
});

if (!target) {
	const missing = `HARPER_PREVIOUS_MINOR_PATH names no ${currentMajor}.${currentMinor - 1} install`;
	if (process.env.HARPER_TEST_REQUIRE_PREVIOUS_MINOR === '1' && !skipCrossVersion)
		test('release gate: the previous minor is installed', () => ok(false, missing));
	else suite('release gate', { skip: missing }, () => {});
} else {
	const v = `v${target.version}`;
	const previousMinor = minorOf(target.version);

	suite(
		`release gate ${v} → current (${CURRENT_VERSION}), not activated → ${v} → activated`,
		{ skip: skipCrossVersion, timeout: SUITE_TIMEOUT_MS },
		(ctx: ContextWithHarper) => {
			const { expectedRows, write, readAll, assertEveryRow, seedOnTarget, writeAsCurrentBuild, writeAsTarget } =
				rollbackMatrix(ctx);
			const { status, fixtureOf, activateFromWorker, written, stateFile, writeStateFile } = gate(ctx);
			const startCurrent = () => startHarper(ctx, { config: {}, env: WITH_FIXTURE_FEATURE });
			const startTarget = () =>
				startHarper(ctx, { config: {}, env: { CONFIRM_DOWNGRADE: 'yes' }, harperBinPath: target.binPath });

			async function assertNothingActivated(phase: string) {
				const current = await status();
				strictEqual(current.featureActivation.runningVersion, CURRENT_VERSION, phase);
				strictEqual(current.featureActivation.activatedVersion, previousMinor, `${phase}: activated version`);
				deepStrictEqual(stateFile(), { activatedVersion: previousMinor }, `${phase}: ${STATE_FILE}`);
				const fixture = fixtureOf(current);
				deepStrictEqual(
					{ state: fixture.state, enabled: fixture.enabled, version: fixture.version },
					{ state: 'waiting', enabled: false, version: RUNNING_MINOR },
					`${phase}: the fixture feature`
				);
				deepStrictEqual(
					current.featureActivation.features
						.filter(({ version, enabled }) => isAfter(version, previousMinor) && enabled)
						.map(({ name }) => name),
					[],
					`${phase}: a registered feature is on before activation`
				);
				strictEqual(current.restartRequired, false, `${phase}: nothing is pending a restart`);
				strictEqual(written(), false, `${phase}: the fixture feature wrote before activation`);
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

			test(`upgrade: the current build keeps every registered feature off and records ${previousMinor} as activated`, async () => {
				await killHarper(ctx);
				await startCurrent();
				await assertNothingActivated('current build after upgrade');
				await assertEveryRow('current build after upgrade');

				await writeAsCurrentBuild();
				await assertEveryRow('current build after its own writes');
				deepStrictEqual(await readAll(NEW_TABLE), expectedRows(NEW_TABLE), `current build: ${NEW_TABLE}`);
				await assertNothingActivated('current build after its own writes');
			});

			test(`rollback: ${v} boots on the root the current build wrote, reads every row and writes`, async () => {
				await killHarper(ctx);
				await startTarget();
				await assertEveryRow(`${v} after rollback`);
				deepStrictEqual(await readAll(NEW_TABLE), expectedRows(NEW_TABLE), `${v}: ${NEW_TABLE}`);

				await writeAsTarget();
				await write(NEW_TABLE, [NEW_TABLE_TARGET_ROW]);
				await assertEveryRow(`${v} after its own writes`);
				deepStrictEqual(await readAll(NEW_TABLE), expectedRows(NEW_TABLE), `${v}: ${NEW_TABLE} after writing`);
			});

			// The file is written here rather than by activating, so the step does not depend on what an
			// activated feature goes on to write.
			test(`${v} starts cleanly when ${STATE_FILE} names the running version`, async () => {
				await killHarper(ctx);
				const afterRollback = stateFile();
				deepStrictEqual(afterRollback, { activatedVersion: previousMinor }, `${v} left the file as it found it`);
				writeStateFile({ activatedVersion: RUNNING_MINOR });
				try {
					await startTarget();
					await assertEveryRow(`${v} over an activated ${STATE_FILE}`);
					deepStrictEqual(stateFile(), { activatedVersion: RUNNING_MINOR }, `${v} leaves the file alone`);
					await killHarper(ctx);
				} finally {
					writeStateFile(afterRollback);
				}
				await startTarget();
			});

			test('re-upgrade: the activated version survives the round trip and nothing has turned on', async () => {
				await killHarper(ctx);
				await startCurrent();
				await assertNothingActivated('current build after the round trip');
				await assertEveryRow('current build after the round trip');
			});

			test('activate_features, asked of a worker: lists the fixture feature as needing a restart, and a second call activates nothing', async () => {
				const { result: response, error } = await activateFromWorker();
				strictEqual(error, undefined);
				strictEqual(response.activatedVersion, RUNNING_MINOR);
				strictEqual(response.previousActivatedVersion, previousMinor);
				ok(
					response.activated.some(({ name }: FeatureStatus) => name === FEATURE_NAME),
					'the response lists the fixture feature as activated'
				);
				ok(response.restartRequired.includes(FEATURE_NAME), 'the response lists it as needing a restart');
				deepStrictEqual(stateFile(), { activatedVersion: RUNNING_MINOR });

				const pending = await status();
				strictEqual(pending.featureActivation.activatedVersion, RUNNING_MINOR);
				deepStrictEqual(
					{ state: fixtureOf(pending).state, enabled: fixtureOf(pending).enabled },
					{ state: 'restart-pending', enabled: false }
				);
				strictEqual(pending.restartRequired, true, 'get_status reports the pending restart');
				strictEqual(written(), false, 'a restart-bound feature does not start writing in a running process');

				const again = await sendOperation(ctx.harper, { operation: 'activate_features' });
				deepStrictEqual(again.activated, []);
				deepStrictEqual(again.restartRequired, []);
				strictEqual(again.activatedVersion, RUNNING_MINOR);
			});

			test('after a restart every registered feature reports on, and the fixture feature writes', async () => {
				await killHarper(ctx);
				await startCurrent();
				const current = await status();
				strictEqual(current.featureActivation.activatedVersion, RUNNING_MINOR);
				deepStrictEqual(
					current.featureActivation.features.filter(({ enabled }) => !enabled).map(({ name }) => name),
					[],
					'a registered feature is still off after activation and a restart'
				);
				strictEqual(fixtureOf(current).state, 'active');
				strictEqual(current.restartRequired, false);
				strictEqual(written(), true, 'the fixture feature writes once it is on');
				await assertEveryRow('current build, activated');
			});
		}
	);
}

suite(
	`release gate: a new install of ${CURRENT_VERSION} is activated at its own version`,
	{ timeout: SUITE_TIMEOUT_MS },
	(ctx: ContextWithHarper) => {
		const { status, fixtureOf, activateFromWorker, written, stateFile } = gate(ctx);

		before(
			async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: {}, env: WITH_FIXTURE_FEATURE });
				await sendOperation(ctx.harper, {
					operation: 'add_role',
					role: LIMITED.role,
					permission: { super_user: false, operations: ['activate_features', 'get_status'] },
				});
				await sendOperation(ctx.harper, {
					operation: 'add_user',
					role: LIMITED.role,
					username: LIMITED.username,
					password: LIMITED.password,
					active: true,
				});
			},
			{ timeout: SUITE_TIMEOUT_MS }
		);

		after(async () => {
			await teardownHarper(ctx);
		});

		test('nothing waits on activation and the fixture feature is on from the first start', async () => {
			const current = await status();
			strictEqual(current.featureActivation.runningVersion, CURRENT_VERSION);
			strictEqual(current.featureActivation.activatedVersion, RUNNING_MINOR);
			deepStrictEqual(stateFile(), { activatedVersion: RUNNING_MINOR });
			deepStrictEqual(
				{ state: fixtureOf(current).state, enabled: fixtureOf(current).enabled },
				{ state: 'active', enabled: true }
			);
			strictEqual(current.restartRequired, false);
			strictEqual(written(), true);

			const response = await sendOperation(ctx.harper, { operation: 'activate_features' });
			deepStrictEqual(response.activated, []);
			strictEqual(response.previousActivatedVersion, RUNNING_MINOR);
		});

		test('activate_features is refused for a role that lists it, on the operations API and across the hop from a worker', async () => {
			const limited = { ...ctx.harper, admin: { username: LIMITED.username, password: LIMITED.password } };
			const granted: Status = await sendOperation(limited, { operation: 'get_status' });
			strictEqual(granted.featureActivation.activatedVersion, RUNNING_MINOR, "control: the role's other grant works");

			const direct = await fetch(ctx.harper.operationsAPIURL, {
				method: 'POST',
				headers: {
					'Authorization': `Basic ${Buffer.from(`${LIMITED.username}:${LIMITED.password}`).toString('base64')}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ operation: 'activate_features' }),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			strictEqual(direct.status, 403);

			const fromWorker = await activateFromWorker(LIMITED.username, LIMITED.password);
			strictEqual(fromWorker.statusCode, 403, JSON.stringify(fromWorker));
			strictEqual(fromWorker.result, undefined);

			const { result } = await activateFromWorker();
			deepStrictEqual(result.activated, [], 'control: a super-user gets an answer across the same hop');
		});
	}
);
