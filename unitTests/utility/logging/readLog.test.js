'use strict';

const env_mangr = require('#js/utility/environment/environmentManager');
env_mangr.initTestEnvironment();
const sinon = require('sinon');
const chai = require('chai');
const expect = chai.expect;
const path = require('path');
const fs = require('fs-extra');
const rewire = require('rewire');
const testUtils = require('../../testUtils.js');
const read_log = rewire('#js/utility/logging/readLog');
const readLogFunction = read_log.default || read_log;
const hdb_terms = require('#src/utility/hdbTerms');

const LOG_DIR_TEST = 'testLogger';
const LOG_NAME_TEST = 'log_unit_test.log';
const TEST_LOG_DIR = path.join(__dirname, LOG_DIR_TEST);
const FULL_LOG_PATH_TEST = path.join(TEST_LOG_DIR, LOG_NAME_TEST);

function logAllLevels(num) {
	fs.appendFileSync(
		FULL_LOG_PATH_TEST,
		`2023-03-02T21:52:1${num}.688Z [main/0] [notify]: Howdy doody, they call me a notify log. I am used for unit testing.\n`
	);
	fs.appendFileSync(
		FULL_LOG_PATH_TEST,
		`2023-03-02T21:52:1${num}.688Z [main/0] [fatal]: Howdy doody, they call me a fatal log. I am used for unit testing.\n`
	);
	fs.appendFileSync(
		FULL_LOG_PATH_TEST,
		`2023-03-02T21:52:1${num}.688Z [main/0] [error]: Howdy doody, they call me a error log. I am used for unit testing.\n`
	);
	fs.appendFileSync(
		FULL_LOG_PATH_TEST,
		`2023-03-02T21:52:1${num}.688Z [main/0] [warn]: Howdy doody, they call me a warn log. I am used for unit testing.\n`
	);
	fs.appendFileSync(
		FULL_LOG_PATH_TEST,
		`2023-03-02T21:52:1${num}.688Z [main/0] [info]: Howdy doody, they call me a info log. I am used for unit testing.\n`
	);
	fs.appendFileSync(
		FULL_LOG_PATH_TEST,
		`2023-03-02T21:52:1${num}.688Z [main/0] [debug]: Howdy doody, they call me a debug log. I am used for unit testing.\n`
	);
	fs.appendFileSync(
		FULL_LOG_PATH_TEST,
		`2023-03-02T21:52:1${num}.688Z [main/0] [trace]: Howdy doody, they call me a trace log. I am used for unit testing.\n`
	);
}

function createTestLog() {
	fs.mkdirpSync(TEST_LOG_DIR);

	for (let x = 0; x < 5; x++) {
		logAllLevels(x);
	}
}

describe('Test readLog module', () => {
	const sandbox = sinon.createSandbox();

	after(() => {
		sandbox.restore();
	});

	describe('Test readLog function', () => {
		const validator_stub = sandbox.stub().returns(null);
		let validator_rw;
		let getConfigPath_rw;

		before(async () => {
			await createTestLog();
		});

		beforeEach(() => {
			getConfigPath_rw = read_log.__set__('configUtils_ts_1', {
				getConfigPath: (key) => {
					if (key === hdb_terms.HDB_SETTINGS_NAMES.LOG_PATH_KEY) {
						return TEST_LOG_DIR;
					}
				},
			});
			validator_rw = read_log.__set__('readLogValidator_ts_1', { default: validator_stub });
		});

		after(() => {
			fs.removeSync(TEST_LOG_DIR);
		});

		afterEach(() => {
			sandbox.resetHistory();
			validator_rw();
			getConfigPath_rw();
		});

		it('Test bad request throws validation error', async () => {
			validator_rw();

			const test_request = {
				operation: 'read_log',
				start: 'pancake',
			};

			await testUtils.testHDBError(
				readLogFunction(test_request),
				testUtils.generateHDBError("'start' must be a number", 400)
			);
		});

		it('Test no filter with correct number of logs returned', async () => {
			const test_request = {
				operation: 'read_log',
				log_name: LOG_NAME_TEST,
			};
			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(35);
		});

		it('Test if level, from, and until are defined, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				level: 'warn',
				from: '2023-03-02T21:52:10.688Z',
				until: '2023-03-02T21:52:12.688Z',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:11.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:12.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(3);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level, from, and until are defined, PLUS start, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				start: 2,
				level: 'fatal',
				from: '2023-03-02T21:52:10.688Z',
				until: '2023-03-02T21:52:12.688Z',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					level: 'fatal',
					message: 'Howdy doody, they call me a fatal log. I am used for unit testing.',
					tags: [],
					thread: 'main/0',
					timestamp: '2023-03-02T21:52:12.688Z',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(1);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level and from are defined, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				level: 'trace',
				from: '2023-03-02T21:52:13.688Z',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					level: 'trace',
					message: 'Howdy doody, they call me a trace log. I am used for unit testing.',
					tags: [],
					thread: 'main/0',
					timestamp: '2023-03-02T21:52:13.688Z',
				},
				{
					level: 'trace',
					message: 'Howdy doody, they call me a trace log. I am used for unit testing.',
					tags: [],
					thread: 'main/0',
					timestamp: '2023-03-02T21:52:14.688Z',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(2);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level and from are defined, PLUS start, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				start: 1,
				level: 'trace',
				from: '2023-03-02T21:52:13.688Z',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					level: 'trace',
					message: 'Howdy doody, they call me a trace log. I am used for unit testing.',
					tags: [],
					thread: 'main/0',
					timestamp: '2023-03-02T21:52:14.688Z',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(1);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level and until are defined, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				level: 'notify',
				until: '2023-03-02T21:52:11.688Z',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					level: 'notify',
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
					tags: [],
					thread: 'main/0',
					timestamp: '2023-03-02T21:52:10.688Z',
				},
				{
					level: 'notify',
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
					tags: [],
					thread: 'main/0',
					timestamp: '2023-03-02T21:52:11.688Z',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(2);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level and until are defined, PLUS count and start, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				level: 'error',
				until: '2023-03-02T21:52:13.688Z',
				limit: 1,
				start: 2,
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					level: 'error',
					message: 'Howdy doody, they call me a error log. I am used for unit testing.',
					tags: [],
					thread: 'main/0',
					timestamp: '2023-03-02T21:52:12.688Z',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(1);
			expect(result).to.eql(expected_logs);
		});

		it('Test if from and until are defined, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				from: '2023-03-02T21:52:13.700Z',
				until: '2023-03-02T21:52:14.688Z',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'fatal',
					tags: [],
					message: 'Howdy doody, they call me a fatal log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'error',
					tags: [],
					message: 'Howdy doody, they call me a error log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'info',
					tags: [],
					message: 'Howdy doody, they call me a info log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'debug',
					tags: [],
					message: 'Howdy doody, they call me a debug log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'trace',
					tags: [],
					message: 'Howdy doody, they call me a trace log. I am used for unit testing.',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(7);
			expect(result).to.eql(expected_logs);
		});

		it('Test if from and until are defined, PLUS limit, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				from: '2023-03-02T21:52:13.700Z',
				until: '2023-03-02T21:52:14.688Z',
				limit: 4,
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'fatal',
					tags: [],
					message: 'Howdy doody, they call me a fatal log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'error',
					tags: [],
					message: 'Howdy doody, they call me a error log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
			];
			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(4);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level is defined, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				level: 'warn',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:11.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:12.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:13.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(5);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level is defined, PLUS desc order, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				level: 'notify',
				order: 'desc',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:13.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:12.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:11.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(5);
			expect(result).to.eql(expected_logs);
		});

		it('Test if level is defined, PLUS asc order, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				level: 'notify',
				order: 'asc',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:11.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:12.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:13.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:14.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(5);
			expect(result).to.eql(expected_logs);
		});

		it('Test if there are no logs for the given parameters, empty array returned', async () => {
			const test_request = {
				operation: 'read_log',
				from: '2021-06-06T01:06:05.000Z',
				until: '2021-08-06T01:06:05.000Z',
				log_name: LOG_NAME_TEST,
			};

			const result = await readLogFunction(test_request);

			expect(result).to.be.empty;
		});

		it('Test if until is defined, correct results are returned', async () => {
			const test_request = {
				operation: 'read_log',
				until: '2023-03-02T21:52:11.687Z',
				log_name: LOG_NAME_TEST,
			};

			const expected_logs = [
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'notify',
					tags: [],
					message: 'Howdy doody, they call me a notify log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'fatal',
					tags: [],
					message: 'Howdy doody, they call me a fatal log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'error',
					tags: [],
					message: 'Howdy doody, they call me a error log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'warn',
					tags: [],
					message: 'Howdy doody, they call me a warn log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'info',
					tags: [],
					message: 'Howdy doody, they call me a info log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'debug',
					tags: [],
					message: 'Howdy doody, they call me a debug log. I am used for unit testing.',
				},
				{
					timestamp: '2023-03-02T21:52:10.688Z',
					thread: 'main/0',
					level: 'trace',
					tags: [],
					message: 'Howdy doody, they call me a trace log. I am used for unit testing.',
				},
			];

			const result = await readLogFunction(test_request);

			expect(result.length).to.equal(7);
			expect(result).to.eql(expected_logs);
		});
	});

	describe('Test readLog desc order returns newest matches', () => {
		const validator_stub = sandbox.stub().returns(null);
		let validator_rw;
		let getConfigPath_rw;
		const DESC_LOG_DIR = path.join(__dirname, 'testLoggerDesc');
		const SHORT_LOG = 'short.log';
		const LONG_LOG = 'long.log';
		const SPARSE_LOG = 'sparse.log';
		const EMPTY_LOG = 'empty.log';
		const BASE_TS = Date.parse('2026-11-01T00:00:00.000Z');
		const TOTAL_ENTRIES = 3000;

		function seqs(rows) {
			return rows.map((row) => Number(row.message.match(/seq=(\d+)/)[1]));
		}

		function readAllNewestFirst(fileName, { filter, level, from, to } = {}) {
			const content = fs.readFileSync(path.join(DESC_LOG_DIR, fileName), 'utf8');
			const reader = /(?:^|\n)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:[\d.]+Z) \[(.+?)]: /g;
			const entries = [];
			let pending;
			let lastPos = 0;
			let parsed;
			while ((parsed = reader.exec(content))) {
				if (pending) {
					pending.message = content.slice(lastPos, parsed.index);
					entries.push(pending);
				}
				const [intro, timestamp, tagsString] = parsed;
				const tags = tagsString.split('] [');
				const thread = tags[0];
				const entryLevel = tags[1];
				tags.splice(0, 2);
				pending = { timestamp, thread, level: entryLevel, tags, message: '' };
				lastPos = parsed.index + intro.length;
			}
			if (pending) {
				pending.message = content.slice(lastPos).trim();
				entries.push(pending);
			}
			const fromDate = from !== undefined ? new Date(from) : undefined;
			const toDate = to !== undefined ? new Date(to) : undefined;
			return entries
				.filter((entry) => {
					if (filter !== undefined) {
						const hit = ['timestamp', 'thread', 'level', 'tags', 'message'].some((attr) =>
							Array.isArray(entry[attr]) ? entry[attr].some((v) => v.includes(filter)) : entry[attr].includes(filter)
						);
						if (!hit) return false;
					}
					if (level !== undefined && entry.level !== level) return false;
					const when = new Date(entry.timestamp);
					if (fromDate !== undefined && when < fromDate) return false;
					if (toDate !== undefined && when > toDate) return false;
					return true;
				})
				.reverse();
		}

		before(() => {
			fs.mkdirpSync(DESC_LOG_DIR);
			let shortContent = '';
			let longContent = '';
			let sparseContent = '';
			const pad = 'x'.repeat(295);
			for (let i = 1; i <= TOTAL_ENTRIES; i++) {
				const ts = new Date(BASE_TS + i * 10).toISOString();
				const n = String(i).padStart(5, '0');
				shortContent +=
					i % 3
						? `${ts} [http/1] [info]: seq=${n} request handled in 3ms\n`
						: `${ts} [main/0] [warn] [scheduler]: seq=${n} job cleanup-sessions run failed: timeout\n`;
				longContent += `${ts} [http/1] [info]: seq=${n} ${pad}\n`;
				sparseContent +=
					i % 50 === 0
						? `${ts} [main/0] [warn] [raretag]: seq=${n} sparse hit\n`
						: `${ts} [http/1] [info]: seq=${n} noise\n`;
			}
			fs.writeFileSync(path.join(DESC_LOG_DIR, SHORT_LOG), shortContent);
			fs.writeFileSync(path.join(DESC_LOG_DIR, LONG_LOG), longContent);
			fs.writeFileSync(path.join(DESC_LOG_DIR, SPARSE_LOG), sparseContent);
			fs.writeFileSync(path.join(DESC_LOG_DIR, EMPTY_LOG), '');
		});

		beforeEach(() => {
			getConfigPath_rw = read_log.__set__('configUtils_ts_1', {
				getConfigPath: (key) => {
					if (key === hdb_terms.HDB_SETTINGS_NAMES.LOG_PATH_KEY) {
						return DESC_LOG_DIR;
					}
				},
			});
			validator_rw = read_log.__set__('readLogValidator_ts_1', { default: validator_stub });
		});

		afterEach(() => {
			sandbox.resetHistory();
			validator_rw();
			getConfigPath_rw();
		});

		after(() => {
			fs.removeSync(DESC_LOG_DIR);
		});

		it('returns the newest limit entries for short lines', async () => {
			for (const limit of [100, 1000]) {
				const result = await readLogFunction({ operation: 'read_log', log_name: SHORT_LOG, limit, order: 'desc' });
				const expected = readAllNewestFirst(SHORT_LOG).slice(0, limit);
				expect(seqs(result)).to.eql(seqs(expected));
			}
		});

		it('expands the tail window for dense and sparse filters and level', async () => {
			const cases = [
				{ log_name: SHORT_LOG, filter: 'scheduler', limit: 100 },
				{ log_name: SHORT_LOG, filter: 'scheduler', limit: 1000 },
				{ log_name: SHORT_LOG, level: 'warn', limit: 100 },
				{ log_name: SPARSE_LOG, filter: 'raretag', limit: 100 },
			];
			for (const params of cases) {
				const result = await readLogFunction({ operation: 'read_log', order: 'desc', ...params });
				const expected = readAllNewestFirst(params.log_name, params).slice(0, params.limit);
				expect(seqs(result)).to.eql(seqs(expected));
			}
		});

		it('returns the newest matches when from or from+to are specified', async () => {
			const from = new Date(BASE_TS + 10).toISOString();
			const to = new Date(BASE_TS + TOTAL_ENTRIES * 10).toISOString();
			for (const range of [{ from }, { from, to }]) {
				const result = await readLogFunction({
					operation: 'read_log',
					log_name: SHORT_LOG,
					limit: 100,
					order: 'desc',
					...range,
				});
				const expected = readAllNewestFirst(SHORT_LOG, range).slice(0, 100);
				expect(seqs(result)).to.eql(seqs(expected));
			}
		});

		it('expands the tail window for long entries and counts start from the newest', async () => {
			const firstPage = await readLogFunction({ operation: 'read_log', log_name: LONG_LOG, limit: 100, order: 'desc' });
			expect(seqs(firstPage)).to.eql(seqs(readAllNewestFirst(LONG_LOG).slice(0, 100)));

			const secondPage = await readLogFunction({
				operation: 'read_log',
				log_name: LONG_LOG,
				start: 50,
				limit: 50,
				order: 'desc',
			});
			expect(seqs(secondPage)).to.eql(seqs(readAllNewestFirst(LONG_LOG).slice(50, 100)));
		});

		it('returns empty array for empty log or start past end', async () => {
			const empty = await readLogFunction({ operation: 'read_log', log_name: EMPTY_LOG, limit: 10, order: 'desc' });
			expect(empty).to.eql([]);

			const pastEnd = await readLogFunction({
				operation: 'read_log',
				log_name: SHORT_LOG,
				start: TOTAL_ENTRIES + 10,
				limit: 10,
				order: 'desc',
			});
			expect(pastEnd).to.eql([]);

			const zeroLimit = await readLogFunction({
				operation: 'read_log',
				log_name: SHORT_LOG,
				start: 0,
				limit: 0,
				order: 'desc',
			});
			expect(zeroLimit).to.eql([]);
		});

		it('paginates same-millisecond entries consistently in desc order', async () => {
			const sameTsLog = 'same-ts.log';
			const sameTs = '2026-11-02T00:00:00.123Z';
			let content = '';
			for (let i = 1; i <= 6; i++) {
				content += `${sameTs} [main/0] [info]: seq=${String(i).padStart(5, '0')} tie\n`;
			}
			fs.writeFileSync(path.join(DESC_LOG_DIR, sameTsLog), content);

			const page1 = await readLogFunction({
				operation: 'read_log',
				log_name: sameTsLog,
				start: 0,
				limit: 2,
				order: 'desc',
			});
			const page2 = await readLogFunction({
				operation: 'read_log',
				log_name: sameTsLog,
				start: 2,
				limit: 2,
				order: 'desc',
			});
			const page3 = await readLogFunction({
				operation: 'read_log',
				log_name: sameTsLog,
				start: 4,
				limit: 2,
				order: 'desc',
			});
			expect(seqs(page1)).to.eql([6, 5]);
			expect(seqs(page2)).to.eql([4, 3]);
			expect(seqs(page3)).to.eql([2, 1]);
		});

		it('handles to-only, combined filters, and asc start/limit', async () => {
			const to = new Date(BASE_TS + 2000 * 10).toISOString();
			const toOnly = await readLogFunction({
				operation: 'read_log',
				log_name: SHORT_LOG,
				to,
				limit: 5,
				order: 'desc',
			});
			expect(seqs(toOnly)).to.eql(seqs(readAllNewestFirst(SHORT_LOG, { to }).slice(0, 5)));

			const from = new Date(BASE_TS + 500 * 10).toISOString();
			const combined = await readLogFunction({
				operation: 'read_log',
				log_name: SHORT_LOG,
				from,
				to,
				level: 'warn',
				filter: 'scheduler',
				start: 2,
				limit: 4,
				order: 'desc',
			});
			expect(seqs(combined)).to.eql(
				seqs(readAllNewestFirst(SHORT_LOG, { from, to, level: 'warn', filter: 'scheduler' }).slice(2, 6))
			);

			const ascPage = await readLogFunction({
				operation: 'read_log',
				log_name: SHORT_LOG,
				start: 10,
				limit: 5,
				order: 'asc',
			});
			expect(seqs(ascPage)).to.eql([11, 12, 13, 14, 15]);
		});

		it('preserves multi-byte UTF-8 characters split across a 64KB chunk boundary', async () => {
			const utf8Log = 'utf8-boundary.log';
			const prefix = `2026-11-02T00:00:01.000Z [main/0] [info]: seq=00001 `;
			const target = '界';
			const targetBuf = Buffer.from(target, 'utf8');
			// Place the first byte of the 3-byte UTF-8 char at offset 65535 (crossing 64KB highWaterMark).
			const padLen = 65535 - Buffer.byteLength(prefix, 'utf8');
			const line = Buffer.concat([
				Buffer.from(prefix + 'a'.repeat(padLen), 'utf8'),
				targetBuf,
				Buffer.from(' tail\n', 'utf8'),
			]);
			fs.writeFileSync(path.join(DESC_LOG_DIR, utf8Log), line);

			const res = await readLogFunction({
				operation: 'read_log',
				log_name: utf8Log,
				limit: 5,
				order: 'desc',
			});
			expect(res).to.have.lengthOf(1);
			expect(res[0].message).to.include(target);
			expect(res[0].message).to.not.include('\uFFFD');
		});
	});

	describe('Test pushLineToResult function', () => {
		const test_line = {
			process_name: 'HarperDB',
			level: 'error',
			timestamp: '2022-01-06T22:38:51.374Z',
			message: 'Error calling operation: describeSchema',
		};
		const test_result = [];
		const pushLineToResult = read_log.__get__('pushLineToResult');
		const insert_descending_stub = sandbox.stub();
		const insert_ascending_stub = sandbox.stub();

		before(() => {
			read_log.__set__('insertDescending', insert_descending_stub);
			read_log.__set__('insertAscending', insert_ascending_stub);
		});

		it('Test if order is desc, line handled correctly', () => {
			pushLineToResult(test_line, 'desc', test_result);

			expect(insert_descending_stub.firstCall.args[0]).to.equal(test_line);
			expect(insert_descending_stub.firstCall.args[1]).to.equal(test_result);
		});

		it('Test if order is asc, line handled correctly', () => {
			pushLineToResult(test_line, 'asc', test_result);

			expect(insert_ascending_stub.firstCall.args[0]).to.equal(test_line);
			expect(insert_ascending_stub.firstCall.args[1]).to.equal(test_result);
		});

		it('Test line added to array if order not specified', () => {
			pushLineToResult(test_line, undefined, test_result);

			expect(test_result).to.include(test_line);
		});
	});

	describe('Test insertDescending and insertAscending functions', () => {
		const test_value_older = {
			process_name: 'HarperDB',
			level: 'error',
			timestamp: '2022-03-03T03:03:03.000Z',
			message: 'Error calling operation: describeSchema',
		};
		const test_value_old = {
			process_name: 'HarperDB',
			level: 'error',
			timestamp: '2022-05-05T05:05:05.000Z',
			message: 'Error calling operation: describeSchema',
		};
		const test_value_oldest = {
			process_name: 'HarperDB',
			level: 'error',
			timestamp: '2022-02-02T02:02:02.000Z',
			message: 'Error calling operation: describeSchema',
		};
		const test_value = {
			process_name: 'HarperDB',
			level: 'error',
			timestamp: '2022-04-04T04:04:04.000Z',
			message: 'Error calling operation: describeSchema',
		};

		const insertDescending = read_log.__get__('insertDescending');
		const insertAscending = read_log.__get__('insertAscending');

		it('Test insertDescending adds value to array in correct position', () => {
			const test_result = [];

			insertDescending(test_value, test_result);
			insertDescending(test_value_older, test_result);
			insertDescending(test_value_oldest, test_result);
			insertDescending(test_value_old, test_result);

			expect(test_result[0]).to.eql(test_value_old);
			expect(test_result[1]).to.eql(test_value);
			expect(test_result[2]).to.eql(test_value_older);
			expect(test_result[3]).to.eql(test_value_oldest);
		});

		it('Test insertAscending adds value to array in correct position', () => {
			const test_result = [];

			insertAscending(test_value, test_result);
			insertAscending(test_value_older, test_result);
			insertAscending(test_value_oldest, test_result);
			insertAscending(test_value_old, test_result);

			expect(test_result[0]).to.eql(test_value_oldest);
			expect(test_result[1]).to.eql(test_value_older);
			expect(test_result[2]).to.eql(test_value);
			expect(test_result[3]).to.eql(test_value_old);
		});
	});
});
