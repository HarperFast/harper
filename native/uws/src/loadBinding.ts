import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const PACKAGE_NAME = '@harperfast/uws';
const BINDING_FILENAME = 'uws.node';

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

/** The platform package for a platform and architecture; `musl` is read only on Linux. */
export function packageNameFor(platform: string, arch: string, musl: boolean): string {
	const libc = platform === 'linux' ? (musl ? '-musl' : '-glibc') : '';
	return `${PACKAGE_NAME}-${platform}-${arch}${libc}`;
}

/**
 * The name of the optional package that carries this platform's prebuilt binding, for example
 * `@harperfast/uws-linux-x64-glibc`.
 */
export function platformPackageName(): string {
	return packageNameFor(process.platform, process.arch, process.platform === 'linux' && isMusl());
}

function readManifest(file: string): { name?: unknown; version?: unknown } {
	return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * The path of this platform's prebuilt binding: the platform package `packageRoot`'s manifest pins,
 * at exactly that manifest's version. Resolution can climb to an ancestor `node_modules`, so a
 * package of another version is refused rather than loaded beside this facade.
 */
export function locatePlatformBinding(packageRoot: string): string {
	const { version } = readManifest(join(packageRoot, 'package.json'));
	const name = platformPackageName();
	let manifestFile: string;
	try {
		manifestFile = createRequire(join(packageRoot, 'package.json')).resolve(`${name}/package.json`);
	} catch {
		throw new Error(
			`${PACKAGE_NAME}@${version} has no prebuilt binding for ${process.platform}-${process.arch}: ` +
				`${name} is not installed.`
		);
	}
	const found = readManifest(manifestFile);
	if (found.name !== name || found.version !== version) {
		throw new Error(
			`${PACKAGE_NAME}@${version} needs ${name}@${version}, but resolved ${String(found.name)}@${String(found.version)} ` +
				`at ${dirname(manifestFile)}.`
		);
	}
	return join(dirname(manifestFile), BINDING_FILENAME);
}
