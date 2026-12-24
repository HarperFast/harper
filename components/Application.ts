import { PACKAGE_ROOT, RUNTIME_SRC_ROOT } from '../utility/packageUtils.js';
import { type Logger } from '../utility/logging/logger.ts';
import {
	getConfigObj,
	getConfigValue,
	getConfigPath,
	getEnvBuiltInComponents,
	isUnsupportedSyncError as isUnsupportedSync,
} from '../config/configUtils.ts';
export { getEnvBuiltInComponents };
import {
	CONFIG_PARAMS,
	MAX_SET_TIMEOUT_MS,
	ROLLBACK_VERSION_CONFIG_KEY,
	SSH_KEY_DIR_NAME,
} from '../utility/hdbTerms.ts';
import {
	applyRootConfigEffect,
	assertRootConfigEffectPublishable,
	isPayloadRoutingShape,
	isRootConfigEffect,
	PAYLOAD_ROUTING_KEYS,
	publishedRouting,
	rootConfigEffectFromDeclaration,
	type PayloadRouting,
	type RootConfigEffect,
} from './rootConfigPublication.ts';
import { ClientError } from '../utility/errors/hdbError.ts';
import logger, { errorForLog } from '../utility/logging/harper_logger.ts';
import { broadcastDeployStart, broadcastDeployEnd, deployLifecycle } from './deployLifecycle.ts';
import { ComponentPreparationLockTimeoutError, withComponentPreparationLock } from './componentPreparationLock.ts';
import {
	certificationRequest,
	isThreadRunning,
	isProcessGroupAlive,
	processIncarnation,
	registerProcessGroup,
	unregisterProcessGroup,
} from '../server/threads/manageThreads.ts';
import {
	certificationPinsOf,
	liveCertification,
	rejectionReason,
	removeCertificationRecord,
	writeCertificationRecord,
} from './releaseCertification.ts';
import type { CredentialReference, ResolvedCredential, ResolvedRegistryCredential } from './secretOperations.ts';
import {
	GIT_CREDENTIAL_SOCKET_ENV,
	startGitCredentialSession,
	type GitCredentialSession,
	type ResolvedGitCredential,
} from './gitCredentialServer.ts';
import { canonicalizePackageJSON } from './canonicalizePackageJSON.ts';
import { redactUrlCredentials } from '../utility/urlCredentials.ts';
import { getSecretDecryptor } from '../resources/secretDecryptor.ts';
import { ENV_ENCRYPTED_PREFIX } from '../utility/envFile.ts';
import {
	DEPLOYMENT_PROVENANCE_FILE,
	formatDeploymentProvenance,
	parseDeploymentPreview,
	parseDeploymentProvenance,
	type PreviewMetadata,
} from './deploymentProvenance.ts';
import {
	fingerprintInstall,
	gitSourceIdentity,
	packedSourceIdentity,
	PACKAGE_LOCK_FILES,
	UNIDENTIFIED_SOURCE,
	type InstallFingerprint,
} from './installFingerprint.ts';

import { basename, dirname, extname, isAbsolute, join, relative, sep, win32 } from 'node:path';
import {
	access,
	chmod,
	constants,
	lstat,
	mkdir,
	link,
	mkdtemp,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rmdir,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import {
	confirmWindowsProcessTreeGone,
	type WindowsProcessTreeIdentity,
} from '../server/threads/windowsProcessTree.ts';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, lstatSync, renameSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { extract } from 'tar-fs';
import gunzip from 'gunzip-maybe';
import semver from 'semver';

interface ApplicationConfig {
	// define known config properties
	package: string;
	install?: {
		command?: string;
		timeout?: number;
		allowInstallScripts?: boolean;
	};
	// Deploy credentials in reference form only — each entry names an hdb_secret row, never a token.
	// Recorded by deploy_component so every (cold) install — reboot, new peer, rollback — re-resolves
	// the credential from the store rather than needing it re-supplied.
	credentials?: CredentialReference[];
	/**
	 * Databases this application gets a private fork of (harper#642), declared HERE — on the
	 * application's root-config entry, alongside `host` and `urlPath` — because which databases an
	 * application forks is a deployment decision, not something the application checks in. Declaring
	 * it in the application's own config.yaml is refused rather than ignored.
	 *
	 * `true` forks every database on the instance except `system` -- a snapshot of what exists when
	 * this application loads, not a standing subscription: a database created afterward is not
	 * retroactively branched.
	 *
	 * The fork is durable: it lives at a path derived from the application and database names, is
	 * adopted again on restart, and is invisible to other applications.
	 *
	 * `import { databases } from 'harper'` reaches the fork under every loader. The bare
	 * `databases`/`tables` globals do under `vm` and `compartment`, which give each application a global
	 * object of its own, and in an isolated application's dedicated worker. In a shared
	 * worker under the default `vm-current-context` loader they are the thread's, so an application that
	 * uses them there reads and writes the BASE — silently. The same holds for code Harper does not load
	 * itself, such as a Next.js or Vite server bundle importing `harper` natively: it reaches the fork only
	 * in an isolated application's dedicated worker, where the package's `databases` and `tables` take the branch view
	 * too; its other exports, `defineTable` included, stay on the base.
	 */
	branchedDatabases?: string[] | true;
	/** Run in a worker thread of its own that loads no other application. */
	isolated?: boolean;
	// an application config can have other arbitrary properties
	[key: string]: unknown;
}

export class InvalidPackageIdentifierError extends TypeError {
	constructor(applicationName: string, packageIdentifier: unknown) {
		super(
			`Invalid 'package' property for application ${applicationName}: expected string, got ${typeof packageIdentifier}`
		);
	}
}

export class InvalidInstallPropertyError extends TypeError {
	constructor(applicationName: string, installProperty: unknown) {
		super(
			`Invalid 'install' property for application ${applicationName}: expected object, got ${typeof installProperty}`
		);
	}
}

export class InvalidInstallCommandError extends TypeError {
	constructor(applicationName: string, command: unknown) {
		super(
			`Invalid 'install.command' property for application ${applicationName}: expected string, got ${typeof command}`
		);
	}
}

export class InvalidInstallTimeoutError extends TypeError {
	constructor(applicationName: string, timeout: unknown) {
		super(
			`Invalid 'install.timeout' property for application ${applicationName}: expected non-negative number, got ${typeof timeout}`
		);
	}
}

export class InvalidCredentialsPropertyError extends TypeError {
	constructor(applicationName: string, credentials: unknown) {
		super(
			`Invalid 'credentials' property for application ${applicationName}: expected array, got ${typeof credentials}`
		);
	}
}

export class InvalidBranchedDatabasesError extends TypeError {
	constructor(applicationName: string, detail: string) {
		super(`Invalid 'branchedDatabases' for application ${applicationName}: ${detail}`);
	}
}

export class InvalidCredentialEntryError extends TypeError {
	constructor(applicationName: string) {
		super(
			`Invalid 'credentials' entry for application ${applicationName}: expected a { registry, secret, scope? } ` +
				`or { host, secret, username? } reference`
		);
	}
}

export function assertApplicationConfig(
	applicationName: string,
	applicationConfig: Record<'package', unknown> & Record<string, unknown>
): asserts applicationConfig is ApplicationConfig {
	// The deploy staging directory holds a candidate tree under the component's own name beside dot-prefixed
	// control files, so a dot-prefixed component name collides with one of them — and an application named
	// `.activation.json` puts its tree on the journal path, where the journal write takes EEXIST as "a retry
	// of this activation" and the swap proceeds with no journal at all. Rejected HERE rather than tolerated
	// downstream: nothing else validates a root-config application key.
	if (!isJoinableComponentName(applicationName)) {
		throw new Error(
			`Invalid application name '${applicationName}': it must be a single path segment and must not begin ` +
				`with a dot, which is reserved for Harper's own deploy control files`
		);
	}

	if (typeof applicationConfig.package !== 'string') {
		throw new InvalidPackageIdentifierError(applicationName, applicationConfig.package);
	}

	if ('install' in applicationConfig) {
		if (
			typeof applicationConfig.install !== 'object' ||
			applicationConfig.install === null ||
			Array.isArray(applicationConfig.install)
		) {
			throw new InvalidInstallPropertyError(applicationName, applicationConfig.install);
		}

		if ('command' in applicationConfig.install && typeof applicationConfig.install.command !== 'string') {
			throw new InvalidInstallCommandError(applicationName, applicationConfig.install.command);
		}

		if (
			'timeout' in applicationConfig.install &&
			(typeof applicationConfig.install.timeout !== 'number' || applicationConfig.install.timeout < 0)
		) {
			throw new InvalidInstallTimeoutError(applicationName, applicationConfig.install.timeout);
		}

		if (
			'allowInstallScripts' in applicationConfig.install &&
			typeof applicationConfig.install.allowInstallScripts !== 'boolean'
		) {
			throw new (class InvalidInstallAllowScriptsError extends TypeError {})(
				`Invalid 'install.allowInstallScripts' property for application ${applicationName}: expected boolean, got ${typeof applicationConfig.install.allowInstallScripts}`
			);
		}
	}
	if ('credentials' in applicationConfig && applicationConfig.credentials !== undefined) {
		const entries = applicationConfig.credentials;
		if (!Array.isArray(entries)) {
			throw new InvalidCredentialsPropertyError(applicationName, entries);
		}
		for (const entry of entries) {
			// Config carries references only — a literal `token` here would mean a plaintext credential
			// was persisted to disk, which the deploy path is designed to prevent. An entry is npm
			// registry auth (`registry`) XOR git host auth (`host`); anything else is not a credential we
			// know how to resolve, so reject it rather than install without it. An entry carrying both
			// discriminators, or a stray `token`, is rejected rather than coerced into a single kind.
			const record = entry as any;
			const hasRegistry = typeof record?.registry === 'string';
			const hasHost = typeof record?.host === 'string';
			if (
				typeof entry !== 'object' ||
				entry === null ||
				hasRegistry === hasHost || // neither, or both
				typeof record.secret !== 'string' ||
				record.token !== undefined
			) {
				throw new InvalidCredentialEntryError(applicationName);
			}
		}
	}
	assertBranchedDatabases(applicationName, applicationConfig.branchedDatabases);
	assertIsolationConfig(applicationName, applicationConfig.isolated);
}

export function assertIsolationConfig(applicationName: string, isolated: unknown): void {
	if (isolated !== undefined && typeof isolated !== 'boolean') {
		throw new TypeError(
			`Invalid 'isolated' for application ${applicationName}: expected a boolean, got ${typeof isolated}`
		);
	}
}

/** The routing keys a payload build owns, as its descriptor or journal records them: `null` where the entry has none. */
export function assertPayloadRouting(applicationName: string, routing: unknown): asserts routing is PayloadRouting {
	if (!isPayloadRoutingShape(routing)) {
		throw new TypeError(
			`Invalid routing for application ${applicationName}: expected an object of ${PAYLOAD_ROUTING_KEYS.join(', ')}`
		);
	}
	const valueOf = (key: (typeof PAYLOAD_ROUTING_KEYS)[number]) => (routing[key] === null ? undefined : routing[key]);
	for (const key of ['host', 'urlPath'] as const) {
		if (valueOf(key) !== undefined && typeof routing[key] !== 'string') {
			throw new TypeError(`Invalid '${key}' for application ${applicationName}: expected a string`);
		}
	}
	assertIsolationConfig(applicationName, valueOf('isolated'));
	assertBranchedDatabases(applicationName, valueOf('branchedDatabases'));
}

/**
 * A branch that cannot be honoured fails the application's load: falling back would hand it the
 * shared database it asked not to have, with no signal that it happened.
 */
export function assertBranchedDatabases(applicationName: string, value: unknown): void {
	if (value === undefined || value === true) return;
	if (!Array.isArray(value)) {
		throw new InvalidBranchedDatabasesError(applicationName, `expected an array or true, got ${typeof value}`);
	}
	const seen = new Set<string>();
	for (const name of value) {
		if (typeof name !== 'string' || name === '') {
			throw new InvalidBranchedDatabasesError(applicationName, `expected database names, got ${typeof name}`);
		}
		// A branch is a directory named by this value; a separator or traversal segment would escape
		// the reserved branch root.
		if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
			throw new InvalidBranchedDatabasesError(applicationName, `'${name}' is not a usable database name`);
		}
		// `system` carries the instance's own catalog, users and jobs; a private fork of it would give
		// the application a divergent view of the instance rather than of its data.
		if (name === 'system') {
			throw new InvalidBranchedDatabasesError(applicationName, `the 'system' database cannot be branched`);
		}
		if (seen.has(name)) {
			throw new InvalidBranchedDatabasesError(applicationName, `'${name}' is listed more than once`);
		}
		seen.add(name);
	}
}

/**
 * Returns true when npm/git stderr indicates an SSH authentication failure —
 * git exits 128 with the standard "could not read" message, or the SSH layer
 * reports a missing uid (no SSH daemon user), explicit publickey denial, or
 * an unverified host key.
 */
export function isSSHAuthFailure(stderr: string): boolean {
	return (
		stderr.includes('Could not read from remote repository') ||
		stderr.includes('Permission denied (publickey)') ||
		stderr.includes('No user exists for uid') ||
		stderr.includes('Host key verification failed')
	);
}

// Git-reference package identifier forms recognized below for the credentialed-clone path: the
// npm git-url spec forms this repo's own derivePackageIdentifier can produce for a git host
// credential, plus the raw forms a caller may pass directly (any identifier containing ':' is
// passed through as-is by derivePackageIdentifier). A form parseGitReference doesn't recognize but
// looksLikeGitReference does is treated as "recognized as git, but not safely handleable" (see
// extractApplication) rather than silently falling back to `npm pack --ignore-scripts`.
const GIT_URL_PREFIX = /^git\+(ssh|https?|file):\/\//i;
const GIT_PROTOCOL_PREFIX = /^git:\/\//i;

// Hosted-git shorthand prefixes: the same table derivePackageIdentifier implicitly relies on when it
// defaults a bare `owner/repo` to `github:owner/repo`, plus the other hosts npm's own shorthand spec
// recognizes. A bare `owner/repo` never reaches parseGitReference directly — the Application
// constructor always runs packageIdentifier through derivePackageIdentifier first, which turns it
// into `github:owner/repo` — so only the prefixed forms need handling here.
const HOSTED_GIT_HOSTS: Record<string, string> = {
	github: 'github.com',
	gitlab: 'gitlab.com',
	bitbucket: 'bitbucket.org',
	gist: 'gist.github.com',
};
const HOSTED_GIT_PREFIX = /^(github|gitlab|bitbucket|gist):(.+)$/i;

// A bare `https://`/`http://` URL to one of the hosts above is *also* a git-reference install, not a
// plain download: hosted-git-info (which npm's own git-arg resolution is built on) lists plain
// http/https in every host's `protocols` array, so `npm pack https://github.com/owner/repo` clones
// the repo exactly like the `git+https://` form does — it just doesn't carry the `git+` prefix that
// would otherwise mark it as one.
const BARE_GIT_HOST_URL_PREFIX = new RegExp(
	`^https?://(${Object.values(HOSTED_GIT_HOSTS)
		.map((host) => host.replace(/\./g, '\\.'))
		.join('|')})/`,
	'i'
);

interface GitReference {
	cloneUrl: string;
	committish?: string;
}

// True for a packageIdentifier that names a git source in some form parseGitReference recognizes OR
// doesn't (a malformed hosted shorthand, or a `#path:` committish naming npm's monorepo-subdirectory
// extension, which neither this nor the semver-committish resolution below implements). Lets
// extractApplication distinguish "not git at all" (safe to fall back to plain `npm pack
// --ignore-scripts`) from "git, but a form we can't safely reclone" (must fail loudly instead).
function looksLikeGitReference(packageIdentifier: string): boolean {
	return (
		GIT_URL_PREFIX.test(packageIdentifier) ||
		GIT_PROTOCOL_PREFIX.test(packageIdentifier) ||
		HOSTED_GIT_PREFIX.test(packageIdentifier) ||
		BARE_GIT_HOST_URL_PREFIX.test(packageIdentifier)
	);
}

/**
 * Parses a `git+ssh://…`/`git+https://…`/`git+http://…`/`git+file://…`/`git://…`, a bare
 * `https://`/`http://` URL to a known git host, or hosted-git shorthand (`github:owner/repo`,
 * `gitlab:owner/repo`, `bitbucket:owner/repo`, `gist:[owner/]id`) package identifier into a plain
 * clone URL and optional committish, without depending on npm's own git-spec parser
 * (npm-package-arg/hosted-git-info aren't dependencies of this repo).
 *
 * Returns null for a `#path:` committish (npm's git-url monorepo-subdirectory extension, which this
 * doesn't implement — a `#semver:` committish IS handled, downstream, by packGitReferenceWithoutScripts's
 * resolveCommittish) or for a hosted shorthand that isn't a plain `owner/repo` (or `gist:[owner/]id`)
 * — callers should treat that as "recognized as git, but not safely handleable" (see
 * looksLikeGitReference) rather than silently falling back.
 */
export function parseGitReference(packageIdentifier: string): GitReference | null {
	const hashIndex = packageIdentifier.indexOf('#');
	const committish = hashIndex === -1 ? undefined : packageIdentifier.slice(hashIndex + 1);
	if (committish?.startsWith('path:')) return null;
	const spec = hashIndex === -1 ? packageIdentifier : packageIdentifier.slice(0, hashIndex);
	if (GIT_URL_PREFIX.test(spec)) return { cloneUrl: spec.slice('git+'.length), committish };
	if (GIT_PROTOCOL_PREFIX.test(spec)) return { cloneUrl: spec, committish };
	// Both of these forms are ones npm resolves via hosted-git-info, which — unlike the explicit
	// `git+`/`git:` URL forms above — URL-decodes the whole committish while parsing it (e.g. a
	// branch name containing `/` arriving as `%2F`-escaped resolves correctly either way, but a
	// committish using other reserved characters needs this to match a real ref name).
	const decodedCommittish = committish === undefined ? undefined : decodeURIComponentOrRaw(committish);
	if (BARE_GIT_HOST_URL_PREFIX.test(spec)) return { cloneUrl: spec, committish: decodedCommittish };
	const hostedMatch = HOSTED_GIT_PREFIX.exec(spec);
	if (hostedMatch) {
		const [, prefix, path] = hostedMatch;
		const host = HOSTED_GIT_HOSTS[prefix.toLowerCase()];
		if (prefix.toLowerCase() === 'gist') {
			// A gist clone URL is keyed by id alone; an optional `owner/` in the shorthand (npm
			// accepts `gist:[owner/]id`) has no place in the URL and is dropped.
			const id = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path;
			if (!/^[^/#:]+$/.test(id)) return null;
			return { cloneUrl: `https://${host}/${id}.git`, committish: decodedCommittish };
		}
		if (!/^[^/#:]+\/[^/#:]+$/.test(path)) return null;
		return { cloneUrl: `https://${host}/${path}.git`, committish: decodedCommittish };
	}
	return null;
}

/** decodeURIComponent, falling back to the raw input on a malformed escape rather than throwing. */
function decodeURIComponentOrRaw(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

const NEUTRALIZED_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepack', 'prepare'];

// npm's hosted-git-info convention (documented in #1799's own worked example, `github:my-org/my-app#semver:v1.2.3`)
// for a committish that names a semver range instead of a literal ref. `git checkout` has no notion
// of this syntax, so it must be resolved to a concrete tag before checkout.
const SEMVER_COMMITTISH_PREFIX = /^semver:/i;

// Matches npm's own git-tag-to-version extraction (@npmcli/git's lines-to-revs.js): a trailing
// `1.2.3`-shaped suffix, optionally `v`-prefixed, with anything ahead of it ignored — so a tag like
// `release-v1.2.3` resolves the same way npm's own git-dependency installer treats it.
const TAG_VERSION_SUFFIX = /v?(\d+\.\d+\.\d+(?:[-+].+)?)$/;

// A conservative safe-charset check on the FULL tag name — not just the version-shaped suffix
// TAG_VERSION_SUFFIX matches. git's own ref-name rules (`check-ref-format`) permit shell
// metacharacters like `$`, backticks, `;`, `&`, `|`, `(`, `)` in a tag name; a prefix ahead of the
// matched suffix (e.g. the `release-` in `release-v1.2.3`) is otherwise unconstrained. The resolved
// name is later checked out via `nonInteractiveSpawn`, which runs through a shell with no argument
// escaping, so a tag such as `$(id)v1.2.3` in the cloned repo would otherwise execute on checkout.
// A tag failing this check is excluded from resolution entirely rather than sanitized or escaped —
// this only has to reject shell metacharacters, not accept every ref git itself would allow.
const SAFE_TAG_NAME = /^[\w][\w.-]*$/;

/**
 * Resolves a `semver:<range>` committish (e.g. `semver:v1.2.3`, `semver:^1.2.3`) against the tags of
 * the given clone to a concrete, unambiguous tag ref. Returns the committish unchanged if it isn't a
 * semver-range committish.
 */
async function resolveCommittish(application: Application, committish: string, cloneDir: string): Promise<string> {
	if (!SEMVER_COMMITTISH_PREFIX.test(committish)) return committish;
	// npm's own package-arg parser URL-decodes the value after `semver:` (a range containing `^`/`~`
	// can arrive percent-encoded, e.g. `#semver:%5E1.0.0`); do the same rather than evaluating it raw.
	// (A harmless no-op if parseGitReference already decoded the whole committish upstream.)
	const range = decodeURIComponentOrRaw(committish.slice('semver:'.length));

	// `git tag --list` rather than `for-each-ref --format=...`: nonInteractiveSpawn runs through a
	// shell, and a `%(...)` format string is unsafe to pass through one.
	const { code, stdout, stderr } = await nonInteractiveSpawn(application.name, 'git', ['tag', '--list'], cloneDir);
	if (code !== 0) {
		throw new Error(
			redactUrlCredentials(
				`Failed to list tags to resolve '${committish}' for ${application.packageIdentifier}: ${stderr}`
			)
		);
	}
	const tags = stdout
		.split('\n')
		.map((tag) => tag.trim())
		.filter(Boolean);

	// A tag can be a bare version (`v1.2.3`) or carry a prefix ahead of one (`release-v1.2.3`); only
	// the trailing version-shaped suffix is evaluated against the range, but the ORIGINAL tag name is
	// what gets checked out.
	const versionToTag = new Map<string, string>();
	for (const tag of tags) {
		if (!SAFE_TAG_NAME.test(tag)) continue;
		const match = tag.match(TAG_VERSION_SUFFIX);
		const version = match && semver.valid(match[1], { loose: true });
		if (version) versionToTag.set(semver.clean(match[1], { loose: true }) as string, tag);
	}

	const resolvedVersion = semver.maxSatisfying([...versionToTag.keys()], range, { loose: true });
	if (!resolvedVersion) {
		throw new Error(
			redactUrlCredentials(
				`Failed to resolve '${committish}' for ${application.packageIdentifier}: no tag satisfies range '${range}'. ` +
					(tags.length ? `Tags found: ${tags.join(', ')}` : 'No tags were found in the repository.')
			)
		);
	}
	// refs/tags/<name> rather than the bare name: an unqualified `git checkout <name>` resolves to a
	// same-named branch first if one exists, which would silently package the wrong commit.
	return `refs/tags/${versionToTag.get(resolvedVersion)}`;
}

/**
 * Clones a git reference ourselves — with the credential session's env, so the clone itself can
 * still authenticate — and packs the checkout with its lifecycle scripts stripped, instead of
 * letting `npm pack <git-url>` clone and pack it directly.
 *
 * `--ignore-scripts` is not a reliable suppression for a git source's own `prepare` script: pacote's
 * DirFetcher runs it unconditionally on npm versions before 11.0.0 (the
 * `if (this.opts.ignoreScripts) return` guard was only added upstream in npm 11) — which is exactly
 * what Node 22's bundled npm (10.9.x) ships. A credentialed clone can't depend on which npm version
 * happens to be on PATH, since a script running while the credential socket is reachable is exactly
 * what this feature exists to prevent — so the script is removed from the checkout before packing,
 * which works regardless of npm version.
 */
async function packGitReferenceWithoutScripts(
	application: Application,
	gitRef: GitReference,
	parentDirPath: string,
	identifySource: boolean
): Promise<{ path: string; commit?: string }> {
	const cloneDir = await mkdtemp(join(tmpdir(), 'harper-git-clone-'));
	try {
		const { code: cloneCode, stderr: cloneStderr } = await nonInteractiveSpawn(
			application.name,
			'git',
			['clone', '--quiet', gitRef.cloneUrl, cloneDir],
			parentDirPath,
			undefined,
			undefined,
			undefined,
			application.gitCredentialEnv
		);
		if (cloneCode !== 0) {
			if (isSSHAuthFailure(cloneStderr)) {
				throw new Error(
					redactUrlCredentials(
						`Failed to deploy private repository ${application.packageIdentifier}: SSH access failed. Verify the repository URL, configure an SSH key on this Harper instance, ensure the key has access to the target repository, and confirm the host is present in the ssh/known_hosts file.`
					),
					{ cause: new Error(redactUrlCredentials(cloneStderr)) }
				);
			}
			throw new Error(redactUrlCredentials(`Failed to clone package ${application.packageIdentifier}: ${cloneStderr}`));
		}

		if (gitRef.committish) {
			const committish = await resolveCommittish(application, gitRef.committish, cloneDir);
			const { code: checkoutCode, stderr: checkoutStderr } = await nonInteractiveSpawn(
				application.name,
				'git',
				['checkout', '--quiet', committish],
				cloneDir
			);
			if (checkoutCode !== 0) {
				throw new Error(
					redactUrlCredentials(
						`Failed to check out '${committish}' for ${application.packageIdentifier}: ${checkoutStderr}`
					)
				);
			}
		}

		// Strip the checkout's own lifecycle scripts before packing — the mechanism above only
		// suppresses npm's git-clone behavior; a plain `npm pack <local-dir>` still runs `prepare`
		// unless it's gone from the manifest.
		const manifestPath = join(cloneDir, 'package.json');
		const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
		if (manifest.scripts) {
			for (const scriptName of NEUTRALIZED_LIFECYCLE_SCRIPTS) delete manifest.scripts[scriptName];
			await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
		}

		const commit = identifySource ? await checkedOutCommit(application, cloneDir) : undefined;
		const packed = await runNpmPack(application, ['pack', '--json', '--ignore-scripts', cloneDir], parentDirPath);
		return { path: packed.path, commit };
	} finally {
		await rm(cloneDir, { recursive: true, force: true });
	}
}

/** Naming the source is only a report, so git failing to answer never fails the deploy. */
async function checkedOutCommit(application: Application, cloneDir: string): Promise<string | undefined> {
	try {
		const { code, stdout } = await nonInteractiveSpawn(application.name, 'git', ['rev-parse', 'HEAD'], cloneDir);
		return code === 0 ? stdout : undefined;
	} catch {
		return undefined;
	}
}

type PackedTarball = { path: string; name?: string; version?: string; integrity?: string };

/**
 * Runs `npm pack` with the given args and returns the resulting tarball's path under `cwd`, with the name, version
 * and integrity npm reported for it. Shared between the git-reference reclone path above and the plain identifier
 * path in extractApplication.
 */
async function runNpmPack(
	application: Application,
	packArgs: string[],
	cwd: string,
	gitCredentialEnv?: Record<string, string>
): Promise<PackedTarball> {
	const { stdout, code, stderr } = await nonInteractiveSpawn(
		application.name,
		'npm',
		packArgs,
		cwd,
		undefined,
		undefined,
		application.npmUserconfigPath,
		gitCredentialEnv
	);
	if (code !== 0) {
		if (isSSHAuthFailure(stderr)) {
			throw new Error(
				redactUrlCredentials(
					`Failed to deploy private repository ${application.packageIdentifier}: SSH access failed. Verify the repository URL, configure an SSH key on this Harper instance, ensure the key has access to the target repository, and confirm the host is present in the ssh/known_hosts file.`
				),
				{ cause: new Error(redactUrlCredentials(stderr)) }
			);
		}
		throw new Error(redactUrlCredentials(`Failed to download package ${application.packageIdentifier}: ${stderr}`));
	}

	let packResult: Array<{ filename: string; name?: unknown; version?: unknown; integrity?: unknown }>;
	try {
		packResult = JSON.parse(stdout.slice(stdout.indexOf('[')));
	} catch {
		throw new Error(
			redactUrlCredentials(`Failed to parse npm pack output for ${application.packageIdentifier}:\nstdout: ${stdout}`)
		);
	}
	if (!Array.isArray(packResult) || typeof packResult[0]?.filename !== 'string') {
		throw new Error(
			redactUrlCredentials(`Unexpected npm pack output for ${application.packageIdentifier}:\n${stdout}`)
		);
	}

	const [packed] = packResult;
	const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
	return {
		path: join(cwd, packed.filename),
		name: text(packed.name),
		version: text(packed.version),
		integrity: text(packed.integrity),
	};
}

// Hidden directory under the components root holding component versions renamed aside
// during a deploy swap (see extractApplication). The leading dot keeps
// loadComponentDirectories from loading its contents as components.
export const ASIDE_STAGING_DIR = '.deploy-aside';
// Hidden directory under the components root holding per-deployment candidate builds. A candidate is
// extracted, installed AND validated here, and only then renamed into the live path, so the previous
// version keeps serving through the slow, failure-prone work. Dot-prefixed so the three scans over the
// components root (componentLoader, componentEnvPrepass, resolvePreload) skip it.
export const DEPLOY_STAGING_DIR = '.deploy-staging';
const IN_PROGRESS_ASIDE_PREFIX = '.in-progress-';
const RETIRED_ASIDE_PREFIX = '.retired-';
const PRIOR_ABSENT_RECORD_SUFFIX = '-prior-absent';
const DEFAULT_COMMAND_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_STARTUP_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const STARTUP_INSTALL_PROGRESS_INTERVAL_MS = 60 * 1000;
const COMPONENT_PREPARATION_WAIT_MARGIN_MS = 30000;
const COMPONENT_RECOVERY_WAIT_TIMEOUT_MS = 30000;
const COMPONENT_RECOVERY_TRY_TIMEOUT_MS = 250;

/**
 * Lock terms for the boot-time activation scan. It runs before every component load on every thread, so it
 * probes rather than queues: the default is a two-hour wait that RENEWS while the holder is alive, which
 * would park a respawning worker behind a deploy's `npm install` and load no components at all until it
 * finished. A held lock means a live deploy, and a live deploy settles its own journal.
 */
const RECOVERY_LOCK_WAIT = {
	timeoutMs: COMPONENT_RECOVERY_TRY_TIMEOUT_MS,
	renewTimeoutWhileOwnerAlive: false,
};
const COMPONENT_RECOVERY_LOCK_PURPOSE = 'component-recovery';
const MAX_GIT_EXTRACTION_COMMANDS = 4;
const MAX_INSTALL_COMMANDS = 2;

/**
 * The longest one preparation may legitimately run: the longest extraction path runs clone, tag listing,
 * checkout, and npm pack, and a custom package manager configured to warn can then fall back to npm, yielding
 * two install commands. What a preparation lock waits on, and what an origin allows a peer's replicated deploy.
 */
export function componentPreparationBudgetMs(installTimeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS): number {
	return (
		MAX_GIT_EXTRACTION_COMMANDS * DEFAULT_COMMAND_TIMEOUT_MS +
		MAX_INSTALL_COMMANDS * installTimeoutMs +
		COMPONENT_PREPARATION_WAIT_MARGIN_MS
	);
}
const PRODUCTION_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;
const INSTALL_LIFECYCLE_SCRIPTS = new Set([
	'preinstall',
	'install',
	'postinstall',
	'prepublish',
	'preprepare',
	'prepare',
	'postprepare',
	'dependencies',
]);

type ExtractionTransaction = {
	commit(): Promise<void>;
	rollback(): Promise<void>;
};

type ExtractionContext = Pick<Application, 'name' | 'dirPath' | 'logger'>;

// The credential helper git executes for a private git-reference deploy. It ships alongside this
// module (both in source and in dist), holds no secret, and is inert without a live session.
export const GIT_CREDENTIAL_HELPER_PATH = join(RUNTIME_SRC_ROOT, 'components/gitCredentialHelper.js');

type InstalledPackageMetadata = {
	files: Map<string, Buffer>;
	readable: boolean;
	hasLockfile: boolean;
	hasInstallableDependencies: boolean;
};

function dependencyFieldHasWork(packageJSON: any, field: string): boolean {
	if (!packageJSON || typeof packageJSON !== 'object' || !Object.hasOwn(packageJSON, field)) return false;
	const value = packageJSON[field];
	return !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0;
}

export function packageHasProductionInstallWork(packageJSON: any): boolean {
	if (packageJSON === undefined) return false;
	if (!packageJSON || typeof packageJSON !== 'object' || Array.isArray(packageJSON)) return true;
	if (PRODUCTION_DEPENDENCY_FIELDS.some((field) => dependencyFieldHasWork(packageJSON, field))) return true;
	if (!Object.hasOwn(packageJSON, 'workspaces')) return false;
	const workspaces = packageJSON.workspaces;
	if (Array.isArray(workspaces)) return workspaces.length > 0;
	if (!workspaces || typeof workspaces !== 'object' || !Object.hasOwn(workspaces, 'packages')) return true;
	return !Array.isArray(workspaces.packages) || workspaces.packages.length > 0;
}

function packageHasExplicitNonNpmManager(packageJSON: any): boolean {
	const packageManager = packageJSON?.devEngines?.packageManager;
	return !!packageManager && packageManager.name !== 'npm';
}

export function packageHasAutomaticInstallWork(packageJSON: any): boolean {
	return packageHasProductionInstallWork(packageJSON) || packageHasExplicitNonNpmManager(packageJSON);
}

function packageHasAllowedInstallLifecycleWork(packageJSON: any): boolean {
	if (!packageJSON || typeof packageJSON !== 'object' || !Object.hasOwn(packageJSON, 'scripts')) return false;
	const scripts = packageJSON.scripts;
	if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return true;
	return [...INSTALL_LIFECYCLE_SCRIPTS].some((name) => {
		if (!Object.hasOwn(scripts, name)) return false;
		return typeof scripts[name] !== 'string' || scripts[name].trim().length > 0;
	});
}

export async function readInstalledPackageMetadata(directory: string): Promise<InstalledPackageMetadata> {
	const files = new Map<string, Buffer>();
	let readable = true;
	let packageJSON: any;
	await Promise.all([
		(async () => {
			try {
				const contents = await readFile(join(directory, 'package.json'));
				try {
					packageJSON = JSON.parse(contents.toString());
					files.set('package.json', Buffer.from(JSON.stringify(canonicalizePackageJSON(packageJSON))));
				} catch {
					files.set('package.json', contents);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') readable = false;
			}
		})(),
		...PACKAGE_LOCK_FILES.map(async (filename) => {
			try {
				files.set(filename, await readFile(join(directory, filename)));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') readable = false;
			}
		}),
	]);
	return {
		files,
		readable,
		hasLockfile: PACKAGE_LOCK_FILES.some((filename) => files.has(filename)),
		hasInstallableDependencies: packageHasAutomaticInstallWork(packageJSON),
	};
}

export function installedPackageMetadataEqual(
	previous: InstalledPackageMetadata,
	current: InstalledPackageMetadata
): boolean {
	if (!previous.readable || !current.readable || previous.files.size !== current.files.size) return false;
	for (const [filename, contents] of previous.files) {
		if (!current.files.get(filename)?.equals(contents)) return false;
	}
	return true;
}

export function installedRuntimeChanged(
	previous: InstalledPackageMetadata,
	current: InstalledPackageMetadata,
	installationIsOpaque: boolean
): boolean {
	return (
		installationIsOpaque ||
		(current.hasInstallableDependencies && !current.hasLockfile) ||
		!installedPackageMetadataEqual(previous, current)
	);
}

/**
 * Either a tarball to extract, or — for `file:<directory>` — an instruction to link that directory. The link
 * case is a RESULT rather than an action so the caller decides where it lands: a candidate build must link
 * at the candidate path, or the deploy is published without validation.
 */
type ResolvedTarball =
	| { kind: 'tarball'; tarball: Readable; tarballPath?: string; shouldDeleteTarball: boolean }
	| { kind: 'link'; sourceDirPath: string };

/** Resolve `payload` or `package` into a tarball stream. Touches neither the live tree nor staging. */
async function resolveApplicationTarball(
	application: Application,
	{ identifySource = false }: { identifySource?: boolean } = {}
): Promise<ResolvedTarball> {
	let tarballPath: string | undefined;
	let tarball: Readable;
	let shouldDeleteTarball = false;

	if (application.payload) {
		const payload = application.payload;
		if (payload instanceof Readable) {
			// Stream payloads (e.g. multipart file part from the operations API) are piped
			// straight into extraction so multi-GB components don't have to materialize as a Buffer.
			tarball = payload;
		} else if (typeof payload === 'string') {
			// base64 string payload
			tarball = Readable.from(Buffer.from(payload, 'base64'));
		} else {
			tarball = Readable.from(payload as Buffer);
		}
	} else {
		// Given a package, there are a a couple options
		const parentDirPath = dirname(application.dirPath);
		let packageIdentifierForPack = application.packageIdentifier;
		let packageNeedsPacking = true;

		// If the package identifier is a file path we need to check if its a tarball or a directory
		if (application.packageIdentifier.startsWith('file:')) {
			const packagePath = application.packageIdentifier.slice(5);
			// Each node reads its own copy of a local path, so nothing here names what it holds.
			if (identifySource) application.sourceIdentity = UNIDENTIFIED_SOURCE;
			try {
				// Have to remove the 'file:' prefix in order to use fs methods
				const stats = await stat(packagePath);

				if (stats.isDirectory()) {
					if (!application.packLocalDirectory) {
						// Reported, not performed — the caller decides where the link goes, so a candidate build
						// links at the candidate path rather than onto the live one.
						return { kind: 'link', sourceDirPath: packagePath };
					}
					// Bare absolute Windows directory inputs historically materialize a copy through npm pack;
					// explicit file: and relative directories remain live links.
					packageIdentifierForPack = packagePath;
					application.logger.debug?.('Packaging local component directory instead of linking it on Windows');
				} else {
					if (!stats.isFile()) {
						throw new Error(`File path specified in package identifier is not a file or directory: ${packagePath}`);
					}

					// If its a file, we assume it can be unzipped and extracted.
					// We are using maybe-gunzip to handle both gzipped and non-gzipped tarballs
					// And then we are happy to let the `tar-fs` library handle the extraction.
					// Maybe worth adding some detection or at least some error handling if that step below fails.
					tarballPath = packagePath;
					tarball = createReadStream(tarballPath);
					packageNeedsPacking = false;
					application.logger.debug?.('Using local component archive directly without npm pack');
				}
			} catch (err) {
				if (err.code === 'ENOENT') {
					throw new Error(`File path specified in package identifier does not exist: ${packagePath}`);
				} else {
					throw err;
				}
			}
		}
		if (packageNeedsPacking) {
			// `npm pack --json` writes a JSON array describing the packed tarball(s). This is also the
			// spawn that clones a git-reference package, so it is the only one given the git credential
			// environment.
			//
			// Packing a git reference is not just a download: npm clones the repo and, if its manifest
			// has a prepare/build/install script, runs `npm install` inside the clone and then that
			// script — so the repository's (and its dependencies') install scripts can execute on this
			// node during the pack step alone, independent of the later `npm install`.
			// `install_allow_scripts` is the operator-facing switch for whether component code is
			// allowed to run scripts on this node at all — with a credential session live, an
			// unreviewed script also reaching the socket (a transitive dependency's postinstall asking
			// for a token granted to the top-level repository) is exactly the reach the credential must
			// not have, so this gates the pack step regardless of whether a credential happens to be in
			// play.
			const allowScripts = !!application.install?.allowInstallScripts;
			if (allowScripts) application.installationIsOpaque = true;
			// `--ignore-scripts` alone isn't a reliable way to enforce that: pacote's DirFetcher runs a
			// git source's `prepare` unconditionally on npm versions before 11.0.0 (see
			// packGitReferenceWithoutScripts), which is exactly what Node 22's bundled npm ships. For a
			// recognized git-reference identifier, clone and pack it ourselves with scripts stripped
			// instead, sidestepping that npm code path entirely.
			const gitRef = allowScripts ? null : parseGitReference(packageIdentifierForPack);

			if (!allowScripts && !gitRef && looksLikeGitReference(packageIdentifierForPack)) {
				// Recognized as git, but a form the reclone-and-strip-scripts path above can't safely
				// handle (a `#path:` committish, or a hosted shorthand other than a plain `owner/repo`) —
				// fail loudly rather than silently falling through to the unreliable `npm pack
				// --ignore-scripts` below.
				throw new Error(
					redactUrlCredentials(
						`Cannot deploy git-reference package '${packageIdentifierForPack}' with install scripts disallowed: this identifier's form (e.g. a '#path:' committish, or a hosted shorthand other than a plain 'owner/repo') isn't one this repo's script-suppression handling supports. Set install.allowInstallScripts to true, or use a plain git URL with a branch/tag/commit committish instead.`
					)
				);
			}

			if (gitRef) {
				const packed = await packGitReferenceWithoutScripts(application, gitRef, parentDirPath, identifySource);
				tarballPath = packed.path;
				if (identifySource) application.sourceIdentity = gitSourceIdentity(packed.commit);
			} else {
				const packArgs = ['pack', '--json', packageIdentifierForPack];
				if (!allowScripts) {
					packArgs.push('--ignore-scripts');
				} else if (application.gitCredentialEnv) {
					application.logger.warn(
						`Deploying ${application.name} from a git reference with install scripts enabled: the repository's ` +
							`prepare/build scripts and its dependencies' install scripts run on this node during the clone and ` +
							`can read the git credential. Unset install_allow_scripts to keep the credential out of their reach.`
					);
				}
				const packed = await runNpmPack(application, packArgs, parentDirPath, application.gitCredentialEnv);
				tarballPath = packed.path;
				if (identifySource) {
					const fromRegistry =
						packageIdentifierForPack === application.packageIdentifier &&
						!looksLikeGitReference(packageIdentifierForPack) &&
						!/^https?:\/\//i.test(packageIdentifierForPack);
					application.sourceIdentity = packedSourceIdentity(fromRegistry, packed);
				}
			}
			shouldDeleteTarball = true;
			tarball = createReadStream(tarballPath);
		}
	}

	return { kind: 'tarball', tarball, tarballPath, shouldDeleteTarball };
}

/**
 * Extract a tarball into `targetDirPath`, flattening the single wrapping directory npm pack produces.
 * `scratchDirPath` must be on the same filesystem as the target: the flatten is done by renaming the
 * wrapper out and back rather than copying, so it stays atomic per entry. Windows moves the children
 * individually because renaming a directory over its own parent's path fails there.
 */
async function extractTarballInto(
	tarball: Readable,
	targetDirPath: string,
	scratchDirPath: string
): Promise<string | undefined> {
	await mkdir(targetDirPath, { recursive: true });
	await pipeline(tarball, gunzip(), extract(targetDirPath));

	const extracted = await readdir(targetDirPath, { withFileTypes: true });
	if (extracted.length === 1 && extracted[0].isDirectory()) {
		const topLevelDirPath = join(targetDirPath, extracted[0].name);
		if (process.platform === 'win32') {
			for (const childName of await readdir(topLevelDirPath)) {
				await rename(join(topLevelDirPath, childName), join(targetDirPath, childName));
			}
			await rmdir(topLevelDirPath);
		} else {
			const tempDirPath = join(scratchDirPath, `.normalize-${process.pid}-${Date.now()}-${randomUUID()}`);
			await rename(topLevelDirPath, tempDirPath);
			await rmdir(targetDirPath);
			await rename(tempDirPath, targetDirPath);
			return tempDirPath;
		}
	}
	return undefined;
}

/**
 * Extract an application given payload (content of the application) or package (npm-compatible identifier to the application).
 *
 * Only one of `application.payload` or `application.package` should be specified; otherwise, an error is thrown.
 *
 * Writes the application to the configured components root directory using the `application.name` and overwrites any existing directory.
 *
 * This method may be called from any Harper thread. Same-component calls are serialized across
 * threads by the preparation lock below.
 */
export async function extractApplication(
	application: Application,
	deferCommit = false
): Promise<ExtractionTransaction | undefined> {
	// Can't specify neither
	if (!application.payload && !application.packageIdentifier) {
		throw new Error('Either payload or package must be provided');
	}

	// Can't specify both
	if (application.payload && application.packageIdentifier) {
		throw new Error('Both payload and package cannot be provided');
	}
	// Resolve the tarball from the input
	const resolved = await resolveApplicationTarball(application);
	if (resolved.kind === 'link') {
		// Unchanged behavior for this path: a `file:` directory is linked in place, no extraction.
		await symlink(resolved.sourceDirPath, application.dirPath, 'dir');
		return;
	}
	const { tarball, tarballPath, shouldDeleteTarball } = resolved;
	// Replace any existing component directory atomically instead of clearing it in
	// place. A previous version's worker can still be running and actively writing
	// into this directory — e.g. a live Next.js app writing into `.next/cache` — and
	// an in-place recursive rm races that writer: rm empties `.next`, then its leaf
	// `rmdir('.next')` fails with ENOTEMPTY because the worker just re-created a cache
	// entry. (`force: true` only suppresses ENOENT; ENOTEMPTY is not retried unless
	// `maxRetries` is set, and a continuously-writing app would outlast retries
	// anyway.) Renaming the old directory aside is atomic and immune to the race: the
	// still-running worker keeps writing into the renamed inode harmlessly until it's
	// replaced on restart. The aside remains the rollback/recovery record until commit
	// marks it retired and cleanup removes it.
	//
	// The aside lives under a hidden, component-scoped staging directory inside the
	// components root: same filesystem as the source so the rename stays atomic, the
	// leading dot keeps loadComponentDirectories from picking it up as a phantom
	// component, and the per-component path means a sibling component never collides
	// with (or sweeps) another's aside.
	const asideStagingDir = extractionStagingDirectory(application.dirPath);
	const transactionPaths = new Set<string>();
	let asidePath: string | undefined;
	let recoveryRecordPath: string;
	try {
		await ensureExtractionStagingDirectory(asideStagingDir);
		await recoverOrCleanupStaleExtractionPaths(application, asideStagingDir);
		let componentExists = true;
		try {
			await lstat(application.dirPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			componentExists = false;
		}
		if (componentExists) {
			await ensureExtractionStagingDirectory(asideStagingDir);
			asidePath = join(asideStagingDir, `${IN_PROGRESS_ASIDE_PREFIX}${Date.now()}-${process.pid}-${randomUUID()}`);
			await rename(application.dirPath, asidePath);
			transactionPaths.add(asidePath);
			recoveryRecordPath = asidePath;
		} else {
			await ensureExtractionStagingDirectory(asideStagingDir);
			recoveryRecordPath = join(
				asideStagingDir,
				`${IN_PROGRESS_ASIDE_PREFIX}${Date.now()}-${process.pid}-${randomUUID()}${PRIOR_ABSENT_RECORD_SUFFIX}`
			);
			await writeFile(recoveryRecordPath, '', { flag: 'wx', mode: 0o600 });
			transactionPaths.add(recoveryRecordPath);
		}
		if (asidePath) application.isNewComponent = false;

		try {
			// The scratch dir for the pack-wrapper flatten has to be on the component root's filesystem, and
			// is a transaction path so a crash mid-flatten is cleaned up with the rest.
			await ensureExtractionStagingDirectory(asideStagingDir);
			const normalizeTempPath = await extractTarballInto(tarball, application.dirPath, asideStagingDir);
			if (normalizeTempPath) transactionPaths.add(normalizeTempPath);
		} catch (error) {
			try {
				await rollbackExtractedDirectory(application, asideStagingDir, asidePath, transactionPaths, false);
			} catch (rollbackError) {
				throw new AggregateError(
					[error, rollbackError],
					`Failed to extract ${application.name}: ${errorMessage(error)}; ` +
						`also failed to restore its previous component directory: ${errorMessage(rollbackError)}`
				);
			}
			throw error;
		}
	} finally {
		if (!tarball.destroyed) tarball.destroy();
		if (shouldDeleteTarball && tarballPath) {
			await rm(tarballPath, { force: true }).catch((error) =>
				application.logger.warn(`Failed to remove temporary package ${tarballPath}:`, error)
			);
		}
	}

	let settled = false;
	const transaction: ExtractionTransaction = {
		async commit() {
			if (settled) return;
			const retiredMarkerPath = await retireExtractionAside(recoveryRecordPath);
			transactionPaths.add(retiredMarkerPath);
			settled = true;
			await cleanupExtractionPaths(application, asideStagingDir, transactionPaths);
		},
		async rollback() {
			if (settled) return;
			await rollbackExtractedDirectory(application, asideStagingDir, asidePath, transactionPaths, true);
			settled = true;
		},
	};
	if (deferCommit) return transaction;
	await transaction.commit();
}

// Written into a candidate's deployment directory once its build and its validation have BOTH succeeded.
// Roll-forward authority: recovery may activate an interrupted candidate only if this is present.
// Every control file is dot-prefixed, and `isJoinableComponentName` rejects a leading dot: a deployment
// directory holds the candidate tree under the COMPONENT'S name beside these, so an undotted name would
// share that namespace. A component named `activation.json` would put its tree on the journal path, the
// journal write would take EEXIST as "a retry of this activation", and the swap would proceed with no
// journal to hold the legacy pass back; one named `unsettled` would make every settle throw on a
// non-recursive `rm` of a directory. `assertApplicationConfig` rejects any name `isJoinableComponentName`
// rejects, so the collision is unreachable from a root-config key as well as from a deploy.
const CANDIDATE_COMPLETE_MARKER = '.complete';
// The content of a kept release's `.complete`; a build that was never live has an empty one.
const KEPT_RELEASE_MARKER = 'kept';
// Records activation intent beside the candidate, so recovery finishes or undoes the whole transaction —
// tree and configuration together — instead of inferring intent from filesystem shape alone.
const ACTIVATION_JOURNAL = '.activation.json';
// The component this deployment directory belongs to, as plain text in its own file. Redundant with the
// journal on purpose: after the swap the candidate has moved to the live path, so a journal that cannot be
// parsed leaves nothing to infer the component from — and a failure keyed by deployment id fails NOTHING
// closed, letting the component load over state nobody reconciled.
const CANDIDATE_COMPONENT_FILE = '.component';
// Written by main-thread recovery when it could not settle an activation whose journal is otherwise
// well-formed. Workers cannot infer that case: a well-formed journal is indistinguishable from one belonging
// to a deploy in flight, so without a record they would treat an unsettled component as healthy and load it.
const UNSETTLED_MARKER = '.unsettled';
// Everything the build decided that a later activation cannot re-derive: the root-config entry to publish,
// whether the installation is opaque to metadata comparison, and the isolation intent that was admitted.
// Written before `.complete`, so the marker vouches for it. An OPTIONAL record would not do: it could not
// distinguish a payload build, which owns no root config, from a package build whose record was lost.
const CANDIDATE_ARTIFACT_FILE = '.artifact.json';
// v2 carries the root-config effect. A v1 journal was written by a build that published config outside
// its journal; `readActivationJournal` derives its effect from the artifact descriptor where one exists.
const ACTIVATION_JOURNAL_VERSION = 2;
const LEGACY_ACTIVATION_JOURNAL_VERSION = 1;
const ARTIFACT_DESCRIPTOR_VERSION = 1;
const DEFAULT_STAGING_RETENTION_MAX_COUNT = 5;
// A digest of the component, not its name, follows the uuid in a claim's name: a long name would pass the filename
// limit.
const CLAIMING_PREFIX = '.claiming-';
const CLAIMING_UUID_LENGTH = 36;
const CLAIM_OWNER_DIGEST_LENGTH = 16;

/** `deployment_stagingRetention_maxCount`; 0 keeps none. Only a number or numeric string counts, so `true`/`[]`/blank cannot become "keep nothing". */
export function getStagingRetentionMaxCount(): number {
	const configured = getConfigValue(CONFIG_PARAMS.DEPLOYMENT_STAGINGRETENTION_MAXCOUNT);
	if (typeof configured !== 'number' && typeof configured !== 'string') return DEFAULT_STAGING_RETENTION_MAX_COUNT;
	if (typeof configured === 'string' && configured.trim() === '') return DEFAULT_STAGING_RETENTION_MAX_COUNT;
	const parsed = Number(configured);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_STAGING_RETENTION_MAX_COUNT;
}

const DEFAULT_PREVIEW_STAGING_RETENTION_MAX_COUNT = 1;

function retentionCount(configured: unknown): number | undefined {
	if (typeof configured !== 'number' && typeof configured !== 'string') return undefined;
	if (typeof configured === 'string' && configured.trim() === '') return undefined;
	const parsed = Number(configured);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

/**
 * How many dormant builds one component keeps: `deployment.previews.stagingRetention.maxCount` (default 1, so a
 * rejected release can still be restored) for a preview's release, else `deployment_stagingRetention_maxCount`. Each
 * kept build is a whole installed tree, and a preview is redeployed on every push of every open PR. Whether it is a
 * preview is read from `treePath`, the live tree unless given: the two reads deciding whether a displaced release is
 * kept must both read that release. Nothing it reads changes with the activation's own root-config effect.
 */
export async function stagingRetentionMaxCountOf(
	componentsRootDirPath: string,
	componentName: string,
	treePath: string = join(componentsRootDirPath, componentName)
): Promise<number> {
	if (await readDeploymentPreview(treePath, componentName)) {
		return (
			retentionCount(getConfigValue(CONFIG_PARAMS.DEPLOYMENT_PREVIEWS_STAGINGRETENTION_MAXCOUNT)) ??
			DEFAULT_PREVIEW_STAGING_RETENTION_MAX_COUNT
		);
	}
	return getStagingRetentionMaxCount();
}

type DormantBuild = {
	deploymentDirPath: string;
	deploymentId: string;
	completedAt: number;
};

function isDeploymentDirectoryEntry(entry: import('node:fs').Dirent): boolean {
	return entry.isDirectory() && !entry.name.startsWith('.');
}

async function presentOrAbsent(path: string): Promise<import('node:fs').Stats | undefined> {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error?.code === 'ENOENT') return undefined;
		throw error;
	});
}

/**
 * A dormant build: complete, tree present, no journal. Activation writes `.complete` moments before its
 * journal under the owner's preparation lock, so only a read under that lock is a verdict. A stale
 * `.unsettled` makes it residue instead, since only removing the directory clears that marker for workers.
 * Only ENOENT is absence; any other read error propagates so the caller preserves the entry.
 */
async function dormantBuildAt(deploymentDirPath: string, owner: string): Promise<DormantBuild | undefined> {
	const complete = await presentOrAbsent(join(deploymentDirPath, CANDIDATE_COMPLETE_MARKER));
	if (!complete) return undefined;
	if (await presentOrAbsent(join(deploymentDirPath, UNSETTLED_MARKER))) return undefined;
	const tree = await presentOrAbsent(join(deploymentDirPath, owner));
	if (!tree || !(tree.isDirectory() || tree.isSymbolicLink())) return undefined;
	return { deploymentDirPath, deploymentId: basename(deploymentDirPath), completedAt: complete.mtimeMs };
}

/**
 * Remove the oldest dormant builds beyond `maxCount`. The caller must hold the component's preparation lock;
 * every catalogued build is re-derived under it before the kept set is chosen, so a catalog read unlocked
 * cannot hold or miss a slot. Never throws: a failure must neither fail a component closed nor replace a
 * deploy's own error.
 *
 * A `pinned` id is never evicted. A delayed activation runs this preamble under the same lock it is about to
 * activate under, so without the pin retention would delete the artifact the request named — immediately, when the
 * knob is `0` — and a settlement's pins keep the releases it just put back. Pins are applied after the kept set is
 * chosen, so each pinned build in the eviction tail leaves one more than `maxCount` on disk until a pass that does
 * not pin it.
 */
export async function pruneDormantBuilds(
	componentName: string,
	builds: DormantBuild[],
	maxCount: number,
	pinned?: string | readonly string[]
): Promise<void> {
	const pins = new Set(typeof pinned === 'string' ? [pinned] : (pinned ?? []));
	const current: DormantBuild[] = [];
	const seen = new Set<string>();
	for (const build of builds) {
		if (seen.has(build.deploymentDirPath)) continue;
		seen.add(build.deploymentDirPath);
		try {
			const fresh = await dormantBuildAt(build.deploymentDirPath, componentName);
			if (fresh && !(await presentOrAbsent(join(build.deploymentDirPath, ACTIVATION_JOURNAL)))) current.push(fresh);
		} catch (error) {
			logger.warn(
				`Leaving deploy staging ${build.deploymentDirPath} out of retention; it could not be read:`,
				errorForLog(error)
			);
		}
	}
	const evictions = current
		.sort(
			(left, right) =>
				right.completedAt - left.completedAt ||
				(left.deploymentId < right.deploymentId ? -1 : left.deploymentId > right.deploymentId ? 1 : 0)
		)
		.slice(Math.max(0, maxCount))
		.filter((build) => !pins.has(build.deploymentId));
	for (const build of evictions) {
		try {
			await rm(build.deploymentDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
			logger.debug?.(
				`Pruned dormant staged build ${build.deploymentId} of ${componentName} beyond deployment_stagingRetention_maxCount=${maxCount}`
			);
		} catch (error) {
			logger.warn(
				`Could not prune dormant staged build ${build.deploymentDirPath} of ${componentName}; it remains beyond ` +
					`deployment_stagingRetention_maxCount=${maxCount}:`,
				errorForLog(error)
			);
		}
	}
}

/** Every dormant build a component owns; an unreadable directory is left out and logged. */
async function dormantBuildsOf(componentsRootDirPath: string, componentName: string): Promise<DormantBuild[]> {
	const stagingRoot = join(componentsRootDirPath, DEPLOY_STAGING_DIR);
	let deployments;
	try {
		deployments = await readdir(stagingRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
	const builds: DormantBuild[] = [];
	for (const deployment of deployments) {
		if (!isDeploymentDirectoryEntry(deployment)) continue;
		const deploymentDirPath = join(stagingRoot, deployment.name);
		try {
			if ((await candidateComponentName(deploymentDirPath)) !== componentName) continue;
			if (await presentOrAbsent(join(deploymentDirPath, ACTIVATION_JOURNAL))) continue;
			const build = await dormantBuildAt(deploymentDirPath, componentName);
			if (build) builds.push(build);
		} catch (error) {
			logger.warn(
				`Leaving deploy staging ${deploymentDirPath} out of retention; it could not be read:`,
				errorForLog(error)
			);
		}
	}
	return builds;
}

/**
 * Best-effort fsync of a directory. Best-effort by necessity — Node cannot fsync a directory on Windows —
 * which is why roll-forward requires journal + candidate + complete marker to all be observable: a lost
 * directory update then degrades to a roll back, never to a wrong decision. See DESIGN.md.
 */
async function syncDirectory(dirPath: string): Promise<void> {
	let handle;
	try {
		handle = await open(dirPath, 'r');
	} catch (error) {
		// Same split as `sync` below and as the file path: Windows cannot open a directory for fsync at all,
		// and a directory removed by cleanup is not a fault either — but an EIO opening it is.
		if (!isUnsupportedSync(error) && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
		logger.trace?.(`Directory sync of ${dirPath} unavailable: ${errorMessage(error)}`);
		return;
	}
	try {
		await handle.sync();
	} catch (error) {
		// A platform that will not sync directories is tolerated, a storage failure is not: suppressing
		// EIO/ENOSPC here would let a lost directory entry look durable. The `finally` closes the handle.
		if (!isUnsupportedSync(error)) throw error;
		logger.trace?.(`Directory sync of ${dirPath} unsupported: ${errorMessage(error)}`);
	} finally {
		// Swallowed: this runs outside any compensation block, so a rejecting close would surface as an
		// activation failure for something already best-effort.
		await handle.close().catch((error) => logger.trace?.(`Closing ${dirPath} failed: ${errorMessage(error)}`));
	}
}

/**
 * A rename changes an entry in BOTH parents, so both are synced: a surviving source entry reads as
 * "candidate still there" and would roll an already-completed activation forward twice.
 */
async function syncRenameParents(fromPath: string, toPath: string): Promise<void> {
	const parents = new Set([dirname(fromPath), dirname(toPath)]);
	for (const parent of parents) await syncDirectory(parent);
}

// Deliberately NOT `EEXIST`/`ENOTEMPTY`/`ENOTDIR`/`EISDIR`: those say the destination exists, which
// nothing here clears between attempts, so waiting on them would only delay reporting a tree something
// recreated — the case `settleInterruptedActivation` fails closed rather than guessing.
// `rollbackExtractedDirectory` does retry them, because its placeholder logic repairs the destination.
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_BUDGET_MS = 5000;
const RENAME_RETRY_INITIAL_DELAY_MS = 10;
const RENAME_RETRY_MAX_DELAY_MS = 500;

/**
 * Rename, waiting out a holder that has not let go yet — on Windows a rename is refused outright while
 * anything still has a handle in the source tree.
 *
 * `onBackoff` replaces the sleep between attempts; `deadline` lets a rename it performs share this
 * call's budget instead of opening its own.
 */
async function renameThroughTransientHolder(
	fromPath: string,
	toPath: string,
	options: { onBackoff?: (delayMs: number, deadline: number) => Promise<void>; deadline?: number } = {}
): Promise<void> {
	const deadline = options.deadline ?? performance.now() + RENAME_RETRY_BUDGET_MS;
	let delayMs = RENAME_RETRY_INITIAL_DELAY_MS;
	for (let attempts = 1; ; attempts++) {
		try {
			await rename(fromPath, toPath);
			if (attempts > 1) {
				logger.warn(`Renamed ${fromPath} to ${toPath} only on attempt ${attempts}; something was holding it`);
			}
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? '';
			if (!TRANSIENT_RENAME_CODES.has(code)) throw error;
			if (performance.now() >= deadline) {
				// Which side was still there separates a holder on the source from a destination something
				// recreated, and neither survives on the rethrown error. A failed probe reports its own code:
				// an `EPERM` reading the destination is itself evidence, and calling it absent would send the
				// next investigation the wrong way.
				const state = async (path: string) =>
					lstat(path).then(
						() => 'present',
						(probeError) => (probeError as NodeJS.ErrnoException)?.code ?? 'unreadable'
					);
				logger.warn(
					`Could not rename ${fromPath} to ${toPath}: ${code} after ${attempts} attempts ` +
						`(source ${await state(fromPath)}, destination ${await state(toPath)})`
				);
				throw error;
			}
			if (options.onBackoff) await options.onBackoff(delayMs, deadline);
			else await delay(delayMs);
			delayMs = Math.min(delayMs * 2, RENAME_RETRY_MAX_DELAY_MS);
		}
	}
}

/**
 * Write a control file so its final name NEVER exists with partial contents. Opening the final path with
 * `wx` publishes the directory entry before anything is written, so a crash in between leaves a zero-byte
 * file — which for the journal means "unreadable", failing a component closed over a deploy that had not
 * actually started. Contents land in a temp name, are fsynced, and only then renamed into place.
 */
async function writeControlFileDurably(filePath: string, contents: string): Promise<void> {
	const tempPath = `${filePath}.partial-${process.pid}-${randomUUID()}`;
	const handle = await open(tempPath, 'wx', 0o600);
	try {
		await handle.writeFile(contents, 'utf8');
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		// `wx` on the temp name plus this rename keeps the EEXIST semantics callers rely on to detect a
		// retry of the same activation.
		await link(tempPath, filePath);
	} finally {
		await rm(tempPath, { force: true });
	}
	await syncDirectory(dirname(filePath));
}

type ActivationJournal = {
	v: number;
	component: string;
	candidateId: string;
	rootConfig: RootConfigEffect;
};

function candidateCompleteMarkerPath(componentDirPath: string, deploymentId: string): string {
	return join(candidateDeploymentDirPath(componentDirPath, deploymentId), CANDIDATE_COMPLETE_MARKER);
}

function candidateComponentFilePath(componentDirPath: string, deploymentId: string): string {
	return join(candidateDeploymentDirPath(componentDirPath, deploymentId), CANDIDATE_COMPONENT_FILE);
}

function activationJournalPath(componentDirPath: string, deploymentId: string): string {
	return join(candidateDeploymentDirPath(componentDirPath, deploymentId), ACTIVATION_JOURNAL);
}

function candidateArtifactFilePath(componentDirPath: string, deploymentId: string): string {
	return join(candidateDeploymentDirPath(componentDirPath, deploymentId), CANDIDATE_ARTIFACT_FILE);
}

export type ArtifactDescriptor = {
	v: number;
	component: string;
	/** The root-config entry to publish with the activation; `null` for a payload build, which owns none. */
	rootConfig: Record<string, unknown> | null;
	/** A payload build that set any routing key owns all of them; absent for one that set none. */
	routing?: PayloadRouting;
	installationIsOpaque: boolean;
	isolated: boolean;
};

/**
 * Read and fully validate a staged artifact's descriptor. Every field is checked, not just the ones the
 * caller happens to use: a descriptor is activation input for a build this process did not make, possibly
 * not even on this node, so a partially-checked one is a way to activate under someone else's intent.
 * Absence is `undefined`; anything present but unusable throws, because a staged artifact that cannot
 * describe itself must be refused rather than activated under defaults.
 */
async function readArtifactDescriptor(
	deploymentDirPath: string,
	componentName: string
): Promise<ArtifactDescriptor | undefined> {
	const descriptorPath = join(deploymentDirPath, CANDIDATE_ARTIFACT_FILE);
	// The artifact the caller named exists and is theirs, but does not describe a build this can activate —
	// a conflict with what is on disk, not a server fault.
	const unusable = (message: string) => new ClientError(message, 409);
	const raw = await readFile(descriptorPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error?.code === 'ENOENT') return undefined;
		throw error;
	});
	if (raw === undefined) return undefined;
	let parsed: any;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw unusable(`Artifact descriptor ${descriptorPath} is not readable JSON: ${errorMessage(error)}`);
	}
	if (!parsed || typeof parsed !== 'object' || parsed.v !== ARTIFACT_DESCRIPTOR_VERSION) {
		throw unusable(`Artifact descriptor ${descriptorPath} is version ${parsed?.v}, which this build cannot activate`);
	}
	if (!isJoinableComponentName(parsed.component) || parsed.component !== componentName) {
		throw unusable(
			`Artifact descriptor ${descriptorPath} names component '${parsed.component}', not '${componentName}'`
		);
	}
	if (typeof parsed.installationIsOpaque !== 'boolean' || typeof parsed.isolated !== 'boolean') {
		throw unusable(`Artifact descriptor ${descriptorPath} does not record its build's runtime decisions`);
	}
	if (parsed.rootConfig !== null && (typeof parsed.rootConfig !== 'object' || Array.isArray(parsed.rootConfig))) {
		throw unusable(`Artifact descriptor ${descriptorPath} does not record a root-config entry or its absence`);
	}
	// Admission reads one field and publication writes the other, so two authorities that disagree would
	// admit one isolation and then publish the opposite.
	if (parsed.routing !== undefined) {
		if (parsed.rootConfig !== null) {
			throw unusable(`Artifact descriptor ${descriptorPath} records both a root-config entry and payload routing`);
		}
		try {
			assertPayloadRouting(componentName, parsed.routing);
		} catch (error) {
			throw unusable(
				`Artifact descriptor ${descriptorPath} records routing that cannot be published: ${errorMessage(error)}`
			);
		}
	}
	const publishedIsolation = parsed.rootConfig
		? Boolean(parsed.rootConfig.isolated)
		: parsed.routing
			? parsed.routing.isolated === true
			: undefined;
	if (publishedIsolation !== undefined && publishedIsolation !== parsed.isolated) {
		throw unusable(
			`Artifact descriptor ${descriptorPath} admits isolated=${parsed.isolated} but publishes ` +
				`isolated=${publishedIsolation}`
		);
	}
	return parsed as ArtifactDescriptor;
}

export async function releaseRoutingOf(
	componentDirPath: string,
	componentName: string,
	deploymentId: string
): Promise<PayloadRouting | null | undefined> {
	try {
		const descriptor = await readArtifactDescriptor(
			candidateDeploymentDirPath(componentDirPath, deploymentId),
			componentName
		);
		return descriptor && publishedRouting(descriptor.rootConfig, descriptor.routing);
	} catch (error) {
		logger.warn?.(`Could not read the routing of ${componentName}'s release ${deploymentId}:`, error);
		return undefined;
	}
}

const SEPARATORS_IN_LINK_TARGETS = process.platform === 'win32' ? /[\\/]/ : /\//;

const LOADER_OWNED_LINKS = new Set(['harper', 'harperdb']);

function namesHarperInstall(target: string): boolean {
	const installPath = PACKAGE_ROOT.toLowerCase();
	const linkPath = target.toLowerCase();
	if (linkPath === installPath) return true;
	if (process.platform !== 'win32') return false;
	const windowsTarget = linkPath.replace(/[\\/]+$/, '');
	return windowsTarget === installPath || windowsTarget === win32.toNamespacedPath(PACKAGE_ROOT).toLowerCase();
}

/**
 * Reject a staged artifact that reaches outside itself, apart from the loader's runtime links.
 *
 * Certification fsyncs the tree but follows no links, and the post-swap relocation repair deliberately
 * leaves external targets alone — so a symlink into a directory this artifact does not own is a hole in
 * "activate exactly the bytes that were certified": the target can be edited, or replaced wholesale,
 * between the stage and the activation. An immediate deploy is not exposed to this, because certification
 * and activation happen within one call; the delay is what makes it reachable.
 *
 */
async function assertOwnedArtifactTree(
	candidateDirPath: string,
	componentName: string,
	action: 'stage' | 'activate' = 'stage'
): Promise<void> {
	// The operator supplied a component that cannot be staged (400); or the artifact they named exists and is
	// theirs but is no longer what was certified (409). Neither is a server fault, and both reached the
	// operations handler as a bare 500 until a live run showed what that looks like to a caller.
	const refuse = (message: string) => new ClientError(message, action === 'stage' ? 400 : 409);
	const ownedRoot = await realpath(candidateDirPath);
	const loaderOwnedDir = join(candidateDirPath, 'node_modules');
	let installRealpath: Promise<string | undefined> | undefined;
	const walk = async (dirPath: string): Promise<void> => {
		const entries = await readdir(dirPath, { withFileTypes: true });
		for (const entry of entries) {
			const entryPath = join(dirPath, entry.name);
			if (entry.isDirectory()) {
				await walk(entryPath);
				continue;
			}
			// Junctions report as symbolic links here, which is what makes this cover Windows.
			if (!entry.isSymbolicLink()) continue;
			const harperModule = LOADER_OWNED_LINKS.has(entry.name) && basename(dirPath) === 'node_modules';
			// The loader reconciles the application's top-level links even when their target is stale.
			if (harperModule && dirPath === loaderOwnedDir) continue;
			// An unresolvable link is rejected for the same reason a foreign one is: nothing certified what
			// it will resolve to by the time somebody activates it.
			const target = await realpath(entryPath).catch(() => undefined);
			if (target === undefined || (target !== ownedRoot && !target.startsWith(ownedRoot + sep))) {
				// A direct target survives the swap. Similar spellings can name distinct directories.
				if (
					harperModule &&
					target !== undefined &&
					namesHarperInstall(await readlink(entryPath).catch(() => '')) &&
					target === (await (installRealpath ??= realpath(PACKAGE_ROOT).catch(() => undefined)))
				) {
					continue;
				}
				throw refuse(
					`Cannot ${action} ${componentName}: ${entryPath} links outside the build to ${target ?? 'a missing target'}, ` +
						`so the bytes activated later would not be the bytes this build certified`
				);
			}
			// `repairRelocatedDependencyLinks` re-points links after the swap, but it runs PAST THE COMMIT
			// POINT and can only warn — it logs and continues on a failed re-point, and skips a whole subtree
			// on EACCES/EMFILE — so a component could go live holding a link to a path that no longer exists
			// while the operation reports success. Staging fails closed instead. The cost: npm writes absolute
			// junctions under `node_modules` on Windows for a `file:`/workspace dependency, so such a component
			// deploys immediately but cannot be staged until its links are relative.
			const linkTarget = await readlink(entryPath);
			if (isAbsolute(linkTarget)) {
				throw refuse(
					`Cannot ${action} ${componentName}: ${entryPath} names its target inside the build by absolute path ` +
						`(${linkTarget}), which activation moves. Re-link it relatively — on Windows, npm ` +
						`writes absolute junctions for 'file:' and workspace dependencies, so those have to be relative ` +
						`before the component can be staged.`
				);
			}
			// Where the link ENDS UP is not enough: a target that leaves the candidate and comes back resolves
			// inside it today and somewhere else once activation renames the tree, because the same relative
			// expression is then evaluated from `components/<component>/…`. Counting `..` segments does not
			// catch it either, since an intermediate symlink (`up -> ..`) reduces depth without spelling it.
			// So every PREFIX of the walk is resolved, with symlinks followed as the filesystem will follow
			// them, and each one has to still be inside the candidate.
			let prefix = dirname(entryPath);
			// Only Windows treats a backslash as a separator. On POSIX it is an ordinary filename character, so
			// splitting on it there turns a link to the single legal entry `..\asset` — which resolves inside
			// the candidate and keeps resolving there after relocation — into `..` plus `asset`, and refuses a
			// component that never left its own tree.
			for (const segment of linkTarget.split(SEPARATORS_IN_LINK_TARGETS)) {
				if (segment === '' || segment === '.') continue;
				prefix = await realpath(join(prefix, segment)).catch(() => join(prefix, segment));
				if (prefix !== ownedRoot && !prefix.startsWith(ownedRoot + sep)) {
					throw refuse(
						`Cannot ${action} ${componentName}: ${entryPath} reaches ${prefix} on its way to ${linkTarget}, ` +
							`leaving the build — after activation moves the tree that path resolves somewhere else`
					);
				}
			}
		}
	};
	await walk(candidateDirPath);
}

/** Record the build's decisions beside the candidate. Called before `.complete`, which vouches for it. */
async function writeArtifactDescriptor(
	componentDirPath: string,
	deploymentId: string,
	descriptor: ArtifactDescriptor
): Promise<void> {
	try {
		await writeControlFileDurably(
			candidateArtifactFilePath(componentDirPath, deploymentId),
			JSON.stringify(descriptor)
		);
	} catch (error) {
		// An existing descriptor belongs to this same artifact — the id is claimed exclusively, so nothing
		// else can have written one — which makes this a retry of its own stage rather than a conflict.
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
	}
}

async function writeDeploymentProvenance(
	candidateDirPath: string,
	componentName: string,
	deploymentId: string,
	preview?: PreviewMetadata
): Promise<void> {
	const markerPath = join(candidateDirPath, DEPLOYMENT_PROVENANCE_FILE);
	await rm(markerPath, { recursive: true, force: true });
	await writeControlFileDurably(markerPath, formatDeploymentProvenance(componentName, deploymentId, preview));
}

/** The preview metadata of the release live at `treePath`; undefined when it is not a preview or cannot be read. */
export async function readDeploymentPreview(
	treePath: string,
	componentName: string
): Promise<PreviewMetadata | undefined> {
	const raw = await readFile(join(treePath, DEPLOYMENT_PROVENANCE_FILE), 'utf8').catch(() => undefined);
	return raw === undefined ? undefined : parseDeploymentPreview(raw, componentName);
}

/**
 * A link carries no provenance, whatever its target holds. A read that fails propagates rather than reading as
 * absent.
 */
export async function readDeploymentProvenance(treePath: string, componentName: string): Promise<string | undefined> {
	const tree = await presentOrAbsent(treePath);
	if (!tree?.isDirectory()) return undefined;
	const raw = await readFile(join(treePath, DEPLOYMENT_PROVENANCE_FILE), 'utf8').catch(
		(error: NodeJS.ErrnoException) => {
			if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return undefined;
			throw error;
		}
	);
	return raw === undefined ? undefined : parseDeploymentProvenance(raw, componentName);
}

export function liveDeploymentIdOf(componentsRootDirPath: string, componentName: string): Promise<string | undefined> {
	return readDeploymentProvenance(join(componentsRootDirPath, componentName), componentName);
}

export interface KeptRelease {
	deployment_id: string;
	/** `staged`: built and never live on this node; `kept`: the release an activation replaced here. */
	state: 'staged' | 'kept';
	/** When it was built, or for a kept release, replaced. */
	at: number;
	size: number;
}

/**
 * The releases a component's `deployment_id` can activate on this node: its dormant builds, as retention counts
 * them, so residue and other components' builds are left out. Read without the preparation lock, so it describes
 * the moment it was read; a build mid-activation can appear or vanish.
 */
export async function keptReleasesOf(componentsRootDirPath: string, componentName: string): Promise<KeptRelease[]> {
	const releases: KeptRelease[] = [];
	for (const build of await dormantBuildsOf(componentsRootDirPath, componentName)) {
		const complete = await readFile(join(build.deploymentDirPath, CANDIDATE_COMPLETE_MARKER), 'utf8').catch(() => '');
		releases.push({
			deployment_id: build.deploymentId,
			state: complete === KEPT_RELEASE_MARKER ? 'kept' : 'staged',
			at: Math.round(build.completedAt),
			size: await treeSize(join(build.deploymentDirPath, componentName)),
		});
	}
	return releases.sort((left, right) => right.at - left.at);
}

/** Every component with a live tree or a deployment directory on this node, so a stage nobody activated counts. */
export async function componentsWithReleases(componentsRootDirPath: string, strict = false): Promise<string[]> {
	const entriesOf = (path: string) =>
		readdir(path, { withFileTypes: true }).catch((error) => {
			if (strict && error?.code !== 'ENOENT') throw error;
			return [];
		});
	const names = new Set<string>();
	for (const entry of await entriesOf(componentsRootDirPath)) {
		if ((entry.isDirectory() || entry.isSymbolicLink()) && isJoinableComponentName(entry.name)) names.add(entry.name);
	}
	const stagingRoot = join(componentsRootDirPath, DEPLOY_STAGING_DIR);
	for (const entry of await entriesOf(stagingRoot)) {
		if (!isDeploymentDirectoryEntry(entry)) continue;
		const owner = await candidateComponentName(join(stagingRoot, entry.name)).catch(() => undefined);
		if (isJoinableComponentName(owner)) names.add(owner);
	}
	return [...names].sort();
}

/** Bytes of every regular file under a tree, without following links. */
async function treeSize(dirPath: string): Promise<number> {
	let total = 0;
	const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		const entryPath = join(dirPath, entry.name);
		if (entry.isDirectory()) total += await treeSize(entryPath);
		else if (entry.isFile()) total += (await lstat(entryPath).catch(() => undefined))?.size ?? 0;
	}
	return total;
}

async function isDeploymentRecord(deploymentDirPath: string, componentName: string): Promise<boolean> {
	if ((await candidateComponentName(deploymentDirPath)) !== componentName) return false;
	if (!(await presentOrAbsent(join(deploymentDirPath, CANDIDATE_COMPLETE_MARKER)))) return false;
	for (const unexpected of [ACTIVATION_JOURNAL, UNSETTLED_MARKER, componentName]) {
		if (await presentOrAbsent(join(deploymentDirPath, unexpected))) return false;
	}
	try {
		return (await readArtifactDescriptor(deploymentDirPath, componentName)) !== undefined;
	} catch (error) {
		if (error instanceof ClientError) return false;
		throw error;
	}
}

/**
 * "Not live" does not make a record stale: a crash between the commit and the re-home leaves the displaced tree in
 * `.deploy-aside`, retired or not, and a scan can reach the record before the journal that re-homes into it.
 */
async function deploymentRecordIsReferenced(
	componentsRootDirPath: string,
	componentName: string,
	deploymentId: string
): Promise<boolean> {
	const liveDirPath = join(componentsRootDirPath, componentName);
	if ((await readDeploymentProvenance(liveDirPath, componentName)) === deploymentId) return true;
	const asideStagingDir = extractionStagingDirectory(liveDirPath);
	const entries = await readdir(asideStagingDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error?.code === 'ENOENT') return [];
		throw error;
	});
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith(IN_PROGRESS_ASIDE_PREFIX)) continue;
		if ((await readDeploymentProvenance(join(asideStagingDir, entry.name), componentName)) === deploymentId) {
			return true;
		}
	}
	return false;
}

async function isReferencedDeploymentRecord(
	componentsRootDirPath: string,
	deploymentDirPath: string,
	owner: string
): Promise<boolean> {
	for (const expected of [CANDIDATE_COMPLETE_MARKER, CANDIDATE_ARTIFACT_FILE]) {
		if (!(await presentOrAbsent(join(deploymentDirPath, expected)))) return false;
	}
	if (await presentOrAbsent(join(deploymentDirPath, owner))) return false;
	return deploymentRecordIsReferenced(componentsRootDirPath, owner, basename(deploymentDirPath));
}

/** A failed read keeps the directory: a leftover record costs a few bytes, a lost one costs the release. */
async function keepsDeploymentRecord(deploymentDirPath: string): Promise<boolean> {
	return presentOrAbsent(join(deploymentDirPath, CANDIDATE_ARTIFACT_FILE)).then(Boolean, () => true);
}

/**
 * Retention orders by `.complete`'s mtime, and a kept release has to outrank stages nobody activated. Its content,
 * which nothing that settles or retains a build reads, says the build was live here once (`list_releases`).
 */
async function refreshCompletedAt(deploymentDirPath: string, componentName: string, deploymentId: string) {
	await writeFile(join(deploymentDirPath, CANDIDATE_COMPLETE_MARKER), KEPT_RELEASE_MARKER).catch((error) =>
		logger.debug?.(`Could not mark deployment ${deploymentId} of ${componentName} as kept: ${errorMessage(error)}`)
	);
	for (let attempt = 1; ; attempt++) {
		const now = new Date();
		try {
			await utimes(join(deploymentDirPath, CANDIDATE_COMPLETE_MARKER), now, now);
			return;
		} catch (error) {
			if (attempt >= 3) {
				logger.warn(
					`Kept deployment ${deploymentId} of ${componentName}, but retention may evict it ahead of older ` +
						`builds: ${errorMessage(error)}`
				);
				return;
			}
			await delay(100 * attempt);
		}
	}
}

type DisplacedReleaseRetention = { verdict: 'kept'; deploymentId: string } | { verdict: 'ineligible' | 'failed' };

/**
 * Only an explicit retention decision deletes a displaced tree: `failed` leaves it for the next preparation to retry.
 * A failure after the rename propagates, as the aside syncs around it do.
 */
async function retainDisplacedRelease(
	componentsRootDirPath: string,
	componentName: string,
	displacedTreePath: string
): Promise<DisplacedReleaseRetention> {
	const keepNone = (await stagingRetentionMaxCountOf(componentsRootDirPath, componentName, displacedTreePath)) === 0;
	let record: { deploymentId: string; recordDirPath: string } | undefined;
	try {
		const deploymentId = await readDeploymentProvenance(displacedTreePath, componentName);
		if (deploymentId !== undefined) {
			const recordDirPath = join(componentsRootDirPath, DEPLOY_STAGING_DIR, deploymentId);
			if (await isDeploymentRecord(recordDirPath, componentName)) record = { deploymentId, recordDirPath };
		}
	} catch (error) {
		if (keepNone) return { verdict: 'ineligible' };
		logger.warn(
			`Could not tell whether the previous release of ${componentName} at ${displacedTreePath} can be kept; ` +
				`leaving it for its next deploy:`,
			errorForLog(error)
		);
		return { verdict: 'failed' };
	}
	if (!record) return { verdict: 'ineligible' };
	const { deploymentId, recordDirPath } = record;
	if (keepNone) {
		// Nothing will ever put the tree back into its record, so the record goes with it.
		await rm(recordDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) =>
			logger.warn(`Could not remove the record of deployment ${deploymentId} of ${componentName}:`, errorForLog(error))
		);
		return { verdict: 'ineligible' };
	}
	const keptTreePath = join(recordDirPath, componentName);
	try {
		await renameThroughTransientHolder(displacedTreePath, keptTreePath);
	} catch (error) {
		logger.warn(
			`Could not keep the previous release of ${componentName} as deployment ${deploymentId}; leaving it for ` +
				`its next deploy:`,
			errorForLog(error)
		);
		return { verdict: 'failed' };
	}
	await syncRenameParents(displacedTreePath, keptTreePath);
	await refreshCompletedAt(recordDirPath, componentName, deploymentId);
	logger.trace?.(`Kept the previous release of ${componentName} as dormant deployment ${deploymentId}`);
	return { verdict: 'kept', deploymentId };
}

/**
 * A component name safe to join onto the components root: no separator, no traversal, not dot-prefixed.
 * Applied to EVERY source of the name — the journal and the sidecar — because validating one and trusting
 * the other is how a corrupt record reaches an unrelated directory.
 */
function isJoinableComponentName(name: unknown): name is string {
	return (
		typeof name === 'string' &&
		name.length > 0 &&
		name === basename(name) &&
		name !== '.' &&
		name !== '..' &&
		!name.startsWith('.')
	);
}

/**
 * Read an activation journal. Absent is `undefined` — no activation was attempted. Anything else THROWS:
 * a truncated or unknown-version journal is an interrupted activation whose intent cannot be read, and
 * both guesses are destructive (publish a rejected release, or discard a good one), so the component is
 * failed closed instead.
 */
async function readActivationJournal(journalPath: string): Promise<ActivationJournal | undefined> {
	let raw: string;
	try {
		raw = await readFile(journalPath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
	let parsed: any;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`Activation journal ${journalPath} could not be parsed: ${errorMessage(error)}`);
	}
	if (parsed?.v !== ACTIVATION_JOURNAL_VERSION && parsed?.v !== LEGACY_ACTIVATION_JOURNAL_VERSION) {
		throw new Error(
			`Activation journal ${journalPath} has version ${JSON.stringify(parsed?.v)}, expected ${LEGACY_ACTIVATION_JOURNAL_VERSION} or ${ACTIVATION_JOURNAL_VERSION}`
		);
	}
	if (!isJoinableComponentName(parsed.component) || typeof parsed.candidateId !== 'string') {
		throw new Error(`Activation journal ${journalPath} does not identify its component and candidate`);
	}
	// The journal must describe the directory it sits in. A syntactically valid journal naming someone
	// else's deployment would otherwise let recovery act on a component from the wrong record.
	if (parsed.candidateId !== basename(dirname(journalPath))) {
		throw new Error(
			`Activation journal ${journalPath} names candidate '${parsed.candidateId}', which is not its own deployment`
		);
	}
	let rootConfig: RootConfigEffect;
	if (parsed.v === LEGACY_ACTIVATION_JOURNAL_VERSION) {
		// A v1 activation published config outside its journal: a staged artifact published its descriptor's
		// entry between the first rename and the commit, so a crash in that window is exactly the one whose
		// effect the descriptor still records; an immediate deploy published before it built, so there is
		// nothing left to do for it.
		const descriptor = await readArtifactDescriptor(dirname(journalPath), parsed.component);
		rootConfig = descriptor
			? rootConfigEffectFromDeclaration(descriptor.rootConfig, descriptor.routing)
			: { kind: 'keep' };
	} else {
		if (!isRootConfigEffect(parsed.rootConfig) || parsed.rootConfig.kind === 'remove') {
			throw new Error(`Activation journal ${journalPath} does not record its root-config effect`);
		}
		rootConfig = parsed.rootConfig;
	}
	if (rootConfig.kind === 'set' || (rootConfig.kind === 'unset-package' && rootConfig.routing)) {
		try {
			if (rootConfig.kind === 'set') assertApplicationConfig(parsed.component, rootConfig.entry as any);
			else assertPayloadRouting(parsed.component, rootConfig.routing);
		} catch (error) {
			throw new Error(
				`Activation journal ${journalPath} records a root-config entry that cannot be published: ${errorMessage(error)}`,
				{ cause: error }
			);
		}
	}
	return { v: parsed.v, component: parsed.component, candidateId: parsed.candidateId, rootConfig };
}

/**
 * The deployment directory holding one candidate build: `<root>/.deploy-staging/<deploymentId>`.
 *
 * The id is asserted here rather than only at the request boundary because every caller funnels through
 * this one join, and the id is now operator-supplied (`deployment_id`) or replication-supplied
 * (`_deploymentId`). A traversal-bearing id would otherwise direct both the build and its removal outside
 * `.deploy-staging`.
 */
function candidateDeploymentDirPath(componentDirPath: string, deploymentId: string): string {
	if (
		typeof deploymentId !== 'string' ||
		deploymentId.length === 0 ||
		deploymentId !== basename(deploymentId) ||
		// `basename` returns these unchanged, so the comparison above admits both.
		deploymentId === '.' ||
		deploymentId === '..'
	) {
		throw new Error(`Deployment id '${deploymentId}' is not a single path segment`);
	}
	return join(dirname(componentDirPath), DEPLOY_STAGING_DIR, deploymentId);
}

/** Where a candidate build lives: `<root>/.deploy-staging/<deploymentId>/<component>`. */
export function candidateApplicationPath(componentDirPath: string, deploymentId: string): string {
	return join(candidateDeploymentDirPath(componentDirPath, deploymentId), basename(componentDirPath));
}

function extractionStagingDirectory(componentDirPath: string): string {
	return join(dirname(componentDirPath), ASIDE_STAGING_DIR, basename(componentDirPath));
}

function retiredMarkerForAside(asidePath: string): string {
	return join(
		dirname(asidePath),
		`${RETIRED_ASIDE_PREFIX}${basename(asidePath).slice(IN_PROGRESS_ASIDE_PREFIX.length)}`
	);
}

async function retireExtractionAside(asidePath: string): Promise<string> {
	const retiredMarkerPath = retiredMarkerForAside(asidePath);
	try {
		await writeFile(retiredMarkerPath, '', { flag: 'wx', mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
	}
	return retiredMarkerPath;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function makeRollbackPlaceholderMovable(
	applicationDirPath: string,
	placeholderIdentity: { dev: bigint; ino: bigint } | undefined
): Promise<void> {
	if (!placeholderIdentity) return;
	try {
		const current = await lstat(applicationDirPath, { bigint: true });
		if (current.dev === placeholderIdentity.dev && current.ino === placeholderIdentity.ino) {
			await chmod(applicationDirPath, 0o700);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

async function identifyRollbackPlaceholder(
	applicationDirPath: string
): Promise<{ dev: bigint; ino: bigint } | undefined> {
	const userId = process.getuid?.();
	if (process.platform === 'win32' || userId === undefined || userId === 0) return undefined;
	try {
		const current = await lstat(applicationDirPath, { bigint: true });
		const permissions = Number(current.mode) & 0o777;
		if (
			(current.isDirectory() || current.isFile()) &&
			current.uid === BigInt(userId) &&
			(permissions === 0 || (current.isDirectory() && (permissions === 0o100 || permissions === 0o300)))
		) {
			return { dev: current.dev, ino: current.ino };
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	return undefined;
}

/**
 * Create a hidden staging directory and confirm it is the one we created: a real directory rather than a
 * symlink or junction substituted underneath us, restricted to the owner. Re-checked at every use rather
 * than once per deploy, because the gap between checking and writing is the exploitable part.
 */
async function ensureSecureStagingDirectory(stagingDir: string): Promise<void> {
	await mkdir(stagingDir, { recursive: true, mode: 0o700 });
	const stagingStat = await lstat(stagingDir);
	if (!stagingStat.isDirectory() || stagingStat.isSymbolicLink()) {
		throw new Error(`Component deploy staging path is not a directory: ${stagingDir}`);
	}
	if (process.platform !== 'win32' && (stagingStat.mode & 0o777) !== 0o700) {
		await chmod(stagingDir, 0o700).catch((error) =>
			logger.warn(`Could not restrict component deploy staging permissions for ${stagingDir}:`, errorForLog(error))
		);
	}
}

/**
 * Exclusive, because an operator can repeat a public id; built aside and renamed onto it, so it never appears
 * unattributed. The caller's preparation lock is what makes the verdicts on an existing directory sound.
 */
async function claimDeploymentDirectory(deploymentDirPath: string, componentName: string): Promise<void> {
	const claimDirPath = join(
		dirname(deploymentDirPath),
		`${CLAIMING_PREFIX}${randomUUID()}-${claimOwnerDigest(componentName)}`
	);
	await mkdir(claimDirPath, { mode: 0o700 });
	try {
		const claimed = await lstat(claimDirPath);
		if (!claimed.isDirectory() || claimed.isSymbolicLink()) {
			throw new Error(`Component deploy staging path is not a directory: ${claimDirPath}`);
		}
		if (process.platform !== 'win32' && (claimed.mode & 0o777) !== 0o700) {
			await chmod(claimDirPath, 0o700).catch((error) =>
				logger.warn(`Could not restrict component deploy staging permissions for ${claimDirPath}:`, errorForLog(error))
			);
		}
		await publishClaimOwnership(claimDirPath, componentName);
		for (let attempt = 1; ; attempt++) {
			// Checked first: Windows refuses a rename onto an existing directory with a transient holder's EPERM.
			if (!(await presentOrAbsent(deploymentDirPath))) {
				try {
					await renameThroughTransientHolder(claimDirPath, deploymentDirPath);
					return;
				} catch (error) {
					// Only this component's lock can remove the claim, so a vanished source means the rename landed.
					if (!(await presentOrAbsent(claimDirPath))) return;
					if (!(await presentOrAbsent(deploymentDirPath))) throw error;
				}
			}
			if (attempt >= MAX_CLAIM_ATTEMPTS) {
				throw new ClientError(
					`Deployment id ${basename(deploymentDirPath)} was claimed again each time it was freed; deploying ` +
						`again without a deployment_id mints a fresh id`,
					409
				);
			}
			await makeRoomForClaim(deploymentDirPath, componentName);
		}
	} finally {
		// A claim that did not land names no id, so it is nobody else's.
		await rm(claimDirPath, { recursive: true, force: true }).catch(() => {});
	}
}

const MAX_CLAIM_ATTEMPTS = 3;

/** Every refusal is a conflict the caller resolves by naming another id: a 409, not a server fault. */
async function makeRoomForClaim(deploymentDirPath: string, componentName: string): Promise<void> {
	const taken = (message: string) => new ClientError(message, 409);
	const deploymentId = basename(deploymentDirPath);
	const owner = await candidateComponentName(deploymentDirPath);
	if (owner !== undefined && owner !== componentName) {
		throw taken(
			`Deployment id ${deploymentId} already holds a build of '${owner}'; a deployment id names one artifact for ` +
				`its lifetime`
		);
	}
	if (owner === undefined) {
		// Claims appear already attributed, so an EMPTY directory is only ever one a build created before naming it,
		// abandoned; `rmdir` removes nothing else.
		try {
			await rmdir(deploymentDirPath);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') return;
			if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
		}
		throw taken(
			`Deployment id ${deploymentId} is held by a directory that names no component. Remove it once you have ` +
				`determined it holds nothing you need; deploying again without a deployment_id mints a fresh id`
		);
	}
	if (await presentOrAbsent(join(deploymentDirPath, CANDIDATE_COMPLETE_MARKER))) {
		throw taken(
			`Deployment id ${deploymentId} already holds a completed build of '${componentName}'; deploy it with ` +
				`deployment_id, or deploy again to build a new one`
		);
	}
	// Nothing certified it, and this component's lock serializes its claims.
	await rm(deploymentDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

function claimOwnerDigest(componentName: string): string {
	return createHash('sha256').update(componentName).digest('hex').slice(0, CLAIM_OWNER_DIGEST_LENGTH);
}

function isClaimOf(entryName: string, componentName: string): boolean {
	return (
		entryName.startsWith(CLAIMING_PREFIX) &&
		entryName.slice(CLAIMING_PREFIX.length + CLAIMING_UUID_LENGTH + 1) === claimOwnerDigest(componentName)
	);
}

/** The caller holds the component's preparation lock, so none of its claims is in flight. */
async function sweepAbandonedClaims(stagingRoot: string, entries: import('node:fs').Dirent[], componentName: string) {
	for (const entry of entries) {
		if (!entry.isDirectory() || !isClaimOf(entry.name, componentName)) continue;
		await rm(join(stagingRoot, entry.name), { recursive: true, force: true }).catch((error) =>
			logger.warn(`Could not remove the abandoned deploy claim ${entry.name}:`, errorForLog(error))
		);
	}
}

/**
 * The claim names no id yet, so a failure burns nothing. `write` is a parameter so the failure is testable without a
 * filesystem that can be made to fail on exactly this write.
 */
export async function publishClaimOwnership(
	claimDirPath: string,
	componentName: string,
	write: (filePath: string, contents: string) => Promise<void> = writeControlFileDurably
): Promise<void> {
	try {
		await write(join(claimDirPath, CANDIDATE_COMPONENT_FILE), componentName);
	} catch (error) {
		await rm(claimDirPath, { recursive: true, force: true }).catch((cleanupError) =>
			logger.warn(`Could not remove the unfinished deploy claim ${claimDirPath}:`, errorForLog(cleanupError))
		);
		throw error;
	}
}

async function ensureExtractionStagingDirectory(asideStagingDir: string): Promise<void> {
	for (const stagingDir of [dirname(asideStagingDir), asideStagingDir]) {
		await ensureSecureStagingDirectory(stagingDir);
	}
}

/** The single component directory inside a candidate deployment directory, when there is exactly one. */
async function candidateComponentName(deploymentDirPath: string): Promise<string | undefined> {
	// The sidecar first: it is the only source that still works once the candidate has been renamed to the
	// live path, which is exactly when an unreadable journal would otherwise be unattributable.
	// Only ENOENT is absence. Swallowing every error here reported "unowned", which is a licence to act:
	// the worker verdict dropped a failure and loaded a component main had failed closed, and a deploy
	// skipped a journaled activation it owns and stalled the component in the legacy pass instead.
	const recorded = await readFile(join(deploymentDirPath, CANDIDATE_COMPONENT_FILE), 'utf8').catch(
		(error: NodeJS.ErrnoException) => {
			if (error?.code === 'ENOENT') return '';
			throw error;
		}
	);
	const named = recorded.trim();
	if (isJoinableComponentName(named)) return named;
	const entries = await readdir(deploymentDirPath, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error?.code === 'ENOENT') return [];
		throw error;
	});
	// Symlinks count: a `file:<directory>` candidate is deliberately a link, and activation already accepts
	// one. Filtering to real directories here left those candidates with no owner, so residue removal took
	// no lock and could delete a build in flight.
	//
	// Validated, because this infers an owner from a NAME. A directory-shaped control file — a corrupt
	// `.activation.json` that is a directory — would otherwise be returned as the owning component, which
	// both licenses a restore against it and is a name no component can have.
	const components = entries.filter(
		(entry) => (entry.isDirectory() || entry.isSymbolicLink()) && isJoinableComponentName(entry.name)
	);
	return components.length === 1 ? components[0].name : undefined;
}

/**
 * The deployment directory of an activation journal this component still owns, if any.
 *
 * The journal is the authority for an interrupted activation. The legacy `.deploy-aside` pass would
 * otherwise restore the displaced tree over a candidate a completed activation already renamed live, so it
 * consults this before restoring rather than relying on being sequenced after settlement: a worker
 * auto-restarted mid-activation reaches it with no settlement in front of it, and settlement that FAILS
 * deliberately keeps the journal for the next start while the same boot carries on into the legacy pass.
 */
async function journaledDeploymentForComponent(
	componentsRootDirPath: string,
	componentName: string
): Promise<string | undefined> {
	const stagingRoot = join(componentsRootDirPath, DEPLOY_STAGING_DIR);
	let deployments;
	try {
		deployments = await readdir(stagingRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
	for (const deployment of deployments) {
		if (!isDeploymentDirectoryEntry(deployment)) continue;
		const deploymentDirPath = join(stagingRoot, deployment.name);
		const journalPath = join(deploymentDirPath, ACTIVATION_JOURNAL);
		// NOTHING is swallowed here. This is the gate that authorizes restoring an old tree over what may be
		// a committed candidate, so "could not tell" has to fail closed — treating an unreadable deployment
		// as "no journal for this component" is exactly the clobber the journal exists to prevent. The blast
		// radius is narrow because the gate is only consulted where a restorable record already exists.
		//
		// Presence, not parseability: an unreadable journal is precisely the ambiguous case.
		const journaled = await lstat(journalPath).then(
			() => true,
			(error) => {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
				throw error;
			}
		);
		if (!journaled) continue;
		// EITHER name blocks, while settlement acts only when both agree. The destructive step takes the
		// conservative union; the corrective one takes the precise intersection, so a journal whose two
		// attributions disagree stalls the restore instead of licensing it, and startup recovery — which
		// keys on the journal — is what clears it. The sidecar also covers a component legitimately named
		// `component`, whose candidate path collides with the sidecar's and makes every sidecar read fail.
		const journalOwner = (await readActivationJournal(journalPath).catch(() => undefined))?.component;
		if (journalOwner === componentName) return deploymentDirPath;
		const sidecarOwner = await candidateComponentName(deploymentDirPath);
		if (sidecarOwner === componentName) return deploymentDirPath;
		// A journal nobody can attribute blocks EVERY component. It is a rare, genuinely broken state — an
		// unparseable journal whose deployment no longer holds a tree to infer from — and the alternative is
		// letting the restore proceed against a candidate this journal may well have committed. There is no
		// automated way out of it, by construction: nothing on disk says which component it belongs to. The
		// error the caller raises names the directory an operator has to resolve.
		if (journalOwner === undefined && sidecarOwner === undefined) return deploymentDirPath;
	}
	return undefined;
}

/**
 * The components a deployment's evidence implicates, when its journal and its ownership sidecar disagree
 * about whose it is — or `undefined` when there is no disagreement to act on.
 *
 * A sidecar that cannot answer is NOT disagreement: the journal names its own component and can settle it,
 * so an unreadable sidecar must not block that. Only a sidecar that reads and names something else is the
 * wedge, and then BOTH names are returned, sidecar first, because both are stuck — see
 * `splitAttributionError`.
 *
 * Separated from either call site so the decision is testable on its own: the paths that reach it include
 * one that requires a journal to appear between two reads under a lock, which no test can stage.
 */
export function splitAttributionOwners(
	journalOwner: string,
	sidecarOwner: string | undefined
): [string, string] | undefined {
	if (sidecarOwner === undefined || sidecarOwner === journalOwner) return undefined;
	return [sidecarOwner, journalOwner];
}

/**
 * The error for a deployment its journal and its ownership sidecar attribute to different components.
 *
 * Both names are wedged, so both are failed: the restore gate takes the union and blocks the sidecar's
 * component, while settlement needs the intersection and so can never clear the journal owner's. Neither
 * component's own deploy can resolve it, which is why the message names the directory to remove.
 */
function splitAttributionError(deploymentDirPath: string, journalOwner: string, sidecarOwner: string): Error {
	return new Error(
		`Deploy staging ${deploymentDirPath} is attributed to two different components: its journal names ` +
			`'${journalOwner}' and its sidecar names '${sidecarOwner}'. Neither can settle it; remove that ` +
			`directory once you have determined which tree is current.`
	);
}

/** In-progress rollback records in a component's aside directory, newest first. */
async function inProgressAsideRecords(asideStagingDir: string): Promise<string[]> {
	// ENOENT is "no aside directory yet"; anything else would report "no records" and let roll-forward
	// remove the journal while the records it should have retired are still there and still authoritative.
	const entries = await readdir(asideStagingDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error?.code === 'ENOENT') return [];
		throw error;
	});
	// Retired records excluded, the same rule `recoverOrCleanupStaleExtractionPaths` applies. A record whose
	// retire succeeded but whose best-effort sweep did not is settled, not displaced — counting it would let
	// an ordinary pre-swap state look like the "live path recreated" ambiguity and fail a healthy component
	// closed with an operator-only exit.
	const entryNames = new Set(entries.map((entry) => entry.name));
	return entries
		.filter(
			(entry) =>
				entry.name.startsWith(IN_PROGRESS_ASIDE_PREFIX) &&
				!entryNames.has(`${RETIRED_ASIDE_PREFIX}${entry.name.slice(IN_PROGRESS_ASIDE_PREFIX.length)}`)
		)
		.map((entry) => join(asideStagingDir, entry.name))
		.sort()
		.reverse();
}

/**
 * Settle journaled activations for ONE component, and bound its dormant staged builds, assuming the caller
 * already holds its preparation lock.
 *
 * Exists because the journal-first rule has to hold at every entry point, not just startup. A deploy runs
 * `recoverOrCleanupStaleExtractionPaths` first. After an activation whose retirement failed, the aside
 * still names the DISPLACED tree, so restoring it would put the old version back over the new one. That
 * pass refuses to restore against a surviving journal, but refusing is a stalled component; settling first
 * is what lets the deploy proceed.
 */
async function settleStagingForComponent(
	componentsRootDirPath: string,
	componentName: string,
	pinnedDeploymentId?: string
): Promise<void> {
	const stagingRoot = join(componentsRootDirPath, DEPLOY_STAGING_DIR);
	let deployments;
	try {
		deployments = await readdir(stagingRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw error;
	}
	await sweepAbandonedClaims(stagingRoot, deployments, componentName);
	const dormant: DormantBuild[] = [];
	const kept: string[] = [];
	for (const deployment of deployments) {
		if (!isDeploymentDirectoryEntry(deployment)) continue;
		const deploymentDirPath = join(stagingRoot, deployment.name);
		// Ownership BEFORE parsing. Reading every journal first meant a truncated journal belonging to another
		// component threw here — blocking the deploy of a healthy component because an unrelated one is
		// broken. The sidecar names the owner without parsing anything, and a deployment that does not name
		// this component is none of this deploy's business; startup recovery reports it instead.
		//
		// An ownership read that FAILS is the same situation, and skipping is safe here specifically because
		// settlement is the corrective half: if that entry does turn out to be this component's, the restore
		// gate — which takes the union and fails closed on anything it cannot attribute — is what stops the
		// legacy pass acting on it. Failing the deploy instead lets one unreadable sibling block every
		// neighbour's deploys, which is the outage this ordering exists to prevent.
		let owner: string | undefined;
		let ownerUnreadable = false;
		try {
			owner = await candidateComponentName(deploymentDirPath);
		} catch (error) {
			ownerUnreadable = true;
			logger.trace?.(
				`Ownership of ${deploymentDirPath} is unreadable while settling ${componentName}, falling back to ` +
					`its journal: ${errorMessage(error)}`
			);
		}
		if (!ownerUnreadable && owner !== componentName) continue;
		const journal = await readActivationJournal(join(deploymentDirPath, ACTIVATION_JOURNAL));
		// A journal-less directory is what a SUCCESSFUL settlement leaves when its best-effort sweep fails, so
		// this must not fail closed. An unattributable *activation* still does: `readActivationJournal` throws
		// on a journal that exists but cannot be read.
		if (!journal) {
			if (ownerUnreadable) continue;
			try {
				const build = await dormantBuildAt(deploymentDirPath, componentName);
				if (build) dormant.push(build);
			} catch (error) {
				logger.warn(
					`Leaving staged ${componentName} build ${deploymentDirPath} out of retention; it could not be read:`,
					errorForLog(error)
				);
			}
			continue;
		}
		// The journal decides, not the sidecar. Skipping on an unreadable sidecar alone would leave this
		// component's own unsettled activation in place while a new deploy proceeded over it, and an
		// activation interrupted before B1 has no rollback record for the restore gate to catch.
		if (journal.component !== componentName) continue;
		kept.push(...(await settleInterruptedActivation(componentsRootDirPath, deploymentDirPath, journal)));
	}
	await catalogueKeptReleases(stagingRoot, componentName, kept, dormant);
	const maxCount = await stagingRetentionMaxCountOf(componentsRootDirPath, componentName);
	if (dormant.length > maxCount) {
		await pruneOutsideCertification(componentsRootDirPath, componentName, dormant, maxCount, [
			...kept,
			...(pinnedDeploymentId ? [pinnedDeploymentId] : []),
		]);
	}
}

/** Under the component's preparation lock, once any interrupted activation of it is settled. */
export function withSettledComponent<T>(componentName: string, inspect: () => Promise<T>): Promise<T> {
	const componentsRootDirPath = getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
	return withComponentPreparationLock(
		join(componentsRootDirPath, componentName),
		async () => {
			await settleStagingForComponent(componentsRootDirPath, componentName);
			return inspect();
		},
		{
			purpose: 'certification-resolution',
			isOwnerAlive: (owner) => owner.pid !== process.pid || isThreadRunning(owner.threadId),
		}
	);
}

/** A predecessor a certification record names is kept through retention; an unreadable record prunes nothing. */
async function pruneOutsideCertification(
	componentsRootDirPath: string,
	componentName: string,
	builds: DormantBuild[],
	maxCount: number,
	pinned: string[]
): Promise<void> {
	const certificationPins = await certificationPinsOf(componentsRootDirPath, componentName).catch(() => undefined);
	if (!certificationPins) {
		logger.warn(`Not bounding the staged builds of ${componentName}: one of its certification records cannot be read`);
		return;
	}
	await pruneDormantBuilds(componentName, builds, maxCount, [...pinned, ...certificationPins]);
}

/** Counted and pinned, or the pass a settlement ran inside can miss what it kept, or evict it after a failed refresh. */
async function catalogueKeptReleases(
	stagingRoot: string,
	componentName: string,
	kept: string[],
	into: DormantBuild[]
): Promise<void> {
	const present = new Set(into.map((build) => build.deploymentDirPath));
	for (const deploymentId of kept) {
		const build = await dormantBuildAt(join(stagingRoot, deploymentId), componentName).catch(() => undefined);
		if (build && !present.has(build.deploymentDirPath)) {
			present.add(build.deploymentDirPath);
			into.push(build);
		}
	}
}

/**
 * Components that on-disk evidence says were left in a state nobody settled — determined READ-ONLY, so any
 * thread can reach the same verdict.
 *
 * Recovery runs on the main thread only, but the components it could not settle still have to be failed
 * closed on the workers that actually serve them, and a worker cannot be handed main's verdict: it boots
 * through its own `loadRootComponents(true)`, potentially before main finished. Recovery deliberately KEEPS
 * the evidence for anything it could not settle, so a worker can read it instead of being told.
 *
 * Only unambiguous evidence counts. A well-formed journal is NOT evidence — every healthy deploy has one
 * in flight — so this reports a journal that cannot be read at all (corrupt, unknown version, or naming
 * something other than its own deployment), which no in-flight deploy ever produces.
 */
export async function unsettleableComponentsFromDisk(componentsRootDirPath: string): Promise<Map<string, Error>> {
	const unsettleable = new Map<string, Error>();
	const stagingRoot = join(componentsRootDirPath, DEPLOY_STAGING_DIR);
	let deployments;
	try {
		deployments = await readdir(stagingRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return unsettleable;
		throw error;
	}
	for (const deployment of deployments) {
		if (!isDeploymentDirectoryEntry(deployment)) continue;
		const deploymentDirPath = join(stagingRoot, deployment.name);
		// Per deployment. `candidateComponentName` propagates every non-ENOENT error now, and this pass runs
		// where the CALLER only warns — so one unreadable deployment escaping here would drop the verdict for
		// every other component and let each of them load with no evidence checked at all.
		try {
			await verdictFor(deploymentDirPath, deployment.name, unsettleable);
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			if (!unsettleable.has(deployment.name)) unsettleable.set(deployment.name, failure);
		}
	}
	return unsettleable;
}

/** One deployment's read-only verdict. Throws rather than guessing; the caller scopes that to this entry. */
async function verdictFor(
	deploymentDirPath: string,
	deploymentName: string,
	unsettleable: Map<string, Error>
): Promise<void> {
	// Recorded by main when it failed to settle a well-formed journal. Checked first, because that case is
	// invisible to a worker otherwise.
	//
	// Only ENOENT is absence. A marker that exists but cannot be read (EIO, EACCES) must not be taken as
	// "no verdict" — that classifies the well-formed journal beside it as a healthy in-flight deploy and
	// lets the worker load a component main failed closed.
	let recorded: string | undefined;
	try {
		recorded = await readFile(join(deploymentDirPath, UNSETTLED_MARKER), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			const failure = error instanceof Error ? error : new Error(String(error));
			return record(unsettleable, await attribute(deploymentDirPath, deploymentName), failure);
		}
	}
	if (recorded !== undefined) {
		const component = await attribute(deploymentDirPath, deploymentName);
		return record(
			unsettleable,
			component,
			new Error(recorded.trim() || `Activation of ${component} could not be settled`)
		);
	}
	try {
		await readActivationJournal(join(deploymentDirPath, ACTIVATION_JOURNAL));
	} catch (error) {
		const failure = error instanceof Error ? error : new Error(String(error));
		record(unsettleable, await attribute(deploymentDirPath, deploymentName), failure);
	}
}

/**
 * Who a deployment's evidence belongs to. Falls back to the deployment id when nothing names it: a verdict
 * attributed to nothing is a verdict nobody acts on, and the id is at least something an operator can find
 * on disk. A read that FAILS is not "nothing names it" — that propagates, and the caller records it against
 * the id, so an unreadable deployment is reported rather than dropped.
 */
async function attribute(deploymentDirPath: string, deploymentName: string): Promise<string> {
	return (await candidateComponentName(deploymentDirPath)) ?? deploymentName;
}

function record(unsettleable: Map<string, Error>, component: string, failure: Error): void {
	if (!unsettleable.has(component)) unsettleable.set(component, failure);
}

/**
 * Settle activations a crash interrupted, before anything loads. Runs at startup on main and on every
 * worker — a worker can be respawned mid-activation, long after main's pass.
 *
 * Returns failures keyed by COMPONENT so the caller can fail exactly those closed and still load every
 * healthy sibling — a single unreadable journal must not take down the whole node, and must not let a
 * component load over state nobody reconciled.
 *
 */
export async function recoverInterruptedActivations(componentsRootDirPath: string): Promise<Map<string, Error>> {
	const failures = new Map<string, Error>();
	const stagingRoot = join(componentsRootDirPath, DEPLOY_STAGING_DIR);
	let deployments;
	try {
		deployments = await readdir(stagingRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return failures;
		throw error;
	}
	const dormant = new Map<string, DormantBuild[]>();
	const catalogue = (owner: string, build: DormantBuild) => {
		const builds = dormant.get(owner);
		if (!builds) dormant.set(owner, [build]);
		else if (!builds.some((existing) => existing.deploymentDirPath === build.deploymentDirPath)) builds.push(build);
	};
	const keptBy = new Map<string, string[]>();
	const keptDuring = async (owner: string, kept: string[]) => {
		if (kept.length === 0) return;
		keptBy.set(owner, [...(keptBy.get(owner) ?? []), ...kept]);
		const builds: DormantBuild[] = [];
		await catalogueKeptReleases(stagingRoot, owner, kept, builds);
		for (const build of builds) catalogue(owner, build);
	};

	for (const deployment of deployments) {
		if (!isDeploymentDirectoryEntry(deployment)) continue;
		const deploymentDirPath = join(stagingRoot, deployment.name);
		const journalPath = join(deploymentDirPath, ACTIVATION_JOURNAL);
		const fail = (component: string, error: unknown) => recordUnsettled(failures, component, error, deploymentDirPath);

		let journal: ActivationJournal | undefined;
		try {
			journal = await readActivationJournal(journalPath);
		} catch (error) {
			// The journal itself is unreadable, so its component has to be inferred from the tree it was
			// going to activate. A deployment directory holding no component tree leaves only its id.
			const attributed = await candidateComponentName(deploymentDirPath).catch(() => undefined);
			await fail(attributed ?? deployment.name, error);
			continue;
		}
		if (!journal) {
			// No activation was attempted: build residue, or a candidate abandoned mid-build. The legacy
			// in-place recovery owns any aside it left, so there is nothing to settle.
			//
			// Removed UNDER the component's lock, and only after re-checking that no journal appeared in the
			// meantime. A reload cycle can run this pass while another deploy is mid-build — its candidate
			// has no journal yet, because the journal is written after build and validation — so an unlocked
			// delete here removes a live build out from under it.
			let owner: string | undefined;
			// Who to fail, if what went wrong under the lock turns out to concern an ACTIVATION rather than
			// this branch's opportunistic cleanup. Left unset for a sweep that could not remove a settled
			// directory and for a lock a live deploy is holding: neither is an unsettled activation.
			let activationToFail: string | undefined;
			// Set when the journal that appears under the lock names someone other than the sidecar owner
			// whose lock we took. Both names are failed, exactly as on the journaled path.
			let splitOwners: [string, string] | undefined;
			const removeResidue = async () => {
				// Re-read UNDER the lock, and do not swallow: the first scan raced a deploy that can publish a
				// journal before releasing the lock, so a journal found now must be settled rather than deleted.
				// Treating a read error as "no journal" would delete the evidence instead.
				let appeared;
				try {
					appeared = await readActivationJournal(join(deploymentDirPath, ACTIVATION_JOURNAL));
				} catch (error) {
					// A journal published between the scan's read and this one, which then cannot be READ, is an
					// activation whose intent is unknowable — the one thing in this branch that has to fail
					// closed. Attributed to the sidecar's owner, since the journal cannot name itself.
					activationToFail = owner ?? deployment.name;
					throw error;
				}
				if (appeared) {
					// The lock held here was taken on the SIDECAR's owner. A journal naming someone else must not
					// be settled under it: `settleInterruptedActivation` renames and removes that other
					// component's trees, whose own deploy may hold its own lock and be mid-flight. It is also the
					// same split evidence the journaled path fails closed for both names, so it takes the same
					// route rather than a second opinion here.
					const splitNames = splitAttributionOwners(appeared.component, owner);
					if (splitNames) {
						splitOwners = splitNames;
						throw splitAttributionError(deploymentDirPath, appeared.component, splitNames[0]);
					}
					activationToFail = appeared.component;
					await keptDuring(
						appeared.component,
						await settleInterruptedActivation(componentsRootDirPath, deploymentDirPath, appeared)
					);
					// Settled. Anything that fails after this — releasing the lock, say — is not this
					// activation's, and attributing it here would fail a correctly settled component closed.
					activationToFail = undefined;
					return;
				}
				// Re-classified UNDER the lock: the unlocked read that routed this here can predate the `.complete`
				// a deploy wrote before dying, and that is a retainable build, not residue.
				const build = await dormantBuildAt(deploymentDirPath, owner!);
				if (build) {
					catalogue(owner!, build);
					return;
				}
				// A DESCRIBED artifact carrying a stale verdict is settled, not residue. `fail()` only ever writes
				// `.unsettled` beside a journal it keeps, so a marker with no journal says settlement finished
				// and only the marker's own removal was lost — which is exactly what a crash between a dormant
				// return's two unlinks leaves, and the barrier that orders them cannot run on Windows. Deleting
				// here would destroy a build somebody staged deliberately, whose payload may already have been
				// reclaimed, on the strength of a verdict that no longer applies. Clearing the marker is the
				// idempotent completion of the settlement that wrote it; an undescribed build stays disposable.
				if (await presentOrAbsent(join(deploymentDirPath, CANDIDATE_ARTIFACT_FILE))) {
					// A fault clearing the marker is not a licence to delete what it is attached to — and not a
					// licence to say nothing either. The marker survives, every worker fails the component closed
					// on it, and main reporting success is the split where main serves what every worker refuses.
					// Failing the component brings main to the workers' verdict instead, the rule the settled tail
					// follows, and leaves the artifact for the next pass to clear.
					try {
						await clearUnsettledVerdict(deploymentDirPath, owner!);
					} catch (error) {
						activationToFail = owner;
						throw error;
					}
					const settled = await dormantBuildAt(deploymentDirPath, owner!);
					if (settled) {
						logger.info?.(
							`Cleared a stale unsettled verdict from the staged build ${basename(deploymentDirPath)} of ` +
								`${owner}; its activation was already settled`
						);
						catalogue(owner!, settled);
						return;
					}
					// Cleared, and still not a retainable build — an incomplete or treeless staged directory. That
					// is residue like any other, so it falls through to the removal below.
				}
				// Re-derived under the lock too: the release may have been re-homed, or displaced, since the scan.
				if (await isReferencedDeploymentRecord(componentsRootDirPath, deploymentDirPath, owner!)) return;
				// Cleanup, not settlement. There was no activation here — this is most often the residue a
				// SUCCESSFUL settlement leaves when its own sweep failed — so a sweep that fails again cannot
				// make anything unsettled, and recording it would refuse a live component on every worker
				// until the filesystem fault cleared.
				await rm(deploymentDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) =>
					logger.warn(`Could not clean up deploy staging ${deploymentDirPath}:`, errorForLog(error))
				);
			};
			// Attribution FIRST, in its own scope, and its failure is not a verdict. A journal-less directory
			// is what a successful settlement leaves when its best-effort sweep fails, so a `fail()` here
			// wrote `.unsettled` keyed by the deployment id for a deployment that never held an unsettled
			// activation — and nothing ever cleared it, because settlement never runs for a journal-less
			// directory. If that sidecar later became readable as `web`, the stale marker was attributed to
			// the live `web` and every worker refused it permanently. This is the same shape the deploy path
			// skips; the two paths now agree.
			try {
				owner = await candidateComponentName(deploymentDirPath);
			} catch (error) {
				logger.trace?.(
					`Leaving deploy staging ${deploymentDirPath} in place: it holds no activation journal and its ` +
						`ownership cannot be read: ${errorMessage(error)}`
				);
				continue;
			}
			// Catalogued WITHOUT the lock and left alone: a retained build is never removed here, so a per-directory
			// lock would recur on every pass and contend with sibling threads for a component nothing is deploying.
			if (owner) {
				let build: DormantBuild | undefined;
				try {
					build = await dormantBuildAt(deploymentDirPath, owner);
				} catch (error) {
					logger.warn(
						`Leaving deploy staging ${deploymentDirPath} in place; it could not be read:`,
						errorForLog(error)
					);
					continue;
				}
				if (build) {
					catalogue(owner, build);
					continue;
				}
				// The record of a release that is live, or displaced and not yet put back, is left alone without the
				// lock for the same reason. A read that fails leaves it in place: deleting it is the irreversible side.
				try {
					if (
						!(await presentOrAbsent(join(deploymentDirPath, UNSETTLED_MARKER))) &&
						(await isReferencedDeploymentRecord(componentsRootDirPath, deploymentDirPath, owner))
					) {
						continue;
					}
				} catch (error) {
					logger.warn(
						`Leaving deploy staging ${deploymentDirPath} in place; it could not be read:`,
						errorForLog(error)
					);
					continue;
				}
			}
			// Scoped to THIS deployment, like the journaled branch below: a lock timeout or an EIO here used to
			// abort the entire scan, leaving every later deployment unsettled and unmarked.
			try {
				if (owner) {
					await withComponentPreparationLock(join(componentsRootDirPath, owner), removeResidue, {
						purpose: 'activation-recovery',
						...RECOVERY_LOCK_WAIT,
						// Without this a ticket left by a CRASHED worker looks live — same pid, same process
						// instance — so recovery waits out the multi-hour default instead of reclaiming it.
						isOwnerAlive: (lockOwner) => lockOwner.pid !== process.pid || isThreadRunning(lockOwner.threadId),
					});
				} else {
					// NOT removed. `buildCandidateApplication` creates the deployment directory and can then spend
					// minutes resolving or packing before the candidate tree and its sidecar exist, so "no owner"
					// includes "a live build that has not got that far yet" — and deleting it races the extraction
					// and fails a valid deploy. Unowned residue is left for a later pass, once an owner is knowable.
					logger.trace?.(`Leaving unowned deploy staging ${deploymentDirPath} in place: no component names it`);
				}
			} catch (error) {
				// A verdict only when an activation was actually involved; a directory that cannot be swept is
				// not one. A lock TIMEOUT is still recorded, because it is the signal `componentLoader` uses
				// to defer this component until the deploy holding that lock finishes — and it leaves nothing
				// durable behind, since `fail()` writes no marker for a deferral.
				if (splitOwners) {
					for (const name of splitOwners) await fail(name, error);
				} else if (activationToFail) await fail(activationToFail, error);
				else if (error instanceof ComponentPreparationLockTimeoutError) await fail(owner ?? deployment.name, error);
				else
					logger.warn(
						`Could not settle deploy staging ${deploymentDirPath}, which holds no activation journal:`,
						errorForLog(error instanceof Error ? error : new Error(String(error)))
					);
			}
			continue;
		}
		try {
			// Disagreeing attributions are the one case with no automated way out: the restore gate blocks the
			// SIDECAR's component (it takes the union, because restoring is destructive) while settlement
			// keys the journal, so neither name's deploy could ever clear it. Reported as unsettleable
			// against the sidecar's name, which is the component actually stalled, instead of stalling it
			// silently on every boot.
			// Unreadable is not disagreement. The journal is the authority on this path — it named its
			// component and can settle it — so a sidecar that cannot be read must not block that; only one
			// that CAN be read and names something else is the wedge below.
			const sidecarOwner = await candidateComponentName(deploymentDirPath).catch(() => undefined);
			const splitNames = splitAttributionOwners(journal.component, sidecarOwner);
			if (splitNames) {
				const split = splitAttributionError(deploymentDirPath, journal.component, splitNames[0]);
				for (const name of splitNames) await fail(name, split);
				continue;
			}
			const settling = journal;
			const kept = await withComponentPreparationLock(
				join(componentsRootDirPath, settling.component),
				() => settleInterruptedActivation(componentsRootDirPath, deploymentDirPath, settling),
				{
					purpose: 'activation-recovery',
					...RECOVERY_LOCK_WAIT,
					isOwnerAlive: (lockOwner) => lockOwner.pid !== process.pid || isThreadRunning(lockOwner.threadId),
				}
			);
			await keptDuring(settling.component, kept);
		} catch (error) {
			// The journal named its component, so attribution is exact however the settle failed.
			await fail(journal.component, error);
		}
	}

	for (const [owner, builds] of dormant) {
		const pinned = keptBy.get(owner) ?? [];
		for (const [component, error] of await reconcileDormantBuilds(
			componentsRootDirPath,
			owner,
			builds,
			await stagingRetentionMaxCountOf(componentsRootDirPath, owner),
			pinned
		)) {
			if (!failures.has(component)) failures.set(component, error);
		}
	}
	return failures;
}

/**
 * Record a settlement failure against a component. A lock TIMEOUT is a deferral, not a verdict, and only
 * verdicts go on disk: a held lock means a live deploy, which settles its own journal, and a marker written
 * here would outlive it and have `unsettleableComponentsFromDisk` fail a healthy component closed on every
 * worker. Everything else is written so workers reach the same verdict — a well-formed journal this pass
 * could not settle looks exactly like a deploy in flight otherwise. Marker write is best-effort.
 */
async function recordUnsettled(
	failures: Map<string, Error>,
	component: string,
	error: unknown,
	deploymentDirPath: string
): Promise<void> {
	const failure = error instanceof Error ? error : new Error(String(error));
	if (!failures.has(component)) failures.set(component, failure);
	logger.error(`Could not settle the interrupted activation of ${component}:`, errorForLog(failure));
	if (failure instanceof ComponentPreparationLockTimeoutError) return;
	await writeFile(join(deploymentDirPath, UNSETTLED_MARKER), failure.message, { mode: 0o600 }).catch((markerError) =>
		logger.warn(`Could not record the unsettled activation of ${component}: ${errorMessage(markerError)}`)
	);
}

/**
 * Finish one owner's catalogued dormant builds after the scan. The catalog was read without the lock, so a
 * deploy may have published a journal into one of these directories since — and if it then died mid-swap,
 * only settlement brings the component back. So: settle any journal that appeared, then bound what is still
 * dormant. The lock is taken only when there is something to do; a lock a live deploy holds is the same
 * deferral the residue branch records.
 */
export async function reconcileDormantBuilds(
	componentsRootDirPath: string,
	owner: string,
	builds: DormantBuild[],
	maxCount: number,
	pinned: readonly string[] = []
): Promise<Map<string, Error>> {
	const failures = new Map<string, Error>();
	let journaled: DormantBuild | undefined;
	for (const build of builds) {
		// Anything but a clean ENOENT means "read it properly, under the lock".
		const appeared = await presentOrAbsent(join(build.deploymentDirPath, ACTIVATION_JOURNAL)).then(
			(stats) => stats !== undefined,
			() => true
		);
		if (appeared) {
			journaled = build;
			break;
		}
	}
	if (!journaled && builds.length <= maxCount) return failures;
	try {
		await withComponentPreparationLock(
			join(componentsRootDirPath, owner),
			async () => {
				const stillDormant: DormantBuild[] = [];
				const keptHere: string[] = [];
				for (const build of builds) {
					let journal: ActivationJournal | undefined;
					try {
						journal = await readActivationJournal(join(build.deploymentDirPath, ACTIVATION_JOURNAL));
					} catch (error) {
						await recordUnsettled(failures, owner, error, build.deploymentDirPath);
						continue;
					}
					if (!journal) {
						stillDormant.push(build);
						continue;
					}
					// The lock held here is the SIDECAR owner's, as in the residue branch: a journal naming someone
					// else is not settled under it, and both names are failed.
					const splitNames = splitAttributionOwners(journal.component, owner);
					if (splitNames) {
						const split = splitAttributionError(build.deploymentDirPath, journal.component, splitNames[0]);
						for (const name of splitNames) await recordUnsettled(failures, name, split, build.deploymentDirPath);
						continue;
					}
					try {
						const kept = await settleInterruptedActivation(componentsRootDirPath, build.deploymentDirPath, journal);
						keptHere.push(...kept);
						await catalogueKeptReleases(join(componentsRootDirPath, DEPLOY_STAGING_DIR), owner, kept, stillDormant);
					} catch (error) {
						await recordUnsettled(failures, journal.component, error, build.deploymentDirPath);
					}
				}
				if (stillDormant.length > maxCount) {
					await pruneOutsideCertification(componentsRootDirPath, owner, stillDormant, maxCount, [
						...pinned,
						...keptHere,
					]);
				}
			},
			{
				purpose: 'activation-recovery',
				...RECOVERY_LOCK_WAIT,
				isOwnerAlive: (lockOwner) => lockOwner.pid !== process.pid || isThreadRunning(lockOwner.threadId),
			}
		);
	} catch (error) {
		// With a journal in view this is an activation that could not be settled — recorded exactly as the
		// scan records one it saw directly (a timeout defers, anything else is a verdict). Without one it is
		// hygiene that could not run, unless a live deploy holds the lock, which defers as everywhere else.
		if (journaled) {
			await recordUnsettled(failures, owner, error, journaled.deploymentDirPath);
			return failures;
		}
		const failure = error instanceof Error ? error : new Error(String(error));
		if (failure instanceof ComponentPreparationLockTimeoutError) {
			if (!failures.has(owner)) failures.set(owner, failure);
			logger.info?.(`Deferred pruning the dormant staged builds of ${owner}: a deploy holds its lock`);
		} else {
			logger.warn(`Could not prune the dormant staged builds of ${owner}:`, errorForLog(failure));
		}
	}
	return failures;
}

/**
 * Retire and sweep the rollback records a settled activation leaves. Retiring throws — it is what makes a
 * record non-authoritative, so a caller that removed the journal without it re-creates the inversion the
 * journal prevents. Sweeping the displaced tree only costs disk, so it is logged.
 */
async function sweepAsideRecords(
	records: string[],
	componentName: string,
	liveDirPath: string,
	asideStagingDir: string
): Promise<string[]> {
	const kept: string[] = [];
	for (const record of records) {
		// RETIRING IS CORRECTNESS, not hygiene: the retired marker is what stops the legacy pass treating this
		// record as authoritative and restoring the displaced tree over the candidate that was just rolled
		// forward, once the journal that would otherwise hold it back is gone. A record left un-retired while the journal is removed re-creates exactly
		// the inversion this protocol exists to prevent, so a failure here PROPAGATES — the caller keeps the
		// journal and the next start retries.
		const retiredMarkerPath = await retireExtractionAside(record);
		// No prune here: settlement can run inside another request's preamble, whose pin it cannot see. A tree that
		// could not be kept stays retired in the aside for the legacy pass to retry.
		const retention = await retainDisplacedRelease(dirname(liveDirPath), componentName, record);
		if (retention.verdict === 'kept') kept.push(retention.deploymentId);
		if (retention.verdict === 'failed') continue;
		// Sweeping the displaced tree is hygiene: it bounds disk, and a failure costs space rather than
		// correctness, so it is logged. The retired marker above already makes the record non-authoritative.
		await cleanupExtractionPaths(
			{ name: componentName, dirPath: liveDirPath, logger },
			asideStagingDir,
			new Set([record, retiredMarkerPath])
		).catch((error) => logger.warn(`Settled ${componentName} but could not sweep ${record}:`, errorForLog(error)));
	}
	return kept;
}

/**
 * Clear an earlier failed recovery's verdict once this settlement has decided. Treated as CORRECTNESS, not
 * cleanup: main would report the component settled and load it while every worker read the stale marker and
 * failed it closed, so a failure here throws and lets main reach the same verdict. The journal outlives it
 * either way, so the next start settles again.
 */
async function clearUnsettledVerdict(deploymentDirPath: string, componentName: string): Promise<void> {
	try {
		await rm(join(deploymentDirPath, UNSETTLED_MARKER), { force: true });
		// Flushed here, not with whatever follows: the journal's removal must never be the one that survives
		// a crash alone, or the verdict outlives the only thing that would settle it again.
		await syncDirectory(deploymentDirPath);
	} catch (error) {
		throw new Error(
			`Could not clear the stale unsettled marker of ${componentName} at ` +
				`${join(deploymentDirPath, UNSETTLED_MARKER)}; the component stays failed closed on every thread ` +
				`until that file can be removed: ${errorMessage(error)}`,
			{ cause: error }
		);
	}
}

/**
 * One interrupted activation, under the component preparation lock. Ambiguity exists only while the live
 * path is absent, and there the `complete` marker is the roll-forward authority: without it the candidate
 * was never validated, so the committed tree in the aside wins. Every branch is idempotent, so a crash
 * during recovery is settled by the next run.
 */
async function settleInterruptedActivation(
	componentsRootDirPath: string,
	deploymentDirPath: string,
	journal: ActivationJournal
): Promise<string[]> {
	const liveDirPath = join(componentsRootDirPath, journal.component);
	const candidateDirPath = join(deploymentDirPath, journal.component);
	const asideStagingDir = extractionStagingDirectory(liveDirPath);
	const journalPath = join(deploymentDirPath, ACTIVATION_JOURNAL);

	const exists = async (path: string) =>
		lstat(path).then(
			() => true,
			(error) => {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
				throw error;
			}
		);
	const liveExists = await exists(liveDirPath);
	const candidateExists = await exists(candidateDirPath);
	const candidateComplete = await exists(join(deploymentDirPath, CANDIDATE_COMPLETE_MARKER));
	const asideRecords = await inProgressAsideRecords(asideStagingDir);

	let rolledForward = false;
	let kept: string[] = [];
	const rollForward = async () => {
		rolledForward = true;
		if (!liveExists) await renameThroughTransientHolder(candidateDirPath, liveDirPath);
		// Unconditional, not only when THIS pass performed the rename: a crash after normal activation
		// renamed the candidate but before it repaired the links leaves live present with stale targets, and
		// gating the repair on the rename would skip exactly that case. Idempotent when there is nothing to
		// re-point.
		await repairRelocatedDependencyLinks(liveDirPath, candidateDirPath);
		await syncRenameParents(candidateDirPath, liveDirPath);
		// The committed release's config, before anything below can let the journal go: the journal is the only
		// record of it. A failure propagates and keeps the journal, the same contract the retire has.
		await applyRootConfigEffect(journal.component, journal.rootConfig);
		// Retiring PROPAGATES from here: the retired marker is what stops the legacy pass restoring the tree
		// this roll-forward just displaced. Failing the component closed and retrying at the next start is
		// the cheaper mistake — the journal survives, so the verdict is re-derivable. Only the disk sweep
		// inside is best-effort.
		kept = await sweepAsideRecords(asideRecords, journal.component, liveDirPath, asideStagingDir);
	};
	const rollBack = async (restoreFrom?: string) => {
		if (restoreFrom) {
			await renameThroughTransientHolder(restoreFrom, liveDirPath);
			await syncRenameParents(restoreFrom, liveDirPath);
		}
		for (const record of asideRecords) {
			try {
				await rm(record, { recursive: true, force: true });
			} catch (error) {
				// A record that survives removal is still AUTHORITATIVE to the legacy pass, and settlement is
				// about to remove the journal that holds that pass back — so it would restore this older tree
				// over the component just rolled back. Retiring is what makes a record non-authoritative, so
				// do that instead of logging and moving on. A retire that ALSO fails propagates: the journal
				// then survives and the next start retries, which is the same contract roll-forward uses.
				logger.warn(`Rolled ${journal.component} back but could not remove ${record}:`, errorForLog(error));
				await retireExtractionAside(record);
			}
		}
	};

	if (!liveExists) {
		if (candidateExists && candidateComplete) {
			await rollForward();
		} else {
			// The tree that was moved aside is the last committed one. A `-prior-absent` record means there
			// was nothing live to begin with, so rolling back means leaving the component absent.
			const restorable = asideRecords.find((record) => !record.endsWith(PRIOR_ABSENT_RECORD_SUFFIX));
			if (!restorable && !asideRecords.length) {
				throw new Error(
					`Cannot settle the interrupted activation of ${journal.component}: it has neither a live tree, ` +
						`a complete candidate, nor a rollback record, so no version of it can be recovered`
				);
			}
			await rollBack(restorable);
		}
	} else if (candidateExists) {
		// Live and candidate both present normally means B1 never ran: the swap had not started, so the live
		// tree stands and the candidate goes.
		//
		// Unless a rollback record says B1 DID run. Then the committed tree is the one in the aside, and
		// whatever sits at the live path was put there afterwards — a previous-version worker recreating its
		// own directory, the case the extraction path guards with `identifyRollbackPlaceholder`. Rolling back
		// there deletes the committed tree AND the validated candidate and leaves that stub serving, so this
		// fails closed instead: both trees stay on disk for an operator to choose between.
		// NOT conditioned on the candidate being complete. `rollBack()` below removes every aside record, and
		// with a record present that tree is the last committed one — so deleting it destroys the only
		// surviving copy of the previous release whether or not the candidate was ever validated. What
		// `.complete` decides is which tree we would prefer, not whether discarding the other is safe.
		const displaced = asideRecords.find((record) => !record.endsWith(PRIOR_ABSENT_RECORD_SUFFIX));
		if (displaced) {
			throw new Error(
				`Cannot settle the interrupted activation of ${journal.component}: its previous tree was moved to ` +
					`${displaced}, but ${liveDirPath} exists again — something recreated it after the deploy moved ` +
					`it aside, so which tree is current cannot be determined without losing one of them. Remove ` +
					`whichever of the two is not the release you want once you have determined which that is.`
			);
		}
		// A STAGED artifact is not a disposable build. `rollBack()` removes the whole deployment directory,
		// which is right for an immediate deploy — the candidate came from a payload the operator still has —
		// but wrong for one somebody staged deliberately and may have had its payload reclaimed. The
		// descriptor is what tells the two apart, and it is on disk precisely so recovery can. Returning the
		// artifact to dormant by removing only the journal leaves it exactly as `deployment_id` expects it.
		if (await presentOrAbsent(join(deploymentDirPath, CANDIDATE_ARTIFACT_FILE))) {
			// This branch returns early and so reaches none of the settled tail below — which can be careless
			// about both, because it removes the whole directory afterwards. This one keeps it, so the order
			// the two unlinks REACH STORAGE decides whether the artifact survives: `.unsettled` with no
			// journal is a verdict nothing will ever settle and the next retention pass deletes the build on.
			// Its flush is the barrier between the two unlinks: skipping it would let the journal's removal
			// persist alone, leaving a verdict nothing will settle again. Throwing is safe here and leaves the
			// journal, so the next start settles again. Windows cannot fsync a directory, which is why the
			// residue pass also refuses to read this state as disposable — see DESIGN.md.
			await clearUnsettledVerdict(deploymentDirPath, journal.component);
			await rm(journalPath, { force: true });
			// Nothing may throw past the journal removal, the rule the settled tail follows: the caller
			// records a failure by writing `.unsettled`, which is the state this branch exists to avoid. An
			// unflushed removal is the safe direction — a power loss resurrects a journal that settles again.
			await syncDirectory(deploymentDirPath).catch((error) =>
				logger.warn(
					`Returned the staged build ${basename(deploymentDirPath)} of ${journal.component} to dormant but ` +
						`could not flush that to storage; a power loss could resurrect its activation journal:`,
					errorForLog(error)
				)
			);
			logger.info?.(
				`Returned the staged build ${basename(deploymentDirPath)} of ${journal.component} to dormant after an ` +
					`activation that never moved its live tree aside`
			);
			return kept;
		}
		await rollBack();
	} else {
		// The candidate is already live; only the tail of the transaction was lost.
		await rollForward();
	}

	// The same ordering barrier normal activation uses, and for the same reason: the journal is the only
	// thing left telling the legacy pass not to restore an aside. Removing it while an
	// `.in-progress-*` record still names the displaced tree — because the retire or the sweep did not
	// reach storage — lets that pass put the old version back over the new one at the next start. Flush the
	// aside directory first, and leave the journal in place if that cannot be confirmed; recovery is
	// idempotent, so the next run settles it again.
	try {
		await syncDirectory(asideStagingDir);
		await syncDirectory(dirname(asideStagingDir));
	} catch (error) {
		logger.warn(
			`Settled the interrupted activation of ${journal.component} but could not flush its rollback record; ` +
				`leaving the journal for the next start: ${errorMessage(error)}`
		);
		return kept;
	}
	// Best-effort, matching the activation path: the activation is settled by this point, so a transient
	// EBUSY removing staging must not throw out of the recovery pass and take the other components with it.
	// An earlier failed recovery may have left an unsettled marker here. Cleared BEFORE the journal and
	// treated as correctness: main would report this component settled and load it, while every worker read
	// the stale marker and failed it closed.
	await clearUnsettledVerdict(deploymentDirPath, journal.component);
	await rm(journalPath, { force: true }).catch((error) =>
		logger.warn(`Settled ${journal.component} but could not remove its activation journal:`, errorForLog(error))
	);
	if (rolledForward && (await keepsDeploymentRecord(deploymentDirPath))) return kept;
	await rm(deploymentDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) =>
		logger.warn(`Settled ${journal.component} but could not clean up its staging directory:`, errorForLog(error))
	);
	await rmdir(dirname(deploymentDirPath)).catch(() => {});
	return kept;
}

/** Mark a candidate build+validation complete. Idempotent, so a retried activation is not a failure. */
/**
 * fsync the candidate's contents before `.complete` vouches for them — otherwise the control files can
 * outlive the tree after a power loss and recovery rolls forward onto a truncated one.
 */

// How many file syncs run at once while flushing a candidate. Serial open/sync/close over a large
// dependency tree adds seconds to every activation, all of it under the component preparation lock; a small
// fan-out keeps the ordering guarantee (everything is synced before `.complete` is written) without paying
// per-file latency one file at a time.
const CANDIDATE_SYNC_CONCURRENCY = 16;
// Directories walked at once when re-pointing dependency links after a swap; a pnpm or monorepo tree is
// thousands of directories and a serial depth-first walk after every activation is a real cost.
const LINK_REPAIR_CONCURRENCY = 8;

async function syncTreeContents(rootPath: string, foreignTree = false): Promise<void> {
	// Real durability failures propagate: the deploy fails, which is safe because the live tree is
	// untouched. Platform "cannot fsync this handle" codes do not — treating those as durability failures
	// fails every deploy on Windows.
	const entries = await readdir(rootPath, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		// Same reasoning as the per-file tolerance below: a directory inside a foreign tree that this uid
		// cannot list is not ours to make durable, and failing here fails a deploy over a directory the
		// deploy never wrote.
		if (foreignTree && error?.code === 'EACCES') {
			logger.trace?.(`Sync of ${rootPath} unavailable: ${errorMessage(error)}`);
			return undefined;
		}
		throw error;
	});
	if (!entries) return;
	const syncFile = async (entryPath: string) => {
		let handle;
		try {
			handle = await open(entryPath, 'r');
		} catch (error) {
			// `foreignTree`: a `file:<directory>` candidate is a symlink to a tree this deploy does not own,
			// so it can hold files the Harper uid cannot open. Those are not ours to make durable and their
			// EACCES says nothing about whether the install output beside them reached storage — while
			// failing here would fail an otherwise valid deploy over a file the deploy never touched. The
			// install output itself is written as this uid, so it is readable and still fsynced.
			//
			// The limit of that: this cannot tell a developer's unreadable source file from an install
			// script that deliberately made its OWN output unreadable, so `.complete` could certify output
			// that was never synced. Only for a `file:` candidate, and only for a script that chmods its
			// own artifacts away from the uid that has to run them.
			if (isUnsupportedSync(error) || (foreignTree && (error as NodeJS.ErrnoException)?.code === 'EACCES')) {
				logger.trace?.(`Sync of ${entryPath} unavailable: ${errorMessage(error)}`);
				return;
			}
			throw error;
		}
		try {
			await handle.sync();
		} catch (error) {
			if (!isUnsupportedSync(error)) throw error;
			logger.trace?.(`Sync of ${entryPath} unsupported: ${errorMessage(error)}`);
		} finally {
			await handle.close().catch(() => {});
		}
	};
	const pending: Promise<void>[] = [];
	for (const entry of entries) {
		const entryPath = join(rootPath, entry.name);
		if (entry.isDirectory()) {
			await syncTreeContents(entryPath, foreignTree);
		} else if (entry.isFile()) {
			pending.push(syncFile(entryPath));
			if (pending.length >= CANDIDATE_SYNC_CONCURRENCY) {
				await Promise.all(pending.splice(0));
			}
		}
	}
	await Promise.all(pending);
	await syncDirectory(rootPath);
}

export async function markCandidateComplete(
	componentDirPath: string,
	deploymentId: string,
	componentName: string
): Promise<void> {
	// Contents first: `.complete` is roll-forward AUTHORITY, so it must not be durable before the tree it
	// vouches for.
	//
	// A `file:<directory>` candidate IS a symlink to a tree this deploy does not own, but the dependency
	// install writes THROUGH it — so the tree still has to be walked, or the install output `.complete`
	// vouches for is never made durable. Only the foreign files alongside it are tolerated: see
	// `syncTreeContents`.
	const candidatePath = candidateApplicationPath(componentDirPath, deploymentId);
	const candidateIsLink = await lstat(candidatePath).then(
		(stats) => stats.isSymbolicLink(),
		(error) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
			throw error;
		}
	);
	await syncTreeContents(candidatePath, candidateIsLink);
	try {
		await writeControlFileDurably(candidateComponentFilePath(componentDirPath, deploymentId), componentName);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
	}
	try {
		await writeControlFileDurably(candidateCompleteMarkerPath(componentDirPath, deploymentId), '');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
	}
}

/**
 * Make the newly created ancestors of a deployment directory durable, child-first.
 *
 * Only a staged artifact needs this. A deploy's own candidate is transient — power loss just abandons a
 * build nobody was told about — but a stage is ACKNOWLEDGED, and `writeControlFileDurably` flushes only the
 * control file's immediate parent while `ensureSecureStagingDirectory` flushes none. Without this a stage
 * can report success before the `.deploy-staging/<id>` entry exists on storage, and the automatic payload
 * reclaim may already have dropped the tarball it could have been rebuilt from. Best-effort on Windows, like
 * every other directory sync here.
 */
async function syncArtifactAncestors(deploymentDirPath: string): Promise<void> {
	const stagingRoot = dirname(deploymentDirPath);
	for (const directory of [deploymentDirPath, stagingRoot, dirname(stagingRoot)]) {
		await syncDirectory(directory);
	}
}

/**
 * Make a built and validated candidate live, as one transaction over three effects: the live tree moves
 * aside, the candidate takes its place, and the component's root-config entry follows `options.rootConfig`.
 * The first two compensate; the third happens only after the commit, so nothing before the commit touches
 * config and a failed activation has no config to undo.
 *
 * The candidate must ALREADY be certified: `markCandidateComplete` is the caller's, so a delayed activation
 * does not re-walk and re-fsync a whole dependency tree it certified when it was built. The activation
 * journal — with the config effect in it — is still written and fsynced BEFORE the first rename, so a crash
 * anywhere below is recoverable, config included: see `settleInterruptedActivation` for the state matrix. The
 * second rename is the COMMIT POINT: nothing after it may compensate, because the live path holds the
 * candidate and renaming the aside back over it cannot succeed.
 */
export async function activateCandidateApplication(
	application: Application,
	deploymentId: string,
	options: { rootConfig?: RootConfigEffect } = {}
): Promise<void> {
	const rootConfig = options.rootConfig ?? { kind: 'keep' };
	// Before anything is on disk: a journal recovery would refuse to read is one it could never settle.
	if (rootConfig.kind === 'set') assertApplicationConfig(application.name, rootConfig.entry as any);
	else if (rootConfig.kind === 'unset-package' && rootConfig.routing) {
		assertPayloadRouting(application.name, rootConfig.routing);
	} else if (rootConfig.kind === 'remove') {
		throw new Error(`Cannot activate ${application.name}: an activation never removes its root-config entry`);
	}
	await assertRootConfigEffectPublishable(application.name, rootConfig);
	const liveDirPath = application.dirPath;
	const candidateDirPath = candidateApplicationPath(liveDirPath, deploymentId);
	const deploymentDirPath = candidateDeploymentDirPath(liveDirPath, deploymentId);
	const asideStagingDir = extractionStagingDirectory(liveDirPath);

	// A symlink counts: a `file:<directory>` deploy links the source rather than extracting it, and that
	// link is what gets swapped into the live path.
	const candidateStat = await lstat(candidateDirPath).catch((error) => {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	});
	if (!candidateStat || !(candidateStat.isDirectory() || candidateStat.isSymbolicLink())) {
		throw new Error(`Cannot activate ${application.name}: no candidate build at ${candidateDirPath}`);
	}

	const journalPath = activationJournalPath(liveDirPath, deploymentId);

	// B1 — the live tree moves aside. It stays the rollback source until B4 retires it.
	let asidePath: string | undefined;
	let priorAbsentRecordPath: string | undefined;
	// The swap below moves the previous tree back and forth around every wait, so a chosen aside path no
	// longer implies the tree is at it — and compensation needs to know which.
	let liveIsDisplaced = false;
	const restoreLive = async () => {
		if (liveIsDisplaced) {
			await renameThroughTransientHolder(asidePath!, liveDirPath);
			liveIsDisplaced = false;
		} else if (priorAbsentRecordPath) await rm(priorAbsentRecordPath, { force: true });
		// Nothing was displaced and no record was written, so there is nothing to put back and no rename to
		// flush — the failure happened before the first effect.
		if (asidePath || priorAbsentRecordPath) {
			await syncRenameParents(asidePath ?? priorAbsentRecordPath!, liveDirPath);
		}
	};

	/**
	 * Put a compensated candidate back to DORMANT — complete, described, no journal — so it is a retryable
	 * artifact rather than one the next preparation destroys.
	 *
	 * Without this, a failure that leaves the journal in place makes `settleStagingForComponent` read
	 * live-plus-candidate as an activation that never got there and remove the whole deployment directory;
	 * for a first deploy the restored state is live-ABSENT, and it rolls the candidate forward instead,
	 * ahead of the caller's own verification. Both destroy an artifact whose whole purpose is to be
	 * activated again.
	 *
	 * The unlink needs its own barrier: syncing the aside directories persists the rollback record's
	 * disposal, not the journal's, so without this sync a power loss resurrects a journal the operator was
	 * told had been rolled back. Best-effort by necessity — failing here must not replace the activation
	 * failure the caller is reporting — so a failure says explicitly that the artifact is not retryable, and
	 * the surviving journal is exactly what startup recovery settles.
	 */
	const returnToDormant = async () => {
		try {
			await rm(journalPath, { force: true });
		} catch (error) {
			application.logger.warn(
				`Restored ${application.name} after a failed activation, but its staged build ${deploymentId} still ` +
					`carries an activation journal and is not retryable until recovery settles it:`,
				error
			);
			return;
		}
		// The journal is gone in this process, so the artifact is retryable now; what is uncertain is whether
		// its removal reached storage.
		await syncDirectory(deploymentDirPath).catch((error) =>
			application.logger.warn(
				`Restored ${application.name} and returned its staged build ${deploymentId} to a retryable state, but ` +
					`could not flush that to storage; a power loss could resurrect its activation journal:`,
				error
			)
		);
	};

	/**
	 * One pre-commit failure boundary, with the journal write inside it: every step from there to the commit
	 * rename leaves a journal behind if it only rethrows, and the next settlement then deletes a certified
	 * artifact, or (first deploy, live absent) activates it with nobody asking. Nothing below the commit
	 * rename may enter this catch — see B2.
	 */
	let pendingEffect = 'record the activation';
	try {
		try {
			await writeControlFileDurably(
				journalPath,
				JSON.stringify({
					v: ACTIVATION_JOURNAL_VERSION,
					component: application.name,
					candidateId: deploymentId,
					rootConfig,
				})
			);
		} catch (error) {
			// An existing journal is a retry of this same activation, not a conflict.
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}

		pendingEffect = 'prepare the component staging directory';
		await ensureExtractionStagingDirectory(asideStagingDir);
		pendingEffect = 'read the live component directory';
		const liveExists = await lstat(liveDirPath).then(
			() => true,
			(error) => {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
				throw error;
			}
		);
		application.isNewComponent = !liveExists;

		pendingEffect = 'move the previous version aside';
		if (liveExists) {
			asidePath = join(asideStagingDir, `${IN_PROGRESS_ASIDE_PREFIX}${Date.now()}-${process.pid}-${randomUUID()}`);
			await renameThroughTransientHolder(liveDirPath, asidePath);
			liveIsDisplaced = true;
		} else {
			priorAbsentRecordPath = join(
				asideStagingDir,
				`${IN_PROGRESS_ASIDE_PREFIX}${Date.now()}-${process.pid}-${randomUUID()}${PRIOR_ABSENT_RECORD_SUFFIX}`
			);
			await writeFile(priorAbsentRecordPath, '', { flag: 'wx', mode: 0o600 });
		}

		// Letting a storage failure escape here leaves live already moved aside, and the caller reads an
		// uncompensated throw as an ordinary build failure and discards the candidate, its `.complete` marker
		// and its journal: the component ends up with no version at all and nothing saying how to get one back.
		pendingEffect = 'record the displaced component directory';
		await syncRenameParents(liveDirPath, asidePath ?? priorAbsentRecordPath!);

		// B2 — the candidate becomes live. THE RENAME IS THE COMMIT POINT: nothing after it may compensate,
		// because the live path now holds the candidate and renaming the aside back over it cannot succeed. A
		// compensating step there fails its own rollback and reports a failure for a deploy that is live. It is
		// the LAST statement in this block for that reason.
		pendingEffect = 'move the candidate into place';
		await renameThroughTransientHolder(candidateDirPath, liveDirPath, {
			// The previous version occupies the live path through the wait rather than the component being
			// absent for the whole budget: a read of a component file, and any concurrent scan of the
			// components root, still finds the last committed tree. (Watchers are already paused for the
			// deploy, so they are not what this protects.) A first-ever deploy has nothing to put back.
			onBackoff: async (delayMs, deadline) => {
				if (!liveIsDisplaced) return delay(delayMs);
				await renameThroughTransientHolder(asidePath!, liveDirPath, { deadline });
				liveIsDisplaced = false;
				await syncRenameParents(asidePath!, liveDirPath);
				await delay(delayMs);
				await renameThroughTransientHolder(liveDirPath, asidePath!, { deadline });
				liveIsDisplaced = true;
				await syncRenameParents(liveDirPath, asidePath!);
			},
		});
	} catch (error) {
		await compensate(error, pendingEffect, restoreLive, application);
		await returnToDormant();
		throw error;
	}

	// Past the point of no return: each failure below leaves a state recovery settles forward, so they are
	// logged, not thrown — all but the config effect, see there.
	let swapDurable = true;
	try {
		await syncRenameParents(candidateDirPath, liveDirPath);
	} catch (error) {
		// The rename may not have reached storage. Retiring the record and removing the journal WOULD reach
		// it, and a power loss then leaves no live entry, no rollback record, and nothing saying to roll
		// forward. Both are skipped so the journal carries the activation to the next start.
		swapDurable = false;
		application.logger.warn(`Deployed ${application.name} but could not flush the swap to storage:`, error);
	}
	// The tree moved, so any dependency link that named its build path is now dangling.
	await repairRelocatedDependencyLinks(liveDirPath, candidateDirPath);
	// Before the rollback record is retired: the journal is the only record of this effect, and it goes once that
	// record is settled. Thrown, unlike the failures below, because reporting success would restart workers under
	// the previous entry — isolation included.
	try {
		await applyRootConfigEffect(application.name, rootConfig);
	} catch (error) {
		const failure = new Error(
			`Deployed ${application.name} on this node, but could not publish its root configuration. The release is ` +
				`live here and was not sent to any other node; its entry is published when recovery next settles this ` +
				`activation — at the next start, or the next deploy of ${application.name}: ${errorMessage(error)}`,
			{ cause: error }
		);
		(failure as any)[ACTIVATION_COMMITTED] = true;
		if ((error as any)?.statusCode) (failure as any).statusCode = (error as any).statusCode;
		throw failure;
	}
	const settledRecord = asidePath ?? priorAbsentRecordPath!;
	let retired = false;
	let keptDeploymentId: string | undefined;
	// Skipped entirely when the swap is not known to be on storage, so the journal below survives.
	if (swapDurable) {
		try {
			const retiredMarkerPath = await retireExtractionAside(settledRecord);
			// A tree nothing can keep is swept, or the components root grows by a component version per deploy; one
			// whose keep FAILED stays retired here for a retry.
			const retention = asidePath
				? await retainDisplacedRelease(dirname(liveDirPath), application.name, asidePath)
				: ({ verdict: 'ineligible' } as const);
			if (retention.verdict === 'kept') keptDeploymentId = retention.deploymentId;
			if (retention.verdict !== 'failed') {
				await cleanupExtractionPaths(application, asideStagingDir, new Set([settledRecord, retiredMarkerPath]));
			}
			// Before the journal goes: if the journal's removal persists but the record's does not, startup sees
			// an in-progress aside with no journal and the legacy pass restores the old tree over the new one.
			await syncDirectory(asideStagingDir);
			await syncDirectory(dirname(asideStagingDir));
			retired = true;
		} catch (error) {
			application.logger.warn(`Deployed ${application.name} but could not retire its rollback record:`, error);
		}
	}
	// The journal goes LAST, and only once the rollback record is settled: removing it while an
	// `.in-progress-*` record still names the displaced tree lets the legacy pass restore the old tree.
	if (retired) {
		await rm(journalPath, { force: true }).catch((error) =>
			application.logger.warn(`Deployed ${application.name} but could not remove its activation journal:`, error)
		);
		if (!(await keepsDeploymentRecord(deploymentDirPath))) {
			await rm(deploymentDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) =>
				application.logger.warn(`Deployed ${application.name} but could not clean up its staging directory:`, error)
			);
			await rmdir(dirname(deploymentDirPath)).catch(() => {});
		}
	}
	// Only here, where the request's own artifact is already live: a prune inside settlement could evict the
	// artifact a request's preamble pinned. Best-effort, like every prune.
	if (keptDeploymentId !== undefined) {
		const maxCount = await stagingRetentionMaxCountOf(dirname(liveDirPath), application.name);
		try {
			const builds = await dormantBuildsOf(dirname(liveDirPath), application.name);
			if (builds.length > maxCount) {
				await pruneOutsideCertification(dirname(liveDirPath), application.name, builds, maxCount, [keptDeploymentId]);
			}
		} catch (error) {
			application.logger.warn(`Deployed ${application.name} but could not bound its kept releases:`, error);
		}
	}
}

/**
 * Marks a failure where compensation ITSELF failed, so the previous version is not back and the live path
 * may be absent. The candidate, its `.complete` marker and its journal are then the only way back — recovery
 * rolls that state forward — so they must survive, and the caller keys on this to skip discarding them.
 */
const COMPENSATION_INCOMPLETE = Symbol('compensationIncomplete');
/**
 * Marks a failure past the commit rename: the release is live and its journal holds an effect not yet
 * applied. The deployment records are how recovery finishes it, so the caller must not discard them either.
 */
const ACTIVATION_COMMITTED = Symbol('activationCommitted');

function activationCommitted(error: unknown): boolean {
	return Boolean((error as any)?.[ACTIVATION_COMMITTED]);
}

function compensationIncomplete(error: unknown): boolean {
	return Boolean((error as any)?.[COMPENSATION_INCOMPLETE]);
}

/**
 * Undo an activation effect, folding a compensation failure into the original error rather than replacing
 * it — the first error is what the operator needs, the second is why the node still needs attention.
 */
async function compensate(
	error: unknown,
	what: string,
	undo: () => Promise<void>,
	application: Application
): Promise<void> {
	try {
		await undo();
	} catch (undoError) {
		// Whatever blocked the original operation plausibly blocks its undo too — a rename into a path
		// something else holds open fails the same way twice.
		const failure = new AggregateError(
			[error, undoError],
			`Failed to ${what} for ${application.name}: ${errorMessage(error)}; ` +
				`also failed to restore the previous version: ${errorMessage(undoError)}`
		);
		(failure as any)[COMPENSATION_INCOMPLETE] = true;
		throw failure;
	}
}

/**
 * Re-point dependency links that name the candidate's build path, now that it has become live. npm links a
 * `file:` dependency relatively on POSIX (survives the rename) but as an ABSOLUTE junction on Windows, which
 * then names a staging path that no longer exists. Rewriting beats `--install-links`, which would change
 * dependency semantics on every platform to fix one.
 */
async function repairRelocatedDependencyLinks(liveDirPath: string, builtAtPath: string): Promise<void> {
	const relinkOne = async (entryPath: string) => {
		let target: string;
		try {
			target = await readlink(entryPath);
		} catch {
			return;
		}
		const normalized = stripExtendedLengthPrefix(target);
		// Containment, not a prefix match: `startsWith` classifies `<build>-shared` as inside `<build>` and
		// would rewrite it to an unrelated live path.
		const within = relative(builtAtPath, normalized);
		if (within.startsWith('..') || isAbsolute(within)) return;
		const repaired = join(liveDirPath, within);
		// The replacement is created BEFORE the old link is dropped, and swapped in by rename. A
		// remove-then-create loses the dependency outright when the create fails.
		const stagedLink = `${entryPath}.relink-${process.pid}-${randomUUID()}`;
		try {
			await symlink(repaired, stagedLink, 'junction');
			try {
				await rename(stagedLink, entryPath);
			} catch (renameError) {
				// Windows cannot rename over an existing junction, so the old one has to go first — and if the
				// second rename then fails the same way, the original target is put back rather than leaving
				// nothing behind.
				if (process.platform !== 'win32') throw renameError;
				await rm(entryPath, { recursive: true, force: true });
				try {
					await rename(stagedLink, entryPath);
				} catch (secondError) {
					await symlink(normalized, entryPath, 'junction').catch(() => {});
					throw secondError;
				}
			}
		} catch (error) {
			await rm(stagedLink, { recursive: true, force: true }).catch(() => {});
			logger.warn(`Could not re-point ${entryPath} after activation: ${errorMessage(error)}`);
		}
	};

	// ONE bounded pool over a shared queue, not per-directory concurrency: bounding each parent
	// independently let every one of N workers start N more, so a deep pnpm or monorepo tree fanned out to
	// thousands of simultaneous opens. An EMFILE there would surface as skipped subtrees and dangling links.
	const pending: string[] = [join(liveDirPath, 'node_modules')];
	let active = 0;
	const visit = async (dirPath: string): Promise<void> => {
		let entries;
		try {
			entries = await readdir(dirPath, { withFileTypes: true });
		} catch (error) {
			// Not silent. A missing directory is ordinary — the tree has no `node_modules`, or an install
			// removed one — but an EACCES or EMFILE here means links under it were never examined, which is
			// exactly the state that leaves a component running against a dangling dependency.
			if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				logger.warn(`Could not scan ${dirPath} for links to re-point after activation:`, errorForLog(error));
			}
			return;
		}
		// Every directory, not just `@scope` containers and nested `node_modules`: a dependency installed from
		// outside the tree can be linked from deeper in.
		for (const entry of entries) {
			const entryPath = join(dirPath, entry.name);
			if (entry.isSymbolicLink()) await relinkOne(entryPath);
			else if (entry.isDirectory()) pending.push(entryPath);
		}
	};
	const worker = async (): Promise<void> => {
		for (;;) {
			const next = pending.pop();
			if (next === undefined) {
				// Another worker may still be about to enqueue children, so only stop once nothing is in flight.
				if (active === 0) return;
				await new Promise((resolve) => setImmediate(resolve));
				continue;
			}
			active++;
			try {
				await visit(next);
			} finally {
				active--;
			}
		}
	};
	await Promise.all(Array.from({ length: LINK_REPAIR_CONCURRENCY }, worker));
}

/** Windows junction targets come back with an extended-length `\\?\` prefix that plain paths never have. */
function stripExtendedLengthPrefix(target: string): string {
	return target.startsWith('\\\\?\\') ? target.slice(4) : target;
}

/** Remove a candidate's whole deployment directory, best-effort — it is never the last good copy. */
async function discardCandidate(application: Application, deploymentId: string): Promise<void> {
	const deploymentDirPath = candidateDeploymentDirPath(application.dirPath, deploymentId);
	await rm(deploymentDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) =>
		application.logger.warn(`Failed to remove the abandoned deploy candidate at ${deploymentDirPath}:`, error)
	);
	// And the staging root itself once nothing is in it, so an idle install leaves the components root as
	// it found it. ENOTEMPTY just means a concurrent deploy still owns a candidate.
	await rmdir(dirname(deploymentDirPath)).catch(() => {});
}

/**
 * Build a deploy candidate at `.deploy-staging/<deploymentId>/<component>`, leaving the live tree
 * completely untouched — this is what lets the previous version keep serving through the clone, the
 * extraction and the dependency install.
 *
 * Failure needs no compensation, which is the whole point: nothing about the live component was modified,
 * so the abandoned candidate is simply removed and the error propagates.
 */
export async function buildCandidateApplication(
	application: Application,
	deploymentId: string,
	options: { rejectLinkSource?: boolean; fingerprint?: boolean } = {}
): Promise<string> {
	const deploymentDirPath = candidateDeploymentDirPath(application.dirPath, deploymentId);
	const candidateDirPath = candidateApplicationPath(application.dirPath, deploymentId);
	await ensureSecureStagingDirectory(dirname(deploymentDirPath));
	await claimDeploymentDirectory(deploymentDirPath, application.name);
	try {
		// Replaced, not extracted into: a prior attempt on this id may have left a partial tree.
		await rm(candidateDirPath, { recursive: true, force: true });
		const resolved = await resolveApplicationTarball(application, { identifySource: options.fingerprint });
		if (resolved.kind === 'link' && options.rejectLinkSource) {
			// What the operator asked for, not a server fault: the same component deploys immediately.
			throw new ClientError(
				`Cannot stage ${application.name} from ${application.packageIdentifier}: a 'file:' directory is linked ` +
					`rather than copied, so the bytes activated later are not the bytes this build certified`
			);
		}
		if (resolved.kind === 'link') {
			// A `file:` directory becomes a symlink AT THE CANDIDATE PATH, so it is validated and swapped in
			// like any other candidate instead of appearing at the live path unvalidated.
			await symlink(resolved.sourceDirPath, candidateDirPath, 'dir');
		} else {
			const { tarball, tarballPath, shouldDeleteTarball } = resolved;
			try {
				await extractTarballInto(tarball, candidateDirPath, deploymentDirPath);
			} finally {
				if (!tarball.destroyed) tarball.destroy();
				if (shouldDeleteTarball && tarballPath) {
					await rm(tarballPath, { force: true }).catch((error) =>
						application.logger.warn(`Failed to remove temporary package ${tarballPath}:`, error)
					);
				}
			}
		}
		// The credential socket only has to be up for extraction — that is where npm resolves and clones a
		// git-reference package. Closed BEFORE the install so the dependency tree's own install scripts,
		// which are arbitrary code from the registry running as this uid, cannot ask the helper for the
		// deployer's git token. `prepareApplication`'s finally still calls this; it is idempotent.
		await application.cleanupGitCredentialSession();
		await installApplication(application, candidateDirPath);
		// After the install, which can rewrite the tree; never through a link, whose target is not the deploy's to write.
		if (resolved.kind !== 'link') {
			await writeDeploymentProvenance(candidateDirPath, application.name, deploymentId, application.preview);
		}
		if (options.fingerprint) {
			application.installFingerprint = await fingerprintInstall(candidateDirPath, application.sourceIdentity);
		}
		return candidateDirPath;
	} catch (error) {
		await discardCandidate(application, deploymentId);
		throw error;
	}
}

async function recoverOrCleanupStaleExtractionPaths(
	application: ExtractionContext,
	asideStagingDir: string
): Promise<void> {
	const entries = await readdir(asideStagingDir, { withFileTypes: true });
	const entryNames = new Set(entries.map((entry) => entry.name));
	const paths = new Set<string>(entries.map((entry) => join(asideStagingDir, entry.name)));
	const recoveryRecords = entries
		.filter(
			(entry) =>
				isExtractionRecoveryRecord(entry) &&
				entry.name.startsWith(IN_PROGRESS_ASIDE_PREFIX) &&
				!entryNames.has(`${RETIRED_ASIDE_PREFIX}${entry.name.slice(IN_PROGRESS_ASIDE_PREFIX.length)}`)
		)
		.map((entry) => ({
			entry,
			priorStateAbsent: isPriorAbsentRecoveryRecord(entry),
			timestamp: extractionAsideTimestamp(entry.name),
		}))
		.filter(({ timestamp }) => Number.isFinite(timestamp))
		.sort((left, right) => right.timestamp - left.timestamp);
	const recoveryRecord =
		recoveryRecords.find(({ priorStateAbsent }) => !priorStateAbsent) ??
		recoveryRecords.find(({ priorStateAbsent }) => priorStateAbsent);
	if (recoveryRecord) {
		// A journal outranks the record. Without this the pass restores the tree a completed activation
		// displaced, back over the candidate it committed — the inversion the journal exists to prevent, and
		// reachable on any thread whose settlement did not run or did not succeed. Enforced HERE, at the one
		// place a tree is restored, so every entry point is covered by construction rather than by each
		// caller remembering to settle first — and so a component with nothing left to restore still loads.
		const journaled = await journaledDeploymentForComponent(dirname(application.dirPath), application.name);
		if (journaled) {
			throw new Error(
				`Refusing to restore ${application.name} from ${recoveryRecord.entry.name}: the interrupted ` +
					`activation in ${journaled} is not settled, and its journal is the only record of which tree ` +
					`is current. If that journal names no component at all it cannot settle itself; remove that ` +
					`directory once you have determined which tree is current.`
			);
		}
		const recoveryPath = join(asideStagingDir, recoveryRecord.entry.name);
		// Retire the losing candidates durably; a cleanup that fails must not let a later
		// pass adopt one of them and restore an older tree over the one recovered here.
		for (const { entry } of recoveryRecords) {
			if (entry === recoveryRecord.entry) continue;
			paths.add(await retireExtractionAside(join(asideStagingDir, entry.name)));
		}
		await rollbackExtractedDirectory(
			application,
			asideStagingDir,
			recoveryRecord.priorStateAbsent ? undefined : recoveryPath,
			paths,
			false
		);
		application.logger.warn(
			(recoveryRecord.priorStateAbsent
				? `Removed the partial ${application.name} component directory after an interrupted first deploy`
				: `Recovered the previous ${application.name} component directory after an interrupted deploy`) +
				(recoveryRecords.length > 1 ? `; discarded ${recoveryRecords.length - 1} older recovery candidates` : '')
		);
		return;
	}
	// Each retired tree left here is a displaced release: kept if it can be — the retry of a keep that failed — and
	// swept only when it cannot.
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith(IN_PROGRESS_ASIDE_PREFIX)) continue;
		const treePath = join(asideStagingDir, entry.name);
		const retention = await retainDisplacedRelease(dirname(application.dirPath), application.name, treePath).catch(
			(error) => {
				application.logger.warn(`Could not keep the previous release at ${treePath}; leaving it in place:`, error);
				return { verdict: 'failed' } as const;
			}
		);
		if (retention.verdict === 'failed') {
			paths.delete(treePath);
			paths.delete(retiredMarkerForAside(treePath));
		}
	}
	await cleanupExtractionPaths(application, asideStagingDir, paths);
}

function isPriorAbsentRecoveryRecord(entry: { isFile(): boolean; name: string }): boolean {
	return entry.isFile() && entry.name.endsWith(PRIOR_ABSENT_RECORD_SUFFIX);
}

function isExtractionRecoveryRecord(entry: {
	isDirectory(): boolean;
	isFile(): boolean;
	isSymbolicLink(): boolean;
	name: string;
}): boolean {
	return entry.isDirectory() || entry.isSymbolicLink() || isPriorAbsentRecoveryRecord(entry);
}

function extractionAsideTimestamp(name: string): number {
	const timestampEnd = name.indexOf('-', IN_PROGRESS_ASIDE_PREFIX.length);
	if (timestampEnd < 0) return Number.NaN;
	return Number(name.slice(IN_PROGRESS_ASIDE_PREFIX.length, timestampEnd));
}

export async function recoverInterruptedComponentExtractions(
	componentsRootDirPath: string
): Promise<Map<string, Error>> {
	const stagingRoot = join(componentsRootDirPath, ASIDE_STAGING_DIR);
	let entries;
	try {
		const stagingStat = await lstat(stagingRoot);
		if (!stagingStat.isDirectory() || stagingStat.isSymbolicLink()) {
			throw new Error(`Component deploy staging path is not a directory: ${stagingRoot}`);
		}
		entries = await readdir(stagingRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
		throw error;
	}
	const failedComponents = new Map<string, Error>();
	await Promise.all(
		entries
			.filter((entry) => entry.isDirectory())
			.map(async (entry) => {
				try {
					await recoverInterruptedComponentExtraction(componentsRootDirPath, entry.name, false);
				} catch (error) {
					const recoveryError = error instanceof Error ? error : new Error(String(error));
					failedComponents.set(entry.name, recoveryError);
					const deferred = recoveryError instanceof ComponentPreparationLockTimeoutError;
					logger[deferred ? 'warn' : 'error'](
						`${deferred ? 'Deferring' : 'Not loading'} ${entry.name} because its interrupted component deployment ` +
							`${deferred ? 'is still being prepared' : 'could not be recovered'}:`,
						errorForLog(recoveryError)
					);
				}
			})
	);
	return failedComponents;
}

export async function recoverInterruptedComponentExtraction(
	componentsRootDirPath: string,
	componentName: string,
	waitForPreparation = true,
	waitTimeoutMs = COMPONENT_RECOVERY_WAIT_TIMEOUT_MS
): Promise<void> {
	const componentDirPath = join(componentsRootDirPath, componentName);
	await withComponentPreparationLock(
		componentDirPath,
		async () => {
			const asideStagingDir = extractionStagingDirectory(componentDirPath);
			try {
				await lstat(asideStagingDir);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
				throw error;
			}
			await ensureExtractionStagingDirectory(asideStagingDir);
			await recoverOrCleanupStaleExtractionPaths(
				{ name: componentName, dirPath: componentDirPath, logger },
				asideStagingDir
			);
		},
		{
			timeoutMs: waitForPreparation ? waitTimeoutMs : COMPONENT_RECOVERY_TRY_TIMEOUT_MS,
			purpose: COMPONENT_RECOVERY_LOCK_PURPOSE,
			renewTimeoutWhileOwnerAlive: waitForPreparation,
			onWait: (owner) => {
				logger.info(
					`Waiting to settle component deployment state for ${componentName}` +
						(owner ? ` held by process ${owner.pid}, thread ${owner.threadId}` : '')
				);
			},
			isOwnerAlive: (owner) => owner.pid !== process.pid || isThreadRunning(owner.threadId),
		}
	);
}

export async function retireComponentExtractionStaging(
	componentDirPath: string,
	componentName = basename(componentDirPath),
	componentLogger: Logger = logger
): Promise<void> {
	const asideStagingDir = extractionStagingDirectory(componentDirPath);
	let entries;
	try {
		await lstat(asideStagingDir);
		await ensureExtractionStagingDirectory(asideStagingDir);
		entries = await readdir(asideStagingDir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw error;
	}
	const paths = new Set<string>(entries.map((entry) => join(asideStagingDir, entry.name)));
	for (const entry of entries) {
		if (!isExtractionRecoveryRecord(entry) || !entry.name.startsWith(IN_PROGRESS_ASIDE_PREFIX)) continue;
		const markerPath = retiredMarkerForAside(join(asideStagingDir, entry.name));
		try {
			await writeFile(markerPath, '', { flag: 'wx', mode: 0o600 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}
		paths.add(markerPath);
	}
	await cleanupExtractionPaths(
		{ name: componentName, dirPath: componentDirPath, logger: componentLogger },
		asideStagingDir,
		paths
	);
}

export async function dropComponentDirectory(
	componentDirPath: string,
	componentName = basename(componentDirPath),
	componentLogger: Logger = logger
): Promise<void> {
	await (await retireComponentDirectory(componentDirPath, componentName, componentLogger)).discard();
}

export interface RetiredComponentDirectory {
	restore(): Promise<void>;
	/** Delete the tree and the component's dormant builds, reporting failures to the log rather than throwing. */
	discard(): Promise<void>;
}

/**
 * Move a component's tree out of its live path with a single rename, reversibly: what `drop_component` does before it
 * removes the component's root config entry, so that a failed removal can put the tree back instead of leaving a live
 * component whose entry is gone.
 */
export async function retireComponentDirectory(
	componentDirPath: string,
	componentName = basename(componentDirPath),
	componentLogger: Logger = logger
): Promise<RetiredComponentDirectory> {
	await retireComponentExtractionStaging(componentDirPath, componentName, componentLogger);
	const asideStagingDir = extractionStagingDirectory(componentDirPath);
	await ensureExtractionStagingDirectory(asideStagingDir);
	const droppedPath = join(asideStagingDir, `.dropped-${process.pid}-${Date.now()}-${randomUUID()}`);
	// Durable before the caller removes the entry, which it writes durably: otherwise power loss can keep the removal
	// and lose the rename, putting the tree back live with no entry.
	const syncBothParents = async () => {
		await syncDirectory(dirname(componentDirPath));
		await syncDirectory(asideStagingDir);
	};
	let retired = true;
	try {
		await rename(componentDirPath, droppedPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		retired = false;
	}
	if (retired) {
		try {
			await syncBothParents();
		} catch (error) {
			try {
				await rename(droppedPath, componentDirPath);
			} catch (restoreError) {
				componentLogger.error(
					`Could not put ${componentName} back from ${droppedPath} after its move aside failed to flush:`,
					errorForLog(restoreError)
				);
				throw error;
			}
			await syncBothParents().catch((syncError) =>
				componentLogger.warn(`Put ${componentName} back, but could not flush that either:`, errorForLog(syncError))
			);
			throw error;
		}
	}
	return {
		async restore() {
			if (!retired) return;
			try {
				await rename(droppedPath, componentDirPath);
			} catch (error) {
				throw new Error(`Could not put ${componentName} back from ${droppedPath}: ${errorMessage(error)}`, {
					cause: error,
				});
			}
			try {
				await syncBothParents();
			} catch (error) {
				throw new Error(`Put ${componentName} back, but could not flush its directories: ${errorMessage(error)}`, {
					cause: error,
				});
			}
		},
		async discard() {
			await cleanupExtractionPaths(
				{ name: componentName, dirPath: componentDirPath, logger: componentLogger },
				asideStagingDir,
				new Set([droppedPath])
			);
			// A dropped component has no next deploy to bound its dormant builds, and nothing left for its records to
			// describe.
			try {
				await pruneDormantBuilds(componentName, await dormantBuildsOf(dirname(componentDirPath), componentName), 0);
				await reclaimDeploymentRecordsOf(dirname(componentDirPath), componentName);
			} catch (error) {
				componentLogger.warn(
					`Dropped ${componentName} but could not reclaim its dormant staged builds:`,
					errorForLog(error)
				);
			}
		},
	};
}

/** Journaled directories stay: an activation nobody settled is evidence, not litter. */
async function reclaimDeploymentRecordsOf(componentsRootDirPath: string, componentName: string): Promise<void> {
	const stagingRoot = join(componentsRootDirPath, DEPLOY_STAGING_DIR);
	const entries = await readdir(stagingRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error?.code === 'ENOENT') return [];
		throw error;
	});
	await sweepAbandonedClaims(stagingRoot, entries, componentName);
	for (const entry of entries) {
		if (!isDeploymentDirectoryEntry(entry)) continue;
		const deploymentDirPath = join(stagingRoot, entry.name);
		try {
			if ((await candidateComponentName(deploymentDirPath)) !== componentName) continue;
			if (await presentOrAbsent(join(deploymentDirPath, ACTIVATION_JOURNAL))) continue;
			if (await presentOrAbsent(join(deploymentDirPath, componentName))) continue;
			await rm(deploymentDirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		} catch (error) {
			logger.warn(
				`Could not reclaim the deployment record ${deploymentDirPath} of ${componentName}:`,
				errorForLog(error)
			);
		}
	}
}

async function cleanupExtractionPaths(
	application: ExtractionContext,
	asideStagingDir: string,
	paths: Set<string>
): Promise<void> {
	const retiredMarkers: string[] = [];
	for (const path of paths) {
		if (basename(path).startsWith(RETIRED_ASIDE_PREFIX)) {
			retiredMarkers.push(path);
			continue;
		}
		try {
			await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		} catch (error) {
			application.logger.trace?.(
				`Cleanup of previous ${application.name} component directory deferred: ${errorMessage(error)}`
			);
		}
	}
	for (const markerPath of retiredMarkers) {
		const asidePath = join(
			asideStagingDir,
			`${IN_PROGRESS_ASIDE_PREFIX}${basename(markerPath).slice(RETIRED_ASIDE_PREFIX.length)}`
		);
		try {
			await access(asidePath, constants.F_OK);
			continue;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
		}
		await rm(markerPath, { force: true }).catch((error) =>
			application.logger.trace?.(
				`Cleanup of previous ${application.name} component directory deferred: ${errorMessage(error)}`
			)
		);
	}
	await rmdir(asideStagingDir).catch((error) => {
		if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) {
			application.logger.trace?.(
				`Cleanup of ${application.name} deploy staging directory deferred: ${errorMessage(error)}`
			);
		}
	});
}

async function rollbackExtractedDirectory(
	application: ExtractionContext,
	asideStagingDir: string,
	asidePath: string | undefined,
	transactionPaths: Set<string>,
	retainReplacement: boolean
): Promise<void> {
	await ensureExtractionStagingDirectory(asideStagingDir);
	const retryableRenameCodes = new Set(['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', 'EPERM', 'EACCES', 'EBUSY']);
	const displaceCurrentDirectorySync = (): string | undefined => {
		const displacedPath = join(asideStagingDir, `.failed-${process.pid}-${Date.now()}-${randomUUID()}`);
		try {
			renameSync(application.dirPath, displacedPath);
			transactionPaths.add(displacedPath);
			return displacedPath;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
			throw error;
		}
	};
	const displaceCurrentDirectory = async (): Promise<string | undefined> => {
		const retryDeadline = Date.now() + 5000;
		let lastError: unknown;
		do {
			const displacedPath = join(asideStagingDir, `.failed-${process.pid}-${Date.now()}-${randomUUID()}`);
			try {
				await rename(application.dirPath, displacedPath);
				transactionPaths.add(displacedPath);
				return displacedPath;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === 'ENOENT') return undefined;
				if (!retryableRenameCodes.has(code ?? '')) throw error;
				lastError = error;
				await delay(10);
			}
		} while (Date.now() < retryDeadline);
		throw lastError;
	};

	if (asidePath) {
		const asideIsSymbolicLink = (await lstat(asidePath)).isSymbolicLink();
		let restoreError: unknown;
		let restoreRetryDeadline: number | undefined;
		let fallbackDisplacedPath: string | undefined;
		let placeholderIdentity = await identifyRollbackPlaceholder(application.dirPath);
		const failRestore = async (error: unknown): Promise<never> => {
			try {
				await makeRollbackPlaceholderMovable(application.dirPath, placeholderIdentity);
				if (retainReplacement && fallbackDisplacedPath) {
					const fallbackRetryDeadline = Date.now() + 5000;
					let fallbackRestoreError: unknown;
					do {
						let writerDisplacedPath: string | undefined;
						try {
							writerDisplacedPath = displaceCurrentDirectorySync();
							placeholderIdentity = undefined;
							renameSync(fallbackDisplacedPath, application.dirPath);
							fallbackRestoreError = undefined;
						} catch (restoreFallbackError) {
							fallbackRestoreError = restoreFallbackError;
						}
						if (writerDisplacedPath) {
							await rm(writerDisplacedPath, {
								recursive: true,
								force: true,
								maxRetries: 3,
								retryDelay: 100,
							});
							transactionPaths.delete(writerDisplacedPath);
						}
						if (
							fallbackRestoreError &&
							!retryableRenameCodes.has((fallbackRestoreError as NodeJS.ErrnoException).code ?? '')
						) {
							throw fallbackRestoreError;
						}
						if (fallbackRestoreError) {
							await delay(10);
						} else {
							break;
						}
					} while (Date.now() < fallbackRetryDeadline);
					if (fallbackRestoreError) throw fallbackRestoreError;
					transactionPaths.delete(fallbackDisplacedPath);
					transactionPaths.add(await retireExtractionAside(asidePath));
				}
				if (placeholderIdentity) {
					try {
						const current = await lstat(application.dirPath, { bigint: true });
						if (current.dev === placeholderIdentity.dev && current.ino === placeholderIdentity.ino) {
							await rm(application.dirPath, {
								recursive: true,
								force: true,
								maxRetries: 3,
								retryDelay: 100,
							});
							placeholderIdentity = undefined;
						}
					} catch (placeholderError) {
						if ((placeholderError as NodeJS.ErrnoException).code !== 'ENOENT') throw placeholderError;
					}
				}
				const disposablePaths = new Set(transactionPaths);
				disposablePaths.delete(asidePath);
				await cleanupExtractionPaths(application, asideStagingDir, disposablePaths);
			} catch (fallbackError) {
				throw new AggregateError(
					[error, fallbackError],
					`Failed to restore either the previous or replacement ${application.name} component directory`
				);
			}
			throw new Error(
				`Failed to restore ${asidePath} to the live component directory ${application.dirPath}: ${errorMessage(error)}`,
				{ cause: error }
			);
		};
		do {
			try {
				if (placeholderIdentity) {
					const current = lstatSync(application.dirPath, { bigint: true });
					if (current.dev === placeholderIdentity.dev && current.ino === placeholderIdentity.ino) {
						chmodSync(application.dirPath, 0o700);
						renameSync(asidePath, application.dirPath);
					} else {
						placeholderIdentity = undefined;
						await rename(asidePath, application.dirPath);
					}
				} else {
					await rename(asidePath, application.dirPath);
				}
				transactionPaths.delete(asidePath);
				await cleanupExtractionPaths(application, asideStagingDir, transactionPaths);
				return;
			} catch (error) {
				restoreError = error;
				if (!retryableRenameCodes.has((error as NodeJS.ErrnoException).code ?? '')) {
					return failRestore(error);
				}
				let displacedPath: string | undefined;
				const displacedPlaceholderIdentity = placeholderIdentity;
				try {
					await makeRollbackPlaceholderMovable(application.dirPath, placeholderIdentity);
					displacedPath = await displaceCurrentDirectory();
					placeholderIdentity = undefined;
					if (displacedPath && displacedPlaceholderIdentity) {
						try {
							const displaced = await lstat(displacedPath, { bigint: true });
							if (
								displaced.dev === displacedPlaceholderIdentity.dev &&
								displaced.ino === displacedPlaceholderIdentity.ino
							) {
								const displacedPlaceholderPath = displacedPath;
								displacedPath = undefined;
								await rm(displacedPlaceholderPath, {
									recursive: true,
									force: true,
									maxRetries: 3,
									retryDelay: 100,
								});
								transactionPaths.delete(displacedPlaceholderPath);
							}
						} catch (placeholderCleanupError) {
							application.logger.trace?.(
								`Cleanup of the ${application.name} rollback placeholder deferred: ${errorMessage(placeholderCleanupError)}`
							);
						}
					}
				} catch (displaceError) {
					return failRestore(
						new AggregateError(
							[error, displaceError],
							`Failed to clear the live ${application.name} component directory for rollback`
						)
					);
				}
				if (displacedPath) {
					if (fallbackDisplacedPath) {
						try {
							await rm(displacedPath, {
								recursive: true,
								force: true,
								maxRetries: 3,
								retryDelay: 100,
							});
							transactionPaths.delete(displacedPath);
						} catch (cleanupError) {
							return failRestore(
								new AggregateError(
									[error, cleanupError],
									`Failed to discard a displaced ${application.name} writer directory during rollback`
								)
							);
						}
					} else {
						fallbackDisplacedPath = displacedPath;
					}
				}
				restoreRetryDeadline ??= Date.now() + 5000;
				if (process.platform !== 'win32' && process.getuid?.() !== 0) {
					const stagedPlaceholderPath = join(
						asideStagingDir,
						`.rollback-placeholder-${process.pid}-${Date.now()}-${randomUUID()}`
					);
					try {
						if (asideIsSymbolicLink) {
							await writeFile(stagedPlaceholderPath, '', { flag: 'wx', mode: 0o000 });
						} else {
							await mkdir(stagedPlaceholderPath, { mode: 0o300 });
						}
						transactionPaths.add(stagedPlaceholderPath);
						let placeholderPlacementError: unknown;
						do {
							let writerDisplacedPath: string | undefined;
							try {
								writerDisplacedPath = displaceCurrentDirectorySync();
								renameSync(stagedPlaceholderPath, application.dirPath);
								if (!asideIsSymbolicLink) {
									try {
										chmodSync(application.dirPath, 0o100);
									} catch (chmodError) {
										try {
											renameSync(application.dirPath, stagedPlaceholderPath);
										} catch (compensationError) {
											throw new AggregateError(
												[chmodError, compensationError],
												`Failed to restrict and then restore the ${application.name} rollback placeholder`
											);
										}
										throw chmodError;
									}
								}
								transactionPaths.delete(stagedPlaceholderPath);
								placeholderPlacementError = undefined;
							} catch (placeholderError) {
								placeholderPlacementError = placeholderError;
							}
							if (writerDisplacedPath) {
								await rm(writerDisplacedPath, {
									recursive: true,
									force: true,
									maxRetries: 3,
									retryDelay: 100,
								});
								transactionPaths.delete(writerDisplacedPath);
							}
							if (
								placeholderPlacementError &&
								!retryableRenameCodes.has((placeholderPlacementError as NodeJS.ErrnoException).code ?? '')
							) {
								throw placeholderPlacementError;
							}
							if (!placeholderPlacementError) break;
							await delay(10);
						} while (Date.now() < restoreRetryDeadline);
						if (transactionPaths.has(stagedPlaceholderPath)) {
							throw new Error(
								`Failed to place the ${application.name} rollback placeholder before the deadline: ${errorMessage(placeholderPlacementError)}`,
								{ cause: placeholderPlacementError }
							);
						}
						const placeholder = await lstat(application.dirPath, { bigint: true });
						placeholderIdentity = { dev: placeholder.dev, ino: placeholder.ino };
					} catch (placeholderError) {
						return failRestore(
							new AggregateError(
								[error, placeholderError],
								`Failed to block a live ${application.name} writer during rollback`
							)
						);
					}
				}
				await delay(10);
			}
		} while (restoreRetryDeadline !== undefined && Date.now() < restoreRetryDeadline);
		return failRestore(restoreError);
	}
	try {
		await displaceCurrentDirectory();
	} catch (displaceError) {
		try {
			await rm(application.dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
			await cleanupExtractionPaths(application, asideStagingDir, transactionPaths);
			return;
		} catch (removeError) {
			throw new AggregateError(
				[displaceError, removeError],
				`Failed to remove the partial ${application.name} component directory after extraction failed`
			);
		}
	}
	await cleanupExtractionPaths(application, asideStagingDir, transactionPaths);
}

/**
 * The one definition of how Harper invokes a package manager to install dependencies; every npm
 * entry point composes its arguments here rather than assembling its own.
 */
export function packageManagerInstallArguments(
	packageManagerName: string,
	allowInstallScripts: boolean,
	force = false
): string[] {
	const args = ['install'];
	if (force) args.push('--force');
	if (packageManagerName === 'npm') args.push('--omit=dev', '--no-audit', '--no-fund');
	if (!allowInstallScripts) args.push('--ignore-scripts');
	return args;
}

/**
 * Install a component's dependencies into `buildDirPath` — the live path, or a candidate under
 * `.deploy-staging`. Explicit rather than repointing `application.dirPath`, which is read after preparation
 * too and would name a vanished directory if any failure path skipped the restore.
 *
 * Uses a configured `application.install` command, a package manager derived from the application's
 * `package.json#devEngines`, or the default, `npm`. Returns early when `node_modules` already exists or
 * when the manifest has no automatic install work. An explicitly selected non-npm manager is always
 * allowed to inspect its own workspace configuration, even when the root manifest has no production
 * dependencies.
 *
 * May be called from any Harper thread as part of a serialized preparation.
 */
export async function installApplication(application: Application, buildDirPath = application.dirPath) {
	let packageJSON: any;
	try {
		packageJSON = JSON.parse(await readFile(join(buildDirPath, 'package.json'), 'utf8'));
	} catch (err) {
		if (err.code !== 'ENOENT') throw err;
		// If no package.json, nothing to install
		application.logger.info(`Application ${application.name} has no package.json; skipping install`);
		return;
	}
	try {
		// Does node_modules exist?
		await access(join(buildDirPath, 'node_modules'), constants.F_OK);
		application.logger.info(
			`Application ${application.name} already has node_modules; skipping install and treating the runtime as opaque for redeploy comparison`
		);
		application.installationIsOpaque = true;
		return;
	} catch (err) {
		if (err.code !== 'ENOENT') throw err;
		// If node_modules doesn't exist, we need to install dependencies
	}

	const allowInstallScripts = !!application.install?.allowInstallScripts;

	// If custom install command is specified, run it
	if (application.install?.command) {
		if (application.install.allowInstallScripts === undefined) {
			application.logger.warn(
				`Application ${application.name} uses install_command without install_allow_scripts; package lifecycle scripts are disabled by default for npm and tools that honor npm_config_ignore_scripts, including npm run pre/post hooks. Set install_allow_scripts (or install.allowInstallScripts in root config) to true to opt in`
			);
		}
		const [command, ...args] = application.install.command.split(' ');
		const customOnLine = application.onInstallLine
			? (stream: 'stdout' | 'stderr', line: string) => application.onInstallLine!(command, stream, line)
			: undefined;
		const { stdout, stderr, code } = await nonInteractiveSpawn(
			application.name,
			command,
			args,
			buildDirPath,
			application.install?.timeout,
			customOnLine,
			application.npmUserconfigPath,
			undefined,
			!allowInstallScripts
		);
		// if it succeeds, return
		if (code === 0) {
			application.installationIsOpaque = true;
			return;
		}
		if (stdout) {
			printStd(application.name, command, stdout, 'stdout', 'warn');
		}

		if (stderr) {
			printStd(application.name, command, stderr, 'stderr', 'warn');
		}
		// and throw a descriptive error
		throw new Error(
			`Failed to install dependencies for ${application.name} using custom install command: ${application.install.command}. Exit code: ${code}`
		);
	}

	const { packageManager } = packageJSON.devEngines || {};
	if (dependencyFieldHasWork(packageJSON, 'devDependencies')) {
		application.logger.warn(
			`Application ${application.name} declares devDependencies; automatic npm installation omits them, while explicitly selected non-npm package managers retain their own install defaults. Use install_command when deployment requires custom behavior`
		);
	}
	if (
		!packageHasAutomaticInstallWork(packageJSON) &&
		!(allowInstallScripts && packageHasAllowedInstallLifecycleWork(packageJSON))
	) {
		application.logger.info(`Application ${application.name} has no production package work; skipping install`);
		return;
	}

	// Next, try package.json devEngines field
	// Custom package manager specified
	if (packageManager) {
		// On any given system we want to leverage the `name` to match the package manager executable
		let onFail: string | undefined = packageManager.onFail;

		const validOnFailValues = ['ignore', 'warn', 'error'];

		if (onFail === 'download') {
			application.logger.warn(
				'Harper currently does not support `devEngines.packageManager.onFail = "download"`. Defaulting to "error"'
			);
			onFail = 'error';
		} else if (onFail && !validOnFailValues.includes(onFail)) {
			application.logger.error(
				`Invalid \`devEngines.packageManager.onFail\` value: "${onFail}". Expected one of ${validOnFailValues.map((v) => `"${v}"`).join(', ')}. Defaulting to "error"`
			);
			onFail = 'error';
		}

		onFail = onFail || 'error';

		// TODO: Implement a version check / resolution system
		// For example, say they specify a specific major version for their package manager
		// Maybe on our system, we have all of the supported majors (for a given Node.js major) of any supported package manager.
		// Then we can do something like <name>@<version> for the corresponding executable.
		// `devEngines: { packageManager: { name: 'pnpm', version: '>=7' } }`
		// Would result in `pnpm@7` being used as the executable.
		// Important note: an `npm` version should not be specifiable; the only valid npm version is the one installed alongside Node.js

		const pmOnLine = application.onInstallLine
			? (stream: 'stdout' | 'stderr', line: string) => application.onInstallLine!(packageManager.name, stream, line)
			: undefined;
		const { stdout, stderr, code } = await nonInteractiveSpawn(
			application.name,
			(application.packageManagerPrefix ? application.packageManagerPrefix + ' ' : '') + packageManager.name,
			packageManagerInstallArguments(packageManager.name, allowInstallScripts),
			buildDirPath,
			application.install?.timeout,
			pmOnLine,
			application.npmUserconfigPath
		);

		// if it succeeds, return
		if (code === 0) {
			if (application.install?.allowInstallScripts) application.installationIsOpaque = true;
			return;
		}

		// Otherwise handle failure case based on `onFail` value
		if (onFail === 'error') {
			// Log the std outputs using the error log level (in case the user doesn't have debug level set)
			if (stdout) {
				printStd(application.name, packageManager.name, stdout, 'stdout', 'error');
			}

			if (stderr) {
				printStd(application.name, packageManager.name, stderr, 'stderr', 'error');
			}

			// And throw an error instead of continuing
			throw new Error(
				`Failed to install dependencies for ${application.name} using ${packageManager.name}. Exit code: ${code}`
			);
		}

		// If onFail is 'warn', print outputs using the warn level, plus an additional message
		if (onFail === 'warn') {
			if (stdout) {
				printStd(application.name, packageManager.name, stdout, 'stdout', 'warn');
			}

			if (stderr) {
				printStd(application.name, packageManager.name, stderr, 'stderr', 'warn');
			}

			application.logger.warn(
				`Failed to install dependencies for ${application.name} using ${packageManager.name}. Exit code: ${code}`
			);
		}

		// But then fall through to installing with npm
	}

	// Finally, default to running `npm install`
	const npmInstallArgs = packageManagerInstallArguments('npm', allowInstallScripts, true);
	// A candidate build is installed at a staging path and then RENAMED to the live path, so nothing npm
	// writes may depend on the build location. npm links a `file:` dependency relatively on POSIX, which
	// survives the move — but as an absolute junction on Windows, which does not, so the dependency stops
	// resolving once the tree moves. `--install-links` copies instead of linking, leaving no path to break.
	// win32 and candidate builds only, since it does change how `file:` dependencies behave.
	if (process.platform === 'win32' && buildDirPath !== application.dirPath) npmInstallArgs.push('--install-links');
	const npmOnLine = application.onInstallLine
		? (stream: 'stdout' | 'stderr', line: string) => application.onInstallLine!('npm', stream, line)
		: undefined;
	const { stdout, stderr, code } = await nonInteractiveSpawn(
		application.name,
		(application.packageManagerPrefix ? application.packageManagerPrefix + ' ' : '') + 'npm',
		npmInstallArgs,
		buildDirPath,
		application.install?.timeout,
		npmOnLine,
		application.npmUserconfigPath
	);

	// if it succeeds, return
	if (code === 0) {
		if (application.install?.allowInstallScripts) application.installationIsOpaque = true;
		return;
	}

	// Otherwise, print the stdout and stderr outputs
	if (stdout) {
		printStd(application.name, 'npm', stdout, 'stdout', 'warn');
	}

	if (stderr) {
		printStd(application.name, 'npm', stderr, 'stderr', 'error');
	}

	// and throw a descriptive error
	throw new Error(`Failed to install dependencies for ${application.name} using npm default. Exit code: ${code}`);
}

/**
 * Callback invoked once per complete line of install stdout/stderr from
 * `nonInteractiveSpawn`. Threaded through `installApplication` to the underlying spawn
 * so a deploy can stream `npm install` output back to the caller as an SSE `install`
 * event in real time, rather than waiting for the process to exit. Line-buffered so a
 * chunk that splits mid-line never fires a partial line.
 */
export type OnInstallLine = (manager: string, stream: 'stdout' | 'stderr', line: string) => void;

interface ApplicationOptions {
	name: string;
	payload?: Buffer | string | Readable;
	packageIdentifier?: string;
	install?: { command?: string; timeout?: number; allowInstallScripts?: boolean };
	onInstallLine?: OnInstallLine;
	// Deploy credentials already resolved to literal tokens, of any kind; partitioned by the
	// constructor into the npm and git halves, which are injected by entirely different mechanisms.
	credentials?: ResolvedCredential[];
	preview?: PreviewMetadata;
}

export class Application {
	name: string;
	payload?: Buffer | string | Readable;
	packageIdentifier?: string;
	readonly packLocalDirectory: boolean;
	install?: { command?: string; timeout?: number; allowInstallScripts?: boolean };
	onInstallLine?: OnInstallLine;
	dirPath: string;
	logger: Logger;
	packageManagerPrefix: string; // can be used to configure a package manager prefix, specifically "sfw".
	// Transient registry credentials provided by a deploy, already resolved to literal tokens. The
	// token is held only in memory and a per-deploy `.npmrc`; it is never persisted to config,
	// hdb_deployment, or replicated.
	registryCredentials?: ResolvedRegistryCredential[];
	// Transient git-host credentials, likewise resolved to literal tokens and held only in memory:
	// they are served to git over a per-deploy socket (gitCredentialServer.ts), never written anywhere.
	gitCredentials?: ResolvedGitCredential[];
	// Path to the per-deploy `.npmrc`, set by writeTransientNpmrc() during prepareApplication and
	// passed to the spawn calls; undefined when no registry credentials were provided.
	npmUserconfigPath?: string;
	#npmrcTempDir?: string;
	#gitCredentialSession?: GitCredentialSession;
	// Existing components rely on their runtime-equivalence checks; only a first deploy restarts unconditionally.
	isNewComponent: boolean = true;
	packageMetadataChanged: boolean = false;
	installationIsOpaque: boolean = false;
	alreadyActive: boolean = false;
	/** This preparation registered its release for certification, or joined one already in flight. */
	certificationArmed: boolean = false;
	/** What identifies the tree this preparation made live, read under its lock (see `LiveTree.deploymentId`). */
	installedTree: string | null | undefined;
	sourceIdentity?: string;
	installFingerprint?: InstallFingerprint;
	preview?: PreviewMetadata;

	constructor({ name, payload, packageIdentifier, install, onInstallLine, credentials, preview }: ApplicationOptions) {
		this.name = name;
		this.payload = payload;
		this.preview = preview;
		this.packLocalDirectory = shouldPackLocalDirectory(packageIdentifier);
		this.packageIdentifier = packageIdentifier && derivePackageIdentifier(packageIdentifier);
		this.install = install;
		this.onInstallLine = onInstallLine;
		// Split by kind: registry credentials go into the transient .npmrc, git credentials into the
		// credential socket. An entry belongs to exactly one of them (the op schema is an xor).
		// secretOperations owns the same predicate, but it is only ever imported from here lazily (it
		// pulls in the datastore), so this stays a local check rather than a boot-time import.
		if (credentials?.length) {
			const registryCredentials = credentials.filter(
				(entry): entry is ResolvedRegistryCredential => (entry as any).registry !== undefined
			);
			const gitCredentials = credentials.filter(
				(entry): entry is ResolvedGitCredential => (entry as any).registry === undefined
			);
			if (registryCredentials.length) this.registryCredentials = registryCredentials;
			if (gitCredentials.length) this.gitCredentials = gitCredentials;
		}
		const componentsRoot = getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
		if (!componentsRoot) throw new Error('componentsRoot is not configured');
		this.dirPath = join(componentsRoot, name);
		this.logger = logger.loggerWithTag(name);
		this.packageManagerPrefix = getConfigValue(CONFIG_PARAMS.APPLICATIONS_PACKAGEMANAGERPREFIX);
	}

	// Write the transient `.npmrc` into a fresh 0700 temp dir (file mode 0600) and record its path
	// so the deploy's npm spawns authenticate against the private registry. No-op without registry
	// credentials.
	//
	// Because `nonInteractiveSpawn` points npm at this single file (replacing any inherited
	// npm_config_userconfig), prepend the contents of an already-configured userconfig — e.g. a
	// fabric-injected file carrying cluster registries, a proxy, or a cafile — so those settings
	// survive. The transient auth is appended last so it wins on conflict (npm honors the last
	// value for a given key).
	async writeTransientNpmrc(): Promise<void> {
		if (!this.registryCredentials?.length) return;
		// Defensive: if called more than once, remove the prior temp dir first so it isn't leaked.
		if (this.#npmrcTempDir) await this.cleanupTransientNpmrc();
		this.#npmrcTempDir = await mkdtemp(join(tmpdir(), 'harper-npmrc-'));
		const npmrcPath = join(this.#npmrcTempDir, '.npmrc');
		let content = '';
		const inheritedUserconfig = process.env.npm_config_userconfig ?? process.env.NPM_CONFIG_USERCONFIG;
		if (inheritedUserconfig) {
			try {
				const inherited = await readFile(inheritedUserconfig, 'utf8');
				content = inherited.endsWith('\n') ? inherited : inherited + '\n';
			} catch (error: any) {
				// Missing inherited file is fine (npm would have created/ignored it); surface anything else.
				if (error?.code !== 'ENOENT') throw error;
			}
		}
		content += buildNpmrcContent(this.registryCredentials);
		await writeFile(npmrcPath, content, { mode: 0o600 });
		this.npmUserconfigPath = npmrcPath;
	}

	// Environment that lets git reach this deploy's credential socket. Applied ONLY to the spawn that
	// clones the git reference (`npm pack`) — see prepareApplication.
	get gitCredentialEnv(): Record<string, string> | undefined {
		return this.#gitCredentialSession?.env;
	}

	// Start serving this deploy's git-host credentials from memory. No-op without git credentials.
	async startGitCredentialSession(): Promise<void> {
		if (!this.gitCredentials?.length) return;
		if (this.#gitCredentialSession) await this.cleanupGitCredentialSession();
		this.#gitCredentialSession = await startGitCredentialSession(this.gitCredentials, GIT_CREDENTIAL_HELPER_PATH);
	}

	// Tear the socket down as soon as the clone is done, so nothing later in the deploy — including
	// the component's own install scripts — can still ask for the credential.
	async cleanupGitCredentialSession(): Promise<void> {
		const session = this.#gitCredentialSession;
		if (!session) return;
		this.#gitCredentialSession = undefined;
		try {
			await session.close();
		} catch (error) {
			// Called from prepareApplication's finally; a throw here would mask the deploy's own error.
			this.logger.warn(`Failed to close git credential session:`, error);
		} finally {
			// Drop the in-memory tokens too, so they can't surface in a later heap dump or error
			// serialization of this Application instance.
			this.gitCredentials = undefined;
		}
	}

	// Remove the transient `.npmrc` (and its temp dir) once the deploy's npm work is done.
	async cleanupTransientNpmrc(): Promise<void> {
		if (!this.#npmrcTempDir) return;
		try {
			await rm(this.#npmrcTempDir, { recursive: true, force: true });
		} catch (error) {
			// Called from prepareApplication's finally; a throw here (e.g. a Windows file lock) would
			// mask the original deploy error and skip broadcastDeployEnd. Log and always clear state.
			this.logger.warn(`Failed to remove transient .npmrc dir ${this.#npmrcTempDir}:`, error);
		} finally {
			this.#npmrcTempDir = undefined;
			this.npmUserconfigPath = undefined;
			// Drop the in-memory token array too, so it can't surface in a later heap dump or error
			// serialization of this Application instance.
			this.registryCredentials = undefined;
		}
	}
}

/**
 * Based on an old implementation for a method called `getPkgPrefix()` that was used
 * during the installation process in order to actually resolve what the user specifies for a
 * component matching some of npm's package resolution rules.
 */
function isBareAbsolutePackagePath(packageIdentifier: string) {
	return isAbsolute(packageIdentifier) || win32.isAbsolute(packageIdentifier);
}

export function derivePackageIdentifier(packageIdentifier: string) {
	if (isBareAbsolutePackagePath(packageIdentifier)) return `file:${packageIdentifier}`;
	if (packageIdentifier.includes(':')) {
		return packageIdentifier;
	}
	if (packageIdentifier.startsWith('@') || (!packageIdentifier.startsWith('@') && !packageIdentifier.includes('/'))) {
		return `npm:${packageIdentifier}`;
	}
	if (extname(packageIdentifier) || existsSync(packageIdentifier)) {
		return `file:${packageIdentifier}`;
	}

	return `github:${packageIdentifier}`;
}

export function shouldPackLocalDirectory(packageIdentifier: string | undefined, platform = process.platform) {
	return platform === 'win32' && !!packageIdentifier && isBareAbsolutePackagePath(packageIdentifier);
}

/**
 * Extract and install the specified application.
 *
 * This method may be called from any Harper thread. Same-component calls are serialized across
 * threads by the preparation lock below.
 *
 * Bracketed with `deploy:start`/`deploy:end` lifecycle broadcasts so every
 * Harper thread's file watchers can suppress restart-on-change events while
 * the component directory is being rewritten — see harper#488 and
 * `components/deployLifecycle.ts`. The broadcast is best-effort: if it fails
 * (e.g. workers haven't started yet during initial install), the deploy still
 * proceeds.
 *
 * @param application The application to prepare.
 * @returns A promise that resolves when all preparation steps complete.
 */
export type PrepareApplicationOptions = {
	onDeployStart?: (deploymentId: string) => void;
	beforePrepare?: () => Promise<void>;
	/**
	 * Runs against the built candidate while the live version is still serving, and BEFORE the swap. A
	 * throw here means the candidate never goes live — which is the whole difference from the previous
	 * behavior, where the swap committed first and a load failure was reported over an already-live
	 * broken release.
	 */
	validateCandidate?: (candidateDirPath: string) => Promise<void>;
	/**
	 * Names `.deploy-staging/<artifactId>`, and is not the deploy-lifecycle token: that token de-duplicates
	 * overlapping deploys of one component and is released by the first matching end, so two activations of
	 * one artifact sharing it would resume watchers while the second is still swapping. Defaults to the
	 * lifecycle token, which is unique per invocation.
	 */
	artifactId?: string;
	/**
	 * `deploy` builds, certifies and activates. `stage` builds and certifies, then stops, leaving an
	 * artifact a later `activate` can address by `artifactId`. `activate` verifies an existing artifact
	 * and swaps it in, doing no resolution, no install and no network work at all.
	 */
	mode?: 'deploy' | 'stage' | 'activate';
	/**
	 * `deploy` and `stage`: the build's declared intent — the root-config entry it owns, or `null` for a
	 * payload build, which owns none. `deploy` publishes it once the swap commits; `stage` records it with the
	 * artifact for whoever activates it. Omitted, the preparation leaves root config alone, which is what a
	 * caller installing FROM root config needs. A callback rather than a value because `beforePrepare` is
	 * what determines it, and that runs after these options have been constructed.
	 */
	describeArtifact?: () => { rootConfig: Record<string, unknown> | null; routing?: PayloadRouting; isolated: boolean };
	/**
	 * `activate` only: admit the artifact's isolation intent under the preparation lock, before the swap; without a
	 * descriptor, the live release's, before it is certified again.
	 */
	admitIsolation?: (descriptor?: ArtifactDescriptor) => Promise<void>;
	/** Wraps the swap, so a caller can hold its own admission across a check and the release going live. */
	aroundActivation?: (candidateDirPath: string, activate: () => Promise<void>) => Promise<void>;
	fingerprintInstall?: boolean;
	/** Certify the release this activation makes live (components/canaryRollout.ts). */
	certification?: ActivationCertification;
	/** `activate` only: refuse unless this deployment is the one live now — the restore of a rejected release. */
	onlyIfLive?: string;
};

/**
 * The start gate is armed before a certified release can go live, and told once it has. `arm` answers whether a
 * worker here can certify it at all; nothing is recorded when none can.
 */
export type ActivationCertification = {
	arm(previous: string | null, wasAbsent: boolean): Promise<boolean>;
	commit(): Promise<void>;
	withdraw(): Promise<void>;
	/** Has main keep the decision another deploy armed for this activation too; false once that decision closed. */
	join?(): Promise<boolean>;
};

/** The id the tree this activation displaces will be kept under, decided from what `retainDisplacedRelease` reads. */
async function keptPredecessorOf(application: Application): Promise<{ previous: string | null; wasAbsent: boolean }> {
	if (!(await presentOrAbsent(application.dirPath))) return { previous: null, wasAbsent: true };
	if ((await stagingRetentionMaxCountOf(dirname(application.dirPath), application.name)) === 0) {
		return { previous: null, wasAbsent: false };
	}
	const deploymentId = await readDeploymentProvenance(application.dirPath, application.name).catch(() => undefined);
	if (deploymentId === undefined) return { previous: null, wasAbsent: false };
	const recordDirPath = join(dirname(application.dirPath), DEPLOY_STAGING_DIR, deploymentId);
	const keepable = await isDeploymentRecord(recordDirPath, application.name).catch(() => false);
	return { previous: keepable ? deploymentId : null, wasAbsent: false };
}

/** Before the first rename: the gate first, then the durable record, so neither can lag a live release. */
async function beginCertification(
	application: Application,
	deploymentId: string,
	certification: ActivationCertification | undefined,
	predecessor?: { previous: string | null; wasAbsent: boolean }
): Promise<boolean> {
	if (!certification) return false;
	const { previous, wasAbsent } = predecessor ?? (await keptPredecessorOf(application));
	if (!(await certification.arm(previous, wasAbsent))) return false;
	try {
		await writeCertificationRecord(dirname(application.dirPath), {
			component: application.name,
			deploymentId,
			previous,
			wasAbsent,
			state: 'pending',
			incarnation: processIncarnation,
		});
	} catch (error) {
		await certification.withdraw().catch(() => {});
		throw error;
	}
	application.certificationArmed = true;
	return true;
}

/** A failure past the commit, or a compensation that did not finish, leaves the release possibly live: certify it. */
async function activateCertifying(
	application: Application,
	deploymentId: string,
	rootConfig: RootConfigEffect,
	certification: ActivationCertification | undefined
): Promise<void> {
	const armed = await beginCertification(application, deploymentId, certification);
	try {
		await activateCandidateApplication(application, deploymentId, { rootConfig });
	} catch (error) {
		if (armed) {
			// Either way, the caller is owed the activation's failure, not a failure to tell main about it.
			if (activationCommitted(error) || compensationIncomplete(error)) {
				await certification!
					.commit()
					.catch((commitError) =>
						application.logger.error(`Could not commit the certification of ${deploymentId}:`, commitError)
					);
			} else {
				application.certificationArmed = false;
				await removeCertificationRecord(dirname(application.dirPath), deploymentId).catch((removeError) =>
					application.logger.warn(`Could not remove the certification record of ${deploymentId}:`, removeError)
				);
				await certification!
					.withdraw()
					.catch((withdrawError) =>
						application.logger.error(`Could not withdraw the certification of ${deploymentId}:`, withdrawError)
					);
			}
		}
		throw error;
	}
	if (armed) await certification!.commit();
}

/** No other preparation or drop may replace a release while this process is deciding whether it may run. */
export async function assertNotCertifying(
	componentDirPath: string,
	componentName: string,
	sameDeploymentId?: string
): Promise<void> {
	const live = await liveCertification(dirname(componentDirPath), componentName);
	if (!live || sameDeploymentId === live.deploymentId) return;
	if ('record' in live) {
		if (live.record.state === 'rejected' || live.record.incarnation !== processIncarnation) return;
	} else if (!(await certificationRequest('open', { component: componentName, deploymentId: live.deploymentId }))) {
		// With nothing open for it here, a deploy or a drop is how a component with an unreadable record recovers.
		return;
	}
	throw new ClientError(
		`Cannot change ${componentName} while its release ${live.deploymentId} is being certified on this node; ` +
			`retry once its canary has decided`,
		409
	);
}

export async function prepareApplication(application: Application, options: PrepareApplicationOptions = {}) {
	const lifecycleToken = await broadcastDeployStart(application.name);
	options.onDeployStart?.(lifecycleToken);
	const mode = options.mode ?? 'deploy';
	const artifactId = options.artifactId ?? lifecycleToken;
	try {
		const commandTimeoutMs = application.install?.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS;
		await withComponentPreparationLock(
			application.dirPath,
			async () => {
				await options.beforePrepare?.();
				const asideStagingDir = extractionStagingDirectory(application.dirPath);
				let recoveryPending = true;
				try {
					await lstat(asideStagingDir);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
					recoveryPending = false;
				}
				// BEFORE the legacy pass. That pass refuses to restore while a journal survives, so skipping
				// this would not lose data — it would just stall the deploy behind its own unsettled state.
				//
				// The id this request names is pinned against the retention this runs. An activation would
				// otherwise have its own artifact deleted by its own preamble; and a redelivered stage would
				// have the artifact evicted out from under the exclusive claim below, which would then rebuild
				// different bytes under an id that already named some.
				await settleStagingForComponent(dirname(application.dirPath), application.name, artifactId);
				await assertNotCertifying(application.dirPath, application.name, mode === 'activate' ? artifactId : undefined);
				if (recoveryPending) {
					await ensureExtractionStagingDirectory(asideStagingDir);
					await recoverOrCleanupStaleExtractionPaths(application, asideStagingDir);
				}
				const previousPackageMetadata = await readInstalledPackageMetadata(application.dirPath);
				// Determined before the swap, because both trees exist then: the runtime comparison below
				// wants the live version and the candidate side by side.
				application.isNewComponent = !(await lstat(application.dirPath).then(
					() => true,
					(error) => {
						if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
						throw error;
					}
				));
				if (mode === 'activate') {
					const liveDeploymentId = await readDeploymentProvenance(application.dirPath, application.name);
					if (options.onlyIfLive !== undefined && liveDeploymentId !== options.onlyIfLive) {
						throw new ClientError(
							`Not restoring ${application.name} from deployment ${artifactId}: the release live here is no ` +
								`longer ${options.onlyIfLive}`,
							409
						);
					}
					// A retry of an activation that swapped here and failed later or elsewhere: answered without a swap so
					// it can go on to the nodes still holding the artifact. Nothing can tell whether the running workers
					// loaded it, hence the restart request.
					if (liveDeploymentId === artifactId) {
						application.alreadyActive = true;
						application.packageMetadataChanged = true;
						application.logger.debug?.(`Deployment ${artifactId} is already live; nothing to swap`);
						await recertifyLiveRelease(application, artifactId, options.certification, options.admitIsolation);
						return;
					}
					await activateStagedArtifact(application, artifactId, previousPackageMetadata, options);
					return;
				}
				try {
					// Materialize the per-deploy `.npmrc` before the build so both `npm pack` and `npm install`
					// authenticate against the private registry; always remove it afterward.
					await application.writeTransientNpmrc();
					let candidateDirPath: string;
					try {
						// Backstop only: the builder closes the session as soon as extraction is done, so the
						// credential is already gone before any install script runs. This finally covers the paths
						// that fail before it gets there.
						await application.startGitCredentialSession();
						candidateDirPath = await buildCandidateApplication(application, artifactId, {
							rejectLinkSource: mode === 'stage',
							fingerprint: options.fingerprintInstall,
						});
					} finally {
						await application.cleanupGitCredentialSession();
					}
					try {
						// Validated while the previous version is still the one serving, so a candidate that
						// installs cleanly but throws at load is rejected without ever having been live.
						await options.validateCandidate?.(candidateDirPath);
						if (!application.isNewComponent) {
							application.packageMetadataChanged = installedRuntimeChanged(
								previousPackageMetadata,
								await readInstalledPackageMetadata(candidateDirPath),
								application.installationIsOpaque
							);
						}
						if (mode === 'stage') {
							await assertOwnedArtifactTree(candidateDirPath, application.name);
							// The descriptor goes first so `.complete` vouches for it: after this pair the artifact
							// is dormant, and a delayed activation reads its build's decisions from here because
							// nothing on disk carries them otherwise.
							const declared = options.describeArtifact?.() ?? { rootConfig: null, isolated: false };
							await writeArtifactDescriptor(application.dirPath, artifactId, {
								v: ARTIFACT_DESCRIPTOR_VERSION,
								component: application.name,
								rootConfig: declared.rootConfig,
								routing: declared.routing,
								installationIsOpaque: application.installationIsOpaque,
								isolated: declared.isolated,
							});
							await markCandidateComplete(application.dirPath, artifactId, application.name);
							await syncArtifactAncestors(candidateDeploymentDirPath(application.dirPath, artifactId));
							return;
						}
						const declared = options.describeArtifact?.();
						// The directory outlives the swap as the record a later displacement puts this release back into;
						// a link has no bytes of its own to put back.
						const linked = (await lstat(candidateDirPath)).isSymbolicLink();
						const linkedTo = linked ? await readlink(candidateDirPath) : undefined;
						const described = declared && !linked ? declared : undefined;
						if (described) {
							await writeArtifactDescriptor(application.dirPath, artifactId, {
								v: ARTIFACT_DESCRIPTOR_VERSION,
								component: application.name,
								rootConfig: described.rootConfig,
								routing: described.routing,
								installationIsOpaque: application.installationIsOpaque,
								isolated: described.isolated,
							});
						}
						await markCandidateComplete(application.dirPath, artifactId, application.name);
						// The record is meant to outlive the swap, so its own entry has to be on storage, as a stage's is.
						if (described) await syncArtifactAncestors(candidateDeploymentDirPath(application.dirPath, artifactId));
						await activateAround(options, candidateDirPath, () =>
							activateCertifying(
								application,
								artifactId,
								declared ? rootConfigEffectFromDeclaration(declared.rootConfig, declared.routing) : { kind: 'keep' },
								described ? options.certification : undefined
							)
						);
						application.installedTree = linked ? `link:${linkedTo}` : artifactId;
					} catch (error) {
						// The builder's own cleanup only covers a failed BUILD. A rejected validation, or an
						// activation that was cleanly compensated, would otherwise leave a whole installed
						// dependency tree under this deployment id — repeated rejections fill the volume.
						//
						// NOT when compensation itself failed. There the previous version is not back and the live
						// path may be absent, and the candidate plus its `.complete` marker and journal are exactly
						// what recovery needs to roll the validated deploy forward at the next start. Discarding
						// them there trades a bounded disk cost for a component with no version at all.
						// Nor past the commit, where the journal still holds the config effect recovery has to finish.
						if (!compensationIncomplete(error) && !activationCommitted(error)) {
							await discardCandidate(application, artifactId);
						}
						throw error;
					}
				} finally {
					await application.cleanupTransientNpmrc();
				}
			},
			{
				// Bound orphaned same-process worker locks without rejecting behind a valid holder.
				timeoutMs: componentPreparationBudgetMs(commandTimeoutMs),
				onWait: (owner) =>
					application.logger.info(
						`Waiting for in-progress preparation of ${application.name}` +
							(owner ? ` held by process ${owner.pid}, thread ${owner.threadId}` : '')
					),
				onReleaseError: (error) =>
					application.logger.error(
						`Failed to release the component preparation lock for ${application.name}:`,
						errorForLog(error)
					),
				isOwnerAlive: (owner) => owner.pid !== process.pid || isThreadRunning(owner.threadId),
			}
		);
	} finally {
		broadcastDeployEnd(application.name, lifecycleToken);
	}
}

/**
 * Swap an already-certified artifact into the live path. Called with the component's preparation lock held
 * and after the same recovery preamble every build runs, so the state read here is settled.
 *
 * Nothing is resolved, fetched or installed: the bytes were certified when they were staged, which is the
 * whole point of addressing one by id. Verification is therefore the only gate, and it is strict — this is
 * activation input for a build this process did not make and may not have made on this node.
 *
 * A rejection here must NOT discard: the artifact belongs to whoever staged it, a wrong-component request
 * must not delete another component's build, and a retry needs what a failed attempt left behind.
 */
async function activateStagedArtifact(
	application: Application,
	artifactId: string,
	previousPackageMetadata: InstalledPackageMetadata,
	options: PrepareApplicationOptions
): Promise<void> {
	const deploymentDirPath = candidateDeploymentDirPath(application.dirPath, artifactId);
	const candidateDirPath = candidateApplicationPath(application.dirPath, artifactId);
	// 404 means only one thing — no artifact answers to this id here — so a caller can tell "never existed or
	// already used" from "present, but not something this can activate", which is every other refusal below
	// and a 409 like the rest of that family.
	const refuse = (why: string, statusCode: number) =>
		new ClientError(`Cannot deploy ${application.name} from deployment ${artifactId}: ${why}`, statusCode);
	const missing = (why: string) => refuse(why, 404);
	const unusable = (why: string) => refuse(why, 409);

	const owner = await candidateComponentName(deploymentDirPath);
	if (owner === undefined) throw missing('there is no staged build with that id on this node');
	if (owner !== application.name) throw unusable(`that staged build belongs to '${owner}'`);
	if (!(await presentOrAbsent(join(deploymentDirPath, CANDIDATE_COMPLETE_MARKER)))) {
		throw unusable('its build never completed');
	}
	if (await presentOrAbsent(join(deploymentDirPath, UNSETTLED_MARKER))) {
		throw unusable('recovery could not settle it, so it is not safe to activate');
	}
	if (await presentOrAbsent(join(deploymentDirPath, ACTIVATION_JOURNAL))) {
		throw unusable('an activation of it is unsettled');
	}
	const candidateStat = await presentOrAbsent(candidateDirPath);
	// The record of a release that is neither live nor kept here: nothing on this node answers to the id.
	if (!candidateStat) throw missing('that release is no longer on this node');
	if (!candidateStat.isDirectory()) {
		// Unlike an immediate deploy, a symlink is refused: a `file:` directory is linked rather than
		// copied, so what it points at now is not what was certified. Staging rejects the source for the
		// same reason; this is the other end of the same rule, for an artifact staged by an older build.
		throw unusable('its build tree is a link rather than a copy');
	}
	const descriptor = await readArtifactDescriptor(deploymentDirPath, application.name);
	if (!descriptor) throw unusable('it does not record what its build decided');

	await options.admitIsolation?.(descriptor);

	// `.complete` is a durability marker over the bytes, not a seal on them, and every check that made this
	// artifact safe ran at stage time. The link rule especially cannot be skipped:
	// `repairRelocatedDependencyLinks` runs past the commit point and can only warn, so a link planted while
	// the artifact sat dormant would otherwise go live with the operation reporting success.
	await assertOwnedArtifactTree(candidateDirPath, application.name, 'activate');
	// Also the activation's `prepare` phase end: the deploy path emits `prepare`/`start` for every mode but
	// only ever emitted its `done` from here.
	await options.validateCandidate?.(candidateDirPath);

	if (!application.isNewComponent) {
		application.packageMetadataChanged = installedRuntimeChanged(
			previousPackageMetadata,
			await readInstalledPackageMetadata(candidateDirPath),
			descriptor.installationIsOpaque
		);
	}
	await activateAround(options, candidateDirPath, () =>
		activateCertifying(
			application,
			artifactId,
			rootConfigEffectFromDeclaration(descriptor.rootConfig, descriptor.routing),
			options.certification
		)
	);
}

function activateAround(
	options: PrepareApplicationOptions,
	candidateDirPath: string,
	activate: () => Promise<void>
): Promise<void> {
	return options.aroundActivation ? options.aroundActivation(candidateDirPath, activate) : activate();
}

/**
 * An `activate` of the release already live: joins a decision this process has in flight, or certifies again a
 * release its canary rejected — the retry a rejected first deploy, which has no predecessor to go back to, needs.
 */
async function recertifyLiveRelease(
	application: Application,
	deploymentId: string,
	certification: ActivationCertification | undefined,
	admitIsolation?: PrepareApplicationOptions['admitIsolation']
): Promise<void> {
	if (!certification) return;
	let live = await liveCertification(dirname(application.dirPath), application.name);
	if (!live) return;
	if ('record' in live && live.record.state !== 'rejected' && live.record.incarnation === processIncarnation) {
		if (!certification.join || (await certification.join())) {
			application.certificationArmed = true;
			return;
		}
		// Its decision closed before this join: read it from the record it left, as a later activation would.
		live = await liveCertification(dirname(application.dirPath), application.name);
		if (!live || ('record' in live && live.record.state === 'certified')) return;
		if ('record' in live && live.record.state === 'pending') {
			throw new ClientError(
				`Cannot activate ${application.name}'s live release ${deploymentId}: its certification closed before this ` +
					`activation joined it, and its record does not say how it was decided; retry once Harper has restarted`,
				409
			);
		}
	}
	if (!rejectionReason(live, processIncarnation)) return;
	// Certifying it again writes a new record over the one that names the release to put back.
	if ('unreadable' in live) {
		throw new ClientError(
			`Cannot certify ${application.name}'s live release ${deploymentId} again while its certification record cannot ` +
				`be read (${live.unreadable.message}); deploy another release, or retry once the record can be read`,
			409
		);
	}
	await admitIsolation?.();
	const predecessor = { previous: live.record.previous, wasAbsent: live.record.wasAbsent };
	if (await beginCertification(application, deploymentId, certification, predecessor)) await certification.commit();
}

export function getStartupInstallTimeoutMs(): number {
	const configured = getConfigValue(CONFIG_PARAMS.DEPLOYMENT_STARTUPINSTALLTIMEOUT);
	if (configured === undefined || configured === null) return DEFAULT_STARTUP_INSTALL_TIMEOUT_MS;
	if (typeof configured === 'string' && configured.trim() === '') return DEFAULT_STARTUP_INSTALL_TIMEOUT_MS;
	const parsed = typeof configured === 'number' || typeof configured === 'string' ? Number(configured) : Number.NaN;
	if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	logger.warn?.(
		`Ignoring invalid ${CONFIG_PARAMS.DEPLOYMENT_STARTUPINSTALLTIMEOUT} value ${JSON.stringify(configured)}; ` +
			`using ${DEFAULT_STARTUP_INSTALL_TIMEOUT_MS}ms`
	);
	return DEFAULT_STARTUP_INSTALL_TIMEOUT_MS;
}

export type StartupPreparation = {
	name: string;
	configKey: string;
	dirPath: string;
	promise: Promise<void>;
	deploymentId?: string;
	/** Some installApplications() call stopped waiting for this, so a generation already running predates its swap. */
	leftBehind: boolean;
};

// Process-wide, because a preparation startup stopped waiting for outlives the call that started it: the
// next installApplications() (every worker restart runs one) must wait on it, not start a second one that
// would queue on the first one's component lock and rebuild the component again when it finally gets it.
// Keyed by configuration too, so a config that flips back while an older preparation is still running
// rejoins that preparation.
const startupPreparations = new Map<string, StartupPreparation>();

export function trackStartupPreparation(
	name: string,
	configKey: string,
	dirPath: string,
	start: (onDeployStart: (deploymentId: string) => void) => Promise<void>,
	onLateSuccess: (preparation: StartupPreparation) => void | Promise<void> = reportLateStartupPreparation
): StartupPreparation {
	const key = JSON.stringify([name, configKey]);
	const existing = startupPreparations.get(key);
	if (existing) return existing;
	const preparation = { name, configKey, dirPath, leftBehind: false } as StartupPreparation;
	preparation.promise = start((deploymentId) => {
		preparation.deploymentId = deploymentId;
		if (preparation.leftBehind) deployLifecycle.releaseLoads(name, deploymentId);
	});
	startupPreparations.set(key, preparation);
	const settle = (succeeded: boolean) => {
		startupPreparations.delete(key);
		if (!succeeded || !preparation.leftBehind) return;
		Promise.resolve()
			.then(() => onLateSuccess(preparation))
			.catch((error) => logger.error?.(`Could not report the late preparation of ${name}:`, errorForLog(error)));
	};
	preparation.promise.then(
		() => settle(true),
		() => settle(false)
	);
	return preparation;
}

async function reportLateStartupPreparation(preparation: StartupPreparation): Promise<void> {
	const { requestRestart } = await import('./requestRestart.ts');
	requestRestart();
	logger.warn?.(
		`Component ${preparation.name} finished preparing after startup stopped waiting for it; restart Harper to load it`
	);
}

/**
 * Wait for the given preparations until they all settle or `timeoutMs` elapses, warning periodically about
 * what startup is still waiting for. Returns the ones this call stopped waiting for, which keep running (and
 * holding their component locks) — the caller stops waiting, it does not cancel. Infinity waits indefinitely.
 * One an earlier call already stopped waiting for is not waited for again: the node already runs without it.
 */
export async function waitForStartupPreparations(
	preparations: Iterable<StartupPreparation>,
	timeoutMs: number,
	progressIntervalMs: number = STARTUP_INSTALL_PROGRESS_INTERVAL_MS
): Promise<StartupPreparation[]> {
	const pending = new Set<StartupPreparation>();
	for (const preparation of preparations) {
		if (!preparation.leftBehind) pending.add(preparation);
	}
	if (pending.size === 0) return [];
	const startedAt = performance.now();
	const allSettled = Promise.all(
		[...pending].map((preparation) =>
			preparation.promise.then(
				() => pending.delete(preparation),
				() => pending.delete(preparation)
			)
		)
	);
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		if (Number.isFinite(timeoutMs))
			deadlineTimer = setTimeout(resolve, Math.min(Math.max(timeoutMs, 0), MAX_SET_TIMEOUT_MS));
	});
	const progressTimer = setInterval(() => {
		logger.warn?.(
			`Startup is still waiting for component preparation after ${Math.round((performance.now() - startedAt) / 1000)}s: ` +
				[...pending].map((preparation) => preparation.name).join(', ')
		);
	}, progressIntervalMs);
	progressTimer.unref();
	try {
		await Promise.race([allSettled, deadline]);
	} finally {
		clearTimeout(deadlineTimer);
		clearInterval(progressTimer);
	}
	for (const preparation of pending) {
		preparation.leftBehind = true;
		// Startup loads the installed tree instead of waiting for this deploy, so no Scope may wait for it either.
		if (preparation.deploymentId) deployLifecycle.releaseLoads(preparation.name, preparation.deploymentId);
	}
	return [...pending];
}

/**
 * Install all applications specified in the root config.
 *
 * This method should only be called from the main thread otherwise certain
 * operations may conflict with each other (such as writing to the same directory).
 *
 * Waits at most `deployment_startupInstallTimeout` for the preparations it needs: startup opens no
 * listener until this returns, so one component that never finishes would otherwise keep the whole node
 * down. A preparation still running then is left to finish in the background (see
 * `trackStartupPreparation`), and startup loads whatever is installed at that point.
 */
export async function installApplications() {
	const timeoutMs = getStartupInstallTimeoutMs();
	const config = getConfigObj();

	const componentsRootDirPath = getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
	if (!componentsRootDirPath) throw new Error('componentsRoot is not configured');

	// Ensure component directory exists
	await mkdir(componentsRootDirPath, { recursive: true });

	const harperApplicationLockPath = join(getConfigValue(CONFIG_PARAMS.ROOTPATH), 'harper-application-lock.json');
	// Creates the file on a first boot even when nothing needs preparing. Not awaited: every lock-file and
	// credential read runs inside a preparation, where the deadline bounds it.
	updateApplicationLock(harperApplicationLockPath, () => {}).catch((error) =>
		logger.error?.(`Could not write ${harperApplicationLockPath}:`, errorForLog(error))
	);

	const preparations = new Set<StartupPreparation>();

	// first install any built-in components specified from env vars
	for (const { name, packageIdentifier } of getEnvBuiltInComponents()) {
		if (packageIdentifier.startsWith('@/')) {
			// this is a package relative module id, so later we will resolve it, but we don't need to install anything
			continue;
		}
		const application = new Application({
			name,
			packageIdentifier,
		});

		preparations.add(
			trackStartupPreparation(name, packageIdentifier, application.dirPath, async (onDeployStart) => {
				try {
					await prepareApplication(application, { onDeployStart });
				} catch (error) {
					logger.error?.(`Failed to prepare built-in component ${name}:`, errorForLog(error));
					throw error;
				}
			})
		);
	}

	for (const [name, applicationConfig] of Object.entries(config)) {
		// The whole entry is the setting, so a map there is a malformed one and never an application.
		if (name === ROLLBACK_VERSION_CONFIG_KEY) continue;
		// Pre-validation check if the configuration is actually for an application
		// Don't want to throw an error here as the config may contain non-application entries
		if (typeof applicationConfig !== 'object' || applicationConfig === null || !('package' in applicationConfig)) {
			continue;
		}

		try {
			// Then do proper error-based validation with TypeScript `asserts` to provide type safety
			// This will throw if the config is invalid
			assertApplicationConfig(name, applicationConfig);
		} catch (error) {
			logger.error?.(`Skipping installation of application ${name} due to invalid configuration: ${error.message}`);
			continue;
		}
		const dirPath = join(componentsRootDirPath, name);
		preparations.add(
			trackStartupPreparation(name, JSON.stringify(applicationConfig), dirPath, (onDeployStart) =>
				installConfiguredApplication(name, applicationConfig, dirPath, harperApplicationLockPath, onDeployStart)
			)
		);
	}

	const leftBehind = await waitForStartupPreparations(preparations, timeoutMs === 0 ? Infinity : timeoutMs);
	for (const { name, dirPath } of leftBehind) {
		logger.error?.(
			`Startup is no longer waiting for ${name}: its preparation is still running after ` +
				`${CONFIG_PARAMS.DEPLOYMENT_STARTUPINSTALLTIMEOUT} (${timeoutMs}ms). It continues in the background; ` +
				(existsSync(dirPath)
					? 'until it finishes, the version already installed stays in place'
					: 'until it finishes, the component is not installed')
		);
	}
	if (![...preparations].some((preparation) => preparation.leftBehind)) logger.info?.('All root applications loaded');
}

async function installConfiguredApplication(
	name: string,
	applicationConfig: ApplicationConfig,
	dirPath: string,
	harperApplicationLockPath: string,
	onDeployStart: (deploymentId: string) => void
): Promise<void> {
	try {
		// Never replaced from its source while its release is undecided, or after it was refused: only a deploy,
		// an activation or a drop moves on from either, and a reinstall would erase the evidence the refusal rests on.
		const live = await liveCertification(dirname(dirPath), name);
		const refusal = live && rejectionReason(live, processIncarnation);
		if (refusal) {
			logger.error?.(`Not installing application ${name} over its live release ${live.deploymentId}: ${refusal}`);
			return;
		}
		if (live && 'record' in live && live.record.incarnation === processIncarnation) {
			logger.info?.(`Not reinstalling application ${name} while its release ${live.deploymentId} is being certified`);
			return;
		}
		if (await keepsInstalledTree(name, applicationConfig, dirPath, harperApplicationLockPath)) return;

		// Resolve any credential references from the store so a cold install (fresh node, wiped
		// components dir, new peer that never installed) can authenticate without the token being
		// re-supplied. Best-effort: if custody isn't available yet or a referenced secret is
		// missing, log and install without it (a truly private package then fails in npm with its
		// own error) rather than blocking boot.
		let credentials: ResolvedCredential[] | undefined;
		if (applicationConfig.credentials?.length) {
			try {
				const { resolveCredentials } = await import('./secretOperations.ts');
				credentials = await resolveCredentials(applicationConfig.credentials, name);
			} catch (error) {
				logger.warn?.(
					`Could not resolve credentials for application ${name} at install time: ${(error as Error).message}`
				);
			}
		}

		const application = new Application({
			name,
			packageIdentifier: applicationConfig.package,
			install: applicationConfig.install,
			credentials,
		});
		// Once preparation is required, the old entry is no longer evidence of a complete
		// installation. In particular, a failed reinstall may leave a partial directory behind;
		// retaining the prior entry would make the next boot skip that partial component.
		await recordApplicationPreparation(
			name,
			applicationConfig,
			(clearEntry) => prepareApplication(application, { beforePrepare: clearEntry, onDeployStart }),
			(mutate) => updateApplicationLock(harperApplicationLockPath, mutate),
			async () => application.installedTree
		);
	} catch (error) {
		logger.error?.(`Failed to prepare application ${name}:`, errorForLog(error));
		throw error;
	}
}

/**
 * Whether startup keeps the tree at `dirPath` rather than installing `applicationConfig` over it. When the live
 * tree's deployment declared an entry, that entry decides, ahead of the application lock: no deploy writes the lock,
 * so after one it still names the entry the deploy replaced, and a root config set back to that entry would keep
 * the deployed tree. Otherwise the lock decides, and only for the tree it records installing: one a deploy made live
 * since, whose record is gone, is installed over. A lock written before it recorded trees decides for any.
 */
export async function keepsInstalledTree(
	name: string,
	applicationConfig: ApplicationConfig,
	dirPath: string,
	harperApplicationLockPath: string
): Promise<boolean> {
	const live = await liveTree(name, dirPath);
	if (live.declared !== undefined) {
		if (!isDeepStrictEqual(live.declared, applicationConfig)) return false;
		logger.info?.(`Application ${name} is live from a deployment of this configuration; skipping installation`);
		return true;
	}
	const lock = await readApplicationLock(harperApplicationLockPath);
	const installedConfig = lock.applications[name];
	if (
		!existsSync(dirPath) ||
		!installedConfig ||
		JSON.stringify(installedConfig) !== JSON.stringify(applicationConfig)
	) {
		return false;
	}
	const installedTree = lock.trees?.[name];
	if (installedTree !== undefined && installedTree !== live.deploymentId) return false;
	logger.info?.(`Application ${name} is already installed with matching configuration; skipping installation`);
	return true;
}

type LiveTree = {
	/**
	 * What identifies the live tree: the deployment its marker names, `link:` and the target for a link, which carries no
	 * marker, `null` for a tree with neither, and `undefined` when it cannot be read.
	 */
	deploymentId: string | null | undefined;
	/**
	 * The root-config entry its deployment declared: `null` for a payload build, and for a record that exists but
	 * cannot be read, since only a deploy writes one and no deploy writes the lock. `undefined` with no record to ask:
	 * a tree startup installed, a link, or a tree made live before deployments kept records.
	 */
	declared: Record<string, unknown> | null | undefined;
};

async function liveTree(name: string, dirPath: string): Promise<LiveTree> {
	let deploymentId: string | undefined;
	try {
		if ((await presentOrAbsent(dirPath))?.isSymbolicLink()) {
			return { deploymentId: `link:${await readlink(dirPath)}`, declared: undefined };
		}
		deploymentId = await readDeploymentProvenance(dirPath, name);
	} catch (error) {
		logger.warn?.(
			`Could not read which deployment ${name} was activated from; its application lock decides instead:`,
			error
		);
		return { deploymentId: undefined, declared: undefined };
	}
	if (deploymentId === undefined) return { deploymentId: null, declared: undefined };
	try {
		const descriptor = await readArtifactDescriptor(join(dirname(dirPath), DEPLOY_STAGING_DIR, deploymentId), name);
		return { deploymentId, declared: descriptor?.rootConfig };
	} catch (error) {
		logger.warn?.(`Could not read the deployment ${name} was activated from; installing it from root config:`, error);
		return { deploymentId, declared: null };
	}
}

/** The tree identifier the lock records for an entry is what that tree's marker named when startup installed it. */
type ApplicationLockFile = { applications: Record<string, ApplicationConfig>; trees?: Record<string, string | null> };
type ApplicationLockMutation = (applications: ApplicationLockFile['applications'], lock: ApplicationLockFile) => void;

// Every read and read-modify-write of one lock file runs in this per-path order. A preparation can finish
// after a later installApplications() call has read the file, so each transition is applied to what is on
// disk at its turn rather than to a snapshot some caller took earlier.
const applicationLockQueues = new Map<string, Promise<unknown>>();

function enqueueApplicationLockTask<T>(harperApplicationLockPath: string, task: () => Promise<T>): Promise<T> {
	const previous = applicationLockQueues.get(harperApplicationLockPath) ?? Promise.resolve();
	const next = previous.catch(() => {}).then(task);
	applicationLockQueues.set(harperApplicationLockPath, next);
	return next;
}

async function readApplicationLockFile(harperApplicationLockPath: string): Promise<ApplicationLockFile> {
	try {
		return JSON.parse(await readFile(harperApplicationLockPath, 'utf8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { applications: {} };
		throw error;
	}
}

function readApplicationLock(harperApplicationLockPath: string): Promise<ApplicationLockFile> {
	return enqueueApplicationLockTask(harperApplicationLockPath, () =>
		readApplicationLockFile(harperApplicationLockPath)
	);
}

export function updateApplicationLock(
	harperApplicationLockPath: string,
	mutate: ApplicationLockMutation
): Promise<void> {
	return enqueueApplicationLockTask(harperApplicationLockPath, async () => {
		const lock = await readApplicationLockFile(harperApplicationLockPath);
		mutate(lock.applications, lock);
		const tempPath = `${harperApplicationLockPath}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(tempPath, JSON.stringify(lock, null, 2), 'utf8');
		await rename(tempPath, harperApplicationLockPath);
	});
}

/**
 * Keep the boot-time application lock honest while a reinstall is in flight. Factored as an
 * explicit production seam so the failure transition can be tested without replacing module
 * bindings: a stale success is removed before preparation starts and restored only on success.
 *
 * Each transition is durably awaited — not just applied in memory — so a crash mid-preparation can
 * never leave the on-disk lock file still claiming success for a directory a subsequent reinstall
 * left partially written (which would make `installApplications`'s already-installed check skip
 * the required reinstall forever). `prepare` runs `clearEntry` under the component's preparation lock,
 * so the removal cannot land before the success write of an earlier preparation still holding it.
 * `identifyTree` names the tree the preparation made live, recorded with the success so that a later start trusts
 * the entry only for that tree; `undefined` records none.
 */
export async function recordApplicationPreparation(
	name: string,
	applicationConfig: ApplicationConfig,
	prepare: (clearEntry: () => Promise<void>) => Promise<void>,
	updateLock: (mutate: ApplicationLockMutation) => Promise<void>,
	identifyTree?: () => Promise<string | null | undefined>
): Promise<void> {
	await prepare(() =>
		updateLock((applications, lock) => {
			delete applications[name];
			if (lock?.trees) delete lock.trees[name];
		})
	);
	const tree = await identifyTree?.();
	await updateLock((applications, lock) => {
		applications[name] = applicationConfig;
		if (tree !== undefined && lock) (lock.trees ??= {})[name] = tree;
	});
}

/**
 * Rewrite every occurrence of `sshDir` in an ssh `config` file's contents to `tempDir`, matching
 * either slash direction per path segment (and case-insensitively on `win32`) rather than relying
 * on the two strings being byte-identical.
 *
 * A plain string substitution (`sshConfig.split(sshDir).join(tempDir)`) doesn't hold
 * cross-platform: ssh config files are frequently forward-slash even on Windows, while `sshDir`
 * (built via `path.join`) is backslash there, so the split would silently never match; Windows
 * paths are also case-insensitive. `sshDir` is split into segments on either separator *before*
 * escaping, so escaping a regex-special character within a segment (e.g. a literal paren in a
 * directory name) can't interact with the separator substitution. A trailing lookahead keeps
 * `sshDir` from partial-matching a sibling directory whose name happens to start with it (e.g.
 * `.../ssh` vs `.../sshhh`).
 *
 * Exported only so unit tests can pin the Windows-path behavior (mixed slash direction, case
 * insensitivity) directly via the `platform` override, without needing to run on Windows.
 */
export function rewriteSshConfigPaths(
	sshConfig: string,
	sshDir: string,
	tempDir: string,
	platform: string = process.platform
): string {
	const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const sepClass = '[\\\\/]';
	const sshDirPattern = sshDir.split(/[\\/]/).map(escapeRegExp).join(sepClass) + `(?=${sepClass}|$)`;
	const sshDirRegex = new RegExp(sshDirPattern, platform === 'win32' ? 'gi' : 'g');
	const normalizedTempDir = platform === 'win32' ? tempDir.replace(/\\/g, '/') : tempDir;
	// Function replacer: a string replacer would treat `$` sequences in normalizedTempDir
	// (e.g. `$&`, `$1`) as replacement patterns instead of literal characters.
	return sshConfig.replace(sshDirRegex, () => normalizedTempDir);
}

/**
 * Materialize the SSH deploy keys for the lifetime of a single git-over-SSH spawn.
 *
 * Keys are sealed at rest as `enc:v1:` envelopes (Harper Pro's `add_ssh_key`), but ssh needs a key
 * *file*, so each key is decrypted into a fresh 0700 temp dir as a 0600 file and the ssh config is
 * copied with its `IdentityFile` paths repointed at the transient copies. The caller removes the
 * dir as soon as the spawn settles, so the plaintext never outlives the git invocation. Legacy
 * plaintext keys (written before sealing, or on a node with no custody) are copied through
 * unchanged, so this is a no-op for them beyond the temp dir.
 *
 * A key that cannot be decrypted — no custody registered on this node, an envelope sealed under a
 * different cluster key, or a tampered envelope — is logged and skipped rather than failing the
 * spawn: a deploy that doesn't need that key is unaffected, and one that does fails with the usual
 * SSH auth error (see `isSSHAuthFailure`). No log or error message here carries key material or
 * the envelope.
 *
 * @returns The `GIT_SSH_COMMAND` to use plus its cleanup, or undefined when no keys are configured.
 */
export async function materializeGitSSH(): Promise<{ command: string; cleanup: () => Promise<void> } | undefined> {
	const rootDir = getConfigValue(CONFIG_PARAMS.ROOTPATH);
	if (!rootDir) return; // config not initialized (e.g. an install-time spawn) — no ssh dir to read
	const sshDir = join(rootDir, SSH_KEY_DIR_NAME);
	// `withFileTypes` so a stray subdirectory in the ssh dir (e.g. one named `foo.key`) is filtered
	// out here rather than reaching `readFile` below and throwing EISDIR, which would abort the
	// whole spawn instead of just skipping that one entry.
	const sshDirEntries = await readdir(sshDir, { withFileTypes: true }).catch(() => undefined);
	if (!sshDirEntries) return; // no ssh dir on this node
	const keyFiles = sshDirEntries
		.filter((entry) => entry.isFile() && entry.name.endsWith('.key'))
		.map((entry) => entry.name);
	if (keyFiles.length === 0) return;

	const tempDir = await mkdtemp(join(tmpdir(), 'harper-ssh-'));
	const cleanup = async () => {
		try {
			await rm(tempDir, { recursive: true, force: true });
		} catch (error) {
			// never mask the caller's error (this runs from a finally) — a leaked temp dir is the
			// lesser failure, and it holds only 0600 files in a 0700 dir
			logger.warn?.(`Failed to remove transient ssh dir ${tempDir}:`, error);
		}
	};

	try {
		const decryptor = getSecretDecryptor();
		for (const keyFile of keyFiles) {
			let storedKey: string;
			try {
				storedKey = await readFile(join(sshDir, keyFile), 'utf8');
			} catch (error) {
				// Same fail-open policy as a decrypt failure below: a key that can't even be read
				// (permission drift, deleted mid-scan by a concurrent add_ssh_key/rotation, a
				// transient EIO) should drop that one key, not abort a spawn that may not need it.
				logger.error?.(`Failed to read SSH key ${keyFile}: ${(error as Error).message}; skipping it`);
				continue;
			}
			let keyMaterial = storedKey;
			if (storedKey.startsWith(ENV_ENCRYPTED_PREFIX)) {
				if (!decryptor) {
					logger.error?.(
						`SSH key ${keyFile} is encrypted but no secret custody is registered on this node; skipping it`
					);
					continue;
				}
				try {
					keyMaterial = decryptor(storedKey);
				} catch (error) {
					logger.error?.(`Failed to decrypt SSH key ${keyFile}: ${(error as Error).message}; skipping it`);
					continue;
				}
			}
			await writeFile(join(tempDir, keyFile), keyMaterial, { mode: 0o600 });
		}
		// The config's `IdentityFile` lines are absolute paths into the durable ssh dir; repoint
		// them at the transient copies. known_hosts holds no secrets and stays where it is.
		const sshConfig = await readFile(join(sshDir, 'config'), 'utf8').catch(() => '');
		const rewrittenConfig = rewriteSshConfigPaths(sshConfig, sshDir, tempDir);
		await writeFile(join(tempDir, 'config'), rewrittenConfig, { mode: 0o600 });
	} catch (error) {
		await cleanup();
		throw error;
	}

	return {
		command: `ssh -F ${join(tempDir, 'config')} -o UserKnownHostsFile=${join(sshDir, 'known_hosts')}`,
		cleanup,
	};
}

// Normalize a registry to a full URL with a scheme and trailing slash, e.g.
// `npm.pkg.github.com` or `//npm.pkg.github.com` → `https://npm.pkg.github.com/`.
function normalizeRegistryUrl(registry: string): string {
	let url = registry.trim();
	if (!/^https?:\/\//i.test(url)) {
		url = url.startsWith('//') ? `https:${url}` : `https://${url}`;
	}
	if (!url.endsWith('/')) url += '/';
	return url;
}

// Build the contents of a transient `.npmrc` from resolved registry credentials: an auth-token line keyed
// by npm's registry auth key (scheme stripped, leading `//`, trailing `/`) plus a registry-routing
// line. A scope routes only that `@scope` to the registry (`@scope:registry=…`); without a scope
// the entry sets npm's default `registry=…` so an unscoped package spec (e.g. `npm:my-private-app`)
// or its transitive deps actually resolve against this registry rather than the public default.
// A scope-less entry therefore requires its registry to serve/proxy whatever npm needs to install;
// with multiple scope-less entries npm's last-value-wins applies to the default `registry`.
export function buildNpmrcContent(registryCredentials: ResolvedRegistryCredential[]): string {
	const lines: string[] = [];
	for (const { registry, token, scope } of registryCredentials) {
		// Enforce the no-newline invariant at the injection point so it holds for every source. The
		// ops validator already rejects CR/LF in a literal `token`, but a token resolved from an
		// hdb_secret row bypasses that guard; without this a `\n` in a secret value would inject
		// arbitrary .npmrc lines (admin-only per the threat model, but the literal path already
		// defends this class).
		if (/[\r\n]/.test(token)) {
			throw new Error(`registry auth token for '${registry}' contains an illegal newline character`);
		}
		const registryUrl = normalizeRegistryUrl(registry);
		const authKey = registryUrl.replace(/^https?:/i, '');
		lines.push(`${authKey}:_authToken=${token}`);
		lines.push(scope ? `${scope}:registry=${registryUrl}` : `registry=${registryUrl}`);
	}
	return lines.join('\n') + '\n';
}

/**
 * Line-buffered split that emits complete `\n`-terminated lines as they
 * arrive, holding any partial trailing fragment until the next chunk or `flush()`.
 * Required because `child_process` stdout/stderr `'data'` events fire per OS-level
 * chunk, with no guarantee a chunk ends on a newline — without buffering, a long
 * `npm install` line could be reported to the caller as two halves.
 *
 * Uses StringDecoder so a multi-byte UTF-8 character (e.g. the ✔ emoji npm prints
 * for resolved packages) split across two chunks is reassembled into a single code
 * point rather than each half being decoded as replacement characters.
 */
function createLineSplitter(onLine: (line: string) => void): {
	push: (chunk: Buffer | string) => void;
	flush: () => void;
} {
	const decoder = new StringDecoder('utf8');
	let pending = '';
	return {
		push(chunk) {
			pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
			let nl: number;
			while ((nl = pending.indexOf('\n')) !== -1) {
				const line = pending.slice(0, nl).replace(/\r$/, '');
				pending = pending.slice(nl + 1);
				onLine(line);
			}
		},
		flush() {
			// Drain any bytes the decoder is still holding (e.g. a multi-byte char that
			// straddled the final chunk boundary).
			const remaining = decoder.end();
			if (remaining) pending += remaining;
			if (pending.length > 0) {
				onLine(pending);
				pending = '';
			}
		},
	};
}

/**
 * Execute a command (using `spawn`) with stdin ignored, with the deploy's SSH key material
 * materialized only for the duration of the spawn. The keys are decrypted to a transient 0700 dir
 * (see `materializeGitSSH`) and removed as soon as the process settles — on success, failure, and
 * timeout alike.
 *
 * Stdout is logged chunk-by-chunk. Stderr is buffered and then logged line-by-line.
 *
 * Rejects with an error if the command fails or times out.
 *
 * @param command The command to run.
 * @param args The arguments to pass to the command.
 * @param cwd The working directory for the command.
 * @param timeoutMs The timeout for the command in milliseconds. Defaults to DEFAULT_COMMAND_TIMEOUT_MS.
 * @returns A promise that resolves when the command completes.
 */
export async function nonInteractiveSpawn(
	applicationName: string,
	command: string,
	args: string[],
	cwd: string,
	timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
	onLine?: (stream: 'stdout' | 'stderr', line: string) => void,
	npmUserconfigPath?: string,
	gitCredentialEnv?: Record<string, string>,
	ignoreNpmScripts = false
): Promise<{ stdout: string; stderr: string; code: number }> {
	const gitSSH = await materializeGitSSH();
	try {
		return await spawnWithEnv(
			applicationName,
			command,
			args,
			cwd,
			timeoutMs,
			onLine,
			npmUserconfigPath,
			gitSSH?.command,
			gitCredentialEnv,
			ignoreNpmScripts
		);
	} finally {
		await gitSSH?.cleanup();
	}
}

function spawnWithEnv(
	applicationName: string,
	command: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
	onLine: ((stream: 'stdout' | 'stderr', line: string) => void) | undefined,
	npmUserconfigPath: string | undefined,
	gitSSHCommand: string | undefined,
	gitCredentialEnv: Record<string, string> | undefined,
	ignoreNpmScripts: boolean
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolve, reject) => {
		logger
			.loggerWithTag(`${applicationName}:spawn:${command}`, true)
			.debug?.(redactUrlCredentials(`Executing \`${command} ${args.join(' ')}\` in ${cwd}`));

		const env = { ...process.env };

		if (gitSSHCommand) {
			env.GIT_SSH_COMMAND = gitSSHCommand;
		}

		// The git credential channel is granted per spawn, and only to the one that clones the git
		// reference. Every other spawn — notably `npm install`, where a dependency's install script can
		// run — has it removed, so a transitive dependency cannot ask for a credential that was supplied
		// for the top-level repository. Only the socket variable is stripped rather than any inherited
		// GIT_ASKPASS/GIT_CONFIG_*: those may be the operator's own git auth, and without a socket to
		// reach, our helper answers nothing and is inert.
		if (gitCredentialEnv) {
			Object.assign(env, gitCredentialEnv);
		} else {
			delete env[GIT_CREDENTIAL_SOCKET_ENV];
		}

		// A deploy carrying transient registry auth points npm at a per-deploy `.npmrc` so
		// `npm pack`/`install` can authenticate against a private registry without the token
		// ever touching disk durably, the package reference, config, or hdb_deployment.
		if (npmUserconfigPath) {
			// On case-insensitive platforms (Windows) an inherited NPM_CONFIG_USERCONFIG would
			// shadow the lowercase key we set, so drop any existing case variant first.
			for (const key of Object.keys(env)) {
				if (key.toLowerCase() === 'npm_config_userconfig') delete env[key];
			}
			env.npm_config_userconfig = npmUserconfigPath;
		}
		if (ignoreNpmScripts) {
			for (const key of Object.keys(env)) {
				if (key.toLowerCase() === 'npm_config_ignore_scripts') delete env[key];
			}
			env.npm_config_ignore_scripts = 'true';
		}

		if (process.platform === 'win32' && command === 'npm') {
			command = 'npm.cmd';
		}
		const spawnLogger = logger.loggerWithTag(`${applicationName}:spawn:${command}`);

		// The child is created inside spawn(), so the interval around the call bounds its creation
		// time exactly — what the Windows tree scan needs to tell its children from an orphan of the
		// PID's previous owner.
		const spawnStartedAt = Date.now();
		const childProcess = spawn(command, args, {
			shell: true,
			cwd,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
			// A dedicated POSIX process group lets a timeout terminate npm plus every reify worker
			// and install-script descendant before the component preparation lock is released.
			detached: process.platform !== 'win32',
		});
		const rootKnownAt = Date.now();
		const trackedProcessId = childProcess.pid;
		// Read live by the Windows tree scan: a root that exits mid-wait must bound its children
		// from that moment, since its PID is reusable from then on.
		const treeIdentity: WindowsProcessTreeIdentity = {
			rootPid: trackedProcessId ?? 0,
			rootKnownAt,
			// A backward wall-clock step between the two Date.now() calls above (e.g. an NTP
			// correction) would otherwise make this negative — the same case the registry path
			// already guards (manageThreads.js's addProcessGroup discards spawnStartedAt entirely
			// when it reads later than spawnedAt). Falling back to the same allowance here keeps both
			// paths consistent instead of silently narrowing the window that admits the root's own
			// earliest children.
			rootStartedWithinMs: spawnStartedAt <= rootKnownAt ? rootKnownAt - spawnStartedAt : undefined,
		};
		const processGroupRegistration = trackedProcessId
			? registerProcessGroup(trackedProcessId, rootKnownAt, spawnStartedAt)
			: undefined;
		let processGroupIsTracked = Boolean(trackedProcessId);
		const untrackProcessGroup = () => {
			if (!processGroupIsTracked || !trackedProcessId) return;
			processGroupIsTracked = false;
			unregisterProcessGroup(trackedProcessId, processGroupRegistration);
		};

		let didTimeout = false;
		let didSettle = false;
		let resolveClose: () => void;
		const closePromise = new Promise<void>((resolve) => {
			resolveClose = resolve;
		});
		const timeout = setTimeout(() => {
			didTimeout = true;
			void terminateProcessTree(childProcess, closePromise, treeIdentity).then(
				() => {
					// Only untrack once terminateProcessTree has confirmed the group is actually gone.
					// The direct child can emit 'close' mid-grace-period (e.g. right after SIGTERM)
					// while a same-group descendant is still alive; untracking there instead would let
					// a worker exit in that window forget the group before it's truly empty.
					untrackProcessGroup();
					if (didSettle) return;
					didSettle = true;
					reject(new CommandTimeoutError(command, args, timeoutMs));
				},
				(error) => {
					untrackProcessGroup();
					if (didSettle) return;
					didSettle = true;
					reject(new CommandTimeoutError(command, args, timeoutMs, error));
				}
			);
		}, timeoutMs);

		// If a caller passed onLine, line-buffer stdout/stderr alongside the existing
		// string accumulation so we never report a half-line.
		const stdoutSplitter = onLine ? createLineSplitter((line) => onLine('stdout', line)) : null;
		const stderrSplitter = onLine ? createLineSplitter((line) => onLine('stderr', line)) : null;

		let stdout = '';
		childProcess.stdout.on('data', (chunk) => {
			// buffer stdout for later resolve
			stdout += chunk.toString();
			stdoutSplitter?.push(chunk);
		});

		// buffer stderr
		let stderr = '';
		childProcess.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
			stderrSplitter?.push(chunk);
		});

		let didFlushOutput = false;
		const flushOutput = () => {
			if (didFlushOutput) return;
			didFlushOutput = true;
			stdoutSplitter?.flush();
			stderrSplitter?.flush();
			// Whole, not per chunk: a URL split across two chunks has no scheme in the second for redaction to find.
			if (stdout) printStd(applicationName, command, stdout, 'stdout');
		};

		childProcess.on('error', (error) => {
			clearTimeout(timeout);
			// See the 'close' handler: when didTimeout is true, the timeout path's own
			// terminateProcessTree(...).then(...) owns untracking, only once it confirms the group is
			// gone. Untracking here too could forget the group while that confirmation is still pending.
			if (!didTimeout) untrackProcessGroup();
			flushOutput();
			// Print out stderr before rejecting
			if (stderr) {
				printStd(applicationName, command, stderr, 'stderr');
			}
			if (!didTimeout && !didSettle) {
				didSettle = true;
				reject(error);
			}
		});

		childProcess.on('exit', (code, signal) => {
			treeIdentity.rootExitedAt = Date.now();
			spawnLogger.debug?.(`Direct child exited with code ${code}, signal ${signal}; awaiting stdio close`);
		});

		childProcess.on('close', async (code, signal) => {
			if (didTimeout) {
				spawnLogger.debug?.(
					`Child stdio closed with code ${code}, signal ${signal}; timeout path owns process-tree confirmation`
				);
			} else if (trackedProcessId) {
				spawnLogger.debug?.(
					`Child stdio closed with code ${code}, signal ${signal}; confirming process-tree termination`
				);
			} else {
				spawnLogger.debug?.(`Child stdio closed with code ${code}, signal ${signal}; no process tree was tracked`);
			}
			resolveClose();
			clearTimeout(timeout);
			// A successful direct-child exit does not prove the process group is empty: a custom
			// installer can spawn-and-unref a descendant that inherits the group and outlives its
			// parent (same invariant terminateProcessTree enforces on the timeout path). Confirm/
			// terminate the whole group before letting the caller treat this command as done, or a
			// survivor could keep mutating node_modules after the component lock is released. Skip
			// when a timeout is already driving its own terminateProcessTree call for this process.
			if (!didTimeout && trackedProcessId) {
				try {
					await terminateProcessTree(childProcess, closePromise, treeIdentity);
				} catch (error) {
					untrackProcessGroup();
					flushOutput();
					if (!didSettle) {
						didSettle = true;
						reject(error);
					}
					return;
				}
				spawnLogger.debug?.(`Process tree termination confirmed after command close with code ${code}`);
				untrackProcessGroup();
			}
			// When didTimeout is true, the timeout path's own terminateProcessTree(...).then(...) owns
			// untracking (only once it confirms the group is gone) — untracking here too, before that
			// confirmation lands, is exactly the premature-forget race described above.
			// Flush any trailing partial lines so the caller sees process output that didn't
			// end on a newline (some package managers do this on their final progress line).
			flushOutput();
			if (stderr) {
				printStd(applicationName, command, stderr, 'stderr');
			}
			if (didTimeout || didSettle) return;
			didSettle = true;
			resolve({
				stdout,
				stderr,
				code,
			});
		});
	});
}

const PROCESS_TERMINATION_GRACE_MS = 5000;
const PROCESS_TERMINATION_POLL_MS = 25;
const PROCESS_CLOSE_WAIT_MS = 5000;

class CommandTimeoutError extends Error {
	statusCode = 500;
	constructor(command: string, args: string[], timeoutMs: number, cause?: unknown) {
		super(redactUrlCredentials(`Command \`${command} ${args.join(' ')}\` timed out after ${timeoutMs}ms`), { cause });
		this.name = 'CommandTimeoutError';
	}
}

function processGroupIsAlive(processGroupId: number): boolean {
	return isProcessGroupAlive(processGroupId);
}

async function waitForProcessGroupExit(processGroupId: number, timeoutMs: number): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (processGroupIsAlive(processGroupId)) {
		if (performance.now() >= deadline) return false;
		await delay(PROCESS_TERMINATION_POLL_MS);
	}
	return true;
}

/**
 * Wait until the caller can positively establish that a timed-out process tree is gone. There is
 * deliberately no deadline: releasing the component lock while a descendant can still resume and
 * mutate node_modules is less safe than keeping that deployment wedged for operator intervention.
 */
export async function waitForConfirmedTermination(
	isAlive: () => boolean | Promise<boolean>,
	pollMs: number = PROCESS_TERMINATION_POLL_MS
): Promise<void> {
	while (await isAlive()) await delay(pollMs);
}

async function waitForProcessClose(childProcess: ChildProcess, closePromise: Promise<void>): Promise<void> {
	let timer: ReturnType<typeof setTimeout>;
	const closeTimeout = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), PROCESS_CLOSE_WAIT_MS);
		timer.unref?.();
	});
	const closed = await Promise.race([closePromise.then(() => true), closeTimeout]);
	clearTimeout(timer!);
	if (!closed) {
		// A detached descendant can retain inherited pipe descriptors after its process tree was
		// terminated. Stop waiting on those descriptors so a bounded command timeout remains bounded.
		childProcess.stdout?.destroy();
		childProcess.stderr?.destroy();
	}
}

export async function terminateProcessTree(
	childProcess: ChildProcess,
	closePromise: Promise<void>,
	treeIdentity: WindowsProcessTreeIdentity
): Promise<void> {
	if (!childProcess.pid) {
		await waitForProcessClose(childProcess, closePromise);
		return;
	}
	if (process.platform === 'win32') {
		await confirmWindowsProcessTreeGone(treeIdentity, {
			label: `pid ${childProcess.pid} (${childProcess.spawnargs.join(' ')})`,
		});
		await waitForProcessClose(childProcess, closePromise);
		return;
	}

	// The direct child's exit does not prove the process group is empty: a custom installer can
	// spawn-and-unref a descendant that inherits the group and outlives its parent. Probe the group
	// itself rather than trusting childProcess.exitCode/signalCode.
	const processGroupId = childProcess.pid;
	if (!processGroupIsAlive(processGroupId)) {
		await waitForProcessClose(childProcess, closePromise);
		return;
	}
	try {
		process.kill(-processGroupId, 'SIGTERM');
	} catch (error: any) {
		if (error.code !== 'ESRCH') throw error;
	}
	if (!(await waitForProcessGroupExit(processGroupId, PROCESS_TERMINATION_GRACE_MS))) {
		try {
			process.kill(-processGroupId, 'SIGKILL');
		} catch (error: any) {
			if (error.code !== 'ESRCH') throw error;
		}
		await waitForConfirmedTermination(() => processGroupIsAlive(processGroupId));
	}
	await waitForProcessClose(childProcess, closePromise);
}

function printStd(
	applicationName: string,
	command: string,
	stdString: string,
	stdStreamLabel: 'stdout' | 'stderr',
	level: 'debug' | 'warn' | 'error' = 'debug'
) {
	const stdLogger = logger.loggerWithTag(`${applicationName}:spawn:${command}:${stdStreamLabel}`, true);
	if (!stdLogger[level]) return;
	for (const line of redactUrlCredentials(stdString).split('\n')) {
		stdLogger[level](line);
	}
}
