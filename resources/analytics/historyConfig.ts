import { get as envGet } from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { registerGatedFeature } from '../../upgrade/featureActivation.ts';
import { isReadOnlyMode } from '../readOnlyMode.ts';

// While history is on, aggregates go to its store and not to hdb_analytics, so a node rolled back to 5.4 has none for
// that time. No restart: each cycle chooses its sink as it starts, and the first one stored is the cutover.
const analyticsHistory = registerGatedFeature({
	name: 'analyticsHistory',
	version: '5.5',
	description:
		'Keeps analytics aggregates in a tiered node-local history instead of the hdb_analytics table, which 5.4 reads',
	restartRequired: false,
	configured: () => envGet(CONFIG_PARAMS.ANALYTICS_HISTORY),
});

/**
 * Whether the analytics read operations consult the store. It holds only this node's history, so it stands aside while
 * `hdb_analytics` replicates (which happens unless `analytics.replicate` is `false`): the table then holds every node's
 * rows. Kept free of the store's imports so workers can ask.
 */
export function historyReadable(): boolean {
	return analyticsHistory.enabled() && envGet(CONFIG_PARAMS.ANALYTICS_REPLICATE) === false;
}

/**
 * Whether this process writes analytics history: readable, and aggregating, and not in read-only mode. A node that
 * writes none still reads what the store holds.
 */
export function historyConfigured(): boolean {
	return historyReadable() && envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) > 0 && !isReadOnlyMode();
}
