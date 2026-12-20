import { createRequire } from 'node:module';
import { threadId, isMainThread } from 'node:worker_threads';

const { getMetrics } = createRequire(import.meta.url)(process.env.METRICS_DISPATCH);
const declared = server.describeAnalytics('probe-time', {
	labels: { path: 'route' },
	unit: 'milliseconds',
	description: 'Time the probe resource records.',
});

server.registerOperation({
	name: 'worker_metrics_probe',
	execute: async function workerMetricsProbe() {
		server.recordAnalytics(true, 'probe-operation', 'worker_metrics_probe', undefined, 'operation');
		return { threadId };
	},
});

export class MetricsProbe extends Resource {
	static loadAsInstance = false;
	async post() {
		server.recordAnalytics(true, 'probe-event', 'p');
		server.recordAnalytics(4, 'probe-time', 'p');
		return { threadId };
	}

	async get() {
		const result = await getMetrics(this.getContext().user, 'openmetrics');
		let text = '';
		for await (const chunk of result) text += chunk;
		return { isMainThread, threadId, text, declared: await declared };
	}
}
