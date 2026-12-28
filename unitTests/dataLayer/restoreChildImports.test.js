'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { childExecArgv } = require('#src/dataLayer/restoreChildRunner');

function serverModulesLoadedBy(specifier) {
	const result = spawnSync(
		process.execPath,
		[
			...childExecArgv(process.execArgv),
			path.join(__dirname, 'fixtures', 'restoreChildImports-fixture.cjs'),
			specifier,
		],
		{ encoding: 'utf8', timeout: 110000 }
	);
	assert.strictEqual(result.status, 0, `${result.error ?? result.signal ?? ''}\n${result.stderr}`);
	const reported = result.stdout.match(/^loaded:(.*)$/m);
	assert.ok(reported, `no loaded: line\n${result.stdout}\n${result.stderr}`);
	return JSON.parse(reported[1]);
}

describe('restore child imports', function () {
	this.timeout(120000);

	it('do not load the HTTP server', function () {
		assert.deepStrictEqual(serverModulesLoadedBy('#src/dataLayer/restoreChildCommands'), []);
	});

	it('would report the HTTP server loaded', function () {
		assert.deepStrictEqual(serverModulesLoadedBy('#src/server/itc/serverHandlers'), [
			'server/itc/serverHandlers',
			'server/http',
			'components/componentLoader',
		]);
	});
});
