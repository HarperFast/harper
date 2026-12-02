'use strict';

// DeploymentRecorder — lifecycle owner for one row in system.hdb_deployment.
//
// Creates the pending row at deploy start, persists the upload payload into the row's
// payload_blob (with sha256 + size), and writes the terminal status at the end.
// Subscribes to a ProgressEmitter so phase transitions and install lines land in
// event_log as they happen — making the deploy observable by Studio polling
// get_deployment without an attached CLI. The persisted payload_blob will also serve
// as the rollback source when that operation lands.

import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { Readable, Transform, pipeline } from 'node:stream';
import { databases } from '../resources/databases.ts';
import { transaction, contextStorage } from '../resources/transaction.ts';
import { createBlob, isSaving, deleteBlob, BLOB_UNAVAILABLE_STATUS } from '../resources/blob.ts';
import * as terms from '../utility/hdbTerms.ts';
import type { CredentialReference } from './secretOperations.ts';
import { isInstallFingerprint } from './installFingerprint.ts';
import { ClientError } from '../utility/errors/hdbError.ts';
import { logger } from '../utility/logging/logger.ts';
import { hostname } from 'node:os';
import { ProgressEmitter } from '../server/serverHelpers/progressEmitter.ts';

// Bound the event_log so a pathologically chatty install can't grow a row without limit.
// 200 entries comfortably covers a real deploy with headroom (phase events plus install
// line summaries). When we exceed the cap, drop the middle rather than the front — the
// lifecycle spine (prepare → load → replicate → success) is the most valuable context
// for debugging, and naive front-truncation loses it under a chatty `npm install`.
const EVENT_LOG_MAX = 200;
const EVENT_LOG_HEAD_KEEP = 20;

// In-memory registry of in-progress deploys on the origin node, keyed by deployment_id;
// get_deployment SSE looks here to tail live events after replaying event_log. Per-node, not
// replicated — peers don't see another node's in-progress emitters. `finished` settles once the
// terminal row is written, so a tail ends without an in-band sentinel event that every other
// subscriber to the emitter (the event_log, a streamed deploy_component) would also receive.
interface ActiveDeployment {
	emitter: ProgressEmitter;
	finished: PromiseWithResolvers<void>;
}
const activeDeployments = new Map<string, ActiveDeployment>();

export function getActiveDeployment(
	deploymentId: string
): { emitter: ProgressEmitter; finished: Promise<void> } | undefined {
	const active = activeDeployments.get(deploymentId);
	return active && { emitter: active.emitter, finished: active.finished.promise };
}

// Cap for the degraded fallback used only when the hdb_deployment table is missing (so the
// payload can't stream into a row-backed blob and must be buffered in memory). The normal
// streaming path is uncapped — this bound exists solely to keep a pending-upgrade window from
// OOMing the node on a large deploy. 1 GiB comfortably covers real components.
const UNTRACKED_PAYLOAD_BUFFER_CAP_BYTES = 1024 * 1024 * 1024;

type DeploymentStatus =
	| 'pending'
	| 'extracting'
	| 'installing'
	| 'loading'
	| 'replicating'
	| 'restarting'
	| 'success'
	| 'failed'
	| 'rolled_back'
	// A rolling deploy took its release on the node that received it, and its activation job is taking it on the
	// others; the job ends it as `success` or `partial`.
	| 'rolling_out'
	// Terminal: some node did not take the release a rolling deploy activated; `error.nodes` names them.
	| 'partial'
	// Terminal: the build is complete and certified on disk but was not activated. Terminal rather than
	// in-flight because nothing further happens to THIS deployment — activating its artifact is a separate
	// operator action with a row of its own.
	| 'staged';

interface CreateOptions {
	project?: string;
	package_identifier?: string;
	user?: string;
	restart_mode?: 'immediate' | 'rolling' | null;
	rollback_of?: string | null;
	/** The staged deployment whose artifact this deployment activated. */
	activated_from?: string | null;
	// Deploy credentials in reference form (`{ registry, secret, scope? }` / `{ host, secret,
	// username? }`) — never a literal token. Kept so a rollback can re-resolve the credential from
	// hdb_secret without the operator re-supplying it. Null when the deploy used no credentials or a
	// no-custody transient token.
	credentials?: CredentialReference[] | null;
	preview?: Record<string, unknown> | null;
	/** Where the deploy came from: attested by an OIDC exchange, or declared by the client (deploymentSource.ts). */
	source?: Record<string, unknown> | null;
	emitter?: ProgressEmitter;
	// Open-transaction budget (ms) for the payload-ingest write, below. Mirrors the
	// `deployment_timeout` operation parameter already used for the peer-side row/blob waits
	// (DEFAULT_AWAIT_ROW_TIMEOUT_MS) so operators have one existing knob for all of a deploy's
	// size-driven timeouts, rather than a new config surface for this one.
	ingestTimeoutMs?: number;
}

/**
 * Run `write()` in a fresh transaction while preserving audit attribution. Recorder writes must
 * commit independently of a caller's transaction so an older staged row cannot overwrite them;
 * authorization is enforced by the deploy operation rather than these internal writes.
 *
 * `timeoutBudget` is sticky across RocksDB `getReadTxn()` calls, so reads inside `write()` cannot
 * silently restore the generic default. The transaction uses the larger of this budget and the
 * configured global limit.
 */
function withIsolatedTransaction<T>(write: () => Promise<T>, timeoutMs?: number): Promise<T> {
	const ambient = contextStorage.getStore();
	// No `signal`: tracking is observability and the deploy must still succeed, so a deploy client that
	// stops waiting (CLI ^C, proxy idle timeout) must not poison these writes and strand the row in a
	// non-terminal phase.
	const context = {
		user: ambient?.user,
		originatingOperation: ambient?.originatingOperation,
		session: ambient?.session,
	};
	return transaction(context, (txn) => {
		if (timeoutMs != null) {
			// TODO(harper#2057): only extends the RocksDB DatabaseTransaction head; on
			// HARPER_STORAGE_ENGINE=lmdb, Table.txnForContext() chains a separate LMDBTransaction
			// that this budget doesn't reach.
			txn.timeoutBudget = timeoutMs;
		}
		return write();
	});
}

export class DeploymentRecorder {
	readonly deploymentId: string;
	private readonly record: Record<string, any>;
	private finished = false;
	private unsubscribe: (() => void) | null = null;
	private pendingPut: Promise<void> | null = null;
	private dirty = false;
	private sealed = false;
	private flushSuppressed = false;
	private readonly ingestTimeoutMs?: number;

	private constructor(deploymentId: string, initial: Record<string, any>, ingestTimeoutMs?: number) {
		this.deploymentId = deploymentId;
		this.record = initial;
		this.ingestTimeoutMs = ingestTimeoutMs;
	}

	static async create(options: CreateOptions): Promise<DeploymentRecorder> {
		const deploymentId = randomUUID();
		const startedAt = Date.now();
		const record: Record<string, any> = {
			deployment_id: deploymentId,
			project: options.project ?? null,
			package_identifier: options.package_identifier ?? null,
			payload_hash: null,
			payload_size: null,
			payload_blob: null,
			status: 'pending' as DeploymentStatus,
			phase: 'pending',
			event_log: [],
			peer_results: [],
			origin_node: hostname(),
			restart_mode: options.restart_mode ?? null,
			started_at: startedAt,
			completed_at: null,
			user: options.user ?? null,
			rollback_of: options.rollback_of ?? null,
			activated_from: options.activated_from ?? null,
			credentials: options.credentials ?? null,
			preview: options.preview ?? null,
			source: options.source ?? null,
			error: null,
		};
		const recorder = new DeploymentRecorder(deploymentId, record, options.ingestTimeoutMs);
		await recorder.put();
		if (options.emitter) {
			recorder.subscribeTo(options.emitter);
			activeDeployments.set(deploymentId, { emitter: options.emitter, finished: Promise.withResolvers<void>() });
		}
		return recorder;
	}

	/**
	 * Subscribe to a ProgressEmitter. Each event is appended (bounded) to event_log; phase
	 * events also update the row's `status` and `phase` fields. Writes coalesce: a put is
	 * always pending after the first event in a burst, so chatty install output collapses
	 * to one row update per ~100ms instead of one per line.
	 */
	private subscribeTo(emitter: ProgressEmitter): void {
		this.unsubscribe = emitter.subscribe((event) => {
			this.appendEvent(event.event, event.data);
		});
	}

	private appendEvent(event: string, data: unknown): void {
		if (this.finished) return;
		const log = this.record.event_log as Array<Record<string, unknown>>;
		log.push({ t: Date.now(), event, data });
		// Keep the head (lifecycle spine) and tail (most-recent activity); drop the middle.
		if (log.length > EVENT_LOG_MAX) {
			const tailKeep = EVENT_LOG_MAX - EVENT_LOG_HEAD_KEEP - 1; // -1 for the truncation marker
			const removedCount = log.length - EVENT_LOG_HEAD_KEEP - tailKeep;
			log.splice(EVENT_LOG_HEAD_KEEP, log.length - EVENT_LOG_HEAD_KEEP - tailKeep, {
				t: Date.now(),
				event: 'truncated',
				data: { dropped_events: removedCount },
			});
		}
		// Phase events drive the canonical status/phase fields used by list_deployments.
		if (event === 'phase' && data && typeof data === 'object') {
			const p = data as { phase?: string; status?: string };
			if (p.phase) this.record.phase = p.phase;
			if (p.status === 'start') {
				const mapped = startStatusFor(p.phase);
				if (mapped) this.record.status = mapped;
			}
		}
		this.scheduleFlush();
	}

	// Coalesce writes: at most one in-flight put at a time. While a put is running, mark
	// the record dirty; the chained continuation issues a follow-up put once the prior one
	// settles. This keeps event_log writes O(1) puts per burst rather than O(N) per event.
	private scheduleFlush(): void {
		if (this.sealed || this.flushSuppressed) {
			// Accumulate state until finish() or the active ingest writes it without a competing put.
			this.dirty = true;
			return;
		}
		if (this.pendingPut) {
			this.dirty = true;
			return;
		}
		this.pendingPut = this.put().finally(() => {
			this.pendingPut = null;
			if (this.dirty) {
				this.dirty = false;
				this.scheduleFlush();
			}
		});
		this.pendingPut.catch((error) => logger.warn?.('Failed to persist deployment progress', error));
	}

	/**
	 * Drain a payload source (Buffer, base64 string, or Readable) into the row's
	 * payload_blob attribute, computing sha256 and byte count alongside. After this
	 * resolves the row has been committed with the final hash and size, and
	 * `this.row.payload_blob.stream()` yields a fresh Readable callers pass to extraction.
	 *
	 * The Readable path (the multipart file part) is fully streaming: the tarball is teed
	 * through a hash/size tap straight into the blob's file-backed storage, so a multi-GB
	 * component is bounded by disk, not memory. No payload size cap is imposed — the
	 * deployment system is explicitly designed to carry arbitrarily large components.
	 * In-memory sources (a Buffer, or the legacy base64-in-JSON/CBOR body) are already
	 * materialized by the time they reach us, so they take the simpler buffer path.
	 */
	async ingestPayload(source: Readable | Buffer | string): Promise<void> {
		this.flushSuppressed = true;
		try {
			while (this.pendingPut) {
				try {
					await this.pendingPut;
				} catch {
					/* already logged; the ingest write carries the current row state */
				}
			}
			await this.ingestPayloadWithoutFlush(source);
		} finally {
			this.flushSuppressed = false;
			if (this.dirty && !this.sealed) {
				this.dirty = false;
				this.scheduleFlush();
			}
		}
	}

	private async ingestPayloadWithoutFlush(source: Readable | Buffer | string): Promise<void> {
		const hash = createHash('sha256');

		// In-memory sources: the bytes are already resident, so hashing them and creating a
		// buffer-backed blob is both simplest and no worse for memory than what the caller
		// already holds. No cap — a large base64-in-JSON body is the caller's choice.
		if (Buffer.isBuffer(source) || typeof source === 'string') {
			const buffer = Buffer.isBuffer(source) ? source : Buffer.from(source, 'base64');
			hash.update(buffer);
			this.record.payload_blob = createBlob(buffer, { type: 'application/gzip' });
			this.record.payload_hash = hash.digest('hex');
			this.record.payload_size = buffer.length;
			// Same blob-durability gate as the streaming path below applies here too (the commit
			// waits for the buffer to land on disk), so a large base64-in-JSON/CBOR body needs the
			// same extended budget.
			await this.put(ingestTransactionTimeoutMs(this.ingestTimeoutMs));
			return;
		}

		// Streaming source. If the hdb_deployment table is missing (upgrade directive hasn't
		// run, or it was dropped) there is no row to attach the blob to, and a file-backed
		// blob would never be persisted for extraction to re-read. Fall back to buffering in
		// that degraded case so the deploy still works. Unlike the streaming path below, this
		// buffer is held in memory, so it carries a cap: without it a multi-GB deploy during the
		// upgrade window would OOM the node (or throw on Node's ~2 GB Buffer limit). We fail fast
		// with a clear error instead. The cap applies ONLY to this degraded path — once the
		// table exists, deploys stream to disk with no size limit.
		const tableMissing = !(databases as any).system?.[terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME];
		if (tableMissing) {
			const chunks: Buffer[] = [];
			let collected = 0;
			for await (const chunk of source as AsyncIterable<Buffer | string>) {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as any);
				collected += buf.length;
				if (collected > UNTRACKED_PAYLOAD_BUFFER_CAP_BYTES) {
					(source as Readable).destroy?.();
					throw new ClientError(
						`Deploy payload exceeds the ${UNTRACKED_PAYLOAD_BUFFER_CAP_BYTES}-byte limit that applies while ` +
							`deployment tracking is unavailable (the system.${terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME} ` +
							`table is missing — likely a pending upgrade). Retry once the upgrade completes, or use a ` +
							`package identifier (npm:/file:/git:) for larger components.`
					);
				}
				chunks.push(buf);
			}
			const buffer = Buffer.concat(chunks);
			hash.update(buffer);
			this.record.payload_blob = createBlob(buffer, { type: 'application/gzip' });
			this.record.payload_hash = hash.digest('hex');
			this.record.payload_size = buffer.length;
			await this.put();
			return;
		}

		// Tee the source through a hash/size tap into a file-backed blob. The blob's
		// saveBlob (driven by the put() below, via encodeBlobsWithFilePath) reads from the
		// tap's output side; we pump the source into its input side. Memory stays O(chunk).
		let byteCount = 0;
		const tap = new Transform({
			transform(chunk, _encoding, callback) {
				// Normalize to a Buffer: a string chunk would otherwise hash as utf8 and count
				// characters, not bytes — corrupting both payload_hash and payload_size.
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as any);
				hash.update(buf);
				byteCount += buf.length;
				callback(null, buf);
			},
		});
		// `tapDone` resolves once every source byte has passed through the tap (so the hash
		// and byteCount are final) and rejects if the source or the downstream blob write
		// errors — a destroyed tap fails the pipeline.
		const tapDone = new Promise<void>((resolve, reject) => {
			pipeline(source, tap, (error) => (error ? reject(error) : resolve()));
		});
		const blob = createBlob(tap, { type: 'application/gzip' });
		this.record.payload_blob = blob;
		// This row's commit is gated on the blob's durable file write (resources/blob.ts,
		// startPreCommitBlobsForRecord's local-write branch) so a peer never sees a row that
		// references a not-yet-durable blob — the write transaction is legitimately held open for
		// as long as the payload takes to land on disk. The deploy system is explicitly designed
		// to carry arbitrarily large, uncapped components (see the module comment above), so that
		// duration scales with payload size, not with anything bounded. Run this one put() under
		// an extended open-time budget instead of the generic storage.maxTransactionOpenTime meant
		// for ordinary short requests (a large-but-otherwise-healthy ingest tripped that generic
		// guard on a loaded self-hosted runner — see the Large Deploy Payload Test regression).
		//
		// Persisting the row encodes the blob, which synchronously starts the file write that
		// drains the tap, so `isSaving(blob)` is set as soon as put() is *called*. Await the put,
		// the source draining (tapDone), and the file flush (saving) together: handing all three
		// to Promise.all subscribes a rejection handler to each up front, so a client that aborts
		// a large upload mid-stream (which rejects both tapDone and the blob write) fails the
		// deploy loudly here instead of leaking an unhandledRejection. This also makes hash/size
		// correctness independent of the put()/store write timing and of isSaving() being defined.
		const putDone = this.put(ingestTransactionTimeoutMs(this.ingestTimeoutMs));
		const saving = isSaving(blob) ?? Promise.resolve();
		try {
			await Promise.all([putDone, tapDone, saving]);
		} catch (error) {
			// Aborted/failed upload (e.g. the client disconnects mid-stream). The first put()
			// already persisted the row's reference to a now-partial blob; since cleanupOrphans
			// only reclaims UNreferenced blobs, leaving it would leak the file permanently. Drop
			// the reference and delete the partial file. Cleanup is best-effort — never let it
			// mask the original failure.
			this.record.payload_blob = null;
			this.record.payload_hash = null;
			this.record.payload_size = null;
			try {
				// Let the first put and the blob write fully settle before re-putting: this
				// ensures the null-reference write lands after the original reference write
				// (so it wins) and the blob's file lock is released before we unlink it.
				await Promise.allSettled([putDone, saving]);
				await this.put(ingestTransactionTimeoutMs(this.ingestTimeoutMs));
				deleteBlob(blob);
			} catch (cleanupError) {
				logger.warn?.('Failed to clean up partial deploy payload blob', cleanupError);
			}
			throw error;
		}
		// Bytes are fully hashed (tapDone) and the file is flushed with its size header
		// back-patched (saving), so the digest and blob.size below are final.
		this.record.payload_hash = hash.digest('hex');
		this.record.payload_size = blob.size ?? byteCount;
		// Persist the now-known hash + size. The blob is already saved, so this re-put does
		// not re-stream — saveBlob short-circuits on the existing fileId.
		await this.put(ingestTransactionTimeoutMs(this.ingestTimeoutMs));
	}

	/**
	 * Drop the stored payload tarball, retaining the metadata (size, hash, event_log). Used to
	 * reclaim storage for large deploys once every peer has installed from the blob and it is no
	 * longer needed. Only mutates the in-memory record — the caller drops the payload before the
	 * terminal finish() write so the null reference lands in that single put rather than a
	 * separate one. Committing the row with no blob reference unlinks the file locally (via the
	 * RecordEncoder retained-blob check) and replicates the null so peers drop their copies too.
	 *
	 * Returns the freed payload size (bytes) when a blob was present and dropped, otherwise 0.
	 */
	dropPayload(): number {
		if (this.finished || this.record.payload_blob == null) return 0;
		const freed = typeof this.record.payload_size === 'number' ? this.record.payload_size : 0;
		this.record.payload_blob = null;
		return freed;
	}

	async transitionPhase(phase: string, status?: DeploymentStatus): Promise<void> {
		this.record.phase = phase;
		if (status) this.record.status = status;
		await this.put();
	}

	/** Written without waiting for the next progress event, which a silent install can hold off until it ends. */
	recordRouting(routing: Record<string, unknown> | null): void {
		if (this.finished) return;
		this.record.routing = routing;
		this.scheduleFlush();
	}

	/**
	 * Upsert a single peer outcome by node name. Called per-peer as each replication
	 * target settles, so the row reflects in-flight progress rather than only the
	 * final aggregate. Routes through `scheduleFlush()` so the write coalesces with
	 * the emitter-driven puts and the latest in-memory state always wins.
	 *
	 * Tolerates unknown shapes — anything we can't interpret becomes a plain
	 * stringified entry so the audit trail at least records that a peer was contacted.
	 */
	recordPeer(result: unknown): void {
		if (this.finished) return;
		const normalized = normalizePeerResult(result);
		// Defensive: rows freshly created via create() always have peer_results=[], but if
		// a replicated row was loaded back where the attribute is absent or null we want
		// to initialize lazily rather than throw on `.findIndex`.
		if (!Array.isArray(this.record.peer_results)) this.record.peer_results = [];
		const list = this.record.peer_results as Array<Record<string, unknown>>;
		// Upsert by node name when present; otherwise append (we can't dedupe without an id).
		const nodeName = normalized.node;
		const idx = nodeName ? list.findIndex((entry) => entry.node === nodeName) : -1;
		if (idx >= 0) {
			list[idx] = normalized;
		} else {
			list.push(normalized);
		}
		this.scheduleFlush();
	}

	/**
	 * Bulk-record a final aggregate of peer outcomes. Equivalent to calling recordPeer()
	 * for each entry. Useful for replication layers that surface results all-at-once
	 * via Promise.allSettled rather than via a per-peer callback.
	 */
	recordPeers(results: unknown): void {
		if (this.finished) return;
		if (!Array.isArray(results)) return;
		for (const result of results) this.recordPeer(result);
	}

	/**
	 * Return the recorded peer outcomes that failed to replicate (status 'failed', as
	 * assigned by normalizePeerResult). replicateOperation does not throw on a per-peer
	 * failure — failures surface only as 'failed' entries in peer_results — so deployComponent
	 * uses this to decide whether to fail the overall deploy with a non-2xx status.
	 */
	getFailedPeers(): Array<Record<string, unknown>> {
		const list = this.record.peer_results;
		return Array.isArray(list) ? list.filter((peer) => peer?.status === 'failed') : [];
	}

	/**
	 * Stop persisting intermediate row updates; accumulate them in memory so finish() writes
	 * the terminal state in a single put. Called before the replicate phase, where the row
	 * otherwise receives a tight burst of puts (replicate phase + per-peer + finish) within
	 * a few ms. That burst can commit out of order on a loaded peer, where an older full
	 * update reverts the terminal `success` write — the row stays stuck at `replicating` and
	 * never converges (harperdb/harper#1170). Collapsing to one terminal write isolates it
	 * from any concurrent same-key write so the receiver converges.
	 *
	 * Tradeoff: the origin's get_deployment *polling* view skips the transient `replicating`
	 * status and incremental peer_results during the final phase; live SSE tailing is
	 * unaffected (the emitter still emits in real time). Once #1170 lands this seal can be
	 * removed to restore incremental peer_results persistence.
	 */
	seal(): void {
		this.sealed = true;
	}

	async finish(
		status: 'success' | 'failed' | 'rolled_back' | 'staged' | 'rolling_out',
		error?: unknown
	): Promise<void> {
		if (this.finished) return;
		this.finished = true;
		this.unsubscribe?.();
		this.unsubscribe = null;
		const active = activeDeployments.get(this.deploymentId);
		try {
			await this.writeTerminal(status, error);
		} finally {
			// Removed only now, so a tail that arrives during the terminal write waits for it instead of reading the
			// row before it lands.
			activeDeployments.delete(this.deploymentId);
			active?.finished.resolve();
		}
	}

	private async writeTerminal(status: DeploymentStatus, error?: unknown): Promise<void> {
		// Drain the ENTIRE coalesced-flush chain before mutating + persisting the terminal
		// state. Just awaiting `this.pendingPut` once isn't enough: its `.finally` may
		// re-schedule another put (when `dirty` was set during the in-flight put), and
		// that re-scheduled put captures a pre-mutation snapshot of the record. Without
		// this loop, the re-scheduled put can complete AFTER our terminal put and
		// overwrite status=success with stale state.
		while (this.pendingPut) {
			try {
				await this.pendingPut;
			} catch {
				/* the next put surfaces the error */
			}
		}
		this.record.status = status;
		this.record.completed_at = Date.now();
		if (error) {
			const e = error as { message?: string; code?: string | number; stack?: string };
			this.record.error = {
				message: e?.message ?? String(error),
				code: e?.code,
				phase: this.record.phase,
			};
		}
		if (status !== 'rolling_out') return this.put();
		const table = (databases as any).system?.[terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME];
		await withRolloutRowLock(table, this.deploymentId, async () => {
			await this.keepRolloutProgress(table);
			await this.put();
		});
	}

	/**
	 * A rolling deploy's activation job writes this row too, and normally waits for this write first; should it have
	 * written already, what it recorded is kept rather than replaced by this in-memory copy. Runs under the row's lock,
	 * which the job's writes take too, so none lands between this read and the write that follows.
	 */
	private async keepRolloutProgress(table: any): Promise<void> {
		const stored: any =
			table && (await withIsolatedTransaction(() => table.get(this.deploymentId)).catch(() => undefined));
		if (!stored) return;
		if (stored.status === 'success' || stored.status === 'partial') {
			this.record.status = stored.status;
			this.record.completed_at = stored.completed_at;
			this.record.error = stored.error ?? null;
		}
		const activations = new Map<string, unknown>();
		for (const peer of stored.peer_results ?? [])
			if (peer?.node != null && peer.activation) activations.set(peer.node, peer.activation);
		if (activations.size === 0) return;
		const peers = Array.isArray(this.record.peer_results) ? this.record.peer_results : [];
		for (const peer of peers) if (activations.has(peer?.node)) peer.activation = activations.get(peer.node);
		for (const [node, activation] of activations) {
			if (!peers.some((peer) => peer?.node === node)) peers.push({ node, status: null, error: null, activation });
		}
		this.record.peer_results = peers;
		const recorded = new Set(this.record.event_log.map((entry) => JSON.stringify(entry)));
		for (const entry of stored.event_log ?? []) {
			if (entry?.event === 'peer_activation' && !recorded.has(JSON.stringify(entry))) this.record.event_log.push(entry);
		}
	}

	get row(): Record<string, any> {
		return this.record;
	}

	private async put(timeoutMs?: number): Promise<void> {
		const table = (databases as any).system?.[terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME];
		if (!table) {
			// Table missing means the upgrade directive hasn't run yet (or the table got dropped).
			// We tolerate this — tracking is observability; the deploy itself must still succeed.
			return;
		}
		await withIsolatedTransaction(() => table.put(this.record), timeoutMs);
	}
}

// How long a rolling deploy's activation job waits for the origin's own write of `rolling_out` before it records a
// peer's outcome over whatever the row holds. The origin writes it moments after starting the job; a write of its
// in-memory row that landed after the job's would erase what the job recorded, so this only bounds an origin that
// failed in between.
const ROLLOUT_RECORD_WAIT_MS = 10 * 60_000;
// The least time between two writes to the row while the job runs. A peer that fails at once (connection refused)
// would otherwise put two writes moments apart, the burst that can commit out of order on a loaded peer (#1170).
// The job's final write retries this often, `retryDelayMs` apart and growing, before the job fails with every outcome.
export const rolloutTiming = { writeSpacingMs: 1000, finalWriteAttempts: 3, retryDelayMs: 1000 };
const lastRolloutWrite = new Map<string, number>();
// Rows whose wait for the origin's write is over, whether a write of the job's then landed or not.
const handedOff = new Set<string>();

export interface PeerActivation {
	node: string;
	certification?: unknown;
	message?: string;
	error?: string;
}

/**
 * Record one peer's outcome of a rolling deploy's activation job on the deployment's row, beside the staging outcome
 * its `peer_results` entry already holds. Runs in the job, on the node that wrote the row, one peer at a time, so
 * each write lands seconds apart and replicates like the origin's own. Never throws; resolves false when the write
 * did not land, for the job to carry the outcome into its final write.
 */
export function recordPeerActivation(deploymentId: string, outcome: PeerActivation): Promise<boolean> {
	return updateRolloutRow(deploymentId, (row) => applyPeerActivation(row, outcome));
}

/**
 * End a rolling deploy's record once its activation job has visited every peer: `success` when every node took the
 * release, otherwise `partial`, naming the nodes that did not. `unrecorded` are outcomes no earlier write carried; the
 * job hands the last peer's here rather than writing it moments before this, since a tight burst of writes to one row
 * can commit out of order on a loaded peer (#1170). Leaves a row the origin ended some other way (it failed after
 * starting the job) with the status it has. Retries, then throws, so a job whose record cannot be ended fails with
 * the outcomes it holds rather than completing over a row still `rolling_out`.
 */
export async function finishRollout(
	deploymentId: string,
	outcomes: PeerActivation[],
	unrecorded: PeerActivation[] = []
): Promise<void> {
	await updateRolloutRow(
		deploymentId,
		(row) => {
			for (const outcome of unrecorded) applyPeerActivation(row, outcome);
			// A row still short of the origin's write gets the outcome anyway: the origin's write keeps it
			// (`keepRolloutProgress`). Only a row the origin ended some other way keeps its status.
			if (ENDED_ROW_STATUSES.has(row.status)) return;
			const failed = outcomes.filter((outcome) => outcome.error);
			row.completed_at = Date.now();
			if (failed.length === 0) {
				row.status = 'success';
				return;
			}
			row.status = 'partial';
			row.error = {
				message:
					`Not activated on ${failed.length} of ${outcomes.length} peer node(s): ` +
					failed.map((outcome) => `${outcome.node} (${outcome.error})`).join('; '),
				nodes: failed.map((outcome) => outcome.node),
				phase: 'restart',
			};
		},
		true
	);
}

function applyPeerActivation(row: Record<string, any>, outcome: PeerActivation): void {
	const activation = {
		activated: !outcome.error,
		certification: outcome.certification ?? null,
		message: outcome.message ?? null,
		error: outcome.error ?? null,
		completed_at: Date.now(),
	};
	const peers = Array.isArray(row.peer_results) ? [...row.peer_results] : [];
	const index = peers.findIndex((peer) => peer?.node === outcome.node);
	if (index >= 0) peers[index] = { ...peers[index], activation };
	else peers.push({ node: outcome.node, status: null, error: null, activation });
	row.peer_results = peers;
	row.event_log = [...(row.event_log ?? []), { t: Date.now(), event: 'peer_activation', data: outcome }];
}

async function updateRolloutRow(
	deploymentId: string,
	update: (row: Record<string, any>) => void,
	required = false
): Promise<boolean> {
	const table = (databases as any).system?.[terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME];
	if (!table) return false;
	const attempts = required ? rolloutTiming.finalWriteAttempts : 1;
	for (let attempt = 1; ; attempt++) {
		try {
			return await writeRolloutRow(table, deploymentId, update);
		} catch (error) {
			if (attempt < attempts) {
				await new Promise((resolve) => setTimeout(resolve, rolloutTiming.retryDelayMs * attempt));
				continue;
			}
			logger.warn?.(`Failed to record the rollout of deployment ${deploymentId}`, error);
			if (required) throw error;
			return false;
		}
	}
}

async function writeRolloutRow(
	table: any,
	deploymentId: string,
	update: (row: Record<string, any>) => void
): Promise<boolean> {
	// Once per row: after a wait that saw the origin's write, or gave up on it, the job's own writes are what change
	// the row, so waiting again would only hold each later activation back by the whole bound.
	const deadline = handedOff.has(deploymentId) ? 0 : Date.now() + ROLLOUT_RECORD_WAIT_MS;
	let current = await table.get(deploymentId);
	while (current && !ROLLOUT_RECORD_STATUSES.has(current.status) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		current = await table.get(deploymentId);
	}
	if (!current) return false;
	handedOff.add(deploymentId);
	// The origin's own `rolling_out` write is one of them: its finish stamps `completed_at`, on this node's clock.
	const lastWrite = Math.max(lastRolloutWrite.get(deploymentId) ?? 0, current.completed_at ?? 0);
	const sinceLastWrite = Date.now() - lastWrite;
	if (sinceLastWrite < rolloutTiming.writeSpacingMs) {
		await new Promise((resolve) => setTimeout(resolve, rolloutTiming.writeSpacingMs - sinceLastWrite));
	}
	await withRolloutRowLock(table, deploymentId, async () => {
		const row = { ...((await withIsolatedTransaction(() => table.get(deploymentId))) ?? current) };
		update(row);
		await withIsolatedTransaction(() => table.put(row));
	});
	lastRolloutWrite.set(deploymentId, Date.now());
	return true;
}

/**
 * Runs a read-modify-write of a rollout row under the row's node-scoped record lock. The origin's terminal write and
 * the activation job's writes both run on the node that received the deploy, so the lock keeps either from landing
 * between the other's read and write. LMDB has no record locks (501); there, as when the lock cannot be had, the write
 * goes ahead unlocked.
 */
async function withRolloutRowLock<T>(table: any, deploymentId: string, write: () => Promise<T>): Promise<T> {
	let locked: any;
	try {
		locked = await table?.lock?.(deploymentId, { hold: true, scope: 'node' }, {});
	} catch (error) {
		if ((error as { statusCode?: number })?.statusCode !== 501)
			logger.warn?.(`Writing the rollout of deployment ${deploymentId} without its row lock`, error);
	}
	try {
		return await write();
	} finally {
		await locked?.unlock?.().catch((error: unknown) => logger.warn?.('Failed to release a rollout row lock', error));
	}
}

// The origin's terminal write for a rolling deploy, or one that ended it before the job got here.
const ROLLOUT_RECORD_STATUSES = new Set(['rolling_out', 'success', 'partial', 'failed', 'rolled_back', 'staged']);
const ENDED_ROW_STATUSES = new Set(['success', 'partial', 'failed', 'rolled_back', 'staged']);

function unconfirmedPeers(row: Record<string, any>): string[] {
	return (row.peer_results ?? [])
		.filter((peer: any) => peer?.activation?.activated !== true)
		.map((peer: any) => peer?.node ?? 'unknown');
}

function partialRollout(row: Record<string, any>, reason: string): void {
	const unconfirmed = unconfirmedPeers(row);
	row.completed_at = Date.now();
	row.status = 'partial';
	row.error = {
		message: reason + (unconfirmed.length ? `; not confirmed on: ${unconfirmed.join(', ')}` : ''),
		nodes: unconfirmed,
		phase: 'restart',
	};
}

/**
 * End a rolling deploy's record `partial` when its activation job failed before it could, naming each peer with no
 * confirmed activation, so whatever follows the record is not left waiting out its bound on a job that has ended.
 */
export async function abandonRollout(deploymentId: string, reason: string): Promise<void> {
	await updateRolloutRow(
		deploymentId,
		(row) => {
			if (!ENDED_ROW_STATUSES.has(row.status)) partialRollout(row, `The activation job failed: ${reason}`);
		},
		true
	);
}

/**
 * End the `rolling_out` records this node wrote whose activation job is no longer running: a restart mid-rollout
 * settles the job as ERROR (jobOwnership.ts), and nothing would end its record. `success` only when the job finished
 * and every peer took the release; otherwise `partial`, naming each peer with no confirmed activation. Run at boot,
 * after interrupted jobs are settled. Returns how many it ended; never throws.
 */
export async function settleInterruptedRollouts(): Promise<number> {
	const table = (databases as any).system?.[terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME];
	const jobs = (databases as any).system?.[terms.SYSTEM_TABLE_NAMES.JOB_TABLE_NAME];
	if (!table || !jobs) return 0;
	let settled = 0;
	try {
		const origin = hostname();
		const rows = [];
		for await (const row of table.search([{ attribute: 'status', value: 'rolling_out' }])) {
			if (row?.origin_node === origin) rows.push(row);
		}
		for (const row of rows) {
			const job = row.restart_job_id ? await jobs.get(row.restart_job_id) : undefined;
			if (job?.status === terms.JOB_STATUS_ENUM.CREATED || job?.status === terms.JOB_STATUS_ENUM.IN_PROGRESS) continue;
			const updated: Record<string, any> = { ...row, completed_at: Date.now() };
			// The job's own record keeps every outcome it reached, including those whose writes to this row were lost.
			const outcomes = jobActivations(job);
			for (const outcome of outcomes) {
				const recorded = updated.peer_results?.some((peer: any) => peer?.node === outcome.node && peer.activation);
				if (!recorded) applyPeerActivation(updated, outcome);
			}
			const visitedEveryPeer =
				job?.status === terms.JOB_STATUS_ENUM.COMPLETE ||
				(outcomes.length > 0 && outcomes.every((outcome) => !outcome.error));
			if (visitedEveryPeer && unconfirmedPeers(updated).length === 0) {
				updated.status = 'success';
			} else {
				partialRollout(
					updated,
					`The activation job ${row.restart_job_id ?? '(none recorded)'} ended without finishing this record`
				);
			}
			await withIsolatedTransaction(() => table.put(updated));
			settled++;
		}
	} catch (error) {
		logger.warn?.('Failed to settle interrupted rolling deploys', error);
		rolloutSettlement = undefined;
	}
	if (settled > 0) logger.warn?.(`Ended ${settled} rolling deploy record(s) whose activation job was interrupted`);
	return settled;
}

/** The peer outcomes an activation job recorded on its own row: its result when it completed, its message when it failed. */
function jobActivations(job: any): PeerActivation[] {
	const activated = job?.result?.activated ?? job?.message?.activated;
	return Array.isArray(activated) ? activated.filter((outcome) => typeof outcome?.node === 'string') : [];
}

let rolloutSettlement: Promise<number> | undefined;

/** Once per process, since this re-runs on every root component reload; an incomplete pass tries again on the next. */
export function settleInterruptedRolloutsOnce(): Promise<number> {
	rolloutSettlement ??= settleInterruptedRollouts();
	return rolloutSettlement;
}

// Default peer-wait budget for the hdb_deployment row to replicate. A deploy is a rare,
// heavyweight, user-initiated operation, and the `system`-table replication channel can be
// backlogged behind unrelated writes when several deploys land in succession, so the row can
// take well over the original 30s to arrive on a peer (harper-pro#402). 120s matches the
// blob-stream receive default and gives a loaded cluster room to converge. Override per-deploy
// via the `deployment_timeout` operation parameter.
export const DEFAULT_AWAIT_ROW_TIMEOUT_MS = 120_000;

// Default open-time budget for the origin's payload-ingest write transaction (ingestPayload,
// below). Distinct from DEFAULT_AWAIT_ROW_TIMEOUT_MS (that one bounds a *replication* wait;
// this one bounds *local disk I/O* for a component the deploy system explicitly supports at
// arbitrarily large, uncapped sizes — see the module comment above and the large-payload
// regression test). 10 minutes comfortably covers a multi-GB ingest even on a slow or loaded
// disk while still being a bounded safety net, not a disabled one. Overridable via the same
// `deployment_timeout` operation parameter as the peer-side waits, so operators sizing for
// even larger components (or a known-slow disk) have one knob, not two.
export const DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS = 600_000;

export function coerceTimeoutMs(value: unknown, fallback: number): number {
	const requested = Number(value);
	return Number.isFinite(requested) && requested >= 0 ? requested : fallback;
}

// Floored at the default, never lowered by it: `deployment_timeout` also governs the
// peer-side row/blob wait (awaitDeploymentRow), where 0 means "poll once, don't wait" — a
// legitimate fast-fail setting for peers that must never also starve the origin's own disk
// write down to 0ms.
export function ingestTransactionTimeoutMs(deploymentTimeout: unknown): number {
	return Math.max(
		coerceTimeoutMs(deploymentTimeout, DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS),
		DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS
	);
}

/**
 * Peer-side helper — wait for the hdb_deployment row to arrive via table replication,
 * then return it. The row is committed on origin before `replicateOperation` is
 * called, so peers normally find it immediately; this polling loop covers the case
 * where the operation arrives faster than the table-replication channel, including
 * when that channel is backlogged behind other writes.
 *
 * The payload_blob's chunks may still be in flight after the row arrives — that's
 * fine, the Blob's `stream()` / `bytes()` API blocks on incomplete writes
 * (resources/blob.ts).
 *
 * On timeout the thrown error distinguishes the two failure modes: the row never
 * replicated at all (the replication channel to this peer is stalled or broken) versus
 * the row arrived but its payload_blob has not been populated yet (the origin's
 * ingestPayload write is still propagating) — they point at different root causes.
 */
export async function awaitDeploymentRow(
	deploymentId: string,
	options: { timeoutMs?: number; pollIntervalMs?: number; initialPollIntervalMs?: number } = {}
): Promise<Record<string, any>> {
	// Coerce defensively: the deploy operation's `deployment_timeout` reaches us via the
	// operation body, and the Joi validator's coerced number is discarded by validateBySchema
	// (it returns only the error, never writes the parsed value back), so a JSON/multipart
	// client sending `"120000"` would otherwise arrive here as a string. `Date.now() + "<n>"`
	// concatenates into a far-future "deadline" that silently defeats the timeout. Anything
	// non-finite or negative falls back to the default rather than producing a NaN deadline
	// (which would never satisfy `>= deadline` and loop forever).
	const timeoutMs = coerceTimeoutMs(options.timeoutMs, DEFAULT_AWAIT_ROW_TIMEOUT_MS);
	const maxIntervalMs = options.pollIntervalMs ?? 100;
	// Start fast (5ms) so the common case — replication has already caught up — sees no
	// human-noticeable latency, then back off exponentially up to maxIntervalMs for the
	// rare case where the row is genuinely still replicating.
	let intervalMs = options.initialPollIntervalMs ?? 5;
	const table = (databases as any).system?.[terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME];
	if (!table) {
		throw new Error(
			`Deployment tracking is not initialized on this node (system.${terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME} missing).`
		);
	}
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	let sawRow = false;
	// Poll at least once even when timeoutMs is 0 (the caller asked for a single check, not
	// "skip the lookup entirely"), and re-test the deadline AFTER the lookup so we never burn
	// an extra idle interval once it has already passed.
	while (true) {
		try {
			const row = await table.get(deploymentId);
			if (row) {
				if (row.payload_blob != null) return row;
				// Row replicated but its payload_blob write hasn't landed yet — replication is
				// alive, just mid-flight. Remember this so the timeout message points at the
				// payload write rather than a dead channel.
				sawRow = true;
			}
		} catch (err) {
			lastError = err;
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		// Cap the sleep to the remaining budget so we don't overshoot the deadline.
		await new Promise<void>((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
		intervalMs = Math.min(intervalMs * 2, maxIntervalMs);
	}
	const cause = sawRow
		? `row '${deploymentId}' replicated but its payload_blob has not arrived`
		: `hdb_deployment row '${deploymentId}' did not replicate`;
	throw new Error(
		`Timed out after ${timeoutMs}ms waiting for the deployment payload: ${cause}` +
			(lastError ? ` (last error: ${(lastError as Error).message ?? lastError})` : '')
	);
}

/**
 * Peer-side helper — read a replicated deploy's payload_blob, retrying on the blob layer's
 * retryable 503 (`BlobReadError` with `statusCode === BLOB_UNAVAILABLE_STATUS`,
 * resources/blob.ts). That 503 fires when the row's blob header has replicated but content
 * bytes stop arriving for `blobReadTimeout` (20s default) — a transient, self-healing stall
 * (a parked/declined blob send on the origin, or event-loop starvation), not a real failure.
 * Each fresh `stream()` call gets its own no-progress window, so re-opening after a short
 * backoff converts the stall into a successful deploy instead of failing the peer's one-shot
 * 20s window (harper-pro incident, 2026-07-16).
 *
 * Chunks are forwarded to the caller as they arrive via an async generator wrapped in
 * `Readable.from()` — a retry never buffers the whole payload in memory (deploy payloads can
 * be arbitrarily large, see the large-payload streaming regression test), and, unlike a manual
 * `ReadableStream` `start()` loop that eagerly drains the source, `Readable.from()`'s pull
 * protocol only resumes the generator when the consumer wants more, so backpressure from a
 * slow extraction consumer propagates back to the underlying `Blob.stream()` the same as it
 * did before this wrapper existed.
 *
 * This also bounds *when* a retry is safe: once any byte has reached the consumer, re-opening
 * from byte 0 would duplicate it, so we only retry while the current attempt has forwarded no
 * bytes yet — the reported failure mode (no content bytes arrive at all within the no-progress
 * window). Zero-length chunks are dropped rather than counted: `Blob.stream()`'s first pull over
 * a file holding only its header (content still replicating in) enqueues one (harper-pro#1185).
 * A stall after partial content has already been forwarded fails immediately, exactly as an
 * unwrapped read would.
 *
 * Non-retryable classes — 500 corrupt/incomplete, 404 gone/ENOENT, or anything without a
 * `statusCode` — also fail immediately.
 *
 * Cancellation is checked explicitly rather than relying on the generator's own suspension
 * points: while stuck retrying (no chunk has ever been yielded), the generator never reaches a
 * `yield`, so `Readable.from()`'s normal `return()`-on-destroy cancellation — which only takes
 * effect when the generator next suspends at a `yield` — would never get a chance to run,
 * letting retries continue for the full `timeoutMs` budget after the consumer has already given
 * up (verified empirically). We route the returned `Readable` into the generator via a shared
 * cell so it can check `readable.destroyed` at each loop iteration and after each backoff sleep,
 * stopping within one backoff interval (capped at `maxBackoffMs`) of destroy() instead.
 *
 * @param streamFactory Opens a fresh read of the blob, e.g. `() => row.payload_blob.stream()`.
 *   A factory (not a single stream) so each retry is a genuinely new read with its own
 *   no-progress window.
 */
export function readPayloadBlobWithRetry(
	streamFactory: () => ReadableStream,
	options: { timeoutMs?: number; initialBackoffMs?: number; maxBackoffMs?: number } = {}
): Readable {
	const cell: { readable?: Readable } = {};
	const readable = Readable.from(readPayloadBlobChunks(streamFactory, options, cell));
	cell.readable = readable;
	return readable;
}

async function* readPayloadBlobChunks(
	streamFactory: () => ReadableStream,
	options: { timeoutMs?: number; initialBackoffMs?: number; maxBackoffMs?: number },
	cell: { readable?: Readable }
): AsyncGenerator<Buffer> {
	const timeoutMs = coerceTimeoutMs(options.timeoutMs, DEFAULT_AWAIT_ROW_TIMEOUT_MS);
	const initialBackoffMs = options.initialBackoffMs ?? 2000;
	const maxBackoffMs = options.maxBackoffMs ?? 5000;
	const deadline = Date.now() + timeoutMs;
	let backoffMs = initialBackoffMs;
	let forwardedAnyBytes = false;
	while (true) {
		if (cell.readable?.destroyed) return;
		try {
			for await (const chunk of streamFactory() as unknown as AsyncIterable<Buffer>) {
				if (chunk.length === 0) {
					// Readable.from() delivers destroy() only at a `yield`, which a skipped chunk never reaches.
					if (cell.readable?.destroyed) return;
					continue;
				}
				yield chunk;
				forwardedAnyBytes = true;
			}
			return;
		} catch (error) {
			if (cell.readable?.destroyed) return;
			if (forwardedAnyBytes || (error as { statusCode?: number })?.statusCode !== BLOB_UNAVAILABLE_STATUS) {
				throw error;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw error;
			const delayMs = Math.min(backoffMs, remaining);
			logger.warn?.(
				`Deploy payload read is unavailable before any content arrived; retrying in ${delayMs}ms ` +
					`(${remaining}ms of deployment_timeout left): ${(error as Error).message}`
			);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, delayMs);
				timer.unref?.();
			});
			if (cell.readable?.destroyed) return;
			backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
		}
	}
}

function normalizePeerResult(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== 'object') {
		// Replication layer returned a primitive — preserve as a stringified marker so the
		// audit row at least records that something came back from a peer.
		return { node: null, status: 'unknown', raw: String(raw) };
	}
	const r = raw as Record<string, unknown>;
	// Failure detail arrives in one of two shapes: `error` (a structured object/string from a
	// remote operation response) or `reason` (a stringified message from the replicator's
	// per-peer `.catch` shape: { status: 'failed', reason, node }). Prefer `error`; fall back to
	// `reason` only when the peer reported failed — otherwise the audit row records a peer
	// "failed" with no explanation and deployComponent's failure message reads "unknown error".
	const err = r.error ?? (r.status === 'failed' ? r.reason : undefined);
	const hasError =
		err != null && (typeof err === 'string' ? err.length > 0 : typeof err === 'object' || typeof err === 'number');
	return {
		node: r.node ?? r.name ?? r.hostname ?? null,
		status: hasError || r.status === 'failed' ? 'failed' : (r.status ?? 'success'),
		error: hasError
			? {
					message: typeof err === 'object' ? ((err as any).message ?? String(err)) : String(err),
					code: typeof err === 'object' ? (err as any).code : undefined,
				}
			: null,
		started_at: r.started_at ?? null,
		completed_at: r.completed_at ?? null,
		...peerAnswerStatusField(r),
		...installComparisonFields(r),
	};
}

/**
 * The replicator's failed entry carries `statusCode` only when the peer answered with an error status, so its presence
 * tells a peer that refused from one that was not reached. Kept where the replicator puts it, at the entry's top level,
 * and read only from that shape: a status anywhere else, such as on a structured `error`, is not the peer's answer.
 */
function peerAnswerStatusField(r: Record<string, unknown>): Record<string, unknown> {
	const statusCode = r.statusCode;
	if (r.status !== 'failed' || !Number.isInteger(statusCode)) return {};
	return (statusCode as number) >= 400 && (statusCode as number) <= 599 ? { statusCode } : {};
}

/** Present only once the origin compared this peer's install fingerprint with its own. */
function installComparisonFields(r: Record<string, unknown>): Record<string, unknown> {
	if (!('install_matches' in r)) return {};
	const install = r.install ?? (r.value as any)?.install ?? (r.body as any)?.install;
	return {
		install: isInstallFingerprint(install) ? install : null,
		install_matches: typeof r.install_matches === 'boolean' ? r.install_matches : null,
		install_differs: Array.isArray(r.install_differs)
			? r.install_differs.filter((name) => typeof name === 'string')
			: [],
	};
}

function startStatusFor(phase: string | undefined): DeploymentStatus | null {
	switch (phase) {
		case 'extract':
			return 'extracting';
		case 'install':
			return 'installing';
		case 'load':
			return 'loading';
		case 'replicate':
			return 'replicating';
		case 'restart':
			return 'restarting';
		default:
			return null;
	}
}
