import { get as envGet } from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { isReadOnlyMode } from '../readOnlyMode.ts';

/**
 * Whether this process keeps analytics history and answers the analytics read operations from it. The store holds only
 * this node's history, so it stands aside while `hdb_analytics` replicates (which happens unless `analytics.replicate`
 * is `false`): the table then holds every node's rows. Kept free of the store's imports so workers can ask.
 */
export function historyConfigured(): boolean {
	return (
		envGet(CONFIG_PARAMS.ANALYTICS_HISTORY) === true &&
		envGet(CONFIG_PARAMS.ANALYTICS_REPLICATE) === false &&
		envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) > 0 &&
		!isReadOnlyMode()
	);
}
