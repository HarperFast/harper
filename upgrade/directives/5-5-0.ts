'use strict';

import { registerSystemSchemaAttributes } from '../systemSchemaAttributes.ts';

const directive550 = {
	version: '5.5.0',
	description: 'register new system-table attributes',
	sync_functions: [] as Array<() => unknown>,
	async_functions: [registerSystemSchemaAttributes] as Array<() => Promise<unknown>>,
};

export default [directive550];
