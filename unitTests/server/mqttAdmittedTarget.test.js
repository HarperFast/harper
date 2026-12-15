const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { getSession } = require('#src/server/DurableSubscriptionsSession');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
require('#src/server/serverHelpers/serverUtilities');

const userNamed = (username) => ({ username, role: { permission: { super_user: true } } });
// a role that reads only some attributes has allowRead write a select, which makes its target shareable
const narrowedUser = (username) => ({
	username,
	role: {
		permission: {
			super_user: false,
			admitted_target: {
				tables: {
					AdmittedTargetTopic: {
						read: true,
						insert: false,
						update: false,
						delete: false,
						attribute_permissions: [
							{ attribute_name: 'id', read: true, insert: false, update: false },
							{ attribute_name: 'value', read: false, insert: false, update: false },
						],
					},
				},
			},
		},
	},
});

describe('MQTT subscriptions keeping their admitted target', function () {
	this.timeout(30_000);
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
	});

	it('share one admitted target between sessions on one topic whose role narrows what they read', async () => {
		const admitted = [];
		const Topic = table({
			table: 'AdmittedTargetTopic',
			database: 'admitted_target',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		class Recording extends Topic {
			static _referencesRelationship(target) {
				admitted.push(target);
				return super._referencesRelationship(target);
			}
		}
		Resources.resources.set('AdmittedTargetTopic', Recording, { mqtt: true });
		const sessions = [];
		try {
			for (const [index, [topic, qos, makeUser]] of [
				['t0', 0, narrowedUser],
				['t0', 1, narrowedUser],
				['t1', 0, narrowedUser],
				['t0', 0, userNamed],
				['t0', 0, userNamed],
			].entries()) {
				const session = await getSession({
					clientId: `admitted-target-${index}`,
					user: makeUser(`admitted-target-${index}`),
					clean: true,
				});
				sessions.push(session);
				session.setListener(() => true);
				await session.addSubscription({ topic: `AdmittedTargetTopic/${topic}`, qos, rh: 2 }, qos > 0);
			}
			assert.strictEqual(admitted.length, 5);
			assert.strictEqual(admitted[1], admitted[0], 'two narrowed sessions on one topic kept a target each');
			assert.ok(Object.isFrozen(admitted[0]));
			assert.strictEqual(admitted[0].id, 't0');
			assert.strictEqual(admitted[2].id, 't1');
			// with nothing narrowed, as for a topic distinct per connection, each subscription keeps its own copy
			assert.notStrictEqual(admitted[4], admitted[3]);
			assert.ok(!Object.isFrozen(admitted[3]));
		} finally {
			for (const session of sessions) session.disconnect(true);
			Resources.resources.delete('AdmittedTargetTopic');
		}
	});
});
