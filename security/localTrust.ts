const LOOPBACK = String.raw`(?:(?:[\w-]+\.)*localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?`;
// Node's HTTP/2 client leaves out the brackets
const LOOPBACK_HOST = new RegExp(String.raw`^(?:${LOOPBACK}|::1(?::\d+)?)$`, 'i');
const LOOPBACK_ORIGIN = new RegExp(`^https?://${LOOPBACK}$`, 'i');
const SAME_SITE = /^(?:same-origin|same-site|none)$/;

/** A missing header names nothing outside this machine. */
export function nonLocalHeader(method: string, headers: Record<string, any>): string | undefined {
	const authority = headers[':authority'];
	if (authority !== undefined && !LOOPBACK_HOST.test(authority)) return ':authority';
	const host = headers.host;
	if (host !== undefined && !LOOPBACK_HOST.test(host)) return 'host';
	const origin = headers.origin;
	// any port, so that a separate frontend dev server keeps working
	if (origin !== undefined) return LOOPBACK_ORIGIN.test(origin) ? undefined : 'origin';
	const site = headers['sec-fetch-site'];
	if (site === undefined || SAME_SITE.test(site)) return undefined;
	// following a link to a local page is allowed, as it is for a SameSite=Lax cookie
	if (method === 'GET' && headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document')
		return undefined;
	return 'sec-fetch-site';
}
