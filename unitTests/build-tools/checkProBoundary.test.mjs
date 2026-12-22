import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundaryViolations } from '../../build-tools/check-pro-boundary.mts';
import { forbiddenPackFiles } from '../../build-tools/check-harper-pack.mts';
import { fileReferences } from '../../build-tools/moduleSpecifiers.mts';

// Built at run time so this file's own source does not read as a registration of a pro component.
const PRO_ROOT = '@' + '/pro/';
const PRO_DIST = 'dist/' + 'pro/';

describe('pro boundary check', () => {
	let repo;
	const write = (files) => {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(repo, path)), { recursive: true });
			writeFileSync(join(repo, path), text);
		}
		return Object.keys(files);
	};

	beforeEach(() => {
		repo = mkdtempSync(join(tmpdir(), 'pro-boundary-'));
	});
	afterEach(() => rmSync(repo, { recursive: true, force: true }));

	it('passes pro importing core, core importing core, and the runtime registration made inside pro', () => {
		const files = write({
			'utility/a.ts': "export const a = 1;\nimport { b } from './b.ts';\n",
			'utility/b.ts': 'export const b = 2;\n',
			'pro/replication/x.ts': "import { a } from '../../utility/a.ts';\n",
			'pro/bin/harper.js': `process.env.HARPER_BUILTIN_COMPONENTS = 'replication=${PRO_ROOT}replication/x.js';\n`,
			'components/notes.ts':
				"// a registration such as name=@/dist/x.js resolves against PACKAGE_ROOT\nconst a = 'see @/pro/ docs';\n",
			'security/jsLoader.ts': "const aliases = ['harper', '@harperfast/harper-pro'];\n",
			'tsconfig.json': '{ "include": ["utility/**/*", "security/**/*", "*.ts", "[foo/*.ts"], "exclude": ["pro/**"] }\n',
			'package.json': '{ "name": "harper", "files": ["utility", "dist"], "workspaces": ["pro"] }\n',
		});
		assert.deepStrictEqual(boundaryViolations(repo, files), []);
	});

	it('fails each kind of edge from outside pro/ into pro/', () => {
		const files = write({
			'pro/replication/x.ts': 'export const x = 1;\n',
			'unitTests/static.test.js': "import { x } from '../pro/replication/x.ts';\n",
			'unitTests/type.test.ts': "import type { X } from '../pro/replication/x.ts';\n",
			'unitTests/export.ts': "export * from '../pro/replication/x.ts';\n",
			'unitTests/require.js': "const x = require('../pro/replication/x.js');\n",
			'unitTests/resolve.js': "const path = require.resolve('../pro/replication/x.js');\n",
			'unitTests/dynamic.mjs': "await import('../pro/replication/x.js');\n",
			'unitTests/url.mjs': "const url = new URL('../pro/replication/x.js', import.meta.url);\n",
			'unitTests/reference.ts': '/// <reference path="../pro/types.d.ts" />\n',
			'unitTests/package.mjs': "import pro from '@harperfast/harper-pro';\n",
			'unitTests/subpath.mjs': "import { x } from '@harperfast/harper-pro/dist/replication/x.js';\n",
			'components/register.ts': `process.env.HARPER_BUILTIN_COMPONENTS += ',replication=${PRO_ROOT}replication/x.ts';\n`,
			'components/identifier.ts': `const plugin = { packageIdentifier: '${PRO_ROOT}waf/waf.js' };\n`,
			'components/spaced.ts': `const list = 'waf = ${PRO_ROOT}waf/waf.js';\n`,
			'bin/launch.ts': `const entry = join(PACKAGE_ROOT, '${PRO_DIST}bin/harper.js');\n`,
			'components/dotted.ts': "const list = 'waf=" + '@' + "/./pro/waf/waf.js';\n",
			'components/template.ts': 'const list = `${name}=' + PRO_ROOT + 'waf/waf.js`;\n',
			'unitTests/metaResolve.mjs': "const url = import.meta.resolve('../pro/replication/x.js');\n",
			'unitTests/alias.mjs': "import { x } from '#src/pro/replication/x';\n",
			'components/shipped.ts': `const list = 'replication=@/${PRO_DIST}replication/replicator.js';\n`,
			'unitTests/build.mjs': `import { x } from '../${PRO_DIST}replication/x.js';\n`,
			'unitTests/bareUrl.mjs':
				"const url = new URL('../pro/README.md', import.meta.url);\nconst other = new URL('pro/README.md', import.meta.url);\n",
			'build-tools/tsconfig.json': '{ "include": ["../p*/*.ts"] }\n',
			'tsconfig.json': '{ "include": ["utility/**/*", "pro/replication/**/*"] }\n',
			'unitTests/tsconfig.json': '{ "include": ["../**/*"] }\n',
			'package.json':
				'{ "name": "harper", "imports": { "#pro/*": "./pro/*" }, "files": ["pro"], "devDependencies": { "@harperfast/harper-pro": "file:pro" }, ' +
				`"harper": { "entry": "${PRO_DIST}bin/harper.js", "defaultConfig": "pro/static/defaultConfig.yaml" } }\n`,
		});
		const violations = boundaryViolations(repo, files);
		for (const file of [
			'unitTests/static.test.js',
			'unitTests/type.test.ts',
			'unitTests/export.ts',
			'unitTests/require.js',
			'unitTests/resolve.js',
			'unitTests/dynamic.mjs',
			'unitTests/url.mjs',
			'unitTests/reference.ts',
			'unitTests/package.mjs',
			'unitTests/subpath.mjs',
			'components/register.ts',
			'components/identifier.ts',
			'components/spaced.ts',
			'components/dotted.ts',
			'bin/launch.ts',
			'components/template.ts',
			'unitTests/metaResolve.mjs',
			'unitTests/alias.mjs',
			'components/shipped.ts',
			'unitTests/build.mjs',
			'unitTests/bareUrl.mjs',
			'build-tools/tsconfig.json',
			'tsconfig.json',
			'unitTests/tsconfig.json',
		]) {
			assert.ok(
				violations.some((violation) => violation.startsWith(`${file}:`)),
				`${file} is reported: ${violations.join('\n')}`
			);
		}
		assert.ok(violations.includes('package.json: imports names ./pro/*'));
		assert.ok(violations.includes('package.json: files names pro'));
		assert.ok(violations.includes('package.json: devDependencies names @harperfast/harper-pro'));
		assert.ok(violations.includes(`package.json: harper names ${PRO_DIST}bin/harper.js`));
		assert.ok(violations.includes('package.json: harper names pro/static/defaultConfig.yaml'));
	});

	it('ignores the merge tooling', () => {
		const files = write({
			'build-tools/merge-pro/overlay/build/pro/build-tools/proPackage.mts': "import '../../../../../../pro/x.ts';\n",
			'build-tools/merge-pro/steps.mts': `const note = 'name=${PRO_ROOT}x.js';\n`,
		});
		assert.deepStrictEqual(boundaryViolations(repo, files), []);
	});

	it('reports computed static module and URL operands without passing them to the relocator', () => {
		const sources = {
			'load.mjs': "await import(('./' + 'pro/') + 'x.js');",
			'load.cjs': "require('./' + 'pro/x.js');",
			'resolve.cjs': "require.resolve(('./pro/x.js'));",
			'resolve.mjs': 'import.meta.resolve(`./` + `pro/x.js`);',
			'url.mjs': "new URL('pro/' + 'x.js', import.meta.url);",
			'allowed.mjs': "await import('./' + 'core.js'); await import('./' + process.env.MODULE);",
		};
		assert.deepStrictEqual(
			boundaryViolations(repo, write(sources)).map((finding) => finding.split(':')[0]),
			Object.keys(sources).slice(0, -1)
		);
		assert.deepStrictEqual(fileReferences(sources['load.mjs'], 'load.mjs'), []);
	});
});

describe('harper package contents check', () => {
	it("reports native/'s sources and any addon outside node_modules, which the platform packages carry", () => {
		assert.deepStrictEqual(
			forbiddenPackFiles([
				'native/src/uws/binding.cpp',
				'native/binding.gyp',
				'native/build/Release/harper.node',
				'dist/harper.node',
				'dist/native/lib/uws.js',
				'utility/native/notes.md',
				'node_modules/lmdb/build/Release/lmdb.node',
			]),
			['native/src/uws/binding.cpp', 'native/binding.gyp', 'native/build/Release/harper.node', 'dist/harper.node']
		);
	});

	it('reports pro sources, pro build output and a pro archive', () => {
		const nested = [
			'node_modules/@harperfast/harper-pro',
			'node_modules/fixture/node_modules/@harperfast/harper-pro/package.json',
		];
		assert.deepStrictEqual(
			forbiddenPackFiles([
				'dist/index.js',
				'pro/replication/replicator.ts',
				`${PRO_DIST}replication/replicator.js`,
				'harperfast-harper-pro-5.5.0.tgz',
				'utility/pro/notes.md',
				'dist/production.js',
				'node_modules/@harperfast/harper-proxy/package.json',
				...nested,
			]),
			[
				'pro/replication/replicator.ts',
				`${PRO_DIST}replication/replicator.js`,
				'harperfast-harper-pro-5.5.0.tgz',
				...nested,
			]
		);
	});

	it('checks the extracted tree selected by --packed and rejects invalid arguments', () => {
		const directory = mkdtempSync(join(tmpdir(), 'harper-packed-'));
		const checker = fileURLToPath(new URL('../../build-tools/check-harper-pack.mts', import.meta.url));
		const run = (...args) => spawnSync(process.execPath, [checker, ...args], { encoding: 'utf8', timeout: 10_000 });
		try {
			const nested = join(directory, 'node_modules', '@harperfast', 'harper-pro');
			mkdirSync(nested, { recursive: true });
			writeFileSync(join(nested, 'package.json'), '{}');
			const result = run('--packed', directory);
			assert.strictEqual(result.status, 1, result.stderr);
			assert.match(result.stderr, /node_modules\/@harperfast\/harper-pro\/package\.json/);
			for (const args of [['--pack', directory], ['--packed'], ['--packed', directory, 'extra']]) {
				const invalid = run(...args);
				assert.strictEqual(invalid.status, 1, invalid.stderr);
				assert.match(invalid.stderr, /Usage: check-harper-pack\.mts/);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
