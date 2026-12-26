/**
 * The session cookie's name prefix for a request's Origin, or its Host when it sends no Origin. Partitioning by
 * origin keeps one site's session from authenticating another's requests (CSRF), so every host and port has a name of
 * its own. http and https share one, as a Host has no scheme.
 */
export function sessionCookiePrefix(origin: string | undefined): string {
	if (!origin) return 'hdb-session=';
	// earlier releases put `_` in the name and browsers still hold those cookies, so a new name never has one
	return encodeURIComponent(origin.replace(/^https?:\/\//, '')).replace(/_/g, '%5F') + '-hdb-session=';
}

export function earlierSessionCookiePrefix(origin: string): string {
	return origin.replace(/^https?:\/\//, '').replace(/\W/, '_') + '-hdb-session=';
}
