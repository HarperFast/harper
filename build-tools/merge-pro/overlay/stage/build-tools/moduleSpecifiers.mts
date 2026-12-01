// Finds the file-relative path references in a JS/TS source or tsconfig, and moves them between two
// directory layouts. The pro boundary check reads them, and pro/build-tools/stage.ts uses the
// relocation to rebuild the harper-pro layout (core under core/) from this repo's layout (pro under
// pro/). The merge script applied the forward direction once.
import ts from 'typescript';
import { posix } from 'node:path';

export type Reference = {
	start: number;
	end: number;
	text: string;
	kind: 'module' | 'url' | 'reference' | 'tsconfig' | 'tsconfig-extends';
	/** The tsconfig property a path came from. */
	key?: string;
};

const scriptKinds: Record<string, ts.ScriptKind> = {
	'.ts': ts.ScriptKind.TS,
	'.mts': ts.ScriptKind.TS,
	'.cts': ts.ScriptKind.TS,
	'.tsx': ts.ScriptKind.TSX,
	'.js': ts.ScriptKind.JS,
	'.mjs': ts.ScriptKind.JS,
	'.cjs': ts.ScriptKind.JS,
	'.jsx': ts.ScriptKind.JSX,
};

export function isScript(path: string) {
	return posix.extname(path) in scriptKinds;
}

export function isTsconfig(path: string) {
	return /(^|\/)tsconfig[^/]*\.json$/.test(path);
}

function literal(node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
	return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function isImportMeta(node: ts.Node, property: string) {
	return (
		ts.isPropertyAccessExpression(node) &&
		node.name.text === property &&
		ts.isMetaProperty(node.expression) &&
		node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
	);
}

/** Every module specifier (static, dynamic, `require`, `require.resolve`, `import.meta.resolve`),
 *  `new URL(x, import.meta.url)` and `/// <reference path>` in a script. */
export function scriptReferences(text: string, fileName: string): Reference[] {
	const source = ts.createSourceFile(
		fileName,
		text,
		ts.ScriptTarget.Latest,
		true,
		scriptKinds[posix.extname(fileName)] ?? ts.ScriptKind.TS
	);
	const found: Reference[] = [];
	const add = (node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral, kind: Reference['kind']) =>
		found.push({ start: node.getStart(source) + 1, end: node.getEnd() - 1, text: node.text, kind });
	const visit = (node: ts.Node) => {
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
			if (literal(node.moduleSpecifier)) add(node.moduleSpecifier, 'module');
		} else if (ts.isExternalModuleReference(node) && literal(node.expression)) {
			add(node.expression, 'module');
		} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && literal(node.argument.literal)) {
			add(node.argument.literal, 'module');
		} else if (ts.isCallExpression(node) && node.arguments.length > 0 && literal(node.arguments[0])) {
			const callee = node.expression;
			const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
			const isResolve =
				ts.isPropertyAccessExpression(callee) &&
				callee.name.text === 'resolve' &&
				ts.isIdentifier(callee.expression) &&
				callee.expression.text === 'require';
			if (isRequire || isResolve || callee.kind === ts.SyntaxKind.ImportKeyword || isImportMeta(callee, 'resolve')) {
				add(node.arguments[0], 'module');
			}
		} else if (
			ts.isNewExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === 'URL' &&
			node.arguments?.length === 2 &&
			literal(node.arguments[0]) &&
			isImportMeta(node.arguments[1], 'url')
		) {
			add(node.arguments[0], 'url');
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	for (const reference of source.referencedFiles) {
		const raw = text.slice(reference.pos, reference.end);
		const offset = raw.indexOf(reference.fileName);
		if (offset >= 0) {
			found.push({
				start: reference.pos + offset,
				end: reference.pos + offset + reference.fileName.length,
				text: reference.fileName,
				kind: 'reference',
			});
		}
	}
	return found.sort((a, b) => a.start - b.start);
}

const tsconfigPathKeys = new Set(['include', 'exclude', 'files', 'outDir', 'rootDir', 'rootDirs', 'typeRoots', 'path']);

/** Path-valued strings in a tsconfig: `extends`, `include`/`exclude`/`files`, `outDir`, `rootDir(s)`,
 *  `typeRoots`, `references[].path` and `paths` targets. */
export function tsconfigReferences(text: string, fileName: string): Reference[] {
	const source = ts.parseJsonText(fileName, text);
	const found: Reference[] = [];
	const add = (node: ts.Node, kind: Reference['kind'], key: string) => {
		if (ts.isStringLiteral(node))
			found.push({ start: node.getStart(source) + 1, end: node.getEnd() - 1, text: node.text, kind, key });
	};
	const values = (node: ts.Node, kind: Reference['kind'], key: string) => {
		if (ts.isArrayLiteralExpression(node)) node.elements.forEach((element) => add(element, kind, key));
		else add(node, kind, key);
	};
	const visit = (node: ts.Node, parentKey?: string) => {
		if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name)) {
			const key = node.name.text;
			if (key === 'extends') values(node.initializer, 'tsconfig-extends', key);
			else if (tsconfigPathKeys.has(key)) values(node.initializer, 'tsconfig', key);
			else if (parentKey === 'paths') values(node.initializer, 'tsconfig', 'paths');
			else ts.forEachChild(node.initializer, (child) => visit(child, key));
			return;
		}
		ts.forEachChild(node, (child) => visit(child, parentKey));
	};
	visit(source);
	return found.sort((a, b) => a.start - b.start);
}

export function fileReferences(text: string, fileName: string): Reference[] {
	if (isTsconfig(fileName)) return tsconfigReferences(text, fileName);
	if (isScript(fileName)) return scriptReferences(text, fileName);
	return [];
}

/** A reference that names a file relative to the referencing file's directory. Module specifiers and
 *  `extends` must start with `./` or `../` (otherwise they name a package); URL, tsconfig and
 *  triple-slash paths are relative unless absolute or a URL with a scheme. */
export function isRelative(reference: Reference) {
	if (reference.kind === 'module' || reference.kind === 'tsconfig-extends') {
		return (
			reference.text.startsWith('./') ||
			reference.text.startsWith('../') ||
			reference.text === '.' ||
			reference.text === '..'
		);
	}
	return !posix.isAbsolute(reference.text) && !/^[a-z]+:/i.test(reference.text) && !reference.text.startsWith('${');
}

/** Maps a repo-relative POSIX path in the source layout to the destination layout. */
export type LayoutMap = (path: string) => string;

/** The repo path a relative reference points at. Glob tails (`**`, `*`) stay in the result. */
export function referenceTarget(fileName: string, reference: Reference) {
	return posix.normalize(posix.join(posix.dirname(fileName), reference.text));
}

export type Relocation = { reference: Reference; target: string; text: string };

/** Rewrites every relative reference in `text` (a file at `fileName` in the source layout) so it names
 *  the same target once the file and its targets have moved to `map(...)`. A reference that resolves
 *  outside the repo root is left alone. */
export function relocate(text: string, fileName: string, map: LayoutMap) {
	const destination = map(fileName);
	const relocations: Relocation[] = [];
	for (const reference of fileReferences(text, fileName)) {
		if (!isRelative(reference)) continue;
		const target = referenceTarget(fileName, reference);
		if (target === '..' || target.startsWith('../')) continue;
		let moved = posix.relative(posix.dirname(destination), map(target)) || '.';
		// A reference whose target did not move relative to it stays exactly as written.
		if (moved === posix.normalize(reference.text).replace(/\/$/, '') || moved === posix.relative('.', reference.text))
			continue;
		const trailing = reference.text.endsWith('/') && !moved.endsWith('/') ? '/' : '';
		const modular = reference.kind === 'module' || reference.kind === 'url' || reference.kind === 'tsconfig-extends';
		const dotted = reference.text.startsWith('./');
		if (!moved.startsWith('.') && (modular || dotted)) moved = './' + moved;
		moved += trailing;
		if (moved !== reference.text) relocations.push({ reference, target, text: moved });
	}
	let result = text;
	for (const { reference, text: moved } of [...relocations].reverse()) {
		result = result.slice(0, reference.start) + moved + result.slice(reference.end);
	}
	return { text: result, relocations };
}

/** harper-pro checkout layout (core under core/) → this repo's layout (pro under pro/). */
export const proToMerged: LayoutMap = (path) =>
	path === 'core' ? '.' : path.startsWith('core/') ? path.slice('core/'.length) : posix.join('pro', path);

/** This repo's layout → the harper-pro checkout layout pro's build and package expect. */
export const mergedToPro: LayoutMap = (path) =>
	path === 'pro' ? '.' : path.startsWith('pro/') ? path.slice('pro/'.length) : posix.join('core', path);
