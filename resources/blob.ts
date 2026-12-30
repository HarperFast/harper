/**
 * This module provides a Blob class that can be used to store binary data in the database, and can be used to store large binary data in a file
 * on the server. The Blob class is a subclass of the global Blob class, and can be used in the same way.
 * The Blob-backed files begin with an 8-byte header:
 * - The first 2 bytes indicate the type of storage:
 * 		- 0: Uncompressed
 * 		- 1: Compressed with deflate
 * 	  - 0xff: Error state (followed by error message). A record can be saved prior to an error in saving a blob, so we must be capable of tracking and even replicating that state
 * - The next 6 bytes are the size of the content
 *   - While the file is being written, 0xffffffffffff is used as a placeholder to indicate that the file is not finished being written (this nicely matches the logic that if the written content size is less than the indicated content size, it is not finished)
 *   - Note that for compressed data, the size is the uncompressed size, and the compressed size in the file
 */

import { addExtension, Packr } from 'msgpackr';
import {
	readFile,
	rename,
	statfs,
	readdir,
	rmdir,
	open as openFile,
	type FileHandle,
	unlink as unlinkPromised,
} from 'node:fs/promises';
import {
	close,
	closeSync,
	createReadStream,
	createWriteStream,
	fdatasync,
	open,
	openSync,
	readFileSync,
	read,
	readSync,
	unlink,
	readdirSync,
	existsSync,
	fstat,
	fstatSync,
	stat,
	watch,
	write,
	statSync,
	writeFile,
	type FSWatcher,
} from 'node:fs';
import type { ReadStream, StatsFs } from 'node:fs';
import { createDeflate, createInflate, inflate } from 'node:zlib';
import { Readable, Transform, pipeline } from 'node:stream';
import _typestrip_fs_extra from 'fs-extra';
const { ensureDirSync } = _typestrip_fs_extra;
import { get as envGet, getHdbBasePath } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS, MAX_SET_TIMEOUT_MS } from '../utility/hdbTerms.ts';
import { ServerError } from '../utility/errors/hdbError.ts';
import { join, dirname } from 'node:path';
import { logger } from '../utility/logging/logger.ts';
import { resolveWatchTarget } from '../utility/watchPath.ts';
import type { RootDatabase } from 'lmdb';
import { asyncSerialization, hasAsyncSerialization } from '../server/serverHelpers/contentTypes.ts';
import { getHeapStatistics } from 'node:v8';
import { setTimeout as delay, setImmediate as rest } from 'node:timers/promises';
import { _assignPackageExport } from '../globals.js';

type StorageInfo = {
	storageIndex: number;
	fileId: string;
	store?: any;
	filePath?: string;
	recordId?: number;
	contentBuffer?: Buffer;
	source?: Readable;
	compress?: boolean;
	storedCodec?: 'deflate'; // the source bytes are already the stored (compressed) representation
	flush?: boolean;
	start?: number;
	end?: number;
	saving?: Promise<void>;
	saved?: boolean; // saving settled successfully; distinguishes durable from still-streaming when fileId is already assigned
	asString?: string;
	deleteOnFailure?: boolean;
	// Slices share this state with their source, so condemning either instance invalidates every view
	// that can still re-encode the same fileId.
	fileState?: { discarded?: boolean };
	// A replication transfer can supply more than one apply transaction. Its files are
	// owned by the receive path until apply; an individual skipped write cannot discard one.
	replicationReceive?: boolean;
	// Stands in for a body the peer was told not to send
	acceptedOffer?: boolean;
	// The file `blobFileMissingOrIncompleteAsync` last found damaged, for the locked recheck to recognize
	probedDamage?: { fileSize: number; header: Buffer };
};
type BlobFileInfo = { store?: any; fileId?: string };

function discardStorage(storageInfo: StorageInfo): void {
	(storageInfo.fileState ??= {}).discarded = true;
}
const FILE_STORAGE_THRESHOLD = 8192; // if the file is below this size, we will store it in memory, or within the record itself, otherwise we will store it in a file
// We want to keep the file path private (but accessible to the extension)
const HEADER_SIZE = 8;
const UNCOMPRESSED_TYPE = 0;
export const DEFLATE_TYPE = 1;
const ERROR_TYPE = 0xff;
// A write that aborted on a re-streamable external source (replication receive / origin fetch) stamps the
// file with this type so a downstream read returns 503 (retry) rather than 500 (confidently incomplete).
// The re-stream builds a fresh blob and takes a NEW file id (harper-pro's `createBlob` → `saveBlob`), so
// this stub is orphaned rather than overwritten; a terminal give-up unlinks it (→ 404). No path rewrites
// a published blob file in place: `repairBlobFile` is the only same-id writer and it publishes via a
// `.repair` temp + rename. Distinct from ERROR_TYPE (a permanent corrupt/error stub, replicated as-is).
// See harper-pro#481.
const PENDING_TYPE = 0xfe;
const BLOB_REPAIR_SUFFIX = '.repair';
const DEFAULT_HEADER = new Uint8Array([0, UNCOMPRESSED_TYPE, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const COMPRESS_HEADER = new Uint8Array([0, DEFLATE_TYPE, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const UNKNOWN_SIZE = 0xffffffffffff;
const storageInfoForBlob = new WeakMap<any, StorageInfo>();

// Cross-thread receive-in-flight signal. The lock lives on the shared store (same primitive
// writeBlobWithStream uses at :blob), so a receive registered on one worker thread is visible to
// blob reads on any other. Per-thread refcount + hasLock so nested registers in one thread only
// take/release the shared lock at the 0↔1 transitions. See harper-pro#481.
const receiveInFlight = new Map<string, { count: number; hasLock: boolean }>();

function receiveLockKey(fileId: string): string {
	return fileId + ':blob:receive';
}

export function registerBlobReceiveInFlight(fileId: string | null | undefined, store: any): void {
	if (!fileId || !store) return;
	const key = receiveLockKey(fileId);
	const state = receiveInFlight.get(key);
	if (state) {
		state.count++;
		return;
	}
	const hasLock = !!store.tryLock(key);
	receiveInFlight.set(key, { count: 1, hasLock });
}

export function unregisterBlobReceiveInFlight(fileId: string | null | undefined, store: any): void {
	if (!fileId || !store) return;
	const key = receiveLockKey(fileId);
	const state = receiveInFlight.get(key);
	if (!state) return;
	if (state.count > 1) {
		state.count--;
		return;
	}
	if (state.hasLock) store.unlock(key);
	receiveInFlight.delete(key);
}

export function isBlobReceiveInFlight(fileId: string | null | undefined, store: any): boolean {
	if (!fileId) return false;
	const key = receiveLockKey(fileId);
	if (receiveInFlight.has(key)) return true;
	if (!store) return false;
	if (store.tryLock(key)) {
		store.unlock(key);
		return false;
	}
	return true;
}
let currentBlobCallback: (blob: Blob) => Blob | void;
export const Blob = global.Blob || polyfillBlob(); // use the global Blob class if it exists (it doesn't on Node v16)
const blobNameHasSetter = Boolean(Object.getOwnPropertyDescriptor(Blob.prototype, 'name')?.set);
let encodeForStorageForRecordId: number = undefined; // only enable encoding of the file path if we are saving to the DB, not for serialization to external clients, and only for one record
let promisedWrites: Array<Promise<void>>;
let currentStore: any; // the root store of the database we are currently encoding for
export let blobsWereEncoded = false; // keep track of whether blobs were encoded with file paths
let restagedBlobSizes: Map<string, number> | undefined;
// the header is 8 bytes
const DEFAULT_BLOB_READ_TIMEOUT = 20000;
/**
 * Upper bound on the PENDING-marker cleanup barrier in the aborted-save path below. That barrier
 * defers the save's rejection until the marker write and the lock release have both happened, so
 * settlement depends on a `writeFile` callback firing. On a wedged volume it may never fire, and an
 * un-settled `saving` is worse than a late one: on the replication receive path it keeps
 * `outstandingBlobsToFinish` non-empty, which clamps the resume cursor with no watchdog to release
 * it. 30s is five orders of magnitude above a working disk's cost for this ~200-byte write, so the
 * fallback only fires when the write really is not coming back, and stays well inside the 120s
 * source-idle timeout that would otherwise be the only exit.
 */
const PENDING_MARKER_WRITE_TIMEOUT = 30000;

/**
 * The bounded, once-only cleanup barrier used by the aborted-save PENDING-marker path.
 *
 * Contract: `release` runs before `settle`, both run exactly once, and they run no later than
 * `timeoutMs` even if the caller's completion callback never arrives.
 *
 * Ordering matters because a consumer that observes the rejection immediately re-acquires the blob
 * lock (Pro's in-place repair does exactly this); settling first would make it race a lock this
 * path still holds. Bounding matters because the completion callback is an `fs` callback that a
 * wedged volume may never deliver, and an un-settled save clamps the replication resume cursor
 * with nothing to unclamp it. The once-guard matters because `store.unlock` has no ownership
 * check, so a timer and a late callback both firing would release a lock another writer has since
 * taken — invisible to tests, which is why this is guarded rather than merely documented.
 *
 * Exported so the ordering, the bound, and the guard can be unit-tested without stalling a real
 * filesystem write; the production caller is {@link writeBlobWithStream}'s abort branch.
 */
export function createPendingMarkerBarrier(options: {
	release: () => void;
	settle: () => void;
	timeoutMs: number;
	onTimeout?: () => void;
	onWriteError?: (writeError: unknown) => void;
}): (writeError?: unknown) => void {
	let settled = false;
	const finish = (writeError?: unknown) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		if (writeError) options.onWriteError?.(writeError);
		options.release();
		options.settle();
	};
	// `finish`'s own guard is what makes double-release impossible; the `settled` check here only
	// suppresses a spurious `onTimeout` log, and the `clearTimeout` above is tidiness (the timer is
	// unref'd, so a stray one costs nothing). Verified by mutation: dropping the guard in `finish`
	// turns the suite red, dropping the `clearTimeout` does not.
	const timer = setTimeout(() => {
		if (settled) return;
		options.onTimeout?.();
		finish();
	}, options.timeoutMs);
	// Never hold the process open for the fallback; it exists to unwedge a caller, not to keep the
	// event loop alive.
	timer.unref?.();
	return finish;
}
/**
 * How long a blob read will wait for an in-progress write to finish before giving up. This bounds
 * the read paths — the stream() open-retry loop and the incomplete-content waits — so a blob whose
 * backing file is being written, truncated, or deleted returns a prompt, actionable error instead
 * of holding the HTTP connection open until a long internal timeout fires (#1423). Configurable via
 * storage_blobReadTimeout; defaults to 20s.
 */
function getBlobReadTimeout(): number {
	// Coerce to a number: env-var config overrides arrive as strings, and `Date.now() + "20000"` would
	// concatenate into a far-future deadline that disables the timeout entirely. Fall back to the default
	// for nullish/invalid/non-positive values.
	const configured = envGet(CONFIG_PARAMS.STORAGE_BLOBREADTIMEOUT);
	const timeout = configured == null ? DEFAULT_BLOB_READ_TIMEOUT : Number(configured);
	return Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_BLOB_READ_TIMEOUT;
}
// HTTP statuses attached to blob read errors so a failed read surfaces a clean response rather than a
// hung connection: 404 when the file is cleanly gone, 503 while a write is still in progress (the
// client can retry), 500 when the content is confidently corrupt/incomplete.
const BLOB_GONE_STATUS = 404;
// Exported so callers (e.g. the peer-side deploy_component payload read) can distinguish this
// retryable class from the permanent ones without duplicating the status code.
export const BLOB_UNAVAILABLE_STATUS = 503;
const BLOB_CORRUPT_STATUS = 500;
/**
 * Arm the one-shot watch that wakes an in-progress blob read of `filePath`, or return `undefined`
 * for a read that has to poll instead. `isLive` decides whether the read still owns a callback's
 * watcher: a callback from one it has already replaced must not act, or it would close the live
 * watcher and start a second read at the same position. `onFailure` runs only for a live watcher
 * that fails after registration — a registration that throws latches `mustPoll` and leaves the
 * caller in its own no-watcher branch.
 */
export function watchInProgressFile(
	filePath: string,
	watchTarget: { path: string; mustPoll: boolean },
	handlers: {
		isLive: (watcher: FSWatcher) => boolean;
		onChange: () => void;
		onFailure: () => void;
	},
	watchFile: typeof watch = watch
): FSWatcher | undefined {
	if (watchTarget.mustPoll) return undefined;
	let watcher: FSWatcher;
	try {
		watcher = watchFile(watchTarget.path, { persistent: false }, () => {
			if (handlers.isLive(watcher)) handlers.onChange();
		});
	} catch (error) {
		// fs.watch throws synchronously when the OS watcher pool is exhausted (EMFILE/ENOSPC). Latch
		// on the stream-scoped target, or the caller's re-poll re-enters here and re-attempts the same
		// failing registration for the rest of the read.
		logger.debug?.(`Could not watch ${filePath} for in-progress writes, polling instead:`, error);
		watchTarget.mustPoll = true;
		return undefined;
	}
	// An FSWatcher that fails after registration emits 'error'; with no listener Node rethrows it out
	// of the watcher callback.
	watcher.on('error', (error) => {
		if (!handlers.isLive(watcher)) return;
		logger.debug?.(`Watch of ${filePath} failed, polling instead:`, error);
		watchTarget.mustPoll = true;
		try {
			watcher.close();
		} catch {
			// A close() that throws here must not skip onFailure — the poll fallback is what recovers
			// the read, and the exception would otherwise escape this listener uncaught.
		}
		handlers.onFailure();
	});
	return watcher;
}
class BlobReclamationBusyError extends Error {
	statusCode = 503;
	code = 'BLOB_RECLAMATION_BUSY';
	retryable = true;
	constructor(message = 'Blob storage is being reclaimed; reload the record before retrying the write') {
		super(message);
		this.name = 'BlobReclamationBusyError';
	}
}
const FILE_DELETED =
	'A blob in this write was discarded and its file deleted; reload the record or supply the data again before retrying the write';
function discardedBlobError(): Error {
	return new Error(
		'Blob was discarded (its file was deleted by an aborted or superseded write) and can no longer be stored; the data must be re-supplied'
	);
}
class BlobReadError extends Error {
	statusCode: number;
	code?: string;
	constructor(message: string, statusCode: number) {
		super(message);
		this.name = 'BlobReadError';
		this.statusCode = statusCode;
		// A cleanly-gone blob (404) is an ENOENT at heart. Carry the fs-style `.code` so a consumer that
		// only understands `error.code` — notably an OLDER replication receiver whose
		// `isPermanentSourceBlobErrorCode` predates the statusCode taxonomy — still classifies a missing
		// source blob as a PERMANENT absence and advances its resume cursor past it, rather than wedging
		// (harper-pro#403/#405). Newer receivers key on `statusCode`; this keeps mixed-version clusters safe.
		if (statusCode === BLOB_GONE_STATUS) this.code = 'ENOENT';
	}
}
/**
 * Wait until no writer holds the blob's write lock, bounded by the blob read timeout. This is the
 * completeness authority for a compressed body: its header stores the uncompressed size, so unlike
 * an uncompressed blob its length on disk proves nothing, and inflating a partial deflate stream
 * errors. Resolving means the writer (if any) has finished — not that this caller holds the lock.
 */
function waitForBlobWriteCompletion(storageInfo: StorageInfo): Promise<void> {
	const store = storageInfo.store;
	const lockKey = storageInfo.fileId + ':blob';
	return new Promise((resolve, reject) => {
		// Probe first: the writer lock is free on the overwhelming majority of reads, so arm the
		// timeout only when a writer actually holds it — an uncontended compressed read pays a
		// tryLock, not a setTimeout.
		let settled = false;
		let timer: NodeJS.Timeout;
		function onReleased() {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve();
		}
		if (store.tryLock(lockKey, onReleased)) {
			store.unlock(lockKey);
			return resolve();
		}
		timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(
				new BlobReadError(
					`Blob ${storageInfo.fileId} is unavailable; the in-progress write did not complete in time`,
					BLOB_UNAVAILABLE_STATUS
				)
			);
		}, getBlobReadTimeout());
		timer.unref();
	});
}

// We want FileBackedBlob instances to be an instanceof Blob, but we don't want to actually extend the class and call Blob's constructor, which is quite expensive because it has to set it up as a transferrable.
function InstanceOfBlobWithNoConstructor() {}
InstanceOfBlobWithNoConstructor.prototype = Blob.prototype;

// @ts-ignore
/**
 * A blob that is backed by a file, and can be saved to the database as a reference
 * Note that this is used instead of the native Blob class for a few reasons:
 * 1. This has the built-in functionality for reading from the file-based storage
 * 2. This support for streams and asynchronous access to data that may not have a known size ahead of time
 * 3. This also avoids the Blob constructor which is expensive due to the transferred setup
 * Harper still supports saving native Blobs, but when they blobs are retrieved from storage, they always use this class.
 */
class FileBackedBlob extends (Blob as unknown as { new (): Blob }) implements Blob {
	type = '';
	size: number;
	declare finished: Promise<void>;
	declare saveBeforeCommit: boolean;
	declare saveInRecord: boolean; // for indicating that we want the blob to be saved in the record
	#onError: ((error: Error) => void)[];
	#onSize: ((size: number) => void)[];
	constructor(options?: BlobCreationOptions) {
		super();
		if (options?.type) this.type = options.type;
		if (options?.size != undefined) this.size = options.size;
		if (options?.saveBeforeCommit != undefined) this.saveBeforeCommit = options.saveBeforeCommit;
	}

	on(type: string, callback: (error: Error) => void) {
		if (type === 'error') {
			this.#onError ??= [];
			this.#onError.push(callback);
		} else if (type === 'size') {
			this.#onSize ??= [];
			this.#onSize.push(callback as any);
		} else throw new Error("Only 'error' and 'size' events are supported");
	}

	toJSON() {
		if (this.type?.startsWith('text')) {
			const storageInfo = storageInfoForBlob.get(this);
			let { start, end, contentBuffer, asString } = storageInfo;
			if (asString) {
				return asString;
			}
			if (contentBuffer && (end !== undefined || start !== undefined)) {
				contentBuffer = contentBuffer.subarray(start ?? 0, end ?? storageInfo.contentBuffer.length);
			}
			// if we have a content buffer we can return
			if (contentBuffer) {
				storageInfo.asString = contentBuffer.toString();
				return storageInfo.asString;
			}
			if (hasAsyncSerialization())
				asyncSerialization(this.bytes().then((buffer) => (storageInfo.contentBuffer = buffer)));
			return `[blob: ${this.type}, ${this.size} bytes]`;
		}
		return {
			description:
				'Blobs that are not of type text/* can not be directly serialized as JSON, use as the body of a response or convert to another type',
		};
	}

	async text(): Promise<string> {
		return (await this.bytes()).toString();
	}
	bytes(): Promise<any> {
		const storageInfo = storageInfoForBlob.get(this);
		let { start, end, contentBuffer } = storageInfo;
		if (contentBuffer) {
			if (end !== undefined || start !== undefined) {
				contentBuffer = contentBuffer.subarray(start ?? 0, end ?? storageInfo.contentBuffer.length);
			}
			return Promise.resolve(contentBuffer);
		}
		const filePath = getFilePath(storageInfo);
		// The size recorded in the record descriptor is the authoritative (uncompressed) content length;
		// the on-disk header records the same value. We cross-validate them on full reads so a truncated
		// file with a self-consistent-but-wrong header (#1424) is not served as valid. A slice carries a
		// reduced descriptor size, so only a full read can be compared against the header.
		const descriptorSize = this.size;
		const isFullRead = start === undefined && end === undefined;
		let writeFinished: boolean;
		let fileMissing = false;
		const readContents = async () => {
			let rawBytes: Buffer;
			let size = HEADER_SIZE;
			fileMissing = false; // reflects this attempt; a retry after the writer finishes may find the file
			try {
				rawBytes = await readFile(filePath);
				if (rawBytes.length >= HEADER_SIZE) {
					const headerValue = new DataView(rawBytes.buffer, rawBytes.byteOffset, 8).getBigUint64(0);
					if (Number(headerValue >> 48n) === ERROR_TYPE) {
						throw new BlobReadError('Error in blob: ' + rawBytes.subarray(HEADER_SIZE), BLOB_CORRUPT_STATUS);
					}
					if (Number(headerValue >> 48n) === PENDING_TYPE) {
						// half-replicated blob whose source stream aborted; the bytes are still expected — retry (harper-pro#481)
						throw new BlobReadError('Blob pending replication for ' + filePath, BLOB_UNAVAILABLE_STATUS);
					}

					size = Number(headerValue & 0xffffffffffffn);
					if (size < UNKNOWN_SIZE) {
						if (isFullRead && descriptorSize != null && descriptorSize < UNKNOWN_SIZE && size !== descriptorSize) {
							// the header claims a different (uncompressed) size than the record descriptor: the file
							// has been truncated/corrupted even though its header is internally consistent (#1424).
							throw new BlobReadError(
								`Blob size mismatch for ${filePath}: record descriptor expects ${descriptorSize} bytes, on-disk header reports ${size}`,
								BLOB_CORRUPT_STATUS
							);
						}
						this.size = size;
						if (this.#onSize) {
							for (const callback of this.#onSize) callback(size);
						}
					}
				}
			} catch (error) {
				if (error.code !== 'ENOENT') throw error;
				rawBytes = Buffer.alloc(0);
				fileMissing = true;
			}
			// The file may still be mid-write. Wait for the writer's `:blob` lock to release, then re-read.
			// `incomplete` is the caller's "definitely not done yet" signal: for an uncompressed blob the
			// on-disk body length must reach the (uncompressed) header size. For a compressed blob the body
			// is shorter than the uncompressed size AND the header size is finalized up front when the size
			// is known, so neither is a reliable completeness signal — the writer's lock is. The caller
			// passes `mustVerifyViaLock` for compressed blobs so we probe the lock even when the bytes look
			// plausible, and only treat the file as complete once the writer is confirmed done.
			function waitForCompletion(incomplete: boolean, mustVerifyViaLock = false): Promise<Buffer> | undefined {
				const store = storageInfo.store;
				const lockKey = storageInfo.fileId + ':blob';
				if (incomplete) {
					if (writeFinished) {
						// the writer released its lock but the content is still short: the file is cleanly gone
						// (404) or confidently incomplete/corrupt (500) — not merely mid-write (#1423/#1424).
						throw fileMissing
							? new BlobReadError(`Blob file not found for ${filePath}`, BLOB_GONE_STATUS)
							: new BlobReadError(`Incomplete blob for ${filePath}`, BLOB_CORRUPT_STATUS);
					}
					return new Promise((resolve, reject) => {
						let settled = false;
						// Bound the wait for the writer so a stuck or abandoned write (e.g. the file was deleted
						// mid-write) returns a prompt 503 instead of hanging the connection (#1423).
						const timer = setTimeout(() => {
							if (settled) return;
							settled = true;
							reject(
								new BlobReadError(
									`Blob ${storageInfo.fileId} is unavailable; the in-progress write did not complete in time`,
									BLOB_UNAVAILABLE_STATUS
								)
							);
						}, getBlobReadTimeout());
						timer.unref();
						const callback = () => {
							if (settled) return;
							settled = true;
							clearTimeout(timer);
							writeFinished = true;
							resolve(readContents());
						};
						const lockAcquired = store.tryLock(lockKey, callback);
						if (lockAcquired) {
							settled = true;
							clearTimeout(timer);
							writeFinished = true;
							store.unlock(lockKey);
							resolve(readContents());
						}
					});
				} else if (mustVerifyViaLock && !writeFinished) {
					// Bytes look complete but we can't prove it for a compressed body; probe whether the writer
					// still holds the lock. If we acquire it, the write has finished, but the bytes we read may
					// predate the final flush, so re-read once to get the complete body. Otherwise fall through
					// to wait for the lock to release.
					const acquiredImmediately = store.tryLock(lockKey);
					if (acquiredImmediately) {
						writeFinished = true;
						store.unlock(lockKey);
						return readContents(); // writer done — re-read to ensure we have the final bytes
					}
				} else {
					return undefined; // confirmed complete (uncompressed exact-size match)
				}
				return new Promise((resolve, reject) => {
					let settled = false;
					const timer = setTimeout(() => {
						if (settled) return;
						settled = true;
						reject(
							new BlobReadError(
								`Blob ${storageInfo.fileId} is unavailable; the in-progress write did not complete in time`,
								BLOB_UNAVAILABLE_STATUS
							)
						);
					}, getBlobReadTimeout());
					timer.unref();
					const callback = () => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						writeFinished = true;
						resolve(readContents());
					};
					const lockAcquired = store.tryLock(lockKey, callback);
					if (lockAcquired) {
						settled = true;
						clearTimeout(timer);
						writeFinished = true;
						store.unlock(lockKey);
						resolve(readContents());
					}
				});
			}
			function sliceContent(bytes: Buffer): Buffer {
				if (end != undefined || start != undefined) {
					bytes = bytes.subarray(start ?? 0, end ?? bytes.length);
				}
				return bytes;
			}
			// Only sniff the storage-type byte and take the decompress branch when a full header is present.
			// A file shorter than the header (truncated/corrupted, #1424) would otherwise be mis-read as a
			// deflate body and yield garbage; instead it falls through to checkCompletion as incomplete.
			if (rawBytes.length >= HEADER_SIZE && rawBytes[1] === DEFLATE_TYPE) {
				// An in-flight compressed file still carrying the UNKNOWN_SIZE placeholder is definitely
				// incomplete; otherwise the size is finalized but the compressed body may still be streaming,
				// so verify via the write lock before inflating (inflating a partial deflate stream errors).
				const pending = waitForCompletion(size === UNKNOWN_SIZE, true);
				if (pending) return pending;
				return new Promise<Buffer>((resolve, reject) => {
					// start/end index into the UNCOMPRESSED content, so inflate first, then slice — with
					// output capped at the header's declared size, so a body that inflates past its own
					// header (a lying or corrupted header) is refused instead of allocating without bound,
					// matching the streaming read path's ceiling. zlib rejects a cap of 0, so an empty
					// blob's cap is 1 and the exact-length check below covers it.
					inflate(rawBytes.subarray(HEADER_SIZE), { maxOutputLength: Math.max(size, 1) }, (error, result) => {
						if (error) {
							const code = (error as { code?: string }).code ?? '';
							reject(
								code === 'ERR_BUFFER_TOO_LARGE'
									? new BlobReadError(
											`Blob ${filePath} inflates past its declared size of ${size}`,
											BLOB_CORRUPT_STATUS
										)
									: code.startsWith('Z_')
										? new BlobReadError(
												`Blob ${filePath} is not a valid deflate stream: ${error.message}`,
												BLOB_CORRUPT_STATUS
											)
										: error
							);
						} else if (result.length !== size)
							reject(
								new BlobReadError(
									`Blob ${filePath} inflates to ${result.length} bytes, not its declared size of ${size}`,
									BLOB_CORRUPT_STATUS
								)
							);
						else resolve(sliceContent(result));
					});
				});
			}
			const body = rawBytes.subarray(HEADER_SIZE);
			const pending = waitForCompletion(size > body.length);
			if (pending) return pending;
			return sliceContent(body);
		};
		return readContents();
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		const bytes = await this.bytes();
		const arrayBuffer = new ArrayBuffer(bytes.length);
		const bufferUint8 = new Uint8Array(arrayBuffer);
		bufferUint8.set(bytes);
		return arrayBuffer;
	}

	stream(): ReadableStream {
		const storageInfo = storageInfoForBlob.get(this);
		let { contentBuffer, start, end } = storageInfo;
		if (contentBuffer) {
			if (end != undefined || start != undefined) {
				contentBuffer = contentBuffer.subarray(start ?? 0, end ?? storageInfo.contentBuffer.length);
			}
			return new ReadableStream({
				pull(controller) {
					controller.enqueue(contentBuffer);
					controller.close();
				},
			});
		}

		const filePath = getFilePath(storageInfo);
		// Retain the file for this read. `start()` runs at construction, so the hold covers the open —
		// including its retry loop, which waits up to `blobReadTimeout` — and the transfer after it.
		// The residual gap is decoding the record to getting here, which the retention window covers.
		// Released on every terminal path: a failed open, a cancel, and closeFd() for everything that
		// gets as far as a descriptor. Null means reclamation already claimed the file; the open below
		// then fails with the normal missing-file error.
		const releaseBlobHold = holdBlobFile(this);
		let fd: number;
		let position = 0;
		let totalContentRead = 0;
		let watcher: FSWatcher;
		// Drop the live watcher before closing it, so a callback racing the close cannot pass its
		// `isLive` check — and so a close() on an already-failed handle cannot abandon the teardown
		// it was part of. Every site that retires this watcher goes through here.
		const closeWatcher = () => {
			const opened = watcher;
			watcher = null;
			try {
				opened?.close();
			} catch (error) {
				logger.debug?.(`Could not close the in-progress watch of ${filePath}:`, error);
			}
		};
		let watchTarget: { path: string; mustPoll: boolean };
		let timer: NodeJS.Timeout;
		// The start() open-retry timer lives in a different scope/phase than pull()'s `timer`; track it
		// separately so a cancel() during the file-creation wait clears it instead of leaking an fd (#1457).
		let openTimer: NodeJS.Timeout;
		// Stream-wide cancellation gate. cancel() can null `fd` but cannot reach pull()'s per-pull
		// `settled` flag, so this is the cross-phase signal that stops start()/pull() from opening or
		// reading once the consumer has cancelled (e.g. an aborted ranged response) (#1457).
		let cancelled = false;
		let isBeingWritten: boolean;
		// Close the descriptor at most once. Without nulling `fd`, a later close()/cancel() (e.g. a
		// GC-driven cancel after a successful read) would close a descriptor the OS may have reassigned to
		// an unrelated file/socket; and a cancel() before start()'s open() resolves would call
		// close(undefined) and throw. Guarding on `fd != null` fixes both (#1457).
		const closeFd = () => {
			if (fd != null) {
				close(fd);
				fd = null;
			}
			releaseBlobHold?.();
		};
		let previouslyFinishedWriting = false;
		const blob = this;
		// Authoritative (uncompressed) content length from the record descriptor, captured before the
		// header read below overwrites blob.size, so a full read can detect a truncated file whose header
		// was rewritten to a self-consistent smaller size (#1424). A slice carries a reduced size, so only
		// full reads can be compared against the header.
		const descriptorSize = this.size;
		const isFullRead = start === undefined && end === undefined;
		let compressedRead: AsyncGenerator<Buffer> | undefined;
		let teardownCompressedRead: (() => void) | undefined;
		// `bodyPrefix` is what the first raw read already pulled past the header; `bodyPosition` is where
		// the file read continues. Both stay valid across the writer wait because a body is only ever
		// appended to, and the stamps that do overwrite it (PENDING/ERROR) change the header re-read below.
		async function* readCompressedBlob(bodyPrefix: Buffer, bodyPosition: number): AsyncGenerator<Buffer> {
			// The writer's lock is the only completeness authority for a compressed body (the header
			// stores the uncompressed size, so body length proves nothing; a partial deflate stream
			// errors on inflate). Wait for it — bounded, like every other blob read wait (#1423).
			await waitForBlobWriteCompletion(storageInfo);
			if (cancelled || fd == null) return;
			// An in-place repair renames a fresh (uncompressed) file over the path while holding the
			// writer lock, so the descriptor we opened before the wait can be left on the orphaned inode.
			// The repair may finish either during our wait or in the gap between the first read and the
			// lock probe, so detect it by file identity rather than by whether we waited: if the path now
			// resolves to a different inode than our descriptor, the file was swapped. Reopen so the header
			// re-read and the stream below see the current file — a repaired (uncompressed) header is then
			// reported retryable 503 (mirroring openStoredBlobBody), and the prefix read from the old inode
			// is discarded. If the inode is unchanged the descriptor is still valid and the same-fd re-read
			// still catches an in-place PENDING/ERROR stamp (harper-pro#481).
			let fileSwapped = false;
			try {
				const currentFd = fd;
				const [openStat, pathStat] = await Promise.all([
					new Promise<{ ino: number }>((res, rej) => fstat(currentFd, (error, s) => (error ? rej(error) : res(s)))),
					new Promise<{ ino: number }>((res, rej) => stat(filePath, (error, s) => (error ? rej(error) : res(s)))),
				]);
				fileSwapped = openStat.ino !== pathStat.ino;
			} catch {
				// the path is momentarily unstatable, or the descriptor was closed by a concurrent cancel;
				// fall through — the cancellation recheck below returns, and otherwise the header re-read
				// reports the outcome. The blob hold makes a vanished path unlikely here.
			}
			if (cancelled || fd == null) return; // the identity stat awaited; a cancel may have landed
			if (fileSwapped) {
				// Null `fd` before closing it: a closed descriptor number left in `fd` across the await
				// below would be closed a second time by a concurrent cancel()/closeFd() — after the OS may
				// have reassigned it to an unrelated file or socket (#1457).
				const staleFd = fd;
				fd = null;
				close(staleFd);
				fd = await new Promise<number>((resolveOpen, rejectOpen) =>
					open(filePath, 'r', (error, openedFd) => (error ? rejectOpen(error) : resolveOpen(openedFd)))
				);
				if (cancelled) {
					closeFd();
					return;
				}
				bodyPrefix = Buffer.alloc(0);
				bodyPosition = HEADER_SIZE;
			}
			// Re-read the header from the (current) fd: the writer we just waited for finalizes the size
			// in place, and an aborted receive stamps PENDING/ERROR over the same inode (harper-pro#481).
			const header = Buffer.allocUnsafe(HEADER_SIZE);
			const headerBytes = await new Promise<number>((resolveRead, rejectRead) =>
				read(fd, header, 0, HEADER_SIZE, 0, (error, bytesRead) => (error ? rejectRead(error) : resolveRead(bytesRead)))
			);
			if (cancelled || fd == null) return;
			if (headerBytes < HEADER_SIZE) throw new BlobReadError(`Incomplete blob for ${filePath}`, BLOB_CORRUPT_STATUS);
			const headerValue = new DataView(header.buffer, header.byteOffset, HEADER_SIZE).getBigUint64(0);
			const type = Number(headerValue >> 48n);
			if (type === ERROR_TYPE || type === PENDING_TYPE) {
				const message = Buffer.allocUnsafe(256);
				const messageBytes = await new Promise<number>((resolveRead) =>
					read(fd, message, 0, message.length, HEADER_SIZE, (error, bytesRead) => resolveRead(error ? 0 : bytesRead))
				);
				throw type === ERROR_TYPE
					? new BlobReadError('Error in blob: ' + message.subarray(0, messageBytes), BLOB_CORRUPT_STATUS)
					: new BlobReadError('Blob pending replication for ' + filePath, BLOB_UNAVAILABLE_STATUS);
			}
			const declaredSize = Number(headerValue & 0xffffffffffffn);
			if (type === UNCOMPRESSED_TYPE) {
				// We sniffed DEFLATE, waited, and the file is now uncompressed: an in-place repair
				// replaced it with a healthy uncompressed body. Report retryable so the caller re-reads
				// the current file through the ordinary path rather than misclassifying it as corrupt.
				throw new BlobReadError(`Blob ${filePath} was replaced while reading; retry`, BLOB_UNAVAILABLE_STATUS);
			}
			if (type !== DEFLATE_TYPE || declaredSize === UNKNOWN_SIZE) {
				// the writer is confirmed done, so a placeholder size (or a header no longer readable as
				// deflate) is a write that never finished — confidently incomplete, not merely in progress
				throw new BlobReadError(`Incomplete blob for ${filePath}`, BLOB_CORRUPT_STATUS);
			}
			if (isFullRead && descriptorSize != null && descriptorSize < UNKNOWN_SIZE && declaredSize !== descriptorSize) {
				throw new BlobReadError(
					`Blob size mismatch for ${filePath}: record descriptor expects ${descriptorSize} bytes, on-disk header reports ${declaredSize}`,
					BLOB_CORRUPT_STATUS
				);
			}
			if (blob.size !== declaredSize) {
				(blob as any).size = declaredSize;
				if (blob.#onSize) {
					for (const callback of blob.#onSize) callback(declaredSize);
				}
			}
			// The read stream takes sole ownership of the descriptor (nulling `fd` leaves closeFd() only
			// the hold to release): an fs stream's worker-thread close(2) races any other user of the fd.
			const source = createReadStream(filePath, { fd, start: bodyPosition, autoClose: true });
			fd = null;
			const inflater = createInflate();
			teardownCompressedRead = () => {
				source.destroy();
				inflater.destroy();
			};
			// pipe() does not forward source errors to its destination; without this a disk fault
			// mid-read would be an unhandled 'error' on the source stream.
			source.on('error', (error) => inflater.destroy(error));
			if (bodyPrefix.length > 0) inflater.write(bodyPrefix);
			source.pipe(inflater);
			const sliceStart = start ?? 0;
			let inflatedTotal = 0; // content offset consumed so far (emitted or discarded)
			try {
				for await (const chunk of inflater as AsyncIterable<Buffer>) {
					const chunkStart = inflatedTotal;
					inflatedTotal += chunk.length;
					if (inflatedTotal > declaredSize) {
						// refused before emitting, so a body that lies about its length cannot stream unbounded output
						throw new BlobReadError(
							`Blob ${filePath} inflates past its declared size of ${declaredSize}`,
							BLOB_CORRUPT_STATUS
						);
					}
					const emitFrom = Math.max(sliceStart - chunkStart, 0);
					const emitTo = end === undefined ? chunk.length : Math.min(end - chunkStart, chunk.length);
					if (emitTo > emitFrom)
						yield emitFrom === 0 && emitTo === chunk.length ? chunk : chunk.subarray(emitFrom, emitTo);
					if (end !== undefined && inflatedTotal >= end) return; // slice satisfied; stop inflating
				}
				if (inflatedTotal !== declaredSize) {
					// clean deflate end short of the declared size: torn despite the writer being done
					throw new BlobReadError(
						`Incomplete blob for ${filePath}: inflated to ${inflatedTotal} bytes of a declared ${declaredSize}`,
						BLOB_CORRUPT_STATUS
					);
				}
			} catch (error) {
				if (cancelled) return;
				if (!(error instanceof BlobReadError) && (error as { code?: string }).code?.startsWith?.('Z_')) {
					// the writer is confirmed done, so a zlib failure is real corruption, not an in-progress body
					throw new BlobReadError(
						`Error reading compressed blob for ${filePath}: ${(error as Error).message}`,
						BLOB_CORRUPT_STATUS
					);
				}
				throw error;
			} finally {
				teardownCompressedRead();
				teardownCompressedRead = undefined;
			}
		}
		const pumpCompressedRead = (controller: ReadableStreamDefaultController) =>
			compressedRead.next().then(
				(step) => {
					if (cancelled) return;
					if (step.done) {
						closeFd();
						try {
							controller.close();
						} catch {
							// controller may already be closed
						}
						return;
					}
					try {
						controller.enqueue(step.value);
					} catch (error) {
						logger.debug?.('Error enqueuing chunk', error);
					}
				},
				(error: Error) => {
					closeFd();
					if (cancelled) return;
					blob.#onError?.forEach((callback) => callback(error));
					throw error;
				}
			);

		return new ReadableStream({
			start() {
				// Bound the wait for the file to appear so a write that was abandoned (e.g. the file was
				// deleted mid-write while the writer kept the lock) returns a prompt error rather than
				// holding the connection for the full retry budget (#1423). The deadline (and its config
				// lookup) is computed lazily on the first miss, so a healthy read never pays for it.
				let deadline = 0;
				const openFile = (resolve: (value: any) => void, reject: (error: Error) => void) => {
					if (cancelled) return resolve(undefined); // consumer cancelled before/while opening; stop retrying
					open(filePath, 'r', (error, openedFd) => {
						if (error) {
							if (error.code === 'ENOENT' && isBeingWritten !== false) {
								if (deadline === 0) deadline = Date.now() + getBlobReadTimeout();
								if (Date.now() < deadline) {
									logger.debug?.('File does not exist yet, waiting for it to be created', filePath);
									// the file doesn't exist, so we need to wait for it to be created
									openTimer = setTimeout(() => {
										checkIfIsBeingWritten();
										openFile(resolve, reject);
									}, 20).unref();
									return openTimer;
								}
							}
							// ENOENT: 503 if a local writer holds the lock or a replication receive is in
							// flight (retryable); 404 only when the blob is cleanly absent. Without the
							// receive-in-flight check the sender returns 404 during catch-up and the
							// requester marks the record diverged (harper-pro#481).
							const readError =
								error.code === 'ENOENT'
									? isBeingWritten || isBlobReceiveInFlight(storageInfo.fileId, storageInfo.store)
										? new BlobReadError(
												`Blob ${storageInfo.fileId} is unavailable; a write or replication receive is in flight`,
												BLOB_UNAVAILABLE_STATUS
											)
										: new BlobReadError(`Blob file not found for ${filePath}`, BLOB_GONE_STATUS)
									: error;
							releaseBlobHold?.(); // no descriptor was acquired, so closeFd() will not run
							reject(readError);
							blob.#onError?.forEach((callback) => callback(readError));
						} else {
							fd = openedFd;
							// the consumer cancelled while open() was in flight: pull()/cancel() will not run
							// again, so close the descriptor we just acquired rather than leaking it (#1457)
							if (cancelled) closeFd();
							resolve(openedFd);
						}
					});
				};
				return new Promise(openFile);
			},
			pull: (controller) => {
				if (compressedRead) return pumpCompressedRead(controller);
				let size = 0;
				let retries = 100;
				// No-progress deadline for the incomplete-content wait below, mirroring the open-retry loop's
				// deadline (#1423). Computed lazily on the first stuck read so a healthy read never pays for
				// it; bounds the case where the header reports a known size but the bytes never arrive (a
				// present-but-truncated blob whose writer lock stays held) (#1454).
				let incompleteDeadline = 0;
				// Settle this pull exactly once. A slow async read that completes with an error after the
				// watcher-timeout path already called onError() (and closed the fd) would otherwise run
				// onError twice — double close + duplicated #onError callbacks (#1457).
				let settled = false;
				return new Promise(function readMore(resolve: () => void, reject: (error: Error) => void) {
					// A queued timer/watcher callback can re-enter readMore after the stream was cancelled (fd
					// is gone); stop here so we never issue read() on a closed/nulled descriptor (#1457).
					if (cancelled || fd == null) return resolve();
					function onError(error) {
						if (settled) return;
						settled = true;
						closeFd();
						clearTimeout(timer);
						closeWatcher();
						reject(error);
						blob.#onError?.forEach((callback) => callback(error));
					}
					// allocate a buffer for reading. Note that we could do a stat to get the size, but that is a little more complicated, and might be a little extra overhead
					const buffer = Buffer.allocUnsafe(0x40000);
					read(fd, buffer, 0, buffer.length, position, (error, bytesRead, buffer) => {
						// A late read completion after the pull already settled (via onError or terminal
						// close) or after the stream was cancelled (fd nulled, EBADF/partial read) must not
						// re-enter the state machine — otherwise a recursive read() would hit a null fd and
						// throw synchronously, or onError() would reject an already-cancelled stream (#1457).
						if (settled || cancelled) return resolve();
						totalContentRead += bytesRead;
						if (error) return onError(error);
						if (position === 0) {
							// for the first read, we need to read the header and skip it for the data
							// but first check to see if we read anything
							if (bytesRead < HEADER_SIZE) {
								// the file is too small to even hold the 8-byte header: either still being created,
								// or truncated/corrupted below the header (#1424). Retry while a write may be in
								// flight, otherwise fail promptly rather than mis-reading it as content.
								if (retries-- > 0 && isBeingWritten !== false) {
									checkIfIsBeingWritten();
									logger.debug?.('File was empty, waiting for data to be written', filePath, retries);
									timer = setTimeout(() => readMore(resolve, reject), 20).unref();
								} else {
									logger.debug?.('File was empty, throwing error', filePath, retries);
									onError(
										new BlobReadError(
											`Blob ${storageInfo.fileId} was empty`,
											isBeingWritten ? BLOB_UNAVAILABLE_STATUS : BLOB_CORRUPT_STATUS
										)
									);
								}
								// else throw new Error();
								return;
							}
							const headerValue = new DataView(buffer.buffer, buffer.byteOffset, 8).getBigUint64(0);
							if (Number(headerValue >> 48n) === ERROR_TYPE) {
								return onError(
									new BlobReadError('Error in blob: ' + buffer.subarray(HEADER_SIZE, bytesRead), BLOB_CORRUPT_STATUS)
								);
							}
							if (Number(headerValue >> 48n) === PENDING_TYPE) {
								// half-replicated blob whose source stream aborted; the bytes are still expected — retry (harper-pro#481)
								return onError(new BlobReadError('Blob pending replication for ' + filePath, BLOB_UNAVAILABLE_STATUS));
							}
							if (buffer[1] === DEFLATE_TYPE) {
								// a deflate body cannot be length-checked or offset-seeked: this and every later
								// pull go through the streaming inflate iterator instead of the raw read loop
								settled = true;
								compressedRead = readCompressedBlob(buffer.subarray(HEADER_SIZE, bytesRead), bytesRead);
								return pumpCompressedRead(controller).then(resolve, reject);
							}
							size = Number(headerValue & 0xffffffffffffn);
							if (size < UNKNOWN_SIZE) {
								if (isFullRead && descriptorSize != null && descriptorSize < UNKNOWN_SIZE && size !== descriptorSize) {
									// the header claims a different (uncompressed) size than the record descriptor: the
									// file has been truncated/corrupted even though its header is internally consistent
									// (#1424). Fail rather than streaming the short content as if it were complete.
									return onError(
										new BlobReadError(
											`Blob size mismatch for ${filePath}: record descriptor expects ${descriptorSize} bytes, on-disk header reports ${size}`,
											BLOB_CORRUPT_STATUS
										)
									);
								}
								if (blob.size !== size) {
									(blob as any).size = size;
									if (blob.#onSize) {
										for (const callback of blob.#onSize) callback(size);
									}
								}
							}
							buffer = buffer.subarray(HEADER_SIZE, bytesRead);
							totalContentRead -= HEADER_SIZE;
						} else if (bytesRead === 0) {
							const buffer = Buffer.allocUnsafe(8);
							return read(fd, buffer, 0, HEADER_SIZE, 0, (error) => {
								if (settled || cancelled) return resolve();
								if (error) return onError(error);
								size = Number(new DataView(buffer.buffer, buffer.byteOffset, 8).getBigUint64(0) & 0xffffffffffffn);
								if (size > totalContentRead) {
									if (checkIfIsBeingWritten()) {
										// Bound the wait for in-progress content the same way the open-retry loop bounds the
										// wait for the file to appear (#1423): start a no-progress deadline on the first stuck
										// read. checkIfIsBeingWritten() caches its result, so an in-progress write whose source
										// stream stalled — and so never reached its unlock() — keeps the lock held and would
										// otherwise pin us here forever (the lock is in-process and released on unlock() or
										// handle close, so this is a live stalled write, not a dead one) (#1454, cf #1444).
										if (incompleteDeadline === 0) incompleteDeadline = Date.now() + getBlobReadTimeout();
										// detects the race where the writer finished between our last async read
										// and the watcher being set up (or the watcher missing the final write event)
										const resumeIfWriterFinished = (): boolean => {
											if (readSync(fd, buffer, 0, HEADER_SIZE, 0) < HEADER_SIZE) return false;
											const updatedSize = Number(
												new DataView(buffer.buffer, buffer.byteOffset, 8).getBigUint64(0) & 0xffffffffffffn
											);
											if (updatedSize === UNKNOWN_SIZE) return false;
											size = updatedSize;
											closeWatcher();
											// The header reports a known final size but the bytes at `position` have not arrived.
											// Re-entering readMore() synchronously here busy-spins the worker at ~100% CPU on a
											// present-but-truncated blob (header rewritten to a self-consistent smaller size, lock
											// still held) — the read at EOF returns 0 every time, with no backoff (#1454). Poll on
											// the same short backoff the open-retry loop uses, and fail fast with a retryable 503
											// once the no-progress deadline passes. The deadline is only set while we are stuck (no
											// bytes readable), so a genuinely slow in-progress write — which makes progress and
											// resolves the pull each chunk, starting each new pull with a fresh budget — is unaffected.
											if (Date.now() >= incompleteDeadline) {
												onError(
													new BlobReadError(
														`Blob read stalled for ${filePath}: header reports ${size} bytes but only ${totalContentRead} are readable and no further data is arriving`,
														BLOB_UNAVAILABLE_STATUS
													)
												);
											} else {
												timer = setTimeout(() => readMore(resolve, reject), 20).unref();
											}
											return true;
										};
										// the file is not finished being written, watch the file for changes to resume reading
										watchTarget ??= resolveWatchTarget(filePath);
										watcher = watchInProgressFile(filePath, watchTarget, {
											isLive: (candidate) => watcher === candidate,
											onChange: () => {
												closeWatcher();
												clearTimeout(timer); // clear it
												readMore(resolve, reject);
											},
											onFailure: () => {
												watcher = null;
												clearTimeout(timer);
												timer = setTimeout(() => readMore(resolve, reject), 20).unref();
											},
										});
										// immediately try to read again in case there was a change before we started watching,
										// readSync should be fine here, the data should be in memory
										if (readSync(fd, buffer, 0, buffer.length, position) > 0) {
											// never mind with the watcher, let's read more data
											closeWatcher();
											readMore(resolve, reject);
										} else if (!resumeIfWriterFinished()) {
											if (!watcher) {
												// Nothing will wake this read, so poll on the deadline resumeIfWriterFinished uses
												// rather than sitting out the full read timeout and 503-ing a healthy write.
												if (Date.now() >= incompleteDeadline) {
													onError(
														new BlobReadError(
															`File read timed out reading from ${filePath}, read ${totalContentRead} bytes, but size is supposed to be ${size} bytes`,
															BLOB_UNAVAILABLE_STATUS
														)
													);
												} else {
													timer = setTimeout(() => readMore(resolve, reject), 20).unref();
												}
												return;
											}
											// set a timer for the watcher too. A write that stalls past the bound returns a
											// prompt 503 (retryable) instead of holding the connection for the full 60s (#1423).
											timer = setTimeout(() => {
												if (!resumeIfWriterFinished()) {
													if (readSync(fd, buffer, 0, buffer.length, position) > 0) {
														// finally try to read one more time to see if it was a watcher failure
														onError(
															new BlobReadError(
																`File read timed out reading from ${filePath} due to the watcher failing to notify of updates, read ${totalContentRead} bytes, but size is supposed to be ${size} bytes`,
																BLOB_UNAVAILABLE_STATUS
															)
														);
													} else {
														onError(
															new BlobReadError(
																`File read timed out reading from ${filePath}, read ${totalContentRead} bytes, but size is supposed to be ${size} bytes`,
																BLOB_UNAVAILABLE_STATUS
															)
														);
													}
												}
											}, getBlobReadTimeout()).unref();
										}
									} else {
										if (previouslyFinishedWriting) {
											// we verified that the blob was finished writing before the last read, we can confidently say it is incomplete
											onError(new BlobReadError('Blob is incomplete', BLOB_CORRUPT_STATUS));
										} else {
											previouslyFinishedWriting = true;
											readMore(resolve, reject); // try again (possibly for the last time) now that we know the status of the file writing
										}
										// do NOT close the controller, or the error won't propagate to the stream
									}
									return;
								}
								settled = true;
								closeFd();
								controller.close();
								resolve();
							});
						} else {
							buffer = buffer.subarray(0, bytesRead);
						}
						if (start !== undefined || end !== undefined) {
							// content offset of the first byte currently in `buffer`. The 8-byte header is only
							// present in — and stripped from — the first read at file position 0; every later read
							// starts HEADER_SIZE into the file relative to its content offset.
							const contentStart = position === 0 ? 0 : position - HEADER_SIZE;
							if (start && totalContentRead < start) {
								// we are before the start of the slice. Seek straight to it (HEADER_SIZE + start)
								// instead of reading and discarding a 256KB buffer per chunk from byte 0. The header
								// has already been validated and the size detected on the first read (#1457).
								position = HEADER_SIZE + start;
								totalContentRead = start;
								return readMore(resolve, reject);
							}
							if (end && totalContentRead >= end) {
								// we are past or reached the end of the slice, so we have reached the end, indicate
								if (totalContentRead > end) buffer = buffer.subarray(0, end - contentStart);
								totalContentRead = size = end;
							}
							if (start && start > contentStart) {
								// we need to skip ahead to the start of the slice within this chunk
								buffer = buffer.subarray(start - contentStart);
							}
						}
						position += bytesRead;
						try {
							controller.enqueue(buffer);
						} catch (error) {
							// we need to catch the error here, because if the controller is closed, it will throw an error
							// but we still want to resolve the promise
							logger.debug?.('Error enqueuing chunk', error);
							return resolve();
						}
						if (totalContentRead === size) {
							settled = true;
							closeFd();
							controller.close();
						}
						resolve();
					});
				});
			},
			cancel() {
				cancelled = true;
				teardownCompressedRead?.();
				closeFd(); // releases the hold, including when cancelled before any open succeeded
				clearTimeout(timer);
				clearTimeout(openTimer);
				closeWatcher();
			},
		});
		function checkIfIsBeingWritten() {
			if (isBeingWritten === undefined) {
				const store = storageInfo.store;
				const lockKey = storageInfo.fileId + ':blob';
				isBeingWritten = !store.tryLock(lockKey, () => {
					isBeingWritten = false;
				});
				if (!isBeingWritten) store.unlock(lockKey);
			}
			return isBeingWritten;
		}
	}
	slice(start: number, end: number, type?: string): Blob {
		const sourceStorageInfo = storageInfoForBlob.get(this);
		const slicedBlob = new FileBackedBlob(type && { type });
		if (sourceStorageInfo?.fileId) {
			const slicedStorageInfo = {
				...sourceStorageInfo,
				fileState: (sourceStorageInfo.fileState ??= {}),
				start,
				end,
			};
			storageInfoForBlob.set(slicedBlob, slicedStorageInfo);
			if (this.size != undefined)
				slicedBlob.size = (end == undefined ? this.size : Math.min(end, this.size)) - (start ?? 0);
		} else if (sourceStorageInfo?.contentBuffer) {
			const slicedStorageInfo = {
				...sourceStorageInfo,
				contentBuffer: sourceStorageInfo.contentBuffer.subarray(start, end),
			};
			storageInfoForBlob.set(slicedBlob, slicedStorageInfo);
			slicedBlob.size = (end ?? this.size) - start;
		} else {
			// TODO: Implement this
			throw new Error('Can not slice a streaming blob that is not backed by a file');
		}
		return slicedBlob as any;
	}
	get written() {
		return storageInfoForBlob.get(this)?.saving ?? Promise.resolve();
	}
}
const DEFAULT_RECLAMATION_DELAY = 2000;
let reclamationDelayOverride: number | undefined;
// A held file is reclaimed once its wait reaches this age, so a hold that is never released (an
// abandoned replication send whose thread died with the lock) cannot pin a file forever. Set above
// the replication blob timeout (900s) so it cannot expire under a send that is still legitimately
// running; a cap that fires is logged, since it deletes bytes something claimed to need.
const RECLAMATION_AGE_CAP = 1_200_000;
// Backstop poll interval for a held entry: a hold released on another thread cannot notify this one.
const HELD_RECHECK_INTERVAL = 1000;

interface PendingReclamation {
	blobs: WeakRef<Blob>[];
	seenBlobs: WeakSet<Blob>;
	fileInfo: BlobFileInfo;
	watch: BlobWatch | undefined;
	// `watch.references` as of the last supersession; undefined while the file cannot be watched
	references: number | undefined;
	deadline: number;
	enqueuedAt: number;
	supersededAt: number;
	unlinking?: boolean;
	waiters?: Array<{ resolve: () => void; reject: (error: Error) => void }>;
}
// Keyed by file path, which is unique per store — a fileId is a per-store counter, so two databases
// can hold the same one.
const pendingReclamation = new Map<string, PendingReclamation>();
let reclamationTimer: NodeJS.Timeout | undefined;
let nextReclamationDeadline = Infinity;
// Deadline of the entry at the back of the queue; see enqueue().
let queueTailDeadline = 0;

/**
 * How long a superseded blob file stays on disk. Blob deletion is driven by record supersession —
 * `RecordEncoder` unlinks the prior row's blobs on every write — but the file is opened lazily, by
 * path, when a consumer calls `stream()`/`bytes()`, so a reader that resolved the record just
 * before the write opens a file that is already gone. On the HTTP path that ENOENT lands after the
 * response headers are committed. The delay is what covers that gap, and 500ms was too short for a
 * slow or backpressured response; the cost of the larger default is only the churn produced within
 * the window. Configurable via storage.blobRetention; 0 reclaims as soon as the queue drains.
 */
function getReclamationDelay(): number {
	const configured = reclamationDelayOverride ?? envGet(CONFIG_PARAMS.STORAGE_BLOBRETENTION);
	if (configured == null) return DEFAULT_RECLAMATION_DELAY;
	const delay = Number(configured);
	if (!Number.isFinite(delay) || delay < 0) {
		if (!invalidRetentionLogged) {
			invalidRetentionLogged = true;
			logger.warn?.(
				`Ignoring invalid storage.blobRetention value ${configured}; using the default of ${DEFAULT_RECLAMATION_DELAY}ms`
			);
		}
		return DEFAULT_RECLAMATION_DELAY;
	}
	return Math.min(delay, MAX_SET_TIMEOUT_MS);
}
let invalidRetentionLogged = false;

// Cross-worker state for one blob file, in the store's shared buffer — the same mechanism the blob
// file-id allocator above uses. Two Int32 slots:
//   [HOLDS]      how many consumers are using the file right now, across every worker
//   [WATCHES]    how many reclamation watches are registered for files in this slot, across every worker
// A lock cannot express either: it is binary, so it cannot count concurrent holders, and it carries
// no signal a reclaiming worker can read other than "taken".
const HOLDS = 0;
const WATCHES = 1;
// Claimed by a reclaimer that has established there are no holders. A hold that arrives afterwards
// sees a negative count and knows the file is already going away, which closes the window between
// checking for holders and unlinking.
const RECLAIMING = -1 << 20;
// One fixed table per store rather than a buffer per fileId: `getUserSharedBuffer` documents no
// eviction, and every other use in Harper keys a small fixed set ('next-id', 'blob-file-id'), so a
// key per blob would grow without bound on a churning table. A hold on a colliding file retains
// another file, and an active reclaim claim can refuse an encoder or new holder conservatively. A
// colliding watch only sends an encoder to the registry below, which is exact.
const HOLD_TABLE_SLOTS = 4096;
const holdTables = new WeakMap<object, Int32Array>();

function blobHoldTable(store: any): Int32Array {
	let table = holdTables.get(store);
	if (!table) {
		const buffer = store.getUserSharedBuffer('blob-hold-table', new ArrayBuffer(HOLD_TABLE_SLOTS * 8));
		table = new Int32Array(buffer, 0, HOLD_TABLE_SLOTS * 2);
		holdTables.set(store, table);
	}
	return table;
}

function blobHoldSlot(fileId: string): number {
	let hash = 0;
	for (let i = 0; i < fileId.length; i++) hash = (hash * 31 + fileId.charCodeAt(i)) | 0;
	return ((hash >>> 0) % HOLD_TABLE_SLOTS) * 2;
}

/** The two shared counters for a blob file: `[slot + HOLDS]` and `[slot + WATCHES]`. */
function blobHoldState(store: any, fileId: string): { table: Int32Array; slot: number } | undefined {
	try {
		return { table: blobHoldTable(store), slot: blobHoldSlot(fileId) };
	} catch (error) {
		// A closed store cannot supply the buffer; the caller treats that as "cannot establish state"
		logger.debug?.('Could not get shared blob hold state', fileId, error);
		return undefined;
	}
}

// A watch is how a reclaimer learns that a record version encoded on any worker references its file
// again. The reclaimer publishes the file's id in a cell of the store's shared registry, and an
// encoder marks only cells holding its own file's id, so a reference to one file cannot cancel
// another file's reclamation (#5309). Cell values: 0 free, id + 1 armed, -(id + 1) referenced. The
// registry holds only files awaiting reclamation right now and grows by whole segments under a
// fixed set of buffer names, never one per file.
const WATCH_BUCKET_CELLS = 4;
const WATCH_SEGMENT_BUCKET_BITS = 10; // segment n has 2 ** (10 + n) buckets
const MAX_WATCH_SEGMENTS = 11;

interface BlobWatch {
	registry: WatchRegistry;
	fileId: string;
	table: Int32Array;
	slot: number;
	segment: number;
	cells: BigInt64Array;
	index: number;
	armed: bigint;
	// References harvested from the cell on this thread. Each user compares against its own snapshot,
	// so a later supersession starts from now without hiding the reference from an earlier one.
	references: number;
	users: number;
}
interface WatchRegistry {
	// [0] how many segments exist; [1 + n] how many cells of segment n are in use
	counts: Int32Array;
	segments: BigInt64Array[];
	watches: Map<string, BlobWatch>;
}
const watchRegistries = new WeakMap<object, WatchRegistry>();
// A worker that exits on its own withdraws its cells; nothing else would, as they live in shared memory.
const registriesWatching = new Set<WatchRegistry>();
let withdrawsWatchesOnExit = false;
function withdrawWatchesOnExit(): void {
	for (const registry of registriesWatching) {
		for (const watch of [...registry.watches.values()]) {
			watch.users = 1;
			unwatchBlobFile(watch);
		}
	}
}
const WATCH_REGISTRY_FULL_LOG_INTERVAL = 60_000;
let watchRegistryFullLoggedAt = 0;

function watchRegistry(store: any): WatchRegistry {
	let registry = watchRegistries.get(store);
	if (!registry) {
		registry = {
			counts: new Int32Array(
				store.getUserSharedBuffer('blob-watch-segments', new Int32Array(1 + MAX_WATCH_SEGMENTS).buffer)
			),
			segments: [],
			watches: new Map(),
		};
		watchRegistries.set(store, registry);
	}
	return registry;
}

function watchSegment(store: any, registry: WatchRegistry, segment: number): BigInt64Array {
	return (registry.segments[segment] ??= new BigInt64Array(
		store.getUserSharedBuffer(
			`blob-watch-segment:${segment}`,
			new ArrayBuffer((WATCH_BUCKET_CELLS * BigInt64Array.BYTES_PER_ELEMENT) << (WATCH_SEGMENT_BUCKET_BITS + segment))
		)
	));
}

/**
 * The number a file is watched under. Only the spelling its path was derived from counts (lowercase
 * hex with no leading zero), so two spellings of one number, which are two paths, never share a
 * watch, and nothing negative can encode as the free or the referenced value of a cell.
 */
function watchedFileNumber(fileId: string): number | undefined {
	if (typeof fileId !== 'string') return;
	const length = fileId.length;
	// 14 digits reach past the safe integers unless the first is 1
	if (length === 0 || length > 14 || (length === 14 && fileId.charCodeAt(0) !== 0x31)) return;
	if (length > 1 && fileId.charCodeAt(0) === 0x30) return;
	let id = 0;
	for (let i = 0; i < length; i++) {
		const code = fileId.charCodeAt(i);
		let digit: number;
		if (code >= 0x30 && code <= 0x39) digit = code - 0x30;
		else if (code >= 0x61 && code <= 0x66) digit = code - 0x57;
		else return;
		id = id * 16 + digit;
	}
	return id;
}

function watchBucket(id: number, segment: number): number {
	// a multiplier of its own per segment, so files that share a full bucket spill to unrelated ones
	const hash = Math.imul((id / 0x100000000) ^ id, 0x9e3779b1 + segment * 0x3c6ef372) >>> 0;
	return (hash >>> (32 - WATCH_SEGMENT_BUCKET_BITS - segment)) * WATCH_BUCKET_CELLS;
}

/**
 * Start, or share, this thread's watch on a file. The order of publication is what lets an encoder
 * that starts after this returns always find the cell: the slot's count, the segment and its count,
 * then the cell. Withdrawal runs in reverse. Returns undefined when the file cannot be watched;
 * nothing may then unlink it on the strength of "not referenced".
 */
function watchBlobFile(fileInfo: BlobFileInfo | undefined): BlobWatch | undefined {
	const store = fileInfo?.store;
	const fileId = fileInfo?.fileId;
	if (!store || !fileId) return;
	const id = watchedFileNumber(fileId);
	const state = id === undefined ? undefined : blobHoldState(store, fileId);
	if (!state) return;
	let counted = false;
	try {
		const registry = watchRegistry(store);
		const existing = registry.watches.get(fileId);
		if (existing) {
			existing.users++;
			return existing;
		}
		const armed = BigInt(id) + 1n;
		// before anything is published, so a failure here leaves no cell behind
		if (!withdrawsWatchesOnExit) {
			withdrawsWatchesOnExit = true;
			try {
				process.on('exit', withdrawWatchesOnExit);
			} catch (error) {
				withdrawsWatchesOnExit = false;
				throw error;
			}
		}
		Atomics.add(state.table, state.slot + WATCHES, 1);
		counted = true;
		for (let segment = 0; segment < MAX_WATCH_SEGMENTS; segment++) {
			const cells = watchSegment(store, registry, segment);
			if (Atomics.load(registry.counts, 0) === segment)
				Atomics.compareExchange(registry.counts, 0, segment, segment + 1);
			const bucket = watchBucket(id, segment);
			let full = true;
			for (let index = bucket; full && index < bucket + WATCH_BUCKET_CELLS; index++) {
				full = Atomics.load(cells, index) !== 0n;
			}
			if (full) continue;
			Atomics.add(registry.counts, 1 + segment, 1);
			for (let index = bucket; index < bucket + WATCH_BUCKET_CELLS; index++) {
				if (Atomics.load(cells, index) !== 0n || Atomics.compareExchange(cells, index, 0n, armed) !== 0n) continue;
				const watch = {
					registry,
					fileId,
					table: state.table,
					slot: state.slot,
					segment,
					cells,
					index,
					armed,
					references: 0,
					users: 1,
				};
				registry.watches.set(fileId, watch);
				registriesWatching.add(registry);
				return watch;
			}
			Atomics.sub(registry.counts, 1 + segment, 1);
		}
		const now = Date.now();
		if (now - watchRegistryFullLoggedAt >= WATCH_REGISTRY_FULL_LOG_INTERVAL) {
			watchRegistryFullLoggedAt = now;
			logger.warn?.(
				'The blob reclamation watch registry is full; superseded blob files are being left for cleanup_orphan_blobs'
			);
		}
	} catch (error) {
		logger.debug?.('Could not watch blob file for reclamation', fileId, error);
	}
	if (counted) Atomics.sub(state.table, state.slot + WATCHES, 1);
}

function unwatchBlobFile(watch: BlobWatch | undefined): void {
	if (!watch || watch.users === 0 || --watch.users > 0) return;
	const { registry } = watch;
	if (registry.watches.get(watch.fileId) === watch) registry.watches.delete(watch.fileId);
	if (registry.watches.size === 0) registriesWatching.delete(registry);
	Atomics.store(watch.cells, watch.index, 0n);
	Atomics.sub(registry.counts, 1 + watch.segment, 1);
	Atomics.sub(watch.table, watch.slot + WATCHES, 1);
}

function blobReferencesSeen(watch: BlobWatch): number {
	if (Atomics.compareExchange(watch.cells, watch.index, -watch.armed, watch.armed) === -watch.armed) watch.references++;
	return watch.references;
}

/**
 * The count a user that has just joined the watch compares against. A cell this user's own call
 * published has no earlier mark to discard, and harvesting it would hide an encode that found it.
 */
function newUserBaseline(watch: BlobWatch): number {
	return watch.users === 1 ? watch.references : blobReferencesSeen(watch);
}

function noteBlobReference(state: { table: Int32Array; slot: number }, store: any, fileId: string): void {
	if (Atomics.load(state.table, state.slot + WATCHES) === 0) return;
	const id = watchedFileNumber(fileId);
	if (id === undefined) return;
	const armed = BigInt(id) + 1n;
	const registry = watchRegistry(store);
	for (let segment = Atomics.load(registry.counts, 0); segment-- > 0;) {
		if (Atomics.load(registry.counts, 1 + segment) === 0) continue;
		const cells = watchSegment(store, registry, segment);
		const bucket = watchBucket(id, segment);
		for (let index = bucket; index < bucket + WATCH_BUCKET_CELLS; index++) {
			if (Atomics.load(cells, index) === armed) Atomics.compareExchange(cells, index, armed, -armed);
		}
	}
}

/** Exposed for tests that need to act as a second worker against the same shared state. */
export function getBlobHoldStateForTesting(store: any, fileId: string) {
	const state = blobHoldState(store, fileId);
	return {
		...state,
		get pendingReclamation() {
			for (const pending of pendingReclamation.values())
				if (pending.fileInfo?.store === store && pending.fileInfo.fileId === fileId) return true;
			return false;
		},
		get watches() {
			return Atomics.load(state.table, state.slot + WATCHES);
		},
		// the shared-state half of another worker's encode of a record that references this file
		reference() {
			noteBlobReference(state, store, fileId);
		},
		watch() {
			let watch = watchBlobFile({ store, fileId });
			const references = watch && newUserBaseline(watch);
			return {
				registered: !!watch,
				segment: watch ? watch.segment : -1,
				referenced: () => !!watch && blobReferencesSeen(watch) !== references,
				release: () => {
					unwatchBlobFile(watch);
					watch = undefined;
				},
			};
		},
	};
}

/**
 * Retain a blob file until the returned release function is called (or the age cap is reached), for
 * a consumer whose need for the bytes outlives the record version that referenced them — primarily
 * replication, where a peer that has not yet fetched a superseded blob gets a clean 404 from the
 * sender, classifies it as unrecoverable at source, and advances its resume cursor past a record
 * whose bytes it will never have (harper-pro#403/#388).
 *
 * Counted in shared memory, not in this thread's map: the consumer and the write that supersedes it
 * routinely run on different worker threads, so a thread-local signal would be invisible to the
 * thread that does the unlinking.
 *
 * Returns null when the file is already being reclaimed — the bytes may be gone, and no hold can
 * bring them back.
 */
export function holdBlobFile(blob: Blob): (() => void) | null {
	const storageInfo = storageInfoForBlob.get(blob);
	const fileId = storageInfo?.fileId;
	const store = storageInfo?.store;
	if (!fileId || !store) return () => {};
	const state = blobHoldState(store, fileId);
	if (!state) return () => {};
	const { table, slot } = state;
	if (Atomics.add(table, slot + HOLDS, 1) < 0) {
		Atomics.sub(table, slot + HOLDS, 1);
		return null;
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		Atomics.sub(table, slot + HOLDS, 1);
	};
}

/**
 * Whether a record version referencing the file has been encoded since it was last superseded.
 * Without a watch nothing can show that none was, so the file counts as referenced.
 */
function referencedSinceSuperseded(pending: PendingReclamation): boolean {
	if (pending.watch) return blobReferencesSeen(pending.watch) !== pending.references;
	return !!(pending.fileInfo.store && pending.fileInfo.fileId);
}

/**
 * Whether an open read snapshot can still see the record version that referenced this file. A blob
 * reference is fixed when a reader's snapshot is taken, not when the record is decoded, so a reader
 * inside a transaction is entitled to these bytes for as long as its snapshot lives — which is the
 * gap between resolving a record and calling stream() that a time window can only approximate.
 *
 * `getOldestSnapshotTimestamp()` reports the oldest unreleased snapshot in whole unix SECONDS, or 0
 * when none is held. Reads outside a transaction take no snapshot at all ("no transaction means read
 * latest", DatabaseTransaction.getReadTxn), and LMDB exposes no equivalent, so both fall through to
 * the retention window. The second of granularity is padded rather than rounded: a snapshot opened
 * in the same second as the supersession is treated as possibly older than it.
 */
function snapshotStillSees(storageInfo: BlobFileInfo | undefined, supersededAt: number): boolean {
	const oldestSnapshotSeconds = storageInfo?.store?.getOldestSnapshotTimestamp?.();
	if (!oldestSnapshotSeconds) return false;
	return oldestSnapshotSeconds * 1000 <= supersededAt + 1000;
}

/**
 * Undo a reclaimer's claim once its unlink has landed, leaving the slot usable again. Subtracted, because a hold that
 * the claim refuses adds its count before it takes it back.
 */
function releaseReclaimClaim(storageInfo: BlobFileInfo | undefined): void {
	const store = storageInfo?.store;
	const fileId = storageInfo?.fileId;
	if (!store || !fileId) return;
	const state = blobHoldState(store, fileId);
	if (state) Atomics.sub(state.table, state.slot + HOLDS, RECLAIMING);
}

/**
 * Whether anything is still using the file. `claim` is for the reclaimer: it atomically takes the
 * count from 0 to RECLAIMING so a hold cannot be acquired between this check and the unlink.
 */
function isBlobHeld(storageInfo: BlobFileInfo | undefined, claim = false): boolean {
	const store = storageInfo?.store;
	const fileId = storageInfo?.fileId;
	if (!store || !fileId) return false;
	const state = blobHoldState(store, fileId);
	if (!state) throw new Error(`Could not read hold state for blob ${fileId}`);
	if (claim) return Atomics.compareExchange(state.table, state.slot + HOLDS, 0, RECLAIMING) !== 0;
	return Atomics.load(state.table, state.slot + HOLDS) > 0;
}

/**
 * Cancel a queued reclamation because a record version being written references the file again: the
 * retain-on-update check covers only the write that supersedes, not a file already queued by an
 * earlier one. Cancelling at encode rather than at commit means an aborted write leaves the file
 * unreclaimed until the orphan sweeper runs (#2156) — chosen deliberately over the alternative
 * failure, which is unlinking a file the committed record still points at.
 *
 * The signal is recorded in shared memory as well as in this worker's queue, because the worker that
 * queued the reclamation may not be this one.
 */
function cancelBlobReclamation(storageInfo: StorageInfo): void {
	if (!storageInfo?.fileId || !storageInfo.store) return;
	const state = blobHoldState(storageInfo.store, storageInfo.fileId);
	if (state) {
		let signalled = true;
		try {
			noteBlobReference(state, storageInfo.store, storageInfo.fileId);
		} catch (error) {
			// A watch that cannot be reached cannot be told about this reference, so the write must not land.
			logger.debug?.('Could not signal a blob reference to pending reclamations', storageInfo.fileId, error);
			signalled = false;
		}
		// Marked before this load, so a reclaimer that claims afterwards reads the mark (see runReclamation).
		if (!signalled || Atomics.load(state.table, state.slot + HOLDS) < 0) {
			throw new BlobReclamationBusyError();
		}
	}
	if (pendingReclamation.size === 0) return;
	let filePath: string;
	try {
		filePath = getFilePath(storageInfo);
	} catch (error) {
		logger.debug?.('Could not resolve blob path to cancel pending reclamation', error);
		return;
	}
	const pending = pendingReclamation.get(filePath);
	if (!pending) return;
	dropReclamation(filePath, pending);
	if (pendingReclamation.size === 0) resetDrainedQueue();
}

function dropReclamation(filePath: string, pending: PendingReclamation, error?: Error): void {
	pendingReclamation.delete(filePath);
	endReclamationWatch(pending);
	settleReclamationWaiters(pending, error);
}

function keepReferencedFile(filePath: string, pending: PendingReclamation): void {
	const unwatched = !pending.watch;
	dropReclamation(
		filePath,
		pending,
		unwatched
			? new Error(`Blob ${pending.fileInfo.fileId} could not be watched for reclamation; its file was kept`)
			: undefined
	);
}

function endReclamationWatch(pending: PendingReclamation): void {
	unwatchBlobFile(pending.watch);
	pending.watch = undefined;
}

/** A drained queue has no tail to order against and nothing left to wake up for. */
function resetDrainedQueue(): void {
	queueTailDeadline = 0;
	if (reclamationTimer) {
		clearTimeout(reclamationTimer);
		reclamationTimer = undefined;
		nextReclamationDeadline = Infinity;
	}
}

/**
 * Delete the file for the blob
 * @param blob
 */
export function deleteBlob(blob: Blob): void {
	queueBlobReclamation(blob);
}

/**
 * Delete a received blob's file if no write stored it. Only the received instance can bring a new file its first
 * reference, so a file it was never encoded with has none.
 */
export function deleteUnstoredBlob(blob: Blob): void {
	if (storageInfoForBlob.get(blob)?.recordId === undefined) deleteBlob(blob);
}

export function deleteBlobAndWait(blob: Blob): Promise<void> {
	return new Promise((resolve, reject) => {
		try {
			queueBlobReclamation(blob, { resolve, reject });
		} catch (error) {
			reject(error);
		}
	});
}

function queueBlobReclamation(
	blob: Blob,
	waiter?: { resolve: () => void; reject: (error: Error) => void },
	capturedReferences?: number
): void {
	// do we even need to check for completion here?
	const filePath = getFilePathForBlob(blob as any);
	if (!filePath) {
		waiter?.resolve();
		return;
	}
	const now = Date.now();
	const storageInfo = storageInfoForBlob.get(blob);
	// Reusing the queued entry when two writes supersede the same file keeps the age cap measuring
	// from the first supersession and tracks every live blob instance that carries the condemned fileId.
	const pending = pendingReclamation.get(filePath) ?? {
		blobs: [],
		seenBlobs: new WeakSet<Blob>(),
		fileInfo: { store: storageInfo?.store, fileId: storageInfo?.fileId },
		watch: undefined,
		references: undefined,
		deadline: 0,
		enqueuedAt: now,
		supersededAt: now,
	};
	// A supersession takes its baseline from now, so a later one re-arms an entry that is already
	// marked. A capture has already compared its own count, and reading the cell again here would
	// absorb a mark that landed since.
	if (!pending.unlinking) {
		if (pending.watch) pending.references = capturedReferences ?? blobReferencesSeen(pending.watch);
		else {
			pending.watch = watchBlobFile(pending.fileInfo);
			pending.references = pending.watch && (capturedReferences ?? newUserBaseline(pending.watch));
		}
	}
	if (!pending.seenBlobs.has(blob)) {
		pending.seenBlobs.add(blob);
		pending.blobs.push(new WeakRef(blob));
	}
	if (waiter) (pending.waiters ??= []).push(waiter);
	if (pending.unlinking) {
		if (storageInfo) discardStorage(storageInfo);
		return;
	}
	scheduleReclamation(enqueue(filePath, pending, Math.max(pending.deadline, now + getReclamationDelay())));
}

function settleReclamationWaiters(pending: PendingReclamation | undefined, error?: Error): void {
	if (!pending?.waiters) return;
	for (const waiter of pending.waiters) {
		if (error) waiter.reject(error);
		else waiter.resolve();
	}
	pending.waiters = undefined;
}

/**
 * (Re-)insert an entry at the back of the queue with a deadline no earlier than the entry already
 * there. Deadlines are therefore non-decreasing, which is what lets the drain stop at the first
 * entry not yet due instead of scanning the whole queue on every wakeup — at the cost that a
 * shortened delay (reconfigured `storage.blobRetention`) takes effect no sooner than the entries
 * queued ahead of it.
 */
function enqueue(filePath: string, pending: PendingReclamation, deadline: number): number {
	pending.deadline = Math.max(deadline, queueTailDeadline);
	queueTailDeadline = pending.deadline;
	pendingReclamation.delete(filePath);
	pendingReclamation.set(filePath, pending);
	return pending.deadline;
}

function scheduleReclamation(deadline: number): void {
	if (reclamationTimer && deadline >= nextReclamationDeadline) return;
	if (reclamationTimer) clearTimeout(reclamationTimer);
	nextReclamationDeadline = deadline;
	const delay = Math.min(Math.max(0, deadline - Date.now()), MAX_SET_TIMEOUT_MS);
	reclamationTimer = setTimeout(runReclamation, delay);
	// Unref-ed: the plain timer this replaced kept the process alive for its 500ms, but the window is
	// now long enough that doing the same would hold a shutting-down process open for seconds per
	// drain. A process that exits inside the window leaves its superseded files for the orphan
	// sweeper — the same outcome as a crash inside the old 500ms, and the safe direction. Flushing
	// the queue on `beforeExit` is NOT the alternative: that event fires whenever a thread's loop
	// transiently empties, not only at shutdown, so it deletes files that are still inside their
	// window or actively held.
	reclamationTimer.unref?.();
}

function runReclamation(): void {
	reclamationTimer = undefined;
	nextReclamationDeadline = Infinity;
	const now = Date.now();
	const ageCap = Math.max(RECLAMATION_AGE_CAP, getReclamationDelay());
	let earliest = Infinity;
	for (const [filePath, pending] of pendingReclamation) {
		if (pending.unlinking) continue;
		// Unlinking during a restore would delete bytes it just wrote at this path.
		if (isBlobRestoreFenced(pending.fileInfo?.store)) continue;
		if (pending.deadline > now) {
			earliest = pending.deadline;
			break; // insertion order is deadline order; nothing behind this entry is due
		}
		const storageInfo = pending.fileInfo;
		const expired = now - pending.enqueuedAt >= ageCap;
		let held: boolean;
		try {
			if (referencedSinceSuperseded(pending)) {
				// A record version referencing this file again was written, possibly on another worker.
				// The file is live; drop the reclamation rather than unlinking under it.
				keepReferencedFile(filePath, pending);
				continue;
			}
			// A snapshot that can still see the superseded version pins the file as surely as a hold.
			// Checked before claiming so the claim is not taken and immediately handed back.
			if (!expired && snapshotStillSees(storageInfo, pending.supersededAt)) {
				const deferred = enqueue(filePath, pending, now + HELD_RECHECK_INTERVAL);
				if (deferred < earliest) earliest = deferred;
				continue;
			}
			// Claim it in the same operation that establishes there are no holders, so a hold cannot
			// slip in between. Not claimed once expired: the age cap deliberately reclaims held bytes.
			held = isBlobHeld(storageInfo, !expired);
			// Read again under the claim: an encoder marks before it checks for the claim, so one that
			// did not see the claim has left its mark here.
			if (referencedSinceSuperseded(pending)) {
				if (!held && !expired) releaseReclaimClaim(storageInfo);
				keepReferencedFile(filePath, pending);
				continue;
			}
		} catch (error) {
			// Reading shared state can fail on a closed store, and this is a timer callback: throwing
			// here takes the worker down. A store that never reopens would retry forever, so an
			// unreadable entry still ages out through the cap.
			logger.debug?.('Could not determine blob hold state; deferring reclamation', filePath, error);
			if (!expired) {
				const deferred = enqueue(filePath, pending, now + HELD_RECHECK_INTERVAL);
				if (deferred < earliest) {
					earliest = deferred;
				}
				continue;
			}
			held = false;
		}
		if (held && !expired) {
			// A release only drops the count, so this poll finds it. Bounded below because a 0ms delay would
			// spin the timer. Re-queuing also guarantees the age cap gets a wakeup if the holder never releases.
			const recheck = Math.min(
				now + Math.max(getReclamationDelay(), HELD_RECHECK_INTERVAL),
				pending.enqueuedAt + ageCap
			);
			const deferred = enqueue(filePath, pending, recheck);
			if (deferred < earliest) {
				earliest = deferred;
			}
			continue;
		}
		if (held) {
			logger.warn?.(
				`Reclaiming blob file ${filePath} after ${Math.round((now - pending.enqueuedAt) / 1000)}s: it is ` +
					`still held, but has reached the blob retention age cap`
			);
		}
		// Keep the entry until the unlink lands so a concurrent re-reference can tell that the file is
		// already going away instead of silently adopting a doomed path.
		pending.unlinking = true;
		// Once reclamation has claimed this file, a later write must not preserve its soon-to-be-deleted
		// fileId. The retention window above still permits legitimate re-references before this point.
		for (const blobRef of pending.blobs) {
			const blob = blobRef.deref();
			if (!blob) continue;
			const instanceStorageInfo = storageInfoForBlob.get(blob);
			if (instanceStorageInfo) discardStorage(instanceStorageInfo);
		}
		const unlinkDone = beginBlobUnlink(blobSaveDatabaseName(storageInfo?.store));
		unlink(filePath, (error) => {
			unlinkDone();
			// An unclaimed age-cap unlink can be overtaken by a new entry for the same path.
			if (pendingReclamation.get(filePath) === pending) pendingReclamation.delete(filePath);
			endReclamationWatch(pending);
			if (pendingReclamation.size === 0) queueTailDeadline = 0;
			// Hand the slot back: it is shared by hash, so leaving it claimed would make every later
			// hold on a colliding fileId report the file as already reclaimed.
			if (!expired) releaseReclaimClaim(storageInfo);
			if (error && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
				logger.debug?.('Error trying to remove blob file', error);
				settleReclamationWaiters(pending, error);
			} else settleReclamationWaiters(pending);
		});
	}
	if (earliest !== Infinity) scheduleReclamation(earliest);
}

/**
 * Test knob: the delay between a blob being superseded and its file being reclaimed. `undefined`
 * restores the configured value.
 */
export function setDeletionDelay(delay: number | undefined) {
	reclamationDelayOverride = delay;
}
export type BlobCreationOptions = {
	type?: string; // the MIME type of the blob
	compress?: boolean; // compress the data with deflate
	flush?: boolean; // flush to disk after writing and before resolving the finished promise
	size?: number; // the size of the data, if known ahead of time
	saveBeforeCommit?: boolean; // save the blob before the transaction is committed
};
/**
 * `StorageInfo.contentBuffer` must always hold a `Buffer`: `Buffer.prototype.toString()` decodes
 * UTF-8, while the inherited `Uint8Array.prototype.toString()` joins the byte values with commas.
 */
function asBuffer(bytes: Uint8Array): Buffer {
	return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

type BlobCompressionEntry = false | { codec?: 'deflate'; threshold?: number };
const DEFAULT_COMPRESSION_THRESHOLD = FILE_STORAGE_THRESHOLD;
/**
 * Already-compressed containers (the deployment recorder writes `application/gzip`). An operator entry
 * for the same key overrides these; a broader operator wildcard does not — specificity beats origin.
 */
const BUILT_IN_COMPRESSION_ENTRIES: Record<string, BlobCompressionEntry> = {
	'application/gzip': false,
	'application/zip': false,
	'application/zstd': false,
	'image/*': false,
	'video/*': false,
	'audio/*': false,
};
/** The matcher works on the canonical lowercase base media type, with any `;` parameters stripped. */
function normalizeContentType(type: string | undefined): string {
	if (!type) return '';
	const parametersStart = type.indexOf(';');
	return (parametersStart === -1 ? type : type.slice(0, parametersStart)).trim().toLowerCase();
}
// The normalized policy map is rebuilt only when the configured value object changes identity, so
// the per-save cost is one config lookup and a reference compare.
let compressionPolicyForConfig: unknown;
let compressionPolicy: Map<string, BlobCompressionEntry> | null = null;
let invalidCompressionConfigLogged = false;
function getBlobCompressionPolicy(): Map<string, BlobCompressionEntry> | null {
	const configured = envGet(CONFIG_PARAMS.STORAGE_BLOBS_COMPRESSION);
	if (configured === compressionPolicyForConfig) return compressionPolicy;
	compressionPolicyForConfig = configured;
	compressionPolicy = null;
	if (configured == null) return null;
	if (typeof configured !== 'object' || Array.isArray(configured)) {
		if (!invalidCompressionConfigLogged) {
			invalidCompressionConfigLogged = true;
			logger.warn?.('Ignoring invalid storage.blobs.compression value; expected a map of content types');
		}
		return null;
	}
	const policy = new Map<string, BlobCompressionEntry>(Object.entries(BUILT_IN_COMPRESSION_ENTRIES));
	for (const [key, entry] of Object.entries(configured as Record<string, BlobCompressionEntry>)) {
		policy.set(normalizeContentType(key) || 'default', entry);
	}
	compressionPolicy = policy;
	return policy;
}
/**
 * Whether a new blob of `type` and (uncompressed) `size` should be deflate-compressed on disk,
 * per the opt-in `storage.blobs.compression` map. Absent config means never. Matching precedence
 * is exact type, then `type/*`, then `default`. An unknown size never compresses: the threshold
 * cannot be evaluated, and compressing a small streamed write under a large configured threshold
 * would violate the operator's limit.
 */
export function resolveBlobCompression(type: string | undefined, size: number | undefined): boolean {
	const policy = getBlobCompressionPolicy();
	if (!policy) return false;
	const normalized = normalizeContentType(type);
	let entry = policy.get(normalized);
	if (entry === undefined && normalized) {
		const slash = normalized.indexOf('/');
		if (slash > 0) entry = policy.get(normalized.slice(0, slash + 1) + '*');
	}
	entry ??= policy.get('default');
	if (!entry) return false;
	if (entry.codec !== undefined && entry.codec !== 'deflate') return false; // enforced by config validation; fail safe
	if (size === undefined) return false;
	return size >= (entry.threshold ?? DEFAULT_COMPRESSION_THRESHOLD);
}
/**
 * Create a blob from a readable stream or a buffer by creating a file in the blob storage path with a new unique internal id, that
 * can be saved/stored.
 * @param source
 */
export function createBlob(
	source: Uint8Array | NodeJS.ReadableStream | string | Iterable<Uint8Array> | AsyncIterator<Uint8Array>,
	options?: BlobCreationOptions
): Blob {
	const blob = new FileBackedBlob(options);
	const storageInfo: StorageInfo = {
		storageIndex: 0,
		fileId: null,
		flush: options?.flush,
		compress: options?.compress,
	};
	storageInfoForBlob.set(blob, storageInfo);
	if (source instanceof Uint8Array) {
		blob.size = source.length;
		storageInfo.contentBuffer = asBuffer(source);
	} else if (source instanceof Readable) {
		storageInfo.source = source;
	} else if (typeof source === 'string') storageInfo.contentBuffer = Buffer.from(source);
	else if (source?.[Symbol.asyncIterator] || source?.[Symbol.iterator])
		storageInfo.source = Readable.from(source as any);
	else throw new Error('Invalid source type');
	return blob as any;
}
_assignPackageExport('createBlob', createBlob);

/**
 * Create a blob whose source stream carries the STORED representation — an already-deflated body —
 * rather than content bytes, so a replication receiver can land a peer's compressed blob without
 * recompressing it. `size` is the uncompressed content length (it goes in the header; a raw
 * compressed source cannot derive it) and the body is verified on write: it must be a well-formed
 * deflate stream inflating to exactly `size` bytes, or the save rejects (see
 * createStoredDeflateVerifier). Internal to replication on purpose — not part of BlobCreationOptions
 * and not exported to components.
 */
export function createBlobFromStoredBody(
	source: NodeJS.ReadableStream,
	options: { type?: string; size: number; codec: 'deflate' }
): Blob {
	if (options.codec !== 'deflate') throw new Error(`Unsupported stored blob codec: ${options.codec}`);
	const blob = createBlob(source, { type: options.type, size: options.size });
	storageInfoForBlob.get(blob).storedCodec = options.codec;
	return blob;
}

// When set (during a migration via encodeBlobsWithFilePath), saveBlob pushes the in-flight
// writeBlob save promise here so the migration can await every blob's durable write before
// declaring the database done. Without this, the migration's `await targetDbi.put(...)`
// only waits for the RocksDB record commit, not the async blob file pipeline, so records
// can be committed referencing fileIds whose blob files were never durably written.
let pendingMigrationBlobSaves: Promise<void>[] | undefined;

// Database -> the token of the restore that currently owns its fence. Restores of one database can
// overlap, because a restore releases its lock before awaiting its `reload` broadcast. Ownership, so
// that a superseded restore's late reload cannot unfence a database another restore is still working
// on, and a restore that dies without reloading leaves nothing behind that a rerun cannot take over.
const blobRestoreFences = new Map<string, string>();
// Bumped every time a restore takes a database's fence. A check for "is it fenced right now" is not
// enough for work that spans the whole restore: an orphan sweep can read the fence as clear, have an
// entire restore happen while it awaits an unlink, and then keep deleting on a verdict reached
// against the generation that restore replaced. Long-running work captures this instead.
const blobRestoreEpochs = new Map<string, number>();
const inFlightBlobSaves = new Map<string, Set<Promise<void>>>();
// Count of blob-root unlinks dispatched per database, with the waiters a fence parks on until that
// count reaches zero. A counter rather than a set of promises: this sits on the deletion path for
// every blob, and the overwhelmingly common case has no restore running and nothing to await.
const inFlightBlobUnlinks = new Map<string, { count: number; waiters: Array<() => void> }>();

function blobSaveDatabaseName(store: any): string | undefined {
	return typeof store?.databaseName === 'string' ? store.databaseName : undefined;
}

function assertBlobSaveAllowed(store: any): void {
	const databaseName = blobSaveDatabaseName(store);
	if (databaseName && blobRestoreFences.has(databaseName)) {
		// 503, not a bare Error: the block is lifted by the restore's `reload` phase, so this is a
		// retry-after condition rather than a fault in the request.
		throw new BlobReadError(
			`Cannot save a blob for database '${databaseName}' while it is being restored`,
			BLOB_UNAVAILABLE_STATUS
		);
	}
}

function trackBlobSave(store: any, saving?: Promise<void>): void {
	const databaseName = blobSaveDatabaseName(store);
	if (!databaseName || !saving) return;
	let saves = inFlightBlobSaves.get(databaseName);
	if (!saves) inFlightBlobSaves.set(databaseName, (saves = new Set()));
	saves.add(saving);
	const remove = () => {
		saves.delete(saving);
		if (saves.size === 0) inFlightBlobSaves.delete(databaseName);
	};
	saving.then(remove, remove);
}

/**
 * Fence blob saves, deferred reclamation and orphan cleanup for a database, and wait out the work
 * already dispatched, so a restore can purge and rewrite its roots safely.
 *
 * Closing the database does not do this: a save is an asynchronous file pipeline that outlives the
 * handle it started from, a reclamation is a timer that never consults the database, and an orphan
 * sweep is dispatched fire-and-forget.
 */
export async function blockBlobSavesForRestore(databaseName: string, restoreToken: string): Promise<void> {
	// Takes ownership whether or not another restore held it: the database never unfences in between.
	blobRestoreFences.set(databaseName, restoreToken);
	blobRestoreEpochs.set(databaseName, (blobRestoreEpochs.get(databaseName) ?? 0) + 1);
	const saves = inFlightBlobSaves.get(databaseName);
	if (saves) await Promise.allSettled([...saves]);
	await drainBlobUnlinks(databaseName);
}

/** Release every fence one restore holds on this thread: it fences each name in the closed alias graph. */
export function resumeBlobSavesForRestore(restoreToken: string, generationReplaced = true): void {
	const owned: string[] = [];
	for (const [databaseName, token] of blobRestoreFences) if (token === restoreToken) owned.push(databaseName);
	if (owned.length > 0) liftBlobRestoreFences(owned, generationReplaced);
}

function liftBlobRestoreFences(databaseNames: string[], generationReplaced: boolean): void {
	for (const databaseName of databaseNames) blobRestoreFences.delete(databaseName);
	// A drain that ran while the fence was up skipped these entries without recording a next deadline,
	// so nothing is scheduled to come back for them. Whatever survives below needs a wakeup.
	if (pendingReclamation.size > 0) scheduleReclamation(Date.now());
	// A restore that aborted before it destroyed anything leaves the generation intact, so its queued
	// reclamations still condemn the files they were queued against. Discarding those would strand
	// every superseded blob the database had pending at the moment an admission check happened to fail.
	if (!generationReplaced) return;
	// Every queued reclamation for this database belongs to the generation the restore just replaced:
	// its file paths were condemned against records that no longer exist. Draining them now would
	// unlink restored bytes at the same paths, so they are dropped rather than resumed.
	discardReclamationForDatabases(new Set(databaseNames));
}

function isBlobRestoreFenced(store: any): boolean {
	const databaseName = blobSaveDatabaseName(store);
	return !!databaseName && blobRestoreFences.has(databaseName);
}

/**
 * A token for work that outlives a single check -- an orphan sweep, say -- so it can tell whether any
 * restore has touched this database since it started, not merely whether one is running right now.
 */
export function blobRestoreGeneration(store: any): { database?: string; epoch: number; fenced: boolean } {
	const database = blobSaveDatabaseName(store);
	return {
		database,
		epoch: database ? (blobRestoreEpochs.get(database) ?? 0) : 0,
		fenced: !!database && blobRestoreFences.has(database),
	};
}

/** True once a restore has fenced this database since `since` was taken, or is fencing it now. */
export function blobRestoreGenerationChanged(since: { database?: string; epoch: number }): boolean {
	if (!since.database) return false;
	if (blobRestoreFences.has(since.database)) return true;
	return (blobRestoreEpochs.get(since.database) ?? 0) !== since.epoch;
}

function discardReclamationForDatabases(databaseNames: Set<string>): void {
	for (const [filePath, pending] of [...pendingReclamation]) {
		if (pending.unlinking) continue; // already dispatched; its callback owns the entry
		if (!databaseNames.has(blobSaveDatabaseName(pending.fileInfo?.store))) continue;
		dropReclamation(filePath, pending);
	}
	if (pendingReclamation.size === 0) resetDrainedQueue();
}

/** Register a dispatched blob-root unlink so a restore fence can wait for it to land. */
export function beginBlobUnlink(databaseName: string | undefined): () => void {
	if (!databaseName) return () => {};
	let unlinks = inFlightBlobUnlinks.get(databaseName);
	if (!unlinks) inFlightBlobUnlinks.set(databaseName, (unlinks = { count: 0, waiters: [] }));
	unlinks.count++;
	let settled = false;
	return () => {
		if (settled) return;
		settled = true;
		if (--unlinks.count > 0) return;
		inFlightBlobUnlinks.delete(databaseName);
		for (const wake of unlinks.waiters) wake();
	};
}

function drainBlobUnlinks(databaseName: string): Promise<void> | undefined {
	const unlinks = inFlightBlobUnlinks.get(databaseName);
	if (!unlinks || unlinks.count === 0) return;
	return new Promise<void>((resolve) => unlinks.waiters.push(resolve));
}

export function saveBlob(blob: FileBackedBlob, deleteOnFailure = false) {
	let storageInfo = storageInfoForBlob.get(blob);
	if (!storageInfo) {
		storageInfo = { storageIndex: 0, fileId: null, store: currentStore };
		storageInfoForBlob.set(blob, storageInfo);
	} else {
		if (storageInfo.fileState?.discarded) {
			// The file this blob was saved to has been deleted (an aborted/skipped write's cleanup, or an
			// explicit delete). Re-storing it would commit a reference to a file that no longer exists —
			// a permanently unreadable record, and for a replicated one a blob the peer can never fetch.
			// Fail here, where the cause is still known, instead of at the eventual read (issue #2062).
			throw discardedBlobError();
		}
		if (storageInfo.fileId) return storageInfo; // if there is any file id, we are already saving and can return the info
		storageInfo.store = currentStore;
	}
	assertBlobSaveAllowed(storageInfo.store);
	storageInfo.deleteOnFailure = deleteOnFailure;
	if (blob.saveInRecord) {
		if (!storageInfo.contentBuffer) {
			// TODO: Add support for this: https://github.com/HarperFast/harper/issues/141
			throw new Error('Cannot publish a message with a streamed blob');
		}
		return storageInfo; // nothing more to do if it supposed to be saved in the record
	}
	// The policy resolves here, not in createBlob, because the HTTP-upload path never sees creation
	// options — every local write funnels through saveBlob. An explicit `compress` option (either
	// value) and a pre-compressed source both take precedence.
	if (storageInfo.compress === undefined && !storageInfo.storedCodec) {
		const size = (blob as FileBackedBlob).size ?? storageInfo.contentBuffer?.length;
		if (resolveBlobCompression(blob.type, size)) storageInfo.compress = true;
	}
	generateFilePath(storageInfo);
	if (storageInfo.source) writeBlobWithStream(blob as any, storageInfo.source, storageInfo);
	else if (storageInfo.contentBuffer) writeBlobWithBuffer(blob as any, storageInfo);
	else {
		// for native blobs, we have to read them from the stream
		writeBlobWithStream(blob as any, Readable.from(blob.stream()), storageInfo);
	}
	trackBlobSave(storageInfo.store, storageInfo.saving);
	// Track the in-flight save when a migration is collecting them. storageInfo.saving is set
	// by writeBlobWithStream; writeBlobWithBuffer for small blobs may not produce one. The
	// wrapping `.then(...)` removes resolved promises from the list so a long migration does not
	// accumulate every settled save in memory. A side `.catch(noop)` is attached to the tracked
	// chain so a mid-loop rejection doesn't fire Node's `unhandledRejection` before the migration
	// reaches `Promise.allSettled(pendingBlobSaves)` — that observation is via a separate handler
	// chain, so the original `tracked` still rejects and the migration's allSettled still detects
	// the failure and throws the structured `Migration of … failed: …` error.
	if (pendingMigrationBlobSaves && storageInfo.saving) {
		const list = pendingMigrationBlobSaves;
		const tracked: Promise<void> = storageInfo.saving.then(() => {
			const i = list.indexOf(tracked);
			if (i !== -1) list.splice(i, 1);
		});
		tracked.catch(() => {});
		list.push(tracked);
	}
	return storageInfo;
}

/**
 * Create a blob from a readable stream
 */
// Source-stream idle timeout for writeBlobWithStream. When > 0, a stream that goes this long without
// delivering data is force-destroyed so the save promise rejects in finite time. Without it,
// pipeline(source, writeStream, finished) sits forever on a sender that never sends the closing
// `finished:true` BLOB_CHUNK, saveBlob.saving never settles, outstandingBlobsToFinish keeps the
// stuck promise, and the per-database apply consumer's drain await wedges — surfaced in production
// as a (sender, receiver, database) tuple pinned at lastReceivedStatus="Receiving" indefinitely
// (JJill preprod 5.1.7; harper-pro#453).
//
// OFF by default. writeBlobWithStream is the generic primitive for every blob write — HTTP upload,
// origin-fetch cache fill, replication receive — and bounding a source's liveness is the owning
// caller's responsibility, not this primitive's: a blanket timeout here would destroy a legitimately
// slow non-replication source. The owning caller arms it per-write by setting `blobStreamIdleTimeoutMs`
// on the source stream (the replication receive path does this on its PassThrough). A process-wide
// HARPER_BLOB_STREAM_IDLE_TIMEOUT_MS env var, when set, overrides the per-stream value for every write
// (ops escape hatch / kill switch — set 0 to force-disable). Read at call time so tests and operators
// can change it without a restart. While the source is paused (pipeline backpressure) the timer re-arms
// only if the destination is still draining (writeStream.bytesWritten advancing) so a slow writeStream
// never trips a false destroy — but a pause with zero downstream progress for the whole interval is a
// genuine stall the 'data' re-arm can never clear, so it is destroyed.
// A larger value (or Infinity/NaN) than MAX_SET_TIMEOUT_MS is silently coerced to 1ms, which
// would fire the watchdog almost immediately and destroy a healthy stream — so clamp/reject instead.
function getBlobStreamIdleTimeoutMs(stream: Readable): number {
	const configured = process.env.HARPER_BLOB_STREAM_IDLE_TIMEOUT_MS;
	// env override (process-wide kill switch) when set, else the per-stream value the owning caller armed.
	const raw =
		configured != null
			? Number(configured)
			: Number((stream as { blobStreamIdleTimeoutMs?: number }).blobStreamIdleTimeoutMs ?? 0);
	// A NaN/negative/zero value means off; cap a too-large value at the setTimeout max so it doesn't
	// collapse to 1ms and instantly destroy the source.
	if (!Number.isFinite(raw) || raw <= 0) return 0;
	return Math.min(raw, MAX_SET_TIMEOUT_MS);
}

// Decision for the source-idle watchdog on timer expiry. A non-paused expiry is a true source idle (no
// data, no end, no error) and is always destroyed. While the source is paused (pipeline backpressure) it
// is only a real wedge when the destination made zero progress over the interval: a paused source whose
// writeStream is still draining (bytesWritten advanced since the last arm) is a slow-but-live write that
// must be left alone. Without the progress check a genuinely stalled-but-paused receive (the disk-write
// pipeline that never drains, leaving the replication socket paused on backpressure forever) re-arms
// indefinitely and never recovers — the 19h prerender blob-replication wedge.
export function shouldDestroyIdleBlobSource(paused: boolean, bytesWritten: number, lastProgressBytes: number): boolean {
	return !(paused && bytesWritten > lastProgressBytes);
}

/**
 * Pass-through for a pre-compressed (stored deflate) blob body that concurrently inflates what it
 * forwards and fails the pipeline unless the body is a well-formed deflate stream inflating to
 * exactly `expectedSize` bytes. This is what lets a raw peer-preserved body land under a finalized
 * DEFLATE header without trusting the peer: a truncated, corrupt, oversized (bomb), or trailing-
 * garbage body rejects the save instead of being published.
 */
export function createStoredDeflateVerifier(expectedSize: number, fileId: string): Transform {
	const inflater = createInflate();
	let inflatedLength = 0;
	let failure: Error | undefined;
	// The in-flight transform() callback, kept so a failure can settle it directly. A mid-write
	// zlib data error (a corrupt, not merely truncated, body) fires 'error'/'close' but NEVER invokes
	// the pending `inflater.write` callback, so a transform that waited only on that callback would
	// stall forever — hanging the save pipeline and leaking the blob write lock. settlePending() is
	// the escape: whichever of the write callback or the failure runs first clears it; the other is a
	// no-op, so callback() is still called exactly once per chunk.
	let pending: { callback: (error?: Error | null, data?: Buffer) => void; chunk: Buffer } | undefined;
	const settlePending = () => {
		if (!pending) return;
		const { callback, chunk } = pending;
		pending = undefined;
		callback(failure, failure ? undefined : chunk);
	};
	const fail = (error: Error) => {
		failure ??= error;
		inflater.destroy();
		settlePending();
	};
	inflater.on('data', (inflated: Buffer) => {
		inflatedLength += inflated.length;
		if (inflatedLength > expectedSize)
			fail(new Error(`Pre-compressed blob body for ${fileId} inflates past its declared size of ${expectedSize}`));
	});
	inflater.on('error', (error) =>
		fail(new Error(`Pre-compressed blob body for ${fileId} is not a valid deflate stream`, { cause: error }))
	);
	// Trailing data past the final deflate block is detected best-effort (zlib may acknowledge a write
	// before emitting the early 'end' it triggers); readers ignore trailing bytes, so the residue is
	// only wasted disk, while truncation, wrong length, invalid stream, and oversize are deterministic.
	const trailingData = () =>
		new Error(`Pre-compressed blob body for ${fileId} continues past the end of its deflate stream`);
	let sawDeflateEnd = false;
	inflater.on('end', () => {
		if (!inflater.writableEnded) fail(trailingData());
		sawDeflateEnd = true;
	});
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			if (!failure && sawDeflateEnd) fail(trailingData());
			if (failure) return callback(failure);
			// Forward the chunk only once zlib has consumed it: this is the backpressure coupling and
			// what keeps the end/overflow/error detections ordered ahead of the next chunk. If zlib
			// data-errors while consuming this chunk it drops the write callback, so fail()/settlePending()
			// settles this transform instead (see the `pending` note above).
			pending = { callback, chunk };
			inflater.write(chunk, (writeError) => {
				if (!pending) return; // already settled by a failure; do not call callback twice
				pending = undefined;
				const error = failure ?? (writeError as Error | undefined);
				callback(error, error ? undefined : chunk);
			});
		},
		flush(callback) {
			if (failure) return callback(failure);
			inflater.on('close', () => {
				if (!failure && inflatedLength !== expectedSize)
					failure = new Error(
						`Pre-compressed blob body for ${fileId} inflated to ${inflatedLength} bytes; expected ${expectedSize}`
					);
				callback(failure);
			});
			inflater.end();
		},
		destroy(error, callback) {
			inflater.destroy();
			callback(error);
		},
	});
}

function writeBlobWithStream(
	blob: Blob,
	stream: Readable,
	storageInfo: StorageInfo,
	options?: {
		expectedSize?: number | (() => number | undefined);
		repairTargetPath?: string;
		repairTempLockKey?: string;
	}
): Blob {
	const repairTargetPath = options?.repairTargetPath;
	const repairing = repairTargetPath !== undefined;
	const repairTempLockKey = options?.repairTempLockKey;
	const { filePath, fileId, store, compress, storedCodec, flush } = storageInfo;
	storageInfo.saving = new Promise((resolve, reject) => {
		const lockKey = fileId + ':blob';
		let lockAcquired = repairing;
		let writeStream: ReturnType<typeof createWriteStream>;
		let wroteSize = false;
		let idleTimer: NodeJS.Timeout | undefined;
		let armIdleTimer: (() => void) | undefined;
		let idleTimeoutMs = 0;
		let compressedStream: any;
		function unlockWriteLocks() {
			if (repairTempLockKey) store.unlock(repairTempLockKey);
			store.unlock(lockKey);
		}
		function closeWriteStreamFile() {
			const fd = (writeStream as any)?.fd;
			if (fd == null) return;
			closeSync(fd);
			(writeStream as any).fd = null;
		}
		function failTemporaryRepair(error: unknown) {
			const removeTemporaryFile = () => {
				unlink(filePath, (unlinkError) => {
					if (unlinkError && (unlinkError as { code?: string }).code !== 'ENOENT')
						logger.debug?.('Error deleting temporary blob repair file', unlinkError);
					unlockWriteLocks();
					reject(error);
				});
			};
			if (writeStream && !writeStream.closed && (writeStream as any).fd == null) {
				writeStream.once('close', removeTemporaryFile);
				writeStream.destroy();
				return;
			}
			try {
				closeWriteStreamFile();
			} catch (closeError) {
				logger.debug?.('Error closing temporary blob repair file', closeError);
			}
			removeTemporaryFile();
		}
		function createHeader(size: number | bigint): Uint8Array {
			let headerValue = BigInt(size);
			const header = new Uint8Array(HEADER_SIZE);
			const headerView = new DataView(header.buffer);
			headerValue |= BigInt(compress || storedCodec ? DEFLATE_TYPE : UNCOMPRESSED_TYPE) << 48n;
			headerView.setBigInt64(0, headerValue);
			return header;
		}
		function finished(error?: unknown) {
			if (idleTimer) {
				clearTimeout(idleTimer);
				idleTimer = undefined;
			}
			if (armIdleTimer) {
				stream.removeListener('data', armIdleTimer);
				stream.removeListener('resume', armIdleTimer);
				armIdleTimer = undefined;
			}
			const fd = (writeStream as any).fd;
			if (error) {
				if (repairTargetPath) {
					failTemporaryRepair(error);
					return;
				}
				if (fd) {
					close(fd);
					(writeStream as any).fd = null; // do not close the same fd twice, that is very dangerous because it might represent a new fd
				}
				if (storageInfo.deleteOnFailure) {
					store.unlock(lockKey);
					const unlinkDone = beginBlobUnlink(blobSaveDatabaseName(store));
					unlink(filePath, (error) => {
						unlinkDone();
						if (error) logger.debug?.('Error while deleting aborted blob file', error);
					});
				} else if (idleTimeoutMs > 0 && !(error as { sourceBlobUnavailable?: boolean }).sourceBlobUnavailable) {
					// The write was fed by a re-streamable replication/origin source — the owning caller armed the
					// source-idle watchdog (idleTimeoutMs > 0), which only the replication receive path does, never an
					// app-supplied one-shot stream — and it aborted for a retriable reason: the source stalled or
					// dropped, NOT a source-reported permanent absence (sourceBlobUnavailable, which the receive loop
					// sets and then advances past + unlinks). The bytes are still expected: the receiver holds a blob
					// gap and re-streams on reconnect. Stamp the file PENDING so a downstream read of this
					// half-replicated blob returns 503 (retry) instead of 500 (confidently incomplete → the peer
					// advances its resume cursor past it = silent loss, harper-pro#481). Hold the write lock until the
					// marker is durable so no concurrent read/send observes the bare partial file (lock-free + short =
					// classified 500 = the very loss this prevents). The re-stream builds a fresh blob and so takes a
					// new file id, leaving this stub for orphan GC; a terminal give-up unlinks it (→ 404). Build
					// the header directly rather than via createHeader so its compress-type OR can't collide with the
					// PENDING type bits.
					// Bounded so a `writeFile` that never calls back cannot leave `saving` un-settled for the
					// process lifetime. This branch is exactly the replication receive path where that costs
					// the most: Pro pushes `saving` into `outstandingBlobsToFinish` and `cursorBlockedByBlob()`
					// holds the resume cursor at `lastDurableSequenceId` while it is non-empty, with nothing to
					// unclamp it. If the fallback fires, the lock is released while the marker write is still in
					// flight, so a late-completing write can stamp PENDING over a newer writer's bytes — that
					// reads as 503 and the blob-gap machinery re-streams it, whereas a permanently clamped
					// cursor never heals. Bounding is the better failure.
					const finishPendingMarker = createPendingMarkerBarrier({
						timeoutMs: PENDING_MARKER_WRITE_TIMEOUT,
						release: () => store.unlock(lockKey),
						// The original error, never a timeout error: the receive loop classifies this exact reason
						// (isReplicationConnectionClosedError / isUnrecoverableSourceBlobError) to decide whether
						// the resume cursor holds or advances, so substituting one misroutes that decision.
						settle: () => reject(error),
						onWriteError: (writeError) => logger.debug?.('Error writing pending marker to blob file', writeError),
						onTimeout: () =>
							logger.warn?.(
								`Timed out after ${PENDING_MARKER_WRITE_TIMEOUT}ms writing the PENDING marker for blob file ${filePath}; ` +
									`releasing the write lock and failing the save so the caller is not held on an unsettled write`
							),
					});
					try {
						const messageBuffer = Buffer.from(String(error));
						const header = new Uint8Array(HEADER_SIZE);
						new DataView(header.buffer).setBigInt64(0, BigInt(messageBuffer.length) | (BigInt(PENDING_TYPE) << 48n));
						writeFile(filePath, Buffer.concat([header, messageBuffer]), finishPendingMarker);
					} catch (writeError) {
						finishPendingMarker(writeError);
					}
					return;
				} else {
					store.unlock(lockKey);
					try {
						if (statSync(filePath).size === 0) {
							// if there was an error in the stream, nothing may have been written, so we can write the error message instead
							const errorBuffer = Buffer.from(String(error));
							writeFile(
								filePath,
								Buffer.concat([createHeader(BigInt(errorBuffer.length) + 0xff000000000000n), errorBuffer]),
								(error: Error) => {
									if (error) logger.debug?.('Error write error message to blob file', error);
								}
							);
						}
					} catch (error) {
						logger.debug?.('Error checking blob file after abort', error);
					}
				}
				reject(error);
			} else {
				if (!wroteSize) {
					wroteSize = true;
					const size = compressedStream ? compressedStream.bytesWritten : writeStream.bytesWritten - HEADER_SIZE;
					let expectedSize: number | undefined;
					try {
						expectedSize = typeof options?.expectedSize === 'function' ? options.expectedSize() : options?.expectedSize;
					} catch (error) {
						finished(error);
						return;
					}
					if (repairing && (expectedSize === undefined || size !== expectedSize)) {
						finished(
							new Error(
								expectedSize === undefined
									? `Blob repair size unavailable for ${fileId}; wrote ${size}`
									: `Blob repair size mismatch for ${fileId}: expected ${expectedSize}, wrote ${size}`
							)
						);
						return;
					}
					if (!repairing) (blob as any).size = size;
					write(fd, createHeader(size), 0, HEADER_SIZE, 0, finished);
					return; // not finished yet, wait for this write and then we are finished
				}
				if (repairTargetPath) {
					const replaceTarget = async () => {
						try {
							closeWriteStreamFile();
							// A reclamation queued for this path before the repair (a receiver's deleted stub, or a
							// supersession the stored record has since outlived) would unlink the published bytes.
							// Cancelled here, under the blob lock, so a reclaimer that already holds the claim makes
							// the publish fail instead of racing it.
							cancelBlobReclamation(storageInfo);
							await rename(filePath, repairTargetPath);
							unlockWriteLocks();
							resolve();
						} catch (replaceError) {
							try {
								await unlinkPromised(filePath);
							} catch (unlinkError) {
								if ((unlinkError as { code?: string }).code !== 'ENOENT')
									logger.debug?.('Error deleting temporary blob repair file', unlinkError);
							}
							unlockWriteLocks();
							reject(replaceError);
						}
					};
					if (flush) {
						fdatasync(fd, (syncError) => {
							if (syncError) failTemporaryRepair(syncError);
							else void replaceTarget();
						});
					} else void replaceTarget();
					return;
				}
				if (compressedStream && (blob as { size?: number }).size !== compressedStream.bytesWritten) {
					// A known-size compressed write stamped the declared size into the header up front, but
					// the source ended with a different content length. Unlike the uncompressed path — whose
					// short body reads as retryable-incomplete (503) — this file would inflate to the wrong
					// size and every reader would reject it as permanently corrupt (500). Fail the save so the
					// record never commits a reference to an unreadable file (matches the storedCodec verifier
					// and the repair size check); the unreferenced file is left for orphan GC. The unknown-size
					// path syncs blob.size to bytesWritten before reaching here, so it never trips this.
					store.unlock(lockKey);
					reject(
						new Error(
							`Blob ${fileId} deflated ${compressedStream.bytesWritten} bytes but its header declares ${(blob as { size?: number }).size}`
						)
					);
					close(fd);
					(writeStream as any).fd = null;
					return;
				}
				store.unlock(lockKey);
				if (flush) {
					// we just use fdatasync because we really aren't that concerned with flushing file metadata
					fdatasync(fd, (error) => {
						if (error) reject(error);
						resolve();
						close(fd);
						(writeStream as any).fd = null; // do not close the same fd twice, that is very dangerous because it might represent a new fd
					});
				} else {
					resolve();
					close(fd);
					(writeStream as any).fd = null; // do not close the same fd twice, that is very dangerous because it might represent a new fd
				}
			}
		}
		try {
			if (storedCodec && blob.size === undefined) {
				// The header must carry the uncompressed length, and it cannot be derived from a raw
				// compressed source (bytesWritten would be the compressed count). Refuse before any file
				// exists at the path so the failure reads as a cleanly absent blob, not a torn one.
				throw new Error(`Cannot store a pre-compressed blob without a known uncompressed size (fileId=${fileId})`);
			}
			if (!lockAcquired) {
				if (!store.tryLock(lockKey)) throw new Error(`Unable to get lock for blob file ${fileId}`);
				lockAcquired = true;
			}
			writeStream = createWriteStream(filePath, { autoClose: false, flags: 'w' });
			if (blob.size !== undefined && !repairing) {
				writeStream.write(createHeader(blob.size));
				wroteSize = true;
			}
			let lastProgressBytes = 0;
			idleTimeoutMs = getBlobStreamIdleTimeoutMs(stream);
			if (idleTimeoutMs > 0) {
				armIdleTimer = () => {
					if (idleTimer) clearTimeout(idleTimer);
					lastProgressBytes = writeStream.bytesWritten;
					idleTimer = setTimeout(() => {
						if (!shouldDestroyIdleBlobSource(stream.isPaused(), writeStream.bytesWritten, lastProgressBytes)) {
							armIdleTimer?.();
							return;
						}
						stream.destroy(new Error(`Blob source stream idle for ${idleTimeoutMs}ms (fileId=${fileId})`));
					}, idleTimeoutMs).unref();
				};
				stream.on('data', armIdleTimer);
				stream.on('resume', armIdleTimer);
				armIdleTimer();
			}
			if (storedCodec) {
				// The source bytes are already the stored deflate representation (a peer preserving its
				// codec). Verify — not just copy — so a truncated or forged body can never land under a
				// finalized DEFLATE header: the verifier inflates the pass-through bytes concurrently and
				// fails the pipeline unless they inflate to exactly the declared uncompressed size.
				pipeline(stream, createStoredDeflateVerifier(blob.size as number, fileId), writeStream, finished);
			} else if (compress) {
				if (!wroteSize) writeStream.write(COMPRESS_HEADER);
				compressedStream = createDeflate();
				pipeline(stream, compressedStream, writeStream, finished);
			} else {
				if (!wroteSize) writeStream.write(DEFAULT_HEADER);
				pipeline(stream, writeStream, finished);
			}
		} catch (error) {
			if (idleTimer) clearTimeout(idleTimer);
			if (repairTargetPath) {
				failTemporaryRepair(error);
				return;
			}
			writeStream?.destroy();
			if (lockAcquired) store.unlock(lockKey);
			reject(error);
		}
	});
	// Mark durable on settle: fileId is assigned as soon as a save STARTS, so pre-commit gating
	// needs this to tell a durable blob from one still streaming (review on the local-write gate)
	if (!repairing)
		storageInfo.saving.then(
			() => {
				storageInfo.saved = true;
			},
			() => {}
		);
	return blob;
}

export function getFileId(blob: Blob): string {
	return storageInfoForBlob.get(blob)?.fileId;
}

export function markReplicatedBlobReceive(blob: Blob): void {
	const storageInfo = storageInfoForBlob.get(blob);
	if (storageInfo) storageInfo.replicationReceive = true;
}

/** Keep the decoded wire descriptor while substituting a verified local backing file. */
export function useReplicatedBlobFile(descriptor: Blob, localBlob: Blob): Blob {
	const local = storageInfoForBlob.get(localBlob);
	storageInfoForBlob.set(descriptor, {
		storageIndex: local.storageIndex,
		fileId: local.fileId,
		store: local.store,
		storedCodec: local.storedCodec,
		replicationReceive: true,
		acceptedOffer: true,
	});
	return descriptor;
}

export function isSaving(blob: Blob): Promise<void> {
	return storageInfoForBlob.get(blob)?.saving;
}

export function getFilePathForBlob(blob: FileBackedBlob): string {
	const storageInfo = storageInfoForBlob.get(blob);
	return storageInfo?.fileId && getFilePath(storageInfo);
}
/**
 * Repairs a damaged file-backed blob under its existing fileId. The damage check and atomic file
 * replacement share the blob lock, so a failed repair never modifies the referenced file. Callers
 * must establish an exact record identity tie (same version and source node) and positional blob
 * pairing before calling, and classify the file with `blobFileMissingOrIncompleteAsync` first — a
 * compressed body's damage is only provable by inflating it, which the locked recheck here will
 * not do. The received byte count must match the reported source size and, when present, the
 * stored descriptor. On a synchronous `undefined`, no repair started and `source` remains owned
 * by the caller.
 */
export function repairBlobFile(
	blob: Blob,
	source: Readable,
	sourceSize: number | (() => number | undefined) | undefined = (blob as { size?: number }).size
): Promise<void> | undefined {
	let blobLockKey: string | undefined;
	let repairTempLockKey: string | undefined;
	let blobLockHeld = false;
	let repairTempLockHeld = false;
	let locksOwnedByWriter = false;
	let store: any;
	try {
		if (!(blob instanceof FileBackedBlob)) return undefined;
		const storageInfo = storageInfoForBlob.get(blob);
		if (!storageInfo?.fileId || !storageInfo.store) return undefined;
		if (storageInfo.start !== undefined || storageInfo.end !== undefined) return undefined;
		store = storageInfo.store;
		assertBlobSaveAllowed(store);
		storageInfo.filePath ??= getFilePath(storageInfo);
		const filePath = storageInfo.filePath;
		const descriptorSize = (blob as { size?: number }).size;
		if (sourceSize === undefined) return undefined;
		if (typeof sourceSize === 'number' && descriptorSize !== undefined && sourceSize !== descriptorSize)
			return undefined;
		let verifiedSize = typeof sourceSize === 'number' ? sourceSize : undefined;
		blobLockKey = storageInfo.fileId + ':blob';
		if (!store.tryLock(blobLockKey)) return undefined;
		blobLockHeld = true;
		if (blobFileMissingOrIncomplete(blob) !== true) {
			store.unlock(blobLockKey);
			blobLockHeld = false;
			return undefined;
		}
		const fileDir = dirname(filePath);
		if (!existsSync(fileDir)) ensureDirSync(fileDir);
		const repairFilePath = filePath + BLOB_REPAIR_SUFFIX;
		repairTempLockKey = repairFilePath + ':blob';
		if (!store.tryLock(repairTempLockKey)) {
			store.unlock(blobLockKey);
			blobLockHeld = false;
			return undefined;
		}
		repairTempLockHeld = true;
		const expectedSize =
			typeof sourceSize === 'function'
				? () => {
						const reportedSize = sourceSize();
						if (reportedSize === undefined)
							throw new Error(`Blob repair source size unavailable for ${storageInfo.fileId}`);
						if (descriptorSize !== undefined && reportedSize !== descriptorSize)
							throw new Error(
								`Blob repair source size mismatch for ${storageInfo.fileId}: ` +
									`expected ${descriptorSize}, received ${reportedSize}`
							);
						return (verifiedSize = reportedSize);
					}
				: sourceSize;
		const repairStorageInfo = {
			...storageInfo,
			filePath: repairFilePath,
			saving: undefined,
			flush: true,
			// the repair source is inflated content; its size verification counts uncompressed bytes
			compress: false,
			storedCodec: undefined,
		};
		writeBlobWithStream(blob as any, source, repairStorageInfo, {
			expectedSize,
			repairTargetPath: filePath,
			repairTempLockKey,
		});
		trackBlobSave(store, repairStorageInfo.saving);
		locksOwnedByWriter = true;
		const settled = (repairStorageInfo.saving as Promise<void>).then(() => {
			if (descriptorSize === undefined) (blob as { size?: number }).size = verifiedSize;
			logger.warn?.(`Repaired blob file in place: ${storageInfo.fileId} (${filePath})`);
		});
		settled.catch(() => {});
		return settled;
	} catch (error) {
		if (!locksOwnedByWriter) {
			if (repairTempLockHeld) store?.unlock(repairTempLockKey);
			if (blobLockHeld) store?.unlock(blobLockKey);
		}
		logger.warn?.('Unable to start in-place blob repair', error);
		return undefined;
	}
}

/** Fail-closed storage and descriptor errors that must abort the capture instead of producing an unverified backup. */
const SYSTEMIC_IO_ERRORS = new Set(['EMFILE', 'ENFILE', 'ENOSPC', 'EIO', 'EROFS']);

export function isSystemicIoError(error: unknown): boolean {
	return SYSTEMIC_IO_ERRORS.has((error as { code?: string })?.code ?? '');
}

/**
 * How a consumer that captures a blob root (backup snapshot, backup archive) should treat one file.
 * `skip` is not a blob to capture at all; `pending` and `gone` require markers; `capture` is taken as-is.
 * `capture` means settled as far as the path can show, which is short of a guarantee: a known-size write
 * that has landed every byte is indistinguishable here from a finished one, and if it then aborts, the
 * PENDING stamp rewrites that inode in place, truncating any same-filesystem hard link taken from it.
 * Telling the two apart needs the blob write lock, which is keyed by file id and unreachable from a walk.
 */
async function readBlobFileHeader(filePath: string): Promise<{ header: Buffer; fileSize: number } | undefined> {
	let handle: FileHandle;
	try {
		handle = await openFile(filePath, 'r');
	} catch (error) {
		if ((error as { code?: string }).code === 'ENOENT') return undefined;
		throw error;
	}
	try {
		const fileSize = (await handle.stat()).size;
		const header = Buffer.alloc(HEADER_SIZE);
		const { bytesRead } = await handle.read(header, 0, HEADER_SIZE, 0);
		return { header: header.subarray(0, bytesRead), fileSize };
	} finally {
		await handle.close();
	}
}

export async function classifyBlobFileForCapture(filePath: string): Promise<BlobCaptureDisposition> {
	if (filePath.endsWith(BLOB_REPAIR_SUFFIX)) return 'skip';
	const read = await readBlobFileHeader(filePath);
	// Reclamation can unlink a superseded blob after the engine checkpoint but before this walk. The
	// checkpointed record may still reference it, so reserve the id. Treat local absence as terminal
	// rather than making every read wait for repair; this gives up peer repair of that checkpointed version.
	if (!read) return 'gone';
	const { header, fileSize } = read;
	if (blobHeaderIsAbortMarker(header)) return 'capture';
	if (blobHeaderIndicatesIncomplete(header, fileSize)) return 'pending';
	// A deflate header records the *uncompressed* length, so the check above compares lengths only for
	// UNCOMPRESSED_TYPE and a short compressed body reaches here looking whole. Both producers of one
	// need this: saveBlob stamps a known size before the first compressed byte, so a live write is
	// invisible above and caught only here, and an unclean shutdown can leave a torn body the
	// asynchronous repair sweep has not reached yet. Compression is opt-in via storage.blobs.compression
	// (off by default): on a corpus with it disabled this branch is never taken, but where an operator
	// enables it each completeness check fully inflates the compressed body it reaches.
	if (header[1] !== DEFLATE_TYPE) return 'capture';
	const uncompressedSize = Number(
		new DataView(header.buffer, header.byteOffset, HEADER_SIZE).getBigUint64(0) & 0xffffffffffffn
	);
	return (await inflatesToExactly(filePath, uncompressedSize)) ? 'capture' : 'pending';
}

/**
 * Whether the header is a deliberate abort marker rather than content. Written once and never
 * rewritten, so a consumer sharing blob inodes can keep them: dropping a PENDING marker downgrades a
 * retryable 503 to a 404 the replication layer reads as "cleanly gone" (harper-pro#481).
 */
function blobHeaderIsAbortMarker(header: Buffer): boolean {
	if (header.length < HEADER_SIZE) return false;
	const type = header.readUInt16BE(0);
	return type === PENDING_TYPE || type === ERROR_TYPE;
}

/**
 * What a consumer capturing a blob root should do with one file. `pending` is a blob that was not
 * whole *yet* (retryable 503); `gone` is absent from this capture and represented as terminal 500.
 * Both still put a file at the id, because `getNextFileId` recovers the counter by scanning the
 * directory and an absent file lets a restored record's id be reissued.
 */
export type BlobCaptureDisposition = 'skip' | 'capture' | 'pending' | 'gone';

/** The stand-in bytes for a blob that could not be captured whole. */
export function createCaptureMarker(disposition: 'pending' | 'gone', message: string): Buffer {
	const messageBuffer = Buffer.from(message);
	const header = Buffer.alloc(HEADER_SIZE);
	new DataView(header.buffer, header.byteOffset, HEADER_SIZE).setBigInt64(
		0,
		BigInt(messageBuffer.length) | (BigInt(disposition === 'gone' ? ERROR_TYPE : PENDING_TYPE) << 48n)
	);
	return Buffer.concat([header, messageBuffer]);
}

export function blobHeaderIndicatesIncomplete(header: Buffer, fileSize: number): boolean {
	if (fileSize < HEADER_SIZE || header.length < HEADER_SIZE) return true;
	const type = header.readUInt16BE(0);
	if (type !== UNCOMPRESSED_TYPE && type !== DEFLATE_TYPE) return true;
	const storedSize = header.readUIntBE(2, 6);
	if (storedSize === UNKNOWN_SIZE) return true;
	return type === UNCOMPRESSED_TYPE && fileSize !== HEADER_SIZE + storedSize;
}

/**
 * What a blob file's header and length alone say about its completeness: `true` when the file is
 * missing, short, unfinished, an error/pending stub, or disagrees with the record descriptor; `false`
 * when an uncompressed body is whole; `null` for a deflate body, whose header records the uncompressed
 * length and so proves nothing about the body — only inflating it can. `undefined` when the question
 * does not apply or the file could not be inspected.
 */
function classifyBlobFileByHeader(
	blob: Blob,
	fileSize: number,
	header: Buffer,
	headerBytes: number
): boolean | null | undefined {
	if (fileSize < HEADER_SIZE || headerBytes < HEADER_SIZE) return true;
	if (blobHeaderIndicatesIncomplete(header, fileSize)) return true;
	const descriptorSize = (blob as { size?: number }).size;
	if (descriptorSize !== undefined && header.readUIntBE(2, 6) !== descriptorSize) return true;
	return header.readUInt16BE(0) === DEFLATE_TYPE ? null : false;
}

/**
 * Whether a file-backed blob's backing file is missing or incomplete on disk — the unlocked,
 * non-blocking classification a copy-delivery repair candidate gets first (harper-pro#699). A deflate
 * body is inflated (streamed, off the event loop) to decide; the file it judged damaged is remembered
 * so the locked recheck in `repairBlobFile` can recognize it without inflating again. Returns
 * undefined for blobs the question does not apply to, or that could not be inspected.
 */
export async function blobFileMissingOrIncompleteAsync(blob: Blob): Promise<boolean | undefined> {
	if (!(blob instanceof FileBackedBlob)) return undefined;
	const storageInfo = storageInfoForBlob.get(blob);
	if (!storageInfo?.fileId) return undefined;
	storageInfo.probedDamage = undefined; // every probe starts over; no early exit may leave a stale verdict behind
	const filePath = getFilePath(storageInfo);
	let file: FileHandle;
	try {
		file = await openFile(filePath, 'r');
	} catch (error) {
		if ((error as { code?: string })?.code === 'ENOENT') return true;
		logger.debug?.('Unable to open blob file for in-place repair inspection', error);
		return undefined;
	}
	let fileSize: number;
	const header = Buffer.allocUnsafe(HEADER_SIZE);
	let verdict: boolean | null | undefined;
	try {
		fileSize = (await file.stat()).size;
		const { bytesRead } = await file.read(header, 0, HEADER_SIZE, 0);
		verdict = classifyBlobFileByHeader(blob, fileSize, header, bytesRead);
	} catch (error) {
		logger.debug?.('Unable to inspect blob file for in-place repair', error);
		return undefined;
	} finally {
		await file.close().catch(() => {});
	}
	if (verdict !== null) return verdict;
	try {
		verdict = !(await inflatesToExactly(filePath, header.readUIntBE(2, 6)));
	} catch (error) {
		logger.debug?.('Unable to inspect blob file for in-place repair', error);
		return undefined;
	}
	if (verdict) storageInfo.probedDamage = { fileSize, header };
	return verdict;
}

/**
 * The locked, synchronous recheck of `blobFileMissingOrIncompleteAsync`'s verdict, run by
 * `repairBlobFile` under the blob's write lock so a repair can only replace a file no writer is
 * still producing. It repeats the header classification, and for a deflate body — which it cannot
 * afford to inflate on the event loop — answers `true` only while the file is still the one the
 * probe found damaged: a body can only grow (writers append; a repair replaces the file) so an
 * unchanged length and header mean unchanged bytes, and anything else is `undefined` (not provably
 * damaged — decline, and let the next probe or the repair sweep classify it).
 */
export function blobFileMissingOrIncomplete(blob: Blob): boolean | undefined {
	try {
		if (!(blob instanceof FileBackedBlob)) return undefined;
		const storageInfo = storageInfoForBlob.get(blob);
		if (!storageInfo?.fileId) return undefined;
		const filePath = getFilePath(storageInfo);
		let fd: number;
		try {
			fd = openSync(filePath, 'r');
		} catch (error) {
			if ((error as { code?: string })?.code === 'ENOENT') return true;
			logger.debug?.('Unable to open blob file for in-place repair inspection', error);
			return undefined;
		}
		try {
			const fileSize = fstatSync(fd).size;
			const header = Buffer.allocUnsafe(HEADER_SIZE);
			const verdict = classifyBlobFileByHeader(blob, fileSize, header, readSync(fd, header, 0, HEADER_SIZE, 0));
			if (verdict !== null) return verdict;
			const probed = storageInfo.probedDamage;
			return probed?.fileSize === fileSize && probed.header.equals(header) ? true : undefined;
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		logger.debug?.('Unable to inspect blob file for in-place repair', error);
		return undefined;
	}
}
export const databasePaths = new Map<RootDatabase, string[]>();
export function getRootBlobPathsForDB(store: RootDatabase) {
	if (!store) {
		throw new Error('No store specified, can not determine blob storage path');
	}
	let paths: string[] = databasePaths.get(store);
	if (!paths) {
		if (!(store as any).databaseName) {
			logger.warn?.('No database name specified, can not determine blob storage path');
			return [];
		}
		paths = getBlobPathsForDatabaseName((store as any).databaseName);
		databasePaths.set(store, paths);
	}
	return paths;
}

/**
 * Resolve a database's blob root directories from configuration by name, without needing a live
 * store handle. Mirrors `getRootBlobPathsForDB`'s path derivation so backup/restore code (which runs
 * while the database may be closed) computes the same roots: one per configured `storage.blobPaths`
 * entry, or a single `<hdb_root>/blobs/<database>` when none are configured. A database can therefore
 * have more than one blob root.
 */
export function getBlobPathsForDatabaseName(databaseName: string): string[] {
	const blobPaths: string | string[] = envGet(CONFIG_PARAMS.STORAGE_BLOBPATHS);
	if (blobPaths) {
		return (Array.isArray(blobPaths) ? blobPaths : [blobPaths]).map((path) => join(path, databaseName));
	}
	return [join(getHdbBasePath(), 'blobs', databaseName)];
}
export async function deleteRootBlobPathsForDB(store: RootDatabase): Promise<void> {
	const paths = getRootBlobPathsForDB(store);
	if (paths) await deleteBlobPaths(paths);
}

export async function deleteBlobPaths(paths: Iterable<string>): Promise<void> {
	const failures = (await Promise.all([...new Set(paths)].map((path) => rimrafSteadily(path)))).flat();
	if (failures.length > 0) throw new AggregateError(failures, 'Could not delete blob storage');
}

/**
 * recursively delete a directory and all of its contents, but do it one at a time, so that we don't run out of memory and hog resources
 * @param path
 */
export async function rimrafSteadily(path: string): Promise<unknown[]> {
	if (!existsSync(path)) return [];
	const failures: unknown[] = [];
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			failures.push(...(await rimrafSteadily(join(path, entry.name))));
		} else {
			try {
				await unlinkPromised(join(path, entry.name));
			} catch (error) {
				logger.warn?.('Error deleting file', error);
				failures.push(error);
			}
		}
	}
	try {
		await rmdir(path);
	} catch (error) {
		logger.warn?.('Error deleting directory', error);
		failures.push(error);
	}
	return failures;
}
function getFilePath({ storageIndex, fileId, store }: StorageInfo): string {
	const blobStoragePaths = getRootBlobPathsForDB(store);
	const root = blobStoragePaths[storageIndex];
	if (root === undefined) {
		throw new ServerError(
			`Blob ${fileId} is stored under blob path index ${storageIndex}, but database '${(store as any)?.databaseName}' has ${blobStoragePaths.length} blob path(s); restore the storage.blobPaths entries it was written with`
		);
	}
	return join(
		// Use a hierarchy of directories to store the file by id, to avoid to many entries in a single directory. This uses 4096 files or directories per parent directory
		root,
		fileId.slice(-9, -6) || '0',
		fileId.slice(-6, -3) || '0',
		fileId.length <= 9 ? fileId.slice(-3) : fileId.slice(0, -9) + fileId.slice(-3) // after 68 billion entries, we effectively wrap around and start reusing directories again, assuming the most the entries have been deleted
	);
}

/**
 * Create a blob from a buffer
 * @param buffer
 */
function writeBlobWithBuffer(blob: Blob, storageInfo: StorageInfo): Blob {
	// we know the size, so we can create the header immediately
	const buffer = storageInfo.contentBuffer;
	const size = buffer.length;
	if (size < FILE_STORAGE_THRESHOLD) {
		// if the buffer is small enough, just store it in memory
		return;
	}
	(blob as any).size = size;
	return writeBlobWithStream(blob, Readable.from([buffer]), storageInfo);
}

/**
 * Create a blob that is backed by a *new* file with a new unique internal id, so it can be filled with data and saved to the database
 */
function generateFilePath(storageInfo: StorageInfo) {
	const blobStoragePaths = getRootBlobPathsForDB(storageInfo.store);
	const id = getNextFileId();
	// get the storage index, which is the index of the blob storage path to use, distributed round-robin based on the id
	const storageIndex = blobStoragePaths?.length > 1 ? getNextStorageIndex(blobStoragePaths, id) : 0;
	const fileId = id.toString(16); // get the next file id
	storageInfo.storageIndex = storageIndex;
	storageInfo.fileId = fileId;
	const filePath = getFilePath(storageInfo);
	const fileDir = dirname(filePath);
	// ensure the directory structure exists
	if (!existsSync(fileDir)) ensureDirSync(fileDir);
	storageInfo.filePath = filePath;
}
const HEX_DIR_RE = /^[0-9a-f]{1,3}$/i;
const HEX_FILE_RE = /^[0-9a-f]+$/i;

function isDirectoryPath(entryPath: string): boolean {
	try {
		return statSync(entryPath).isDirectory();
	} catch (error) {
		const code = (error as { code?: string })?.code;
		if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return false;
		throw error;
	}
}

function findHighestBlobFileIdAtDepth(dirPath: string, depth: number, prefixId: number): number {
	const baseId = prefixId * 0x1000;
	let entries: string[];
	try {
		entries = readdirSync(dirPath);
	} catch (error) {
		if ((error as { code?: string })?.code === 'ENOENT') {
			return depth === 2 ? baseId : baseId * (depth === 0 ? 0x1000000 : 0x1000);
		}
		throw error;
	}
	if (depth === 2) {
		let highest = 0;
		for (let name of entries) {
			// A repair killed before its rename leaves `<id>.repair` as the only file of an id a record still references.
			if (name.endsWith(BLOB_REPAIR_SUFFIX)) name = name.slice(0, -BLOB_REPAIR_SUFFIX.length);
			if (!HEX_FILE_RE.test(name)) continue;
			const n =
				name.length > 3
					? parseInt(name.slice(-3), 16) + parseInt(name.slice(0, -3), 16) * 0x1000000000
					: parseInt(name, 16);
			if (Number.isSafeInteger(baseId + n) && n > highest) {
				highest = n;
			}
		}
		return baseId + highest;
	}
	const candidates: { name: string; value: number }[] = [];
	for (const name of entries) {
		if (!HEX_DIR_RE.test(name)) continue;
		candidates.push({ name, value: parseInt(name, 16) });
	}
	candidates.sort((a, b) => b.value - a.value);
	let highest = -1;
	const highestEntries: string[] = [];
	for (const candidate of candidates) {
		if (highest !== -1 && candidate.value < highest) break;
		if (!isDirectoryPath(join(dirPath, candidate.name))) continue;
		highest = candidate.value;
		highestEntries.push(candidate.name);
	}
	if (highest === -1) {
		return depth === 0 ? 0 : baseId * 0x1000;
	}
	// getFilePath zero-pads these names, so `highest.toString(16)` may not be the name on disk.
	let bestId = 0;
	for (const name of highestEntries) {
		const candidate = findHighestBlobFileIdAtDepth(join(dirPath, name), depth + 1, baseId + highest);
		if (candidate > bestId) bestId = candidate;
	}
	return bestId;
}

export function findHighestBlobFileId(blobStoragePaths: Iterable<string>): number {
	let highestId = 0;
	for (const rootPath of blobStoragePaths) {
		const id = findHighestBlobFileIdAtDepth(rootPath, 0, 0);
		if (id > highestId) highestId = id;
	}
	return highestId;
}

const idIncrementers = new Map<RootDatabase, BigInt64Array>();
/**
 * Audit metadata at or above every blob file id this database's records reference. The counter seeds from
 * the highest file in the blob roots, which an engine-only restore can leave below ids its records already
 * reference, so a restore's proof raises this and the seed takes whichever is higher. RocksDB only.
 */
const BLOB_FILE_ID_FLOOR_KEY = Symbol.for('blob-file-id-floor');

/** Throws rather than read an unreadable floor as none, which would hand out ids restored records reference. */
export function readBlobFileIdFloor(auditStore: any): number {
	const stored: any = auditStore?.getBinary?.(BLOB_FILE_ID_FLOOR_KEY);
	if (stored == null) return 0;
	const floor = stored.byteLength === 8 ? Buffer.from(stored.buffer, stored.byteOffset, 8).readDoubleLE(0) : NaN;
	if (!Number.isSafeInteger(floor) || floor <= 0) {
		throw new Error(`The blob file id floor in the audit metadata is not valid (${stored.byteLength} bytes)`);
	}
	return floor;
}

/** Raises the floor to `fileId`, never lowers it; durable once the caller flushes the store. */
export async function raiseBlobFileIdFloor(auditStore: any, fileId: number): Promise<void> {
	if (!Number.isSafeInteger(fileId) || fileId <= 0) return;
	const { commitAuditMetadata } = await import('./auditStore.ts');
	commitAuditMetadata(
		auditStore,
		(read) => {
			const existing = readBlobFileIdFloor({ getBinary: read });
			if (existing >= fileId) return undefined;
			const bytes = Buffer.alloc(8);
			bytes.writeDoubleLE(fileId, 0);
			return [[BLOB_FILE_ID_FLOOR_KEY, new Uint8Array(bytes)]];
		},
		'blob file id floor'
	);
}

function getNextFileId(): number {
	// all threads will use a shared buffer to atomically increment the id
	// first, we create our proposed incrementer buffer that will be used if we are the first thread to get here
	// and initialize it with the starting id
	let idIncrementer = idIncrementers.get(currentStore);
	if (!idIncrementer) {
		// get the last id by checking the highest id in all the blob storage paths
		const highestId = Math.max(
			findHighestBlobFileId(getRootBlobPathsForDB(currentStore)),
			readBlobFileIdFloor((currentStore as any).auditStore)
		);
		idIncrementer = new BigInt64Array([BigInt(highestId) + 1n]);
		// now get the selected incrementer buffer, this is the shared buffer was first registered and that all threads will use
		idIncrementer = new BigInt64Array(currentStore.getUserSharedBuffer('blob-file-id', idIncrementer.buffer));
		idIncrementers.set(currentStore, idIncrementer);
	}
	return Number(Atomics.add(idIncrementer, 0, 1n));
}

const FREQUENCY_TABLE_SIZE = 128;
/**
 * Select the next index from the storage paths, where the frequency of selecting each storage path is (mostly) proportional to the available space (which is occasionally updated)
 * @param blobStoragePaths
 */
function getNextStorageIndex(blobStoragePaths: string[], fileId: number) {
	const now = Date.now();
	if (!(blobStoragePaths as any).frequencyTable) {
		(blobStoragePaths as any).lastUpdated = 0;
		// setup default frequency table with even distribution
		const frequencyTable = new Array(FREQUENCY_TABLE_SIZE);
		for (let i = 0; i < frequencyTable.length; i++) {
			frequencyTable[i] = i % blobStoragePaths.length;
		}
		(blobStoragePaths as any).frequencyTable = frequencyTable;
	}
	if (((blobStoragePaths as any).lastUpdated ?? 0) + 60000 < now) {
		(blobStoragePaths as any).lastUpdated = now;
		// create a new frequency table based on the available space; fire-and-forget, so a
		// transient stat/mkdir failure must not become an unhandled rejection
		createFrequencyTableForStoragePaths(blobStoragePaths).catch((error) => {
			logger.warn?.('Error creating storage path frequency table', error);
		});
	}
	const nextIndex = (blobStoragePaths as any).frequencyTable[fileId % FREQUENCY_TABLE_SIZE];
	return nextIndex;
}

/**
 * Create a frequency table for the storage paths, based on the available space, that allocates storage paths with more space more often
 * and can be assigned quickly and consistently across threads (all threads will usually incrementally assign ids to the same alternating set of storage paths)
 * @param blobStoragePaths
 */
async function createFrequencyTableForStoragePaths(blobStoragePaths: string[]) {
	if (!statfs) return; // statfs is not available on all older node versions
	const availableSpaces = await Promise.all(
		blobStoragePaths.map(async (path) => {
			// This compares MULTIPLE distinct paths against each other, so it always needs the
			// real per-path number: quota-status.json (see getStorageSpaceStats, #1976) is a
			// single instance-wide figure that can't tell two disks apart, and would collapse
			// every path in a multi-volume STORAGE_BLOBPATHS config to the same "available" value.
			let stats: StatsFs;
			try {
				stats = await statfs(path);
			} catch (error) {
				if (error.code !== 'ENOENT') throw error;
				// if the path doesn't exist, go ahead and create it
				ensureDirSync(path);
				// try again after the path is created
				stats = await statfs(path);
			}
			const availableSpace = stats.bavail * stats.bsize;
			return Math.pow(availableSpace, 0.8); // we don't want this to be quite linear, so we use a power function to reduce the impact of large differences in available space
		})
	);
	const frequencyTable = new Array(FREQUENCY_TABLE_SIZE);
	const pathPeriods = availableSpaces.map((space) => 1 / space);
	for (let i = 0; i < FREQUENCY_TABLE_SIZE; i++) {
		let nextScore = Infinity;
		let nextIndex = 0;
		// find the next storage path to use, based on the lowest remaining period for each path
		for (let i = 0; i < pathPeriods.length; i++) {
			if (pathPeriods[i] < nextScore) {
				nextIndex = i;
				nextScore = pathPeriods[i];
			}
		}
		// increment the period that we used, inversely proportional to the available space
		pathPeriods[nextIndex] += 1 / availableSpaces[nextIndex];
		frequencyTable[i] = nextIndex;
	}
	(blobStoragePaths as any).frequencyTable = frequencyTable;
}

/**
 * Encode blobs with file paths, so that they can be saved to the database
 * @param callback
 * @param encodingId
 * @param objectToClear
 */
export function encodeBlobsWithFilePath<T>(callback: () => T, encodingId: number, store: RootDatabase): T {
	encodeForStorageForRecordId = encodingId;
	currentStore = store;
	blobsWereEncoded = false;
	try {
		return callback();
	} finally {
		encodeForStorageForRecordId = undefined;
		currentStore = undefined;
	}
}

export function withRestagedBlobSizes<T>(blobs: Blob[] | undefined, callback: () => T): T {
	if (!blobs) return callback();
	const sizes = new Map<string, number>();
	for (const blob of blobs) {
		const storageInfo = storageInfoForBlob.get(blob);
		if (storageInfo?.fileId && storageInfo.start === undefined && storageInfo.end === undefined && blob.size != null)
			sizes.set(storageInfo.fileId, blob.size);
	}
	const previous = restagedBlobSizes;
	restagedBlobSizes = sizes;
	try {
		return callback();
	} finally {
		restagedBlobSizes = previous;
	}
}

/**
 * Open and close a window where saveBlob tracks every in-flight blob save promise. Used by the
 * v4→v5 migration in copyDb.ts so the migration can await every blob file write before declaring
 * a database done. Without this, fire-and-forget blob saves can be left mid-pipeline at migration
 * end, producing records in the target DB that reference fileIds whose files were never durably
 * written — exactly the "missing blob file" state behind the base-copy wedge in harper#1337.
 *
 * Usage:
 *   const saves = beginPendingMigrationBlobSaves();
 *   // ... run migration loop, encodeBlobsWithFilePath collects saves into `saves` ...
 *   const results = await Promise.allSettled(saves);
 *   endPendingMigrationBlobSaves();
 *   const failed = results.filter(r => r.status === 'rejected');
 *   if (failed.length > 0) throw ...;
 */
export function beginPendingMigrationBlobSaves(): Promise<void>[] {
	pendingMigrationBlobSaves = [];
	return pendingMigrationBlobSaves;
}
export function endPendingMigrationBlobSaves(): void {
	pendingMigrationBlobSaves = undefined;
}
/**
 * Encode blobs as buffers, so they can be transferred remotely
 * @param callback
 * @param encodingId
 * @param objectToClear
 */
export function encodeBlobsAsBuffers<T>(callback: () => T): Promise<T> {
	promisedWrites = [];
	let result: any;
	try {
		result = callback();
	} catch (error) {
		// if anything throws, we want to make sure we clear the promise aggregator
		promisedWrites = undefined;
		throw error;
	}
	const finished = promisedWrites.length < 2 ? promisedWrites[0] : Promise.all(promisedWrites);
	promisedWrites = undefined;
	return finished ? finished.then(() => callback()) : result;
}

/**
 * Decode blobs, creating local storage to hold the blogs and returning a promise that resolves when all the blobs are written to disk
 * @param callback
 */
export function decodeBlobsWithWrites(callback: () => void, store?: RootDatabase, blobCallback?: (blob: Blob) => void) {
	try {
		promisedWrites = [];
		currentBlobCallback = blobCallback;
		currentStore = store;
		callback();
	} catch (error) {
		// if anything throws, we want to make sure we clear the promise aggregator
		currentBlobCallback = undefined;
		promisedWrites = undefined;
		throw error;
	}
	currentBlobCallback = undefined;
	const finished = promisedWrites.length < 2 ? promisedWrites[0] : Promise.all(promisedWrites);
	promisedWrites = undefined;

	return finished;
}

/**
 * Decode with a callback for when blobs are encountered, allowing for detecting of blobs
 * @param callback
 */
export function decodeWithBlobCallback(
	callback: () => void,
	blobCallback: (blob: Blob) => void,
	rootStore?: RootDatabase
) {
	currentStore = rootStore;
	try {
		currentBlobCallback = blobCallback;
		return callback();
	} finally {
		currentBlobCallback = undefined;
	}
}
/**
 * Decode with a callback for when blobs are encountered, allowing for detecting of blobs
 * @param callback
 */
export function decodeFromDatabase<T>(callback: () => T, rootStore: RootDatabase) {
	// note that this is actually called recursively (but always the same root store), so we don't clear afterwards
	currentStore = rootStore;
	return callback();
}

interface CapturedBlob {
	// every instance in the captured object that carries the file, so each is tombstoned when it goes
	blobs: Blob[];
	fileId: string;
	store: object;
	watch: BlobWatch | undefined;
	references: number;
}
// For a release that is never called: a write that did not commit, or a walk cut short by a close.
const abandonedCaptures = new FinalizationRegistry<CapturedBlob[]>((candidates) => {
	for (const candidate of candidates) endCapture(candidate);
});

function endCapture(candidate: CapturedBlob): void {
	unwatchBlobFile(candidate.watch);
	candidate.watch = undefined;
}

function watchBlobsInObject(object: any, retainedFileIds?: Set<string>): CapturedBlob[] {
	const candidates: CapturedBlob[] = [];
	// One candidate per file: a second one would take its baseline after a mark the first still has to see.
	let captured: Map<BlobWatch, CapturedBlob> | undefined;
	try {
		findBlobsInObject(object, (blob) => {
			const info = storageInfoForBlob.get(blob);
			if (!info?.fileId || !info.store || retainedFileIds?.has(info.fileId)) return;
			const watch = watchBlobFile(info);
			if (!watch) return;
			const candidate = captured ? captured.get(watch) : candidates[0]?.watch === watch ? candidates[0] : undefined;
			if (candidate) {
				candidate.blobs.push(blob);
				unwatchBlobFile(watch);
				return;
			}
			const first = {
				blobs: [blob],
				fileId: info.fileId,
				store: info.store,
				watch,
				references: newUserBaseline(watch),
			};
			if (candidates.length > 0) (captured ??= new Map([[candidates[0].watch, candidates[0]]])).set(watch, first);
			candidates.push(first);
		});
	} catch (error) {
		for (const candidate of candidates) endCapture(candidate);
		throw error;
	}
	return candidates;
}

/**
 * Watch an object's blob files from now, except those already known to be retained, and return a
 * release that queues for reclamation those that no record version has referenced since and that it
 * is not told to retain. The release decides every file once: a second call does nothing. Start it when
 * the removal is staged: it cannot see a reference encoded earlier by a writer that has no snapshot.
 */
export function captureBlobReclamation(
	object: any,
	alreadyRetained?: Set<string>
): (retainedFileIds?: Set<string>) => void {
	const candidates = watchBlobsInObject(object, alreadyRetained);
	const release = (retainedFileIds?: Set<string>) => {
		try {
			for (const candidate of candidates) {
				const { blobs, fileId, store, watch, references } = candidate;
				if (!watch) continue;
				if (!retainedFileIds?.has(fileId) && blobReferencesSeen(watch) === references) {
					for (const blob of blobs) {
						const info = storageInfoForBlob.get(blob);
						if (info?.fileId === fileId && info.store === store) queueBlobReclamation(blob, undefined, references);
					}
				}
				endCapture(candidate);
			}
		} finally {
			for (const candidate of candidates) endCapture(candidate);
			if (candidates.length > 0) abandonedCaptures.unregister(candidates);
		}
	};
	if (candidates.length > 0) abandonedCaptures.register(release, candidates, candidates);
	return release;
}

/**
 * Delete the blobs of a row that is being dropped with its table or database, recursively searching for them. This
 * starts watching for references only as it queues, so where a later write can reference the same files, use
 * {@link captureBlobReclamation} instead.
 */
export function deleteBlobsInObject(object: any): void {
	findBlobsInObject(object, deleteBlob);
}

/**
 * Find all blobs in an object, recursively searching for Blob instances
 * @param object
 * @param callback
 */
export function findBlobsInObject(object: any, callback: (blob: Blob) => void) {
	if (object instanceof Blob) {
		//
		// @ts-ignore
		callback(object);
	} else if (Array.isArray(object)) {
		for (const value of object) {
			if (typeof value === 'object' && value) findBlobsInObject(value, callback);
		}
	} else if (object && typeof object === 'object' && !object[Symbol.iterator]) {
		// try to find plain objects, excluding things like buffers and typed arrays
		for (const key in object) {
			const value = object[key];
			if (typeof value === 'object' && value) findBlobsInObject(object[key], callback);
		}
	}
}

export interface PreCommitBlobs {
	blobs: Blob[];
	complete: () => Promise<void[]>;
}

/**
 * Whether a blob-save rejection denotes a blob the replication SOURCE can no longer provide — evicted or
 * expired at the origin, with the receiver having flagged the error `sourceBlobUnavailable` (set by the
 * replication layer's `markSourceBlobUnavailable`, harper-pro#403). Such a blob is unrecoverable —
 * re-streaming reproduces the ENOENT — so the pre-commit path tolerates it and lets the record commit with
 * a diverged blob reference (left for proactive backfill, harper-pro#388) instead of aborting the apply.
 * Local/transient save faults are NOT this and must still abort the write so it is retried (no silent loss).
 */
export function isSourceBlobUnavailable(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { sourceBlobUnavailable?: boolean }).sourceBlobUnavailable === true
	);
}

/**
 * Do a shallow/fast search for blobs on the record and start saving them if they are supposed to be saved before a commit
 * @param record
 * @param store
 */
export function startPreCommitBlobsForRecord(
	record: any,
	store: any,
	saveInRecord?: boolean,
	trackPersistedBlobs?: boolean
): PreCommitBlobs | undefined {
	const blobsNeedingSaving: Blob[] = [];
	// Already-saving blobs tracked for cleanup only — NOT awaited in complete(). Their durability is
	// already tracked by outstandingBlobsToFinish in replicationConnection.ts. Awaiting them here would
	// block the commit on blob I/O; if the WS is paused for commit-backlog back-pressure, any
	// partially-received blob stream that can't get more chunks until ws.resume() would time out — the
	// commit would then fail, preventing onCommit() from decrementing outstandingCommits, permanently
	// locking the WS (deadlock). Track-only keeps the skip/abort cleanup from harper-pro#406 without
	// introducing this commit-path dependency. (harper-pro#414)
	const blobsToTrackOnly: Blob[] = [];
	for (const key in record) {
		const value = record[key];
		// Track a file-backed blob on the write when it still needs saving before commit (the local-write
		// path: `saveInRecord`/`saveBeforeCommit`) OR — only when `trackPersistedBlobs` is set — when it is
		// already saved on disk (`fileId` set). The latter covers replication/source applies, where
		// `receiveBlobs` saved the blob out-of-band before this apply: tracking it lets the skip/abort cleanup
		// unlink it if this write loses a version conflict and never references it (otherwise it leaks —
		// harper-pro#406). `trackPersistedBlobs` is gated to the source-apply path on purpose: a received blob
		// is owned by THIS write (a unique fileId saved for it), whereas a local write that carries an
		// already-saved blob references another row's blob (cross-row reuse, which `pack` rejects, or a same-
		// key unchanged-attribute update) — deleting those on abort/skip would corrupt the owning record.
		// Already-saved blobs are not re-saved (saveBlob early-returns on an existing fileId); the
		// retained-fileId guard in cleanupUnusedBlobs additionally protects any blob the committed record
		// still references.
		if (value instanceof FileBackedBlob) {
			if (trackPersistedBlobs) {
				// Replication-apply path: the blob was received out-of-band and its durability
				// is tracked separately via outstandingBlobsToFinish. Awaiting it here would
				// deadlock a paused WS (see the block comment above). This branch must come
				// FIRST: `saveBeforeCommit` rides the wire (pack spreads own properties, unpack
				// Object.assigns them back), so an origin-side flag would otherwise gate this
				// apply's commit on an in-flight receive stream whose chunks are queued behind
				// the paused socket - the copy-leg deadlock (record commits stall, the queue
				// never drains, the sender's copy watchdog kills the leg every 300s).
				if (storageInfoForBlob.get(value)?.fileId != null) {
					blobsToTrackOnly.push(value);
				}
			} else if (saveInRecord || value.saveBeforeCommit) {
				currentStore = store;
				if (saveInRecord) {
					value.saveInRecord = true;
				}
				blobsNeedingSaving.push(value);
			} else if (
				storageInfoForBlob.get(value)?.fileId == null ||
				(storageInfoForBlob.get(value)?.saving != null && !storageInfoForBlob.get(value)?.saved)
			) {
				// Local-write path with a fresh blob: gate the record commit on the blob's
				// durable landing. Without this the record commits before the async save has
				// fsync'd, and a peer that pulls the record first sees an orphan ref and marks
				// the record permanently diverged (a variant of the harper-pro#481 pattern
				// reachable via the write path rather than the receive path). Not a deadlock
				// risk like the trackPersistedBlobs branch: local blob sources are the HTTP
				// body or an in-memory buffer, not a paused WS receive stream.
				currentStore = store;
				blobsNeedingSaving.push(value);
			}
		}
	}
	const allTrackedBlobs = blobsNeedingSaving.concat(blobsToTrackOnly);
	if (allTrackedBlobs.length > 0) {
		// we do have blobs, start saving once complete() is called
		return {
			blobs: allTrackedBlobs,
			complete: () => {
				currentStore = store;
				// Only await blobs that need saving before commit (saveInRecord / saveBeforeCommit path).
				// Already-saving blobs (blobsToTrackOnly) are skipped here — their durability is tracked
				// separately by outstandingBlobsToFinish; blocking the commit on them causes deadlock.
				return Promise.all(
					blobsNeedingSaving.map((blob) => {
						const saving = saveBlob(blob as any, true).saving ?? Promise.resolve();
						// Tolerate a blob the replication source can no longer provide so the record still commits
						// with a diverged reference (backfilled later, harper-pro#388) instead of aborting the apply
						// and wedging the copy stream. Local/transient faults still reject → the write aborts and
						// retries (no silent loss). See isSourceBlobUnavailable / harper-pro#403.
						return saving.catch((error) => {
							if (isSourceBlobUnavailable(error)) return;
							throw error;
						});
					})
				);
			},
		};
	}
}

/**
 * Watch the files that a transaction's skipped and superseded writes saved. Call once every write has staged, as a
 * later write to the same key can encode the file again, and before the commit is submitted. A file that cannot be
 * watched is left out, so it is not reclaimed. End it with {@link endUnusedBlobCapture}.
 */
export function captureUnusedBlobs(
	writes: ({ savedBlobs?: Blob[]; skipped?: boolean; superseded?: boolean } | undefined)[]
): Map<Blob, CapturedBlob> | undefined {
	let blobs: Blob[] | undefined;
	for (const write of writes) {
		if (!write?.savedBlobs || !(write.skipped || write.superseded)) continue;
		for (const blob of write.savedBlobs) {
			// cleanup leaves a received file to its receive
			if (!storageInfoForBlob.get(blob)?.replicationReceive) (blobs ??= []).push(blob);
		}
	}
	if (!blobs) return;
	const captured = new Map<Blob, CapturedBlob>();
	const candidates = watchBlobsInObject(blobs);
	for (const candidate of candidates) for (const blob of candidate.blobs) captured.set(blob, candidate);
	abandonedCaptures.register(captured, candidates, captured);
	return captured;
}

/** Whether a record holds the blob's bytes itself. Such a blob can still have been given a file id. */
function isStoredInRecord(blob: Blob, storageInfo: StorageInfo): boolean {
	return (
		storageInfo.contentBuffer &&
		(storageInfo.contentBuffer.length < FILE_STORAGE_THRESHOLD || (blob as FileBackedBlob).saveInRecord)
	);
}

/**
 * Whether storing this blob only adds a reference to a file saved earlier. Until a blob's own save has settled and a
 * record has been encoded with it, the file belongs to the write bringing it, and a failed receive never had one.
 */
function referencesSavedFile(storageInfo: StorageInfo): boolean {
	return !storageInfo.saving || (storageInfo.saved === true && storageInfo.recordId !== undefined);
}

/** Whether the file is known to be gone. One that cannot be checked does not stop a write that keeps it. */
function isFileGone(storageInfo: StorageInfo): boolean {
	try {
		return !statSync(getFilePath(storageInfo), { throwIfNoEntry: false });
	} catch {
		return false;
	}
}

/**
 * Hold the files of the blobs that a commit's writes bring, so that none can be claimed before its encode marks it, and
 * refuse the commit if one is already gone: LMDB, unlike RocksDB, pins no file for an open transaction. Call before the
 * commit queues anything, as LMDB keeps what was queued ahead of a throw. Release the holds once every write is encoded.
 * A blob that a write keeps from its row is not among them. Log replay does not call this: a refusal would drop a write
 * that the log holds.
 * @param storedRecord the row stored now, as a write's version can name another one than it read
 * @param sourceApply whether the writes come from a peer or a source
 */
export function holdReferencedBlobs<W extends { recordBlobs?: Blob[] }>(
	writes: W[],
	storedRecord: (write: W) => any,
	sourceApply?: boolean
): (() => void) | undefined {
	let holds: Map<string, () => void> | undefined;
	const releaseHolds = () => {
		for (const release of holds?.values() ?? []) release();
	};
	const hold = (write: W, blob: Blob) => {
		const storageInfo = storageInfoForBlob.get(blob);
		const fileId = storageInfo?.fileId;
		if (!fileId || isStoredInRecord(blob, storageInfo)) return;
		if (!holds?.has(fileId)) {
			const release = holdBlobFile(blob);
			if (!release) throw new BlobReclamationBusyError();
			(holds ??= new Map()).set(fileId, release);
		}
		// A received body fills its file, also one that a stored row lost; only an accepted offer relies on the file.
		const received = sourceApply && storageInfo.replicationReceive;
		const reused = received ? storageInfo.acceptedOffer : referencesSavedFile(storageInfo);
		if (storageInfo.fileState?.discarded)
			throw reused ? new BlobReclamationBusyError(FILE_DELETED) : discardedBlobError();
		if (!reused || !isFileGone(storageInfo)) return;
		// A row whose file never arrived has to stay writable. A refused offer is delivered again, with the body.
		if (!received && collectRetainedFileIds(storedRecord(write))?.has(fileId)) return;
		throw new BlobReclamationBusyError(FILE_DELETED);
	};
	try {
		for (const write of writes) for (const blob of write.recordBlobs ?? []) hold(write, blob);
	} catch (error) {
		releaseHolds();
		throw error;
	}
	return holds && releaseHolds;
}

export function endUnusedBlobCapture(captured: Map<Blob, CapturedBlob> | undefined): void {
	if (!captured) return;
	for (const candidate of captured.values()) endCapture(candidate);
	abandonedCaptures.unregister(captured);
}

/**
 * Clean up blob files that were pre-saved as part of a transaction that ended up not committing
 * (e.g. transaction aborted, optimistic-lock retry where the commit handler skipped the update).
 *
 * Waits for any in-flight save to settle before unlinking, so we don't race with the writer
 * and leave a half-written file. Errors are swallowed — the blob may have already been
 * cleaned up by deleteOnFailure on the save path.
 *
 * `retainedFileIds` is the set of fileIds the COMMITTED (winning) record still references — those are
 * skipped. This matters now that already-saved blobs are tracked (see startPreCommitBlobsForRecord): a
 * skipped/aborted write can carry a file-backed blob whose fileId is shared with the surviving record
 * (e.g. a superseded full-record update of a row whose blob attribute is unchanged), and deleting it
 * would corrupt that record (harper-pro#406).
 * @param blobs blobs that were registered via {@link startPreCommitBlobsForRecord}
 * @param retainedFileIds fileIds the committed record still references; never deleted
 * @param captured what {@link captureUnusedBlobs} returned before the commit; required once it has landed. Without it,
 * as when nothing committed, a reference encoded before this call is not seen
 */
export function cleanupUnusedBlobs(
	blobs: Blob[] | undefined,
	retainedFileIds?: Set<string>,
	captured?: Map<Blob, CapturedBlob>
): void {
	if (!blobs?.length) return;
	for (const blob of blobs) {
		const storageInfo = storageInfoForBlob.get(blob);
		if (!storageInfo?.fileId || storageInfo.replicationReceive || (blob as FileBackedBlob).saveInRecord) continue;
		if (retainedFileIds?.has(storageInfo.fileId)) continue; // the committed record still references this blob
		const candidate = captured?.get(blob);
		// another write has encoded this file since, so it owns the file and this instance must stay storable
		if (captured && !(candidate?.watch && blobReferencesSeen(candidate.watch) === candidate.references)) continue;
		// Tombstone the instance as soon as the deletion is DECIDED, not when the unlink is issued: the
		// unlink waits for an in-flight save to settle, and a re-store in that window would otherwise
		// mint a reference to a file that is already condemned (issue #2062).
		discardStorage(storageInfo);
		const settle = storageInfo.saving ?? Promise.resolve();
		const watch = candidate && watchBlobFile(storageInfo); // shares the capture's until the queue has its own
		const reclaim = () => queueBlobReclamation(blob, undefined, candidate?.references);
		// even on save failure, attempt cleanup in case a partial file remains
		settle.then(reclaim, reclaim).finally(() => unwatchBlobFile(watch));
	}
	// idempotent: subsequent calls (e.g. from abort after commit-handler already cleaned up) are no-ops
	blobs.length = 0;
}

/**
 * Collect the fileIds of every file-backed blob referenced by `record`, for use as the
 * `retainedFileIds` guard in {@link cleanupUnusedBlobs}. Returns undefined when there are none (so the
 * caller can skip allocating a set on the common blob-less path). See harper-pro#406.
 */
export function collectRetainedFileIds(record: any): Set<string> | undefined {
	if (!record || typeof record !== 'object') return undefined;
	let fileIds: Set<string> | undefined;
	findBlobsInObject(record, (blob) => {
		const fileId = storageInfoForBlob.get(blob)?.fileId;
		if (fileId) (fileIds ??= new Set()).add(fileId);
	});
	return fileIds;
}

const copyingUnpacker = new Packr({ copyBuffers: true, mapsAsObjects: true });
// Extension 11's `pack()` runs inside an outer Packr.pack() call — including msgpackr's
// module-level `pack()` singleton used by the public `application/x-msgpack` serializer.
// Calling that singleton here would re-enter `defaultPackr.pack()` and reset its closure
// `start` offset to 0, prepending stale shared-buffer bytes to the outer frame.
const blobPackr = new Packr({ useRecords: false });

addExtension({
	Class: Blob,
	type: 11,
	unpack: function (buffer) {
		const blobInfo = copyingUnpacker.unpack(buffer);
		const blob = new FileBackedBlob();
		// Bun's inherited name setter would hide this stored property from the next encoding.
		if (blobNameHasSetter && blobInfo[0] && Object.hasOwn(blobInfo[0], 'name'))
			Object.defineProperty(blob, 'name', {
				value: blobInfo[0].name,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		Object.assign(blob, blobInfo[0]); // copy any properties
		if (typeof blobInfo[1] !== 'object') {
			// this is a reference, not followed by any buffer
			storageInfoForBlob.set(blob, {
				storageIndex: blobInfo[1],
				fileId: blobInfo[2],
				store: currentStore,
			});
			if (currentBlobCallback) return currentBlobCallback(blob) ?? blob;
			if (!currentStore) {
				throw new Error('No store specified, cannot load blob from storage');
			}
		} else {
			// contentBuffer is a *copy* (copyingUnpacker uses copyBuffers), so it stays valid for the
			// lifetime of the blob. Do not retain the raw ext-body `buffer` here: it is a view into the
			// store's read buffer, which is recycled by later reads. Keeping it and re-emitting it on
			// re-encode (e.g. a read-modify-write / REST PATCH) serialized whatever foreign bytes had
			// since overwritten that buffer, corrupting the record (harper#2103).
			storageInfoForBlob.set(blob, {
				storageIndex: 0,
				fileId: null,
				contentBuffer: asBuffer(blobInfo[1] as Uint8Array),
			});
			blob.size = blobInfo[1]?.length;
		}
		return blob;
	},
	pack: function (blob) {
		let storageInfo = storageInfoForBlob.get(blob);
		if (encodeForStorageForRecordId !== undefined) {
			blobsWereEncoded = true;
			if (storageInfo?.recordId !== undefined && storageInfo.recordId !== encodeForStorageForRecordId) {
				throw new Error('Cannot use the same blob in two different records');
			}
		}
		// saveBeforeCommit/saveInRecord are origin-local write instructions, not blob data;
		// shipping them makes the receiver's apply commit gate on an in-flight receive stream
		const { saveBeforeCommit: _sbc, saveInRecord: _sir, ...options } = blob as any;
		if (blob.type) options.type = blob.type;
		if (blob.size !== undefined) options.size = blob.size;
		else if (
			restagedBlobSizes !== undefined &&
			storageInfo?.fileId &&
			storageInfo.start === undefined &&
			storageInfo.end === undefined
		) {
			const size = restagedBlobSizes.get(storageInfo.fileId);
			if (size !== undefined) options.size = blob.size = size;
		}
		if (storageInfo) {
			if (isStoredInRecord(blob, storageInfo)) {
				options.size = storageInfo.contentBuffer.length;
				return blobPackr.pack([options, storageInfo.contentBuffer]);
			}
		}
		if (encodeForStorageForRecordId !== undefined) {
			storageInfo = saveBlob(blob);
			if (!storageInfo.fileId) {
				throw new Error('Unable to save blob without file id');
			}
			storageInfo.recordId = encodeForStorageForRecordId;
			// Per-node hint only — a replication sender uses it to skip the header sniff for the
			// uncompressed majority, but always confirms against the local file header before sending
			// raw: a relayed record (or an in-place repair) can outlive the storage form recorded here.
			// Namespaced away from `codec`, which a media blob plausibly carries as its own property.
			if (storageInfo.compress || storageInfo.storedCodec) options.storedCodec = 'deflate';
			// A record version being written now references this file, so any reclamation queued by an
			// earlier supersession is void — the retain-on-update check in RecordEncoder only covers the
			// write that supersedes, not a file already awaiting reclamation from a previous one.
			cancelBlobReclamation(storageInfo);
			return blobPackr.pack([options, storageInfo.storageIndex, storageInfo.fileId]);
		}
		if (storageInfo) {
			if (currentBlobCallback) {
				currentBlobCallback(blob);
				return blobPackr.pack([options, storageInfo.storageIndex, storageInfo.fileId]);
			}
			// if we want to encode as binary (necessary for replication), we need to encode as a buffer, not sure if we should always do that
			// also, for replication, we would presume that this is most likely in OS cache, and sync will be fast. For other situations, a large sync call could be
			// unpleasant
			// we include the headers, as the receiving end will need them, and this differentiates from a reference
			try {
				const buffer = readFileSync(getFilePath(storageInfo));
				if (buffer.length >= HEADER_SIZE) {
					const headerValue = new DataView(buffer.buffer, buffer.byteOffset, 8).getBigUint64(0);
					const type = Number(headerValue >> 48n);
					const size = Number(headerValue & 0xffffffffffffn);
					// The on-disk body must match the header size AND the header must match the record
					// descriptor's recorded size — otherwise a file truncated to a self-consistent smaller
					// header would be replicated to a fresh node as complete (#1424). Two exceptions skip the
					// descriptor cross-check: an error stub (its header size is the message length, not the
					// content size — error state is replicated as-is) and a slice (options.size is the reduced
					// slice size, which legitimately differs from the full on-disk header size).
					const isSlice = storageInfo.start !== undefined || storageInfo.end !== undefined;
					const sizeMatchesDescriptor = type === ERROR_TYPE || isSlice || options.size == null || options.size === size;
					// A PENDING stub (half-replicated, bytes still expected) must never inline as complete — its
					// header size is the abort-message length, which can coincide with the body length. Stay uncoded
					// so the receiver holds the gap and retries rather than replicating the stub (harper-pro#481/#429).
					if (type !== PENDING_TYPE && size === buffer.length - HEADER_SIZE && sizeMatchesDescriptor) {
						// the file is there and complete, we can return the encoding
						return Buffer.concat([blobPackr.pack([options]), buffer]);
					}
				}
				// declare it as being fulfilled
				if (promisedWrites) promisedWrites.push(blob.bytes());
				else {
					// Deliberately UNCODED (no ERR_BLOB_INCOMPLETE): unlike the read paths above, this sync
					// encode path has no writer-finished guard — a size mismatch here can be a blob still being
					// written. Coding it would let replication advance past (and unlink) a recoverable blob =
					// silent data loss. Stay uncoded so the receiver holds the gap and retries (harper-pro#429).
					throw new Error('Incomplete blob');
				}
				return Buffer.alloc(0);
			} catch (error) {
				if (error.code === 'ENOENT' && promisedWrites) {
					promisedWrites.push(blob.bytes());
					return Buffer.alloc(0);
				} else throw error;
			}
		} else {
			throw new Error('Blob has no storage info or buffer attached to it');
		}
	},
});
// with Blobs, it is easy to forget to await the creation, make sure that the blob is created before continuing
addExtension({
	Class: Promise,
	type: 12, // not actually used, but we need to define a type
	pack() {
		throw new Error('Cannot encode a promise');
	},
});

function polyfillBlob() {
	// polyfill Blob for older Node, it has just enough to handle a single Buffer
	return class Blob {
		content: Buffer;
		constructor(contents: Buffer[]) {
			this.content = contents[0];
		}
		stream() {
			return new ReadableStream({
				start(controller) {
					controller.enqueue(this.content);
					controller.close();
				},
			});
		}
		text() {
			return Promise.resolve(this.content.toString());
		}
		arrayBuffer() {
			return Promise.resolve(this.content.buffer);
		}
		get size() {
			return this.content.length;
		}
		slice(): Blob {
			throw new Error('Not implemented');
		}
		bytes() {
			return Promise.resolve(this.content);
		}
		get type() {
			return '';
		}
	};
}

/**
 * Scans for blobs on the file system and then checks to verify they are referenced
 * from the database, and if not, deletes them
 * @param database
 */
export async function cleanupOrphans(database: any, databaseName?: string) {
	const { HAS_BLOBS } = await import('./auditStore.ts');
	let store: RootDatabase;
	let auditStore: RootDatabase;
	let orphansDeleted = 0;
	for (const tableName in database) {
		const table = database[tableName];
		store = table.primaryStore.rootStore;
		auditStore = table.auditStore;
		if (auditStore) break;
	}
	// Captured before the scan, not before the deletions: the verdict this sweep acts on -- "no record
	// references this path" -- is formed by the scan below, so a restore that lands while it runs has
	// already invalidated it.
	const generation = blobRestoreGeneration(store);
	const pathsToCheck = new Set<string>();
	const rootPaths = getRootBlobPathsForDB(store);
	if (rootPaths) {
		// search all the root paths
		for (const rootPath of rootPaths) {
			await searchPath(rootPath);
		}
	}
	// remove all remaining paths are not referenced
	await removePathsThatAreNotReferenced();
	logger.warn?.(`Cleaned Orphan Blobs from ${databaseName ?? 'database'}, deleted ${orphansDeleted} blobs)`);
	return orphansDeleted;
	async function searchPath(path: string) {
		try {
			if (!existsSync(path)) return;
			for (const entry of await readdir(path, { withFileTypes: true })) {
				const entryPath = join(path, entry.name);
				if (entry.isDirectory()) {
					// keep recursively searching
					await searchPath(entryPath);
				} else {
					if (pathsToCheck.size % 1_000_000 === 0)
						logger.info?.('Finding all blobs for orphan check, paths accumulated', pathsToCheck.size);
					pathsToCheck.add(entryPath);
					if (pathsToCheck.size % 2000 === 0) {
						// this might be a bit expensive, so only check occasionally
						const stats = getHeapStatistics();
						// The maximum size of a Set is 16,777,216, so we limit the size of the set and we try to limit memory usage (starting at 80%, but gradually going down as the Set gets bigger)
						if (stats.used_heap_size > stats.heap_size_limit * (0.8 - pathsToCheck.size / 16_000_000)) {
							// if our array gets too big and we are running out of space, we can start the db search for references before running out of memory
							await removePathsThatAreNotReferenced();
						}
					}
				}
			}
		} catch (error) {
			logger.error?.('Error searching path for blobs', path, error);
		}
	}
	async function removePathsThatAreNotReferenced() {
		let i = 0;
		const perMS = Math.floor((envGet(CONFIG_PARAMS.STORAGE_BLOBCLEANUPSPEED) ?? 10000) / 1000 + 1);
		// search all the tables for references
		for (const tableName in database) {
			logger.warn?.('Checking for references to potential orphaned blobs in table', tableName);
			const table = database[tableName];
			for (const entry of table.primaryStore.getRange({ versions: true, snapshot: false, lazy: true })) {
				try {
					if (entry.metadataFlags & HAS_BLOBS && entry.value) {
						checkObjectForReferences(entry.value);
					}
					// slow this down a bit to reduce excessive load, this runs approximately at 10k per second
					if (i++ % perMS === 0)
						await delay(1); // one millisecond delay to avoid overloading the system
					else await rest();
				} catch (error) {
					logger.error?.(
						'Error searching table',
						tableName,
						' for references to potential orphaned blobs failed',
						error
					);
				}
			}
		}
		logger.warn?.('Checking for references to potential orphaned blobs in the audit log');
		// search the audit store for references
		for (const auditRecord of auditStore.getRange({ start: 1, snapshot: false } as any)) {
			try {
				const primaryStore = (auditStore as any).tableStores[(auditRecord as any).tableId];
				if (!primaryStore) continue;
				checkObjectForReferences((auditRecord as any).getValue(primaryStore));
				// slow this down a bit to reduce excessive load, this runs approximately at 10k per second
				if (i++ % perMS === 0)
					await delay(1); // one millisecond delay to avoid overloading the system
				else await rest();
			} catch (error) {
				logger.error?.('Error searching audit log for references to potential orphaned blobs failed', error);
			}
		}
		// A file inside its retention window is unreferenced by any live record — which is exactly what
		// makes it look like an orphan — but it is deliberately still on disk for readers that resolved
		// the superseded record. Sweeping it here would undo the retention. It is already queued for
		// reclamation, so leaving it costs nothing.
		for (const path of pathsToCheck) {
			if (pendingReclamation.has(path)) pathsToCheck.delete(path);
		}
		const repairTempLocks = new Map<string, string>();
		for (const path of pathsToCheck) {
			if (!path.endsWith(BLOB_REPAIR_SUFFIX)) continue;
			const lockKey = path + ':blob';
			if ((store as any).tryLock(lockKey)) repairTempLocks.set(path, lockKey);
			else pathsToCheck.delete(path);
		}
		logger.warn?.('Deleting', pathsToCheck.size, 'orphaned blobs');
		orphansDeleted += pathsToCheck.size;
		let deleted = 0;
		let skipped = 0;
		let abandonedForRestore = false;
		for (const path of pathsToCheck) {
			// This walk is dispatched fire-and-forget and can outlive a restore's close acknowledgement, so
			// it compares generations rather than asking whether a restore is running right now: one await
			// here can span a whole restore, leaving the fence clear again by the next iteration.
			if (!abandonedForRestore && blobRestoreGenerationChanged(generation)) {
				abandonedForRestore = true;
				logger.warn?.('Stopping orphaned blob cleanup: the database has been restored since this scan began');
			}
			if (abandonedForRestore) {
				// Keep walking, but only to hand back the locks taken for every candidate up front. Leaving
				// them held would block the repair path until the process restarts, and collecting the
				// untouched paths into a second set first would double the footprint of a sweep this
				// function is explicitly built to run over hours.
				skipped++;
				const lockKey = repairTempLocks.get(path);
				if (lockKey) (store as any).unlock(lockKey);
				continue;
			}
			const unlinkDone = beginBlobUnlink(blobSaveDatabaseName(store));
			try {
				await unlinkPromised(path);
				deleted++;
			} catch (error) {
				logger.debug?.('Error deleting file', error);
			} finally {
				unlinkDone();
				const lockKey = repairTempLocks.get(path);
				if (lockKey) (store as any).unlock(lockKey);
			}
		}
		orphansDeleted -= skipped;
		logger.warn?.('Finished deleting', deleted, 'orphaned blobs');
		pathsToCheck.clear();
	}
	// check each object for any blob references and removes from the paths to check if found
	function checkObjectForReferences(value) {
		findBlobsInObject(value, (blob) => {
			if (blob instanceof FileBackedBlob) {
				const storageInfo = storageInfoForBlob.get(blob);
				if (storageInfo.fileId != null) {
					const path = getFilePath(storageInfo);
					if (pathsToCheck.has(path)) {
						pathsToCheck.delete(path);
					}
				}
			}
		});
	}
}

async function isBlobFileComplete(storageInfo: StorageInfo, expectedSize?: number): Promise<boolean> {
	return isBlobFileCompleteAtPath(getFilePath(storageInfo), expectedSize);
}

// A slice's descriptor size is the slice's, not its file's.
function descriptorSizeToVerify(blob: Blob, storageInfo: StorageInfo): number | undefined {
	return storageInfo.start === undefined && storageInfo.end === undefined
		? ((blob as { size?: number }).size ?? undefined)
		: undefined;
}

async function isBlobFileCompleteAtPath(filePath: string, expectedSize?: number): Promise<boolean> {
	let fileSize: number;
	try {
		fileSize = statSync(filePath).size;
	} catch (e) {
		if ((e as any).code === 'ENOENT') return false;
		throw e;
	}
	if (fileSize < HEADER_SIZE) return false;
	const header = Buffer.alloc(HEADER_SIZE);
	const fd = openSync(filePath, 'r');
	try {
		readSync(fd, header, 0, HEADER_SIZE, 0);
	} finally {
		closeSync(fd);
	}
	if (blobHeaderIndicatesIncomplete(header, fileSize)) return false;
	const headerValue = new DataView(header.buffer, header.byteOffset, 8).getBigUint64(0);
	// The header size field holds the *uncompressed* content length for both compressed and
	// uncompressed blobs (writeBlobWithStream stores deflate.bytesWritten, which is the input/
	// uncompressed byte count). For an uncompressed blob that equals the on-disk body length;
	// for a compressed blob it does not, so the body length can't be compared to it directly.
	const size = Number(headerValue & 0xffffffffffffn);
	if (expectedSize !== undefined && expectedSize < UNKNOWN_SIZE && size !== expectedSize) return false;
	if (header[1] === DEFLATE_TYPE) {
		// This function's contract is to resolve true/false; harper-pro's repair sweep awaits it without a
		// catch (replication/blobRepair.ts), so an I/O fault must not become a rejection here. The capture
		// classifier calls inflatesToExactly directly, where the distinction does matter.
		return inflatesToExactly(filePath, size).catch(() => false);
	}
	return true;
}

/**
 * Whether the deflate body after the header inflates to exactly `size` bytes. A compressed blob's
 * header records the uncompressed length, so it cannot be compared to the on-disk body; a truncated
 * stream errors (Z_BUF_ERROR) or yields fewer bytes. Streamed rather than inflateSync so memory stays
 * bounded over a sweep that may touch many large blobs, and abandoned as soon as the output passes
 * `size` so a body that lies about its length costs no more than the length it claimed.
 */
export function inflatesToExactly(filePath: string, size: number): Promise<boolean> {
	return new Promise<boolean>((resolve, reject) => {
		let inflatedLength = 0;
		const source = createReadStream(filePath, { start: HEADER_SIZE });
		const inflate = createInflate();
		// Both: pipe() does not tear down the destination when the source errors, so the inflate's
		// native zlib handle would sit allocated until GC — once per blob, on every backup walk.
		const stop = () => {
			source.destroy();
			inflate.destroy();
		};
		// A zlib error is the answer (body truncated or corrupt); an I/O error is a failure to answer and
		// must propagate, or a systemic fault would classify a corpus of complete blobs as incomplete.
		// The reject arm is unverified: it needs a read fault raised mid-inflate on a file that opened
		// cleanly, which no test here can produce.
		const fail = (error: NodeJS.ErrnoException) => {
			stop();
			if (error?.code?.startsWith('Z_')) resolve(false);
			else reject(error);
		};
		source.on('error', fail);
		inflate.on('error', fail);
		inflate.on('data', (chunk: Buffer) => {
			inflatedLength += chunk.length;
			if (inflatedLength > size) {
				stop();
				resolve(false);
			}
		});
		inflate.on('end', () => resolve(inflatedLength === size));
		source.pipe(inflate);
	});
}

/**
 * Resolves true if the given blob's backing file is present and complete: no error stub, not an
 * in-flight placeholder, the header matches a full blob's descriptor size, and the content matches the
 * header (uncompressed blobs by body length, compressed blobs by a streamed inflate). Used by the
 * repair sweep to verify a blob was durably written after a peer fetch.
 */
export async function isBlobComplete(blob: Blob): Promise<boolean> {
	if (!(blob instanceof FileBackedBlob)) return true; // inline blobs are always complete
	const storageInfo = storageInfoForBlob.get(blob);
	if (!storageInfo?.fileId) return false;
	return isBlobFileComplete(storageInfo, descriptorSizeToVerify(blob, storageInfo));
}

export type StoredBlobBody = {
	codec: 'deflate';
	size: number; // uncompressed content length, from the header
	/** The raw post-header bytes. Single-use; releases the file on completion, error, or teardown. */
	stream: () => AsyncGenerator<Buffer>;
	/** Release the descriptor and file hold without streaming. */
	close: () => void;
};

/**
 * Open a blob's STORED body for transfer, without inflating it — the sender half of replication's
 * codec preservation. Returns undefined whenever the stored form is not a settled deflate file
 * (uncompressed, sliced, still being written, missing, or already condemned); the caller then falls
 * back to the ordinary content stream, which knows how to wait and how to report errors.
 *
 * Deliberately synchronous through the decision: the caller decides raw-vs-inflated inside the same
 * synchronous block that puts the owning record frame on the wire. The stream opens its own
 * descriptor later and re-reads the header first: a settled file's header never changes except by
 * a repair publishing a fresh (uncompressed) file over the path, so a header that differs from the
 * sniffed one means the announced form is gone — reported as transient (503), since a retry
 * re-decides against the new file. The stream verifies as it sends — a concurrent inflate must
 * land on exactly `size` bytes — so a torn body that survived the header checks becomes a loud,
 * permanently-classified error instead of replicated garbage.
 */
export function openStoredBlobBody(blob: Blob): StoredBlobBody | undefined {
	if (!(blob instanceof FileBackedBlob)) return undefined;
	const storageInfo = storageInfoForBlob.get(blob);
	if (!storageInfo?.fileId || !storageInfo.store) return undefined;
	if (storageInfo.start !== undefined || storageInfo.end !== undefined) return undefined;
	if (storageInfo.fileState?.discarded) return undefined;
	const releaseHold = holdBlobFile(blob);
	if (!releaseHold) return undefined; // already being reclaimed
	let fd: number | undefined;
	let filePath: string;
	const decline = () => {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch (error) {
				logger.debug?.('Error closing stored blob body descriptor', error);
			}
		}
		releaseHold();
		return undefined;
	};
	let size: number;
	const header = Buffer.allocUnsafe(HEADER_SIZE);
	try {
		const lockKey = storageInfo.fileId + ':blob';
		// A held write lock means the body may still be streaming to disk; the normal read path knows
		// how to wait for it, so decline rather than duplicate that machinery here.
		if (!storageInfo.store.tryLock(lockKey)) return decline();
		storageInfo.store.unlock(lockKey);
		filePath = getFilePath(storageInfo);
		fd = openSync(filePath, 'r');
		if (readSync(fd, header, 0, HEADER_SIZE, 0) < HEADER_SIZE) return decline();
		const headerValue = new DataView(header.buffer, header.byteOffset, HEADER_SIZE).getBigUint64(0);
		if (Number(headerValue >> 48n) !== DEFLATE_TYPE) return decline();
		size = Number(headerValue & 0xffffffffffffn);
		if (size === UNKNOWN_SIZE) return decline();
		const descriptorSize = (blob as { size?: number }).size;
		if (descriptorSize !== undefined && descriptorSize < UNKNOWN_SIZE && descriptorSize !== size) return decline();
		closeSync(fd);
		fd = undefined;
	} catch (error) {
		logger.debug?.('Unable to open stored blob body', storageInfo.fileId, error);
		return decline();
	}
	let holdReleased = false;
	const releaseHoldOnce = () => {
		if (holdReleased) return;
		holdReleased = true;
		releaseHold();
	};
	let streamStarted = false;
	const failVerification = (detail: string) =>
		new BlobReadError(`Stored blob body for ${filePath} ${detail}`, BLOB_CORRUPT_STATUS);
	return {
		codec: 'deflate',
		size,
		close: () => {
			streamStarted = true;
			releaseHoldOnce();
		},
		stream: async function* () {
			if (streamStarted) throw new Error(`Stored blob body for ${filePath} was already consumed or closed`);
			streamStarted = true;
			let streamFd: number | undefined;
			let source: ReadStream;
			try {
				streamFd = openSync(filePath, 'r');
				const currentHeader = Buffer.allocUnsafe(HEADER_SIZE);
				const headerBytes = readSync(streamFd, currentHeader, 0, HEADER_SIZE, 0);
				if (headerBytes < HEADER_SIZE || !currentHeader.equals(header)) {
					throw new BlobReadError(
						`Stored blob body for ${filePath} was replaced before it was streamed`,
						BLOB_UNAVAILABLE_STATUS
					);
				}
				// the stream owns the descriptor from here (an fs stream's worker-thread close(2) races any other user)
				source = createReadStream(filePath, { fd: streamFd, start: HEADER_SIZE, autoClose: true });
			} catch (error) {
				if (streamFd !== undefined) closeSync(streamFd);
				releaseHoldOnce();
				throw error;
			}
			const verifier = createInflate();
			let inflated = 0;
			let verifyFailure: Error | undefined;
			// A mid-write zlib data error (a corrupt, not merely truncated, body) fires 'error'/'close'
			// but drops the pending `verifier.write` callback, so the per-chunk await below would hang
			// forever — suspending this generator inside the try and leaking the descriptor and the file
			// hold its finally releases. settleWrite() unblocks it from error/close too; whichever runs
			// first resolves the promise and clears the ref, so the write callback is a harmless no-op.
			let resolvePendingWrite: (() => void) | undefined;
			const settleWrite = () => {
				const resolve = resolvePendingWrite;
				resolvePendingWrite = undefined;
				resolve?.();
			};
			verifier.on('data', (chunk: Buffer) => {
				inflated += chunk.length;
				if (inflated > size && !verifyFailure) {
					verifyFailure = failVerification(`inflates past its declared size of ${size}`);
					verifier.destroy();
				}
			});
			verifier.on('error', (error) => {
				verifyFailure ??= failVerification(`is not a valid deflate stream: ${error.message}`);
				settleWrite();
			});
			verifier.on('close', settleWrite); // a destroy() with no 'error' (oversize) also drops the write callback
			try {
				for await (const chunk of source as AsyncIterable<Buffer>) {
					if (verifyFailure) throw verifyFailure;
					if (!verifier.destroyed) {
						// Yield only once the verifier consumed the chunk, so a detection surfaces before the
						// bytes it condemns are handed to the caller's wire frame (and never after the caller
						// has already seen a clean end).
						await new Promise<void>((resolveWrite) => {
							resolvePendingWrite = resolveWrite;
							verifier.write(chunk, settleWrite);
						});
						if (verifyFailure) throw verifyFailure;
					}
					yield chunk;
				}
				if (!verifier.destroyed) {
					await new Promise<void>((resolveEnd) => {
						verifier.on('close', resolveEnd);
						verifier.end();
					});
				}
				if (verifyFailure) throw verifyFailure;
				if (inflated !== size) throw failVerification(`inflated to ${inflated} bytes of a declared ${size}`);
			} finally {
				source.destroy();
				verifier.destroy();
				releaseHoldOnce();
			}
		},
	};
}

export type RestoredBlobFileState = 'complete' | 'marker' | 'missing' | 'incomplete';

/**
 * What a restored blob file is: whole, a capture marker the backup recorded in its place, or neither.
 * `expectedSize` is the record descriptor's size, the authority a self-consistent truncated header is
 * checked against, as a full read checks it (#1424).
 */
export async function classifyRestoredBlobFile(
	filePath: string,
	expectedSize?: number
): Promise<RestoredBlobFileState> {
	const read = await readBlobFileHeader(filePath);
	if (!read) return 'missing';
	if (blobHeaderIsAbortMarker(read.header)) return 'marker';
	if (blobHeaderIndicatesIncomplete(read.header, read.fileSize)) return 'incomplete';
	const declaredSize = Number(
		new DataView(read.header.buffer, read.header.byteOffset, HEADER_SIZE).getBigUint64(0) & 0xffffffffffffn
	);
	if (
		expectedSize != null &&
		expectedSize < UNKNOWN_SIZE &&
		declaredSize < UNKNOWN_SIZE &&
		declaredSize !== expectedSize
	) {
		return 'incomplete';
	}
	if (read.header[1] !== DEFLATE_TYPE) return 'complete';
	return (await inflatesToExactly(filePath, declaredSize)) ? 'complete' : 'incomplete';
}

export interface BlobReferenceAssessment {
	blobIntegrity: 'verified' | 'unverified' | 'failed';
	recordsScanned: Record<string, number>;
	references: number;
	markers: number;
	/** The first few references that resolve to neither a whole file nor a capture marker. */
	failures: { table: string; id: unknown; state: RestoredBlobFileState }[];
	/** The highest blob file id any record references, which the id counter must never fall to. */
	highestFileId: number;
}

const REPORTED_BLOB_FAILURES = 20;

/**
 * A record key for an error message. `JSON.stringify` cannot take a BigInt, even with a replacer:
 * Harper's `BigInt.prototype.toJSON` (server/serverHelpers/JSONStream.ts) throws before it runs.
 */
function formatKey(key: unknown): string {
	if (typeof key === 'bigint') return `${key}n`;
	if (Array.isArray(key)) return `[${key.map(formatKey).join(',')}]`;
	try {
		return JSON.stringify(key);
	} catch {
		return String(key);
	}
}

// A restore proof reads every store to its end. On cloud block storage 4 KB reads run near 10 MB/s
// against ~200 MB/s sequential; a 2 MB read-ahead brought a cold primary-store scan from 15 to 140 MB/s.
export const BULK_SCAN_READAHEAD_BYTES = 2 * 1024 * 1024;

/**
 * Decodes every record of every table and resolves each file-backed blob reference, for a restore that
 * must not publish a generation it cannot read. Unlike {@link findIncompleteBlobRefs}, a record that
 * cannot be decoded is an error rather than a skip. `resolvePath` moves each reference's path before its
 * file is checked, so a generation opened over other roots can be checked against these.
 */
export async function assessBlobReferences(
	database: Record<string, any>,
	{ resolvePath, inspect }: { resolvePath?: (path: string) => string; inspect?: (entry: any) => void } = {}
): Promise<BlobReferenceAssessment> {
	const { HAS_BLOBS } = await import('./auditStore.ts');
	const { decodeStrictly } = await import('./RecordEncoder.ts');
	const assessment: BlobReferenceAssessment = {
		blobIntegrity: 'verified',
		recordsScanned: {},
		references: 0,
		markers: 0,
		failures: [],
		highestFileId: 0,
	};
	let failed = false;
	// It runs in the restore child, with nothing to share the CPU with; a short yield keeps it
	// responsive to its parent's disconnect, which is all the pacing it needs.
	let i = 0;
	for (const tableName in database) {
		const table = database[tableName];
		let scanned = 0;
		let entry: any;
		let inEntry = false;
		const entries = table.primaryStore
			.getRange({ versions: true, snapshot: false, readaheadSize: BULK_SCAN_READAHEAD_BYTES })
			[Symbol.iterator]();
		try {
			// strict only for the synchronous read of each entry: the scan yields between entries, and
			// reads by anything else on this thread keep the lenient decode
			for (let step = decodeStrictly(() => entries.next()); !step.done; step = decodeStrictly(() => entries.next())) {
				entry = step.value;
				scanned++;
				inEntry = true;
				inspect?.(entry);
				const value = entry.value;
				if (entry.metadataFlags & HAS_BLOBS && value) {
					const references: { path: string; size?: number }[] = [];
					findBlobsInObject(value, (blob) => {
						if (blob instanceof FileBackedBlob) {
							const storageInfo = storageInfoForBlob.get(blob);
							if (storageInfo?.fileId == null) return;
							references.push({ path: getFilePath(storageInfo), size: blob.size });
							const fileId = parseInt(storageInfo.fileId, 16);
							if (fileId > assessment.highestFileId) assessment.highestFileId = fileId;
						}
					});
					for (const { path, size } of references) {
						assessment.references++;
						const state = await classifyRestoredBlobFile(resolvePath ? resolvePath(path) : path, size);
						if (state === 'marker') assessment.markers++;
						else if (state !== 'complete') {
							failed = true;
							if (assessment.failures.length < REPORTED_BLOB_FAILURES)
								assessment.failures.push({ table: tableName, id: entry.key, state });
						}
					}
				}
				inEntry = false;
				if (++i % 1000 === 0) await rest();
			}
		} catch (error) {
			// the caller reports only this message
			const reason = error instanceof ServerError ? `: ${error.message}` : '';
			const where = inEntry
				? `record ${scanned} of table ${tableName} (id ${formatKey(entry.key)})`
				: `record ${scanned + 1} of table ${tableName}${entry ? ` (after id ${formatKey(entry.key)})` : ''}`;
			throw new Error(`Could not read ${where} while checking its blob references${reason}`, { cause: error });
		} finally {
			entries.return?.();
		}
		assessment.recordsScanned[tableName] = scanned;
	}
	if (failed) assessment.blobIntegrity = 'failed';
	else if (assessment.markers > 0) assessment.blobIntegrity = 'unverified';
	return assessment;
}

/**
 * The highest blob file ID a retained audit entry references. History can hold a file no current record
 * does, as the orphan scan recognizes, so a floor from current records alone could let a new blob take the
 * path of one a historical read still returns.
 */
export async function highestAuditedBlobFileId(auditStore: any, inspect?: (auditRecord: any) => void): Promise<number> {
	let highest = 0;
	if (!auditStore?.tableStores) return highest;
	let i = 0;
	for (const auditRecord of auditStore.getRange({ start: 1, snapshot: false })) {
		inspect?.(auditRecord);
		const primaryStore = auditStore.tableStores[auditRecord.tableId];
		if (primaryStore) {
			let value: unknown;
			try {
				value = auditRecord.getValue(primaryStore);
			} catch {
				// replay and cleanupOrphans skip an entry that will not decode (harper#1163); no reader gets a blob out of it either
			}
			findBlobsInObject(value, (blob) => {
				if (!(blob instanceof FileBackedBlob)) return;
				const fileId = storageInfoForBlob.get(blob)?.fileId;
				if (fileId != null) highest = Math.max(highest, parseInt(fileId, 16));
			});
		}
		if (++i % 1000 === 0) await rest();
	}
	return highest;
}

/**
 * Async generator that yields records whose referenced blob files are missing, truncated, or in an
 * error state. Used by the blob repair sweep to find candidates for peer-fetched recovery.
 * Only scans the primary store (current record versions); audit-log blobs are not checked.
 */
export async function* findIncompleteBlobRefs(
	database: any,
	databaseName?: string
): AsyncGenerator<{ tableName: string; table: any; recordId: any }> {
	const { HAS_BLOBS } = await import('./auditStore.ts');
	let i = 0;
	const perMS = Math.floor((envGet(CONFIG_PARAMS.STORAGE_BLOBCLEANUPSPEED) ?? 10000) / 1000 + 1);
	for (const tableName in database) {
		logger.info?.('Scanning table for incomplete blobs', tableName, databaseName ?? '');
		const table = database[tableName];
		for (const entry of table.primaryStore.getRange({ versions: true, snapshot: false, lazy: true })) {
			try {
				if (entry.metadataFlags & HAS_BLOBS && entry.value) {
					const blobs: Blob[] = [];
					findBlobsInObject(entry.value, (blob) => {
						if (blob instanceof FileBackedBlob && storageInfoForBlob.get(blob)?.fileId != null) blobs.push(blob);
					});
					let hasIncomplete = false;
					for (const blob of blobs) {
						const storageInfo = storageInfoForBlob.get(blob);
						try {
							if (!(await isBlobFileComplete(storageInfo, descriptorSizeToVerify(blob, storageInfo)))) {
								hasIncomplete = true;
								break;
							}
						} catch {
							hasIncomplete = true; // unreadable path → treat as incomplete
							break;
						}
					}
					if (hasIncomplete) yield { tableName, table, recordId: entry.key };
				}
				if (i++ % perMS === 0) await delay(1);
				else await rest();
			} catch (error) {
				logger.error?.('Error scanning record for incomplete blobs', tableName, entry?.key, error);
			}
		}
	}
}
