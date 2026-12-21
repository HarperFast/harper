import assert from 'node:assert';
import { cloneRootEntries, flatCopiedRoots, withInstalledRollbackVersion } from '#src/pro/cloneNode/configEntries';

const plain = (value) => JSON.parse(JSON.stringify(value));

describe('clone root entries', () => {
	const leader = {
		'http': { port: 9926 },
		'replication': { hostname: 'leader' },
		'cloned': true,
		'clustering': { nodeName: 'leader', tls: { certificate: '/leader/cert.pem' } },
		'node_hostname': 'leader',
		'operationsApi_network': { domainSocket: '/leader/hdb/operations-server' },
		'clustering_tls': { certificate: '/leader/cert.pem' },
		'deployed-app': {
			package: 'HarperFast/application-template',
			install: { command: 'npm ci', timeout: 60000 },
			urlPath: 'app',
			isolated: true,
		},
		'payload-app': { urlPath: 'payload', host: 'app.example.com' },
		'prometheus_exporter': { package: 'prometheus-exporter' },
		'myExporter': { port: 9999, package: 'my-exporter' },
		'rest': true,
		'studio': { navigation: [{ label: 'Docs' }] },
	};

	it('copies every root that is not a Harper section verbatim', () => {
		const entries = plain(cloneRootEntries(structuredClone(leader), {}));

		assert.deepStrictEqual(entries, {
			'deployed-app': leader['deployed-app'],
			'payload-app': leader['payload-app'],
			'prometheus_exporter': leader.prometheus_exporter,
			'myExporter': leader.myExporter,
			'rest': true,
			'studio': leader.studio,
		});
	});

	it("does not copy the leader's rollbackVersion, in any shape, by either path", () => {
		for (const rollbackVersion of ['5.4', 5.4, { version: '5.4' }]) {
			const held = { ...structuredClone(leader), rollbackVersion };
			assert.strictEqual(Object.hasOwn(cloneRootEntries(held, {}), 'rollbackVersion'), false);
			assert.strictEqual(Object.hasOwn(flatCopiedRoots(held), 'rollbackVersion'), false);
			assert.strictEqual(
				cloneRootEntries(held, { rollbackVersion: '5.3' }).rollbackVersion,
				'5.3',
				"the clone's own stays"
			);
		}
	});

	it("keeps the rollbackVersion this node's install wrote, under the leader's entries", () => {
		const held = { ...structuredClone(leader), rollbackVersion: '5.2' };
		for (const installed of ['5.4', 5.4, { typo: '5.4' }, null]) {
			const local = withInstalledRollbackVersion({ rest: false }, { rootPath: '/clone', rollbackVersion: installed });
			assert.deepStrictEqual(plain(local), plain({ rest: false, rollbackVersion: installed }));
			assert.deepStrictEqual(plain(cloneRootEntries(held, local).rollbackVersion), plain(installed));
		}
		assert.strictEqual(
			withInstalledRollbackVersion({ rollbackVersion: '5.3' }, { rollbackVersion: '5.4' }).rollbackVersion,
			'5.3',
			'the file this node had before the install wins'
		);
		for (const installed of [undefined, null, { rootPath: '/clone' }]) {
			const local = withInstalledRollbackVersion(undefined, installed);
			assert.deepStrictEqual(local, {});
			assert.strictEqual(Object.hasOwn(cloneRootEntries(held, local), 'rollbackVersion'), false);
		}
	});

	it('leaves Harper sections, flat params at the root and roots with excluded params to the flat path', () => {
		assert.deepStrictEqual(Object.keys(flatCopiedRoots(leader)), [
			'http',
			'replication',
			'cloned',
			'clustering',
			'node_hostname',
			'operationsApi_network',
			'clustering_tls',
		]);
	});

	it("drops a package naming the leader's components directory and keeps the rest", () => {
		const entries = cloneRootEntries(
			{
				local: { package: '/home/harper/hdb/components/local', urlPath: 'local' },
				packageOnly: { package: '/home/harper/hdb/components/packageOnly' },
			},
			{}
		);

		assert.deepStrictEqual(plain(entries), { local: { urlPath: 'local' } });
	});

	it("lays this node's entry over the leader's key by key", () => {
		const entries = cloneRootEntries(
			{ app: { package: 'app', install: { command: 'npm ci' }, isolated: true, files: ['a', 'b'] } },
			{ app: { port: 9000, install: { timeout: 5 }, isolated: false, files: ['c'] }, extra: { package: 'extra' } }
		);

		assert.deepStrictEqual(plain(entries), {
			app: { package: 'app', install: { command: 'npm ci', timeout: 5 }, isolated: false, files: ['c'], port: 9000 },
			extra: { package: 'extra' },
		});
	});

	it("keeps this node's false, null and scalar values over the leader's", () => {
		const entries = cloneRootEntries(
			{ rest: { lastModified: true }, app: { package: 'app', urlPath: 'app' } },
			{ rest: false, app: { urlPath: null } }
		);

		assert.deepStrictEqual(plain(entries), { rest: false, app: { package: 'app', urlPath: null } });
	});

	it("replaces the leader's models block whole, and an empty one clears it", () => {
		const leaderModels = { models: { generative: { primary: { backend: 'openai', apiKey: '${KEY}' } } } };

		const replaced = cloneRootEntries(leaderModels, {
			models: { generative: { primary: { backend: 'ollama', host: 'http://localhost:11434' } } },
		});
		const cleared = cloneRootEntries(leaderModels, { models: {} });

		assert.deepStrictEqual(plain(replaced).models, {
			generative: { primary: { backend: 'ollama', host: 'http://localhost:11434' } },
		});
		assert.deepStrictEqual(plain(cleared).models, {});
	});

	it('carries a __proto__ root as an own key without touching any prototype', () => {
		const entries = cloneRootEntries(
			JSON.parse('{"__proto__": {"package": "x"}}'),
			JSON.parse('{"__proto__": {"port": 1}}')
		);

		assert.ok(Object.hasOwn(entries, '__proto__'));
		assert.deepStrictEqual({ ...entries.__proto__ }, { package: 'x', port: 1 });
		assert.strictEqual({}.package, undefined);
	});

	it('does not modify its inputs', () => {
		const leaderConfig = structuredClone(leader);
		const localConfig = { 'deployed-app': { urlPath: 'local' } };

		cloneRootEntries(leaderConfig, localConfig);

		assert.deepStrictEqual(leaderConfig, leader);
		assert.deepStrictEqual(localConfig, { 'deployed-app': { urlPath: 'local' } });
	});
});
