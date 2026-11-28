require('../testUtils');
const assert = require('node:assert');
const { AsyncLocalStorage, createHook } = require('node:async_hooks');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { getWorkerIndex, setMainIsWorker } = require('#src/server/threads/manageThreads');
const harperBridge = require('#src/dataLayer/harperBridge/harperBridge').default;
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');

const ROWS = 20_000;
// well past the 2 ms budget, without importing it, so this suite also runs against a build that predates it
const OVER_BUDGET_MS = 10;
const scoreOf = (i) => ((i * 7919) % ROWS) / ROWS;
const ALL_IDS = Array.from({ length: ROWS }, (_, i) => i);

// Immediates are counted only when created inside the scan's own async context, so another suite's timers on the
// thread cannot inflate or satisfy the count (unitTests/AGENTS.md).
const scanContext = new AsyncLocalStorage();
let immediatesInScan = 0;
const immediates = createHook({
	init(asyncId, type) {
		if (type === 'Immediate' && scanContext.getStore()) immediatesInScan++;
	},
});

describe('async search iteration yields on a time budget', function () {
	this.timeout(120000);
	let Rows;
	let previousMainIsWorker;

	before(async () => {
		setupTestDBPath();
		previousMainIsWorker = getWorkerIndex() === 0;
		setMainIsWorker(true);
		Rows = table({
			table: 'SearchEventLoopBudget',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', type: 'Int', isPrimaryKey: true },
				{ name: 'category', type: 'String', indexed: true },
				{ name: 'name', type: 'String', indexed: true },
				{ name: 'score', type: 'Float' },
				{ name: 'payload', type: 'String' },
			],
		});
		let last;
		for (let i = 0; i < ROWS; i++)
			last = Rows.put({ id: i, category: 'c' + (i % 4), name: 'n' + i, score: scoreOf(i), payload: 'p'.repeat(100) });
		await last;
		if (Rows.indexingOperation) await Rows.indexingOperation;
	});

	after(() => setMainIsWorker(previousMainIsWorker));

	async function scan(request, iterate = (request) => Rows.search(request)) {
		let ticks = 0;
		const ticker = setInterval(() => ticks++, 1);
		immediatesInScan = 0;
		immediates.enable();
		try {
			const ids = await scanContext.run(true, async () => {
				const found = [];
				for await (const record of iterate(request)) found.push(record.id);
				return found;
			});
			return { ids, immediates: immediatesInScan, ticks };
		} finally {
			immediates.disable();
			clearInterval(ticker);
		}
	}

	function syncIds(request) {
		const found = [];
		for (const record of Rows.search(request)) found.push(record.id);
		return found;
	}

	function assertBudgeted(result, scanned) {
		assert.ok(result.immediates > 0, 'the scan paused');
		assert.ok(
			result.immediates < scanned / 20,
			`${result.immediates} pauses for ${scanned} rows is close to one per row`
		);
		assert.ok(result.ticks >= 2, `a 1 ms timer ran ${result.ticks} times while the scan was in progress`);
	}

	const cases = {
		'a primary-key range scan': { conditions: [{ attribute: 'id', comparator: 'greater_than_equal', value: 0 }] },
		'an unfiltered secondary-index range scan': {
			conditions: [{ attribute: 'category', comparator: 'starts_with', value: 'c' }],
		},
		'a filtered secondary-index scan': { conditions: [{ attribute: 'name', comparator: 'contains', value: '9' }] },
		'a covered secondary-index scan with a filter': {
			conditions: [{ attribute: 'name', comparator: 'contains', value: '9' }],
			select: ['id', 'name'],
		},
		'a full scan of an unindexed attribute': {
			conditions: [{ attribute: 'score', comparator: 'greater_than_equal', value: 0 }],
		},
		'a full scan that rejects every row': {
			conditions: [{ attribute: 'score', comparator: 'greater_than', value: 2 }],
		},
		'an indexed lead whose filter rejects every row': {
			conditions: [
				{ attribute: 'category', comparator: 'starts_with', value: 'c' },
				{ attribute: 'score', comparator: 'greater_than', value: 2 },
			],
			enforceExecutionOrder: true,
		},
	};
	for (const [label, request] of Object.entries(cases)) {
		it(`${label} pauses far less than once per row, and returns what a synchronous iteration returns`, async () => {
			const expected = syncIds(request);
			const result = await scan(request);
			assert.deepStrictEqual(result.ids, expected);
			assertBudgeted(result, ROWS);
		});
	}

	it('a scan sorted by an unindexed attribute collects, sorts and emits within the budget', async () => {
		const result = await scan({
			conditions: [{ attribute: 'category', comparator: 'starts_with', value: 'c' }],
			sort: { attribute: 'score' },
		});
		assert.deepStrictEqual(
			result.ids,
			[...ALL_IDS].sort((a, b) => scoreOf(a) - scoreOf(b))
		);
		assertBudgeted(result, ROWS);
	});

	it('a record count pauses far less than once per entry, and counts every row', async () => {
		immediatesInScan = 0;
		immediates.enable();
		let result;
		try {
			// an unbounded time limit keeps the count exact, so the estimator never cuts the scan short
			result = await scanContext.run(true, () => Rows.getRecordCount({ timeLimit: Infinity }));
		} finally {
			immediates.disable();
		}
		assert.equal(result.recordCount, ROWS);
		assert.ok(immediatesInScan < ROWS / 20, `${immediatesInScan} pauses for ${ROWS} entries is close to one per entry`);
	});

	it('record counts in sequence share a budget, as a describe over many small tables runs them', async () => {
		const Small = table({
			table: 'SearchEventLoopBudgetSmall',
			database: 'test',
			attributes: [{ name: 'id', type: 'Int', isPrimaryKey: true }],
		});
		let last;
		for (let i = 0; i < 10; i++) last = Small.put({ id: i });
		await last;
		let turnTaken = false;
		setImmediate(() => (turnTaken = true));
		let counted = 0;
		while (!turnTaken && counted < 40) {
			// a table's own describe work, between its count and the next
			const started = performance.now();
			while (performance.now() - started < 1);
			assert.equal((await Small.getRecordCount({ timeLimit: Infinity })).recordCount, 10);
			counted++;
		}
		assert.ok(turnTaken, `${counted} counts of a small table ran without the event loop taking a turn`);
	});

	it('an early return closes the scan', async () => {
		const found = [];
		for await (const record of Rows.search({
			conditions: [{ attribute: 'id', comparator: 'greater_than_equal', value: 0 }],
		})) {
			found.push(record.id);
			if (found.length === ROWS / 2) break;
		}
		assert.deepStrictEqual(found, ALL_IDS.slice(0, ROWS / 2));
	});

	describe('search_by_hash', () => {
		const byHash = (ids) => ({
			schema: 'test',
			table: 'SearchEventLoopBudget',
			hash_values: ids,
			get_attributes: ['*'],
		});

		it('reads many ids with pauses far less than once per id', async () => {
			const result = await scan(byHash(ALL_IDS), (request) => harperBridge.searchByHash(request));
			assert.deepStrictEqual(result.ids, ALL_IDS);
			assertBudgeted(result, ROWS);
		});

		it('reads nothing more once returned while a read waits for its turn', async () => {
			const iterator = harperBridge.searchByHash(byHash(ALL_IDS))[Symbol.asyncIterator]();
			assert.strictEqual((await iterator.next()).value.id, 0);
			const until = performance.now() + OVER_BUDGET_MS;
			while (performance.now() < until);
			const waiting = iterator.next();
			iterator.return();
			assert.deepStrictEqual(await waiting, { done: true });
		});
	});

	describe('legacy SQL', () => {
		const sql = (statement) =>
			runWithOperationAuthorizationBypass(
				true,
				() =>
					new Promise((resolve, reject) =>
						evaluateSQL({ sql: statement, hdb_user: { username: 'test' } }, (error, rows) =>
							error ? reject(error) : resolve(rows)
						)
					)
			);

		it('a full-table SELECT merges every column of every row', async () => {
			// required here, so the rest of this suite still loads on a build that predates the helper
			const { EventLoopBudget } = require('#src/utility/eventLoopBudget');
			const pause = EventLoopBudget.prototype.pause;
			let mergePauses = 0;
			// the caller's frame tells the merge loops' pauses from the column scans' own
			EventLoopBudget.prototype.pause = function () {
				const paused = pause.call(this);
				if (paused && /SQLSearch\.[jt]s/.test(new Error().stack.split('\n')[2])) mergePauses++;
				return paused;
			};
			let rows;
			try {
				rows = await sql('SELECT id, name, score FROM test.SearchEventLoopBudget');
			} finally {
				EventLoopBudget.prototype.pause = pause;
			}
			assert.ok(mergePauses > 0, 'the merge loops paused');
			assert.deepStrictEqual(
				rows,
				ALL_IDS.map((i) => ({ id: i, name: 'n' + i, score: scoreOf(i) }))
			);
		});

		it('a full-table SELECT keeps its row order for keys that look like integers', async () => {
			const Keys = table({
				table: 'SearchEventLoopBudgetKeys',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'v' }],
			});
			for (const [v, id] of ['1', '10', '2', 'b', 'A', '-1'].entries()) await Keys.put({ id, v });
			const rows = await sql('SELECT * FROM test.SearchEventLoopBudgetKeys');
			assert.deepStrictEqual(
				rows.map((row) => row.id),
				['1', '2', '10', '-1', 'A', 'b']
			);
		});
	});
});
