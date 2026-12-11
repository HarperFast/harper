import type { Readable } from 'node:stream';
import { ClientError } from '../../utility/errors/hdbError.ts';
import { assertAwsSdkInstalled, requireAwsSdk } from '../../utility/AWS/awsSdkLoader.ts';
import { httpsGet, HttpsGetError } from '../../utility/httpsGet.ts';
import { pullPolicy, refuseStatus } from './feed.ts';
import type { AcquisitionScope } from './scope.ts';
import { assertOnlyFields, requireObject, requireString } from './spec.ts';
import type { ArchiveSourceAdapter } from './types.ts';

interface S3Spec {
	bucket: string;
	key: string;
	region: string;
	endpoint?: string;
	credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

const BUCKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const REGION = /^[a-z0-9-]{1,64}$/;

function parseEndpoint(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	const hint = 'an https: URL with no user name, path, query or fragment';
	requireString(value, 'source.endpoint', undefined, hint);
	let url: URL;
	try {
		url = new URL(value as string);
	} catch {
		throw new ClientError(`'source.endpoint' must be ${hint}`);
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
		throw new ClientError(`'source.endpoint' must be ${hint}`);
	}
	return url.origin;
}

// RFC 3986 unreserved characters only, as the SDK's own query builder writes them
function escapeQuery(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function queryString(query: Record<string, string | string[] | null> | undefined): string {
	const parts: string[] = [];
	for (const name of Object.keys(query ?? {}).sort()) {
		const value = query![name];
		if (value == null) parts.push(escapeQuery(name));
		else
			for (const each of Array.isArray(value) ? value : [value])
				parts.push(`${escapeQuery(name)}=${escapeQuery(each)}`);
	}
	return parts.length > 0 ? `?${parts.join('&')}` : '';
}

/**
 * The SDK's transport, structurally (no `@smithy/*` import): the signed request goes out through
 * `httpsGet` byte for byte as signed — the path as the SDK escaped it, never re-parsed, since S3 forbids
 * normalizing it — and follows no redirect, since its headers carry the credential.
 */
function s3RequestHandler(scope: AcquisitionScope, allowPrivateNetworks: boolean) {
	return {
		async handle(request: any) {
			if (request.protocol !== 'https:') throw new HttpsGetError('NOT_HTTPS');
			const hostname = String(request.hostname).replace(/^\[(.*)\]$/, '$1');
			const response = await httpsGet(
				{
					hostname,
					port: request.port ? Number(request.port) : undefined,
					path: request.path + queryString(request.query),
					headers: request.headers,
				},
				{ scope, allowPrivateNetworks, followRedirects: false }
			);
			// refused here, as url and azure refuse it: the SDK's error parsing would see the store's body
			if (response.statusCode !== 200) return refuseStatus(response.statusCode!, response);
			const headers: Record<string, string> = {};
			for (const [name, value] of Object.entries(response.headers)) {
				if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
			}
			return { response: { statusCode: 200, headers, body: response } };
		},
		destroy() {},
	};
}

/** An object in Amazon S3 or an S3-compatible store, read with explicit keys, never the SDK's ambient chain. */
export const s3Source: ArchiveSourceAdapter<S3Spec> = {
	type: 's3',
	parse(raw) {
		assertOnlyFields(raw, ['type', 'bucket', 'key', 'region', 'endpoint', 'credentials']);
		const bucket = requireString(raw.bucket, 'source.bucket', BUCKET, 'a bucket name');
		const key = requireString(raw.key, 'source.key');
		if (Buffer.byteLength(key) > 1024) throw new ClientError(`'source.key' must be at most 1024 bytes`);
		const region = requireString(raw.region, 'source.region', REGION, 'a region name such as us-east-1');
		const endpoint = parseEndpoint(raw.endpoint);
		const credentials = requireObject(raw.credentials, 'source.credentials');
		assertOnlyFields(credentials, ['access_key_id', 'secret_access_key', 'session_token'], 'source.credentials');
		const accessKeyId = requireString(credentials.access_key_id, 'source.credentials.access_key_id');
		const secretAccessKey = requireString(credentials.secret_access_key, 'source.credentials.secret_access_key');
		const sessionToken =
			credentials.session_token === undefined
				? undefined
				: requireString(credentials.session_token, 'source.credentials.session_token');
		// a missing SDK is the request's 501, not a job that fails later; only the job loads it
		assertAwsSdkInstalled('@aws-sdk/client-s3');
		const source: Record<string, unknown> = { type: 's3', bucket, key, region, credentials: { ...credentials } };
		if (endpoint) source.endpoint = endpoint;
		return {
			spec: { bucket, key, region, endpoint, credentials: { accessKeyId, secretAccessKey, sessionToken } },
			transient: { source },
		};
	},
	persisted({ bucket, key, region, endpoint }) {
		return endpoint ? { type: 's3', bucket, key, region, endpoint } : { type: 's3', bucket, key, region };
	},
	describe({ bucket, key, endpoint }) {
		return `s3://${bucket}/${key}${endpoint ? ` at ${endpoint}` : ''}`;
	},
	async open(spec, scope) {
		const { S3Client, GetObjectCommand } = requireAwsSdk('@aws-sdk/client-s3');
		const client = new S3Client({
			region: spec.region,
			// the default comes from the SDK's partition rules (amazonaws.com.cn for cn-*); every endpoint
			// setting is explicit, so AWS_ENDPOINT_URL_S3, AWS_USE_DUALSTACK_ENDPOINT and profiles never apply
			endpoint: spec.endpoint,
			ignoreConfiguredEndpointUrls: true,
			useFipsEndpoint: false,
			useDualstackEndpoint: false,
			forcePathStyle: spec.endpoint !== undefined,
			credentials: spec.credentials,
			maxAttempts: 1,
			requestHandler: s3RequestHandler(scope, pullPolicy().allowPrivateNetworks),
		});
		try {
			const output = await client.send(new GetObjectCommand({ Bucket: spec.bucket, Key: spec.key }));
			const contentLength = Number(output.ContentLength);
			return {
				stream: output.Body as Readable,
				contentLength: Number.isFinite(contentLength) ? contentLength : undefined,
			};
		} finally {
			client.destroy?.();
		}
	},
	fromCli(uri, args, env) {
		const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
		if (!match) return undefined;
		if (!env.HARPER_SOURCE_ACCESS_KEY_ID || !env.HARPER_SOURCE_SECRET_ACCESS_KEY) {
			throw new ClientError(
				`source=s3:// reads its credentials from HARPER_SOURCE_ACCESS_KEY_ID and HARPER_SOURCE_SECRET_ACCESS_KEY; set both`
			);
		}
		const credentials: Record<string, unknown> = {
			access_key_id: env.HARPER_SOURCE_ACCESS_KEY_ID,
			secret_access_key: env.HARPER_SOURCE_SECRET_ACCESS_KEY,
		};
		if (env.HARPER_SOURCE_SESSION_TOKEN) credentials.session_token = env.HARPER_SOURCE_SESSION_TOKEN;
		const source: Record<string, unknown> = {
			type: 's3',
			bucket: match[1],
			key: match[2],
			region: args.region,
			credentials,
		};
		if (args.endpoint !== undefined) source.endpoint = args.endpoint;
		return source;
	},
};
