'use strict';

// 5.5.0 — creates system.hdb_identity_provider, the replicated identity providers whose tokens authenticate end users
// as recordless principals (#5166). Fresh installs get it from json/systemSchema.json; see dataLayer/DESIGN.md,
// "System table bootstrap".

import * as terms from '../../utility/hdbTerms.ts';
import { createSystemTableIfMissing } from './5-3-0.ts';
import { registerSystemSchemaAttributes } from '../systemSchemaAttributes.ts';

async function createHdbIdentityProviderIfMissing() {
	await createSystemTableIfMissing(terms.SYSTEM_TABLE_NAMES.IDENTITY_PROVIDER_TABLE_NAME, 'identity providers');
}

const directive550 = {
	version: '5.5.0',
	description: 'create system.hdb_identity_provider for trusted JWT identity providers',
	sync_functions: [] as Array<() => unknown>,
	async_functions: [createHdbIdentityProviderIfMissing, registerSystemSchemaAttributes] as Array<
		() => Promise<unknown>
	>,
};

export default [directive550];
