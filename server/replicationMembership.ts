import { getDatabases } from '../resources/databases.ts';
import { getThisNodeName } from './nodeName.ts';
import { get as envGet } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS, SYSTEM_SCHEMA_NAME, SYSTEM_TABLE_NAMES } from '../utility/hdbTerms.ts';

export function listReplicationPeers(): string[] {
	const peers: string[] = [];
	const known = new Set<string>();
	const thisNode = getThisNodeName();
	known.add(thisNode);
	const nodes = getDatabases()[SYSTEM_SCHEMA_NAME]?.[SYSTEM_TABLE_NAMES.NODE_TABLE_NAME] as any;
	for (const { key, value } of nodes?.primaryStore?.getRange({}) ?? []) {
		if (value != null) {
			known.add(String(key));
			if (typeof (value as any).host === 'string') known.add((value as any).host);
			if (key !== thisNode) peers.push(String(key));
		}
	}
	const routes = envGet(CONFIG_PARAMS.REPLICATION_ROUTES);
	if (Array.isArray(routes)) {
		for (const route of routes) {
			const label = typeof route === 'string' ? route : (route?.hostname ?? route?.host ?? route?.url);
			if (label == null) peers.push('a configured route');
			else if (!known.has(label)) {
				known.add(label);
				peers.push(`route ${label}`);
			}
		}
	}
	return peers;
}
