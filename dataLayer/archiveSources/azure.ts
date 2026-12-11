import { createHmac } from 'node:crypto';
import { ClientError } from '../../utility/errors/hdbError.ts';
import { declaredLength, httpsGet } from '../../utility/httpsGet.ts';
import { pullPolicy, refuseStatus } from './feed.ts';
import { assertOnlyFields, requireObject, requireString } from './spec.ts';
import type { ArchiveSourceAdapter } from './types.ts';

interface AzureSpec {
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

// encoded as @azure/storage-blob sends it (`$root` as `%24root`), so the signed path is the sent one
export function blobPath(container: string, blob: string): string {
	return `/${encodeURIComponent(container)}/${blob.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Shared Key for a GET with no body, as "Authorize with Shared Key" defines it for the Blob service: the
 * twelve standard header lines (all empty here, `x-ms-date` standing in for Date), the `x-ms-` headers
 * sorted, then `/<account><path>` and the sorted, lowercased query parameters.
 */
export function sharedKeyAuthorization(
	account: string,
	accountKey: string,
	path: string,
	headers: Record<string, string>,
	query: Record<string, string> = {}
): string {
	const canonicalHeaders = Object.keys(headers)
		.map((name) => name.toLowerCase())
		.filter((name) => name.startsWith('x-ms-'))
		.sort()
		.map((name) => {
			const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)![1];
			return `${name}:${value.replace(/\s+/g, ' ').trim()}\n`;
		})
		.join('');
	let canonicalResource = `/${account}${path}`;
	for (const name of Object.keys(query)
		.map((key) => key.toLowerCase())
		.sort()) {
		const value = Object.entries(query).find(([key]) => key.toLowerCase() === name)![1];
		canonicalResource += `\n${name}:${value}`;
	}
	const stringToSign = `GET\n\n\n\n\n\n\n\n\n\n\n\n${canonicalHeaders}${canonicalResource}`;
	const signature = createHmac('sha256', Buffer.from(accountKey, 'base64'))
		.update(stringToSign, 'utf8')
		.digest('base64');
	return `SharedKey ${account}:${signature}`;
}

/** A blob in Azure Blob Storage, read with a SAS token or the account's Shared Key; never an ambient identity. */
export const azureSource: ArchiveSourceAdapter<AzureSpec> = {
	type: 'azure',
	parse(raw) {
		assertOnlyFields(raw, ['type', 'account', 'container', 'blob', 'endpoint_suffix', 'sas', 'credentials']);
		const account = requireString(raw.account, 'source.account', ACCOUNT, '3 to 24 lowercase letters and digits');
		const container = requireString(raw.container, 'source.container', CONTAINER, 'a container name');
		const blob = requireString(raw.blob, 'source.blob');
		if (blob.length > 1024) throw new ClientError(`'source.blob' must be at most 1024 characters`);
		const endpointSuffix =
			raw.endpoint_suffix === undefined
				? DEFAULT_ENDPOINT_SUFFIX
				: requireString(
						raw.endpoint_suffix,
						'source.endpoint_suffix',
						ENDPOINT_SUFFIX,
						'a DNS suffix such as core.windows.net'
					);
		if ((raw.sas === undefined) === (raw.credentials === undefined)) {
			throw new ClientError(`An 'azure' source takes exactly one of 'sas' and 'credentials'`);
		}
		let sas: string | undefined;
		let accountKey: string | undefined;
		if (raw.sas !== undefined) {
			sas = requireString(raw.sas, 'source.sas').replace(/^\?/, '');
			if (!SAS.test(sas)) throw new ClientError(`'source.sas' must be a SAS token, the query string of a SAS URL`);
		} else {
			const credentials = requireObject(raw.credentials, 'source.credentials');
			assertOnlyFields(credentials, ['account_key'], 'source.credentials');
			accountKey = requireString(
				credentials.account_key,
				'source.credentials.account_key',
				BASE64,
				'a base64 account key'
			);
		}
		const source: Record<string, unknown> = { type: 'azure', account, container, blob };
		if (raw.endpoint_suffix !== undefined) source.endpoint_suffix = endpointSuffix;
		if (sas !== undefined) source.sas = sas;
		else source.credentials = { account_key: accountKey };
		return { spec: { account, container, blob, endpointSuffix, sas, accountKey }, transient: { source } };
	},
	persisted({ account, container, blob, endpointSuffix, sas }) {
		const persisted: Record<string, unknown> = {
			type: 'azure',
			account,
			container,
			blob,
			auth: sas === undefined ? 'shared_key' : 'sas',
		};
		if (endpointSuffix !== DEFAULT_ENDPOINT_SUFFIX) persisted.endpoint_suffix = endpointSuffix;
		return persisted;
	},
	describe({ account, container, blob, endpointSuffix }) {
		return `azure://${account}/${container}/${blob}${endpointSuffix === DEFAULT_ENDPOINT_SUFFIX ? '' : ` at ${endpointSuffix}`}`;
	},
	async open(spec, scope) {
		const path = blobPath(spec.container, spec.blob);
		const headers: Record<string, string> = { 'x-ms-version': AZURE_STORAGE_VERSION };
		if (spec.accountKey !== undefined) {
			headers['x-ms-date'] = new Date().toUTCString();
			headers.authorization = sharedKeyAuthorization(spec.account, spec.accountKey, path, headers);
		}
		const response = await httpsGet(
			{
				hostname: `${spec.account}.blob.${spec.endpointSuffix}`,
				path: spec.sas === undefined ? path : `${path}?${spec.sas}`,
				headers,
			},
			{ scope, allowPrivateNetworks: pullPolicy().allowPrivateNetworks, followRedirects: false }
		);
		if (response.statusCode !== 200) return refuseStatus(response.statusCode!, response);
		return { stream: response, contentLength: declaredLength(response.headers) };
	},
	fromCli(uri, args, env) {
		const custom = /^azure:\/\/([^/]+)\/([^/]+)\/(.+)$/.exec(uri);
		const https = /^https:\/\/([a-z0-9]+)\.blob\.([^/?#]+)\/([^/?#]+)\/([^?#]+)$/i.exec(uri);
		// a blob URL with a SAS in its query is a url source; with the credential in the environment, an azure
		// one, but only on an Azure cloud's own suffix, so a stray environment credential never goes elsewhere
		const azureCloudUrl = https !== null && AZURE_CLOUD_SUFFIXES.has(https[2].toLowerCase());
		if (!custom && !(azureCloudUrl && (env.HARPER_SOURCE_ACCOUNT_KEY || env.HARPER_SOURCE_SAS))) return undefined;
		let account: string, container: string, blob: string;
		try {
			const [accountName, containerName, blobName] = custom ? custom.slice(1) : [https![1], https![3], https![4]];
			[account, container, blob] = [accountName, decodeURIComponent(containerName), decodeURIComponent(blobName)];
		} catch {
			throw new ClientError(`source= is not a well-formed Azure blob URL`);
		}
		if (!env.HARPER_SOURCE_ACCOUNT_KEY && !env.HARPER_SOURCE_SAS) {
			throw new ClientError(
				`source=azure:// reads its credential from HARPER_SOURCE_ACCOUNT_KEY or HARPER_SOURCE_SAS; set one`
			);
		}
		if (https && args.endpoint_suffix !== undefined) {
			throw new ClientError(`endpoint_suffix= is for an azure:// source; a blob URL names its own`);
		}
		const source: Record<string, unknown> = { type: 'azure', account, container, blob };
		if (https && https[2].toLowerCase() !== DEFAULT_ENDPOINT_SUFFIX) source.endpoint_suffix = https[2];
		if (custom && args.endpoint_suffix !== undefined) source.endpoint_suffix = args.endpoint_suffix;
		// both set reaches the server as both, which it refuses rather than picking one
		if (env.HARPER_SOURCE_SAS) source.sas = env.HARPER_SOURCE_SAS;
		if (env.HARPER_SOURCE_ACCOUNT_KEY) source.credentials = { account_key: env.HARPER_SOURCE_ACCOUNT_KEY };
		return source;
	},
};
