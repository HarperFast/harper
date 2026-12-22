/**
 * The session cookie's name prefix for a request's Origin, or its Host when it sends no Origin. Partitioning by
 * origin keeps one site's session from authenticating another's requests (CSRF).
 */
export function sessionCookiePrefix(origin: string | undefined): string {
	return (origin ? origin.replace(/^https?:\/\//, '').replace(/\W/, '_') + '-' : '') + 'hdb-session=';
}
