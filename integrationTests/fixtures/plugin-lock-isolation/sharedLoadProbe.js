// A plugin both applications declare, registered through HARPER_BUILTIN_COMPONENTS. Its handleApplication sleeps
// (asynchronously, so the thread keeps running) for the application named `lock-hog`, past that application's timeout,
// and otherwise registers a route named after the application.
import { Resource } from '../../../dist/resources/Resource.js';

export function handleApplication(scope) {
	if (scope.appName === 'lock-hog') return new Promise((resolve) => setTimeout(resolve, 15_000));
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
