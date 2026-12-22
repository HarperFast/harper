import { Readable } from 'node:stream';
import * as env from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS, RESTORE_PULL_TIMEOUTS } from '../../utility/hdbTerms.ts';
import { parseDurationMs } from '../../utility/common_utils.ts';
import { ClientError, ServerError } from '../../utility/errors/hdbError.ts';
import { HttpsGetError, readBoundedBody, transportCodeOf } from '../../utility/httpsGet.ts';
import { MissingAwsSdkError } from '../../utility/AWS/awsSdkLoader.ts';
import { wasSettled, type AcquisitionScope } from './scope.ts';
import type { ArchiveSourceAdapter, OpenedArchive } from './types.ts';

function configuredDuration(
	param: string,
	{ default: fallback, min, max }: { default: string; min: number; max: number }
) {
	const ms = parseDurationMs(env.get(param));
	return Number.isFinite(ms) && ms >= min && ms <= max ? ms : parseDurationMs(fallback);
}

export function pullPolicy(): { allowPrivateNetworks: boolean; timeoutMs: number; idleTimeoutMs: number } {
	return {
		allowPrivateNetworks: env.get(CONFIG_PARAMS.STORAGE_RESTOREPULL_ALLOWPRIVATENETWORKS) === true,
		timeoutMs: configuredDuration(CONFIG_PARAMS.STORAGE_RESTOREPULL_TIMEOUT, RESTORE_PULL_TIMEOUTS.timeout),
		idleTimeoutMs: configuredDuration(CONFIG_PARAMS.STORAGE_RESTOREPULL_IDLETIMEOUT, RESTORE_PULL_TIMEOUTS.idleTimeout),
	};
}

// refusals of what the request named, as opposed to a source or network that failed this time
const REQUEST_CODES = new Set([
	'ADDRESS_DENIED',
	'NOT_HTTPS',
	'URL_USERINFO',
	'INVALID_URL',
	'INVALID_REDIRECT',
	'TOO_MANY_REDIRECTS',
	'ENOTFOUND',
]);
const SCRUBBED = Symbol('scrubbed source error');
const ignore = () => {};

/**
 * What a failed acquisition may say: the source's description and an HTTP status or a fixed transport
 * code. A remote service's code or message, an SDK's message and `cause` are never carried, since any of
 * them may echo a signed URL.
 */
export function sourceFailure(description: string, error: any): Error {
	// names only the install root, and its 501 is the operator's fix
	if (error?.[SCRUBBED] || error instanceof MissingAwsSdkError) return error;
	let failure: Error;
	const status =
		error instanceof HttpsGetError
			? error.sourceStatus
			: error?.transportCode
				? undefined
				: error?.$metadata?.httpStatusCode;
	if (typeof status === 'number' && Number.isInteger(status)) {
		const message = `Fetching the archive from ${description} failed: HTTP ${status}`;
		failure = status >= 500 || status === 429 ? new ServerError(message, 503) : new ClientError(message);
	} else {
		const code = transportCodeOf(error);
		const message = `Fetching the archive from ${description} failed: ${code}`;
		failure =
			REQUEST_CODES.has(code) || /^(?:CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/.test(code)
				? new ClientError(message)
				: new ServerError(message, 503);
	}
	(failure as any)[SCRUBBED] = true;
	return failure;
}

export async function refuseStatus(statusCode: number, body: Readable): Promise<never> {
	await readBoundedBody(body);
	throw new HttpsGetError(undefined, statusCode);
}

/**
 * Opens the source under `scope` and returns the one stream extraction reads. Bytes flow only as fast as
 * extraction reads them; the idle window runs only while extraction is waiting on the source, and both
 * timers stop when the source ends. Every failure the stream reports is scrubbed.
 */
export async function openArchiveFeed<Spec>(
	adapter: ArchiveSourceAdapter<Spec>,
	spec: Spec,
	scope: AcquisitionScope
): Promise<OpenedArchive> {
	const description = adapter.describe(spec);
	const failureOf = (error: unknown) => sourceFailure(description, scope.signal.aborted ? scope.signal.reason : error);
	let opened: OpenedArchive;
	try {
		opened = await adapter.open(spec, scope);
		if (scope.signal.aborted) throw scope.signal.reason;
	} catch (error) {
		throw failureOf(error);
	}
	const source = opened.stream;
	scope.track(source);
	source.pause();
	const feed = new Readable({
		highWaterMark: 1 << 20,
		read() {
			scope.touch();
			source.resume();
		},
		destroy(error, callback) {
			source.destroy();
			callback(error);
		},
	});
	const fail = (error: unknown) => {
		if (!feed.destroyed && !feed.readableEnded) feed.destroy(failureOf(error));
	};
	source.on('data', (chunk) => {
		scope.touch();
		if (!feed.push(chunk)) {
			source.pause();
			scope.pauseIdle();
		}
	});
	source.once('end', () => {
		scope.stopTimers();
		feed.push(null);
	});
	source.once('error', fail);
	source.once('close', () => {
		if (!source.readableEnded) fail(new HttpsGetError('ERR_STREAM_PREMATURE_CLOSE'));
	});
	const onAbort = () => {
		if (!wasSettled(scope.signal.reason)) fail(scope.signal.reason);
	};
	if (scope.signal.aborted) onAbort();
	else scope.signal.addEventListener('abort', onAbort, { once: true });
	// it may have failed while the adapter's promise settled, before these listeners existed
	if (source.errored) fail(source.errored);
	else if (source.readableEnded) {
		scope.stopTimers();
		feed.push(null);
	} else if (source.closed) fail(new HttpsGetError('ERR_STREAM_PREMATURE_CLOSE'));
	// a failure before extraction attaches would otherwise be uncaught; extraction still reads it from `errored`
	feed.on('error', ignore);
	return { stream: feed, contentLength: opened.contentLength };
}
