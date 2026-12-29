import {
	canRetryChangedUser,
	certificatePrincipal,
	cloneUserView,
	getUserImpl,
	hasReadRecordChanged,
	isCurrentUser,
	isLocalPrincipal,
	localPrincipal,
	trackUserRecords,
	userRecordVersions,
	type User,
	type UserRole,
} from './user.ts';
import { server, getBearerValidators, type BearerValidatorEntry } from '../server/Server.ts';
import { resources } from '../resources/Resources.ts';
import {
	validateOperationToken,
	validateRefreshToken,
	validateLoginToken,
	warnDeferredTokenRejection,
	decodeJWT,
} from './tokenAuthentication.ts';
import { runBearerValidators, principalFromClaim } from './bearerValidators.ts';
import {
	authenticateProviderToken,
	decodeProviderToken,
	isCurrentProviderPrincipal,
	isProviderPrincipal,
	principalFromStored,
	storedProviderPrincipal,
	type ProviderPrincipal,
} from './authn/jwtProviders/providerTokens.ts';
import {
	hasIdentityProviders,
	onProvidersChanged,
	startProviderRegistry,
} from './authn/jwtProviders/providerRegistry.ts';
import { recheckLiveSubscriptions } from '../server/liveSubscriptionAuth.ts';
import { table, type Table } from '../resources/databases.ts';
import { timestampAbove } from '../resources/originClosedFloor.ts';
import { transaction } from '../resources/transaction.ts';
import { v4 as uuid } from 'uuid';
import * as env from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS, AUTH_AUDIT_STATUS, AUTH_AUDIT_TYPES } from '../utility/hdbTerms.ts';
import harperLogger from '../utility/logging/harper_logger.ts';
const { forComponent, AuthAuditLog, errorForLog } = harperLogger;
import {
	Headers,
	type SessionHeaders,
	addVaryHeader,
	SHARED_CACHE_OPTIN,
	PRIVATE_SCOPE,
} from '../server/serverHelpers/Headers.ts';
import { isLocalPeerAddress } from '../server/serverHelpers/peerAddress.ts';
import { convertToMS } from '../utility/common_utils.ts';
import { verifyCertificate } from './certificateVerification/index.ts';
import { sessionCookiePrefix } from './sessionCookie.ts';
import { nonLocalHeader, statedOrigin } from './localTrust.ts';
import {
	authenticationChallenge,
	credentialRejectionError,
	credentialRejectionResponse,
	deferCredentialRejection,
	getDeferredCredentialRejection,
	isCredentialRejection,
	markAuthenticationRejectedInPlace,
	type InPlaceRejectionCause,
	ownsAuthenticationChallenge,
} from './deferredAuthentication.ts';
import { ClientError, hdbErrors } from '../utility/errors/hdbError.ts';
import { corsAccessListAllows } from '../utility/corsAccessList.ts';
const { AUTHENTICATION_ERROR_MSGS, HTTP_STATUS_CODES } = hdbErrors;
import { onStartup } from '../utility/lifecycle.ts';
let authLogger = forComponent('authentication');
let { debug } = authLogger;
let authEventLog = authLogger.withTag('auth-event');
try {
	env.initSync();
} catch {
	/* tolerate ESM cycle TDZ; bin entry will re-call later */
}
// Config-derived state is populated during startup, after the environment is
// initialized and the module graph is fully linked. Reading config here at
// module-load would either TDZ inside an ESM cycle or pick up stale defaults.
let appsCorsAccesslist: any;
let appsCors: any;
let operationsCorsAccesslist: any;
let operationsCors: any;
let _sessionTable: Table | undefined;
let ENABLE_SESSIONS: boolean = true;
let AUTHORIZE_LOCAL: any = envFlag(process.env.AUTHENTICATION_AUTHORIZELOCAL) ?? envFlag(process.env.DEV_MODE);
let LOG_AUTH_SUCCESSFUL: boolean = false;
let LOG_AUTH_FAILED: boolean = false;

function getSessionTable() {
	return _sessionTable;
}
// A provider session keeps its principal in a row of its own, keyed by the session id: application session updates,
// which replace their row (often by spreading `request.session`), can then never write or restore it. Only
// startProviderSession writes it; a sign-out or a later login deletes it, in the transaction of the write that replaces it.
const PROVIDER_SESSION_PREFIX = 'idp_';
const PRINCIPAL_ROW_PREFIX = 'idp:';
const isProviderSessionId = (sessionId: unknown): sessionId is string =>
	typeof sessionId === 'string' && sessionId.startsWith(PROVIDER_SESSION_PREFIX);
function envFlag(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const normalized = value.trim().toLowerCase();
	return normalized !== 'false' && normalized !== '0' && normalized !== '';
}

const DEFAULT_COOKIE_EXPIRES = 'Tue, 01 Oct 8307 19:33:20 GMT';
// each of them is a read, and a browser holds only a few of one name
const MAX_SESSION_COOKIES = 8;

const MAX_WARNED_STALE_CREDENTIALS = 1024;
const warnedNonLocalHeaders = new Set<string>();
let authorizationCache = new Map<string, User | null>();
let failedCredentials = new Set<string>();
let warnedStaleCredentials = new Set<string>();
const validatorClaims = new WeakMap<object, BearerValidatorEntry>();
let invalidationGeneration = 0;

onStartup(() => {
	authLogger = forComponent('authentication');
	({ debug } = authLogger);
	authEventLog = authLogger.withTag('auth-event');
	appsCorsAccesslist = env.get(CONFIG_PARAMS.HTTP_CORSACCESSLIST);
	appsCors = env.get(CONFIG_PARAMS.HTTP_CORS);
	operationsCorsAccesslist = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST);
	operationsCors = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS);
	ENABLE_SESSIONS = env.get(CONFIG_PARAMS.AUTHENTICATION_ENABLESESSIONS) ?? true;
	AUTHORIZE_LOCAL =
		envFlag(process.env.AUTHENTICATION_AUTHORIZELOCAL) ??
		env.get(CONFIG_PARAMS.AUTHENTICATION_AUTHORIZELOCAL) ??
		envFlag(process.env.DEV_MODE);
	LOG_AUTH_SUCCESSFUL = env.get(CONFIG_PARAMS.LOGGING_AUDITAUTHEVENTS_LOGSUCCESSFUL) ?? false;
	LOG_AUTH_FAILED = env.get(CONFIG_PARAMS.LOGGING_AUDITAUTHEVENTS_LOGFAILED) ?? false;
	startProviderRegistry();
	onProvidersChanged(recheckLiveSubscriptions);
	_sessionTable = table<Table>({
		table: 'hdb_session',
		database: 'system',
		trackDeletes: true, // without an audit log as well, so that no late update brings an ended session back
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'user' }],
	});
	server.onInvalidatedUser(() => {
		// TODO: Eventually we probably want to be able to invalidate individual users
		invalidationGeneration++;
		authorizationCache = new Map();
		failedCredentials = new Set();
		warnedStaleCredentials = new Set();
	});
	setInterval(() => {
		authorizationCache = new Map();
		failedCredentials = new Set();
		warnedStaleCredentials = new Set();
	}, env.get(CONFIG_PARAMS.AUTHENTICATION_CACHETTL)).unref();
});
let authorizeAllAsLocal = false;
export function bypassAuth() {
	AUTHORIZE_LOCAL = true;
	authorizeAllAsLocal = true;
}

function isSentLocally(method: string, headers: Record<string, any>): boolean {
	const header = nonLocalHeader(method, headers);
	if (header === undefined) return true;
	const { warn } = authLogger.conditional;
	if (warn && !warnedNonLocalHeaders.has(header)) {
		warnedNonLocalHeaders.add(header);
		warn(
			`authentication.authorizeLocal does not cover a request whose "${header}" header shows a host or site other than localhost. It needs credentials.`
		);
	}
	return false;
}

/**
 * Turns a failed principal resolution into a decision, so it never escapes the chain as a throw.
 * Returns a response descriptor for the caller to pass through `applyResponseHeaders`, or
 * `undefined` once the rejection has been deferred for the route owner to settle (#2703).
 */
function settleAuthFailure(request, error, strategy: string) {
	const internalFault = !isCredentialRejection(error);
	if (request.isOperationsServer || internalFault) {
		if (internalFault) authLogger.error('Authentication failed internally', errorForLog(error));
		const message = internalFault ? AUTHENTICATION_ERROR_MSGS.GENERIC_AUTH_FAIL : error.message;
		return rejectAuthenticationInPlace(request, message, strategy, !internalFault);
	}
	deferCredentialRejection(request, error, strategy);
	return undefined;
}

function rejectAuthenticationInPlace(
	request,
	message: string,
	strategy: string,
	credentialRejected: boolean,
	cause: InPlaceRejectionCause = credentialRejected ? 'credentials' : 'internal'
) {
	markAuthenticationRejectedInPlace(request, 401, message, cause);
	return credentialRejectionResponse(request, 401, message, strategy, credentialRejected);
}

// TODO: Make this not return a promise if it can be fulfilled synchronously (from cache)
export async function authentication(request, nextHandler) {
	const headers = request.headers.asObject; // we cheat and use the node headers object since it is a little faster
	const authorization = headers.authorization;
	const cookie = headers.cookie;
	const host = headers[':authority'] ?? headers.host;
	let origin = headers.origin;
	const responseHeaders = [];
	// a 401 that gets rewritten to a login-redirect 302 below must still be treated as
	// identity-dependent by applyResponseHeaders
	let wasUnauthorized = false;
	let sessionState: SessionState | undefined;
	try {
		if (origin) {
			const accessList = request.isOperationsServer
				? operationsCors
					? operationsCorsAccesslist
					: []
				: appsCors
					? appsCorsAccesslist
					: [];
			if (corsAccessListAllows(accessList, origin)) {
				if (request.method === 'OPTIONS') {
					const accessControlAllowHeaders =
						env.get(CONFIG_PARAMS.HTTP_CORSACCESSCONTROLALLOWHEADERS) ??
						'Accept, Content-Type, Authorization, X-Hdb-Session';

					// preflight request
					const headers = new Headers([
						['Access-Control-Allow-Methods', 'POST, GET, PUT, DELETE, PATCH, OPTIONS'],
						['Access-Control-Allow-Headers', accessControlAllowHeaders],
						['Access-Control-Allow-Origin', origin],
						// the preflight response is keyed on the request Origin — a shared cache must partition on it
						['Vary', 'Origin'],
					]);
					if (ENABLE_SESSIONS) headers.set('Access-Control-Allow-Credentials', 'true');
					return {
						status: 200,
						headers,
					};
				}
				responseHeaders.push('Access-Control-Allow-Origin', origin);
				if (ENABLE_SESSIONS) responseHeaders.push('Access-Control-Allow-Credentials', 'true');
			}
		}
		let sessionId;
		let session;
		let principalRow;
		let principalFault;
		let sessionRefused = false;
		if (ENABLE_SESSIONS) {
			// we prefix the cookie name with the origin so that we can partition/separate session/authentications
			// host, to protect against CSRF
			origin = statedOrigin(headers);
			sessionRefused = origin === 'null';
			origin ||= host;
			if (cookie && !sessionRefused) {
				const cookiePrefix = sessionCookiePrefix(origin);
				const sessions = getSessionTable();
				let lookups = 0;
				for (const entry of cookie.split(/;\s+/)) {
					if (!entry.startsWith(cookiePrefix)) continue;
					if (++lookups > MAX_SESSION_COOKIES) break;
					const end = entry.indexOf(';');
					const id = entry.slice(cookiePrefix.length, end === -1 ? entry.length : end);
					// a principal row is not a session a cookie can name
					if (id.startsWith(PRINCIPAL_ROW_PREFIX)) continue;
					let stored;
					// only a provider session has a principal row, and only a request it could authenticate reads it
					if (isProviderSessionId(id) && !authorization && !request.isOperationsServer) {
						const principalRead = (async () => sessions.get(PRINCIPAL_ROW_PREFIX + id))().catch(
							(error) => void (principalFault = error)
						);
						stored = await sessions.get(id);
						principalRow = await principalRead;
					} else stored = await sessions.get(id);
					// A browser sends two of them, the older first, if they were set for different `authentication.cookie.domains`.
					// After a sign-in has ended the session of the first, a late update can store it again, with no `user`. A
					// session that was signed out has `user: null`, and counts: the sign-out holds.
					const counts = stored?.user !== undefined || principalRow || principalFault;
					if (counts || (stored && !session)) {
						session = stored;
						sessionId = id;
					}
					if (counts) break;
					sessionId ??= id;
				}
			}
			request.session = session ? { ...session } : (session = {});
		}

		if (
			!request.authorized &&
			request.mtlsConfig &&
			request.peerCertificate.subject &&
			request?._nodeRequest?.socket?.authorizationError
		)
			authEventLog.error?.('Authorization error:', request._nodeRequest.socket.authorizationError);

		let mtlsCredentialDeferred = false;
		if (request.mtlsConfig && request.authorized && request.peerCertificate.subject) {
			const verificationResult = await verifyCertificate(request.peerCertificate, request.mtlsConfig);
			if (!verificationResult.valid) {
				authEventLog.error?.(
					'Certificate verification failed:',
					verificationResult.status,
					'for',
					request.peerCertificate.subject.CN
				);
				return applyResponseHeaders(
					request,
					rejectAuthenticationInPlace(
						request,
						'Certificate revoked or verification failed',
						'mTLS',
						true,
						'certificate'
					),
					responseHeaders,
					wasUnauthorized
				);
			}

			// Alternative behavior: Instead of returning 401 above, we could just not set the user
			// and let authentication fall through to other methods (Basic auth, etc.):
			// if (verificationResult.valid) {
			//     // Only extract user from certificate if verification passed
			//     let username = ...
			// }

			let username = request.mtlsConfig.user;
			if (username !== null) {
				// null means no user is defined from certificate, need regular authentication as well
				if (username === undefined || username === 'Common Name' || username === 'CN')
					username = request.peerCertificate.subject.CN;
				let mtlsUser;
				try {
					const getUser = server.getUser;
					mtlsUser = certificatePrincipal(await server.getUser(username, null, request), getUser);
				} catch (error) {
					if (LOG_AUTH_FAILED) authAuditLog(request, sessionId, username, AUTH_AUDIT_STATUS.FAILURE, 'mTLS');
					const failureResponse = settleAuthFailure(request, error, 'mTLS');
					if (failureResponse) return applyResponseHeaders(request, failureResponse, responseHeaders, wasUnauthorized);
					mtlsCredentialDeferred = true;
				}
				if (!mtlsCredentialDeferred) {
					request.user = mtlsUser;
					authAuditLog(request, sessionId, username, AUTH_AUDIT_STATUS.SUCCESS, 'mTLS');
				}
			} else {
				debug('HTTPS/WSS mTLS authorized connection (mTLS did not authorize a user)', 'from', request.ip);
			}
		}

		let newUser;
		if (request.user) {
			// already authenticated
		} else if (mtlsCredentialDeferred) {
			// a principal resolved from another credential here would be contradicted by the deferred
			// certificate rejection downstream, so the certificate's decision stands alone
		} else if (authorization) {
			let cachedUser = authorizationCache.get(authorization);
			// A cached Bearer identity must not outlive its token: expiry is the only revocation
			// mechanism for scoped tokens, so it has to be exact, not cache-TTL-fuzzy.
			if (
				cachedUser &&
				((cachedUser.authExpiresAt && cachedUser.authExpiresAt * 1000 <= Date.now()) ||
					!isCurrentUser(cachedUser) ||
					(isProviderPrincipal(cachedUser) && !isCurrentProviderPrincipal(cachedUser)) ||
					(cachedUser._bearerValidator && validatorClaims.get(cachedUser)?.active === false))
			) {
				authorizationCache.delete(authorization);
				cachedUser = undefined;
			}
			if (request.isOperationsServer && ((cachedUser as any)?._bearerValidator || isProviderPrincipal(cachedUser))) {
				cachedUser = undefined;
			}
			if (cachedUser?.role) {
				// Clone so verifyPerms's `role.permission = fullRolePerms` reassignment
				// doesn't mutate the cache entry (defense-in-depth; operations and other
				// meta-permission fields are now preserved through translation in permissionsTranslator).
				newUser = cloneUserView(cachedUser as User & { role: UserRole });
			} else if (cachedUser && typeof cachedUser === 'object') {
				newUser = cachedUser;
			}
			if (!newUser) {
				const spaceIndex = authorization.indexOf(' ');
				const strategy = authorization.slice(0, spaceIndex);
				const credentials = authorization.slice(spaceIndex + 1);
				let username, password;
				let credentialDeferred = false;
				let skipAuthorizationCache = false;
				let validatorEntry: BearerValidatorEntry | undefined;
				const invalidationGen = invalidationGeneration;
				try {
					switch (strategy) {
						case 'Basic':
							const decoded = atob(credentials);
							const colonIndex = decoded.indexOf(':');
							username = decoded.slice(0, colonIndex);
							password = decoded.slice(colonIndex + 1);
							// legacy support for passing in blank username and password to indicate no auth
							if (username || password) {
								if (server.getUser === getUserImpl) {
									newUser = await getUserImpl(username, password);
								} else {
									// read first: a component's server.getUser principal carries no record versions itself
									let versions = userRecordVersions(username);
									let resolved = await server.getUser(username, password, request);
									let provenance = trackUserRecords(resolved, versions);
									let changed =
										Boolean(resolved) && typeof resolved === 'object' && hasReadRecordChanged(resolved, provenance);
									if (changed && canRetryChangedUser(resolved, provenance)) {
										versions = userRecordVersions(username);
										resolved = await server.getUser(username, password, request);
										provenance = trackUserRecords(resolved, versions);
										changed =
											Boolean(resolved) && typeof resolved === 'object' && hasReadRecordChanged(resolved, provenance);
									}
									if (changed) {
										if (!warnedStaleCredentials.has(authorization)) {
											if (warnedStaleCredentials.size >= MAX_WARNED_STALE_CREDENTIALS) warnedStaleCredentials.clear();
											warnedStaleCredentials.add(authorization);
											authLogger.warn?.(
												`HTTP Basic's server.getUser view for '${username}' no longer matches the hdb_user/hdb_role records read for it (record dropped since first lookup, or changed while server.getUser resolved it)`
											);
										}
										throw credentialRejectionError(
											AUTHENTICATION_ERROR_MSGS.GENERIC_AUTH_FAIL,
											HTTP_STATUS_CODES.UNAUTHORIZED
										);
									}
									// a memoizing server.getUser hands later lookups this same user, so the cache holds a view of it
									if (provenance && resolved.role) resolved = cloneUserView(resolved, provenance);
									newUser = resolved;
								}
							} else newUser = null;
							break;
						case 'Bearer': {
							const decoded = decodeJWT(credentials);
							const hasActiveValidators = !request.isOperationsServer && getBearerValidators().length > 0;
							// A token whose issuer is a configured identity provider is that provider's to accept or refuse;
							// Harper's own tokens carry no `iss`. A dedicated operations port never admits one.
							if (!request.isOperationsServer && hasIdentityProviders()) {
								const providerUser = await authenticateProviderToken(credentials, decoded);
								if (providerUser) {
									username = providerUser.username;
									newUser = providerUser;
									break;
								}
							}
							try {
								newUser = await validateOperationToken(credentials, hasActiveValidators);
								// Capture the token's expiry so a live subscription opened with this bearer
								// token can be revoked once it expires (#1414).
								if (newUser && decoded?.exp) newUser.authExpiresAt = decoded.exp;
							} catch (error) {
								if (error.message === 'invalid token') {
									// see if they provided a refresh token; we can allow that and pass it on to operations API
									// (refresh tokens have `sub === 'refresh'`, so any other well-formed JWT skips the second verify)
									let deferredRefreshError: any;
									if (decoded === null || (decoded as any)?.sub === 'refresh') {
										try {
											await validateRefreshToken(credentials, hasActiveValidators);
											return applyResponseHeaders(
												request,
												{
													// we explicitly declare we don't want to handle this because the operations
													// API has its own logic for handling this
													status: -1,
												},
												responseHeaders,
												wasUnauthorized
											);
										} catch (refreshError) {
											deferredRefreshError = refreshError;
											// Preserve refresh-validation faults; only a tagged rejection permits falling
											// back to the original operation-token rejection.
											if (!isCredentialRejection(refreshError)) {
												warnDeferredTokenRejection(error);
												throw refreshError;
											}
											if (refreshError.message !== 'invalid token') {
												warnDeferredTokenRejection(error);
												warnDeferredTokenRejection(refreshError);
												throw error;
											}
										}
									}

									const claim = hasActiveValidators ? await runBearerValidators(credentials, request) : undefined;
									if (claim) username = claim.result.username;
									const principal = claim && (await principalFromClaim(claim, decoded, request));
									if (!principal || !claim.entry.active) {
										warnDeferredTokenRejection(error);
										warnDeferredTokenRejection(deferredRefreshError);
										throw error;
									}
									newUser = principal.user;
									if (principal.cacheable) validatorEntry = claim.entry;
									else skipAuthorizationCache = true;
								} else {
									// A non-'invalid token' rejection (e.g. expired) must propagate, not fall
									// through to caching an undefined user (which would read as anonymous).
									throw error;
								}
							}
							break;
						}
						default:
							throw credentialRejectionError(
								AUTHENTICATION_ERROR_MSGS.GENERIC_AUTH_FAIL,
								HTTP_STATUS_CODES.UNAUTHORIZED
							);
					}
				} catch (err) {
					if (LOG_AUTH_FAILED) {
						if (!failedCredentials.has(authorization)) {
							failedCredentials.add(authorization);
							authAuditLog(request, sessionId, username, AUTH_AUDIT_STATUS.FAILURE, strategy);
						}
					}

					const failureResponse = settleAuthFailure(request, err, strategy);
					if (failureResponse) return applyResponseHeaders(request, failureResponse, responseHeaders, wasUnauthorized);
					credentialDeferred = true;
				}

				if (!credentialDeferred) {
					if (!skipAuthorizationCache && invalidationGen === invalidationGeneration) {
						authorizationCache.set(authorization, newUser);
						if (validatorEntry) validatorClaims.set(newUser, validatorEntry);
					}
					if (LOG_AUTH_SUCCESSFUL && newUser != null)
						authAuditLog(request, sessionId, newUser.username, AUTH_AUDIT_STATUS.SUCCESS, strategy);
					// Clone so verifyPerms's `role.permission = fullRolePerms` reassignment
					// doesn't mutate the just-stored cache entry (defense-in-depth).
					if (newUser?.role) newUser = cloneUserView(newUser);
				}
			}

			request.user = newUser;
		} else if (principalFault) {
			// a storage fault fails authentication with the generic message, never its own text
			const failureResponse = settleAuthFailure(request, principalFault, 'Session');
			if (failureResponse) return applyResponseHeaders(request, failureResponse, responseHeaders, wasUnauthorized);
		} else if (principalRow?.identityPrincipal && !request.isOperationsServer) {
			// there is no record to resolve a provider principal by name, so it is rebuilt from its row, with the provider
			// and role as they are now, until the session's end, which the row records
			const principal = principalFromStored(principalRow.identityPrincipal);
			if (principal && principal.authExpiresAt * 1000 > Date.now()) request.user = principal;
		} else if (session?.user) {
			try {
				// or should this be cached in the session?
				request.user = await server.getUser(session.user, null, request);
			} catch (error) {
				if (LOG_AUTH_FAILED) authAuditLog(request, sessionId, session.user, AUTH_AUDIT_STATUS.FAILURE, 'Session');
				const failureResponse = settleAuthFailure(request, error, 'Session');
				if (failureResponse) return applyResponseHeaders(request, failureResponse, responseHeaders, wasUnauthorized);
			}
		} else if (
			(AUTHORIZE_LOCAL && authorizeAllAsLocal) || // explicit bypass (test mode)
			(AUTHORIZE_LOCAL && isLocalPeerAddress(request.ip) && isSentLocally(request.method, headers)) ||
			(request?._nodeRequest?.socket?.server?._pipeName &&
				request?._nodeRequest?.socket?.server?.bypassLocalAuth &&
				request.ip === undefined) // allow operations API domain socket
		) {
			request.user = localPrincipal();
		}
		if (ENABLE_SESSIONS) {
			sessionState = {
				request,
				sessionId,
				sessionUser: session.user,
				sessionHeaders: request._sessionHeaders,
				host,
				origin,
				providerExpiresAt: principalRow?.identityPrincipal?.authExpiresAt * 1000 || undefined,
			};
			// bound rather than closures assigned to a property: security/DESIGN.md
			request.session.update = sessionRefused ? refuseSession : updateSession.bind(sessionState);
			request.login = sessionRefused ? refuseSession : loginWithSession.bind(sessionState);
			// The exchange for browser transports that cannot send an Authorization header (EventSource, WebSocket):
			// a request authenticated by a provider's Bearer token that asks for a session gets one holding its principal.
			// Not on a WebSocket, whose upgrade sends no cookie back: the session it replaced would end with no successor.
			if (
				authorization &&
				!request.isWebSocket &&
				isProviderPrincipal(request.user) &&
				headers['x-hdb-session']?.toLowerCase?.() === 'create'
			) {
				if (sessionRefused) {
					const message = AUTHENTICATION_ERROR_MSGS.SESSION_REFUSED;
					// the token itself is valid, so the challenge must not call it invalid
					const refusal = rejectAuthenticationInPlace(request, message, 'Bearer', false, 'credentials');
					return applyResponseHeaders(request, refusal, responseHeaders, wasUnauthorized);
				}
				try {
					await startProviderSession.call(sessionState, request.user);
				} catch (error) {
					const failureResponse = settleAuthFailure(request, error, 'Bearer');
					if (failureResponse) return applyResponseHeaders(request, failureResponse, responseHeaders, wasUnauthorized);
				}
			}
		}
		const response = await nextHandler(request);
		// also for what the application did not await, because its cookie has to be there when the server writes the head
		while (sessionState?.logins || sessionState?.updates) await (sessionState.logins ?? sessionState.updates);
		if (!response) return response;
		if (response.status === 401) {
			wasUnauthorized = true;
			// Downstream owns the challenge or redirect after Harper deferred the credential decision.
			if (!getDeferredCredentialRejection(request) && !ownsAuthenticationChallenge(response)) {
				if (
					headers['user-agent']?.startsWith('Mozilla') &&
					headers.accept?.startsWith('text/html') &&
					resources.loginPath
				) {
					// on the web if we have a login page, default to redirecting to it
					response.status = 302;
					response.headers.set('Location', resources.loginPath(request));
				} // the HTTP specified way of indicating HTTP authentication methods supported:
				else response.headers.set('WWW-Authenticate', authenticationChallenge(authorization?.split(' ', 1)[0]));
			}
		}
		return applyResponseHeaders(request, response, responseHeaders, wasUnauthorized);
	} catch (error) {
		while (sessionState?.logins || sessionState?.updates) await (sessionState.logins ?? sessionState.updates);
		throw applyResponseHeaders(request, error, responseHeaders, wasUnauthorized);
	}
}

function applyResponseHeaders(request, response, responseHeaders: any[], wasUnauthorized: boolean) {
	const l = responseHeaders.length;
	// a response is identity-dependent if a principal was resolved (Authorization/session/mTLS) or
	// if we are rejecting the credentials (401, possibly rewritten to a login redirect); such a
	// response must never be stored by a shared cache and served to a different principal (#1565)
	const rejectedAuth = response?.status === 401 || wasUnauthorized;
	// A downstream response produced under the untouched credential remains identity-dependent (#1565).
	const identityDependent = !!request.user || rejectedAuth || !!getDeferredCredentialRejection(request);
	// with CORS enabled the response is origin-dependent — ACAO reflects the request Origin, and
	// its absence when no Origin was sent is origin-dependent too — so a shared cache must
	// partition on Origin either way (#1518)
	const corsEnabled = request.isOperationsServer ? operationsCors : appsCors;
	// one URL answers a loopback request as the local user or as nobody, depending on the headers nonLocalHeader() reads
	const sourceDependent = AUTHORIZE_LOCAL && isLocalPeerAddress(request.ip);
	if ((l > 0 || corsEnabled || identityDependent || sourceDependent) && typeof response === 'object') {
		let headers = response.headers;
		// normalize plain-object headers so get/set below work uniformly
		if (!headers || typeof headers.set !== 'function') response.headers = headers = new Headers(headers);
		for (let i = 0; i < l;) {
			const name = responseHeaders[i++];
			headers.set(name, responseHeaders[i++]);
		}
		if (corsEnabled || sourceDependent) addVaryHeader(headers, 'Origin');
		if (sourceDependent)
			for (const name of ['Sec-Fetch-Site', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest']) addVaryHeader(headers, name);
		// #1565: keep identity-dependent responses out of shared caches. An explicit
		// `public`/`s-maxage` set by the app is RFC 9111's opt-in for shared-caching an
		// authenticated response, so that is trusted as-is — but only for successfully
		// authenticated responses; a credential rejection must never opt into shared caching.
		// Otherwise partition on the credential headers and ensure a `private` scope
		// (`private, no-cache` when none was set, so browsers still revalidate against the
		// ETag/Last-Modified we emit).
		if (identityDependent) {
			const existingCacheControl = headers.get('Cache-Control');
			const cacheControlString = existingCacheControl
				? Array.isArray(existingCacheControl)
					? existingCacheControl.join(', ')
					: existingCacheControl
				: '';
			const optedIn = !rejectedAuth && cacheControlString !== '' && SHARED_CACHE_OPTIN.test(cacheControlString);
			if (!optedIn) {
				addVaryHeader(headers, 'Authorization');
				if (ENABLE_SESSIONS) addVaryHeader(headers, 'Cookie');
				// a 401 never opts into shared caching: any non-private Cache-Control it carries is
				// replaced outright (an existing private/no-store is already at least as strict)
				if (!cacheControlString || (rejectedAuth && !PRIVATE_SCOPE.test(cacheControlString)))
					headers.set('Cache-Control', 'private, no-cache');
				else if (!PRIVATE_SCOPE.test(cacheControlString))
					headers.set('Cache-Control', cacheControlString + ', private');
			}
		}
	}
	return response;
}

function authAuditLog(request, sessionId: string | undefined, username, status, strategy) {
	const headers = request.headers.asObject;
	const log = new AuthAuditLog(
		username,
		status,
		AUTH_AUDIT_TYPES.AUTHENTICATION,
		headers['x-forwarded-for'] ?? request.ip,
		request.method,
		request.pathname
	);
	(log as any).auth_strategy = strategy;
	if (sessionId) (log as any).session_id = sessionId;
	if (headers['referer']) (log as any).referer = headers['referer'];
	if (headers['origin']) (log as any).origin = headers['origin'];

	if (status === AUTH_AUDIT_STATUS.SUCCESS) authEventLog.info?.(log);
	else authEventLog.error?.(log);
}

interface SessionState {
	request: any;
	/** This one and the next two are as stored: an update that fails changes none of them. */
	sessionId: string | undefined;
	/** The user this request loaded or last set. An update naming it never signs it in. */
	sessionUser: unknown;
	/** When a provider session ends (ms): its token's or its cookie's expiry, whichever is first. */
	providerExpiresAt?: number;
	/** A request that no server answers has none. */
	sessionHeaders: SessionHeaders | undefined;
	host: string | undefined;
	origin: string | undefined;
	/** For the next update, from a login: a principal row to store in its transaction, and with it the session's id. */
	pendingPrincipal?: any;
	/** For the next update, from a login: the user it signs in, not yet `request.user`. */
	signingIn?: any;
	/** The last update called without a user: none called before it brings its user back into `request.session`. */
	signOut?: object;
	/** While there are any: settles once this request's updates so far are stored or have failed. */
	updates?: Promise<void>;
	/** The same for its logins. */
	logins?: Promise<void>;
}

/**
 * Whether the response can still bring the browser a new session. That of a WebSocket never can, and code in a stream
 * runs on after its response has started: a sign-in there would end the session whose cookie the browser keeps.
 */
function canSendCookie({ sessionHeaders }: SessionState): boolean {
	const request = sessionHeaders?.request;
	return (
		sessionHeaders?.sent === false &&
		!request.isAborted &&
		!request._nodeResponse?.stream?.aborted && // over HTTP/2, where isAborted stays false
		!request.isWebSocket &&
		!request._nodeResponse?.headersSent
	);
}

async function refuseSession(): Promise<never> {
	throw credentialRejectionError(AUTHENTICATION_ERROR_MSGS.SESSION_REFUSED, HTTP_STATUS_CODES.FORBIDDEN);
}

/** Middleware can pass on a copy of the request, which has no getter of the server's, or a wrapper on which one throws. */
function protocolOf({ request, sessionHeaders }: SessionState): string | undefined {
	try {
		return request.protocol ?? sessionHeaders?.request.protocol;
	} catch {
		return sessionHeaders?.request.protocol;
	}
}

// this and loginWithSession() are not async, because bind(), which every request calls, is several times slower on those
function updateSession(this: SessionState, updatedSession) {
	const { request, sessionHeaders, pendingPrincipal, signingIn } = this;
	this.pendingPrincipal = this.signingIn = undefined;
	const setsUser = Object.hasOwn(updatedSession, 'user');
	// trust in the transport must not become a cookie that works from anywhere else
	const actingUser = signingIn ?? request.user;
	if (
		isLocalPrincipal(updatedSession.user) ||
		(isLocalPrincipal(actingUser) && updatedSession.user === actingUser.username)
	)
		delete updatedSession.user;
	const values = { ...updatedSession }; // the app can change its object before the write
	if (!values.user && !pendingPrincipal) {
		// at once and for good, so that no spread of request.session names the user again, even if this update fails
		delete request.session.user;
		this.signOut = {};
	}
	const { signOut } = this;
	const store = async () => {
		const { sessionId } = this;
		const headers = sessionHeaders?.headers;
		let signsIn: boolean;
		try {
			signsIn = await storeSession.call(this, updatedSession, values, { setsUser, pendingPrincipal, signingIn });
		} catch (error) {
			// the earlier session is still the stored one, so the browser keeps its cookie
			if (sessionHeaders) sessionHeaders.headers = headers;
			request.session.id = sessionId; // the update can be `request.session` itself
			throw error;
		}
		const { session } = request;
		// a later update spreads request.session, so it must carry the user that this one stored, and nothing from a session
		// that this one replaced
		if (signsIn) {
			for (const key of Object.keys(session)) if (typeof session[key] !== 'function') delete session[key];
			Object.assign(session, values, { update: session.update });
		}
		if (values.user === undefined || this.signOut !== signOut) delete session.user;
		else session.user = values.user;
		session.id = this.sessionId;
	};
	// in the order of the calls, so that each goes by what the ones before it have stored
	const stored = this.updates ? this.updates.then(store) : store();
	const settled: Promise<void> = stored
		.catch(() => {})
		.then(() => {
			if (this.updates === settled) this.updates = undefined;
		});
	this.updates = settled;
	return stored.then(); // a promise of its own, so that a failure that nobody handles is still logged
}

/** Resolves to whether the update signed someone in. */
async function storeSession(this: SessionState, updatedSession, values, { setsUser, pendingPrincipal, signingIn }) {
	const { sessionId, sessionUser, sessionHeaders, host, origin } = this;
	const signsIn = Boolean(pendingPrincipal || (values.user && (signingIn || values.user !== sessionUser)));
	if (signsIn && !canSendCookie(this)) throw new ClientError(AUTHENTICATION_ERROR_MSGS.SESSION_NEEDS_COOKIE);
	const startsSession = signsIn || !sessionId;
	let id = sessionId;
	if (startsSession) id = pendingPrincipal ? pendingPrincipal.id.slice(PRINCIPAL_ROW_PREFIX.length) : uuid();
	updatedSession.id = values.id = id;
	const addedHeaders = new Headers(sessionHeaders?.headers);
	const expires = env.get(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES);
	const useSecure =
		protocolOf(this) === 'https' ||
		host?.startsWith('localhost:') ||
		host?.startsWith('127.0.0.1:') ||
		host?.startsWith('::1');
	if (startsSession) {
		const domains = env.get(CONFIG_PARAMS.AUTHENTICATION_COOKIE_DOMAINS);
		const expiresString = expires ? new Date(Date.now() + convertToMS(expires)).toUTCString() : DEFAULT_COOKIE_EXPIRES;
		const domain =
			host &&
			domains?.find((domain) => {
				// find a domain that matches the host header
				// the configured cookie domain starts with a dot, that indicates a wildcard, so we need to remove it
				if (domain.startsWith('.')) domain = domain.slice(1);
				// host can have a port, so we need to remove it because we are comparing domain names
				const portStart = host.indexOf(':');
				const hostname = portStart !== -1 ? host.slice(0, portStart) : host;
				return hostname === domain || hostname.endsWith(`.${domain}`);
			});
		// "Secure" can work with localhost/127.0.0.1 in certain browsers.
		// https://github.com/httpwg/http-extensions/issues/2605
		let cookie = `${sessionCookiePrefix(origin)}${id}; Path=/; Expires=${expiresString}; HttpOnly`;
		if (domain) {
			cookie += `; Domain=${domain}`;
		}

		if (useSecure) {
			cookie += `; SameSite=None; Secure`;
		}
		addedHeaders.set('Set-Cookie', cookie);
		if (signsIn) addedHeaders.set('Cache-Control', 'private');
	}
	if (useSecure) {
		// Indicate that we have successfully updated a session
		// We make sure this is allowed by CORS so that a client can determine if it has
		// a valid cookie-authenticated session (studio needs this)
		if (origin) addedHeaders.set('Access-Control-Expose-Headers', 'X-Hdb-Session');
		addedHeaders.set('X-Hdb-Session', 'Secure');
	}
	let providerExpiresAt = signsIn
		? pendingPrincipal?.identityPrincipal.authExpiresAt * 1000 || undefined
		: this.providerExpiresAt;
	let expiresAt = expires ? Date.now() + convertToMS(expires) : undefined;
	let signsOut = false;
	if (isProviderSessionId(id)) {
		// setting `user`, to null included, ends a provider session even through a spread
		if (setsUser) {
			signsOut = true;
			providerExpiresAt = undefined;
		} else if (providerExpiresAt !== undefined) expiresAt = Math.min(expiresAt ?? providerExpiresAt, providerExpiresAt);
	}
	const endingSession = signsIn ? sessionId : undefined;
	// the row of a session that was signed out says so from then on, because the choice between two cookies goes by it
	let signedOut = signsOut || (!signsIn && sessionUser !== undefined && !values.user);
	let knownUser = signedOut ? null : values.user;
	// before the write, because the response of code that does not wait for it can leave first
	if (sessionHeaders) sessionHeaders.headers = addedHeaders;
	const sessions = getSessionTable();
	let timestamp: number | undefined;
	// not for a session that never had a user, because no other request can have signed that out
	if (!signsIn && (sessionUser !== undefined || isProviderSessionId(id))) {
		const read: { lastModified?: number } = {};
		const startedAt = Date.now(); // not after the read: a pause there could make this update newer than a sign-out
		const stored = await sessions.get(id, read);
		if (!stored || stored.user !== sessionUser) {
			// another request has signed that user out or in, so no copy of the session from before counts, now or later
			if (values.user || !setsUser) knownUser = sessionUser ?? null; // a provider session names none
			delete values.user;
			signedOut = stored?.user === null;
		}
		if (stored?.user === null) signsOut = false; // the principal has gone with the sign-out
		if (stored && (!signedOut || stored.user === null)) {
			// Dated just after the row it goes by: a sign-out or sign-in stored since then is newer, so that storage drops this
			// update. With one of the smallest steps for each millisecond since that row, the later of two overlapping updates
			// wins. No more than one while the system clock is behind the versions: those of other writes do the same then.
			const { lastModified } = read;
			const step = timestampAbove(lastModified) - lastModified;
			timestamp = lastModified + Math.max(Math.floor(startedAt - lastModified) + 1, 1) * step;
		}
	}
	const row = signedOut ? { ...values, user: null } : values;
	if (pendingPrincipal || endingSession || signsOut) {
		// one transaction, so no failure or crash leaves an ended session signed in or a new one half stored
		await transaction({}, async (txn) => {
			const inTransaction = { transaction: txn };
			// first what can fail to encode, because LMDB does not undo the writes before that
			if (pendingPrincipal) await sessions.put(pendingPrincipal, { expiresAt: providerExpiresAt, transaction: txn });
			await sessions.put(row, { expiresAt, transaction: txn });
			if (signsOut) await sessions.delete(PRINCIPAL_ROW_PREFIX + id, inTransaction);
			if (endingSession) {
				if (isProviderSessionId(endingSession))
					await sessions.delete(PRINCIPAL_ROW_PREFIX + endingSession, inTransaction);
				await sessions.delete(endingSession, inTransaction);
			}
		});
	} else await sessions.put(row, { expiresAt, timestamp });
	this.sessionId = id;
	this.sessionUser = knownUser;
	this.providerExpiresAt = providerExpiresAt;
	return signsIn;
}

async function startProviderSession(this: SessionState, user: ProviderPrincipal) {
	const identityPrincipal = storedProviderPrincipal(user);
	// it ends with its token or its cookie, whichever is first; its principal row records when, so no write to its
	// session row extends it
	const expires = env.get(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES);
	const tokenExpiresAt = identityPrincipal.authExpiresAt * 1000;
	const endsAt = expires ? Math.min(tokenExpiresAt, Date.now() + convertToMS(expires)) : tokenExpiresAt;
	identityPrincipal.authExpiresAt = Math.floor(endsAt / 1000);
	this.pendingPrincipal = { id: PRINCIPAL_ROW_PREFIX + PROVIDER_SESSION_PREFIX + uuid(), identityPrincipal };
	await updateSession.call(this, {});
	return identityPrincipal;
}

function loginWithSession(this: SessionState, username: string, password?: string, token?: string) {
	const login = performLogin.call(this, username, password, token);
	const settled: Promise<void> = Promise.allSettled([this.logins, login]).then(() => {
		if (this.logins === settled) this.logins = undefined;
	});
	this.logins = settled;
	return login.then(); // as in updateSession()
}

async function performLogin(this: SessionState, username: string, password?: string, token?: string): Promise<void> {
	const request = this.request;
	const providerPayload = token ? decodeProviderToken(token) : undefined;
	let user: any;
	if (providerPayload) {
		// as for its Bearer use, the operations port admits no identity-provider principal
		if (request.isOperationsServer) {
			throw credentialRejectionError(AUTHENTICATION_ERROR_MSGS.GENERIC_AUTH_FAIL, HTTP_STATUS_CODES.UNAUTHORIZED);
		}
		user = await authenticateProviderToken(token, providerPayload);
	} else if (token) user = await validateLoginToken(token);
	else user = await server.authenticateUser(username, password, request);
	while (this.updates) await this.updates; // the session is then stored at once, so the check below holds for it
	// a session is of no use without its cookie, so only the connection signs in
	if (!canSendCookie(this)) {
		request.user = user;
		return;
	}
	if (providerPayload) {
		// signed in only once its session is stored, as the principal its cookie will rebuild, with the session's end
		const stored = await startProviderSession.call(this, user);
		request.user = principalFromStored(stored) ?? user;
		return;
	}
	this.signingIn = user;
	// a login whose session was not stored has not signed anyone in
	await request.session.update({ user: user && (user.getId?.() ?? user.username) });
	request.user = user;
}

let started = false;
export function handleApplication(scope: import('../components/Scope.ts').Scope) {
	if (started) return;
	started = true;
	const { port, securePort }: any = scope.options.getAll() as { port?: number; securePort?: number };
	const httpOpts = port || securePort ? ({ port, securePort } as any) : ({ port: 'all' } as any);
	httpOpts.name = 'authentication';
	scope.server.http(authentication, httpOpts);
}

// operations
export async function login(loginObject) {
	if (!loginObject.baseRequest?.login) throw new Error('No session for login');
	await loginObject.baseRequest.login(loginObject.username, loginObject.password ?? '', loginObject.token);
	return 'Login successful';
}

export async function logout(logoutObject) {
	if (!logoutObject.baseRequest.session) throw new Error('No session for logout');
	await logoutObject.baseRequest.session.update({ user: null });
	return 'Logout successful';
}
