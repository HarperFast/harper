import { ClientError, ServerError } from '../../utility/errors/hdbError.ts';
import { requireAwsSdk } from '../../utility/AWS/awsSdkLoader.ts';
import { HttpsGetError } from '../../utility/httpsGet.ts';
import { failureFacts, scrubbed } from '../archiveSources/feed.ts';
import {
	describeS3Location,
	parseS3Location,
	persistedS3Location,
	s3Client,
	s3LocationFromCli,
	type S3Location,
	type S3Transport,
} from '../archiveSources/s3.ts';
import { requireString } from '../archiveSources/spec.ts';
import type { ArchiveDestinationAdapter } from './types.ts';
import { ALREADY_EXISTS, exportPolicy, requireOverwrite } from './upload.ts';

interface S3DestinationSpec extends S3Location {
	overwrite: boolean;
	serverSideEncryption?: string;
	kmsKeyId?: string;
}

const ENCRYPTIONS = ['AES256', 'aws:kms'];
const OWN_FIELDS = ['overwrite', 'server_side_encryption', 'kms_key_id'];

/**
 * An object in Amazon S3 or an S3-compatible store, written as a multipart upload: nothing is readable at
 * the key until the completion, and without `overwrite` the completion is refused when the key is taken.
 */
export const s3Destination: ArchiveDestinationAdapter<S3DestinationSpec> = {
	type: 's3',
	parse(raw) {
		const { location, complete } = parseS3Location(raw, 'destination', OWN_FIELDS);
		const overwrite = requireOverwrite(raw.overwrite);
		const serverSideEncryption =
			raw.server_side_encryption === undefined
				? undefined
				: requireString(raw.server_side_encryption, 'destination.server_side_encryption');
		if (serverSideEncryption !== undefined && !ENCRYPTIONS.includes(serverSideEncryption)) {
			throw new ClientError(`'destination.server_side_encryption' must be one of 'AES256', 'aws:kms'`);
		}
		const kmsKeyId = raw.kms_key_id === undefined ? undefined : requireString(raw.kms_key_id, 'destination.kms_key_id');
		if (kmsKeyId !== undefined && serverSideEncryption !== 'aws:kms') {
			throw new ClientError(`'destination.kms_key_id' needs 'destination.server_side_encryption' to be 'aws:kms'`);
		}
		for (const field of OWN_FIELDS) if (raw[field] !== undefined) complete[field] = raw[field];
		return {
			spec: { ...location, overwrite, serverSideEncryption, kmsKeyId },
			transient: { destination: complete },
		};
	},
	persisted(spec) {
		const persisted = persistedS3Location(spec);
		if (spec.overwrite) persisted.overwrite = true;
		if (spec.serverSideEncryption) persisted.server_side_encryption = spec.serverSideEncryption;
		if (spec.kmsKeyId) persisted.kms_key_id = spec.kmsKeyId;
		return persisted;
	},
	describe: describeS3Location,
	async begin(spec, scope) {
		const sdk = requireAwsSdk('@aws-sdk/client-s3');
		const transport: S3Transport = { scope, allowPrivateNetworks: exportPolicy().allowPrivateNetworks };
		const client = s3Client(sdk, spec, transport, {
			// no checksum header or trailer an S3-compatible store may refuse; each part's signed hash stays
			requestChecksumCalculation: 'WHEN_REQUIRED',
			responseChecksumValidation: 'WHEN_REQUIRED',
		});
		const object = { Bucket: spec.bucket, Key: spec.key };
		const created = await client.send(
			new sdk.CreateMultipartUploadCommand({
				...object,
				ServerSideEncryption: spec.serverSideEncryption,
				SSEKMSKeyId: spec.kmsKeyId,
			})
		);
		const uploadId = created.UploadId;
		if (typeof uploadId !== 'string' || uploadId.length === 0) throw new HttpsGetError('STORE_ERROR');
		const parts: { PartNumber: number; ETag: string }[] = [];
		return {
			async putPart(partNumber, body) {
				transport.onBodyProgress = () => scope.touch();
				const sent = await client.send(
					new sdk.UploadPartCommand({ ...object, UploadId: uploadId, PartNumber: partNumber, Body: body })
				);
				if (typeof sent.ETag !== 'string') throw new HttpsGetError('STORE_ERROR');
				parts[partNumber - 1] = { PartNumber: partNumber, ETag: sent.ETag };
			},
			async complete() {
				transport.onBodyProgress = undefined;
				if (!spec.overwrite) {
					// an SDK that predates conditional writes would drop the header and replace the object
					transport.inspect = (request) => {
						const conditional = Object.entries(request.headers).some(
							([name, value]) => name.toLowerCase() === 'if-none-match' && value === '*'
						);
						if (!conditional) {
							throw scrubbed(
								new ServerError(
									`The installed @aws-sdk/client-s3 cannot refuse to replace an existing object; upgrade it, or send 'overwrite': true in the destination`,
									501
								)
							);
						}
					};
				}
				try {
					await client.send(
						new sdk.CompleteMultipartUploadCommand({
							...object,
							UploadId: uploadId,
							MultipartUpload: { Parts: parts },
							...(spec.overwrite ? {} : { IfNoneMatch: '*' }),
						})
					);
				} catch (error) {
					if (!spec.overwrite && failureFacts(error).status === 412) throw new HttpsGetError(ALREADY_EXISTS);
					throw error;
				}
				client.destroy?.();
			},
			async abort(abortScope) {
				transport.scope = abortScope;
				transport.onBodyProgress = undefined;
				transport.inspect = undefined;
				try {
					await client.send(new sdk.AbortMultipartUploadCommand({ ...object, UploadId: uploadId }));
				} catch (error) {
					// already completed or discarded
					if (failureFacts(error).status !== 404) throw error;
				} finally {
					client.destroy?.();
				}
			},
		};
	},
	fromCli(uri, args, env) {
		const destination = s3LocationFromCli(uri, args, env, 'destination', 'HARPER_DESTINATION');
		if (destination) for (const field of OWN_FIELDS) if (args[field] !== undefined) destination[field] = args[field];
		return destination;
	},
};
