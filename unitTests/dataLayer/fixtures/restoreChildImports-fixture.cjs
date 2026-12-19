'use strict';

// Runs in a fresh process and reports which server modules loading the given module pulls in. A resolve
// hook sees both require() and ES module imports, so this works for compiled and type-stripped runs alike.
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
process.stdout.write(JSON.stringify(loaded));
