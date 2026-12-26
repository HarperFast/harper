import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { earlierSessionCookiePrefix, sessionCookiePrefix } from '../../security/sessionCookie.ts';
import { postToLeader, readLeaderResponse, type LeaderHTTPTarget } from './leaderHTTP.ts';

export type SavedLeaderSession = { leaderURL: string; sessionId: string; createdAt: number; expiresAt?: number };
export type OpenedLeaderSession = { sessionId: string; expiresAt: number | undefined };

/** Too short to renew before it lapses: the clone stays on its bearer token. */
export const LEADER_SESSION_MIN_LIFETIME_MS = 2 * 60 * 1000;
// Harper's default cookie expiry is the year 8307; treat anything this far out as never expiring.
const LEADER_SESSION_NO_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;
const LEADER_SESSION_REQUEST_IDLE_MS = 2 * 60 * 1000;

/**
 * The leader names the cookie after the request's Host, which differs between its operations and replication ports.
 * It may run a release before 5.5, which looks only for the second name.
 */
export function sessionCookieFor(url: string, sessionId: string): string {
	const { host } = new URL(url);
	return `${sessionCookiePrefix(host)}${sessionId}; ${earlierSessionCookiePrefix(host)}${sessionId}`;
}

export function parseSessionCookie(
	setCookie: string[] | string | undefined
): { sessionId: string; expiresAt: number | undefined } | undefined {
	for (const header of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
		const [pair, ...attributes] = header.split(/;\s*/);
		const separator = pair.indexOf('=');
		if (separator < 0 || !pair.slice(0, separator).endsWith('hdb-session')) continue;
		const sessionId = pair.slice(separator + 1);
		if (!sessionId) continue;
		const expires = attributes.find((attribute) => /^expires=/i.test(attribute));
		const expiresAt = expires ? Date.parse(expires.slice('expires='.length)) : undefined;
		return { sessionId, expiresAt: Number.isNaN(expiresAt) ? undefined : expiresAt };
	}
	return undefined;
}

async function send(target: LeaderHTTPTarget, operation: Record<string, any> & { operation: string }) {
	const response: IncomingMessage = await postToLeader(target, operation, LEADER_SESSION_REQUEST_IDLE_MS);
	return { response, body: await readLeaderResponse(response) };
}

/**
 * Trades the bootstrap token, or a live session when renewing, for a leader session through a one-shot login
 * ticket, which writes no refresh token, so clones sharing the leader's admin user do not revoke each other. Returns
 * the session, or the reason none is usable and the clone stays on its token.
 */
export async function openLeaderSession(
	target: LeaderHTTPTarget,
	now = Date.now()
): Promise<OpenedLeaderSession | { reason: string }> {
	const { body: ticket } = await send(target, { operation: 'create_authentication_tokens', purpose: 'login' });
	if (typeof ticket?.operation_token !== 'string') return { reason: 'the leader issued no login ticket' };
	const { response } = await send(
		{ url: target.url, rejectUnauthorized: target.rejectUnauthorized },
		{ operation: 'login', token: ticket.operation_token }
	);
	const session = parseSessionCookie(response.headers['set-cookie']);
	if (!session) return { reason: 'the leader has sessions disabled' };
	if (session.expiresAt !== undefined && session.expiresAt - now < LEADER_SESSION_MIN_LIFETIME_MS)
		return { reason: `the leader's sessions expire at ${new Date(session.expiresAt).toISOString()}` };
	const expiresAt =
		session.expiresAt !== undefined && session.expiresAt - now < LEADER_SESSION_NO_EXPIRY_MS
			? session.expiresAt
			: undefined;
	return { sessionId: session.sessionId, expiresAt };
}

/** Renewal opens a new session with the current one, so a clone no longer needs its bootstrap token to renew. */
export function renewLeaderSession(
	url: string,
	sessionId: string,
	rejectUnauthorized: boolean,
	now = Date.now()
): Promise<OpenedLeaderSession | { reason: string }> {
	return openLeaderSession({ url, cookie: sessionCookieFor(url, sessionId), rejectUnauthorized }, now);
}

/** Clears the session's user on the leader, so its id authenticates nothing from then on. */
export async function closeLeaderSession(url: string, sessionId: string, rejectUnauthorized: boolean): Promise<void> {
	await send({ url, cookie: sessionCookieFor(url, sessionId), rejectUnauthorized }, { operation: 'logout' });
}

/** Without `leaderURL`, the session saved for any leader. */
export function readSavedLeaderSession(path: string, leaderURL?: string): SavedLeaderSession | undefined {
	let saved: any;
	try {
		saved = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return undefined;
	}
	if (typeof saved?.leaderURL !== 'string' || typeof saved.sessionId !== 'string' || !saved.sessionId) return undefined;
	if (typeof saved.expiresAt === 'number' && saved.expiresAt <= Date.now()) return undefined;
	return leaderURL === undefined || saved.leaderURL === leaderURL ? saved : undefined;
}

export function saveLeaderSession(path: string, session: SavedLeaderSession): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(session), { mode: 0o600 });
	renameSync(temporary, path);
}

export function removeSavedLeaderSession(path: string): void {
	rmSync(path, { force: true });
}

// a leader that never answers a logout, such as one retired after a repoint, would otherwise keep an entry forever
const UNCLOSED_SESSION_RETRY_MS = 30 * 24 * 60 * 60 * 1000;

/** Sessions this node opened and the leader has not yet confirmed closed, live ones only, for at most 30 days. */
export function readUnclosedLeaderSessions(path: string, now = Date.now()): SavedLeaderSession[] {
	let saved: unknown;
	try {
		saved = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return [];
	}
	return (Array.isArray(saved) ? saved : []).filter(
		(session: any) =>
			typeof session?.leaderURL === 'string' &&
			typeof session.sessionId === 'string' &&
			session.sessionId &&
			!(typeof session.expiresAt === 'number' && session.expiresAt <= now) &&
			!(typeof session.createdAt === 'number' && now - session.createdAt > UNCLOSED_SESSION_RETRY_MS)
	);
}

export function saveUnclosedLeaderSessions(path: string, sessions: SavedLeaderSession[]): void {
	if (sessions.length === 0) return rmSync(path, { force: true });
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(sessions), { mode: 0o600 });
	renameSync(temporary, path);
}
