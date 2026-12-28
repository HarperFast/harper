'use strict';

const assert = require('node:assert');
const status = require('#src/server/status/index');

describe('server.status setRecord', function () {
	after(() => status.clear({ id: 'clone' }));

	it('stores a structured record under an id set_status refuses, and get_status returns it', async function () {
		await status.setRecord('clone', {
			status: 'Cloning',
			databases: { data: { state: 'restored', bytesReceived: 7 } },
		});
		const record = JSON.parse(JSON.stringify(await status.get({ id: 'clone' })));
		assert.equal(record.status, 'Cloning');
		assert.deepEqual(record.databases, { data: { state: 'restored', bytesReceived: 7 } });
		assert.throws(() => status.set({ id: 'clone', status: 'Complete' }));
	});
});
