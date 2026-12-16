import { ADDON_FILENAME, platformPackageName, TARGETS, type Target } from '../lib/addon.ts';

export { TARGETS, type Target };

/** Files a platform package carries beside its package.json. */
export const PLATFORM_FILES = [ADDON_FILENAME, 'LICENSE', 'NOTICE'];

/** The manifest of the platform package that carries `target`'s `harper.node` for Harper `version`. */
export function platformManifest(target: Target, version: string, gitHead?: string) {
	const [platform, arch, libc] = target.split('-');
	return {
		name: platformPackageName(target),
		version,
		description: `Harper's native code for ${target}`,
		license: 'Apache-2.0',
		homepage: 'https://github.com/HarperFast/harper/tree/main/native',
		repository: { type: 'git', url: 'git+https://github.com/HarperFast/harper.git', directory: 'native' },
		main: `./${ADDON_FILENAME}`,
		files: PLATFORM_FILES,
		engines: { node: '^22.18.0 || >=24.0.0' },
		os: [platform],
		cpu: [arch],
		...(libc ? { libc: [libc] } : {}),
		...(gitHead ? { gitHead } : {}),
	};
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
	console.log(TARGETS.join('\n'));
}
