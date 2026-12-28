'use strict';

// 5.5.0 — creates system.hdb_identity_provider, the replicated identity providers whose tokens authenticate end users
// as recordless principals (#5166). Fresh installs get it from json/systemSchema.json; see dataLayer/DESIGN.md,
// "System table bootstrap".

import * as terms from '../../utility/hdbTerms.ts';
import { createSystemTableIfMissing } from './5-3-0.ts';
import { registerSystemSchemaAttributes } from '../systemSchemaAttributes.ts';
import { getDatabases } from '../../resources/databases.ts';
import { clearWholeByCopyMarks } from '../../resources/subscriptionCheckpoint.ts';
import hdbLogger from '../../utility/logging/harper_logger.ts';

async function createHdbIdentityProviderIfMissing() {
	await createSystemTableIfMissing(terms.SYSTEM_TABLE_NAMES.IDENTITY_PROVIDER_TABLE_NAME, 'identity providers');
}

// Data last run on an earlier build: a confirmed minor downgrade records the data version down, so this also runs on
// the way back up, after a build that kept no copy marks may have repeated a copy under one.
async function voidWholeByCopyMarks() {
	const databases = getDatabases();
	for (const databaseName in databases) {
		const dbisDb = Object.values(databases[databaseName] ?? {}).find((table: any) => table?.dbisDB)?.dbisDB;
		if (!dbisDb?.putSync) continue;
		const cleared = clearWholeByCopyMarks(dbisDb);
		if (cleared) hdbLogger.info?.(`Cleared copy marks from ${cleared} replication route rows of ${databaseName}`);
	}
}

const directive550 = {
	version: '5.5.0',
	description:
		'create system.hdb_identity_provider for trusted JWT identity providers; clear replication copy marks an earlier build may have outdated',
	sync_functions: [] as Array<() => unknown>,
	async_functions: [createHdbIdentityProviderIfMissing, registerSystemSchemaAttributes, voidWholeByCopyMarks] as Array<
		() => Promise<unknown>
	>,
};

export default [directive550];
