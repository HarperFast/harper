/**
 * Release gate for one-way features (harper#5174), on one data directory per suite. A feature that turns itself
 * on under `rollbackVersion`, or a default-on change that leaves data the previous minor cannot read, fails here.
 *
 * Analytics history is one of them, so its aggregates are followed through both upgrades: in `hdb_analytics` while
 * it is held, in the history store from the cycle after it turns on. Drop those steps once this build is 5.6: the
 * previous minor then keeps history too, and nothing holds it.
 *
 * The target is the HARPER_PREVIOUS_MINOR_PATH install (see minorVersionFixtures.ts) one minor below
 * `package.json`. HARPER_TEST_REQUIRE_PREVIOUS_MINOR=1, set on the Linux Node job, makes a missing target a
 * failure instead of a skip. The cross-version suites skip under Bun and on Windows (`skipCrossVersion`); the
 * new-install suite runs everywhere.
 *
 * `release-gate/gatedFeature.js` registers the test-only features in this build's process.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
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
import { FEATURE_NAME, LIVE_FEATURE_NAME, LIVE_PATH, WRITTEN_FILE } from './release-gate/gatedFeature.js';

const FIXTURE_PATH = resolve(import.meta.dirname, 'release-gate');
const SETTING = 'rollbackVersion';
const CONFIG_FILE = 'harper-config.yaml';
const REQUEST_TIMEOUT_MS = 30_000;
const LIMITED = { role: 'release_gate_limited_role', username: 'release_gate_limited', password: 'ReleaseGate-pw!1' };
const WITH_FIXTURE_FEATURE = {
	HARPER_BUILTIN_COMPONENTS: 'releaseGateFeature=@/integrationTests/upgrade/release-gate/gatedFeature.js',
};
const ANALYTICS_CONFIG = { analytics: { aggregatePeriod: 1 } };
const PROBE_METRIC = 'release-gate-probe';
const majorMinor = (version: string) => version.split('.').slice(0, 2).map(Number);
const [currentMajor, currentMinor] = majorMinor(CURRENT_VERSION);
const RUNNING_MINOR = `${currentMajor}.${currentMinor}`;
// An X.0 has no rollback target: the version gate refuses a downgrade across majors (dataLayer/hdbInfoController.ts).
const HAS_PREVIOUS_MINOR = currentMinor > 0;
const PREVIOUS_MINOR = HAS_PREVIOUS_MINOR ? `${currentMajor}.${currentMinor - 1}` : `${currentMajor - 1}.0`;
const target = previousMinorInstalls.find(
	({ version }) => HAS_PREVIOUS_MINOR && majorMinor(version).join('.') === PREVIOUS_MINOR
);

type FeatureStatus = { name: string; version: string; restartRequired: boolean; enabled: boolean; state: string };
type Status = {
	restartRequired: boolean;
	featureActivation: { runningVersion: string; rollbackVersion: string | null; features: FeatureStatus[] };
};
type Activation = { message: string; runningVersion: string; activated: FeatureStatus[]; restartRequired: string[] };

const isAfter = (version: string, rollbackVersion: string) => {
	const [major, minor] = majorMinor(version);
	const [heldMajor, heldMinor] = majorMinor(rollbackVersion);
	return major > heldMajor || (major === heldMajor && minor > heldMinor);
};
const basicAuth = (username: string, password: string) =>
	`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

function gate(ctx: ContextWithHarper) {
	const status = (): Promise<Status> => sendOperation(ctx.harper, { operation: 'get_status' });
	const fixturesOf = ({ featureActivation }: Status) => {
		const [restartBound, live] = [FEATURE_NAME, LIVE_FEATURE_NAME].map((fixtureName) => {
			const fixture = featureActivation.features.find(({ name }) => name === fixtureName);
			ok(fixture, `${fixtureName} must be registered, or the checks on registered features pass on nothing`);
			return { state: fixture.state, enabled: fixture.enabled, version: fixture.version };
		});
		return { restartBound, live };
	};
	async function activateFromWorker(username = ctx.harper.admin.username, password = ctx.harper.admin.password) {
		const response = await fetch(`${ctx.harper.httpURL}/ActivateFromWorker/`, {
			method: 'POST',
			headers: { 'Authorization': basicAuth(username, password), 'Content-Type': 'application/json' },
			body: '{}',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		strictEqual(response.status, 200, 'POST /ActivateFromWorker/');
		const answer = await response.json();
		strictEqual(answer.isMainThread, false, 'the request must be served by a worker thread');
		return answer as { result?: Activation; error?: string; statusCode?: number };
	}
	/** Direct, since `sendOperation` hides the status of a refusal. */
	async function activateDirectly(username = ctx.harper.admin.username, password = ctx.harper.admin.password) {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: { 'Authorization': basicAuth(username, password), 'Content-Type': 'application/json' },
			body: JSON.stringify({ operation: 'activate_features' }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		return { status: response.status, body: await response.json() };
	}
	/** What a worker's request handler sees, which is where a feature that needs no restart is read. */
	async function seenByWorker(): Promise<{ enabled: boolean; restartBound: boolean }> {
		const response = await fetch(`${ctx.harper.httpURL}${LIVE_PATH}`, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		strictEqual(response.status, 200, `GET ${LIVE_PATH}`);
		const { isMainThread, ...seen } = await response.json();
		strictEqual(isMainThread, false, 'the request must be served by a worker thread');
		return seen;
	}
	const written = () => existsSync(join(ctx.harper.dataRootDir, WRITTEN_FILE));
	const configFile = () => join(ctx.harper.dataRootDir, CONFIG_FILE);
	const settingInFile = () => parseYaml(readFileSync(configFile(), 'utf8'))[SETTING];
	const writeSetting = (yamlText: string) =>
		writeFileSync(configFile(), `${readFileSync(configFile(), 'utf8').trimEnd()}\n${SETTING}: ${yamlText}\n`);
	const log = () => {
		const logFile = join((ctx.harper as any).logDir ?? join(ctx.harper.dataRootDir, 'log'), 'hdb.log');
		return existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
	};
	return {
		status,
		fixturesOf,
		activateFromWorker,
		activateDirectly,
		seenByWorker,
		written,
		configFile,
		settingInFile,
		writeSetting,
		log,
	};
}

/** What a run recorded, by the path it recorded it under, as `get_analytics` and the table itself answer. */
function analyticsProbe(ctx: ContextWithHarper) {
	const read = async (): Promise<string[]> => {
		const rows = await sendOperation(ctx.harper, { operation: 'get_analytics', metric: PROBE_METRIC, start_time: 1 });
		return rows.map(({ path }: { path: string }) => path);
	};
	const inTable = async (): Promise<string[]> => {
		const rows = await sendOperation(ctx.harper, {
			operation: 'search_by_value',
			database: 'system',
			table: 'hdb_analytics',
			search_attribute: 'metric',
			search_value: PROBE_METRIC,
			get_attributes: ['path'],
		});
		return rows.map(({ path }: { path: string }) => path).sort();
	};
	async function record(path: string) {
		const { username, password } = ctx.harper.admin;
		const response = await fetch(`${ctx.harper.httpURL}/RecordAnalytics/`, {
			method: 'POST',
			headers: { 'Authorization': basicAuth(username, password), 'Content-Type': 'application/json' },
			body: JSON.stringify({ metric: PROBE_METRIC, path }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		strictEqual(response.status, 200, 'POST /RecordAnalytics/');
		const deadline = Date.now() + REQUEST_TIMEOUT_MS;
		while (!(await read()).includes(path)) {
			ok(Date.now() < deadline, `the aggregate of '${path}' did not become readable`);
			await sleep(250);
		}
	}
	const storeDirectory = () => join(ctx.harper.dataRootDir, 'database', '`analytics`');
	const historyState = async () => {
		const { featureActivation } = await sendOperation(ctx.harper, { operation: 'get_status' });
		return featureActivation.features.find(({ name }: FeatureStatus) => name === 'analyticsHistory')?.state;
	};
	return { read, inTable, record, storeDirectory, historyState };
}

if (!HAS_PREVIOUS_MINOR) {
	suite('release gate', { skip: `${RUNNING_MINOR} has no previous minor version to roll back to` }, () => {});
} else if (!target) {
	const missing = `HARPER_PREVIOUS_MINOR_PATH names no ${PREVIOUS_MINOR} install`;
	if (process.env.HARPER_TEST_REQUIRE_PREVIOUS_MINOR === '1' && !skipCrossVersion)
		test('release gate: the previous minor is installed', () => ok(false, missing));
	else suite('release gate', { skip: missing }, () => {});
} else {
	const v = `v${target.version}`;

	suite(
		`release gate ${v} with ${SETTING} → current (${CURRENT_VERSION}), held → ${v} → current → activated`,
		{ skip: skipCrossVersion, timeout: SUITE_TIMEOUT_MS },
		(ctx: ContextWithHarper) => {
			const { expectedRows, write, readAll, assertEveryRow, seedOnTarget, writeAsCurrentBuild, writeAsTarget } =
				rollbackMatrix(ctx);
			const { status, fixturesOf, activateFromWorker, seenByWorker, written, settingInFile, writeSetting, log } =
				gate(ctx);
			const analytics = analyticsProbe(ctx);
			const startCurrent = () => startHarper(ctx, { config: ANALYTICS_CONFIG, env: WITH_FIXTURE_FEATURE });
			const startTarget = () =>
				startHarper(ctx, {
					config: ANALYTICS_CONFIG,
					env: { CONFIRM_DOWNGRADE: 'yes' },
					harperBinPath: target.binPath,
				});

			async function assertHeld(phase: string) {
				const current = await status();
				strictEqual(current.featureActivation.runningVersion, CURRENT_VERSION, phase);
				strictEqual(current.featureActivation.rollbackVersion, PREVIOUS_MINOR, `${phase}: ${SETTING} in status`);
				strictEqual(settingInFile(), PREVIOUS_MINOR, `${phase}: ${SETTING} in ${CONFIG_FILE}`);
				const held = { state: 'held', enabled: false, version: RUNNING_MINOR };
				deepStrictEqual(fixturesOf(current), { restartBound: held, live: held }, `${phase}: the fixture features`);
				deepStrictEqual(
					current.featureActivation.features
						.filter(({ version, enabled }) => isAfter(version, PREVIOUS_MINOR) && enabled)
						.map(({ name }) => name),
					[],
					`${phase}: a registered feature is on under ${SETTING}`
				);
				strictEqual(current.restartRequired, false, `${phase}: nothing is pending a restart`);
				deepStrictEqual(await seenByWorker(), { enabled: false, restartBound: false }, `${phase}: on a worker`);
				strictEqual(written(), false, `${phase}: the fixture feature wrote while held`);
			}

			before(
				async () => {
					await setupHarperWithFixture(ctx, FIXTURE_PATH, {
						config: ANALYTICS_CONFIG,
						env: FIRST_BOOT_ENV,
						harperBinPath: target.binPath,
					});
					await seedOnTarget(`${v} before upgrade`);
					await analytics.record('previous minor');
				},
				{ timeout: SUITE_TIMEOUT_MS }
			);

			after(async () => {
				await teardownHarper(ctx);
			});

			test(`step 1, set the key: ${v} runs with ${SETTING} in its configuration file`, async () => {
				await killHarper(ctx);
				writeSetting(`'${PREVIOUS_MINOR}'`);
				await startTarget();
				await assertEveryRow(`${v} with ${SETTING} set`);
				strictEqual(settingInFile(), PREVIOUS_MINOR, `${v} leaves the key as written`);
			});

			test(`step 2, upgrade: the current build holds every feature that arrives after ${PREVIOUS_MINOR}, and says so`, async () => {
				await killHarper(ctx);
				await startCurrent();
				await assertHeld('current build after upgrade');
				await assertEveryRow('current build after upgrade');
				match(log(), new RegExp(`${SETTING} ${PREVIOUS_MINOR.replace('.', '\\.')} is holding \\d+ feature\\(s\\)`));

				await writeAsCurrentBuild();
				await assertEveryRow('current build after its own writes');
				deepStrictEqual(await readAll(NEW_TABLE), expectedRows(NEW_TABLE), `current build: ${NEW_TABLE}`);

				await analytics.record('held');
				const recorded = ['held', 'previous minor'];
				deepStrictEqual((await analytics.read()).sort(), recorded);
				deepStrictEqual(await analytics.inTable(), recorded, 'aggregates still go to hdb_analytics');
				ok(!existsSync(analytics.storeDirectory()), 'no history store while the feature is held');
				await assertHeld('current build after its own writes');
			});

			test(`rollback: ${v} boots on the root the current build wrote, reads every row and writes`, async () => {
				await killHarper(ctx);
				await startTarget();
				await assertEveryRow(`${v} after rollback`);
				deepStrictEqual(await readAll(NEW_TABLE), expectedRows(NEW_TABLE), `${v}: ${NEW_TABLE}`);

				deepStrictEqual(await analytics.read(), ['previous minor', 'held'], `${v}: analytics after rollback`);
				await analytics.record('rolled back');

				await writeAsTarget();
				await write(NEW_TABLE, [NEW_TABLE_TARGET_ROW]);
				await assertEveryRow(`${v} after its own writes`);
				deepStrictEqual(await readAll(NEW_TABLE), expectedRows(NEW_TABLE), `${v}: ${NEW_TABLE} after writing`);
			});

			test(`re-upgrade: ${SETTING} survives the round trip and nothing has turned on`, async () => {
				await killHarper(ctx);
				await startCurrent();
				await assertHeld('current build after the round trip');
				await assertEveryRow('current build after the round trip');
			});

			test('step 4, activate_features, asked of a worker: removes the key, turns on at once what needs no restart, and lists what does', async () => {
				const { result: response, error } = await activateFromWorker();
				strictEqual(error, undefined);
				ok(response);
				strictEqual(
					response.message,
					`Removed ${SETTING} (${PREVIOUS_MINOR}) and activated ${response.activated.length} feature(s)`
				);
				for (const name of [FEATURE_NAME, LIVE_FEATURE_NAME]) {
					ok(
						response.activated.some((feature) => feature.name === name),
						`the response lists ${name} as activated`
					);
				}
				ok(response.restartRequired.includes(FEATURE_NAME), 'the response lists the restart-bound feature');
				ok(!response.restartRequired.includes(LIVE_FEATURE_NAME), 'and not the one that needs no restart');
				strictEqual(settingInFile(), undefined, `${SETTING} is gone from ${CONFIG_FILE}`);

				deepStrictEqual(
					await seenByWorker(),
					{ enabled: true, restartBound: false },
					'a worker sees the feature that needs no restart on, with no restart'
				);
				const pending = await status();
				strictEqual(pending.featureActivation.rollbackVersion, null);
				deepStrictEqual(fixturesOf(pending), {
					restartBound: { state: 'restart-pending', enabled: false, version: RUNNING_MINOR },
					live: { state: 'active', enabled: true, version: RUNNING_MINOR },
				});
				strictEqual(pending.restartRequired, true, 'get_status reports the pending restart');
				strictEqual(written(), false, 'a restart-bound feature does not start writing in a running process');

				const again: Activation = await sendOperation(ctx.harper, { operation: 'activate_features' });
				match(again.message, /rollbackVersion is not set/);
				deepStrictEqual(again.activated, []);
				deepStrictEqual(again.restartRequired, []);
			});

			test('analytics history is on with no restart: the next aggregates go to its store, and a read spans both', async () => {
				strictEqual(await analytics.historyState(), 'active');
				await analytics.record('activated');
				const inTable = ['held', 'previous minor', 'rolled back'];
				deepStrictEqual(await analytics.inTable(), inTable, 'hdb_analytics gets no more rows');
				deepStrictEqual(await analytics.read(), ['previous minor', 'held', 'rolled back', 'activated']);
				ok(existsSync(join(analytics.storeDirectory(), 'history', 'CURRENT')), 'the history store');
			});

			test('after a restart every registered feature is on, the key is still gone, and the fixture feature writes', async () => {
				await killHarper(ctx);
				await startCurrent();
				const current = await status();
				strictEqual(current.featureActivation.rollbackVersion, null);
				strictEqual(settingInFile(), undefined);
				deepStrictEqual(
					current.featureActivation.features.filter(({ enabled }) => !enabled).map(({ name }) => name),
					[],
					'a registered feature is still off after activation and a restart'
				);
				const active = { state: 'active', enabled: true, version: RUNNING_MINOR };
				deepStrictEqual(fixturesOf(current), { restartBound: active, live: active });
				strictEqual(current.restartRequired, false);
				deepStrictEqual(await seenByWorker(), { enabled: true, restartBound: true });
				strictEqual(written(), true, 'the fixture feature writes once it is on');
				await assertEveryRow('current build, activated');
			});
		}
	);

	suite(
		`release gate ${v} → current (${CURRENT_VERSION}) with no ${SETTING}: every feature is on at the first start`,
		{ skip: skipCrossVersion, timeout: SUITE_TIMEOUT_MS },
		(ctx: ContextWithHarper) => {
			const { assertEveryRow, seedOnTarget } = rollbackMatrix(ctx);
			const { status, fixturesOf, seenByWorker, written, settingInFile, configFile, log } = gate(ctx);
			const analytics = analyticsProbe(ctx);
			const startCurrent = () => startHarper(ctx, { config: ANALYTICS_CONFIG, env: WITH_FIXTURE_FEATURE });
			const analyticsReplicateInFile = () => parseYaml(readFileSync(configFile(), 'utf8')).analytics.replicate;
			/** Leaves the file as a node first installed before 4.6 has it. */
			const removeAnalyticsReplicate = () => {
				const config = parseYaml(readFileSync(configFile(), 'utf8'));
				delete config.analytics.replicate;
				writeFileSync(configFile(), stringifyYaml(config));
			};

			before(
				async () => {
					await setupHarperWithFixture(ctx, FIXTURE_PATH, {
						config: ANALYTICS_CONFIG,
						env: FIRST_BOOT_ENV,
						harperBinPath: target.binPath,
					});
					await seedOnTarget(`${v} before upgrade`);
					await analytics.record('previous minor');
				},
				{ timeout: SUITE_TIMEOUT_MS }
			);

			after(async () => {
				await teardownHarper(ctx);
			});

			test('an in-place upgrade turns every registered feature on, and reads every row', async () => {
				await killHarper(ctx);
				removeAnalyticsReplicate();
				await startCurrent();
				strictEqual(analyticsReplicateInFile(), undefined, 'the upgrade leaves the key out');

				const current = await status();
				strictEqual(current.featureActivation.runningVersion, CURRENT_VERSION);
				strictEqual(current.featureActivation.rollbackVersion, null);
				strictEqual(settingInFile(), undefined);
				const active = { state: 'active', enabled: true, version: RUNNING_MINOR };
				deepStrictEqual(fixturesOf(current), { restartBound: active, live: active });
				deepStrictEqual(
					current.featureActivation.features.filter(({ enabled }) => !enabled).map(({ name }) => name),
					[]
				);
				strictEqual(current.restartRequired, false);
				deepStrictEqual(await seenByWorker(), { enabled: true, restartBound: true });
				strictEqual(written(), true);
				ok(!log().includes(`${SETTING} `), 'nothing is logged about a setting that is absent');
				await assertEveryRow('current build after an upgrade with no setting');

				const response: Activation = await sendOperation(ctx.harper, { operation: 'activate_features' });
				match(response.message, /rollbackVersion is not set/);
				deepStrictEqual(response.activated, []);
			});

			test('analytics history cuts over at that first start: the store gets every new aggregate, and a read spans both', async () => {
				strictEqual(await analytics.historyState(), 'active');
				await analytics.record('upgraded');
				deepStrictEqual(await analytics.inTable(), ['previous minor'], 'hdb_analytics gets no more rows');
				deepStrictEqual(await analytics.read(), ['previous minor', 'upgraded']);
				ok(existsSync(join(analytics.storeDirectory(), 'history', 'CURRENT')), 'the history store');
			});

			test(`rollback with nothing held: ${v} boots beside the history store, has no analytics for that time, and records again`, async () => {
				await killHarper(ctx);
				const storeFiles = () => readdirSync(analytics.storeDirectory(), { recursive: true }).sort();
				const left = storeFiles();
				await startHarper(ctx, {
					config: ANALYTICS_CONFIG,
					env: { CONFIRM_DOWNGRADE: 'yes' },
					harperBinPath: target.binPath,
				});
				await assertEveryRow(`${v} after a build with every feature on`);
				deepStrictEqual(await analytics.read(), ['previous minor']);
				await analytics.record('rolled back');
				deepStrictEqual(storeFiles(), left, `${v} leaves the history store alone`);
				const databases = Object.keys(await sendOperation(ctx.harper, { operation: 'describe_all' }));
				ok(!databases.some((name) => name.includes('analytics') || name === 'history'), databases.join());

				await killHarper(ctx);
				await startCurrent();
				const paths = await analytics.read();
				ok(paths.includes('upgraded'), 'the history the store kept is back');
				ok(!paths.includes('rolled back'), 'rows from after the cutover are not read');
			});
		}
	);

	suite(
		`release gate ${v} with ${SETTING} in HARPER_SET_CONFIG → current (${CURRENT_VERSION}): a node configured only through the variable`,
		{ skip: skipCrossVersion, timeout: SUITE_TIMEOUT_MS },
		(ctx: ContextWithHarper) => {
			const { assertEveryRow, seedOnTarget } = rollbackMatrix(ctx);
			const { status, fixturesOf, activateDirectly, seenByWorker, written, settingInFile } = gate(ctx);
			const inVariable = { [SETTING]: PREVIOUS_MINOR };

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

			test(`${v} starts with the key in the variable, and the current build holds from its first start`, async () => {
				await killHarper(ctx);
				await startHarper(ctx, { config: inVariable, harperBinPath: target.binPath });
				await assertEveryRow(`${v} with ${SETTING} in the variable`);

				await killHarper(ctx);
				await startHarper(ctx, { config: inVariable, env: WITH_FIXTURE_FEATURE });
				const current = await status();
				strictEqual(current.featureActivation.rollbackVersion, PREVIOUS_MINOR);
				const held = { state: 'held', enabled: false, version: RUNNING_MINOR };
				deepStrictEqual(fixturesOf(current), { restartBound: held, live: held });
				deepStrictEqual(await seenByWorker(), { enabled: false, restartBound: false });
				strictEqual(written(), false, 'the fixture feature wrote while held');
				await assertEveryRow('current build, held by the variable');

				const refused = await activateDirectly();
				strictEqual(refused.status, 409, JSON.stringify(refused.body));
				match(refused.body.error, /HARPER_SET_CONFIG sets rollbackVersion/);
			});

			test(`rollback: ${v} boots with the same variable on the root the current build wrote`, async () => {
				await killHarper(ctx);
				await startHarper(ctx, {
					config: inVariable,
					env: { CONFIRM_DOWNGRADE: 'yes' },
					harperBinPath: target.binPath,
				});
				await assertEveryRow(`${v} after rollback`);
			});

			test('a start of the current build without the key in the variable turns every feature on', async () => {
				await killHarper(ctx);
				await startHarper(ctx, { config: {}, env: WITH_FIXTURE_FEATURE });

				const current = await status();
				strictEqual(current.featureActivation.rollbackVersion, null);
				strictEqual(settingInFile(), undefined);
				const active = { state: 'active', enabled: true, version: RUNNING_MINOR };
				deepStrictEqual(fixturesOf(current), { restartBound: active, live: active });
			});
		}
	);
}

suite(
	`release gate: a new install of ${CURRENT_VERSION} has every feature on, and holds them when ${SETTING} is set later`,
	{ timeout: SUITE_TIMEOUT_MS },
	(ctx: ContextWithHarper) => {
		const {
			status,
			fixturesOf,
			activateFromWorker,
			activateDirectly,
			seenByWorker,
			written,
			settingInFile,
			writeSetting,
			log,
		} = gate(ctx);
		const active = { state: 'active', enabled: true, version: RUNNING_MINOR };
		const held = { state: 'held', enabled: false, version: RUNNING_MINOR };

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

		test('the fixture features are on from the first start, and activate_features has nothing to do', async () => {
			const current = await status();
			strictEqual(current.featureActivation.runningVersion, CURRENT_VERSION);
			strictEqual(current.featureActivation.rollbackVersion, null);
			deepStrictEqual(Object.keys(current.featureActivation).sort(), ['features', 'rollbackVersion', 'runningVersion']);
			deepStrictEqual(fixturesOf(current), { restartBound: active, live: active });
			strictEqual(current.restartRequired, false);
			strictEqual(written(), true);
			deepStrictEqual(await seenByWorker(), { enabled: true, restartBound: true });

			const response: Activation = await sendOperation(ctx.harper, { operation: 'activate_features' });
			deepStrictEqual(response, {
				message: `Nothing to activate: ${SETTING} is not set`,
				runningVersion: CURRENT_VERSION,
				activated: [],
				restartRequired: [],
			});
		});

		test('activate_features is refused for a role that lists it, on the operations API and across the hop from a worker', async () => {
			const limited = { ...ctx.harper, admin: { username: LIMITED.username, password: LIMITED.password } };
			const granted: Status = await sendOperation(limited, { operation: 'get_status' });
			strictEqual(granted.featureActivation.rollbackVersion, null, "control: the role's other grant works");

			strictEqual((await activateDirectly(LIMITED.username, LIMITED.password)).status, 403);
			const fromWorker = await activateFromWorker(LIMITED.username, LIMITED.password);
			strictEqual(fromWorker.statusCode, 403, JSON.stringify(fromWorker));
			strictEqual(fromWorker.result, undefined);

			const { result } = await activateFromWorker();
			deepStrictEqual(result?.activated, [], 'control: a super-user gets an answer across the same hop');
		});

		test(`an unquoted 5.10 is not read as 5.1: the node starts, holds everything, says why, and activate_features releases it`, async () => {
			await killHarper(ctx);
			writeSetting('5.10');
			await startHarper(ctx, { config: {}, env: WITH_FIXTURE_FEATURE });

			const current = await status();
			strictEqual(current.featureActivation.rollbackVersion, 'invalid');
			deepStrictEqual(fixturesOf(current), { restartBound: held, live: held });
			deepStrictEqual(
				current.featureActivation.features.filter(({ enabled }) => enabled).map(({ name }) => name),
				[],
				'no registered feature is on under a value that names no version'
			);
			match(log(), /rollbackVersion is the number 5\.1, not a quoted major\.minor version/);

			const { result } = await activateFromWorker();
			strictEqual(
				result?.message,
				`Removed ${SETTING} (an invalid value) and activated ${result?.activated.length} feature(s)`
			);
			strictEqual(settingInFile(), undefined);
			deepStrictEqual(await seenByWorker(), { enabled: true, restartBound: false });
		});

		test(`a ${SETTING} from HARPER_SET_CONFIG holds, and activate_features refuses with 409 naming the variable, from a worker too`, async () => {
			await killHarper(ctx);
			await startHarper(ctx, { config: { [SETTING]: PREVIOUS_MINOR }, env: WITH_FIXTURE_FEATURE });

			const current = await status();
			strictEqual(current.featureActivation.rollbackVersion, PREVIOUS_MINOR);
			deepStrictEqual(fixturesOf(current), { restartBound: held, live: held });

			const direct = await activateDirectly();
			strictEqual(direct.status, 409, JSON.stringify(direct.body));
			match(direct.body.error, /HARPER_SET_CONFIG sets rollbackVersion/);
			const fromWorker = await activateFromWorker();
			strictEqual(fromWorker.statusCode, 409, JSON.stringify(fromWorker));
			match(fromWorker.error ?? '', /HARPER_SET_CONFIG sets rollbackVersion/);

			strictEqual(settingInFile(), PREVIOUS_MINOR, 'nothing was changed');
			deepStrictEqual(await seenByWorker(), { enabled: false, restartBound: false });
			strictEqual((await status()).featureActivation.rollbackVersion, PREVIOUS_MINOR);
		});

		test('a start without the variable takes its value back out, and every feature is on again', async () => {
			await killHarper(ctx);
			await startHarper(ctx, { config: {}, env: WITH_FIXTURE_FEATURE });

			const current = await status();
			strictEqual(current.featureActivation.rollbackVersion, null);
			strictEqual(settingInFile(), undefined);
			deepStrictEqual(fixturesOf(current), { restartBound: active, live: active });
		});
	}
);
