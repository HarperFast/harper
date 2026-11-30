const { getFullTextTestConfiguration, setFullTextTestConfiguration } = require('./fullTextTestConfiguration');
require('../testUtils');
const assert = require('node:assert');
const { getEventListeners } = require('node:events');
const { toBufferKey } = require('ordered-binary');
const { waitFor } = require('../waitFor');
const { publishDerivedIndexReadiness } = require('#src/resources/derivedIndexRuntime');
const { searchByIndex } = require('#src/resources/search');
const {
	FullTextQueryIndex,
	fullTextComparatorMode,
	pauseNativeFullTextQueryReaders,
	resumeNativeFullTextQueryReaders,
} = require('#src/resources/indexes/fullTextQueryIndex');
const { encodeFullTextCursorPayload } = require('#src/resources/indexes/fullTextDerivedIndex');
const { nativeFullTextIndexPath } = require('#src/resources/indexes/nativeFullTextDerivedIndexLifecycle');

function withTraversal(reader) {
	if (reader?.then) return reader.then(withTraversal);
	if (typeof reader.searchPage === 'function') return reader;
	reader.searchPage = async function ({ continuation, ...request }, options) {
		const offset = Number(continuation ?? 0);
		const result = await this.search({ ...request, offset }, options);
		const next = offset + result.hits.length;
		return {
			...result,
			totalRelation: 'exact',
			continuation: result.hits.length > 0 && next < result.total ? String(next) : undefined,
		};
	};
	return reader;
}

function sharedStore() {
	const buffers = new Map();
	const callbacks = new Map();
	const locks = new Set();
	let committedPosition;
	let monotonicTime = 100;
	const rootStore = {
		getMonotonicTimestamp: () => monotonicTime,
		listLogs: () => ['local'],
		useLog: () => ({
			getStats: () => ({
				lastCommittedPosition: committedPosition,
				nextLogPosition: committedPosition ?? { sequence: 0, offset: 0 },
			}),
		}),
	};
	return {
		buffers,
		rootStore,
		tryLock(key) {
			if (locks.has(key)) return false;
			locks.add(key);
			return true;
		},
		unlock(key) {
			locks.delete(key);
		},
		setEpoch(readinessId, epoch) {
			const buffer = buffers.get(`derived-index:${readinessId}:readiness`);
			Atomics.store(new BigInt64Array(buffer, buffer.byteLength - 16, 1), 0, epoch);
		},
		getUserSharedBuffer(name, proposed, options) {
			if (!buffers.has(name)) buffers.set(name, new SharedArrayBuffer(proposed.byteLength));
			const buffer = structuredClone(buffers.get(name));
			const listeners = callbacks.get(name) ?? new Set();
			callbacks.set(name, listeners);
			if (options?.callback) listeners.add(options.callback);
			buffer.notify = () => {
				for (const callback of listeners) setImmediate(callback);
			};
			buffer.cancel = () => options?.callback && listeners.delete(options.callback);
			return buffer;
		},
		setCoverage(readinessId, nanoseconds) {
			const buffer = buffers.get(`derived-index:${readinessId}:readiness`);
			new BigInt64Array(buffer, buffer.byteLength - 8, 1)[0] = nanoseconds;
		},
		setCommittedPosition(position) {
			committedPosition = position;
		},
		setTime(time) {
			monotonicTime = time;
		},
		listenerCount(readinessId) {
			return callbacks.get(`derived-index:${readinessId}:publication`)?.size ?? 0;
		},
		publish(readinessId, notify = true) {
			const name = `derived-index:${readinessId}:publication`;
			const revision = Atomics.add(new BigInt64Array(buffers.get(name), 0, 1), 0, 1n) + 1n;
			if (notify) for (const callback of callbacks.get(name) ?? []) setImmediate(callback);
			return revision;
		},
		publishSynchronously(readinessId) {
			const name = `derived-index:${readinessId}:publication`;
			const revision = Atomics.add(new BigInt64Array(buffers.get(name), 0, 1), 0, 1n) + 1n;
			for (const callback of callbacks.get(name) ?? []) callback();
			return revision;
		},
	};
}

function publicationPayload(logTimestamp = 1) {
	return encodeFullTextCursorPayload({ format: 1, logs: { local: logTimestamp }, coverage: { local: null } });
}

function nativeId(tableId, key) {
	return `${tableId}.${toBufferKey(key).toString('base64url')}`;
}

function definition() {
	return {
		name: 'catalogSearch',
		fields: [{ name: 'title', weight: 2, highlight: true }],
		analyzer: 'english@2',
		stopWords: true,
		positions: true,
		surfaceTerms: true,
		synonyms: [],
		highlighting: { fragmentLength: 120, maxFragments: 2 },
	};
}

function queryLimits(overrides = {}) {
	const maxSearchWindow = overrides.maxSearchWindow ?? 10_000;
	return {
		maxConfiguredQueryTerms: 1024,
		maxConfiguredQueryClauses: 4096,
		maxRecordIdBytes: 4_096,
		maxRecordVersionBytes: 4_096,
		maxCandidateIds: 1_024,
		maxCandidateBytes: 1024 * 1024,
		maxSearchWindow,
		maxSearchPageSize: maxSearchWindow,
		maxAutocompleteResults: Math.min(100, maxSearchWindow),
		maxSearchResponseBytes: 8 * 1024 * 1024,
		maxSearchBudgetMilliseconds: 30_000,
		maxTraceRecords: 10,
		maxTraceSourceBytes: Number.MAX_SAFE_INTEGER,
		...overrides,
	};
}

function attachCurrentCoverage(index, auditStore, readinessId) {
	auditStore.setCoverage(readinessId, 99_000_000n);
	index.attachDerivedHost({
		readiness: () => ({ state: 'ready' }),
		requestRebuild: () => true,
		waitForCoverage: async () => {},
	});
	return { publish: (notify) => auditStore.publish(readinessId, notify) };
}

function simpleQueryIndex({
	auditStore,
	readinessId,
	indexId = readinessId,
	payload,
	hits,
	onReload,
	onClose,
	onOpen,
	onTrace,
	onGetEntry,
	onSearch,
	onBinding,
	bindingReady,
	entryForKey,
	estimatedRecordCount = 20,
	isEntryCurrent,
	storeName = 'unused',
	sourceGeneration = 'generation',
	maxSearchWindow = 10,
	searchResult,
	searchPageResult,
}) {
	let committedPayload = payload;
	let reloads = 0;
	const index = new FullTextQueryIndex({
		Table: {
			tableId: 1,
			...(isEntryCurrent ? { isFullTextSearchEntryCurrent: isEntryCurrent } : null),
			primaryStore: {
				rootStore: auditStore.rootStore,
				getEstimatedKeyCount: () => estimatedRecordCount,
				getEntry: (key) => {
					onGetEntry?.(key);
					return entryForKey?.(key) ?? { version: 1, value: { title: 'shoe' } };
				},
			},
			_readTxnForContext: () => undefined,
		},
		definition: definition(),
		auditStore,
		readinessId,
		indexId,
		storePath: '/unused',
		storeName,
		sourceGeneration,
		limits: {},
		binding: {
			async runtimeInfo() {
				onBinding?.();
				if (bindingReady) await bindingReady;
				return {
					queryClassIsolationMinimumSearchThreads: 1,
					limits: queryLimits({ maxSearchWindow, maxTraceRecords: 10 }),
				};
			},
			async openNativeFullTextReader() {
				const readerId = onOpen?.();
				return withTraversal({
					...(onTrace ? { traceMatches: (request, records) => onTrace(request, records, readerId) } : null),
					get committedPayload() {
						return committedPayload;
					},
					async search(request) {
						onSearch?.(request);
						if (searchResult) return searchResult(request);
						const { offset = 0, limit } = request;
						const current = hits();
						return { total: current.length, totalRelation: 'exact', hits: current.slice(offset, offset + limit) };
					},
					async searchPage({ continuation, ...request }) {
						if (searchPageResult) return searchPageResult({ continuation, ...request });
						const offset = Number(continuation ?? 0);
						const result = await this.search({ ...request, offset });
						const next = offset + result.hits.length;
						return { ...result, continuation: next < result.total ? String(next) : undefined };
					},
					async reload() {
						reloads++;
						onReload?.();
					},
					async close() {
						onClose?.();
					},
				});
			},
		},
	});
	return {
		index,
		reloads: () => reloads,
		setPayload: (value) => (committedPayload = value),
	};
}

function readyQueryIndex(auditStore, readinessId, storeName) {
	publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
	const fixture = simpleQueryIndex({
		auditStore,
		readinessId,
		indexId: storeName,
		payload: publicationPayload(),
		hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
		storeName,
		sourceGeneration: readinessId,
	});
	attachCurrentCoverage(fixture.index, auditStore, readinessId);
	return fixture.index;
}

function gatedReaderIndex(auditStore, readinessId) {
	publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
	const state = {
		opens: 0,
		closes: 0,
		reloads: 0,
		searches: 0,
		openGate: undefined,
		reloadGate: undefined,
		coverageWaits: [],
	};
	const index = new FullTextQueryIndex({
		Table: {
			tableId: 1,
			primaryStore: { rootStore: auditStore.rootStore, getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
			_readTxnForContext: () => undefined,
		},
		definition: definition(),
		auditStore,
		readinessId,
		indexId: readinessId,
		storePath: '/unused',
		storeName: 'unused',
		sourceGeneration: 'generation',
		limits: {},
		binding: {
			async runtimeInfo() {
				return {
					queryClassIsolationMinimumSearchThreads: 1,
					limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
				};
			},
			async openNativeFullTextReader() {
				state.opens++;
				await state.openGate?.promise;
				return withTraversal({
					committedPayload: encodeFullTextCursorPayload({ format: 1, logs: { local: 1 } }),
					async search() {
						state.searches++;
						return { total: 1, totalRelation: 'exact', hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }] };
					},
					async reload() {
						state.reloads++;
						await state.reloadGate?.promise;
					},
					async close() {
						state.closes++;
						return state.onClose?.(state.closes);
					},
				});
			},
		},
	});
	auditStore.setCoverage(readinessId, 99_000_000n);
	index.attachDerivedHost({
		readiness: () => ({ state: 'ready' }),
		requestRebuild: () => true,
		waitForCoverage: async (_started, timeout) => {
			state.coverageWaits.push(timeout);
		},
	});
	return { index, state };
}

// Outlasts a 5 ms index wait, so only an acquisition bound independent of that wait lets the search finish.
async function releaseAfterElapsed(gate) {
	await new Promise((resolve) => setTimeout(resolve, 20));
	gate.resolve();
}

describe('full-text replay page protocol', () => {
	const { replayFullTextPrefix } = require('#src/resources/indexes/fullTextQueryProtocol');
	const prefix = [
		{ id: 'a', score: 3, version: '1' },
		{ id: 'b', score: 2, version: '1' },
		{ id: 'c', score: 1, version: '1' },
	];
	it('accounts for a prefix split over several lower-bound pages before returning new hits', () => {
		const first = { hits: prefix.slice(0, 1), totalRelation: 'lower-bound', continuation: 'next' };
		const one = replayFullTextPrefix(prefix, 3, first);
		assert.deepStrictEqual(one, { skipped: 1, remaining: 2, hits: [] });
		assert.strictEqual(first.totalRelation, 'lower-bound');
		const next = { id: 'd', score: 0, version: '1' };
		assert.deepStrictEqual(replayFullTextPrefix(prefix, one.remaining, { hits: [...prefix.slice(1), next] }), {
			skipped: 2,
			remaining: 0,
			hits: [next],
		});
	});
	it('rejects an empty page claiming more hits, a changed prefix and premature exhaustion', () => {
		for (const page of [
			{ hits: [], continuation: 'next' },
			{ hits: [{ ...prefix[0], version: '2' }], continuation: 'next' },
			{ hits: prefix.slice(0, 1) },
		])
			assert.throws(
				() => replayFullTextPrefix(prefix, 3, page),
				(error) => error.statusCode === 500
			);
		assert.deepStrictEqual(replayFullTextPrefix(undefined, 0, { hits: [] }), { skipped: 0, remaining: 0, hits: [] });
	});
});

describe('full-text traversal ordering guard', () => {
	it('requires a new page to advance by score and then UTF-8 ID order', () => {
		const { fullTextHitsAdvance } = require('#src/resources/indexes/fullTextQueryProtocol');
		assert.strictEqual(fullTextHitsAdvance({ id: 'z', score: 2 }, { id: 'a', score: 1 }), true);
		assert.strictEqual(fullTextHitsAdvance({ id: '\uE000', score: 1 }, { id: '😀', score: 1 }), true);
		assert.strictEqual(fullTextHitsAdvance({ id: 'a', score: 1 }, { id: 'a', score: 1 }), false);
		assert.strictEqual(fullTextHitsAdvance({ id: 'b', score: 1 }, { id: 'a', score: 1 }), false);
		assert.strictEqual(fullTextHitsAdvance({ id: 'a', score: 1 }, { id: 'b', score: 2 }), false);
	});
});

describe('FullTextQueryIndex', () => {
	it('rejects disallowed fuzzy controls before readiness waits or reader opens, even for zero results', async () => {
		const auditStore = sharedStore();
		const readinessId = 'early-fuzzy-policy';
		publishDerivedIndexReadiness(auditStore, readinessId, 'rebuilding');
		let opens = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [],
			onOpen: () => opens++,
		});
		try {
			const fuzzy = { text: 'catalog', mode: 'fuzzy', fuzzyDistance: 2 };
			const leaf = { text: 'catalog', mode: 'any' };
			for (const fullTextQuery of [
				undefined,
				{ operator: 'boost', boost: 2, clause: fuzzy },
				{ operator: 'optional', required: fuzzy, optional: [leaf] },
				{ operator: 'optional', required: leaf, optional: [{ operator: 'boost', boost: 2, clause: fuzzy }] },
				{ operator: 'and', clauses: [leaf, { operator: 'not', clause: fuzzy }] },
			])
				for (const waitForIndexMilliseconds of [0, 30000])
					for (const minResults of [0, 1])
						await assert.rejects(
							async () =>
								index.search(
									{
										comparator: 'matches_fuzzy',
										value: 'catalog',
										fuzzyDistance: 2,
										waitForIndexMilliseconds,
										fullTextQuery,
									},
									{},
									{ minResults }
								),
							(error) => error.statusCode === 400 && /maxFuzzyDistance/.test(error.message)
						);
			assert.strictEqual(opens, 0);
		} finally {
			await index.close();
		}
	});

	it('keeps a filled ordinary request out of native traversal admission', async () => {
		const auditStore = sharedStore();
		const readinessId = 'ordinary-query-admission';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), score: 1, version: '1' }],
			searchPageResult: () => {
				throw new Error('ordinary query must not enter traversal');
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		assert.strictEqual((await index.search({ comparator: 'matches', value: 'shoe' }, {}, { minResults: 1 })).length, 1);
		await index.close();
	});

	for (const filtered of [false, true])
		it(`rejects impossible replay work before traversal (${filtered ? 'filtered' : 'ordinary'})`, async () => {
			const previous = getFullTextTestConfiguration();
			const auditStore = sharedStore();
			const readinessId = `impossible-replay-${filtered}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			const hits = Array.from({ length: 1000 }, (_, i) => ({
				id: nativeId(1, `record-${i}`),
				version: '1',
				score: 1000 - i,
			}));
			let searches = 0;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				maxSearchWindow: 10000,
				hits: () => hits,
				onSearch: () => searches++,
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			try {
				setFullTextTestConfiguration({ ...previous, maxRawHitsPerRequest: 500 });
				await assert.rejects(
					index.search(
						{ comparator: 'matches', value: 'shoe' },
						{},
						{
							minResults: 300,
							...(filtered ? { filter: () => false } : null),
						}
					),
					(error) => error.statusCode === 400 && /maxRawHitsPerRequest/.test(error.message)
				);
				assert.strictEqual(searches, 1);
			} finally {
				setFullTextTestConfiguration(previous);
				await index.close();
			}
		});

	it('allows exhausted matches below the target when replay still fits the work budget', async () => {
		const previous = getFullTextTestConfiguration();
		const auditStore = sharedStore();
		const readinessId = 'exhausted-replay-budget';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 260 }, (_, i) => ({
			id: nativeId(1, `record-${i}`),
			version: '1',
			score: 260 - i,
		}));
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			maxSearchWindow: 10000,
			hits: () => hits,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		try {
			setFullTextTestConfiguration({ ...previous, maxRawHitsPerRequest: 600 });
			const result = await index.search({ comparator: 'matches', value: 'shoe' }, {}, { minResults: 500 });
			assert.strictEqual(result.length, 260);
		} finally {
			setFullTextTestConfiguration(previous);
			await index.close();
		}
	});

	for (const [count, budget, expectedCalls] of [
		[1000, 500, 1],
		[256, 512, 2],
		[1000, 550, 2],
	])
		it(`bounds replay with an uninformative lower-bound total (${count} hits, budget ${budget})`, async () => {
			const previous = getFullTextTestConfiguration();
			const auditStore = sharedStore();
			const readinessId = `lower-bound-replay-${count}-${budget}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			const hits = Array.from({ length: count }, (_, i) => ({
				id: nativeId(1, `record-${i}`),
				version: '1',
				score: count - i,
			}));
			let searches = 0;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				maxSearchWindow: 10000,
				hits: () => hits,
				searchResult: ({ limit }) => {
					searches++;
					return { total: limit, totalRelation: 'lower-bound', hits: hits.slice(0, limit) };
				},
				searchPageResult: ({ continuation, limit }) => {
					searches++;
					const offset = Number(continuation ?? 0);
					const page = hits.slice(offset, offset + limit);
					const next = offset + page.length;
					return {
						total: count,
						totalRelation: 'exact',
						hits: page,
						continuation: next < count ? String(next) : undefined,
					};
				},
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			try {
				setFullTextTestConfiguration({ ...previous, maxRawHitsPerRequest: budget });
				const search = index.search({ comparator: 'matches', value: 'shoe' }, {}, { minResults: 300 });
				if (count < 300) assert.strictEqual((await search).length, count);
				else
					await assert.rejects(
						search,
						(error) => error.statusCode === 400 && /maxRawHitsPerRequest/.test(error.message)
					);
				assert.strictEqual(searches, expectedCalls);
			} finally {
				setFullTextTestConfiguration(previous);
				await index.close();
			}
		});

	it('rejects an empty native page claiming a continuation', async () => {
		const auditStore = sharedStore();
		const readinessId = 'empty-traversal-page';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [],
			searchResult: () => ({
				total: 2,
				totalRelation: 'exact',
				hits: [{ id: nativeId(1, 'one'), score: 1, version: '1' }],
			}),
			searchPageResult: () => ({ total: 1, totalRelation: 'exact', hits: [], continuation: 'next' }),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		await assert.rejects(
			index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'pack' },
				{},
				{ minResults: 1, filter: () => false }
			),
			/empty page with more results/
		);
		await index.close();
	});

	it('keeps retained result limits independent from raw work and reports invalid configuration', async () => {
		const previous = getFullTextTestConfiguration();
		const auditStore = sharedStore();
		const readinessId = 'independent-results-budget';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let searches = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
			onSearch: () => searches++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		try {
			setFullTextTestConfiguration({
				...previous,
				maxRawHitsPerRequest: 500000,
				maxResultsPerRequest: 10,
			});
			await assert.rejects(
				index.search({ comparator: 'matches', value: 'shoe' }, {}, { minResults: 11 }),
				(error) => error.statusCode === 400 && /maxResultsPerRequest/.test(error.message)
			);
			assert.strictEqual(searches, 0);
			setFullTextTestConfiguration({ ...previous, maxRawHitsPerRequest: 0 });
			await assert.rejects(
				index.search({ comparator: 'matches', value: 'shoe' }, {}, { minResults: 1 }),
				(error) =>
					error.statusCode === 500 && /Invalid full-text configuration:.*maxRawHitsPerRequest/.test(error.message)
			);
			assert.strictEqual(searches, 0);
		} finally {
			setFullTextTestConfiguration(previous);
			await index.close();
		}
	});

	it('rejects unbounded results at the actual work or retained-result ceiling', async () => {
		const previous = getFullTextTestConfiguration();
		const auditStore = sharedStore();
		const readinessId = 'unbounded-result-budget';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let nativeHitCount = 200;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			maxSearchWindow: 1000,
			hits: () =>
				Array.from({ length: nativeHitCount }, (_, i) => ({
					id: nativeId(1, String(i)),
					score: 200 - i,
					version: '1',
				})),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		try {
			for (const count of [200, 2000]) {
				nativeHitCount = count;
				for (const name of ['maxRawHitsPerRequest', 'maxResultsPerRequest']) {
					setFullTextTestConfiguration({
						...previous,
						maxRawHitsPerRequest: 500,
						maxResultsPerRequest: 500,
						[name]: 100,
					});
					await assert.rejects(
						index.search({ comparator: 'matches', value: 'shoe' }, {}),
						(error) => error.statusCode === 400 && error.message.includes(`storage.fullText.${name}`)
					);
				}
			}
		} finally {
			setFullTextTestConfiguration(previous);
			await index.close();
		}
	});

	it('does not treat prototype property names as full-text comparators', () => {
		for (const comparator of ['constructor', 'toString', '__proto__'])
			assert.strictEqual(fullTextComparatorMode(comparator), undefined);
	});

	it('subscribes to publications only after the first query and cancels on close', async () => {
		const auditStore = sharedStore();
		const readinessId = 'lazy-publication-subscription';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		assert.strictEqual(auditStore.listenerCount(readinessId), 0);
		await index.search({ comparator: 'matches', value: 'shoe' }, {}, { minResults: 1 });
		assert.strictEqual(auditStore.listenerCount(readinessId), 1);
		await index.close();
		assert.strictEqual(auditStore.listenerCount(readinessId), 0);
	});

	it('does not subscribe when a delayed first query resumes after close', async () => {
		const auditStore = sharedStore();
		const readinessId = 'closed-before-first-query';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const start = Promise.withResolvers();
		const pending = index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'shoe', waitForIndexMilliseconds: 1000 },
			{ indexSearchStart: start.promise },
			{ minResults: 1 }
		);
		await index.close();
		start.resolve();
		await assert.rejects(pending, /closed/);
		assert.strictEqual(auditStore.listenerCount(readinessId), 0);
	});

	it('shares the loaded source entry with pushed-down record filters', async () => {
		const auditStore = sharedStore();
		const readinessId = 'single-source-load';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let reads = 0;
		let filteredEntry;
		let transactionChecks = 0;
		const index = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
			onGetEntry: () => {
				reads++;
				assert.strictEqual(transactionChecks, 1);
			},
		}).index;
		attachCurrentCoverage(index, auditStore, readinessId);
		await index.search(
			{ comparator: 'matches', value: 'shoe' },
			{},
			{
				minResults: 1,
				assertTransactionActive() {
					transactionChecks++;
				},
				filter(_key, entry) {
					filteredEntry = entry;
					return true;
				},
			}
		);
		assert.strictEqual(reads, 1);
		assert.strictEqual(transactionChecks, 1);
		assert.strictEqual(filteredEntry.value.title, 'shoe');
		await index.close();
	});

	it('filters stale hits, reloads on publication, and batches highlighting at native limits', async () => {
		const auditStore = sharedStore();
		const readinessId = 'fulltext:products:catalogSearch';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const tableId = 42;
		const entries = new Map([
			['one', { version: 2, value: { title: 'red running shoe' } }],
			['two', { version: 3, value: { title: 'blue running shoe' } }],
		]);
		const searches = [];
		const searchOptions = [];
		const traces = [];
		let traceComplete = true;
		let reloads = 0;
		let closes = 0;
		let readerOptions;
		const reader = {
			committedPayload: publicationPayload(),
			async reload() {
				reloads++;
			},
			async search(request, options) {
				searches.push(request);
				searchOptions.push(options);
				return {
					total: 3,
					totalRelation: 'exact',
					hits: [
						{ id: nativeId(tableId, 'stale'), version: '1', score: 9 },
						{ id: nativeId(tableId, 'one'), version: '2', score: 8 },
						{ id: nativeId(tableId, 'two'), version: '3', score: 7 },
					],
				};
			},
			async traceMatches(request, records, options) {
				traces.push({ request, records, options });
				return {
					complete: traceComplete,
					records: records.map(({ id }) => ({
						id,
						values: [
							{
								field: 'title',
								valueIndex: 0,
								spans: [{ start: 0, end: 3 }],
								fragments: [{ text: 'red running shoe', start: 0, spans: [{ start: 0, end: 3 }] }],
							},
						],
					})),
				};
			},
			async close() {
				closes++;
				return {};
			},
		};
		const binding = {
			async runtimeInfo() {
				return {
					queryClassIsolationMinimumSearchThreads: 3,
					limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10, maxTraceSourceBytes: 20 }),
				};
			},
			async openNativeFullTextReader(options) {
				readerOptions = options;
				return withTraversal(reader);
			},
		};
		const Table = {
			tableId,
			primaryStore: {
				getEntry: (key) => entries.get(key),
				getEstimatedKeyCount: () => 100,
			},
			_readTxnForContext: () => undefined,
		};
		const index = new FullTextQueryIndex({
			Table,
			definition: definition(),
			auditStore,
			readinessId,
			indexId: 'products-catalog-search',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {
				indexingThreads: 1,
				searchThreads: 2,
				writerMemoryBytes: 50_000_000,
				maxQueuedCommands: 16,
				maxQueuedBytes: 8_000_000,
				maxBatchBytes: 4_000_000,
			},
			binding,
		});
		const publication = attachCurrentCoverage(index, auditStore, readinessId);
		const condition = {
			attribute: 'catalogSearch',
			comparator: 'matches_all',
			value: 'running shoe',
			fullTextQuery: { text: 'running shoe', mode: 'all' },
			fullTextLeaves: [{ text: 'running shoe', mode: 'all' }],
			includeHighlights: true,
		};
		const first = await index.search(condition, {}, { minResults: 2 });
		assert.strictEqual(readerOptions.limits.searchThreads, 3);
		assert.deepStrictEqual(
			first.map(({ key, $score }) => ({ key, $score })),
			[
				{ key: 'one', $score: 8 },
				{ key: 'two', $score: 7 },
			]
		);
		assert.deepStrictEqual(searches[0].query, { text: 'running shoe', mode: 'all' });
		assert.strictEqual(searches[0].limit, 32);
		assert(searchOptions[0].remainingBudgetMilliseconds > 0);
		assert(searchOptions[0].remainingBudgetMilliseconds <= 30_000);
		assert.strictEqual(traces.length, 2);
		assert(traces.every(({ records }) => records.length === 1));
		assert(traces.every(({ options }) => options.remainingBudgetMilliseconds > 0));
		assert.deepStrictEqual(first[0].$highlights.title[0].spans, [{ start: 0, end: 3 }]);
		traceComplete = false;
		await assert.rejects(index.search(condition, {}, { minResults: 1 }), /incomplete highlights/);
		traceComplete = true;

		traces.length = 0;
		const paged = await index.search(condition, {}, { minResults: 2, resultOffset: 1 });
		assert.strictEqual(traces.length, 1);
		assert.strictEqual(traces[0].records[0].id, nativeId(tableId, 'two'));
		assert.strictEqual(paged[0].$highlights, undefined);
		assert(paged[1].$highlights);

		await index.search(condition, {}, { minResults: 1 });
		assert.strictEqual(reloads, 0);
		publication.publish(false);
		await index.search(condition, {}, { minResults: 1 });
		assert.strictEqual(reloads, 1);
		publication.publish();
		await waitFor(() => reloads === 2);
		await index.search(condition, {}, { minResults: 1 });
		assert.strictEqual(reloads, 2);
		assert.strictEqual(index.estimateCount(), 5);

		await index.close();
		assert.strictEqual(closes, 1);
	});

	it('coalesces publication notifications and certifies coverage from the reloaded reader', async () => {
		const auditStore = sharedStore();
		const readinessId = 'publication-race';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let payload = encodeFullTextCursorPayload({ format: 1, logs: { local: 1 } });
		let reloads = 0;
		const firstReload = Promise.withResolvers();
		const finishFirstReload = Promise.withResolvers();
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						get committedPayload() {
							return payload;
						},
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						async reload() {
							reloads++;
							if (reloads === 1) {
								firstReload.resolve();
								await finishFirstReload.promise;
							}
						},
						async close() {},
					});
				},
			},
		});
		const publication = attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await index.search(query, {}, { minResults: 1 });
		payload = publicationPayload(2);
		publication.publish();
		await firstReload.promise;
		publication.publish();
		finishFirstReload.resolve();
		await waitFor(() => reloads === 2);
		assert.strictEqual((await index.search({ ...query, maxIndexLagMilliseconds: 0 }, {}, { minResults: 1 })).length, 1);
		await index.close();
	});

	it('reloads the covering data publication before a waiting search', async () => {
		const auditStore = sharedStore();
		const readinessId = 'waiting-publication-generation';
		const firstPosition = { sequence: 1, offset: 10 };
		const secondPosition = { sequence: 1, offset: 20 };
		auditStore.setCommittedPosition(firstPosition);
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let visible = false;
		const fixture = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: encodeFullTextCursorPayload({
				format: 1,
				logs: { local: 1 },
				coverage: { local: firstPosition },
			}),
			hits: () => (visible ? [{ id: nativeId(1, 'one'), version: '1', score: 1 }] : []),
			onReload: () => (visible = true),
		});
		const { index } = fixture;
		auditStore.setCoverage(readinessId, 99_000_000n);
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => true,
			waitForCoverage: async () => {
				fixture.setPayload(
					encodeFullTextCursorPayload({
						format: 1,
						logs: { local: 2 },
						coverage: { local: secondPosition },
					})
				);
				auditStore.publish(readinessId, false);
			},
		});
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		assert.strictEqual((await index.search(query, {}, { minResults: 1 })).length, 0);

		auditStore.setCommittedPosition(secondPosition);
		const results = await index.search({ ...query, waitForIndexMilliseconds: 1000 }, {}, { minResults: 1 });
		assert.strictEqual(fixture.reloads(), 1);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			['one']
		);
		await index.close();
	});

	it('waits for a reader reload or reopen on a ready index whatever the index-wait budget', async () => {
		const auditStore = sharedStore();
		const readinessId = 'no-wait-reader-refresh';
		const { index, state } = gatedReaderIndex(auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await index.search(query, {}, { minResults: 1 });
		assert.strictEqual(state.opens, 1);

		for (const [step, condition] of [
			['explicit zero wait', { ...query, waitForIndexMilliseconds: 0 }],
			['omitted wait', query],
		]) {
			auditStore.publish(readinessId, false);
			state.reloadGate = Promise.withResolvers();
			const pending = index.search(condition, {}, { minResults: 1 });
			await releaseAfterElapsed(state.reloadGate);
			assert.strictEqual((await pending).length, 1, step);
		}
		assert.strictEqual(state.reloads, 2);
		assert.deepStrictEqual(state.coverageWaits, [], 'a no-wait search never waits for coverage');

		auditStore.publish(readinessId, false);
		state.reloadGate = Promise.withResolvers();
		const waiting = index.search(
			{ ...query, waitForIndexMilliseconds: 5 },
			{ indexSearchStart: Promise.resolve() },
			{ minResults: 1 }
		);
		await releaseAfterElapsed(state.reloadGate);
		assert.strictEqual((await waiting).length, 1, 'a reload longer than a positive wait still completes');
		assert.strictEqual(state.coverageWaits.length, 1);
		assert(state.coverageWaits[0] <= 5, 'the positive wait still bounds the coverage wait');

		auditStore.setEpoch(readinessId, 7n);
		state.openGate = Promise.withResolvers();
		const reopening = index.search({ ...query, waitForIndexMilliseconds: 0 }, {}, { minResults: 1 });
		await releaseAfterElapsed(state.openGate);
		assert.strictEqual((await reopening).length, 1);
		assert.strictEqual(state.opens, 2, 'a new owner epoch replaces the reader');

		auditStore.setCoverage(readinessId, 1n);
		await assert.rejects(
			index.search({ ...query, waitForIndexMilliseconds: 0, maxIndexLagMilliseconds: 25 }, {}, { minResults: 1 }),
			(error) => error.code === 'DERIVED_INDEX_LAGGING'
		);
		assert.deepStrictEqual([state.opens, state.reloads], [2, 3], 'lag is rejected without touching the reader');
		await index.close();
	});

	it('releases a reader acquired after its no-wait search was aborted', async () => {
		const auditStore = sharedStore();
		const readinessId = 'no-wait-reader-abort';
		const { index, state } = gatedReaderIndex(auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe', waitForIndexMilliseconds: 0 };
		await index.search(query, {}, { minResults: 1 });

		auditStore.publish(readinessId, false);
		state.reloadGate = Promise.withResolvers();
		const controller = new AbortController();
		const reason = new Error('client went away');
		const aborted = index.search(query, { signal: controller.signal }, { minResults: 1 });
		await waitFor(() => state.reloads === 1);
		controller.abort(reason);
		await assert.rejects(aborted, (error) => error === reason);
		state.reloadGate.resolve();

		assert.strictEqual((await index.search(query, {}, { minResults: 1 })).length, 1);
		assert.strictEqual(state.searches, 2, 'the aborted search never reaches the native reader');
		assert.strictEqual(state.reloads, 1);
		await index.close();
	});

	it('waits for the local query host to attach when shared readiness is already ready', async () => {
		const auditStore = sharedStore();
		const readinessId = 'waiting-local-query-host';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		auditStore.setCoverage(readinessId, 99_000_000n);
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
		});
		const pending = index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'shoe', waitForIndexMilliseconds: 1000 },
			{},
			{ minResults: 1 }
		);
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => true,
			waitForCoverage: async () => {},
		});
		assert.deepStrictEqual(
			(await pending).map(({ key }) => key),
			['one']
		);
		await index.close();
	});

	it('starts the shared wait deadline when lazy index execution begins', async () => {
		const auditStore = sharedStore();
		const readinessId = 'waiting-lazy-execution';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		auditStore.setCoverage(readinessId, 100_000_000n);
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
		});
		const start = Promise.withResolvers();
		const pending = index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'shoe', waitForIndexMilliseconds: 100 },
			{ indexSearchStart: start.promise },
			{ minResults: 1 }
		);
		await new Promise((resolve) => setTimeout(resolve, 150));
		start.resolve();
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => true,
			waitForCoverage: async () => {},
		});
		assert.deepStrictEqual(
			(await pending).map(({ key }) => key),
			['one']
		);
		await index.close();
	});

	it('shares one wait deadline across local host attachment and coverage', async () => {
		const auditStore = sharedStore();
		const readinessId = 'shared-host-coverage-deadline';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		auditStore.setCoverage(readinessId, 99_000_000n);
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
		});
		let coverageTimeout;
		let coverageStarted;
		const pending = index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'shoe', waitForIndexMilliseconds: 1000 },
			{ indexSearchStart: Promise.resolve() },
			{ minResults: 1 }
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		auditStore.setTime(200);
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => true,
			waitForCoverage: async (started, timeout) => {
				coverageStarted = started;
				coverageTimeout = timeout;
			},
		});
		await pending;
		assert.strictEqual(coverageStarted, 100_000_000n);
		assert(coverageTimeout > 0);
		assert(coverageTimeout < 1000);
		await index.close();
	});

	it('does not count expired native hits toward a bounded result page', async () => {
		const auditStore = sharedStore();
		const readinessId = 'expired-native-hit';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [
				{ id: nativeId(1, 'expired'), version: '1', score: 2 },
				{ id: nativeId(1, 'live'), version: '1', score: 1 },
			],
			entryForKey: (key) => ({
				version: 1,
				value: { title: key },
				...(key === 'expired' ? { expiresAt: Date.now() - 1 } : null),
			}),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'shoe' },
			{},
			{ minResults: 1 }
		);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			['live']
		);
		await index.close();
	});

	it('fails closed for source-invalidated entries that still match the native version', async () => {
		const auditStore = sharedStore();
		const readinessId = 'invalidated-native-hit';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => Array.from({ length: 11 }, (_, id) => ({ id: nativeId(1, id), version: '1', score: 11 - id })),
			entryForKey: (key) => ({ version: 1, value: { title: key }, metadataFlags: 1 }),
			isEntryCurrent: (entry) => entry.metadataFlags === 0,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		assert.deepStrictEqual(
			await index.search({ attribute: readinessId, comparator: 'matches', value: 'shoe' }, {}, { minResults: 1 }),
			[]
		);
		await index.close();
	});

	it('exhausts expired native matches beyond the ordinary window', async () => {
		const auditStore = sharedStore();
		const readinessId = 'expired-native-window';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => Array.from({ length: 11 }, (_, id) => ({ id: nativeId(1, id), version: '1', score: 11 - id })),
			entryForKey: (key) => ({ version: 1, value: { title: key }, expiresAt: Date.now() - 1 }),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		assert.deepStrictEqual(
			await index.search({ attribute: readinessId, comparator: 'matches', value: 'shoe' }, {}, { minResults: 1 }),
			[]
		);
		await index.close();
	});

	it('settles a waiting index search abandoned before its first result', async () => {
		const operationSettled = Promise.withResolvers();
		const customIndex = {
			filePrimary: true,
			search(_condition, context) {
				return context.indexSearchStart
					.then(() => {
						context.signal.throwIfAborted();
						return [];
					})
					.finally(operationSettled.resolve);
			},
		};
		const Table = {
			attributes: [],
			fullTextIndexes: [{ name: 'catalogSearch' }],
			fullTextQueryIndexes: { catalogSearch: { customIndex } },
			primaryKey: 'id',
			primaryStore: {},
		};
		const results = searchByIndex(
			{
				attribute: 'catalogSearch',
				comparator: 'matches',
				value: 'shoe',
				waitForIndexMilliseconds: 1000,
			},
			undefined,
			false,
			Table,
			{ context: {} }
		);
		await results.iterate({ async: true }).return();
		await Promise.race([
			operationSettled.promise,
			new Promise((_, reject) => setTimeout(() => reject(new Error('abandoned index search did not settle')), 250)),
		]);
	});

	it('keeps coverage-only publication off the data-freshness path', async () => {
		const auditStore = sharedStore();
		const readinessId = 'coverage-only-publication';
		const firstPosition = { sequence: 1, offset: 10 };
		const secondPosition = { sequence: 1, offset: 20 };
		auditStore.setCommittedPosition(firstPosition);
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const fixture = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: encodeFullTextCursorPayload({
				format: 1,
				logs: { local: 1 },
				coverage: { local: firstPosition },
			}),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
		});
		const { index } = fixture;
		auditStore.setCoverage(readinessId, 99_000_000n);
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => true,
			waitForCoverage: async () => {},
		});
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await index.search(query, {}, { minResults: 1 });
		assert.strictEqual((await index.search({ ...query, maxIndexLagMilliseconds: 0 }, {}, { minResults: 1 })).length, 1);

		auditStore.setCommittedPosition(secondPosition);
		assert.strictEqual(
			(await index.search({ ...query, waitForIndexMilliseconds: 1000 }, {}, { minResults: 1 })).length,
			1
		);
		await assert.rejects(
			index.search({ ...query, maxIndexLagMilliseconds: 0 }, {}, { minResults: 1 }),
			(error) => error.code === 'DERIVED_INDEX_LAGGING'
		);
		assert.strictEqual(fixture.reloads(), 0);

		fixture.setPayload(
			encodeFullTextCursorPayload({
				format: 1,
				logs: { local: 1 },
				coverage: { local: secondPosition },
			})
		);
		auditStore.publish(readinessId);
		await waitFor(() => fixture.reloads() === 1);
		assert.strictEqual((await index.search({ ...query, maxIndexLagMilliseconds: 0 }, {}, { minResults: 1 })).length, 1);
		await index.close();
	});

	it('fails closed and requests one rebuild for an invalid reader checkpoint', async () => {
		for (const payload of [undefined, 'not-json', encodeFullTextCursorPayload(undefined)]) {
			const auditStore = sharedStore();
			const readinessId = `invalid-reader-checkpoint-${String(payload)}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			let rebuilds = 0;
			let closes = 0;
			const index = new FullTextQueryIndex({
				Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
				definition: definition(),
				auditStore,
				readinessId,
				indexId: readinessId,
				storePath: '/unused',
				storeName: 'unused',
				sourceGeneration: 'generation',
				limits: {},
				binding: {
					async runtimeInfo() {
						return {
							queryClassIsolationMinimumSearchThreads: 1,
							limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
						};
					},
					async openNativeFullTextReader() {
						return withTraversal({
							committedPayload: payload,
							async search() {},
							async reload() {},
							async close() {
								closes++;
							},
						});
					},
				},
			});
			auditStore.setCoverage(readinessId, 99_000_000n);
			index.attachDerivedHost({
				readiness: () => ({ state: 'ready' }),
				requestRebuild: () => (rebuilds++, true),
				waitForCoverage: async () => {},
			});
			const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
			await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
			await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
			assert.strictEqual(rebuilds, 1);
			assert.strictEqual(closes, 2);
			await index.close();
		}
	});

	it('retires a warm reader that reloads without a durable cursor', async () => {
		const auditStore = sharedStore();
		const readinessId = 'cursorless-reader-reload';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let closes = 0;
		let rebuilds = 0;
		const fixture = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
			onClose: () => closes++,
			storeName: readinessId,
		});
		auditStore.setCoverage(readinessId, 99_000_000n);
		fixture.index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => (rebuilds++, true),
			waitForCoverage: async () => {},
		});
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		assert.strictEqual((await fixture.index.search(query, {}, { minResults: 1 })).length, 1);
		fixture.setPayload(encodeFullTextCursorPayload(undefined));
		auditStore.publish(readinessId);
		await waitFor(() => rebuilds === 1 && closes === 1);
		await assert.rejects(
			fixture.index.search(query, {}, { minResults: 1 }),
			(error) => error.name === 'IndexRebuildingError'
		);
		assert.strictEqual(rebuilds, 1);
		await fixture.index.close();
	});

	it('retries rebuild requests that throw or decline without consuming the repair latch', async () => {
		const auditStore = sharedStore();
		const readinessId = 'throwing-rebuild-request';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let rebuilds = 0;
		const index = new FullTextQueryIndex({
			Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({ committedPayload: undefined, async search() {}, async reload() {}, async close() {} });
				},
			},
		});
		auditStore.setCoverage(readinessId, 99_000_000n);
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild() {
				if (++rebuilds === 1) throw new Error('notification unavailable');
				if (rebuilds === 2) return false;
				return true;
			},
			waitForCoverage: async () => {},
		});
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
		await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
		await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
		assert.strictEqual(rebuilds, 3);
		await index.close();
	});

	it('does not consume the rebuild request before a derived host is attached', async () => {
		const auditStore = sharedStore();
		const readinessId = 'late-rebuild-host';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const index = new FullTextQueryIndex({
			Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({ committedPayload: undefined, async search() {}, async reload() {}, async close() {} });
				},
			},
		});
		auditStore.setCoverage(readinessId, 99_000_000n);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
		let rebuilds = 0;
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => (rebuilds++, true),
			waitForCoverage: async () => {},
		});
		await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
		assert.strictEqual(rebuilds, 1);
		await index.close();
	});

	for (const scoring of [false, true])
		for (const minResults of [0, 1])
			for (const maxIndexLagMilliseconds of [0, 5000])
				it(`preserves pre-abort before coverage or initialization (scoring ${scoring}, results ${minResults}, lag ${maxIndexLagMilliseconds})`, async () => {
					const auditStore = sharedStore();
					const readinessId = `pre-abort-${scoring}-${minResults}-${maxIndexLagMilliseconds}`;
					publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
					let bindings = 0;
					let opens = 0;
					const { index } = simpleQueryIndex({
						auditStore,
						readinessId,
						payload: publicationPayload(),
						hits: () => [],
						onBinding: () => bindings++,
						onOpen: () => opens++,
					});
					attachCurrentCoverage(index, auditStore, readinessId);
					const controller = new AbortController();
					const reason = new Error('already cancelled');
					controller.abort(reason);
					try {
						await assert.rejects(
							index.search(
								{
									attribute: readinessId,
									comparator: 'matches',
									value: 'shoe',
									maxIndexLagMilliseconds,
									...(scoring
										? { fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } } }
										: null),
								},
								{ signal: controller.signal },
								{ minResults }
							),
							(error) => error === reason
						);
						assert.strictEqual(bindings, 0);
						assert.strictEqual(opens, 0);
					} finally {
						await index.close();
					}
				});

	for (const minResults of [0, 1])
		it(`reports close after source wait without awaiting an absent host (results ${minResults})`, async () => {
			const auditStore = sharedStore();
			const readinessId = `closed-source-absent-host-${minResults}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			let bindings = 0;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				hits: () => [],
				onBinding: () => bindings++,
			});
			const sourceReady = Promise.withResolvers();
			let result;
			const pending = index
				.search(
					{
						attribute: readinessId,
						comparator: 'matches',
						value: 'shoe',
						waitForIndexMilliseconds: 5000,
						fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
					},
					{ indexSearchStart: sourceReady.promise },
					{ minResults }
				)
				.then(
					(value) => {
						result = { value };
					},
					(error) => {
						result = { error };
					}
				);
			try {
				await index.close();
				sourceReady.resolve();
				await new Promise((resolve) => setImmediate(resolve));
				assert(result, 'close must be reported before waiting for the host');
				assert.strictEqual(result.error?.statusCode, 503);
				assert.match(result.error.message, /closed/);
				assert.strictEqual(bindings, 0);
			} finally {
				sourceReady.resolve();
				index.attachDerivedHost({
					readiness: () => ({ state: 'ready' }),
					requestRebuild: () => true,
					waitForCoverage: async () => {},
				});
				await pending;
				await index.close();
			}
		});

	it('bounds cold scoring reader acquisition at the real shared deadline and observes its late failure', async function () {
		this.timeout(40000);
		const auditStore = sharedStore();
		const readinessId = 'cold-scoring-reader-deadline';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const bindingReady = Promise.withResolvers();
		let bindingStarted = false;
		let opens = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [],
			bindingReady: bindingReady.promise,
			onBinding: () => {
				bindingStarted = true;
			},
			onOpen: () => opens++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const controller = new AbortController();
		const bindingFailure = new Error('late binding rejection after reader deadline');
		const unhandled = [];
		const onUnhandled = (error) => {
			if (error === bindingFailure) unhandled.push(error);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			await assert.rejects(
				index.search(
					{
						attribute: readinessId,
						comparator: 'matches',
						value: 'shoe',
						waitForIndexMilliseconds: 0,
						fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
					},
					{ signal: controller.signal },
					{ minResults: 1 }
				),
				(error) =>
					error.statusCode === 503 &&
					error.message === 'Full-text reader acquisition timed out' &&
					error.code === undefined
			);
			assert.strictEqual(bindingStarted, true);
			assert.strictEqual(opens, 0);
			assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
			bindingReady.reject(bindingFailure);
			await index.close();
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepStrictEqual(unhandled, []);
		} finally {
			bindingReady.resolve();
			await index.close();
			process.removeListener('unhandledRejection', onUnhandled);
		}
	});

	it('closes a native reader returned after close without searching it', async () => {
		const auditStore = sharedStore();
		const readinessId = 'scoring-close-during-native-open';
		const { index, state } = gatedReaderIndex(auditStore, readinessId);
		state.openGate = Promise.withResolvers();
		const pending = index.search(
			{
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
			},
			{},
			{ minResults: 1 }
		);
		const rejected = assert.rejects(pending, (error) => error.statusCode === 503 && /closed/.test(error.message));
		try {
			await waitFor(() => state.opens === 1);
			const closing = index.close();
			state.openGate.resolve();
			await Promise.all([closing, rejected]);
			assert.strictEqual(state.closes, 1);
			assert.strictEqual(state.searches, 0);
		} finally {
			state.openGate.resolve();
			await index.close();
		}
	});

	for (const cleanup of ['reject-once', 'cleanup-error'])
		it(`tracks cleanup of a late native reader (${cleanup})`, async () => {
			const auditStore = sharedStore();
			const readinessId = `late-native-reader-${cleanup}`;
			const { index, state } = gatedReaderIndex(auditStore, readinessId);
			const cleanupError = new Error(`late-native-reader-cleanup-${cleanup}-${process.pid}`);
			state.onClose = (attempt) => {
				if (cleanup === 'reject-once' && attempt === 1) throw cleanupError;
				if (cleanup === 'cleanup-error') return { cleanupError };
			};
			state.openGate = Promise.withResolvers();
			const pending = index.search(
				{
					attribute: readinessId,
					comparator: 'matches',
					value: 'shoe',
					fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
				},
				{},
				{ minResults: 1 }
			);
			const rejected = assert.rejects(pending, (error) => error.statusCode === 503 && /closed/.test(error.message));
			try {
				await waitFor(() => state.opens === 1);
				const closing = index.close();
				state.openGate.resolve();
				await Promise.all([closing, rejected]);
				assert.strictEqual(state.closes, 1);
				assert.strictEqual(state.searches, 0);
				await index.close();
				assert.strictEqual(state.closes, cleanup === 'reject-once' ? 2 : 1);
				const fs = require('node:fs');
				const { getLogFilePath } = require('#src/utility/logging/harper_logger');
				await waitFor(() => fs.readFileSync(getLogFilePath(), 'utf8').includes(cleanupError.message));
			} finally {
				state.openGate.resolve();
				await index.close();
			}
		});

	for (const scoring of [false, true])
		it(`reports unknown strict coverage before cold binding settles (scoring ${scoring})`, async () => {
			const auditStore = sharedStore();
			const readinessId = `cold-coverage-${scoring}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			const bindingReady = Promise.withResolvers();
			let searches = 0;
			let opens = 0;
			let bindingStarted = false;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				hits: () => [],
				bindingReady: bindingReady.promise,
				onSearch: () => searches++,
				onOpen: () => opens++,
				onBinding: () => {
					bindingStarted = true;
				},
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			let result;
			const pending = index
				.search(
					{
						attribute: readinessId,
						comparator: 'matches',
						value: 'shoe',
						maxIndexLagMilliseconds: 0,
						...(scoring
							? { fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } } }
							: null),
					},
					{}
				)
				.then(
					(value) => {
						result = { value };
					},
					(error) => {
						result = { error };
					}
				);
			try {
				await new Promise((resolve) => setImmediate(resolve));
				assert(result, 'coverage failure must not wait for native binding initialization');
				assert.strictEqual(result.error?.name, 'DerivedIndexLagError');
				assert.strictEqual(result.error.statusCode, 503);
				assert.strictEqual(searches, 0);
				assert.strictEqual(bindingStarted, true, 'the refused query starts a background reader refresh');
				bindingReady.resolve();
				await waitFor(() => opens === 1);
				await new Promise((resolve) => setImmediate(resolve));
				assert.deepStrictEqual(
					await index.search(
						{
							attribute: readinessId,
							comparator: 'matches',
							value: 'shoe',
							maxIndexLagMilliseconds: 0,
							...(scoring
								? { fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } } }
								: null),
						},
						{},
						{ minResults: 1 }
					),
					[]
				);
				assert.strictEqual(searches, 1);
			} finally {
				bindingReady.resolve();
				await pending;
				await index.close();
			}
		});

	it('loads a cold scoring reader independently of the index-wait budget', async () => {
		for (const waitForIndexMilliseconds of [0, undefined, 5]) {
			const auditStore = sharedStore();
			const readinessId = `cold-scoring-reader-${waitForIndexMilliseconds ?? 'omitted'}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			const bindingReady = Promise.withResolvers();
			let bindingStarted = false;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
				bindingReady: bindingReady.promise,
				onBinding: () => {
					bindingStarted = true;
				},
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			try {
				const pending = index.search(
					{
						attribute: readinessId,
						comparator: 'matches',
						value: 'shoe',
						waitForIndexMilliseconds,
						fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
					},
					{},
					{ minResults: 1 }
				);
				await waitFor(() => bindingStarted);
				await releaseAfterElapsed(bindingReady);
				assert.deepStrictEqual(
					(await pending).map(({ key }) => key),
					['one']
				);
			} finally {
				bindingReady.resolve();
				await index.close();
			}
		}
	});

	for (const waitForIndexMilliseconds of [0, 5000]) {
		it(`does not initialize a reader for zero-result scoring (wait ${waitForIndexMilliseconds})`, async () => {
			const auditStore = sharedStore();
			const readinessId = `zero-scoring-reader-${waitForIndexMilliseconds}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			let bindings = 0;
			let opens = 0;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				hits: () => [],
				onBinding: () => bindings++,
				onOpen: () => opens++,
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			const query = {
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				waitForIndexMilliseconds,
				fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
			};
			try {
				assert.deepStrictEqual(await index.search(query, {}, { minResults: 0 }), []);
				assert.strictEqual(bindings, 0);
				assert.strictEqual(opens, 0);
				await index.close();
				await assert.rejects(
					index.search(query, {}, { minResults: 0 }),
					(error) => error.statusCode === 503 && /closed/.test(error.message)
				);
			} finally {
				await index.close();
			}
		});

		it(`reuses a cold reader after scoring cancellation without executing the cancelled query (wait ${waitForIndexMilliseconds})`, async function () {
			this.timeout(2000);
			const auditStore = sharedStore();
			const readinessId = `cold-scoring-abort-${waitForIndexMilliseconds}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			const bindingReady = Promise.withResolvers();
			let opens = 0;
			let closes = 0;
			let searches = 0;
			let bindingStarted = false;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
				onOpen: () => opens++,
				onClose: () => closes++,
				onSearch: () => searches++,
				onBinding: () => {
					bindingStarted = true;
				},
				bindingReady: bindingReady.promise,
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			const controller = new AbortController();
			const reason = new Error('cancel cold scoring');
			const query = {
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				waitForIndexMilliseconds,
				fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
			};
			try {
				const pending = index.search(query, { signal: controller.signal }, { minResults: 1 });
				await waitFor(() => bindingStarted);
				controller.abort(reason);
				await assert.rejects(pending, (error) => error === reason);
				assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
				assert.strictEqual(opens, 0);
				assert.strictEqual(searches, 0);
				bindingReady.resolve();
				assert.strictEqual((await index.search(query, {}, { minResults: 1 })).length, 1);
				assert.strictEqual(opens, 1);
				assert.strictEqual(searches, 1);
			} finally {
				bindingReady.resolve();
				await index.close();
			}
			assert.strictEqual(closes, 1);
		});

		it(`does not open a reader when closed during scoring initialization (wait ${waitForIndexMilliseconds})`, async () => {
			const auditStore = sharedStore();
			const readinessId = `cold-scoring-close-${waitForIndexMilliseconds}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			const bindingReady = Promise.withResolvers();
			let bindingStarted = false;
			let opens = 0;
			let closes = 0;
			let searches = 0;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				hits: () => [],
				onBinding: () => {
					bindingStarted = true;
				},
				bindingReady: bindingReady.promise,
				onOpen: () => opens++,
				onClose: () => closes++,
				onSearch: () => searches++,
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			try {
				const pending = index.search(
					{
						attribute: readinessId,
						comparator: 'matches',
						value: 'shoe',
						waitForIndexMilliseconds,
						fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
					},
					{},
					{ minResults: 1 }
				);
				const rejected = assert.rejects(pending, (error) => error.statusCode === 503 && /closed/.test(error.message));
				await waitFor(() => bindingStarted);
				const closing = index.close();
				bindingReady.resolve();
				await Promise.all([closing, rejected]);
				assert.strictEqual(opens, 0);
				assert.strictEqual(closes, 0);
				assert.strictEqual(searches, 0);
			} finally {
				bindingReady.resolve();
				await index.close();
			}
		});
	}

	for (const phase of ['binding', 'host']) {
		it(`preserves explicit null cancellation during cold scoring ${phase} acquisition`, async () => {
			const auditStore = sharedStore();
			const readinessId = `null-cancellation-${phase}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			const bindingReady = Promise.withResolvers();
			let bindingStarted = false;
			let searches = 0;
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				payload: publicationPayload(),
				hits: () => [],
				bindingReady: bindingReady.promise,
				onBinding: () => {
					bindingStarted = true;
				},
				onSearch: () => searches++,
			});
			if (phase === 'binding') attachCurrentCoverage(index, auditStore, readinessId);
			const controller = new AbortController();
			try {
				const pending = index.search(
					{
						attribute: readinessId,
						comparator: 'matches',
						value: 'shoe',
						waitForIndexMilliseconds: 5000,
						fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
					},
					{ signal: controller.signal },
					{ minResults: 1 }
				);
				const outcome = pending.then(
					() => ({ fulfilled: true }),
					(reason) => ({ reason })
				);
				if (phase === 'binding') await waitFor(() => bindingStarted);
				else await waitFor(() => getEventListeners(controller.signal, 'abort').length > 0);
				if (phase === 'host') attachCurrentCoverage(index, auditStore, readinessId);
				controller.abort(null);
				const closing = phase === 'host' ? index.close() : undefined;
				assert.deepStrictEqual(await outcome, { reason: null });
				await closing;
				assert.strictEqual(searches, 0);
				assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
			} finally {
				bindingReady.resolve();
				await index.close();
			}
		});
	}

	it('observes a binding rejection after a scoring request is cancelled', async function () {
		this.timeout(2000);
		const auditStore = sharedStore();
		const readinessId = 'cancelled-scoring-binding-rejection';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const bindingReady = Promise.withResolvers();
		let bindingStarted = false;
		let opens = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [],
			bindingReady: bindingReady.promise,
			onBinding: () => {
				bindingStarted = true;
			},
			onOpen: () => opens++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const controller = new AbortController();
		const reason = new Error('cancel pending scoring reader');
		const bindingFailure = new Error('delayed scoring binding failure');
		const unhandled = [];
		const onUnhandled = (error) => {
			if (error === bindingFailure) unhandled.push(error);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			const pending = index.search(
				{
					attribute: readinessId,
					comparator: 'matches',
					value: 'shoe',
					fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
				},
				{ signal: controller.signal },
				{ minResults: 1 }
			);
			await waitFor(() => bindingStarted);
			controller.abort(reason);
			await assert.rejects(pending, (error) => error === reason);
			bindingReady.reject(bindingFailure);
			await index.close();
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepStrictEqual(unhandled, []);
			assert.strictEqual(opens, 0);
			assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
		} finally {
			bindingReady.resolve();
			await index.close();
			process.removeListener('unhandledRejection', onUnhandled);
		}
	});

	it('rejects zero-result scoring when closed while waiting for the source transaction', async () => {
		const auditStore = sharedStore();
		const readinessId = 'zero-scoring-close-source';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let bindings = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [],
			onBinding: () => bindings++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const sourceReady = Promise.withResolvers();
		const pending = index.search(
			{
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				waitForIndexMilliseconds: 5000,
				fullTextQuery: { operator: 'boost', boost: 2, clause: { text: 'shoe', mode: 'any' } },
			},
			{ indexSearchStart: sourceReady.promise },
			{ minResults: 0 }
		);
		const rejected = assert.rejects(pending, (error) => error.statusCode === 503 && /closed/.test(error.message));
		try {
			await index.close();
			sourceReady.resolve();
			await rejected;
			assert.strictEqual(bindings, 0);
		} finally {
			sourceReady.resolve();
			await index.close();
		}
	});

	it('does not open native storage before shared readiness is ready', async () => {
		const auditStore = sharedStore();
		let opens = 0;
		const index = new FullTextQueryIndex({
			Table: { tableId: 1, primaryStore: {} },
			definition: definition(),
			auditStore,
			readinessId: 'not-ready',
			indexId: 'not-ready',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async openNativeFullTextReader() {
					opens++;
				},
			},
		});
		index.attachDerivedHost({
			readiness: () => ({ state: 'unknown' }),
			requestRebuild: () => false,
			waitForCoverage: async () => {},
		});
		await assert.rejects(
			index.search({ attribute: 'not-ready', comparator: 'matches', value: 'shoe' }, {}),
			(error) => error.name === 'IndexRebuildingError'
		);
		assert.strictEqual(opens, 0);
	});

	it('retries native capability discovery without unused candidate limits after a transient failure', async () => {
		const auditStore = sharedStore();
		const readinessId = 'binding-retry';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let probes = 0;
		let opens = 0;
		const index = new FullTextQueryIndex({
			Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					if (++probes === 1) throw new Error('temporary capability probe failure');
					const limits = queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 });
					delete limits.maxCandidateIds;
					delete limits.maxCandidateBytes;
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits,
					};
				},
				async openNativeFullTextReader() {
					opens++;
					return withTraversal({
						async search() {
							return { total: 0, totalRelation: 'exact', hits: [] };
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await assert.rejects(index.search(query, {}), /Full-text search on 'catalogSearch' failed/);
		assert.deepStrictEqual(await index.search(query, {}), []);
		assert.strictEqual(probes, 2);
		assert.strictEqual(opens, 1);
		await index.close();
	});

	it('rejects incomplete injected query capability contracts before opening a reader', async () => {
		const auditStore = sharedStore();
		for (const missing of [
			'maxAutocompleteResults',
			'maxRecordIdBytes',
			'maxRecordVersionBytes',
			'maxSearchWindow',
			'maxSearchPageSize',
			'maxSearchResponseBytes',
			'maxSearchBudgetMilliseconds',
			'maxTraceRecords',
			'maxTraceSourceBytes',
		]) {
			const readinessId = `binding-capabilities-${missing}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			let opens = 0;
			const index = new FullTextQueryIndex({
				Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
				definition: definition(),
				auditStore,
				readinessId,
				indexId: readinessId,
				storePath: '/unused',
				storeName: 'unused',
				sourceGeneration: 'generation',
				limits: {},
				binding: {
					async runtimeInfo() {
						const limits = queryLimits();
						delete limits[missing];
						return { queryClassIsolationMinimumSearchThreads: 1, limits };
					},
					async openNativeFullTextReader() {
						opens++;
					},
				},
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			await assert.rejects(
				index.search({ attribute: readinessId, comparator: 'matches', value: 'shoe' }, {}),
				/Full-text search on 'catalogSearch' failed/
			);
			assert.strictEqual(opens, 0);
			await index.close();
		}
	});

	it('rejects native response envelopes that cannot hold a hit and clamps autocomplete', async () => {
		const search = async (readinessId, overrides, comparator = 'matches', expectedOpens = 1) => {
			const auditStore = sharedStore();
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			let opens = 0;
			let request;
			const index = new FullTextQueryIndex({
				Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
				definition: definition(),
				auditStore,
				readinessId,
				indexId: readinessId,
				storePath: '/unused',
				storeName: 'unused',
				sourceGeneration: 'generation',
				limits: {},
				binding: {
					async runtimeInfo() {
						return {
							queryClassIsolationMinimumSearchThreads: 1,
							limits: queryLimits({
								maxRecordIdBytes: 1,
								maxRecordVersionBytes: 1,
								maxAutocompleteResults: 2,
								...overrides,
							}),
						};
					},
					async openNativeFullTextReader() {
						opens++;
						return withTraversal({
							async search(searchRequest) {
								request = searchRequest;
								return { total: 0, totalRelation: 'exact', hits: [] };
							},
							committedPayload: publicationPayload(),
							async reload() {},
							async close() {},
						});
					},
				},
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			try {
				const results = await index.search({ attribute: readinessId, comparator, value: 'shoe' }, {});
				return { request, results };
			} finally {
				await index.close();
				assert.strictEqual(opens, expectedOpens);
			}
		};
		await assert.rejects(
			search('response-cannot-hold-hit', { maxSearchResponseBytes: 96 }, 'matches', 0),
			(error) => error.statusCode === 500 && error.message === "Full-text search on 'catalogSearch' failed"
		);
		assert.deepStrictEqual((await search('response-clamps-autocomplete', { maxSearchResponseBytes: 111 })).results, []);
		const autocomplete = await search(
			'response-clamps-autocomplete-query',
			{ maxSearchResponseBytes: 111 },
			'matches_prefix'
		);
		assert.deepStrictEqual(autocomplete.results, []);
		assert.strictEqual(autocomplete.request.limit, 1);
		assert.deepStrictEqual(
			(await search('response-autocomplete-boundary', { maxSearchResponseBytes: 112 })).results,
			[]
		);
	});

	it('maps native query failures without exposing native details', async () => {
		const auditStore = sharedStore();
		publishDerivedIndexReadiness(auditStore, 'query-errors', 'ready');
		const errors = [
			Object.assign(new Error('expanded secret details'), { code: 'E_PREFIX_TOO_BROAD' }),
			Object.assign(new Error('invalid native details'), { code: 'E_INVALID_ARGUMENT' }),
			new Error('storage path and internal details'),
		];
		const index = new FullTextQueryIndex({
			Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
			definition: definition(),
			auditStore,
			readinessId: 'query-errors',
			indexId: 'query-errors',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxAutocompleteResults: 100, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							throw errors.shift();
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, 'query-errors');
		const query = { attribute: 'query-errors', comparator: 'matches_prefix', value: 's' };
		await assert.rejects(
			index.search(query, {}),
			(error) =>
				error.statusCode === 400 &&
				error.message === "Full-text prefix on 'catalogSearch' is too broad; use a longer prefix"
		);
		await assert.rejects(
			index.search(query, {}),
			(error) =>
				error.statusCode === 400 &&
				error.message ===
					"Full-text query on 'catalogSearch' is invalid; check its syntax and storage.fullText.query limits"
		);
		await assert.rejects(
			index.search(query, {}),
			(error) => error.statusCode === 500 && error.message === "Full-text search on 'catalogSearch' failed"
		);
		await index.close();
	});

	it('retries a transient reload failure on the existing reader', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-reconfigure';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const entry = { version: 1, value: { title: 'running shoe' } };
		const opens = [];
		let closes = 0;
		let failReload = false;
		const binding = {
			async runtimeInfo() {
				return {
					queryClassIsolationMinimumSearchThreads: 1,
					limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
				};
			},
			async openNativeFullTextReader(options) {
				opens.push(structuredClone(options));
				return withTraversal({
					async search() {
						return {
							total: 1,
							totalRelation: 'exact',
							hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
						};
					},
					committedPayload: publicationPayload(),
					async reload() {
						if (failReload) {
							failReload = false;
							throw Object.assign(new Error('reload failed'), { code: 'E_RELOAD_FAILED' });
						}
					},
					async close() {
						closes++;
					},
				});
			},
		};
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => entry },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding,
		});
		const publication = attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await index.search(query, {}, { minResults: 1 });
		index.updateDefinition({ ...definition(), fields: [{ name: 'title', weight: 7, highlight: true }] });
		await index.search(query, {}, { minResults: 1 });
		assert.strictEqual(opens.length, 2);
		assert.strictEqual(opens[1].fields[0].weight, 7);

		publication.publish();
		failReload = true;
		await assert.rejects(index.search(query, {}, { minResults: 1 }), (error) => error.name === 'DerivedIndexLagError');
		await index.search(query, {}, { minResults: 1 });
		assert.strictEqual(opens.length, 2);
		assert.strictEqual(closes, 1);
		await index.close();
		assert.strictEqual(closes, 2);
	});

	it('reopens a reader after repeated reload failures', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-reload-reopen';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let opens = 0;
		let closes = 0;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'running shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused-reload-reopen',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					opens++;
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {
							throw Object.assign(new Error('reload failed'), { code: 'E_RELOAD_FAILED' });
						},
						async close() {
							closes++;
						},
					});
				},
			},
		});
		const publication = attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await index.search(query, {}, { minResults: 1 });
		publication.publish();
		for (let attempt = 0; attempt < 3; attempt++)
			await assert.rejects(
				index.search(query, {}, { minResults: 1 }),
				(error) => error.name === 'DerivedIndexLagError'
			);
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual(closes, 1);
		await index.search(query, {}, { minResults: 1 });
		assert.strictEqual(opens, 2);
		await index.close();
	});

	it('bounds unbounded searches but permits bounded requests beyond the native result window', async () => {
		const auditStore = sharedStore();
		publishDerivedIndexReadiness(auditStore, 'query-window', 'ready');
		let searches = 0;
		let lastRequest;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: {
					getEntry: (key) => ({ version: 1, value: { title: key } }),
				},
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId: 'query-window',
			indexId: 'query-window',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 2, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search(request) {
							searches++;
							lastRequest = request;
							return {
								total: 3,
								totalRelation: 'exact',
								hits: [
									{ id: nativeId(1, 'one'), version: '1', score: 2 },
									{ id: nativeId(1, 'two'), version: '1', score: 1 },
									{ id: nativeId(1, 'three'), version: '1', score: 0 },
								].slice(request.offset ?? 0, (request.offset ?? 0) + request.limit),
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, 'query-window');
		const query = { attribute: 'query-window', comparator: 'matches', value: 'shoe' };
		assert.deepStrictEqual(await index.search(query, {}, { minResults: 0 }), []);
		assert.strictEqual(searches, 0);
		assert.strictEqual((await index.search(query, {}, { minResults: 3 })).length, 3);
		await assert.rejects(index.search(query, {}), /exceeds the 2-result search window/);
		assert.strictEqual(lastRequest.exactTotal, true);
		await index.close();
	});

	it('pages unbounded searches instead of reading the native window in one turn', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-paging';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 300 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 300 - index,
		}));
		const requests = [];
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: (key) => ({ version: 1, value: { title: key } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search(request) {
							requests.push(request);
							return {
								total: hits.length,
								totalRelation: 'exact',
								hits: hits.slice(request.offset, request.offset + request.limit),
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search({ attribute: readinessId, comparator: 'matches', value: 'shoe' }, {});
		assert.strictEqual(results.length, 300);
		assert.deepStrictEqual(
			requests.map(({ offset, limit, exactTotal }) => ({ offset, limit, exactTotal })),
			[
				{ offset: 0, limit: 256, exactTotal: true },
				{ offset: 0, limit: 512, exactTotal: undefined },
			]
		);
		await index.close();
	});

	it('grows zero-yield native pages within the response envelope', async () => {
		const auditStore = sharedStore();
		const readinessId = 'adaptive-filtered-paging';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 4_000 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 4_000 - index,
		}));
		const requests = [];
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			maxSearchWindow: 4_000,
			onSearch: (request) => requests.push(request),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				minResults: 20,
				filter: (key) => Number(String(key).slice('record-'.length)) >= 3_381,
			}
		);
		assert.deepStrictEqual(
			requests.map(({ offset, limit }) => ({ offset, limit })),
			[
				{ offset: 0, limit: 40 },
				{ offset: 0, limit: 200 },
				{ offset: 200, limit: 640 },
				{ offset: 840, limit: 1_022 },
				{ offset: 1_862, limit: 1_022 },
				{ offset: 2_884, limit: 1_022 },
			]
		);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			Array.from({ length: 20 }, (_value, index) => `record-${3_381 + index}`)
		);
		await index.close();
	});

	it('sizes the next bounded native page from observed filter yield', async () => {
		const auditStore = sharedStore();
		const readinessId = 'adaptive-positive-yield';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 1_000 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 1_000 - index,
		}));
		const requests = [];
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			maxSearchWindow: 1_000,
			onSearch: (request) => requests.push(request),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'shoe' },
			{},
			{
				minResults: 20,
				filter: (key) => key === 'record-0' || key === 'record-20' || Number(key.slice('record-'.length)) >= 700,
			}
		);
		assert.deepStrictEqual(
			requests.map(({ offset, limit }) => ({ offset, limit })),
			[
				{ offset: 0, limit: 40 },
				{ offset: 0, limit: 760 },
			]
		);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			['record-0', 'record-20', ...Array.from({ length: 18 }, (_value, offset) => `record-${700 + offset}`)]
		);
		await index.close();
	});

	it('uses a complete point probe before loading authoritative records', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-point-probe';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 100 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 100 - index,
		}));
		let reads = 0;
		let filters = 0;
		let collections = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 100,
			maxSearchWindow: 100,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				minResults: 1,
				filter: () => {
					filters++;
					return true;
				},
				candidateKeys: {
					estimatedCount: 50,
					collect: () => {
						collections++;
						return null;
					},
					probe: {
						complete: true,
						estimatedCount: 50,
						maxReadsPerCandidate: 1,
						has: (key) => key === 'record-50',
					},
				},
			}
		);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			['record-50']
		);
		assert.strictEqual(collections, 0, 'the broad condition must not be materialized');
		assert.strictEqual(reads, 1, 'probe misses must not load source records');
		assert.strictEqual(filters, 0, 'a complete probe decides the companion predicate');
		await index.close();
	});

	it('keeps the record predicate behind an incomplete point probe', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-residual-probe';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 4 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 4 - index,
		}));
		const loaded = [];
		const filtered = [];
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 4,
			onGetEntry: (key) => loaded.push(key),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				minResults: 1,
				filter: (key) => {
					filtered.push(key);
					return key === 'record-3';
				},
				candidateKeys: {
					estimatedCount: 1,
					collect: () => null,
					probe: {
						complete: false,
						estimatedCount: 1,
						maxReadsPerCandidate: 1,
						has: (key) => key === 'record-2' || key === 'record-3',
					},
				},
			}
		);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			['record-3']
		);
		assert.deepStrictEqual(loaded, ['record-2', 'record-3']);
		assert.deepStrictEqual(filtered, ['record-2', 'record-3']);
		await index.close();
	});

	it('skips point probes that are not expected to avoid source reads', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-unprofitable-probe';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 5 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 5 - index,
		}));
		let reads = 0;
		let probes = 0;
		let filters = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 5,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				minResults: 1,
				filter: () => {
					filters++;
					return true;
				},
				candidateKeys: {
					estimatedCount: 5,
					collect: () => null,
					probe: {
						complete: true,
						estimatedCount: 5,
						maxReadsPerCandidate: 1,
						has: () => {
							probes++;
							return true;
						},
					},
				},
			}
		);
		assert.strictEqual(results.length, 1);
		assert.strictEqual(probes, 0);
		assert.strictEqual(reads, 1);
		assert.strictEqual(filters, 1);
		await index.close();
	});

	it('prices an incomplete probe from the conditions it covers', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-probe-selectivity';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 2 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 2 - index,
		}));
		let probes = 0;
		let reads = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 100,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				minResults: 1,
				filter: (key) => key === 'record-1',
				candidateKeys: {
					estimatedCount: 1,
					collect: () => null,
					probe: {
						complete: false,
						estimatedCount: 100,
						maxReadsPerCandidate: 1,
						has: () => {
							probes++;
							return true;
						},
					},
				},
			}
		);
		assert.strictEqual(results[0].key, 'record-1');
		assert.strictEqual(probes, 0);
		assert.strictEqual(reads, 2);
		await index.close();
	});

	it('falls back from costly point probes without changing filtered results', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-probe-cost';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 5 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 5 - index,
		}));
		let reads = 0;
		let probes = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 5,
			maxSearchWindow: 5,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const search = (maxReadsPerCandidate) =>
			index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'pack' },
				{},
				{
					minResults: 1,
					filter: (key) => key === 'record-3',
					candidateKeys: {
						estimatedCount: 1,
						collect: () => null,
						probe: {
							complete: true,
							estimatedCount: 1,
							maxReadsPerCandidate,
							has: (key) => {
								probes++;
								return key === 'record-3';
							},
						},
					},
				}
			);
		const probed = await search(4);
		assert.deepStrictEqual(
			probed.map(({ key }) => key),
			['record-3']
		);
		assert.strictEqual(probes, 4);
		assert.strictEqual(reads, 1);
		probes = 0;
		reads = 0;
		const fallback = await search(5);
		assert.deepStrictEqual(
			fallback.map(({ key }) => key),
			['record-3']
		);
		assert.strictEqual(probes, 0);
		assert.strictEqual(reads, 4);
		await index.close();
	});

	it('backs off a failing candidate-key collection between requests', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-collection-failure';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 2 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 2 - index,
		}));
		let collectionAttempts = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 100,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const search = () =>
			index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'pack' },
				{},
				{
					minResults: 1,
					filter: (key) => key === 'record-1',
					candidateKeys: {
						estimatedCount: 1,
						collect: () => {
							collectionAttempts++;
							throw new Error('injected collection failure');
						},
					},
				}
			);
		assert.strictEqual((await search())[0].key, 'record-1');
		assert.strictEqual((await search())[0].key, 'record-1');
		assert.strictEqual(collectionAttempts, 1);
		await index.close();
	});

	it('does not let an older collection success clear a newer failure backoff', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-collection-failure-epoch';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const collectionStarted = Promise.withResolvers();
		const finishCollection = Promise.withResolvers();
		let finalCollectionAttempts = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [
				{ id: nativeId(1, 'record-0'), version: '1', score: 2 },
				{ id: nativeId(1, 'record-1'), version: '1', score: 1 },
			],
			estimatedRecordCount: 100,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const condition = { attribute: readinessId, comparator: 'matches', value: 'pack' };
		const options = (collect) => ({
			minResults: 1,
			filter: () => true,
			candidateKeys: { estimatedCount: 1, collect },
		});
		const realDateNow = Date.now;
		try {
			Date.now = () => 1_000;
			const olderSearch = index.search(
				condition,
				{},
				options(async () => {
					collectionStarted.resolve();
					await finishCollection.promise;
					return null;
				})
			);
			await collectionStarted.promise;
			assert.strictEqual(
				(
					await index.search(
						condition,
						{},
						options(() => ({
							complete: true,
							keys: {
								has() {
									throw new Error('injected newer collected-set admission failure');
								},
							},
						}))
					)
				)[0].key,
				'record-0'
			);
			finishCollection.resolve();
			assert.strictEqual((await olderSearch)[0].key, 'record-0');
			assert.strictEqual(
				(
					await index.search(
						condition,
						{},
						options(() => {
							finalCollectionAttempts++;
							return null;
						})
					)
				)[0].key,
				'record-0'
			);
		} finally {
			Date.now = realDateNow;
			finishCollection.resolve();
		}
		assert.strictEqual(finalCollectionAttempts, 0);
		await index.close();
	});

	it('observes cancellation while collecting candidate keys', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-collection-cancellation';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const cancellation = new Error('cancel candidate collection');
		const controller = new AbortController();
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () =>
				Array.from({ length: 100 }, (_value, position) => ({
					id: nativeId(1, `record-${position}`),
					version: '1',
					score: 100 - position,
				})),
			estimatedRecordCount: 100,
			maxSearchWindow: 100,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		await assert.rejects(
			index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'pack' },
				{ signal: controller.signal },
				{
					minResults: 1,
					filter: () => true,
					candidateKeys: {
						estimatedCount: 1,
						async collect(_maxKeys, cooperate) {
							controller.abort(cancellation);
							await cooperate();
							return null;
						},
					},
				}
			),
			(error) => error === cancellation
		);
		await index.close();
	});

	it('backs off a collected set that fails during admission', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-collected-set-failure';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 2 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 2 - index,
		}));
		let collections = 0;
		let collectedAdmissions = 0;
		let probes = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 100,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const search = () =>
			index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'pack' },
				{},
				{
					minResults: 1,
					filter: (key) => key === 'record-1',
					candidateKeys: {
						estimatedCount: 1,
						collect: () => {
							collections++;
							return {
								complete: true,
								keys: {
									has: () => {
										collectedAdmissions++;
										throw new Error('injected collected-set admission failure');
									},
								},
							};
						},
						probe: {
							complete: true,
							estimatedCount: 1,
							maxReadsPerCandidate: 1,
							has: (key) => {
								probes++;
								return key === 'record-1';
							},
						},
					},
				}
			);
		const realDateNow = Date.now;
		let first;
		let second;
		try {
			Date.now = () => 1_000;
			first = await search();
			second = await search();
		} finally {
			Date.now = realDateNow;
		}
		assert.strictEqual(first[0].key, 'record-1');
		assert.strictEqual(second[0].key, 'record-1');
		assert.strictEqual(collections, 1);
		assert.strictEqual(collectedAdmissions, 1);
		assert.strictEqual(probes, 2);
		await index.close();
	});

	it('does not let an older successful probe clear a newer failure backoff', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-probe-failure-epoch';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 130 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 130 - index,
		}));
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 1_000,
			maxSearchWindow: 130,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const condition = { attribute: readinessId, comparator: 'matches', value: 'pack' };
		const options = (has) => ({
			minResults: 1,
			filter: () => true,
			candidateKeys: {
				estimatedCount: 1,
				collect: () => null,
				probe: { complete: true, estimatedCount: 1, maxReadsPerCandidate: 1, has },
			},
		});
		let olderProbeAttempts = 0;
		let newerFailure;
		let finalProbeAttempts = 0;
		const realDateNow = Date.now;
		try {
			Date.now = () => 1_000;
			const olderSearch = index.search(
				condition,
				{},
				options(() => {
					olderProbeAttempts++;
					if (olderProbeAttempts === 128) {
						newerFailure = index.search(
							condition,
							{},
							options(() => {
								throw new Error('injected newer point-probe failure');
							})
						);
					}
					return olderProbeAttempts > 128;
				})
			);
			assert.strictEqual((await olderSearch)[0].key, 'record-128');
			assert(newerFailure, 'the older query must overlap the newer failure');
			assert.strictEqual((await newerFailure)[0].key, 'record-0');
			assert.strictEqual(
				(
					await index.search(
						condition,
						{},
						options(() => {
							finalProbeAttempts++;
							return true;
						})
					)
				)[0].key,
				'record-0'
			);
		} finally {
			Date.now = realDateNow;
		}
		assert.strictEqual(finalProbeAttempts, 0, 'the newer failure cooldown must remain active');
		await index.close();
	});

	it('caps candidate collection from the native hit count', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-native-hit-bound';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let collectionAttempts = 0;
		let reads = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [{ id: nativeId(1, 'record-0'), version: '1', score: 1 }],
			estimatedRecordCount: 1_000_000,
			maxSearchWindow: 10_000,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				filter: () => true,
				candidateKeys: {
					estimatedCount: 4_096,
					collect: () => {
						collectionAttempts++;
						return null;
					},
				},
			}
		);
		assert.strictEqual(results[0].key, 'record-0');
		assert.strictEqual(collectionAttempts, 0);
		assert.strictEqual(reads, 1);
		await index.close();
	});

	it('uses a selective collected set once and falls back when point probing fails', async () => {
		const auditStore = sharedStore();
		const readinessId = 'candidate-collected-set';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 5 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 5 - index,
		}));
		let collections = 0;
		let reads = 0;
		const fixture = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 1_000,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(fixture.index, auditStore, readinessId);
		const results = await fixture.index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				minResults: 1,
				filter: () => {
					throw new Error('a complete set must decide the filter');
				},
				candidateKeys: {
					estimatedCount: 1,
					collect: () => {
						collections++;
						return { complete: true, keys: { has: (key) => key === 'record-4' } };
					},
				},
			}
		);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			['record-4']
		);
		assert.strictEqual(collections, 1);
		assert.strictEqual(reads, 1);
		await fixture.index.close();

		const boundedReadinessId = 'candidate-collection-bound';
		publishDerivedIndexReadiness(auditStore, boundedReadinessId, 'ready');
		let collectionBudget;
		const bounded = simpleQueryIndex({
			auditStore,
			readinessId: boundedReadinessId,
			payload: publicationPayload(),
			hits: () =>
				Array.from({ length: 5_000 }, (_value, index) => ({
					id: nativeId(1, `record-${index}`),
					version: '1',
					score: 5_000 - index,
				})),
			estimatedRecordCount: 1_000_000,
			maxSearchWindow: 5_000,
		});
		attachCurrentCoverage(bounded.index, auditStore, boundedReadinessId);
		await bounded.index.search(
			{ attribute: boundedReadinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				minResults: 100,
				filter: () => true,
				candidateKeys: {
					estimatedCount: 4_096,
					collect: (maxKeys) => {
						collectionBudget = maxKeys;
						return null;
					},
				},
			}
		);
		assert.strictEqual(collectionBudget, 4_096);
		await bounded.index.close();

		const unboundedReadinessId = 'candidate-unbounded-collection';
		publishDerivedIndexReadiness(auditStore, unboundedReadinessId, 'ready');
		let unboundedCollections = 0;
		const unbounded = simpleQueryIndex({
			auditStore,
			readinessId: unboundedReadinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 1_000,
			maxSearchWindow: 100,
		});
		attachCurrentCoverage(unbounded.index, auditStore, unboundedReadinessId);
		const unboundedResults = await unbounded.index.search(
			{ attribute: unboundedReadinessId, comparator: 'matches', value: 'pack' },
			{},
			{
				filter: () => {
					throw new Error('a complete unbounded candidate set must decide the filter');
				},
				candidateKeys: {
					estimatedCount: 1,
					collect: () => {
						unboundedCollections++;
						return { complete: true, keys: { has: (key) => key === 'record-4' } };
					},
				},
			}
		);
		assert.deepStrictEqual(
			unboundedResults.map(({ key }) => key),
			['record-4']
		);
		assert.strictEqual(unboundedCollections, 1);
		await unbounded.index.close();

		const fallbackReadinessId = 'candidate-probe-fallback';
		publishDerivedIndexReadiness(auditStore, fallbackReadinessId, 'ready');
		reads = 0;
		const fallback = simpleQueryIndex({
			auditStore,
			readinessId: fallbackReadinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 5,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(fallback.index, auditStore, fallbackReadinessId);
		let probeAttempts = 0;
		const fallbackSearch = () =>
			fallback.index.search(
				{ attribute: fallbackReadinessId, comparator: 'matches', value: 'pack' },
				{},
				{
					minResults: 1,
					filter: (key) => key === 'record-1',
					candidateKeys: {
						estimatedCount: 1,
						collect: () => null,
						probe: {
							complete: true,
							estimatedCount: 1,
							maxReadsPerCandidate: 1,
							has: () => {
								probeAttempts++;
								throw new Error('injected point-read failure');
							},
						},
					},
				}
			);
		const fallbackResults = await fallbackSearch();
		assert.deepStrictEqual(
			fallbackResults.map(({ key }) => key),
			['record-1']
		);
		assert.strictEqual(reads, 2, 'the established record predicate must resume after a probe failure');
		assert.strictEqual((await fallbackSearch())[0].key, 'record-1');
		assert.strictEqual(probeAttempts, 1);
		await fallback.index.close();
	});

	it('fails closed when a short lower-bound native page claims more hits', async () => {
		const auditStore = sharedStore();
		const readinessId = 'short-lower-bound-page';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [],
			maxSearchWindow: 100,
			searchResult: ({ limit }) => ({
				total: limit + 1,
				totalRelation: 'lower-bound',
				hits: Array.from({ length: limit - 1 }, (_value, id) => ({
					id: nativeId(1, `record-${id}`),
					version: '1',
					score: limit - id,
				})),
			}),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		await assert.rejects(
			index.search({ attribute: readinessId, comparator: 'matches', value: 'pack' }, {}, { minResults: 1 }),
			/incomplete result page/
		);
		await index.close();
	});

	it('accepts a short terminal lower-bound native page', async () => {
		const auditStore = sharedStore();
		const readinessId = 'terminal-lower-bound-page';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => [],
			maxSearchWindow: 100,
			searchResult: () => ({
				total: 3,
				totalRelation: 'lower-bound',
				hits: Array.from({ length: 3 }, (_value, id) => ({
					id: nativeId(1, `record-${id}`),
					version: '1',
					score: 3 - id,
				})),
			}),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const results = await index.search(
			{ attribute: readinessId, comparator: 'matches', value: 'pack' },
			{},
			{ minResults: 5 }
		);
		assert.deepStrictEqual(
			results.map(({ key }) => key),
			['record-0', 'record-1', 'record-2']
		);
		await index.close();
	});

	it('honors cancellation while validating a large native page', async () => {
		const auditStore = sharedStore();
		const readinessId = 'large-page-abort';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 5_000 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 5_000 - index,
		}));
		const controller = new AbortController();
		const reason = new Error('request abandoned');
		let reads = 0;
		let abortScheduled = false;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			maxSearchWindow: 5_000,
			onGetEntry: () => reads++,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		await assert.rejects(
			index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'pack' },
				{ signal: controller.signal },
				{
					minResults: 2_000,
					filter: (key) => {
						if (key === 'record-300' && !abortScheduled) {
							abortScheduled = true;
							setImmediate(() => controller.abort(reason));
						}
						return false;
					},
				}
			),
			(error) => error === reason
		);
		assert.strictEqual(reads, 512);
		await index.close();
	});

	it('yields after bounded companion point-read work', async () => {
		const auditStore = sharedStore();
		const readinessId = 'point-probe-yield';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 5_000 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 5_000 - index,
		}));
		const controller = new AbortController();
		const reason = new Error('request abandoned');
		let probes = 0;
		let abortScheduled = false;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			estimatedRecordCount: 5_000,
			maxSearchWindow: 5_000,
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		await assert.rejects(
			index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'pack' },
				{ signal: controller.signal },
				{
					minResults: 2_000,
					filter: () => false,
					candidateKeys: {
						estimatedCount: 1_000,
						collect: () => null,
						probe: {
							complete: true,
							estimatedCount: 1_000,
							maxReadsPerCandidate: 4,
							has: () => {
								probes++;
								if (probes === 300 && !abortScheduled) {
									abortScheduled = true;
									setImmediate(() => controller.abort(reason));
								}
								return false;
							},
						},
					},
				}
			),
			(error) => error === reason
		);
		assert(
			probes >= 300 && probes <= 307,
			`cancellation should be observed within one bounded probe interval; performed ${probes} probes`
		);
		await index.close();
	});

	it('keeps the initial autocomplete window and traverses larger prefix expressions', async () => {
		const auditStore = sharedStore();
		const readinessId = 'autocomplete-window';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 150 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 150 - index,
		}));
		const requests = [];
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: (key) => ({ version: 1, value: { title: key } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxAutocompleteResults: 100, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search(request) {
							requests.push(request);
							return {
								total: hits.length,
								totalRelation: 'exact',
								hits: hits.slice(request.offset, request.offset + request.limit),
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const query = {
			attribute: readinessId,
			comparator: 'matches',
			value: 'trail',
			fullTextQuery: {
				operator: 'or',
				clauses: [
					{ text: 'trail', mode: 'prefix' },
					{ text: 'shoe', mode: 'any' },
				],
			},
		};
		assert.strictEqual((await index.search(query, {})).length, hits.length);
		assert.deepStrictEqual((({ offset, limit, exactTotal }) => ({ offset, limit, exactTotal }))(requests[0]), {
			offset: 0,
			limit: 100,
			exactTotal: true,
		});
		requests.length = 0;
		assert.strictEqual((await index.search(query, {}, { minResults: 100 })).length, 100);
		assert.strictEqual(requests.length, 1);
		assert.strictEqual((await index.search(query, {}, { minResults: 101 })).length, 101);
		await index.close();
	});

	for (const configured of [false, true])
		it(`applies the ${configured ? 'Harper' : 'native'} execution budget across every result page`, async () => {
			const previous = getFullTextTestConfiguration();
			if (configured) setFullTextTestConfiguration({ ...previous, requestBudgetMilliseconds: 20 });
			try {
				const auditStore = sharedStore();
				const readinessId = 'query-budget';
				publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
				let searches = 0;
				const index = new FullTextQueryIndex({
					Table: {
						tableId: 1,
						primaryStore: { getEntry: (key) => ({ version: 1, value: { title: key } }) },
						_readTxnForContext: () => undefined,
					},
					definition: definition(),
					auditStore,
					readinessId,
					indexId: readinessId,
					storePath: '/unused',
					storeName: 'unused',
					sourceGeneration: 'generation',
					limits: {},
					binding: {
						async runtimeInfo() {
							return {
								queryClassIsolationMinimumSearchThreads: 1,
								limits: queryLimits({
									maxSearchWindow: 10_000,
									maxSearchBudgetMilliseconds: configured ? 30000 : 20,
									maxTraceRecords: 10,
								}),
							};
						},
						async openNativeFullTextReader() {
							return withTraversal({
								async search(request) {
									searches++;
									await new Promise((resolve) => setTimeout(resolve, 25));
									return {
										total: 300,
										totalRelation: 'exact',
										hits: Array.from({ length: request.limit }, (_value, offset) => ({
											id: nativeId(1, `record-${request.offset + offset}`),
											version: '1',
											score: 300 - request.offset - offset,
										})),
									};
								},
								committedPayload: publicationPayload(),
								async reload() {},
								async close() {},
							});
						},
					},
				});
				attachCurrentCoverage(index, auditStore, readinessId);
				await assert.rejects(
					index.search({ attribute: readinessId, comparator: 'matches', value: 'shoe' }, {}),
					(error) => error.statusCode === 503 && /execution budget/.test(error.message)
				);
				assert.strictEqual(searches, 1);
				await index.close();
			} finally {
				setFullTextTestConfiguration(previous);
			}
		});

	it('returns an exhausted filtered page after traversing all raw results', async () => {
		const auditStore = sharedStore();
		publishDerivedIndexReadiness(auditStore, 'filtered-window', 'ready');
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId: 'filtered-window',
			indexId: 'filtered-window',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 2, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							return {
								total: 2,
								totalRelation: 'lower-bound',
								hits: [
									{ id: nativeId(1, 'one'), version: '1', score: 2 },
									{ id: nativeId(1, 'two'), version: '1', score: 1 },
								],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, 'filtered-window');
		assert.deepStrictEqual(
			await index.search(
				{ attribute: 'filtered-window', comparator: 'matches', value: 'shoe' },
				{},
				{ minResults: 1, filter: () => false }
			),
			[]
		);
		await index.close();
	});

	it('returns no stale native versions after exhausting the snapshot', async () => {
		const auditStore = sharedStore();
		publishDerivedIndexReadiness(auditStore, 'stale-window', 'ready');
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 2, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId: 'stale-window',
			indexId: 'stale-window',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 2, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search(request) {
							return {
								total: 3,
								totalRelation: 'lower-bound',
								hits: [
									{ id: nativeId(1, 'one'), version: '1', score: 2 },
									{ id: nativeId(1, 'two'), version: '1', score: 1 },
									{ id: nativeId(1, 'three'), version: '1', score: 0 },
								].slice(request.offset, request.offset + request.limit),
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, 'stale-window');
		assert.deepStrictEqual(
			await index.search(
				{ attribute: 'stale-window', comparator: 'matches', value: 'shoe' },
				{},
				{
					minResults: 1,
					filter: () => true,
					candidateKeys: {
						estimatedCount: 1,
						collect: () => null,
						probe: { complete: true, estimatedCount: 1, maxReadsPerCandidate: 1, has: () => true },
					},
				}
			),
			[]
		);
		await index.close();
	});

	it('exhausts companion-gate rejections without returning stale matches', async () => {
		const auditStore = sharedStore();
		const readinessId = 'stale-gate-window';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 5 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 5 - index,
		}));
		let sourceReads = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			maxSearchWindow: 4,
			estimatedRecordCount: 5,
			onGetEntry: () => sourceReads++,
			entryForKey: () => ({ version: 2, value: { title: 'shoe' } }),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		assert.deepStrictEqual(
			await index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'shoe' },
				{},
				{
					minResults: 1,
					filter: () => false,
					candidateKeys: {
						estimatedCount: 1,
						collect: () => null,
						probe: { complete: true, estimatedCount: 1, maxReadsPerCandidate: 1, has: () => false },
					},
				}
			),
			[]
		);
		assert.strictEqual(sourceReads, 0, 'a complete gate can reject all hits without reading records');
		await index.close();
	});

	it('exhausts expired companion-gate rejections beyond the search window', async () => {
		const auditStore = sharedStore();
		const readinessId = 'expired-gate-window';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const hits = Array.from({ length: 5 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 5 - index,
		}));
		let sourceReads = 0;
		const { index } = simpleQueryIndex({
			auditStore,
			readinessId,
			payload: publicationPayload(),
			hits: () => hits,
			maxSearchWindow: 4,
			estimatedRecordCount: 5,
			onGetEntry: () => sourceReads++,
			entryForKey: () => ({ version: 1, expiresAt: 0, value: { title: 'shoe' } }),
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		assert.deepStrictEqual(
			await index.search(
				{ attribute: readinessId, comparator: 'matches', value: 'shoe' },
				{},
				{
					minResults: 1,
					filter: () => false,
					candidateKeys: {
						estimatedCount: 1,
						collect: () => null,
						probe: { complete: true, estimatedCount: 1, maxReadsPerCandidate: 1, has: () => false },
					},
				}
			),
			[]
		);
		assert.strictEqual(sourceReads, 0, 'a complete gate can reject expired hits without reading records');
		await index.close();
	});

	it('requests a rebuild for native corruption and retries a rejected reader close', async () => {
		const auditStore = sharedStore();
		publishDerivedIndexReadiness(auditStore, 'query-rebuild', 'ready');
		let rebuilds = 0;
		let closeAttempts = 0;
		const index = new FullTextQueryIndex({
			Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
			definition: definition(),
			auditStore,
			readinessId: 'query-rebuild',
			indexId: 'query-rebuild',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							throw Object.assign(new Error('corrupt'), { code: 'E_INDEX_CORRUPT' });
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {
							if (closeAttempts++ === 0) throw new Error('close failed');
						},
					});
				},
			},
		});
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => (rebuilds++, true),
			waitForCoverage: async () => {},
		});
		auditStore.setCoverage('query-rebuild', 99_000_000n);
		await assert.rejects(
			index.search({ attribute: 'query-rebuild', comparator: 'matches', value: 'shoe' }, {}),
			(error) => error.name === 'IndexRebuildingError'
		);
		assert.strictEqual(rebuilds, 1);
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual(closeAttempts, 1);
		await index.close();
		assert.strictEqual(closeAttempts, 2);
	});

	it('requests a rebuild for native identity and incomplete-create failures', async () => {
		for (const code of ['E_IDENTITY_MISMATCH', 'E_INCOMPLETE_CREATE']) {
			const auditStore = sharedStore();
			const readinessId = `query-rebuild-${code}`;
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			let rebuilds = 0;
			const index = new FullTextQueryIndex({
				Table: { tableId: 1, primaryStore: {}, _readTxnForContext: () => undefined },
				definition: definition(),
				auditStore,
				readinessId,
				indexId: readinessId,
				storePath: '/unused',
				storeName: 'unused',
				sourceGeneration: 'generation',
				limits: {},
				binding: {
					async runtimeInfo() {
						return {
							queryClassIsolationMinimumSearchThreads: 1,
							limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
						};
					},
					async openNativeFullTextReader() {
						return withTraversal({
							async search() {
								throw Object.assign(new Error('native storage cannot open'), { code });
							},
							committedPayload: publicationPayload(),
							async reload() {},
							async close() {},
						});
					},
				},
			});
			index.attachDerivedHost({
				readiness: () => ({ state: 'ready' }),
				requestRebuild: () => (rebuilds++, true),
				waitForCoverage: async () => {},
			});
			auditStore.setCoverage(readinessId, 99_000_000n);
			await assert.rejects(
				index.search({ attribute: readinessId, comparator: 'matches', value: 'shoe' }, {}),
				(error) => error.name === 'IndexRebuildingError'
			);
			assert.strictEqual(rebuilds, 1);
			await index.close();
		}
	});

	it('rejects a native hit without its source version', async () => {
		const auditStore = sharedStore();
		publishDerivedIndexReadiness(auditStore, 'missing-hit-version', 'ready');
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId: 'missing-hit-version',
			indexId: 'missing-hit-version',
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, 'missing-hit-version');
		await assert.rejects(
			index.search({ attribute: 'missing-hit-version', comparator: 'matches', value: 'shoe' }, {}),
			/without a source version/
		);
		await index.close();
	});

	it('preserves every result when a new publication reorders hits between native pages', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-reader-lease';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const firstSearch = Promise.withResolvers();
		const firstStarted = Promise.withResolvers();
		const originalHits = Array.from({ length: 300 }, (_value, index) => ({
			id: nativeId(1, `record-${index}`),
			version: '1',
			score: 300 - index,
		}));
		let publishedHits = originalHits;
		let closes = 0;
		let opens = 0;
		let reloads = 0;
		const pages = [];
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					const readerIndex = opens++;
					let readerHits = publishedHits;
					return withTraversal({
						async search(request) {
							pages.push({ readerIndex, offset: request.offset });
							if (readerIndex === 0 && pages.filter((page) => page.readerIndex === 0).length === 2) {
								firstStarted.resolve();
								await firstSearch.promise;
							}
							return {
								total: readerHits.length,
								totalRelation: 'exact',
								hits: readerHits.slice(request.offset, request.offset + request.limit),
							};
						},
						committedPayload: publicationPayload(),
						async reload() {
							reloads++;
							readerHits = publishedHits;
						},
						async close() {
							closes++;
						},
					});
				},
			},
		});
		const publication = attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		const first = index.search(query, {});
		try {
			await firstStarted.promise;
			publishedHits = [...originalHits.slice(200), ...originalHits.slice(0, 200)];
			publication.publish();
			const second = await index.search(query, {}, { minResults: 1 });
			assert.deepStrictEqual(
				second.map(({ key }) => key),
				['record-200']
			);
			assert.strictEqual(closes, 0);
			firstSearch.resolve();
			const firstResult = await first;
			assert.deepStrictEqual(
				firstResult.map(({ key }) => key),
				Array.from({ length: 300 }, (_value, index) => `record-${index}`)
			);
			assert.strictEqual(opens, 2);
			assert.strictEqual(reloads, 0);
			assert.deepStrictEqual(pages, [
				{ readerIndex: 0, offset: 0 },
				{ readerIndex: 0, offset: 0 },
				{ readerIndex: 1, offset: 0 },
			]);
			await waitFor(() => closes === 1);
		} finally {
			firstSearch.resolve();
			await first.catch(() => {});
			await index.close();
		}
		assert.strictEqual(closes, 2);
	});

	it('reserves a reader before a newer query can reload it', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-reader-reservation';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let opens = 0;
		let reloads = 0;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					opens++;
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {
							reloads++;
						},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await index.search(query, {}, { minResults: 1 });
		assert.strictEqual(auditStore.listenerCount(readinessId), 1);

		const first = index.search(query, {}, { minResults: 1 });
		auditStore.publishSynchronously(readinessId);
		assert.strictEqual((await first).length, 1);
		await waitFor(() => opens === 2);
		assert.strictEqual(opens, 2);
		assert.strictEqual(reloads, 0);
		assert.strictEqual((await index.search(query, {}, { minResults: 1 })).length, 1);
		await index.close();
	});

	it('keeps an aligned reader after a transient replacement-open failure', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-reader-replacement-open-failure';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const firstSearchStarted = Promise.withResolvers();
		const finishFirstSearch = Promise.withResolvers();
		const replacementOpenStarted = Promise.withResolvers();
		const finishReplacementOpen = Promise.withResolvers();
		let opens = 0;
		let closes = 0;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: readinessId,
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10, maxSearchBudgetMilliseconds: 1_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					opens++;
					if (opens === 2) {
						replacementOpenStarted.resolve();
						await finishReplacementOpen.promise;
						throw new Error('transient replacement open failure');
					}
					const first = opens === 1;
					return withTraversal({
						async search() {
							if (first) {
								firstSearchStarted.resolve();
								await finishFirstSearch.promise;
							}
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(opens),
						async reload() {},
						async close() {
							closes++;
						},
					});
				},
			},
		});
		const publication = attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		const firstSearch = index.search(query, {}, { minResults: 1 });
		await firstSearchStarted.promise;
		publication.publish();
		const replacementSearch = index.search(query, {}, { minResults: 1 });
		await replacementOpenStarted.promise;
		finishFirstSearch.resolve();
		assert.strictEqual((await firstSearch).length, 1);
		finishReplacementOpen.resolve();
		await assert.rejects(replacementSearch, /Full-text search.*failed/);
		assert.strictEqual(closes, 0);
		assert.strictEqual((await index.search(query, {}, { minResults: 1 })).length, 1);
		assert(opens === 2 || opens === 3);
		if (opens === 3) await waitFor(() => closes === 1);
		await index.close();
		assert.strictEqual(closes, opens - 1);
	});

	for (const exceedsBudget of [false, true]) {
		it(
			exceedsBudget
				? 'bounds close while a native search keeps a reader lease'
				: 'lets an in-budget search finish through reader retirement and pause',
			async () => {
				const auditStore = sharedStore();
				const readinessId = 'query-reader-close-timeout';
				const storePath = '/unused';
				const storeName = 'query-reader-close-timeout';
				const nativePath = nativeFullTextIndexPath(storePath, storeName);
				publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
				const searchStarted = Promise.withResolvers();
				const finishSearch = Promise.withResolvers();
				let closes = 0;
				const index = new FullTextQueryIndex({
					Table: {
						tableId: 1,
						primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
						_readTxnForContext: () => undefined,
					},
					definition: definition(),
					auditStore,
					readinessId,
					indexId: readinessId,
					storePath,
					storeName,
					sourceGeneration: 'generation',
					limits: {},
					binding: {
						async runtimeInfo() {
							return {
								queryClassIsolationMinimumSearchThreads: 1,
								limits: queryLimits({
									maxSearchWindow: 10,
									maxSearchBudgetMilliseconds: exceedsBudget ? 100 : 5000,
									maxTraceRecords: 10,
								}),
							};
						},
						async openNativeFullTextReader() {
							return withTraversal({
								async search() {
									searchStarted.resolve();
									await finishSearch.promise;
									return {
										total: 1,
										totalRelation: 'exact',
										hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
									};
								},
								committedPayload: publicationPayload(),
								async reload() {},
								async close() {
									closes++;
								},
							});
						},
					},
				});
				attachCurrentCoverage(index, auditStore, readinessId);
				const search = index.search(
					{ attribute: readinessId, comparator: 'matches', value: 'shoe' },
					{},
					{ minResults: 1 }
				);
				await searchStarted.promise;
				let closeError;
				const close = index.close().catch((error) => (closeError = error));
				if (exceedsBudget) {
					await waitFor(() => closeError, 3000);
					assert.match(closeError.message, /reader drain did not settle/);
					assert.strictEqual(closeError.statusCode, 503);
				}
				const replacement = readyQueryIndex(auditStore, 'replacement-readiness', storeName);
				let pauseSettled = false;
				const pause = pauseNativeFullTextQueryReaders(nativePath, 'replacement-readiness', 2n).then(() => {
					pauseSettled = true;
				});
				await new Promise((resolve) => setImmediate(resolve));
				assert.strictEqual(pauseSettled, false);
				finishSearch.resolve();
				if (exceedsBudget) await assert.rejects(search, /Full-text search exceeded its execution budget/);
				else assert.strictEqual((await search).length, 1);
				await close;
				if (!exceedsBudget) assert.strictEqual(closeError, undefined);
				await pause;
				assert.strictEqual(pauseSettled, true);
				resumeNativeFullTextQueryReaders(nativePath, 'replacement-readiness', 2n);
				await waitFor(() => closes === 1);
				await index.close();
				await replacement.close();
			}
		);
	}
	it('does not let a native reader close failure reject lifecycle shutdown', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-reader-close-failure';
		const storePath = '/unused';
		const storeName = 'query-reader-close-failure';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let closes = 0;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath,
			storeName,
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {
							closes++;
							throw new Error('close failed');
						},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		await index.search({ attribute: readinessId, comparator: 'matches', value: 'shoe' }, {});
		await index.close();
		assert.strictEqual(closes, 1);
		await pauseNativeFullTextQueryReaders(nativeFullTextIndexPath(storePath, storeName), readinessId, 1n);
		assert.strictEqual(closes, 1);
	});

	it('reads and returns highlights only for fields selected by the query', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-highlight-fields';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let bodyReads = 0;
		let bodyReadFails = false;
		const tracedFieldSets = [];
		class CountedBlob extends Blob {
			async arrayBuffer() {
				bodyReads++;
				if (bodyReadFails) throw new Error('blob store unavailable');
				return super.arrayBuffer();
			}
		}
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: {
					getEntry: () => ({ version: 1, value: { title: 'trail shoe', body: new CountedBlob(['shoe body']) } }),
				},
				_readTxnForContext: () => undefined,
			},
			definition: {
				...definition(),
				fields: [
					{ name: 'title', weight: 1, highlight: true },
					{ name: 'body', weight: 1, highlight: true, mediaType: 'text/plain' },
				],
			},
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						async traceMatches(request, records) {
							tracedFieldSets.push(Object.keys(records[0].fields));
							assert.deepStrictEqual(Object.keys(records[0].fields), request.fields);
							return {
								complete: true,
								records: [
									{
										id: records[0].id,
										values:
											request.text === 'shoe'
												? [
														{ field: 'title', valueIndex: 0, spans: [{ start: 6, end: 10 }] },
														{ field: 'body', valueIndex: 0, spans: [{ start: 0, end: 4 }] },
													]
												: [],
									},
								],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const [result] = await index.search(
			{
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				fields: ['title'],
				fullTextLeaves: [{ text: 'shoe', mode: 'any', fields: ['title'] }],
				includeHighlights: true,
			},
			{},
			{ minResults: 1 }
		);
		assert.strictEqual(bodyReads, 0);
		assert.deepStrictEqual(Object.keys(result.$highlights), ['title']);
		await index.search(
			{
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				fullTextLeaves: [
					{ text: 'trail', mode: 'any', fields: ['title'] },
					{ text: 'shoe', mode: 'any', fields: ['body'] },
				],
				includeHighlights: true,
			},
			{},
			{ minResults: 1 }
		);
		assert.deepStrictEqual(tracedFieldSets, [['title'], ['title'], ['body']]);
		assert.strictEqual(bodyReads, 1);
		await index.search(
			{
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				fullTextLeaves: [
					{ text: 'trail', mode: 'any', fields: ['body', 'title'] },
					{ text: 'shoe', mode: 'any', fields: ['title', 'body'] },
				],
				includeHighlights: true,
			},
			{},
			{ minResults: 1 }
		);
		assert.deepStrictEqual(tracedFieldSets.slice(-2), [
			['title', 'body'],
			['title', 'body'],
		]);
		bodyReads = 0;
		bodyReadFails = true;
		await assert.rejects(
			index.search(
				{
					attribute: readinessId,
					comparator: 'matches',
					value: 'shoe',
					fields: ['body'],
					fullTextLeaves: [{ text: 'shoe', mode: 'any', fields: ['body'] }],
					includeHighlights: true,
				},
				{},
				{ minResults: 1 }
			),
			(error) => {
				assert.strictEqual(error.name, 'DerivedIndexLagError');
				assert.strictEqual(error.statusCode, 503);
				assert.strictEqual(error.retryable, true);
				return true;
			}
		);
		assert.strictEqual(bodyReads, 1);
		await index.close();
	});

	it('bounds highlight source materialization by native trace bytes', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-highlight-source-bytes';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		let activeReads = 0;
		let maxActiveReads = 0;
		let totalReads = 0;
		const makeBlob = (value) =>
			new (class extends Blob {
				async arrayBuffer() {
					activeReads++;
					totalReads++;
					maxActiveReads = Math.max(maxActiveReads, activeReads);
					await new Promise((resolve) => setTimeout(resolve, 10));
					try {
						return await super.arrayBuffer();
					} finally {
						activeReads--;
					}
				}
			})([value]);
		const entries = new Map([
			['one', { version: 1, value: { title: makeBlob('shoe'), body: makeBlob('boot') } }],
			['two', { version: 1, value: { title: makeBlob('shoe'), body: makeBlob('boot') } }],
		]);
		const traceBatchSizes = [];
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: (key) => entries.get(key) },
				_readTxnForContext: () => undefined,
			},
			definition: {
				...definition(),
				fields: [
					{ name: 'title', weight: 1, highlight: true, mediaType: 'text/plain' },
					{ name: 'body', weight: 1, highlight: true, mediaType: 'text/plain' },
				],
			},
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: readinessId,
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10, maxTraceRecords: 10, maxTraceSourceBytes: 4 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							return {
								total: 2,
								totalRelation: 'exact',
								hits: [
									{ id: nativeId(1, 'one'), version: '1', score: 2 },
									{ id: nativeId(1, 'two'), version: '1', score: 1 },
								],
							};
						},
						async traceMatches(_request, records) {
							traceBatchSizes.push(records.length);
							return { complete: true, records: [] };
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		await index.search(
			{
				attribute: readinessId,
				comparator: 'matches',
				value: 'shoe',
				fullTextLeaves: [
					{ text: 'shoe', mode: 'any', fields: ['title'] },
					{ text: 'trail', mode: 'any', fields: ['title'] },
					{ text: 'boot', mode: 'any', fields: ['body'] },
				],
				includeHighlights: true,
			},
			{},
			{ minResults: 2 }
		);
		assert.strictEqual(maxActiveReads, 1);
		assert.strictEqual(totalReads, 4);
		assert.deepStrictEqual(traceBatchSizes, [1, 1, 1, 1, 1, 1]);
		await index.close();
	});

	it('orders reader pause and resume epochs and recovers a completed pause', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-pause-epochs';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const storePath = '/unused';
		const storeName = 'query-pause-epochs';
		const path = nativeFullTextIndexPath(storePath, storeName);
		let opens = 0;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath,
			storeName,
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					opens++;
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		await pauseNativeFullTextQueryReaders(path, readinessId, 0n);
		await index.search(query, {}, { minResults: 1 });
		assert.strictEqual(opens, 1);
		await pauseNativeFullTextQueryReaders(path, readinessId, 1n);
		resumeNativeFullTextQueryReaders(path, readinessId, 0n);
		await assert.rejects(index.search(query, {}, { minResults: 1 }), (error) => error.name === 'IndexRebuildingError');
		resumeNativeFullTextQueryReaders(path, readinessId, 1n);
		await index.search(query, {}, { minResults: 1 });
		await index.close();
	});

	it('does not clear a new same-generation pause with a stale owner epoch', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-pause-stale-owner';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		const storePath = '/unused';
		const storeName = 'query-pause-stale-owner';
		const path = nativeFullTextIndexPath(storePath, storeName);
		const openStarted = Promise.withResolvers();
		const finishOpen = Promise.withResolvers();
		let firstOpen = true;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath,
			storeName,
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					if (firstOpen) {
						firstOpen = false;
						openStarted.resolve();
						await finishOpen.promise;
					}
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, readinessId);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		const search = index.search(query, {}, { minResults: 1 });
		await openStarted.promise;
		publishDerivedIndexReadiness(auditStore, readinessId, 'rebuilding');
		const pause = pauseNativeFullTextQueryReaders(path, readinessId, 0n);
		finishOpen.resolve();
		await assert.rejects(search, (error) => error.name === 'IndexRebuildingError');
		await pause;
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		assert.strictEqual((await index.search(query, {}, { minResults: 1 })).length, 1);
		await index.close();
	});

	it('drains superseded readers on the same path before pausing a successor generation', async () => {
		const auditStore = sharedStore();
		const oldReadinessId = 'query-pause-old-generation';
		const newReadinessId = 'query-pause-new-generation';
		publishDerivedIndexReadiness(auditStore, oldReadinessId, 'ready');
		publishDerivedIndexReadiness(auditStore, newReadinessId, 'ready');
		const storePath = '/unused';
		const storeName = 'query-pause-generations';
		const lockKey = `derived-index:${storeName}:runner`;
		assert(auditStore.tryLock(lockKey));
		const path = nativeFullTextIndexPath(storePath, storeName);
		const searchStarted = Promise.withResolvers();
		const finishSearch = Promise.withResolvers();
		let oldCloses = 0;
		const createIndex = (readinessId, oldGeneration) => {
			const index = new FullTextQueryIndex({
				Table: {
					tableId: 1,
					primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
					_readTxnForContext: () => undefined,
				},
				definition: definition(),
				auditStore,
				readinessId,
				indexId: storeName,
				storePath,
				storeName,
				sourceGeneration: readinessId,
				limits: {},
				binding: {
					async runtimeInfo() {
						return {
							queryClassIsolationMinimumSearchThreads: 1,
							limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
						};
					},
					async openNativeFullTextReader() {
						return withTraversal({
							async search() {
								if (oldGeneration) {
									searchStarted.resolve();
									await finishSearch.promise;
								}
								return {
									total: 1,
									totalRelation: 'exact',
									hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
								};
							},
							committedPayload: publicationPayload(),
							async reload() {},
							async close() {
								if (oldGeneration) oldCloses++;
							},
						});
					},
				},
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			return index;
		};
		const oldIndex = createIndex(oldReadinessId, true);
		const newIndex = createIndex(newReadinessId, false);
		const oldSearch = oldIndex.search({ attribute: oldReadinessId, comparator: 'matches', value: 'shoe' }, {});
		await searchStarted.promise;
		let paused = false;
		const pause = pauseNativeFullTextQueryReaders(path, newReadinessId, 1n).then(() => {
			paused = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual(paused, false);
		assert.strictEqual(oldCloses, 0);
		finishSearch.resolve();
		await oldSearch;
		await pause;
		assert.strictEqual(oldCloses, 1);
		resumeNativeFullTextQueryReaders(path, newReadinessId, 1n);
		assert.strictEqual(
			(await oldIndex.search({ attribute: oldReadinessId, comparator: 'matches', value: 'shoe' }, {})).length,
			1
		);
		assert.strictEqual(
			(await newIndex.search({ attribute: newReadinessId, comparator: 'matches', value: 'shoe' }, {})).length,
			1
		);
		await pauseNativeFullTextQueryReaders(path, oldReadinessId, 2n);
		await pauseNativeFullTextQueryReaders(path, newReadinessId, 2n);
		resumeNativeFullTextQueryReaders(path, newReadinessId, 2n);
		await assert.rejects(
			newIndex.search({ attribute: newReadinessId, comparator: 'matches', value: 'shoe' }, {}),
			(error) => error.name === 'IndexRebuildingError'
		);
		resumeNativeFullTextQueryReaders(path, oldReadinessId, 2n);
		assert.strictEqual(
			(await newIndex.search({ attribute: newReadinessId, comparator: 'matches', value: 'shoe' }, {})).length,
			1
		);
		await oldIndex.close();
		await newIndex.close();
		auditStore.unlock(lockKey);
	});

	it('pauses a predecessor reader for a successor not attached locally', async () => {
		const auditStore = sharedStore();
		const predecessorReadinessId = 'query-lagging-worker-predecessor';
		const successorReadinessId = 'query-lagging-worker-successor';
		const storeName = 'query-lagging-worker-generation-skew';
		const path = nativeFullTextIndexPath('/unused', storeName);
		const lockKey = `derived-index:${storeName}:runner`;
		const predecessor = readyQueryIndex(auditStore, predecessorReadinessId, storeName);
		assert(auditStore.tryLock(lockKey));

		await pauseNativeFullTextQueryReaders(path, successorReadinessId, 1n);
		await assert.rejects(
			predecessor.search({ attribute: predecessorReadinessId, comparator: 'matches', value: 'shoe' }, {}),
			(error) => error.name === 'IndexRebuildingError'
		);
		resumeNativeFullTextQueryReaders(path, successorReadinessId, 1n);
		assert.strictEqual(
			(
				await predecessor.search(
					{ attribute: predecessorReadinessId, comparator: 'matches', value: 'shoe' },
					{},
					{ minResults: 1 }
				)
			).length,
			1
		);
		await predecessor.close();
		auditStore.unlock(lockKey);
	});

	it('requires the exact generation-scoped reset token to resume a shared path', async () => {
		const auditStore = sharedStore();
		const oldReadinessId = 'query-predecessor-pause';
		const newReadinessId = 'query-successor-resume';
		publishDerivedIndexReadiness(auditStore, oldReadinessId, 'ready');
		publishDerivedIndexReadiness(auditStore, newReadinessId, 'ready');
		const storePath = '/unused';
		const storeName = 'query-predecessor-successor';
		const lockKey = `derived-index:${storeName}:runner`;
		assert(auditStore.tryLock(lockKey));
		const path = nativeFullTextIndexPath(storePath, storeName);
		const createIndex = (readinessId) => {
			const index = new FullTextQueryIndex({
				Table: {
					tableId: 1,
					primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
					_readTxnForContext: () => undefined,
				},
				definition: definition(),
				auditStore,
				readinessId,
				indexId: storeName,
				storePath,
				storeName,
				sourceGeneration: readinessId,
				limits: {},
				binding: {
					async runtimeInfo() {
						return {
							queryClassIsolationMinimumSearchThreads: 1,
							limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
						};
					},
					async openNativeFullTextReader() {
						return withTraversal({
							async search() {
								return {
									total: 1,
									totalRelation: 'exact',
									hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
								};
							},
							committedPayload: publicationPayload(),
							async reload() {},
							async close() {},
						});
					},
				},
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			return index;
		};
		const oldIndex = createIndex(oldReadinessId);
		const newIndex = createIndex(newReadinessId);

		await pauseNativeFullTextQueryReaders(path, oldReadinessId, 1n);
		await pauseNativeFullTextQueryReaders(path, newReadinessId, 1n);
		resumeNativeFullTextQueryReaders(path, oldReadinessId, 1n);
		await assert.rejects(
			oldIndex.search({ attribute: oldReadinessId, comparator: 'matches', value: 'shoe' }, {}),
			(error) => error.name === 'IndexRebuildingError'
		);
		await assert.rejects(
			newIndex.search({ attribute: newReadinessId, comparator: 'matches', value: 'shoe' }, {}),
			(error) => error.name === 'IndexRebuildingError'
		);
		resumeNativeFullTextQueryReaders(path, newReadinessId, 1n);
		assert.strictEqual(
			(await oldIndex.search({ attribute: oldReadinessId, comparator: 'matches', value: 'shoe' }, {})).length,
			1
		);
		assert.strictEqual(
			(await newIndex.search({ attribute: newReadinessId, comparator: 'matches', value: 'shoe' }, {})).length,
			1
		);
		await oldIndex.close();
		await newIndex.close();
		auditStore.unlock(lockKey);
	});

	it('orders a pause started during close before the last generation attachment unregisters', async () => {
		const auditStore = sharedStore();
		const oldReadinessId = 'query-abandoned-pause-old';
		const currentReadinessId = 'query-abandoned-pause-current';
		const storeName = 'query-abandoned-pause';
		const path = nativeFullTextIndexPath('/unused', storeName);
		const searchStarted = Promise.withResolvers();
		const finishSearch = Promise.withResolvers();
		publishDerivedIndexReadiness(auditStore, oldReadinessId, 'ready');
		const oldIndex = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId: oldReadinessId,
			indexId: oldReadinessId,
			storePath: '/unused',
			storeName,
			sourceGeneration: oldReadinessId,
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							searchStarted.resolve();
							await finishSearch.promise;
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(oldIndex, auditStore, oldReadinessId);
		const currentIndex = readyQueryIndex(auditStore, currentReadinessId, storeName);
		const query = { attribute: currentReadinessId, comparator: 'matches', value: 'shoe' };

		const search = oldIndex.search({ attribute: oldReadinessId, comparator: 'matches', value: 'shoe' }, {});
		await searchStarted.promise;
		publishDerivedIndexReadiness(auditStore, oldReadinessId, 'rebuilding');
		const close = oldIndex.close();
		let pauseSettled = false;
		const pause = pauseNativeFullTextQueryReaders(path, oldReadinessId, 1n).then(() => {
			pauseSettled = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual(pauseSettled, false);
		finishSearch.resolve();
		await search;
		await Promise.all([close, pause]);
		assert.strictEqual((await currentIndex.search(query, {}, { minResults: 1 })).length, 1);
		await currentIndex.close();
	});

	it('ignores a delayed pause after its generation attachment retires', async () => {
		const auditStore = sharedStore();
		const oldReadinessId = 'query-delayed-pause-old';
		const currentReadinessId = 'query-delayed-pause-current';
		const storeName = 'query-delayed-pause';
		const path = nativeFullTextIndexPath('/unused', storeName);
		const oldIndex = readyQueryIndex(auditStore, oldReadinessId, storeName);
		const currentIndex = readyQueryIndex(auditStore, currentReadinessId, storeName);
		const query = { attribute: currentReadinessId, comparator: 'matches', value: 'shoe' };

		await oldIndex.close();
		publishDerivedIndexReadiness(auditStore, oldReadinessId, 'rebuilding');
		await pauseNativeFullTextQueryReaders(path, oldReadinessId, 1n);
		assert.strictEqual((await currentIndex.search(query, {}, { minResults: 1 })).length, 1);
		await currentIndex.close();
	});

	it('keeps a pause until every same-generation attachment retires', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-shared-generation-pause';
		const storeName = 'query-shared-generation-pause';
		const path = nativeFullTextIndexPath('/unused', storeName);
		const first = readyQueryIndex(auditStore, readinessId, storeName);
		const second = readyQueryIndex(auditStore, readinessId, storeName);
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };

		await pauseNativeFullTextQueryReaders(path, readinessId, 1n);
		await first.close();
		await assert.rejects(second.search(query, {}), (error) => error.name === 'IndexRebuildingError');
		resumeNativeFullTextQueryReaders(path, readinessId, 1n);
		assert.strictEqual((await second.search(query, {}, { minResults: 1 })).length, 1);
		await second.close();
	});

	it('does not retain a pause on a path with no local query index', async () => {
		const auditStore = sharedStore();
		const staleReadinessId = 'query-empty-path-pause-old';
		const currentReadinessId = 'query-empty-path-pause-current';
		const storeName = 'query-empty-path-pause';
		const path = nativeFullTextIndexPath('/unused', storeName);
		await pauseNativeFullTextQueryReaders(path, staleReadinessId, 1n);
		const index = readyQueryIndex(auditStore, currentReadinessId, storeName);
		assert.strictEqual(
			(
				await index.search(
					{ attribute: currentReadinessId, comparator: 'matches', value: 'shoe' },
					{},
					{ minResults: 1 }
				)
			).length,
			1
		);
		await index.close();
	});

	it('recovers a foreign pause after its readiness returns to ready', async () => {
		const auditStore = sharedStore();
		const pausedReadinessId = 'query-missed-resume-old';
		const currentReadinessId = 'query-missed-resume-current';
		const lockKey = `derived-index:${currentReadinessId}:runner`;
		assert(auditStore.tryLock(lockKey));
		publishDerivedIndexReadiness(auditStore, pausedReadinessId, 'rebuilding');
		publishDerivedIndexReadiness(auditStore, currentReadinessId, 'ready');
		const storePath = '/unused';
		const storeName = 'query-missed-resume';
		const path = nativeFullTextIndexPath(storePath, storeName);
		const pausedIndex = simpleQueryIndex({
			auditStore,
			readinessId: pausedReadinessId,
			payload: publicationPayload(),
			hits: () => [],
			storeName,
			sourceGeneration: pausedReadinessId,
		}).index;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: { getEntry: () => ({ version: 1, value: { title: 'shoe' } }) },
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId: currentReadinessId,
			indexId: currentReadinessId,
			storePath,
			storeName,
			sourceGeneration: currentReadinessId,
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: publicationPayload(),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		attachCurrentCoverage(index, auditStore, currentReadinessId);
		const query = { attribute: currentReadinessId, comparator: 'matches', value: 'shoe' };
		await pauseNativeFullTextQueryReaders(path, pausedReadinessId, 0n);
		await assert.rejects(
			index.search(query, {}),
			(error) =>
				error.name === 'IndexRebuildingError' &&
				error.message.includes(pausedReadinessId) &&
				error.message.includes('owner epoch 0')
		);
		publishDerivedIndexReadiness(auditStore, pausedReadinessId, 'ready');
		assert.strictEqual((await index.search(query, {})).length, 1);
		await pausedIndex.close();
		await index.close();
		auditStore.unlock(lockKey);
	});

	it('recovers an orphaned predecessor pause only after the stable runner lock is released', async () => {
		const auditStore = sharedStore();
		const oldReadinessId = 'query-orphan-old';
		const readinessId = 'query-orphan-successor';
		const indexId = 'query-orphan-stable';
		const storeName = 'query-orphan-recovery';
		const path = nativeFullTextIndexPath('/unused', storeName);
		const lockKey = `derived-index:${indexId}:runner`;
		publishDerivedIndexReadiness(auditStore, oldReadinessId, 'rebuilding');
		auditStore.setEpoch(oldReadinessId, 10n);
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		auditStore.setEpoch(readinessId, 1n);
		const createIndex = () => {
			const { index } = simpleQueryIndex({
				auditStore,
				readinessId,
				indexId,
				storeName,
				payload: publicationPayload(),
				hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
			});
			attachCurrentCoverage(index, auditStore, readinessId);
			return index;
		};
		const indexes = [];
		let predecessor;
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		try {
			assert(auditStore.tryLock(lockKey));
			predecessor = simpleQueryIndex({
				auditStore,
				readinessId: oldReadinessId,
				indexId,
				storeName,
				payload: publicationPayload(),
				hits: () => [],
			}).index;
			await pauseNativeFullTextQueryReaders(path, oldReadinessId, 10n);
			const index = createIndex();
			indexes.push(index);
			await assert.rejects(index.search(query, {}), (error) => error.name === 'IndexRebuildingError');
			auditStore.unlock(lockKey);
			assert.strictEqual((await index.search(query, {})).length, 1);
			assert(auditStore.tryLock(lockKey));
			const recreated = createIndex();
			indexes.push(recreated);
			assert.strictEqual((await recreated.search(query, {})).length, 1);
			await pauseNativeFullTextQueryReaders(path, readinessId, 2n);
			auditStore.unlock(lockKey);
			resumeNativeFullTextQueryReaders(path, readinessId, 1n);
			for (const current of indexes)
				await assert.rejects(current.search(query, {}), (error) => error.name === 'IndexRebuildingError');
			resumeNativeFullTextQueryReaders(path, readinessId, 2n);
			for (const current of indexes) assert.strictEqual((await current.search(query, {})).length, 1);
		} finally {
			auditStore.unlock(lockKey);
			resumeNativeFullTextQueryReaders(path, oldReadinessId, 10n);
			resumeNativeFullTextQueryReaders(path, readinessId, 2n);
			await predecessor?.close();
			await Promise.all(indexes.map((index) => index.close()));
		}
	});

	it('recovers an inherited predecessor pause when its successor becomes ready while holding the runner lock', async () => {
		const auditStore = sharedStore();
		const oldReadinessId = 'query-owned-lock-old';
		const readinessId = 'query-owned-lock-successor';
		const indexId = 'query-owned-lock-stable';
		const storeName = 'query-owned-lock-recovery';
		const path = nativeFullTextIndexPath('/unused', storeName);
		const lockKey = `derived-index:${indexId}:runner`;
		publishDerivedIndexReadiness(auditStore, oldReadinessId, 'rebuilding');
		auditStore.setEpoch(oldReadinessId, 10n);
		publishDerivedIndexReadiness(auditStore, readinessId, 'rebuilding');
		auditStore.setEpoch(readinessId, 1n);
		const predecessor = simpleQueryIndex({
			auditStore,
			readinessId: oldReadinessId,
			indexId,
			storeName,
			payload: publicationPayload(),
			hits: () => [],
		}).index;
		let successor;
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe' };
		try {
			assert(auditStore.tryLock(lockKey));
			await pauseNativeFullTextQueryReaders(path, oldReadinessId, 10n);
			successor = simpleQueryIndex({
				auditStore,
				readinessId,
				indexId,
				storeName,
				payload: publicationPayload(),
				hits: () => [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
			}).index;
			attachCurrentCoverage(successor, auditStore, readinessId);
			await assert.rejects(successor.search(query, {}), (error) => error.name === 'IndexRebuildingError');
			publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
			auditStore.setEpoch(readinessId, 1n);
			assert.strictEqual((await successor.search(query, {})).length, 1);

			await pauseNativeFullTextQueryReaders(path, oldReadinessId, 11n);
			await assert.rejects(successor.search(query, {}), (error) => error.name === 'IndexRebuildingError');
			resumeNativeFullTextQueryReaders(path, oldReadinessId, 11n);
			assert.strictEqual((await successor.search(query, {})).length, 1);
		} finally {
			auditStore.unlock(lockKey);
			resumeNativeFullTextQueryReaders(path, oldReadinessId, 10n);
			resumeNativeFullTextQueryReaders(path, oldReadinessId, 11n);
			await successor?.close();
			await predecessor.close();
		}
	});

	it('reports bounded coverage and waits for current coverage when requested', async () => {
		const auditStore = sharedStore();
		const readinessId = 'query-coverage';
		publishDerivedIndexReadiness(auditStore, readinessId, 'ready');
		auditStore.setCoverage(readinessId, 99_000_000n);
		let waited = 0;
		const index = new FullTextQueryIndex({
			Table: {
				tableId: 1,
				primaryStore: {
					rootStore: { getMonotonicTimestamp: () => performance.now() },
					getEntry: () => ({ version: 1, value: { title: 'shoe' } }),
				},
				_readTxnForContext: () => undefined,
			},
			definition: definition(),
			auditStore,
			readinessId,
			indexId: readinessId,
			storePath: '/unused',
			storeName: 'unused',
			sourceGeneration: 'generation',
			limits: {},
			binding: {
				async runtimeInfo() {
					return {
						queryClassIsolationMinimumSearchThreads: 1,
						limits: queryLimits({ maxSearchWindow: 10_000, maxTraceRecords: 10 }),
					};
				},
				async openNativeFullTextReader() {
					return withTraversal({
						async search() {
							return {
								total: 1,
								totalRelation: 'exact',
								hits: [{ id: nativeId(1, 'one'), version: '1', score: 1 }],
							};
						},
						committedPayload: encodeFullTextCursorPayload({ format: 1, logs: { local: 1 } }),
						async reload() {},
						async close() {},
					});
				},
			},
		});
		index.attachDerivedHost({
			readiness: () => ({ state: 'ready' }),
			requestRebuild: () => true,
			waitForCoverage: async () => {
				waited++;
			},
		});
		const query = { attribute: readinessId, comparator: 'matches', value: 'shoe', maxIndexLagMilliseconds: 25 };
		const pending = index.search(query, {}, { minResults: 1 });
		assert.deepStrictEqual(pending.indexCoverage, {
			state: 'bounded',
			maxLagMilliseconds: 25,
			lagUpperBoundMilliseconds: 1,
		});
		await pending;
		await index.search(
			{ ...query, waitForIndexMilliseconds: 10 },
			{ indexSearchStart: Promise.resolve() },
			{ minResults: 1 }
		);
		assert.strictEqual(waited, 1);
		await index.close();
	});
});
