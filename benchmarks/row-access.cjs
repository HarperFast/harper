'use strict';
// The per-request cost @rowAccess (#5166) adds on the paths a table without rules shares. See README.md.
const assert = require('node:assert');
const { performance } = require('node:perf_hooks');
const { setupTestDBPath } = require('../unitTests/testUtils');
const { databases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { RequestTarget } = require('#src/resources/RequestTarget');

const ROUNDS = Number(process.env.ROW_ACCESS_BENCH_ROUNDS || 15);
const ITERATIONS = Number(process.env.ROW_ACCESS_BENCH_ITERATIONS || 2000);
const WARMUP = 200;
const ROWS = 10000;
const LISTED = 100;
const DATABASE = 'row_access_bench_' + process.pid;
const RULES = { read: 'ownerId==$user.id' };

async function collect(iterable) {
	const rows = [];
	for await (const row of iterable) rows.push(row);
	return rows;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

describe('@rowAccess cost benchmark', function () {
	it('measures scoped reads, serialization and super-user reads', async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		await loadGQLSchema(`
			type BenchOwned @table(database: "${DATABASE}") {
				id: ID @primaryKey
				ownerId: String @indexed
				notes: String
			}
			type BenchChild @table(database: "${DATABASE}") {
				id: ID @primaryKey
				name: String
			}
			type BenchParent @table(database: "${DATABASE}") {
				id: ID @primaryKey
				childId: ID
				name: String
				child: BenchChild @relationship(from: childId) @enumerable
			}
			type BenchShelf @table(database: "${DATABASE}") {
				id: ID @primaryKey
				featuredId: ID
				featured: BenchOwned @relationship(from: featuredId) @enumerable
			}
		`);
		const { BenchOwned, BenchChild, BenchParent, BenchShelf } = databases[DATABASE];
		// main has no @rowAccess: its run measures only the arms both builds share
		const canScope = typeof BenchOwned.setRowAccess === 'function';
		const setScoped = (on) => canScope && BenchOwned.setRowAccess(on ? RULES : null);
		// every seed write lands before an arm is timed
		const seeded = [];
		for (let i = 0; i < ROWS; i++) seeded.push(BenchOwned.put('r' + i, { ownerId: 'u' + i, notes: 'note ' + i }));
		for (let i = 0; i < LISTED; i++) {
			seeded.push(BenchChild.put('c' + i, { name: 'child ' + i }));
			seeded.push(BenchParent.put('p' + i, { childId: 'c' + i, name: 'parent ' + i }));
			seeded.push(BenchShelf.put('s' + i, { featuredId: 'r' + i }));
		}
		await Promise.all(seeded);

		const role = {
			permission: {
				[DATABASE]: {
					tables: Object.fromEntries(
						['BenchOwned', 'BenchChild', 'BenchParent', 'BenchShelf'].map((name) => [
							name,
							{ read: true, insert: false, update: false, delete: false, attribute_permissions: [] },
						])
					),
				},
			},
		};
		const reader = { username: 'bench-reader', role };
		const admin = { username: 'bench-admin', role: { permission: { super_user: true } } };
		const principals = new Map();
		// a principal as a provider token verifies to, claims and all
		const newClaims = (n) => Object.freeze({ tenant: 'org-9', email: 'u' + n + '@example.com' });
		const newPrincipal = (n, claims = newClaims(n)) => ({
			username: 'acme:u' + n,
			id: 'u' + n,
			provider: 'acme',
			claims,
			_identityProvider: true,
			role,
		});
		// a session row the record cache serves keeps its claims object, which principals rebuilt from it share
		const sessionClaims = Array.from({ length: 64 }, (_, n) => newClaims(n));
		// one object per principal, as the auth cache's copies share their claims
		const principal = (n) => {
			let user = principals.get(n);
			if (!user) principals.set(n, (user = newPrincipal(n)));
			return user;
		};
		const getTarget = (id) => {
			const target = new RequestTarget('/' + id);
			target.id = id;
			target.checkPermission = true;
			return target;
		};
		const searchOwned = (user, conditions) =>
			collect(BenchOwned.search({ conditions, checkPermission: true }, { user })).then((rows) => {
				assert.strictEqual(rows.length, 1);
				return JSON.stringify(rows);
			});
		const parents = await collect(BenchParent.search({ conditions: [] }, { user: admin }));
		assert.strictEqual(parents.length, LISTED);

		// each arm runs a REST-shaped request: checkPermission, and the response serialized
		const groups = [
			{
				name: 'one-row search',
				arms: [
					{
						name: 'explicit ownerId condition, stored user',
						scoped: true,
						run: (i) => searchOwned(reader, [{ attribute: 'ownerId', value: 'u' + (i % 64) }]),
					},
					canScope && {
						name: 'scoped by @rowAccess, provider principal (64 principals, cached)',
						scoped: true,
						run: (i) => searchOwned(principal(i % 64), []),
					},
					canScope && {
						name: 'scoped by @rowAccess, provider principal (4096 principals, past the cache)',
						scoped: true,
						run: (i) => searchOwned(principal(i % 4096), []),
					},
					canScope && {
						// a session cookie rebuilds its principal on every request, from a row the record cache serves
						name: 'scoped by @rowAccess, provider principal rebuilt per request from a cached session row (64 principals)',
						scoped: true,
						run: (i) => searchOwned(newPrincipal(i % 64, sessionClaims[i % 64]), []),
					},
					canScope && {
						// or from a row decoded again, with claims of its own
						name: 'scoped by @rowAccess, provider principal rebuilt per request with new claims (64 principals)',
						scoped: true,
						run: (i) => searchOwned(newPrincipal(i % 64), []),
					},
				],
			},
			{
				name: 'point get',
				arms: [
					{
						name: 'stored user',
						scoped: true,
						run: async (i) => JSON.stringify(await BenchOwned.get(getTarget('r' + (i % 64)), { user: reader })),
					},
					canScope && {
						name: 'provider principal, own row (64 principals, cached)',
						scoped: true,
						run: async (i) =>
							JSON.stringify(await BenchOwned.get(getTarget('r' + (i % 64)), { user: principal(i % 64) })),
					},
				],
			},
			{
				// BenchParent and BenchChild have no rules; the toggle is another table's
				name: `toJSON of ${LISTED} records with an @enumerable relationship, unrelated to any @rowAccess table`,
				perOp: LISTED,
				arms: [
					{ name: 'no @rowAccess table loaded', scoped: false, run: () => JSON.stringify(parents) },
					canScope && { name: 'another table has @rowAccess', scoped: true, run: () => JSON.stringify(parents) },
				],
			},
			{
				// BenchShelf's @enumerable `featured` reaches BenchOwned
				name: 'super-user point get through an @enumerable relationship',
				arms: [
					{
						name: 'related table without @rowAccess',
						scoped: false,
						run: async (i) => JSON.stringify(await BenchShelf.get(getTarget('s' + (i % LISTED)), { user: admin })),
					},
					canScope && {
						name: 'related table has @rowAccess',
						scoped: true,
						run: async (i) => JSON.stringify(await BenchShelf.get(getTarget('s' + (i % LISTED)), { user: admin })),
					},
				],
			},
			{
				name: `super-user search of ${LISTED} records through an @enumerable relationship`,
				perOp: LISTED,
				arms: [
					{
						name: 'related table without @rowAccess',
						scoped: false,
						run: async () =>
							JSON.stringify(
								await collect(BenchShelf.search({ conditions: [], checkPermission: true }, { user: admin }))
							),
					},
					canScope && {
						name: 'related table has @rowAccess',
						scoped: true,
						run: async () =>
							JSON.stringify(
								await collect(BenchShelf.search({ conditions: [], checkPermission: true }, { user: admin }))
							),
					},
				],
			},
		];

		for (const group of groups) group.arms = group.arms.filter(Boolean);
		for (const group of groups) {
			let expected;
			for (const arm of group.arms) {
				arm.samples = [];
				// a running count, so an arm that rotates principals reaches all of them across samples
				arm.calls = 0;
				setScoped(arm.scoped);
				// before any timing: every arm of a group must send the same response, or the comparison is not like for like
				const response = await arm.run(0);
				if (expected === undefined) expected = response;
				else assert.strictEqual(response, expected, `${group.name}: ${arm.name}`);
			}
		}
		for (let round = 0; round < ROUNDS; round++)
			for (const group of groups)
				for (const arm of round % 2 ? [...group.arms].reverse() : group.arms) {
					setScoped(arm.scoped);
					for (let i = 0; i < WARMUP; i++) await arm.run(arm.calls++);
					global.gc?.();
					const begin = performance.now();
					for (let i = 0; i < ITERATIONS; i++) await arm.run(arm.calls++);
					arm.samples.push(((performance.now() - begin) * 1000) / ITERATIONS / (group.perOp ?? 1));
				}
		setScoped(false);

		const build = process.env.ROW_ACCESS_BENCH_LABEL || (canScope ? 'branch' : 'main');
		for (const group of groups) {
			const [baseline] = group.arms;
			for (const arm of group.arms) {
				// paired by round, so drift and background load during a round hit both arms alike
				const paired = arm === baseline ? undefined : arm.samples.map((value, i) => value - baseline.samples[i]);
				console.log(
					'ROW_ACCESS ' +
						JSON.stringify({
							build,
							node: process.version,
							platform: process.platform,
							arch: process.arch,
							gcExposed: typeof global.gc === 'function',
							group: group.name,
							arm: arm.name,
							unit: group.perOp ? 'µs per record' : 'µs per request',
							rounds: ROUNDS,
							iterations: ITERATIONS,
							medianUs: median(arm.samples),
							pairedDeltaUs: paired && median(paired),
							samplesUs: arm.samples,
						})
				);
			}
		}
	});
});
