const { setupTestDBPath } = require('../testUtils');
const { loadGQLSchema } = require('#src/resources/graphql');
const assert = require('assert');

describe('GraphQL parser — metadata capture (#1095)', () => {
	before(() => {
		setupTestDBPath();
	});

	describe('docstring capture', () => {
		before(async () => {
			await loadGQLSchema(`
				"""
				Product catalog row — what shows up in the storefront listing.
				"""
				type DocstringProduct @table {
					"""
					Stock keeping unit — globally unique across catalogs.
					"""
					sku: String! @primaryKey

					"""
					Display name shown in the storefront.
					"""
					name: String!

					inStock: Int!
				}
			`);
		});

		it('captures the type-level docstring on Table.description', () => {
			const table = tables.DocstringProduct;
			assert.match(table.description, /Product catalog row/);
		});

		it('captures field-level docstrings on Attribute.description', () => {
			const skuAttr = tables.DocstringProduct.attributes.find((a) => a.name === 'sku');
			const nameAttr = tables.DocstringProduct.attributes.find((a) => a.name === 'name');
			const inStockAttr = tables.DocstringProduct.attributes.find((a) => a.name === 'inStock');
			assert.match(skuAttr.description, /Stock keeping unit/);
			assert.match(nameAttr.description, /Display name shown/);
			assert.strictEqual(inStockAttr.description, undefined, 'inStock has no docstring');
		});

		it('co-populates Table.properties (Record) alongside Table.attributes (Array)', () => {
			const properties = tables.DocstringProduct.properties;
			assert.ok(properties, 'Table.properties Record exists');
			assert.match(properties.sku.description, /Stock keeping unit/);
			assert.strictEqual(properties.sku.type, 'string', 'String GraphQL → JSON Schema "string"');
			assert.strictEqual(properties.sku.primaryKey, true);
			assert.strictEqual(properties.inStock.type, 'integer', 'Int GraphQL → JSON Schema "integer"');
		});

		it('bidirectional consistency: properties[name] ⇔ attributes.find(name)', () => {
			const { attributes, properties } = tables.DocstringProduct;
			for (const attr of attributes) {
				const fragment = properties[attr.name];
				assert.ok(fragment, `properties has entry for ${attr.name}`);
				if (attr.description) assert.strictEqual(fragment.description, attr.description);
				if (attr.isPrimaryKey) assert.strictEqual(fragment.primaryKey, true);
			}
			for (const name of Object.keys(properties)) {
				assert.ok(
					attributes.find((a) => a.name === name),
					`attributes has entry for ${name}`
				);
			}
		});
	});

	describe('@hidden directive', () => {
		before(async () => {
			await loadGQLSchema(`
				type HiddenFieldProduct @table {
					sku: String! @primaryKey
					name: String!
					"""Internal — should not surface in MCP / OpenAPI."""
					internalNote: String @hidden
				}

				type HiddenTypeProduct @table @hidden {
					sku: String! @primaryKey
					name: String!
				}
			`);
		});

		it('marks a @hidden field on Attribute.hidden and properties.<name>.hidden', () => {
			const internal = tables.HiddenFieldProduct.attributes.find((a) => a.name === 'internalNote');
			assert.strictEqual(internal.hidden, true);
			assert.strictEqual(tables.HiddenFieldProduct.properties.internalNote.hidden, true);
		});

		it('marks a non-hidden field as not hidden', () => {
			const sku = tables.HiddenFieldProduct.attributes.find((a) => a.name === 'sku');
			assert.strictEqual(sku.hidden, undefined);
			assert.strictEqual(tables.HiddenFieldProduct.properties.sku.hidden, undefined);
		});

		it('marks a @hidden type on Table.hidden', () => {
			assert.strictEqual(tables.HiddenTypeProduct.hidden, true);
		});

		it('does NOT remove the field from Table.attributes — RBAC remains the access mechanism', () => {
			// @hidden only suppresses introspectable surfaces (MCP/OpenAPI). The field is
			// still queryable via direct access subject to attribute_permissions.
			const internal = tables.HiddenFieldProduct.attributes.find((a) => a.name === 'internalNote');
			assert.ok(internal, 'hidden attribute still present in attributes Array');
		});
	});

	describe('array element types in projected properties', () => {
		before(async () => {
			await loadGQLSchema(`
				type ArrayHolder @table {
					id: ID! @primaryKey
					tags: [String]
					counts: [Int]
				}
			`);
		});

		it('emits items shape for primitive-array fields, not bare { type: array }', () => {
			const tagsFragment = tables.ArrayHolder.properties.tags;
			assert.strictEqual(tagsFragment.type, 'array');
			assert.ok(tagsFragment.items, 'array properties carry items');
			assert.strictEqual(tagsFragment.items.type, 'string', 'String element maps to JSON Schema "string"');

			const countsFragment = tables.ArrayHolder.properties.counts;
			assert.strictEqual(countsFragment.type, 'array');
			assert.strictEqual(countsFragment.items.type, 'integer', 'Int element maps to JSON Schema "integer"');
		});
	});

	describe('typeDef.properties / typeDef.attributes shape distinction', () => {
		before(async () => {
			await loadGQLSchema(`
				type ShapeCheck @table {
					id: Int! @primaryKey
					title: String!
				}
			`);
		});

		it('Table.attributes is an Array', () => {
			assert.ok(Array.isArray(tables.ShapeCheck.attributes));
		});

		it('Table.properties is a plain object Record (not an Array)', () => {
			assert.ok(!Array.isArray(tables.ShapeCheck.properties));
			assert.strictEqual(typeof tables.ShapeCheck.properties, 'object');
			assert.ok(tables.ShapeCheck.properties.id);
			assert.ok(tables.ShapeCheck.properties.title);
		});
	});

	// #1920: a programmatic Resource may declare `static properties` (the Record form) without an
	// `attributes` Array; `projectPropertiesToAttributes` rebuilds the Array so the schema-derivation
	// paths (MCP, OpenAPI) can consume it. It must be the structural inverse of the forward projection.
	describe('projectPropertiesToAttributes (#1920)', () => {
		const { projectPropertiesToAttributes, projectAttributesToProperties } = require('#src/resources/jsonSchemaTypes');

		it('projects each property into a named attribute carrying type + description + flags', () => {
			const attrs = projectPropertiesToAttributes({
				id: { type: 'string', primaryKey: true },
				label: { type: 'string', description: 'Human-readable label' },
				size: { type: 'integer', description: 'Width in pixels', nullable: true },
			});
			const byName = Object.fromEntries(attrs.map((a) => [a.name, a]));
			assert.strictEqual(byName.id.isPrimaryKey, true);
			assert.strictEqual(byName.label.type, 'string');
			assert.strictEqual(byName.label.description, 'Human-readable label');
			assert.strictEqual(byName.size.type, 'integer');
			assert.strictEqual(byName.size.nullable, true);
		});

		it('preserves explicit non-nullability', () => {
			const [required] = projectPropertiesToAttributes({ required: { type: 'string', nullable: false } });
			assert.strictEqual(required.nullable, false);
		});

		it('rejects an Array-shaped properties declaration and cyclic fragments', () => {
			assert.throws(() => projectPropertiesToAttributes([]), /properties must be an object/);
			assert.throws(() => projectPropertiesToAttributes(null), /properties must be an object/);
			assert.throws(
				() => projectPropertiesToAttributes({ nested: { type: 'object', properties: null } }),
				/nested\.properties.*must be an object/
			);
			const cyclic = { type: 'object', properties: {} };
			cyclic.properties.self = cyclic;
			assert.throws(() => projectPropertiesToAttributes({ cyclic }), /contains a cycle/);
		});

		it('accepts an existing Array-form properties declaration', () => {
			const attributes = [{ name: 'id', type: 'String' }];
			const projected = require('#src/resources/jsonSchemaTypes').resolveAttributes({ properties: attributes });
			assert.notStrictEqual(projected, attributes);
			assert.deepStrictEqual(projected, attributes);
		});

		it('rejects a non-array or non-string nested required declaration', () => {
			assert.throws(
				() =>
					projectPropertiesToAttributes({
						profile: { type: 'object', properties: { name: { type: 'string' } }, required: 'name' },
					}),
				/profile\.required.*array of strings/
			);
			assert.throws(
				() =>
					projectPropertiesToAttributes({
						profile: { type: 'object', properties: { name: { type: 'string' } }, required: ['name', 1] },
					}),
				/profile\.required.*array of strings/
			);
		});

		it('validates enum, required uniqueness, and const intersection at runtime', () => {
			assert.throws(
				() => projectPropertiesToAttributes({ state: { type: 'string', enum: 'open' } }),
				/non-empty array/
			);
			assert.throws(() => projectPropertiesToAttributes({ state: { type: 'string', enum: [] } }), /non-empty array/);
			assert.throws(
				() =>
					projectPropertiesToAttributes({
						profile: { type: 'object', properties: { name: { type: 'string' } }, required: ['name', 'name'] },
					}),
				/unique names/
			);
			assert.throws(
				() => projectPropertiesToAttributes({ state: { type: 'string', enum: ['open'], const: 'closed' } }),
				/must be included/
			);
			assert.throws(() => projectPropertiesToAttributes({ state: { const: 1n } }), /JSON-serializable/);
			assert.throws(() => projectPropertiesToAttributes({ state: { const: Number.NaN } }), /JSON-serializable/);
			assert.deepEqual(projectPropertiesToAttributes({ state: { const: { active: true } } })[0].const, {
				active: true,
			});
			const [state] = projectPropertiesToAttributes({ state: { type: 'string', enum: ['open', 'open'] } });
			assert.deepEqual(state.enum, ['open']);
		});

		it('projects current properties on each call, including replacement', () => {
			const { resolveAttributes } = require('#src/resources/jsonSchemaTypes');
			const properties = { name: { type: 'string' } };
			const source = { properties, required: ['name'] };
			const first = resolveAttributes(source);
			assert.notStrictEqual(resolveAttributes(source), first);
			assert.deepEqual(resolveAttributes(source), first);
			assert.equal(first[0].requiredOnSchema, true);
			source.properties = { count: { type: 'integer' } };
			source.required = [];
			const second = resolveAttributes(source);
			assert.notStrictEqual(second, first);
			assert.equal(second[0].name, 'count');
		});

		it('rejects malformed top-level required declarations', () => {
			const { resolveAttributes } = require('#src/resources/jsonSchemaTypes');
			const properties = { name: { type: 'string' } };
			assert.throws(() => resolveAttributes({ properties, required: ['name', 'name'] }), /unique names/);
			assert.deepEqual(resolveAttributes({ properties, required: ['missing'] }).at(-1), {
				name: 'missing',
				requiredOnSchema: true,
			});
		});

		it('round-trips with projectAttributesToProperties (properties -> attributes -> properties)', () => {
			// The `.properties` projection is front-end-neutral: type, description, primaryKey,
			// nested/array shapes, and nested object-level constraints (required/additionalProperties)
			// survive. enum/format/const deliberately do NOT (they'd break code-first ⇔ GraphQL parity
			// for `types.enum`; the MCP/OpenAPI schema paths surface those instead — see below).
			const properties = {
				sku: { type: 'string', description: 'Stock keeping unit', primaryKey: true },
				tags: { type: 'array', items: { type: 'string' } },
				dims: {
					type: 'object',
					required: ['w'],
					additionalProperties: false,
					properties: { w: { type: 'integer' }, h: { type: 'integer' } },
				},
			};
			const roundTripped = projectAttributesToProperties(projectPropertiesToAttributes(properties));
			assert.deepStrictEqual(JSON.parse(JSON.stringify(roundTripped)), properties);
		});

		it('folds a JSON-Schema union `["T","null"]` into nullable (not truncated to the first member)', () => {
			const [note] = projectPropertiesToAttributes({ note: { type: ['string', 'null'] } });
			assert.strictEqual(note.type, 'string');
			assert.strictEqual(note.nullable, true, 'the null member must become nullable, not be dropped');
		});

		it('preserves a genuine multi-type union instead of keeping only the first member', () => {
			const [mixed] = projectPropertiesToAttributes({ mixed: { type: ['string', 'number'] } });
			assert.deepStrictEqual(mixed.types, ['string', 'number']);
			assert.strictEqual(mixed.type, 'string', 'single-type consumers still see the first member');
		});

		it('round-trips a union back to the declared fragment (properties -> attributes -> properties)', () => {
			const declared = {
				mixed: { type: ['string', 'number'] },
				maybe: { type: ['string', 'null'] },
				tags: { type: ['array', 'null'], items: { type: 'string' } },
			};
			const round = projectAttributesToProperties(projectPropertiesToAttributes(declared));
			assert.deepStrictEqual(round.mixed.type, ['string', 'number']);
			assert.deepStrictEqual(round.maybe.type, ['string', 'null']);
			assert.deepStrictEqual(round.tags, declared.tags);
		});

		it('keeps a `["null"]`-only declaration nullable rather than silently untyped', () => {
			const [nothing] = projectPropertiesToAttributes({ nothing: { type: ['null'] } });
			assert.strictEqual(nothing.nullable, true);
			assert.deepStrictEqual(nothing.types, ['null']);
		});
	});

	describe('@deprecated directive', () => {
		const { projectPropertiesToAttributes, projectAttributesToProperties } = require('#src/resources/jsonSchemaTypes');
		const attribute = (table, name) => tables[table].attributes.find((a) => a.name === name);

		before(async () => {
			await loadGQLSchema(`
				type DeprecatedProduct @table {
					sku: String! @primaryKey
					"""The display name."""
					name: String @deprecated(reason: "renamed to title")
					title: String
					legacyCode: String @deprecated
					oldPrice: Int @deprecated(sunset: "2027-06-01", reason: "use priceCents")
					clearance: Boolean @deprecated(reason: null, sunset: "2027-06-01T12:00:00Z")
					tags: [String] @indexed @deprecated(reason: "use labels")
				}
			`);
		});

		it('keeps the reason on Attribute.deprecated', () => {
			assert.deepStrictEqual(attribute('DeprecatedProduct', 'name').deprecated, { reason: 'renamed to title' });
			assert.strictEqual(attribute('DeprecatedProduct', 'name').description, 'The display name.');
			assert.strictEqual(attribute('DeprecatedProduct', 'title').deprecated, undefined);
		});

		it('keeps a bare @deprecated as an empty declaration', () => {
			assert.deepStrictEqual(attribute('DeprecatedProduct', 'legacyCode').deprecated, {});
		});

		it('keeps the sunset, in a fixed key order whatever the argument order', () => {
			const { deprecated } = attribute('DeprecatedProduct', 'oldPrice');
			assert.deepStrictEqual(deprecated, { reason: 'use priceCents', sunset: '2027-06-01' });
			assert.deepStrictEqual(Object.keys(deprecated), ['reason', 'sunset']);
		});

		it('accepts a null reason and a date-time sunset', () => {
			assert.deepStrictEqual(attribute('DeprecatedProduct', 'clearance').deprecated, {
				sunset: '2027-06-01T12:00:00Z',
			});
		});

		it('combines with other field directives', () => {
			const tags = attribute('DeprecatedProduct', 'tags');
			assert.deepStrictEqual(tags.deprecated, { reason: 'use labels' });
			assert.ok(tags.indexed);
		});

		it('projects the declaration onto Table.properties and back', () => {
			const { properties } = tables.DeprecatedProduct;
			assert.deepStrictEqual(properties.oldPrice, {
				type: 'integer',
				deprecated: true,
				deprecationReason: 'use priceCents',
				sunset: '2027-06-01',
			});
			assert.deepStrictEqual(properties.legacyCode, { type: 'string', deprecated: true });
			assert.strictEqual(properties.title.deprecated, undefined);
			const byName = Object.fromEntries(projectPropertiesToAttributes(properties).map((a) => [a.name, a]));
			for (const name of ['name', 'legacyCode', 'oldPrice', 'clearance', 'tags'])
				assert.deepStrictEqual(byName[name].deprecated, attribute('DeprecatedProduct', name).deprecated, name);
			assert.deepStrictEqual(
				JSON.parse(JSON.stringify(projectAttributesToProperties(Object.values(byName)))),
				JSON.parse(JSON.stringify(properties))
			);
		});

		it('rejects a malformed declaration', async () => {
			const declare = (field) => loadGQLSchema(`type BadDeprecation @table { id: ID @primaryKey ${field} }`);
			for (const [field, message] of [
				['name: String @deprecated(since: "5.4")', /unknown argument "since"/],
				['name: String @deprecated(reason: 5)', /expects a string literal/],
				['name: String @deprecated(reason: "a", reason: "b")', /declares "reason" more than once/],
				['name: String @deprecated @deprecated', /declared more than once on "name"/],
				['name: String @deprecated(sunset: "next year")', /RFC 3339 date/],
				['name: String @deprecated(sunset: "2027-02-30")', /RFC 3339 date/],
				['name: String @deprecated(sunset: "2027/06/01")', /RFC 3339 date/],
				['name: String @deprecated(sunset: "2027-06-01T12:00")', /RFC 3339 date/],
				['name: String @deprecated(sunset: "2027-06-01T24:00:00Z")', /RFC 3339 date/],
				['name: String @deprecated(sunset: "2027-06-01T12:00:00+24:00")', /RFC 3339 date/],
				['name: String @deprecated(sunset: "2027-13-01")', /RFC 3339 date/],
			])
				await assert.rejects(declare(field), (error) => error.statusCode === 400 && message.test(error.message), field);
		});

		it('accepts every RFC 3339 form of a sunset', () => {
			const { isSunsetDate } = require('#src/resources/jsonSchemaTypes');
			for (const sunset of [
				'2028-02-29',
				'2027-06-01T12:00:00Z',
				'2027-06-01t12:00:00z',
				'2027-06-01T12:00:00.25-05:30',
				'2016-12-31T23:59:60Z',
				'2017-01-01T05:29:60+05:30',
			])
				assert.strictEqual(isSunsetDate(sunset), true, sunset);
			for (const sunset of [
				'2027-02-29',
				'2027-04-31',
				'2027-06-01T12:60:00Z',
				'2027-06-01T12:00:00',
				'2016-12-31T12:34:60Z',
				'2016-12-31T23:59:60+01:00',
				'2027-06-01 12:00:00Z',
				20270601,
			])
				assert.strictEqual(isSunsetDate(sunset), false, String(sunset));
		});

		it('reads a deprecation from a static properties declaration', () => {
			const [plain, detailed] = projectPropertiesToAttributes({
				plain: { type: 'string', deprecated: true },
				detailed: { type: 'string', deprecated: true, deprecationReason: 'gone', sunset: '2027-06-01' },
			});
			assert.deepStrictEqual(plain.deprecated, {});
			assert.deepStrictEqual(detailed.deprecated, { reason: 'gone', sunset: '2027-06-01' });
			assert.strictEqual(projectPropertiesToAttributes({ live: { deprecated: false } })[0].deprecated, undefined);
			const { attributeToSchema } = require('#src/resources/jsonSchemaTypes');
			const emit = (attribute) =>
				attributeToSchema(attribute, { dialect: 'json-schema', mapPrimitive: () => ({ type: 'string' }) });
			const [key] = projectPropertiesToAttributes({ id: { type: 'string', primaryKey: true, deprecated: true } });
			assert.strictEqual(key.deprecated, undefined, 'a primary key is never marked deprecated');
			assert.deepStrictEqual(
				emit({ name: 'id', type: 'String', isPrimaryKey: true, deprecated: { reason: 'x' } }),
				{ type: 'string' },
				'nor when it arrives as an attribute'
			);
			for (const [fragment, message] of [
				[{ deprecated: 'yes' }, /"bad\.deprecated" must be a boolean/],
				[{ deprecated: true, deprecationReason: 5 }, /"bad\.deprecationReason" must be a string/],
				[{ deprecated: true, sunset: 'soon' }, /"bad\.sunset" must be an RFC 3339 date/],
				[{ sunset: '2027-06-01' }, /without deprecated: true/],
			])
				assert.throws(() => projectPropertiesToAttributes({ bad: fragment }), message);
		});
	});
});
