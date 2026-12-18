const assert = require('node:assert');
const {
	deriveGetSchema,
	deriveSearchSchema,
	deriveCreateSchema,
	deriveUpdateSchema,
	deriveDeleteSchema,
	deriveGetOutputSchema,
	deriveCreateOutputSchema,
	deriveUpdateOutputSchema,
	derivePatchOutputSchema,
	deriveDeleteOutputSchema,
} = require('#src/components/mcp/tools/schemas/derive');

const PRODUCT_ATTRS = [
	{ name: 'id', type: 'ID', isPrimaryKey: true },
	{ name: 'name', type: 'String', nullable: false },
	{ name: 'price', type: 'Float', nullable: true },
	{ name: 'count', type: 'Int', nullable: false },
	{ name: 'created', type: 'Date', assignCreatedTime: true },
	{ name: 'updated', type: 'Date', assignUpdatedTime: true },
];

describe('mcp/tools/schemas/derive', () => {
	describe('deriveGetSchema', () => {
		it('requires id and exposes get_attributes', () => {
			const schema = deriveGetSchema(PRODUCT_ATTRS);
			assert.equal(schema.type, 'object');
			assert.deepEqual(schema.required, ['id']);
			assert.equal(schema.properties.id.type, 'string');
			assert.ok(schema.properties.get_attributes);
		});

		it('falls back to a generic string PK if no primary key is declared', () => {
			const schema = deriveGetSchema([{ name: 'name', type: 'String' }]);
			assert.equal(schema.properties.id.type, 'string');
		});
	});

	describe('deriveSearchSchema', () => {
		it('exposes conditions, operator, get_attributes, limit, cursor', () => {
			const schema = deriveSearchSchema(PRODUCT_ATTRS);
			assert.equal(schema.type, 'object');
			assert.ok(schema.properties.conditions);
			assert.ok(schema.properties.operator);
			assert.ok(schema.properties.limit);
			assert.ok(schema.properties.cursor);
		});

		it('enumerates readable attribute names in conditions.attribute', () => {
			const schema = deriveSearchSchema(PRODUCT_ATTRS);
			const attrEnum = schema.properties.conditions.items.properties.attribute.enum;
			assert.ok(attrEnum.includes('name'));
			assert.ok(attrEnum.includes('price'));
		});

		it('hides attributes the user cannot read', () => {
			const perms = [
				{ attribute_name: 'id', read: true },
				{ attribute_name: 'name', read: true },
				{ attribute_name: 'price', read: false },
				{ attribute_name: 'count', read: true },
				{ attribute_name: 'created', read: true },
				{ attribute_name: 'updated', read: true },
			];
			const schema = deriveSearchSchema(PRODUCT_ATTRS, perms);
			const attrEnum = schema.properties.conditions.items.properties.attribute.enum;
			assert.ok(!attrEnum.includes('price'));
			assert.ok(attrEnum.includes('name'));
		});
	});

	describe('deriveCreateSchema', () => {
		it('requires non-nullable non-PK columns and omits auto-managed columns', () => {
			const schema = deriveCreateSchema(PRODUCT_ATTRS);
			// PK is optional in create input — Harper auto-generates when omitted.
			assert.ok('id' in schema.properties, 'PK present in create input');
			assert.ok(!schema.required.includes('id'), 'PK is not required (auto-generated when omitted)');
			assert.equal(schema.properties.created, undefined, 'assignCreatedTime field omitted');
			assert.equal(schema.properties.updated, undefined, 'assignUpdatedTime field omitted');
			assert.ok(schema.required.includes('name'));
			assert.ok(schema.required.includes('count'));
			assert.ok(!schema.required.includes('price'), 'nullable field is optional');
		});

		it('filters out attributes the user cannot insert', () => {
			const perms = [
				{ attribute_name: 'name', insert: true },
				{ attribute_name: 'count', insert: false },
				{ attribute_name: 'price', insert: true },
			];
			const schema = deriveCreateSchema(PRODUCT_ATTRS, perms);
			assert.ok('name' in schema.properties);
			assert.equal(schema.properties.count, undefined);
		});

		it('requires only fields explicitly declared non-nullable', () => {
			const schema = deriveCreateSchema([
				{ name: 'required', type: 'String', nullable: false },
				{ name: 'unspecified', type: 'String' },
				{ name: 'nullable', type: 'String', nullable: true },
			]);
			assert.deepEqual(schema.required, ['required']);
		});

		it('keeps embedded definitions writable while omitting relationships', () => {
			const profile = { name: 'profile', type: 'Profile', definition: { type: 'Profile' } };
			Object.defineProperty(profile, 'properties', { value: [{ name: 'name', type: 'String' }] });
			const schema = deriveCreateSchema([profile, { name: 'owner', type: 'Owner', relationship: { from: 'ownerId' } }]);
			assert.equal(schema.properties.profile.type, 'object');
			assert.equal(schema.properties.profile.properties.name.type, 'string');
			assert.equal(schema.properties.owner, undefined);
		});
	});

	describe('deriveUpdateSchema', () => {
		it('requires only id; other writable fields are optional', () => {
			const schema = deriveUpdateSchema(PRODUCT_ATTRS);
			assert.deepEqual(schema.required, ['id']);
			assert.ok('name' in schema.properties);
			assert.ok('price' in schema.properties);
			assert.equal(schema.properties.created, undefined, 'auto-managed field omitted');
		});
	});

	describe('deriveDeleteSchema', () => {
		it('requires only id', () => {
			const schema = deriveDeleteSchema(PRODUCT_ATTRS);
			assert.deepEqual(schema.required, ['id']);
			assert.equal(Object.keys(schema.properties).length, 1);
		});
	});

	// Output schemas (#1324): create/update/patch/delete advertise the result
	// envelope their handlers actually return — an object (MCP requires
	// structuredContent/outputSchema to be object-shaped), not the full record.
	describe('output schemas', () => {
		it('deriveGetOutputSchema returns the full record shape', () => {
			const schema = deriveGetOutputSchema(PRODUCT_ATTRS);
			assert.equal(schema.type, 'object');
			assert.ok('name' in schema.properties, 'record fields present');
			assert.ok('updated' in schema.properties, 'server-assigned fields present on read');
		});

		it('deriveCreateOutputSchema is { id } typed by the primary key', () => {
			const schema = deriveCreateOutputSchema(PRODUCT_ATTRS);
			assert.equal(schema.type, 'object');
			assert.deepEqual(Object.keys(schema.properties), ['id']);
			assert.deepEqual(schema.required, ['id']);
			assert.equal(schema.additionalProperties, false);
			// PK is type ID -> string.
			assert.equal(schema.properties.id.type, 'string');
			// Does not require server-assigned fields a fresh record may lack (#1324).
			assert.ok(!('updated' in schema.properties), 'no @updatedTime in create output');
		});

		it('deriveCreateOutputSchema falls back to a string id when no PK is declared', () => {
			const schema = deriveCreateOutputSchema([{ name: 'name', type: 'String' }]);
			assert.equal(schema.properties.id.type, 'string');
		});

		it('deriveCreateOutputSchema types a numeric primary key as integer', () => {
			const schema = deriveCreateOutputSchema([{ name: 'pk', type: 'Long', isPrimaryKey: true }]);
			assert.equal(schema.properties.id.type, 'integer');
		});

		for (const [label, fn] of [
			['deriveUpdateOutputSchema', deriveUpdateOutputSchema],
			['derivePatchOutputSchema', derivePatchOutputSchema],
		]) {
			it(`${label} is a { ok: boolean } acknowledgement`, () => {
				const schema = fn(PRODUCT_ATTRS);
				assert.equal(schema.type, 'object');
				assert.deepEqual(schema.required, ['ok']);
				assert.equal(schema.properties.ok.type, 'boolean');
				assert.equal(schema.additionalProperties, false);
			});
		}

		it('deriveDeleteOutputSchema is a { deleted: boolean } object', () => {
			const schema = deriveDeleteOutputSchema(PRODUCT_ATTRS);
			assert.equal(schema.type, 'object');
			assert.deepEqual(schema.required, ['deleted']);
			assert.equal(schema.properties.deleted.type, 'boolean');
			assert.equal(schema.additionalProperties, false);
		});
	});

	describe('type mapping', () => {
		const TYPES = [
			{ name: 'i', type: 'Int' },
			{ name: 'f', type: 'Float' },
			{ name: 'b', type: 'Boolean' },
			{ name: 's', type: 'String' },
			{ name: 'd', type: 'Date' },
			{ name: 'big', type: 'BigInt' },
			{ name: 'blob', type: 'Blob' },
			{ name: 'any', type: 'Any' },
			{ name: 'nul', type: 'String', nullable: true },
		];

		it('maps Harper types to the right JSON Schema types', () => {
			const schema = deriveUpdateSchema([{ name: 'id', type: 'ID', isPrimaryKey: true }, ...TYPES]);
			assert.equal(schema.properties.i.type, 'integer');
			assert.equal(schema.properties.f.type, 'number');
			assert.equal(schema.properties.b.type, 'boolean');
			assert.equal(schema.properties.s.type, 'string');
			// Date is union-typed for LLM flexibility (ISO string or epoch ms).
			assert.deepEqual(schema.properties.d.type, ['string', 'number']);
			assert.equal(schema.properties.big.type, 'integer');
			assert.equal(schema.properties.blob.type, 'string');
			assert.equal(schema.properties.blob.contentEncoding, 'base64');
			// `Any` becomes a schema without a `type` field (any JSON value).
			assert.equal(schema.properties.any.type, undefined);
			// Nullable adds 'null' to the type list.
			assert.deepEqual(schema.properties.nul.type, ['string', 'null']);
		});

		it('advertises a Bytes primary key as the plain string Table addresses it by', () => {
			const attributes = [
				{ name: 'id', type: 'Bytes', isPrimaryKey: true },
				{ name: 'data', type: 'Bytes' },
				{ name: 'meta', properties: [{ name: 'thumb', type: 'Bytes' }] },
			];
			const keySchemas = [
				deriveGetSchema(attributes).properties.id,
				deriveDeleteSchema(attributes).properties.id,
				deriveUpdateSchema(attributes).properties.id,
				deriveCreateSchema(attributes).properties.id,
				deriveCreateOutputSchema(attributes).properties.id,
				deriveGetOutputSchema(attributes).properties.id,
			];
			for (const schema of keySchemas) {
				assert.equal(schema.type, 'string');
				assert.equal(schema.contentEncoding, undefined, JSON.stringify(schema));
			}
			const compound = [
				{ name: 'id', type: 'array', isPrimaryKey: true, elements: { type: 'Bytes' } },
				{ name: 'data', type: 'Bytes' },
			];
			for (const schema of [
				deriveUpdateSchema(compound).properties.id,
				deriveGetSchema(compound).properties.id,
				deriveCreateSchema(compound).properties.id,
				deriveGetOutputSchema(compound).properties.id,
			]) {
				assert.deepEqual(schema.items, { type: 'string' }, JSON.stringify(schema));
			}
			const record = deriveGetOutputSchema(attributes);
			assert.equal(record.properties.data.contentEncoding, 'base64');
			const renamed = [
				{ name: 'key', type: 'ID', isPrimaryKey: true },
				{ name: 'id', type: 'Bytes' },
			];
			assert.deepEqual(deriveUpdateSchema(renamed).properties.id, {
				type: 'string',
				description: 'Primary key (key). Required.',
			});
			assert.equal(record.properties.meta.properties.thumb.contentEncoding, 'base64');
		});
	});
});

describe('mcp/derive — hidden attributes and unrecognized types', () => {
	const hiddenPk = [{ name: 'id', type: 'Int', isPrimaryKey: true, hidden: true }];

	it('keeps the primary key typed on every verb even when it is @hidden', () => {
		// The id argument addresses the record, so hiding record fields must not strip its type.
		const get = deriveGetSchema(hiddenPk, undefined).properties.id;
		const update = deriveUpdateSchema(hiddenPk, undefined).properties.id;
		const del = deriveDeleteSchema(hiddenPk, undefined).properties.id;
		for (const [verb, schema] of [
			['get', get],
			['update', update],
			['delete', del],
		]) {
			assert.equal(schema.type, 'integer', `${verb} keeps the declared PK type`);
		}
		assert.equal(get.type, update.type, 'all verbs agree on the id type');
		assert.equal(get.type, del.type);
	});

	it('still suppresses a hidden non-key attribute from the same schemas', () => {
		const attrs = [
			{ name: 'id', type: 'String', isPrimaryKey: true },
			{ name: 'secret', type: 'String', hidden: true },
		];
		assert.equal(deriveCreateSchema(attrs, undefined).properties.secret, undefined);
		assert.equal(deriveGetOutputSchema(attrs, undefined).properties.secret, undefined);
	});

	it('does not warn for Harper primitives that carry no DATA_TYPES entry (Blob, Any)', () => {
		// Blob and Any are GraphQL primitives without DATA_TYPES entries.
		const loggerModule = require('#src/utility/logging/harper_logger');
		const logger = loggerModule.default || loggerModule;
		const warnings = [];
		const original = logger.warn;
		logger.warn = (m) => warnings.push(String(m));
		try {
			deriveGetOutputSchema(
				[
					{ name: 'id', type: 'String', isPrimaryKey: true },
					{ name: 'payload', type: 'Blob' },
					{ name: 'anything', type: 'Any' },
				],
				undefined
			);
		} finally {
			logger.warn = original;
		}
		assert.deepEqual(warnings, [], `Blob/Any must not warn: ${JSON.stringify(warnings)}`);
	});

	it('does not warn for a declared relationship target type', () => {
		const loggerModule = require('#src/utility/logging/harper_logger');
		const logger = loggerModule.default || loggerModule;
		const warnings = [];
		const original = logger.warn;
		logger.warn = (message) => warnings.push(String(message));
		try {
			const schema = deriveGetOutputSchema(
				[
					{ name: 'id', type: 'String', isPrimaryKey: true },
					{ name: 'author', type: 'Author', relationship: { from: 'authorId' } },
				],
				undefined
			);
			assert.equal(schema.properties.author.type, undefined);
		} finally {
			logger.warn = original;
		}
		assert.deepEqual(warnings, []);
	});
});

describe('mcp/derive — deprecated attributes', () => {
	const attributes = [
		{ name: 'id', type: 'ID', isPrimaryKey: true },
		{ name: 'name', type: 'String' },
		{
			name: 'nick',
			type: 'String',
			description: 'Old name.',
			deprecated: { reason: 'use name', sunset: '2027-06-01' },
		},
		{ name: 'legacyCode', type: 'Int', deprecated: {} },
		{ name: 'owner', type: 'Owner', relationship: { from: 'ownerId' }, deprecated: { reason: 'use owners' } },
	];

	it('marks a deprecated field on the write and read schemas, with the reason in its description', () => {
		for (const schema of [deriveUpdateSchema(attributes), deriveGetOutputSchema(attributes)]) {
			assert.deepStrictEqual(schema.properties.nick, {
				type: 'string',
				description: 'Old name.\n\nDeprecated (sunset 2027-06-01): use name',
				deprecated: true,
			});
			assert.deepStrictEqual(schema.properties.legacyCode, { type: 'integer', deprecated: true });
			assert.strictEqual(schema.properties.name.deprecated, undefined);
		}
	});

	it('marks a deprecated relationship on the read schema', () => {
		const { owner } = deriveGetOutputSchema(attributes).properties;
		assert.strictEqual(owner.deprecated, true);
		assert.match(owner.description, /Deprecated: use owners$/);
	});
});
