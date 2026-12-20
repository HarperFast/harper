// A gated feature that exists only in release-gate.test.ts: it arrives in the running minor, resolves
// once per process like a database-open default, and its writer leaves one file. Loaded as a built-in
// component, so it shares the running build's module graph on the main thread and on every worker.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerGatedFeature } from '../../../dist/upgrade/featureActivation.js';
import { packageJson } from '../../../dist/utility/packageUtils.js';
import { get as getConfig } from '../../../dist/utility/environment/environmentManager.js';

export const FEATURE_NAME = 'releaseGateFixture';
export const WRITTEN_FILE = 'release-gate-fixture.written';

const feature = registerGatedFeature({
	name: FEATURE_NAME,
	version: packageJson.version.split('.').slice(0, 2).join('.'),
	description: 'Test-only writer of a file the previous minor never wrote',
	restartRequired: true,
});

export function handleApplication() {
	if (feature.enabled()) writeFileSync(join(getConfig('rootPath'), WRITTEN_FILE), packageJson.version);
}
