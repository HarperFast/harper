// Core names the product from the nearest package.json above its packageUtils.js. In the repository
// that is harper's; in @harperfast/harper-pro it is pro's manifest, so these tests read the package as
// pro/build-tools/proPackage.mts lays it out. A shipped manifest nearer core (e.g. dist/package.json)
// would silently rebrand Harper Pro as "Harper".
import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../../build-tools/proPackage.mts';

describe('Harper Pro product name', function () {
	this.timeout(120_000);
	let scratch;
	let pkg;

	before(() => {
		scratch = mkdtempSync(join(tmpdir(), 'harper-pro-package-'));
		pkg = assemble(join(scratch, 'package'));
	});

	after(() => {
		rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
	});

	it('is the PRODUCT_NAME of the packaged core', () => {
		const { PRODUCT_NAME } = createRequire(import.meta.url)(join(pkg, 'dist', 'utility', 'packageUtils.js'));
		assert.strictEqual(PRODUCT_NAME, 'Harper Pro');
	});

	it("names the product in the CLI output of the package's bin", function () {
		this.timeout(30_000);
		const home = join(scratch, 'home');
		const output = execFileSync(process.execPath, [join(pkg, 'dist', 'bin', 'harper.js'), 'help'], {
			encoding: 'utf8',
			env: { ...process.env, HOME: home },
			timeout: 25_000,
		});
		assert.match(output, /harper will simply run Harper Pro \(in the foreground\)/);
	});

	it('preserves the 5.4.2 deprecated bin and provisioning template', () => {
		const reference = process.env.HARPER_ROOTPATH_REFERENCE;
		const template = readFileSync(join(pkg, 'pro/static/defaultConfig.yaml'));
		assert.deepStrictEqual(readFileSync(join(pkg, 'static/defaultConfig.yaml')), template);
		for (const directory of reference ? [pkg, reference] : [pkg]) {
			const output = execFileSync(process.execPath, [join(directory, 'dist/bin/harperdb.js'), 'help'], {
				encoding: 'utf8',
				env: { ...process.env, HOME: join(scratch, 'home') },
				timeout: 25_000,
			});
			assert.match(output, /harperdb.js will be removed in a future release/);
			assert.match(output, /Harper Pro/);
		}
	});

	it('starts Pro through its package directory and when its main is required by path', () => {
		const env = { ...process.env, HOME: join(scratch, 'home') };
		delete env.HARPER_BUILTIN_COMPONENTS;
		delete env.HARPER_DEFAULT_CONFIG_FILE;
		const requireMain = `
			process.argv = [process.execPath, ${JSON.stringify(pkg)}, 'help'];
			require(${JSON.stringify(pkg)});
			const assert = require('node:assert');
			assert.ok(process.env.HARPER_BUILTIN_COMPONENTS.includes('replication='));
			assert.equal(process.env.HARPER_DEFAULT_CONFIG_FILE, undefined);
		`;
		for (const args of [
			[pkg, 'help'],
			['-e', requireMain],
		]) {
			const output = execFileSync(process.execPath, args, { encoding: 'utf8', env, timeout: 25_000 });
			assert.match(output, /harper will simply run Harper Pro \(in the foreground\)/);
		}
	});

	it("hands the package's bin to pro's entry, which registers the built-in components", function () {
		this.timeout(30_000);
		const probe = join(scratch, 'probe.cjs');
		writeFileSync(
			probe,
			"process.on('exit', () => process.stderr.write('BUILTINS=' + process.env.HARPER_BUILTIN_COMPONENTS + '\\n'));\n"
		);
		const env = { ...process.env, HOME: join(scratch, 'home') };
		delete env.HARPER_BUILTIN_COMPONENTS;
		delete env.HARPER_DEFAULT_CONFIG_FILE;
		const registrations = (childEnv) => {
			const result = spawnSync(
				process.execPath,
				['--require', probe, join(pkg, 'dist', 'bin', 'harper.js'), 'version'],
				{
					encoding: 'utf8',
					env: childEnv,
					timeout: 25_000,
				}
			);
			assert.strictEqual(result.status, 0, result.stderr);
			return /^BUILTINS=(.+)$/m.exec(result.stderr)?.[1];
		};
		const current = registrations(env);
		assert.match(current, /^replication=@\/dist\/pro\/replication\/replicator\.js,/);
		const old = current.replaceAll('=@/dist/pro/', ' = @/dist/');
		const custom = 'replication=@/custom/replication.js,example=example-plugin';
		assert.strictEqual(
			registrations({ ...env, HARPER_BUILTIN_COMPONENTS: `${old},${custom}` }),
			`${custom},${current}`
		);
	});

	it("reads pro's configuration template from the manifest, before pro's entry runs", () => {
		const env = { ...process.env };
		delete env.HARPER_DEFAULT_CONFIG_FILE;
		const template = execFileSync(
			process.execPath,
			[
				'-e',
				'process.stdout.write(require(process.argv[1]).defaultConfigFile())',
				join(pkg, 'dist', 'utility', 'packageUtils.js'),
			],
			{ encoding: 'utf8', env }
		);
		assert.strictEqual(template, join(realpathSync(pkg), 'pro', 'static', 'defaultConfig.yaml'));
	});

	it('is not shadowed by a package.json the published core resolves first', function () {
		this.timeout(60_000);
		const packed = JSON.parse(
			execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
				cwd: pkg,
				encoding: 'utf8',
				timeout: 55_000,
				shell: process.platform === 'win32',
			})
		);
		// npm 10 and 11 print an array; npm 12 an object keyed by package name.
		const { files } = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
		const lookupPath = ['dist/utility/package.json', 'dist/package.json', 'utility/package.json'];
		assert.deepStrictEqual(
			files.map(({ path }) => path).filter((path) => lookupPath.includes(path)),
			[]
		);
	});
});
