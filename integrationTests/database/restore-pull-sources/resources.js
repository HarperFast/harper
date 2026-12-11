import { isMainThread } from 'node:worker_threads';

// A pull asked of a worker thread, as a component would ask it.
export class PullFromWorker extends Resource {
	static loadAsInstance = false;

	async post(target, body) {
		const user = this.getContext()?.user;
		try {
			const result = await server.operation({ ...body, operation: 'restore_backup_archive' }, { user }, true);
			return { isMainThread, result };
		} catch (error) {
			return { isMainThread, error: error.message, statusCode: error.statusCode };
		}
	}
}
