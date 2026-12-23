import type { MetricsFormat } from '../../resources/analytics/metrics.ts';

export interface LocalOperationDispatch {
	chooseOperation: (body: any, bypassAuth?: boolean, forwarded?: boolean, metricsFormat?: MetricsFormat) => Function;
	processLocalTransaction: (req: any, operationFunction: Function) => Promise<any>;
}

export const operationDispatchState: { local?: LocalOperationDispatch } = {};
