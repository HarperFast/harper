'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const {
	createConfigFile,
	flattenConfig,
	initConfig,
	setConfiguration,
	stageInstallConfig,
} = require('#src/config/configUtils');
const { applyRootConfigEffect } = require('#src/components/rootConfigPublication');
const { preserveRootConfig, readRootConfig, setRootConfigEntry } = require('../rootConfigFixture.js');

const EXPORTER_PACKAGE = 'git+https://github.com/HarperFast/prometheus-exporter.git#semver:v1.2.0';

describe('<component>_package / <component>_port config params', () => {
	describe('createConfigFile', () => {
		let rootPath;
		beforeEach(() => {
			rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'component-entry-params-'));
		});
		afterEach(() => {
			if (rootPath) fs.rmSync(rootPath, { recursive: true, force: true });
			initConfig(true);
		});

		// Flat params as createConfigFile receives them: nested objects dropped.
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

		it("nests a component's network port under the component", () => {
			const written = writeFlattened({
				'my-app': { package: 'my-app', network: { port: 9000 } },
				'my_app': { package: 'my-app', network: { port: 9001 } },
			});

			assert.deepStrictEqual(written['my-app'], { package: 'my-app', network: { port: 9000 } });
			assert.deepStrictEqual(written.my_app, { package: 'my-app', network: { port: 9001 } });
			assert.strictEqual(written['my-app_network'], undefined);
			assert.strictEqual(written.my_app_network, undefined);
		});

		it("nests a component's network port written before its package or port", () => {
			const written = writeFlattened({
				'my-app': { network: { port: 9000 }, package: 'my-app' },
				'my_app': { network: { port: 9001 }, port: 8080 },
			});

			assert.deepStrictEqual(written['my-app'], { network: { port: 9000 }, package: 'my-app' });
			assert.deepStrictEqual(written.my_app, { network: { port: 9001 }, port: 8080 });
			assert.strictEqual(written['my-app_network'], undefined);
			assert.strictEqual(written.my_app_network, undefined);
		});

		it('never nests a port under a reserved name', () => {
			const written = writeFlattened({ studio: { port: 9002 }, studio_foo: { port: 9003 } });

			assert.deepStrictEqual(written.studio_foo, { port: 9003 });
			assert.strictEqual(written.studio?.foo, undefined);
		});

		it("never nests a port under one of Harper's own sections", () => {
			const written = writeFlattened({ http: { port: 9931 }, http_exporter: { port: 9970 } });

			assert.strictEqual(written.http.port, 9931);
			assert.strictEqual(written.http.exporter, undefined);
			assert.deepStrictEqual(written.http_exporter, { port: 9970 });
		});

		it("nests a port under a package-less entry's settings in an install template, never under Harper's own section", () => {
			const templatePath = path.join(rootPath, 'template.yaml');
			fs.writeFileSync(
				templatePath,
				YAML.stringify({ myapp: { urlPath: 'app', network: { port: 9000 } }, http: { exporter: { host: 'x' } } })
			);

			const staged = stageInstallConfig(
				{ rootpath: rootPath, myapp_network_port: 9001, http_exporter_port: 9970 },
				templatePath
			);

			const config = staged.configDoc.toJSON();
			assert.deepStrictEqual(config.myapp, { urlPath: 'app', network: { port: 9001 } });
			assert.strictEqual(config.myapp_network, undefined);
			assert.deepStrictEqual(config.http.exporter, { host: 'x' });
			assert.deepStrictEqual(config.http_exporter, { port: 9970 });
		});

		it('never nests a port under the models settings or into a root list', () => {
			const templatePath = path.join(rootPath, 'template.yaml');
			fs.writeFileSync(
				templatePath,
				YAML.stringify({ models: { generative: { host: 'x' } }, seqapp: [{ port: 9000 }] })
			);

			const staged = stageInstallConfig(
				{ rootpath: rootPath, models_port: 9000, models_generative_port: 9001, seqapp_0_port: 9002 },
				templatePath
			);

			const config = staged.configDoc.toJSON();
			assert.deepStrictEqual(config.models.generative, { host: 'x' });
			assert.deepStrictEqual(config.models_generative, { port: 9001 });
			assert.deepStrictEqual(config.seqapp, [{ port: 9000 }]);
			assert.deepStrictEqual(config.seqapp_0, { port: 9002 });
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

		it("nests a port under a component's existing entry", async () => {
			await setConfiguration({ operation: 'set_configuration', my_app_package: 'my-app' });
			await setConfiguration({ operation: 'set_configuration', my_app_network_port: 9002 });

			const config = readRootConfig();
			assert.deepStrictEqual(config.my_app, { package: 'my-app', network: { port: 9002 } });
			assert.strictEqual(config.my_app_network, undefined);
		});

		it('nests a port under a component entry a payload deploy left without a package', async () => {
			setRootConfigEntry('myapp', { package: 'my-app', urlPath: 'app', network: { port: 9000 } });
			await applyRootConfigEffect('myapp', { kind: 'unset-package' });
			assert.deepStrictEqual(readRootConfig().myapp, { urlPath: 'app', network: { port: 9000 } });

			await setConfiguration({ operation: 'set_configuration', myapp_network_port: 9001 });

			const config = readRootConfig();
			assert.deepStrictEqual(config.myapp, { urlPath: 'app', network: { port: 9001 } });
			assert.strictEqual(config.myapp_network, undefined);
		});

		it("nests a port under a package-less entry's existing settings at any depth", async () => {
			setRootConfigEntry('myapp', { urlPath: 'app', network: { host: '0.0.0.0' } });
			setRootConfigEntry('my_app', { urlPath: 'app2', admin: { network: { port: 9000 } } });

			await setConfiguration({
				operation: 'set_configuration',
				myapp_network_port: 9001,
				my_app_admin_network_port: 9002,
			});

			const config = readRootConfig();
			assert.deepStrictEqual(config.myapp, { urlPath: 'app', network: { host: '0.0.0.0', port: 9001 } });
			assert.deepStrictEqual(config.my_app, { urlPath: 'app2', admin: { network: { port: 9002 } } });
			assert.strictEqual(config.myapp_network, undefined);
			assert.strictEqual(config.my_app_admin_network, undefined);
		});

		it('writes a port as its own root entry when a package-less entry lacks those settings, or they are not a map', async () => {
			setRootConfigEntry('newapp', { urlPath: 'app' });
			setRootConfigEntry('scalarapp', { network: 9000 });
			setRootConfigEntry('nullapp', { network: null });
			setRootConfigEntry('listapp', { network: [9000] });

			await setConfiguration({
				operation: 'set_configuration',
				newapp_network_port: 9001,
				scalarapp_network_port: 9002,
				nullapp_network_port: 9003,
				listapp_network_port: 9004,
			});

			const config = readRootConfig();
			assert.deepStrictEqual(config.newapp, { urlPath: 'app' });
			assert.deepStrictEqual(config.newapp_network, { port: 9001 });
			assert.deepStrictEqual(config.scalarapp, { network: 9000 });
			assert.deepStrictEqual(config.scalarapp_network, { port: 9002 });
			assert.deepStrictEqual(config.nullapp, { network: null });
			assert.deepStrictEqual(config.nullapp_network, { port: 9003 });
			assert.deepStrictEqual(config.listapp, { network: [9000] });
			assert.deepStrictEqual(config.listapp_network, { port: 9004 });
		});

		it('never nests a port into a component entry nested inside another', async () => {
			setRootConfigEntry('myapp', { urlPath: 'app', child: { package: 'old', network: { port: 9000 } } });

			await setConfiguration({ operation: 'set_configuration', myapp_child_network_port: 9001 });

			const config = readRootConfig();
			assert.deepStrictEqual(config.myapp, { urlPath: 'app', child: { package: 'old', network: { port: 9000 } } });
			assert.deepStrictEqual(config.myapp_child_network, { port: 9001 });
		});

		it("writes a port to a component named with the whole prefix, not into another component's settings", async () => {
			setRootConfigEntry('myapp', { urlPath: 'app', network: { port: 9000 }, admin: { port: 9100 } });
			setRootConfigEntry('myapp_network', { urlPath: 'net', port: 9002 });

			await setConfiguration({ operation: 'set_configuration', myapp_network_port: 9003 });
			await setConfiguration({ operation: 'set_configuration', myapp_admin_package: 'admin', myapp_admin_port: 9101 });

			const config = readRootConfig();
			assert.deepStrictEqual(config.myapp, { urlPath: 'app', network: { port: 9000 }, admin: { port: 9100 } });
			assert.deepStrictEqual(config.myapp_network, { urlPath: 'net', port: 9003 });
			assert.deepStrictEqual(config.myapp_admin, { package: 'admin', port: 9101 });
		});

		it('writes a port-only component as its own root entry, not under a section without a package', async () => {
			setRootConfigEntry('prometheus', { exporter: { package: 'old' } });

			await setConfiguration({
				operation: 'set_configuration',
				http_exporter_port: 9970,
				prometheus_exporter_port: 9971,
			});

			const config = readRootConfig();
			assert.deepStrictEqual(config.http_exporter, { port: 9970 });
			assert.deepStrictEqual(config.prometheus_exporter, { port: 9971 });
			assert.strictEqual(config.http.exporter, undefined, 'the core http section is unchanged');
			assert.deepStrictEqual(config.prometheus, { exporter: { package: 'old' } });
		});

		it('writes an underscore name that starts with a reserved name as its own root entry', async () => {
			setRootConfigEntry('studio', { navigation: [] });

			await setConfiguration({ operation: 'set_configuration', studio_foo_package: 'foo', studio_foo_port: 9003 });

			const config = readRootConfig();
			assert.deepStrictEqual(config.studio_foo, { package: 'foo', port: 9003 });
			assert.deepStrictEqual(config.studio, { navigation: [] }, 'the reserved studio section is unchanged');
		});
	});
	describe('createConfigFile root entries', () => {
		let rootPath;
		let savedSetConfig;
		beforeEach(() => {
			rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'root-entries-'));
			savedSetConfig = process.env.HARPER_SET_CONFIG;
		});
		afterEach(() => {
			if (savedSetConfig === undefined) delete process.env.HARPER_SET_CONFIG;
			else process.env.HARPER_SET_CONFIG = savedSetConfig;
			if (rootPath) fs.rmSync(rootPath, { recursive: true, force: true });
			initConfig(true);
		});

		function write(args, rootEntries) {
			createConfigFile({ rootpath: rootPath, ...args }, true, rootEntries);
			return YAML.parse(fs.readFileSync(path.join(rootPath, 'harper-config.yaml'), 'utf8'));
		}

		it('writes each entry verbatim, keeping case and nested keys', () => {
			const entries = {
				'deployed-app': {
					package: 'HarperFast/application-template',
					install: { command: 'npm ci', timeout: 60000 },
					urlPath: 'app',
					isolated: true,
					credentials: [{ secret: 'GITHUB_TOKEN' }],
				},
				'myExporter': { port: 9999, package: 'my-exporter' },
				'rest': true,
			};

			const written = write({}, structuredClone(entries));

			for (const [name, entry] of Object.entries(entries)) assert.deepStrictEqual(written[name], entry);
			assert.strictEqual(written.myexporter, undefined);
		});

		it('replaces an entry of the same name written from flat params', () => {
			const written = write(
				{ my_app_package: 'old', my_app_port: 9000 },
				{ my_app: { package: 'new', urlPath: 'app' } }
			);

			assert.deepStrictEqual(written.my_app, { package: 'new', urlPath: 'app' });
		});

		it('still applies the env config layers over an entry', () => {
			process.env.HARPER_SET_CONFIG = JSON.stringify({ 'deployed-app': { urlPath: 'from-env' } });

			const written = write({}, { 'deployed-app': { package: 'deployed-app', urlPath: 'from-leader' } });

			assert.deepStrictEqual(written['deployed-app'], { package: 'deployed-app', urlPath: 'from-env' });
		});

		it('refuses a Harper config section or a flat param name without writing the file', () => {
			assert.throws(
				() => write({}, { my_app: { package: 'my-app' }, http: { port: 1 } }),
				/http is Harper's own config/
			);
			assert.throws(() => write({}, { node_hostname: 'leader' }), /node_hostname is Harper's own config/);
			assert.throws(
				() => write({}, { operationsApi_network: { domainSocket: '/leader/socket' } }),
				/operationsApi_network is Harper's own config/
			);
			assert.strictEqual(fs.existsSync(path.join(rootPath, 'harper-config.yaml')), false);
		});
	});
});
