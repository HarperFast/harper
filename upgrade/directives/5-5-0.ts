'use strict';

// 5.5.0 — registers the system-table attributes `json/systemSchema.json` gained since 5.4.0, such as `license`
// on `hdb_license`. The rule is in dataLayer/DESIGN.md, "System table bootstrap".

import { registerSystemSchemaAttributes } from '../systemSchemaAttributes.ts';

const directive550 = {
	version: '5.5.0',
	description: 'register new system-table attributes',
	sync_functions: [] as Array<() => unknown>,
	async_functions: [registerSystemSchemaAttributes] as Array<() => Promise<unknown>>,
};

export default [directive550];
