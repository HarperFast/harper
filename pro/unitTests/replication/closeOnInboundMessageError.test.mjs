/**
 * Coverage for `closeOnInboundMessageError` — the inbound-handler error path in `replicateOverWS`.
 *
 * An error escaping `onWSMessage` used to be logged and swallowed, silently dropping the rest of
 * the failed frame while later frames kept applying and confirming higher sequence ids — a
 * permanent, undetected gap (harper-pro#440, epic #430 Theme B). These tests pin the recovery
 * contract: inbound processing is latched off BEFORE the socket close (frames already queued on
 * the messageProcessing chain must not commit past the hole), and the close is a transient
 * 1011 (no `intentional` flag) so the normal retry path reconnects and resumes from the durable
 * cursor.
 */

import assert from 'node:assert';
import { expect } from 'chai';
import sinon from 'sinon';
import {
	closeOnInboundMessageError,
	copyFailureText,
	shouldCloseOnRecordDecodeFailure,
} from '#src/pro/replication/replicationConnection';

describe('copyFailureText', () => {
	it('is one bounded line', () => {
		assert.equal(copyFailureText(new Error('line one\n  line two')), 'line one line two');
		assert.equal(copyFailureText(new Error('x'.repeat(1000))).length, 500);
	});

	it('reads a thrown non-Error', () => {
		assert.equal(copyFailureText('refused'), 'refused');
		assert.equal(copyFailureText(undefined), 'undefined');
	});

	it('does not throw on an error whose message cannot be read: this runs on the close path', () => {
		const hostile = {
			get message() {
				throw new Error('no');
			},
		};
		assert.equal(copyFailureText(hostile), 'an error whose message could not be read');
	});
});

describe('closeOnInboundMessageError', () => {
	it('reports the failure, after latching inbound closed and before closing the socket', () => {
		const order = [];
		const error = new Error('boom');
		closeOnInboundMessageError(error, {
			connectionId: 7,
			logger: { error: () => {} },
			markInboundClosed: () => order.push('latched'),
			close: () => order.push('closed'),
			reportFailure: (reported) => order.push(reported === error ? 'reported' : 'wrong error'),
		});
		assert.deepEqual(order, ['latched', 'reported', 'closed']);
	});

	it('latches inbound processing off before closing the socket', () => {
		const markInboundClosed = sinon.spy();
		const close = sinon.spy();

		closeOnInboundMessageError(new Error('boom'), {
			connectionId: 7,
			logger: { error: sinon.spy() },
			markInboundClosed,
			close,
		});

		expect(markInboundClosed.calledOnce).to.equal(true);
		expect(close.calledOnce).to.equal(true);
		expect(markInboundClosed.calledBefore(close)).to.equal(true);
	});

	it('closes with 1011 (internal error, transient — reconnect path)', () => {
		const close = sinon.spy();

		closeOnInboundMessageError(new Error('boom'), {
			connectionId: 7,
			logger: {},
			markInboundClosed: () => {},
			close,
		});

		const [code, reason] = close.firstCall.args;
		expect(code).to.equal(1011);
		expect(reason).to.be.a('string').and.to.have.length.greaterThan(0);
	});

	it('logs the original error with the connection id', () => {
		const error = new Error('malformed frame');
		const logError = sinon.spy();

		closeOnInboundMessageError(error, {
			connectionId: 'conn-42',
			logger: { error: logError },
			markInboundClosed: () => {},
			close: () => {},
		});

		expect(logError.calledOnce).to.equal(true);
		expect(logError.firstCall.args[0]).to.equal('conn-42');
		expect(logError.firstCall.args).to.include(error);
	});

	it('still closes when the logger has no error level (optional chaining)', () => {
		const close = sinon.spy();

		closeOnInboundMessageError(new Error('boom'), {
			connectionId: 7,
			logger: {},
			markInboundClosed: () => {},
			close,
		});

		expect(close.calledOnce).to.equal(true);
	});

	it('still closes when the logger itself is missing — the log must never prevent the close', () => {
		const close = sinon.spy();

		closeOnInboundMessageError(new Error('boom'), {
			connectionId: 7,
			logger: undefined,
			markInboundClosed: () => {},
			close,
		});

		expect(close.calledOnce).to.equal(true);
	});
});

describe('shouldCloseOnRecordDecodeFailure', () => {
	// Pins the close-vs-skip disposition for a per-record value-decode failure (harper-pro#440):
	// a resolved tableDecoder means the bytes are a real record whose structures forked from the
	// sender's, so the inner catch in onWSMessage latches the error to re-throw onto
	// closeOnInboundMessageError's close-and-reconnect path instead of skipping past it.
	it('a resolved tableDecoder latches for close (structure-fork class — must not skip past it)', () => {
		const tableDecoder = { name: 'dog', decoder: {} };

		expect(shouldCloseOnRecordDecodeFailure(tableDecoder)).to.equal(true);
	});

	it('an unresolved tableDecoder (unknown tableId) skips — transient schema propagation, not a fork', () => {
		expect(shouldCloseOnRecordDecodeFailure(undefined)).to.equal(false);
	});
});
