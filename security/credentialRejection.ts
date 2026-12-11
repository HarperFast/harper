import { ClientError } from '../utility/errors/hdbError.ts';

/**
 * An error carrying its own `credentialRejection: true` is a credential Harper, or a `server.getUser`
 * override, rejected, as opposed to an internal fault. Authentication defers a rejection to the route
 * owner and fails an internal fault closed; a 4xx status alone never means rejection.
 */
export interface CredentialRejection {
	readonly credentialRejection: true;
}

export function markCredentialRejection<E extends object>(error: E): E & CredentialRejection {
	Object.defineProperty(error, 'credentialRejection', {
		value: true,
		enumerable: false,
		configurable: false,
		writable: false,
	});
	return error as E & CredentialRejection;
}

export function credentialRejectionError(message: string, statusCode: number): ClientError & CredentialRejection {
	return markCredentialRejection(new ClientError(message, statusCode));
}

// An own data property only: an inherited tag (a polluted prototype) or a getter must not turn an internal
// fault into a deferred rejection that carries its raw message.
export function isCredentialRejection(error: unknown): boolean {
	if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
	try {
		return Object.getOwnPropertyDescriptor(error, 'credentialRejection')?.value === true;
	} catch {
		// a Proxy trap that throws is a fault, not a rejection
		return false;
	}
}

// Keyed by the request, paired with the error: a rejection object can be shared (frozen, module-level) across
// concurrent requests, so a tag on the error itself could name another request's validator.
const rejectingValidatorOf = new WeakMap<object, { error: unknown; resourceMetadata: string | null }>();

/**
 * Records, on a credential rejection a Bearer validator caused, the protected-resource metadata URL that
 * validator declared (`null` when it declared none), so a 401 can point the client at the authorization server
 * that refused it.
 */
export function markRejectingValidator<E>(request: object, error: E, resourceMetadata: string | undefined): E {
	if (isCredentialRejection(error))
		rejectingValidatorOf.set(request, { error, resourceMetadata: resourceMetadata ?? null });
	return error;
}

/** The metadata URL of the validator that raised `error` for `request`, `null` when it declared none, else `undefined`. */
export function rejectingValidatorMetadata(request: unknown, error: unknown): string | null | undefined {
	if (request === null || typeof request !== 'object') return undefined;
	const tagged = rejectingValidatorOf.get(request);
	return tagged && tagged.error === error ? tagged.resourceMetadata : undefined;
}
