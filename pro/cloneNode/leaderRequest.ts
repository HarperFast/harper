import { postToLeader, readLeaderResponse, type LeaderHTTPTarget } from './leaderHTTP.ts';

export const LEADER_REQUEST_DEADLINE_MS = 2 * 60 * 1000;
/** A buffered package: a leader that predates streaming builds the whole archive before sending a byte. */
export const LEADER_PACKAGE_DEADLINE_MS = 30 * 60 * 1000;

export type LeaderTransport = { http: LeaderHTTPTarget } | { replicationURL: string; rejectUnauthorized: boolean };

async function requestOverHTTP(target: LeaderHTTPTarget, operation: any, deadlineMs: number): Promise<any> {
	const deadline = new AbortController();
	const timer = setTimeout(
		() => deadline.abort(new Error(`${operation.operation} to the leader did not answer within ${deadlineMs}ms`)),
		deadlineMs
	);
	try {
		// No idle timer: it would cut a buffered package off before this longer deadline.
		return await readLeaderResponse(await postToLeader(target, operation, 0, deadline.signal));
	} catch (error) {
		throw deadline.signal.aborted ? deadline.signal.reason : error;
	} finally {
		clearTimeout(timer);
	}
}

export async function requestLeader(
	transport: LeaderTransport,
	operation: { operation: string; [key: string]: any },
	deadlineMs: number = LEADER_REQUEST_DEADLINE_MS
): Promise<any> {
	if ('http' in transport) return requestOverHTTP(transport.http, operation, deadlineMs);
	// Dynamic: loading the replicator reads the root path, which is not set yet during install.
	const { sendOperationToNode } = await import('../replication/replicator.js');
	const answer: any = await sendOperationToNode({ url: transport.replicationURL }, operation, {
		rejectUnauthorized: transport.rejectUnauthorized,
		timeoutMs: deadlineMs,
	});
	// The replication socket carries the request id, wrapping an array as `{ results }` and adding `requestId` to an
	// object; HTTP sends neither. A clone copies unknown config roots, so a stray `requestId` would become one.
	if (Array.isArray(answer?.results)) return answer.results;
	if (answer && typeof answer === 'object' && Object.hasOwn(answer, 'requestId')) {
		const { requestId: _requestId, ...result } = answer;
		return result;
	}
	return answer;
}
