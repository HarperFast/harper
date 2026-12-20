import { isMainThread } from 'node:worker_threads';

// activate_features asked of a worker thread, as a component would ask it.
export class ActivateFromWorker extends Resource {
	static loadAsInstance = false;

	async post() {
		const user = this.getContext()?.user;
		try {
			const result = await server.operation({ operation: 'activate_features' }, { user }, true);
			return { isMainThread, result };
		} catch (error) {
			return { isMainThread, error: error.message, statusCode: error.statusCode };
		}
	}
}
