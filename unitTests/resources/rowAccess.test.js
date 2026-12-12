'use strict';

const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const { databases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { compileRowAccess, bindRowAccess, rowAccessPrincipalKey } = require('#src/resources/rowAccess');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { contextStorage } = require('#src/resources/transaction');
const { Resource } = require('#src/resources/Resource');
const { currentCommitHook } = require('#src/resources/DatabaseTransaction');

const ATTRIBUTES = [
	{ name: 'id', isPrimaryKey: true },
	{ name: 'ownerId', indexed: true },
	{ name: 'tenantId', indexed: true },
	{ name: 'shared', indexed: true },
	{ name: 'level', indexed: true },
	{ name: 'notes' },
];

function principal(id, claims = {}) {
	return { username: `acme:${id}`, id, provider: 'acme', claims, _identityProvider: true, role: {} };
}

async function collect(iterable) {
	const rows = [];
	for await (const row of iterable) rows.push(row);
	return rows;
}

describe('@rowAccess (#5166)', () => {
	describe('compileRowAccess', () => {
		for (const [label, definition, pattern] of [
			['a non-indexed attribute', { read: 'notes==x' }, /must be @indexed/],
			['an unknown attribute', { read: 'nope==x' }, /not an attribute/],
			['a chained range', { read: 'level=gt=1&=lt=5' }, /chained range/],
			['a chained $user range', { read: '$user.claims.level=gt=1&=lt=5' }, /chained range/],
			['a relationship path', { read: 'owner.name==x' }, /nested path or relationship/],
			['select()', { read: 'select(id)&ownerId==$user.id' }, /select\(\) is not a condition/],
			['an unknown $user reference', { read: 'ownerId==$user.email' }, /\$user.id, \$user.provider or \$user.claims/],
			['a full-text comparator', { read: 'ownerId=contains=x' }, /not supported/],
			['a mixed &| without parentheses', { read: 'ownerId==a&tenantId==b|shared==true' }, /mix operators/],
			['no rules', {}, /read or a write rule/],
		]) {
			it(`refuses ${label}`, () => {
				assert.throws(() => compileRowAccess(definition, ATTRIBUTES), pattern);
			});
		}

		it('accepts plain key=value pairs', () => {
			const compiled = compileRowAccess({ read: 'shared=true' }, ATTRIBUTES);
			assert.deepStrictEqual(bindRowAccess(compiled, 'read', principal('u1')), {
				attribute: 'shared',
				comparator: 'equals',
				value: 'true',
			});
		});
	});

	describe('bindRowAccess', () => {
		const compiled = compileRowAccess(
			{
				read: [
					'ownerId==$user.id',
					'tenantId==$user.claims.tenant&(shared==true|level=gt=3)',
					'$user.claims.role==support',
				],
				write: 'ownerId==$user.id',
			},
			ATTRIBUTES
		);

		it('leaves a principal that is not an identity-provider principal unscoped', () => {
			assert.strictEqual(bindRowAccess(compiled, 'read', { username: 'admin', role: {} }), true);
			assert.strictEqual(bindRowAccess(compiled, 'read', undefined), true);
		});

		it('substitutes $user values and ORs the read rules', () => {
			assert.deepStrictEqual(bindRowAccess(compiled, 'read', principal('u1', { tenant: 't1' })), {
				operator: 'or',
				conditions: [
					{ attribute: 'ownerId', comparator: 'eq', value: 'u1' },
					{
						operator: 'and',
						conditions: [
							{ attribute: 'tenantId', comparator: 'eq', value: 't1' },
							{
								operator: 'or',
								conditions: [
									{ attribute: 'shared', comparator: 'eq', value: 'true' },
									{ attribute: 'level', comparator: 'gt', value: '3' },
								],
							},
						],
					},
				],
			});
		});

		it('drops a term whose reference is missing, and fails closed when nothing is left', () => {
			assert.deepStrictEqual(bindRowAccess(compiled, 'read', principal('u1')), {
				attribute: 'ownerId',
				comparator: 'eq',
				value: 'u1',
			});
			const noId = { ...principal(undefined), id: undefined };
			assert.strictEqual(bindRowAccess(compiled, 'read', noId), false);
			assert.strictEqual(bindRowAccess(compiled, 'write', noId), false);
		});

		it('qualifies an id by the provider that issued it', () => {
			// two issuers can both issue subject 42
			const qualified = compileRowAccess({ read: 'ownerId==$user.id&tenantId==$user.provider' }, ATTRIBUTES);
			const other = { ...principal('42'), provider: 'other', username: 'other:42' };
			assert.deepStrictEqual(bindRowAccess(qualified, 'read', principal('42')), {
				operator: 'and',
				conditions: [
					{ attribute: 'ownerId', comparator: 'eq', value: '42' },
					{ attribute: 'tenantId', comparator: 'eq', value: 'acme' },
				],
			});
			assert.strictEqual(bindRowAccess(qualified, 'read', other).conditions[1].value, 'other');
			// so the bound rules cached for one are not the other's
			assert.notStrictEqual(rowAccessPrincipalKey(principal('42')), rowAccessPrincipalKey(other));
			const claims = Object.freeze({});
			assert.notStrictEqual(
				rowAccessPrincipalKey({ ...principal('42'), claims }),
				rowAccessPrincipalKey({ ...other, claims })
			);
		});

		it('resolves a $user comparison when bound', () => {
			assert.strictEqual(bindRowAccess(compiled, 'read', principal('u1', { role: 'support' })), true);
			assert.strictEqual(bindRowAccess(compiled, 'read', principal('u1', { role: ['viewer', 'support'] })), true);
		});

		it('treats an array-valued claim as membership', () => {
			const tenants = compileRowAccess({ read: 'tenantId==$user.claims.tenants' }, ATTRIBUTES);
			assert.deepStrictEqual(bindRowAccess(tenants, 'read', principal('u1', { tenants: ['t1', 't2'] })), {
				operator: 'or',
				conditions: [
					{ attribute: 'tenantId', comparator: 'eq', value: 't1' },
					{ attribute: 'tenantId', comparator: 'eq', value: 't2' },
				],
			});
			assert.deepStrictEqual(bindRowAccess(tenants, 'read', principal('u1', { tenants: ['t1'] })), {
				attribute: 'tenantId',
				comparator: 'eq',
				value: 't1',
			});
			assert.strictEqual(bindRowAccess(tenants, 'read', principal('u1', { tenants: [] })), false);
			assert.strictEqual(bindRowAccess(tenants, 'read', principal('u1', { tenants: [{ nested: 1 }] })), false);
		});

		it('fails a negated term closed when its reference is missing', () => {
			const notMine = compileRowAccess({ read: 'ownerId!=$user.claims.blocked' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(notMine, 'read', principal('u1')), false);
		});

		it('fails a negated comparison closed on a value it cannot compare', () => {
			const notGuest = compileRowAccess({ read: '$user.claims.groups=not_starts_with=guest' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(notGuest, 'read', principal('u1', { groups: ['guest-1'] })), false);
			assert.strictEqual(bindRowAccess(notGuest, 'read', principal('u1', { groups: { name: 'guest-1' } })), false);
			assert.strictEqual(bindRowAccess(notGuest, 'read', principal('u1', { groups: 'member' })), true);
			assert.strictEqual(bindRowAccess(notGuest, 'read', principal('u1', { groups: 'guest-1' })), false);
			assert.strictEqual(bindRowAccess(notGuest, 'read', principal('u1', { groups: 7 })), false);
			const notJunior = compileRowAccess({ read: '$user.claims.level=not_between=(1,5)' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(notJunior, 'read', principal('u1', { level: 'senior' })), false);
			assert.strictEqual(bindRowAccess(notJunior, 'read', principal('u1', { level: 7 })), true);
			assert.strictEqual(bindRowAccess(notJunior, 'read', principal('u1', { level: 3 })), false);
			for (const level of [true, false, '', ' ']) {
				assert.strictEqual(bindRowAccess(notJunior, 'read', principal('u1', { level })), false, JSON.stringify(level));
				const senior = compileRowAccess({ read: '$user.claims.level=gt=0' }, ATTRIBUTES);
				assert.strictEqual(bindRowAccess(senior, 'read', principal('u1', { level })), false, JSON.stringify(level));
			}
			assert.strictEqual(bindRowAccess(notJunior, 'read', principal('u1', { level: '7' })), true);
			// an unparenthesized list is a list of one
			const notAdmin = compileRowAccess({ read: '$user.claims.role=not_in=admin' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(notAdmin, 'read', principal('u1', { role: 'admin' })), false);
			assert.strictEqual(bindRowAccess(notAdmin, 'read', principal('u1', { role: 'member' })), true);
		});

		it('matches a list claim only by equality or membership', () => {
			const notBanned = compileRowAccess({ read: '$user.claims.roles!=banned' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(notBanned, 'read', principal('u1', { roles: ['member', 'banned'] })), false);
			assert.strictEqual(bindRowAccess(notBanned, 'read', principal('u1', { roles: ['member'] })), false);
			assert.strictEqual(bindRowAccess(notBanned, 'read', principal('u1', { roles: 'member' })), true);
		});

		it('fails a negated comparison against a list claim closed, an empty list included', () => {
			for (const rule of ['tenantId=not_in=$user.claims.tenants', 'tenantId=not_equals=$user.claims.tenants']) {
				const compiled = compileRowAccess({ read: rule }, ATTRIBUTES);
				for (const tenants of [[], ['t1'], ['t1', 't2']])
					assert.strictEqual(bindRowAccess(compiled, 'read', principal('u1', { tenants })), false, rule);
				assert.strictEqual(typeof bindRowAccess(compiled, 'read', principal('u1', { tenants: 't1' })), 'object', rule);
			}
			const notBanned = compileRowAccess({ read: '$user.claims.roles=not_in=(banned)' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(notBanned, 'read', principal('u1', { roles: ['member'] })), false);
			assert.strictEqual(bindRowAccess(notBanned, 'read', principal('u1', { roles: [] })), false);
			assert.strictEqual(bindRowAccess(notBanned, 'read', principal('u1', { roles: 'member' })), true);
		});

		it('fails a range closed when a bound is missing', () => {
			const upTo = compileRowAccess({ read: 'level=between=(1,$user.claims.max)' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(upTo, 'read', principal('u1')), false);
			// a list in a list literal would change the range's arity
			for (const max of [[], [2, 10], { value: 2 }])
				assert.strictEqual(bindRowAccess(upTo, 'read', principal('u1', { max })), false, JSON.stringify(max));
			const listed = compileRowAccess({ read: 'tenantId=in=(t0,$user.claims.tenants)' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(listed, 'read', principal('u1', { tenants: ['t1'] })), false);
			assert.deepStrictEqual(bindRowAccess(upTo, 'read', principal('u1', { max: 5 })), {
				attribute: 'level',
				comparator: 'between',
				value: ['1', 5],
			});
		});

		it('reads only claims the token itself carries', () => {
			const tenant = compileRowAccess({ read: 'tenantId==$user.claims.tenant' }, ATTRIBUTES);
			assert.strictEqual(bindRowAccess(tenant, 'read', principal('u1', Object.create({ tenant: 't1' }))), false);
		});
	});

	describe('on a table', function () {
		let Notes, Owners, Sourced, Shelves, Profiles, Upstream, WriteOnly, Missing;
		const alice = principal('alice', { tenant: 't1' });
		const bob = principal('bob', { tenant: 't2' });
		const admin = { username: 'admin', role: { permission: { super_user: true } } };

		before(async () => {
			setupTestDBPath();
			setMainIsWorker(true);
			await loadGQLSchema(`
				type RowAccessNote @table(database: "row_access_test", audit: true) @rowAccess(
					read: ["ownerId==$user.id", "shared==true"],
					write: "ownerId==$user.id"
				) {
					id: ID @primaryKey
					ownerId: String @indexed
					tenantId: String @indexed
					shared: Boolean @indexed
					notes: String
				}
				type RowAccessSourced @table(database: "row_access_test") @rowAccess(
					read: "ownerId==$user.id",
					write: "ownerId==$user.id"
				) {
					id: ID @primaryKey
					ownerId: String @indexed
					notes: String
				}
				type RowAccessOwner @table(database: "row_access_test") {
					id: ID @primaryKey
					name: String
					shelfId: ID
					notes: [RowAccessNote] @relationship(to: ownerId)
					shelf: RowAccessShelf @relationship(from: shelfId)
				}
				type RowAccessUpstream @table(database: "row_access_test") @rowAccess(
					read: "ownerId==$user.id",
					write: "ownerId==$user.id"
				) {
					id: ID @primaryKey
					ownerId: String @indexed
					notes: String
				}
				type RowAccessWriteOnly @table(database: "row_access_test") @rowAccess(write: "ownerId==$user.id") {
					id: ID @primaryKey
					ownerId: String @indexed
				}
				type RowAccessMissing @table(database: "row_access_test") @rowAccess(write: "ownerId==$user.id") {
					id: ID @primaryKey
					ownerId: String @indexed
				}
				type RowAccessProfile @table(database: "row_access_test") @rowAccess(read: "id==$user.id", write: "id==$user.id") {
					id: ID @primaryKey
					notes: String
				}
				type RowAccessShelf @table(database: "row_access_test") {
					id: ID @primaryKey
					featuredId: ID
					featured: RowAccessNote @relationship(from: featuredId) @enumerable
					notes: [RowAccessNote] @relationship(to: ownerId) @enumerable
				}
				type RowAccessCached @table(database: "row_access_test") @rowAccess(read: "ownerId==$user.id") {
					id: ID @primaryKey
					ownerId: String @indexed
				}
				type RowAccessLocal @table(database: "row_access_test") @rowAccess(write: "ownerId==$user.id") {
					id: ID @primaryKey
					ownerId: String @indexed
				}
				type RowAccessLibrary @table(database: "row_access_test") {
					id: ID @primaryKey
					shelfId: ID
					shelf: RowAccessShelf @relationship(from: shelfId) @enumerable
					listedShelf: RowAccessShelf @relationship(from: shelfId)
				}
			`);
			Shelves = databases.row_access_test.RowAccessShelf;
			Profiles = databases.row_access_test.RowAccessProfile;
			Upstream = databases.row_access_test.RowAccessUpstream;
			WriteOnly = databases.row_access_test.RowAccessWriteOnly;
			Missing = databases.row_access_test.RowAccessMissing;
			await Shelves.put('alice', { featuredId: 'a1' });
			Owners = databases.row_access_test.RowAccessOwner;
			Sourced = databases.row_access_test.RowAccessSourced;
			await Owners.put('bob', { name: 'Bob', shelfId: 'alice' });
			Notes = databases.row_access_test.RowAccessNote;
			assert.ok(Notes.rowAccess, 'the directive reaches the table class');
			await Notes.put('a1', { ownerId: 'alice', shared: false, notes: 'alice private' });
			await Notes.put('a2', { ownerId: 'alice', shared: true, notes: 'alice shared' });
			await Notes.put('b1', { ownerId: 'bob', shared: false, notes: 'bob private' });
		});

		it('scopes a search to the rows the principal can read', async () => {
			const ids = (await collect(Notes.search({ conditions: [] }, { user: bob }))).map((row) => row.id).sort();
			assert.deepStrictEqual(ids, ['a2', 'b1']);
		});

		it('ANDs the scope with an OR query rather than widening it', async () => {
			const rows = await collect(
				Notes.search(
					{
						operator: 'or',
						conditions: [
							{ attribute: 'ownerId', value: 'alice' },
							{ attribute: 'shared', value: false },
						],
					},
					{ user: bob }
				)
			);
			assert.deepStrictEqual(rows.map((row) => row.id).sort(), ['a2', 'b1']);
		});

		it('returns no rows when the scope binds to nothing', async () => {
			const nobody = { ...principal(undefined), id: undefined };
			const NoShared = Notes;
			NoShared.setRowAccess({ read: 'ownerId==$user.id' });
			try {
				assert.deepStrictEqual(await collect(NoShared.search({ conditions: [] }, { user: nobody })), []);
				assert.deepStrictEqual(
					await collect(NoShared.search({ conditions: [{ attribute: 'shared', value: true }] }, { user: nobody })),
					[]
				);
				const plan = await NoShared.search({ conditions: [], explain: true }, { user: nobody });
				assert.deepStrictEqual(
					plan.conditions.map(({ attribute, comparator }) => [attribute, comparator]),
					[['id', 'equals']],
					'a single key lookup, not a scan'
				);
				const ordered = await NoShared.search(
					{ conditions: [{ attribute: 'shared', value: true }], enforceExecutionOrder: true, explain: true },
					{ user: nobody }
				);
				assert.deepStrictEqual(
					ordered.conditions[0] && [ordered.conditions[0].attribute, ordered.conditions[0].comparator],
					['id', 'equals'],
					'the key lookup leads an enforced order'
				);
				await NoShared.put('0', { ownerId: 'nobody', shared: true });
				assert.deepStrictEqual(await collect(NoShared.search({ conditions: [] }, { user: nobody })), []);
				await NoShared.delete('0');
			} finally {
				NoShared.setRowAccess({ read: ['ownerId==$user.id', 'shared==true'], write: 'ownerId==$user.id' });
			}
		});

		it('reads a row outside the scope as missing', async () => {
			assert.strictEqual((await Notes.get('b1', { user: bob }))?.notes, 'bob private');
			assert.strictEqual((await Notes.get('a2', { user: bob }))?.notes, 'alice shared');
			assert.equal(await Notes.get('a1', { user: bob }), undefined);
			assert.strictEqual((await Notes.get('a1', { user: alice }))?.notes, 'alice private');
			assert.equal(await Notes.get('b1', { user: alice }), undefined);
			// with no version either, which would date a row that exists
			const loadAsInstance = Notes.loadAsInstance;
			try {
				for (const mode of [true, false]) {
					Notes.loadAsInstance = mode;
					const readable = { user: bob };
					await Notes.get('b1', readable);
					assert.ok(readable.lastModified > 0, `a readable row is dated (loadAsInstance ${mode})`);
					const refused = { user: bob };
					assert.equal(await Notes.get('a1', refused), undefined);
					assert.strictEqual(refused.lastModified, undefined, `loadAsInstance ${mode}`);
				}
			} finally {
				Notes.loadAsInstance = loadAsInstance;
			}
		});

		it('leaves other principals to the role alone', async () => {
			const ids = (await collect(Notes.search({ conditions: [] }, { user: admin }))).map((row) => row.id).sort();
			assert.deepStrictEqual(ids, ['a1', 'a2', 'b1']);
			assert.strictEqual((await Notes.get('a1', { user: admin }))?.notes, 'alice private');
		});

		it('refuses a write that leaves or replaces a row outside the write rule', async () => {
			await assert.rejects(
				async () => Notes.put('b2', { ownerId: 'alice', shared: false }, { user: bob }),
				(error) => {
					assert.strictEqual(error.statusCode, 403);
					return true;
				}
			);
			await assert.rejects(
				async () => Notes.patch('a2', { notes: 'bob was here' }, { user: bob }),
				(error) => {
					assert.strictEqual(error.statusCode, 403);
					return true;
				}
			);
			await assert.rejects(
				async () => Notes.delete('a1', { user: bob }),
				(error) => {
					assert.strictEqual(error.statusCode, 403);
					return true;
				}
			);
			assert.strictEqual((await Notes.get('a2'))?.notes, 'alice shared');
			assert.ok(await Notes.get('a1'));
			assert.equal(await Notes.get('b2'), undefined);
		});

		it('allows a write within the rule', async () => {
			await Notes.put('b2', { ownerId: 'bob', shared: false, notes: 'new' }, { user: bob });
			await Notes.patch('b2', { notes: 'edited' }, { user: bob });
			assert.strictEqual((await Notes.get('b2'))?.notes, 'edited');
			await Notes.delete('b2', { user: bob });
			assert.equal(await Notes.get('b2'), undefined);
		});

		it('refuses a selection through a relationship into a scoped table', async () => {
			await assert.rejects(
				async () => collect(Owners.search({ select: ['id', { name: 'notes', select: ['id'] }] }, { user: bob })),
				(error) => error.statusCode === 403
			);
			const rows = await collect(Owners.search({ select: ['id', { name: 'notes', select: ['id'] }] }, { user: admin }));
			assert.strictEqual(rows[0].notes.length, 1);
		});

		it('refuses a point read through a relationship into a scoped table', async () => {
			for (const target of [
				{ id: 'bob', select: ['id', { name: 'notes', select: ['id'] }] },
				{ id: 'bob', select: ['id', 'notes'] },
			]) {
				await assert.rejects(
					async () => Owners.get(target, { user: bob }),
					(error) => error.statusCode === 403
				);
			}
			const owner = await Owners.get({ id: 'bob', select: ['id', 'notes'] }, { user: admin });
			assert.strictEqual(owner.notes.length, 1);
			// an instance-mode table, whose select Resource.get applies after the instance's get
			const loadAsInstance = Owners.loadAsInstance;
			Owners.loadAsInstance = true;
			try {
				await assert.rejects(
					async () => Owners.get({ id: 'bob', select: ['id', { name: 'notes', select: ['id'] }] }, { user: bob }),
					(error) => error.statusCode === 403
				);
			} finally {
				Owners.loadAsInstance = loadAsInstance;
			}
		});

		it('refuses a property set that reaches a scoped table through an unscoped one', async () => {
			// `shelf{featured{id}}`, as the query parser gives it: a named list of the properties selected
			const propertySet = () => ['id', Object.assign([Object.assign(['id'], { name: 'featured' })], { name: 'shelf' })];
			await assert.rejects(
				async () => Owners.get({ id: 'bob', select: propertySet() }, { user: bob }),
				(error) => error.statusCode === 403
			);
			await assert.rejects(
				async () => collect(Owners.search({ select: propertySet() }, { user: bob })),
				(error) => error.statusCode === 403
			);
			const owner = await Owners.get({ id: 'bob', select: propertySet() }, { user: admin });
			assert.strictEqual(owner.shelf.featured.id, 'a1');
		});

		it("compiles a principal's row predicate once per rule set", () => {
			const predicate = Notes._rowPredicate({ user: bob }, 'read');
			assert.strictEqual(Notes._rowPredicate({ user: bob }, 'read'), predicate);
			// a request's own copy of the principal, as the auth cache or a session gives it
			assert.strictEqual(Notes._rowPredicate({ user: { ...bob } }, 'read'), predicate);
			assert.strictEqual(Notes._rowPredicate({ user: principal('bob', { tenant: 't2' }) }, 'read'), predicate);
			assert.notStrictEqual(Notes._rowPredicate({ user: principal('bob', { tenant: 't3' }) }, 'read'), predicate);
			assert.notStrictEqual(Notes._rowPredicate({ user: alice }, 'read'), predicate);
			const rowAccess = Notes.rowAccess;
			try {
				Notes.setRowAccess({ read: 'shared==true' });
				const narrowed = Notes._rowPredicate({ user: bob }, 'read');
				assert.notStrictEqual(narrowed, predicate);
				assert.strictEqual(narrowed({ id: 'b1', ownerId: 'bob', shared: false }), false);
			} finally {
				Notes.rowAccess = rowAccess;
			}
			assert.strictEqual(Notes._rowPredicate({ user: bob }, 'read')({ id: 'b1', ownerId: 'bob', shared: false }), true);
		});

		it('leaves an @enumerable relationship into a scoped table out of a default read', async () => {
			const reader = {
				...bob,
				role: {
					permission: {
						row_access_test: {
							tables: {
								RowAccessShelf: { read: true, attribute_permissions: [] },
								RowAccessNote: { read: true, attribute_permissions: [] },
							},
						},
					},
				},
			};
			const plain = (value) => JSON.parse(JSON.stringify(value));
			const target = new RequestTarget('/alice');
			target.id = 'alice';
			target.checkPermission = true;
			assert.deepStrictEqual(plain(await Shelves.get(target, { user: reader })), { id: 'alice', featuredId: 'a1' });
			const listing = new RequestTarget('/');
			listing.checkPermission = true;
			assert.deepStrictEqual(plain(await collect(Shelves.search(listing, { user: reader }))), [
				{ id: 'alice', featuredId: 'a1' },
			]);
			const adminTarget = new RequestTarget('/alice');
			adminTarget.id = 'alice';
			adminTarget.checkPermission = true;
			const shelf = plain(await Shelves.get(adminTarget, { user: admin }));
			assert.strictEqual(shelf.featured.id, 'a1', 'an unscoped principal still gets the relationship');
			assert.strictEqual(shelf.notes.length, 2);
			// as does a stored user whose role reads both tables
			const staff = { username: 'staff', role: reader.role };
			assert.strictEqual(plain(await Shelves.get(adminTarget, { user: staff })).featured.id, 'a1');
			// and a super user reading one a relationship further away
			const Libraries = databases.row_access_test.RowAccessLibrary;
			await Libraries.put('main', { shelfId: 'alice' });
			const libraryTarget = new RequestTarget('/main');
			libraryTarget.id = 'main';
			libraryTarget.checkPermission = true;
			assert.strictEqual(plain(await Libraries.get(libraryTarget, { user: admin })).shelf.featured.id, 'a1');
			// a relationship named without a property list is the related record's own serialization
			for (const name of ['shelf', 'listedShelf']) {
				assert.ok(
					!('featured' in plain(await Libraries.get({ id: 'main', select: ['id', name] }, { user: admin }))[name])
				);
				const listed = await Libraries.get(
					{ id: 'main', select: ['id', { name, select: ['id', 'featured'] }] },
					{ user: admin }
				);
				assert.strictEqual(plain(listed)[name].featured.id, 'a1', name);
			}
			assert.strictEqual(
				plain(await Shelves.get({ id: 'alice', select: ['id', 'featured'] }, { user: admin })).featured.id,
				'a1'
			);
			// a record's own serialization does not know who it is for (a response written after the request's
			// context ended, a message shared by subscribers), so it leaves the relationship out for everyone
			const record = await Shelves.get('alice', { user: admin });
			for (const user of [undefined, reader, admin]) {
				const serialized = user ? contextStorage.run({ user }, () => plain(record)) : plain(record);
				assert.deepStrictEqual(serialized, { id: 'alice', featuredId: 'a1' }, String(user?.username));
			}
			// a wildcard select copies the record's properties, its relationship getters included
			const [copied] = await collect(Shelves.search({ select: ['*', 'id'] }, { user: reader }));
			assert.ok(!('featured' in copied) && !('notes' in copied), Object.keys(copied).join());
			const [adminCopy] = await collect(Shelves.search({ select: ['*', 'id'] }, { user: admin }));
			assert.ok('featured' in adminCopy);
			const loadAsInstance = Shelves.loadAsInstance;
			try {
				for (const mode of [false, true]) {
					Shelves.loadAsInstance = mode;
					const got = await Shelves.get({ id: 'alice', select: ['*', 'id'] }, { user: reader });
					assert.ok(!('featured' in got) && !('notes' in got), `${mode}: ${Object.keys(got).join()}`);
					// the request's own principal decides, not one an enclosing context carries
					const nested = await contextStorage.run({ user: admin }, () =>
						Shelves.get({ id: 'alice', select: ['*', 'id'] }, { user: reader })
					);
					assert.ok(!('featured' in nested), `${mode} nested: ${Object.keys(nested).join()}`);
				}
			} finally {
				Shelves.loadAsInstance = loadAsInstance;
			}
		});

		it('refuses a condition or sort through a relationship into a scoped table', async () => {
			for (const query of [
				{ conditions: [{ attribute: ['featured', 'notes'], value: 'alice private' }] },
				{ conditions: [{ attribute: 'featured', conditions: [{ attribute: 'notes', value: 'alice private' }] }] },
				{ conditions: [], sort: { attribute: ['featured', 'notes'] } },
				{ conditions: [{ attribute: 'featured', conditions: [] }] },
			]) {
				await assert.rejects(
					async () => collect(Shelves.search(query, { user: bob })),
					(error) => error.statusCode === 403,
					JSON.stringify(query)
				);
			}
			// a selection's own conditions and sort, one table removed
			const Libraries = databases.row_access_test.RowAccessLibrary;
			for (const shelf of [
				{ name: 'shelf', conditions: [{ attribute: ['featured', 'notes'], value: 'alice private' }] },
				{ name: 'shelf', sort: { attribute: ['featured', 'notes'] } },
			]) {
				await assert.rejects(
					async () => collect(Libraries.search({ conditions: [], select: ['id', shelf] }, { user: bob })),
					(error) => error.statusCode === 403,
					JSON.stringify(shelf)
				);
			}
			const matched = await collect(
				Shelves.search({ conditions: [{ attribute: ['featured', 'notes'], value: 'alice private' }] }, { user: admin })
			);
			assert.deepStrictEqual(
				matched.map((shelf) => shelf.id),
				['alice']
			);
		});

		it('refuses an out-of-scope write before the source sees it', async () => {
			const calls = [];
			Sourced.sourcedFrom({
				get: () => undefined,
				put: (id) => calls.push(['put', id]),
				patch: (id) => calls.push(['patch', id]),
				delete: (id) => calls.push(['delete', id]),
				publish: (id) => calls.push(['publish', id]),
			});
			await Sourced.put('s1', { ownerId: 'alice', notes: 'alice' });
			calls.length = 0;
			for (const write of [
				() => Sourced.put('s2', { ownerId: 'alice' }, { user: bob }),
				() => Sourced.put('s1', { ownerId: 'bob' }, { user: bob }),
				() => Sourced.patch('s1', { notes: 'bob was here' }, { user: bob }),
				() => Sourced.delete('s1', { user: bob }),
				() => Sourced.publish('s1', { hello: 'alice' }, { user: bob }),
			]) {
				await assert.rejects(
					async () => write(),
					(error) => error.statusCode === 403
				);
			}
			assert.deepStrictEqual(calls, []);
			await Sourced.put('s3', { ownerId: 'bob' }, { user: bob });
			assert.deepStrictEqual(calls, [['put', 's3']]);
		});

		it('checks a source write against the row the source holds when the cache does not', async () => {
			const calls = [];
			const sent = {};
			const upstream = { s9: { id: 's9', ownerId: 'alice', notes: 'alice upstream' } };
			Upstream.sourcedFrom({
				get: (id, context) => {
					if ((id === 's13' || id === 's20') && context) context.expiresAt = Date.now() + 20;
					return upstream[id];
				},
				put: (id, record) => {
					calls.push(['put', id]);
					sent[id] = record;
				},
				delete: (id) => calls.push(['delete', id]),
				publish: (id) => calls.push(['publish', id]),
			});
			for (const write of [
				() => Upstream.put('s9', { ownerId: 'bob' }, { user: bob }),
				() => Upstream.delete('s9', { user: bob }),
				() => Upstream.publish('s9', { ownerId: 'bob' }, { user: bob }),
			]) {
				await assert.rejects(
					async () => write(),
					(error) => error.statusCode === 403,
					write.toString()
				);
			}
			assert.deepStrictEqual(calls, []);
			await Upstream.put('s10', { ownerId: 'bob' }, { user: bob });
			assert.deepStrictEqual(calls, [['put', 's10']]);
			// in false mode a patch is checked as the stored row with the patch applied, as the commit stores it
			await Upstream.put('s11', { ownerId: 'bob', notes: 'bob' }, { user: bob });
			const loadAsInstance = Upstream.loadAsInstance;
			Upstream.loadAsInstance = false;
			try {
				await Upstream.patch('s11', { notes: 'edited' }, { user: bob });
			} finally {
				Upstream.loadAsInstance = loadAsInstance;
			}
			assert.deepStrictEqual(calls.at(-1), ['put', 's11']);
			// a source with no patch of its own takes the image the check approved
			assert.deepStrictEqual({ ...sent.s11 }, { id: 's11', ownerId: 'bob', notes: 'edited' });
			assert.strictEqual((await Upstream.get('s11'))?.notes, 'edited');
			// an invalidated stub keeps the indexed owner it had, which the source may have changed since
			upstream.s12 = { id: 's12', ownerId: 'bob', notes: 'bob' };
			await Upstream.get('s12');
			upstream.s12 = { id: 's12', ownerId: 'alice', notes: 'now alice' };
			await Upstream.invalidate('s12');
			calls.length = 0;
			await assert.rejects(
				async () => Upstream.delete('s12', { user: bob }),
				(error) => error.statusCode === 403
			);
			assert.deepStrictEqual(calls, []);
			// so does an expired row
			upstream.s13 = { id: 's13', ownerId: 'bob', notes: 'bob' };
			await Upstream.get('s13');
			await waitFor(() => Upstream.primaryStore.getEntry('s13')?.expiresAt < Date.now(), {
				message: 'the cached row never expired',
			});
			upstream.s13 = { id: 's13', ownerId: 'alice', notes: 'now alice' };
			await assert.rejects(
				async () => Upstream.delete('s13', { user: bob }),
				(error) => error.statusCode === 403
			);
			assert.deepStrictEqual(calls, []);
			// and a stub whose source row is now the principal's takes the write the source took
			for (const id of ['s14', 's15', 's16', 's17', 's18']) {
				upstream[id] = { id, ownerId: 'alice', notes: 'alice' };
				await Upstream.get(id);
				await waitFor(() => Upstream.primaryStore.getEntry(id)?.value, { message: `${id} was never cached` });
				upstream[id] = { id, ownerId: 'bob', notes: 'now bob' };
				await Upstream.invalidate(id);
			}
			await Upstream.put('s14', { ownerId: 'bob', notes: 'bob edit' }, { user: bob });
			await Upstream.delete('s15', { user: bob });
			await Upstream.publish('s16', { ownerId: 'bob' }, { user: bob });
			// a message or patch without the owner is checked as the source's row takes it
			await Upstream.publish('s17', { notes: 'to bob' }, { user: bob });
			await Upstream.patch('s18', { notes: 'patched' }, { user: bob });
			upstream.s19 = { id: 's19', ownerId: 'bob', notes: 'never cached' };
			await Upstream.publish('s19', { notes: 'to bob' }, { user: bob });
			assert.deepStrictEqual(calls, [
				['put', 's14'],
				['delete', 's15'],
				['publish', 's16'],
				['publish', 's17'],
				['put', 's18'],
				['publish', 's19'],
			]);
			assert.deepStrictEqual({ ...sent.s18 }, { id: 's18', ownerId: 'bob', notes: 'patched' });
			assert.strictEqual((await Upstream.get('s14'))?.notes, 'bob edit');
			// a patch onto an expired row merges onto the row the source holds, never the expired one
			upstream.s20 = { id: 's20', ownerId: 'alice', notes: 'alice' };
			await Upstream.get('s20');
			await waitFor(() => Upstream.primaryStore.getEntry('s20')?.expiresAt < Date.now(), {
				message: 's20 never expired',
			});
			upstream.s20 = { id: 's20', ownerId: 'bob', notes: 'now bob' };
			Upstream.loadAsInstance = false;
			try {
				await Upstream.patch('s20', { notes: 'patched' }, { user: bob });
			} finally {
				Upstream.loadAsInstance = loadAsInstance;
			}
			assert.deepStrictEqual({ ...sent.s20 }, { id: 's20', ownerId: 'bob', notes: 'patched' });
			assert.strictEqual((await Upstream.get('s20'))?.ownerId, 'bob');
		});

		it('reports a cached row outside the scope as not cached to a cache-only read', async () => {
			const Cached = databases.row_access_test.RowAccessCached;
			Cached.sourcedFrom({
				get: (id) => ({ c1: { id: 'c1', ownerId: 'alice' }, c2: { id: 'c2', ownerId: 'bob' } })[id],
			});
			await Cached.get('c1');
			await Cached.get('c2');
			// LMDB shows a write the source load cached only once its commit lands
			await waitFor(() => Cached.primaryStore.getEntry('c1')?.value && Cached.primaryStore.getEntry('c2')?.value, {
				message: 'the source rows were never cached',
			});
			const loadAsInstance = Cached.loadAsInstance;
			try {
				for (const mode of [true, false]) {
					Cached.loadAsInstance = mode;
					for (const id of ['c1', 'c3'])
						await assert.rejects(
							async () => Cached.get(id, { user: bob, onlyIfCached: true }),
							(error) => error.statusCode === 504,
							`${id} (loadAsInstance ${mode})`
						);
					assert.strictEqual((await Cached.get('c2', { user: bob, onlyIfCached: true }))?.ownerId, 'bob');
				}
			} finally {
				Cached.loadAsInstance = loadAsInstance;
			}
		});

		it('checks a write the source does not take against the row the source holds', async () => {
			const Local = databases.row_access_test.RowAccessLocal;
			const upstream = { l1: { id: 'l1', ownerId: 'alice' }, l2: { id: 'l2', ownerId: 'bob' } };
			Local.sourcedFrom({ get: (id) => upstream[id] });
			// not cached: the cache has no owner to check
			await assert.rejects(
				async () => Local.put('l1', { ownerId: 'bob' }, { user: bob }),
				(error) => error.statusCode === 403
			);
			// an invalidated row keeps the owner it had
			await Local.get('l2');
			await waitFor(() => Local.primaryStore.getEntry('l2')?.value, { message: 'l2 was never cached' });
			upstream.l2 = { id: 'l2', ownerId: 'alice' };
			await Local.invalidate('l2');
			await assert.rejects(
				async () => Local.patch('l2', { ownerId: 'bob' }, { user: bob }),
				(error) => error.statusCode === 403
			);
			await Local.put('l3', { ownerId: 'bob' }, { user: bob });
			assert.strictEqual((await Local.get('l3'))?.ownerId, 'bob');
			// a stub whose source row is now the principal's is the principal's to replace
			upstream.l4 = { id: 'l4', ownerId: 'alice' };
			await Local.get('l4');
			await waitFor(() => Local.primaryStore.getEntry('l4')?.value, { message: 'l4 was never cached' });
			upstream.l4 = { id: 'l4', ownerId: 'bob' };
			await Local.invalidate('l4');
			await Local.put('l4', { ownerId: 'bob', notes: 'bob' }, { user: bob });
			assert.strictEqual((await Local.get('l4'))?.notes, 'bob');
		});

		it('refuses a source write when neither the cache nor the source can supply the row', async () => {
			const calls = [];
			class WriteOnlySource extends Resource {
				put() {
					calls.push('put');
				}
			}
			WriteOnly.sourcedFrom(WriteOnlySource);
			await assert.rejects(
				async () => WriteOnly.put('w1', { ownerId: 'bob' }, { user: bob }),
				(error) => error.statusCode === 403
			);
			assert.deepStrictEqual(calls, []);
		});

		it('takes a source that reports a missing row as not found as having none', async () => {
			const calls = [];
			let releaseRead;
			Missing.sourcedFrom({
				get: (id) => {
					if (id === 'm3') return new Promise((resolve) => (releaseRead = resolve));
					// the open-transaction monitor gives up on the transaction while the source reads
					if (id === 'm4') currentCommitHook().root.abortDueToTimeout();
					throw Object.assign(new Error('not found'), { statusCode: 404 });
				},
				put: (id) => calls.push(id),
			});
			await Missing.put('m1', { ownerId: 'bob' }, { user: bob });
			await assert.rejects(
				async () => Missing.put('m2', { ownerId: 'alice' }, { user: bob }),
				(error) => error.statusCode === 403
			);
			assert.deepStrictEqual(calls, ['m1']);
			// a request cancelled while the source read its row writes nothing upstream, as it writes nothing here
			const controller = new AbortController();
			const writing = Missing.put('m3', { ownerId: 'bob' }, { user: bob, signal: controller.signal });
			await waitFor(() => releaseRead, { message: 'the source read never started' });
			controller.abort();
			releaseRead(undefined);
			await assert.rejects(writing);
			assert.deepStrictEqual(calls, ['m1']);
			// LMDB runs source hooks outside the commit-hook scope this case reaches the transaction through
			if (process.env.HARPER_STORAGE_ENGINE !== 'lmdb') {
				await assert.rejects(
					async () => Missing.put('m4', { ownerId: 'bob' }, { user: bob }),
					(error) => error.statusCode !== 404
				);
				assert.deepStrictEqual(calls, ['m1']);
			}
		});

		it('checks a patch that creates a row by the key it will have', async () => {
			const calls = [];
			Profiles.sourcedFrom({ get: () => undefined, patch: (id) => calls.push(id) });
			await Profiles.patch('bob', { notes: 'mine' }, { user: bob });
			await assert.rejects(
				async () => Profiles.patch('alice', { notes: 'not mine' }, { user: bob }),
				(error) => error.statusCode === 403
			);
			assert.deepStrictEqual(calls, ['bob']);
		});

		it('hides the table size from a scoped principal', async () => {
			const description = await Notes.get(new RequestTarget(), { user: bob });
			assert.strictEqual(description.name, 'RowAccessNote');
			assert.strictEqual(description.auditSize, undefined);
			assert.strictEqual(description.recordCount, undefined);
		});

		it('checks a publish against the write rule', async () => {
			await assert.rejects(
				async () => Notes.publish('a1', { ownerId: 'bob' }, { user: bob }),
				(error) => error.statusCode === 403
			);
			await assert.rejects(
				async () => Notes.publish(null, { ownerId: 'bob' }, { user: bob }),
				(error) => error.statusCode === 403
			);
			await Notes.publish('b1', { hello: 'world' }, { user: bob });
		});

		it("checks a publish to a key with no record as that key's row", async () => {
			Notes.setRowAccess({ read: ['ownerId==$user.id', 'shared==true'], write: 'id==$user.id' });
			try {
				await assert.rejects(
					async () => Notes.publish('alice', { id: 'bob' }, { user: bob }),
					(error) => error.statusCode === 403
				);
				await Notes.publish('bob', { hello: 'world' }, { user: bob });
			} finally {
				Notes.setRowAccess({ read: ['ownerId==$user.id', 'shared==true'], write: 'ownerId==$user.id' });
			}
		});

		it('replays only the versions of a record in scope', async () => {
			const startTime = Date.now() - 1;
			await Notes.put('h1', { ownerId: 'bob', shared: false, notes: 'v1' });
			await Notes.put('h1', { ownerId: 'alice', shared: false, notes: 'v2' });
			await Notes.put('h1', { ownerId: 'bob', shared: false, notes: 'v3' });
			const events = [];
			const subscription = await Notes.subscribe(
				{ id: 'h1', startTime, includeSuperseded: true, listener: (event) => events.push(event) },
				undefined,
				{ user: bob }
			);
			try {
				await waitFor(() => events.some((event) => event.value?.notes === 'v3'), { message: 'no v3 event' });
				assert.deepStrictEqual(
					events.filter((event) => event.type === 'put').map((event) => event.value.notes),
					['v1', 'v3']
				);
			} finally {
				subscription.end?.();
			}
		});

		it('takes the rules from a code-first table definition', async () => {
			const { defineTable, types } = require('#src/resources/defineTable');
			const Defined = defineTable(
				'RowAccessDefined',
				{ id: types.id.primaryKey, ownerId: types.string.indexed },
				{ database: 'row_access_test', rowAccess: { read: 'ownerId==$user.id' } }
			);
			await Defined.put({ id: 'd1', ownerId: 'bob' });
			await Defined.put({ id: 'd2', ownerId: 'alice' });
			const ids = (await collect(Defined.search({ conditions: [] }, { user: bob }))).map((row) => row.id);
			assert.deepStrictEqual(ids, ['d1']);
			assert.throws(
				() =>
					defineTable(
						'RowAccessDefined',
						{ id: types.id.primaryKey, ownerId: types.string },
						{ database: 'row_access_test', rowAccess: { read: 'ownerId==$user.id' } }
					),
				/must be @indexed/
			);
			assert.ok(
				Defined.attributes.find((attribute) => attribute.name === 'ownerId').indexed,
				'a refused definition leaves the table as it was'
			);
		});

		it('sends a scoped collection subscriber no current rows', async () => {
			const scoped = [];
			const unscoped = [];
			const scopedSubscription = await Notes.subscribe(
				{ isCollection: true, listener: (event) => scoped.push(event) },
				undefined,
				{ user: bob }
			);
			const unscopedSubscription = await Notes.subscribe(
				{ isCollection: true, listener: (event) => unscoped.push(event) },
				undefined,
				{ user: admin }
			);
			try {
				await waitFor(() => unscoped.some((event) => event.id === 'b1'), { message: 'no current rows for admin' });
				await Notes.put('c1', { ownerId: 'bob', shared: false, notes: 'after subscribing' });
				await waitFor(() => scoped.some((event) => event.id === 'c1'), { message: 'no event for c1' });
				assert.deepStrictEqual(
					scoped.map((event) => event.id),
					['c1']
				);
			} finally {
				scopedSubscription.end?.();
				unscopedSubscription.end?.();
			}
		});

		it('delivers only rows in scope to a subscription', async () => {
			const events = [];
			const subscription = await Notes.subscribe(
				{ isCollection: true, omitCurrent: true, listener: (event) => events.push(event) },
				undefined,
				{ user: bob }
			);
			try {
				await Notes.put('a3', { ownerId: 'alice', shared: false, notes: 'hidden' });
				await Notes.put('b3', { ownerId: 'bob', shared: false, notes: 'mine' });
				await Notes.put('a4', { ownerId: 'alice', shared: true, notes: 'visible' });
				await waitFor(() => events.some((event) => event.id === 'a4'), { message: 'no event for a4' });
				const ids = events.filter((event) => event.type === 'put').map((event) => event.id);
				assert.deepStrictEqual(ids, ['b3', 'a4']);
			} finally {
				subscription.end?.();
			}
		});

		it('delivers nothing under rules that changed after the subscription bound them', async () => {
			const events = [];
			const subscription = await Notes.subscribe(
				{ isCollection: true, omitCurrent: true, listener: (event) => events.push(event) },
				undefined,
				{ user: bob }
			);
			try {
				Notes.setRowAccess({ read: 'ownerId==$user.id', write: 'ownerId==$user.id' });
				await Notes.put('a5', { ownerId: 'alice', shared: true, notes: 'no longer shared with bob' });
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.deepStrictEqual(
					events.filter((event) => event.type === 'put').map((event) => event.id),
					[]
				);
			} finally {
				Notes.setRowAccess({ read: ['ownerId==$user.id', 'shared==true'], write: 'ownerId==$user.id' });
				subscription.end?.();
			}
		});

		it('sends a scoped subscriber no event without a row, whatever its eventFilter admits', async () => {
			const events = [];
			const subscription = await Notes.subscribe(
				{ isCollection: true, omitCurrent: true, eventFilter: () => true, listener: (event) => events.push(event) },
				undefined,
				{ user: bob }
			);
			try {
				await Notes.put('a5', { ownerId: 'alice', shared: false, notes: 'gone soon' });
				await Notes.delete('a5');
				await Notes.publish('a1', { hello: 'alice' });
				await Notes.put('b5', { ownerId: 'bob', shared: false, notes: 'last' });
				await waitFor(() => events.some((event) => event.id === 'b5'), { message: 'no event for b5' });
				assert.deepStrictEqual(
					events.map((event) => [event.type, event.id]),
					[['put', 'b5']]
				);
			} finally {
				subscription.end?.();
			}
		});
	});
});
