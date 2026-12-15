#!/usr/bin/env node
// Fails when the harper npm package would contain a file from pro/ (Elastic-2.0), pro's build output
// (dist/pro/), native/'s sources, or a native addon of its own (harper.node ships in the
// @harperfast/harper-<target> platform packages): from `npm pack --dry-run` of the checkout (the lint
// job), or from an extracted release archive with --packed (build.sh).
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const forbidden = [
	/^pro\//,
	/^native\//,
	/^(?!(?:.*\/)?node_modules\/).*\.node$/,
	/^dist\/pro\//,
	/(?:^|\/)node_modules\/@harperfast\/harper-pro(?:\/|$)/,
	/^harperfast-harper-pro-/,
];

export function forbiddenPackFiles(paths: string[]) {
	return paths.filter((path) => forbidden.some((pattern) => pattern.test(path)));
}

function packFiles(repo: string) {
	const npm = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
		cwd: repo,
		encoding: 'utf8',
		maxBuffer: 1 << 30,
		shell: process.platform === 'win32',
	});
	if (npm.status !== 0) throw new Error(`npm pack --dry-run failed: ${npm.stderr}`);
	// npm 10 and 11 print an array; npm 12 keys the result by package name.
	const parsed = JSON.parse(npm.stdout);
	const result = Array.isArray(parsed) ? parsed[0] : parsed.harper;
	if (result?.name !== 'harper') throw new Error(`expected npm pack to report harper, got ${npm.stdout.slice(0, 200)}`);
	return result.files.map((file: { path: string }) => file.path) as string[];
}

/** Every file under an extracted package directory, as package-relative POSIX paths. */
function packedFiles(directory: string) {
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => !entry.isDirectory())
		.map((entry) => relative(directory, resolve(entry.parentPath, entry.name)).split('\\').join('/'));
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
	const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	// --packed <dir>: judge an extracted release archive (build.sh) rather than a dry run of the checkout.
	const args = process.argv.slice(2);
	const [mode, packed] = args;
	if (args.length && (args.length !== 2 || mode !== '--packed' || !packed?.trim() || packed.startsWith('--')))
		throw new Error('Usage: check-harper-pack.mts [--packed <extracted package dir>]');
	const files = packed ? packedFiles(packed) : packFiles(repo);
	const found = forbiddenPackFiles(files);
	if (found.length) {
		console.error(`The harper package must not contain pro/ or native/ files:\n  ${found.join('\n  ')}`);
		process.exitCode = 1;
	} else {
		console.log(`harper package: ${files.length} files, none from pro/ or native/`);
	}
}
