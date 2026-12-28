import assert from 'node:assert';
import { copyNotHeldReason } from '#src/pro/replication/replicationConnection';

describe('copyNotHeldReason', () => {
	const loaded = { Item: { attributes: [{ name: 'id' }] } };
	const onDisk = () => true;
	const notOnDisk = () => false;

	it('copies a catalog that holds tables, even under the clone hold', () => {
		assert.strictEqual(copyNotHeldReason('data', loaded, loaded, true, onDisk), undefined);
		assert.strictEqual(copyNotHeldReason('data', loaded, undefined, false, onDisk), undefined);
	});

	it('copies the system database whatever its catalog holds', () => {
		assert.strictEqual(copyNotHeldReason('system', undefined, undefined, true, onDisk), undefined);
	});

	it('refuses a worker under the clone hold that has not loaded the restored tables', () => {
		assert.match(copyNotHeldReason('data', undefined, undefined, true, onDisk), /clone restored/);
	});

	it('copies a loaded database that has no tables yet', () => {
		const empty = {};
		assert.strictEqual(copyNotHeldReason('data', empty, empty, false, onDisk), undefined);
	});

	it('refuses a connection that bound no catalog while the database is on disk', () => {
		assert.match(copyNotHeldReason('data', undefined, loaded, false, onDisk), /before the database loaded/);
	});

	it('refuses a connection still bound to an earlier, empty instance of a recreated database', () => {
		assert.match(copyNotHeldReason('data', {}, loaded, false, onDisk), /earlier instance/);
	});

	it('refuses a stale catalog when the live one holds tables, whatever the disk says', () => {
		assert.match(copyNotHeldReason('data', {}, loaded, false, notOnDisk), /earlier instance/);
	});

	it('copies when the database exists neither in the registry nor on disk', () => {
		assert.strictEqual(copyNotHeldReason('data', undefined, undefined, false, notOnDisk), undefined);
		assert.strictEqual(copyNotHeldReason('data', {}, undefined, false, notOnDisk), undefined);
	});
});
