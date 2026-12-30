#!/usr/bin/env node
import '../server/threads/nativeAddonGuard.ts';

// Must stay the first import after the native-addon guard — it sizes libuv's thread pool before
// anything below can initialize it.
import './uvThreadPool.ts';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { delegatedEntry, RUNTIME_FILE_EXT, RUNTIME_SRC_ROOT } from '../utility/packageUtils.js';
import { formatCliError } from './cliOptions.ts';
export { formatCliError, wantsTopLevelHelp } from './cliOptions.ts';

export async function harper() {
	const cli = await import('./cli.ts');
	return cli.harper();
}

// A distribution can select its data root before the CLI imports the logger.
async function launch(entry: string | undefined) {
	if (entry && fs.realpathSync(entry) !== path.join(RUNTIME_SRC_ROOT, `bin/harper${RUNTIME_FILE_EXT}`)) {
		createRequire(entry)(entry);
		return;
	}
	return harper();
}

const entryPath =
	process.argv[1] &&
	[process.argv[1], process.argv[1] + RUNTIME_FILE_EXT].find((candidate) => fs.existsSync(candidate));
const isEntry =
	entryPath && fs.realpathSync(entryPath) === path.join(RUNTIME_SRC_ROOT, `bin/harper${RUNTIME_FILE_EXT}`);
const distributionEntry = delegatedEntry();
if (isEntry || distributionEntry) {
	launch(distributionEntry)
		.then((message) => {
			if (message) {
				// console.log is the canonical terminal output for CLI results; logger.notify would
				// print the same message a second time (its Console transport is stdout in CLI mode),
				// so `harper help` and friends were emitted twice.
				console.log(message);
			}
			// Intentionally not calling `process.exit(0);` so if a CLI
			// command resulted in a long running process (aka `run`),
			// it continues to run.
		})
		.catch((error) => {
			if (error) console.error(formatCliError(error));
			process.exit(1);
		});
}
