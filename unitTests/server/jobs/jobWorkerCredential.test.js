'use strict';

const assert = require('node:assert');
const { join } = require('node:path');
const manageThreads = require('#js/server/threads/manageThreads');
const { startJobWorker } = require('#js/server/jobs/jobRunner');

const FIXTURE = join(__dirname, 'fixtures', 'reportWorkerData.cjs');

describe('a job worker started with transient credentials', function () {
	this.timeout(60000);
	const realStartWorker = manageThreads.startWorker;
	const started = [];

	before(function () {
		// the real spawn, workerData providers included, with a fixture in place of jobProcess
		manageThreads.startWorker = (path, options, startOptions) => {
			const worker = realStartWorker(FIXTURE, options, startOptions);
			started.push({ worker, options });
			return worker;
		};
	});

	after(async function () {
		manageThreads.startWorker = realStartWorker;
		for (const { worker } of started) await worker.terminate();
	});

	function report(worker) {
		return new Promise((resolve, reject) => {
			setTimeout(() => reject(new Error('the worker did not report')), 30000).unref();
			const onMessage = (message) => {
				if (message?.type !== 'reportWorkerData') return;
				worker.off('message', onMessage);
				resolve(message);
			};
			worker.on('message', onMessage);
			worker.once('error', reject);
		});
	}

	it('hands each job only its own, beside the spawn data every worker gets, and keeps it out of its options', async function () {
		const first = startJobWorker('job-a', { source: { type: 'url', url: 'https://a.example/SECRET-A' } });
		const second = startJobWorker('job-b', { source: { type: 'url', url: 'https://b.example/SECRET-B' } });
		const plain = startJobWorker('job-c');
		const [a, b, c] = await Promise.all([report(first), report(second), report(plain)]);
		assert.deepStrictEqual(a.archiveCredential, { source: { type: 'url', url: 'https://a.example/SECRET-A' } });
		assert.deepStrictEqual(b.archiveCredential, { source: { type: 'url', url: 'https://b.example/SECRET-B' } });
		assert.strictEqual(c.archiveCredential, undefined);
		assert.strictEqual(a.processIncarnation, b.processIncarnation);
		assert.ok(a.processIncarnation);
		assert.strictEqual(a.hasConfigOverrides, c.hasConfigOverrides);
		assert.strictEqual(a.name, 'job');
		for (const { options } of started.slice(0, 2)) {
			assert.ok(
				!JSON.stringify(Object.entries(options)).includes('SECRET'),
				'the options a copy reuses hold no credential'
			);
			assert.strictEqual(options.replaceable, false);
		}
		assert.strictEqual(first.replaceable, false);
		assert.strictEqual(plain.replaceable, true);
	});

	it('tells the caller when the worker reports its own work done, and when it exits', async function () {
		const done = { f: 0, g: 0 };
		const first = startJobWorker('job-f', { destination: { type: 's3', key: 'SECRET-F' } }, () => done.f++);
		const second = startJobWorker('job-g', { destination: { type: 's3', key: 'SECRET-G' } }, () => done.g++);
		const [reported] = await Promise.all([report(first), report(second)]);
		assert.deepStrictEqual(reported.archiveCredential, { destination: { type: 's3', key: 'SECRET-F' } });
		assert.deepStrictEqual(done, { f: 0, g: 0 });
		// the worker's report resolves only once main has acted on it
		const acknowledged = new Promise((resolve) =>
			second.on('message', (message) => message?.type === 'workDoneAcknowledged' && resolve(done.g))
		);
		second.postMessage({ type: 'reportJobWorkDone' });
		assert.strictEqual(await acknowledged, 1);
		assert.strictEqual(done.f, 0, "one job's report is not another's");
		await first.terminate();
		assert.strictEqual(done.f, 1);
		await second.terminate();
		assert.strictEqual(done.g, 2);
	});

	it('gives a copy of the worker no credential', async function () {
		const first = startJobWorker('job-d', { source: { type: 'url', url: 'https://d.example/SECRET-D' } });
		await report(first);
		const copy = first.startCopy();
		started.push({ worker: copy });
		assert.strictEqual((await report(copy)).archiveCredential, undefined);
	});
});

describe('a rolling restart of job workers', function () {
	this.timeout(60000);
	const realStartWorker = manageThreads.startWorker;
	const started = [];

	before(function () {
		manageThreads.startWorker = (path, options, startOptions) => {
			const worker = realStartWorker(FIXTURE, options, startOptions);
			started.push(worker);
			return worker;
		};
		manageThreads.setRootComponentsReload(() => {});
	});

	after(async function () {
		manageThreads.startWorker = realStartWorker;
		manageThreads.setRootComponentsReload(undefined);
		for (const worker of started) await worker.terminate();
	});

	it('leaves a credentialed job running rather than re-running it without its credential', async function () {
		const job = startJobWorker('job-e', { source: { type: 'url', url: 'https://e.example/SECRET-E' } });
		await new Promise((resolve) => job.once('online', resolve));
		await manageThreads.restartWorkers('job');
		assert.strictEqual(job.wasShutdown, undefined);
		assert.ok(manageThreads.workers.includes(job));
		assert.strictEqual(started.length, 1);
	});
});
