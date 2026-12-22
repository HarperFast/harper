#!/usr/bin/env node
// Fails when code outside pro/ depends on pro/. harper is Apache-2.0 and pro/ is Elastic-2.0; harper
// builds, installs and runs without pro/, and pro reaches core, never the reverse.
//
// Core already loads pro only at runtime: pro's entry (pro/bin/harper.js) appends `name=@/dist/…` to
// HARPER_BUILTIN_COMPONENTS, and core resolves `@/x` against PACKAGE_ROOT. So the check rejects every
// static edge into pro/ (module specifiers, require.resolve, `new URL(…, import.meta.url)`, triple-slash
// paths, import.meta.resolve, the @harperfast/harper-pro package and its subpaths, tsconfig paths, the
// root manifest's entry points and dependencies), and any `@/pro/…` built-in registration made outside
// pro/. String-only concatenations in module and URL operands are checked as well.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative as relativePath, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isScript, isTsconfig, scriptReferences, tsconfigReferences } from './moduleSpecifiers.mts';

const PRO = 'pro';
const PRO_PACKAGE = '@harperfast/harper-pro';
// pro itself, and the merge tooling (whose overlay holds pro files waiting to be copied in, and whose
// prose describes registrations).
const skipped = [`${PRO}/`, 'build-tools/merge-pro/'];

const inPro = (path: string) => path === PRO || path.startsWith(`${PRO}/`);

function lineOf(text: string, offset: number) {
	return text.slice(0, offset).split('\n').length;
}

/** Where `specifier` (from `file`) lands, as a repo-relative POSIX path, or undefined if not a path.
 *  `relative` marks a reference whose bare form is still file-relative (a URL or triple-slash path). */
function pathTarget(repo: string, file: string, specifier: string, relative = false) {
	let absolute: string | undefined;
	if (specifier.startsWith('file:')) {
		try {
			absolute = fileURLToPath(specifier);
		} catch {
			return undefined;
		}
	} else if (isAbsolute(specifier)) {
		absolute = specifier;
	} else if (
		relative ||
		specifier.startsWith('./') ||
		specifier.startsWith('../') ||
		specifier === '.' ||
		specifier === '..'
	) {
		absolute = resolve(repo, dirname(file), specifier);
	} else {
		return undefined;
	}
	return relativePath(repo, absolute).split('\\').join('/');
}

function literals(text: string, fileName: string) {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const found: { text: string; start: number }[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
			found.push({ text: node.text, start: node.getStart(source) });
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

// A HARPER_BUILTIN_COMPONENTS entry (`name=@/…`, comma-separated) or a bare package identifier; the
// loader joins the part after `@` to PACKAGE_ROOT, so `@/./pro/x` is pro too.
const registrations = /(?:^|,|=)\s*@(\/[^,\s]*)/g;
const registersPro = (text: string) =>
	[...text.matchAll(registrations)].some((match) => {
		const path = posix.normalize(match[1]).replace(/^\/+/, '');
		return inPro(path) || /^dist\/pro(?:\/|$)/.test(path);
	});

function scriptViolations(repo: string, file: string, text: string) {
	const out: string[] = [];
	for (const reference of scriptReferences(text, file, { computed: true })) {
		const where = `${file}:${lineOf(text, reference.start)}`;
		if (reference.text === PRO_PACKAGE || reference.text.startsWith(`${PRO_PACKAGE}/`)) {
			out.push(`${where}: imports ${reference.text}`);
			continue;
		}
		// The package's subpath imports map `#src/x` and `#js/x` to the build at dist/x, so `#src/pro/…` is pro.
		if (/^#[\w-]+\/pro(?:\/|$)/.test(reference.text)) {
			out.push(`${where}: imports ${reference.text}, pro's build output`);
			continue;
		}
		const target = pathTarget(
			repo,
			file,
			reference.text,
			reference.kind !== 'module' && !/^[a-z][\w+.-]*:/i.test(reference.text)
		);
		if (target !== undefined && (inPro(target) || /^dist\/pro(?:\/|$)/.test(target))) {
			out.push(`${where}: ${reference.text} resolves to ${target}`);
		}
	}
	for (const literal of literals(text, file)) {
		if (/(?:^|[^\w/.-])dist\/pro(?:\/|$)/.test(literal.text)) {
			out.push(`${file}:${lineOf(text, literal.start)}: names pro's build output (${literal.text})`);
		} else if (registersPro(literal.text)) {
			out.push(`${file}:${lineOf(text, literal.start)}: registers a built-in component from pro/ (${literal.text})`);
		}
	}
	return out;
}

function matchesPro(segment: string) {
	const pattern = segment
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*/g, '[^/]*')
		.replace(/\?/g, '[^/]');
	return new RegExp(`^${pattern}$`).test(PRO);
}

function tsconfigViolations(repo: string, file: string, text: string) {
	const out: string[] = [];
	for (const reference of tsconfigReferences(text, file)) {
		if (reference.key === 'exclude') continue; // excluding pro/ is how a tsconfig keeps off it
		const where = `${file}:${lineOf(text, reference.start)}`;
		if (reference.kind === 'tsconfig-extends' && !reference.text.startsWith('.')) {
			if (reference.text === PRO_PACKAGE || reference.text.startsWith(`${PRO_PACKAGE}/`))
				out.push(`${where}: extends ${reference.text}`);
			continue;
		}
		const target = posix.normalize(posix.join(posix.dirname(file), reference.text));
		const glob = target.search(/[*?{[]/);
		const prefix = glob < 0 ? target : posix.dirname(target.slice(0, glob) + 'x');
		// A glob whose fixed part sits at or above the repo root takes in pro/ if it recurses (`**/*`) or its
		// first segment matches `pro` (`p*/*.ts`).
		const recursive = glob >= 0 && target.includes('**');
		const atRoot = prefix === '.' || prefix === '..' || prefix.startsWith('../');
		if (inPro(prefix) || (atRoot && (recursive || matchesPro(target.split('/')[0])))) {
			out.push(`${where}: ${reference.text} reaches pro/`);
		}
	}
	return out;
}

function* manifestPaths(value: unknown): Generator<string> {
	if (typeof value === 'string') yield value;
	else if (Array.isArray(value)) for (const item of value) yield* manifestPaths(item);
	else if (value && typeof value === 'object') for (const item of Object.values(value)) yield* manifestPaths(item);
}

function manifestViolations(text: string) {
	const manifest = JSON.parse(text);
	const out: string[] = [];
	for (const field of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies', 'overrides']) {
		if (manifest[field]?.[PRO_PACKAGE] !== undefined) out.push(`package.json: ${field} names ${PRO_PACKAGE}`);
	}
	// `harper` holds the entry and configuration template core's bin reads from the manifest.
	for (const field of ['main', 'module', 'types', 'bin', 'exports', 'imports', 'files', 'harper']) {
		for (const path of manifestPaths(manifest[field])) {
			const normalized = posix.normalize(path.replace(/^\.\//, ''));
			if (inPro(normalized) || /^dist\/pro(?:\/|$)/.test(normalized)) out.push(`package.json: ${field} names ${path}`);
		}
	}
	return out;
}

/** Every boundary violation in `files` (repo-relative POSIX paths). */
export function boundaryViolations(repo: string, files: string[]) {
	const out: string[] = [];
	for (const file of files) {
		if (skipped.some((prefix) => file.startsWith(prefix))) continue;
		const path = join(repo, file);
		if (!existsSync(path)) continue;
		if (file === 'package.json') {
			out.push(...manifestViolations(readFileSync(path, 'utf8')));
		} else if (isTsconfig(file)) {
			out.push(...tsconfigViolations(repo, file, readFileSync(path, 'utf8')));
		} else if (isScript(file)) {
			out.push(...scriptViolations(repo, file, readFileSync(path, 'utf8')));
		}
	}
	return out;
}

function repoFiles(repo: string) {
	const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
		cwd: repo,
		encoding: 'utf8',
		maxBuffer: 1 << 30,
	});
	if (git.status !== 0) throw new Error(`git ls-files failed: ${git.stderr}`);
	return git.stdout.split('\0').filter(Boolean);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
	const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const violations = boundaryViolations(repo, repoFiles(repo));
	if (violations.length) {
		console.error(
			`Code outside pro/ must not depend on pro/ (harper is Apache-2.0 and must build and run without it):\n  ${violations.join('\n  ')}`
		);
		process.exitCode = 1;
	} else {
		console.log('pro boundary: no code outside pro/ depends on pro/');
	}
}
