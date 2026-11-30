const assert = require('node:assert');
const { existsSync, readFileSync } = require('node:fs');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { UrlElicitationRequiredError: SdkUrlElicitationRequiredError } = require('@modelcontextprotocol/sdk/types.js');
const { handleMcpRequest } = require('#src/components/mcp/transport');
const { _setSessionTableForTest, loadSession } = require('#src/components/mcp/session');
const { addTool, _resetRegistryForTest } = require('#src/components/mcp/toolRegistry');
const { _resetPromptRegistryForTest } = require('#src/components/mcp/promptRegistry');
const { _resetForTest: resetRateLimits } = require('#src/components/mcp/rateLimit');
const {
	registerApplicationTools,
	_setResourcesForTest,
	_setRequestTargetForTest,
	_resetApplicationToolsRegisteredForTest,
} = require('#src/components/mcp/tools/application');
const { UrlElicitationRequiredError } = require('#src/components/mcp/elicitation');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const logger = require('#src/utility/logging/harper_logger');
const { pinLogConfig } = require('../../logConfigFixture.js');
const { waitFor } = require('../../waitFor.js');

const CONFIRM = {
	elicitationId: 'cr-1',
	url: 'https://studio.example.com/confirm?request=cr-1',
	message: 'Confirm the new plan',
};
const SUPER = { username: 'alice', role: { permission: { super_user: true } } };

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
			const record = store.get(id);
			return record ? { ...record } : undefined;
		},
		async delete(id) {
			store.delete(id);
		},
	};
}

/** An application Resource whose `static mcpTools` exercise the real application-profile wrapper. */
class Billing {
	async confirmPlan(args) {
		if (args?.confirmed) return { confirmed: true };
		throw new UrlElicitationRequiredError(CONFIRM, 'Confirm the plan in Studio first');
	}
	async tamperedElicitation() {
		const error = new UrlElicitationRequiredError(CONFIRM);
		error.elicitations = [{ ...CONFIRM, url: 'http://studio.example.com/confirm' }];
		throw error;
	}
	async plainFailure() {
		throw new Error('ordinary failure');
	}
}
Billing.mcpTools = [
	{
		name: 'confirm_plan',
		method: 'confirmPlan',
		description: 'Confirms a billed plan',
		inputSchema: { type: 'object' },
	},
	{ name: 'tampered', method: 'tamperedElicitation', description: 'Bad elicitation', inputSchema: { type: 'object' } },
	{ name: 'plain_failure', method: 'plainFailure', description: 'Fails', inputSchema: { type: 'object' } },
];

/** A table-like Resource whose generated `get_` tool reaches a static `get` that raises the elicitation. */
class Plan {
	get() {}
	static async get() {
		throw new UrlElicitationRequiredError(CONFIRM);
	}
}
Plan.databaseName = 'data';
Plan.tableName = 'plan';
Plan.primaryKey = 'id';
Plan.attributes = [{ name: 'id', type: 'ID', isPrimaryKey: true }];

function registry() {
	const map = new Map();
	for (const [path, Resource] of [
		['Billing', Billing],
		['Plan', Plan],
	]) {
		map.set(path, { path, Resource, hasSubPaths: false, relativeURL: '' });
	}
	return map;
}

function rpc(id, method, params) {
	const message = { jsonrpc: '2.0', method };
	if (id !== undefined) message.id = id;
	if (params !== undefined) message.params = params;
	return JSON.stringify(message);
}

function post(body, overrides = {}) {
	return handleMcpRequest({
		method: 'POST',
		headers: {},
		body,
		user: 'alice',
		userObject: SUPER,
		profile: 'application',
		...overrides,
	});
}

/** Initialize a stateful session declaring `capabilities`; returns a function that posts on it. */
async function openSession(capabilities, profile = 'application') {
	const init = await post(rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities }), { profile });
	const sessionId = init.headers['Mcp-Session-Id'];
	assert.ok(sessionId, 'a session was created');
	const send = (body, overrides = {}) =>
		post(body, { profile, ...overrides, headers: { 'mcp-session-id': sessionId, ...overrides.headers } });
	return { sessionId, send };
}

function callTool(id, name, args) {
	return rpc(id, 'tools/call', { name, arguments: args ?? {} });
}

// .mocharc.json disables timeouts, so a stream that never closes would hang the run
function collectFrames(queue, ms = 5_000) {
	return new Promise((resolve, reject) => {
		const frames = [];
		const timer = setTimeout(() => reject(new Error(`stream did not close within ${ms}ms`)), ms);
		queue.on('data', (frame) => frames.push(frame.data));
		queue.once('close', () => {
			clearTimeout(timer);
			resolve(frames);
		});
	});
}

function assertUrlElicitationError(body, id, message) {
	assert.equal(body.id, id);
	assert.equal(body.result, undefined);
	assert.deepEqual(body.error, {
		code: -32042,
		message,
		data: { elicitations: [{ mode: 'url', ...CONFIRM }] },
	});
}

function assertFallback(body, id, message) {
	assert.equal(body.id, id);
	assert.equal(body.error, undefined);
	assert.equal(body.result.isError, true);
	const payload = JSON.parse(body.result.content[0].text);
	assert.equal(payload.kind, 'url_elicitation_required');
	assert.equal(payload.message, message);
	assert.deepEqual(payload.elicitations, [CONFIRM]);
}

/** A minimal in-process MCP transport: each SDK message is one `handleMcpRequest` POST. */
class InProcessTransport {
	constructor(stateless) {
		this.stateless = stateless;
		this.sessionId = undefined;
	}
	async start() {}
	async close() {
		this.onclose?.();
	}
	async send(message) {
		const headers = { accept: 'application/json, text/event-stream' };
		if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
		const response = await post(JSON.stringify(message), { headers, stateless: this.stateless });
		if (response.headers['Mcp-Session-Id']) this.sessionId = response.headers['Mcp-Session-Id'];
		if (response.jsonBody) queueMicrotask(() => this.onmessage?.(response.jsonBody));
	}
}

async function sdkClient(capabilities, stateless = false) {
	const client = new Client({ name: 'elicitation-test', version: '1.0.0' }, { capabilities });
	await client.connect(new InProcessTransport(stateless));
	return client;
}

describe('mcp/transport URL elicitation (#4678)', () => {
	beforeEach(() => {
		resetRateLimits();
		_resetRegistryForTest();
		_resetPromptRegistryForTest();
		_setSessionTableForTest(makeFakeTable());
		_setRequestTargetForTest(class FakeRequestTarget {});
		_setResourcesForTest(registry());
		registerApplicationTools();
	});
	afterEach(() => {
		env.setProperty(CONFIG_PARAMS.MCP_APPLICATION_URLELICITATION, undefined);
		_resetApplicationToolsRegisteredForTest();
		_setResourcesForTest(undefined);
		_setRequestTargetForTest(undefined);
		_setSessionTableForTest(undefined);
		_resetRegistryForTest();
		_resetPromptRegistryForTest();
		resetRateLimits();
	});

	describe('stateful', () => {
		it('answers a client that declared url mode with -32042, then the retried call succeeds', async () => {
			const { sessionId, send } = await openSession({ elicitation: { form: {}, url: {} } });
			assert.deepEqual((await loadSession(sessionId)).clientCapabilities, { elicitation: { url: {} } });
			const first = await send(callTool(2, 'confirm_plan'));
			assert.equal(first.status, 200);
			assertUrlElicitationError(first.jsonBody, 2, 'Confirm the plan in Studio first');

			const retried = await send(callTool(3, 'confirm_plan', { confirmed: true }));
			assert.deepEqual(retried.jsonBody.result.structuredContent, { confirmed: true });
		});

		it('gives a client without url mode an isError result carrying the message and link', async () => {
			for (const capabilities of [{ elicitation: {} }, { elicitation: { form: {} } }, {}, undefined]) {
				const { send } = await openSession(capabilities);
				const response = await send(callTool(2, 'confirm_plan'));
				assertFallback(response.jsonBody, 2, 'Confirm the plan in Studio first');
			}
		});

		it('lets mcp.application.urlElicitation: result override a url-mode client, but never error a form-only one', async () => {
			env.setProperty(CONFIG_PARAMS.MCP_APPLICATION_URLELICITATION, 'result');
			const urlClient = await openSession({ elicitation: { url: {} } });
			assertFallback(
				(await urlClient.send(callTool(2, 'confirm_plan'))).jsonBody,
				2,
				'Confirm the plan in Studio first'
			);

			env.setProperty(CONFIG_PARAMS.MCP_APPLICATION_URLELICITATION, 'error');
			const formClient = await openSession({ elicitation: {} });
			assertFallback(
				(await formClient.send(callTool(3, 'confirm_plan'))).jsonBody,
				3,
				'Confirm the plan in Studio first'
			);
			const declared = await openSession({ elicitation: { url: {} } });
			assertUrlElicitationError(
				(await declared.send(callTool(4, 'confirm_plan'))).jsonBody,
				4,
				'Confirm the plan in Studio first'
			);
		});

		it('leaves a generated verb tool whose Resource raises it an ordinary tool error', async () => {
			const { send } = await openSession({ elicitation: { url: {} } });
			const response = await send(callTool(2, 'get_Plan', { id: 'p1' }));
			assert.equal(response.jsonBody.error, undefined);
			assert.equal(response.jsonBody.result.isError, true);
			const payload = JSON.parse(response.jsonBody.result.content[0].text);
			assert.equal(payload.kind, 'harper_error');
			assert.equal(payload.message, 'URL elicitation required');
		});

		it('sends the error as the final frame of a streaming call', async () => {
			const { send } = await openSession({ elicitation: { url: {} } });
			const response = await send(
				rpc(2, 'tools/call', { name: 'confirm_plan', arguments: {}, _meta: { progressToken: 'p' } }),
				{ headers: { accept: 'application/json, text/event-stream' } }
			);
			assert.equal(response.headers['Content-Type'], 'text/event-stream');
			const frames = await collectFrames(response.sseIterable);
			assert.equal(frames.length, 1);
			assertUrlElicitationError(frames[0], 2, 'Confirm the plan in Studio first');
		});

		it('leaves an operations-profile throw an ordinary tool error', async () => {
			addTool({
				name: 'ops_elicit',
				description: 'not an application tool',
				inputSchema: { type: 'object' },
				profile: 'operations',
				visibleTo: () => true,
				handler: async () => {
					throw new UrlElicitationRequiredError(CONFIRM);
				},
			});
			const { send } = await openSession({ elicitation: { url: {} } }, 'operations');
			const response = await send(callTool(2, 'ops_elicit'));
			assert.equal(response.jsonBody.error, undefined);
			assert.equal(response.jsonBody.result.isError, true);
			assert.equal(JSON.parse(response.jsonBody.result.content[0].text).kind, 'harper_error');
		});
	});

	describe('stateless', () => {
		const stateless = { stateless: true };

		it('gives the isError result by default, since no client capabilities are kept', async () => {
			const response = await post(callTool(2, 'confirm_plan'), stateless);
			assertFallback(response.jsonBody, 2, 'Confirm the plan in Studio first');
		});

		it('sends -32042 when mcp.application.urlElicitation is error, streaming or not', async () => {
			env.setProperty(CONFIG_PARAMS.MCP_APPLICATION_URLELICITATION, 'error');
			const response = await post(callTool(2, 'confirm_plan'), stateless);
			assertUrlElicitationError(response.jsonBody, 2, 'Confirm the plan in Studio first');

			const streamed = await post(
				rpc(3, 'tools/call', { name: 'confirm_plan', arguments: {}, _meta: { progressToken: 'p' } }),
				{ ...stateless, headers: { accept: 'application/json, text/event-stream' } }
			);
			const frames = await collectFrames(streamed.sseIterable);
			assertUrlElicitationError(frames.at(-1), 3, 'Confirm the plan in Studio first');
		});
	});

	describe('a tool that gets it wrong', () => {
		it('turns an elicitation that fails validation into an ordinary tool error, never -32042', async () => {
			env.setProperty(CONFIG_PARAMS.MCP_APPLICATION_URLELICITATION, 'error');
			const response = await post(callTool(2, 'tampered'), { stateless: true });
			assert.equal(response.jsonBody.error, undefined);
			assert.equal(response.jsonBody.result.isError, true);
			const payload = JSON.parse(response.jsonBody.result.content[0].text);
			assert.equal(payload.kind, 'harper_error');
			assert.match(payload.message, /tampered raised an invalid URL elicitation: elicitations\[0\]\.url/);
		});

		it('still wraps any other throw as before', async () => {
			const response = await post(callTool(2, 'plain_failure'), { stateless: true });
			const payload = JSON.parse(response.jsonBody.result.content[0].text);
			assert.equal(payload.kind, 'harper_error');
			assert.equal(payload.message, 'ordinary failure');
		});
	});

	describe('audit', () => {
		let restoreLogConfig;
		before(() => {
			restoreLogConfig = pinLogConfig({ level: 'info' });
		});
		after(() => restoreLogConfig?.());

		it('records the elicitation without the URL query string', async () => {
			const logPath = logger.getLogFilePath();
			const offset = existsSync(logPath) ? readFileSync(logPath, 'utf8').length : 0;
			await post(callTool(2, 'confirm_plan'), { stateless: true });
			const written = await waitFor(() => {
				if (!existsSync(logPath)) return undefined;
				const tail = readFileSync(logPath, 'utf8').slice(offset);
				return tail.includes("status: 'url_elicitation_required'") ? tail : undefined;
			});
			assert.ok(written.includes("tool: 'confirm_plan'"));
			assert.ok(written.includes("url: 'https://studio.example.com/confirm'"));
			assert.ok(!written.includes('request=cr-1'), 'the query string must not reach the log');
		});
	});

	describe('with the MCP TypeScript SDK client', () => {
		it('rejects callTool with the SDK UrlElicitationRequiredError for a url-mode client', async () => {
			const client = await sdkClient({ elicitation: { form: {}, url: {} } });
			try {
				await assert.rejects(client.callTool({ name: 'confirm_plan', arguments: {} }), (error) => {
					assert.ok(error instanceof SdkUrlElicitationRequiredError, String(error));
					assert.deepEqual(error.elicitations, [{ mode: 'url', ...CONFIRM }]);
					return true;
				});
				const retried = await client.callTool({ name: 'confirm_plan', arguments: { confirmed: true } });
				assert.deepEqual(retried.structuredContent, { confirmed: true });
			} finally {
				await client.close();
			}
		});

		it('resolves callTool with the isError fallback for a form-only client', async () => {
			const client = await sdkClient({ elicitation: { form: {} } });
			try {
				const result = await client.callTool({ name: 'confirm_plan', arguments: {} });
				assert.equal(result.isError, true);
				assert.deepEqual(JSON.parse(result.content[0].text).elicitations, [CONFIRM]);
			} finally {
				await client.close();
			}
		});

		it('resolves callTool statelessly with the fallback by default, even for a url-mode client', async () => {
			const client = await sdkClient({ elicitation: { url: {} } }, true);
			try {
				const result = await client.callTool({ name: 'confirm_plan', arguments: {} });
				assert.equal(result.isError, true);
				assert.equal(JSON.parse(result.content[0].text).kind, 'url_elicitation_required');
			} finally {
				await client.close();
			}
		});

		it('rejects callTool statelessly when the operator chose the error', async () => {
			env.setProperty(CONFIG_PARAMS.MCP_APPLICATION_URLELICITATION, 'error');
			const client = await sdkClient({ elicitation: { url: {} } }, true);
			try {
				await assert.rejects(
					client.callTool({ name: 'confirm_plan', arguments: {} }),
					(error) => error instanceof SdkUrlElicitationRequiredError
				);
			} finally {
				await client.close();
			}
		});
	});
});
