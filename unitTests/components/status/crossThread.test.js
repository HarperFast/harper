const assert = require('node:assert');
const sinon = require('sinon');
const { CrossThreadStatusCollector, StatusAggregator } = require('#src/components/status/crossThread');
const { ComponentStatusRegistry } = require('#src/components/status/ComponentStatusRegistry');
const itcModule = require('#js/server/threads/itc');
const manageThreadsModule = require('#js/server/threads/manageThreads');
const connectedPorts = global.threads;

describe('CrossThread Module', function () {
	let sendItcEventStub;
	let onMessageByTypeStub;
	let getWorkerIndexStub;

	beforeEach(function () {
		// Stub ITC functions
		sendItcEventStub = sinon.stub(itcModule, 'sendItcEvent').resolves();
		onMessageByTypeStub = sinon.stub(manageThreadsModule, 'onMessageByType');
		getWorkerIndexStub = sinon.stub(manageThreadsModule, 'getWorkerIndex').returns(0);
	});

	afterEach(function () {
		sinon.restore();
	});

	describe('CrossThreadStatusCollector', function () {
		let collector;
		let registry;
		let originalConnectedPorts;

		beforeEach(function () {
			originalConnectedPorts = [...connectedPorts];
			connectedPorts.length = 0;
			collector = new CrossThreadStatusCollector(1000); // 1 second timeout
			registry = new ComponentStatusRegistry();
		});

		afterEach(function () {
			collector.cleanup();
			registry.reset();
			connectedPorts.length = 0;
			connectedPorts.push(...originalConnectedPorts);
		});

		it('should collect status from local thread only when no responses', async function () {
			registry.setStatus('localComp', 'healthy', 'All good');
			// Test with main thread (undefined)
			getWorkerIndexStub.returns(undefined);

			// Simulate no responses from other threads
			onMessageByTypeStub.callsFake(() => {});

			const collected = await collector.collect(registry);

			assert.equal(collected.size, 1);
			assert.ok(collected.has('localComp@main'));
			assert.equal(collected.get('localComp@main').status, 'healthy');
		});

		it('should collect status from multiple threads', async function () {
			this.timeout(5000);
			registry.setStatus('sharedComp', 'healthy', 'Local is healthy');
			// Test with main thread (undefined)
			getWorkerIndexStub.returns(undefined);

			connectedPorts.push({ threadId: 7 }, { threadId: 8 });

			let handler;
			onMessageByTypeStub.callsFake((eventType, responseHandler) => {
				handler = responseHandler;
			});

			let sentinelFired = false;
			const sentinel = new Promise((resolve) =>
				setImmediate(() => {
					sentinelFired = true;
					resolve();
				})
			);

			const collectPromise = collector.collect(registry);
			handler({
				message: {
					requestId: 1,
					threadId: 7,
					workerIndex: 1,
					isMainThread: false,
					statuses: [
						[
							'sharedComp',
							{
								status: 'warning',
								message: 'Worker 1 warning',
								lastChecked: new Date(),
							},
						],
					],
				},
			});
			handler({
				message: {
					requestId: 1,
					threadId: 8,
					workerIndex: 2,
					isMainThread: false,
					statuses: [
						[
							'sharedComp',
							{
								status: 'healthy',
								message: 'Worker 2 healthy',
								lastChecked: new Date(),
							},
						],
					],
				},
			});

			const collected = await collectPromise;
			assert.equal(sentinelFired, false, 'collect() should resolve before the setImmediate sentinel');
			await sentinel;

			assert.equal(collected.size, 3);
			// In test environment with undefined workerIndex, we get main thread
			assert.ok(collected.has('sharedComp@main'));
			assert.ok(collected.has('sharedComp@worker-1'));
			assert.ok(collected.has('sharedComp@worker-2'));
		});

		it('should handle ITC send failure', async function () {
			registry.setStatus('fallbackComp', 'error', 'Local error');
			// Test with main thread (undefined)
			getWorkerIndexStub.returns(undefined);

			// Make sendItcEvent reject
			sendItcEventStub.rejects(new Error('ITC failure'));

			const collected = await collector.collect(registry);

			// Should fallback to local status only
			assert.equal(collected.size, 1);
			// In test environment with undefined workerIndex, we get main thread
			assert.ok(collected.has('fallbackComp@main'));
			assert.equal(collected.get('fallbackComp@main').status, 'error');
		});

		it('labels main-thread statuses as main when threads.count is 0 (setMainIsWorker)', async function () {
			registry.setStatus('zeroWorkerComp', 'healthy', 'Main thread in zero-worker mode');
			getWorkerIndexStub.restore();
			const wasMainWorker = manageThreadsModule.getWorkerIndex() === 0;
			manageThreadsModule.setMainIsWorker(true);

			try {
				assert.equal(manageThreadsModule.getWorkerIndex(), 0);

				const collected = await collector.collect(registry);
				assert.equal(collected.size, 1);
				assert.equal(collected.has('zeroWorkerComp@worker-0'), false);
				assert.ok(collected.has('zeroWorkerComp@main'));
				assert.equal(collected.get('zeroWorkerComp@main').workerIndex, undefined);

				const aggregated = StatusAggregator.aggregate(collected).get('zeroWorkerComp');
				assert.ok(aggregated.lastChecked.main > 0);
				assert.deepEqual(aggregated.lastChecked.workers, {});

				sendItcEventStub.rejects(new Error('ITC failure'));
				const report = await collector.collectReport(registry);
				assert.equal(report.complete, false);
				const fallback = report.statuses;
				assert.equal(fallback.size, 1);
				assert.equal(fallback.has('zeroWorkerComp@worker-0'), false);
				assert.ok(fallback.has('zeroWorkerComp@main'));
				assert.equal(fallback.get('zeroWorkerComp@main').workerIndex, undefined);

				sinon.stub(manageThreadsModule, 'getWorkerIndex').returns(2);
				const workerLocal = collector['getLocalStatusOnly'](registry, false);
				assert.equal(workerLocal.size, 1);
				assert.ok(workerLocal.has('zeroWorkerComp@worker-2'));
				assert.equal(workerLocal.get('zeroWorkerComp@worker-2').workerIndex, 2);
			} finally {
				manageThreadsModule.setMainIsWorker(wasMainWorker);
			}
		});

		it('should handle collection timeout', async function () {
			this.timeout(5000);
			const shortTimeoutCollector = new CrossThreadStatusCollector(50); // Very short timeout
			registry.setStatus('timeoutComp', 'loading', 'Loading...');
			// Test with main thread (undefined)
			getWorkerIndexStub.returns(undefined);

			connectedPorts.push({ threadId: 7 });

			// Never send responses
			onMessageByTypeStub.callsFake(() => {});

			const { statuses: collected, complete } = await shortTimeoutCollector.collectReport(registry);

			// Should only have local status due to timeout
			assert.equal(complete, false);
			assert.equal(collected.size, 1);
			assert.ok(collected.has('timeoutComp@main'));

			shortTimeoutCollector.cleanup();
		});

		it('should complete early when all threads respond', async function () {
			this.timeout(5000);
			registry.setStatus('fastComp', 'healthy', 'Main thread');
			getWorkerIndexStub.returns(0);

			connectedPorts.push({ threadId: 7 }, { threadId: 8 });

			sendItcEventStub.resolves();

			// A long internal timeout here, distinct from the shared collector's 1s timeout, so
			// the pending-state check below can't race the collector's own timeout under a loaded runner
			const earlyCollector = new CrossThreadStatusCollector(60_000);

			let handler;
			onMessageByTypeStub.callsFake((eventType, responseHandler) => {
				handler = responseHandler;
			});

			let settled = false;
			const collectPromise = earlyCollector.collectReport(registry).then((report) => {
				settled = true;
				return report;
			});

			handler({
				message: {
					requestId: 1,
					threadId: 7,
					workerIndex: 1,
					isMainThread: false,
					statuses: [['fastComp', { status: 'healthy' }]],
				},
			});
			await new Promise(setImmediate);
			assert.equal(settled, false, 'collect() must wait for both eligible workers to respond');

			// Second response completes the set
			handler({
				message: {
					requestId: 1,
					threadId: 8,
					workerIndex: 2,
					isMainThread: false,
					statuses: [['fastComp', { status: 'healthy' }]],
				},
			});

			let sentinelFired = false;
			const sentinel = new Promise((resolve) =>
				setImmediate(() => {
					sentinelFired = true;
					resolve();
				})
			);

			const { statuses: collected, complete } = await collectPromise;
			assert.equal(sentinelFired, false, 'collect() should resolve before the setImmediate sentinel');
			await sentinel;

			assert.equal(complete, true);
			assert.equal(collected.size, 3); // local + 2 workers
			earlyCollector.cleanup();
		});

		describe('expectedResponses sizing (connectedPorts-based)', function () {
			it('excludes job workers from ordinary broadcasts', async function () {
				registry.setStatus('poolComp', 'healthy', 'Main thread');
				getWorkerIndexStub.returns(0);

				const httpPortA = { threadId: 7 };
				const httpPortB = { threadId: 8 };
				const jobPort = { threadId: 9, isJobWorker: true };
				connectedPorts.push(httpPortA, httpPortB, jobPort);
				// Restore is the one broadcast that must reach job workers too, but that is now expressed by
				// the caller opting in (broadcastWithStrictAcknowledgement's includeJobWorkers), not by this
				// helper inspecting the message -- see the restore-barrier case in itcUtils.test.js.
				assert.equal(manageThreadsModule.getEligibleBroadcastRecipientThreadIds().size, 2);

				let handler;
				onMessageByTypeStub.callsFake((eventType, h) => {
					handler = h;
				});

				let sentinelFired = false;
				const sentinel = new Promise((resolve) =>
					setImmediate(() => {
						sentinelFired = true;
						resolve();
					})
				);

				const collectPromise = collector.collect(registry);
				handler({
					message: {
						requestId: 1,
						threadId: 7,
						workerIndex: 1,
						isMainThread: false,
						statuses: [['poolComp', { status: 'healthy' }]],
					},
				});
				handler({
					message: {
						requestId: 1,
						threadId: 8,
						workerIndex: 2,
						isMainThread: false,
						statuses: [['poolComp', { status: 'healthy' }]],
					},
				});
				const collected = await collectPromise;
				assert.equal(sentinelFired, false, 'collect() should resolve before the setImmediate sentinel');
				await sentinel;

				assert.equal(collected.size, 3); // local + 2 HTTP workers
				assert.ok(collected.has('poolComp@worker-1'));
				assert.ok(collected.has('poolComp@worker-2'));
			});

			it('keeps overlapping worker generations distinct and waits for each physical responder', async function () {
				registry.setStatus('localComp', 'healthy', 'Main thread');
				getWorkerIndexStub.returns(undefined);
				connectedPorts.push({ threadId: 7 }, { threadId: 8 });

				let handler;
				onMessageByTypeStub.callsFake((eventType, responseHandler) => {
					handler = responseHandler;
				});

				let settled = false;
				const collectPromise = collector.collect(registry).then((collected) => {
					settled = true;
					return collected;
				});
				const oldGenerationResponse = {
					message: {
						requestId: 1,
						threadId: 7,
						workerIndex: 1,
						isMainThread: false,
						statuses: [['poolComp', { status: 'error', lastChecked: new Date(1000) }]],
					},
				};
				handler(oldGenerationResponse);
				handler(oldGenerationResponse);
				await new Promise(setImmediate);
				assert.equal(settled, false, 'a duplicate response must not stand in for the replacement worker');

				handler({
					message: {
						requestId: 1,
						threadId: 8,
						workerIndex: 1,
						isMainThread: false,
						statuses: [['poolComp', { status: 'healthy', lastChecked: new Date(3000) }]],
					},
				});

				const collected = await collectPromise;
				assert.equal(collected.size, 3);
				assert.ok(collected.has('poolComp@worker-1'));
				assert.ok(collected.has('poolComp@worker-1#thread-8'));

				const aggregated = StatusAggregator.aggregate(collected).get('poolComp');
				assert.equal(aggregated.status, 'error');
				assert.equal(aggregated.lastChecked.workers[1], 3000);
				assert.equal(aggregated.abnormalities.get('poolComp@worker-1').status, 'healthy');
			});

			it('resolves immediately with zero eligible responders instead of waiting out the timeout', async function () {
				registry.setStatus('soloComp', 'healthy', 'Main thread');
				getWorkerIndexStub.returns(undefined); // main thread
				assert.equal(manageThreadsModule.getEligibleBroadcastRecipientThreadIds().size, 0);

				let sentinelFired = false;
				const sentinel = new Promise((resolve) =>
					setImmediate(() => {
						sentinelFired = true;
						resolve();
					})
				);

				const collected = await collector.collect(registry);
				assert.equal(sentinelFired, false, 'collect() should resolve immediately, not wait for a phantom responder');
				await sentinel;

				assert.equal(collected.size, 1);
				assert.ok(collected.has('soloComp@main'));
			});

			it('resolves immediately when the only connected ports are job workers', async function () {
				registry.setStatus('jobOnlyComp', 'healthy', 'Main thread');
				getWorkerIndexStub.returns(undefined); // main thread
				connectedPorts.push({ threadId: 7, isJobWorker: true }, { threadId: 8, isJobWorker: true });
				assert.equal(manageThreadsModule.getEligibleBroadcastRecipientThreadIds().size, 0);

				let sentinelFired = false;
				const sentinel = new Promise((resolve) =>
					setImmediate(() => {
						sentinelFired = true;
						resolve();
					})
				);

				const collected = await collector.collect(registry);
				assert.equal(sentinelFired, false, 'collect() should resolve immediately when no non-job port is connected');
				await sentinel;

				assert.equal(collected.size, 1);
				assert.ok(collected.has('jobOnlyComp@main'));
			});
		});

		it('should reuse listener across multiple collections', async function () {
			// First collection
			await collector.collect(registry);
			assert.equal(onMessageByTypeStub.callCount, 1);

			// Second collection - should not attach listener again
			await collector.collect(registry);
			assert.equal(onMessageByTypeStub.callCount, 1);
		});

		it('should properly clean up resources', function () {
			// Set up some pending requests
			collector['awaitingResponses'].set(1, []);
			collector['awaitingResponses'].set(2, []);

			// Set a cleanup timer
			collector['cleanupTimer'] = setTimeout(() => {}, 10000);

			// Call cleanup
			collector.cleanup();

			// Verify everything is cleaned up
			assert.equal(collector['awaitingResponses'].size, 0);
			assert.equal(collector['cleanupTimer'], null);
		});
	});

	describe('StatusAggregator', function () {
		let clock;

		beforeEach(function () {
			clock = sinon.useFakeTimers();
		});

		afterEach(function () {
			clock.restore();
		});

		it('should aggregate single component from single thread', function () {
			const allStatuses = new Map([
				[
					'database@worker-0',
					{
						status: 'healthy',
						lastChecked: new Date(1000),
						message: 'Database running',
					},
				],
			]);

			const aggregated = StatusAggregator.aggregate(allStatuses);

			assert.equal(aggregated.size, 1);
			const aggStatus = aggregated.get('database');
			assert.ok(aggStatus);
			assert.equal(aggStatus.componentName, 'database');
			assert.equal(aggStatus.status, 'healthy');
			assert.equal(aggStatus.latestMessage, undefined); // Healthy messages not included
			assert.equal(aggStatus.lastChecked.workers[0], 1000);
			assert.equal(aggStatus.abnormalities, undefined);
		});

		it('should detect abnormalities when statuses differ', function () {
			const allStatuses = new Map([
				[
					'api@worker-0',
					{
						status: 'healthy',
						lastChecked: new Date(1000),
						message: 'Worker 0 healthy',
					},
				],
				[
					'api@worker-1',
					{
						status: 'error',
						lastChecked: new Date(2000),
						message: 'Connection failed',
						error: 'Timeout',
					},
				],
				[
					'api@worker-2',
					{
						status: 'healthy',
						lastChecked: new Date(3000),
						message: 'Worker 2 healthy',
					},
				],
			]);

			const aggregated = StatusAggregator.aggregate(allStatuses);
			const aggStatus = aggregated.get('api');

			assert.equal(aggStatus.status, 'error'); // Error takes priority
			assert.ok(aggStatus.abnormalities);
			assert.equal(aggStatus.abnormalities.size, 2); // Two healthy threads are abnormal

			// Check abnormality details
			const worker0Abnormality = aggStatus.abnormalities.get('api@worker-0');
			assert.ok(worker0Abnormality);
			assert.equal(worker0Abnormality.status, 'healthy');
			assert.equal(worker0Abnormality.workerIndex, -1); // No workerIndex in input
		});

		it('should prioritize non-healthy messages', function () {
			const allStatuses = new Map([
				[
					'service@worker-0',
					{
						status: 'healthy',
						lastChecked: new Date(3000), // Most recent
						message: 'All systems operational',
					},
				],
				[
					'service@worker-1',
					{
						status: 'warning',
						lastChecked: new Date(2000),
						message: 'High latency detected',
					},
				],
				[
					'service@worker-2',
					{
						status: 'healthy',
						lastChecked: new Date(1000),
						message: 'Running normally',
					},
				],
			]);

			const aggregated = StatusAggregator.aggregate(allStatuses);
			const aggStatus = aggregated.get('service');

			assert.equal(aggStatus.status, 'warning');
			assert.equal(aggStatus.latestMessage, 'High latency detected'); // Non-healthy message preferred
		});

		it('should handle status priority correctly', function () {
			const testCases = [
				{ statuses: ['healthy', 'healthy', 'healthy'], expected: 'healthy' },
				{ statuses: ['healthy', 'unknown', 'healthy'], expected: 'unknown' },
				{ statuses: ['healthy', 'loading', 'unknown'], expected: 'loading' },
				{ statuses: ['healthy', 'warning', 'loading'], expected: 'warning' },
				{ statuses: ['healthy', 'error', 'warning'], expected: 'error' },
			];

			for (const testCase of testCases) {
				const statuses = new Map();
				testCase.statuses.forEach((status, i) => {
					statuses.set(`comp@worker-${i}`, {
						status,
						lastChecked: new Date(i * 1000),
					});
				});

				const aggregated = StatusAggregator.aggregate(statuses);
				const aggStatus = aggregated.get('comp');
				assert.equal(aggStatus.status, testCase.expected);
			}
		});

		it('should handle main thread correctly', function () {
			const allStatuses = new Map([
				[
					'logger@main',
					{
						status: 'healthy',
						lastChecked: new Date(1000),
						message: 'Main thread logger',
					},
				],
				[
					'logger@worker-1',
					{
						status: 'healthy',
						lastChecked: new Date(2000),
						message: 'Worker 1 logger',
					},
				],
			]);

			const aggregated = StatusAggregator.aggregate(allStatuses);
			const aggStatus = aggregated.get('logger');

			assert.equal(aggStatus.lastChecked.main, 1000);
			assert.equal(aggStatus.lastChecked.workers[1], 2000);
		});

		it('should handle worker index in status data', function () {
			const allStatuses = new Map([
				[
					'cache@worker-1',
					{
						status: 'error',
						lastChecked: new Date(1000),
						message: 'Failed',
						workerIndex: 1,
					},
				],
				[
					'cache@worker-2',
					{
						status: 'healthy',
						lastChecked: new Date(2000),
						message: 'OK',
						workerIndex: 2,
					},
				],
			]);

			const aggregated = StatusAggregator.aggregate(allStatuses);
			const aggStatus = aggregated.get('cache');

			// Check abnormalities have correct worker index
			const abnormality = aggStatus.abnormalities.get('cache@worker-2');
			assert.equal(abnormality.workerIndex, 2);
		});

		it('keeps the worst abnormal status when overlapping generations share a public worker label', function () {
			const allStatuses = new Map([
				['service@worker-1', { status: 'healthy', workerIndex: 1 }],
				['service@worker-1#thread-8', { status: 'warning', workerIndex: 1 }],
				['service@worker-2', { status: 'error', workerIndex: 2 }],
			]);

			const aggregated = StatusAggregator.aggregate(allStatuses).get('service');
			assert.equal(aggregated.status, 'error');
			assert.equal(aggregated.abnormalities.size, 1);
			assert.equal(aggregated.abnormalities.get('service@worker-1').status, 'warning');
		});

		it('aggregates scoped component names under their own names without an empty-string key', async function () {
			const allStatuses = new Map([
				[
					'@scope/app-a@main',
					{
						status: 'healthy',
						lastChecked: new Date(1000),
						message: 'App A loaded on main',
					},
				],
				[
					'@scope/app-a.rest@main',
					{
						status: 'healthy',
						lastChecked: new Date(2000),
						message: 'App A REST loaded on main',
					},
				],
				[
					'@scope/app-b@worker-0',
					{
						status: 'error',
						workerIndex: 0,
						lastChecked: new Date(3000),
						message: 'App B failed on worker 0',
					},
				],
				[
					'@scope/app-b@worker-0#thread-8',
					{
						status: 'healthy',
						workerIndex: 0,
						lastChecked: new Date(4000),
						message: 'App B replacement healthy on worker 0',
					},
				],
			]);

			const aggregated = StatusAggregator.aggregate(allStatuses);

			assert.equal(aggregated.has(''), false);
			assert.deepEqual([...aggregated.keys()], ['@scope/app-a', '@scope/app-a.rest', '@scope/app-b']);

			const appA = aggregated.get('@scope/app-a');
			assert.equal(appA.componentName, '@scope/app-a');
			assert.equal(appA.status, 'healthy');
			assert.equal(appA.lastChecked.main, 1000);

			const appARest = aggregated.get('@scope/app-a.rest');
			assert.equal(appARest.componentName, '@scope/app-a.rest');
			assert.equal(appARest.status, 'healthy');
			assert.equal(appARest.lastChecked.main, 2000);

			const appB = aggregated.get('@scope/app-b');
			assert.equal(appB.componentName, '@scope/app-b');
			assert.equal(appB.status, 'error');
			assert.equal(appB.lastChecked.workers[0], 4000);
			assert.equal(appB.abnormalities.get('@scope/app-b@worker-0').status, 'healthy');

			const appAStatus = await new ComponentStatusRegistry().getAggregatedStatusFor('@scope/app-a', aggregated);
			assert.equal(appAStatus.status, 'healthy');
		});
	});
});
