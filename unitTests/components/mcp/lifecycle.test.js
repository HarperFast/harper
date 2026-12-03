const assert = require('node:assert');
const {
	PROTOCOL_VERSION_PREFERRED,
	PROTOCOL_VERSION_2025_06_18,
	PROTOCOL_VERSION_BACKCOMPAT,
	SUPPORTED_PROTOCOL_VERSIONS,
	SERVER_INFO,
	SERVER_CAPABILITIES,
	handleInitialize,
	handleInitialized,
	pickClientCapabilities,
} = require('#src/components/mcp/lifecycle');
const { _setSessionTableForTest, loadSession } = require('#src/components/mcp/session');
const {
	configureApplicationInstructions,
	setMcpInstructions,
	MAX_INSTRUCTIONS_LENGTH,
	_resetApplicationInfoForTest,
} = require('#src/components/mcp/applicationInfo');

function makeFakeTable() {
	const store = new Map();
	return {
		async put(record) {
			store.set(record.id, { ...record });
		},
		async patch(record) {
			store.set(record.id, { ...store.get(record.id), ...record });
		},
		async get(id) {
			const r = store.get(id);
			return r ? { ...r } : undefined;
		},
		async delete(id) {
			store.delete(id);
		},
	};
}

describe('mcp/lifecycle', () => {
	beforeEach(() => _setSessionTableForTest(makeFakeTable()));
	afterEach(() => _setSessionTableForTest(undefined));

	describe('exported constants', () => {
		it('lists the supported protocol versions, newest (preferred) first', () => {
			assert.deepEqual(
				[...SUPPORTED_PROTOCOL_VERSIONS],
				[PROTOCOL_VERSION_PREFERRED, PROTOCOL_VERSION_2025_06_18, PROTOCOL_VERSION_BACKCOMPAT]
			);
			assert.deepEqual([...SUPPORTED_PROTOCOL_VERSIONS], ['2025-11-25', '2025-06-18', '2025-03-26']);
		});

		it('advertises tools.listChanged, resources.listChanged, prompts.listChanged, logging capabilities', () => {
			assert.equal(SERVER_CAPABILITIES.tools.listChanged, true);
			assert.equal(SERVER_CAPABILITIES.resources.listChanged, true);
			assert.equal(SERVER_CAPABILITIES.resources.subscribe, true);
			assert.equal(SERVER_CAPABILITIES.prompts.listChanged, true);
			assert.deepEqual(SERVER_CAPABILITIES.completions, {});
			assert.deepEqual(SERVER_CAPABILITIES.logging, {});
		});

		it('exposes server info with name "harper-mcp" and a version string', () => {
			assert.equal(SERVER_INFO.name, 'harper-mcp');
			assert.equal(typeof SERVER_INFO.version, 'string');
			assert.ok(SERVER_INFO.version.length > 0);
		});
	});

	describe('handleInitialize', () => {
		it('accepts the preferred protocol version (2025-11-25) and creates a session', async () => {
			const outcome = await handleInitialize({ protocolVersion: '2025-11-25' }, 'alice');
			assert.equal(outcome.ok, true);
			assert.equal(outcome.session.user, 'alice');
			assert.equal(outcome.session.protocolVersion, '2025-11-25');
			assert.equal(outcome.session.initialized, false);
			assert.equal(outcome.result.protocolVersion, '2025-11-25');
			assert.deepEqual(outcome.result.capabilities, SERVER_CAPABILITIES);
		});

		it('keeps a client on 2025-06-18 when it asks for 2025-06-18 (spec: MUST respond with the same version)', async () => {
			const outcome = await handleInitialize({ protocolVersion: '2025-06-18' }, 'alice');
			assert.equal(outcome.ok, true);
			assert.equal(outcome.session.protocolVersion, '2025-06-18');
			assert.equal(outcome.result.protocolVersion, '2025-06-18');
		});

		it('answers a stateless initialize with the version asked for, writing no session', async () => {
			for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
				const outcome = await handleInitialize({ protocolVersion: version }, 'alice', {
					profile: 'application',
					stateless: true,
				});
				assert.equal(outcome.ok, true, version);
				assert.equal(outcome.session, undefined, version);
				assert.equal(outcome.result.protocolVersion, version);
			}
		});

		it('accepts the backcompat protocol version', async () => {
			const outcome = await handleInitialize({ protocolVersion: '2025-03-26' }, 'bob');
			assert.equal(outcome.ok, true);
			assert.equal(outcome.session.protocolVersion, '2025-03-26');
			assert.equal(outcome.result.protocolVersion, '2025-03-26');
		});

		it('negotiates an unsupported version down to the preferred one (spec: server MUST respond with a supported version)', async () => {
			const outcome = await handleInitialize({ protocolVersion: '2024-01-01' }, 'alice');
			// Spec quote: "If the server does not support the requested version,
			// the server MUST respond with a value it does support" — so we
			// downgrade to the preferred version rather than failing the call.
			assert.equal(outcome.ok, true);
			assert.equal(outcome.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
			assert.equal(outcome.session.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
		});

		it('answers a newer-than-supported version with the preferred one, 2025-11-25', async () => {
			const outcome = await handleInitialize({ protocolVersion: '2026-07-28' }, 'alice');
			assert.equal(outcome.ok, true);
			assert.equal(outcome.result.protocolVersion, '2025-11-25');
			assert.equal(outcome.session.protocolVersion, '2025-11-25');
		});

		it('rejects missing protocolVersion', async () => {
			const outcome = await handleInitialize({}, 'alice');
			assert.equal(outcome.ok, false);
		});

		it('keeps the gated capabilities and whether elicitation declared url mode, and nothing else (#4678)', async () => {
			for (const [declared, kept] of [
				[{ elicitation: { form: {}, url: { pad: 'x'.repeat(1000) } } }, { elicitation: { url: {} } }],
				[{ elicitation: { url: {} } }, { elicitation: { url: {} } }],
				[{ elicitation: { url: 'yes' } }, { elicitation: {} }],
				[{ elicitation: {} }, { elicitation: {} }],
				[
					{ elicitation: { other: {} }, roots: { listChanged: true } },
					{ elicitation: {}, roots: {} },
				],
				[{ experimental: { x: {} } }, undefined],
			]) {
				const outcome = await handleInitialize({ protocolVersion: '2025-06-18', capabilities: declared }, 'alice');
				const saved = await loadSession(outcome.session.id);
				assert.deepEqual(saved.clientCapabilities, kept, JSON.stringify(declared));
			}
		});

		it('rejects a non-string protocolVersion', async () => {
			const outcome = await handleInitialize({ protocolVersion: 1 }, 'alice');
			assert.equal(outcome.ok, false);
		});
	});

	describe('client capabilities kept on the session (harper#5188)', () => {
		it('keeps elicitation modes and sampling.tools as presence only, and drops everything else', () => {
			assert.deepEqual(
				pickClientCapabilities({
					elicitation: { form: { extra: 1 }, url: {}, other: {} },
					sampling: { tools: { x: 'y' }, context: {} },
					roots: { listChanged: true },
					experimental: { anything: {} },
				}),
				{ elicitation: { form: {}, url: {} }, sampling: { tools: {} }, roots: {} }
			);
		});

		it('keeps an empty elicitation (form only, per 2025-11-25) and a url-only one apart', () => {
			assert.deepEqual(pickClientCapabilities({ elicitation: {} }), { elicitation: { form: {} } });
			assert.deepEqual(pickClientCapabilities({ elicitation: { url: {} } }), { elicitation: { url: {} } });
		});

		it('ignores sub-capabilities and capabilities that are not objects', () => {
			assert.deepEqual(pickClientCapabilities({ elicitation: { form: true, url: [] }, sampling: { tools: 'yes' } }), {
				sampling: {},
			});
			assert.equal(pickClientCapabilities({ elicitation: true, sampling: [], roots: 'yes' }), undefined);
		});

		it('keeps no elicitation for a non-empty declaration that names no mode Harper knows', () => {
			assert.equal(pickClientCapabilities({ elicitation: { other: {} } }), undefined);
			assert.deepEqual(pickClientCapabilities({ elicitation: { other: {}, url: {} } }), { elicitation: { url: {} } });
		});

		it('returns nothing for capabilities that are not an object or declare nothing Harper gates on', () => {
			assert.equal(pickClientCapabilities(undefined), undefined);
			assert.equal(pickClientCapabilities([{ elicitation: {} }]), undefined);
			assert.equal(pickClientCapabilities({ pad: 'x'.repeat(1000) }), undefined);
		});

		it('persists what it keeps on the session row', async () => {
			const outcome = await handleInitialize(
				{ protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {}, url: {} }, sampling: {} } },
				'alice'
			);
			const reloaded = await loadSession(outcome.session.id);
			assert.deepEqual(reloaded.clientCapabilities, { elicitation: { form: {}, url: {} }, sampling: {} });
		});
	});

	describe('instructions (#4362)', () => {
		afterEach(() => _resetApplicationInfoForTest());
		const initialize = async (profile) =>
			(await handleInitialize({ protocolVersion: '2025-06-18' }, 'alice', { profile })).result;

		it('omits instructions when neither config nor a registration supplies them', async () => {
			assert.equal('instructions' in (await initialize('application')), false);
		});

		it('returns the configured instructions', async () => {
			configureApplicationInstructions('Read-only. Hand every change to the person.');
			assert.equal((await initialize('application')).instructions, 'Read-only. Hand every change to the person.');
		});

		it('returns registered instructions until the registration is cleared', async () => {
			setMcpInstructions('Registered by the component.');
			assert.equal((await initialize('application')).instructions, 'Registered by the component.');
			setMcpInstructions(undefined);
			assert.equal('instructions' in (await initialize('application')), false);
		});

		it('prefers the configured instructions over a registration, whichever came first', async () => {
			setMcpInstructions('registered');
			configureApplicationInstructions('configured');
			setMcpInstructions('registered again');
			assert.equal((await initialize('application')).instructions, 'configured');
		});

		it('sends them on a stateless initialize too, and never on the operations profile', async () => {
			configureApplicationInstructions('configured');
			const stateless = await handleInitialize({ protocolVersion: '2025-06-18' }, 'alice', {
				profile: 'application',
				stateless: true,
			});
			assert.equal(stateless.result.instructions, 'configured');
			assert.equal('instructions' in (await initialize('operations')), false);
			assert.equal('instructions' in (await initialize(undefined)), false);
		});

		it('refuses a registration that is not a string or is over the cap, keeping the previous one', async () => {
			setMcpInstructions('kept');
			assert.throws(() => setMcpInstructions(42), TypeError);
			assert.throws(() => setMcpInstructions('x'.repeat(MAX_INSTRUCTIONS_LENGTH + 1)), RangeError);
			assert.equal((await initialize('application')).instructions, 'kept');
			setMcpInstructions('x'.repeat(MAX_INSTRUCTIONS_LENGTH));
			assert.equal((await initialize('application')).instructions.length, MAX_INSTRUCTIONS_LENGTH);
		});

		it('ignores configured instructions that are not a non-empty string within the cap', async () => {
			setMcpInstructions('registered');
			for (const value of ['', 42, 'x'.repeat(MAX_INSTRUCTIONS_LENGTH + 1), undefined]) {
				configureApplicationInstructions(value);
				assert.equal((await initialize('application')).instructions, 'registered', String(value).slice(0, 10));
			}
		});
	});

	describe('handleInitialized', () => {
		it('flips initialized to true and persists', async () => {
			const init = await handleInitialize({ protocolVersion: '2025-06-18' }, 'alice');
			assert.equal(init.session.initialized, false);
			const updated = await handleInitialized(init.session);
			assert.equal(updated.initialized, true);
			const reloaded = await loadSession(init.session.id);
			assert.equal(reloaded.initialized, true);
		});

		it('is idempotent — calling on already-initialized session returns it unchanged', async () => {
			const init = await handleInitialize({ protocolVersion: '2025-06-18' }, 'alice');
			const first = await handleInitialized(init.session);
			const second = await handleInitialized(first);
			assert.equal(second.initialized, true);
		});
	});
});
