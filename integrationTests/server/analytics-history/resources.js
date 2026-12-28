import { isMainThread } from 'node:worker_threads';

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

export class HistoryTag extends Resource {
	static loadAsInstance = false;
	async post(_target, body) {
		const { metric, path } = await body;
		server.recordAnalytics(1, metric, path);
		return { isMainThread };
	}
}
