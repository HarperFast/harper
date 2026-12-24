import { onMessageByType } from '../server/threads/manageThreads.ts';
import { onStartup } from '../utility/lifecycle.ts';
import {
	readdirSync,
	readFileSync,
	existsSync,
	lstatSync,
	realpathSync,
	mkdirSync,
	rmSync,
	symlinkSync,
} from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { isMainThread } from 'node:worker_threads';

import { parseDocument } from 'yaml';
import * as env from '../utility/environment/environmentManager.ts';
import { PACKAGE_ROOT, getRuntimeModuleURL } from '../utility/packageUtils.js';
import { CONFIG_PARAMS, HDB_ROOT_DIR_NAME, ITC_EVENT_TYPES, ROLLBACK_VERSION_CONFIG_KEY } from '../utility/hdbTerms.ts';
import * as graphqlHandler from '../resources/graphql.ts';
import * as graphqlQueryHandler from '../server/graphqlQuerying.ts';
import * as roles from '../resources/roles.ts';
import * as jsHandler from '../resources/jsResource.ts';
import * as login from '../resources/login.ts';
import * as REST from '../server/REST.ts';
import * as staticFiles from '../server/static.ts';
import * as loadEnv from '../resources/loadEnv.ts';
import harperLogger, { errorForLog } from '../utility/logging/harper_logger.ts';
import * as dataLoader from '../resources/dataLoader.ts';
import * as scheduler from '../resources/scheduler/scheduler.ts';
import {
	restartWorkers,
	getWorkerIndex,
	isProcessShuttingDown,
	getProcessExitDeadline,
	getTerminateTimeout,
} from '../server/threads/manageThreads.ts';
import { resetRestartNeeded, subscribeToRestartRequests } from './requestRestart.ts';
import { closeScopeAfterLoad, closeScopeOnShutdown } from './scopeShutdown.ts';
import { settleBeforeDeadline } from '../utility/when.ts';
import { deployLifecycle } from './deployLifecycle.ts';
import { assertBranchedDatabases, assertIsolationConfig } from './Application.ts';
import { prepareBranches } from '../resources/branchDatabase.ts';
import {
	isIsolatedApplication,
	shouldLoadApplicationHere,
	thisThreadOwnsApplication,
} from '../server/threads/isolatedApplications.ts';
import { toScopeMount, nestScopeMount, type ScopeMount } from './scopeMount.ts';
import { packageCandidates } from './packageCandidates.ts';
import { bindIsolatedApplicationGlobals, scopedImport } from '../security/jsLoader.ts';
import { server } from '../server/Server.ts';
import { Resources } from '../resources/Resources.ts';
import { scopedTableFactory } from '../resources/databases.ts';
import { getHdbBasePath } from '../utility/environment/environmentManager.ts';
import * as auth from '../security/auth.ts';
import * as mqtt from '../server/mqtt.ts';
import { getConfigFilePath, getConfigObj, getConfigPath } from '../config/configUtils.ts';
import { bootstrapModels, startModelsConfigHotReload } from '../resources/models/bootstrap.ts';
import { declareDecisionTablesAtBoot } from '../resources/models/decisionStore.ts';
import { declareCalibrationsTableAtBoot } from '../resources/models/calibrationStore.ts';
import { watchForPreviews } from './previews.ts';
import { ErrorResource } from '../resources/ErrorResource.ts';
import { Scope, closeScope } from './Scope.ts';
import { ApplicationScope } from './ApplicationScope.ts';
import { ComponentV1, processResourceExtensionComponent } from './ComponentV1.ts';
import * as httpComponent from '../server/http.ts';
import * as mcpComponent from './mcp/index.ts';
import { Status } from '../server/status/index.ts';
import { lifecycle as componentLifecycle, statusForComponent, STATUS } from './status/index.ts';
import { redactUrlCredentials } from '../utility/urlCredentials.ts';
import { DEFAULT_CONFIG } from './DEFAULT_CONFIG.ts';
import { materializeGlobalSecrets, processComponentEnv } from './componentSecrets.ts';
import { type PluginModule } from './PluginModule.ts';
import {
	getEnvBuiltInComponents,
	recoverInterruptedActivations,
	recoverInterruptedComponentExtraction,
	recoverInterruptedComponentExtractions,
	unsettleableComponentsFromDisk,
} from './Application.ts';
import { ComponentPreparationLockTimeoutError } from './componentPreparationLock.ts';
import { pathToFileURL } from 'node:url';

const getComponentsRoot = () => getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);

let loadedComponents = new Map<any, any>();

let watchesSetup;
let resources;
const componentLoadTails = new Map<string, Promise<void>>();
let applicationsInLastScan = new Set<string>();
// A thread that ran plugins keeps serving that load, whatever a later cycle's resources say.
let pluginsRunOnThisThread = false;
// Hoisted or symlinked packages resolve outside their application's directory, so containment cannot find them.
const pathsLoadedByApplication = new Map<string, Set<string>>();
type ComponentReadyPromises = WeakMap<object, Promise<void>>;

export type BootLoadFailure = { key: string; name: string; message: string; stack?: string };
type BootOutcome = { executed: boolean; skipped: boolean; pending: number; failures: BootLoadFailure[] };

// Allocated only on a worker held for certification. Public component status cannot serve: a status update
// overwrites a load failure, and a skipped load reports itself loaded.
let bootOutcomes: Map<string, BootOutcome> | undefined;

export function trackBootOutcomes(applications: Iterable<string>): void {
	bootOutcomes = new Map();
	for (const application of applications) {
		bootOutcomes.set(application, { executed: false, skipped: false, pending: 0, failures: [] });
	}
}

export type BootVerdictOutcome = 'loaded' | 'failed' | 'skipped' | 'pending' | 'absent';

/** `skipped` ran nothing (`dev-only`, `if-installed`, safe mode); `absent` means this thread did not load it. */
export function bootVerdictOf(application: string): { outcome: BootVerdictOutcome; failures: BootLoadFailure[] } {
	const outcome = bootOutcomes?.get(application);
	if (!outcome) return { outcome: 'absent', failures: [] };
	if (outcome.failures.length > 0) return { outcome: 'failed', failures: outcome.failures };
	if (outcome.pending > 0) return { outcome: 'pending', failures: [] };
	if (outcome.executed) return { outcome: 'loaded', failures: [] };
	return { outcome: outcome.skipped ? 'skipped' : 'absent', failures: [] };
}

function flattenLoadFailure(key: string, error: unknown): BootLoadFailure {
	if (error instanceof Error) return { key, name: error.name, message: error.message, stack: error.stack };
	return { key, name: 'Error', message: String(error) };
}

// Revisions are `lastChecked`, which every status write replaces.
const loaderReports = new Map<string, Map<string, Date>>();
const applicationsToReload = new Set<string>();
// Every key an application's load named, written or not: one it was kept from writing (`shop`'s nested `eu` under the
// application `shop.eu`) is still its own once the other is gone.
const keysNamedBy = new Map<string, Set<string>>();

function nameKey(application: string | undefined, componentStatusName: string): void {
	if (application === undefined) return;
	let keys = keysNamedBy.get(application);
	if (!keys) keysNamedBy.set(application, (keys = new Set()));
	keys.add(componentStatusName);
}

function namedByAnother(appName: string, key: string): string | undefined {
	for (const [other, keys] of keysNamedBy) if (other !== appName && keys.has(key)) return other;
}

function requeue(appName: string): void {
	applicationsToReload.add(appName);
	coveredToReload.add(appName);
}

function recordLoaderReport(application: string | undefined, componentStatusName: string): void {
	if (application === undefined) return;
	let reports = loaderReports.get(application);
	if (!reports) loaderReports.set(application, (reports = new Map()));
	reports.set(componentStatusName, statusForComponent(componentStatusName).get()!.lastChecked);
}

// A dedicated worker's report belongs to its application: only that application's own load, once it is no longer
// isolated, may replace it. The failure flag outlives the claim, through main's own later writes on the key.
function heldByDedicatedWorker(componentStatusName: string): boolean {
	return (
		statusForComponent(componentStatusName).get()?.loadFailedOnWorker === true ||
		componentLifecycle.isClaimedByDedicatedWorker(componentStatusName)
	);
}

// Who recorded a key's standing load failure, kept apart from `loaderReports`: a later write on the key, such as the
// component reporting itself, replaces the revision but not the failure.
const loadFailureOwners = new Map<string, Set<string>>();

function failureOwnedByAnother(application: string, componentStatusName: string): boolean {
	if (!statusForComponent(componentStatusName).get()?.loadFailed) return false;
	for (const owner of loadFailureOwners.get(componentStatusName) ?? []) if (owner !== application) return true;
	return false;
}

// Once the application clearing its reports is no longer among the owners.
function failureStandsForAnother(componentStatusName: string): boolean {
	return Boolean(
		statusForComponent(componentStatusName).get()?.loadFailed && loadFailureOwners.has(componentStatusName)
	);
}

function endLoadFailure(componentStatusName: string): void {
	componentLifecycle.completed(componentStatusName);
	loadFailureOwners.delete(componentStatusName);
}

// Another application's report under a key both can name (`shop.eu` is also `shop`'s nested package `eu`), or a
// dedicated worker's: this load neither replaces it nor ends its load failure.
function reportedByAnother(application: string | undefined, componentStatusName: string): boolean {
	const current = statusForComponent(componentStatusName).get();
	if (!current) return false;
	if (heldByDedicatedWorker(componentStatusName) && application !== componentStatusName) return true;
	if (application === undefined) return false;
	if (failureOwnedByAnother(application, componentStatusName)) return true;
	if (heldByDedicatedWorker(componentStatusName)) return false;
	if (loaderReports.get(application)?.get(componentStatusName) === current.lastChecked) return false;
	for (const [owner, reports] of loaderReports) {
		if (owner !== application && reports.get(componentStatusName) === current.lastChecked) return true;
	}
	return false;
}

// Not over another's report, nor over what a component reported itself.
function loaderMayWrite(application: string | undefined, componentStatusName: string): boolean {
	if (reportedByAnother(application, componentStatusName)) return false;
	const current = statusForComponent(componentStatusName).get();
	if (!current || application === undefined || current.source === undefined) return true;
	if (componentLifecycle.isClaimedByDedicatedWorker(componentStatusName)) return true;
	return loaderReports.get(application)?.get(componentStatusName) === current.lastChecked;
}

function loaderLoading(application: string | undefined, componentStatusName: string, message?: string): void {
	nameKey(application, componentStatusName);
	if (!loaderMayWrite(application, componentStatusName)) return;
	componentLifecycle.loading(componentStatusName, message);
	recordLoaderReport(application, componentStatusName);
}

function loaderLoaded(application: string | undefined, componentStatusName: string, message: string): void {
	nameKey(application, componentStatusName);
	if (!loaderMayWrite(application, componentStatusName)) return;
	componentLifecycle.loaded(componentStatusName, message);
	recordLoaderReport(application, componentStatusName);
}

// A plugin may report its own warning/unknown/error while loading; only the loader's own `loading` is
// replaced by the automatic success status.
function markLoadedUnlessReported(application: string | undefined, componentStatusName: string, message: string): void {
	const current = statusForComponent(componentStatusName).get()?.status;
	if (current === undefined || current === STATUS.LOADING) loaderLoaded(application, componentStatusName, message);
}

// A plugin's own load succeeding ends a load failure on its key even where the plugin reported its own status.
function markPluginLoaded(application: string | undefined, componentStatusName: string, message: string): void {
	if (reportedByAnother(application, componentStatusName)) return;
	markLoadedUnlessReported(application, componentStatusName, message);
	endLoadFailure(componentStatusName);
}

function markApplicationLoaded(application: string | undefined, statusName: string): void {
	if (!reportedByAnother(application, statusName)) endLoadFailure(statusName);
}

function recordLoadFailure(
	application: string | undefined,
	componentStatusName: string,
	error: Error | string,
	message?: string
): void {
	const standing = statusForComponent(componentStatusName).get()?.loadFailed
		? loadFailureOwners.get(componentStatusName)
		: undefined;
	nameKey(application, componentStatusName);
	if (application !== undefined) {
		applicationsToReload.add(application);
		loadFailureOwners.set(componentStatusName, (standing ?? new Set<string>()).add(application));
		ownedThroughRetry.get(application)?.delete(componentStatusName);
	}
	// the failure is recorded, but under the worker's report
	if (application !== componentStatusName && heldByDedicatedWorker(componentStatusName)) return;
	componentLifecycle.failed(componentStatusName, error, message);
	recordLoaderReport(application, componentStatusName);
}

// Released only after the retried application's reload, so a parent that keeps failing does not reload the other each scan.
const coveredByRetry = new Map<string, Map<string, { owner: string; recorded: Date }>>();
const coveredToReload = new Set<string>();
// A retried application keeps owning its failures until its reload ends, so no other load takes the keys meanwhile;
// then it gives up those the reload did not record again.
const ownedThroughRetry = new Map<string, Map<string, OwnedFailure>>();
type OwnedFailure = { reported: boolean; revision: Date | undefined };

function clearLoaderReports(appName: string, retrying = false): void {
	applicationsToReload.delete(appName);
	coveredToReload.delete(appName);
	const reports = loaderReports.get(appName);
	loaderReports.delete(appName);
	keysNamedBy.delete(appName);
	// A retry queued again before its reload ends finds its reports already cleared; what the first one saw stands.
	const pending = ownedThroughRetry.get(appName);
	const owned = new Map<string, OwnedFailure>();
	for (const [key, owners] of loadFailureOwners) {
		if (owners.has(appName))
			owned.set(
				key,
				pending?.get(key) ?? {
					reported: reports?.has(key) ?? false,
					revision: statusForComponent(key).get()?.lastChecked,
				}
			);
	}
	const covered = new Map<string, { owner: string; recorded: Date }>();
	for (const [key, recorded] of reports ?? []) {
		const current = statusForComponent(key).get();
		if (current?.lastChecked !== recorded || current.loadFailedOnWorker || failureOwnedByAnother(appName, key))
			continue;
		const owner = ownerOf(appName, key) ?? namedByAnother(appName, key);
		if (owner === undefined) componentLifecycle.cleared(key);
		else if (retrying) covered.set(key, { owner, recorded });
		else releaseCoveredKey(key, owner);
	}
	if (covered.size > 0) {
		const parked = coveredByRetry.get(appName);
		if (parked) for (const [key, entry] of covered) parked.set(key, entry);
		else coveredByRetry.set(appName, covered);
	}
	if (retrying) ownedThroughRetry.set(appName, owned);
	else giveUpFailures(appName, owned);
}

function ownerOf(appName: string, key: string): string | undefined {
	return applicationsExtending(appName)
		.filter((other) => key === other || key.startsWith(other + '.'))
		.sort((a, b) => b.length - a.length)[0];
}

// A failure recorded under a dedicated worker's report has no report here, yet it blocked the key's own
// application's load on this thread; once no owner is left, that application loads again. A failure no release or
// parked key will end (its report since replaced) ends here, short of a dedicated worker's.
function giveUpFailures(appName: string, owned: Map<string, OwnedFailure>): void {
	const parked = coveredByRetry.get(appName);
	for (const [key, { reported, revision }] of owned) {
		const owners = loadFailureOwners.get(key);
		if (!owners?.delete(appName) || owners.size > 0) continue;
		loadFailureOwners.delete(key);
		const current = statusForComponent(key).get();
		if (!current?.loadFailed) continue;
		const owner = ownerOf(appName, key);
		const blocked = owner !== undefined && pathsLoadedByApplication.has(owner);
		if (!reported && current.lastChecked === revision && blocked) {
			releaseCoveredKey(key, owner);
			continue;
		}
		if (parked?.has(key) || current.loadFailedOnWorker) continue;
		componentLifecycle.completed(key);
		if (blocked && reloadableHere(owner)) requeue(owner);
	}
}

function releaseCoveredKey(key: string, owner: string): void {
	const owns = key === owner || keysNamedBy.get(owner)?.has(key);
	// One that cannot load again here keeps what it named, short of the cleared application's failure there, rather
	// than losing it until restart.
	if (!reloadableHere(owner) && owns && statusForComponent(key).get()?.status !== STATUS.ERROR) return;
	componentLifecycle.cleared(key);
	if (reloadableHere(owner) && owns) requeue(owner);
}

function settleCovered(appName: string): void {
	const owned = ownedThroughRetry.get(appName);
	ownedThroughRetry.delete(appName);
	if (owned) giveUpFailures(appName, owned);
	const covered = coveredByRetry.get(appName);
	coveredByRetry.delete(appName);
	for (const [key, { owner, recorded }] of covered ?? []) {
		// a failure recorded under a dedicated worker's report leaves the revision as it was
		if (statusForComponent(key).get()?.lastChecked === recorded && !failureStandsForAnother(key))
			releaseCoveredKey(key, owner);
	}
}

function applicationsExtending(appName: string): string[] {
	const applications = new Set([...applicationsInLastScan, ...Object.keys(getConfigObj() ?? {})]);
	return [...applications].filter((other) => other.startsWith(appName + '.'));
}

function reloadableHere(appName: string): boolean {
	return !pluginsRunOnThisThread && !isRootConfigPackage(appName);
}

function forgetLoadedPaths(appName: string): void {
	for (const path of pathsLoadedByApplication.get(appName) ?? []) loadedPaths.delete(path);
	pathsLoadedByApplication.delete(appName);
}

/**
 * `loadedPaths` outlives a reload cycle (the main thread reruns `loadComponentDirectories` without restarting), so an
 * application that failed would stay cached, with its failure reported, until the process restarts. Only a thread that
 * has never run a plugin's `handleApplication` or `start` loads it again: one that has (the main thread with
 * `threads.count: 0`, whatever a later restart cycle passes as its resources) would leave the scopes and handlers of the
 * first load in place.
 */
function retryIfFailed(appName: string): void {
	if (!reloadableHere(appName) || !applicationsToReload.has(appName)) return;
	clearLoaderReports(appName, true);
	forgetLoadedPaths(appName);
}

// A root-config `package:` lives in the components root too, but only the root load may load it.
function isRootConfigPackage(appName: string): boolean {
	return Boolean((getConfigObj()?.[appName] as any)?.package);
}

function retireApplication(appName: string): void {
	const reports = loaderReports.get(appName);
	clearLoaderReports(appName);
	settleCovered(appName);
	if (reloadableHere(appName)) forgetLoadedPaths(appName);
	const under = (key: string) => key === appName || key.startsWith(appName + '.');
	const standing = [...loadFailureOwners.keys()].filter((key) => under(key) && failureStandsForAnother(key));
	for (const [other, keys] of keysNamedBy) {
		for (const key of keys) {
			if (!under(key)) continue;
			// what the retired application's components reported since goes; the other writes its own again
			if (reports?.has(key) && statusForComponent(key).get()?.lastChecked !== reports.get(key)) {
				if (reloadableHere(other)) requeue(other);
			} else standing.push(key);
		}
	}
	componentLifecycle.retired(appName, applicationsExtending(appName), standing);
}

/**
 * What a failed load reports, under `describe`'s message: the error thrown, when it can take that message, or one that
 * carries it, since a component can throw a primitive or a frozen error.
 */
function loadFailure(thrown: unknown, describe: (message: string) => string): Error {
	if (thrown instanceof Error) {
		try {
			thrown.message = redactUrlCredentials(describe(thrown.message));
			return thrown;
		} catch {
			// frozen: carried as the cause below
		}
	}
	return new Error(redactUrlCredentials(describe(thrown instanceof Error ? thrown.message : String(thrown))), {
		cause: thrown,
	});
}

function noteBootFailure(application: string | undefined, key: string, error: unknown): void {
	const outcome = application === undefined ? undefined : bootOutcomes?.get(application);
	outcome?.failures.push(flattenLoadFailure(key, error));
}

function noteBootExecuted(application: string | undefined): void {
	const outcome = application === undefined ? undefined : bootOutcomes?.get(application);
	if (outcome) outcome.executed = true;
}

function noteBootSkipped(application: string | undefined): void {
	const outcome = application === undefined ? undefined : bootOutcomes?.get(application);
	if (outcome) outcome.skipped = true;
}

function trackDeferredBootLoad(application: string, load: Promise<unknown>): void {
	const outcome = bootOutcomes?.get(application);
	if (!outcome) return;
	outcome.pending++;
	void load.finally(() => outcome.pending--);
}

function serializeComponentLoad<T>(appName: string, load: () => Promise<T>): Promise<T> {
	const previousLoad = componentLoadTails.get(appName);
	const currentLoad = previousLoad ? previousLoad.then(load) : load();
	const loadTail = currentLoad.then(
		() => undefined,
		() => undefined
	);
	componentLoadTails.set(appName, loadTail);
	void loadTail.then(() => {
		if (componentLoadTails.get(appName) === loadTail) componentLoadTails.delete(appName);
	});
	return currentLoad;
}

export async function readyComponentModules(
	serverModules: Iterable<any>,
	readyComponentPromises: ComponentReadyPromises = new WeakMap()
): Promise<void> {
	const readyPromises: Promise<void>[] = [];
	for (const serverModule of serverModules) {
		if (
			(typeof serverModule !== 'object' && typeof serverModule !== 'function') ||
			serverModule === null ||
			typeof serverModule.ready !== 'function'
		) {
			continue;
		}
		let readyPromise = readyComponentPromises.get(serverModule);
		if (!readyPromise) {
			readyPromise = Promise.resolve().then(() => serverModule.ready());
			readyComponentPromises.set(serverModule, readyPromise);
			void readyPromise.catch(() => readyComponentPromises.delete(serverModule));
		}
		readyPromises.push(readyPromise);
	}
	await Promise.all(readyPromises);
}

/**
 * Load all the applications registered in Harper, those in the components directory as well as any directly
 * specified to run
 * @param loadedPluginModules
 * @param loadedResources
 */
/**
 * The application mount an operator declared for `appName` in the root config.
 *
 * Applications in the components root are loaded by directory scan, not from a root-config
 * entry, so this is what makes a root-config entry authoritative for where an app is served:
 *
 * ```yaml
 * my-app:
 *   host: api.example.com
 *   urlPath: /v1
 * ```
 *
 * Works whether or not the entry also carries `package` — a payload-deployed app is mounted the
 * same way as an installed one. A built-in plugin's config block is never an application mount;
 * those keys (`http`, `mqtt`, …) configure the plugin itself.
 */
function rootConfigMount(appName: string): ScopeMount | undefined {
	if (Object.hasOwn(TRUSTED_RESOURCE_PLUGINS, appName)) return undefined;
	return toScopeMount(getConfigObj()?.[appName]);
}

/**
 * The databases an operator declared that `appName` should get a private fork of, from the root
 * config — the same place `host`/`urlPath` are declared, and for the same reason. Which databases an
 * application forks is a deployment decision, not something the application checks in: the operator
 * deploying it onto a cluster is who knows whether it should run against its own copy.
 *
 * ```yaml
 * my-app:
 *   host: api.example.com
 *   branchedDatabases: [data]
 * ```
 */
function rootConfigBranchedDatabases(appName: string): string[] | true | undefined {
	if (Object.hasOwn(TRUSTED_RESOURCE_PLUGINS, appName)) return undefined;
	return (getConfigObj()?.[appName] as any)?.branchedDatabases;
}

const applicationsPlaced = new Set<string>();
/** Every application this thread has loaded or set out to load, which main reads as what it may hold until it exits. */
export function applicationsPlacedOnThisThread(): string[] {
	return [...applicationsPlaced];
}

/**
 * Whether this thread is the one that loads `appName` (harper#642, tier 2). An isolated application
 * is loaded by its dedicated worker and by nothing else; every other thread loads only the
 * applications that are not isolated. Decided before any of the application's modules are imported.
 * With no worker threads at all there is nowhere for an isolated application to run, so it fails
 * closed here rather than silently sharing the only thread.
 */
function placedOnThisThread(appName: string): boolean {
	if (Object.hasOwn(TRUSTED_RESOURCE_PLUGINS, appName)) return true;
	const placed = placementOf(appName);
	if (placed) applicationsPlaced.add(appName);
	return placed;
}

function placementOf(appName: string): boolean {
	try {
		assertIsolationConfig(appName, (getConfigObj()?.[appName] as any)?.isolated);
	} catch (error) {
		recordLoadFailure(appName, appName, error, `Component '${appName}' failed to load`);
		noteBootFailure(appName, appName, error);
		return false;
	}
	if (isIsolatedApplication(appName) && isMainThread && getWorkerIndex() === 0) {
		const error = new Error(
			`Application '${appName}' is isolated, which needs a worker thread of its own, but threads.count is 0`
		);
		recordLoadFailure(appName, appName, error, `Component '${appName}' failed to load`);
		noteBootFailure(appName, appName, error);
		return false;
	}
	if (shouldLoadApplicationHere(appName)) return true;
	// placed on another thread now: a failure this thread recorded while it loaded here no longer describes it, and a
	// healthy load here would be served stale if it moves back
	if (isRootConfigPackage(appName)) return false;
	clearLoaderReports(appName);
	settleCovered(appName);
	if (!pluginsRunOnThisThread) forgetLoadedPaths(appName);
	return false;
}

/**
 * Resolves the mount for `appName`, or reports the failure and returns `undefined` if the
 * configured `host`/`urlPath` is invalid. The caller must skip loading the application in that
 * case rather than loading it anyway: an invalid mount is a request to CONSTRAIN where the app is
 * served, so loading it unconstrained would silently drop the isolation the operator configured
 * (review finding) — worse than not loading it at all. Isolated per-app so one bad mount doesn't
 * take down every other application's load.
 */
function tryRootConfigMount(appName: string): { ok: true; mount: ScopeMount | undefined } | { ok: false } {
	try {
		return { ok: true, mount: rootConfigMount(appName) };
	} catch (error) {
		(error as Error).message = `Not loading '${appName}': invalid routing configured: ${(error as Error).message}`;
		(getWorkerIndex() === 0 ? console : harperLogger).error(errorForLog(error as Error));
		recordLoadFailure(
			appName,
			appName,
			error as Error,
			`Component '${appName}' failed to load due to invalid routing configuration`
		);
		noteBootFailure(appName, appName, error);
		return { ok: false };
	}
}

export async function loadComponentDirectories(
	loadedPluginModules?: Map<any, any>,
	loadedResources?: Resources,
	readyComponentPromises: ComponentReadyPromises = new WeakMap(),
	// Settled by boot BEFORE installApplications(), because that installs from the root config and would
	// otherwise reinstall the previous release over an already-live candidate. `undefined` on a worker,
	// which never runs that pass — distinct from an empty map, which would claim nothing is unreconciled.
	interruptedActivationFailures?: Map<string, Error>,
	failClosed?: Map<string, Error>
) {
	if (loadedResources) resources = loadedResources;
	if (loadedPluginModules) loadedComponents = loadedPluginModules;
	if (resources?.isWorker) pluginsRunOnThisThread = true;
	const cycleResources = resources;
	const failedRecoveries = new Map<string, Error>(interruptedActivationFailures ?? []);
	if (!interruptedActivationFailures) {
		// No verdict from boot means this is a worker, which never runs the recovery pass. It reads the same
		// evidence instead: a component whose activation could not be settled must not load here either,
		// since workers are what actually serve it.
		//
		// Settlement itself runs here too, not just the read-only check. A worker can be auto-restarted at any
		// time — including mid-activation — and the legacy pass below then has an unsettled journal in front
		// of it, which it refuses to restore against: the component stalls instead of loading. Main-thread
		// startup sequencing does not protect a worker that restarts later. Safe to run on any thread: each deployment is settled under
		// the component preparation lock, which is cross-thread and cross-process, and the pass is idempotent.
		try {
			for (const [component, error] of await recoverInterruptedActivations(getComponentsRoot())) {
				if (!failedRecoveries.has(component)) failedRecoveries.set(component, error);
			}
		} catch (error) {
			harperLogger.warn(
				'Could not settle interrupted component activations on this thread:',
				errorForLog(error instanceof Error ? error : new Error(String(error)))
			);
		}
		// Plus anything a previous pass recorded as unsettleable, which settlement above leaves in place.
		try {
			for (const [component, error] of await unsettleableComponentsFromDisk(getComponentsRoot())) {
				if (!failedRecoveries.has(component)) failedRecoveries.set(component, error);
			}
		} catch (error) {
			harperLogger.warn(
				'Could not check for unsettled component activations:',
				errorForLog(error instanceof Error ? error : new Error(String(error)))
			);
		}
	}
	try {
		for (const [component, error] of await recoverInterruptedComponentExtractions(getComponentsRoot())) {
			if (!failedRecoveries.has(component)) failedRecoveries.set(component, error);
		}
	} catch (error) {
		const recoveryError = error instanceof Error ? error : new Error(String(error));
		harperLogger.warn(
			'Loading existing filesystem components without deploy recovery because staging could not be inspected:',
			errorForLog(recoveryError)
		);
	}
	// Materialize hdb_secret global-tier rows into process.env and snapshot the scoped tier before
	// any application loads (root components — including the Pro custody registration — have
	// already loaded by this point). Re-runs on each reload cycle, which is how changed/late-custody
	// secrets heal. Never throws.
	await materializeGlobalSecrets();
	const cfsLoaded: Promise<any>[] = [];
	const deferredRecoveries = new Map(
		[...failedRecoveries].filter(([, error]) => error instanceof ComponentPreparationLockTimeoutError)
	);
	const unreportedFailedRecoveries = new Map(
		[...failedRecoveries].filter(([, error]) => !(error instanceof ComponentPreparationLockTimeoutError))
	);
	const hdbAppFolder = process.env.RUN_HDB_APP;
	const applicationEntries = existsSync(getComponentsRoot())
		? readdirSync(getComponentsRoot(), { withFileTypes: true }).filter(
				// Skip hidden entries: component names are never dot-prefixed, and this keeps
				// Harper's own staging dirs (e.g. deploy aside copies) from loading as components.
				(entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.')
			)
		: [];
	const previousApplications = applicationsInLastScan;
	applicationsInLastScan = new Set([
		...applicationEntries.map((entry) => entry.name),
		...failedRecoveries.keys(),
		...(hdbAppFolder ? [basename(hdbAppFolder)] : []),
	]);
	for (const appName of previousApplications) {
		if (applicationsInLastScan.has(appName)) continue;
		// after any load of it still in flight, which would otherwise report on it once it is gone; it may be back by then
		void serializeComponentLoad(appName, async () => {
			if (!applicationsInLastScan.has(appName)) retireApplication(appName);
		});
	}
	// RUN_HDB_APP's load is serialized under its folder path rather than its name
	const loadInFlight = (appName: string) =>
		componentLoadTails.has(appName) ||
		(hdbAppFolder !== undefined && basename(hdbAppFolder) === appName && componentLoadTails.has(hdbAppFolder));
	// Before any load, so an application a retirement above queued loads in this same scan wherever the directory lists
	// it; one with a load still in flight retries in its own turn, once that load is done with what it would clear.
	for (const appName of [...applicationsToReload]) {
		if (applicationsInLastScan.has(appName) && !loadInFlight(appName)) retryIfFailed(appName);
	}
	const loadApplication = (appName: string): Promise<void> | undefined => {
		if (!placedOnThisThread(appName)) return;
		const appFolder = join(getComponentsRoot(), appName);
		const mountResult = tryRootConfigMount(appName);
		if (!mountResult.ok) return;
		return serializeComponentLoad(appName, async () => {
			try {
				retryIfFailed(appName);
				await loadComponent(appFolder, cycleResources, HDB_ROOT_DIR_NAME, {
					isRoot: false,
					autoReload: false,
					appName,
					mount: mountResult.mount,
					branchedDatabases: rootConfigBranchedDatabases(appName),
				});
			} finally {
				settleCovered(appName);
			}
		}).catch((error) => {
			const loadError = error instanceof Error ? error : new Error(String(error));
			noteBootFailure(appName, appName, loadError);
			recordLoadFailure(appName, appName, loadError, `Component '${appName}' failed to load`);
		});
	};
	// An application released from under another after its own turn in the scan, gated as the scan gates it. The listing
	// predates the awaited loads, so the directory is checked again, and an overlapping scan keeps the entries this one's
	// gates leave out.
	const directoryApplications = new Set(applicationEntries.map((entry) => entry.name));
	const loadReleased = async () => {
		const released = [...coveredToReload].filter(
			(appName) =>
				directoryApplications.has(appName) &&
				!failClosed?.has(appName) &&
				!failedRecoveries.has(appName) &&
				existsSync(join(getComponentsRoot(), appName))
		);
		for (const appName of released) coveredToReload.delete(appName);
		await Promise.all(released.map((appName) => loadApplication(appName)));
	};
	const deferComponentLoad = (appName: string) => {
		// It may load once its preparation settles, after this thread has reported what it loaded, and under whatever
		// config is live then: so it is recorded now, unchecked, since an extra entry only widens a restart.
		if (shouldLoadApplicationHere(appName)) applicationsPlaced.add(appName);
		const appFolder = join(getComponentsRoot(), appName);
		const appWasVisible = existsSync(appFolder);
		let waiting: Date | undefined;
		if (appWasVisible && !statusForComponent(appName).get()) {
			loaderLoading(appName, appName, `Component '${appName}' is waiting for in-progress preparation to finish`);
			waiting = statusForComponent(appName).get()!.lastChecked;
		}
		const stillWaiting = () => waiting !== undefined && statusForComponent(appName).get()?.lastChecked === waiting;
		const deferredLoad = serializeComponentLoad(appName, () =>
			recoverInterruptedComponentExtraction(getComponentsRoot(), appName)
				.then(async () => {
					if (!existsSync(appFolder)) {
						retireApplication(appName);
						return;
					}
					if (!placedOnThisThread(appName)) {
						if (stillWaiting()) componentLifecycle.cleared(appName);
						return;
					}
					const mountResult = tryRootConfigMount(appName);
					if (!mountResult.ok) return;
					retryIfFailed(appName);
					const loadedModules = new Set<any>();
					await loadComponent(appFolder, cycleResources, HDB_ROOT_DIR_NAME, {
						isRoot: false,
						autoReload: false,
						appName,
						mount: mountResult.mount,
						branchedDatabases: rootConfigBranchedDatabases(appName),
						collectLoadedModules: loadedModules,
					});
					if (stillWaiting()) loaderLoaded(appName, appName, `Application '${appName}' loaded`);
					await readyComponentModules(loadedModules, readyComponentPromises);
				})
				.catch((error) => {
					const recoveryError = error instanceof Error ? error : new Error(String(error));
					noteBootFailure(appName, appName, recoveryError);
					if (appWasVisible || existsSync(appFolder)) {
						recordLoadFailure(
							appName,
							appName,
							recoveryError,
							`Component '${appName}' failed to load after waiting for in-progress preparation`
						);
					}
				})
				.finally(() => settleCovered(appName))
		);
		trackDeferredBootLoad(appName, deferredLoad);
	};
	for (const appEntry of applicationEntries) {
		const appName = appEntry.name;
		const refusal = failClosed?.get(appName);
		if (refusal) {
			noteBootFailure(appName, appName, refusal);
			recordLoadFailure(appName, appName, refusal, refusal.message);
			continue;
		}
		const recoveryError = failedRecoveries.get(appName);
		if (recoveryError) {
			if (recoveryError instanceof ComponentPreparationLockTimeoutError) {
				deferredRecoveries.delete(appName);
				deferComponentLoad(appName);
				continue;
			}
			unreportedFailedRecoveries.delete(appName);
			noteBootFailure(appName, appName, recoveryError);
			recordLoadFailure(
				appName,
				appName,
				recoveryError,
				`Component '${appName}' failed to load because its interrupted deployment could not be recovered`
			);
			continue;
		}
		const load = loadApplication(appName);
		if (load) cfsLoaded.push(load);
	}
	for (const [appName, recoveryError] of unreportedFailedRecoveries) {
		noteBootFailure(appName, appName, recoveryError);
		recordLoadFailure(
			appName,
			appName,
			recoveryError,
			`Component '${appName}' failed to load because its interrupted deployment could not be recovered`
		);
	}
	for (const appName of deferredRecoveries.keys()) deferComponentLoad(appName);
	if (hdbAppFolder) {
		if (getWorkerIndex() === 0) harperLogger.info?.('Loading application from ' + hdbAppFolder);
		const mountResult = tryRootConfigMount(basename(hdbAppFolder));
		if (mountResult.ok && placedOnThisThread(basename(hdbAppFolder))) {
			cfsLoaded.push(
				serializeComponentLoad(hdbAppFolder, async () => {
					try {
						retryIfFailed(basename(hdbAppFolder));
						await loadComponent(hdbAppFolder, cycleResources, hdbAppFolder, {
							isRoot: false,
							autoReload: Boolean(process.env.DEV_MODE),
							// The directory arg above stays the absolute path -- that's a real filesystem
							// location -- but `appName` here is the branch identity, and a branch path segment
							// cannot contain `/`; use the same basename the config lookup on the next line uses.
							appName: basename(hdbAppFolder),
							mount: mountResult.mount,
							branchedDatabases: rootConfigBranchedDatabases(basename(hdbAppFolder)),
						});
					} finally {
						settleCovered(basename(hdbAppFolder));
					}
				})
			);
		}
	}
	try {
		await Promise.all(cfsLoaded);
	} finally {
		for (const appName of new Set([...coveredByRetry.keys(), ...ownedThroughRetry.keys()]))
			if (!loadInFlight(appName)) settleCovered(appName);
	}
	await loadReleased();
	watchesSetup = true;
}

export const TRUSTED_RESOURCE_PLUGINS: any = {
	REST, // for backwards compatibility with older configs
	rest: REST,
	graphql: graphqlQueryHandler,
	graphqlSchema: graphqlHandler,
	roles,
	jsResource: jsHandler,
	fastifyRoutes: getRuntimeModuleURL('server/fastifyRoutes'),
	login,
	// String entry: the loader imports the gateway only when configured, without resolving
	// core-owned files through an embedding product's package imports.
	//
	// The component is only *processed* when a `modelsGateway` key exists in the config, since
	// the root loop skips absent keys (`if (!componentConfig) continue`). `defaultConfig.yaml`
	// ships no such key, so an instance that never opts in pays nothing for this entry.
	modelsGateway: getRuntimeModuleURL('resources/models/v1/index'),
	static: staticFiles,
	customFunctions: {},
	http: httpComponent,
	authentication: auth,
	mqtt,
	loadEnv,
	logging: harperLogger,
	dataLoader,
	mcp: mcpComponent,
	scheduler,
	/*
	static: ...
	login: ...
	 */
};
const operationsApiModuleURL = getRuntimeModuleURL('server/operationsServer');
const agentModuleURL = getRuntimeModuleURL('agent/agent');
if (isMainThread) {
	TRUSTED_RESOURCE_PLUGINS.operationsApi = operationsApiModuleURL;
	TRUSTED_RESOURCE_PLUGINS.agent = agentModuleURL;
}
onStartup(async () => {
	if (isMainThread) {
		const operationsApi = await import('../server/operationsServer.ts');
		if (TRUSTED_RESOURCE_PLUGINS.operationsApi === operationsApiModuleURL)
			TRUSTED_RESOURCE_PLUGINS.operationsApi = operationsApi;
		const agent = await import('../agent/agent.ts');
		if (TRUSTED_RESOURCE_PLUGINS.agent === agentModuleURL) TRUSTED_RESOURCE_PLUGINS.agent = agent;
	} else {
		// The HTTP operations API itself only binds in the main thread, but worker threads still
		// dispatch operations — most notably, the replication WebSocket handler in workers receives
		// inter-node operations like `add_node_back` and calls `server.operation(...)`. That requires
		// `server.operation` / `server.registerOperation` to be wired up here too, and the operation
		// function map to be initialized, BEFORE component plugins (replication, etc.) load and call
		// `server.registerOperation?.({...})` at their module top level. Loading serverUtilities
		// directly (rather than the full operationsServer) avoids binding the fastify HTTP layer in
		// workers while still installing the dispatch machinery.
		await import('../server/serverHelpers/serverUtilities.ts');
	}
});

for (const { name, packageIdentifier } of getEnvBuiltInComponents()) {
	TRUSTED_RESOURCE_PLUGINS[name] = packageIdentifier;
}

export const loadedPaths = new Map();

// Tracks which components have already had `startOnMainThread` invoked, so it runs at most once
// per component for the life of the process (the documented one-time main-thread init contract).
// Keyed by stable component identity (name + resolved directory) rather than the module instance
// (`loadedComponents`) or the per-pass `loadedPaths` map — a reload re-imports the module (new
// instance) and `loadedPaths` is cleared on the reload path, so neither dedupes across reloads.
// The stored value is the post-`startOnMainThread` module so a reload reuses the same wiring
// (handleFile/handleDirectory, loadedComponents) without re-running main-thread init. See #460:
// re-invoking `startOnMainThread` on every reload accumulated watchers/routes and re-ran
// destructive one-time scans (e.g. the replicator's hdb_nodes subscription scan).
export const mainThreadInitialized = new Map<string, any>();
const mainThreadInitializing = new Map<string, Promise<any>>();

function mainThreadKeyFor(componentName: string, resolvedFolder: string, isRoot: boolean): string {
	return `${isRoot ? '' : basename(resolvedFolder)}/${componentName}@${resolvedFolder}`;
}

/**
 * Run the component's `startOnMainThread` unless it already ran (see `mainThreadInitialized`), and return the
 * module to use from then on. Concurrent callers share one start; a failed start is not recorded, so the next
 * load retries it.
 */
function startOnMainThreadOnce(mainThreadKey: string, extensionModule: any, options: any): Promise<any> {
	if (mainThreadInitialized.has(mainThreadKey)) return Promise.resolve(mainThreadInitialized.get(mainThreadKey));
	let starting = mainThreadInitializing.get(mainThreadKey);
	if (!starting) {
		starting = (async () => (await extensionModule.startOnMainThread(options)) || extensionModule)();
		mainThreadInitializing.set(mainThreadKey, starting);
		starting.then(
			(initialized) => {
				mainThreadInitialized.set(mainThreadKey, initialized);
				mainThreadInitializing.delete(mainThreadKey);
			},
			() => mainThreadInitializing.delete(mainThreadKey)
		);
	}
	return starting;
}

async function importTrustedPlugin(componentName: string): Promise<any> {
	const plugin = TRUSTED_RESOURCE_PLUGINS[componentName];
	return typeof plugin === 'string'
		? await import(plugin.startsWith('@/') ? pathToFileURL(join(PACKAGE_ROOT, plugin.slice(1))).toString() : plugin)
		: plugin;
}

const SECRET_CUSTODY_COMPONENT = 'secretCustody';

/**
 * Start the secret-custody built-in ahead of the root load, so boot-time application installs can decrypt
 * sealed SSH deploy keys and resolve stored registry credentials. The root load then reuses the started
 * module. Any failure is logged and left to the root load to retry and report.
 */
export async function startSecretCustodyOnMainThread(): Promise<void> {
	try {
		const componentConfig = getConfigObj()[SECRET_CUSTODY_COMPONENT];
		if (!componentConfig || !Object.hasOwn(TRUSTED_RESOURCE_PLUGINS, SECRET_CUSTODY_COMPONENT)) return;
		const rootFolder = realpathSync(dirname(getConfigFilePath()));
		const mainThreadKey = mainThreadKeyFor(SECRET_CUSTODY_COMPONENT, rootFolder, true);
		if (mainThreadInitialized.has(mainThreadKey)) return;
		const extensionModule = await importTrustedPlugin(SECRET_CUSTODY_COMPONENT);
		if (typeof extensionModule.startOnMainThread !== 'function') return;
		// Precedes the root load, which builds this generation's `resources`, ports and table factory.
		await startOnMainThreadOnce(mainThreadKey, extensionModule, { server, ...componentConfig });
	} catch (error) {
		harperLogger.error(
			'Secret custody could not start before installing applications; boot-time installs proceed without it:',
			errorForLog(error)
		);
	}
}

let compName: string;
export const getComponentName = () => compName;

/**
 * Symlink a component's `node_modules/harper` (and `harperdb`) to this running Harper install,
 * rather than letting it resolve a separately-installed npm copy.
 *
 * This is what makes `import { tables } from 'harper'` (or `import 'harperdb'`) inside component
 * code — including bundler-loaded code such as a Vite SSR entry — resolve to the SAME module
 * instance Harper is running. That instance carries the live, process-wide exports
 * (`tables`/`databases`/`Resource`/…) populated via `_assignPackageExport` (see ../globals.js and
 * ../index.ts), so the import yields live data, not an empty separate copy. The link is verified on
 * every non-root component load and repaired if missing or pointing elsewhere.
 */
function symlinkHarperModule(componentDirectory: string) {
	return new Promise<void>((resolve) => {
		const store = Status.primaryStore;
		let timeout: NodeJS.Timeout;
		const onUnlocked = () => {
			clearTimeout(timeout);
			resolve();
		};
		const lockAcquired = store.tryLock(componentDirectory, onUnlocked);

		if (!lockAcquired) {
			// The lock holder performs the fixup; wait for its unlock. The timer bounds the wait if
			// the holder dies without unlocking, and must stay ref'd: the unlock wake arrives via an
			// unref'd threadsafe function (see the invariant comment in threadServer.startServers).
			// Timing out resolves rather than rejects: the fixup is idempotent maintenance, never
			// worth failing the component load over.
			timeout = setTimeout(() => {
				harperLogger.warn(
					`Timed out waiting for another thread to verify the harper module link in ${componentDirectory}; continuing with the link in its current state`
				);
				resolve();
			}, 10_000);
		} else {
			try {
				// validate node_modules directory exists
				const nodeModulesDir = join(componentDirectory, 'node_modules');
				if (!existsSync(nodeModulesDir)) {
					// create it if not
					mkdirSync(nodeModulesDir);
				}

				// validate harper module
				const harperModule = join(nodeModulesDir, 'harper');
				let harperModuleLinked = false;
				try {
					lstatSync(harperModule); // throws ENOENT if absent; succeeds even for dangling symlinks
					harperModuleLinked = realpathSync(harperModule) === realpathSync(PACKAGE_ROOT);
				} catch {}
				if (!harperModuleLinked) {
					rmSync(harperModule, { recursive: true, force: true });
					symlinkSync(PACKAGE_ROOT, harperModule, 'dir');
				}
				// if there is a harperdb module, fix that too
				const harperdbModule = join(nodeModulesDir, 'harperdb');
				let harperdbModulePresent = false;
				let harperdbModuleLinked = false;
				try {
					lstatSync(harperdbModule);
					harperdbModulePresent = true;
					harperdbModuleLinked = realpathSync(harperdbModule) === realpathSync(PACKAGE_ROOT);
				} catch {}
				if (harperdbModulePresent && !harperdbModuleLinked) {
					rmSync(harperdbModule, { recursive: true, force: true });
					symlinkSync(PACKAGE_ROOT, harperdbModule, 'dir');
				}

				resolve();
			} finally {
				// finally release the lock
				store.unlock(componentDirectory);
			}
		}
	});
}

// Direct access keeps lock timing deterministic without exposing a broader component-load seam.
export const _symlinkHarperModuleForTests = symlinkHarperModule;

/** The running `handleApplication` of each scope whose load started, without the watchdog that can reject while it still runs. */
const startedLoads = new WeakMap<Scope, Promise<unknown>>();
/** Closed before its `handleApplication` started; the load is skipped. */
const scopesSkippedForShutdown = new WeakSet<Scope>();

/**
 * This function handles the `handleApplication` call for a plugin in a sequential manner.
 * It ensures the execution of `handleApplication` happens on one thread at a time for a given scope.
 * If the lock cannot be acquired, it waits for the lock to be released and retries.
 * If the lock is not acquired within the specified timeout, it rejects with a timeout error.
 *
 * @param scope
 * @param plugin
 * @returns
 */
function sequentiallyHandleApplication(scope: Scope, plugin: PluginModule) {
	return scope.ready.then(async () => {
		await scope.waitForDeployCompletion();
		// Timeout priority is user config, plugin default, finally 30 seconds
		const timeout = scope.options.get(['timeout']) || plugin.defaultTimeout || 30_000; // default 30 second timeout
		if (typeof timeout !== 'number') {
			throw new Error(`Invalid timeout value for ${scope.pluginName}. Expected a number, received: ${typeof timeout}`);
		}
		let whenResolved, timer;
		let lockTimedOut = false;
		const callback = () => {
			clearTimeout(timer);
			if (lockTimedOut) return;
			whenResolved(sequentiallyHandleApplication(scope, plugin));
		};
		const store = Status.primaryStore;
		// Keyed per (application, plugin), not the plugin name alone: applications load concurrently,
		// and a plugin-wide lock lets one application's hung handleApplication starve every other
		// application's load of that plugin into the timeout below (#3184). NUL separator: appName
		// can contain dots and slashes, so a printable separator could alias two distinct pairs.
		const lockId = `${scope.appName}\0${scope.pluginName}`;
		const lockAcquired = store.tryLock(lockId, callback);

		if (!lockAcquired) {
			return new Promise((resolve, reject) => {
				whenResolved = resolve;
				timer = setTimeout(() => {
					lockTimedOut = true;
					reject(new Error(`Timeout waiting for lock on ${scope.pluginName} on behalf of ${scope.appName}`));
				}, timeout + 5_000); // extra time for lock acquisition
			});
		}
		try {
			if (scopesSkippedForShutdown.has(scope) || scope.closed) {
				scopesSkippedForShutdown.add(scope);
				return;
			}
			// note that handleApplication can throw sync or async errors, need to run finally block for both
			const handling = new Promise((resolve) => resolve(plugin.handleApplication(scope))).then(async () => {
				// Wait for any initial entry handler loads to complete
				// This ensures all async operations (like secureImport) finish before the component is marked as loaded
				await scope.waitForInitialLoads();
			});
			startedLoads.set(scope, handling);
			await withDeployAwareTimeout(handling, scope, timeout);
		} catch (error) {
			scope.disposeBearerValidators();
			throw error;
		} finally {
			Status.primaryStore.unlock(lockId);
		}
	});
}

function withDeployAwareTimeout<T>(operation: Promise<T>, scope: Scope, timeout: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const absoluteTimeout = timeout + 6 * 60 * 60 * 1000;
		let remaining = timeout;
		let activeSince = 0;
		let timer: NodeJS.Timeout | undefined;
		let absoluteTimer: NodeJS.Timeout;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			clearTimeout(absoluteTimer);
			deployLifecycle.off('deploy:start', handleDeployStart);
			deployLifecycle.off('deploy:end', handleDeployEnd);
		};
		const rejectTimeout = (limit = timeout) => {
			cleanup();
			reject(
				new Error(`handleApplication timed out after ${limit}ms for ${scope.pluginName} on behalf of ${scope.appName}`)
			);
		};
		absoluteTimer = setTimeout(() => rejectTimeout(absoluteTimeout), absoluteTimeout);
		absoluteTimer.unref?.();
		const arm = () => {
			if (timer || deployLifecycle.loadsAwaitDeploy(scope.appName)) return;
			if (remaining <= 0) return rejectTimeout();
			activeSince = Date.now();
			timer = setTimeout(rejectTimeout, remaining);
		};
		function handleDeployStart(componentName: string) {
			if (componentName !== scope.appName || !timer) return;
			remaining -= Date.now() - activeSince;
			clearTimeout(timer);
			timer = undefined;
		}
		function handleDeployEnd(componentName: string) {
			if (componentName === scope.appName) arm();
		}

		deployLifecycle.on('deploy:start', handleDeployStart);
		deployLifecycle.on('deploy:end', handleDeployEnd);
		operation.then(
			(value) => {
				cleanup();
				resolve(value);
			},
			(error) => {
				cleanup();
				reject(error);
			}
		);
		arm();
	});
}

export interface LoadComponentOptions {
	isRoot?: boolean;
	applicationScope?: ApplicationScope;
	autoReload?: boolean;
	providedLoadedComponents?: Map<any, any>;
	appName?: string;
	/** Registry key this load's own outcome is reported under; a nested component's is scoped under its parent's. */
	statusName?: string;
	/** Passed only on an application's own load; nested components inherit its scope's branches. */
	branchedDatabases?: string[] | true;
	collectLoadedModules?: Set<any>;
	// Routing the operator declared for this application in the root config (`host`/`urlPath` on
	// the application's entry). Applied to every plugin scope this load creates, and inherited by
	// components the application itself declares, so the whole subtree moves together.
	mount?: ScopeMount;
	/** Root load only: applications whose live release must not load, by name. */
	failClosed?: Map<string, Error>;
}

/**
 * Load a component from the specified directory
 * @param componentPath
 * @param resources
 * @param origin
 * @param portsAllowed
 * @param providedLoadedComponents
 */
export async function loadComponent(
	componentDirectory: string,
	resources: Resources,
	origin: string,
	options: LoadComponentOptions = {}
) {
	const resolvedFolder = realpathSync(componentDirectory);
	if (!options.isRoot && options.appName) {
		let applicationPaths = pathsLoadedByApplication.get(options.appName);
		if (!applicationPaths) pathsLoadedByApplication.set(options.appName, (applicationPaths = new Set()));
		applicationPaths.add(resolvedFolder);
	}
	if (loadedPaths.has(resolvedFolder)) return loadedPaths.get(resolvedFolder);
	loadedPaths.set(resolvedFolder, true);

	const {
		providedLoadedComponents,
		applicationScope = new ApplicationScope(basename(componentDirectory), resources, server, options.isRoot),
		isRoot,
		autoReload,
		appName,
		mount,
		collectLoadedModules,
	} = options;
	const loadingApplication = isRoot ? undefined : (appName ?? basename(componentDirectory));
	applicationScope.runtimeRoot ??= resolvedFolder;
	applicationScope.allowedPath ??= realpathSync(componentDirectory);
	if (providedLoadedComponents) loadedComponents = providedLoadedComponents;
	if (resources?.isWorker) pluginsRunOnThisThread = true;
	const statusName = options.statusName ?? basename(componentDirectory);
	const ownsApplicationStatus = !isRoot && !options.applicationScope;
	if (ownsApplicationStatus) loaderLoading(loadingApplication, statusName, `Application '${statusName}' is loading`);
	try {
		let config;
		let configPath = join(componentDirectory, 'harper-config.yaml'); // look for the specific harperdb-config.yaml first
		if (!existsSync(configPath) && join(componentDirectory, 'harperdb-config.yaml')) {
			configPath = join(componentDirectory, 'harperdb-config.yaml');
		}
		if (existsSync(configPath)) {
			config = isRoot ? getConfigObj() : parseDocument(readFileSync(configPath, 'utf8')).toJSON();
			// if not found, look for the generic config.yaml, the config filename we have historically used, but only if not the root
		} else if (!isRoot && existsSync((configPath = join(componentDirectory, 'config.yaml')))) {
			config = parseDocument(readFileSync(configPath, 'utf8')).toJSON();
		} else {
			config = DEFAULT_CONFIG;
		}
		if (isRoot) config ??= DEFAULT_CONFIG;
		applicationScope.config ??= config;

		// Before any of the application's modules are imported: a branch has to exist by the time its
		// code first reaches `databases`, and a declared branch that cannot be created must fail this
		// application's load rather than let it run against the base it asked not to share.
		// Declaring it in the application's own config.yaml is refused rather than ignored: it is a
		// deployment decision and lives in the root config, and an application that believed it had a
		// private fork while silently sharing the base is the one outcome this feature exists to stop.
		if (!isRoot && config?.branchedDatabases !== undefined) {
			const misplaced =
				`Application '${options.appName ?? basename(componentDirectory)}' declares branchedDatabases in its own ` +
				`config; it belongs in the root config entry for the application, alongside host and urlPath`;
			// Logged as well as thrown: a component load that rejects this way surfaces downstream only as
			// the application's routes and operations being absent, which says nothing about the cause.
			harperLogger.error?.(misplaced);
			throw new Error(misplaced);
		}
		if (!isRoot && options.branchedDatabases !== undefined) {
			// The loader's own application identity, not the directory's basename: a branch path is
			// keyed by this, and two components can share a basename (a nested one and a top-level one)
			// while being different applications that must not share a fork each believes is private.
			const branchAppName = options.appName ?? basename(componentDirectory);
			assertBranchedDatabases(branchAppName, options.branchedDatabases);
			applicationScope.branches = await prepareBranches(
				branchAppName,
				options.branchedDatabases,
				applicationScope.mode
			);
			bindIsolatedApplicationGlobals(applicationScope);
		}

		// Empty non-root configurations declare no plugins to load.
		if (!config) {
			if (ownsApplicationStatus) markApplicationLoaded(loadingApplication, statusName);
			return undefined;
		}

		// #629 (Phase 2 of #510): populate the model-backend registry from the root
		// config's `models:` block before any user `handleApplication(scope)` runs,
		// so `scope.models.embed(...)` works from app-init code as well as Resource
		// methods. Per-entry errors are logged and skipped by `bootstrapModels`.
		// Awaited so module-backed entries (#1471) finish importing before the
		// per-component iteration below; built-in entries register synchronously.
		if (isRoot) {
			await bootstrapModels(config);
			startModelsConfigHotReload();
			declareDecisionTablesAtBoot();
			declareCalibrationsTableAtBoot();
			watchForPreviews();
		}

		// The `env:` block declares the component's environment expectations (string literal →
		// process.env; object → declaration satisfied from the hdb_secret store / process.env).
		// Processed before any of the component's plugins load, so literals and the load-gate apply
		// to everything below. A failed gate contains to this component — nothing of this
		// component's is registered (its URL space is simply absent) and the instance keeps running.
		if (config.env !== undefined) {
			if (isRoot) {
				harperLogger.warn(
					`The 'env' config block is not supported in the root config; declare env expectations in each component's config`
				);
			} else {
				// secrets are granted by component name, unscoped
				const componentName = basename(componentDirectory);
				try {
					// Refresh the store snapshot so out-of-cycle loads (e.g. deploy validation in a
					// long-lived worker, after a set_secret/grant_secret since boot) gate against
					// current data. Cheap (one small system-table scan per env-declaring component).
					await materializeGlobalSecrets();
					processComponentEnv(componentName, config.env);
				} catch (thrown) {
					const error = loadFailure(
						thrown,
						(message) => `Could not load component '${componentName}' due to: ${message}`
					);
					(getWorkerIndex() === 0 ? console : harperLogger).error(error);
					recordLoadFailure(loadingApplication, statusName, error, `Could not load component '${componentName}'`);
					noteBootFailure(loadingApplication, statusName, error);
					return undefined;
				}
			}
		}

		if (!isRoot) {
			try {
				await symlinkHarperModule(componentDirectory);
			} catch (error) {
				harperLogger.error('Error symlinking harperdb module', error);
				if (error.code == 'EPERM' && process.platform === 'win32') {
					harperLogger.error(
						'You may need to enable developer mode in "Settings" / "System" (or "Update & Security") / "For developers", in order to enable symlinks so components can use `import from "harperdb"`'
					);
				}
			}
		}

		const parentCompName: string = compName;
		const componentFunctionality = {};
		// iterate through the app handlers so they can each do their own loading process
		for (const componentName in config) {
			if (componentName === 'env') continue; // handled above — not a plugin
			// a setting, in every shape: a map under it is a malformed value, never an application to load
			if (isRoot && componentName === ROLLBACK_VERSION_CONFIG_KEY) continue;
			// For root components, use just the component name
			// For application components, use applicationName.componentName format (directoryName.componentName)
			const componentStatusName = isRoot ? componentName : `${statusName}.${componentName}`;

			compName = componentName;
			const componentConfig = config[componentName];
			if (!componentConfig) continue;

			// Initialize loading status for all components (applications and extensions)
			// A root-config application (`package:`) is placed like a directory one: an isolated application
			// loads only in its dedicated worker, and that worker loads no other application.
			if (isRoot && componentConfig.package && !placedOnThisThread(componentName)) continue;
			const entryApplication = isRoot ? (componentConfig.package ? componentName : undefined) : loadingApplication;
			const refused = isRoot && componentConfig.package ? options.failClosed?.get(componentName) : undefined;
			if (refused) {
				harperLogger.error(refused.message);
				recordLoadFailure(componentName, componentName, refused, refused.message);
				noteBootFailure(componentName, componentName, refused);
				continue;
			}
			loaderLoading(entryApplication, componentStatusName);

			const subApplicationScope = isRoot
				? new ApplicationScope(componentName, resources, server, TRUSTED_RESOURCE_PLUGINS.hasOwnProperty(componentName))
				: applicationScope;

			let extensionModule: any;
			const pkg = componentConfig.package;
			const loadComponentOption = componentConfig.loadComponent ?? 'always';
			try {
				if (pkg) {
					if (loadComponentOption === 'dev-only' && !process.env.DEV_MODE) {
						loaderLoaded(
							entryApplication,
							componentStatusName,
							`Component '${componentStatusName}' skipped (dev-only)`
						);
						noteBootSkipped(entryApplication);
						continue;
					}
					let componentPath: string | null = null;
					if (isRoot) {
						componentPath = join(componentDirectory, 'components', componentName);
					} else {
						for (const candidate of packageCandidates(componentDirectory, componentName, getHdbBasePath())) {
							if (existsSync(candidate)) {
								componentPath = candidate;
								break;
							}
						}
					}
					if (componentPath) {
						subApplicationScope.allowedPath ??= realpathSync(componentPath);
						if (!process.env.HARPER_SAFE_MODE) {
							extensionModule = await loadComponent(componentPath, resources, origin, {
								isRoot: false,
								applicationScope: subApplicationScope,
								autoReload: false,
								appName: appName || componentName,
								statusName: componentStatusName,
								branchedDatabases: isRoot ? rootConfigBranchedDatabases(componentName) : undefined,
								collectLoadedModules,
								// `host`/`urlPath` on this entry route the component being loaded. For an
								// application (no plugin module of its own) that entry is the only place an
								// operator can say where the app is served — its own config.yaml declares the
								// plugins, not the deployment. A nested component's own mount nests inside
								// the parent's rather than replacing it, and the parent keeps hostname
								// authority, so a child can't escape the host it is served on.
								mount: nestScopeMount(mount, toScopeMount(componentConfig)),
							});
							componentFunctionality[componentName] = true;
						} else {
							noteBootSkipped(entryApplication);
						}
					} else if (loadComponentOption === 'if-installed') {
						loaderLoaded(
							entryApplication,
							componentStatusName,
							`Component '${componentStatusName}' skipped (not installed)`
						);
						noteBootSkipped(entryApplication);
						continue;
					} else {
						throw new Error(`Unable to find package ${componentName}:${pkg}`);
					}
				} else {
					extensionModule = await importTrustedPlugin(componentName);
				}

				if (!extensionModule) {
					// This is an application-only component (no extension module)
					// Mark it as loaded since it exists in the config, unless loading its tree reported otherwise
					markLoadedUnlessReported(
						entryApplication,
						componentStatusName,
						`Application component '${componentStatusName}' processed`
					);
					continue;
				}
				if (isRoot && subApplicationScope.branches?.size) {
					throw new Error(
						`Package '${componentName}' declares branchedDatabases but exports a plugin module; ` +
							`root plugin callbacks receive the shared root scope and cannot use an application's private databases`
					);
				}

				// our own trusted modules can be directly retrieved from our map, otherwise use the (configurable) secure module loader
				const ensureTable = (options: any) => {
					options.origin = origin;
					return scopedTableFactory(
						applicationScope.branches,
						thisThreadOwnsApplication(applicationScope.name)
					)(options);
				};
				// call the main start hook
				const network =
					componentConfig.network || ((componentConfig.port || componentConfig.securePort) && componentConfig);
				const securePort =
					network?.securePort ||
					// legacy support for switching to securePort
					(network?.https && network.port);
				const port = !network?.https && network?.port;

				if (
					'handleApplication' in extensionModule &&
					('start' in extensionModule ||
						'startOnMainThread' in extensionModule ||
						'handleFile' in extensionModule ||
						'handleDirectory' in extensionModule ||
						'setupFile' in extensionModule ||
						'setupDirectory' in extensionModule)
				) {
					const error = new Error(`Plugin ${componentName} is exporting old extension APIs. Remove them.`);
					recordLoadFailure(
						entryApplication,
						componentStatusName,
						error,
						`Component '${componentStatusName}' failed to load`
					);
					throw error;
				}

				// New Plugin API (`handleApplication`)
				if (resources.isWorker && extensionModule.handleApplication) {
					const scope = new Scope(
						appName || 'harper',
						componentName,
						componentDirectory,
						configPath,
						applicationScope,
						origin,
						// authoritative root-ness: only root-load scopes watch THE root config and
						// get the runtime env-config overlay (#1618) — an app component that happens
						// to ship a root-named config file does not
						isRoot,
						// A root-declared plugin reads its own `host`/`urlPath` straight from this
						// config, so only an inherited application mount applies here.
						mount
					);

					// Track the close so the worker's shutdown path waits for it (and thus for any async
					// native-runtime disposal, e.g. @harperfast/vite's dev server) before calling realExit.
					let closingAfterLoad: Promise<unknown> | undefined;
					let failedLoadClosed = false;
					const closeAfterLoad = () => {
						const closeFull = () => scope.close();
						if (closingAfterLoad) {
							if (failedLoadClosed) {
								failedLoadClosed = false;
								closingAfterLoad = closeScopeAfterLoad(
									closingAfterLoad.catch(() => {}),
									closeFull,
									getTerminateTimeout() / 2
								);
							}
							return closingAfterLoad;
						}
						const started = startedLoads.get(scope);
						if (started) {
							return (closingAfterLoad = closeScopeAfterLoad(started, closeFull, getTerminateTimeout() / 2));
						}
						scopesSkippedForShutdown.add(scope);
						return (closingAfterLoad = closeFull());
					};
					onMessageByType(ITC_EVENT_TYPES.SHUTDOWN, (message) =>
						closeScopeOnShutdown(closeAfterLoad, message?.exitDeadline !== undefined)
					);
					// SHUTDOWN reaches only the listeners registered when it arrives; a scope loaded after it closes here
					if (isProcessShuttingDown()) closeScopeOnShutdown(closeAfterLoad, getProcessExitDeadline() !== undefined);

					try {
						await sequentiallyHandleApplication(scope, extensionModule);
					} catch (error) {
						scope.disposeBearerValidators();
						// a lock wait that timed out after shutdown skipped this load is not a boot failure, and shutdown already closes the scope
						if (scopesSkippedForShutdown.has(scope)) {
							noteBootSkipped(entryApplication);
							continue;
						}
						// Tear down the failed plugin's scope before advancing so watchers, secret-subscription
						// holds, and close-listener resources (such as native dev-server runtimes) are released
						// before the failure is reported or a retry/sibling load observes stale state.
						const closeBoundMs = getTerminateTimeout() / 2;
						const logCloseError = (closeError: unknown) => {
							(scope.logger ?? harperLogger).error?.(
								`Error closing component scope for ${componentStatusName} after failed load:`,
								closeError
							);
						};
						if (!closingAfterLoad) {
							const started = startedLoads.get(scope);
							const closeFailedScope = () =>
								closeScope(scope, { listenerTimeoutMs: closeBoundMs, keepFailedEntryWatchers: true });
							failedLoadClosed = true;
							closingAfterLoad = started
								? closeScopeAfterLoad(started, closeFailedScope, closeBoundMs)
								: closeFailedScope();
							await closingAfterLoad.catch(logCloseError);
						} else {
							await settleBeforeDeadline(
								[closingAfterLoad.catch(logCloseError)],
								Date.now() + closeBoundMs,
								() => new Error('scope close timed out')
							).catch(() => {});
						}
						throw error;
					}
					if (scopesSkippedForShutdown.has(scope)) {
						noteBootSkipped(entryApplication);
						continue;
					}

					// Mark component as loaded after successful handleApplication call
					markPluginLoaded(
						entryApplication,
						componentStatusName,
						`Component '${componentStatusName}' loaded successfully`
					);
					noteBootExecuted(entryApplication);

					continue;
				}

				// Old Extension API (`start` or `startOnMainThread`)
				if (
					!Object.hasOwn(TRUSTED_RESOURCE_PLUGINS, componentName) &&
					('startOnMainThread' in extensionModule ||
						'start' in extensionModule ||
						'handleFile' in extensionModule ||
						'handleDirectory' in extensionModule ||
						'setupFile' in extensionModule ||
						'setupDirectory' in extensionModule)
				) {
					harperLogger.warn?.(
						`Component ${componentName} is using deprecated extension API. Upgrade to the new Plugin API. For more information: https://docs.harper.fast/reference/v5/components/plugin-api`
					);
				}

				// `start`/`startOnMainThread` hand the plugin the raw, unmounted `server` directly —
				// unlike the new Plugin API's `handleApplication(scope)`, which receives the mount-aware
				// scope — so routes registered there would silently escape a configured host/urlPath
				// mount and stay reachable unconstrained (review finding). Same isolation gap
				// fastifyRoutes.ts already closes for its own legacy fallback (host-only there, since
				// urlPath composes into its route prefix; here neither composes, so both are rejected).
				// Refuse rather than imply an isolation the hook can't honor; contained to this
				// component by the loader's per-component try/catch.
				if (
					mount &&
					(typeof extensionModule.start === 'function' || typeof extensionModule.startOnMainThread === 'function')
				) {
					const error = new Error(
						`Component '${componentName}' is mounted (${[
							mount.host && `host '${mount.host}'`,
							mount.urlPath && `urlPath '${mount.urlPath}'`,
						]
							.filter(Boolean)
							.join(
								', '
							)}), but its deprecated 'start'/'startOnMainThread' extension API receives the bare, unmounted server — routes registered there would stay reachable unconstrained. Upgrade to the new Plugin API (handleApplication(scope)) or drop the mount.`
					);
					recordLoadFailure(
						entryApplication,
						componentStatusName,
						error,
						`Component '${componentStatusName}' failed to load`
					);
					throw error;
				}

				if (isMainThread) {
					// Only components that actually export `startOnMainThread` are gated — a component with
					// only setup handlers has no one-time hook to dedupe and must keep picking up its freshly
					// loaded module on reload.
					if (typeof extensionModule.startOnMainThread === 'function') {
						extensionModule = await startOnMainThreadOnce(
							mainThreadKeyFor(componentName, resolvedFolder, isRoot),
							extensionModule,
							{ server, ensureTable, port, securePort, resources, ...componentConfig }
						);
					}
					if (isRoot && network) {
						if (env.get(CONFIG_PARAMS.HTTP_SESSIONAFFINITY))
							harperLogger.warn('Session affinity is not supported and will be ignored');
					}
				}
				if (resources.isWorker)
					extensionModule =
						(await extensionModule.start?.({
							server,
							ensureTable,
							port,
							securePort,
							resources,
							...componentConfig,
						})) || extensionModule;
				// A deferred load awaits the readiness of everything it loaded, already-registered modules included.
				collectLoadedModules?.add(extensionModule);
				loadedComponents.set(extensionModule, true);

				if (
					(extensionModule.handleFile ||
						extensionModule.handleDirectory ||
						extensionModule.setupFile ||
						extensionModule.setupDirectory) &&
					componentConfig.files != undefined
				) {
					const component = new ComponentV1({
						config: componentConfig,
						name: componentName,
						directory: componentDirectory,
						module: extensionModule,
						resources,
					});

					componentFunctionality[componentName] = await processResourceExtensionComponent(component);
				}

				// Mark component as healthy after successful loading
				markPluginLoaded(
					entryApplication,
					componentStatusName,
					`Component '${componentStatusName}' loaded successfully`
				);
				noteBootExecuted(entryApplication);
			} catch (thrown) {
				const error = loadFailure(
					thrown,
					(message) =>
						`Could not load component '${componentName}' for application '${basename(componentDirectory)}' due to: ${message}`
				);
				(getWorkerIndex() === 0 ? console : harperLogger).error(errorForLog(error));
				resources.set(componentConfig.path || '/', new ErrorResource(error), null, true);
				recordLoadFailure(
					entryApplication,
					componentStatusName,
					error,
					`Could not load component '${componentStatusName}'`
				);
				noteBootFailure(entryApplication, componentStatusName, error);
			}
		}

		compName = parentCompName;
		if (isMainThread && !watchesSetup && autoReload) {
			let debounceTimer: ReturnType<typeof setTimeout> | null = null;
			let restarting = false; // a reload cycle (loadComponentDirectories + restartWorkers) is in flight
			let pending = false; // a request arrived while a cycle was running — run exactly one more afterward

			// Run reload cycles strictly one at a time. Requests that arrive while a cycle is in flight are
			// collapsed into a single follow-up cycle (not one per request), so a burst of changes — or a
			// regenerate-on-reload loop — can't stack overlapping restarts. Overlapping restarts pile worker
			// threads up and push them past the forced-termination grace, which crashes a worker that is
			// mid-teardown of a native runtime (e.g. @harperfast/vite's rolldown dev server).
			const runRestartCycle = async () => {
				if (restarting) {
					pending = true;
					return;
				}
				restarting = true;
				try {
					do {
						pending = false;
						resetRestartNeeded();
						// Per-cycle try/catch: a failed reload (e.g. a saved syntax error) must log and move on
						// — not abort the loop and discard a pending follow-up, like the save that fixes it.
						try {
							await loadComponentDirectories();
							await restartWorkers(undefined, undefined, true, null, '*');
						} catch (error) {
							harperLogger.error('Error during component reload', error);
						}
					} while (pending); // a request landed mid-cycle → run once more, coalescing the rest
				} finally {
					restarting = false;
				}
			};

			subscribeToRestartRequests(() => {
				if (debounceTimer) clearTimeout(debounceTimer);
				debounceTimer = setTimeout(() => {
					debounceTimer = null;
					void runRestartCycle();
				}, 500);
			});
		}
		if ((config.extensionModule || config.pluginModule) && (!isMainThread || config.runOnMainThread)) {
			const extensionModule = await scopedImport(
				join(componentDirectory, config.extensionModule || config.pluginModule),
				applicationScope
			);
			loadedPaths.set(resolvedFolder, extensionModule);
			if (ownsApplicationStatus) markApplicationLoaded(loadingApplication, statusName);
			return extensionModule;
		}
		const componentFunctionalityValues = Object.values(componentFunctionality);
		if (
			componentFunctionalityValues.length > 0 &&
			componentFunctionalityValues.every((functionality) => !functionality) &&
			resources.isWorker
		) {
			const errorMessage = `${componentDirectory} did not load any modules, resources, or files, is this a valid component?`;
			(getWorkerIndex() === 0 ? console : harperLogger).error(errorMessage);
			recordLoadFailure(loadingApplication, statusName, errorMessage);
			noteBootFailure(loadingApplication, statusName, errorMessage);
		} else if (ownsApplicationStatus) {
			markApplicationLoaded(loadingApplication, statusName);
		}

		for (const [componentName, functionality] of Object.entries(componentFunctionality)) {
			if (!functionality)
				harperLogger.warn(
					`Component ${componentName} from (${basename(componentDirectory)}) did not load any functionality.`
				);
		}
	} catch (thrown) {
		console.error(`Could not load application directory ${componentDirectory}`, errorForLog(thrown));
		const error = loadFailure(thrown, (message) => `Could not load application due to ${message}`);
		resources.set('', new ErrorResource(error));
		if (!isRoot) {
			recordLoadFailure(loadingApplication, statusName, error, `Could not load ${statusName}`);
			noteBootFailure(loadingApplication, statusName, error);
		}
	} finally {
		if (ownsApplicationStatus)
			markLoadedUnlessReported(loadingApplication, statusName, `Application '${statusName}' loaded`);
	}
}
