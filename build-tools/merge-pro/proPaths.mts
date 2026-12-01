// Path tokens in harper-pro's shell commands (package scripts, workflow steps) were relative to the
// harper-pro root; they run from this repository's root now. A token whose first segment is one of
// harper-pro's top-level entries moves under pro/, core/… drops its prefix, and dist/… follows the one
// build (core at dist/, pro at dist/pro/). The manifests stay at the root: there is one lockfile, and the
// root package.json is the one npm reads.
import { proToMerged } from './relocate.mts';

const rootFiles = new Set(['package.json', 'package-lock.json']);

/** One path, possibly a glob. */
export function mapPath(path: string, proEntries: Set<string>): string {
	if (path.startsWith('./')) return './' + mapPath(path.slice(2), proEntries);
	const first = path.split('/')[0];
	if (first === 'core' || first === 'dist') {
		const trailing = path.endsWith('/') ? '/' : '';
		const moved = proToMerged(path.replace(/\/$/, ''));
		return moved === '.' ? './' : moved + trailing;
	}
	if (rootFiles.has(path)) return path;
	return proEntries.has(first) ? `pro/${path}` : path;
}

const workspace = /(\$\{\{\s*github\.workspace\s*\}\}|\$GITHUB_WORKSPACE|\$\{GITHUB_WORKSPACE\})\/([^\s'"`;&|)]+)/g;
const token = /(^|[\s='"(])((?:\.\/)?[A-Za-z0-9_.@!*?{}()[\]-]+(?:\/[A-Za-z0-9_.@!*?{}()[\]$-]*)*)(?=$|[\s'")|;&])/g;

/** Every path token in a command, plus `npm run <script>` for harper-pro's scripts → `npm run pro:<script>`. */
export function mapCommand(command: string, proEntries: Set<string>, proScripts: Set<string>) {
	const scripts = command.replace(/\bnpm run ([\w:.-]+)/g, (match, name) =>
		proScripts.has(name) ? `npm run pro:${name}` : match
	);
	const paths = scripts.replace(token, (match, lead, path) => {
		if (path.startsWith('pro:') || !(path.includes('/') || (path.includes('.') && proEntries.has(path)))) {
			return match;
		}
		return lead + mapPath(path, proEntries);
	});
	return paths.replace(workspace, (_match, prefix, path) => `${prefix}/${mapPath(path, proEntries)}`);
}
