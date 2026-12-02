'use strict';

const assert = require('node:assert');
const { join } = require('node:path');
const { PACKAGE_ROOT, defaultConfigFile, delegatedEntry } = require('../../utility/packageUtils.js');

describe('packageUtils distribution hooks', () => {
	let saved;
	beforeEach(() => {
		saved = process.env.HARPER_DEFAULT_CONFIG_FILE;
		delete process.env.HARPER_DEFAULT_CONFIG_FILE;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.HARPER_DEFAULT_CONFIG_FILE;
		else process.env.HARPER_DEFAULT_CONFIG_FILE = saved;
	});

	it('reads the default config template from static/ unless a distribution names its own', () => {
		assert.strictEqual(defaultConfigFile({ name: 'harper' }), join(PACKAGE_ROOT, 'static', 'defaultConfig.yaml'));
		const declared = { harper: { defaultConfig: 'distribution/static/defaultConfig.yaml' } };
		assert.strictEqual(defaultConfigFile(declared), join(PACKAGE_ROOT, 'distribution', 'static', 'defaultConfig.yaml'));
		// The entry's setting outranks the manifest's.
		process.env.HARPER_DEFAULT_CONFIG_FILE = '@/somewhere/defaultConfig.yaml';
		assert.strictEqual(defaultConfigFile(declared), join(PACKAGE_ROOT, 'somewhere', 'defaultConfig.yaml'));
		process.env.HARPER_DEFAULT_CONFIG_FILE = '/absolute/defaultConfig.yaml';
		assert.strictEqual(defaultConfigFile(), '/absolute/defaultConfig.yaml');
	});

	it('delegates to an entry only when the package manifest names one', () => {
		assert.strictEqual(delegatedEntry({ name: 'harper' }), undefined);
		const entry = 'dist/distribution/bin/harper.js';
		assert.strictEqual(delegatedEntry({ harper: { entry } }), join(PACKAGE_ROOT, entry));
	});
});
