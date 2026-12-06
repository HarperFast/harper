import { FSWatcher } from 'chokidar';
import { getConfigFilePath } from './configUtils.ts';
import { readConfigFileSync } from './readConfigFileSync.ts';
import { EventEmitter, once } from 'node:events';
import { statSync, type Stats } from 'node:fs';
import { basename, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseConfigFile } from './parseConfigFile.ts';
import {
	POLLING_FALLBACK_OPTIONS,
	claimLostNativeWatchError,
	guardedWatch,
	isWatcherExhaustionError,
	warnWatcherFallback,
} from '../utility/watcherFallback.ts';
import { resolveWatchTarget } from '../utility/watchPath.ts';
import { errorForLog, loggerWithTag } from '../utility/logging/harper_logger.ts';
import { ConfigReadRetry } from './configReadRetry.ts';
import { ArmGate } from './watcherArming.ts';

// config/DESIGN.md: `RootConfigWatcher` schedules a trailing verify-read
const TRAILING_VERIFY_READ_DELAY_MS = 100;

function isMissingFile(error: unknown): boolean {
	return !!error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

// `harper_logger` imports this module at its own bottom to break their cycle, so a tagged logger
// built at module scope would run `loggerWithTag()` before `mainLogger` is initialized.
let taggedLogger: ReturnType<typeof loggerWithTag> | undefined;
function logger() {
	return (taggedLogger ??= loggerWithTag('config-watcher'));
}

let sharedWatcher: RootConfigWatcher | undefined;

/**
 * The isolate-wide watcher for the root config file. Consumers (logging, models) subscribe to this
 * one instance instead of each opening their own native watcher — per-worker duplicates double the
 * inotify/FD footprint and the synchronous read+parse work on every config write.
 */
export function getSharedRootConfigWatcher(): RootConfigWatcher {
	return (sharedWatcher ??= new RootConfigWatcher());
}

/** The isolate-wide watcher if something already started it, without starting one. */
export function existingSharedRootConfigWatcher(): RootConfigWatcher | undefined {
	return sharedWatcher;
}

export class RootConfigWatcher extends EventEmitter {
	#configFilePath: string;
	#watchPath: string;
	#watcher!: FSWatcher;
	#config: any;
	#lastData?: string;
	#lastParsedConfig: any;
	#usingPolling: boolean;
	#closed: boolean;
	#openCount: number = 0;
	#generation: number = 0;
	#readCount: number = 0;
	#readRetry: ConfigReadRetry = new ConfigReadRetry();
	#trailingReadTimer?: NodeJS.Timeout;
	// From the stat chokidar took before its last (re)watch; the arming and verify reads compare
	// against it and never set it.
	#watchedIno?: number;
	#reopening?: Promise<void>;
	#armGate: ArmGate = new ArmGate();
	// The gate above is chokidar's scan finishing; this is the barrier's gate. A terminal outcome
	// opens it without claiming the watch is armed, so the arming re-read still runs afterwards.
	#barrierOpen: boolean = false;
	#configLoaded: boolean = false;
	#readyStaged: boolean = false;
	#readyEmitted: boolean = false;
	ready: Promise<any[]>;

	constructor(configFilePath: string = getConfigFilePath()) {
		super();
		this.#configFilePath = configFilePath;
		const watchTarget = resolveWatchTarget(this.#configFilePath);
		this.#watchPath = watchTarget.path;
		// config/DESIGN.md: `RootConfigWatcher` polls under Bun
		this.#usingPolling = watchTarget.mustPoll || Boolean(process.versions.bun);
		this.#closed = false;
		this.ready = once(this, 'ready');
		this.#openWatcher(++this.#generation);
	}

	#openWatcher(generation: number) {
		this.#openCount++;
		this.#watcher = guardedWatch(this.#watchPath, {
			persistent: false,
			...(this.#usingPolling ? POLLING_FALLBACK_OPTIONS : {}),
		})
			.on('add', this.handleChange.bind(this))
			.on('change', this.handleChange.bind(this))
			.on('error', this.handleError.bind(this))
			// Generation-bound: `#armGate.reset()` runs before the failed watcher is closed, so a
			// `ready` still queued on it would arm the gate on the replacement's behalf and the
			// replacement's own `ready` would then be a no-op — leaving its scan window unre-read.
			.on('ready', () => this.#handleArmed(generation));
		// Linux only: inotify reports `rename` on a file watch only when the inode is deleted or moved, while
		// kqueue also reports a write that does not extend the file as `rename`.
		if (!this.#usingPolling && process.platform === 'linux') {
			// Only the file's own watch: chokidar watches the parent directory while the file is missing, and a
			// directory at the path reports its children's names.
			const filePath = normalize(this.#watchPath).replaceAll('\\', '/');
			const fileName = basename(this.#watchPath);
			this.#watcher.on('raw', (event: string, name: string | null, details: { watchedPath?: string }) => {
				if (
					event === 'rename' &&
					details?.watchedPath === filePath &&
					(!name || name === fileName) &&
					generation === this.#generation
				)
					this.#reopenWatcher();
			});
		}
	}

	#handleArmed(generation: number) {
		if (this.#closed || generation !== this.#generation) return;
		this.#armGate.arm(() => this.#markArmed());
	}

	#markArmed() {
		this.#barrierOpen = true;
		// A write that landed while the watch was unarmed was never reported, and a scan that found
		// no file at all reported nothing either, so arming always re-reads rather than publishing
		// what an earlier read staged — or, with no file, staying pending forever.
		this.#read(true);
		// A read that armed the ladder settles `ready` itself, with the newer config.
		if (!this.#readRetry.pending) this.#emitReady();
		this.#verifyWatchedInode(true);
	}

	#verifyWatchedInode(retryInconclusive: boolean) {
		if (this.#closed || this.#usingPolling || this.#watchedIno === undefined || process.platform === 'win32') return;
		let ino: number | undefined;
		try {
			ino = statSync(this.#watchPath, { throwIfNoEntry: false })?.ino;
		} catch {}
		// A probe that could not tell must not certify the watch.
		if (!ino) {
			if (retryInconclusive) this.#scheduleTrailingRead(false);
		} else if (ino !== this.#watchedIno) this.#reopenWatcher();
	}

	// The replaced generation stops speaking for the watch before its teardown settles, and a request
	// that arrives while one is in flight joins it: the replacement reads `#usingPolling` when it opens.
	#reopenWatcher() {
		if (this.#closed || this.#reopening) return;
		const generation = ++this.#generation;
		this.#armGate.reset();
		if (!this.#readyEmitted) this.#barrierOpen = false;
		// the replacement's arming re-read covers it
		this.#clearTrailingRead();
		this.#watchedIno = undefined;
		const previous = this.#watcher;
		// Start close() from a microtask, so a synchronous throw cannot escape the caller (an 'error'
		// listener or a timer) as an uncaught exception.
		this.#reopening = Promise.resolve()
			.then(() => previous.close())
			.catch(() => {
				// Teardown errors on a watcher being replaced are not actionable.
			})
			.then(() => {
				this.#reopening = undefined;
				if (!this.#closed) this.#openWatcher(generation);
			})
			.catch((error) => {
				this.#reopening = undefined;
				logger().warn(`Could not reopen the ${this.#configFilePath} watch`, errorForLog(error));
				// no replacement will arm, so settle `ready` as arming does
				this.#barrierOpen = true;
				this.#read(true);
				if (!this.#readRetry.pending) this.#emitReady();
			});
	}

	#emitReady() {
		if (this.#readyEmitted || !this.#barrierOpen || !this.#readyStaged || this.#closed) return;
		this.#readyEmitted = true;
		try {
			this.emit('ready', this.#config);
		} catch (error) {
			logger().warn('A Harper configuration listener failed', errorForLog(error));
		}
	}

	// `harper_logger.start()` awaits `ready` with no timeout, so every terminal outcome has to
	// settle the barrier. A failed read discards an earlier staged value, but a watcher error keeps
	// it because no later read superseded it. No config is represented by `undefined`, not `{}`:
	// an empty object is a configuration that turns logging off.
	#stageBootFallback(discardStaged = true) {
		if (this.#readyEmitted) return;
		if (discardStaged) {
			this.#config = undefined;
			this.#lastData = undefined;
			this.#lastParsedConfig = undefined;
			this.#configLoaded = false;
		}
		this.#readyStaged = true;
		this.#emitReady();
	}

	// Test-only: simulate the underlying chokidar watcher emitting an error.
	// Exposed so the polling-fallback path can be exercised without triggering a
	// real ENOSPC/EMFILE on the host.
	_simulateWatcherErrorForTests(error: unknown): void {
		this.handleError(error);
	}

	get _usingPollingForTests(): boolean {
		return this.#usingPolling;
	}

	get _openCountForTests(): number {
		return this.#openCount;
	}

	// Distinguishes a ladder rung from a watcher event.
	get _readCountForTests(): number {
		return this.#readCount;
	}

	get _armedForTests(): boolean {
		return this.#armGate.armed;
	}

	handleError(error: unknown) {
		// A queued chokidar error can land after close(), which has dropped every listener.
		if (this.#closed) return;
		// See EntryHandler.#handleWatcherError: a lost native watch handle is benign
		// and must not be surfaced to consumers as a config-watch failure.
		if (claimLostNativeWatchError(error)) return;
		if (isWatcherExhaustionError(error)) {
			// Swallow every exhaustion error — chokidar can emit several before the
			// failed native watcher closes, and we don't want a flurry of ENOSPC to
			// surface to consumers in the middle of recovery.
			if (!this.#usingPolling) {
				warnWatcherFallback(this.#configFilePath);
				this.#usingPolling = true;
				this.#reopenWatcher();
			} else {
				// Already polling — the replacement failed too, or the watch was polling from
				// construction (`mustPoll`) and never had a fallback to take. Either way the branch
				// above reopens only once, so this is the watch's terminal outcome and the barrier
				// has to settle or `harper_logger.start()` awaits it forever.
				this.#barrierOpen = true;
				this.#stageBootFallback(false);
			}
			return;
		}
		// chokidar may never reach its own `ready` after a scan error, and nothing else would
		// settle the barrier: the error is this read's terminal outcome. The scan is not over
		// though, so the arm gate stays closed and a later `ready` still takes the arming re-read.
		this.#barrierOpen = true;
		this.#stageBootFallback(false);
		// Settling the barrier removed the `error` listener `once(this, 'ready')` attached, and an
		// emit with none left throws the error back into chokidar's dispatch — as does a consumer
		// that throws from its own handler.
		if (this.listenerCount('error') === 0) {
			logger().warn(`The Harper configuration watcher at ${this.#configFilePath} failed`, errorForLog(error));
			return;
		}
		try {
			this.emit('error', error);
		} catch (listenerError) {
			logger().warn('A Harper configuration error listener failed', errorForLog(listenerError));
		}
	}

	handleChange(_path?: string, stats?: Stats) {
		if (stats?.ino) this.#watchedIno = stats.ino;
		if (this.#read(true)) this.#scheduleTrailingRead();
	}

	#scheduleTrailingRead(retryInconclusive: boolean = true) {
		this.#clearTrailingRead();
		if (this.#closed || this.#readRetry.pending) return;
		this.#trailingReadTimer = setTimeout(() => {
			this.#trailingReadTimer = undefined;
			this.#read(true);
			this.#verifyWatchedInode(retryInconclusive);
		}, TRAILING_VERIFY_READ_DELAY_MS);
		this.#trailingReadTimer.unref();
	}

	#clearTrailingRead() {
		if (this.#trailingReadTimer) {
			clearTimeout(this.#trailingReadTimer);
			this.#trailingReadTimer = undefined;
		}
	}

	// `harper_logger.start()` awaits `ready` with no timeout and the ladder may be the only thing
	// left to settle it, so until then its timer keeps the thread alive rather than letting it
	// drain and exit mid-boot.
	#schedule(): boolean {
		this.#clearTrailingRead();
		return this.#readRetry.schedule(() => {
			if (this.#read(false)) this.#scheduleTrailingRead();
		}, !this.#readyEmitted);
	}

	#read(waitForLock: boolean): boolean {
		// A queued chokidar callback can still land after close(), which has already discarded the
		// config and dropped every listener.
		if (this.#closed) return false;
		this.#readCount++;
		let data: string;
		try {
			data = readConfigFileSync(this.#configFilePath, waitForLock);
		} catch (error) {
			// A missing file is not a lock — `readConfigFileSync` does not retry it either, and
			// `OptionsWatcher` settles it immediately as the install window. Taking the ladder here
			// would disagree with that and cost `harper_logger.start()` the whole budget on every
			// boot that has no config file (an env-var-only deployment, an empty mounted rootPath).
			if (!isMissingFile(error) && this.#schedule()) return false;
			// A ladder armed by an earlier empty read is spent by the time a rung lands on ENOENT,
			// and every other terminal path clears its deadline.
			this.#clearTrailingRead();
			this.#readRetry.reset();
			logger().warn(
				`Unable to read the Harper configuration file at ${this.#configFilePath}` +
					(this.#configLoaded ? ', continuing with the previously loaded configuration' : '; none has been loaded yet'),
				errorForLog(error)
			);
			this.#stageBootFallback();
			return false;
		}
		// See DESIGN.md, "An empty read is a writer mid-write, not an empty config".
		if (!data) {
			if (this.#schedule()) return false;
			logger().warn(`The Harper configuration file at ${this.#configFilePath} is empty`);
			this.#stageBootFallback();
			return false;
		}
		if (this.#readyEmitted && data === this.#lastData) {
			this.#readRetry.reset();
			return true;
		}
		let config;
		try {
			config = parseConfigFile(data, this.#configFilePath);
		} catch (error) {
			// A read taken mid-write is untrustworthy, not only an empty one: the writer's first
			// `write(2)` can land a prefix of the document, and the event carrying the rest is the one
			// chokidar throttles away. So an unparseable read rides out the same ladder as an empty
			// one, and only a read that parses releases it.
			if (this.#schedule()) return false;
			logger().warn((error as Error).message);
			this.#stageBootFallback();
			return false;
		}
		// The third shape a mid-write read takes, and the only one that parses: a truncated
		// document, a lone `\n`, a file that is nothing but comments all yield `null` rather than
		// throwing, and adopting one hands every consumer a config with nothing in it. Same ladder
		// as the two above, and past it the file is empty rather than mid-write.
		if (!config || typeof config !== 'object') {
			if (this.#schedule()) return false;
			logger().warn(`The Harper configuration file at ${this.#configFilePath} is empty`);
			this.#stageBootFallback();
			return false;
		}
		this.#readRetry.reset();

		// Before `ready` goes out there is no prior state to have changed *since*.
		this.#configLoaded = true;
		this.#readyStaged = true;
		this.#lastData = data;
		// Consumers such as `harper_logger` mutate the emitted `#config` object in place, so keep
		// an unmutated clone for semantic comparison.
		if (!this.#readyEmitted) {
			this.#lastParsedConfig = structuredClone(config);
			this.#config = config;
			this.#emitReady();
			return true;
		}

		if (isDeepStrictEqual(config, this.#lastParsedConfig)) return true;
		this.#lastParsedConfig = structuredClone(config);

		try {
			this.emit('change', (this.#config = config));
		} catch (error) {
			logger().warn('A Harper configuration change listener failed', errorForLog(error));
		}
		return true;
	}

	close() {
		// Closing is a terminal outcome too: leaving `ready` pending would hang anything still
		// awaiting the barrier. Through `#emitReady`, so a listener that throws cannot skip the
		// teardown below it and leave the watcher and its arm timer running.
		this.#barrierOpen = true;
		this.#readyStaged = true;
		this.#emitReady();
		this.#closed = true;
		this.#clearTrailingRead();
		this.#readRetry.cancel();
		this.#armGate.cancel();
		// chokidar's close() is a promise; an unhandled teardown rejection would reach Node as one,
		// on the path whose whole job is to stop caring about this watcher. Same shape as the
		// exhaustion-recovery close above, and as `OptionsWatcher.close`.
		Promise.resolve(this.#watcher.close()).catch(() => {});
		this.#config = undefined;
		this.#lastData = undefined;
		this.#lastParsedConfig = undefined;
		this.emit('close');
		this.removeAllListeners();
		return this;
	}

	get config() {
		return this.#config;
	}
}
