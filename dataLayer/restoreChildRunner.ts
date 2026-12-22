import { loadRuntimeModule, RUNTIME_FILE_EXT, RUNTIME_SRC_ROOT } from '../utility/packageUtils.js';
import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { ClientError } from '../utility/errors/hdbError.ts';
import { getHdbBasePath, getConfigOverrides } from '../utility/environment/environmentManager.ts';
import { getEnvCliRootPath } from '../utility/common_utils.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import { restoreChildLockPath } from './restoreMarker.ts';
import logger from '../utility/logging/harper_logger.ts';

const RESTORE_CHILD_SLOT_FILE = '.restore-child.lock';
const OUTPUT_CAP_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const AUTHORIZE_TIMEOUT_MS = 30_000;
// A child that has reported is only tearing down. RocksDB's exit-time close of a database that failed its
// close can wait out background-error back-offs, so it gets time, but never the timeout's 24 hours.
const EXIT_AFTER_OUTCOME_MS = 30_000;
const DEFAULT_HEAP_MB = 1024;
// Native budgets for the child's own RocksDB handles. The server's default (25% of memory) is per
// process, so inheriting it would let one child double the instance's block cache.
const CHILD_BLOCK_CACHE_BYTES = 64 * 1024 * 1024;
const CHILD_WRITE_BUFFER_BYTES = 32 * 1024 * 1024;

export type RestoreChildCommand = 'verify' | 'apply-and-prove' | 'pre-restore-backup' | 'prove-staged';

export interface ReceiptAuthorization {
	databasePath: string;
	operationId: string;
	attempt: number;
	/** The state the receipt must be in; `applying` unless the command runs before destruction. */
	state?: 'pending' | 'applying';
}

export interface RestoreChildSpec {
	slotLockPath: string;
	targetLockPath?: string;
	authorizeTimeoutMs: number;
	configOverrides?: Record<string, unknown>;
	blockCacheSize: number;
	writeBufferManagerSize: number;
}

export type ParentToChild =
	| {
			type: 'authorize';
			command: RestoreChildCommand;
			args: Record<string, unknown>;
			receipt?: ReceiptAuthorization;
	  }
	| { type: 'proceed' };

export type ChildToParent =
	| { type: 'ready'; pid: number }
	| { type: 'destroying' }
	| { type: 'step'; step: string; done?: number }
	| { type: 'refused'; reason: 'busy' | 'target-busy' }
	| { type: 'result'; result: any }
	| { type: 'error'; name?: string; message: string; statusCode?: number; phase?: string; cause?: string };

export interface RestoreChildOptions {
	/** The database directory the child will work on; its child-lifetime lock is taken by the child. */
	databasePath?: string;
	/** When set, the child re-reads the receipt and proceeds only if it still names this attempt. */
	receipt?: ReceiptAuthorization;
	timeoutMs?: number;
	/** The step the child is on, and how many items of it are done where it counts them. */
	onStep?: (step: string, done?: number) => void;
	/** How long a child that has reported may take to exit before it is killed. */
	exitGraceMs?: number;
	heapMb?: number;
	/**
	 * Called when the child is about to destroy the target, before it may; the child waits for it.
	 * This is where the parent publishes its marker, so a child that dies any earlier leaves none.
	 */
	beforeDestruction?: () => void;
}

class RestoreChildError extends Error {
	statusCode?: number;
	constructor(message: string, statusCode?: number, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = 'RestoreChildError';
		if (statusCode) this.statusCode = statusCode;
	}
}

export { restoreChildLockPath };

/** The instance-wide slot every restore, import and verification child takes first. */
export function restoreChildSlotLockPath(): string {
	return join(getHdbBasePath(), RESTORE_CHILD_SLOT_FILE);
}

// What the child must not inherit: code to run in place of its script, a heap percentage (which would
// override the child's own heap size), and its debugger, each with its value. Node takes a value from the
// next argument only when it does not start with `-` (so `--print --eval <script>` is two flags), and
// another `--inspect` flag's only after `=`.
const DROPPED_FLAGS = new Set([
	'-e',
	'--eval',
	'-p',
	'--print',
	'-pe',
	'--max-old-space-size-percentage',
	'--inspect-port',
	'--debug-port',
	'--inspect-publish-uid',
]);
// The parent's `--max-old-space-size` is kept, as its operand need not follow it (`--max_old_space_size
// --conditions=x -0`), and V8 takes the child's own, which comes last. V8 refuses that second one only under
// these, so the child does not inherit them.
const CONTRADICTION_CHECK_FLAGS = new Set([
	'--abort-on-contradictory-flags',
	'--exit-on-contradictory-flags',
	'--allow-overwriting-for-next-flag',
]);

/** The parent's runtime flags, minus its heap percentage, debugger, contradiction checks, and any code it was told to evaluate, then the child's heap size when given. */
export function childExecArgv(parentExecArgv: string[], heapMb?: number): string[] {
	const kept: string[] = [];
	for (let i = 0; i < parentExecArgv.length; i++) {
		const arg = parentExecArgv[i];
		const equals = arg.indexOf('=');
		let name = equals === -1 ? arg : arg.slice(0, equals);
		if (name.startsWith('--')) name = '--' + name.slice(2).replaceAll('_', '-');
		if (CONTRADICTION_CHECK_FLAGS.has(name)) continue;
		const dropped = DROPPED_FLAGS.has(name);
		if (!dropped && !name.startsWith('--inspect')) {
			kept.push(arg);
			continue;
		}
		if (dropped && equals === -1 && !parentExecArgv[i + 1]?.startsWith('-')) i++;
	}
	if (heapMb !== undefined) kept.push(`--max-old-space-size=${heapMb}`);
	return kept;
}

// Node's own NODE_OPTIONS tokenizer, not a shell's.
function splitNodeOptions(nodeOptions: string): string[] {
	const args: string[] = [];
	let quoted = false;
	let startsArg = true;
	for (let i = 0; i < nodeOptions.length; i++) {
		let char = nodeOptions[i];
		if (char === '\\' && quoted) char = nodeOptions[++i] ?? '';
		else if (char === ' ' && !quoted) {
			startsArg = true;
			continue;
		} else if (char === '"') {
			quoted = !quoted;
			continue;
		}
		if (startsArg) args.push(char);
		else args[args.length - 1] += char;
		startsArg = false;
	}
	return args;
}

function quoteNodeOption(arg: string): string {
	return /[ "]/.test(arg) ? `"${arg.replace(/[\\"]/g, '\\$&')}"` : arg;
}

/** Node applies NODE_OPTIONS to every process it starts, so a heap percentage there would override the child's heap size. */
export function childNodeOptions(nodeOptions: string | undefined): string | undefined {
	if (!nodeOptions) return nodeOptions;
	return childExecArgv(splitNodeOptions(nodeOptions)).map(quoteNodeOption).join(' ');
}

/** Windows reads NODE_OPTIONS under any capitalization, so each one there is filtered. */
export function childEnvironment(parentEnv: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
	const env = { ...parentEnv };
	for (const key of Object.keys(env)) {
		if (key === 'NODE_OPTIONS' || (platform === 'win32' && key.toUpperCase() === 'NODE_OPTIONS'))
			env[key] = childNodeOptions(env[key]);
	}
	return env;
}

function childScriptPath(): string {
	return join(RUNTIME_SRC_ROOT, 'dataLayer', `restoreChild${RUNTIME_FILE_EXT}`);
}

function capped(stream: NodeJS.ReadableStream | null): () => string {
	let text = '';
	stream?.on('data', (chunk) => {
		if (text.length < OUTPUT_CAP_BYTES) text += String(chunk).slice(0, OUTPUT_CAP_BYTES - text.length);
	});
	return () => text;
}

// Each live child with its run. Global, so the unit-test harness sees children of the source and the
// compiled runner, however loaded.
const liveRestoreChildren: Map<ChildProcess, Promise<unknown> | undefined> = ((globalThis as any)[
	Symbol.for('harper.liveRestoreChildren')
] ??= new Map());

/** Whether the signal was delivered. */
function killGroup(child: ChildProcess): boolean {
	try {
		if (process.platform !== 'win32' && child.pid) {
			process.kill(-child.pid, 'SIGKILL');
			return true;
		}
		return child.kill('SIGKILL');
	} catch {
		return child.kill('SIGKILL');
	}
}

function registerChildGroup(child: ChildProcess): (() => void) | undefined {
	if (process.platform === 'win32' || !child.pid) return undefined;
	try {
		const manageThreads = loadRuntimeModule('server/threads/manageThreads');
		const generation = manageThreads.registerProcessGroup?.(child.pid);
		if (generation === undefined) return undefined;
		return () => manageThreads.unregisterProcessGroup?.(child.pid, generation);
	} catch {
		// outside a Harper server (the offline CLI) there is no thread to tie the group to
		return undefined;
	}
}

/**
 * Runs one command in a bounded child process and returns its result. Child death of any kind —
 * signal, non-zero exit, timeout, refusal — rejects, except the runner's own kill of a child whose
 * teardown outlived its reported result: every command finishes and checks its work before reporting. Nothing
 * the child left behind is cleaned up here, because the receipt, marker and pins that protect the
 * target are the parent's, unchanged.
 */
export function runRestoreChild<T = any>(
	command: RestoreChildCommand,
	args: Record<string, unknown>,
	options: RestoreChildOptions = {}
): Promise<T> {
	const spec: RestoreChildSpec = {
		slotLockPath: restoreChildSlotLockPath(),
		targetLockPath: options.databasePath ? restoreChildLockPath(options.databasePath) : undefined,
		authorizeTimeoutMs: AUTHORIZE_TIMEOUT_MS,
		configOverrides: getConfigOverrides(),
		blockCacheSize: CHILD_BLOCK_CACHE_BYTES,
		writeBufferManagerSize: CHILD_WRITE_BUFFER_BYTES,
	};
	const execArgv = childExecArgv(process.execArgv, options.heapMb ?? DEFAULT_HEAP_MB);
	const rootPath = getEnvCliRootPath();
	let forked: ChildProcess | undefined;
	const run = new Promise<T>((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = fork(childScriptPath(), [], {
				env: {
					...childEnvironment(process.env),
					// the offline CLI can name its installation in argv alone, which a fork does not inherit
					...(rootPath ? { [CONFIG_PARAMS.ROOTPATH.toUpperCase()]: rootPath } : {}),
					HARPER_RESTORE_CHILD_SPEC: JSON.stringify(spec),
				},
				execArgv,
				stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
				detached: process.platform !== 'win32',
			});
		} catch (error) {
			return reject(new RestoreChildError(`Could not start the restore child for ${command}`, undefined, error));
		}
		forked = child;
		liveRestoreChildren.set(child, undefined);
		const unregister = registerChildGroup(child);
		const stdout = capped(child.stdout);
		const stderr = capped(child.stderr);
		let settled = false;
		let destructionPermitted = false;
		let outcome: ChildToParent | undefined;
		// a failure is settled from the exit handler, so a retry never races the child it is replacing
		let failure: Error | undefined;
		let exitWait: NodeJS.Timeout | undefined;
		let killed = false;
		let killing = false;
		let teardownCut = false;
		const kill = () => {
			// a failed group kill falls back to child.kill(), whose failure emits 'error' synchronously
			if (killed || killing) return false;
			killing = true;
			try {
				return (killed = killGroup(child));
			} finally {
				killing = false;
			}
		};
		const settle = (error: Error | undefined, value?: T) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(exitWait);
			liveRestoreChildren.delete(child);
			unregister?.();
			if (error) reject(Object.assign(error, { destructionBegan: destructionPermitted }));
			else resolve(value as T);
		};
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const grace = options.exitGraceMs ?? EXIT_AFTER_OUTCOME_MS;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			if (kill() && outcome) teardownCut = true;
		}, timeoutMs);
		const awaitExit = () => {
			exitWait = setTimeout(() => {
				logger.warn?.(`The restore child running ${command} reported but had not exited after ${grace}ms; killing it`);
				if (kill()) teardownCut = true;
				else if (!killed) awaitExit();
			}, grace);
		};
		child.on('message', (message: ChildToParent) => {
			// after a timeout or failure the claim may already be released; after a report there is nothing left to grant
			if (settled || timedOut || failure || outcome) {
				if (message?.type === 'ready' || message?.type === 'destroying') kill();
				return;
			}
			if (message?.type === 'step') {
				// progress is advisory: an observer that fails must not touch the restore
				try {
					Promise.resolve(options.onStep?.(message.step, message.done)).catch(() => {});
				} catch {}
			} else if (message?.type === 'ready') {
				const authorize: ParentToChild = { type: 'authorize', command, args, receipt: options.receipt };
				child.send(authorize);
			} else if (message?.type === 'destroying') {
				try {
					options.beforeDestruction?.();
					destructionPermitted = true;
					child.send({ type: 'proceed' } satisfies ParentToChild);
				} catch (error) {
					failure = new RestoreChildError(`Could not mark the target before ${command} destroyed it`, undefined, error);
					kill();
				}
			} else if (message?.type === 'refused') {
				outcome = message;
				failure = Object.assign(
					new ClientError(
						message.reason === 'busy'
							? 'Another restore or backup verification is running on this instance; retry once it finishes'
							: 'A restore process for this database is still running; retry once it exits',
						409
					),
					{ refused: message.reason }
				);
				awaitExit();
			} else if (message?.type === 'result' || message?.type === 'error') {
				outcome = message;
				awaitExit();
			}
		});
		child.on('error', (error) => {
			// after a report this is the kill failing, which must not replace what the child reported
			if (!outcome) failure ??= new RestoreChildError(`The restore child running ${command} failed`, undefined, error);
			// a child that never spawned emits no exit
			if (child.pid === undefined) return settle(failure);
			kill();
		});
		child.on('exit', (code, signal) => {
			if (failure) return settle(failure);
			if (outcome?.type === 'result' && (code === 0 || (teardownCut && signal === 'SIGKILL')))
				return settle(undefined, outcome.result);
			if (outcome?.type === 'error') {
				const error: any =
					outcome.statusCode && outcome.statusCode < 500
						? new ClientError(outcome.message, outcome.statusCode)
						: new RestoreChildError(outcome.message, outcome.statusCode);
				if (outcome.phase) error.phase = outcome.phase;
				return settle(error);
			}
			if (timedOut && !outcome) {
				return settle(
					new RestoreChildError(`The restore child running ${command} did not finish within ${timeoutMs}ms`)
				);
			}
			const tail = stderr().trim().split('\n').slice(-5).join('\n');
			logger.debug?.(`restore child output for ${command}`, { stdout: stdout(), stderr: stderr() });
			settle(
				new RestoreChildError(
					`The restore child running ${command} ${outcome ? 'reported a result, then ' : ''}exited ${signal ? `on ${signal}` : `with code ${code}`} ${outcome ? 'during teardown' : 'without a result'}${tail ? `: ${tail}` : ''}`
				)
			);
		});
	});
	if (forked && liveRestoreChildren.has(forked)) liveRestoreChildren.set(forked, run);
	return run;
}
