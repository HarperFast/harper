const assert = require('node:assert');
const { expect } = require('chai');
const { generateJsonApi } = require('#src/resources/openApi');
const { Resources } = require('#src/resources/Resources');
const { defineResource, schemaOf } = require('#src/resources/defineResource');

describe('test openApi module', () => {
	let resources;
	let allTypes;
	const serverURL = 'https://harper.fast';

	beforeEach(() => {
		resources = new Map();

		resources.set('Dog', {
			path: 'Dog',
			Resource: {
				prototype: {
					put: () => [],
					get: () => [],
					delete: () => [],
					patch: () => [],
					post: () => [],
					update: () => [],
				},
				attributes: [
					{
						type: 'String',
						name: 'name',
						nullable: false,
					},
				],
			},
		});

		allTypes = new Map();
		allTypes.set('Dog', {
			type: 'Dog',
			properties: [
				{
					type: 'String',
					name: 'name',
					nullable: false,
				},
			],
		});
		resources.allTypes = allTypes;
	});

	it('Includes basic information', function () {
		const api = generateJsonApi(resources, serverURL);
		expect(api).to.have.property('openapi');
		expect(api).to.have.property('info');
		expect(api).to.have.property('servers');
		expect(api).to.have.property('paths');
		expect(api).to.have.property('components');
		expect(api.servers).to.have.length(1);
		expect(api.servers[0]).to.have.property('url', serverURL);
	});

	it('Skips resources without a path', function () {
		resources.get('Dog').path = null;
		const api = generateJsonApi(resources, serverURL);
		expect(api).to.have.property('paths');
		expect(api.paths).not.to.have.property('/Dog/');
	});

	it('Skips resources in error', function () {
		resources.get('Dog').Resource.isError = true;
		const api = generateJsonApi(resources, serverURL);
		expect(api).to.have.property('paths');
		expect(api.paths).not.to.have.property('/Dog/');
	});

	it('Builds basic route', function () {
		const api = generateJsonApi(resources, serverURL);
		expect(api).to.have.property('paths');
		expect(api.paths).to.have.property('/Dog/');
		expect(api.paths['/Dog/']).to.have.property('get');
		expect(api.paths['/Dog/']).to.have.property('delete');
		expect(api.paths['/Dog/']).to.have.property('options');

		expect(api.paths).to.have.property('/Dog/{id}');
		expect(api.paths['/Dog/{id}']).to.have.property('get');
		expect(api.paths['/Dog/{id}']).to.have.property('options');
		expect(api.paths['/Dog/{id}']).to.have.property('put');
		expect(api.paths['/Dog/{id}']).to.have.property('patch');
		expect(api.paths['/Dog/{id}']).to.have.property('delete');
	});

	it('Ignores routes without an implementation in the resource', function () {
		resources.get('Dog').Resource.prototype.delete = null;
		const api = generateJsonApi(resources, serverURL);
		expect(api).to.have.property('paths');
		expect(api.paths).to.have.property('/Dog/');
		expect(api.paths['/Dog/']).to.have.property('get');
		expect(api.paths['/Dog/']).not.to.have.property('delete');

		expect(api.paths).to.have.property('/Dog/{id}');
		expect(api.paths['/Dog/{id}']).to.have.property('get');
		expect(api.paths['/Dog/{id}']).not.to.have.property('delete');
	});

	it('Describes components', function () {
		const api = generateJsonApi(resources, serverURL);
		expect(api).to.have.property('components');
		expect(api.components).to.have.property('schemas');
		expect(api.components.schemas).to.have.property('Dog');
		expect(api.components.schemas.Dog).to.have.property('type', 'object');
		expect(api.components.schemas.Dog).to.have.property('properties');
		expect(api.components.schemas.Dog.properties).to.have.property('name');
		expect(api.components.schemas.Dog.properties.name).to.have.property('type', 'string');
	});

	it('Can seal components', function () {
		resources.allTypes.get('Dog').sealed = true;
		const api = generateJsonApi(resources, serverURL);
		expect(api).to.have.property('components');
		expect(api.components).to.have.property('schemas');
		expect(api.components.schemas).to.have.property('Dog');
		expect(api.components.schemas.Dog).to.have.property('additionalProperties', false);
	});

	describe('metadata flow-through (#1095)', () => {
		it('exposes per-attribute description on components.schemas.X.properties.Y', () => {
			resources.get('Dog').Resource.attributes[0].description = "The dog's display name.";
			const api = generateJsonApi(resources, serverURL);
			expect(api.components.schemas.Dog.properties.name).to.have.property('description', "The dog's display name.");
		});

		it('preserves a description on an array relationship property', () => {
			const ownerType = {
				type: 'Owner',
				attributes: [{ type: 'String', name: 'id', nullable: false }],
			};
			resources.allTypes.set('Owner', ownerType);
			resources.get('Dog').Resource.attributes.push({
				type: 'array',
				name: 'owners',
				elements: { type: 'Owner', definition: ownerType },
				relationship: true,
				description: 'People responsible for this dog.',
			});

			const api = generateJsonApi(resources, serverURL);
			assert.deepStrictEqual(api.components.schemas.Dog.properties.owners, {
				type: 'array',
				items: { $ref: '#/components/schemas/Owner' },
				description: 'People responsible for this dog.',
			});
		});

		it('exposes Resource.description as components.schemas.X.description', () => {
			resources.get('Dog').Resource.description = 'A canine entry in the catalog.';
			const api = generateJsonApi(resources, serverURL);
			expect(api.components.schemas.Dog).to.have.property('description', 'A canine entry in the catalog.');
		});

		it('prepends Resource.description to each path-level operation description', () => {
			resources.get('Dog').Resource.description = 'A canine entry in the catalog.';
			const api = generateJsonApi(resources, serverURL);
			expect(api.paths['/Dog/'].post.description).to.contain('A canine entry in the catalog.');
			expect(api.paths['/Dog/'].post.description).to.contain('create a new record');
			expect(api.paths['/Dog/{id}'].get.description).to.contain('A canine entry in the catalog.');
			expect(api.paths['/Dog/{id}'].get.description).to.contain('retrieve a record by its primary key');
		});

		it('falls back to default path descriptions when Resource.description is absent', () => {
			const api = generateJsonApi(resources, serverURL);
			expect(api.paths['/Dog/'].post.description).to.equal('create a new record auto-assigning a primary key');
		});

		it('skips a Resource entirely when static hidden === true', () => {
			resources.get('Dog').Resource.hidden = true;
			const api = generateJsonApi(resources, serverURL);
			expect(api.paths).not.to.have.property('/Dog/');
			expect(api.paths).not.to.have.property('/Dog/{id}');
		});

		it('skips an individual attribute when hidden === true (no property, no query param)', () => {
			resources.get('Dog').Resource.attributes.push({
				type: 'String',
				name: 'internalNote',
				hidden: true,
			});
			const api = generateJsonApi(resources, serverURL);
			expect(api.components.schemas.Dog.properties).to.have.property('name');
			expect(api.components.schemas.Dog.properties).not.to.have.property('internalNote');
		});

		it('iterates nested type definitions via .attributes (the Array form), not .properties (the Record)', () => {
			// Regression: post-Phase-2 alignment, top-level typeDefs in allTypes have
			// .properties as a Record<string, JsonSchemaFragment>. The OpenAPI definition
			// walker must iterate the Array form to avoid throwing "not iterable" on
			// schemas with relationships / nested type definitions.
			const ownerType = {
				type: 'Owner',
				attributes: [
					{ type: 'String', name: 'firstName', nullable: false },
					{ type: 'String', name: 'lastName' },
				],
				properties: {
					firstName: { type: 'string' },
					lastName: { type: 'string' },
				},
			};
			resources.allTypes.set('Owner', ownerType);
			// Wire Dog → Owner via a relationship-like definition so the walker reaches Owner.
			resources.get('Dog').Resource.attributes.push({
				type: 'Owner',
				name: 'owner',
				definition: ownerType,
			});
			const api = generateJsonApi(resources, serverURL);
			expect(api.components.schemas).to.have.property('Owner');
			expect(api.components.schemas.Owner).to.have.property('properties');
			expect(api.components.schemas.Owner.properties).to.have.property('firstName');
			expect(api.components.schemas.Owner.properties).to.have.property('lastName');
		});
	});

	describe('deprecated attributes', () => {
		const ownerType = {
			type: 'Owner',
			attributes: [
				{ type: 'String', name: 'id', nullable: false, isPrimaryKey: true, deprecated: { reason: 'never marked' } },
				{ type: 'String', name: 'nickname', deprecated: { reason: 'use displayName' } },
				{ type: 'Address', name: 'address', properties: [], deprecated: {} },
			],
		};
		const addressType = { type: 'Address', attributes: [{ type: 'String', name: 'street' }] };
		ownerType.attributes[2].definition = addressType;

		function build(attributes) {
			resources.allTypes.set('Owner', ownerType);
			resources.allTypes.set('Address', addressType);
			resources.get('Dog').Resource.attributes.push(...attributes);
			return JSON.parse(JSON.stringify(generateJsonApi(resources, serverURL)));
		}

		it('marks the property deprecated and appends the reason and sunset to its description', () => {
			const api = build([
				{
					type: 'String',
					name: 'nick',
					description: "The dog's old name.",
					deprecated: { reason: 'renamed to name', sunset: '2027-06-01' },
				},
				{ type: 'Int', name: 'legacyCode', deprecated: {} },
				{ type: 'String', name: 'note', deprecated: { reason: 'unused' } },
				{ type: 'String', name: 'stale', deprecated: { reason: 'gone', sunset: 'soon' } },
			]);
			const { properties } = api.components.schemas.Dog;
			assert.deepStrictEqual(properties.nick, {
				type: 'string',
				description: "The dog's old name.\n\nDeprecated (sunset 2027-06-01): renamed to name",
				deprecated: true,
			});
			assert.deepStrictEqual(properties.legacyCode, { type: 'integer', format: 'Int', deprecated: true });
			assert.deepStrictEqual(properties.note, { type: 'string', description: 'Deprecated: unused', deprecated: true });
			assert.deepStrictEqual(
				properties.stale,
				{ type: 'string', description: 'Deprecated: gone', deprecated: true },
				'a sunset that is not a date is left out'
			);
			assert.strictEqual(properties.name.deprecated, undefined);
		});

		it('marks the query parameter for a deprecated property deprecated', () => {
			const api = build([{ type: 'String', name: 'nick', deprecated: { reason: 'renamed to name' } }]);
			const parameters = api.paths['/Dog/'].get.parameters;
			assert.strictEqual(parameters.find((parameter) => parameter.name === 'nick').deprecated, true);
			assert.strictEqual(parameters.find((parameter) => parameter.name === 'name').deprecated, undefined);
		});

		it('wraps a deprecated reference in allOf, since OpenAPI 3.0 ignores the siblings of a $ref', () => {
			const api = build([
				{
					type: 'Owner',
					name: 'owner',
					definition: ownerType,
					relationship: { from: 'ownerId' },
					description: 'Who owns the dog.',
					deprecated: { reason: 'use owners' },
				},
				{
					type: 'array',
					name: 'formerOwners',
					elements: { type: 'Owner', definition: ownerType },
					relationship: { to: 'dogId' },
					deprecated: { sunset: '2027-06-01' },
				},
			]);
			const { properties } = api.components.schemas.Dog;
			assert.deepStrictEqual(properties.owner, {
				allOf: [{ $ref: '#/components/schemas/Owner' }],
				description: 'Who owns the dog.\n\nDeprecated: use owners',
				deprecated: true,
			});
			assert.deepStrictEqual(properties.formerOwners, {
				type: 'array',
				items: { $ref: '#/components/schemas/Owner' },
				description: 'Deprecated (sunset 2027-06-01)',
				deprecated: true,
			});
		});

		it('marks deprecated properties of a nested type', () => {
			const api = build([{ type: 'Owner', name: 'owner', definition: ownerType, relationship: { from: 'ownerId' } }]);
			const { properties } = api.components.schemas.Owner;
			assert.deepStrictEqual(properties.nickname, {
				type: 'string',
				description: 'Deprecated: use displayName',
				deprecated: true,
			});
			assert.deepStrictEqual(properties.address, {
				allOf: [{ $ref: '#/components/schemas/Address' }],
				deprecated: true,
			});
			assert.strictEqual(properties.id.deprecated, undefined);
		});
	});

	describe('parameterised routes', () => {
		it('emits a parameterised route as a templated path with path parameters', () => {
			const paramResources = new Resources();
			paramResources.set('widget/:id/action/:action', { prototype: { get: () => [] } });

			const api = generateJsonApi(paramResources, serverURL);
			expect(api.paths).to.have.property('/widget/{id}/action/{action}');
			const path = api.paths['/widget/{id}/action/{action}'];
			expect(path).to.have.property('get');

			const params = path.get.parameters;
			const names = params.map((p) => p.name);
			expect(names).to.include('id');
			expect(names).to.include('action');
			params.forEach((p) => {
				expect(p.in).to.equal('path');
				expect(p.required).to.equal(true);
			});
		});

		it('emits a wildcard route with a single catch-all path parameter', () => {
			const paramResources = new Resources();
			paramResources.set('files/*rest', { prototype: { get: () => [] } });

			const api = generateJsonApi(paramResources, serverURL);
			expect(api.paths).to.have.property('/files/{rest}');
			const params = api.paths['/files/{rest}'].get.parameters;
			expect(params.map((p) => p.name)).to.deep.equal(['rest']);
			expect(params[0].description).to.match(/remaining path/);
		});

		it('names a bare wildcard {wildcard} so the path template is a valid OpenAPI variable', () => {
			const paramResources = new Resources();
			paramResources.set('proxy/*', { prototype: { get: () => [] } });

			const api = generateJsonApi(paramResources, serverURL);
			expect(api.paths).to.have.property('/proxy/{wildcard}');
			expect(api.paths['/proxy/{wildcard}'].get.parameters.map((p) => p.name)).to.deep.equal(['wildcard']);
		});

		it('only emits the verbs the resource implements', () => {
			const paramResources = new Resources();
			paramResources.set('widget/:id', { prototype: { get: () => [], put: () => [] } });

			const path = generateJsonApi(paramResources, serverURL).paths['/widget/{id}'];
			expect(path).to.have.property('get');
			expect(path).to.have.property('put');
			expect(path).not.to.have.property('delete');
			expect(path).not.to.have.property('patch');
		});

		it('omits @hidden parameterised resources', () => {
			const paramResources = new Resources();
			paramResources.set('secret/:id', { hidden: true, prototype: { get: () => [] } });

			const api = generateJsonApi(paramResources, serverURL);
			expect(api.paths).not.to.have.property('/secret/{id}');
		});
	});

	describe('#1920 programmatic `static properties`', () => {
		function programmaticResources() {
			const r = new Map();
			r.set('Widget', {
				path: 'Widget',
				Resource: {
					prototype: { get: () => [], put: () => [], patch: () => [], delete: () => [], post: () => [] },
					description: 'A widget in the catalog.',
					// Record form only — no `attributes` Array.
					properties: {
						id: { type: 'string', primaryKey: true },
						label: { type: 'string', description: 'Human-readable label' },
						size: { type: 'integer', description: 'Width in pixels' },
					},
				},
			});
			r.allTypes = new Map();
			return r;
		}

		it('emits per-property schemas (type + description) from a bare static-properties declaration', () => {
			const api = generateJsonApi(programmaticResources(), serverURL);
			const schema = api.components.schemas.Widget;
			expect(schema).to.have.property('description', 'A widget in the catalog.');
			expect(schema.properties.label).to.include({ type: 'string', description: 'Human-readable label' });
			expect(schema.properties.size).to.include({ type: 'integer', description: 'Width in pixels' });
		});

		it('emits top-level required independently of nullable', () => {
			const r = programmaticResources();
			const resource = r.get('Widget').Resource;
			resource.required = ['label'];
			resource.properties.label = { type: ['string', 'null'] };
			const schema = generateJsonApi(r, serverURL).components.schemas.Widget;
			expect(schema.required).to.deep.equal(['label']);
			expect(schema.properties.label.nullable).to.equal(true);
		});

		it('emits array items, enum, and nested-object shapes (not undefined/skeletal)', () => {
			const r = new Map();
			r.set('Gadget', {
				path: 'Gadget',
				Resource: {
					prototype: { get: () => [], put: () => [] },
					properties: {
						id: { type: 'string', primaryKey: true },
						tags: { type: 'array', items: { type: 'string' } },
						status: { type: 'string', enum: ['active', 'archived'] },
						dims: {
							type: 'object',
							required: ['w'],
							properties: { w: { type: 'integer' }, h: { type: 'integer' } },
						},
						rows: { type: 'array', items: { type: 'object', properties: { x: { type: 'integer' } } } },
						anything: { type: 'array' },
					},
				},
			});
			r.allTypes = new Map();
			const schema = generateJsonApi(r, serverURL).components.schemas.Gadget;
			// array-of-scalar: items carry the JSON type, not `undefined`
			expect(schema.properties.tags).to.deep.include({ type: 'array', items: { type: 'string' } });
			// enum surfaces the allowed values
			expect(schema.properties.status.enum).to.deep.equal(['active', 'archived']);
			// nested object is recursed, with its object-level constraints preserved
			expect(schema.properties.dims.type).to.equal('object');
			expect(schema.properties.dims.properties.w).to.include({ type: 'integer' });
			expect(schema.properties.dims.required).to.deep.equal(['w']);
			// array-of-object: items are the recursed object shape, not an undefined-typed blob
			expect(schema.properties.rows.type).to.equal('array');
			expect(schema.properties.rows.items.type).to.equal('object');
			expect(schema.properties.rows.items.properties.x).to.include({ type: 'integer' });
			// OpenAPI 3.0.3 requires `items` on every array schema, even when unconstrained.
			expect(schema.properties.anything).to.deep.equal({ type: 'array', items: {} });
		});

		it('omits a malformed resource without suppressing valid siblings', () => {
			const r = programmaticResources();
			const cyclic = { type: 'object', properties: {} };
			cyclic.properties.self = cyclic;
			r.set('Bad', {
				path: 'Bad',
				Resource: { prototype: { get: () => [] }, properties: { cyclic } },
			});
			const api = generateJsonApi(r, serverURL);
			expect(api.components.schemas).to.have.property('Widget');
			expect(api.components.schemas).not.to.have.property('Bad');
			expect(api.paths).not.to.have.property('/Bad/');
		});

		it('contains null and unprintable metadata getter failures', () => {
			for (const error of [
				null,
				{
					toString() {
						throw null;
					},
				},
			]) {
				const r = programmaticResources();
				r.set('Bad', {
					path: 'Bad',
					Resource: {
						prototype: {},
						get properties() {
							throw error;
						},
					},
				});
				const api = generateJsonApi(r, serverURL);
				assert.ok(Object.hasOwn(api.components.schemas, 'Widget'));
				assert.equal(Object.hasOwn(api.components.schemas, 'Bad'), false);
			}
		});

		it('contains a cyclic Array-form attribute graph to its Resource', () => {
			const r = programmaticResources();
			const cyclic = { name: 'loop', type: 'object', properties: [] };
			cyclic.properties.push(cyclic);
			r.set('Bad', {
				path: 'Bad',
				Resource: {
					prototype: { get: () => [] },
					attributes: [{ name: 'id', type: 'String', isPrimaryKey: true }, cyclic],
				},
			});
			const api = generateJsonApi(r, serverURL);
			expect(api.components.schemas).to.have.property('Widget');
			expect(api.components.schemas).not.to.have.property('Bad');
			expect(api.paths).not.to.have.property('/Bad/');
		});

		it('preserves a Resource schema named `__proto__` as an own property', () => {
			const r = new Map();
			r.set('__proto__', {
				path: '__proto__',
				Resource: {
					prototype: { get: () => [] },
					properties: { id: { type: 'string', primaryKey: true } },
				},
			});
			r.allTypes = new Map();
			const api = generateJsonApi(r, serverURL);
			expect(Object.hasOwn(api.components.schemas, '__proto__')).to.equal(true);
			expect(api.components.schemas.__proto__.properties.id.type).to.equal('string');
		});
	});
});

describe('openApi — static-property union translation (3.0.3)', () => {
	function buildDocument() {
		class Widget {}
		Widget.primaryKey = 'id';
		Widget.properties = {
			id: { type: 'string', primaryKey: true },
			nothing: { type: 'null' },
			maybe: { type: ['string', 'null'] },
			mixed: { type: ['string', 'number'] },
			mixedMaybe: { type: ['string', 'integer', 'null'] },
			nested: { type: 'object', properties: { deepNull: { type: 'null' } } },
			nullList: { type: 'array', items: { type: 'null' } },
		};
		Widget.prototype.get = function () {};
		const resources = new Map();
		resources.set('Widget', { path: 'Widget', Resource: Widget, hasSubPaths: false, relativeURL: '' });
		resources.allTypes = new Map();
		return JSON.parse(JSON.stringify(generateJsonApi(resources, 'https://harper.fast')));
	}

	it('carries nullability onto the emitted scalar schema', () => {
		const props = buildDocument().components.schemas.Widget.properties;
		expect(props.maybe).to.deep.equal({ type: 'string', nullable: true });
		expect(props.nothing.nullable).to.equal(true);
	});

	it('translates a genuine multi-type union to `anyOf`', () => {
		// 3.0 has no type arrays. Keeping only the first member would narrow the contract silently —
		// a client would be told `mixed` is a string when the resource also accepts a number.
		const props = buildDocument().components.schemas.Widget.properties;
		expect(props.mixed).to.deep.equal({ anyOf: [{ type: 'string' }, { type: 'number' }] });
		expect(props.mixed).to.not.have.property('type');
	});

	it('carries nullability alongside a union', () => {
		const props = buildDocument().components.schemas.Widget.properties;
		expect(props.mixedMaybe.anyOf).to.deep.equal([
			{ type: 'string' },
			{ type: 'integer' },
			{ nullable: true, enum: [null] },
		]);
	});

	it('expresses a null-only declaration at every depth, not just the top level', () => {
		// OpenAPI 3.0 represents null-only values with a nullable, null-only enum.
		const props = buildDocument().components.schemas.Widget.properties;
		expect(props.nothing).to.deep.equal({ nullable: true, enum: [null] });
		expect(props.nested.properties.deepNull).to.deep.equal({ nullable: true, enum: [null] });
		expect(props.nullList.items).to.deep.equal({ nullable: true, enum: [null] });
	});
});

describe('openApi — empty required omission', () => {
	it('omits the top-level `required` key when no attribute is non-nullable', () => {
		class AllOptional {}
		AllOptional.primaryKey = 'id';
		AllOptional.properties = { id: { type: 'string', primaryKey: true }, label: { type: 'string' } };
		AllOptional.prototype.get = function () {};
		const resources = new Map();
		resources.set('AllOptional', { path: 'AllOptional', Resource: AllOptional, hasSubPaths: false, relativeURL: '' });
		resources.allTypes = new Map();
		const schema = generateJsonApi(resources, 'https://harper.fast').components.schemas.AllOptional;
		expect(schema).to.not.have.property('required');
	});

	it('contains a malformed request-contract fragment instead of losing the document', () => {
		function Contract() {}
		Contract.prototype.post = function () {};
		Contract.path = '/contract';
		Contract.requestContract = { path: '/contract' };
		const cyclic = { type: 'object', properties: {} };
		cyclic.properties.self = cyclic;
		Contract.inputSchemas = { post: { body: cyclic } };
		const resources = new Map();
		resources.set('Contract', { path: '/contract', Resource: Contract, hasSubPaths: false, relativeURL: '' });
		resources.allTypes = new Map();
		const document = generateJsonApi(resources, 'https://harper.fast');
		expect(document.paths['/contract'].post.requestBody.content['application/json'].schema).to.deep.equal({});
	});
});

// The document declares OpenAPI 3.0.3, whose Schema Object is the JSON Schema draft-04 subset.
// Keywords from later drafts (`const`, added in draft-06) and JSON Schema's `'null'` type are not
// part of that dialect, so emitting them produces a document strict validators reject. This walks
// the whole generated document rather than checking one property, so any future emit path that
// reaches for a newer keyword is caught here instead of in a consumer's tooling.
describe('openApi — declared dialect compliance (3.0.3)', () => {
	// Keywords absent from the draft-04 subset OpenAPI 3.0.x is built on.
	const POST_DRAFT4_KEYWORDS = ['const', 'contentEncoding', 'contentMediaType', 'if', 'then', 'else', '$defs'];

	// `components.securitySchemes` holds Security Scheme Objects, not Schema Objects — their `type`
	// ("http", "apiKey", …) is a different vocabulary and must not be judged against Schema Object rules.
	const NON_SCHEMA_SUBTREES = ['$.components.securitySchemes'];

	function walk(node, visit, path = '$') {
		if (NON_SCHEMA_SUBTREES.some((prefix) => path.startsWith(prefix))) return;
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			node.forEach((item, i) => walk(item, visit, `${path}[${i}]`));
			return;
		}
		visit(node, path);
		for (const [key, value] of Object.entries(node)) walk(value, visit, `${path}.${key}`);
	}

	function buildDocument() {
		class Widget {}
		Widget.primaryKey = 'id';
		Widget.properties = {
			id: { type: 'string', primaryKey: true },
			kind: { type: 'string', const: 'widget' },
			nothing: { type: 'null' },
			maybe: { type: ['string', 'null'] },
			nested: { type: 'object', properties: { inner: { type: 'string', const: 'x' }, deepNull: { type: 'null' } } },
			list: { type: 'array', items: { type: 'string', const: 'y' } },
			nullableEnum: { type: 'string', enum: ['a', 'b'], nullable: true },
			nullableConst: { type: 'string', const: 'fixed', nullable: true },
			bogus: { type: 'Text' },
			secret: { type: 'string', hidden: true },
			when: { type: 'Date', format: 'date-time' },
			bytes: { type: 'Bytes' },
			retired: { type: 'string', deprecated: true, deprecationReason: 'use kind', sunset: '2027-06-01' },
		};
		Widget.prototype.get = function () {};
		// A request-contract resource alongside the table-shaped one: its schemas are author-written
		// JSON Schema emitted through a different function (`fragmentToOpenApiSchema`), so a fixture
		// with only the table path leaves every request body, response, and contract query parameter
		// unguarded by the walks below.
		function Contract() {}
		Contract.prototype.get = function () {};
		Contract.prototype.post = function () {};
		Contract.path = '/contract';
		Contract.requestContract = { path: '/contract' };
		Contract.inputSchemas = {
			post: {
				body: {
					type: 'object',
					properties: {
						kind: { type: 'string', const: 'order' },
						note: { type: ['string', 'null'] },
						mixed: { type: ['string', 'number'] },
						nothing: { type: 'null' },
						emptyRequired: { type: 'object', properties: { value: { type: 'string' } }, required: [] },
						status: { type: 'string', enum: ['a', 'b'], nullable: true },
						retired: { type: 'string', deprecated: true, deprecationReason: 'use kind' },
					},
					required: ['kind'],
				},
			},
			get: {
				query: {
					type: 'object',
					properties: {
						current: { type: 'string' },
						retired: { type: 'string', deprecated: true, deprecationReason: 'use current' },
					},
				},
			},
		};
		Contract.outputSchemas = { post: { type: 'object', properties: { tag: { type: 'string', const: 'ok' } } } };

		const resources = new Map();
		resources.set('Widget', { path: 'Widget', Resource: Widget, hasSubPaths: false, relativeURL: '' });
		resources.set('Contract', { path: '/contract', Resource: Contract, hasSubPaths: false, relativeURL: '' });
		resources.allTypes = new Map();
		// Judge what a consumer actually receives: `JSON.stringify` drops undefined-valued keys,
		// so walking the live object would flag artifacts that never reach the wire.
		return JSON.parse(JSON.stringify(generateJsonApi(resources, 'https://harper.fast')));
	}

	it('declares 3.0.x', () => {
		expect(buildDocument().openapi).to.match(/^3\.0\./);
	});

	it('emits no post-draft-04 keywords anywhere in the document', () => {
		const offenders = [];
		walk(buildDocument(), (node, path) => {
			for (const keyword of POST_DRAFT4_KEYWORDS) {
				if (Object.hasOwn(node, keyword)) offenders.push(`${path}.${keyword}`);
			}
		});
		expect(offenders, `post-draft-04 keywords in a 3.0.3 document: ${offenders.join(', ')}`).to.deep.equal([]);
	});

	it('emits only the six type values 3.0.x defines, and never a type array', () => {
		// 3.0's `type` is a closed enum of single values: no `'null'`, no unions, and nothing from
		// Harper's own vocabulary. Checking only for `'null'` would sail past `type: 'Text'` or
		// `['string','number']`, both equally invalid here.
		const OPENAPI_30_TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array'];
		const offenders = [];
		walk(buildDocument(), (node, path) => {
			if (!Object.hasOwn(node, 'type')) return;
			const t = node.type;
			if (Array.isArray(t)) offenders.push(`${path}.type=[${t.join(',')}] (unions invalid in 3.0)`);
			else if (!OPENAPI_30_TYPES.includes(t)) offenders.push(`${path}.type=${String(t)}`);
		});
		expect(offenders, `invalid 3.0 types: ${offenders.join(', ')}`).to.deep.equal([]);
	});

	it('never leaks a Harper directive into the emitted document', () => {
		// `hidden`/`primaryKey`/the timestamp flags drive Harper behavior; they are not schema vocabulary
		// and a consumer parsing this document has no meaning for them.
		const DIRECTIVES = [
			'hidden',
			'primaryKey',
			'assignCreatedTime',
			'assignUpdatedTime',
			'deprecationReason',
			'sunset',
		];
		const offenders = [];
		walk(buildDocument(), (node, path) => {
			for (const key of DIRECTIVES) if (Object.hasOwn(node, key)) offenders.push(`${path}.${key}`);
		});
		expect(offenders, `Harper directives in the document: ${offenders.join(', ')}`).to.deep.equal([]);
	});

	it('translates `const` to a single-value `enum`, at every depth', () => {
		const props = buildDocument().components.schemas.Widget.properties;
		expect(props.kind.enum).to.deep.equal(['widget']);
		expect(props.kind).to.not.have.property('const');
		expect(props.nested.properties.inner.enum).to.deep.equal(['x']);
		expect(props.list.items.enum).to.deep.equal(['y']);
	});

	it('widens a nullable enum while keeping const as the stricter constraint', () => {
		// 3.0's `nullable` does not widen an `enum` — without `null` in the list a validator rejects it
		// regardless of the flag, so the schema would contradict itself.
		const doc = buildDocument();
		const props = doc.components.schemas.Widget.properties;
		expect(props.nullableEnum.enum).to.deep.equal(['a', 'b', null]);
		expect(props.nullableEnum.nullable).to.equal(true);
		expect(props.nullableConst.enum).to.deep.equal(['fixed']);
	});

	it('lets an author-declared format outrank the Harper type name', () => {
		expect(buildDocument().components.schemas.Widget.properties.when.format).to.equal('date-time');
	});

	it('translates request-contract schemas too (bodies, responses, contract query params)', () => {
		// This path runs through `fragmentToOpenApiSchema`, not the table emitter, so it needs its own
		// assertion — a fixture with only the table resource leaves it entirely unguarded.
		const doc = buildDocument();
		const body = doc.paths['/contract'].post.requestBody.content['application/json'].schema;
		expect(body.properties.kind.enum, 'contract body const -> enum').to.deep.equal(['order']);
		expect(body.properties.kind).to.not.have.property('const');
		expect(body.properties.note.type, 'union folds to a single type').to.equal('string');
		expect(body.properties.note.nullable).to.equal(true);
		expect(body.properties.mixed.anyOf).to.deep.equal([{ type: 'string' }, { type: 'number' }]);
		expect(body.properties.nothing).to.deep.equal({ nullable: true, enum: [null] });
		expect(body.properties.emptyRequired).to.not.have.property('required');
		expect(body.properties.status.enum, 'nullable enum admits null').to.deep.equal(['a', 'b', null]);
		assert.deepStrictEqual(body.properties.retired, {
			type: 'string',
			description: 'Deprecated: use kind',
			deprecated: true,
		});
		const parameters = doc.paths['/contract'].get.parameters;
		const retired = parameters.find((parameter) => parameter.name === 'retired');
		assert.ok(retired, 'the contract query parameter is emitted');
		assert.strictEqual(retired.deprecated, true, 'a deprecated contract query parameter');
		assert.deepStrictEqual(retired.schema, {
			type: 'string',
			description: 'Deprecated: use current',
			deprecated: true,
		});
		assert.strictEqual(parameters.find((parameter) => parameter.name === 'current').deprecated, undefined);
	});

	it('emits the properties under test (guards the walk assertions against an empty document)', () => {
		const props = buildDocument().components.schemas.Widget.properties;
		for (const key of [
			'kind',
			'nothing',
			'maybe',
			'nested',
			'list',
			'nullableEnum',
			'nullableConst',
			'when',
			'retired',
		]) {
			expect(props, `fixture property ${key} missing — walk assertions would pass vacuously`).to.have.property(key);
		}
	});
});

describe('openApi — type-optional request contracts', () => {
	for (const fragment of [
		{ properties: { label: { type: 'string' } } },
		{ items: { type: 'string' } },
		{ properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false, nullable: true },
		{ items: { items: { type: 'string' } } },
		{ type: 'array', items: { type: 'string' }, properties: { label: { type: 'string' } } },
		{ type: 'array', properties: { label: { type: 'string' } } },
		{ type: 'array', properties: { label: { type: 'string' } }, items: { type: 'string', hidden: true } },
		{ type: 'string', properties: { label: { type: 'string' } } },
		{ properties: { labels: { items: { type: 'string' } } }, items: { properties: { label: { type: 'string' } } } },
	]) {
		it(`preserves conditional constraints in bodies, responses, and queries: ${JSON.stringify(fragment)}`, () => {
			const Contract = defineResource(
				{
					post: { body: schemaOf(fragment), response: schemaOf(fragment) },
					get: { query: { filter: schemaOf(fragment) } },
				},
				{
					post(_target, data) {
						return data;
					},
					get() {},
				}
			);
			const resources = new Map([['Contract', { path: 'contract', Resource: Contract }]]);
			resources.allTypes = new Map();
			const route = JSON.parse(JSON.stringify(generateJsonApi(resources, 'https://harper.fast'))).paths['/contract'];
			const expected =
				fragment.type === 'array' && (!fragment.items || fragment.items.hidden) ? { ...fragment, items: {} } : fragment;
			assert.equal(route.post.requestBody.required, fragment.type === undefined ? undefined : true);
			assert.deepStrictEqual(route.post.requestBody.content['application/json'].schema, expected);
			assert.deepStrictEqual(route.post.responses['200'].content['application/json'].schema, expected);
			assert.deepStrictEqual(route.get.parameters.find((parameter) => parameter.name === 'filter').schema, expected);
		});
	}
});

describe('openApi — nullable values validated by a consumer', () => {
	const nodePath = require('node:path');
	const sdkDir = nodePath.dirname(require.resolve('@modelcontextprotocol/sdk/package.json'));
	const Ajv = require(require.resolve('ajv', { paths: [sdkDir] }));
	const ajv = new Ajv({ strict: false, validateFormats: false });

	function applyOpenApiNullability(schema) {
		if (schema.type === undefined) delete schema.nullable;
		for (const child of Object.values(schema.properties ?? {})) applyOpenApiNullability(child);
		if (schema.items) applyOpenApiNullability(schema.items);
		for (const child of schema.anyOf ?? []) applyOpenApiNullability(child);
		return schema;
	}

	const properties = {
		maybe: { type: ['string', 'null'] },
		nullableEnum: { type: 'string', nullable: true, enum: ['a', 'b'] },
		nullableConst: { type: 'string', nullable: true, const: 'fixed' },
		unionEnum: { type: ['string', 'integer', 'null'], enum: ['a', 1] },
		nothing: { type: ['null'] },
		mixedMaybe: { type: ['string', 'integer', 'null'] },
		tags: { type: ['array', 'null'], items: { type: 'string' } },
		nested: { type: 'object', properties: { deepNull: { type: ['null'] } } },
	};

	for (const surface of ['static properties', 'request contract']) {
		it(`validates ${surface} nulls with nullable applying only beside an explicit type`, () => {
			let ResourceClass;
			if (surface === 'request contract') {
				ResourceClass = defineResource(
					{ post: { body: schemaOf({ type: 'object', properties }) } },
					{
						post(_target, data) {
							return data;
						},
					}
				);
			} else {
				ResourceClass = class NullableResource {};
				ResourceClass.properties = properties;
				ResourceClass.prototype.post = function () {};
			}
			const resources = new Map([['Nullable', { path: 'nullable', Resource: ResourceClass }]]);
			resources.allTypes = new Map();
			const document = JSON.parse(JSON.stringify(generateJsonApi(resources, 'https://harper.fast')));
			const schema =
				surface === 'request contract'
					? document.paths['/nullable'].post.requestBody.content['application/json'].schema
					: document.components.schemas.nullable;
			const validate = ajv.compile(applyOpenApiNullability(schema));
			for (const [field, accepted, rejected] of [
				['maybe', [null, 'x'], [5, true]],
				['nullableEnum', [null, 'a'], ['c', 5]],
				['nullableConst', ['fixed'], [null, 'other']],
				['unionEnum', ['a', 1], [null, 'b', 2]],
				['nothing', [null], ['x', 5]],
				['mixedMaybe', [null, 'x', 1], [true, 1.5]],
				['tags', [null, ['x']], [[1], {}]],
				['nested', [{ deepNull: null }], [{ deepNull: 'x' }]],
			]) {
				for (const value of accepted)
					assert.strictEqual(
						validate({ [field]: value }),
						true,
						`${field}: ${JSON.stringify(value)}: ${ajv.errorsText(validate.errors)}`
					);
				for (const value of rejected)
					assert.strictEqual(validate({ [field]: value }), false, `${field} must reject ${JSON.stringify(value)}`);
			}
		});
	}
});
