const assert = require('node:assert');
const { waitFor } = require('../waitFor.js');
const { setupTestDBPath } = require('../testUtils.js');
const { table } = require('#src/resources/databases');
const { Resources } = require('#src/resources/Resources');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { handleApplication } = require('#src/server/REST');
const { Headers } = require('#src/server/serverHelpers/Headers');
require('#src/server/serverHelpers/serverUtilities');

async function bodyOf(response) {
	if (typeof response.body === 'string' || Buffer.isBuffer(response.body)) return response.body.toString();
	if (!response.body) return '';
	const chunks = [];
	for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString();
}

describe('An HTTP PUT by an insert-only role whose record is created after it was authorized', () => {
	const insertOnly = {
		role: {
			permission: {
				test: { tables: { RestPresenceRace: { read: true, insert: true, update: false, delete: false } } },
			},
		},
	};
	let Row, handler, gate, reached;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		Row = table({
			table: 'RestPresenceRace',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }],
		});
		// held after authorization, so the hold is not a class policy
		class Gated extends Row {
			put(record, target) {
				reached = true;
				return gate.then(() => super.put(record, target));
			}
		}
		const resources = new Resources();
		resources.set('Gated', Gated, { rest: true });
		handleApplication({
			resources,
			options: { getAll: () => ({ webSocket: false }) },
			routeFor: () => ({ urlPath: '/presence-race' }),
			server: { http: (listener) => (handler = listener) },
		});
	});
	const request = (method, url, data) => {
		const headers = {};
		const request = { method, url, user: insertOnly, headers: new Headers(headers), data };
		request.headers.asObject = headers;
		return handler(request, () => ({ status: 404 }));
	};

	it('answers 409, keeps the concurrent record, and takes later requests as usual', async () => {
		let open;
		gate = new Promise((resolve) => (open = resolve));
		reached = false;
		const pending = request('PUT', '/Gated/raced', { id: 'raced', title: 'insert-only' });
		let response;
		try {
			await waitFor(() => reached, { message: 'the PUT never reached its hold' });
			await Row.put('raced', { title: 'concurrent' });
		} finally {
			open();
			response = await pending;
		}
		assert.strictEqual(response.status, 409, await bodyOf(response));
		assert.strictEqual((await Row.get('raced')).title, 'concurrent');

		gate = Promise.resolve();
		const replacing = await request('PUT', '/Gated/raced', { id: 'raced', title: 'insert-only' });
		assert.strictEqual(replacing.status, 403, await bodyOf(replacing));
		const creating = await request('PUT', '/Gated/fresh', { id: 'fresh', title: 'insert-only' });
		assert.ok(creating.status < 300, await bodyOf(creating));
		assert.strictEqual((await Row.get('fresh')).title, 'insert-only');
	});
});
