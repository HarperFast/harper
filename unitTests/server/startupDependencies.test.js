'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Each of these costs every thread heap (lmdb also a 16 MB native buffer) and is only needed by a
// feature a default server may never use, so the startup modules must not load them.
const DEFERRED_PACKAGES = [
	'lmdb',
	'pkijs',
	'asn1js',
	'easy-ocsp',
	'node-forge',
	'systeminformation',
	'moment',
	'lodash (full build)',
	// the archive restore's own modules, loaded by the request that carries an archive
	'harper:dataLayer/archiveExtraction',
	'harper:dataLayer/archiveExtractionLock',
	'harper:dataLayer/archiveStaging',
	'harper:dataLayer/restoreArchive',
	// and a pull's, loaded by the request that carries a source
	'harper:dataLayer/restorePull',
	'harper:dataLayer/archiveSources/index',
	'harper:dataLayer/archiveSources/url',
	'harper:dataLayer/archiveSources/s3',
	'harper:dataLayer/archiveSources/azure',
	'harper:dataLayer/archiveSources/feed',
	'harper:dataLayer/archiveSources/scope',
	'harper:utility/httpsGet',
	// and an export's, loaded by the request that names a destination
	'harper:dataLayer/backupExport',
	'harper:dataLayer/archiveDestinations/index',
	'harper:dataLayer/archiveDestinations/upload',
	'harper:dataLayer/archiveDestinations/s3',
	'harper:dataLayer/archiveDestinations/azure',
	'@aws-sdk/client-s3',
];

function loadedAtStartup(...extra) {
	const result = spawnSync(process.execPath, [path.join(__dirname, 'startupDependencies-fixture.cjs'), ...extra], {
		encoding: 'utf8',
		timeout: 110000,
	});
	assert.strictEqual(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.slice(result.stdout.lastIndexOf('[')));
}

describe('startup dependencies', function () {
	this.timeout(120000);

	it('do not include packages that are loaded on first use', function () {
		const loaded = loadedAtStartup();
		assert.deepStrictEqual(
			DEFERRED_PACKAGES.filter((name) => loaded.includes(name)),
			[]
		);
	});

	it('would report a pull or export module loaded eagerly', function () {
		// .ts sources load as ES modules, which require.cache does not list: the detection is compiled-only
		if (require.resolve('#src/dataLayer/restorePull').endsWith('.ts')) this.skip();
		const loaded = loadedAtStartup('#src/dataLayer/restorePull', '#src/dataLayer/backupExport');
		for (const name of [
			'harper:dataLayer/restorePull',
			'harper:dataLayer/archiveSources/index',
			'harper:dataLayer/archiveSources/feed',
			'harper:utility/httpsGet',
			'harper:dataLayer/backupExport',
			'harper:dataLayer/archiveDestinations/index',
			'harper:dataLayer/archiveDestinations/upload',
		])
			assert.ok(loaded.includes(name), `${name} is not detected`);
	});
});
