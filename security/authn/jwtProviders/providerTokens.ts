/**
 * Verifies a token from a trusted identity provider and builds its recordless principal.
 *
 * The provider is picked by the token's unverified `iss` and `aud`, then `jwt.verify` checks both again against the
 * provider's own values. Keys come from the cache without waiting (`peekSigningKey`); only a key the cache lacks
 * waits on a fetch, which `getSigningKey` rate limits. The auth layer caches the principal by Authorization header
 * until the token's `exp`, so a token is verified once per header, not once per request.
 */

import jwt, { type JwtPayload } from 'jsonwebtoken';
import { getSigningKey, normalizeIssuer, peekSigningKey } from '../oidc/jwks.ts';
import { getIdentityProvider, hasIdentityProviders, providersForIssuer } from './providerRegistry.ts';
import type { IdentityProvider } from './providerConfig.ts';
import { isCurrentUser, onUserChange, providerPrincipal, type User } from '../../user.ts';
import { credentialRejectionError } from '../../credentialRejection.ts';
import { hdbErrors } from '../../../utility/errors/hdbError.ts';
import { loggerWithTag } from '../../../utility/logging/logger.ts';

const { AUTHENTICATION_ERROR_MSGS, HTTP_STATUS_CODES } = hdbErrors;
const logger = loggerWithTag('identity-provider');
const MAX_ID_LENGTH = 256;
/** Bounds what one claim copies onto every request's principal. */
const MAX_CLAIM_JSON_LENGTH = 8192;

/** Marks a principal built from a provider token, for the paths that must refuse or persist it differently. */
const PROVIDER_PRINCIPAL_FLAG = '_identityProvider';

export interface ProviderPrincipal extends User {
	id: string;
	provider: string;
	claims: Readonly<Record<string, unknown>>;
	authExpiresAt: number;
	providerRevision: string;
	_identityProvider: true;
}

export function isProviderPrincipal(user: unknown): user is ProviderPrincipal {
	return (user as any)?._identityProvider === true && typeof (user as any).provider === 'string';
}

function reject(
	provider: string | undefined,
	detail: string,
	message = AUTHENTICATION_ERROR_MSGS.GENERIC_AUTH_FAIL
): never {
	logger.warn?.(`Rejecting identity token${provider ? ` for provider '${provider}'` : ''}: ${detail}`);
	throw credentialRejectionError(message, HTTP_STATUS_CODES.UNAUTHORIZED);
}

function audiences(payload: any): string[] {
	const aud = payload?.aud;
	if (typeof aud === 'string') return [aud];
	return Array.isArray(aud) ? aud.filter((value) => typeof value === 'string') : [];
}

/** A provider-issued principal's username: namespaced so it can never be mistaken for an hdb_user's. */
function providerUsername(provider: string, id: string): string {
	return `${provider}:${id}`;
}

function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
	for (const key of Object.keys(value)) deepFreeze((value as any)[key]);
	return Object.freeze(value);
}

/** A claim value copied as JSON data: a value that does not survive JSON, or is too large, is dropped. */
function copyClaim(value: unknown): unknown {
	if (value === undefined) return undefined;
	const json = JSON.stringify(value);
	if (json === undefined || json.length > MAX_CLAIM_JSON_LENGTH) return undefined;
	return JSON.parse(json);
}

/** The Harper role a token maps to: the first `roles.map` entry whose provider value the token carries, else the default. */
export function mappedRole(provider: IdentityProvider, payload: Record<string, unknown>): string | undefined {
	if (provider.roleClaim && provider.roleMap.length > 0) {
		const claimed = payload[provider.roleClaim];
		const values = new Set<string>(
			typeof claimed === 'string'
				? [claimed]
				: Array.isArray(claimed)
					? claimed.filter((v) => typeof v === 'string')
					: []
		);
		for (const [providerValue, role] of provider.roleMap) {
			if (values.has(providerValue)) return role;
		}
	}
	return provider.defaultRole;
}

/**
 * Builds the principal for a verified payload, or rebuilds a stored one (a session or MQTT will) from the
 * fields it persisted, with the role re-read.
 */
function buildProviderPrincipal(
	provider: IdentityProvider,
	id: string,
	roleId: string,
	claims: Record<string, unknown>,
	authExpiresAt: number
): ProviderPrincipal | undefined {
	const user = providerPrincipal(providerUsername(provider.name, id), roleId, {
		id,
		provider: provider.name,
		claims: deepFreeze(claims),
		authExpiresAt,
		providerRevision: provider.revision,
		[PROVIDER_PRINCIPAL_FLAG]: true,
	});
	if (typeof user === 'string') {
		logger.error?.(
			user === 'missing-role'
				? `Identity provider '${provider.name}' maps a token to role '${roleId}', which does not exist`
				: `Identity provider '${provider.name}' maps a token to role '${roleId}', which grants super_user or cluster_user; refusing it`
		);
		return undefined;
	}
	return user as ProviderPrincipal;
}

/**
 * The unverified payload of `token` when it is a JWT whose issuer is an enabled provider, else `undefined`. For a
 * credential that may or may not be a provider token (an MQTT CONNECT password): it routes, and never authenticates.
 */
export function decodeProviderToken(token: unknown): JwtPayload | undefined {
	if (typeof token !== 'string' || !hasIdentityProviders()) return undefined;
	const payload = jwt.decode(token, { json: true });
	if (!payload || typeof payload.iss !== 'string') return undefined;
	try {
		return providersForIssuer(normalizeIssuer(payload.iss)) ? payload : undefined;
	} catch {
		return undefined;
	}
}

/** What an MQTT will stores for a provider principal: enough to rebuild it at replay, with no permissions of its own. */
export function storedProviderPrincipal(user: ProviderPrincipal) {
	return {
		username: user.username,
		_identityProvider: true as const,
		provider: user.provider,
		id: user.id,
		roleId: user.role?.id,
		claims: { ...user.claims },
		authExpiresAt: user.authExpiresAt,
		providerRevision: user.providerRevision,
	};
}

export function isCurrentProviderPrincipal(user: ProviderPrincipal): boolean {
	const provider = getIdentityProvider(user.provider);
	return provider?.enabled === true && provider.revision === user.providerRevision;
}

/**
 * `user` as its provider and role define it now: `user` itself when neither changed, rebuilt with its role as it is
 * when that changed, and `undefined` once its provider changed or its role is gone.
 */
export function currentProviderPrincipal(user: ProviderPrincipal): ProviderPrincipal | undefined {
	if (!isCurrentProviderPrincipal(user)) return undefined;
	if (isCurrentUser(user)) return user;
	const roleId = user.role?.id;
	if (typeof roleId !== 'string') return undefined;
	return buildProviderPrincipal(getIdentityProvider(user.provider)!, user.id, roleId, user.claims, user.authExpiresAt);
}

let userChanges = 0;
let watchingUserChanges = false;
/** A count that moves when a user or role record changes, so a holder of a principal rechecks its role only then. */
export function userChangeCount(): number {
	if (!watchingUserChanges) {
		watchingUserChanges = true;
		onUserChange(() => {
			userChanges++;
		});
	}
	return userChanges;
}

/**
 * The principal a stored will acts as, rebuilt from the provider and role as they are now, so a provider disabled or
 * a role changed since the connection opened applies to its will too. `undefined` when it can no longer be built.
 */
export function principalFromStored(stored: any): ProviderPrincipal | undefined {
	if (stored?._identityProvider !== true || typeof stored.roleId !== 'string' || typeof stored.id !== 'string') return;
	const provider = getIdentityProvider(stored.provider);
	if (!provider?.enabled || provider.revision !== stored.providerRevision) return undefined;
	return buildProviderPrincipal(provider, stored.id, stored.roleId, storedClaims(stored.claims), stored.authExpiresAt);
}

const claimsCopies = new WeakMap<object, Record<string, unknown>>();

/**
 * A frozen copy of a stored principal's claims, made once per stored object: a session row read from the record cache
 * is the same object on every request, so the principals rebuilt from it share their claims, as the auth cache's
 * copies do, and @rowAccess finds their binding without serializing the claims again.
 */
function storedClaims(claims: unknown): Record<string, unknown> {
	if (claims === null || typeof claims !== 'object') return {};
	let copy = claimsCopies.get(claims);
	if (copy === undefined) claimsCopies.set(claims, (copy = deepFreeze({ ...claims })));
	return copy;
}

/**
 * The principal for `token` when its issuer is a configured provider; `undefined` when no provider claims the
 * issuer, so other Bearer handling can try it. A token whose issuer matches but which fails any check is refused
 * with a credential rejection (401); the reason goes to the log, never to the client.
 */
export async function authenticateProviderToken(
	token: string,
	decodedPayload: any,
	now?: number
): Promise<ProviderPrincipal | undefined> {
	const rawIssuer = decodedPayload?.iss;
	if (typeof rawIssuer !== 'string') return undefined;
	let issuer: string;
	try {
		issuer = normalizeIssuer(rawIssuer);
	} catch {
		return undefined;
	}
	const candidates = providersForIssuer(issuer);
	if (!candidates) return undefined;

	const tokenAudiences = audiences(decodedPayload);
	const matching = candidates.filter((candidate) => candidate.audience.some((value) => tokenAudiences.includes(value)));
	if (matching.length === 0) {
		reject(undefined, `no provider for ${issuer} accepts audience ${JSON.stringify(decodedPayload?.aud)}`);
	}
	// fails closed, as disagreeing trust policies do: no provider's role mapping is picked by name order
	if (matching.length > 1) reject(undefined, `providers ${matching.map(({ name }) => name).join(', ')} all accept it`);
	const provider = matching[0];

	const decoded = jwt.decode(token, { complete: true });
	if (!decoded || typeof decoded.payload !== 'object') reject(provider.name, 'token is not a well-formed JWT');
	const { alg, kid } = decoded.header;
	// before any key lookup, so a forged header costs no outbound request
	if (!provider.algorithms.includes(alg as any)) reject(provider.name, `algorithm ${alg} is not accepted`);

	const keySource = { issuer, jwksUri: provider.jwksUri };
	let key = peekSigningKey(keySource, kid, now ?? Date.now());
	if (!key) {
		try {
			key = await getSigningKey(keySource, kid, now ?? Date.now());
		} catch (error) {
			// an unknown or missing kid is the token's fault; an unreachable key set is ours, and stays a fault
			if ((error as any)?.statusCode === HTTP_STATUS_CODES.UNAUTHORIZED)
				reject(provider.name, (error as Error).message);
			throw error;
		}
	}

	let payload: JwtPayload;
	try {
		payload = jwt.verify(token, key, {
			algorithms: provider.algorithms,
			issuer: [issuer, `${issuer}/`],
			audience: provider.audience as [string, ...string[]],
			clockTolerance: provider.clockTolerance,
			// read after any key wait: a token that expired during it is refused
			clockTimestamp: Math.floor((now ?? Date.now()) / 1000),
		}) as JwtPayload;
	} catch (error) {
		if ((error as Error).name === 'TokenExpiredError') {
			reject(provider.name, 'token expired', AUTHENTICATION_ERROR_MSGS.TOKEN_EXPIRED);
		}
		reject(provider.name, (error as Error).message);
	}
	// jsonwebtoken checks `exp` only when present: a token without one would never expire, and expiry is the only
	// revocation a recordless principal has
	if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) reject(provider.name, 'token has no exp claim');

	const rawId = payload[provider.idClaim];
	const id = typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : rawId;
	if (typeof id !== 'string' || id === '' || id.length > MAX_ID_LENGTH) {
		reject(provider.name, `claim '${provider.idClaim}' is not a usable id`);
	}

	const roleId = mappedRole(provider, payload);
	if (!roleId) reject(provider.name, 'token maps to no Harper role and the provider has no default');

	const claims: Record<string, unknown> = {};
	for (const [localName, claimName] of Object.entries(provider.claims)) {
		const value = copyClaim(payload[claimName]);
		if (value !== undefined) claims[localName] = value;
	}

	// the provider can have been replaced while the key was fetched
	const current = getIdentityProvider(provider.name);
	if (!current?.enabled || current.revision !== provider.revision) reject(provider.name, 'provider changed');
	// one expiry on every transport and in every cache: `exp` with the tolerance verification allowed it
	const user = buildProviderPrincipal(provider, id, roleId, claims, payload.exp + provider.clockTolerance);
	if (!user) reject(provider.name, `role '${roleId}' cannot be assigned`);
	return user;
}
