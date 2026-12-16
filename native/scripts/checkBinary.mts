/**
 * Checks a built `harper.node` for what a prebuilt binary must not carry: V8 C++ symbols (harper's
 * native-addon guard admits Mach-O and PE files unscanned, so this check is the only one), glibc
 * symbol versions above the 2.31 floor, shared libraries beyond the platform's C runtime, and on Linux,
 * exports beyond the Node-API entry points.
 *
 * @example node native/scripts/checkBinary.mts linux-x64-glibc native/build/Release/harper.node
 */
import { TARGETS, type Target } from './targets.mts';
import { isV8Symbol } from './v8Symbols.mts';
import { spawnSync } from 'node:child_process';

const GLIBC_FLOOR = [2, 31];
const NODE_API_EXPORTS = new Set(['napi_register_module_v1', 'node_api_module_get_api_version_v1']);

const [target, binary] = process.argv.slice(2) as [Target, string];
if (!TARGETS.includes(target) || !binary) {
	throw new Error(`usage: checkBinary.mts <${TARGETS.join('|')}> <harper.node>`);
}

function run(command: string, args: string[]): string {
	const child = spawnSync(command, [...args, binary], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 120_000 });
	if (child.error || child.status !== 0) {
		throw new Error(`${command} ${args.join(' ')} failed: ${child.error?.message ?? child.stderr}`);
	}
	return child.stdout;
}

const problems: string[] = [];
const [platform, , libc] = target.split('-');

if (platform === 'linux') {
	const symbols = run('readelf', ['--dyn-syms', '-W']).split('\n');
	const undefinedV8 = symbols.filter((line) => / UND /.test(line) && isV8Symbol(line.trim().split(/\s+/)[7] ?? ''));
	problems.push(...undefinedV8.map((line) => `undefined V8 symbol: ${line.trim()}`));
	for (const line of symbols) {
		const [, , , , bind, visibility, section, name] = line.trim().split(/\s+/);
		if (
			/^(GLOBAL|WEAK)$/.test(bind ?? '') &&
			visibility === 'DEFAULT' &&
			section !== 'UND' &&
			!NODE_API_EXPORTS.has(name!)
		) {
			problems.push(`exports ${name}`);
		}
	}
	const versions = run('readelf', ['-V', '-W']);
	for (const [, major, minor] of versions.matchAll(/GLIBC_(\d+)\.(\d+)/g)) {
		if (Number(major) > GLIBC_FLOOR[0] || (Number(major) === GLIBC_FLOOR[0] && Number(minor) > GLIBC_FLOOR[1])) {
			problems.push(`needs GLIBC_${major}.${minor}, above the ${GLIBC_FLOOR.join('.')} floor`);
		}
	}
	for (const [library] of versions.matchAll(/\b(?:GLIBCXX|CXXABI)_[\d.]+/g)) {
		problems.push(`needs the shared C++ runtime (${library})`);
	}
	const allowed =
		libc === 'musl'
			? [/^libc\.musl-[\w-]+\.so\.1$/]
			: [/^libc\.so\.6$/, /^libm\.so\.6$/, /^libpthread\.so\.0$/, /^libdl\.so\.2$/, /^ld-linux-[\w-]+\.so\.\d$/];
	for (const [, library] of run('readelf', ['-d', '-W']).matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)) {
		if (!allowed.some((pattern) => pattern.test(library))) {
			problems.push(`links ${library}`);
		}
	}
} else if (platform === 'darwin') {
	const undefinedV8 = run('nm', ['-u'])
		.split('\n')
		.filter((name) => isV8Symbol(name.trim()));
	problems.push(...undefinedV8.map((name) => `undefined V8 symbol: ${name}`));
	const allowed = new Set(['/usr/lib/libc++.1.dylib', '/usr/lib/libSystem.B.dylib']);
	for (const line of run('otool', ['-L']).split('\n').slice(1)) {
		const library = line.trim().split(' (')[0];
		if (library && !allowed.has(library)) {
			problems.push(`links ${library}`);
		}
	}
} else {
	const dumpbin = process.env.DUMPBIN || 'dumpbin';
	const imports = run(dumpbin, ['/nologo', '/imports']);
	problems.push(
		...imports
			.split('\n')
			.filter((line) => /v8@@/.test(line))
			.map((line) => `imports V8 symbol: ${line.trim()}`)
	);
	for (const line of run(dumpbin, ['/nologo', '/dependents']).split('\n')) {
		const library = line.trim();
		if (/^(vcruntime|msvcp|api-ms-win-crt|libc\+\+)/i.test(library)) {
			problems.push(`links ${library}`);
		}
	}
}

if (problems.length) {
	throw new Error(`${binary} (${target}):\n  ${problems.join('\n  ')}`);
}
console.log(
	`${binary} (${target}): no V8 symbols, no shared libraries beyond the C runtime${platform === 'linux' ? ', no exports beyond Node-API' : ''}`
);
