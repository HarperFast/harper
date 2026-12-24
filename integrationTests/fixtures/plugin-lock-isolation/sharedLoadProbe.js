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
	// Inside the waiter's own 2 s timeout, so it fails as this error rather than polling on after its load timed out.
	const deadline = Date.now() + 1_500;
	while (!existsSync(HOG_STARTED) && Date.now() <= deadline) await delay(50);
	// Past 2 s the waiter's load has already timed out, so it must not register its route.
	if (!existsSync(HOG_STARTED) || Date.now() > deadline + 500) throw new Error('lock-hog never started its load');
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
