#!/usr/bin/env node

'use strict';

const proBuiltIns =
	'replication=@/dist/pro/replication/replicator.js,license=@/dist/pro/licensing/usageLicensing.js,analytics=@/dist/pro/analytics/profile.js,secretCustody=@/dist/pro/security/keyCustody.js,waf=@/dist/pro/waf/waf.js';
// Job workers import every internal registration, including old paths inherited across an upgrade.
const legacyProBuiltIns = new Set(proBuiltIns.split(',').map((entry) => entry.replace('=@/dist/pro/', '=@/dist/')));
const inheritedBuiltIns = process.env.HARPER_BUILTIN_COMPONENTS;
process.env.HARPER_BUILTIN_COMPONENTS = inheritedBuiltIns
	? [
			...inheritedBuiltIns.split(',').filter((entry) => !legacyProBuiltIns.has(entry.trim().replace(/\s*=\s*/, '='))),
			proBuiltIns,
		].join(',')
	: proBuiltIns;

import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: {
		'leader-url': { type: 'string' },
		'rootpath': { type: 'string' },
	},
	strict: false, // Allow other args to be passed through
});
// harper-pro#530: read + close the injected secrets-key fd as the first thing in boot, before
// cloneNode/harper() spawn any worker thread or subprocess. The entrypoint opens fd 3 without
// close-on-exec, so until we close it every descendant that shares the fd table could read the
// cluster private key off /proc/self/fd/3. custodyState is dependency-free (node:fs only), so this
// pulls in nothing that reads config before the base path is set. The read is idempotent — the
// secretCustody component later retrieves the same cached PEM.
require('../security/custodyState.js').consumeInjectedKeyMaterial();
if (!require('../../utility/packageUtils.js').packageJson.harper?.defaultConfig) {
	process.env.HARPER_DEFAULT_CONFIG_FILE ||= '@/pro/static/defaultConfig.yaml';
}
// rocksdb-js has its own process-exit flush, separate from core's HARPER_NO_FLUSH_ON_EXIT check; turn it
// off too so a crash-recovery test's process.exit() leaves memtables and txn.state unflushed.
if (process.env.HARPER_NO_FLUSH_ON_EXIT) {
	require('@harperfast/rocksdb-js').RocksDatabase.config({ shutdownOnExit: false });
}

const HDB_LEADER_URL = values['leader-url'] || process.env.HDB_LEADER_URL || values['HDB_LEADER_URL'];

// Check to see if extra args are passed to harper, this could be the case with api-ops through the CLI
const hasPositionalArg = Boolean(process.argv[2] && !process.argv[2].startsWith('-'));

if (HDB_LEADER_URL && !hasPositionalArg) {
	// If rootpath is provided ensure that an uppercase version of the arg is also added to process.argv so it can be picked
	// by anything expecting it in uppercase.
	if (!process.argv.includes('--ROOTPATH') && values['rootpath']) process.argv.push('--ROOTPATH', values['rootpath']);

	const { setHdbBasePath } = require('../../utility/environment/environmentManager.js');
	if (values['rootpath']) {
		setHdbBasePath(values['rootpath']);
	}

	const { cloneNode } = require('../cloneNode/cloneNode');

	// If HDB_LEADER_URL is set, we are in a clone node scenario.
	// Clone Node will start Harper after cloning is complete. If this node is already marked as cloned,
	// it will skip the cloning process and just start Harper.
	cloneNode()
		.then((message) => {
			if (message) {
				console.log(message);
			}
		})
		.catch((error) => {
			if (error) {
				console.error(error);
			}
			process.exit(1);
		});
} else {
	const { harper } = require('../../bin/cli');

	harper()
		.then((message) => {
			if (message) {
				console.log(message);
			}
			// Intentionally not calling `process.exit(0);` so if a CLI
			// command resulted in a long-running process (aka `run`),
			// it continues to run.
		})
		.catch((error) => {
			if (error) {
				console.error(error);
			}
			process.exit(1);
		});
}
