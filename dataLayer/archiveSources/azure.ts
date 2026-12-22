import { createHmac } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { ClientError } from '../../utility/errors/hdbError.ts';
import { declaredLength, httpsSend, type HttpsGetOptions } from '../../utility/httpsGet.ts';
import { pullPolicy, refuseStatus } from './feed.ts';
import { assertOnlyFields, requireObject, requireString } from './spec.ts';
import type { ArchiveSourceAdapter } from './types.ts';

/** A blob in Azure Blob Storage, and the SAS token or account key that reaches it. */
export interface AzureLocation {
	account: string;
	container: string;
	blob: string;
	endpointSuffix: string;
	sas?: string;
	accountKey?: string;
}

const AZURE_STORAGE_VERSION = '2023-11-03';
const DEFAULT_ENDPOINT_SUFFIX = 'core.windows.net';
const AZURE_CLOUD_SUFFIXES = new Set([DEFAULT_ENDPOINT_SUFFIX, 'core.chinacloudapi.cn', 'core.usgovcloudapi.net']);
const ACCOUNT = /^[a-z0-9]{3,24}$/;
const CONTAINER = /^(?:\$root|[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62})$/;
const ENDPOINT_SUFFIX = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
// printable ASCII but `#`: it is sent raw in the request path
const SAS = /^(?!\?)[!-"$-~]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const LOCATION_FIELDS = ['type', 'account', 'container', 'blob', 'endpoint_suffix', 'sas', 'credentials'];
// the header lines of "Authorize with Shared Key" for the Blob service, in the order they are signed
const SIGNED_STANDARD_HEADERS = [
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
];

// encoded as @azure/storage-blob sends it (`$root` as `%24root`), so the signed path is the sent one
export function blobPath(container: string, blob: string): string {
	return `/${encodeURIComponent(container)}/${blob.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Shared Key as "Authorize with Shared Key" defines it for the Blob service: the method, the eleven
 * standard header lines (`x-ms-date` standing in for Date; a zero Content-Length signed as empty), the
 * `x-ms-` headers sorted, then `/<account><path>` and the sorted, lowercased query parameters, each
 * value as it reads once decoded.
 */
export function sharedKeyAuthorization(
	account: string,
	accountKey: string,
	path: string,
	headers: Record<string, string>,
	query: Record<string, string> = {},
	method = 'GET'
): string {
	const sent = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
	const standardHeaders = SIGNED_STANDARD_HEADERS.map((name) => {
		const value = sent.get(name) ?? '';
		return name === 'content-length' && value === '0' ? '' : value;
	}).join('\n');
	const canonicalHeaders = [...sent.keys()]
		.filter((name) => name.startsWith('x-ms-'))
		.sort()
		.map((name) => `${name}:${sent.get(name)!.replace(/\s+/g, ' ').trim()}\n`)
		.join('');
	let canonicalResource = `/${account}${path}`;
	for (const name of Object.keys(query)
		.map((key) => key.toLowerCase())
		.sort()) {
		const value = Object.entries(query).find(([key]) => key.toLowerCase() === name)![1];
		canonicalResource += `\n${name}:${value}`;
	}
	const stringToSign = `${method}\n${standardHeaders}\n${canonicalHeaders}${canonicalResource}`;
	const signature = createHmac('sha256', Buffer.from(accountKey, 'base64'))
		.update(stringToSign, 'utf8')
		.digest('base64');
	return `SharedKey ${account}:${signature}`;
}

/**
 * Reads the fields an `azure` source and an `azure` destination share from `raw`, named `field` in a
 * refusal. `complete` is the object again, normalized and with its credential: never persisted or logged.
 */
export function parseAzureLocation(
	raw: Record<string, unknown>,
	field: string,
	ownFields: readonly string[] = []
): { location: AzureLocation; complete: Record<string, unknown> } {
	assertOnlyFields(raw, [...LOCATION_FIELDS, ...ownFields], field);
	const account = requireString(raw.account, `${field}.account`, ACCOUNT, '3 to 24 lowercase letters and digits');
	const container = requireString(raw.container, `${field}.container`, CONTAINER, 'a container name');
	const blob = requireString(raw.blob, `${field}.blob`);
	if (blob.length > 1024) throw new ClientError(`'${field}.blob' must be at most 1024 characters`);
	const endpointSuffix =
		raw.endpoint_suffix === undefined
			? DEFAULT_ENDPOINT_SUFFIX
			: requireString(
					raw.endpoint_suffix,
					`${field}.endpoint_suffix`,
					ENDPOINT_SUFFIX,
					'a DNS suffix such as core.windows.net'
				);
	if ((raw.sas === undefined) === (raw.credentials === undefined)) {
		throw new ClientError(`An 'azure' ${field} takes exactly one of 'sas' and 'credentials'`);
	}
	let sas: string | undefined;
	let accountKey: string | undefined;
	if (raw.sas !== undefined) {
		sas = requireString(raw.sas, `${field}.sas`).replace(/^\?/, '');
		if (!SAS.test(sas)) throw new ClientError(`'${field}.sas' must be a SAS token, the query string of a SAS URL`);
	} else {
		const credentials = requireObject(raw.credentials, `${field}.credentials`);
		assertOnlyFields(credentials, ['account_key'], `${field}.credentials`);
		accountKey = requireString(
			credentials.account_key,
			`${field}.credentials.account_key`,
			BASE64,
			'a base64 account key'
		);
	}
	const complete: Record<string, unknown> = { type: 'azure', account, container, blob };
	if (raw.endpoint_suffix !== undefined) complete.endpoint_suffix = endpointSuffix;
	if (sas !== undefined) complete.sas = sas;
	else complete.credentials = { account_key: accountKey };
	return { location: { account, container, blob, endpointSuffix, sas, accountKey }, complete };
}

export function persistedAzureLocation({
	account,
	container,
	blob,
	endpointSuffix,
	sas,
}: AzureLocation): Record<string, unknown> {
	const persisted: Record<string, unknown> = {
		type: 'azure',
		account,
		container,
		blob,
		auth: sas === undefined ? 'shared_key' : 'sas',
	};
	if (endpointSuffix !== DEFAULT_ENDPOINT_SUFFIX) persisted.endpoint_suffix = endpointSuffix;
	return persisted;
}

export function describeAzureLocation({ account, container, blob, endpointSuffix }: AzureLocation): string {
	return `azure://${account}/${container}/${blob}${endpointSuffix === DEFAULT_ENDPOINT_SUFFIX ? '' : ` at ${endpointSuffix}`}`;
}

/**
 * One request to the blob, authorized by the location's SAS or Shared Key and never by an ambient
 * identity. `query` values are written as they read; they are percent-encoded here.
 */
export function azureBlobRequest(
	location: AzureLocation,
	request: { method?: string; query?: Record<string, string>; headers?: Record<string, string>; body?: Buffer },
	options: HttpsGetOptions
): Promise<IncomingMessage> {
	const { method = 'GET', query = {}, body } = request;
	const path = blobPath(location.container, location.blob);
	const headers: Record<string, string> = { ...request.headers, 'x-ms-version': AZURE_STORAGE_VERSION };
	if (body !== undefined) headers['content-length'] = String(body.length);
	if (location.accountKey !== undefined) {
		headers['x-ms-date'] = new Date().toUTCString();
		headers.authorization = sharedKeyAuthorization(location.account, location.accountKey, path, headers, query, method);
	}
	const parameters = Object.entries(query).map(([name, value]) => `${name}=${encodeURIComponent(value)}`);
	if (location.sas !== undefined) parameters.push(location.sas);
	return httpsSend(
		{
			hostname: `${location.account}.blob.${location.endpointSuffix}`,
			path: parameters.length > 0 ? `${path}?${parameters.join('&')}` : path,
			headers,
			method,
			body,
		},
		{ ...options, followRedirects: false }
	);
}

/**
 * The location for a CLI `<field>=azure://<account>/<container>/<blob>` or a blob URL on an Azure cloud's
 * own suffix, its credential from `<envPrefix>_*`; undefined when the URI is not one this type takes.
 */
export function azureLocationFromCli(
	uri: string,
	args: Record<string, unknown>,
	env: Record<string, string | undefined>,
	field: string,
	envPrefix: string
): Record<string, unknown> | undefined {
	const accountKey = env[`${envPrefix}_ACCOUNT_KEY`];
	const sas = env[`${envPrefix}_SAS`];
	const custom = /^azure:\/\/([^/]+)\/([^/]+)\/(.+)$/.exec(uri);
	const https = /^https:\/\/([a-z0-9]+)\.blob\.([^/?#]+)\/([^/?#]+)\/([^?#]+)$/i.exec(uri);
	// a blob URL with a SAS in its query is a url source; with the credential in the environment, an azure
	// one, but only on an Azure cloud's own suffix, so a stray environment credential never goes elsewhere
	const azureCloudUrl = https !== null && AZURE_CLOUD_SUFFIXES.has(https[2].toLowerCase());
	if (!custom && !(azureCloudUrl && (accountKey || sas))) return undefined;
	let account: string, container: string, blob: string;
	try {
		const [accountName, containerName, blobName] = custom ? custom.slice(1) : [https![1], https![3], https![4]];
		[account, container, blob] = [accountName, decodeURIComponent(containerName), decodeURIComponent(blobName)];
	} catch {
		throw new ClientError(`${field}= is not a well-formed Azure blob URL`);
	}
	if (!accountKey && !sas) {
		throw new ClientError(
			`${field}=azure:// reads its credential from ${envPrefix}_ACCOUNT_KEY or ${envPrefix}_SAS; set one`
		);
	}
	if (https && args.endpoint_suffix !== undefined) {
		throw new ClientError(`endpoint_suffix= is for an azure:// ${field}; a blob URL names its own`);
	}
	const location: Record<string, unknown> = { type: 'azure', account, container, blob };
	if (https && https[2].toLowerCase() !== DEFAULT_ENDPOINT_SUFFIX) location.endpoint_suffix = https[2];
	if (custom && args.endpoint_suffix !== undefined) location.endpoint_suffix = args.endpoint_suffix;
	// both set reaches the server as both, which it refuses rather than picking one
	if (sas) location.sas = sas;
	if (accountKey) location.credentials = { account_key: accountKey };
	return location;
}

export const azureSource: ArchiveSourceAdapter<AzureLocation> = {
	type: 'azure',
	parse(raw) {
		const { location, complete } = parseAzureLocation(raw, 'source');
		return { spec: location, transient: { source: complete } };
	},
	persisted: persistedAzureLocation,
	describe: describeAzureLocation,
	async open(spec, scope) {
		const response = await azureBlobRequest(
			spec,
			{},
			{ scope, allowPrivateNetworks: pullPolicy().allowPrivateNetworks }
		);
		if (response.statusCode !== 200) return refuseStatus(response.statusCode!, response);
		return { stream: response, contentLength: declaredLength(response.headers) };
	},
	fromCli(uri, args, env) {
		return azureLocationFromCli(uri, args, env, 'source', 'HARPER_SOURCE');
	},
};
