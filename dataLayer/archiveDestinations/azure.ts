import { randomBytes } from 'node:crypto';
import { HttpsGetError, readBoundedBody } from '../../utility/httpsGet.ts';
import {
	azureBlobRequest,
	azureLocationFromCli,
	describeAzureLocation,
	parseAzureLocation,
	persistedAzureLocation,
	type AzureLocation,
} from '../archiveSources/azure.ts';
import { refuseStatus } from '../archiveSources/feed.ts';
import type { AcquisitionScope } from '../archiveSources/scope.ts';
import type { ArchiveDestinationAdapter } from './types.ts';
import { ALREADY_EXISTS, exportPolicy, requireOverwrite } from './upload.ts';

interface AzureDestinationSpec extends AzureLocation {
	overwrite: boolean;
}

async function send(
	spec: AzureDestinationSpec,
	scope: AcquisitionScope,
	query: Record<string, string>,
	body: Buffer,
	headers: Record<string, string> = {},
	onBodyProgress?: () => void
): Promise<void> {
	const conditional = headers['if-none-match'] === '*';
	const response = await azureBlobRequest(
		spec,
		{ method: 'PUT', query, headers, body },
		{ scope, allowPrivateNetworks: exportPolicy().allowPrivateNetworks, onBodyProgress }
	);
	const status = response.statusCode!;
	// a 409 is also a lease or a blob of another type, which `overwrite` would not get past
	const exists =
		conditional && (status === 412 || (status === 409 && response.headers['x-ms-error-code'] === 'BlobAlreadyExists'));
	if (exists) {
		response.destroy();
		throw new HttpsGetError(ALREADY_EXISTS);
	}
	if (status !== 201) await refuseStatus(status, response);
	await readBoundedBody(response);
}

/**
 * A block blob in Azure Blob Storage, written as staged blocks and one block list: a staged block is
 * never readable, and without `overwrite` the list is refused when the blob exists.
 */
export const azureDestination: ArchiveDestinationAdapter<AzureDestinationSpec> = {
	type: 'azure',
	parse(raw) {
		const { location, complete } = parseAzureLocation(raw, 'destination', ['overwrite']);
		const overwrite = requireOverwrite(raw.overwrite);
		if (raw.overwrite !== undefined) complete.overwrite = overwrite;
		return { spec: { ...location, overwrite }, transient: { destination: complete } };
	},
	persisted(spec) {
		const persisted = persistedAzureLocation(spec);
		if (spec.overwrite) persisted.overwrite = true;
		return persisted;
	},
	describe: describeAzureLocation,
	async begin(spec, scope) {
		// Block ids are scoped to the blob, not to an upload: another writer staging the same blob must
		// not be able to supply a block this list names. Every id of a blob must also be one length.
		const attempt = randomBytes(8).toString('hex');
		const blockIds: string[] = [];
		const blockId = (partNumber: number) =>
			Buffer.from(`${attempt}${String(partNumber).padStart(8, '0')}`).toString('base64');
		return {
			async putPart(partNumber, body) {
				const id = blockId(partNumber);
				await send(spec, scope, { comp: 'block', blockid: id }, body, {}, () => scope.touch());
				blockIds[partNumber - 1] = id;
			},
			async complete() {
				const list = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds
					.map((id) => `<Latest>${id}</Latest>`)
					.join('')}</BlockList>`;
				const headers: Record<string, string> = { 'content-type': 'application/xml' };
				if (!spec.overwrite) headers['if-none-match'] = '*';
				await send(spec, scope, { comp: 'blocklist' }, Buffer.from(list), headers);
			},
			// uncommitted blocks are never readable, and the service removes them a week after the last one
			async abort() {},
		};
	},
	cliArguments: ['endpoint_suffix', 'overwrite'],
	fromCli(uri, args, env) {
		const destination = azureLocationFromCli(uri, args, env, 'destination', 'HARPER_DESTINATION');
		if (destination && args.overwrite !== undefined) destination.overwrite = args.overwrite;
		return destination;
	},
};
