/**
 * `<platform>-<arch>`, plus `-<libc>` on Linux: each names the platform package
 * `platformPackageName()` in `src/loadBinding.ts` looks for on that platform.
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

export const BINDING_FILENAME = 'uws.node';

interface FacadeManifest {
	name: string;
	version: string;
	[field: string]: unknown;
}

/** The manifest of the platform package that carries `target`'s binding. */
export function platformManifest(target: Target, facade: FacadeManifest, gitHead?: string) {
	const [platform, arch, libc] = target.split('-');
	return {
		name: `${facade.name}-${target}`,
		version: facade.version,
		description: `The ${target} binding for ${facade.name}`,
		license: facade.license,
		homepage: facade.homepage,
		repository: facade.repository,
		main: `./${BINDING_FILENAME}`,
		files: [BINDING_FILENAME, 'NOTICE'],
		engines: facade.engines,
		os: [platform],
		cpu: [arch],
		...(libc ? { libc: [libc] } : {}),
		...(gitHead ? { gitHead } : {}),
	};
}

/** The facade's published manifest: every platform package pinned at its own version. */
export function publishedFacadeManifest(facade: FacadeManifest, gitHead?: string) {
	const { scripts: _scripts, ...published } = facade;
	return {
		...published,
		optionalDependencies: Object.fromEntries(TARGETS.map((target) => [`${facade.name}-${target}`, facade.version])),
		...(gitHead ? { gitHead } : {}),
	};
}
