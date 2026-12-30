/**
 * Installs the platform archive `pack.mts` wrote the way npm lays it out beside an installed Harper,
 * outside the checkout, and checks that it carries only its addon, LICENSE and NOTICE, that Harper's
 * loader finds it there for this machine's target and version, that its addon is the build the tests
 * ran, and that it loads in a fresh process.
 *
 * @example node native/scripts/smokeInstalled.mts native-pack
 */
import { ADDON_FILENAME, locateAddon } from '../lib/addon.ts';
import { PLATFORM_FILES } from './targets.mts';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [source] = process.argv.slice(2);
if (!source) {
	throw new Error('usage: smokeInstalled.mts <directory of the archive>');
}

function check(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

const native = fileURLToPath(new URL('..', import.meta.url));
const archives = readdirSync(source).filter((file) => file.endsWith('.tgz'));
check(archives.length === 1, `expected one archive in ${source}, found ${archives.join(', ') || 'none'}`);
const harper = mkdtempSync(join(tmpdir(), 'harper-native-smoke-'));
try {
	const unpacked = mkdtempSync(join(harper, 'unpack-'));
	// From the archive's own directory: GNU tar reads a drive letter in an archive path as a remote host.
	const tar = spawnSync('tar', ['-xzf', archives[0], '-C', unpacked, '--strip-components=1'], {
		cwd: resolve(source),
		encoding: 'utf8',
	});
	check(tar.status === 0, `tar -xzf ${archives[0]} failed: ${tar.stderr}`);
	const files = readdirSync(unpacked).sort();
	check(
		JSON.stringify(files) === JSON.stringify(['package.json', ...PLATFORM_FILES].sort()),
		`${archives[0]} holds ${files.join(', ')}`
	);
	const { name, version } = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'));
	writeFileSync(join(harper, 'package.json'), JSON.stringify({ name: 'harper', version }));
	mkdirSync(dirname(join(harper, 'node_modules', name)), { recursive: true });
	renameSync(unpacked, join(harper, 'node_modules', name));

	const addon = locateAddon(harper, version);
	check(
		readFileSync(addon).equals(readFileSync(join(native, 'build', 'Release', ADDON_FILENAME))),
		`${addon} is not the checkout's build`
	);
	const load = spawnSync(
		process.execPath,
		[
			'-e',
			'const { uws, compaction } = require(process.argv[1]);' +
				'if (typeof uws.appCreate !== "function" || typeof compaction.createRecordFilter !== "function") process.exit(1)',
			addon,
		],
		{ cwd: harper, encoding: 'utf8', timeout: 60_000 }
	);
	check(load.status === 0, `loading ${addon} failed (${load.status ?? load.signal}): ${load.stderr}`);
	console.log(`${name}@${version} installs beside Harper, is the tested build, and loads`);
} finally {
	rmSync(harper, { recursive: true, force: true });
}
