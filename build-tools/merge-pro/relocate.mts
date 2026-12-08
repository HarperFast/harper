// Moves harper-pro's path references from its checkout layout (core under core/, build output under
// dist/ with core at dist/core/) to this repository's (core at the root, pro under pro/, one build with
// core at dist/ and pro at dist/pro/). Applied once, by the import-rewrite step.
import { posix } from 'node:path';
import ts from 'typescript';
import { fileReferences, isRelative, type Reference } from './overlay/boundary/build-tools/moduleSpecifiers.mts';

/** A harper-pro repo-relative path, as the same file's path in this repository. */
export function proToMerged(path: string) {
	if (path === 'core') return '.';
	if (path.startsWith('core/')) return path.slice('core/'.length);
	if (path === 'dist/core') return 'dist';
	if (path.startsWith('dist/core/')) return `dist/${path.slice('dist/core/'.length)}`;
	if (path === 'dist') return 'dist'; // the whole build: core and pro
	if (path.startsWith('dist/')) return `dist/pro/${path.slice('dist/'.length)}`;
	return posix.join('pro', path);
}

type Edit = { start: number; end: number; text: string; was: string; target: string };

const isImportMetaUrl = (node: ts.Node) =>
	ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.name.text === 'url';

/** The directory an expression names, as a path relative to the file's own directory: the file's
 *  directory itself (`__dirname`, `import.meta.dirname`, `module.path`, `new URL('.', import.meta.url)
 *  .pathname`, `dirname(fileURLToPath(import.meta.url))`), a `const` bound to one, or `join`/`resolve`
 *  of one with literal segments. Undefined when it is anything else. */
function baseOffset(node: ts.Expression, bases: Map<string, string>): string | undefined {
	if (ts.isParenthesizedExpression(node)) return baseOffset(node.expression, bases);
	if (ts.isIdentifier(node)) return node.text === '__dirname' ? '' : bases.get(node.text);
	if (ts.isPropertyAccessExpression(node)) {
		if (ts.isMetaProperty(node.expression) && node.name.text === 'dirname') return '';
		if (ts.isIdentifier(node.expression) && node.expression.text === 'module' && node.name.text === 'path') return '';
		if (
			node.name.text === 'pathname' &&
			ts.isNewExpression(node.expression) &&
			node.expression.arguments?.length === 2 &&
			ts.isStringLiteral(node.expression.arguments[0]) &&
			node.expression.arguments[0].text === '.' &&
			isImportMetaUrl(node.expression.arguments[1])
		) {
			return '';
		}
		return undefined;
	}
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
		const left = baseOffset(node.left, bases);
		return left !== undefined && left === baseOffset(node.right, bases) ? left : undefined;
	}
	if (ts.isCallExpression(node)) {
		const name = calleeName(node);
		if (name === 'dirname' && node.arguments.length === 1) {
			const inner = node.arguments[0];
			if (
				ts.isCallExpression(inner) &&
				calleeName(inner) === 'fileURLToPath' &&
				inner.arguments.length === 1 &&
				isImportMetaUrl(inner.arguments[0])
			) {
				return '';
			}
		}
		if ((name === 'join' || name === 'resolve') && node.arguments.length >= 1) {
			const base = baseOffset(node.arguments[0], bases);
			const rest = node.arguments.slice(1);
			if (base !== undefined && rest.every((arg) => ts.isStringLiteral(arg))) {
				return posix.join(base, ...rest.map((arg) => (arg as ts.StringLiteral).text));
			}
		}
	}
	return undefined;
}

function calleeName(node: ts.CallExpression) {
	const callee = node.expression;
	return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
}

/** `join(<base>, 'a', 'b', …)` and `resolve(…)` where <base> is a directory known relative to the file
 *  and the rest are literals: the literals name a path relative to that directory. */
function pathJoins(text: string, fileName: string) {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const bases = new Map<string, string>();
	const found: { start: number; end: number; base: string; segments: string[]; quote: string }[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isVariableDeclarationList(node) && node.flags & ts.NodeFlags.Const) {
			for (const declaration of node.declarations) {
				if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
				const offset = baseOffset(declaration.initializer, bases);
				if (offset !== undefined) bases.set(declaration.name.text, offset);
			}
		}
		if (ts.isCallExpression(node) && node.arguments.length >= 2) {
			const name = calleeName(node);
			const base = name === 'join' || name === 'resolve' ? baseOffset(node.arguments[0], bases) : undefined;
			const rest = node.arguments.slice(1);
			if (base !== undefined && rest.every((arg) => ts.isStringLiteral(arg))) {
				const first = rest[0] as ts.StringLiteral;
				found.push({
					start: first.getStart(source),
					end: rest[rest.length - 1].getEnd(),
					base,
					segments: rest.map((arg) => (arg as ts.StringLiteral).text),
					quote: text[first.getStart(source)],
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

/** Literal strings naming a built-in component's module relative to PACKAGE_ROOT (`@/dist/…`). */
function packageRootPaths(text: string, fileName: string) {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const found: { start: number; end: number; text: string }[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isStringLiteralLike(node) && node.text.includes('@/dist/')) {
			found.push({ start: node.getStart(source) + 1, end: node.getEnd() - 1, text: node.text });
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

/** Quoted `#src/…` and `#js/…` specifiers anywhere in a string or template literal: a whole literal handed
 *  to a require made by createRequire, or an import inside code a test passes to `node --eval`. */
function subpathLiterals(text: string, fileName: string) {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const found: { start: number; end: number; text: string }[] = [];
	const quoted = /(['"`])(#(?:src|js)\/[^'"`\s\\$]+)\1/g;
	const visit = (node: ts.Node) => {
		if (
			ts.isStringLiteralLike(node) ||
			ts.isTemplateHead(node) ||
			ts.isTemplateMiddle(node) ||
			ts.isTemplateTail(node)
		) {
			const start = node.getStart(source);
			for (const match of text.slice(start, node.getEnd()).matchAll(quoted)) {
				const at = start + match.index + match[1].length;
				found.push({ start: at, end: at + match[2].length, text: match[2] });
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

/** pro's tests import pro and core build output through the package's `#src/*` and `#js/*` maps, which
 *  are now the root's: `#src/core/x` is `#src/x`, and `#src/x` is `#src/pro/x`. */
function subpathImport(specifier: string) {
	const match = /^#(src|js)\/(.*)$/.exec(specifier);
	if (!match) return undefined;
	const [, map, rest] = match;
	return rest.startsWith('core/') ? `#${map}/${rest.slice('core/'.length)}` : `#${map}/pro/${rest}`;
}

function relativeFrom(fromFile: string, target: string, reference: Reference | undefined, original: string) {
	let moved = posix.relative(posix.dirname(fromFile), target) || '.';
	const trailing = original.endsWith('/') && !moved.endsWith('/') ? '/' : '';
	const modular =
		!reference || reference.kind === 'module' || reference.kind === 'url' || reference.kind === 'tsconfig-extends';
	if (!moved.startsWith('.') && (modular || original.startsWith('./'))) moved = './' + moved;
	return moved + trailing;
}

/** Rewrites every path reference in a harper-pro file (at `proPath` in its own repository) for this
 *  repository's layout. */
export function relocateProFile(text: string, proPath: string) {
	const mergedPath = proToMerged(proPath);
	const edits: Edit[] = [];
	for (const reference of fileReferences(text, proPath)) {
		if (reference.kind === 'module') {
			const moved = subpathImport(reference.text);
			if (moved) {
				edits.push({ start: reference.start, end: reference.end, text: moved, was: reference.text, target: moved });
				continue;
			}
		}
		if (!isRelative(reference)) continue;
		const target = posix.normalize(posix.join(posix.dirname(proPath), reference.text));
		if (target === '..' || target.startsWith('../')) continue;
		// A path into pro's own sources keeps its relative form; only references that cross into core or
		// into the build output move.
		const merged = proToMerged(target);
		const moved = relativeFrom(mergedPath, merged, reference, reference.text);
		if (posix.normalize(moved) === posix.normalize(reference.text)) continue;
		edits.push({ start: reference.start, end: reference.end, text: moved, was: reference.text, target: merged });
	}
	if (/\.[cm]?[jt]s$/.test(proPath)) {
		for (const join of pathJoins(text, proPath)) {
			const base = posix.normalize(posix.join(posix.dirname(proPath), join.base));
			const target = posix.normalize(posix.join(base, ...join.segments));
			if ([base, target].some((path) => path === '..' || path.startsWith('../'))) continue;
			// The base itself moves as its own definition is rewritten (a pro directory stays under pro/).
			const moved = posix.relative(proToMerged(base), proToMerged(target)) || '.';
			if (posix.normalize(moved) === posix.normalize(posix.join(...join.segments))) continue;
			const segments = moved.split('/').map((segment) => `${join.quote}${segment}${join.quote}`);
			edits.push({ start: join.start, end: join.end, text: segments.join(', '), was: join.segments.join('/'), target });
		}
		for (const literal of subpathLiterals(text, proPath)) {
			if (edits.some((edit) => edit.start === literal.start)) continue;
			const moved = subpathImport(literal.text)!;
			edits.push({ ...literal, text: moved, was: literal.text, target: moved });
		}
		for (const literal of packageRootPaths(text, proPath)) {
			const moved = literal.text.replace(/@\/(dist\/[^,'"`\s]*)/g, (_match, path) => `@/${proToMerged(path)}`);
			if (moved !== literal.text) edits.push({ ...literal, text: moved, was: literal.text, target: moved });
		}
	}
	edits.sort((a, b) => a.start - b.start);
	for (let i = 1; i < edits.length; i++) {
		if (edits[i].start < edits[i - 1].end) throw new Error(`${proPath}: overlapping path rewrites; port this step`);
	}
	let result = text;
	for (const edit of [...edits].reverse()) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	return { text: result, edits };
}
