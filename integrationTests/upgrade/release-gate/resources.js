import { isMainThread } from 'node:worker_threads';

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

export class RecordAnalytics extends Resource {
	static loadAsInstance = false;

	async post(_target, body) {
		const { metric, path } = await body;
		server.recordAnalytics(1, metric, path);
		return { recorded: path };
	}
}
