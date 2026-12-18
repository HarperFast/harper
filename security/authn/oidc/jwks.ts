/**
 * OIDC discovery and JWKS retrieval for trusted publishing (#2171).
 *
 * The issuer's signing keys are the root of trust for an exchanged token, and the endpoint that
 * reaches them is unauthenticated — hence HTTPS only, bounded body, bounded time, and a rate limit
 * on the refetch an unrecognized `kid` triggers, without which forged `kid`s become one outbound
 * fetch per request.
 */

import { createPublicKey, type KeyObject } from 'node:crypto';
import { loggerWithTag } from '../../../utility/logging/logger.ts';
import { ClientError, ServerError } from '../../../utility/errors/hdbError.ts';

const logger = loggerWithTag('oidc-trust');

const DISCOVERY_PATH = '/.well-known/openid-configuration';
/** How long a fetched key set is served without revalidation. */
const JWKS_CACHE_TTL_MS = 3_600_000;
/** Floor between refetches triggered by an unrecognized `kid`. */
const MIN_REFETCH_INTERVAL_MS = 60_000;
/**
 * How long a cached key set survives a failed refetch. Bounded, so a network blip does not break
 * deploys but a pulled key does not stay honored forever.
 */
const STALE_KEY_GRACE_MS = 86_400_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1_048_576;
/** Asymmetric only: an `oct` key in a JWKS is the setup for algorithm confusion. */
const SUPPORTED_KEY_TYPES = ['RSA', 'EC'];

interface IssuerKeys {
	keys: Map<string, KeyObject>;
	fetchedAt: number;
}

const issuerKeyCache = new Map<string, IssuerKeys>();
const inFlightLoads = new Map<string, Promise<IssuerKeys>>();
/**
 * When an unrecognized `kid` last drove a refetch, per issuer. Outside the cache entry on purpose:
 * every successful fetch replaces that entry, and a rate limit that resets whenever it fires is not
 * a rate limit. Separating them also lets a genuine key rotation be picked up on first use.
 */
const unknownKidRefetchAt = new Map<string, number>();

/**
 * When a refresh for an issuer last FAILED, per issuer. Tracked separately from `fetchedAt`, which a
 * failed fetch does not advance — so without this, every request wave arriving after the cache went
 * stale starts discovery again and rides the same timeout before falling back to the same stale key.
 * The exchange is unauthenticated and picks its issuer from an unverified JWT, and issuer key ids are
 * public, so an anonymous caller could keep that cycle running for the length of an issuer outage:
 * exactly when the stale-key grace is supposed to be absorbing load, not generating it.
 */
const failedRefreshAt = new Map<string, number>();

/** How long a failed refresh suppresses the next one, while a usable stale key is still on hand. */
const FAILED_REFRESH_BACKOFF_MS = 30_000;

/**
 * Bumped by every clear. A fetch that was already in flight when the cache was cleared must not
 * write its now-stale result back: clearing drops `inFlightLoads`, but the orphaned fetch still
 * holds a reference and would repopulate the entry an operator just discarded — which for a clear
 * issued precisely because the cached key is wrong means the re-read silently does nothing.
 */
let cacheGeneration = 0;
/** As `cacheGeneration`, for one source: set by forgetSigningKeys, so a fetch for another source still caches. */
const forgottenAt = new Map<string, number>();
let forgetCount = 0;

/** Whether a fetch that sampled these values may still write the cache or the backoff of `source`. */
function unchangedSince(source: string, generation: number, forgotten: number | undefined): boolean {
	return generation === cacheGeneration && forgottenAt.get(source) === forgotten;
}

/**
 * Where an issuer's keys come from: discovery from the issuer, or an identity provider's own `jwksUri`. An
 * explicit URL is its own cache entry, so one provider's `jwksUri` never changes the keys another verifier of the
 * same issuer (trusted publishing, or another provider) is served.
 */
export interface KeySource {
	issuer: string;
	jwksUri?: string;
}

const EXPLICIT_SOURCE_PREFIX = 'jwks:';

/** The cache key for a key source: the normalized issuer for discovery, otherwise the explicit URL. */
function sourceKey(source: string | KeySource): string {
	if (typeof source === 'string' || source.jwksUri == null) {
		return normalizeIssuer(typeof source === 'string' ? source : source.issuer);
	}
	let url: URL;
	try {
		url = new URL(source.jwksUri);
	} catch {
		throw new ClientError(`jwksUri is not a valid URL: ${source.jwksUri}`);
	}
	if (url.protocol !== 'https:') throw new ClientError('jwksUri must be an https URL');
	return EXPLICIT_SOURCE_PREFIX + url.href;
}

/** Drops all cached key sets. Exported for tests and for an operator forcing a re-read. */
export function clearJwksCache(): void {
	cacheGeneration++;
	issuerKeyCache.clear();
	inFlightLoads.clear();
	unknownKidRefetchAt.clear();
	failedRefreshAt.clear();
	forgottenAt.clear();
}

/** Drops one key source's cached key set, so its next use fetches the keys the issuer publishes then. */
export function forgetSigningKeys(source: string | KeySource): void {
	const key = sourceKey(source);
	forgottenAt.set(key, ++forgetCount);
	issuerKeyCache.delete(key);
	inFlightLoads.delete(key);
	unknownKidRefetchAt.delete(key);
	failedRefreshAt.delete(key);
}

/**
 * Canonicalizes an issuer URL. The result is both the cache key and the discovery base, so a policy
 * stored with a trailing slash and one without must not become two entries for the same issuer.
 */
export function normalizeIssuer(issuer: unknown): string {
	if (typeof issuer !== 'string' || issuer === '') throw new ClientError('issuer is required');
	let url: URL;
	try {
		url = new URL(issuer);
	} catch {
		throw new ClientError(`issuer is not a valid URL: ${issuer}`);
	}
	if (url.protocol !== 'https:') throw new ClientError('issuer must be an https URL');
	if (url.search !== '' || url.hash !== '') throw new ClientError('issuer must not carry a query or fragment');
	return url.origin + (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''));
}

/**
 * `content-length` is checked first as a cheap rejection, then the body is counted as it streams —
 * the header is advisory, and a hostile endpoint can simply omit it.
 */
async function readBoundedJson(response: Response, url: string): Promise<any> {
	const declaredLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
		throw new ServerError(`Response from ${url} exceeds ${MAX_RESPONSE_BYTES} bytes`);
	}
	const chunks: Buffer[] = [];
	let total = 0;
	if (response.body) {
		for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
			total += chunk.length;
			if (total > MAX_RESPONSE_BYTES) {
				throw new ServerError(`Response from ${url} exceeds ${MAX_RESPONSE_BYTES} bytes`);
			}
			chunks.push(Buffer.from(chunk));
		}
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch (error) {
		throw new ServerError(`Response from ${url} is not valid JSON: ${(error as Error).message}`);
	}
}

async function fetchJson(url: string): Promise<any> {
	let response: Response;
	try {
		response = await fetch(url, {
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			headers: { accept: 'application/json' },
			redirect: 'error',
		});
	} catch (error) {
		throw new ServerError(`Could not reach ${url}: ${(error as Error).message}`);
	}
	if (!response.ok) throw new ServerError(`${url} responded ${response.status}`);
	return readBoundedJson(response, url);
}

/**
 * The discovery document's own `issuer` must equal the one we asked about — the spec requires it,
 * and it stops a misdirected document from quietly re-pointing an issuer we trust.
 */
async function discoverJwksUri(issuer: string): Promise<string> {
	const document = await fetchJson(issuer + DISCOVERY_PATH);
	// Swallowed rather than propagated: normalizeIssuer raises ClientError, the wrong shape for a
	// malformed *server* response.
	let declaredIssuer: string | undefined;
	try {
		declaredIssuer = normalizeIssuer(document?.issuer);
	} catch {
		declaredIssuer = undefined;
	}
	if (declaredIssuer !== issuer) {
		throw new ServerError(`Discovery document at ${issuer} declares a different issuer`);
	}
	const jwksUri = document?.jwks_uri;
	if (typeof jwksUri !== 'string' || !jwksUri.startsWith('https://')) {
		throw new ServerError(`Discovery document at ${issuer} has no https jwks_uri`);
	}
	return jwksUri;
}

/**
 * Undefined for a key we will not honor. One unusable entry must not poison the set: issuers publish
 * keys for other purposes, and an unknown future type should degrade rather than fail the fetch.
 */
function toSigningKey(jwk: any): KeyObject | undefined {
	if (!jwk || typeof jwk !== 'object') return undefined;
	if (typeof jwk.kid !== 'string' || jwk.kid === '') return undefined;
	if (jwk.use !== undefined && jwk.use !== 'sig') return undefined;
	if (!SUPPORTED_KEY_TYPES.includes(jwk.kty)) return undefined;
	try {
		return createPublicKey({ key: jwk, format: 'jwk' });
	} catch (error) {
		logger.warn?.(`Skipping unusable JWK ${jwk.kid}: ${(error as Error).message}`);
		return undefined;
	}
}

async function fetchIssuerKeys(issuer: string): Promise<IssuerKeys> {
	// Sampled before the first await, so any clear during the fetch is detectable at the end.
	const generation = cacheGeneration;
	const forgotten = forgottenAt.get(issuer);
	const jwksUri = issuer.startsWith(EXPLICIT_SOURCE_PREFIX)
		? issuer.slice(EXPLICIT_SOURCE_PREFIX.length)
		: await discoverJwksUri(issuer);
	const jwks = await fetchJson(jwksUri);
	if (!Array.isArray(jwks?.keys)) throw new ServerError(`JWKS at ${jwksUri} has no keys array`);

	const keys = new Map<string, KeyObject>();
	for (const jwk of jwks.keys) {
		const key = toSigningKey(jwk);
		if (key) keys.set(jwk.kid, key);
	}
	if (keys.size === 0) throw new ServerError(`JWKS at ${jwksUri} contains no usable signing keys`);

	const entry: IssuerKeys = { keys, fetchedAt: Date.now() };
	// Still returned to the caller that asked for it — it is freshly fetched and valid — but only
	// cached if no clear happened while this was in flight.
	if (unchangedSince(issuer, generation, forgotten)) issuerKeyCache.set(issuer, entry);
	logger.debug?.(`Loaded ${keys.size} signing key(s) for ${issuer}`);
	return entry;
}

/** Loads an issuer's keys, collapsing concurrent callers onto one fetch. */
function loadIssuerKeys(issuer: string): Promise<IssuerKeys> {
	const existing = inFlightLoads.get(issuer);
	if (existing) return existing;

	const load = fetchIssuerKeys(issuer).finally(() => {
		// a clear can have replaced this load with another, which is not this one's to drop
		if (inFlightLoads.get(issuer) === load) inFlightLoads.delete(issuer);
	});
	inFlightLoads.set(issuer, load);
	return load;
}

/**
 * The cached key for `kid`, without waiting on the network: the per-request fast path for configured providers.
 * Undefined when no cached set has the key, and the caller falls back to `getSigningKey`, whose unknown-`kid`
 * refetch is rate limited. A set past its TTL but inside the stale grace is still served, and a background
 * refresh starts unless one is in flight or a recent one failed, so a request never waits on a routine refresh.
 */
export function peekSigningKey(
	source: string | KeySource,
	kid: unknown,
	now: number = Date.now()
): KeyObject | undefined {
	if (typeof kid !== 'string' || kid === '') return undefined;
	const normalizedIssuer = sourceKey(source);
	const cached = issuerKeyCache.get(normalizedIssuer);
	if (!cached) return undefined;
	const age = now - cached.fetchedAt;
	if (age >= STALE_KEY_GRACE_MS) return undefined;
	const key = cached.keys.get(kid);
	if (key && age >= JWKS_CACHE_TTL_MS) refreshInBackground(normalizedIssuer, now);
	return key;
}

/**
 * Loads a source's keys ahead of the first token, so that token is verified from the cache; nothing while the cached
 * set is fresh. A failure is logged and recorded like a failed refresh; it never throws.
 */
export function prefetchSigningKeys(source: string | KeySource, now: number = Date.now()): Promise<void> {
	const key = sourceKey(source);
	const cached = issuerKeyCache.get(key);
	if (cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) return Promise.resolve();
	return refreshInBackground(key, now);
}

function refreshInBackground(normalizedIssuer: string, now: number): Promise<void> {
	if (inFlightLoads.has(normalizedIssuer)) return inFlightLoads.get(normalizedIssuer)!.then(noop, noop);
	if (now - (failedRefreshAt.get(normalizedIssuer) ?? 0) < FAILED_REFRESH_BACKOFF_MS) return Promise.resolve();
	// a refresh that outlives a clear or forget must not touch the backoff of the cache that replaced it
	const generation = cacheGeneration;
	const forgotten = forgottenAt.get(normalizedIssuer);
	return loadIssuerKeys(normalizedIssuer).then(
		() => {
			if (unchangedSince(normalizedIssuer, generation, forgotten)) failedRefreshAt.delete(normalizedIssuer);
		},
		(error) => {
			if (unchangedSince(normalizedIssuer, generation, forgotten)) failedRefreshAt.set(normalizedIssuer, now);
			logger.warn?.(`Could not refresh signing keys for ${normalizedIssuer}: ${(error as Error).message}`);
		}
	);
}

function noop() {}

/** Resolves the public key an issuer used to sign a token, by `kid`. */
/**
 * `now` exists so the two time-based bounds below can be tested — the cache TTL and, more
 * importantly, the STALE_KEY_GRACE_MS ceiling that stops a pulled key being honored forever through
 * a prolonged outage. Reaching either otherwise needs a cache aged past an hour, and this repo bars
 * new fake timers. Mirrors the `clockTimestamp` seam verifyIdentityToken already takes, rather than
 * inventing a second convention. Callers in production pass nothing.
 */
export async function getSigningKey(
	issuer: string | KeySource,
	kid: unknown,
	now: number = Date.now()
): Promise<KeyObject> {
	if (typeof kid !== 'string' || kid === '') throw new ClientError('Token has no key id', 401);
	const normalizedIssuer = sourceKey(issuer);
	const cached = issuerKeyCache.get(normalizedIssuer);

	if (cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
		const key = cached.keys.get(kid);
		if (key) return key;
		// Unknown kid against a still-fresh set: refetch once, then hold the line for the window. The
		// timestamp is recorded before the fetch so a failing issuer is rate-limited like a succeeding one.
		if (now - (unknownKidRefetchAt.get(normalizedIssuer) ?? 0) < MIN_REFETCH_INTERVAL_MS) {
			throw new ClientError('Token signing key is not recognized', 401);
		}
		unknownKidRefetchAt.set(normalizedIssuer, now);
	}

	// A usable stale key, if the cache is expired but still inside the grace window.
	const staleKey = cached && now - cached.fetchedAt < STALE_KEY_GRACE_MS ? cached.keys.get(kid) : undefined;

	// Skip the fetch entirely while a recent one is known to have failed. Not gated on having a stale
	// key: the fetch is the expensive part, and the issuer we have NEVER cached is the worse case —
	// there is nothing to fall back to, so without this every request rides the full discovery and
	// timeout. Refusing for the backoff interval bounds what an anonymous caller can drive, at the
	// cost of a legitimate first exchange waiting out that interval after a blip. Fails closed.
	if (now - (failedRefreshAt.get(normalizedIssuer) ?? 0) < FAILED_REFRESH_BACKOFF_MS) {
		if (staleKey) return staleKey;
		throw new ServerError(`Signing keys for ${normalizedIssuer} are temporarily unavailable; a recent refresh failed`);
	}

	let refreshed: IssuerKeys;
	const generation = cacheGeneration;
	const forgotten = forgottenAt.get(normalizedIssuer);
	try {
		refreshed = await loadIssuerKeys(normalizedIssuer);
	} catch (error) {
		// Recorded whether or not a stale key rescues this request, so the backoff also covers the
		// issuer whose keys we have never held.
		if (unchangedSince(normalizedIssuer, generation, forgotten)) failedRefreshAt.set(normalizedIssuer, now);
		if (!staleKey) throw error;
		logger.warn?.(`Using cached signing key for ${normalizedIssuer}; refresh failed: ${(error as Error).message}`);
		return staleKey;
	}
	if (unchangedSince(normalizedIssuer, generation, forgotten)) failedRefreshAt.delete(normalizedIssuer);

	const key = refreshed.keys.get(kid);
	if (!key) throw new ClientError('Token signing key is not recognized', 401);
	return key;
}
