'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { createConfigFile, flattenConfig, initConfig, setConfiguration } = require('#src/config/configUtils');
const { preserveRootConfig, readRootConfig } = require('../rootConfigFixture.js');

const EXPORTER_PACKAGE = 'git+https://github.com/HarperFast/prometheus-exporter.git#semver:v1.2.0';

describe('<component>_package / <component>_port config params', () => {
	describe('createConfigFile', () => {
		let rootPath;
		beforeEach(() => {
			rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'component-entry-params-'));
		});
		afterEach(() => {
			fs.rmSync(rootPath, { recursive: true, force: true });
			initConfig(true);
		});

		// A clone writes the leader's config back exactly this way: flattened, nested objects dropped.
		function writeFlattened(config) {
			const args = { rootpath: rootPath };
			for (const [param, value] of Object.entries(flattenConfig(structuredClone(config)))) {
				if (value === null || typeof value !== 'object' || Array.isArray(value)) args[param] = value;
			}
			createConfigFile(args, true);
			return YAML.parse(fs.readFileSync(path.join(rootPath, 'harper-config.yaml'), 'utf8'));
		}

		it('keeps a component name containing `_` as one root entry', () => {
			const written = writeFlattened({
				'prometheus_exporter': { package: EXPORTER_PACKAGE },
				'my_plugin': { package: 'my-plugin', port: 9999 },
				'status-check': { package: 'status-check' },
			});

			assert.deepStrictEqual(written.prometheus_exporter, { package: EXPORTER_PACKAGE });
			assert.deepStrictEqual(written.my_plugin, { package: 'my-plugin', port: 9999 });
			assert.deepStrictEqual(written['status-check'], { package: 'status-check' });
			assert.strictEqual(written.prometheus, undefined, 'no section named after the first segment');
			assert.strictEqual(written.my, undefined, 'no section named after the first segment');
		});

		it('keeps the case of a component name containing `_`', () => {
			const written = writeFlattened({ My_Exporter: { package: 'my-exporter' } });

			assert.deepStrictEqual(written.My_Exporter, { package: 'my-exporter' });
			assert.strictEqual(written.My, undefined);
		});

		it('still nests registered params that end in _port', () => {
			const written = writeFlattened({ http: { port: 9931 }, operationsApi: { network: { port: 9935 } } });

			assert.strictEqual(written.http.port, 9931);
			assert.strictEqual(written.operationsApi.network.port, 9935);
			assert.strictEqual(written.operationsApi_network, undefined);
		});
	});

	describe('set_configuration', () => {
		preserveRootConfig();

		it('writes a component name containing `_` as one root entry', async () => {
			await setConfiguration({
				operation: 'set_configuration',
				prometheus_exporter_package: EXPORTER_PACKAGE,
				prometheus_exporter_port: 9970,
			});

			const config = readRootConfig();
			assert.deepStrictEqual(config.prometheus_exporter, { package: EXPORTER_PACKAGE, port: 9970 });
			assert.strictEqual(config.prometheus, undefined, 'no section named after the first segment');
		});

		// The reserved-name check judges the whole name, so the write must not land in the reserved section.
		it('writes an underscore name that starts with a reserved name as its own root entry', async () => {
			const studioBefore = readRootConfig().studio;

			await setConfiguration({ operation: 'set_configuration', studio_foo_package: 'foo' });

			const config = readRootConfig();
			assert.deepStrictEqual(config.studio_foo, { package: 'foo' });
			assert.deepStrictEqual(config.studio, studioBefore, 'the reserved studio section is unchanged');
		});
	});
});
