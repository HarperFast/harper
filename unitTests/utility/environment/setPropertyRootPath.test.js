'use strict';

const assert = require('node:assert');
const env = require('#src/utility/environment/environmentManager');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS, HDB_SETTINGS_NAMES } = require('#src/utility/hdbTerms');

describe('environmentManager setProperty() of the root path', function () {
	let originalRoot;

	beforeEach(function () {
		originalRoot = env.getHdbBasePath();
	});

	afterEach(function () {
		// a clear dropped mocha.init's override; it is recorded again against the configured root, not the cleared one
		configUtils.updateConfigObject(CONFIG_PARAMS.ROOTPATH, originalRoot);
		env.setProperty(HDB_SETTINGS_NAMES.HDB_ROOT_KEY, originalRoot);
	});

	for (const alias of [HDB_SETTINGS_NAMES.HDB_ROOT_KEY, CONFIG_PARAMS.ROOTPATH, 'ROOTPATH']) {
		it(`moves getHdbBasePath() and the configured root together when set as ${alias}`, function () {
			env.setProperty(alias, '/harper-root-by-alias');
			assert.strictEqual(env.getHdbBasePath(), '/harper-root-by-alias');
			assert.strictEqual(env.get(CONFIG_PARAMS.ROOTPATH), '/harper-root-by-alias');
		});
	}

	it('clears getHdbBasePath() with the configured root, whichever alias clears it', function () {
		for (const alias of [HDB_SETTINGS_NAMES.HDB_ROOT_KEY, CONFIG_PARAMS.ROOTPATH]) {
			env.setProperty(alias, '/harper-root-to-clear');
			env.setProperty(alias, undefined);
			assert.strictEqual(env.getHdbBasePath(), undefined, alias);
			assert.strictEqual(env.get(CONFIG_PARAMS.ROOTPATH), undefined, alias);
		}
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
