/**
 * The rollback hold: the `rollbackVersion` setting keeps the features of later versions off, the registry
 * lists the features it can hold, and `activate_features` removes it. dataLayer/DESIGN.md states the rules.
 */
import { isMainThread, workerData } from 'node:worker_threads';
import * as env from '../utility/environment/environmentManager.ts';
import {
	atomicWriteFile,
	getComposedRollbackVersion,
	getRootConfigFilePath,
	parseYamlDoc,
	syncFileToStorageSync,
} from '../config/configUtils.ts';
import { envLayerOwning } from '../config/harperConfigEnvVars.ts';
import { formatConfigParseErrorDetails } from '../config/parseConfigFile.ts';
import { packageJson, PRODUCT_NAME } from '../utility/packageUtils.js';
import harperLogger from '../utility/logging/harper_logger.ts';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { CONFIG_PARAMS, OPERATIONS_ENUM, ROLLBACK_VERSION_CONFIG_KEY } from '../utility/hdbTerms.ts';

type FeatureState = 'active' | 'held' | 'restart-pending' | 'configured';

export interface GatedFeatureDefinition {
	/** Unique across the process. */
	name: string;
	/** The `major.minor` the feature arrives in. A patch release cannot introduce a gated feature. */
	version: string;
	description: string;
	/** True when the feature resolves once per process, so an activation reaches it at the next process start. */
	restartRequired: boolean;
	/** The feature's explicit configuration: `true` or `false` wins over the hold, `undefined` or `null` defers to it. */
	configured?: () => boolean | undefined | null;
}

export interface GatedFeature extends Readonly<GatedFeatureDefinition> {
	/** Whether the feature is on: its explicit configuration when set, otherwise whether `rollbackVersion` leaves it on. */
	enabled(): boolean;
	unregister(): void;
}

interface FeatureStatus {
	name: string;
	version: string;
	description: string;
	restartRequired: boolean;
	enabled: boolean;
	state: FeatureState;
}

export interface FeatureActivationStatus {
	runningVersion: string;
	/** The `major.minor` in force in this process, `'invalid'` for a value that is not one, `null` for none. */
	rollbackVersion: string | null;
	features: FeatureStatus[];
}

interface FeatureEntry extends GatedFeatureDefinition {
	packedVersion: number;
	resolved?: boolean;
	invalidSettingReported?: boolean;
}

interface InheritedState {
	startup: number;
	live: SharedArrayBuffer;
	resolved: Record<string, boolean>;
}

const FEATURE_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const MAJOR_MINOR = /^(\d{1,4})\.(\d{1,4})$/;
const RELEASE_VERSION = /^(\d{1,4})\.(\d{1,4})(?:\.\d+(?:[-+][0-9A-Za-z.+-]+)?)?$/;

// The ceiling: the highest packed `major.minor` whose features are on by default. Four digits a part keep
// every version between the two ends, and a feature's version above HOLD_ALL.
const NO_HOLD = 0x7fffffff;
const HOLD_ALL = 0;

function pack(match: RegExpMatchArray | null): number {
	if (!match) return 0;
	const major = Number(match[1]);
	return major >= 1 ? major * 0x10000 + Number(match[2]) : 0;
}

function unpack(packed: number): string {
	return `${packed >>> 16}.${packed & 0xffff}`;
}

/**
 * A `rollbackVersion` as one comparable integer, 0 when it is not one. Only a string is read: YAML and JSON
 * both turn an unquoted `5.10` into the number 5.1, which names another release. A full version counts as its
 * `major.minor`, since a patch release never introduces a gated feature.
 */
export function packRollbackVersion(value: unknown): number {
	return typeof value === 'string' ? pack(value.match(RELEASE_VERSION)) : 0;
}

let runningVersion: string = packageJson.version;
let running = packRollbackVersion(runningVersion);

const inherited: InheritedState | undefined = workerData?.featureActivation;
// One word shared by every thread of the process, so removing the hold reaches all of them at once.
const live = new Int32Array(inherited?.live ?? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
let startup: number | undefined = inherited?.startup;
let settingAtStartup: unknown;
let inheritedResolved: Record<string, boolean> = inherited?.resolved ?? {};
let settingForTests: { value: unknown } | undefined;
// A removal that failed can have replaced the file without reaching storage, so the next attempt confirms it.
let removalUnconfirmed = false;
const features = new Map<string, FeatureEntry>();

function load(): void {
	if (startup !== undefined) return;
	let ceiling = HOLD_ALL;
	if (isMainThread) {
		// Until a config has been composed nothing is latched, and every check answers held.
		const composed = settingForTests ?? getComposedRollbackVersion();
		if (!composed) return;
		settingAtStartup = composed.value;
		if (settingAtStartup === undefined || settingAtStartup === null) ceiling = NO_HOLD;
		else ceiling = packRollbackVersion(settingAtStartup);
	} else {
		// Its own config can differ from what the process started with: activate_features may have removed the key.
		harperLogger.error(
			`This thread was started without the ${ROLLBACK_VERSION_CONFIG_KEY} state of its process, so it holds every version-gated feature off`
		);
	}
	startup = ceiling;
	Atomics.store(live, 0, ceiling);
}

/**
 * The feature's explicit setting, or undefined when it has none. A setting that throws or is not a
 * boolean counts as none, so a mistyped value can leave a default in force but can never turn a
 * held feature on, or take down the status and startup paths that read it.
 */
function configuredValue(entry: FeatureEntry): boolean | undefined {
	let configured: unknown;
	let problem: string | undefined;
	try {
		configured = entry.configured?.();
		if (configured === true || configured === false) return configured;
		if (configured !== undefined && configured !== null) problem = `is a ${typeof configured}, not true or false`;
	} catch {
		problem = 'could not be read';
	}
	if (problem && !entry.invalidSettingReported) {
		entry.invalidSettingReported = true;
		harperLogger.error(
			`The setting of gated feature '${entry.name}' ${problem}, so it is ignored and the feature follows ${ROLLBACK_VERSION_CONFIG_KEY}`
		);
	}
}

function isEnabled(entry: FeatureEntry): boolean {
	load();
	const atStartup = entry.packedVersion <= (startup ?? HOLD_ALL);
	// The ceiling only rises within a process, so what the startup value permits needs no shared read.
	if (!entry.restartRequired) {
		return configuredValue(entry) ?? (atStartup || entry.packedVersion <= Atomics.load(live, 0));
	}
	if (entry.resolved !== undefined) return entry.resolved;
	const resolved = Object.hasOwn(inheritedResolved, entry.name)
		? inheritedResolved[entry.name]
		: (configuredValue(entry) ?? atStartup);
	if (startup !== undefined) entry.resolved = resolved;
	return resolved;
}

/**
 * Registers a feature that `rollbackVersion` holds off when it names a version before the feature's.
 * Call it at module load, on every thread, from a module that loads at startup: status and the
 * activation response list what the answering thread has registered.
 */
export function registerGatedFeature(definition: GatedFeatureDefinition): GatedFeature {
	const { name, version, description, restartRequired, configured } = definition;
	if (typeof name !== 'string' || !FEATURE_NAME.test(name)) {
		throw new TypeError(`A gated feature needs a name of letters and digits, not '${name}'`);
	}
	if (features.has(name)) throw new Error(`Gated feature '${name}' is already registered`);
	const packedVersion = typeof version === 'string' ? pack(version.match(MAJOR_MINOR)) : 0;
	if (!packedVersion) {
		throw new RangeError(`Gated feature '${name}' needs a major.minor version, not '${version}'`);
	}
	// Nothing could hold it: a rollbackVersion at or above the running version holds nothing.
	if (running && packedVersion > running) {
		throw new RangeError(`Gated feature '${name}' names version ${version}, which is after ${runningVersion}`);
	}
	if (typeof description !== 'string' || !description)
		throw new TypeError(`Gated feature '${name}' needs a description`);
	if (typeof restartRequired !== 'boolean') {
		throw new TypeError(`Gated feature '${name}' must say whether it needs a restart`);
	}
	if (configured !== undefined && typeof configured !== 'function') {
		throw new TypeError(`The configured of gated feature '${name}' must be a function`);
	}
	const entry: FeatureEntry = { name, version, description, restartRequired, configured, packedVersion };
	features.set(name, entry);
	if (inherited && restartRequired && !Object.hasOwn(inheritedResolved, name)) {
		harperLogger.error(
			`Gated feature '${name}' was not registered on the thread that started this one, so this thread resolves it alone; register it at module load on every thread`
		);
	}
	return Object.freeze({
		name,
		version,
		description,
		restartRequired,
		configured,
		enabled: () => isEnabled(entry),
		unregister: () => {
			if (features.get(name) === entry) features.delete(name);
		},
	});
}

export function getFeatureActivationWorkerData(): InheritedState {
	load();
	if (startup === undefined) {
		harperLogger.error(
			'A thread is starting before the configuration is composed, so it holds every version-gated feature off'
		);
	}
	const resolved = { ...inheritedResolved };
	for (const entry of features.values()) {
		if (entry.restartRequired) resolved[entry.name] = isEnabled(entry);
	}
	return { startup: startup ?? HOLD_ALL, live: live.buffer as SharedArrayBuffer, resolved };
}

function describeFeature(entry: FeatureEntry, ceiling: number): FeatureStatus {
	const configured = configuredValue(entry);
	const enabledAfterRestart = configured ?? entry.packedVersion <= ceiling;
	const enabled = entry.restartRequired ? isEnabled(entry) : enabledAfterRestart;
	let state: FeatureState;
	if (enabledAfterRestart !== enabled) state = 'restart-pending';
	else if (configured !== undefined) state = 'configured';
	else state = enabled ? 'active' : 'held';
	return {
		name: entry.name,
		version: entry.version,
		description: entry.description,
		restartRequired: entry.restartRequired,
		enabled,
		state,
	};
}

function describeCeiling(ceiling: number): string | null {
	if (ceiling === NO_HOLD) return null;
	return ceiling === HOLD_ALL ? 'invalid' : unpack(ceiling);
}

export function getFeatureActivationStatus(): FeatureActivationStatus {
	load();
	// From the shared word, so a thread that inherited a hold reports none once another thread has removed it.
	const ceiling = Atomics.load(live, 0);
	return {
		runningVersion,
		rollbackVersion: describeCeiling(ceiling),
		features: Array.from(features.values(), (entry) => describeFeature(entry, ceiling)),
	};
}

export function featureActivationNeedsRestart(status = getFeatureActivationStatus()): boolean {
	return status.features.some(({ state }) => state === 'restart-pending');
}

// Never the text, or the content of a map or list: a template or a mis-indented block can put a secret under the key.
function describeSetting(value: unknown): string {
	if (typeof value === 'string') return 'a string that names no version';
	if (typeof value === 'number' || typeof value === 'boolean') return `the ${typeof value} ${value}`;
	return Array.isArray(value) ? 'a list' : 'a map';
}

function isPreviousMinorOrLater(ceiling: number): boolean {
	const major = ceiling >>> 16;
	const runningMajor = running >>> 16;
	const runningMinor = running & 0xffff;
	if (major === runningMajor) return (ceiling & 0xffff) >= runningMinor - 1;
	// which minor was the last of the major before cannot be known here
	return major > runningMajor || (major === runningMajor - 1 && runningMinor === 0);
}

export function logRollbackHold(): void {
	const { rollbackVersion, features: statuses } = getFeatureActivationStatus();
	if (rollbackVersion === null) return;
	const held = statuses.filter(({ state }) => state === 'held').map(({ name }) => name);
	const remove = `run the ${OPERATIONS_ENUM.ACTIVATE_FEATURES} operation to remove it`;
	if (rollbackVersion === 'invalid') {
		harperLogger.error(
			`${ROLLBACK_VERSION_CONFIG_KEY} is ${describeSetting(settingAtStartup)}, not a quoted major.minor version such as '5.4', so every version-gated feature is held off${
				held.length > 0 ? `: ${held.join(', ')}` : ''
			}. Correct it and restart ${PRODUCT_NAME}, or ${remove}.`
		);
		return;
	}
	const ceiling = packRollbackVersion(rollbackVersion);
	if (running && ceiling >= running) {
		harperLogger.notify(
			`${ROLLBACK_VERSION_CONFIG_KEY} is ${rollbackVersion}, which is not before the running version ${runningVersion}, so it holds no feature off. Delete it, or ${remove}.`
		);
		return;
	}
	harperLogger.notify(
		held.length > 0
			? `${ROLLBACK_VERSION_CONFIG_KEY} ${rollbackVersion} is holding ${held.length} feature(s) of ${runningVersion} off: ${held.join(', ')}. To turn them on, ${remove}; ${rollbackVersion} may not read what they write.`
			: `${ROLLBACK_VERSION_CONFIG_KEY} is ${rollbackVersion}; no feature of ${runningVersion} is held off by it.`
	);
	if (running && !isPreviousMinorOrLater(ceiling)) {
		harperLogger.warn(
			`${ROLLBACK_VERSION_CONFIG_KEY} ${rollbackVersion} is more than one minor version before ${runningVersion}. Only a rollback to the previous minor version is tested.`
		);
	}
}

function readSettingInFile(configFilePath: string) {
	let configDoc;
	try {
		configDoc = parseYamlDoc(configFilePath);
	} catch (error) {
		harperLogger.error(`Could not read ${configFilePath}`, error);
	}
	if (!configDoc || configDoc.errors?.length > 0) {
		if (configDoc) {
			harperLogger.error(
				`${configFilePath} does not parse: ${configDoc.errors.map(formatConfigParseErrorDetails).join('; ')}`
			);
		}
		throw new ServerError('The configuration file could not be read, so nothing was changed; see the log');
	}
	const value = configDoc.get(ROLLBACK_VERSION_CONFIG_KEY);
	return { configDoc, present: value !== undefined && value !== null };
}

interface ActivationResponse {
	message: string;
	runningVersion: string;
	activated: FeatureStatus[];
	restartRequired: string[];
}

function activationResponse(message: string, activated: FeatureStatus[] = []): ActivationResponse {
	return {
		message,
		runningVersion,
		activated,
		restartRequired: activated.filter(({ state }) => state === 'restart-pending').map(({ name }) => name),
	};
}

/**
 * The `activate_features` operation: removes `rollbackVersion` from the configuration file, then from the
 * running process. It runs on the main thread (`chooseOperation` forwards it) and under the lock the
 * operations that write that file hold, so against them the read, the durable write and the publication to
 * every thread are one step. A config composition in another process (a start, a local CLI command) does not
 * take that lock.
 */
export async function activateFeatures(
	request: { hdb_user?: { username?: string } } = {}
): Promise<ActivationResponse> {
	if (!isMainThread) {
		throw new ServerError(
			`${OPERATIONS_ENUM.ACTIVATE_FEATURES} runs on the main thread, which this thread did not reach`
		);
	}
	load();
	if (startup === undefined) {
		throw new ServerError(`${OPERATIONS_ENUM.ACTIVATE_FEATURES} needs an installed ${PRODUCT_NAME}`);
	}
	const notSet = `Nothing to activate: ${ROLLBACK_VERSION_CONFIG_KEY} is not set`;
	const configFilePath = getRootConfigFilePath();
	// A node with nothing to activate takes no lock, which needs a writable root.
	if (!removalUnconfirmed && Atomics.load(live, 0) === NO_HOLD && !readSettingInFile(configFilePath).present) {
		return activationResponse(notSet);
	}
	// Imported lazily: the lock's module loads the thread manager, which loads this one.
	const { withRootConfigPublicationLock } = await import('../components/rootConfigPublication.ts');
	return withRootConfigPublicationLock(async () => {
		const ceiling = Atomics.load(live, 0);
		const { configDoc, present } = readSettingInFile(configFilePath);
		if (!removalUnconfirmed && ceiling === NO_HOLD && !present) return activationResponse(notSet);
		// The env-config state file sits under the root the file itself names, as at boot.
		const rootPath = configDoc.get('rootPath') ?? env.get(CONFIG_PARAMS.ROOTPATH) ?? env.getHdbBasePath();
		const owner = envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, rootPath);
		if (owner) {
			throw new ClientError(
				owner.pending
					? `A ${ROLLBACK_VERSION_CONFIG_KEY} that ${owner.envVar} set at an earlier start has not been cleared, and the next start would restore it, so nothing was changed. Restart ${PRODUCT_NAME}, then run ${OPERATIONS_ENUM.ACTIVATE_FEATURES} again.`
					: `${owner.envVar} sets ${ROLLBACK_VERSION_CONFIG_KEY} and would put it back at the next start, so nothing was changed. Remove it from that variable and restart ${PRODUCT_NAME}; if get_status still reports a ${ROLLBACK_VERSION_CONFIG_KEY} then, run ${OPERATIONS_ENUM.ACTIVATE_FEATURES} again.`,
				409
			);
		}
		try {
			removalUnconfirmed = true;
			if (present) {
				configDoc.delete(ROLLBACK_VERSION_CONFIG_KEY);
				atomicWriteFile(configFilePath, String(configDoc), { durable: true, ownerOnly: true });
			} else {
				// An earlier attempt can have renamed the file in without the directory sync that failed.
				syncFileToStorageSync(configFilePath);
			}
			removalUnconfirmed = false;
		} catch (error) {
			harperLogger.error(`Could not remove ${ROLLBACK_VERSION_CONFIG_KEY} from ${configFilePath}`, error);
			throw new ServerError(
				`${ROLLBACK_VERSION_CONFIG_KEY} could not be confirmed removed from the configuration file, so the features it holds are still off and may turn on at the next start; see the log, then run ${OPERATIONS_ENUM.ACTIVATE_FEATURES} again`
			);
		}
		if (ceiling === NO_HOLD) {
			return activationResponse(
				`Removed ${ROLLBACK_VERSION_CONFIG_KEY} from the configuration file. It was not in force in this process, so no feature changed`
			);
		}
		Atomics.store(live, 0, NO_HOLD);
		const activated = Array.from(features.values())
			.filter((entry) => entry.packedVersion > ceiling && configuredValue(entry) === undefined)
			.map((entry) => describeFeature(entry, NO_HOLD));
		const removed = ceiling === HOLD_ALL ? 'an invalid value' : unpack(ceiling);
		harperLogger.notify(
			`${ROLLBACK_VERSION_CONFIG_KEY} (${removed}) removed by ${request.hdb_user?.username ?? 'an internal caller'}; ${activated.length} feature(s) of ${runningVersion} activated`
		);
		return activationResponse(
			`Removed ${ROLLBACK_VERSION_CONFIG_KEY} (${removed}) and activated ${activated.length} feature(s)`,
			activated
		);
	});
}

/**
 * Between tests only: the next use reads the setting again, optionally as another release. A second
 * argument stands in for the composed configuration's `rollbackVersion`, `undefined` for none.
 */
export function resetFeatureActivationForTests(
	asVersion: string = packageJson.version,
	...rollbackVersion: [value?: unknown]
): void {
	runningVersion = asVersion;
	running = packRollbackVersion(asVersion);
	startup = undefined;
	settingAtStartup = undefined;
	settingForTests = rollbackVersion.length > 0 ? { value: rollbackVersion[0] } : undefined;
	removalUnconfirmed = false;
	inheritedResolved = {};
	Atomics.store(live, 0, HOLD_ALL);
	for (const entry of features.values()) {
		entry.resolved = undefined;
		entry.invalidSettingReported = undefined;
	}
}
