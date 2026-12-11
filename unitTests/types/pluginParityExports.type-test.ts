/**
 * Asserts the SHIPPED declarations (imported from the build output, so this strict tsconfig checks the
 * declaration surface rather than the repo graph). Run after `npm run build`: npm run test:types
 */

/* eslint-disable @typescript-eslint/no-unused-vars */

import {
	server,
	verifyCertificate,
	credentialRejectionError,
	type PeerCertificate,
	type CertificateVerificationResult,
	type CredentialRejection,
	type DeferredCredentialRejection,
	type AuthenticationRejectedInPlace,
} from '../../dist/index.js';

declare const peerCertificate: PeerCertificate;
const verification: Promise<CertificateVerificationResult> = verifyCertificate(peerCertificate, {
	certificateVerification: { crl: { enabled: true } },
});
verifyCertificate(peerCertificate, true);
verifyCertificate(peerCertificate);
// @ts-expect-error the peer certificate is the TLS socket's object, not PEM text
verifyCertificate('-----BEGIN CERTIFICATE-----');

const tagged: CredentialRejection = credentialRejectionError('Login failed', 401);
const rejected: true = tagged.credentialRejection;
// @ts-expect-error the rejection tag is read-only
tagged.credentialRejection = true;

// the shipped Request declaration, as an http listener receives it
server.http?.((request, next) => {
	const deferred: DeferredCredentialRejection | undefined = request.deferredCredentialRejection;
	const inPlace: AuthenticationRejectedInPlace | undefined = request.authenticationRejectedInPlace;
	// @ts-expect-error authentication owns the record
	request.deferredCredentialRejection = undefined;
	if (deferred) {
		const strategy: string = deferred.strategy;
		// @ts-expect-error the deferred record is immutable
		deferred.status = 403;
	}
	return next(request);
});

// the server.socket admission the verifyCertificate JSDoc describes
const mtls = { required: true, certificateVerification: { crl: { enabled: true } } };
server.socket?.(
	(socket) => {
		if (!('getPeerCertificate' in socket) || !socket.authorized) return socket.destroy();
		socket.on('error', () => {});
		verifyCertificate(socket.getPeerCertificate(true), mtls).catch(() => socket.destroy());
	},
	{ securePort: 6380, mtls }
);
