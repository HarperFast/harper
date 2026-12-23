require('../testUtils');
const assert = require('node:assert');
const { isReadOnlyMode, __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const env = require('#src/utility/environment/environmentManager');

describe('HARPER_READONLY', () => {
	let previousEnv;
	let previousSetting;

	before(() => {
		previousEnv = process.env.HARPER_READONLY;
		previousSetting = env.get(CONFIG_PARAMS.STORAGE_READONLY);
		env.setProperty(CONFIG_PARAMS.STORAGE_READONLY, false);
	});

	beforeEach(() => __setReadOnlyModeForTest(undefined));

	after(() => {
		if (previousEnv === undefined) delete process.env.HARPER_READONLY;
		else process.env.HARPER_READONLY = previousEnv;
		env.setProperty(CONFIG_PARAMS.STORAGE_READONLY, previousSetting);
		__setReadOnlyModeForTest(undefined);
	});

	for (const [value, expected] of [
		['false', false],
		['FALSE', false],
		['False', false],
		[' false ', false],
		['0', false],
		[' 0 ', false],
		['', false],
		[' ', false],
		[undefined, false],
		['true', true],
		['TRUE', true],
		['1', true],
	]) {
		it(`${value === undefined ? 'unset' : JSON.stringify(value)} is ${expected ? 'read-only' : 'writable'}`, () => {
			if (value === undefined) delete process.env.HARPER_READONLY;
			else process.env.HARPER_READONLY = value;
			assert.strictEqual(isReadOnlyMode(), expected);
		});
	}

	// whether an explicit false should win over the setting is a separate decision
	it('a false value leaves storage.readOnly in charge', () => {
		process.env.HARPER_READONLY = 'FALSE';
		env.setProperty(CONFIG_PARAMS.STORAGE_READONLY, true);
		try {
			assert.strictEqual(isReadOnlyMode(), true);
		} finally {
			env.setProperty(CONFIG_PARAMS.STORAGE_READONLY, false);
		}
	});
});
