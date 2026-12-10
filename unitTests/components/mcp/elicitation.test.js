const assert = require('node:assert');
const {
	McpError,
	UrlElicitationRequiredError: SdkUrlElicitationRequiredError,
	JSONRPCErrorResponseSchema,
	CallToolResultSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const {
	UrlElicitationRequiredError,
	URL_ELICITATION_REQUIRED_CODE,
	normalizeUrlElicitations,
	isUrlElicitationRequired,
	readUrlElicitationRequired,
	clientSupportsUrlElicitation,
	urlElicitationDelivery,
	urlElicitationErrorObject,
	urlElicitationFallbackResult,
	auditedElicitations,
} = require('#src/components/mcp/elicitation');
const { ClientError } = require('#src/utility/errors/hdbError');

const CONFIRM = {
	elicitationId: 'cr-1',
	url: 'https://studio.example.com/confirm?request=cr-1',
	message: 'Confirm the new plan',
};

describe('mcp/elicitation (#4678)', () => {
	describe('UrlElicitationRequiredError', () => {
		it('takes one elicitation or a list, and defaults its message as the MCP SDK does', () => {
			const one = new UrlElicitationRequiredError(CONFIRM);
			assert.deepEqual(one.elicitations, [CONFIRM]);
			assert.equal(one.message, 'URL elicitation required');
			assert.ok(one instanceof ClientError);
			assert.equal(one.statusCode, 403);
			assert.equal(one.constructor.name, 'UrlElicitationRequiredError');

			const second = { elicitationId: 'pay-1', url: 'https://pay.example.com/method', message: 'Add a card' };
			const two = new UrlElicitationRequiredError([CONFIRM, second], 'Two steps first');
			assert.deepEqual(two.elicitations, [CONFIRM, second]);
			assert.equal(two.message, 'Two steps first');
			assert.equal(new UrlElicitationRequiredError([CONFIRM, second]).message, 'URL elicitations required');
		});

		it('keeps frozen copies, so changing the input afterwards changes nothing', () => {
			const input = { ...CONFIRM };
			const error = new UrlElicitationRequiredError(input);
			input.url = 'https://elsewhere.example.com/';
			assert.equal(error.elicitations[0].url, CONFIRM.url);
			assert.ok(Object.isFrozen(error.elicitations));
			assert.ok(Object.isFrozen(error.elicitations[0]));
		});

		it('refuses an empty message', () => {
			assert.throws(() => new UrlElicitationRequiredError(CONFIRM, ''), TypeError);
			assert.throws(() => new UrlElicitationRequiredError(CONFIRM, 42), TypeError);
		});
	});

	describe('normalizeUrlElicitations', () => {
		const refused = [
			['an empty list', [], /at least one/],
			['a non-object entry', ['https://x.example.com'], /elicitations\[0\] must be an object/],
			['a hole in a sparse list', Object.assign(new Array(2), { 0: CONFIRM }), /elicitations\[1\] must be an object/],
			['a missing elicitationId', { ...CONFIRM, elicitationId: undefined }, /elicitationId must be a non-empty string/],
			['an empty elicitationId', { ...CONFIRM, elicitationId: '' }, /elicitationId/],
			['a numeric elicitationId', { ...CONFIRM, elicitationId: 7 }, /elicitationId/],
			['a repeated elicitationId', [CONFIRM, { ...CONFIRM }], /elicitations\[1\]\.elicitationId repeats 'cr-1'/],
			['a missing message', { ...CONFIRM, message: undefined }, /message must be a non-empty string/],
			['an empty message', { ...CONFIRM, message: '' }, /message/],
			['a relative URL', { ...CONFIRM, url: '/confirm' }, /absolute https URL/],
			['an http URL off loopback', { ...CONFIRM, url: 'http://studio.example.com/confirm' }, /absolute https URL/],
			['a javascript: URL', { ...CONFIRM, url: 'javascript:alert(1)' }, /absolute https URL/],
			['a data: URL', { ...CONFIRM, url: 'data:text/html,hi' }, /absolute https URL/],
			['a URL with credentials', { ...CONFIRM, url: 'https://user:pw@studio.example.com/' }, /credentials/],
			['a URL with a username only', { ...CONFIRM, url: 'https://user@studio.example.com/' }, /credentials/],
			['a URL with a newline', { ...CONFIRM, url: 'https://evil.example\n.com/' }, /printable ASCII/],
			['a URL with a space', { ...CONFIRM, url: ' https://studio.example.com/' }, /printable ASCII/],
			['a URL with a tab', { ...CONFIRM, url: 'https://studio.example.com/\tx' }, /printable ASCII/],
			[
				'a URL with a no-break space',
				{ ...CONFIRM, url: 'https://studio.example.com/confirm\u00a0x' },
				/printable ASCII/,
			],
			[
				'a URL with a bidi override',
				{ ...CONFIRM, url: 'https://studio.example.com/\u202egpj.exe' },
				/printable ASCII/,
			],
			['a URL with a raw Unicode host', { ...CONFIRM, url: 'https://bücher.example/' }, /printable ASCII/],
			['a non-string URL', { ...CONFIRM, url: new URL('https://studio.example.com/') }, /absolute https URL/],
			[
				'a URL without // after the scheme',
				{ ...CONFIRM, url: 'https:studio.example.com/confirm' },
				/absolute https URL/,
			],
			[
				'a URL with an empty authority',
				{ ...CONFIRM, url: 'https:///studio.example.com/confirm' },
				/absolute https URL/,
			],
			['a shortened loopback address', { ...CONFIRM, url: 'http://127.1/confirm' }, /canonical/],
			['a hex loopback address', { ...CONFIRM, url: 'http://0x7f.0.0.1/confirm' }, /canonical/],
			['a percent-encoded host', { ...CONFIRM, url: 'https://studio%2Eexample.com/confirm' }, /canonical/],
			['a trailing-dot loopback address', { ...CONFIRM, url: 'http://127.0.0.1./confirm' }, /canonical/],
			['a padded port', { ...CONFIRM, url: 'https://studio.example.com:0443/confirm' }, /canonical/],
			['an explicit default port', { ...CONFIRM, url: 'https://studio.example.com:443/confirm' }, /canonical/],
			['a URL with backslashes for slashes', { ...CONFIRM, url: 'https:\\\\evil.example/' }, /backslash/],
			[
				'a URL with a backslash before @',
				{ ...CONFIRM, url: 'https://studio.example.com\\@evil.example/' },
				/backslash/,
			],
			[
				'a URL over 2,048 characters',
				{ ...CONFIRM, url: `https://studio.example.com/${'a'.repeat(2030)}` },
				/at most 2048/,
			],
		];
		for (const [label, input, pattern] of refused) {
			it(`refuses ${label}`, () => {
				assert.throws(
					() => normalizeUrlElicitations(input),
					(error) => {
						assert.ok(error instanceof TypeError, String(error));
						assert.match(error.message, pattern);
						return true;
					}
				);
			});
		}

		it('accepts https anywhere and http only for a loopback host, keeping the URL exactly as given', () => {
			for (const url of [
				'https://studio.example.com/confirm?request=cr-1#top',
				'https://studio.example.com',
				'http://localhost:9926/confirm',
				'http://127.0.0.1/confirm',
				'http://[::1]:8080/',
				'HTTPS://studio.example.com/confirm',
				'https://Studio.Example.com:8443/confirm?x=1',
				'https://studio.example.com#top',
			]) {
				const [entry] = normalizeUrlElicitations({ ...CONFIRM, url });
				assert.equal(entry.url, url);
			}
		});
	});

	describe('recognizing a thrown elicitation', () => {
		const brand = Symbol.for('harper.mcp.urlElicitationRequired');

		it('recognizes the class and an error from another copy of the module, and nothing else', () => {
			assert.equal(isUrlElicitationRequired(new UrlElicitationRequiredError(CONFIRM)), true);
			const foreign = Object.assign(new Error('from another copy'), { [brand]: true, elicitations: [CONFIRM] });
			assert.equal(isUrlElicitationRequired(foreign), true);
			assert.deepEqual(readUrlElicitationRequired(foreign), {
				ok: true,
				message: 'from another copy',
				elicitations: [CONFIRM],
			});
			for (const other of [
				new Error('x'),
				new ClientError('x'),
				null,
				undefined,
				'string',
				{ elicitations: [CONFIRM] },
			]) {
				assert.equal(isUrlElicitationRequired(other), false);
				assert.equal(readUrlElicitationRequired(other), undefined);
			}
		});

		it('validates again, so a list replaced after construction is refused', () => {
			const error = new UrlElicitationRequiredError(CONFIRM);
			error.elicitations = [{ ...CONFIRM, url: 'javascript:alert(1)' }];
			const read = readUrlElicitationRequired(error);
			assert.equal(read.ok, false);
			assert.match(read.problem, /absolute https URL/);
		});

		it('survives a hostile thrown value', () => {
			const revoked = Proxy.revocable({}, {});
			revoked.revoke();
			assert.equal(isUrlElicitationRequired(revoked.proxy), false);
			const throwing = Object.defineProperty({ [brand]: true }, 'elicitations', {
				get() {
					throw new Error('getter exploded');
				},
			});
			assert.deepEqual(readUrlElicitationRequired(throwing), { ok: false, problem: 'getter exploded' });
		});
	});

	describe('clientSupportsUrlElicitation', () => {
		it('reads only an object elicitation.url as URL mode; an empty elicitation is form mode only', () => {
			for (const [capabilities, url] of [
				[undefined, false],
				[{}, false],
				[{ sampling: {} }, false],
				[{ elicitation: {} }, false],
				[{ elicitation: { form: {} } }, false],
				[{ elicitation: true }, false],
				[{ elicitation: { url: 'false' } }, false],
				[{ elicitation: { url: 1 } }, false],
				[{ elicitation: { url: null } }, false],
				[{ elicitation: { url: [] } }, false],
				[{ elicitation: { url: {} } }, true],
				[{ elicitation: { form: {}, url: {} } }, true],
			]) {
				assert.equal(clientSupportsUrlElicitation(capabilities), url, JSON.stringify(capabilities));
			}
		});
	});

	describe('urlElicitationDelivery', () => {
		const urlClient = { elicitation: { url: {} } };
		const formClient = { elicitation: {} };

		it('stateful: the declared capability decides, whether the setting is auto or error', () => {
			for (const setting of [undefined, 'auto', 'error', 'unrecognized']) {
				assert.equal(urlElicitationDelivery(setting, false, urlClient), 'error', String(setting));
				assert.equal(urlElicitationDelivery(setting, false, formClient), 'result', String(setting));
				assert.equal(urlElicitationDelivery(setting, false, undefined), 'result', String(setting));
			}
		});

		it('stateless: the result unless the setting is error, since no capabilities are kept', () => {
			for (const setting of [undefined, 'auto', 'unrecognized']) {
				assert.equal(urlElicitationDelivery(setting, true, undefined), 'result', String(setting));
			}
			assert.equal(urlElicitationDelivery('error', true, undefined), 'error');
		});

		it('result always sends the result', () => {
			for (const stateless of [false, true]) {
				for (const capabilities of [urlClient, formClient, undefined]) {
					assert.equal(urlElicitationDelivery('result', stateless, capabilities), 'result');
				}
			}
		});
	});

	describe('wire shapes', () => {
		const second = { elicitationId: 'pay-1', url: 'http://localhost:9926/pay', message: 'Add a card' };

		it('builds the 2025-11-25 -32042 error, which the MCP SDK reads as UrlElicitationRequiredError', () => {
			const error = urlElicitationErrorObject('Confirm first', [CONFIRM, second]);
			assert.equal(URL_ELICITATION_REQUIRED_CODE, -32042);
			assert.deepEqual(error, {
				code: -32042,
				message: 'Confirm first',
				data: {
					elicitations: [
						{ mode: 'url', ...CONFIRM },
						{ mode: 'url', ...second },
					],
				},
			});
			JSONRPCErrorResponseSchema.parse({ jsonrpc: '2.0', id: 1, error });
			const parsed = McpError.fromError(error.code, error.message, error.data);
			assert.ok(parsed instanceof SdkUrlElicitationRequiredError);
			assert.deepEqual(parsed.elicitations, error.data.elicitations);
		});

		it('builds a fallback that is a valid isError CallToolResult carrying each link', () => {
			const result = urlElicitationFallbackResult('confirm_plan', 'Confirm first', [CONFIRM, second]);
			CallToolResultSchema.parse(result);
			assert.equal(result.isError, true);
			assert.equal(result.structuredContent, undefined);
			const payload = JSON.parse(result.content[0].text);
			assert.equal(payload.kind, 'url_elicitation_required');
			assert.equal(payload.tool, 'confirm_plan');
			assert.equal(payload.message, 'Confirm first');
			assert.match(payload.nextStep, /open it in their browser/);
			assert.match(payload.nextStep, /Call this tool again/);
			assert.deepEqual(payload.elicitations, [CONFIRM, second]);
		});

		it('audits each URL without its query string or fragment', () => {
			assert.deepEqual(
				auditedElicitations([
					CONFIRM,
					{ ...second, url: 'http://localhost:9926/pay?token=abc#frag' },
					{ ...second, elicitationId: 'bare', url: 'https://studio.example.com' },
				]),
				[
					{ elicitationId: 'cr-1', url: 'https://studio.example.com/confirm' },
					{ elicitationId: 'pay-1', url: 'http://localhost:9926/pay' },
					{ elicitationId: 'bare', url: 'https://studio.example.com/' },
				]
			);
		});
	});
});
