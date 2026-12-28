require('../testUtils');
const assert = require('node:assert');
const { previousFullTextProcess } = require('./fixtures/fullTextUpgradeHelpers.cjs');
const { toBufferKey } = require('ordered-binary');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setupTestDBPath } = require('../testUtils');
const {
	createNativeFullTextDerivedIndexBackend,
	NativeFullTextDerivedIndexLifecycle,
	retireNativeFullTextDerivedIndexStorage,
} = require('#src/resources/indexes/nativeFullTextDerivedIndexLifecycle');
const {
	loadFullTextNativeBinding,
	validateFullTextNativeBinding,
} = require('#src/resources/indexes/fullTextNativeBinding');
const {
	DERIVED_INDEX_ACCEPTED,
	DERIVED_INDEX_DEFERRED,
	DerivedIndexRuntime,
} = require('#src/resources/derivedIndexRuntime');
const { waitFor } = require('../waitFor');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const {
	encodeFullTextCursorPayload,
	decodeFullTextCursorPayload,
} = require('#src/resources/indexes/fullTextDerivedIndex');
const fullTextPackageVersion = require('../../package.json').optionalDependencies['@harperfast/fulltext'];
const { supportsPublishedFullTextBinding } = require('./fullTextNativePlatform');

const limits = {
	indexingThreads: 2,
	searchThreads: 1,
	writerMemoryBytes: 64 * 1024 * 1024,
	maxQueuedCommands: 16,
	maxQueuedBytes: 64 * 1024 * 1024,
	maxBatchBytes: 8 * 1024 * 1024,
};
const readerLimits = { ...limits, searchThreads: 2 };

function options(storePath, binding, overrides = {}) {
	return {
		storePath,
		storeName: 'catalog.Product.title',
		indexId: 'products-title',
		sourceGeneration: 'table-generation-1',
		fields: [{ name: 'title', weight: 2 }],
		analyzer: 'english@2',
		positions: true,
		surfaceTerms: false,
		limits,
		binding,
		...overrides,
	};
}

class FakeNativeModule {
	constructor() {
		this.NativeFullTextIndex = class {
			applyMutationBatch() {}
			publish() {}
			close() {}
			searchPage() {}
			telemetry() {}
			configureTelemetry() {}
		};
		this.NativeFullTextReader = class {
			telemetry() {}
			configureTelemetry() {}
		};
		this.runtimeInfoCalls = 0;
		this.inspection = { state: 'missing' };
		this.inspections = [];
		this.opens = [];
		this.resets = [];
		this.validations = [];
		this.reclaims = [];
		this.maxCommitPayloadBytes = 64 * 1024;
	}

	async runtimeInfo() {
		this.runtimeInfoCalls++;
		return {
			packageVersion: 'test',
			tantivyVersion: 'test',
			nativeAbiVersion: 17,
			queryClassIsolationMinimumSearchThreads: 2,
			lifecycleApiVersion: 1,
			mutationBatchApiVersion: 5,
			queryApiVersion: 10,
			telemetryApiVersion: 1,
			storageBackends: ['native'],
			limits: {
				maxCommitPayloadBytes: this.maxCommitPayloadBytes,
				maxRecordIdBytes: 4_096,
				maxRecordVersionBytes: 4_096,
				maxCandidateIds: 1_024,
				maxCandidateBytes: 1024 * 1024,
				maxConfiguredQueryTerms: 1024,
				maxConfiguredQueryClauses: 4096,
				maxSearchWindow: 10_000,
				maxSearchPageSize: 10_000,
				maxAutocompleteResults: 100,
				maxSearchResponseBytes: 8 * 1024 * 1024,
				maxSearchBudgetMilliseconds: 30_000,
				maxTraceRecords: 128,
				maxTraceSourceBytes: 1024 * 1024,
			},
		};
	}

	validateNativeFullTextIndexOptions(validateOptions) {
		this.validations.push(validateOptions);
		if (this.validationError) throw this.validationError;
	}

	inspectNativeFullTextIndex(inspectOptions) {
		this.inspections.push(inspectOptions);
		return this.inspection;
	}

	async openNativeFullTextIndex(openOptions) {
		this.opens.push(openOptions);
		return {
			committedPayload: this.inspection.state === 'checkpointed' ? this.inspection.committedPayload : undefined,
			async applyMutationBatch(batch) {
				return {
					processed: batch.upserts.length + batch.deletes.length,
					rejected: [],
					encodedBytes: 1,
					frames: 1,
				};
			},
			async publish() {
				return 1n;
			},
			async close() {
				return {};
			},
		};
	}

	async openNativeFullTextReader() {
		throw Object.assign(new Error('test reader is not configured'), { code: 'E_INDEX_NOT_READY' });
	}

	async resetNativeFullTextIndex(resetOptions) {
		this.resets.push(resetOptions);
		return this.resetResult ?? { state: 'missing' };
	}

	async reclaimRetiredNativeFullTextIndexes(reclaimOptions) {
		this.reclaims.push(reclaimOptions);
		if (this.reclaimWait) await this.reclaimWait;
		return this.reclaimResult ?? { removed: 0, failed: 0 };
	}
}

describe('NativeFullTextDerivedIndexLifecycle', () => {
	let storePath;

	beforeEach(() => {
		storePath = path.join(setupTestDBPath(), `fulltext-lifecycle-${Date.now()}-${Math.random()}`);
		fs.mkdirSync(storePath, { recursive: true });
	});

	it('fits a traversal page of maximum-size native identities in the advertised response envelope', async function () {
		this.timeout(60000);
		if (!(await supportsPublishedFullTextBinding())) this.skip();
		const binding = await loadFullTextNativeBinding();
		const info = await binding.runtimeInfo();
		const configuration = options(storePath, binding, { surfaceTerms: true });
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(configuration);
		await lifecycle.initialize({ reclaimRetired: false });
		const native = { ...upgradeNativeOptions(configuration, lifecycle), limits: readerLimits };
		const count = Math.floor(
			(info.limits.maxSearchResponseBytes - 93) /
				(13 + info.limits.maxRecordIdBytes + info.limits.maxRecordVersionBytes)
		);
		const version = 'v'.repeat(info.limits.maxRecordVersionBytes);
		let index = await lifecycle.open();
		let reader;
		try {
			await index.applyMutationBatch({
				upserts: Array.from({ length: count }, (_, i) => ({
					id: String(i).padEnd(info.limits.maxRecordIdBytes, 'x'),
					version,
					fields: { title: 'catalog' },
				})),
				deletes: [],
			});
			await index.publish('maximum-response');
			await index.close({ mode: 'require-clean' });
			index = undefined;
			reader = await binding.openNativeFullTextReader(native);
			const result = await reader.searchPage({ text: 'catalog', limit: count });
			assert.strictEqual(result.hits.length, count);
			assert(
				result.hits.every(
					(hit) => Buffer.byteLength(hit.id) === info.limits.maxRecordIdBytes && hit.version === version
				)
			);
		} finally {
			await reader?.close();
			await index?.close({ mode: 'rollback' });
		}
	});

	it('loads the published registry package without unused candidate limits and persists a searchable checkpoint', async function () {
		if (!(await supportsPublishedFullTextBinding())) this.skip();

		const binding = await loadFullTextNativeBinding();
		const runtime = await binding.runtimeInfo();
		assert.strictEqual(runtime.packageVersion, fullTextPackageVersion);
		assert.strictEqual(runtime.tantivyVersion, '0.27.0');
		assert.strictEqual(runtime.nativeAbiVersion, 17);
		assert.strictEqual(runtime.lifecycleApiVersion, 1);
		assert.strictEqual(runtime.mutationBatchApiVersion, 5);
		assert.strictEqual(runtime.queryApiVersion, 10);
		assert.strictEqual(runtime.telemetryApiVersion, 1);
		assert.strictEqual(runtime.queryClassIsolationMinimumSearchThreads, 2);
		const compatibleBinding = {
			...binding,
			async runtimeInfo() {
				const runtimeLimits = { ...runtime.limits };
				delete runtimeLimits.maxCandidateIds;
				delete runtimeLimits.maxCandidateBytes;
				return { ...runtime, limits: runtimeLimits };
			},
		};
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(
			options(storePath, compatibleBinding, { surfaceTerms: true })
		);
		await lifecycle.initialize();
		const index = await lifecycle.open();
		await index.applyMutationBatch(
			{
				upserts: [{ id: 'product-1', version: '7', fields: { title: 'Café running shoes' } }],
				deletes: [],
			},
			{ assumeDistinctIds: true, rejectedUpsert: 'delete' }
		);
		await index.publish('registry-checkpoint');
		const result = await index.search({ text: 'running', limit: 10 });
		assert.deepStrictEqual(
			result.hits.map(({ id }) => id),
			['product-1']
		);
		await index.close({ mode: 'require-clean' });
		const reader = await binding.openNativeFullTextReader({
			fields: [{ name: 'title', weight: 2 }],
			analyzer: 'english@2',
			positions: true,
			surfaceTerms: true,
			limits: readerLimits,
			path: lifecycle.path,
			indexId: 'products-title',
			generation: createHash('sha256').update('table-generation-1').digest('hex'),
		});
		assert.strictEqual(reader.committedPayload, 'registry-checkpoint');
		const readerResult = await reader.search({ text: 'running', limit: 10 });
		assert.deepStrictEqual(
			readerResult.hits.map(({ id, version }) => ({ id, version })),
			[{ id: 'product-1', version: '7' }]
		);
		const traced = await reader.traceMatches(
			{ text: 'cafe', mode: 'any' },
			[{ id: 'product-1', fields: { title: 'Café running shoes' } }],
			{ snippets: true, fragmentLength: 40, maxFragmentsPerValue: 1 }
		);
		assert.strictEqual(traced.complete, true);
		assert.deepStrictEqual(traced.records[0].values[0].spans, [{ start: 0, end: 4 }]);
		assert.strictEqual('Café running shoes'.slice(0, 4), 'Café');
		const [searchDuringReload] = await Promise.all([reader.search({ text: 'running', limit: 10 }), reader.reload()]);
		assert.deepStrictEqual(
			searchDuringReload.hits.map(({ id }) => id),
			['product-1']
		);
		const updater = await lifecycle.open();
		await updater.publish('registry-checkpoint-2');
		await updater.close({ mode: 'require-clean' });
		await reader.reload();
		assert.strictEqual(reader.committedPayload, 'registry-checkpoint-2');
		await reader.close();
		const reweightedReader = await binding.openNativeFullTextReader({
			fields: [{ name: 'title', weight: 7 }],
			analyzer: 'english@2',
			positions: true,
			surfaceTerms: true,
			limits: readerLimits,
			path: lifecycle.path,
			indexId: 'products-title',
			generation: createHash('sha256').update('table-generation-1').digest('hex'),
		});
		assert.deepStrictEqual(
			(await reweightedReader.search({ text: 'running', limit: 10 })).hits.map(({ id }) => id),
			['product-1']
		);
		await reweightedReader.close();

		assert.deepStrictEqual(lifecycle.inspect(), {
			state: 'checkpointed',
			committedPayload: 'registry-checkpoint-2',
		});

		const nextGeneration = new NativeFullTextDerivedIndexLifecycle(
			options(storePath, binding, { sourceGeneration: 'table-generation-2', surfaceTerms: true })
		);
		await nextGeneration.initialize();
		assert.deepStrictEqual(nextGeneration.inspect(), { state: 'incompatible', code: 'E_IDENTITY_MISMATCH' });
		await nextGeneration.reset();
		const rebuilt = await nextGeneration.open();
		const rebuiltResult = await rebuilt.search({ text: 'running', limit: 10 });
		assert.deepStrictEqual(rebuiltResult.hits, []);
		await rebuilt.close({ mode: 'require-clean' });
		await nextGeneration.reset();
	});

	it('uses one deterministic native directory and stable source generation', async () => {
		const binding = new FakeNativeModule();
		const first = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		const second = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await first.initialize();
		await second.initialize();
		await first.open();
		await second.open();
		assert.strictEqual(first.path, second.path);
		assert.strictEqual(binding.opens[0].path, first.path);
		assert.strictEqual(binding.opens[0].generation, binding.opens[1].generation);
		assert(!binding.opens[0].path.includes(`${path.sep}generations${path.sep}`));
	});

	it('keeps path identity separate from source-generation compatibility', async () => {
		const binding = new FakeNativeModule();
		const first = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		const changed = new NativeFullTextDerivedIndexLifecycle(
			options(storePath, binding, { sourceGeneration: 'table-generation-2' })
		);
		await first.initialize();
		await changed.initialize();
		first.inspect();
		changed.inspect();
		assert.strictEqual(first.path, changed.path);
		assert.notStrictEqual(binding.inspections[0].generation, binding.inspections[1].generation);
	});

	it('delegates synchronous inspection without opening a writer', async () => {
		const binding = new FakeNativeModule();
		binding.inspection = { state: 'checkpointed', committedPayload: 'cursor' };
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await lifecycle.initialize();
		assert.deepStrictEqual(lifecycle.inspect(), binding.inspection);
		assert.strictEqual(binding.inspections.length, 1);
		assert.strictEqual(binding.opens.length, 0);
		assert.strictEqual(binding.inspections[0].limits, undefined);
	});

	it('passes native configuration through on lazy open', async () => {
		const binding = new FakeNativeModule();
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await lifecycle.initialize();
		await lifecycle.open();
		assert.strictEqual(binding.runtimeInfoCalls, 1);
		assert.deepStrictEqual(binding.opens[0].fields, [{ name: 'title', weight: 2 }]);
		assert.strictEqual(binding.opens[0].analyzer, 'english@2');
		assert.strictEqual(binding.opens[0].positions, true);
		assert.strictEqual(binding.opens[0].surfaceTerms, false);
		assert.deepStrictEqual(binding.opens[0].limits, limits);
	});

	it('delegates reset and asks the wrapper to reclaim retired storage', async () => {
		const binding = new FakeNativeModule();
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		binding.resetResult = { state: 'reset', retiredPath: 'wrapper-owned' };
		await lifecycle.initialize();
		await lifecycle.reset();
		await waitFor(() => binding.reclaims.length === 2);
		assert.deepStrictEqual(binding.resets, [{ path: lifecycle.path, indexId: 'products-title' }]);
		assert.deepStrictEqual(binding.reclaims, [
			{ path: lifecycle.path, retiredPath: undefined },
			{ path: lifecycle.path, retiredPath: 'wrapper-owned' },
		]);
	});

	it('quiesces query readers before reset and resumes them after success', async () => {
		const binding = new FakeNativeModule();
		const events = [];
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(
			options(storePath, binding, {
				beforeReset: async () => events.push('paused'),
				afterReset: () => events.push('resumed'),
			})
		);
		binding.resetNativeFullTextIndex = async (resetOptions) => {
			events.push('reset');
			binding.resets.push(resetOptions);
			return { state: 'missing' };
		};
		await lifecycle.initialize();
		await lifecycle.reset();
		assert.deepStrictEqual(events, ['paused', 'reset', 'resumed']);
	});

	it('resumes query readers when reset preparation or native reset fails', async () => {
		for (const failure of ['prepare', 'reset']) {
			const binding = new FakeNativeModule();
			const events = [];
			const lifecycle = new NativeFullTextDerivedIndexLifecycle(
				options(storePath, binding, {
					beforeReset: async () => {
						events.push('paused');
						if (failure === 'prepare') throw new Error('pause failed');
					},
					afterReset: async () => events.push('resumed'),
				})
			);
			if (failure === 'reset')
				binding.resetNativeFullTextIndex = async () => {
					events.push('reset');
					throw new Error('reset failed');
				};
			await lifecycle.initialize();
			await assert.rejects(lifecycle.reset(), /failed/);
			assert.deepStrictEqual(events, failure === 'prepare' ? ['paused', 'resumed'] : ['paused', 'reset', 'resumed']);
		}
	});

	it('does not block reset on best-effort retired storage reclamation', async () => {
		let finishReclaim;
		const binding = new FakeNativeModule();
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		binding.resetResult = { state: 'reset', retiredPath: 'wrapper-owned' };
		await lifecycle.initialize();
		await waitFor(() => binding.reclaims.length === 1);
		binding.reclaimWait = new Promise((resolve) => (finishReclaim = resolve));

		await lifecycle.reset();
		await waitFor(() => binding.reclaims.length === 2);
		assert.deepStrictEqual(binding.reclaims.at(-1), { path: lifecycle.path, retiredPath: 'wrapper-owned' });
		finishReclaim();
	});

	it('retires a missing native directory without loading the optional binding', async () => {
		fs.mkdirSync(path.join(storePath, '.fulltext-retired'));
		await assert.doesNotReject(
			retireNativeFullTextDerivedIndexStorage({
				storePath,
				storeName: 'catalog.Product.missing',
				indexId: 'missing-index',
				binding: async () => {
					throw new Error('native module unavailable');
				},
			})
		);
	});

	it('serializes best-effort retired storage reclamation', async () => {
		let finishReclaim;
		const binding = new FakeNativeModule();
		binding.reclaimWait = new Promise((resolve) => (finishReclaim = resolve));
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await lifecycle.initialize();
		assert.deepStrictEqual(binding.reclaims, [{ path: lifecycle.path, retiredPath: undefined }]);
		await lifecycle.reset();
		assert.strictEqual(binding.reclaims.length, 1);
		finishReclaim();
		await waitFor(() => binding.reclaims.length === 2);
	});

	it('preloads and validates the binding before returning a backend', async () => {
		const binding = new FakeNativeModule();
		let loaded = 0;
		const backend = await createNativeFullTextDerivedIndexBackend({
			...options(storePath, async () => {
				loaded++;
				return binding;
			}),
			id: 'products-title',
		});
		assert.strictEqual(backend.id, 'products-title');
		assert.strictEqual(loaded, 1);
		assert.strictEqual(binding.opens.length, 0);
	});

	it('rejects a cursor payload limit above the native commit limit', async () => {
		const binding = new FakeNativeModule();
		await assert.rejects(
			createNativeFullTextDerivedIndexBackend({
				...options(storePath, binding),
				id: 'products-title',
				maxCursorPayloadBytes: 64 * 1024 + 1,
			}),
			/maxCursorPayloadBytes must not exceed 65536/
		);
		assert.strictEqual(binding.runtimeInfoCalls, 0);
		assert.strictEqual(binding.reclaims.length, 0);
		assert.strictEqual(binding.opens.length, 0);
	});

	it('rejects a cursor payload limit above a smaller native commit capacity without touching storage', async () => {
		const binding = new FakeNativeModule();
		binding.maxCommitPayloadBytes = 32 * 1024;
		await assert.rejects(
			createNativeFullTextDerivedIndexBackend({
				...options(storePath, binding),
				id: 'products-title',
				maxCursorPayloadBytes: 48 * 1024,
			}),
			/native commit payload capacity/
		);
		assert.strictEqual(binding.runtimeInfoCalls, 1);
		assert.strictEqual(binding.reclaims.length, 0);
		assert.strictEqual(binding.opens.length, 0);
	});

	it('clamps the default cursor payload limit to a smaller native commit capacity', async () => {
		const binding = new FakeNativeModule();
		binding.maxCommitPayloadBytes = 32 * 1024;
		const backendOptions = {
			...options(storePath, binding),
			id: 'products-title',
		};
		assert.strictEqual(backendOptions.maxCursorPayloadBytes, undefined);
		const backend = await createNativeFullTextDerivedIndexBackend(backendOptions);

		assert.strictEqual(backend.id, 'products-title');
		assert.strictEqual(binding.runtimeInfoCalls, 1);
		assert.strictEqual(binding.reclaims.length, 1);
		assert.strictEqual(binding.opens.length, 0);
	});

	it('validates backend options before starting retired storage reclamation', async () => {
		const binding = new FakeNativeModule();
		await assert.rejects(
			createNativeFullTextDerivedIndexBackend({
				...options(storePath, binding),
				id: 'products-title',
				closeTimeoutMilliseconds: 35_000,
				shutdownTimeoutMilliseconds: 40_000,
			}),
			/shutdownTimeoutMilliseconds must be at least twice closeTimeoutMilliseconds/
		);
		assert.strictEqual(binding.runtimeInfoCalls, 1);
		assert.strictEqual(binding.reclaims.length, 0);
		assert.strictEqual(binding.opens.length, 0);
	});

	it('rejects a module without the native lifecycle contract', async () => {
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, { runtimeInfo: async () => ({}) }));
		await assert.rejects(lifecycle.initialize(), /required Harper binding contract/);
	});

	it('rejects an incompatible lifecycle API before activation', async () => {
		const binding = new FakeNativeModule();
		binding.runtimeInfo = async () => ({
			packageVersion: 'test',
			tantivyVersion: 'test',
			nativeAbiVersion: 17,
			queryClassIsolationMinimumSearchThreads: 2,
			lifecycleApiVersion: 2,
			mutationBatchApiVersion: 5,
			queryApiVersion: 10,
			telemetryApiVersion: 1,
			storageBackends: ['native'],
			limits: {
				maxCommitPayloadBytes: 64 * 1024,
				maxRecordIdBytes: 4_096,
				maxRecordVersionBytes: 4_096,
				maxCandidateIds: 1_024,
				maxCandidateBytes: 1024 * 1024,
				maxConfiguredQueryTerms: 1024,
				maxConfiguredQueryClauses: 4096,
				maxSearchWindow: 10_000,
				maxSearchPageSize: 10_000,
				maxAutocompleteResults: 100,
				maxSearchResponseBytes: 8 * 1024 * 1024,
				maxSearchBudgetMilliseconds: 30_000,
				maxTraceRecords: 128,
				maxTraceSourceBytes: 1024 * 1024,
			},
		});
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await assert.rejects(lifecycle.initialize(), /incompatible runtime capabilities/);
	});

	it('rejects a wrapper without logical mutation-batch support', async () => {
		const binding = new FakeNativeModule();
		binding.runtimeInfo = async () => ({
			packageVersion: 'test',
			tantivyVersion: 'test',
			nativeAbiVersion: 17,
			queryClassIsolationMinimumSearchThreads: 2,
			lifecycleApiVersion: 1,
			storageBackends: ['native'],
			limits: {
				maxCommitPayloadBytes: 64 * 1024,
				maxRecordIdBytes: 4_096,
				maxRecordVersionBytes: 4_096,
				maxConfiguredQueryTerms: 1024,
				maxConfiguredQueryClauses: 4096,
				maxSearchWindow: 10_000,
				maxSearchPageSize: 10_000,
				maxAutocompleteResults: 100,
				maxSearchResponseBytes: 8 * 1024 * 1024,
				maxSearchBudgetMilliseconds: 30_000,
				maxTraceRecords: 128,
				maxTraceSourceBytes: 1024 * 1024,
			},
		});
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await assert.rejects(lifecycle.initialize(), /incompatible runtime capabilities/);
	});

	for (const [capability, value] of [
		['nativeAbiVersion', 14],
		['nativeAbiVersion', 18],
		['queryApiVersion', 8],
		['queryApiVersion', 11],
		['telemetryApiVersion', undefined],
		['telemetryApiVersion', 2],
	])
		it(`rejects incompatible ${capability} ${value}`, async () => {
			const binding = new FakeNativeModule();
			const runtimeInfo = binding.runtimeInfo.bind(binding);
			binding.runtimeInfo = async () => ({ ...(await runtimeInfo()), [capability]: value });
			await assert.rejects(validateFullTextNativeBinding(binding), /incompatible runtime capabilities/);
		});

	for (const className of ['NativeFullTextIndex', 'NativeFullTextReader'])
		for (const method of ['telemetry', 'configureTelemetry'])
			it(`rejects missing ${className}.${method}`, async () => {
				const binding = new FakeNativeModule();
				delete binding[className].prototype[method];
				await assert.rejects(validateFullTextNativeBinding(binding), /required Harper binding contract/);
			});

	it('rejects an unknown mutation-batch API version', async () => {
		const binding = new FakeNativeModule();
		const runtimeInfo = binding.runtimeInfo.bind(binding);
		binding.runtimeInfo = async () => ({ ...(await runtimeInfo()), mutationBatchApiVersion: 6 });
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await assert.rejects(lifecycle.initialize(), /incompatible runtime capabilities/);
	});

	it('requires the native trace source-byte limit', async () => {
		const binding = new FakeNativeModule();
		const runtimeInfo = binding.runtimeInfo.bind(binding);
		binding.runtimeInfo = async () => {
			const info = await runtimeInfo();
			delete info.limits.maxTraceSourceBytes;
			return info;
		};
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await assert.rejects(lifecycle.initialize(), /incompatible runtime capabilities/);
	});

	it('requires the native search execution budget', async () => {
		const binding = new FakeNativeModule();
		const runtimeInfo = binding.runtimeInfo.bind(binding);
		binding.runtimeInfo = async () => {
			const info = await runtimeInfo();
			delete info.limits.maxSearchBudgetMilliseconds;
			return info;
		};
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await assert.rejects(lifecycle.initialize(), /incompatible runtime capabilities/);
	});

	it('requires the native autocomplete result limit', async () => {
		const binding = new FakeNativeModule();
		const runtimeInfo = binding.runtimeInfo.bind(binding);
		binding.runtimeInfo = async () => {
			const info = await runtimeInfo();
			delete info.limits.maxAutocompleteResults;
			return info;
		};
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding));
		await assert.rejects(lifecycle.initialize(), /incompatible runtime capabilities/);
	});

	it('delegates native configuration validation without touching storage', async () => {
		const binding = new FakeNativeModule();
		binding.validationError = new TypeError('invalid native configuration');
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(options(storePath, binding, { fields: [] }));
		await assert.rejects(lifecycle.initialize(), /invalid native configuration/);
		assert.strictEqual(binding.validations.length, 1);
		assert.strictEqual(binding.opens.length, 0);
		assert.throws(
			() => new NativeFullTextDerivedIndexLifecycle(options('relative', new FakeNativeModule())),
			/storePath must be absolute/
		);
	});

	it('keeps native frame and retained-source queue limits independent', async () => {
		const binding = new FakeNativeModule();
		const backend = await createNativeFullTextDerivedIndexBackend({
			...options(storePath, binding, {
				limits: { ...limits, maxBatchBytes: 2048, maxQueuedBytes: 2048 },
			}),
			id: 'products-title',
			maxQueuedBytes: 1024,
		});
		backend.attach({
			isOwnerEpoch: (epoch) => epoch === 1n,
			getReadiness: () => ({ state: 'ready', ownerEpoch: 1n, rebuildAttempts: 0 }),
			publicationChanged() {},
		});
		const batch = { ownerEpoch: 1n, transactions: [], records: [], bytes: 800 };
		assert.strictEqual(backend.deliver(batch), DERIVED_INDEX_ACCEPTED);
		assert.strictEqual(backend.deliver(batch), DERIVED_INDEX_DEFERRED);
		await backend.shutdown(1n);
		assert.strictEqual(binding.opens[0].limits.maxQueuedBytes, 2048);
	});
});

function upgradeNativeOptions(configuration, lifecycle) {
	return {
		path: lifecycle.path,
		indexId: configuration.indexId,
		generation: createHash('sha256').update(configuration.sourceGeneration).digest('hex'),
		fields: configuration.fields,
		analyzer: configuration.analyzer,
		stopWords: configuration.stopWords,
		positions: configuration.positions,
		surfaceTerms: configuration.surfaceTerms,
		synonyms: configuration.synonyms,
		limits: configuration.limits,
	};
}

describe('published full-text 0.5.0, 0.7.0, 0.8.0 and 0.9.0 to current migration', function () {
	this.timeout(60_000);
	let binding;
	let rootPath;

	before(async function () {
		if (!process.env.HARPER_FULLTEXT_UPGRADE_ROOT) this.skip();
		if (!(await supportsPublishedFullTextBinding())) this.skip();
		rootPath = setupTestDBPath();
		binding = await loadFullTextNativeBinding();
		assert.strictEqual((await binding.runtimeInfo()).packageVersion, fullTextPackageVersion);
	});

	for (const previousVersion of ['0.7.0', '0.8.0', '0.9.0'])
		it(`reuses a genuine ${previousVersion} checkpoint through current writes and previous reopen`, async () => {
			const configuration = options(path.join(rootPath, `native-${previousVersion}-upgrade`), binding, {
				surfaceTerms: true,
			});
			const lifecycle = new NativeFullTextDerivedIndexLifecycle(configuration);
			await lifecycle.initialize({ reclaimRetired: false });
			const native = upgradeNativeOptions(configuration, lifecycle);
			const payload = encodeFullTextCursorPayload({ format: 1, logs: { local: 42 } });
			previousFullTextProcess(
				'seed',
				native,
				[{ id: 'old', version: '1', fields: { title: 'catalog' } }],
				payload,
				previousVersion
			);
			assert.deepStrictEqual(lifecycle.inspect(), { state: 'checkpointed', committedPayload: payload });
			const index = await lifecycle.open();
			try {
				assert.deepStrictEqual(
					(await index.search({ text: 'catalog' })).hits.map(({ id }) => id),
					['old']
				);
				await index.applyMutationBatch({
					upserts: [{ id: 'new', version: '2', fields: { title: 'catalog' } }],
					deletes: [],
				});
				await index.publish(encodeFullTextCursorPayload({ format: 1, logs: { local: 43 } }));
			} finally {
				await index.close({ mode: 'rollback' });
			}
			const reopened = previousFullTextProcess('inspect', native, undefined, undefined, previousVersion);
			assert.deepStrictEqual(reopened.inspection, {
				state: 'checkpointed',
				committedPayload: encodeFullTextCursorPayload({ format: 1, logs: { local: 43 } }),
			});
			assert.deepStrictEqual(reopened.searchIds, ['new', 'old']);
			assert.strictEqual(reopened.openError, undefined);
		});

	it('rejects old checkpoints, retires them and refuses unsafe downgrade opens', async () => {
		const configuration = options(path.join(rootPath, 'native-upgrade-lifecycle'), binding, { surfaceTerms: true });
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(configuration);
		await lifecycle.initialize({ reclaimRetired: false });
		const native = upgradeNativeOptions(configuration, lifecycle);
		const payload = encodeFullTextCursorPayload({ format: 1, logs: { local: 42 } });
		const seeded = previousFullTextProcess(
			'seed',
			native,
			[{ id: 'old', version: '1', fields: { title: 'added' } }],
			payload
		);
		assert.deepStrictEqual(seeded.inspection, { state: 'checkpointed', committedPayload: payload });
		assert.deepStrictEqual(lifecycle.inspect(), { state: 'incompatible', code: 'E_IDENTITY_MISMATCH' });
		await assert.rejects(lifecycle.open(), { code: 'E_IDENTITY_MISMATCH' });
		await lifecycle.reset(1n);
		assert.strictEqual(lifecycle.inspect().state, 'missing');
		const retired = path.join(path.dirname(lifecycle.path), '.fulltext-retired');
		await waitFor(() => !fs.existsSync(retired) || fs.readdirSync(retired).length === 0, 5000);
		const index = await lifecycle.open();
		try {
			assert.strictEqual((await index.search({ text: 'added', exactTotal: true })).total, 0);
			await index.publish(payload);
		} finally {
			await index.close({ mode: 'rollback' });
		}
		assert.strictEqual(lifecycle.inspect().state, 'checkpointed');
		const reverse = previousFullTextProcess('inspect', native);
		assert.deepStrictEqual(reverse.inspection, { state: 'incompatible', code: 'E_IDENTITY_MISMATCH' });
		assert.strictEqual(reverse.openError, 'E_IDENTITY_MISMATCH');
		const refusedReset = previousFullTextProcess('reset', native);
		assert.strictEqual(refusedReset.resetError, 'E_INDEX_CORRUPT');
		assert.strictEqual(lifecycle.inspect().state, 'checkpointed');
		await lifecycle.reset(2n);
		const downgraded = previousFullTextProcess('seed', native, [], payload);
		assert.deepStrictEqual(downgraded.inspection, { state: 'checkpointed', committedPayload: payload });
	});

	it('retires a dropped old-engine index without first rebuilding it', async () => {
		const configuration = options(path.join(rootPath, 'native-upgrade-drop'), binding);
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(configuration);
		await lifecycle.initialize({ reclaimRetired: false });
		previousFullTextProcess('seed', upgradeNativeOptions(configuration, lifecycle), [], 'old-checkpoint');
		await retireNativeFullTextDerivedIndexStorage(configuration);
		assert.strictEqual(fs.existsSync(lifecycle.path), false);
	});

	for (const empty of [false, true]) {
		it(`rebuilds a valid ${empty ? 'empty' : 'populated'} checkpoint through Harper and replays concurrent writes`, async function () {
			if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') this.skip();
			setMainIsWorker(true);
			const Product = table({
				database: `fulltext-upgrade-${empty ? 'empty' : 'populated'}`,
				table: 'Product',
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }],
			});
			await Product.put('anchor', { title: 'anchor' });
			await Product.delete('anchor');
			if (!empty) {
				await Product.put('updated', { title: 'added boots' });
				await Product.put('deleted', { title: 'waterproof removable' });
				await Product.put('ad', { title: 'ad' });
			}
			const configuration = options(path.join(rootPath, `native-upgrade-${empty}`), binding, { surfaceTerms: true });
			const lifecycle = new NativeFullTextDerivedIndexLifecycle(configuration);
			await lifecycle.initialize({ reclaimRetired: false });
			const native = upgradeNativeOptions(configuration, lifecycle);
			const nativeId = (id) => `${Product.tableId}.${toBufferKey(id).toString('base64url')}`;
			const records = () =>
				[...Product.primaryStore.getRange({ versions: true })]
					.filter(({ key, value }) => value != null && typeof key !== 'symbol')
					.map(({ key, version, value }) => ({ recordId: key, version, value }));
			const audit = () =>
				[...Product.auditStore.getRange({ start: 1 })].map(({ txnLogKey, recordId, tableId, type, version }) => ({
					txnLogKey,
					recordId,
					tableId,
					type,
					version,
				}));
			const sourceBefore = audit();
			const cursor = { format: 1, logs: { local: sourceBefore.at(-1).txnLogKey } };
			const seeded = previousFullTextProcess(
				'seed',
				native,
				[
					...records().map(({ recordId, version, value }) => ({
						id: nativeId(recordId),
						version: String(version),
						fields: { title: value.title },
					})),
					{ id: 'native-only-ghost', version: '1', fields: { title: 'migrationghost' } },
				],
				encodeFullTextCursorPayload(cursor)
			);
			assert.strictEqual(seeded.inspection.state, 'checkpointed');
			assert.deepStrictEqual(seeded.ghostIds, ['native-only-ghost']);
			assert.deepStrictEqual({ ...decodeFullTextCursorPayload(seeded.inspection.committedPayload).logs }, cursor.logs);
			assert.deepStrictEqual(lifecycle.inspect(), { state: 'incompatible', code: 'E_IDENTITY_MISMATCH' });
			let runtime;
			let unregister;
			let reader;
			let scanned = 0;
			let resets = 0;
			let auditAfterWrites;
			let writeError;
			let resetError;
			try {
				const backend = await createNativeFullTextDerivedIndexBackend({
					...configuration,
					id: configuration.indexId,
					beforeReset: async () => {
						resets++;
						try {
							assert.strictEqual(runtime.getReadiness(configuration.indexId).state, 'rebuilding');
						} catch (error) {
							resetError = error;
							throw error;
						}
					},
				});
				runtime = new DerivedIndexRuntime(
					Product.auditStore,
					(_tableId, recordId) => {
						const entry = Product.primaryStore.getEntry(recordId);
						return entry?.value ? { version: entry.version, value: entry.value } : undefined;
					},
					{
						idleGraceMilliseconds: 5,
						scanRecords: () => {
							scanned++;
							const snapshot = records();
							setImmediate(async () => {
								try {
									await Product.put('updated', { title: 'added waterproof jacket' });
									await Product.delete('deleted');
									await Product.put('created', { title: 'added waterproof boots' });
									auditAfterWrites = audit();
								} catch (error) {
									writeError = error;
								}
							});
							return snapshot;
						},
					}
				);
				unregister = runtime.register({
					backend,
					projections: new Map([[Product.tableId, (record) => ({ title: record.title })]]),
					options: {
						flushAfterMutations: 1,
						maxChunkRecords: 1,
						maxFlushAgeMilliseconds: 10,
						rebuildBackoffMilliseconds: 10,
						maxRebuildAttempts: 2,
					},
				});
				await waitFor(() => {
					if (resetError) throw resetError;
					if (writeError) throw writeError;
					return auditAfterWrites;
				}, 30_000);
				const tail = auditAfterWrites.at(-1).txnLogKey;
				await waitFor(
					() =>
						scanned === 1 &&
						runtime.getReadiness(configuration.indexId).state === 'ready' &&
						backend.getDurableCursor()?.logs.local >= tail,
					30_000
				);
				assert.strictEqual(resets, 1);
				assert.deepStrictEqual(audit(), auditAfterWrites);
				assert.deepStrictEqual(auditAfterWrites.slice(0, sourceBefore.length), sourceBefore);
				reader = await binding.openNativeFullTextReader(native);
				const result = await reader.search({ text: 'added waterproof', mode: 'all', exactTotal: true, limit: 10 });
				const expected = ['created', 'updated'].map((id) => ({
					id: nativeId(id),
					version: String(Product.primaryStore.getEntry(id).version),
				}));
				assert.deepStrictEqual(
					result.hits.map(({ id, version }) => ({ id, version })).sort((a, b) => a.id.localeCompare(b.id)),
					expected.sort((a, b) => a.id.localeCompare(b.id))
				);
				assert.strictEqual(result.total, 2);
				assert.strictEqual(result.totalRelation, 'exact');
				assert.strictEqual((await reader.search({ text: 'migrationghost', exactTotal: true })).total, 0);
				assert.strictEqual((await reader.search({ text: 'removable', exactTotal: true })).total, 0);
				assert.deepStrictEqual(
					(await reader.search({ text: 'ad', exactTotal: true })).hits.map(({ id }) => id),
					empty ? [] : [nativeId('ad')]
				);
			} finally {
				await reader?.close();
				await unregister?.();
				await runtime?.stop();
			}
		});
	}
});

describe('a native full-text index that starts with a saved position and no coverage', function () {
	this.timeout(60_000);

	it('saves its coverage without resetting the index when nothing is left to deliver', async function () {
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') this.skip();
		if (!(await supportsPublishedFullTextBinding())) this.skip();
		const binding = await loadFullTextNativeBinding();
		setMainIsWorker(true);
		const Product = table({
			database: 'fulltext-coverage-without-delivery',
			table: 'Product',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }],
		});
		await Product.put('one', { title: 'waterproof boots' });
		const tail = [...Product.auditStore.getRange({ start: 1 })].at(-1).txnLogKey;
		const configuration = options(path.join(setupTestDBPath(), `native-coverage-${Date.now()}`), binding);
		const lifecycle = new NativeFullTextDerivedIndexLifecycle(configuration);
		await lifecycle.initialize({ reclaimRetired: false });
		const nativeId = `${Product.tableId}.${toBufferKey('one').toString('base64url')}`;
		// What a stop between an index's two saves leaves: every record indexed, the log position
		// saved, and no coverage for it.
		const seeded = await lifecycle.open();
		await seeded.applyMutationBatch(
			{
				upserts: [
					{
						id: nativeId,
						version: String(Product.primaryStore.getEntry('one').version),
						fields: { title: 'waterproof boots' },
					},
				],
				deletes: [],
			},
			{ assumeDistinctIds: true, rejectedUpsert: 'delete' }
		);
		await seeded.publish(encodeFullTextCursorPayload({ format: 1, logs: { local: tail } }));
		await seeded.close({ mode: 'require-clean' });

		let runtime;
		let unregister;
		let reader;
		let resets = 0;
		let scanned = 0;
		try {
			const backend = await createNativeFullTextDerivedIndexBackend({
				...configuration,
				id: configuration.indexId,
				beforeReset: async () => {
					resets++;
				},
			});
			runtime = new DerivedIndexRuntime(
				Product.auditStore,
				(_tableId, recordId) => {
					const entry = Product.primaryStore.getEntry(recordId);
					return entry?.value ? { version: entry.version, value: entry.value } : undefined;
				},
				{
					scanRecords: () => {
						scanned++;
						return [];
					},
				}
			);
			unregister = runtime.register({
				backend,
				projections: new Map([[Product.tableId, (record) => ({ title: record.title })]]),
				options: { maxFlushAgeMilliseconds: 10, rebuildBackoffMilliseconds: 10, maxRebuildAttempts: 2 },
			});
			const savedCursor = () => {
				const inspection = lifecycle.inspect();
				return inspection.state === 'checkpointed'
					? decodeFullTextCursorPayload(inspection.committedPayload)
					: undefined;
			};
			await waitFor(() => resets > 0 || scanned > 0 || savedCursor()?.coverage, 30_000);
			assert.strictEqual(resets, 0);
			assert.strictEqual(scanned, 0);
			assert.strictEqual(runtime.getReadiness(configuration.indexId).state, 'ready');
			assert.deepStrictEqual({ ...savedCursor().logs }, { local: tail });
			reader = await binding.openNativeFullTextReader({
				...upgradeNativeOptions(configuration, lifecycle),
				limits: readerLimits,
			});
			assert.deepStrictEqual(
				(await reader.search({ text: 'waterproof', limit: 10 })).hits.map(({ id }) => id),
				[nativeId]
			);
		} finally {
			await reader?.close();
			await unregister?.();
			await runtime?.stop();
		}
	});
});
