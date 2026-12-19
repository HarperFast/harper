'use strict';

// Shared by the archive-source suites and the integration preload. `.cjs` so mocha's `*.js` globs do not
// collect it as a suite.
const { createHash, createHmac, generateKeyPairSync } = require('node:crypto');
const https = require('node:https');
const forge = require('node-forge');

const TEST_TRANSPORT = Symbol.for('harper.httpsGet.testTransport');
const HOST_NAMES = [
	'localhost',
	'archive.test.invalid',
	'other.test.invalid',
	's3.test.invalid',
	'*.s3.test.invalid',
	// trusted only through the test transport's CA: an S3 source with no endpoint, in the aws-cn partition
	'*.s3.cn-north-1.amazonaws.com.cn',
	'acct.blob.test.invalid',
	'*.blob.test.invalid',
];

let certificate;
/** A self-signed certificate for the test host names and loopback, made once per process. */
function testCertificate() {
	if (certificate) return certificate;
	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const cert = forge.pki.createCertificate();
	cert.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }));
	cert.serialNumber = '01';
	cert.validity.notBefore = new Date(Date.now() - 24 * 3600_000);
	cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 3600_000);
	const attrs = [{ name: 'commonName', value: 'archive.test.invalid' }];
	cert.setSubject(attrs);
	cert.setIssuer(attrs);
	cert.setExtensions([
		{ name: 'basicConstraints', cA: true },
		{
			name: 'subjectAltName',
			altNames: [
				...HOST_NAMES.map((value) => ({ type: 2, value })),
				{ type: 7, ip: '127.0.0.1' },
				{ type: 7, ip: '::1' },
			],
		},
	]);
	cert.sign(forge.pki.privateKeyFromPem(privateKey.export({ type: 'pkcs1', format: 'pem' })), forge.md.sha256.create());
	certificate = { key: privateKey.export({ type: 'pkcs1', format: 'pem' }), cert: forge.pki.certificateToPem(cert) };
	return certificate;
}

/**
 * An HTTPS server on loopback answering with `handler(req, res, state)`. `state` counts connections and
 * records every request (method, raw target, headers, the client certificate it presented).
 */
async function startDouble(handler, { requestCert = false } = {}) {
	const { key, cert } = testCertificate();
	const state = { connections: 0, requests: [] };
	const sockets = new Set();
	const server = https.createServer({ key, cert, requestCert, rejectUnauthorized: false }, (req, res) => {
		const peer = req.socket.getPeerCertificate?.();
		state.requests.push({
			method: req.method,
			url: req.url,
			headers: { ...req.headers },
			clientCertificate: peer && Object.keys(peer).length > 0,
		});
		handler(req, res, state);
	});
	server.on('secureConnection', (socket) => {
		state.connections++;
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
	});
	// a raw TCP accept counts too: a refusal must make no connection at all
	server.on('connection', () => (state.tcpConnections = (state.tcpConnections ?? 0) + 1));
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	return {
		port,
		state,
		server,
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

/**
 * Routes the test host names to `address` and admits `address:port` for each port; a source with no port of
 * its own (Azure) reaches `portless` on `ports[0]`. Returns the restore.
 */
function installTestTransport({
	ports,
	address = '127.0.0.1',
	hosts = HOST_NAMES.filter((name) => !name.startsWith('*')),
	portless = ['acct.blob.test.invalid'],
	extraHosts = {},
}) {
	const saved = globalThis[TEST_TRANSPORT];
	const route = (name) => (portless.includes(name) && ports.length > 0 ? `${address}:${ports[0]}` : address);
	globalThis[TEST_TRANSPORT] = {
		ca: testCertificate().cert,
		hosts: { ...Object.fromEntries(hosts.map((name) => [name, route(name)])), ...extraHosts },
		allow: ports.map((port) => `${address}:${port}`),
	};
	return () => {
		if (saved === undefined) delete globalThis[TEST_TRANSPORT];
		else globalThis[TEST_TRANSPORT] = saved;
	};
}

function rfc3986(value) {
	return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * Verifies AWS Signature Version 4 over the request as it arrived, written from the AWS specification
 * and independent of the SDK: the path exactly as received (S3 does not normalize it), the query decoded
 * and re-encoded in sorted order, the signed headers as received. Returns an error string or undefined.
 */
function verifySigV4(request, { secretAccessKey, region, service = 's3' }) {
	const authorization = request.headers.authorization;
	const match =
		/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(
			authorization ?? ''
		);
	if (!match) return 'no SigV4 Authorization header';
	const [, , date, signedRegion, signedService, signedHeaders, signature] = match;
	if (signedRegion !== region || signedService !== service) return 'wrong credential scope';
	const amzDate = request.headers['x-amz-date'];
	const queryIndex = request.url.indexOf('?');
	const path = queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
	const rawQuery = queryIndex === -1 ? '' : request.url.slice(queryIndex + 1);
	const query = rawQuery
		.split('&')
		.filter(Boolean)
		.map((pair) => {
			const equals = pair.indexOf('=');
			const name = decodeURIComponent(equals === -1 ? pair : pair.slice(0, equals));
			const value = equals === -1 ? '' : decodeURIComponent(pair.slice(equals + 1));
			return [rfc3986(name), rfc3986(value)];
		})
		.sort(([a, aValue], [b, bValue]) => (a < b ? -1 : a > b ? 1 : aValue < bValue ? -1 : aValue > bValue ? 1 : 0))
		.map(([name, value]) => `${name}=${value}`)
		.join('&');
	const headerNames = signedHeaders.split(';');
	const canonicalHeaders = headerNames
		.map(
			(name) =>
				`${name}:${String(request.headers[name] ?? '')
					.trim()
					.replace(/\s+/g, ' ')}\n`
		)
		.join('');
	const canonicalRequest = [
		request.method,
		path,
		query,
		canonicalHeaders,
		signedHeaders,
		request.headers['x-amz-content-sha256'],
	].join('\n');
	const credentialScope = `${date}/${region}/${service}/aws4_request`;
	const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256(canonicalRequest)].join('\n');
	const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), 'aws4_request');
	return hmac(signingKey, stringToSign).toString('hex') === signature ? undefined : 'signature mismatch';
}

/**
 * Verifies an Azure Shared Key header over the request as it arrived, from Microsoft's "Authorize with
 * Shared Key" definition for the Blob service; independent of `azure.ts`'s signer.
 */
function verifySharedKey(request, { account, accountKey }) {
	const authorization = request.headers.authorization ?? '';
	const prefix = `SharedKey ${account}:`;
	if (!authorization.startsWith(prefix)) return 'no Shared Key Authorization header';
	const standard = [
		'content-encoding',
		'content-language',
		'content-length',
		'content-md5',
		'content-type',
		'date',
		'if-modified-since',
		'if-match',
		'if-none-match',
		'if-unmodified-since',
		'range',
	].map((name) => request.headers[name] ?? '');
	const msHeaders = Object.keys(request.headers)
		.filter((name) => name.startsWith('x-ms-'))
		.sort()
		.map((name) => `${name}:${request.headers[name]}\n`)
		.join('');
	const queryIndex = request.url.indexOf('?');
	const path = queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
	const query = [...new URLSearchParams(queryIndex === -1 ? '' : request.url.slice(queryIndex + 1))]
		.map(([name, value]) => [name.toLowerCase(), value])
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) => `\n${name}:${value}`)
		.join('');
	const stringToSign = `${request.method}\n${standard.join('\n')}\n${msHeaders}/${account}${path}${query}`;
	const expected = createHmac('sha256', Buffer.from(accountKey, 'base64'))
		.update(stringToSign, 'utf8')
		.digest('base64');
	return authorization.slice(prefix.length) === expected ? undefined : 'signature mismatch';
}

module.exports = {
	HOST_NAMES,
	installTestTransport,
	startDouble,
	testCertificate,
	verifySharedKey,
	verifySigV4,
};
