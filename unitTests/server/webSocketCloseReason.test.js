const assert = require('node:assert');

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { toCloseReason } = require('#src/server/serverHelpers/webSocketCloseReason');

// `ws` throws a RangeError past 123 bytes, from inside a rejection handler where it would surface
// as an unhandled rejection (harper#2703).
const LIMIT = 123;

describe('toCloseReason', () => {
	it('passes a short reason through unchanged', () => {
		assert.strictEqual(toCloseReason('Login failed'), 'Login failed');
	});

	it('gives no reason for text that is not a string', () => {
		for (const text of [undefined, 409, { toString: () => 'x' }]) assert.strictEqual(toCloseReason(text), '');
	});

	it('passes a reason of exactly the limit through unchanged', () => {
		const exact = 'a'.repeat(LIMIT);
		assert.strictEqual(toCloseReason(exact), exact);
		assert.strictEqual(Buffer.byteLength(toCloseReason(exact), 'utf8'), LIMIT);
	});

	it('truncates a longer reason to the limit', () => {
		const long = 'a'.repeat(400);

		const reason = toCloseReason(long);

		assert.strictEqual(Buffer.byteLength(reason, 'utf8'), LIMIT);
		assert.ok(long.startsWith(reason));
	});

	it('never splits a multi-byte character', () => {
		// 'é' is 2 bytes, so a byte-wise cut at 123 would land mid-character
		const reason = toCloseReason('é'.repeat(200));

		assert.ok(Buffer.byteLength(reason, 'utf8') <= LIMIT);
		assert.ok(!reason.includes('�'), 'a replacement character means a code point was split');
		assert.strictEqual(reason, 'é'.repeat(61));
	});

	it('never splits a surrogate pair', () => {
		// each emoji is 4 bytes; 30 of them is 120, so the 31st must be dropped whole
		const reason = toCloseReason('😀'.repeat(50));

		assert.ok(Buffer.byteLength(reason, 'utf8') <= LIMIT);
		assert.strictEqual(reason, '😀'.repeat(30));
		assert.ok(!reason.includes('�'));
	});

	it('handles an absent or empty reason', () => {
		assert.strictEqual(toCloseReason(undefined), '');
		assert.strictEqual(toCloseReason(''), '');
	});

	it('bounds a very long message without scanning all of it', () => {
		const huge = 'x'.repeat(10_000_000);

		const reason = toCloseReason(huge);

		assert.strictEqual(Buffer.byteLength(reason, 'utf8'), LIMIT);
	});

	it('bounds a message an override controls, which is the reason this exists', () => {
		const overrideMessage = `SSO session expired: ${'detail '.repeat(100)}`;

		assert.ok(Buffer.byteLength(overrideMessage, 'utf8') > LIMIT, 'the fixture must exceed the limit');
		assert.ok(Buffer.byteLength(toCloseReason(overrideMessage), 'utf8') <= LIMIT);
	});
});

describe('closeReasonForError', () => {
	const { closeReasonForError } = require('#src/server/serverHelpers/webSocketCloseReason');
	const { ClientError, ServerError } = require('#src/utility/errors/hdbError');

	it('gives the class name and status text for an error not written for the client', () => {
		let systemError;
		try {
			require('node:fs').readFileSync('/srv/close-reason-test/private/settings.json');
		} catch (error) {
			systemError = error;
		}
		assert.strictEqual(closeReasonForError(systemError), 'Error: Internal Server Error');
		assert.strictEqual(
			closeReasonForError(new TypeError('x is undefined at /srv/app')),
			'TypeError: Internal Server Error'
		);
		const blobError = Object.assign(new Error('Blob file not found for /srv/blobs/1/2'), { statusCode: 404 });
		assert.strictEqual(closeReasonForError(blobError), 'Error: Not Found');
		assert.strictEqual(closeReasonForError(Object.assign(new Error('/srv/a'), { status: 410 })), 'Error: Gone');
		assert.strictEqual(
			closeReasonForError(new ServerError('Try later at /srv/a', 503)),
			'ServerError: Service Unavailable'
		);
	});

	it('keeps the message of a ClientError or an error that sets expose', () => {
		assert.strictEqual(closeReasonForError(new ClientError('Bad id')), 'ClientError: Bad id');
		assert.strictEqual(closeReasonForError(new ClientError('Gone for good', 410)), 'ClientError: Gone for good');
		assert.strictEqual(closeReasonForError(Object.assign(new Error('Shown'), { expose: true })), 'Error: Shown');
		assert.strictEqual(
			closeReasonForError(Object.assign(new ClientError('Hidden'), { expose: false })),
			'ClientError: Bad Request'
		);
	});

	it('uses Internal Server Error for a status outside 400-599', () => {
		assert.strictEqual(
			closeReasonForError(Object.assign(new Error('/srv/app'), { statusCode: 200 })),
			'Error: Internal Server Error'
		);
	});

	it('never throws, whatever was thrown', () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		assert.strictEqual(closeReasonForError(proxy), 'Error: Internal Server Error');
		assert.strictEqual(closeReasonForError('a string'), 'Error: Internal Server Error');
		assert.strictEqual(closeReasonForError(undefined), 'Error: Internal Server Error');
		assert.strictEqual(closeReasonForError(null), 'Error: Internal Server Error');
		assert.strictEqual(closeReasonForError({ toString: () => 42 }), 'Object: Internal Server Error');
		assert.strictEqual(closeReasonForError({ statusCode: Symbol('s') }), 'Object: Internal Server Error');
		const hidden = Object.defineProperty(new TypeError('x'), 'expose', {
			get() {
				throw new Error('unreadable');
			},
		});
		assert.strictEqual(closeReasonForError(hidden), 'TypeError: Internal Server Error');
		let reads = 0;
		const changingName = {
			constructor: {
				get name() {
					return reads++ ? Symbol('later') : 'Changing';
				},
			},
		};
		assert.strictEqual(closeReasonForError(changingName), 'Changing: Internal Server Error');
		assert.strictEqual(closeReasonForError(new (class extends Error {})('x')), 'Error: Internal Server Error');
	});
});
