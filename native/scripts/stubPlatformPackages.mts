/**
 * Adds to a consumer's package.json (created if absent) overrides that point every `@harperfast/harper-<target>` package at a
 * local stub of Harper's version. A packed harper pins them exactly, but npm has them only once that
 * version's release publishes them; until then npm skips them on install and writes a lockfile that
 * `npm ci` refuses. The stubs carry no addon, so Harper there serves HTTP with Node's server.
 *
 * @example node native/scripts/stubPlatformPackages.mts "$RUNNER_TEMP/harper-consumer" 5.5.0
 */
import { platformPackageName, TARGETS } from '../lib/addon.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [directory, version] = process.argv.slice(2);
if (!directory || !version) {
	throw new Error('usage: stubPlatformPackages.mts <consumer directory> <version>');
}
const consumer = resolve(directory);
const overrides: Record<string, string> = {};
for (const target of TARGETS) {
	const name = platformPackageName(target);
	const stub = join(consumer, '.platform-stubs', target);
	mkdirSync(stub, { recursive: true });
	writeFileSync(join(stub, 'package.json'), JSON.stringify({ name, version }));
	overrides[name] = `file:./.platform-stubs/${target}`;
}
const manifestFile = join(consumer, 'package.json');
const manifest = existsSync(manifestFile)
	? JSON.parse(readFileSync(manifestFile, 'utf8'))
	: { name: 'harper-consumer', private: true };
manifest.overrides = { ...manifest.overrides, ...overrides };
writeFileSync(manifestFile, JSON.stringify(manifest));
