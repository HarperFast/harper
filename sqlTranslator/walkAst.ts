/**
 * Legacy SQL's walk over a statement: every value under `root`, depth first, with no depth limit. A node's children
 * are read only after the caller has seen the node, so a caller may replace them. The parser shares some
 * nodes between two fields (the argument of MEDIAN(x) is both `expression` and `args[0]`), so an object is yielded
 * once, by the first path that reaches it.
 */
export interface AstStep {
	parent: any;
	node: any;
	key: string;
	/** The key under `root` that this step descends from. */
	root: string;
	/** Keys from `root` down to `node`, built when read. */
	readonly path: string[];
}

class Step implements AstStep {
	parent: any;
	node: any;
	key: string;
	root: string;
	up: Step | undefined;

	constructor(parent: any, node: any, key: string, up: Step | undefined) {
		this.parent = parent;
		this.node = node;
		this.key = key;
		this.root = up ? up.root : key;
		this.up = up;
	}

	get path(): string[] {
		const path: string[] = [];
		for (let step: Step | undefined = this; step; step = step.up) path.push(step.key);
		return path.reverse();
	}
}

export function* walkAst(root: any): Generator<AstStep> {
	const seen = new Set<object>();
	const pending: Step[] = [];
	let node = root;
	let current: Step | undefined;
	while (true) {
		if (node !== null && typeof node === 'object') {
			seen.add(node);
			const keys = childKeys(node);
			for (let i = keys.length - 1; i >= 0; i--) pending.push(new Step(node, node[keys[i]], keys[i], current));
		}
		do {
			current = pending.pop();
			if (current === undefined) return;
			node = current.node;
		} while (seen.has(node));
		yield current;
	}
}

function childKeys(node: object): string[] {
	const keys = Object.keys(node);
	if (Array.isArray(node)) return keys;
	if (isArrayLike(node)) {
		const length = keys.indexOf('length');
		if (length > -1) keys.splice(length, 1);
		return keys;
	}
	return keys.sort();
}

function isArrayLike(node: any): boolean {
	const length = node.length;
	return typeof length === 'number' && length > 0 && length - 1 in node;
}
