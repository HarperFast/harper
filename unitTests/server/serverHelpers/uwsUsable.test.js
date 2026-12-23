const assert = require('node:assert');
const { uwsUsable } = require('#src/server/serverHelpers/uwsServer');

describe('uwsUsable', () => {
	it('keeps HTTP on Node when the native addon does not load, deciding once per thread', () => {
		let loads = 0;
		const missing = () => {
			loads++;
			throw new Error('@harperfast/harper-test-target is not installed');
		};
		assert.strictEqual(uwsUsable(missing), false);
		assert.strictEqual(uwsUsable(missing), false);
		assert.strictEqual(loads, 1);
	});

	it('serves through uWS when the native addon loads', () => {
		assert.strictEqual(
			uwsUsable(() => ({})),
			true
		);
	});
});
