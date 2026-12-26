import { loadRuntimeModule } from '../utility/packageUtils.js';
import { holdBlobFile } from '../resources/blob.ts';
import * as awaitRestartRuntimeModule from './awaitRestart.ts';
import * as isolatedApplicationsRuntimeModule from '../server/threads/isolatedApplications.ts';
import * as secretOperationsRuntimeModule from './secretOperations.ts';
import * as serverUtilitiesRuntimeModule from '../server/serverHelpers/serverUtilities.ts';
import * as requestRestartRuntimeModule from './requestRestart.ts';
import * as componentSecretsRuntimeModule from './componentSecrets.ts';
import * as indexRuntimeModule from './status/index.ts';
import * as branchDatabaseRuntimeModule from '../resources/branchDatabase.ts';
import * as path from 'node:path';
import { isMainThread, parentPort } from 'node:worker_threads';
import fs from 'fs-extra';
import fg from 'fast-glob';
import normalize from 'normalize-path';
import * as validator from './operationsValidation.ts';
import log from '../utility/logging/harper_logger.ts';
import * as hdbTerms from '../utility/hdbTerms.ts';
import * as env from '../utility/environment/environmentManager.ts';
import * as configUtils from '../config/configUtils.ts';
import * as hdbUtils from '../utility/common_utils.ts';
import {
	isEnvFile,
	isProtectedEnvFile,
	parseEnvKeys,
	renderMaskedEnv,
	upsertEnvValues,
	removeEnvKeys,
} from '../utility/envFile.ts';
import { canonicalProjectName, projectNameFromPackage } from '../utility/componentNames.ts';
import { handleHDBError, ClientError, ServerError, hdbErrors } from '../utility/errors/hdbError.ts';
const { HDB_ERROR_MSGS, HTTP_STATUS_CODES } = hdbErrors;
import * as manageThreads from '../server/threads/manageThreads.ts';
import { packageDirectory, scanPackageDirectory, streamPackagedDirectory } from '../components/packageComponent.ts';
import {
	Application,
	assertNotCertifying,
	prepareApplication as _prepareApplication,
	componentPreparationBudgetMs,
	ASIDE_STAGING_DIR,
	DEPLOY_STAGING_DIR,
	dropComponentDirectory,
	readDeploymentPreview,
	readDeploymentProvenance,
	retireComponentDirectory,
	liveDeploymentIdOf,
	releaseRoutingOf,
} from './Application.ts';
import { deploymentOfLiveRelease, deploymentRecord } from './deploymentOperations.ts';
import { redactUrlCredentials } from '../utility/urlCredentials.ts';
const prepareApplication = _prepareApplication;
import {
	COMPONENT_PREPARATION_LOCK_DIR,
	ComponentPreparationLockTimeoutError,
	withComponentPreparationLock,
} from './componentPreparationLock.ts';
import { DEPLOYMENT_PROVENANCE_FILE, previewExpiresAtMs } from './deploymentProvenance.ts';
import { isReadOnlyMode } from '../resources/readOnlyMode.ts';
import { pathPresent } from '../utility/durableFile.ts';
import { compareInstallFingerprints, describeInstallDrift } from './installFingerprint.ts';
import {
	applyRootConfigEffect,
	assertRootConfigEffectPublishable,
	hasRootConfigEntry,
	PAYLOAD_ROUTING_KEYS,
	publishedRouting,
	readRootConfigEntry,
	withRootConfigPublicationLock,
} from './rootConfigPublication.ts';
import { server } from '../server/Server.ts';
import { deploymentSource } from './deploymentSource.ts';
import { missingEntryPointsWarning } from './declaredEntryPoints.ts';
import { sweepFailedPayloads } from './payloadRetention.ts';
import {
	DeploymentRecorder,
	awaitDeploymentRow,
	readPayloadBlobWithRetry,
	coerceTimeoutMs,
	DEFAULT_AWAIT_ROW_TIMEOUT_MS,
} from './deploymentRecorder.ts';
import { ProgressEmitter } from '../server/serverHelpers/progressEmitter.ts';
import {
	componentGrantConstraintRefusal,
	componentGrantOf,
	componentGrantPreviewRefusal,
	grantCoversComponent,
	previewCapOf,
	previewExpiryBound,
} from '../security/componentGrant.ts';
import { admitPreviewActivation, assertPreviewCapacity } from './previews.ts';
import { isCurrentUser } from '../security/user.ts';

const DROP_COMPONENT_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const DROP_ANSWER_MARGIN_MS = 60_000;
const ISOLATED_TOPOLOGY_REQUEST_TIMEOUT_MS = 5000;

function componentDropLockOptions(project?: any) {
	return {
		timeoutMs: DROP_COMPONENT_LOCK_TIMEOUT_MS,
		onWait: (owner) =>
			log.info(
				`Waiting to drop ${project} while component preparation is in progress` +
					(owner ? ` in process ${owner.pid}, thread ${owner.threadId}` : '')
			),
		onReleaseError: (error) => log.error(`Failed to release the component preparation lock for ${project}:`, error),
		isOwnerAlive: (owner) => owner.pid !== process.pid || manageThreads.isThreadRunning(owner.threadId),
	};
}

/**
 * Read the settings.js file and return the
 *
 * @return Object.<String>
 */
function customFunctionsStatus() {
	log.trace(`getting custom api status`);
	let response: any = {};

	try {
		response = {
			port: env.get(hdbTerms.CONFIG_PARAMS.HTTP_PORT),
			directory: configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT),
			is_enabled: true,
		};
	} catch (err) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.FUNCTION_STATUS,
			HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
			undefined,
			err
		);
	}
	return response;
}

/**
 * Read the user-defined custom_functions/routes directory and return the file names
 *
 * @return Array.<String>
 */
function getCustomFunctions() {
	log.trace(`getting custom api endpoints`);
	let response: any = {};
	const dir = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);

	try {
		const projectFolders = fg.sync(normalize(`${dir}/*`), { onlyDirectories: true });

		projectFolders.forEach((projectFolder) => {
			const folderName = projectFolder.split('/').pop();
			response[folderName] = {
				routes: fg
					.sync(normalize(`${projectFolder}/routes/*.js`))
					.map((filepath) => filepath.split('/').pop().split('.js')[0]),
				helpers: fg
					.sync(normalize(`${projectFolder}/helpers/*.js`))
					.map((filepath) => filepath.split('/').pop().split('.js')[0]),
			};
		});
	} catch (err) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.GET_FUNCTIONS,
			HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
			undefined,
			err
		);
	}
	return response;
}

/**
 * Read the specified functionName file in the custom_functions/routes directory and return the file content
 *
 * @param {NodeObject} req
 * @returns {string}
 */
function getCustomFunction(req?: any) {
	if (req.project) {
		req.project = canonicalProjectName(req.project);
	}

	if (req.file) {
		req.file = path.parse(req.file).name;
	}

	const validation = validator.getDropCustomFunctionValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	log.trace(`getting custom api endpoint file content`);
	const cfDir = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const { project, type, file } = req;
	const fileLocation = path.join(cfDir, project, type, file + '.js');

	try {
		return fs.readFileSync(fileLocation, { encoding: 'utf8' });
	} catch (err) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.GET_FUNCTION,
			HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
			undefined,
			err
		);
	}
}

/**
 * Write the supplied function_content to the provided functionName file in the custom_functions/routes directory
 *
 * @param {NodeObject} req
 * @returns {{message:string}}
 */
async function setCustomFunction(req?: any) {
	if (req.project) {
		req.project = canonicalProjectName(req.project);
	}

	if (req.file) {
		req.file = path.parse(req.file).name;
	}

	const validation = validator.setCustomFunctionValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	log.trace(`setting custom function file content`);
	const cfDir = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const { project, type, file, function_content } = req;

	try {
		fs.outputFileSync(path.join(cfDir, project, type, file + '.js'), function_content);
		let response: any = await server.replication.replicateOperation(req);
		response.message = `Successfully updated custom function: ${file}.js`;
		return response;
	} catch (err) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.SET_FUNCTION,
			HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
			undefined,
			err
		);
	}
}

/**
 * Delete the provided functionName file from the custom_functions/routes directory
 *
 * @param {NodeObject} req
 * @returns {{message:string}}
 */
async function dropCustomFunction(req?: any) {
	if (req.project) {
		req.project = canonicalProjectName(req.project);
	}

	if (req.file) {
		req.file = path.parse(req.file).name;
	}

	const validation = validator.getDropCustomFunctionValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	log.trace(`dropping custom function file`);
	const cfDir = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const { project, type, file } = req;

	try {
		fs.unlinkSync(path.join(cfDir, project, type, file + '.js'));
		let response: any = await server.replication.replicateOperation(req);
		response.message = `Successfully deleted custom function: ${file}.js`;
		return response;
	} catch (err) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.DROP_FUNCTION,
			HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
			undefined,
			err
		);
	}
}

/**
 * Create a new project folder in the components folder and copy the template into it
 * @param {NodeObject} req
 * @returns {{message:string}}
 */
async function addComponent(req?: any) {
	if (req.project) {
		req.project = canonicalProjectName(req.project);
	}

	const validation = validator.addComponentValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	log.trace(`adding component`);
	const { project, install_command, install_timeout, install_allow_scripts } = req;

	const template = req.template || 'https://github.com/harperdb/application-template';

	try {
		await fs.mkdir(configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT), { recursive: true });
		const application: any = new Application({
			name: project,
			packageIdentifier: template,
			install: {
				command: install_command,
				timeout: install_timeout,
				allowInstallScripts: install_allow_scripts,
			},
		});
		await prepareApplication(application);
		let response: any = await server.replication.replicateOperation(req);
		response.message = `Successfully added project: ${project}`;
		return response;
	} catch (err) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.ADD_FUNCTION,
			HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
			undefined,
			err
		);
	}
}

/**
 * Remove a project folder from the custom_functions folder
 *
 * @param {NodeObject} req
 * @returns {string}
 */
async function dropCustomFunctionProject(req?: any) {
	if (req.project) {
		req.project = canonicalProjectName(req.project);
	}

	const validation = validator.dropCustomFunctionProjectValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	log.trace(`dropping custom function project`);
	const cfDir = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const { project } = req;

	let apps = env.get((hdbTerms.CONFIG_PARAMS as any).APPS);
	if (!hdbUtils.isEmptyOrZeroLength(apps)) {
		let appFound = false;
		for (const [i, app] of apps.entries()) {
			if (app.name === project) {
				apps.splice(i, 1);
				appFound = true;
				break;
			}
		}

		if (appFound) {
			await withRootConfigPublicationLock(async () =>
				configUtils.updateConfigValue((hdbTerms.CONFIG_PARAMS as any).APPS, apps)
			);

			return `Successfully deleted project: ${project}`;
		}
	}

	try {
		const projectDir = path.join(cfDir, project);
		const stagingDir = path.join(cfDir, ASIDE_STAGING_DIR, project);
		if (!(await fs.pathExists(projectDir)) && !(await fs.pathExists(stagingDir))) await fs.stat(projectDir);
		await withComponentPreparationLock(
			projectDir,
			async () => {
				await dropComponentDirectory(projectDir, project, log);
			},
			componentDropLockOptions(project)
		);
		const response: any = await server.replication.replicateOperation(req);
		response.message = `Successfully deleted project: ${project}`;
		return response;
	} catch (err) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.DROP_FUNCTION_PROJECT,
			HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
			undefined,
			err
		);
	}
}

/**
 * Package a component's directory into a tar+gzip archive.
 *
 * Three response shapes, selected by the request:
 *
 * - `stream: true` — the archive as raw bytes, with download headers attached. serverHandlers.js
 *   pipes any returned Readable that carries a `headers` Map. **Prefer this for anything that
 *   isn't known to be small**; see the note below.
 * - `estimate: true` — no archive at all, just `{ total_size, dangling_symlinks }` from a single
 *   directory walk, so a caller can decide whether packaging is worth it before paying for it.
 * - neither (default) — the historical `{ project, payload }` shape, base64 inside JSON.
 *
 * The default is retained for compatibility but does not scale, and callers should migrate off
 * it. Buffering the archive and base64-ing it costs ~4.7x the archive size resident in this
 * (shared, multi-tenant) process — 2x to concat the gzip chunks, +1.33x for the base64 string,
 * +1.33x again when Fastify serializes the envelope — and it hard-fails above ~384 MiB of
 * compressed output, because base64 of that exceeds V8's 512 MiB string cap
 * (`buffer.constants.MAX_STRING_LENGTH`) and `.toString('base64')` throws ERR_STRING_TOO_LONG.
 * The streamed shape is constant-memory on both ends and has no size ceiling.
 *
 * `skip_node_modules` / `skip_symlinks` apply to all three shapes. `estimate` is checked before
 * `stream`, so it wins if a caller sets both.
 *
 * @param req
 * @returns {Promise<{payload: string, project: string}|{project: string, total_size: number,
 *   dangling_symlinks: string[]}|Readable>}
 */
async function packageComponent(req?: any) {
	if (req.project) {
		req.project = canonicalProjectName(req.project);
	}

	const validation = validator.packageComponentValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	const cfDir = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const { project } = req;
	log.trace(`packaging component`, project);

	let pathToProject;
	try {
		pathToProject = await fs.realpath(path.join(cfDir, project));
	} catch (err) {
		if (err.code !== hdbTerms.NODE_ERROR_CODES.ENOENT) throw err;
		try {
			pathToProject = await fs.realpath(path.join(env.get(hdbTerms.CONFIG_PARAMS.ROOTPATH), 'node_modules', project));
		} catch (err) {
			// Only a genuinely absent project earns the friendly message. Everything else —
			// ENOTDIR from a broken installation, EACCES from a permissions problem — is rethrown
			// with its code, path, and cause intact, rather than being flattened into a
			// misleading "missing project". Rethrowing is also what guarantees pathToProject is
			// set past this point, which the stream shape depends on: its response headers are
			// committed before the packer walks, so a failure discovered later would reach the
			// caller as a 200 with a truncated body instead of an error it can act on.
			if (err.code === hdbTerms.NODE_ERROR_CODES.ENOENT) throw new Error(`Unable to locate project '${project}'`);
			throw err;
		}
	}

	const packageOptions = { ...req, skip_local_env: false };
	if (req.estimate) {
		const { totalSize, danglingSymlinks } = await scanPackageDirectory(pathToProject, packageOptions);
		return { project, total_size: totalSize, dangling_symlinks: danglingSymlinks };
	}

	if (req.stream) {
		const stream: any = streamPackagedDirectory(pathToProject, packageOptions);
		const headers: any = new Map();
		headers.set('content-type', 'application/gzip');
		// `project` is narrowed to a bare filename by path.parse().name above and validated
		// against PROJECT_FILE_NAME_REGEX, so it cannot inject header content.
		headers.set('content-disposition', `attachment; filename="${project}.tar.gz"`);
		stream.headers = headers;
		// tar-fs output is already gzipped; tell serverHandlers not to compress it a second time.
		stream.preCompressed = true;
		return stream;
	}

	const payload = (await packageDirectory(pathToProject, packageOptions)).toString('base64');

	// return the package payload as base64-encoded string
	return { project, payload };
}

const BRANCH_STORAGE_RETAINED = {
	keepBranches:
		'. Its branched database storage was left in place (keepBranches); drop it again without keepBranches to discard that data',
	loaded:
		'. Any branched database storage this application owns was left in place, since workers may still have it ' +
		'loaded; it is discarded once none does',
	restart:
		'. Any branched database storage this application owns was left in place, since the restart did not finish ' +
		'replacing every worker; it is discarded once none holds it',
	serving:
		'. Any branched database storage this application owns was left in place, since the main thread serves it as ' +
		"this node's only worker; it is discarded at Harper's next start",
};

/** Report a restart outcome the operation's own success message cannot convey. */
function logRestartOutcome(restart?: any, what?: any) {
	const { RESTART_IDLE_TIMEOUT_MS, RESTART_WAIT_CEILING_MS } = awaitRestartRuntimeModule;
	if (restart.replacementsNotStarted)
		log.warn(
			`${restart.replacementsNotStarted} replacement worker thread(s) did not report starting after ${what}; the pool is short until they are restarted`
		);
	if (restart.error) log.error(`Restart after ${what} failed`, restart.error);
	else if (restart.workersKeptOnOldCode)
		log.warn(
			`${restart.workersKeptOnOldCode} worker thread(s) could not be replaced after ${what} and are still running the previous code`
		);
	else if (restart.declined) log.warn(`No restart was performed after ${what}: the process is already shutting down`);
	else if (restart.handedOff)
		log.debug?.(`The restart after ${what} was handed to the main thread, which reports its own completion`);
	else if (restart.stalled)
		log.warn(
			`The restart after ${what} stopped making progress for ${RESTART_IDLE_TIMEOUT_MS}ms; worker threads may still be running the previous code`
		);
	else if (!restart.completed)
		log.warn(
			`The restart after ${what} was still running after ${RESTART_WAIT_CEILING_MS}ms; worker threads may still be running the previous code`
		);
}

// A peer's swap, and its canary's decision when it restarts, which have no allowance of their own to sum.
const PEER_DEPLOY_ACTIVATION_MARGIN_MS = 10 * 60 * 1000;

/**
 * How long the origin waits for each peer to answer a replicated deploy: every wait and command the peer is
 * allowed for this request, each at its full allowance. That includes the preparation lock's wait: a peer already
 * preparing the same component for another deploy holds this one there for a preparation budget before the lock
 * re-checks the holder. The lock keeps waiting while that holder is alive, so a peer queued behind a longer
 * preparation, or behind several, can take longer; so can one validating plugins whose configured timeouts outlast
 * the margin. Such a peer is reported as not answering, which says nothing of its outcome.
 */
function peerDeployAnswerTimeoutMs(req?: any) {
	const { RESTART_WAIT_CEILING_MS } = awaitRestartRuntimeModule;
	const payloadWaitMs = coerceTimeoutMs(req.deployment_timeout, DEFAULT_AWAIT_ROW_TIMEOUT_MS);
	const installTimeoutMs = coerceTimeoutMs(req.install_timeout, undefined);
	return Math.min(
		payloadWaitMs * (req.credentials?.length ? 2 : 1) +
			// the lock's wait on another deploy's preparation, then this deploy's own
			2 * componentPreparationBudgetMs(installTimeoutMs) +
			PEER_DEPLOY_ACTIVATION_MARGIN_MS +
			(req.restart === true ? RESTART_WAIT_CEILING_MS : 0),
		hdbTerms.MAX_SET_TIMEOUT_MS
	);
}

/**
 * Can deploy a component in multiple ways. If a 'package' is provided all it will do is write that package to
 * harperdb-config, when HDB is restarted the package will be installed in hdb/nodeModules. If a base64 encoded string is passed it
 * will write string to a temp tar file and extract that file into the deployed project in hdb/components.
 * @param req
 * @returns {Promise<string>}
 */
async function deployComponent(req?: any) {
	if (req.project) {
		req.project = canonicalProjectName(req.project);
	} else if (req.package) {
		req.project = projectNameFromPackage(req.package);
	}

	const validation = validator.deployComponentValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	// Ingest any provided credential token into the secrets store so the credential lives as
	// replicated ciphertext (reference, not embed); already-reference entries pass through, and with
	// no custody a literal token stays as a transient, this-node-only fallback (#1158). Peers
	// re-running a replicated deploy already carry references and never re-ingest.
	const { isIsolatedApplication } = isolatedApplicationsRuntimeModule;
	const requestedIsolation = req.isolated;
	const isReplicatedExecution = typeof req._deploymentId === 'string';
	const mode = req.deployment_id ? 'activate' : req.activate === false ? 'stage' : 'deploy';
	const isActivation = mode === 'activate';
	// this thread's cached config may predate an earlier deploy that changed the entry without a restart
	env.initSync(true);
	const initiallyIsolated = isIsolatedApplication(req.project);
	const ownsPayloadRouting = !req.package && PAYLOAD_ROUTING_KEYS.some((key) => req[key] !== undefined);
	// Only the origin enforces a grant's constraints. A peer's request is marked by a symbol no caller can send;
	// `_deploymentId` arrives in the body, so it cannot mark one.
	const componentGrant = req[hdbTerms.REPLICATED_FROM] === undefined ? componentGrantOf(req.hdb_user) : undefined;
	const assertGrantConstraints = (routing) => {
		const refusal = componentGrant && componentGrantConstraintRefusal(componentGrant, req.project, routing);
		if (refusal) throw new ClientError(refusal, HTTP_STATUS_CODES.FORBIDDEN);
	};
	const currentRouting = (isolated) => {
		const entry = readRootConfigEntry(req.project) as { host?: string; branchedDatabases?: unknown } | undefined;
		return { isolated, host: entry?.host, branchedDatabases: entry?.branchedDatabases };
	};
	if (componentGrant && !isActivation) {
		const isolated = requestedIsolation ?? initiallyIsolated;
		assertGrantConstraints(
			req.package
				? { isolated, host: req.host, branchedDatabases: req.branchedDatabases }
				: {
						...currentRouting(isolated),
						...(req.host !== undefined && { host: req.host }),
						...(req.branchedDatabases !== undefined && { branchedDatabases: req.branchedDatabases }),
					}
		);
	}
	const assertGrantPreview = (preview) => {
		const refusal = componentGrant && componentGrantPreviewRefusal(componentGrant, req.project, preview);
		if (refusal) throw new ClientError(refusal, HTTP_STATUS_CODES.FORBIDDEN);
	};
	// A staged build's metadata is the build's own, so its activation is refused rather than clamped.
	const admitGrantPreview = (preview) => {
		assertGrantPreview(preview);
		// Disabling previews deactivates the deployer before it drops what is live, so a deploy it admitted earlier
		// stops here rather than going live after the drops.
		if (req.hdb_user && !isCurrentUser(req.hdb_user)) {
			throw new ClientError(
				`'${req.project}' was not activated: the user or role that deployed it changed while it deployed`,
				HTTP_STATUS_CODES.FORBIDDEN
			);
		}
		const bound = previewExpiryBound(componentGrant, Date.now());
		if (bound !== undefined && !(previewExpiresAtMs(preview) <= bound)) {
			throw new ClientError(
				`'${req.project}' expires at ${preview.expiresAt}, later than this role's component grant allows`,
				HTTP_STATUS_CODES.FORBIDDEN
			);
		}
		// Only an enable mints a generation, so a staged build stamped with another, or with none, is one a disable revoked
		// or a role from before generations built, which no fence can name.
		const generation = componentGrant.constraints?.generation;
		if (generation !== undefined && preview.generation !== generation) {
			throw new ClientError(
				`'${req.project}' was not activated: it was built before previews of ${preview.app} were last enabled`,
				HTTP_STATUS_CODES.FORBIDDEN
			);
		}
	};
	const previewCap = previewCapOf(componentGrant);
	const previewCapName = previewCap === undefined ? undefined : "this role's component grant's maxPreviews";
	let previewExpiryClamped;
	if (componentGrant && !isActivation) {
		assertGrantPreview(req.preview);
		// Clamped here, before the deployment row records the metadata and before it is replicated, so every node writes
		// the bounded expiry.
		const bound = previewExpiryBound(componentGrant, Date.now());
		if (bound !== undefined && req.preview && !(previewExpiresAtMs(req.preview) <= bound)) {
			req.preview = { ...req.preview, expiresAt: new Date(bound).toISOString() };
			previewExpiryClamped = req.preview.expiresAt;
		}
		const { generation } = componentGrant.constraints ?? {};
		if (req.preview) {
			const { generation: _claimed, ...preview } = req.preview;
			req.preview = generation === undefined ? preview : { ...preview, generation };
		}
	}
	// An activation names a build the grant may never have admitted, live here or dormant on a peer, so its recorded
	// preview is checked first, ahead of the return for a release that is already live.
	if (componentGrant?.constraints?.preview === 'required' && isActivation) {
		const record = await deploymentRecord(req.deployment_id);
		admitGrantPreview(record?.project === req.project ? record.preview : undefined);
	}
	// Only the originating node rejects admission: replicated peers must commit the same desired config,
	// then report any node-local inability to run it through component lifecycle status.
	const assertIsolationAdmission = async (isolated) => {
		if (!isolated || isReplicatedExecution) return;
		const { isolatedApplicationAdmissionRefusal, failedClosedApplications } = isolatedApplicationsRuntimeModule;
		let runningApplications;
		try {
			runningApplications = await manageThreads.getRunningIsolatedApplications(ISOLATED_TOPOLOGY_REQUEST_TIMEOUT_MS);
		} catch (error) {
			throw handleHDBError(
				error,
				`Cannot deploy '${req.project}' as an isolated application: the main thread's worker topology is unavailable: ${error.message}`,
				HTTP_STATUS_CODES.SERVICE_UNAVAILABLE
			);
		}
		let failedClosed;
		try {
			failedClosed = await failedClosedApplications();
		} catch (error) {
			throw new ServerError(
				`Cannot deploy '${req.project}' as an isolated application: which releases may load could not be read: ${error.message}`,
				HTTP_STATUS_CODES.SERVICE_UNAVAILABLE
			);
		}
		const refusal = isolatedApplicationAdmissionRefusal(req.project, runningApplications, failedClosed);
		if (refusal) {
			throw handleHDBError(
				new Error(),
				`Cannot deploy '${req.project}' as an isolated application: ${refusal}`,
				HTTP_STATUS_CODES.CONFLICT
			);
		}
	};
	// Skipped for an activation: the artifact's descriptor is the authority for the isolation it wants, and
	// `admitIsolation` runs the real check under the preparation lock. Admitting the CURRENT value here would
	// refuse an activation whose artifact turns isolation OFF for a component whose present isolated state is
	// itself the refusal — a 409 for the request that would fix it.
	if (!isActivation) await assertIsolationAdmission(requestedIsolation ?? initiallyIsolated);
	if (req.preview && !isActivation && (!isReplicatedExecution || componentGrant)) {
		await assertPreviewCapacity(req.project, req.preview.app, previewCap, undefined, previewCapName);
	}
	const { ingestCredentials, resolveCredentials } = secretOperationsRuntimeModule;
	// An activation resolves, fetches and installs nothing, so there is no credential for it to carry.
	// The validator rejects one; this keeps the ingest itself off the path rather than relying on that.
	if (!isActivation) req.credentials = await ingestCredentials(req, req.credentials, req.project);
	// References are safe to persist (config + deployment row) and replicate; a no-custody literal
	// token is not — it is used only for this node's install below, then stripped before replication.
	const credentialReferences = (req.credentials ?? []).filter((entry) => entry && entry.secret !== undefined);

	if (req.package) {
		// Check if trying to overwrite a core component (requires force)
		// Lazy-load to avoid circular dependency with componentLoader
		const { TRUSTED_RESOURCE_PLUGINS } = await import('./componentLoader.ts');
		if (TRUSTED_RESOURCE_PLUGINS[req.project] && !req.force) {
			throw handleHDBError(
				new Error(),
				`Cannot deploy component with name '${req.project}': this is a protected core component name. Use force: true to overwrite.`,
				HTTP_STATUS_CODES.CONFLICT
			);
		}
	}
	let wasIsolated;
	let nowIsolated;
	let declaredRouting;

	// Create a hdb_deployment row up front so the deploy is observable and auditable
	// even if the CLI disconnects. The row also holds the payload in a Blob attribute,
	// which doubles as the source for peer replication and (later) rollback.
	//
	// Only the origin node records — peers receiving a replicated deploy_component skip
	// recording so we don't accumulate one row per node for the same deploy. The row
	// reaches peers via the table's standard replication; the peer-side branch below
	// reads payload_blob back from there.
	// An SSE-bound caller already attached a ProgressEmitter (created in the server
	// handler so it can also drive the response stream). Reuse it; otherwise spin up a
	// fresh emitter so the recorder still gets phase events for non-SSE deploys.
	const emitter = isReplicatedExecution ? null : (req.progress ?? new ProgressEmitter());
	if (emitter && !req.progress) req.progress = emitter;
	const recorder = isReplicatedExecution
		? null
		: await DeploymentRecorder.create({
				project: req.project,
				package_identifier: req.package ?? null,
				user: req.hdb_user?.username,
				activated_from: req.deployment_id ?? null,
				restart_mode: req.restart === 'rolling' ? 'rolling' : req.restart ? 'immediate' : null,
				// Reference form only — the rollback source for re-resolving the credential.
				credentials: credentialReferences.length ? credentialReferences : null,
				preview: req.preview ?? null,
				source: deploymentSource(req.hdb_user?.deploySource, req.source),
				emitter,
				// Reuse the same `deployment_timeout` knob operators already have for the
				// peer-side row/blob waits to size the origin's payload-ingest write
				// transaction too — see DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS in deploymentRecorder.
				ingestTimeoutMs: req.deployment_timeout,
			});
	if (recorder) req._deploymentId = recorder.deploymentId;
	// Recorded once, on the row; peers have no use for what the client declared about itself.
	delete req.source;

	const emit = (event, data) => emitter?.emit(event, data);
	if (previewExpiryClamped) {
		emit('warning', {
			message: `This preview expires at ${previewExpiryClamped}, the latest this role's component grant allows`,
		});
	}

	// The new payload-via-replicated-row path depends on the `system` database actually
	// being replicated on this node. If the cluster is configured with a narrower
	// REPLICATION_DATABASES list that excludes `system`, peers won't see the
	// hdb_deployment row and falling back to sending req.payload through the operation
	// body is the only viable path.
	const systemReplicated = isSystemDatabaseReplicated();

	let extractionPayload = req.payload;
	// Bounded ring buffer of install stdout/stderr so a non-SSE caller sees the tail
	// in the thrown error. SSE callers still stream every line live.
	const installCapture = createInstallCapture();
	let stagedOnOrigin = false;
	let releaseRequester;
	let releasePayload: (() => void) | null | undefined;
	let entryPointWarning;
	try {
		// On the origin, tee the tarball (Buffer or Readable from the multipart parser)
		// through a hash-and-size tap into the row's payload_blob, then re-source extraction
		// from the persisted blob. When `system` replicates, the blob becomes the channel
		// peers read from; when it doesn't, the blob stays local for audit and rollback.
		if (isActivation) {
			// A replicated activation has exactly the shape the peer-side blob branch below keys on — neither
			// `package` nor `payload` — so without this branch every peer would wait out `deployment_timeout`
			// for a payload its row never had while the origin swapped successfully.
			extractionPayload = undefined;
		} else if (recorder && req.payload != null) {
			await recorder.ingestPayload(req.payload);
			extractionPayload = recorder.row.payload_blob.stream();
		} else if (isReplicatedExecution && req.payload == null && !req.package) {
			// Peer received a replicated deploy without a payload — read the tarball from
			// the replicated hdb_deployment row's payload_blob. Blob.stream() blocks on
			// in-flight BLOB_CHUNK writes until the chunks land. If the row never arrives
			// within the timeout, peer records a failure and origin sees it in peer_results.
			// The wait budget defaults to 120s but is overridable per-deploy via
			// `deployment_timeout` (ms) for clusters where the system-table channel is
			// heavily backlogged (harper-pro#402).
			const payloadTimeoutMs = coerceTimeoutMs(req.deployment_timeout, DEFAULT_AWAIT_ROW_TIMEOUT_MS);
			// One deadline covers both phases (row wait + blob content) so a slow row doesn't
			// double the peer's total worst-case wait — whatever's left of payloadTimeoutMs after
			// the row arrives is what the blob retry gets.
			const payloadDeadline = Date.now() + payloadTimeoutMs;
			const { payload_blob: payload } = await awaitDeploymentRow(req._deploymentId, { timeoutMs: payloadTimeoutMs });
			releasePayload = holdBlobFile(payload);
			// Blob content can stall independently of the row itself arriving (e.g. a
			// parked/declined blob send on the origin, harper-pro#403) — the header lands but
			// content bytes don't, and stream() gives up with a retryable 503 after
			// blobReadTimeout of no progress. Retry with backoff, bounded by the remaining
			// budget, so a transient stall doesn't fail the whole deploy (harper-pro incident,
			// 2026-07-16).
			extractionPayload = readPayloadBlobWithRetry(() => payload.stream(), {
				timeoutMs: Math.max(0, payloadDeadline - Date.now()),
			});
		}

		// Resolve credential references into concrete tokens for this node's npm pack/install
		// (a no-custody literal-token fallback passes through unchanged). On a peer running a
		// replicated deploy, the referenced hdb_secret row may arrive just behind the deploy op, so
		// allow a bounded grace period (same budget as the payload-row wait) for it to replicate in.
		let credentialsWaitMs = 0;
		if (isReplicatedExecution) {
			credentialsWaitMs = coerceTimeoutMs(req.deployment_timeout, DEFAULT_AWAIT_ROW_TIMEOUT_MS);
		}
		// Skipped for an activation, which runs no pack, clone or install: waiting for an hdb_secret row to
		// replicate in would only delay a swap that has nothing to authenticate to.
		const resolvedCredentials = isActivation
			? undefined
			: await resolveCredentials(req.credentials, req.project, {
					waitMs: credentialsWaitMs,
				});

		const application: any = new Application({
			name: req.project,
			payload: extractionPayload,
			packageIdentifier: req.package,
			install: {
				command: req.install_command,
				timeout: req.install_timeout,
				allowInstallScripts: req.install_allow_scripts,
			},
			// Tee each install line into both the capture buffer (for the thrown-error
			// fallback) and the SSE channel (when a caller is streaming). Peers have no
			// emitter, so their install output goes to the local logger and the buffer only.
			onInstallLine: (manager, stream, line) => {
				installCapture.push(manager, stream, line);
				if (emitter) emit('install', { manager, stream, line });
			},
			// Deploy credentials (already resolved above), used here for this node's npm pack/install:
			// registry entries via a transient .npmrc, git-host entries via the in-memory credential
			// socket the clone spawn talks to.
			credentials: resolvedCredentials,
			preview: req.preview,
		});
		// Reduce req.credentials to references only (never a token) before it can reach an error/log
		// path or replication: references are what peers resolve from their own replicated hdb_secret
		// copy; a no-custody literal token is dropped entirely (peers fall back to their fabric-injected
		// NPM_CONFIG_USERCONFIG, as before). This also fixes the prior success-only strip that leaked a
		// literal token on a prepare/load failure.
		if (credentialReferences.length) req.credentials = credentialReferences;
		else delete req.credentials;

		// Validated INSIDE preparation, between build and swap, so a component that installs cleanly but
		// throws at load never becomes live.
		//
		// Phase ORDER is unchanged for clients, but `prepare:done` means "candidate built", not "swap
		// committed" — so a later failure arrives after both phases reported success. The operation's error
		// is the authority on whether the deploy landed, not the phase stream.
		emit('phase', { phase: 'prepare', status: 'start' });
		let declaredRootConfig = null;
		const certification =
			mode !== 'stage' && (req.restart === true || req.restart === 'rolling')
				? loadRuntimeModule('components/canaryRollout').deployCertification({
						component: req.project,
						deploymentId: req.deployment_id ?? req._deploymentId,
						// A new isolated application's first worker is the one its rollout starts, held as the canary.
						eligible: (wasAbsent) =>
							(wasIsolated ?? initiallyIsolated) === (nowIsolated ?? initiallyIsolated) ||
							(wasAbsent && Boolean(nowIsolated ?? initiallyIsolated)),
						isolated: () => Boolean(nowIsolated ?? initiallyIsolated),
						scope: () => ((nowIsolated ?? initiallyIsolated) ? req.project : undefined),
					})
				: undefined;
		let certificationDecided = false;
		const endDrain =
			certification && !isMainThread
				? drainWhileDeploying(
						() => application.certificationArmed,
						() => certificationDecided,
						manageThreads.canaryVerdictTimeoutMs(),
						() => certification.interrupt()
					)
				: undefined;
		releaseRequester = async () => {
			try {
				if (application.certificationArmed) await certification.release();
			} finally {
				endDrain?.();
			}
		};
		await prepareApplication(application, {
			// `.deploy-staging/<artifactId>`. The public deployment id, so the id the caller was handed is
			// the id a later `deployment_id` request can name; an activation names the artifact's own id,
			// not the new row's.
			artifactId: req.deployment_id ?? req._deploymentId,
			mode,
			describeArtifact: () => ({
				rootConfig: declaredRootConfig,
				routing: declaredRouting,
				isolated: Boolean(nowIsolated),
			}),
			// The cap is the origin's: a peer makes live what the origin admitted. A revoked identity's preview is refused
			// on every node, a peer included, since only that node's fence orders its swap against disabling.
			aroundActivation:
				isReplicatedExecution && !componentGrant && !req.preview && !isActivation
					? undefined
					: (candidateDirPath, activate) =>
							admitPreviewActivation(
								req.project,
								candidateDirPath,
								activate,
								isReplicatedExecution && !componentGrant ? null : previewCap,
								undefined,
								componentGrant?.constraints?.preview === 'required' ? admitGrantPreview : undefined,
								previewCapName,
								Boolean(req.preview) || isActivation
							),
			admitIsolation: async (descriptor) => {
				env.initSync(true);
				wasIsolated = isIsolatedApplication(req.project);
				// A package artifact publishes its own root-config entry, and a payload artifact that set routing owns
				// those keys, so the recorded intent is what will be in force. Any other payload artifact owns no
				// `isolated` key, so the effective configuration is the only authority there — a saved `false` must
				// not admit past an isolation the operator set between the stage and this call. With no descriptor, the
				// release is already live and certified again, and publishes nothing either.
				nowIsolated = descriptor?.rootConfig || descriptor?.routing ? descriptor.isolated : wasIsolated;
				const published = descriptor?.rootConfig ?? descriptor?.routing;
				assertGrantConstraints(
					published
						? { isolated: nowIsolated, host: published.host, branchedDatabases: published.branchedDatabases }
						: currentRouting(nowIsolated)
				);
				await assertIsolationAdmission(nowIsolated);
				if (descriptor) recorder?.recordRouting(publishedRouting(descriptor.rootConfig, descriptor.routing));
			},
			beforePrepare: async () => {
				if (isActivation) return;
				env.initSync(true);
				wasIsolated = isIsolatedApplication(req.project);
				nowIsolated = requestedIsolation ?? wasIsolated;
				await assertIsolationAdmission(nowIsolated);
				if (!isReplicatedExecution && (req.package || ownsPayloadRouting)) req.isolated = nowIsolated;
				if (!req.package) {
					if (ownsPayloadRouting) declaredRouting = payloadRouting(req, nowIsolated);
					assertGrantConstraints(
						declaredRouting
							? {
									isolated: nowIsolated,
									host: declaredRouting.host,
									branchedDatabases: declaredRouting.branchedDatabases,
								}
							: currentRouting(nowIsolated)
					);
					recorder?.recordRouting(publishedRouting(null, declaredRouting));
					return;
				}
				assertGrantConstraints({ isolated: nowIsolated, host: req.host, branchedDatabases: req.branchedDatabases });
				const applicationConfig: any = { package: req.package };
				if (req.install_command || req.install_timeout || req.install_allow_scripts !== undefined) {
					applicationConfig.install = {
						command: req.install_command,
						timeout: req.install_timeout,
						allowInstallScripts: req.install_allow_scripts,
					};
				}
				if (req.urlPath !== undefined) applicationConfig.urlPath = req.urlPath;
				if (req.host !== undefined) applicationConfig.host = req.host;
				if (req.branchedDatabases !== undefined) applicationConfig.branchedDatabases = req.branchedDatabases;
				if (nowIsolated) applicationConfig.isolated = true;
				if (credentialReferences.length) applicationConfig.credentials = credentialReferences;
				declaredRootConfig = applicationConfig;
				recorder?.recordRouting(publishedRouting(declaredRootConfig));
			},
			validateCandidate: async (candidateDirPath) => {
				entryPointWarning = await missingEntryPointsWarning(req.project, candidateDirPath);
				if (entryPointWarning) emit('warning', { message: entryPointWarning });
				emit('phase', { phase: 'prepare', status: 'done' });
			},
			fingerprintInstall: !isActivation,
			certification,
		});
		releasePayload?.();
		releasePayload = undefined;
		// Nothing ran `validateCandidate`, which ends this phase.
		if (application.alreadyActive) emit('phase', { phase: 'prepare', status: 'done' });
		// A release already live here reaches admission without its descriptor.
		if (recorder && application.alreadyActive) {
			const routing = await releaseRoutingOf(application.dirPath, req.project, req.deployment_id);
			if (routing !== undefined) recorder.recordRouting(routing);
		}
		// Requested but not armed: no worker here could load it, its isolation moved, its tree is a link to its
		// source, or it was already live and decided.
		let certificationOutcome = certification ? 'unavailable' : 'not-requested';
		if (certification && application.certificationArmed) {
			// Nothing replicates before the canary decides, so a rejection stops the deploy on the origin.
			emit('phase', { phase: 'load', status: 'start' });
			const decision = (await certification.decision()) ?? {
				status: 'uncertified',
				reason: 'its certification closed before this deploy read it',
			};
			certificationDecided = true;
			emit('phase', { phase: 'load', status: 'done' });
			certificationOutcome = decision.status;
			if (decision.status === 'rejected' || decision.status === 'interrupted') {
				throw certificationFailure(application.name, req.deployment_id ?? req._deploymentId, decision, {
					onOrigin: !isReplicatedExecution,
				});
			}
		}
		if (recorder && application.installFingerprint) recorder.row.install_fingerprint = application.installFingerprint;
		// The build is certified on disk from here on, so every later failure — a peer result, or a rejection
		// thrown by the replication layer itself — still leaves an artifact this id can activate.
		if (mode === 'stage') stagedOnOrigin = true;
		const rollingRestart = req.restart === 'rolling';
		// if doing a rolling restart set restart to false so that other nodes don't also restart.
		req.restart = rollingRestart ? false : req.restart;
		// Peers only stage a certified rolling release, so none goes live before its turn in the activation job.
		const rollingActivation = rollingRestart && application.certificationArmed;
		if (rollingActivation) {
			delete req.restart;
			if (mode === 'deploy') req.activate = false;
		}
		// ProgressEmitter holds function listeners that can't survive the replication
		// channel's serialization; strip it unconditionally.
		delete req.progress;
		// req.credentials was already deleted immediately after the Application ctor (above) so the
		// token never reaches the replication channel or a peer's operation log; peers authenticate
		// against the private registry via their own fabric-injected NPM_CONFIG_USERCONFIG on reinstall.
		if (systemReplicated && recorder) {
			// The hdb_deployment row + payload_blob will reach peers via table replication,
			// so peers can look up the payload by deployment_id. Drop req.payload to keep
			// the operation body small (the operations channel has frame-size limits the
			// blob-replication channel doesn't share). _deploymentId is the handoff that
			// lets peers find the replicated row.
			delete req.payload;
		}
		// As each peer settles, update the origin row so observers polling get_deployment
		// see per-peer progress in real time rather than only at the aggregate end.
		// replicateOperation in harper-pro accepts an optional onPeerResult callback that
		// fires per peer; callers without the callback (older replicator) fall back to
		// the aggregate response.replicated below.
		const onPeerResult = recorder
			? (result) => {
					recorder.recordPeer(result);
					emit('peer', result);
				}
			: undefined;
		// Seal the recorder before the replicate phase so the row's terminal write (finish())
		// isn't part of the tight put burst that can commit out of order on a peer and revert
		// it (harperdb/harper#1170). onPeerResult/peer_results accumulate in memory and land in
		// finish()'s single write; live SSE 'peer' events still fire below.
		recorder?.seal();
		emit('phase', { phase: 'replicate', status: 'start' });
		// A rolling activation's peers already hold the artifact; the job activates it on each.
		let response: any =
			rollingActivation && mode === 'activate'
				? { message: '' }
				: await server.replication.replicateOperation(req, {
						onPeerResult,
						timeoutMs: peerDeployAnswerTimeoutMs(req),
					});
		emit('phase', { phase: 'replicate', status: 'done' });
		if (application.installFingerprint) response.install = application.installFingerprint;
		// Marked on the aggregate, which the recorder re-records below, so a peer's per-peer entry is replaced
		// rather than contradicted.
		const installDrift = recorder
			? markInstallComparisons(application.installFingerprint, response?.replicated)
			: undefined;
		if (installDrift) emit('warning', { message: installDrift });
		if (recorder && response?.replicated) {
			// Fallback path for replicators that don't honor onPeerResult: re-record the
			// aggregate. recordPeer's upsert-by-node-name semantics make this idempotent
			// when the per-peer callback already fired for these.
			recorder.recordPeers(response.replicated);
		}
		// The restart covers the workers that loaded the component or will load it. A shared application is loaded by
		// the pool; an isolated one restarts its own worker, and main adds the pool when a pool worker reported loading
		// it, as after an isolation flip. An already-live retry cannot know which workers loaded the previous release,
		// so it restarts them all.
		const restartScope = application.alreadyActive ? '*' : nowIsolated ? application.name : undefined;
		const { awaitRestart } = loadRuntimeModule('components/awaitRestart');
		// Main started this release's rollout at its commit; the origin only waits for it.
		const awaitCertifiedRollout = async () => {
			if (!isMainThread) return;
			const restart = await awaitRestart((onProgress) => certification.rollout(onProgress));
			logRestartOutcome(restart, `deploying ${application.name}`);
		};
		if (mode === 'stage') {
			// No restart and no restart-required flag: nothing about the running component changed. The
			// marker is what tells the origin which peers understood the request — see the confirmation
			// check below — and it is set on every node, origin included, since a peer returns this same
			// object as its operation response.
			response.staged = true;
			response.message = `Staged: ${application.name}`;
		} else if (application.certificationArmed && req.restart === true) {
			emit('phase', { phase: 'restart', status: 'start' });
			await awaitCertifiedRollout();
			emit('phase', { phase: 'restart', status: 'done' });
			response.message = `Successfully deployed: ${application.name}, restarting Harper`;
		} else if (rollingActivation) {
			emit('phase', { phase: 'restart', status: 'start' });
			await awaitCertifiedRollout();
			if (recorder && !req.ignore_replication_errors) assertPeersStaged(application.name, recorder, response);
			const serverUtilities = loadRuntimeModule('server/serverHelpers/serverUtilities');
			const jobResponse = await serverUtilities.executeJob({
				operation: 'restart_service',
				service: 'http',
				replicated: true,
				activate_deployment: {
					project: application.name,
					deployment_id: req.deployment_id ?? req._deploymentId,
					deployment_row: recorder?.deploymentId ?? req._deploymentId,
					nodes: mode === 'activate' ? undefined : confirmedStagingPeers(response?.replicated).map((peer) => peer.node),
				},
			});
			emit('phase', { phase: 'restart', status: 'done' });
			response.restartJobId = jobResponse.job_id;
			if (recorder) recorder.row.restart_job_id = jobResponse.job_id;
			response.message = `Successfully deployed: ${application.name}, activating it on each other node in turn`;
		} else if (req.restart === true) {
			emit('phase', { phase: 'restart', status: 'start' });
			// Workers not yet replaced keep serving the pre-deploy component set, and where the OS lets
			// replacements share a port they keep accepting connections for the whole rolling restart, so
			// a caller that reads success as "the component is live" can be served by a worker that has
			// never heard of it.
			const restart = await awaitRestart((onProgress) =>
				manageThreads.restartWorkers('http', undefined, undefined, onProgress, restartScope)
			);
			emit('phase', { phase: 'restart', status: 'done' });
			logRestartOutcome(restart, `deploying ${application.name}`);
			response.message = `Successfully deployed: ${application.name}, restarting Harper`;
		} else if (rollingRestart) {
			const serverUtilities = serverUtilitiesRuntimeModule;
			emit('phase', { phase: 'restart', status: 'start' });
			const jobResponse: any = await serverUtilities.executeJob({
				operation: 'restart_service',
				service: 'http',
				scope: manageThreads.encodeRestartScope(restartScope),
				scopeFallback:
					restartScope === undefined || restartScope === '*' ? undefined : manageThreads.encodeRestartScope(undefined),
				replicated: true,
			} as any);
			emit('phase', { phase: 'restart', status: 'done' });

			response.restartJobId = jobResponse.job_id;
			if (recorder) recorder.row.restart_job_id = jobResponse.job_id;
			response.message = `Successfully deployed: ${application.name}, restarting Harper`;
		} else {
			// Deployed without restarting: for a component that had no directory before this
			// deploy — genuinely new, never loaded — its routes cannot be live until Harper
			// restarts, so mark a restart as needed. This is the setter only; it does not itself
			// restart. It makes get_status report restartRequired:true and lets the REST
			// route-miss path surface the actionable "needs a restart" 404 for a freshly deployed,
			// never-loaded component (harper#674). Runs per-node: a peer applying the replicated
			// deploy checks its own local isNewComponent, since directory state (and therefore
			// whether the component was already active) can differ per node.
			//
			// An existing component's watched files are handled by Scope/EntryHandler. Package
			// metadata is deliberately outside most plugin globs, so compare it across the atomic
			// swap as well: a dependency or module-entry change also invalidates loaded code.
			const { requestRestartAfterDeploy } = requestRestartRuntimeModule;
			requestRestartAfterDeploy(
				application.isNewComponent,
				application.packageMetadataChanged,
				wasIsolated,
				nowIsolated
			);
			response.message = `Successfully deployed: ${application.name}`;
		}

		// Replication failures don't reject replicateOperation — they surface as 'failed'
		// entries in peer_results. By default, treat any failed peer as an overall deploy
		// failure so the operation returns a non-2xx status (and the CLI a non-zero exit
		// code). The component is already deployed — and, if requested, restarted — on this
		// origin node; the failure signals that one or more peers did not receive it. Pass
		// ignore_replication_errors: true for best-effort deploys to partially-available clusters.
		if (recorder && !req.ignore_replication_errors) {
			const failedPeers = recorder.getFailedPeers();
			if (failedPeers.length > 0) {
				const detail = failedPeers
					.map((peer) => `${peer.node ?? 'unknown'} (${(peer.error as any)?.message ?? 'unknown error'})`)
					.join(', ');
				const replicationError: any = new ServerError(
					`Component '${application.name}' was ${mode === 'stage' ? 'staged' : 'deployed'} on the origin node ` +
						`but failed to replicate to ${failedPeers.length} of ${recorder.row.peer_results.length} peer ` +
						`node(s): ${detail}. See deployment ${recorder.deploymentId} (get_deployment) for details, or ` +
						`pass ignore_replication_errors: true to treat replication failures as non-fatal.`
				);
				throw replicationError;
			}

			// A peer running a build that predates staged deploys accepts `activate: false` as an unknown
			// field and performs its ordinary deploy, so it is now serving a release the operator asked only
			// to stage. Nothing can prevent that — the operations channel carries no peer version or
			// capability — so the origin reports it, from the one signal that separates the two cases: a node
			// that staged says so in its response. Read from the raw aggregate, because the recorder's peer
			// normalization keeps only node/status/error.
			//
			// The wording stays at "did not confirm". An unreachable peer and one that dropped the request
			// look identical from here, and telling an operator those nodes went live would be a guess.
			if (mode === 'stage') {
				const unconfirmed = unconfirmedStagingPeers(response?.replicated);
				if (unconfirmed.length > 0) {
					const detail = unconfirmed.map((peer) => peer.node ?? 'unknown').join(', ');
					const unconfirmedError: any = new ServerError(
						`Component '${application.name}' was staged on the origin node, but ${unconfirmed.length} peer ` +
							`node(s) did not confirm staging: ${detail}. Either they are unreachable, or they run a build ` +
							`that predates staged deploys — which treats this request as an ordinary deploy, so the ` +
							`release is already serving there. Check those nodes before activating deployment ` +
							`${recorder.deploymentId}, or pass ignore_replication_errors: true to accept the difference.`
					);
					throw unconfirmedError;
				}
			}
		}

		if (recorder) {
			response.deployment_id = recorder.deploymentId;
			// Reclaim the payload tarball for large deploys: every peer has now installed from
			// the blob (replicateOperation resolved) and the origin no longer needs it. Dropping
			// the reference before finish() folds the null into the single terminal write, which
			// unlinks the file locally and replicates the null so peers drop their copies too.
			// Metadata (size, hash, event_log) is retained for the audit trail. Two guards keep
			// the tarball when it's still the artifact you'd debug or retry with: failed deploys
			// don't reach this branch, and a deploy that reached here only because
			// ignore_replication_errors masked failed peers keeps its payload for those peers.
			// Never for a stage: the artifact on disk is not yet a release anyone can re-derive, and retention
			// can evict it (it shares `deployment_stagingRetention_maxCount` with incidental dormant builds),
			// so dropping the tarball here is how a staged release becomes unrecoverable — no tree, no bytes,
			// and a row still reporting `staged`. An operator can still reclaim it deliberately with
			// delete_deployment_payload once they accept that.
			// A preview is redeployed on every push, so its payload goes whatever its size.
			const payloadSize = recorder.row.payload_size;
			const retentionMaxSize = req.preview ? 0 : getPayloadRetentionMaxSize();
			if (
				mode !== 'stage' &&
				typeof payloadSize === 'number' &&
				payloadSize > retentionMaxSize &&
				recorder.getFailedPeers().length === 0
			) {
				const freed = recorder.dropPayload();
				if (freed > 0) emit('payload_dropped', { payload_size: freed, max_size: retentionMaxSize });
			}
			emit('phase', { phase: mode === 'stage' ? 'staged' : 'success', status: 'done' });
			// The activation job ends a rolling deploy's record once each other node has taken the release, or not.
			await recorder.finish(mode === 'stage' ? 'staged' : rollingActivation ? 'rolling_out' : 'success');
			if (rollingActivation) response.status = 'rolling_out';
			if (mode === 'stage') {
				response.message =
					`Staged: ${application.name}. Deploy it with deploy_component ` + `deployment_id=${recorder.deploymentId}`;
			}
		}
		if (installDrift) response.message = `${response.message} ${installDrift}`;
		if (entryPointWarning) response.message = `${response.message} ${entryPointWarning}`;
		if (mode !== 'stage') response.certification = certificationOutcome;
		return response;
	} catch (err) {
		// Pack phase, install output tail, and deployment_id into http_resp_msg so the
		// Fastify error handler forwards them verbatim (it does when http_resp_msg is an
		// object). Non-SSE callers see structured failure detail; SSE callers already
		// got the same data live via emit('error', ...) below.
		const capture = installCapture.snapshot();
		const phase = recorder?.row.phase;
		const baseMessage = err?.message ?? String(err);
		const structured: any = { error: baseMessage };
		if (phase) structured.phase = phase;
		if (capture.lines.length > 0) structured.install_output = capture;
		if (recorder?.deploymentId) structured.deployment_id = recorder.deploymentId;
		// Surface failed peer outcomes so callers see which nodes the deploy did not reach
		// without a second get_deployment round-trip. Populated for replication failures (the
		// throw above) and any other failure that occurred after peers reported. Carried on
		// both the structured non-SSE body and the SSE 'error' event below so the two transports
		// stay symmetric (the CLI uses SSE for deploy_component).
		const failedPeers = recorder?.getFailedPeers() ?? [];
		if (failedPeers.length > 0) structured.failed_peers = failedPeers;
		if (err?.certification) structured.certification = err.certification;

		// Wrap as a ServerError so the Fastify error handler picks a 500 by default; preserve
		// an upstream statusCode (e.g. a ClientError from payload validation) if present.
		const outErr: any = new ServerError(baseMessage, err?.statusCode);
		outErr.http_resp_msg = structured;

		emit('error', {
			message: baseMessage,
			code: outErr?.statusCode ?? err?.code,
			phase,
			install_output: capture.lines.length > 0 ? capture : undefined,
			deployment_id: recorder?.deploymentId,
			failed_peers: failedPeers.length > 0 ? failedPeers : undefined,
			certification: err?.certification,
		});
		// Record the terminal failure, but never let a finish() write error (full disk, lock,
		// dropped system table) mask the actual deploy failure — outErr carries the phase,
		// install output, and failed_peers the caller needs.
		if (recorder) {
			try {
				await recorder.finish(stagedOnOrigin ? 'staged' : 'failed', err);
			} catch (finishErr) {
				log.warn('Failed to record deployment failure row', finishErr);
			}
			// After the finish, so the failure just recorded counts as the project's newest and is kept.
			if (!stagedOnOrigin) void sweepFailedPayloads({ project: req.project });
		}
		throw outErr;
	} finally {
		releasePayload?.();
		// A worker that asked for its own restart answers, or fails, before main replaces it.
		await releaseRequester?.();
	}
}

/**
 * Every routing key a payload deploy owns once it sets any: what it sets, else what the entry holds now, `null`
 * where neither has one. Owning all of them is what lets a restore of this release put back the routing it
 * replaced, as a package release's whole entry does.
 */
function payloadRouting(req, nowIsolated) {
	const entry = readRootConfigEntry(req.project);
	const current: Record<string, any> = entry && typeof entry === 'object' ? entry : {};
	return {
		host: req.host ?? current.host ?? null,
		urlPath: req.urlPath ?? current.urlPath ?? null,
		isolated: nowIsolated ? true : null,
		branchedDatabases: req.branchedDatabases ?? current.branchedDatabases ?? null,
	};
}

/**
 * Peers that did not answer a stage with `staged: true` — either unreachable, or running a build that
 * predates staged deploys and therefore treated the request as an ordinary deploy.
 *
 * Split out from the caller so it can be tested without a cluster: this is the only safety net for the
 * mixed-version hazard #2315 records as accepted, and a regression in it fails silently. The entry shape
 * belongs to harper-pro's replicator rather than this repo — `normalizePeerResult` already tolerates more
 * than one — so the marker is read flat or from a wrapped body; assuming flat would report every peer in a
 * fully-upgraded cluster as unconfirmed.
 */
function isConfirmedStaging(peer) {
	return peer?.staged === true || peer?.value?.staged === true || peer?.body?.staged === true;
}

function unconfirmedStagingPeers(replicated?: any) {
	if (!Array.isArray(replicated)) return [];
	return replicated.filter((peer) => peer && !isConfirmedStaging(peer));
}

function confirmedStagingPeers(replicated) {
	return Array.isArray(replicated) ? replicated.filter((peer) => peer && isConfirmedStaging(peer)) : [];
}

/** Before a rolling activation starts: every peer it will activate must hold the staged release. */
function assertPeersStaged(component, recorder, response) {
	const unconfirmed = unconfirmedStagingPeers(response?.replicated);
	if (unconfirmed.length === 0) return;
	throw new ServerError(
		`Component '${component}' was deployed on the origin node, but ${unconfirmed.length} peer node(s) did not ` +
			`confirm staging it: ${unconfirmed.map((peer) => peer.node ?? 'unknown').join(', ')}. Nothing was activated ` +
			`on any peer. Activate deployment ${recorder.deploymentId} on the others with deploy_component ` +
			`deployment_id once they are reachable, or pass ignore_replication_errors: true to activate only the peers ` +
			`that staged it.`
	);
}

/**
 * A restart retires a worker answering a decided release's deploy only once that deploy has answered, so this drain
 * holds a deploy whose release is not decided yet. It waits so long as a canary may take, since what decides the
 * release may be a rollout queued behind the restart retiring this worker. Then it has main decide the release
 * interrupted, and the deploy answers that. Like every drain, it ends at the shutdown ceiling. Returns what ends the
 * wait.
 */
function drainWhileDeploying(
	isDeploying,
	isDecided = () => true,
	undecidedBoundMs = Infinity,
	interruptUndecided = async () => false
) {
	const { registerShutdownDrain } = loadRuntimeModule('components/shutdownDrain');
	const answered = Promise.withResolvers<void>();
	const unregister = registerShutdownDrain({
		hasWork: () => Boolean(isDeploying()),
		drain: (deadlineMs) => {
			if (!isDeploying()) return Promise.resolve();
			let timer;
			let bound;
			const deadline = new Promise((resolve) => {
				timer = setTimeout(resolve, Math.max(0, deadlineMs - Date.now()));
				timer.unref();
			});
			const undecided = new Promise<void>((resolve) => {
				if (!Number.isFinite(undecidedBoundMs)) return;
				bound = setTimeout(async () => {
					if (isDecided()) return;
					// Decided as interrupted, the release is restored and the deploy answers that, which ends this wait.
					if (await interruptUndecided()) {
						log.warn(
							`Interrupted the certification of this worker's deploy: its release was not decided within ` +
								`${undecidedBoundMs}ms of this worker's retirement`
						);
						return;
					}
					if (isDecided()) return;
					log.warn(
						`Not holding this worker's shutdown any longer: its deploy's release was not decided within ` +
							`${undecidedBoundMs}ms, so that deploy will not answer`
					);
					resolve();
				}, undecidedBoundMs);
				bound.unref();
			});
			return Promise.race([answered.promise, deadline, undecided]).finally(() => {
				clearTimeout(timer);
				clearTimeout(bound);
			});
		},
	});
	return () => {
		answered.resolve();
		unregister();
	};
}

/** A release its canary refused, as the deploy reports it; the fields ride the error to every transport. */
function certificationFailure(component, deploymentId, decision, { onOrigin }) {
	const outcome =
		decision.status === 'interrupted'
			? `could not be certified: ${decision.reason}`
			: `failed to load in its canary worker: ${decision.reason}`;
	const remedy = decision.restored
		? `Deployment ${decision.restored}, the release it replaced, is live again. `
		: decision.failedClosed
			? `There was no earlier release to restore, so ${component} is failed closed on this node until it is deployed ` +
				`again. `
			: '';
	const retry = `Deploy a fix, or activate deployment ${deploymentId} again once the cause is fixed.`;
	const error: ClientError & { certification?: unknown } = new ClientError(
		`${component} was not deployed${onOrigin ? '' : ' on this node'}: release ${deploymentId} ${outcome}. ${remedy}` +
			`${onOrigin ? 'No other node received it. ' : ''}${retry}`,
		HTTP_STATUS_CODES.BAD_REQUEST
	);
	error.certification = {
		status: decision.status,
		reason: decision.reason,
		failures: decision.failures,
		restored: decision.restored ?? null,
		failed_closed: Boolean(decision.failedClosed),
	};
	return error;
}

/** The fingerprint is read flat or from a wrapped body, as `unconfirmedStagingPeers` reads its marker. */
function markInstallComparisons(ownFingerprint?: any, replicated?: any) {
	if (!ownFingerprint || !Array.isArray(replicated)) return undefined;
	const peers: any = [];
	for (const peer of replicated) {
		if (!peer || typeof peer !== 'object') continue;
		const comparison = compareInstallFingerprints(
			ownFingerprint,
			peer.install ?? peer.value?.install ?? peer.body?.install
		);
		peer.install_matches = comparison.matches;
		peer.install_differs = comparison.differs;
		peers.push({ node: peer.node ?? peer.name ?? peer.hostname ?? null, comparison });
	}
	return describeInstallDrift(peers);
}

// Ring buffer of install stdout/stderr lines, capped by both line count and bytes so
// a chatty install can't unbounded-grow the error response. snapshot() reports whether
// the head was dropped so callers can flag truncation.
function createInstallCapture(maxLines: any = 200, maxBytes: any = 16 * 1024) {
	const lines: any = [];
	let bytes = 0;
	let dropped = 0;
	return {
		push(manager, stream, line) {
			const entry: any = { manager, stream, line };
			const size = (line?.length ?? 0) + (stream?.length ?? 0) + (manager?.length ?? 0);
			lines.push(entry);
			bytes += size;
			while (lines.length > 0 && (lines.length > maxLines || bytes > maxBytes)) {
				const evicted = lines.shift();
				bytes -= (evicted.line?.length ?? 0) + (evicted.stream?.length ?? 0) + (evicted.manager?.length ?? 0);
				dropped += 1;
			}
		},
		snapshot() {
			return { lines: lines.slice(), truncated: dropped > 0, dropped_lines: dropped };
		},
	};
}

/**
 * Returns true when the `system` database is configured to replicate from this node.
 * Mirrors the gate `shouldReplicateFromNode` applies for `REPLICATION_DATABASES` (in
 * replication/knownNodes.ts) at the database level. We intentionally do NOT consult
 * peer nodes' configs — handling partial system-replication across an asymmetric
 * cluster is out of scope here; the origin's local view is the canonical signal for
 * whether the payload-via-row path is viable on this node.
 *
 * Treats an unset or wildcard ('*') config as "all databases replicate" (Harper's
 * default), and an array as a strict allowlist where `system` must appear by name
 * (either as a plain string or as `{name: 'system', ...}`).
 */
function isSystemDatabaseReplicated() {
	const databaseReplications = env.get(hdbTerms.CONFIG_PARAMS.REPLICATION_DATABASES);
	// Unset → Harper's default: all databases replicate.
	if (!databaseReplications) return true;
	// Wildcard.
	if (databaseReplications === '*') return true;
	// Single database name (string, not '*'): only THAT database replicates.
	if (typeof databaseReplications === 'string') return databaseReplications === hdbTerms.SYSTEM_SCHEMA_NAME;
	// Array allowlist: 'system' must appear by name (string entry or {name: 'system'} object).
	if (Array.isArray(databaseReplications)) {
		return databaseReplications.some((entry) =>
			typeof entry === 'string' ? entry === hdbTerms.SYSTEM_SCHEMA_NAME : entry?.name === hdbTerms.SYSTEM_SCHEMA_NAME
		);
	}
	// Unknown shape — be conservative and assume not replicated rather than risking a
	// strip that strands peers.
	return false;
}

/**
 * Gets a JSON directory tree of the components dir and all nested files/folders
 * @returns {Promise<*>}
 */
async function getComponents(req) {
	// Recursive function that will traverse the components dir and build json
	// directory tree as it goes.
	const rootConfig = configUtils.getConfiguration();
	const componentsRoot = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const walkDir = async (dir, result) => {
		try {
			const list = await fs.readdir(dir, { withFileTypes: true });
			for (let item of list) {
				const itemName = item.name;
				// Deny-list, not a dot-prefix skip: component CONTENTS legitimately include dot-files
				// (`.aiignore`, `.env.example`) that callers expect to see, so only Harper's own
				// bookkeeping is excluded by name: its directories, and each component's provenance marker.
				if (
					itemName === 'node_modules' ||
					itemName === ASIDE_STAGING_DIR ||
					itemName === DEPLOY_STAGING_DIR ||
					itemName === COMPONENT_PREPARATION_LOCK_DIR ||
					(itemName === DEPLOYMENT_PROVENANCE_FILE && path.dirname(dir) === componentsRoot)
				)
					continue;
				const itemPath = path.join(dir, itemName);
				if (item.isDirectory() || item.isSymbolicLink()) {
					let res: any = {
						name: itemName,
						entries: [],
					};
					result.entries.push(res);
					await walkDir(itemPath, res);
				} else {
					const stats = await fs.stat(itemPath);
					const res: any = {
						name: path.basename(itemName),
						mtime: stats.mtime,
						size: stats.size,
					};
					// Flag protected .env files so editors know their contents are masked by
					// get_component_file and only editable via set_env_value. Template files
					// (.env.example / .sample / .template) are not secret, so they are left alone.
					if (isProtectedEnvFile(itemName)) res.protected = true;
					result.entries.push(res);
				}
			}
			return result;
		} catch (error) {
			log.warn('Error loading package', error);
			return { error: error.toString(), entries: [] };
		}
	};

	const results = await walkDir(componentsRoot, {
		name: componentsRoot.split(path.sep).slice(-1).pop(),
		entries: [],
	});
	const componentGrant = componentGrantOf(req?.hdb_user);
	if (componentGrant)
		results.entries = results.entries.filter((entry) => grantCoversComponent(componentGrant, entry.name));
	const { getUnsatisfiedEnv } = componentSecretsRuntimeModule;
	await Promise.all(
		results.entries.map(async (entry) => {
			const preview = await readDeploymentPreview(path.join(componentsRoot, entry.name), entry.name);
			if (preview) entry.preview = preview;
		})
	);
	for (let entry of results.entries) {
		// Declared-but-unsatisfied `env:` expectations (#1550) — metadata only (name, description,
		// required, reason, tier), never values — so Studio/deploy output can render configure-me.
		const unsatisfiedEnv = getUnsatisfiedEnv(entry.name);
		if (unsatisfiedEnv.length > 0) entry.unsatisfiedEnv = unsatisfiedEnv;
		const componentConfig = rootConfig?.[entry.name];
		if (!componentConfig || typeof componentConfig !== 'object') continue;
		if (componentConfig.package) {
			entry.package =
				req?.hdb_user?.role?.permission?.super_user || typeof componentConfig.package !== 'string'
					? componentConfig.package
					: redactUrlCredentials(componentConfig.package);
		}
		if (componentConfig.urlPath) entry.urlPath = componentConfig.urlPath;
		if (componentConfig.host) entry.host = componentConfig.host;
		if (componentConfig.loadComponent) entry.loadComponent = componentConfig.loadComponent;
	}

	const { internal: statusInternal } = indexRuntimeModule;
	let consolidatedStatuses;

	try {
		consolidatedStatuses = await statusInternal.ComponentStatusRegistry.getAggregatedFromAllThreads(
			statusInternal.componentStatusRegistry
		);
	} catch (error) {
		// If we can't get status from threads, continue with unknown statuses
		log.debug(`Failed to get component status from threads: ${error.message}`);
	}

	for (const component of results.entries) {
		const liveDeploymentId = await liveDeploymentIdOf(componentsRoot, component.name).catch(() => undefined);
		if (liveDeploymentId) component.deployment_id = liveDeploymentId;
		const deployment = await deploymentOfLiveRelease(component.name, liveDeploymentId).catch((error) => {
			log.debug(`Failed to read the deployment record of ${component.name} for get_components: ${error?.message}`);
			return undefined;
		});
		if (deployment?.completed_at != null) component.deployed_at = deployment.completed_at;
		try {
			const { loadedAt, ...status } = await statusInternal.componentStatusRegistry.getAggregatedStatusFor(
				component.name,
				consolidatedStatuses
			);
			component.status = status;
			if (loadedAt !== undefined) component.restarted_at = loadedAt;
		} catch (error) {
			log.debug(`Failed to get aggregated status for component ${component.name}: ${error.message}`);
			component.status = {
				status: 'unknown',
				message: 'Failed to retrieve component status',
				lastChecked: { workers: {} },
			};
		}
	}
	return results;
}

/**
 * Gets the contents of a component file
 * @param req
 * @returns {Promise<*>}
 */
const DEFAULT_COMPONENT_FILE_MAX_SIZE = 5 * 1024 * 1024; // 5 MB

// Deploys whose payload exceeds this size have their payload_blob dropped after a successful
// deploy (see deployComponent). The metadata is retained; only the tarball bytes are reclaimed.
// Configurable via deployment_payloadRetention_maxSize; set it very high to retain all payloads.
const DEFAULT_PAYLOAD_RETENTION_MAX_SIZE = 10 * 1024 * 1024; // 10 MiB

function getPayloadRetentionMaxSize() {
	const configured = configUtils.getConfigValue(hdbTerms.CONFIG_PARAMS.DEPLOYMENT_PAYLOADRETENTION_MAXSIZE);
	// Only a number or a numeric string is a valid threshold. Reject everything else (unset,
	// boolean, array, blank/whitespace string) and fall back to the default — otherwise Number()
	// coercion would turn `true`→1, `false`/``/`[]`→0 into an aggressive always-/near-always-drop.
	if (typeof configured !== 'number' && typeof configured !== 'string') return DEFAULT_PAYLOAD_RETENTION_MAX_SIZE;
	if (typeof configured === 'string' && configured.trim() === '') return DEFAULT_PAYLOAD_RETENTION_MAX_SIZE;
	const parsed = Number(configured);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_PAYLOAD_RETENTION_MAX_SIZE;
}

async function getComponentFile(req?: any) {
	const validation = validator.getComponentFileValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	const compRoot = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const filePath = path.join(compRoot, req.project, req.file);
	const options = req.encoding ? { encoding: req.encoding } : { encoding: 'utf8' };
	const configuredMax = configUtils.getConfigValue(hdbTerms.CONFIG_PARAMS.OPERATIONSAPI_COMPONENTFILE_MAXSIZE);
	const maxSize =
		Number.isFinite(+configuredMax) && +configuredMax > 0 ? +configuredMax : DEFAULT_COMPONENT_FILE_MAX_SIZE;

	try {
		const stats = await fs.stat(filePath);
		if (stats.size > maxSize) {
			throw handleHDBError(
				new Error(HDB_ERROR_MSGS.COMPONENT_FILE_TOO_LARGE(stats.size, maxSize)),
				HDB_ERROR_MSGS.COMPONENT_FILE_TOO_LARGE(stats.size, maxSize),
				HTTP_STATUS_CODES.CONTENT_TOO_LARGE
			);
		}
		// Protected .env files expose the key names (and a value-free masked rendering) but never
		// the secret values. Template files (.env.example etc.) fall through and are read verbatim.
		if (isProtectedEnvFile(req.file)) {
			const keys = parseEnvKeys(await fs.readFile(filePath, 'utf8'));
			return {
				protected: true,
				keys,
				message: renderMaskedEnv(keys),
				size: stats.size,
				birthtime: stats.birthtime,
				mtime: stats.mtime,
			};
		}
		return {
			message: await fs.readFile(filePath, options),
			size: stats.size,
			birthtime: stats.birthtime,
			mtime: stats.mtime,
		};
	} catch (err) {
		if (err.code === hdbTerms.NODE_ERROR_CODES.ENOENT) {
			throw new Error(`Component file not found '${path.join(req.project, req.file)}'`);
		}
		throw err;
	}
}

/**
 * Used to update or create a component file
 * @param req
 * @returns {Promise<{message:string}>}
 */
async function setComponentFile(req?: any) {
	const validation = validator.setComponentFileValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	const options = req.encoding ? { encoding: req.encoding } : { encoding: 'utf8' };
	const pathToComp = path.join(configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT), req.project, req.file);
	if (req.payload !== undefined) {
		await fs.ensureFile(pathToComp);
		await fs.outputFile(pathToComp, req.payload, options);
	} else {
		await fs.ensureDir(pathToComp);
	}
	let response: any = await server.replication.replicateOperation(req);
	response.message = `Successfully set component: ` + req.file;
	return response;
}

/**
 * Resolve the absolute path of a project's env file (defaulting to `.env`) and confirm it is one.
 * @param req
 * @returns {{file:string, filePath:string}}
 */
function resolveEnvFilePath(req?: any) {
	const file = req.file || '.env';
	if (!isEnvFile(file)) {
		const msg = `'${file}' is not a .env file`;
		throw handleHDBError(new Error(msg), msg, HTTP_STATUS_CODES.BAD_REQUEST);
	}
	const compRoot = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	return { file, filePath: path.join(compRoot, req.project, file) };
}

/**
 * List the key names of a project's .env file. Never returns the secret values.
 * @param req
 * @returns {Promise<{file:string, keys:string[], size:number, mtime:Date}>}
 */
async function getEnvKeys(req?: any) {
	const validation = validator.getEnvKeysValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	const { file, filePath } = resolveEnvFilePath(req);
	try {
		const [contents, stats] = await Promise.all([fs.readFile(filePath, 'utf8'), fs.stat(filePath)]);
		return { file, keys: parseEnvKeys(contents), size: stats.size, mtime: stats.mtime };
	} catch (err) {
		if (err.code === hdbTerms.NODE_ERROR_CODES.ENOENT) {
			throw new Error(`Component file not found '${path.join(req.project, file)}'`);
		}
		throw err;
	}
}

/**
 * Set one (`key` + `value`) or many (`values`) entries in a project's .env file, preserving all
 * other keys, comments and formatting. Creates the file if it does not exist. Never echoes values.
 * @param req
 * @returns {Promise<{message:string, keys:string[]}>}
 */
async function setEnvValue(req?: any) {
	const validation = validator.setEnvValueValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	const { file, filePath } = resolveEnvFilePath(req);
	const updates = req.values ?? { [req.key]: req.value };

	let existing = '';
	try {
		existing = await fs.readFile(filePath, 'utf8');
	} catch (err) {
		if (err.code !== hdbTerms.NODE_ERROR_CODES.ENOENT) throw err;
	}

	let updated;
	try {
		updated = upsertEnvValues(existing, updates);
	} catch (err) {
		throw handleHDBError(err, err.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}
	await fs.outputFile(filePath, updated, 'utf8');

	const response: any = await server.replication.replicateOperation(req);
	response.message = `Successfully set env value(s) in ${file}`;
	response.keys = parseEnvKeys(updated);
	return response;
}

/**
 * Remove one (`key`) or many (`keys`) entries from a project's .env file, leaving the rest intact.
 * @param req
 * @returns {Promise<{message:string, keys:string[]}>}
 */
async function deleteEnvValue(req?: any) {
	const validation = validator.deleteEnvValueValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	const { file, filePath } = resolveEnvFilePath(req);
	const keysToRemove = req.keys ?? [req.key];

	let existing;
	try {
		existing = await fs.readFile(filePath, 'utf8');
	} catch (err) {
		if (err.code === hdbTerms.NODE_ERROR_CODES.ENOENT) {
			throw new Error(`Component file not found '${path.join(req.project, file)}'`);
		}
		throw err;
	}

	const updated = removeEnvKeys(existing, keysToRemove);
	await fs.outputFile(filePath, updated, 'utf8');

	const response: any = await server.replication.replicateOperation(req);
	response.message = `Successfully deleted env value(s) from ${file}`;
	response.keys = parseEnvKeys(updated);
	return response;
}

const DROP_START_BUDGET_MS = DROP_COMPONENT_LOCK_TIMEOUT_MS + DROP_ANSWER_MARGIN_MS;

/** How long a drop may take on one node: its wait to start, a restart, and a dedicated worker's drain. */
function dropAnswerTimeoutMs() {
	const { RESTART_WAIT_CEILING_MS } = awaitRestartRuntimeModule;
	const { getShutdownDrainCeilingMs } = loadRuntimeModule('components/shutdownDrain');
	return Math.min(
		DROP_START_BUDGET_MS + RESTART_WAIT_CEILING_MS + getShutdownDrainCeilingMs() + DROP_ANSWER_MARGIN_MS,
		hdbTerms.MAX_SET_TIMEOUT_MS
	);
}

/**
 * Each peer's outcome in the per-node shape, beside whatever else its answer carried; `null` where it did not say. The
 * answer is read flat or from a wrapped body, as `isConfirmedStaging` reads it.
 */
function dropPeerResults(replicated) {
	return replicated.map((peer) => {
		const said = (field) => peer?.[field] ?? peer?.value?.[field] ?? peer?.body?.[field] ?? null;
		return {
			...peer,
			node: peer?.node,
			componentRemoved: said('componentRemoved'),
			workerStopped: said('workerStopped'),
			branchesRemoved: said('branchesRemoved'),
			error: peer?.status === 'failed' ? (peer.reason ?? 'failed') : said('error'),
		};
	});
}

async function replicateDrop(req) {
	const response = await server.replication.replicateOperation(req, { timeoutMs: dropAnswerTimeoutMs() });
	if (response.replicated) response.replicated = dropPeerResults(response.replicated);
	return response;
}

function nodeOutcome(componentRemoved) {
	const { getThisNodeName } = loadRuntimeModule('server/nodeName');
	return { node: getThisNodeName(), componentRemoved, workerStopped: false, branchesRemoved: false };
}

/**
 * Deletes a component, or one file of it
 * @param req
 * @returns {Promise<{message:string}>}
 */
async function dropComponent(req?: any) {
	const validation = validator.dropComponentFileValidator(req);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}
	if (req.file) return dropComponentFile(req);
	if (isMainThread) return dropApplication(req);
	try {
		return await manageThreads.requestFromMainThread(
			hdbTerms.ITC_EVENT_TYPES.DROP_COMPONENT_REQUEST,
			{
				operation: req.operation,
				project: req.project,
				restart: req.restart,
				keepBranches: req.keepBranches,
				ifDeploymentId: req.ifDeploymentId,
				replicated: req.replicated,
				startBy: Date.now() + DROP_START_BUDGET_MS,
			},
			Math.min(2 * dropAnswerTimeoutMs(), hdbTerms.MAX_SET_TIMEOUT_MS)
		);
	} catch (error) {
		// Errors render by constructor name, so another class is rebuilt as one that carries its name.
		const name = error.errorName ?? 'Error';
		const ErrorClass = { ClientError, ServerError }[name] ?? { [name]: class extends Error {} }[name];
		const rebuilt = new ErrorClass(error.message, error.statusCode);
		if (rebuilt.statusCode === undefined && error.statusCode !== undefined) rebuilt.statusCode = error.statusCode;
		if (error.code !== undefined) rebuilt.code = error.code;
		throw rebuilt;
	}
}

/**
 * A whole-component drop, on the main thread under the component's lock. A component this node does not have is
 * dropped by doing nothing, and nothing restarts. An isolated application's dedicated worker is stopped whatever
 * `restart` says, a leftover one included, and the shared workers restart only when asked and only when they may hold
 * it. Its branched databases go last, once nothing holds them, and are recorded as owed before anything is removed, so
 * `retryPendingBranchRemovals` finishes a removal this drop could not. One that declares them, or that a thread may
 * hold, is recorded with none on disk too, since a load still running there can create the first after this drop looked.
 * `answerEarly` answers a worker that asked for this before a step that stops it; `null` in an answer means not known
 * yet.
 */
async function dropApplication(request, requester?: any, answerEarly?: any) {
	// the asker's own deadline, on its own clock: never sent to a peer
	const { startBy, ...req } = request;
	const { project } = req;
	const componentPath = path.join(configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT), project);
	const {
		applicationHasBranchStorage,
		clearPendingBranchRemoval,
		recordPendingBranchRemoval,
		removeBranchesForApplication,
	} = branchDatabaseRuntimeModule;
	let response;
	try {
		await withComponentPreparationLock(
			componentPath,
			async () => {
				// Past this, the worker that asked could give up before the drop finished, and report it not dropped.
				if (startBy !== undefined && Date.now() > startBy) {
					throw new ServerError(
						`Did not drop ${project}: it waited for the component lock past the time it had to start`
					);
				}
				await assertNotCertifying(componentPath, project);
				// Each node compares its own live release, so a peer that already has a newer one keeps it.
				if (
					req.ifDeploymentId !== undefined &&
					(await readDeploymentProvenance(componentPath, project)) !== req.ifDeploymentId
				) {
					response = {
						...nodeOutcome(false),
						message: `Did not drop ${project}: its live release is not deployment ${req.ifDeploymentId}`,
					};
					return;
				}
				const present = (await fs.pathExists(componentPath)) || hasRootConfigEntry(project);
				// a worker left running by a drop that failed after it removed the entry still counts
				const running = (await manageThreads.getRunningIsolatedApplications()).includes(project);
				const isolated = configuredIsolated(project) || running;
				const poolMayHold = manageThreads.poolMayHold(project);
				const mainServes = await mainServesApplication(project);
				const hadWorker = manageThreads.workersForApplication(project).length > 0;
				const restartsPool = present && req.restart === true && (!isolated || poolMayHold);
				const keep = req.keepBranches === true;
				let branched = applicationHasBranchStorage(project);
				if (keep) await clearPendingBranchRemoval(project);
				else if (branched || declaresBranches(project)) recordPendingBranchRemoval(project);
				else if (poolMayHold || hadWorker || mainServes) {
					try {
						recordPendingBranchRemoval(project);
					} catch (error) {
						// speculative, so a full disk does not stop the drop of an application that declares no branches
						log.warn(`Could not record a removal in case a load of ${project} still creates a fork`, error);
					}
				}
				if (present) await removeApplication(project, componentPath);
				// a worker still loading it can have created one since
				if (!branched && applicationHasBranchStorage(project)) {
					branched = true;
					if (!keep) {
						try {
							recordPendingBranchRemoval(project);
						} catch (error) {
							throw new Error(
								`Dropped ${project}, but could not record the removal its branched database storage is owed: ` +
									`${error.message}. Drop it again to retry.`
							);
						}
					}
				}
				let retained;
				if (branched && keep) retained = 'keepBranches';
				else if (branched && mainServes) retained = 'serving';
				else if (branched && ((present && !isolated) || poolMayHold) && !restartsPool) retained = 'loaded';
				const outcome = nodeOutcome(present);
				let message = present
					? `Successfully dropped: ${project}${restartsPool ? ', restarting Harper' : ''}`
					: `Successfully dropped: ${project}, which was not on this node`;
				if (retained) message += BRANCH_STORAGE_RETAINED[retained];
				const answerBeforeStop = (known?: any) =>
					answerEarly?.({ ...response, branchesRemoved: branched && !retained ? null : false, ...known });

				response = Object.assign(await replicateDrop(req), outcome, { message });
				if (isolated && (present || running)) {
					if (requester?.application === project) answerBeforeStop({ workerStopped: null });
					await manageThreads.reconcileIsolatedApplication(project);
					response.workerStopped = hadWorker && manageThreads.workersForApplication(project).length === 0;
				}
				let restart;
				if (restartsPool) {
					if (requester?.name === hdbTerms.THREAD_TYPES.HTTP && !requester.application) answerBeforeStop();
					const { awaitRestart } = awaitRestartRuntimeModule;
					restart = await awaitRestart((onProgress) =>
						manageThreads.restartWorkers('http', undefined, undefined, onProgress, undefined)
					);
					logRestartOutcome(restart, `dropping ${project}`);
				}
				if (!branched || retained) return;
				if (restart && (!restart.completed || restart.workersKeptOnOldCode)) {
					log.warn(`Branched database storage of ${project} was left in place: the restart did not complete`);
					response.message += BRANCH_STORAGE_RETAINED.restart;
					return;
				}
				try {
					await removeBranchesForApplication(project);
				} catch (error) {
					log.error(`Branched database storage of ${project} could not be removed`, error);
					throw new Error(
						`Successfully dropped: ${project}, but its branched database storage could not be removed and was left ` +
							`in place: ${error.message}. Harper retries removing it until it succeeds.`
					);
				}
				response.branchesRemoved = true;
			},
			componentDropLockOptions(project)
		);
	} finally {
		void retryPendingBranchRemovals();
	}
	return response;
}

const BRANCH_REMOVAL_RETRY_FIRST_MS = 60_000;
const BRANCH_REMOVAL_RETRY_MAX_MS = 60 * 60_000;
let branchRemovalRetryFirstMs = BRANCH_REMOVAL_RETRY_FIRST_MS;
let branchRemovalRetryDelayMs = BRANCH_REMOVAL_RETRY_FIRST_MS;
let branchRemovalRetryTimer: NodeJS.Timeout | undefined;
let branchRemovalPass: Promise<void> | undefined;
let branchRemovalPassRunning = false;
let branchRemovalPassRequested = false;
let workerReleasesWatched = false;

/**
 * Finish the branch removals drops on this node recorded as owed and could not complete: after every whole-component
 * drop, once a start has settled its components and its workers have reported what they loaded, and while one that a
 * later pass can finish remains, on a backoff timer and whenever a worker exits or reports what it loaded. One
 * application at a time, under its component lock, which a pass does not wait for. A request during a pass runs one
 * more, so a debt recorded after the listing is not missed. A worker's exit or report wakes a pass only while the timer
 * is armed or a pass is running, so a debt that one could unblock has to leave the timer armed.
 */
function retryPendingBranchRemovals(): Promise<void> {
	if (!workerReleasesWatched) {
		workerReleasesWatched = true;
		manageThreads.onWorkerRelease(() => {
			if (manageThreads.isProcessShuttingDown()) return;
			if (branchRemovalRetryTimer || branchRemovalPassRunning) void retryPendingBranchRemovals();
		});
	}
	branchRemovalPassRequested = true;
	if (!branchRemovalPassRunning) {
		branchRemovalPassRunning = true;
		branchRemovalPass = runBranchRemovalPasses();
	}
	return branchRemovalPass;
}

async function runBranchRemovalPasses(): Promise<void> {
	try {
		let outstanding = false;
		while (branchRemovalPassRequested) {
			branchRemovalPassRequested = false;
			outstanding = false;
			if (isReadOnlyMode()) break;
			try {
				const { applications, complete } = branchDatabaseRuntimeModule.applicationsWithPendingBranchRemoval();
				if (!complete) outstanding = true;
				for (const project of applications) {
					if (!(await retryBranchRemoval(project))) outstanding = true;
				}
			} catch (error) {
				outstanding = true;
				log.error('Could not retry the branched database removals drops left owed', error);
			}
		}
		if (!outstanding) {
			clearTimeout(branchRemovalRetryTimer);
			branchRemovalRetryTimer = undefined;
			branchRemovalRetryDelayMs = branchRemovalRetryFirstMs;
		} else if (!branchRemovalRetryTimer) {
			branchRemovalRetryTimer = setTimeout(() => {
				branchRemovalRetryTimer = undefined;
				void retryPendingBranchRemovals();
			}, branchRemovalRetryDelayMs).unref();
			branchRemovalRetryDelayMs = Math.min(branchRemovalRetryDelayMs * 2, BRANCH_REMOVAL_RETRY_MAX_MS);
		}
	} catch (error) {
		// every caller discards this promise
		log.error('Could not schedule a retry of the branched database removals drops left owed', error);
	} finally {
		// in the same turn as the last check of the request flag, so no request lands on a finished pass
		branchRemovalPassRunning = false;
	}
}

/**
 * Whether the debt needs no timer: removed, cancelled by a later drop, waiting on an application that is deployed
 * again, for that application's next drop, or on a main thread that serves it, for the next start. A root config it
 * cannot read, a worker that may still hold it, a lock another holds, a directory it cannot check, or a failed removal
 * leave it to the next timed pass.
 */
async function retryBranchRemoval(project: string): Promise<boolean> {
	const { hasPendingBranchRemoval, removeBranchesForApplication } = branchDatabaseRuntimeModule;
	const componentPath = path.join(configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT), project);
	try {
		return await withComponentPreparationLock(
			componentPath,
			async () => {
				if (!hasPendingBranchRemoval(project)) return true;
				if (pathPresent(componentPath)) return true;
				let configured;
				try {
					configured = readRootConfigEntry(project) !== undefined;
				} catch {
					// not logged: the parser's message can quote the file
					return false;
				}
				if (configured || (await mainServesApplication(project))) return true;
				if (manageThreads.poolMayHold(project) || manageThreads.workersForApplication(project).length > 0) {
					return false;
				}
				await removeBranchesForApplication(project);
				log.info(`Finished the branched database removal a drop of ${project} left owed`);
				return true;
			},
			{
				timeoutMs: 0,
				isOwnerAlive: componentDropLockOptions(project).isOwnerAlive,
				purpose: `removing the branched database storage a drop of ${project} left in place`,
			}
		);
	} catch (error) {
		if (!(error instanceof ComponentPreparationLockTimeoutError)) {
			log.warn(`Branched database storage of ${project} is still in place; a later pass retries it`, error);
		}
		return false;
	}
}

let applicationsPlacedOnMain: (() => string[]) | undefined;
/** With `threads.count: 0` main is the only worker, and holds every application it placed until Harper restarts. */
async function mainServesApplication(project: string): Promise<boolean> {
	if (!isMainThread || manageThreads.getWorkerIndex() !== 0) return false;
	applicationsPlacedOnMain ??= (await import('./componentLoader.ts')).applicationsPlacedOnThisThread;
	return applicationsPlacedOnMain().includes(project);
}

/** @internal — testing only */
function setBranchRemovalRetryDelayForTests(firstMs: number = BRANCH_REMOVAL_RETRY_FIRST_MS): void {
	branchRemovalRetryFirstMs = branchRemovalRetryDelayMs = firstMs;
	clearTimeout(branchRemovalRetryTimer);
	branchRemovalRetryTimer = undefined;
}

/** Whether the root config file gives `project` branched databases, or cannot be read, as `hasRootConfigEntry`. */
function declaresBranches(project: string): boolean {
	try {
		const { branchedDatabases } = (readRootConfigEntry(project) ?? {}) as { branchedDatabases?: true | string[] };
		return branchedDatabases === true || branchedDatabases?.length > 0;
	} catch {
		return true;
	}
}

/**
 * Whether the root config marks `project` isolated, in this thread's view or in the file, which a worker may have
 * published since. Read without refreshing this thread's config, which exits the process on a malformed file.
 */
function configuredIsolated(project) {
	const { isIsolatedApplication } = isolatedApplicationsRuntimeModule;
	if (isIsolatedApplication(project)) return true;
	try {
		return isIsolatedApplication(project, configUtils.parseYamlDoc(configUtils.getRootConfigFilePath()).toJSON());
	} catch {
		return false;
	}
}

/** The tree, its root-config entry, and its install links. The entry goes last, so a failure never leaves it live without one. */
async function removeApplication(project, componentPath) {
	await assertRootConfigEffectPublishable(project, { kind: 'remove' });
	const retired = await retireComponentDirectory(componentPath, project, log);
	try {
		await applyRootConfigEffect(project, { kind: 'remove' });
	} catch (error) {
		// Only while the entry is still there: a failure after the removal was written, in the refresh that
		// follows it, leaves the drop committed, and the tree goes with it.
		if (hasRootConfigEntry(project)) await retired.restore().catch((restoreError) => log.error(restoreError));
		else await retired.discard();
		throw error;
	}
	await retired.discard();
	const componentSymlink = path.join(env.get(hdbTerms.CONFIG_PARAMS.ROOTPATH), 'node_modules', project);
	await fs.unlink(componentSymlink).catch((error) => {
		if (error?.code !== 'ENOENT') log.warn(`Dropped ${project} but could not remove ${componentSymlink}:`, error);
	});
	const packageJsonPath = path.join(env.get(hdbTerms.CONFIG_PARAMS.ROOTPATH), 'package.json');
	if (await fs.pathExists(packageJsonPath)) {
		const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8'));
		if (packageJson?.dependencies?.[project]) {
			delete packageJson.dependencies[project];
		}
		await fs.writeFile(packageJsonPath, JSON.stringify(packageJson, null, 2), 'utf8');
	}
}

async function dropComponentFile(req) {
	const { project, file } = req;
	const projectPath = path.join(project, file);
	const componentsRoot = configUtils.getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT);
	const componentPath = path.join(componentsRoot, project);
	const pathToComponent = path.join(componentsRoot, projectPath);
	let response;
	await withComponentPreparationLock(
		componentPath,
		async () => {
			await assertNotCertifying(componentPath, project);
			const present = (await fs.pathExists(componentPath)) || hasRootConfigEntry(project);
			let restartScope;
			if (present && req.restart === true) {
				let runningApplications;
				try {
					runningApplications = await manageThreads.getRunningIsolatedApplications(
						ISOLATED_TOPOLOGY_REQUEST_TIMEOUT_MS
					);
				} catch (error) {
					throw handleHDBError(
						error,
						`Cannot drop '${projectPath}' with a restart: the main thread's worker topology is unavailable: ${error.message}`,
						HTTP_STATUS_CODES.SERVICE_UNAVAILABLE
					);
				}
				if (runningApplications.includes(project)) restartScope = project;
			}
			if (await fs.pathExists(pathToComponent)) await fs.remove(pathToComponent);
			response = Object.assign(await replicateDrop(req), nodeOutcome(false));
			if (!present || req.restart !== true) {
				response.message = `Successfully dropped: ${projectPath}`;
				return;
			}
			response.message = `Successfully dropped: ${projectPath}, restarting Harper`;
			if (!isMainThread) {
				parentPort.postMessage({
					type: hdbTerms.ITC_EVENT_TYPES.RESTART,
					workerType: 'http',
					scope: manageThreads.encodeRestartScope(restartScope),
				});
				return;
			}
			const { awaitRestart } = awaitRestartRuntimeModule;
			const restart = await awaitRestart((onProgress) =>
				manageThreads.restartWorkers('http', undefined, undefined, onProgress, restartScope)
			);
			logRestartOutcome(restart, `dropping ${projectPath}`);
		},
		componentDropLockOptions(project)
	);
	return response;
}

if (isMainThread) {
	manageThreads.answerMainThreadRequests(hdbTerms.ITC_EVENT_TYPES.DROP_COMPONENT_REQUEST, dropApplication);
}

export { customFunctionsStatus };
export { getCustomFunctions };
export { getCustomFunction };
export { setCustomFunction };
export { dropCustomFunction };
export { addComponent };
export { dropCustomFunctionProject };
export { packageComponent };
export { deployComponent };
export { unconfirmedStagingPeers };
export { confirmedStagingPeers };
export { certificationFailure };
export { drainWhileDeploying };
export { markInstallComparisons };
export { peerDeployAnswerTimeoutMs };
export { getComponents };
export { getComponentFile };
export { setComponentFile };
export { getEnvKeys };
export { setEnvValue };
export { deleteEnvValue };
export { dropComponent };
export { dropPeerResults };
export { retryPendingBranchRemovals };
export { setBranchRemovalRetryDelayForTests };
