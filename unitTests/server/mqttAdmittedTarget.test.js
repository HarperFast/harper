const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { getSession } = require('#src/server/DurableSubscriptionsSession');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
require('#src/server/serverHelpers/serverUtilities');

const userNamed = (username) => ({ username, role: { permission: { super_user: true } } });

// Re-authorization keeps the target each subscription was admitted with; an MQTT fan-out admits the same one many times.
describe('MQTT subscriptions keeping their admitted target', function () {
	this.timeout(30_000);
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
	});

	it('share one admitted target between sessions subscribed to the same topic', async () => {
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
		for (const [index, [topic, qos]] of [
			['t0', 0],
			['t0', 1],
			['t1', 0],
		].entries()) {
			const session = await getSession({
				clientId: `admitted-target-${index}`,
				user: userNamed(`admitted-target-${index}`),
				clean: true,
			});
			session.setListener(() => true);
			await session.addSubscription({ topic: `AdmittedTargetTopic/${topic}`, qos, rh: 2 }, qos > 0);
			sessions.push(session);
		}
		try {
			assert.strictEqual(admitted.length, 3);
			assert.strictEqual(admitted[1], admitted[0], 'two sessions on one topic kept a target each');
			assert.ok(Object.isFrozen(admitted[0]));
			assert.strictEqual(admitted[0].id, 't0');
			assert.strictEqual(admitted[2].id, 't1');
		} finally {
			for (const session of sessions) session.disconnect(true);
		}
	});
});
