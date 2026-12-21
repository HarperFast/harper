/**
 * An application `mcpTools` method that throws `UrlElicitationRequiredError` (imported from `harper`) on a booted
 * server (#4678): a client that declared URL mode gets the 2025-11-25 `-32042` error through the official SDK client,
 * a form-only client gets the `isError` result with the link, and the call succeeds once the change is approved. A
 * stateless mount sends the error only with `mcp.application.urlElicitation: error`, read from the root config.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual, rejects } from 'node:assert';
import { resolve } from 'node:path';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UrlElicitationRequiredError } from '@modelcontextprotocol/sdk/types.js';

const FIXTURE_PATH = resolve(import.meta.dirname, '../fixtures/mcp-url-elicitation');

function authHeader(ctx: ContextWithHarper): string {
	return `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`;
}

async function connect(ctx: ContextWithHarper, capabilities: Record<string, unknown>): Promise<Client> {
	const transport = new StreamableHTTPClientTransport(new URL('/mcp', ctx.harper.httpURL), {
		requestInit: { headers: { Authorization: authHeader(ctx) } },
	});
	const client = new Client({ name: 'harper-url-elicitation-e2e', version: '1.0.0' }, { capabilities });
	await client.connect(transport);
	return client;
}

function expectedElicitation(requestId: string) {
	return {
		mode: 'url',
		elicitationId: requestId,
		url: `https://studio.example.com/change-requests/${requestId}?from=mcp`,
		message: 'Approve the new plan and its price.',
	};
}

async function assertElicitationRequired(client: Client, requestId: string): Promise<void> {
	await rejects(client.callTool({ name: 'change_plan', arguments: { requestId } }), (error: unknown) => {
		ok(error instanceof UrlElicitationRequiredError, String(error));
		deepStrictEqual(error.elicitations, [expectedElicitation(requestId)]);
		return true;
	});
}

suite('MCP application profile: URL elicitation, stateful (#4678)', (ctx: ContextWithHarper) => {
	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { mcp: { application: { mountPath: '/mcp' } } },
			env: {},
		});
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('a url-mode client gets -32042 until the change is approved, then the retry succeeds', async () => {
		const client = await connect(ctx, { elicitation: { form: {}, url: {} } });
		try {
			await assertElicitationRequired(client, 'cr-1');

			const pending = await fetch(new URL('/ChangeRequest/cr-1', ctx.harper.httpURL), {
				headers: { Authorization: authHeader(ctx), Accept: 'application/json' },
			});
			strictEqual(pending.status, 200, 'the record written before the throw is committed');
			strictEqual((await pending.json()).status, 'pending');

			await assertElicitationRequired(client, 'cr-1');

			const approval = await client.callTool({ name: 'approve_plan_change', arguments: { requestId: 'cr-1' } });
			ok(!approval.isError, JSON.stringify(approval));
			const applied = await client.callTool({ name: 'change_plan', arguments: { requestId: 'cr-1' } });
			deepStrictEqual(applied.structuredContent, { applied: 'cr-1' });
		} finally {
			await client.close();
		}
	});

	test('a form-only client gets an isError result carrying the message and link', async () => {
		const client = await connect(ctx, { elicitation: {} });
		try {
			const result = await client.callTool({ name: 'change_plan', arguments: { requestId: 'cr-2' } });
			strictEqual(result.isError, true);
			const payload = JSON.parse((result.content as Array<{ text: string }>)[0].text);
			strictEqual(payload.kind, 'url_elicitation_required');
			const { mode: _mode, ...entry } = expectedElicitation('cr-2');
			deepStrictEqual(payload.elicitations, [entry]);
		} finally {
			await client.close();
		}
	});
});

suite(
	'MCP application profile: URL elicitation, stateless with urlElicitation: error (#4678)',
	(ctx: ContextWithHarper) => {
		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH, {
				config: { mcp: { application: { mountPath: '/mcp', stateless: true, urlElicitation: 'error' } } },
				env: {},
			});
		});

		after(async () => {
			await teardownHarper(ctx);
		});

		test('sends -32042 although no session keeps the client capabilities', async () => {
			const client = await connect(ctx, { elicitation: { url: {} } });
			try {
				await assertElicitationRequired(client, 'cr-3');
			} finally {
				await client.close();
			}
		});
	}
);
