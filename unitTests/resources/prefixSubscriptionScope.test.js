const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

// A collection subscription to a slash-terminated id (MQTT T/team/# and T/team/+, SSE /T/team/) reads its scope on
// four paths: live delivery walks a record's key up its '/' levels, and the initial snapshot, the reload re-snapshot
// and a startTime replay must hand over the same records (harper#3481).
describe('a string-path prefix subscription reads one scope on every path', () => {
	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	const rows = [
		'team/',
		'team/a',
		'team/a/',
		'team/a/b',
		['team', 'x'],
		['team', 'x', 'y'],
		// a nested prefix's levels split across elements
		['team', 'a', 'z'],
		['team/a', 'w'],
		'team',
		'teamx',
		'team0',
		'other/a',
		['other', 'x'],
		// keyArrayToString writes a number as a topic level
		[7, 'a'],
		'7/b',
		7,
		[true, 'a'],
		[9007199254740993n, 'a'],
		[2e19, 'a'],
		// 2^53 and 10^19 are both exact Numbers and BigInts
		[9007199254740992, 'a'],
		[9007199254740992n, 'b'],
		[1e19, 'a'],
		[10000000000000000000n, 'b'],
		// 2^55 + 2 writes the level of the Number it rounds to, 2^55; ±(2^64 - 1) are the widest BigInt levels
		[36028797018963970n, 'a'],
		[18446744073709551615n, 'a'],
		[-18446744073709551615n, 'a'],
		// past the split budget, the ranges are bounded by two elements
		[1, 2, 3, 4, 5, 6, 'x'],
		'1/2/3/4/5/6/y',
		[1, '2/3/4/5/6/z'],
		[1, 2, 'other'],
		// the root walk's edges: '/a' is a direct child, 'a//b' is not
		'/a',
		'a//b',
	];
	const underTeam = ['team/', 'team/a', 'team/a/', 'team/a/b', 'team/x', 'team/x/y', 'team/a/z', 'team/a/w'];
	const scopes = [
		['T/team/#', { id: 'team/', isCollection: true }, underTeam],
		['T/team/+', { id: 'team/', isCollection: true, onlyChildren: true }, ['team/', 'team/a', 'team/a/', 'team/x']],
		['an array prefix', { id: ['team', null], isCollection: true }, underTeam],
		['T/team/a/#', { id: 'team/a/', isCollection: true }, ['team/a/', 'team/a/b', 'team/a/z', 'team/a/w']],
		['T/7/#', { id: '7/', isCollection: true }, ['7/a', '7/b']],
		['T/true/#', { id: 'true/', isCollection: true }, ['true/a']],
		['a BigInt level', { id: '9007199254740993/', isCollection: true }, ['9007199254740993/a']],
		['a Number level past 2^64', { id: '20000000000000000000/', isCollection: true }, ['20000000000000000000/a']],
		[
			'a level both a Number and a BigInt',
			{ id: '9007199254740992/', isCollection: true },
			['9007199254740992/a', '9007199254740992/b'],
		],
		['a BigInt level at 2^64 - 1', { id: '18446744073709551615/', isCollection: true }, ['18446744073709551615/a']],
		[
			'a BigInt level at -(2^64 - 1)',
			{ id: '-18446744073709551615/', isCollection: true },
			['-18446744073709551615/a'],
		],
		['a BigInt level past 2^53', { id: '36028797018963970/', isCollection: true }, ['36028797018963970/a']],
		[
			'a level past 2^53 both a Number and a BigInt',
			{ id: '10000000000000000000/', isCollection: true },
			['10000000000000000000/a', '10000000000000000000/b'],
		],
		[
			'T/1/2/3/4/5/6/#',
			{ id: '1/2/3/4/5/6/', isCollection: true },
			['1/2/3/4/5/6/x', '1/2/3/4/5/6/y', '1/2/3/4/5/6/z'],
		],
		['T/+', { isCollection: true, onlyChildren: true }, ['team/', 'team', 'teamx', 'team0', 7, '/a']],
	];

	let sequence = 0;
	const path = (id) => (Array.isArray(id) ? id.join('/') : id);
	const received = (events) =>
		events
			.filter((event) => event.type === 'put')
			.map((event) => path(event.id))
			.filter((id) => id !== 'seed'); // the replay's starting position, written before the live subscriptions
	// a row past the expected ones would arrive with them
	const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
	const sorted = (ids) => [...ids].sort();

	async function populated() {
		const T = table({
			table: `PrefixScope${++sequence}`,
			database: 'prefix_scope',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		const positions = [];
		const seed = await T.subscribe({ omitCurrent: true, listener: (event) => positions.push(event.localTime) });
		await T.put('seed', { value: 'seed' });
		await waitFor(() => positions.length > 0);
		seed.end();
		const live = scopes.map(([, scope]) => {
			const events = [];
			return { events, subscription: T.subscribe({ ...scope, omitCurrent: true, listener: (e) => events.push(e) }) };
		});
		await Promise.all(live.map(({ subscription }) => subscription));
		for (const id of rows) await T.put(id, { value: path(id) });
		for (const [index, { events }] of live.entries()) {
			await waitFor(() => received(events).length >= scopes[index][2].length);
		}
		await settle();
		const liveIds = [];
		for (const { events, subscription } of live) {
			liveIds.push(received(events));
			(await subscription).end();
		}
		return { T, startTime: positions[0], liveIds };
	}

	it('subscribes to a prefix hundreds of levels deep', async () => {
		const { T } = await populated();
		const id = 'a/'.repeat(600);
		await T.put(id + 'x', { value: 'deep' });
		// its first element spans two of the levels
		const array = ['a/a', ...Array(598).fill('a'), 'y'];
		await T.put(array, { value: 'deep array' });
		// and of 40 levels, past those bounded by their next element
		const spanning = ['a/'.repeat(39) + 'a', ...Array(560).fill('a'), 'z'];
		await T.put(spanning, { value: 'deep array' });
		const expected = [id + 'x', path(array), path(spanning)];
		assert.deepStrictEqual(sorted(await collect(T, { id, isCollection: true }, expected)), sorted(expected));
	});

	for (const [label, levels, beside = []] of [
		['a nested prefix', ['org', 'p1']],
		// siblings under its first two elements too, which a two-element bound would read
		['a prefix past the split budget', ['org', 'p1', 's', 't', 'u', 'v', 'w'], [['org', 'p1', 'other']]],
		['a six-level prefix with a number level', ['org', 'p1', 's', 't', 'u', '7'], [['org', 'p1', 'other']]],
		['a 42-level prefix', ['org', 'p1', ...Array(40).fill('s')]],
	]) {
		it(`reads no rows of ${label}'s siblings that share its first key elements`, async () => {
			const { T } = await populated();
			const writes = [];
			for (let i = 0; i < 500; i++) {
				writes.push(T.put(['org', 'other', i], { value: i }));
				// '-', '.' and ' ' sort below the '0' that follows a '/'
				writes.push(T.put(['org', `p1${'-. '[i % 3]}other`, i], { value: i }));
				for (const sibling of beside) writes.push(T.put([...sibling, i], { value: i }));
			}
			await Promise.all(writes);
			await T.put([...levels, 'x'], { value: 'in scope' });
			let read = 0;
			const getRange = T.primaryStore.getRange;
			T.primaryStore.getRange = function (...args) {
				const entries = getRange.apply(this, args);
				return {
					*[Symbol.iterator]() {
						for (const entry of entries) {
							read++;
							yield entry;
						}
					},
				};
			};
			try {
				const expected = [[...levels, 'x'].join('/')];
				const id = levels.join('/') + '/';
				assert.deepStrictEqual(await collect(T, { id, isCollection: true }, expected), expected);
				assert.ok(read < 10, `the snapshot read ${read} rows`);
			} finally {
				T.primaryStore.getRange = getRange;
			}
		});
	}

	async function collect(T, request, expected, act) {
		const events = [];
		const subscription = await T.subscribe({ ...request, listener: (event) => events.push(event) });
		await act?.();
		await waitFor(() => received(events).length >= expected.length, {
			message: () => `received ${JSON.stringify(received(events))}`,
		});
		await settle();
		subscription.end();
		return received(events);
	}

	for (const [index, [label, scope, expected]] of scopes.entries()) {
		describe(label, () => {
			let context;
			before(async () => {
				context ??= await populated();
			});

			it('live delivery covers the descendants the key walk reaches', () => {
				assert.deepStrictEqual(sorted(context.liveIds[index]), sorted(expected));
			});

			it('the initial snapshot hands over the same rows', async () => {
				assert.deepStrictEqual(sorted(await collect(context.T, scope, expected)), sorted(expected));
			});

			it('a startTime replay hands over the same rows', async () => {
				const replayed = await collect(context.T, { ...scope, startTime: context.startTime }, expected);
				assert.deepStrictEqual(sorted(replayed), sorted(expected));
			});

			it('the reload re-snapshot hands over the same rows', async () => {
				const resent = await collect(context.T, { ...scope, omitCurrent: true }, expected, () =>
					context.T.writeReloadMarker()
				);
				assert.deepStrictEqual(sorted(resent), sorted(expected));
			});
		});
	}
});
