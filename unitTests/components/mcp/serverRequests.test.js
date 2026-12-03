const assert = require('node:assert');
const {
	sendServerRequest,
	routeClientResponse,
	dropSessionServerRequests,
	isClientResponse,
	_pendingServerRequestCount,
	_resetServerRequestsForTest,
	_setItcForTest,
} = require('#src/components/mcp/serverRequests');
const { pickClientCapabilities } = require('#src/components/mcp/lifecycle');

describe('mcp/serverRequests', () => {
	let itcSent;
	let itcOnMessage; // the cross-worker response listener registered by the module
	beforeEach(() => {
		itcSent = [];
		itcOnMessage = null;
		_setItcForTest({
			send: (e) => itcSent.push(e),
			onMessage: (_type, cb) => {
				itcOnMessage = cb;
			},
		});
		_resetServerRequestsForTest();
	});
	afterEach(() => {
		_resetServerRequestsForTest();
		_setItcForTest(undefined);
	});

	const CAPS = { sampling: {}, elicitation: {}, roots: {} };

	describe('isClientResponse', () => {
		it('classifies responses, not requests or notifications', () => {
			assert.equal(isClientResponse({ jsonrpc: '2.0', id: 1, result: {} }), true);
			assert.equal(isClientResponse({ jsonrpc: '2.0', id: 1, error: { code: -1, message: 'x' } }), true);
			assert.equal(isClientResponse({ jsonrpc: '2.0', id: 1, method: 'tools/call' }), false);
			assert.equal(isClientResponse({ jsonrpc: '2.0', method: 'notifications/cancelled' }), false);
		});
	});

	it('delivers the request frame and resolves when the matching response arrives', async () => {
		let frame;
		const p = sendServerRequest({
			sessionId: 's1',
			method: 'elicitation/create',
			params: { message: 'name?' },
			clientCapabilities: CAPS,
			deliver: (f) => (frame = f),
		});
		assert.equal(frame.method, 'elicitation/create');
		assert.ok(typeof frame.id === 'string');
		assert.equal(_pendingServerRequestCount(), 1);
		routeClientResponse('s1', { id: frame.id, result: { action: 'accept' } });
		assert.deepEqual(await p, { action: 'accept' });
		assert.equal(_pendingServerRequestCount(), 0, 'pending cleared on response');
	});

	it('generates worker-unique request ids (UUID, not a per-worker counter)', async () => {
		const ids = [];
		for (let i = 0; i < 3; i++) {
			sendServerRequest({
				sessionId: 's1',
				method: 'roots/list',
				params: {},
				clientCapabilities: CAPS,
				deliver: (f) => ids.push(f.id),
				timeoutMs: 50,
			}).catch(() => {});
		}
		// UUID form, not `srv-1`/`srv-2` — two workers starting a counter at 1 would
		// collide on (sessionId, id) and misroute responses.
		assert.equal(new Set(ids).size, 3, 'all ids distinct');
		for (const id of ids) assert.match(id, /^srv-[0-9a-f]{8}-[0-9a-f]{4}-/, 'UUID-form id');
	});

	it('rejects an error response', async () => {
		let frame;
		const p = sendServerRequest({
			sessionId: 's1',
			method: 'roots/list',
			params: {},
			clientCapabilities: CAPS,
			deliver: (f) => (frame = f),
		});
		routeClientResponse('s1', { id: frame.id, error: { code: -32000, message: 'denied' } });
		await assert.rejects(p, /denied/);
	});

	it('rejects when the client did not declare the required capability', async () => {
		await assert.rejects(
			sendServerRequest({
				sessionId: 's1',
				method: 'sampling/createMessage',
				params: {},
				clientCapabilities: { elicitation: {} }, // no sampling
				deliver: () => {},
			}),
			/sampling/
		);
		assert.equal(_pendingServerRequestCount(), 0, 'no pending entry for a gated-out request');
	});

	describe('2025-11-25 sub-capability gates (harper#5188)', () => {
		async function attempt(method, params, clientCapabilities) {
			let frame;
			const sent = sendServerRequest({
				sessionId: 's1',
				method,
				params,
				clientCapabilities,
				deliver: (f) => (frame = f),
				timeoutMs: 1000,
			});
			if (frame) {
				routeClientResponse('s1', { id: frame.id, result: {} });
				await sent;
				return { delivered: frame.params };
			}
			return sent.then(
				() => assert.fail('resolved without delivering'),
				(err) => ({ code: err.code, message: err.message })
			);
		}

		it('treats an empty elicitation capability as form mode only', async () => {
			assert.deepEqual(await attempt('elicitation/create', { message: 'name?' }, { elicitation: {} }), {
				delivered: { message: 'name?' },
			});
			assert.ok((await attempt('elicitation/create', { mode: 'form', message: 'x' }, { elicitation: {} })).delivered);
			assert.deepEqual(
				await attempt(
					'elicitation/create',
					{ mode: 'url', message: 'x', url: 'https://e.example' },
					{ elicitation: {} }
				),
				{ code: -32602, message: "client did not declare elicitation mode 'url'" }
			);
		});

		it('sends only the modes a client declared', async () => {
			const urlOnly = { elicitation: { url: {} } };
			assert.deepEqual(await attempt('elicitation/create', { message: 'name?' }, urlOnly), {
				code: -32602,
				message: "client did not declare elicitation mode 'form'",
			});
			assert.ok((await attempt('elicitation/create', { mode: 'url', message: 'x' }, urlOnly)).delivered);
			const both = { elicitation: { form: {}, url: {} } };
			assert.ok((await attempt('elicitation/create', { message: 'x' }, both)).delivered);
			assert.ok((await attempt('elicitation/create', { mode: 'url', message: 'x' }, both)).delivered);
		});

		it('sends form but not url to a client that declared form explicitly', async () => {
			const formOnly = { elicitation: { form: {} } };
			assert.ok((await attempt('elicitation/create', { message: 'x' }, formOnly)).delivered);
			assert.equal((await attempt('elicitation/create', { mode: 'url', message: 'x' }, formOnly)).code, -32602);
		});

		it('allows no elicitation to a client whose declaration names no mode Harper knows', async () => {
			for (const elicitation of [{ other: {} }, { url: true }, { form: [] }, true, []]) {
				const picked = pickClientCapabilities({ elicitation });
				assert.equal(
					(await attempt('elicitation/create', { message: 'x' }, picked)).code,
					-32601,
					JSON.stringify(elicitation)
				);
			}
		});

		it('refuses a mode that is not a declared key, including inherited names and non-strings', async () => {
			const both = { elicitation: { form: {}, url: {} } };
			for (const mode of ['constructor', '__proto__', 'toString', 'other', 7, null]) {
				const outcome = await attempt('elicitation/create', { mode, message: 'x' }, both);
				assert.equal(outcome.code, -32602, String(mode));
			}
			assert.equal(_pendingServerRequestCount(), 0);
		});

		it('rejects, without throwing, a mode that cannot be turned into a string', async () => {
			for (const mode of [Object.create(null), { toString: null }]) {
				assert.deepEqual(await attempt('elicitation/create', { mode, message: 'x' }, { elicitation: {} }), {
					code: -32602,
					message: 'elicitation mode must be a string',
				});
			}
		});

		it('gates on the params the client receives, not on fields JSON leaves out', async () => {
			class Prompt {
				constructor() {
					this.message = 'x';
				}
				get mode() {
					return 'url';
				}
			}
			assert.deepEqual(await attempt('elicitation/create', new Prompt(), { elicitation: { url: {} } }), {
				code: -32602,
				message: "client did not declare elicitation mode 'form'",
			});
			assert.deepEqual(await attempt('elicitation/create', new Prompt(), { elicitation: {} }), {
				delivered: { message: 'x' },
			});
			const viaToJSON = { message: 'x', toJSON: () => ({ mode: 'url', message: 'x' }) };
			assert.equal((await attempt('elicitation/create', viaToJSON, { elicitation: {} })).code, -32602);
			const byKey = { toJSON: (key) => (key === 'params' ? { mode: 'url', message: 'x' } : { message: 'x' }) };
			assert.deepEqual(await attempt('elicitation/create', byKey, { elicitation: { url: {} } }), {
				delivered: { mode: 'url', message: 'x' },
			});
		});

		it('reads only the plain own fields of an object literal, without copying it', async () => {
			const params = Object.assign(Object.create(null), { message: 'x' });
			assert.equal((await attempt('elicitation/create', params, { elicitation: {} })).delivered, params);
			const hidden = { message: 'x' };
			Object.defineProperty(hidden, 'mode', { value: 'url', enumerable: false });
			assert.equal(
				(await attempt('elicitation/create', hidden, { elicitation: { url: {} } })).message,
				"client did not declare elicitation mode 'form'"
			);
			Object.defineProperty(Object.prototype, 'mode', { value: 'url', configurable: true });
			try {
				assert.equal(
					(await attempt('elicitation/create', { message: 'x' }, { elicitation: { url: {} } })).code,
					-32602
				);
			} finally {
				delete Object.prototype.mode;
			}
		});

		it('rejects, without throwing, params that throw when inspected', async () => {
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			const throwingGet = new Proxy(
				{ mode: 'form' },
				{
					get() {
						throw new Error('trap');
					},
				}
			);
			// Its `has` trap throws, yet JSON.stringify, which never calls `has`, would copy it.
			const throwingHas = new Proxy(
				{ mode: 'form' },
				{
					has() {
						throw new Error('trap');
					},
				}
			);
			assert.equal(JSON.stringify(throwingHas), '{"mode":"form"}');
			for (const params of [proxy, throwingGet, throwingHas]) {
				await assert.rejects(
					sendServerRequest({
						sessionId: 's1',
						method: 'elicitation/create',
						params,
						clientCapabilities: { elicitation: {} },
						deliver: () => assert.fail('delivered'),
					}),
					/cannot be read or sent as JSON/
				);
			}
			assert.equal(_pendingServerRequestCount(), 0);
		});

		it('rejects params it must copy that cannot be sent as JSON, leaving nothing pending', async () => {
			class Prompt {
				constructor() {
					this.size = 1n;
				}
			}
			await assert.rejects(
				sendServerRequest({
					sessionId: 's1',
					method: 'elicitation/create',
					params: new Prompt(),
					clientCapabilities: { elicitation: {} },
					deliver: () => assert.fail('delivered'),
				}),
				(err) => err instanceof Error && /cannot be read or sent as JSON/.test(err.message) && err.cause !== undefined
			);
			assert.equal(_pendingServerRequestCount(), 0);
		});

		it('sends tool-enabled sampling only to a client that declared sampling.tools', async () => {
			const tools = [{ name: 'lookup', inputSchema: { type: 'object' } }];
			assert.ok((await attempt('sampling/createMessage', { messages: [], maxTokens: 1 }, { sampling: {} })).delivered);
			for (const params of [
				{ messages: [], maxTokens: 1, tools },
				{ messages: [], maxTokens: 1, toolChoice: { mode: 'auto' } },
			]) {
				assert.deepEqual(await attempt('sampling/createMessage', params, { sampling: {} }), {
					code: -32602,
					message: "client did not declare the 'sampling.tools' capability",
				});
			}
			assert.ok(
				(await attempt('sampling/createMessage', { messages: [], maxTokens: 1, tools }, { sampling: { tools: {} } }))
					.delivered
			);
		});

		it('still answers a missing method capability with -32601 before looking at params', async () => {
			assert.deepEqual(await attempt('elicitation/create', { mode: 'url' }, { sampling: {} }), {
				code: -32601,
				message: "client did not declare the 'elicitation' capability",
			});
		});
	});

	it('times out when the client never responds', async () => {
		await assert.rejects(
			sendServerRequest({
				sessionId: 's1',
				method: 'roots/list',
				params: {},
				clientCapabilities: CAPS,
				deliver: () => {},
				timeoutMs: 20,
			}),
			/timed out/
		);
		assert.equal(_pendingServerRequestCount(), 0);
	});

	it('fans a non-local response out over ITC (cross-worker correlation)', () => {
		// No local pending for this id → broadcast so the owning worker resolves it.
		routeClientResponse('s2', { id: 'srv-999', result: { x: 1 } });
		assert.equal(itcSent.length, 1);
		assert.equal(itcSent[0].message.sessionId, 's2');
		assert.equal(itcSent[0].message.id, 'srv-999');
		assert.deepEqual(itcSent[0].message.result, { x: 1 });
	});

	it('does NOT fan out a response whose id is not a server-minted (srv-) id', () => {
		// A client echoing an arbitrary id / a duplicate frame can't match any pending
		// server→client request, so broadcasting it cluster-wide would be pure amplification.
		routeClientResponse('s2', { id: 42, result: { x: 1 } });
		routeClientResponse('s2', { id: 'client-generated', result: { x: 2 } });
		assert.equal(itcSent.length, 0, 'non-srv ids must not trigger an ITC broadcast');
	});

	it('enforces a per-session cap independent of the global cap', async () => {
		// Saturate one session; the per-session cap (25) trips well before the global 100.
		// These never resolve here — afterEach's reset rejects+clears them.
		for (let i = 0; i < 25; i++) {
			sendServerRequest({
				sessionId: 's1',
				method: 'roots/list',
				params: {},
				clientCapabilities: CAPS,
				deliver: () => {},
			}).catch(() => {});
		}
		assert.equal(_pendingServerRequestCount(), 25);

		// 26th for the same session is rejected by the per-session cap.
		await assert.rejects(
			sendServerRequest({
				sessionId: 's1',
				method: 'roots/list',
				params: {},
				clientCapabilities: CAPS,
				deliver: () => {},
			}),
			/for this session/
		);

		// A different session is unaffected (well under both caps).
		let frame;
		const p = sendServerRequest({
			sessionId: 's2',
			method: 'roots/list',
			params: {},
			clientCapabilities: CAPS,
			deliver: (f) => (frame = f),
		});
		assert.ok(frame, 'a different session can still issue a request');
		routeClientResponse('s2', { id: frame.id, result: { ok: true } });
		assert.deepEqual(await p, { ok: true });
	});

	it('resolves a pending request from a cross-worker ITC response', async () => {
		let frame;
		const p = sendServerRequest({
			sessionId: 's1',
			method: 'roots/list',
			params: {},
			clientCapabilities: CAPS,
			deliver: (f) => (frame = f),
		});
		// Simulate the ITC fan-out arriving on this (owning) worker.
		assert.ok(itcOnMessage, 'module registered an ITC listener');
		itcOnMessage({ message: { sessionId: 's1', id: frame.id, result: { ok: true } } });
		assert.deepEqual(await p, { ok: true });
	});

	it('dropSessionServerRequests rejects + clears all pending for a session', async () => {
		const p = sendServerRequest({
			sessionId: 's1',
			method: 'roots/list',
			params: {},
			clientCapabilities: CAPS,
			deliver: () => {},
		});
		dropSessionServerRequests('s1');
		await assert.rejects(p, /session closed/);
		assert.equal(_pendingServerRequestCount(), 0);
	});
});
