import { ClientError } from '../../utility/errors/hdbError.ts';
import { declaredLength, httpsGet, HttpsGetError, redactUrl, targetOfUrl } from '../../utility/httpsGet.ts';
import { pullPolicy, refuseStatus } from './feed.ts';
import { assertOnlyFields } from './spec.ts';
import type { ArchiveSourceAdapter } from './types.ts';

interface UrlSpec {
	url: string;
}

/** Any `https:` URL that answers a GET with the archive: public, presigned (S3) or carrying a SAS (Azure). */
export const urlSource: ArchiveSourceAdapter<UrlSpec> = {
	type: 'url',
	parse(raw) {
		assertOnlyFields(raw, ['type', 'url']);
		if (typeof raw.url !== 'string' || raw.url.length === 0) throw new ClientError(`'source.url' must be a URL`);
		try {
			targetOfUrl(raw.url);
		} catch (error) {
			const reason = (error as HttpsGetError).transportCode;
			throw new ClientError(
				reason === 'NOT_HTTPS'
					? `'source.url' must be an https: URL`
					: reason === 'URL_USERINFO'
						? `'source.url' must not carry a user name or password`
						: `'source.url' is not a URL Harper can send: percent-encode any space or non-ASCII character`
			);
		}
		return { spec: { url: raw.url }, transient: { source: { type: 'url', url: raw.url } } };
	},
	persisted(spec) {
		return { type: 'url', description: redactUrl(spec.url) };
	},
	describe(spec) {
		return redactUrl(spec.url);
	},
	async open(spec, scope) {
		const response = await httpsGet(targetOfUrl(spec.url), {
			scope,
			allowPrivateNetworks: pullPolicy().allowPrivateNetworks,
			followRedirects: true,
		});
		if (response.statusCode !== 200) return refuseStatus(response.statusCode!, response);
		return { stream: response, contentLength: declaredLength(response.headers) };
	},
	// the URI as typed: a parsed URL normalizes the path a presigned signature covers
	fromCli(uri) {
		return /^https:\/\//i.test(uri) ? { type: 'url', url: uri } : undefined;
	},
};
