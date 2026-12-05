import { ClientError } from '../utility/errors/hdbError.ts';
import { credentialRejectionError, isCredentialRejection, rejectingValidatorMetadata } from './credentialRejection.ts';
import { serializeMessage, findBestSerializer } from '../server/serverHelpers/contentTypes.ts';
import { Headers } from '../server/serverHelpers/Headers.ts';

export { isCredentialRejection, markCredentialRejection, credentialRejectionError } from './credentialRejection.ts';

const DEFERRED_CREDENTIAL_REJECTION = Symbol('harper.deferredCredentialRejection');

export type DeferredCredentialRejection = {
	readonly status: number;
	readonly message: string;
	readonly strategy: string;
	readonly validatorResourceMetadata?: string | null;
};

const CREDENTIAL_REJECTION_STATUS = 401;

/**
 * Records that this request presented a credential Harper rejected, without deciding the request.
 * The caller leaves `request.user` unset and the inbound `Authorization` header untouched.
 *
 * The immutable, non-enumerable descriptor prevents downstream middleware from clearing it and
 * keeps it out of request copies and serialization.
 */
export function deferCredentialRejection(request: any, error: { message?: string }, strategy: string): void {
	if (getDeferredCredentialRejection(request)) return;
	const validatorResourceMetadata = rejectingValidatorMetadata(request, error);
	const deferred: DeferredCredentialRejection = Object.freeze({
		status: CREDENTIAL_REJECTION_STATUS,
		message: error?.message ?? 'Unauthorized',
		strategy,
		...(validatorResourceMetadata === undefined ? {} : { validatorResourceMetadata }),
	});
	Object.defineProperty(request, DEFERRED_CREDENTIAL_REJECTION, {
		value: deferred,
		enumerable: false,
		configurable: false,
		writable: false,
	});
}

export function getDeferredCredentialRejection(request: any): DeferredCredentialRejection | undefined {
	return request?.[DEFERRED_CREDENTIAL_REJECTION];
}

/**
 * The `WWW-Authenticate` value for a 401 Harper renders on the application port (RFC 9110 §15.5.2).
 * A Bearer credential gets a Bearer challenge, which browsers do not answer with a credential dialog,
 * and `invalid_token` only when the token itself was rejected rather than its verification failing
 * (RFC 6750 §3.1).
 */
export function authenticationChallenge(scheme?: string, credentialRejected = false): string {
	if (scheme === 'Bearer')
		return credentialRejected ? 'Bearer realm="Harper", error="invalid_token"' : 'Bearer realm="Harper"';
	return 'Basic realm="Harper"';
}

export function credentialRejectionResponse(
	request: any,
	status: number,
	message: string,
	strategy: string,
	credentialRejected: boolean
): { status: number; headers: Headers; body: string | Buffer } {
	const contentType = (request?.headers ? findBestSerializer(request).type : undefined) ?? 'application/json';
	const headers = new Headers({ 'Content-Type': contentType });
	if (!request?.isOperationsServer)
		headers.set('WWW-Authenticate', authenticationChallenge(strategy, credentialRejected));
	return { status, headers, body: serializeMessage({ error: message }, request) as string | Buffer };
}

/**
 * The response an owning layer returns once it has established Harper owns the route: exactly the
 * descriptor `security/auth.ts` returns in-line, so immediate and deferred rejection share a wire
 * contract.
 *
 * Owner-specific error mapping must not run first. REST renders a thrown error as an RFC 9457
 * Problem Details document and GraphQL as `{errors:[…]}` rather than authentication's negotiated
 * `{error: message}` response. `security/auth.ts` leaves a settled rejection's status and headers
 * alone, so it stays identical to the in-line 401.
 *
 * Returns `undefined` when nothing was deferred, so a caller can `return settled ?? …` inline.
 */
export function settleDeferredCredentialRejection(
	request: any
): { status: number; headers: Headers; body: string | Buffer } | undefined {
	const deferred = getDeferredCredentialRejection(request);
	if (!deferred) return undefined;
	return credentialRejectionResponse(request, deferred.status, deferred.message, deferred.strategy, true);
}

const OWNED_CHALLENGE = Symbol('harper.ownedAuthenticationChallenge');

/**
 * Marks a 401 whose route set the challenge it means, so `security/auth.ts` neither replaces its
 * `WWW-Authenticate` nor turns it into a login redirect. Opt-in per response: an unmarked route 401 is
 * rewritten as before.
 */
export function ownAuthenticationChallenge<R extends object>(response: R): R {
	Object.defineProperty(response, OWNED_CHALLENGE, { value: true, enumerable: false, configurable: true });
	return response;
}

export function ownsAuthenticationChallenge(response: unknown): boolean {
	return (response as Record<symbol, unknown> | null | undefined)?.[OWNED_CHALLENGE] === true;
}

const CHALLENGE = Symbol('harper.authenticationChallenge');

function carryChallenge<E>(error: E, challenge: string): E {
	Object.defineProperty(error, CHALLENGE, { value: challenge, enumerable: false, configurable: true });
	return error;
}

/**
 * The error a Fastify route owner passes to `next` to settle a deferred rejection. It carries the
 * deferred strategy's challenge, which the presented `Authorization` header can misstate (an mTLS
 * rejection never evaluated the Bearer header beside it).
 */
export function deferredCredentialRejectionError(request: any): ClientError | undefined {
	const deferred = getDeferredCredentialRejection(request);
	if (!deferred) return undefined;
	return carryChallenge(
		credentialRejectionError(deferred.message, deferred.status),
		authenticationChallenge(deferred.strategy, true)
	);
}

export function bearerTokenRejection<E>(error: E): E {
	return isCredentialRejection(error) ? carryChallenge(error, authenticationChallenge('Bearer', true)) : error;
}

// Only an error that recorded what was rejected claims `invalid_token`: a tagged rejection of something
// else (a body password) says nothing about the presented token.
export function authenticationChallengeForError(error: any, presentedScheme?: string): string {
	return error?.[CHALLENGE] ?? authenticationChallenge(presentedScheme);
}

const REJECTED_IN_PLACE = Symbol('harper.authenticationRejectedInPlace');

/**
 * Records an authentication decision the middleware answered in place, with the client-safe message
 * the HTTP response carries. A WebSocket or MQTT upgrade only awaits the chain and never reads its
 * resolved value, so a returned 401 is invisible to it; without this record such an upgrade would
 * continue with no principal on a fault that failed the equivalent HTTP request closed.
 */
export type InPlaceRejectionCause = 'credentials' | 'certificate' | 'internal';

export function markAuthenticationRejectedInPlace(
	request: any,
	status: number,
	message: string,
	cause: InPlaceRejectionCause = 'credentials'
): void {
	if (request?.[REJECTED_IN_PLACE]) return;
	Object.defineProperty(request, REJECTED_IN_PLACE, {
		value: Object.freeze({ status, message, cause }),
		enumerable: false,
		configurable: false,
		writable: false,
	});
}

export function getAuthenticationRejectedInPlace(
	request: any
): { status: number; message: string; cause: InPlaceRejectionCause } | undefined {
	return request?.[REJECTED_IN_PLACE];
}

export function assertNoDeferredCredentialRejection(request: any): void {
	const rejected = getDeferredCredentialRejection(request) ?? getAuthenticationRejectedInPlace(request);
	if (rejected) throw new ClientError(rejected.message, rejected.status);
}
