/**
 * The upgrade activation gate: one activated feature version per node, the registry of features
 * that wait on it, and the operation that raises it. dataLayer/DESIGN.md states the rules.
 */
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, workerData } from 'node:worker_threads';
import * as env from '../utility/environment/environmentManager.ts';
import { atomicWriteFile, syncFileToStorageSync } from '../config/configUtils.ts';
import { packageJson, PRODUCT_NAME } from '../utility/packageUtils.js';
import harperLogger from '../utility/logging/harper_logger.ts';
import { ServerError } from '../utility/errors/hdbError.ts';
import { CONFIG_PARAMS, OPERATIONS_ENUM } from '../utility/hdbTerms.ts';

export const FEATURE_ACTIVATION_FILE = 'feature-activation.json';
/** The first release with the gate. A root whose history reaches it without a state file is not a first adoption. */
const FIRST_GATED_VERSION = '5.5';

type UnknownReason = 'missing' | 'unreadable' | 'inaccessible';
type FeatureState = 'active' | 'waiting' | 'restart-pending' | 'configured';

export interface GatedFeatureDefinition {
	/** Unique across the process. */
	name: string;
	/** The `major.minor` the feature arrives in. A patch release cannot introduce a gated feature. */
	version: string;
	description: string;
	/** True when the feature resolves once per process, so an activation reaches it at the next process start. */
	restartRequired: boolean;
	/** The feature's explicit configuration: `true` or `false` wins over the gate, `undefined` or `null` defers to it. */
	configured?: () => boolean | undefined | null;
}

export interface GatedFeature extends Readonly<GatedFeatureDefinition> {
	/** Whether the feature is on: its explicit configuration when set, otherwise whether its version is activated. */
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
	activatedVersion: string | null;
	unknownReason?: UnknownReason;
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
	unknownReason?: UnknownReason;
	resolved: Record<string, boolean>;
}

const FEATURE_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const MAJOR_MINOR = /^(\d{1,5})\.(\d{1,5})$/;
const LEADING_MAJOR_MINOR = /^(\d{1,5})\.(\d{1,5})(?:\.|$)/;

function pack(match: RegExpMatchArray | null): number {
	if (!match) return 0;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major >= 1 && major <= 0x7fff && minor <= 0xffff ? major * 0x10000 + minor : 0;
}

/** `major.minor` exactly, as one comparable integer; 0 when it is anything else. */
function packMajorMinor(version: unknown): number {
	return typeof version === 'string' ? pack(version.match(MAJOR_MINOR)) : 0;
}

/** The `major.minor` a full version starts with (`5.5.0-alpha.1` is 5.5); 0 when it has none. */
function packReleaseVersion(version: unknown): number {
	return typeof version === 'string' || typeof version === 'number'
		? pack(String(version).match(LEADING_MAJOR_MINOR))
		: 0;
}

function recordIdentity(root: string): string | undefined {
	try {
		const stats = statSync(join(root, FEATURE_ACTIVATION_FILE), { bigint: true, throwIfNoEntry: false });
		return stats && `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.size}`;
	} catch {
		// unknown is never equal to a confirmed record, so the next repeat syncs again
		return undefined;
	}
}

function unpack(packed: number): string {
	return `${packed >>> 16}.${packed & 0xffff}`;
}

const FIRST_GATED = packMajorMinor(FIRST_GATED_VERSION);
let runningVersion: string = packageJson.version;
let running = packReleaseVersion(runningVersion);

const inherited: InheritedState | undefined = workerData?.featureActivation;
// One word shared by every thread of the process: the activated version, 0 while it is unknown.
const live = new Int32Array(inherited?.live ?? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
let startup: number | undefined = inherited?.startup;
// The root `startup` and `live` were read from, which is also the only one this process writes.
let stateRoot: string | undefined;
let seededRoot: string | undefined;
// the file this process has put on storage, which a repeat activation need not sync again
let confirmedRecord: string | undefined;
let unknownReason: UnknownReason | undefined = inherited?.unknownReason;
let inheritedResolved: Record<string, boolean> = inherited?.resolved ?? {};
const features = new Map<string, FeatureEntry>();

function rootPath(): string | undefined {
	return env.get(CONFIG_PARAMS.ROOTPATH) ?? env.getHdbBasePath();
}

interface StateFileRead {
	activated: number;
	/** `inaccessible`: the file is there and could not be read, so what it holds is not known. */
	reason?: UnknownReason;
}

function readStateFile(root: string): StateFileRead {
	const filePath = join(root, FEATURE_ACTIVATION_FILE);
	let content: string;
	try {
		content = readFileSync(filePath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { activated: 0, reason: 'missing' };
		harperLogger.error(`Could not read ${filePath}; version-gated features stay off`, error);
		return { activated: 0, reason: 'inaccessible' };
	}
	const activated = parseStateFile(content);
	if (activated) return { activated };
	harperLogger.error(`${filePath} does not hold an activated version; version-gated features stay off`);
	return { activated: 0, reason: 'unreadable' };
}

function parseStateFile(content: string): number {
	try {
		return packMajorMinor(JSON.parse(content)?.activatedVersion);
	} catch {
		return 0;
	}
}

function writeStateFile(root: string, activated: number): void {
	atomicWriteFile(join(root, FEATURE_ACTIVATION_FILE), `${JSON.stringify({ activatedVersion: unpack(activated) })}\n`, {
		durable: true,
	});
}

function setActivated(activated: number): void {
	Atomics.store(live, 0, activated);
	unknownReason = undefined;
}

function load(): void {
	if (startup !== undefined) return;
	if (!isMainThread) {
		// A worker that read the file itself could take a value written after its process started.
		harperLogger.error('This thread was started without the feature activation state; version-gated features stay off');
		startup = 0;
		unknownReason = 'missing';
		return;
	}
	const root = rootPath();
	if (!root) return;
	const { activated, reason } = readStateFile(root);
	stateRoot = root;
	startup = activated;
	unknownReason = reason;
	Atomics.store(live, 0, activated);
}

function forgetResolved(): void {
	for (const entry of features.values()) entry.resolved = undefined;
}

/**
 * The feature's explicit setting, or undefined when it has none. A setting that throws or is not a
 * boolean counts as none, so a mistyped value can leave a default in force but can never turn a
 * feature on ahead of activation, or take down the status and startup paths that read it.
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
			`The setting of gated feature '${entry.name}' ${problem}, so it is ignored and the feature follows activation`
		);
	}
}

function isEnabled(entry: FeatureEntry): boolean {
	load();
	if (!entry.restartRequired) return configuredValue(entry) ?? Atomics.load(live, 0) >= entry.packedVersion;
	if (entry.resolved !== undefined) return entry.resolved;
	const resolved = Object.hasOwn(inheritedResolved, entry.name)
		? inheritedResolved[entry.name]
		: (configuredValue(entry) ?? (startup ?? 0) >= entry.packedVersion);
	if (startup !== undefined) entry.resolved = resolved;
	return resolved;
}

/**
 * Registers a feature that stays off after an in-place upgrade until the operator activates.
 * Call it at module load, on every thread, from a module that loads at startup: status and the
 * activation response list what the answering thread has registered.
 */
export function registerGatedFeature(definition: GatedFeatureDefinition): GatedFeature {
	const { name, version, description, restartRequired, configured } = definition;
	if (typeof name !== 'string' || !FEATURE_NAME.test(name)) {
		throw new TypeError(`A gated feature needs a name of letters and digits, not '${name}'`);
	}
	if (features.has(name)) throw new Error(`Gated feature '${name}' is already registered`);
	const packedVersion = packMajorMinor(version);
	if (packedVersion < FIRST_GATED) {
		throw new RangeError(
			`Gated feature '${name}' needs a major.minor version of ${FIRST_GATED_VERSION} or later, not '${version}'`
		);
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

/**
 * The installer's decision, once it has established that no store exists: this process runs with
 * the installed version activated, from before its first database opens. Nothing is written until
 * {@link confirmNewInstall}, so an install that stops early leaves no record an earlier release
 * could install over and a later upgrade mistake for the node's own.
 */
export function seedNewInstall(root: string): void {
	seededRoot = root;
	stateRoot = root;
	startup = running;
	setActivated(running);
	// nothing resolved before the root existed was resolved against this node's state
	forgetResolved();
}

/** Records the seeded version, once the install is past every step that can still roll it back. */
export function confirmNewInstall(root: string): void {
	if (seededRoot !== root) return;
	writeStateFile(root, running);
	confirmedRecord = recordIdentity(root);
	seededRoot = undefined;
}

/**
 * First start of a gate-aware build on an existing root: records the version the node is upgrading
 * from, given every version `hdb_info` holds, oldest first. A root that has already been stamped at
 * {@link FIRST_GATED_VERSION} or later lost its file; it stays unknown, because the history cannot
 * say whether the operator had activated.
 */
export function adoptExistingRoot(recordedVersions: unknown[]): void {
	if (isMainThread && stateRoot !== rootPath()) {
		// this runs once the root is settled; anything read earlier was read from somewhere else
		startup = undefined;
		forgetResolved();
	}
	load();
	if (!stateRoot) return;
	const packedVersions = recordedVersions.map(packReleaseVersion);
	const upgradingFrom = packedVersions.at(-1);
	if (!upgradingFrom || packedVersions.some((packed) => packed === 0 || packed >= FIRST_GATED)) return;
	// Nothing has stamped the gate's first release yet. A record found here may be a rename an earlier
	// start never synced, so it is synced, and an absent one is written.
	const recorded = Atomics.load(live, 0);
	if (recorded === 0 && unknownReason !== 'missing') return;
	try {
		if (recorded) syncFileToStorageSync(join(stateRoot, FEATURE_ACTIVATION_FILE));
		else writeStateFile(stateRoot, upgradingFrom);
	} catch (error) {
		// The caller stamps the running version next. Stamped without this record, the root could never
		// be told from one that lost its file, and the only way out of that state closes the rollback.
		// A first write that landed without its directory sync is removed, so the next start repeats it.
		if (!recorded) {
			try {
				rmSync(join(stateRoot, FEATURE_ACTIVATION_FILE), { force: true });
			} catch {
				// the write's own error is the one to report
			}
		}
		(error as Error).message =
			`Could not record the version this node is upgrading from in ${FEATURE_ACTIVATION_FILE}: ${(error as Error).message}`;
		throw error;
	}
	confirmedRecord = recordIdentity(stateRoot);
	if (recorded) return;
	startup = upgradingFrom;
	setActivated(upgradingFrom);
}

export function getFeatureActivationWorkerData(): InheritedState {
	load();
	const resolved = { ...inheritedResolved };
	for (const entry of features.values()) {
		if (entry.restartRequired) resolved[entry.name] = isEnabled(entry);
	}
	return { startup: startup ?? 0, live: live.buffer as SharedArrayBuffer, unknownReason, resolved };
}

function describeFeature(entry: FeatureEntry, activated: number): FeatureStatus {
	const configured = configuredValue(entry);
	const enabledAfterRestart = configured ?? activated >= entry.packedVersion;
	// a live feature is judged against the one value this report captured
	const enabled = entry.restartRequired ? isEnabled(entry) : enabledAfterRestart;
	let state: FeatureState;
	if (enabledAfterRestart !== enabled) state = 'restart-pending';
	else if (configured !== undefined) state = 'configured';
	else state = enabled ? 'active' : 'waiting';
	return {
		name: entry.name,
		version: entry.version,
		description: entry.description,
		restartRequired: entry.restartRequired,
		enabled,
		state,
	};
}

export function getFeatureActivationStatus(): FeatureActivationStatus {
	load();
	const activated = Atomics.load(live, 0);
	const status: FeatureActivationStatus = {
		runningVersion,
		activatedVersion: activated ? unpack(activated) : null,
		features: Array.from(features.values(), (entry) => describeFeature(entry, activated)),
	};
	if (!activated) status.unknownReason = unknownReason ?? 'missing';
	return status;
}

export function featureActivationNeedsRestart(status = getFeatureActivationStatus()): boolean {
	return status.features.some(({ state }) => state === 'restart-pending');
}

export function logWaitingFeatures(): void {
	const { activatedVersion, unknownReason: reason, features: statuses } = getFeatureActivationStatus();
	const waiting = statuses.filter(({ state }) => state === 'waiting').map(({ name }) => name);
	if (waiting.length === 0) return;
	const remedy = `Run the ${OPERATIONS_ENUM.ACTIVATE_FEATURES} operation to turn them on; a version before ${runningVersion} may not read what they write.`;
	if (activatedVersion === null) {
		harperLogger.error(
			`The activated feature version of this node is unknown (${FEATURE_ACTIVATION_FILE} is ${reason}), so ${waiting.length} feature(s) stay off: ${waiting.join(', ')}. ${
				reason === 'inaccessible'
					? `Restore access to the file, or replace it with ${PRODUCT_NAME} stopped; it may record a later version, so ${OPERATIONS_ENUM.ACTIVATE_FEATURES} will not write over it.`
					: remedy
			}`
		);
	} else {
		harperLogger.notify(
			`${waiting.length} feature(s) of ${runningVersion} are waiting on activation (activated version ${activatedVersion}): ${waiting.join(', ')}. ${remedy}`
		);
	}
}

/**
 * The `activate_features` operation: raises this node's activated version to the running version.
 * It runs on the main thread (`chooseOperation` forwards it), so the read, the durable write and the
 * publication to every thread are one step with one writer.
 */
export function activateFeatures(request: { hdb_user?: { username?: string } } = {}) {
	if (!isMainThread) {
		throw new ServerError(
			`${OPERATIONS_ENUM.ACTIVATE_FEATURES} runs on the main thread, which this thread did not reach`
		);
	}
	load();
	if (!stateRoot || !running) {
		throw new ServerError(`${OPERATIONS_ENUM.ACTIVATE_FEATURES} needs an installed root and a release version`);
	}
	const previous = Atomics.load(live, 0);
	// The file, not this process's value, decides whether there is something to write: an install whose
	// record could not be written serves as activated with nothing on disk.
	const recorded = readStateFile(stateRoot);
	if (recorded.activated > Math.max(previous, running)) {
		throw new ServerError(
			`${FEATURE_ACTIVATION_FILE} records ${unpack(recorded.activated)}, above the version this process read and the version it runs, so nothing was changed; restart ${runningVersion} to read it`,
			409
		);
	}
	const target = Math.max(previous, running);
	const alreadyOn = `Features are already activated through ${unpack(previous)}, but the record could not be confirmed on disk; see the log, then run ${OPERATIONS_ENUM.ACTIVATE_FEATURES} again`;
	if (recorded.activated < target) {
		if (recorded.reason === 'inaccessible') {
			throw new ServerError(
				`${FEATURE_ACTIVATION_FILE} could not be read, so it may record a later version and nothing was changed; see the log`,
				503
			);
		}
		try {
			writeStateFile(stateRoot, target);
		} catch (error) {
			harperLogger.error(`Could not write ${FEATURE_ACTIVATION_FILE}`, error);
			// The rename can land before the directory sync that fails, so only reading the earlier value
			// back shows that nothing changed.
			const left = readStateFile(stateRoot);
			if (previous >= running) throw new ServerError(alreadyOn);
			throw new ServerError(
				left.activated === recorded.activated &&
					left.reason === recorded.reason &&
					left.activated > 0 &&
					left.activated < target
					? `The activated version could not be recorded, so nothing was activated; see the log, then run ${OPERATIONS_ENUM.ACTIVATE_FEATURES} again`
					: `The activated version may have been written but could not be confirmed on disk, so the features are not on yet and may turn on at the next start; see the log, then run ${OPERATIONS_ENUM.ACTIVATE_FEATURES} again`
			);
		}
		confirmedRecord = recordIdentity(stateRoot);
	} else if (!confirmedRecord || confirmedRecord !== recordIdentity(stateRoot)) {
		// the record may be a rename an earlier attempt or the install never synced
		try {
			syncFileToStorageSync(join(stateRoot, FEATURE_ACTIVATION_FILE));
		} catch (error) {
			harperLogger.error(`Could not sync ${FEATURE_ACTIVATION_FILE}`, error);
			throw new ServerError(
				previous >= running
					? alreadyOn
					: `The activated version is written but could not be confirmed on disk, so the features are not on yet and may turn on at the next start; see the log, then run ${OPERATIONS_ENUM.ACTIVATE_FEATURES} again`
			);
		}
		confirmedRecord = recordIdentity(stateRoot);
	}
	if (previous < running) {
		setActivated(running);
		harperLogger.notify(
			`Features activated through ${unpack(running)} by ${request.hdb_user?.username ?? 'an internal caller'} (was ${previous ? unpack(previous) : 'unknown'})`
		);
	}
	const activated = Math.max(previous, running);
	const raised = Array.from(features.values())
		.filter(
			(entry) =>
				entry.packedVersion > previous && entry.packedVersion <= running && configuredValue(entry) === undefined
		)
		.map((entry) => describeFeature(entry, activated));
	return {
		message:
			previous >= running
				? `Nothing to activate: features are already activated through ${unpack(previous)}`
				: `Activated features through ${unpack(running)}`,
		runningVersion,
		activatedVersion: unpack(activated),
		previousActivatedVersion: previous ? unpack(previous) : null,
		activated: raised,
		restartRequired: raised.filter(({ state }) => state === 'restart-pending').map(({ name }) => name),
	};
}

/** Between tests only: the next use reads the root again, optionally as another release. */
export function resetFeatureActivationForTests(asVersion: string = packageJson.version): void {
	runningVersion = asVersion;
	running = packReleaseVersion(asVersion);
	startup = undefined;
	stateRoot = undefined;
	seededRoot = undefined;
	confirmedRecord = undefined;
	unknownReason = undefined;
	inheritedResolved = {};
	Atomics.store(live, 0, 0);
	for (const entry of features.values()) {
		entry.resolved = undefined;
		entry.invalidSettingReported = undefined;
	}
}
