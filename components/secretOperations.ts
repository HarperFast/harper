'use strict';

// Operations against system.hdb_secret — the envelope-encrypted secrets store (#715).
//
// Only ciphertext is ever stored: a plaintext `value` submitted to set_secret is encrypted
// immediately with the cluster public key (custody must be registered) and the plaintext is
// discarded; processLocalTransaction strips `value`/`envelope` from the operations log before
// dispatch. Rows reach peers via normal system-table replication — these operations deliberately
// do NOT call replicateOperation (op replication on top of table replication would double-apply).
//
// set_secret, delete_secret and get_secrets_public_key can be granted to a role that is not super_user by listing
// them in its `operations` allowlist (harper#4613): write-only, since nothing here returns a value. The rest are
// super_user only, enforced in-handler in addition to the requiredPermissions registration, because an `operations`
// listing otherwise admits any SU-only op (the gate-2 bypass in utility/operation_authorization.ts).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { databases } from '../resources/databases.ts';
import * as configUtils from '../config/configUtils.ts';
import * as terms from '../utility/hdbTerms.ts';
import { ClientError, handleHDBError, hdbErrors } from '../utility/errors/hdbError.ts';
import logger from '../utility/logging/harper_logger.ts';
import * as validator from './operationsValidation.ts';
import { getSecretCustody } from '../resources/secretDecryptor.ts';
import { encryptEnvelope, parseEnvelopeFields } from '../utility/secretEnvelope.ts';
import { ENV_ENCRYPTED_PREFIX } from '../utility/envFile.ts';
import { type ResolvedGitCredential } from './gitCredentialServer.ts';
import { componentNameMatches, deriveGitSecretName, deriveRegistrySecretName } from '../utility/componentNames.ts';
import { operationsAllowlistGrants, tokenScopeAdmits } from '../utility/operationPermissions.ts';
import { reservedEnvNameReader } from '../utility/reservedEnvNames.ts';

const { HTTP_STATUS_CODES } = hdbErrors;
const SECRET_TABLE = terms.SYSTEM_TABLE_NAMES.SECRET_TABLE_NAME;

function isSuperUser(req: any): boolean {
	return req?.hdb_user?.role?.permission?.super_user === true;
}

function requireSuperUser(req: any): void {
	if (!isSuperUser(req)) {
		throw new ClientError(
			`Operation '${req?.operation}' is restricted to super_user roles`,
			HTTP_STATUS_CODES.FORBIDDEN
		);
	}
}

/**
 * What verifyPerms admits for `operation`: a super_user or a role whose `operations` allowlist names it, either one
 * narrowed by its own allowlist and its token's scope. Checked here too because a deploy reaches setSecret without
 * verifyPerms, under the deploying role: a role or token that may deploy but not write secrets must not store one.
 */
function requireSecretWriter(req: any, operation: string): void {
	const user = req?.hdb_user;
	if (!tokenScopeAdmits(user, operation)) {
		throw new ClientError(
			`Operation '${operation}' is not in this token's operation scope`,
			HTTP_STATUS_CODES.FORBIDDEN
		);
	}
	const listed = user?.role?.permission?.operations != null;
	if (listed ? operationsAllowlistGrants(user, operation) : isSuperUser(req)) return;
	throw new ClientError(
		`Operation '${operation}' is restricted to super_user roles and roles whose operations list names it`,
		HTTP_STATUS_CODES.FORBIDDEN
	);
}

/** A global secret under a name Harper or a program it runs reads stays the super_user's to set, change or remove. */
function refuseReservedGlobal(req: any, name: string, global: boolean): void {
	const reader = global && !isSuperUser(req) ? reservedEnvNameReader(name) : undefined;
	if (!reader) return;
	throw new ClientError(
		`A role that is not super_user cannot set, change or remove processEnv secret '${name}': ${reader} reads ` +
			`that environment variable. Give a global secret a name your application owns, or use processEnv:false ` +
			`with grants.`,
		HTTP_STATUS_CODES.FORBIDDEN
	);
}

function validate(validation: any): void {
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST);
	}
}

function secretTable() {
	const table = (databases as any).system?.[SECRET_TABLE];
	if (!table) {
		throw new ClientError(
			`The secrets store is not initialized on this node (system.${SECRET_TABLE} missing). ` +
				`Run upgrade or restart the server to provision the table.`
		);
	}
	return table;
}

// Grants are a set: duplicates would let one revoke leave a residual grant behind, so every write
// path normalizes through this (including rows that arrived dirty via replication).
function dedupeGrants(grants: any): string[] {
	return Array.isArray(grants) ? [...new Set(grants)] : [];
}

// Rebuild a plain record from a stored row's known attributes (never spread rows — RecordObject
// prototype fields don't survive a spread reliably; see DESIGN.md).
function toRecord(row: any) {
	return {
		name: row.name,
		envelope: row.envelope,
		kid: row.kid ?? null,
		grants: dedupeGrants(row.grants),
		processEnv: !!row.processEnv,
		metadata: row.metadata ?? {},
		unverified: !!row.unverified,
		updated_by: row.updated_by ?? null,
	};
}

// True when a directory with the component's name exists under the components root. Advisory
// only (audit breadcrumb) — must never block or throw.
function componentIsKnown(component: string): boolean {
	try {
		return existsSync(join(configUtils.getConfigPath(terms.CONFIG_PARAMS.COMPONENTSROOT), component));
	} catch {
		return false;
	}
}

// Serialize read-modify-write mutations per secret name. The operations API dispatches these
// handlers on the MAIN thread only, so an in-process promise chain is sufficient to make the
// get→mutate→put of set_secret/grant_secret/revoke_secret/delete_secret atomic against local
// concurrency (without it, overlapping grant/revoke calls can silently drop each other's
// mutation). Cross-node concurrency remains last-write-wins on the whole row — the known
// system-table replication semantic.
const nameLocks = new Map<string, Promise<void>>();
async function withSecretLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
	const prior = nameLocks.get(name) ?? Promise.resolve();
	const run = prior.then(fn);
	// The stored tail never rejects, so a failed mutation doesn't poison the chain.
	const tail = run.then(
		() => undefined,
		() => undefined
	);
	nameLocks.set(name, tail);
	try {
		return await run;
	} finally {
		if (nameLocks.get(name) === tail) nameLocks.delete(name);
	}
}

// Structured audit event for every mutation — operation, secret name, and user, never values.
function notifyMutation(operation: string, name: string, req: any, detail?: string) {
	logger.notify(
		`secret mutation: op=${operation} name=${name} user=${req?.hdb_user?.username ?? 'unknown'}${detail ? ` ${detail}` : ''}`
	);
}

/**
 * Upsert a secret. Exactly one of `value` (plaintext, encrypted immediately — requires custody)
 * or `envelope` (`enc:v1:...` ciphertext, encrypted client-side against get_secrets_public_key).
 * `kid` is derived from the envelope server-side; a client-supplied kid field is never trusted.
 * Never returns or logs plaintext.
 *
 * The delivery tier is explicit and mutually exclusive (a process-env secret is already global, so
 * scoping it is meaningless):
 *   - `processEnv: true` — materialized into the real `process.env` at component load, inherited by
 *     child processes (`.env` semantics). No isolation promise.
 *   - `grants: [...]` — scoped: never in `process.env`, exposed only to the listed components via the
 *     `secrets` accessor.
 * Both default to the stored row so a value rotation preserves the tier without re-specifying it.
 */
export async function setSecret(req: any) {
	requireSecretWriter(req, terms.OPERATIONS_ENUM.SET_SECRET);
	validate(validator.setSecretValidator(req));

	const table = secretTable();
	const { name } = req;
	const custody = getSecretCustody();
	let envelope: string;
	let kid: string | null;
	let unverified = false;

	if (req.value !== undefined) {
		if (!custody) {
			throw new ClientError('secrets custody is not initialized on this node');
		}
		const { publicKey, fingerprint } = custody.getPublicKey();
		envelope = ENV_ENCRYPTED_PREFIX + encryptEnvelope(req.value, publicKey, fingerprint);
		kid = fingerprint;
		delete req.value; // plaintext is now sealed; drop the reference
	} else {
		// Deliberately NEVER decrypted server-side: a decrypt-verify would put the plaintext in
		// this thread's heap, defeating client-side encryption. Ingest checks are structural
		// (marker, base64url JSON, k/iv/ct/tag base64 fields) plus a kid-vs-custody fingerprint
		// match; a tampered-but-well-formed envelope is only caught at consumption time.
		envelope = req.envelope;
		if (!envelope.startsWith(ENV_ENCRYPTED_PREFIX)) {
			throw new ClientError(`'envelope' must start with '${ENV_ENCRYPTED_PREFIX}'`);
		}
		let fields;
		try {
			fields = parseEnvelopeFields(envelope.slice(ENV_ENCRYPTED_PREFIX.length));
		} catch (error) {
			throw new ClientError(`Invalid secret envelope: ${(error as Error).message}`);
		}
		kid = fields.kid ?? null;
		if (custody) {
			const { fingerprint } = custody.getPublicKey();
			if (kid !== null && kid !== fingerprint) {
				throw new ClientError(
					`Secret envelope kid '${kid}' does not match this cluster's secrets key ` +
						`(expected '${fingerprint}'; fetch it via get_secrets_public_key)`
				);
			}
			if (kid === null) {
				// No sealed kid to check against custody — accept, but surface it in list_secrets.
				unverified = true;
				logger.warn(`set_secret '${name}': envelope carries no kid; accepted without key-identity verification`);
			}
		} else {
			// No custody on this node: accept, but mark the row so a bad envelope is visible in
			// list_secrets instead of silently failing later.
			unverified = true;
			logger.warn(
				`set_secret '${name}': envelope accepted without verification (no secrets custody registered on this node)`
			);
		}
	}

	return withSecretLock(name, async () => {
		const existing = await table.get(name);
		const processEnv = req.processEnv ?? existing?.processEnv ?? false;
		const grants = dedupeGrants(req.grants ?? existing?.grants);
		if (processEnv && grants.length > 0) {
			throw new ClientError(
				`Secret '${name}' cannot be both processEnv and grant-scoped — a processEnv secret is global. ` +
					`Set processEnv:false to scope it with grants, or omit grants.`
			);
		}
		// The stored tier counts as well as the new one: rotating or demoting a global secret changes process.env.
		refuseReservedGlobal(req, name, processEnv || existing?.processEnv === true);
		await table.put({
			name,
			envelope,
			kid,
			grants: processEnv ? [] : grants,
			processEnv,
			metadata: req.metadata ?? existing?.metadata ?? {},
			unverified,
			updated_by: req.hdb_user?.username ?? null,
		});
		notifyMutation(terms.OPERATIONS_ENUM.SET_SECRET, name, req, unverified ? 'unverified=true' : undefined);
		return { name, kid, created: existing == null };
	});
}

async function mutateGrants(req: any, grant: boolean) {
	requireSuperUser(req);
	validate(validator.grantSecretValidator(req));

	const table = secretTable();
	return withSecretLock(req.name, async () => {
		const row = await table.get(req.name);
		if (!row) {
			throw new ClientError(`No secret found with name '${req.name}'`, HTTP_STATUS_CODES.NOT_FOUND);
		}
		const record = toRecord(row); // record.grants comes back deduped
		// A processEnv secret is global; granting/revoking a component scope is contradictory. Revoke
		// is a no-op on an already-empty grants list, so only the grant path needs to reject loudly.
		if (grant && record.processEnv) {
			throw new ClientError(
				`Secret '${req.name}' is a processEnv (global) secret and cannot be scoped to a component. ` +
					`Re-run set_secret with processEnv:false to convert it to a scoped secret first.`
			);
		}
		const present = record.grants.includes(req.component);
		const storedLength = Array.isArray(row.grants) ? row.grants.length : 0;
		// No-op short-circuit: nothing to write, nothing to audit, no updated_by/__updatedtime__
		// bump. A stored row with duplicate grants (dirty state) is NOT a no-op — falling through
		// persists the normalized set.
		if ((grant ? present : !present) && record.grants.length === storedLength) {
			return { name: req.name, grants: record.grants, changed: false };
		}
		if (grant && !present) record.grants.push(req.component);
		// Remove every occurrence — with the dedupe this is belt-and-braces against dirty rows.
		if (!grant) record.grants = record.grants.filter((component) => component !== req.component);
		record.updated_by = req.hdb_user?.username ?? null;
		await table.put(record);
		// Granting to a not-yet-deployed component is legal (grants may precede the deploy), but an
		// unknown name is worth a breadcrumb in the audit event — it is usually a typo.
		let detail = `component=${req.component}`;
		if (grant && !componentIsKnown(req.component)) detail += ' component_known=false';
		notifyMutation(
			grant ? terms.OPERATIONS_ENUM.GRANT_SECRET : terms.OPERATIONS_ENUM.REVOKE_SECRET,
			req.name,
			req,
			detail
		);
		return { name: req.name, grants: record.grants, changed: true };
	});
}

/** Add a component to a secret's grants list (idempotent). */
export function grantSecret(req: any) {
	return mutateGrants(req, true);
}

/** Remove a component from a secret's grants list (idempotent). */
export function revokeSecret(req: any) {
	return mutateGrants(req, false);
}

/**
 * List secret metadata: never envelopes, never values. Includes the node's current custody
 * fingerprint (null when custody is absent) and a per-row kid_matches_custody flag so stale rows
 * on a cloned/rekeyed node are immediately visible.
 */
export async function listSecrets(req: any) {
	requireSuperUser(req);

	const table = secretTable();
	const custody = getSecretCustody();
	const custodyFingerprint = custody ? custody.getPublicKey().fingerprint : null;
	const secrets: any[] = [];
	for await (const row of table.search([])) {
		secrets.push({
			name: row.name,
			kid: row.kid ?? null,
			grants: Array.isArray(row.grants) ? [...row.grants] : [],
			processEnv: !!row.processEnv,
			metadata: row.metadata ?? {},
			unverified: !!row.unverified,
			updated_by: row.updated_by ?? null,
			__createdtime__: row.__createdtime__,
			__updatedtime__: row.__updatedtime__,
			kid_matches_custody: custodyFingerprint !== null && row.kid === custodyFingerprint,
		});
	}
	secrets.sort((a, b) => String(a.name).localeCompare(String(b.name)));
	return { secrets, custody_fingerprint: custodyFingerprint };
}

/** Delete a secret row. Not cryptographic erasure — audit/txn logs and backups retain envelopes. */
export async function deleteSecret(req: any) {
	requireSecretWriter(req, terms.OPERATIONS_ENUM.DELETE_SECRET);
	validate(validator.deleteSecretValidator(req));

	const table = secretTable();
	return withSecretLock(req.name, async () => {
		const row = await table.get(req.name);
		if (!row) {
			throw new ClientError(`No secret found with name '${req.name}'`, HTTP_STATUS_CODES.NOT_FOUND);
		}
		refuseReservedGlobal(req, req.name, row.processEnv === true);
		await table.delete(req.name);
		notifyMutation(terms.OPERATIONS_ENUM.DELETE_SECRET, req.name, req);
		return { message: `Successfully deleted secret '${req.name}'` };
	});
}

/**
 * The cluster secrets public key, for client-side envelope encryption. Grantable with set_secret, so a delegated
 * writer can seal a value before sending it rather than send it in plaintext.
 */
export function getSecretsPublicKey(req: any) {
	requireSecretWriter(req, terms.OPERATIONS_ENUM.GET_SECRETS_PUBLIC_KEY);
	const custody = getSecretCustody();
	if (!custody) {
		throw new ClientError('secrets custody is not initialized on this node');
	}
	const { publicKey, fingerprint } = custody.getPublicKey();
	return { public_key: publicKey, fingerprint };
}

// deploy_component `credentials` is a kind-heterogeneous array: an entry's kind is implied by its
// identifying key (`registry` = npm registry auth, `host` = git host auth for a git-reference
// package, #1792), and every kind carries its credential as either a literal `token` or a `secret`
// reference. Ingest/resolve below are kind-agnostic about that token/secret half and only branch on
// the identifying key where a kind-specific detail is needed (the derived secret name).

/** A resolved registry credential as consumed by the transient .npmrc writer. */
export interface ResolvedRegistryCredential {
	registry: string;
	token: string;
	scope?: string;
}

/** A registry credential after ingestion: a reference into hdb_secret, never a token. */
export interface RegistryCredentialReference {
	registry: string;
	secret: string;
	scope?: string;
}

/** A git-host credential after ingestion: a reference into hdb_secret, never a token. */
export interface GitCredentialReference {
	host: string;
	secret: string;
	username?: string;
}

export type CredentialReference = RegistryCredentialReference | GitCredentialReference;
export type ResolvedCredential = ResolvedRegistryCredential | ResolvedGitCredential;

/** True when a credential entry (in any form) is npm registry auth rather than git host auth. */
export function isRegistryCredential(entry: any): boolean {
	return entry?.registry !== undefined;
}

// Re-exported from their shared home (utility/componentNames.ts): `harper deploy setup=true` seals a
// credential client-side and has to land on the same hdb_secret row this module's literal-token path
// would, so the derivations can't live behind this module's server-side dependencies.
export { deriveGitSecretName, deriveRegistrySecretName };

/**
 * An entry's kind, from its identifying key. Every path that rebuilds an entry goes through this, so
 * an entry of an unrecognized kind fails loudly rather than being rebuilt into a half-empty one: an
 * operation-body entry is schema-validated, but a `credentials` entry read back from
 * applicationConfig or an hdb_deployment row is not.
 */
function credentialKind(entry: any): 'registry' | 'git' {
	if (isRegistryCredential(entry)) return 'registry';
	if (entry?.host !== undefined) return 'git';
	throw new ClientError(
		`Unsupported credential entry: expected a 'registry' (npm registry auth) or 'host' (git host auth) entry`
	);
}

/** The hdb_secret name a literal-token entry seals into, by kind. */
function deriveSecretName(entry: any, component: string): string {
	return credentialKind(entry) === 'registry'
		? deriveRegistrySecretName(component, entry.registry)
		: deriveGitSecretName(component, entry.host);
}

/** Rebuild an entry in reference form, preserving only the fields its kind defines. */
function toReference(entry: any, secret: string): CredentialReference {
	if (credentialKind(entry) === 'registry') {
		return entry.scope === undefined
			? { registry: entry.registry, secret }
			: { registry: entry.registry, secret, scope: entry.scope };
	}
	return entry.username === undefined
		? { host: entry.host, secret }
		: { host: entry.host, secret, username: entry.username };
}

/** Rebuild an entry in resolved (literal token) form, preserving only the fields its kind defines. */
function toResolved(entry: any, token: string): ResolvedCredential {
	return credentialKind(entry) === 'registry'
		? { registry: entry.registry, token, scope: entry.scope }
		: { host: entry.host, token, username: entry.username };
}

/**
 * Ingest deploy_component `credentials` into the secrets store so a provided token lives as
 * ciphertext in the replicated, audited `hdb_secret` store (reference, not embed) rather than
 * travelling in the operation body. Returns the entries in reference form (`{ …, secret }`).
 *
 * - A literal `{ registry, token }` entry is encrypted (via `set_secret`, custody required) under a
 *   derived name granted to `component`, and returned as a reference. Overwrites an existing
 *   derived row so token rotation is idempotent.
 * - An already-reference `{ registry, secret }` entry passes through unchanged (peers re-running a
 *   replicated deploy already carry references — they never re-ingest).
 * - With no custody on this node (OSS core, or key not held here), literal tokens CANNOT be sealed;
 *   they pass through untouched so the caller can fall back to the transient, this-node-only path.
 *   The reference-form result therefore contains only entries the caller may persist and replicate.
 *
 * Runs on the deploying main thread where custody is registered.
 */
export async function ingestCredentials(req: any, credentials: any[] | undefined, component: string): Promise<any[]> {
	if (!Array.isArray(credentials) || credentials.length === 0) return credentials ?? [];
	const custody = getSecretCustody();
	const out: any[] = [];
	for (const entry of credentials) {
		// Already a reference (or nothing to seal without custody): leave as-is.
		if (entry.secret !== undefined || !custody) {
			out.push(entry);
			continue;
		}
		// The derived secret name is the one kind-specific detail on this path; each kind derives its
		// name from its own identifying key.
		const name = deriveSecretName(entry, component);
		// Reuse set_secret's seal-and-store path (encrypt with custody, grant to the component, audit
		// the mutation), and its authorization: a deploying role that may not call set_secret cannot store a
		// secret this way either. A deploy under a component grant is refused a literal token before it gets here.
		await setSecret({
			operation: terms.OPERATIONS_ENUM.SET_SECRET,
			hdb_user: req?.hdb_user,
			name,
			value: entry.token,
			grants: [component],
			processEnv: false,
		});
		out.push(toReference(entry, name));
	}
	return out;
}

/** Wait (bounded) for a secret row to appear — covers the replicated-deploy race where a peer runs
 * the deploy before the origin's hdb_secret row has replicated in. */
async function waitForSecretRow(table: any, name: string, waitMs: number): Promise<any> {
	const deadline = Date.now() + waitMs;
	let row = await table.get(name);
	while (!row && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(1, waitMs))));
		row = await table.get(name);
	}
	return row;
}

/**
 * Resolve deploy_component `credentials` entries that reference a stored secret
 * (`{ registry, secret }`) into concrete token entries (`{ registry, token }`) by decrypting the
 * named hdb_secret row on this thread. Entries that already carry a literal `token` pass through
 * unchanged, so this is a no-op for the token-only fallback form.
 *
 * This is intentionally NOT a `get_secret` operation — the store never returns plaintext across the
 * API boundary. The resolved token is handed back to the install path in-memory, fed to the
 * transient .npmrc, and never written back to the request body, replicated, or logged.
 *
 * Authority mirrors the accessor model (#1550): the referenced secret must be usable by the
 * component being deployed — either a `processEnv` (global) secret or a scoped secret granted to
 * `component`. Without that, the deploy path would let a super_user pull an arbitrary scoped secret
 * into an .npmrc, sidestepping the grant that is the store's authority. A missing row, missing
 * grant, absent custody, or decrypt failure throws a ClientError naming the precise reason.
 *
 * `options.waitMs` gives a bounded grace period for a referenced row to replicate in (used on the
 * peer side of a replicated deploy, where the deploy op can arrive just ahead of the hdb_secret
 * row); it defaults to 0 (the origin wrote the row before it resolves, so no wait is needed).
 *
 * Runs on the main thread, where the operations API dispatches deploys and the Pro secrets
 * component registers custody — the same place set_secret decrypts. On a node without custody
 * (OSS core, or a custody key not held here) a referenced secret cannot be resolved and the deploy
 * fails loudly rather than silently installing without auth.
 */
export async function resolveCredentials(
	credentials: any[] | undefined,
	component: string,
	options: { waitMs?: number } = {}
): Promise<ResolvedCredential[] | undefined> {
	if (!Array.isArray(credentials) || credentials.length === 0) return credentials;
	// Reject an unrecognized kind before anything consumes the array, including on the token-only fast
	// path below: a caller that silently drops an entry it does not understand would install without
	// the credential the operator asked for.
	for (const entry of credentials) if (entry) credentialKind(entry);
	// Token-only requests must not require custody or a provisioned store — keep the fast path pure.
	if (!credentials.some((entry) => entry && entry.secret !== undefined)) return credentials;

	const waitMs = options.waitMs ?? 0;
	const table = secretTable();
	const resolved: ResolvedCredential[] = [];
	for (const entry of credentials) {
		if (!entry) continue; // parity with the fast-path guard above; validated entries are never null
		if (entry.secret === undefined) {
			resolved.push(toResolved(entry, entry.token));
			continue;
		}
		const name: string = entry.secret;
		const row = waitMs > 0 ? await waitForSecretRow(table, name, waitMs) : await table.get(name);
		if (!row) {
			throw new ClientError(
				`credential entry references secret '${name}', which does not exist`,
				HTTP_STATUS_CODES.NOT_FOUND
			);
		}
		const grants = Array.isArray(row.grants) ? row.grants : [];
		// Only a deploy credential honors a pattern grant: a component's runtime view of its secrets stays exact.
		if (
			!row.processEnv &&
			!grants.includes(component) &&
			!grants.some((grant) => grant.endsWith('*') && componentNameMatches(grant, component))
		) {
			throw new ClientError(
				`credential secret '${name}' is not granted to component '${component}' ` +
					`(grant it with grant_secret, or set it processEnv:true)`,
				HTTP_STATUS_CODES.FORBIDDEN
			);
		}
		const custody = getSecretCustody();
		if (!custody) {
			// Server-state condition, not a client-fixable request: the same body would resolve once
			// custody comes up, so report it retryable (503) rather than the ClientError default 400.
			throw new ClientError(
				`secrets custody is not initialized on this node; cannot resolve credential secret '${name}'`,
				HTTP_STATUS_CODES.SERVICE_UNAVAILABLE
			);
		}
		let token: string;
		try {
			token = custody.decrypt(row.envelope);
		} catch (error) {
			throw new ClientError(
				`Failed to decrypt credential secret '${name}': ${(error as Error).message}`,
				HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR
			);
		}
		resolved.push(toResolved(entry, token));
	}
	return resolved;
}
