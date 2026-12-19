'use strict';

// An object store double for the archive-destination suites and the export integration test: the S3
// multipart API (path-style) and Azure's staged blocks, each request's signature verified as it arrives.
// `.cjs` so mocha's `*.js` globs do not collect it as a suite.
const { createHash } = require('node:crypto');
const { verifySharedKey, verifySigV4 } = require('../archiveSources/archiveSourceFixtures.cjs');

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.once('end', () => resolve(Buffer.concat(chunks)));
		req.once('error', reject);
	});
}

function splitTarget(url) {
	const queryIndex = url.indexOf('?');
	const path = queryIndex === -1 ? url : url.slice(0, queryIndex);
	return { path, query: new URLSearchParams(queryIndex === -1 ? '' : url.slice(queryIndex + 1)) };
}

const etagOf = (body) => `"${createHash('md5').update(body).digest('hex')}"`;

/**
 * `s3` is `{ secretAccessKey, region }`; `azure` is `{ account, accountKey?, sas? }` (a request is admitted
 * by a Shared Key signature when it carries one, else by `sas` in its query). `state.objects` holds what
 * was completed, keyed by request path; `state.uploads` the S3 uploads still open; `state.blocks` Azure's
 * uncommitted blocks. `state.intercept(req, body)` may answer a request itself by returning a status code
 * (or `[status, errorCode]`, `'empty'` for a 200 with no body, or `'destroy'` to drop the connection).
 */
function objectStoreHandler({ s3, azure }) {
	const state = {
		objects: new Map(),
		uploads: new Map(),
		blocks: new Map(),
		aborted: [],
		rejected: [],
		intercept: undefined,
		// an S3-compatible store that predates conditional writes
		ignoresPreconditions: false,
		nextUploadId: 1,
	};
	const reject = (req, res, status, reason) => {
		state.rejected.push(`${req.method} ${req.url}: ${reason}`);
		// a body that echoes a secret-shaped string: no failure may repeat it
		res.writeHead(status, { 'content-type': 'application/xml', 'x-ms-error-code': reason });
		res.end(`<Error><Code>${reason}</Code><Message>STORE-ERROR-BODY-never-reported ${req.url}</Message></Error>`);
	};

	async function handleS3(req, res, body) {
		const failure = verifySigV4(req, s3);
		if (failure) return reject(req, res, 403, failure);
		const declared = req.headers['x-amz-content-sha256'];
		if (declared !== 'UNSIGNED-PAYLOAD' && declared !== createHash('sha256').update(body).digest('hex')) {
			return reject(req, res, 400, 'XAmzContentSHA256Mismatch');
		}
		const { path, query } = splitTarget(req.url);
		const uploadId = query.get('uploadId');
		if (req.method === 'GET' || req.method === 'HEAD') {
			const object = state.objects.get(path);
			if (!object) {
				// an absent object is an answer, not a refused request
				res.writeHead(404, { 'content-type': 'application/xml' });
				return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined);
			}
			res.writeHead(200, { 'content-length': object.body.length });
			return res.end(req.method === 'GET' ? object.body : undefined);
		}
		if (req.method === 'POST' && query.has('uploads')) {
			const id = `upload-${state.nextUploadId++}`;
			state.uploads.set(id, { path, parts: new Map(), headers: { ...req.headers } });
			res.writeHead(200, { 'content-type': 'application/xml' });
			return res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
		}
		const upload = state.uploads.get(uploadId);
		if (!upload || upload.path !== path) return reject(req, res, 404, 'NoSuchUpload');
		if (req.method === 'PUT' && query.has('partNumber')) {
			upload.parts.set(Number(query.get('partNumber')), body);
			res.writeHead(200, { etag: etagOf(body) });
			return res.end();
		}
		if (req.method === 'DELETE') {
			state.uploads.delete(uploadId);
			state.aborted.push(uploadId);
			res.writeHead(204);
			return res.end();
		}
		if (req.method === 'POST') {
			const listed = [...body.toString().matchAll(/<Part>(.*?)<\/Part>/gs)].map(([, part]) => ({
				number: Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(part)?.[1]),
				etag: /<ETag>(.*?)<\/ETag>/.exec(part)?.[1].replace(/&quot;/g, '"'),
			}));
			const parts = [];
			for (const [index, { number, etag }] of listed.entries()) {
				const part = upload.parts.get(number);
				if (number !== index + 1 || !part || etagOf(part) !== etag) return reject(req, res, 400, 'InvalidPart');
				parts.push(part);
			}
			if (parts.length !== upload.parts.size) return reject(req, res, 400, 'InvalidPart');
			if (req.headers['if-none-match'] === '*' && state.objects.has(path) && !state.ignoresPreconditions) {
				return reject(req, res, 412, 'PreconditionFailed');
			}
			state.uploads.delete(uploadId);
			state.objects.set(path, { body: Buffer.concat(parts), parts: parts.length, headers: upload.headers });
			res.writeHead(200, { 'content-type': 'application/xml' });
			return res.end(`<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>`);
		}
		return reject(req, res, 405, 'MethodNotAllowed');
	}

	async function handleAzure(req, res, body) {
		const { path, query } = splitTarget(req.url);
		if (req.headers.authorization) {
			const failure = verifySharedKey(req, azure);
			if (failure) return reject(req, res, 403, failure);
		} else if (!azure.sas || !req.url.endsWith(azure.sas)) return reject(req, res, 403, 'AuthenticationFailed');
		if (req.method === 'GET') {
			const object = state.objects.get(path);
			if (!object) return reject(req, res, 404, 'BlobNotFound');
			res.writeHead(200, { 'content-length': object.body.length });
			return res.end(object.body);
		}
		if (req.method !== 'PUT') return reject(req, res, 405, 'UnsupportedHttpVerb');
		if (Number(req.headers['content-length']) !== body.length) return reject(req, res, 400, 'InvalidHeaderValue');
		if (query.get('comp') === 'block') {
			let blocks = state.blocks.get(path);
			if (!blocks) state.blocks.set(path, (blocks = new Map()));
			blocks.set(query.get('blockid'), body);
			res.writeHead(201);
			return res.end();
		}
		if (query.get('comp') === 'blocklist') {
			const blocks = state.blocks.get(path) ?? new Map();
			const ids = [...body.toString().matchAll(/<Latest>(.*?)<\/Latest>/g)].map(([, id]) => id);
			if (ids.some((id) => !blocks.has(id))) return reject(req, res, 400, 'InvalidBlockList');
			if (req.headers['if-none-match'] === '*' && state.objects.has(path)) {
				return reject(req, res, 409, 'BlobAlreadyExists');
			}
			state.blocks.delete(path);
			state.objects.set(path, {
				body: Buffer.concat(ids.map((id) => blocks.get(id))),
				parts: ids.length,
				headers: { ...req.headers },
			});
			res.writeHead(201);
			return res.end();
		}
		return reject(req, res, 400, 'InvalidQueryParameterValue');
	}

	const handler = async (req, res) => {
		try {
			const body = await readBody(req);
			const intercepted = await state.intercept?.(req, body);
			if (intercepted === 'destroy') return req.socket.destroy();
			if (typeof intercepted === 'number') return reject(req, res, intercepted, 'Intercepted');
			if (Array.isArray(intercepted)) return reject(req, res, ...intercepted);
			if (intercepted === 'empty' || intercepted === 'found') return res.writeHead(200).end();
			const host = String(req.headers.host);
			if (host.startsWith(`${azure.account}.blob.`)) return await handleAzure(req, res, body);
			return await handleS3(req, res, body);
		} catch (error) {
			if (!res.headersSent) reject(req, res, 500, `double: ${error.message}`);
		}
	};
	return { handler, state };
}

module.exports = { objectStoreHandler };
