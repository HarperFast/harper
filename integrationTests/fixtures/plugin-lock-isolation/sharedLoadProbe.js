import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Resource } from '../../../dist/resources/Resource.js';

// The waiter loads only once the hog has started holding its load, on any thread, so the two loads always overlap.
const HOG_STARTED = process.env.LOCK_PROBE_HOG_STARTED;

export async function handleApplication(scope) {
	if (scope.appName === 'lock-hog') {
		writeFileSync(HOG_STARTED, '');
		return delay(15_000);
	}
	// Just past the waiter's own 2 s timeout, so a load that already timed out stops polling.
	const deadline = Date.now() + 3_000;
	while (!existsSync(HOG_STARTED)) {
		if (Date.now() > deadline) throw new Error('lock-hog never started its load');
		await delay(50);
	}
	const appName = scope.appName;
	scope.resources.set(
		appName,
		class extends Resource {
			static loadAsInstance = false;
			allowRead() {
				return true;
			}
			get() {
				return { app: appName };
			}
		}
	);
}
