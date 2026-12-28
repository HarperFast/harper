const assert = require('node:assert');
const {
	validateFullTextScoringOptions,
	validateFullTextScoringRuntime,
} = require('#src/resources/indexes/fullTextQueryProtocol');
const { validateFullTextRuntimeVersions } = require('#src/resources/indexes/fullTextNativeBinding');

describe('full-text scoring contract', () => {
	it('accepts float32-rounded boosts and rejects invalid numeric values', () => {
		for (const boost of [0, 0.25, 1, 100, 100.000001, Number.MIN_VALUE])
			validateFullTextScoringOptions({ boost }, 'any');
		for (const boost of [-0, -1, -Number.MIN_VALUE, 100.01, NaN, Infinity, -Infinity, '2', null])
			assert.throws(
				() => validateFullTextScoringOptions({ boost }, 'any'),
				(error) => error.statusCode === 400 && /boost/.test(error.message)
			);
	});

	it('rejects unsupported locations and malformed optional descriptors', () => {
		const leaf = { comparator: 'matches', value: 'widget' };
		validateFullTextScoringOptions({ should: [leaf] }, 'any');
		for (const condition of [
			{ boost: 1 },
			{ should: [leaf] },
			{ boost: 1, negated: true },
			{ boost: 1, conditions: [] },
		])
			assert.throws(
				() => validateFullTextScoringOptions(condition),
				(error) => error.statusCode === 400 && /positive full-text/.test(error.message)
			);
		for (const should of [
			[],
			null,
			leaf,
			[null],
			[{ ...leaf, attribute: 'other' }],
			[{ ...leaf, should: [leaf] }],
			[{ ...leaf, negated: true }],
			[{ ...leaf, comparator: 'not_matches' }],
			[{ ...leaf, value: '' }],
			[{ ...leaf, fuzzyDistance: 1 }],
		])
			assert.throws(
				() => validateFullTextScoringOptions({ should }, 'any'),
				(error) => error.statusCode === 400
			);
	});

	it('explicitly rejects scoring on old runtimes', () => {
		for (const queryApiVersion of [8, 10]) validateFullTextScoringRuntime(queryApiVersion);
		for (const queryApiVersion of [7, undefined, NaN, '10'])
			assert.throws(
				() => validateFullTextScoringRuntime(queryApiVersion),
				(error) =>
					error.statusCode === 503 &&
					error.code === 'FULL_TEXT_SCORING_UNSUPPORTED' &&
					error.retryable === false &&
					/query API 8 or later/.test(error.message)
			);
	});

	it('accepts only supported ABI and query API pairs', () => {
		const stable = { lifecycleApiVersion: 1, mutationBatchApiVersion: 5 };
		validateFullTextRuntimeVersions({ ...stable, nativeAbiVersion: 17, queryApiVersion: 10 });
		for (const [nativeAbiVersion, queryApiVersion] of [
			[14, 8],
			[14, 10],
			[17, 8],
			[18, 10],
			[17, 11],
		])
			assert.throws(
				() => validateFullTextRuntimeVersions({ ...stable, nativeAbiVersion, queryApiVersion }),
				/incompatible/
			);
		assert.throws(
			() =>
				validateFullTextRuntimeVersions({
					...stable,
					nativeAbiVersion: 17,
					queryApiVersion: 10,
					lifecycleApiVersion: 2,
				}),
			/incompatible/
		);
	});
});
