// Core names the product from the nearest package.json above its packageUtils.js. In the repository
// that is harper's; in @harperfast/harper-pro it is pro's manifest, so these tests read the package as
// pro/build-tools/proPackage.mts lays it out. A shipped manifest nearer core (e.g. dist/package.json)
// would silently rebrand Harper Pro as "Harper".
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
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

	it('is not shadowed by a package.json the published core resolves first', function () {
		this.timeout(60_000);
		const [{ files }] = JSON.parse(
			execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
				cwd: pkg,
				encoding: 'utf8',
				timeout: 55_000,
				shell: process.platform === 'win32',
			})
		);
		const lookupPath = ['dist/utility/package.json', 'dist/package.json', 'utility/package.json'];
		assert.deepStrictEqual(
			files.map(({ path }) => path).filter((path) => lookupPath.includes(path)),
			[]
		);
	});
});
