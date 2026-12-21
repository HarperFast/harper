/**
 * Shape and validation of a trusted JWT identity provider: an issuer whose signed tokens authenticate end
 * users as recordless principals. Providers live only in the replicated system.hdb_identity_provider table, as OIDC
 * trust policies do; `add_identity_provider` and every read of a row go through `normalizeProvider`.
 */

import { createHash } from 'node:crypto';
import type { Algorithm } from 'jsonwebtoken';
import { ClientError } from '../../../utility/errors/hdbError.ts';
import { normalizeIssuer } from '../oidc/jwks.ts';

/** Asymmetric only: `none` and HS* are never accepted, so a public key can never serve as an HMAC secret. */
const SUPPORTED_ALGORITHMS: readonly Algorithm[] = Object.freeze([
	'RS256',
	'RS384',
	'RS512',
	'PS256',
	'PS384',
	'PS512',
	'ES256',
	'ES384',
	'ES512',
]);

/** The name prefixes each principal's username, so it is restricted to characters that cannot forge the separator. */
const PROVIDER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** A key an object lists before its other keys, whatever order it was written in. */
const INTEGER_KEY = /^(0|[1-9][0-9]*)$/;
/** The local name a claim is copied to on `context.user.claims`, and how a `$user.claims.<name>` reference names it. */
const CLAIM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DEFAULT_CLOCK_TOLERANCE_SECONDS = 60;
const MAX_CLOCK_TOLERANCE_SECONDS = 300;
const MAX_AUDIENCES = 16;
const MAX_CLAIMS = 64;
const MAX_ROLE_MAPPINGS = 256;
const MAX_STRING = 512;

export interface IdentityProvider {
	name: string;
	/** Normalized: no trailing slash. Both spellings are accepted from a token's `iss`. */
	issuer: string;
	audience: string[];
	algorithms: Algorithm[];
	jwksUri?: string;
	/** The claim whose value becomes `context.user.id`. */
	idClaim: string;
	/** Local name -> token claim name, copied to `context.user.claims`. */
	claims: Record<string, string>;
	roleClaim?: string;
	/** Provider value -> Harper role id, in priority order: the first value the token carries wins. */
	roleMap: [string, string][];
	defaultRole?: string;
	clockTolerance: number;
	enabled: boolean;
	/** Identifies this definition; a principal verified under another revision of it is no longer honored. */
	revision: string;
}

function fail(name: string, message: string): never {
	throw new ClientError(`Identity provider '${name}': ${message}`);
}

function plainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(name: string, field: string, value: unknown): string {
	if (typeof value !== 'string' || value === '') fail(name, `'${field}' must be a non-empty string`);
	if (value.length > MAX_STRING) fail(name, `'${field}' must be at most ${MAX_STRING} characters`);
	return value;
}

/**
 * Validates one provider definition and returns its normalized form. Throws `ClientError` naming the provider and
 * the field, so a mistake in `add_identity_provider` is reported to its author rather than as a 401 at request time.
 */
export function normalizeProvider(name: unknown, definition: unknown): IdentityProvider {
	if (typeof name !== 'string' || !PROVIDER_NAME_PATTERN.test(name)) {
		throw new ClientError(`Identity provider name '${String(name)}' must be 1-64 letters, numbers, '_' or '-'`);
	}
	if (!plainObject(definition)) fail(name, 'definition must be an object');
	const issuer = (() => {
		try {
			return normalizeIssuer(definition.issuer);
		} catch (error) {
			fail(name, (error as Error).message);
		}
	})();

	const rawAudience = definition.audience;
	const audience = (Array.isArray(rawAudience) ? rawAudience : [rawAudience]).map((value) =>
		boundedString(name, 'audience', value)
	);
	if (audience.length === 0) fail(name, "'audience' is required");
	if (audience.length > MAX_AUDIENCES) fail(name, `'audience' may list at most ${MAX_AUDIENCES} values`);

	const rawAlgorithms = definition.algorithms;
	if (!Array.isArray(rawAlgorithms) || rawAlgorithms.length === 0) {
		fail(name, `'algorithms' is required: a list drawn from ${SUPPORTED_ALGORITHMS.join(', ')}`);
	}
	for (const algorithm of rawAlgorithms) {
		if (!SUPPORTED_ALGORITHMS.includes(algorithm)) {
			fail(name, `algorithm '${String(algorithm)}' is not supported; use ${SUPPORTED_ALGORITHMS.join(', ')}`);
		}
	}
	const algorithms = [...new Set(rawAlgorithms as Algorithm[])];

	let jwksUri: string | undefined;
	if (definition.jwksUri != null) {
		jwksUri = boundedString(name, 'jwksUri', definition.jwksUri);
		let url: URL;
		try {
			url = new URL(jwksUri);
		} catch {
			fail(name, `'jwksUri' is not a valid URL`);
		}
		if (url.protocol !== 'https:') fail(name, `'jwksUri' must be an https URL`);
	}

	const principal = definition.principal ?? {};
	if (!plainObject(principal)) fail(name, "'principal' must be an object");
	const idClaim = principal.id == null ? 'sub' : boundedString(name, 'principal.id', principal.id);
	const claims: Record<string, string> = {};
	if (principal.claims != null) {
		if (!plainObject(principal.claims)) fail(name, "'principal.claims' must map local names to claim names");
		const entries = Object.entries(principal.claims);
		if (entries.length > MAX_CLAIMS) fail(name, `'principal.claims' may list at most ${MAX_CLAIMS} claims`);
		for (const [localName, claimName] of entries) {
			if (!CLAIM_NAME_PATTERN.test(localName)) {
				fail(name, `claim name '${localName}' must be an identifier (letters, numbers and '_')`);
			}
			claims[localName] = boundedString(name, `principal.claims.${localName}`, claimName);
		}
	}

	const roles = definition.roles ?? {};
	if (!plainObject(roles)) fail(name, "'roles' must be an object");
	const roleClaim = roles.claim == null ? undefined : boundedString(name, 'roles.claim', roles.claim);
	const roleMap: [string, string][] = [];
	if (roles.map != null) {
		let entries: [string, unknown][];
		if (Array.isArray(roles.map)) {
			entries = roles.map.map((pair) => {
				if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
					fail(name, "each 'roles.map' entry in a list must be a [provider value, role name] pair");
				}
				return pair as [string, unknown];
			});
		} else if (plainObject(roles.map)) {
			entries = Object.entries(roles.map);
			// an object lists integer-like keys first whatever order they were written in, and the order picks the role
			const integerKey = entries.find(([providerValue]) => INTEGER_KEY.test(providerValue));
			if (integerKey) {
				fail(name, `'roles.map' key '${integerKey[0]}' would lose its place; list the mappings as [value, role] pairs`);
			}
		} else fail(name, "'roles.map' must map provider values to Harper role names");
		if (entries.length > MAX_ROLE_MAPPINGS) fail(name, `'roles.map' may list at most ${MAX_ROLE_MAPPINGS} entries`);
		if (entries.length > 0 && !roleClaim) fail(name, "'roles.map' needs 'roles.claim' to name the claim it reads");
		const seen = new Set<string>();
		for (const [providerValue, role] of entries) {
			// stored as an object where it can be, which keeps only the last role of a value
			if (seen.has(providerValue)) fail(name, `'roles.map' lists the value '${providerValue}' more than once`);
			seen.add(providerValue);
			roleMap.push([providerValue, boundedString(name, `roles.map.${providerValue}`, role)]);
		}
	}
	const defaultRole = roles.default == null ? undefined : boundedString(name, 'roles.default', roles.default);
	if (!defaultRole && roleMap.length === 0) {
		fail(name, "needs 'roles.default' or 'roles.map', so every principal it admits has a Harper role");
	}

	let clockTolerance = DEFAULT_CLOCK_TOLERANCE_SECONDS;
	if (definition.clockTolerance != null) {
		const value = definition.clockTolerance;
		if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_CLOCK_TOLERANCE_SECONDS) {
			fail(name, `'clockTolerance' must be an integer number of seconds from 0 to ${MAX_CLOCK_TOLERANCE_SECONDS}`);
		}
		clockTolerance = value;
	}
	if (definition.enabled !== undefined && typeof definition.enabled !== 'boolean') {
		// a string 'false' would read as enabled: a revocation switch fails closed instead
		fail(name, "'enabled' must be a boolean");
	}

	const provider = {
		name,
		issuer,
		audience,
		algorithms,
		jwksUri,
		idClaim,
		claims,
		roleClaim,
		roleMap,
		defaultRole,
		clockTolerance,
		enabled: definition.enabled !== false,
	};
	// the stored trust epoch changes whenever trust is restored, so re-enabling or re-adding an unchanged definition
	// does not revive the sessions and wills its earlier revision admitted
	const trustEpoch = typeof definition.trustEpoch === 'string' ? definition.trustEpoch : null;
	const hashed = JSON.stringify({ ...provider, trustEpoch });
	return { ...provider, revision: createHash('sha256').update(hashed).digest('base64url') };
}

/** `roles.map` as stored and listed: an object unless a key is integer-like, which only the pair list keeps in place. */
export function roleMapRecord(roleMap: readonly [string, string][]): Record<string, string> | [string, string][] {
	return roleMap.some(([providerValue]) => INTEGER_KEY.test(providerValue))
		? roleMap.map(([providerValue, role]): [string, string] => [providerValue, role])
		: Object.fromEntries(roleMap);
}

export function providerRoles(provider: IdentityProvider): string[] {
	const roles = new Set(provider.roleMap.map(([, role]) => role));
	if (provider.defaultRole) roles.add(provider.defaultRole);
	return [...roles];
}
