import { isMainThread } from 'node:worker_threads';

// Records a known set of values on a worker, under two paths in the same aggregation period.
export class HistoryProbe extends Resource {
	static loadAsInstance = false;
	async post(_target, body) {
		const { values } = await body;
		for (const value of values) {
			server.recordAnalytics(value, 'history-probe', 'p');
			server.recordAnalytics(value * 2, 'history-probe', 'q');
		}
		return { recorded: values.length, isMainThread };
	}
}

// get_analytics asked of a worker, as a component would ask it.
export class HistoryRead extends Resource {
	static loadAsInstance = false;
	async post(_target, body) {
		const user = this.getContext()?.user;
		const result = await server.operation({ ...(await body), operation: 'get_analytics' }, { user }, true);
		const rows = [];
		for await (const row of result) rows.push(row);
		return { isMainThread, rows };
	}
}
