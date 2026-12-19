import assert from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	createCloneStatus,
	leaderOrigin,
	safeStatusText,
	settleFinishedDatabases,
} from '#src/pro/cloneNode/cloneStatus';

const settle = () => sleep(5);

describe('cloneStatus', () => {
	it('keeps only the origin of the leader URL', () => {
		assert.equal(
			leaderOrigin('https://admin:secret@leader.example:9925/path?token=abc'),
			'https://leader.example:9925'
		);
		assert.equal(leaderOrigin('not a url'), undefined);
		assert.equal(leaderOrigin(undefined), undefined);
	});

	it('strips credentials and queries from URLs in text, and bounds it to one line', () => {
		assert.equal(
			safeStatusText('Clone from https://admin:secret@leader:9925/x?token=abc failed\n  (reset)'),
			'Clone from https://leader:9925/x failed (reset)'
		);
		assert.equal(safeStatusText('a'.repeat(2000)).length, 512);
		assert.equal(safeStatusText(undefined), undefined);
	});

	it('writes each transition, in order, with a snapshot the clone cannot later change', async () => {
		const written = [];
		const status = createCloneStatus({
			write: (record) => written.push(record),
			leader: 'http://l:9925',
			startedAt: 1,
		});
		status.update({ step: 'snapshots' });
		await settle();
		status.database('data', { method: 'snapshot', state: 'restoring' });
		await settle();
		status.database('data', { state: 'restored' });
		await status.flush();
		assert.deepEqual(
			written.map((record) => [record.step, record.databases.data?.state]),
			[
				['snapshots', undefined],
				['snapshots', 'restoring'],
				['snapshots', 'restored'],
			]
		);
		assert.equal(written[0].leader, 'http://l:9925');
		assert.equal(written[0].startedAt, 1);
	});

	it('coalesces updates made while a write is in flight, and the last state is the last write', async () => {
		const written = [];
		let release;
		const status = createCloneStatus({
			write: (record) => {
				written.push(record);
				if (written.length === 1) return new Promise((resolve) => (release = resolve));
			},
			startedAt: 1,
		});
		status.update({ step: 'snapshots' });
		await settle();
		status.update({ step: 'applications' });
		status.update({ step: 'joining' });
		status.update({ status: 'Failed', message: 'x' });
		assert.equal(written.length, 1);
		release();
		await status.flush();
		assert.deepEqual(
			written.map((record) => record.status),
			['Cloning', 'Failed']
		);
	});

	it('does not write byte progress at once, and a transition carries it', async () => {
		const written = [];
		const status = createCloneStatus({ write: (record) => written.push(record), startedAt: 1 });
		status.database('data', { method: 'snapshot', state: 'restoring' });
		await settle();
		status.progress('data', 100);
		status.progress('data', 200);
		await settle();
		assert.equal(written.length, 1);
		status.database('data', { state: 'restored' });
		await status.flush();
		assert.equal(written.at(-1).databases.data.bytesReceived, 200);
	});

	it('carries the restore step with byte progress, and clears it when the step ends', async () => {
		const written = [];
		const status = createCloneStatus({ write: (record) => written.push(record), startedAt: 1 });
		status.database('data', { method: 'snapshot', state: 'restoring' });
		status.progress('data', 300, 'checking every row (1000000 done)');
		await status.flush();
		assert.equal(written.at(-1).databases.data.restoreStep, 'checking every row (1000000 done)');
		status.progress('data', 300, undefined);
		await status.flush();
		assert.equal(written.at(-1).databases.data.restoreStep, undefined);
	});

	it('survives a writer that throws, rejects or never settles', async () => {
		const warnings = [];
		for (const write of [
			() => {
				throw new Error('sync');
			},
			() => Promise.reject(new Error('async')),
			() => new Promise(() => {}),
		]) {
			const status = createCloneStatus({ write, startedAt: 1, warn: (message) => warnings.push(message) });
			status.update({ step: 'snapshots' });
			status.update({ status: 'Failed' });
			await status.flush(20);
		}
		assert.equal(warnings.length, 2);
	});

	it('writes again after a writer that threw at once', async () => {
		const written = [];
		let fail = true;
		const status = createCloneStatus({
			write: (record) => {
				if (fail) throw new Error('once');
				written.push(record);
			},
			startedAt: 1,
		});
		status.update({ step: 'snapshots' });
		await status.flush();
		fail = false;
		status.update({ status: 'Complete' });
		await status.flush();
		assert.deepEqual(
			written.map((record) => record.status),
			['Complete']
		);
	});

	it('removes the configured leader URL from text whatever its userinfo holds', () => {
		const leader = 'https://admin:two words@pre@leader.example:9925';
		const status = createCloneStatus({ write() {}, leader, startedAt: 1 });
		status.update({ status: 'Failed', message: `Clone from leader node ${leader} failed` });
		assert.equal(status.record.message, 'Clone from leader node https://leader.example:9925 failed');
		assert.equal(safeStatusText('from https://admin:pre@suffix@leader:9925 x'), 'from https://leader:9925 x');
		status.update({ message: 'no certificate for wss://admin:two words@pre@leader.example:9933' });
		assert.equal(status.record.message, 'no certificate for wss://leader.example:9933');
	});

	it('removes the userinfo of an explicitly configured replication URL', () => {
		const status = createCloneStatus({
			write() {},
			leader: 'https://leader.example:9925',
			otherURLs: ['wss://repl:other secret@leader.example:9933', undefined],
			startedAt: 1,
		});
		status.update({ message: 'could not reach wss://repl:other secret@leader.example:9933' });
		assert.equal(status.record.message, 'could not reach wss://leader.example:9933');
	});

	it('removes a replication userinfo that ends with the leader userinfo', () => {
		const status = createCloneStatus({
			write() {},
			leader: 'https://admin:pw@leader.example:9925',
			otherURLs: ['wss://pre fix@admin:pw@leader.example:9933'],
			startedAt: 1,
		});
		status.update({ message: 'could not reach wss://pre fix@admin:pw@leader.example:9933' });
		assert.equal(status.record.message, 'could not reach wss://leader.example:9933');
	});

	it('removes userinfo from derived URLs when the configured leader host has capitals', () => {
		const leader = 'https://admin:two words@Leader.Example:9925';
		const status = createCloneStatus({ write() {}, leader, startedAt: 1 });
		status.update({ message: 'no certificate for wss://admin:two words@Leader.Example:9933' });
		assert.equal(status.record.message, 'no certificate for wss://Leader.Example:9933');
	});

	it('keeps an @ in a query out of the userinfo it strips', () => {
		assert.equal(safeStatusText('to https://leader:9925?user=a@b now'), 'to https://leader:9925 now');
	});

	it('keeps the omitted-database count across a resume', () => {
		const prior = { status: 'Cloning', leader: 'http://l:9925', databases: {}, databasesOmitted: 5 };
		const resumed = createCloneStatus({ write() {}, leader: 'http://l:9925', startedAt: 1, prior });
		assert.equal(resumed.record.databasesOmitted, 5);
		for (let index = 0; index < 206; index++) resumed.database(`db${index}`, { state: 'copying' });
		assert.equal(resumed.record.databasesOmitted, 6, 'an attempt that enumerates counts its own omissions');
	});

	it('keeps the prior omitted count through a partial report, and replaces it once every database is listed', () => {
		const databases = Object.fromEntries(
			Array.from({ length: 200 }, (_, index) => [`db${index}`, { method: 'copy', state: 'copying' }])
		);
		const prior = { status: 'Cloning', leader: 'http://l:9925', databases, databasesOmitted: 5 };
		const resumed = createCloneStatus({ write() {}, leader: 'http://l:9925', startedAt: 1, prior });
		resumed.database('extra', { state: 'copying' });
		assert.equal(resumed.record.databasesOmitted, 5);
		resumed.listedEveryDatabase();
		assert.equal(resumed.record.databasesOmitted, 1);
	});

	it('settles a finished clone: copies done when verified, unvisited entries dropped, no restore step left', () => {
		const databases = {
			a: { method: 'copy', state: 'copying' },
			b: { method: 'snapshot', state: 'waiting', reason: 'busy' },
			c: { method: 'snapshot', state: 'restored', restoreStep: 'checking every row' },
			d: { method: 'snapshot', state: 'restoring' },
		};
		settleFinishedDatabases(databases, true, 9);
		assert.deepEqual(Object.keys(databases).sort(), ['a', 'c']);
		assert.equal(databases.a.state, 'copied');
		assert.equal(databases.a.finishedAt, 9);
		assert.equal(databases.c.restoreStep, undefined);
		const unverified = { a: { method: 'copy', state: 'copying' } };
		settleFinishedDatabases(unverified, false, 9);
		assert.equal(unverified.a.state, 'copying');
	});

	it('strips userinfo whose host the URL parser rewrites', () => {
		for (const leader of [
			'https://admin:pä ss@[::1]:9925',
			'https://admin:İx@Leader.Example:9925',
			'https://u:p@bücher.example:9925',
		]) {
			const status = createCloneStatus({ write() {}, leader, startedAt: 1 });
			const userinfo = leader.slice(8, leader.lastIndexOf('@'));
			status.update({ message: `cannot reach ${leader.replace('https:', 'wss:').replace('9925', '9933')}/x` });
			assert.ok(!status.record.message.includes(userinfo), `${leader} → ${status.record.message}`);
		}
	});

	it('releases the writer when the warning callback throws, and writes again', async () => {
		let calls = 0;
		const status = createCloneStatus({
			write() {
				calls++;
				throw new Error('store closed');
			},
			warn() {
				throw new Error('logger gone');
			},
			startedAt: 1,
		});
		status.update({ step: 'snapshots' });
		await status.flush();
		status.update({ step: 'joining' });
		await status.flush();
		assert.equal(calls, 2);
	});

	it('a resumed attempt keeps its databases from an unfinished record for the same leader', () => {
		const prior = {
			status: 'Cloning',
			leader: 'http://l:9925',
			databases: { data: { method: 'snapshot', state: 'restored' } },
		};
		const resume = (overrides, leader = 'http://l:9925') =>
			createCloneStatus({ write() {}, leader, startedAt: 1, prior: { ...prior, ...overrides } }).record.databases;
		assert.deepEqual(resume({}), prior.databases);
		assert.deepEqual(resume({ status: 'Failed' }), prior.databases);
		assert.deepEqual(resume({ status: 'Complete' }), {});
		const kept = createCloneStatus({
			write() {},
			leader: 'http://l:9925',
			startedAt: 1,
			prior: { ...prior, status: 'Failed', snapshotsSkipped: 'this node uses LMDB' },
		});
		assert.equal(kept.record.snapshotsSkipped, 'this node uses LMDB');
		assert.deepEqual(resume({}, 'http://other:9925'), {});
	});

	it('scrubs reasons and messages, and caps the databases it lists', async () => {
		const status = createCloneStatus({ write() {}, startedAt: 1 });
		status.update({ status: 'Failed', message: 'from http://u:p@l:9925 failed' });
		assert.equal(status.record.message, 'from http://l:9925 failed');
		status.database('data', { reason: 'refused by http://u:p@l:9925/?k=v' });
		assert.equal(status.record.databases.data.reason, 'refused by http://l:9925/');
		for (let index = 0; index < 250; index++) status.database(`db${index}`, { state: 'copying' });
		status.database('db249', { state: 'copied' });
		assert.equal(Object.keys(status.record.databases).length, 200);
		assert.equal(status.record.databasesOmitted, 51);
		await status.flush();
	});
});
