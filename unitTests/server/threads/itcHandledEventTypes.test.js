'use strict';

const assert = require('node:assert');
const { SERVER_HANDLED_EVENT_TYPES } = require('#src/server/threads/itc');
const serverHandlers = require('#src/server/itc/serverHandlers');

describe('ITC handled event types', () => {
	it('lists exactly the event types the server handler table handles', () => {
		assert.deepStrictEqual([...SERVER_HANDLED_EVENT_TYPES].sort(), Object.keys(serverHandlers.default).sort());
	});
});
