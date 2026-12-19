/**
 * Sends one archive of unknown length to a destination in numbered parts, one at a time, and publishes it
 * only once every byte arrived. See dataLayer/DESIGN.md.
 */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import * as env from '../../utility/environment/environmentManager.ts';
import { BACKUP_EXPORT_TIMEOUTS, CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { ClientError } from '../../utility/errors/hdbError.ts';
import { HttpsGetError } from '../../utility/httpsGet.ts';
import logger from '../../utility/logging/harper_logger.ts';
import { configuredDuration, failureFacts, scrubbed, storeFailure, wasScrubbed } from '../archiveSources/feed.ts';
import { AcquisitionScope, wasSettled } from '../archiveSources/scope.ts';
import type { ArchiveDestinationAdapter, ArchiveUpload } from './types.ts';

const MIB = 1024 * 1024;
/**
 * Part sizes by part number. Both stores cap an upload's part count (S3 at 10,000), so later parts are
 * larger: a part is held in memory whole, and only an archive past 32 GiB pays for more than 16 MiB.
 */
export const PART_TIERS: readonly { throughPart: number; bytes: number }[] = [
	{ throughPart: 2000, bytes: 16 * MIB },
	{ throughPart: 5000, bytes: 64 * MIB },
	{ throughPart: 10000, bytes: 128 * MIB },
];

export function partSizeFor(partNumber: number): number | undefined {
	return PART_TIERS.find(({ throughPart }) => partNumber <= throughPart)?.bytes;
}

export const MAX_ARCHIVE_BYTES = PART_TIERS.reduce(
	(total, { throughPart, bytes }, index) => total + (throughPart - (PART_TIERS[index - 1]?.throughPart ?? 0)) * bytes,
	0
);

const PART_ATTEMPTS = 3;
const RETRY_BASE_MS = 1000;
// a store assembles the parts before it answers a completion, and S3 holds the response open while it does
const COMMIT_TIMEOUT_MS = 15 * 60_000;
const DISCARD_TIMEOUT_MS = 30_000;
const SENDING = 'Sending the archive to';
// a network that failed this time; an address or certificate the policy refused is not sent again
const RETRYABLE_CODES = new Set([
	'ECONNREFUSED',
	'ECONNRESET',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'EAI_AGAIN',
	'EPIPE',
	'ETIMEDOUT',
	'ERR_STREAM_PREMATURE_CLOSE',
]);
/** What an adapter fails with when the destination holds an object it was told not to replace. */
export const ALREADY_EXISTS = 'ALREADY_EXISTS';
const ignore = () => {};

export function requireOverwrite(value: unknown): boolean {
	if (value !== undefined && typeof value !== 'boolean') {
		throw new ClientError(`'destination.overwrite' must be a boolean`);
	}
	return value === true;
}

interface ExportPolicy {
	allowPrivateNetworks: boolean;
	timeoutMs: number;
	idleTimeoutMs: number;
}

export function exportPolicy(): ExportPolicy {
	return {
		allowPrivateNetworks: env.get(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_ALLOWPRIVATENETWORKS) === true,
		timeoutMs: configuredDuration(CONFIG_PARAMS.STORAGE_BACKUPEXPORT_TIMEOUT, BACKUP_EXPORT_TIMEOUTS.timeout),
		idleTimeoutMs: configuredDuration(
			CONFIG_PARAMS.STORAGE_BACKUPEXPORT_IDLETIMEOUT,
			BACKUP_EXPORT_TIMEOUTS.idleTimeout
		),
	};
}

export interface UploadProgress {
	bytes_written: number;
	parts: number;
}

interface UploadOptions {
	timeoutMs: number;
	idleTimeoutMs: number;
	onProgress?: (progress: UploadProgress) => void;
	/** Tests only: the part size schedule, the first retry's delay and the completion's bound. */
	partSize?: (partNumber: number) => number | undefined;
	retryBaseMs?: number;
	commitTimeoutMs?: number;
}

function retryable(error: unknown): boolean {
	const { status, code } = failureFacts(error);
	return status !== undefined ? status >= 500 || status === 429 : RETRYABLE_CODES.has(code!);
}

/** A discard that fails leaves the parts to the store's own expiry; it never replaces the upload's failure. */
async function discard(upload: ArchiveUpload, description: string): Promise<void> {
	const scope = new AcquisitionScope({
		deadline: Date.now() + DISCARD_TIMEOUT_MS,
		idleTimeoutMs: DISCARD_TIMEOUT_MS,
	});
	try {
		await upload.abort(scope);
	} catch (error) {
		const { status, code } = failureFacts(scope.signal.aborted ? scope.signal.reason : error);
		logger.warn(
			`Could not discard the unfinished upload to ${description} (${status === undefined ? code : `HTTP ${status}`}); the store keeps its parts until its own expiry removes them`
		);
	} finally {
		await scope.settle();
	}
}

/**
 * Reads `archive` to its end and sends it through `adapter`, then publishes it. Resolves with the bytes
 * sent and their SHA-256 only once the store confirmed the whole object. On any failure the archive is
 * destroyed, what was sent is discarded, and the rejection is the archive's own error or a failure that
 * carries nothing the store said.
 */
export async function uploadArchive<Spec>(
	adapter: ArchiveDestinationAdapter<Spec>,
	spec: Spec,
	archive: Readable,
	options: UploadOptions
): Promise<{ bytes: number; sha256: string; parts: number }> {
	const description = adapter.describe(spec);
	const partSize = options.partSize ?? partSizeFor;
	const scope = new AcquisitionScope({
		deadline: Date.now() + options.timeoutMs,
		idleTimeoutMs: options.idleTimeoutMs,
	});
	const failureOf = (error: unknown, note?: string) =>
		storeFailure(SENDING, description, scope.signal.aborted ? scope.signal.reason : error, note);
	// the idle window runs only while a request to the store is in flight
	const toStore = async <T>(send: () => Promise<T>): Promise<T> => {
		scope.touch();
		try {
			return await send();
		} finally {
			scope.pauseIdle();
		}
	};
	// the deadline covers the snapshot too: a stalled one must not hold its files open past it
	const onAbort = () => archive.destroy(scope.signal.reason);
	scope.signal.addEventListener('abort', onAbort, { once: true });
	archive.on('error', ignore);
	scope.pauseIdle();

	let upload: ArchiveUpload | undefined;
	try {
		try {
			upload = await toStore(() => adapter.begin(spec, scope));
		} catch (error) {
			throw failureFacts(error).code === ALREADY_EXISTS ? alreadyExists(description) : failureOf(error);
		}
		const hash = createHash('sha256');
		let bytes = 0;
		let sent = 0;
		let partNumber = 0;
		let buffer: Buffer | undefined;
		let filled = 0;

		const nextBuffer = () => {
			const size = partSize(partNumber + 1);
			if (size === undefined) {
				throw scrubbed(
					new ClientError(
						`The archive is larger than the ${MAX_ARCHIVE_BYTES} bytes an export sends in ${PART_TIERS.at(-1)!.throughPart} parts; nothing was written to ${description}`
					)
				);
			}
			// the last part's buffer is free by now: it is replaced only between sends
			if (buffer?.length !== size) buffer = Buffer.allocUnsafe(size);
			filled = 0;
		};
		const sendPart = async (body: Buffer) => {
			partNumber++;
			for (let attempt = 1; ; attempt++) {
				try {
					await toStore(() => upload!.putPart(partNumber, body));
					break;
				} catch (error) {
					if (scope.signal.aborted || attempt >= PART_ATTEMPTS || !retryable(error)) throw failureOf(error);
					const wait = (options.retryBaseMs ?? RETRY_BASE_MS) * 4 ** (attempt - 1);
					await delay(wait * (0.5 + Math.random() / 2), undefined, { signal: scope.signal });
				}
			}
			sent += body.length;
			options.onProgress?.({ bytes_written: sent, parts: partNumber });
		};

		for await (const chunk of archive as AsyncIterable<Buffer>) {
			hash.update(chunk);
			bytes += chunk.length;
			for (let offset = 0; offset < chunk.length;) {
				if (buffer === undefined || filled === buffer.length) nextBuffer();
				const copied = chunk.copy(buffer!, filled, offset);
				filled += copied;
				offset += copied;
				if (filled === buffer!.length) await sendPart(buffer!);
			}
		}
		if (scope.signal.aborted) throw scope.signal.reason;
		if (bytes === 0) throw scrubbed(new ClientError(`The archive was empty; nothing was written to ${description}`));
		if (buffer !== undefined && filled > 0 && filled < buffer.length) await sendPart(buffer.subarray(0, filled));

		try {
			await toStore(async () => upload!.prepareComplete?.());
		} catch (error) {
			throw failureFacts(error).code === ALREADY_EXISTS ? alreadyExists(description) : failureOf(error);
		}
		// a completion is one request the store may take minutes to answer, so it has its own bound
		const commitTimer = setTimeout(
			() => scope.fail(new HttpsGetError('COMMIT_TIMEOUT')),
			options.commitTimeoutMs ?? COMMIT_TIMEOUT_MS
		);
		try {
			await upload.complete();
		} catch (error) {
			throw commitFailure(scope.signal.aborted ? scope.signal.reason : error, description);
		} finally {
			clearTimeout(commitTimer);
		}
		return { bytes, sha256: hash.digest('hex'), parts: partNumber };
	} catch (error: any) {
		// a failure already written here says more than the abort that caused it, as a completion's does
		const failure =
			scope.signal.aborted && !wasSettled(scope.signal.reason) && !wasScrubbed(error) ? failureOf(error) : error;
		scope.signal.removeEventListener('abort', onAbort);
		archive.destroy();
		// its requests are closed before the discard goes out, so the store sees them in that order
		await scope.settle();
		if (upload) await discard(upload, description);
		throw failure;
	} finally {
		scope.signal.removeEventListener('abort', onAbort);
		await scope.settle();
	}
}

function alreadyExists(description: string): Error {
	return scrubbed(
		new ClientError(
			`${description} already exists, so the archive was not written; send 'overwrite': true in the destination to replace it`,
			409
		)
	);
}

/**
 * A completion the store refused is a failure like any other. One whose answer never arrived, or was the
 * store's own fault, may have published the object all the same, and the caller is told so.
 */
function commitFailure(error: unknown, description: string): Error {
	const { status, code } = failureFacts(error);
	if (code === ALREADY_EXISTS) {
		// not `alreadyExists`: a completion an intermediary sent twice is refused the second time
		return scrubbed(
			new ClientError(
				`${description} already exists, so the store refused to complete the archive; send 'overwrite': true in the destination to replace it. If no object was expected there, compare its size with this archive's: a completion whose answer was lost is refused when it is sent again`,
				409
			)
		);
	}
	const refused = status !== undefined && status >= 400 && status < 500 && status !== 429;
	return storeFailure(
		SENDING,
		description,
		error,
		refused
			? undefined
			: 'the store may have completed the archive all the same, so look for it before sending the export again'
	);
}
