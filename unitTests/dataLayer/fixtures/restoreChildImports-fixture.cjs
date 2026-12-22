'use strict';

// require.cache does not list type-stripped ES modules; a resolve hook sees both kinds of load.
const { registerHooks } = require('node:module');
const resolved = new Set();
registerHooks({
	resolve(specifier, context, next) {
		const result = next(specifier, context);
		resolved.add(result.url);
		return result;
	},
});
require(process.argv[2]);
const SERVER_MODULES = ['server/itc/serverHandlers', 'server/http', 'components/componentLoader'];
const loaded = SERVER_MODULES.filter((name) =>
	[...resolved].some((url) => /\.[jt]s$/.test(url) && url.replace(/\.[jt]s$/, '').endsWith(`/${name}`))
);
process.stdout.write(`\nloaded:${JSON.stringify(loaded)}\n`, () => process.exit(0));
