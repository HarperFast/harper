'use strict';

const assert = require('node:assert');
const env = require('#src/utility/environment/environmentManager');
const { spawnSync } = require('node:child_process');
const { CONFIG_PARAMS, HDB_SETTINGS_NAMES } = require('#src/utility/hdbTerms');

describe('environmentManager setProperty() of the root path', function () {
	let originalRoot;

	beforeEach(function () {
		originalRoot = env.getHdbBasePath();
	});

	afterEach(function () {
		if (originalRoot) env.setProperty(HDB_SETTINGS_NAMES.HDB_ROOT_KEY, originalRoot);
	});

	for (const alias of [HDB_SETTINGS_NAMES.HDB_ROOT_KEY, CONFIG_PARAMS.ROOTPATH, 'ROOTPATH']) {
		it(`moves getHdbBasePath() and the configured root together when set as ${alias}`, function () {
			env.setProperty(alias, '/harper-root-by-alias');
			assert.strictEqual(env.getHdbBasePath(), '/harper-root-by-alias');
			assert.strictEqual(env.get(CONFIG_PARAMS.ROOTPATH), '/harper-root-by-alias');
		});
	}

	it('clears getHdbBasePath() with the configured root, whichever alias clears it', function () {
		// in a fresh process: a clear here would drop mocha.init's override of the root, which nothing can record again as it was
		// resolved here, so the child loads the module this run does without this run's conditions
		const script = `
			const env = require(${JSON.stringify(require.resolve('#src/utility/environment/environmentManager'))});
			const results = {};
			for (const alias of ['HDB_ROOT', 'rootPath', 'ROOTPATH']) {
				env.setProperty('HDB_ROOT', '/harper-root-to-clear');
				env.setProperty(alias, undefined);
				results[alias] = [env.getHdbBasePath() ?? null, env.get('rootPath') ?? null];
			}
			process.stdout.write(JSON.stringify(results));
		`;
		const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30000 });
		assert.strictEqual(child.status, 0, child.stderr);
		assert.deepStrictEqual(JSON.parse(child.stdout), {
			HDB_ROOT: [null, null],
			rootPath: [null, null],
			ROOTPATH: [null, null],
		});
	});

	it('moves getHdbBasePath() when another process replays the recorded overrides', function () {
		env.setProperty(HDB_SETTINGS_NAMES.HDB_ROOT_KEY, '/harper-root-replayed');
		const overrides = env.getConfigOverrides();
		env.setProperty(HDB_SETTINGS_NAMES.HDB_ROOT_KEY, originalRoot);
		assert.ok(!(HDB_SETTINGS_NAMES.HDB_ROOT_KEY in overrides));
		for (const [name, value] of Object.entries(overrides)) env.setProperty(name, value);
		assert.strictEqual(env.getHdbBasePath(), '/harper-root-replayed');
	});
});
