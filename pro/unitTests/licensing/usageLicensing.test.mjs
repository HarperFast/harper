import assert from 'node:assert';
import { mock } from 'node:test';
import { databases, getDatabases, table } from '#src/resources/databases';
import { systemSchema } from '#js/utility/systemSchema';
import { universalHeaders } from '#src/server/http';
import { transaction } from '#src/resources/transaction';
import {
	getActiveLicense,
	getUsageLicenses,
	installUsageLicense,
	recordUsage,
	start,
} from '#src/pro/licensing/usageLicensing';
import { otherPrivateKey, publicKey, signLicense } from './signLicense.mjs';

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
const LAST_YEAR = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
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

	describe('signed licenses', () => {
		const signedPayload = (id, properties = {}) => ({ id, expiration: NEXT_YEAR, ...UNLIMITED, ...properties });

		async function installSigned(id, properties) {
			licenseIds.push(id);
			const license = signLicense(signedPayload(id, properties));
			await installUsageLicense(license, publicKey);
			return license;
		}

		async function reportedLicenses(params) {
			const licenses = [];
			for await (const license of getUsageLicenses(params, publicKey)) licenses.push(license);
			return licenses;
		}

		async function addReads(id, count) {
			const context = {};
			await transaction(context, async () => {
				(await databases.system.hdb_license.update(id, context)).addTo('usedReads', count);
			});
		}

		it('stores the signed license at install', async () => {
			const license = await installSigned('signed', { reads: 10 });
			assert.equal((await databases.system.hdb_license.get('signed')).license, license);
			assert.equal((await getActiveLicense(publicKey))?.reads, 10);
		});

		it('reads the signed limits, region and expiration when the stored fields say otherwise', async () => {
			await start({ region: 'east' });
			await installSigned('signed', { reads: 10, region: 'east' });
			await databases.system.hdb_license.patch('signed', { reads: -1, region: 'west', expiration: LAST_YEAR });

			const active = await getActiveLicense(publicKey);
			assert.equal(active?.id, 'signed');
			assert.equal(active.reads, 10);
			assert.equal(active.region, 'east');
			assert.equal(active.expiration, NEXT_YEAR);

			const [reported] = await reportedLicenses({ region: 'east' });
			assert.equal(reported.reads, 10);
			assert.equal(reported.expiration, NEXT_YEAR);
			assert.deepStrictEqual(await reportedLicenses({ region: 'west' }), []);
		});

		it('does not select a license whose signed expiration has passed', async () => {
			await installSigned('expired', { expiration: LAST_YEAR });
			await databases.system.hdb_license.patch('expired', { expiration: NEXT_YEAR });
			assert.equal(await getActiveLicense(publicKey), undefined);
			assert.deepStrictEqual(
				(await reportedLicenses()).map((license) => license.expiration),
				[LAST_YEAR]
			);
		});

		it('measures usage against the signed limit', async () => {
			await installSigned('used-up', { reads: 5 });
			await databases.system.hdb_license.patch('used-up', { reads: -1 });
			await addReads('used-up', 5);
			assert.equal(await getActiveLicense(publicKey), undefined);
		});

		it('skips a license whose stored signature does not verify and uses the next one', async () => {
			licenseIds.push('other-key', 'other-id', 'empty', 'not-a-string', 'an-object');
			await databases.system.hdb_license.put('other-key', {
				...signedPayload('other-key'),
				license: signLicense(signedPayload('other-key'), { key: otherPrivateKey }),
			});
			await databases.system.hdb_license.put('other-id', {
				...signedPayload('other-id'),
				license: signLicense(signedPayload('someone-else')),
			});
			await databases.system.hdb_license.put('empty', { ...signedPayload('empty'), license: '' });
			await databases.system.hdb_license.put('not-a-string', { ...signedPayload('not-a-string'), license: 7 });
			await databases.system.hdb_license.put('an-object', {
				...signedPayload('an-object'),
				license: { toString: null },
			});
			assert.equal(await getActiveLicense(publicKey), undefined);
			assert.deepStrictEqual(await reportedLicenses(), []);

			await installSigned('valid');
			assert.equal((await getActiveLicense(publicKey))?.id, 'valid');
			assert.deepStrictEqual(
				(await reportedLicenses()).map((license) => license.id),
				['valid']
			);
		});

		it('reads a license installed before the signed license was stored as it is stored', async () => {
			await installLicense('unsigned', { reads: 10 });
			assert.equal((await getActiveLicense(publicKey))?.reads, 10);
			assert.equal((await reportedLicenses())[0].reads, 10);
		});

		it('reports the signed fields, the counters and the timestamps, without the signed license', async () => {
			await installSigned('reported', { reads: 10 });
			await addReads('reported', 3);
			const stored = await databases.system.hdb_license.get('reported');

			const [reported] = await reportedLicenses();
			assert.deepStrictEqual(reported, {
				...signedPayload('reported', { reads: 10 }),
				usedReads: 3,
				__createdtime__: stored.__createdtime__,
				__updatedtime__: stored.__updatedtime__,
			});
			assert.equal(typeof reported.__createdtime__, 'number');
		});

		describe('installing over an installed license', () => {
			it('stores the signed license and keeps the counters and creation time', async () => {
				await installLicense('upgraded', { reads: 10 });
				await addReads('upgraded', 4);
				const { __createdtime__: createdTime } = await databases.system.hdb_license.get('upgraded');

				const license = signLicense(signedPayload('upgraded', { reads: 10 }));
				await Promise.all([installUsageLicense(license, publicKey), addReads('upgraded', 2)]);
				await addReads('upgraded', 1);

				const stored = await databases.system.hdb_license.get('upgraded');
				assert.equal(stored.license, license);
				assert.equal(stored.usedReads, 7);
				assert.equal(stored.__createdtime__, createdTime);
				assert.equal((await getActiveLicense(publicKey))?.usedReads, 7);
			});

			it('changes nothing when the same license is already stored', async () => {
				const license = await installSigned('same');
				const { __updatedtime__: updatedTime } = await databases.system.hdb_license.get('same');
				await assert.rejects(installUsageLicense(license, publicKey), /already exists/);
				assert.equal((await databases.system.hdb_license.get('same')).__updatedtime__, updatedTime);
			});

			it('keeps the installed license when another one is signed for its id', async () => {
				const license = await installSigned('reissued', { reads: 10 });
				const { __updatedtime__: updatedTime } = await databases.system.hdb_license.get('reissued');
				const otherLicense = signLicense(signedPayload('reissued', { reads: -1 }));

				await assert.rejects(installUsageLicense(otherLicense, publicKey), /already exists/);
				const stored = await databases.system.hdb_license.get('reissued');
				assert.equal(stored.license, license);
				assert.equal(stored.__updatedtime__, updatedTime);
				assert.equal((await getActiveLicense(publicKey))?.reads, 10);
			});

			it('restores stored fields that differ from the signed license', async () => {
				const license = await installSigned('drifted', { reads: 10 });
				await databases.system.hdb_license.patch('drifted', { reads: -1, region: 'west' });
				await installUsageLicense(license, publicKey);
				const stored = await databases.system.hdb_license.get('drifted');
				assert.equal(stored.reads, 10);
				assert.equal(stored.region ?? null, null);
			});

			it('replaces a stored license that does not verify', async () => {
				licenseIds.push('replaced');
				await databases.system.hdb_license.put('replaced', {
					...signedPayload('replaced'),
					license: signLicense(signedPayload('replaced'), { key: otherPrivateKey }),
				});
				assert.equal(await getActiveLicense(publicKey), undefined);
				await installUsageLicense(signLicense(signedPayload('replaced')), publicKey);
				assert.equal((await getActiveLicense(publicKey))?.id, 'replaced');
			});
		});
	});
});
