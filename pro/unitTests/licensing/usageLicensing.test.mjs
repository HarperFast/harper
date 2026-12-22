import assert from 'node:assert';
import { mock } from 'node:test';
import { databases, getDatabases, table } from '#src/resources/databases';
import { systemSchema } from '#js/utility/systemSchema';
import { universalHeaders } from '#src/server/http';
import { getActiveLicense, recordUsage, start } from '#src/pro/licensing/usageLicensing';

const UNLIMITED = {
	level: 0,
	reads: -1,
	readBytes: -1,
	writes: -1,
	writeBytes: -1,
	realTimeMessages: -1,
	realTimeBytes: -1,
	cpuTime: -1,
	storage: -1,
};
const NEXT_YEAR = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
const OTHER_HEADER = ['X-Frame-Options', 'DENY'];

function hasUnlicensedHeader() {
	return universalHeaders.some(([name]) => name === 'X-License-Info');
}

async function putLicense(id, properties = {}) {
	await databases.system.hdb_license.put(id, { id, expiration: NEXT_YEAR, ...UNLIMITED, ...properties });
}

describe('usage licensing', () => {
	const licenseIds = [];
	let devMode;

	before(async () => {
		if (!getDatabases().system?.hdb_license) {
			const { hash_attribute: primaryKey, attributes } = systemSchema.hdb_license;
			table({
				table: 'hdb_license',
				database: 'system',
				audit: true,
				attributes: attributes.map((attribute) => {
					const name = attribute.name ?? attribute.attribute;
					return { ...attribute, name, isPrimaryKey: name === primaryKey };
				}),
			});
		}
		// keeps the unlicensed branch from writing its console warning into the test output
		devMode = process.env.DEV_MODE;
		process.env.DEV_MODE = 'true';

		// start() keeps the first timer it arms; a real one would keep changing universalHeaders under later suites
		mock.timers.enable({ apis: ['setInterval'] });
		try {
			await start({ region: undefined });
		} finally {
			mock.timers.reset();
		}
	});

	after(async () => {
		await start({ region: undefined });
		universalHeaders.splice(0, universalHeaders.length);
		if (devMode === undefined) delete process.env.DEV_MODE;
		else process.env.DEV_MODE = devMode;
	});

	beforeEach(async () => {
		await start({ region: undefined });
		universalHeaders.splice(0, universalHeaders.length, OTHER_HEADER);
	});

	afterEach(async () => {
		for (const id of licenseIds.splice(0)) await databases.system.hdb_license.delete(id);
		universalHeaders.splice(0, universalHeaders.length);
	});

	async function installLicense(id, properties) {
		licenseIds.push(id);
		await putLicense(id, properties);
	}

	describe('recordUsage', () => {
		it('adds each metered metric to the active license', async () => {
			await installLicense('metered');
			await recordUsage([
				{ metric: 'db-read', count: 3, mean: 10 },
				{ metric: 'db-write', count: 2, mean: 25 },
				{ metric: 'db-message', count: 4, mean: 5 },
				{ metric: 'cpu-usage', path: 'user', count: 2, mean: 1800 },
				{ metric: 'cpu-usage', path: 'harper', count: 2, mean: 1800 },
				{ metric: 'duration', count: 9, mean: 1 },
			]);
			const license = await databases.system.hdb_license.get('metered');
			assert.equal(license.usedReads, 3);
			assert.equal(license.usedReadBytes, 30);
			assert.equal(license.usedWrites, 2);
			assert.equal(license.usedWriteBytes, 50);
			assert.equal(license.usedRealTimeMessages, 4);
			assert.equal(license.usedRealTimeBytes, 20);
			assert.equal(license.usedCpuTime, 1);
		});

		it('accumulates across calls', async () => {
			await installLicense('accumulating');
			await recordUsage([{ metric: 'db-read', count: 3, mean: 10 }]);
			await recordUsage([{ metric: 'db-read', count: 4, mean: 10 }]);
			const license = await databases.system.hdb_license.get('accumulating');
			assert.equal(license.usedReads, 7);
			assert.equal(license.usedReadBytes, 70);
		});

		it('moves on to the next license once the first is used up', async () => {
			await installLicense('first', { reads: 5 });
			await installLicense('second');
			await recordUsage([{ metric: 'db-read', count: 5, mean: 1 }]);
			await recordUsage([{ metric: 'db-read', count: 2, mean: 1 }]);
			assert.equal((await databases.system.hdb_license.get('first')).usedReads, 5);
			assert.equal((await databases.system.hdb_license.get('second')).usedReads, 2);
		});

		it('moves on to the next license when the next period starts before the first commits', async () => {
			await installLicense('first', { reads: 5 });
			await installLicense('second');
			await Promise.all([
				recordUsage([{ metric: 'db-read', count: 5, mean: 1 }]),
				recordUsage([{ metric: 'db-read', count: 4, mean: 1 }]),
			]);
			assert.equal((await databases.system.hdb_license.get('first')).usedReads, 5);
			assert.equal((await databases.system.hdb_license.get('second')).usedReads, 4);
		});

		it('keeps recording after a period fails', async () => {
			await installLicense('after-failure');
			await assert.rejects(recordUsage(null));
			await recordUsage([{ metric: 'db-read', count: 2, mean: 1 }]);
			assert.equal((await databases.system.hdb_license.get('after-failure')).usedReads, 2);
		});
	});

	describe('unlicensed header', () => {
		it('is added without an active license and removed once one is recorded into', async () => {
			await recordUsage([]);
			assert.equal(hasUnlicensedHeader(), true);
			await recordUsage([]);
			assert.equal(universalHeaders.filter(([name]) => name === 'X-License-Info').length, 1);

			await installLicense('licensed');
			await recordUsage([]);
			assert.equal(hasUnlicensedHeader(), false);
		});

		it('leaves the other universal headers in place', async () => {
			await recordUsage([]);
			assert.ok(universalHeaders.includes(OTHER_HEADER));
			await installLicense('licensed');
			await recordUsage([]);
			assert.ok(universalHeaders.includes(OTHER_HEADER));
		});

		it('returns when the only license is used up', async () => {
			await installLicense('small', { reads: 1 });
			await recordUsage([{ metric: 'db-read', count: 1, mean: 1 }]);
			assert.equal(hasUnlicensedHeader(), false);
			await recordUsage([]);
			assert.equal(hasUnlicensedHeader(), true);
		});
	});

	describe('worker start', () => {
		it('adds the unlicensed header without an active license', async () => {
			await start({ region: undefined });
			assert.equal(hasUnlicensedHeader(), true);
			assert.ok(universalHeaders.includes(OTHER_HEADER));
		});

		it('removes the unlicensed header once a license is active', async () => {
			await start({ region: undefined });
			await installLicense('licensed');
			await start({ region: undefined });
			assert.equal(hasUnlicensedHeader(), false);
			assert.ok(universalHeaders.includes(OTHER_HEADER));
		});
	});

	describe('getActiveLicense region filter', () => {
		it('selects a license with no region when the configured region is null', async () => {
			await start({ region: null });
			await installLicense('regionless');
			assert.equal((await getActiveLicense())?.id, 'regionless');
		});

		it('selects only the configured region', async () => {
			await start({ region: 'east' });
			await installLicense('west-license', { region: 'west' });
			assert.equal(await getActiveLicense(), undefined);
			await installLicense('east-license', { region: 'east' });
			assert.equal((await getActiveLicense())?.id, 'east-license');
		});
	});
});
