// Two gated features that exist only in release-gate.test.ts, both arriving in the running minor: one resolves
// once per process, like a database-open default, and its writer leaves one file; the other is read on each
// request. Loaded as a built-in component, so they share the running build's module graph on the main thread and
// on every worker.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { registerGatedFeature } from '../../../dist/upgrade/featureActivation.js';
import { packageJson } from '../../../dist/utility/packageUtils.js';
import { get as getConfig } from '../../../dist/utility/environment/environmentManager.js';

export const FEATURE_NAME = 'releaseGateFixture';
export const LIVE_FEATURE_NAME = 'releaseGateLiveFixture';
export const WRITTEN_FILE = 'release-gate-fixture.written';
export const LIVE_PATH = '/release-gate-live';

const version = packageJson.version.split('.').slice(0, 2).join('.');
const feature = registerGatedFeature({
	name: FEATURE_NAME,
	version,
	description: 'Test-only writer of a file the previous minor never wrote',
	restartRequired: true,
});
const liveFeature = registerGatedFeature({
	name: LIVE_FEATURE_NAME,
	version,
	description: 'Test-only switch read on each request',
	restartRequired: false,
});

export function handleApplication(scope) {
	if (feature.enabled()) writeFileSync(join(getConfig('rootPath'), WRITTEN_FILE), packageJson.version);
	scope.server.http((request, nextHandler) => {
		if (request.pathname !== LIVE_PATH) return nextHandler(request);
		return {
			status: 200,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ isMainThread, enabled: liveFeature.enabled(), restartBound: feature.enabled() }),
		};
	});
}
