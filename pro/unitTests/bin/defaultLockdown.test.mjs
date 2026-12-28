import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import yaml from 'yaml';

function readTemplate(path) {
	return yaml.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
}

describe('default intrinsic lockdown', () => {
	it('the default config template sets seal-after-load, the same as core', () => {
		const pro = readTemplate('../../static/defaultConfig.yaml');
		const core = readTemplate('../../../static/defaultConfig.yaml');
		assert.strictEqual(pro.applications.lockdown, 'seal-after-load');
		assert.strictEqual(pro.applications.lockdown, core.applications.lockdown);
	});
});
