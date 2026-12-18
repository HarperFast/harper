import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { PACKAGE_ROOT, packageJson } from '../../utility/packageUtils.js';

/**
 * `<platform>-<arch>`, plus `-<libc>` on Linux: each release publishes one `@harperfast/harper-<target>`
 * package carrying that target's `harper.node`.
 */
export const TARGETS = [
	'darwin-arm64',
	'darwin-x64',
	'linux-arm64-glibc',
	'linux-arm64-musl',
	'linux-x64-glibc',
	'linux-x64-musl',
	'win32-x64',
] as const;

export type Target = (typeof TARGETS)[number];

export const ADDON_FILENAME = 'harper.node';

/** The parts of Harper's native code, each one property of `harper.node`'s exports. */
export interface HarperAddon {
	compaction: unknown;
	uws: unknown;
}

export function platformPackageName(target: string): string {
	return `@harperfast/harper-${target}`;
}

function diagnosticReport(): object | undefined {
	// Node 20.13 added excludeNetwork; its type declarations do not name it.
	const reporter = process.report as (NodeJS.ProcessReport & { excludeNetwork?: boolean }) | undefined;
	if (!reporter) {
		return undefined;
	}
	// A report otherwise looks up the peer name of each open socket, which can wait on DNS.
	const excludeNetwork = reporter.excludeNetwork;
	reporter.excludeNetwork = true;
	try {
		return reporter.getReport();
	} finally {
		reporter.excludeNetwork = excludeNetwork;
	}
}

function isMusl(): boolean {
	try {
		return readFileSync('/usr/bin/ldd', 'utf8').includes('musl');
	} catch {
		// Not every image ships /usr/bin/ldd (Docker Hardened Images, distroless).
	}
	const report = diagnosticReport() as
		{ header?: { glibcVersionRuntime?: string }; sharedObjects?: string[] } | undefined;
	if (report?.header?.glibcVersionRuntime) {
		return false;
	}
	if (report?.sharedObjects?.some((file) => file.includes('libc.musl-') || file.includes('ld-musl-'))) {
		return true;
	}
	// musl's ldd prints its version to stderr and exits 1.
	const ldd = spawnSync('ldd', ['--version'], { encoding: 'utf8' });
	return `${ldd.stdout}${ldd.stderr}`.includes('musl');
}

/** The target for a platform and architecture; `musl` is read only on Linux. */
export function targetFor(platform: string, arch: string, musl: boolean): string {
	return `${platform}-${arch}${platform === 'linux' ? (musl ? '-musl' : '-glibc') : ''}`;
}

export function currentTarget(): string {
	return targetFor(process.platform, process.arch, process.platform === 'linux' && isMusl());
}

/**
 * The `harper.node` this Harper loads. A checkout (`native/` beside `package.json`, which no published
 * package carries) loads its own build; an installed package loads its platform package, only at the
 * exact version Harper pins, since resolution can climb to an ancestor `node_modules`.
 */
export function locateAddon(root: string = PACKAGE_ROOT, version: string = packageJson.version): string {
	if (existsSync(join(root, 'native', 'binding.gyp'))) {
		const built = join(root, 'native', 'build', 'Release', ADDON_FILENAME);
		if (!existsSync(built)) {
			throw new Error(`${built} is missing: run npm run build:native`);
		}
		return built;
	}
	const target = currentTarget();
	const name = platformPackageName(target);
	let manifestFile: string;
	try {
		manifestFile = createRequire(join(root, 'package.json')).resolve(`${name}/package.json`);
	} catch {
		throw new Error(
			`${name} is not installed: Harper ${version} publishes native code for ${TARGETS.join(', ')}, ` +
				`and npm skips it on another target or with optional dependencies omitted`
		);
	}
	const found = JSON.parse(readFileSync(manifestFile, 'utf8'));
	if (found.name !== name || found.version !== version) {
		throw new Error(
			`Harper ${version} needs ${name}@${version}, but resolved ${String(found.name)}@${String(found.version)} ` +
				`at ${dirname(manifestFile)}`
		);
	}
	return join(dirname(manifestFile), ADDON_FILENAME);
}

let addon: HarperAddon | undefined;

/** Loads `harper.node` once per thread. */
export function loadAddon(): HarperAddon {
	addon ??= createRequire(join(PACKAGE_ROOT, 'package.json'))(locateAddon());
	return addon!;
}
