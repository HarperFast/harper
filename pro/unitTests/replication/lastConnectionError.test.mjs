import assert from 'node:assert';
import { describeLastConnectionError } from '#src/pro/replication/clusterStatus';

const NOW = 1_700_000_000_000;
const truth = (errorCode, errorTime = NOW) => ({ connected: false, state: 0, lastLiveness: 0, errorCode, errorTime });

describe('describeLastConnectionError', () => {
	it('reports nothing for a link that never recorded an error', () => {
		assert.strictEqual(describeLastConnectionError(truth(undefined, 0), undefined), undefined);
	});

	it('falls back to the mirror for a link that never opened, so the shared status was never stamped', () => {
		assert.deepStrictEqual(
			describeLastConnectionError(truth(undefined, 0), {
				code: 1006,
				reason: 'the certificate provided by wss://peer was refused (CERT_HAS_EXPIRED)',
				at: NOW,
			}),
			{
				code: 1006,
				time: new Date(NOW).toUTCString(),
				reason: 'the certificate provided by wss://peer was refused (CERT_HAS_EXPIRED)',
			}
		);
	});

	it('attaches the mirrored reason when it describes the same close', () => {
		assert.deepStrictEqual(describeLastConnectionError(truth(1008), { code: 1008, reason: 'Unauthorized' }), {
			code: 1008,
			time: new Date(NOW).toUTCString(),
			reason: 'Unauthorized',
		});
	});

	it('drops a reason recorded for a different close', () => {
		assert.deepStrictEqual(describeLastConnectionError(truth(1006), { code: 1008, reason: 'Unauthorized' }), {
			code: 1006,
			time: new Date(NOW).toUTCString(),
		});
	});

	it('keeps the code when the mirror has no reason or no record at all', () => {
		const expected = { code: 100001, time: new Date(NOW).toUTCString() };
		assert.deepStrictEqual(describeLastConnectionError(truth(100001), { code: 100001 }), expected);
		assert.deepStrictEqual(describeLastConnectionError(truth(100001), undefined), expected);
	});
});
