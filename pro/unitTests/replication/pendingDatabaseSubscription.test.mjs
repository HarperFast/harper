import assert from 'node:assert';
import {
	activeDatabaseSubscription,
	cachedDatabaseSubscription,
	createPendingDatabaseSubscription,
	databaseSubscriptionClosed,
	expirePendingDatabaseSubscription,
	registeredDatabaseSubscription,
	resolveSendSubscriptionSetup,
	retireClosedDatabaseSubscriptions,
	retireDatabaseSubscription,
	subscriptionForConnection,
	subscriptionForDatabase,
} from '#src/pro/replication/replicationConnection';

const SETUP_TIMEOUT = 5;

function whenAllSettled(promises, timeout = 100) {
	return Promise.race([
		Promise.all(promises).then(() => 'settled'),
		new Promise((resolve) => setTimeout(() => resolve('pending'), timeout)),
	]);
}

describe('expirePendingDatabaseSubscription', () => {
	it('settles a pending placeholder and unregisters it', async () => {
		const subscriptions = new Map();
		const placeholder = createPendingDatabaseSubscription('db1', subscriptions);

		assert.strictEqual(expirePendingDatabaseSubscription('db1', placeholder, subscriptions), true);

		assert.strictEqual(subscriptions.has('db1'), false);
		assert.strictEqual(await placeholder, undefined);
	});

	it('leaves a placeholder that has been superseded in the map', async () => {
		const subscriptions = new Map();
		const placeholder = createPendingDatabaseSubscription('db1', subscriptions);
		const registered = { send() {} };
		subscriptions.set('db1', registered);

		assert.strictEqual(expirePendingDatabaseSubscription('db1', placeholder, subscriptions), false);

		assert.strictEqual(subscriptions.get('db1'), registered);
		assert.strictEqual(await whenAllSettled([placeholder], 20), 'pending');
	});

	it('ignores a subscription that is not a placeholder', () => {
		const registered = { send() {} };
		const subscriptions = new Map([['db1', registered]]);

		assert.strictEqual(expirePendingDatabaseSubscription('db1', registered, subscriptions), false);
		assert.strictEqual(expirePendingDatabaseSubscription('db1', undefined, subscriptions), false);
		assert.strictEqual(subscriptions.get('db1'), registered);
	});

	it('lets a late Replicator.subscribe() resolve a fresh placeholder after an expiry', async () => {
		const subscriptions = new Map();
		expirePendingDatabaseSubscription('db1', createPendingDatabaseSubscription('db1', subscriptions), subscriptions);

		const replacement = createPendingDatabaseSubscription('db1', subscriptions);
		const registered = { send() {} };
		replacement.ready(registered);

		assert.strictEqual(await replacement, registered);
	});
});

describe('activeDatabaseSubscription', () => {
	it('hides a retired placeholder and passes anything else through', () => {
		const subscriptions = new Map();
		const placeholder = createPendingDatabaseSubscription('db1', subscriptions);
		assert.strictEqual(activeDatabaseSubscription(placeholder), placeholder);

		expirePendingDatabaseSubscription('db1', placeholder, subscriptions);

		assert.strictEqual(activeDatabaseSubscription(placeholder), undefined);
		assert.strictEqual(activeDatabaseSubscription(undefined), undefined);
		const registered = { send() {} };
		assert.strictEqual(activeDatabaseSubscription(registered), registered);
	});

	it('lets a connection that cached the retired placeholder converge on a late registration', async () => {
		const subscriptions = new Map();
		const connection = { subscription: createPendingDatabaseSubscription('db1', subscriptions) };
		const sibling = { subscription: connection.subscription };

		expirePendingDatabaseSubscription('db1', connection.subscription, subscriptions);
		assert.strictEqual(await connection.subscription, undefined);

		const registered = { send() {} };
		subscriptions.set('db1', registered);

		for (const holder of [connection, sibling]) {
			assert.strictEqual(subscriptionForConnection(holder.subscription, 'db1', subscriptions), registered);
		}
		assert.strictEqual(subscriptions.get('db1'), registered);
	});
});

describe('subscriptionForDatabase', () => {
	it('returns the registered subscription without re-registering', () => {
		const registered = { send() {} };
		const subscriptions = new Map([['db1', registered]]);

		assert.strictEqual(subscriptionForDatabase('db1', subscriptions), registered);
		assert.strictEqual(subscriptions.get('db1'), registered);
	});

	it('never installs a placeholder over a registration that landed after an expiry', async () => {
		const subscriptions = new Map();
		const retired = createPendingDatabaseSubscription('db1', subscriptions);
		expirePendingDatabaseSubscription('db1', retired, subscriptions);
		const registered = { send() {} };
		subscriptions.set('db1', registered);

		assert.strictEqual(subscriptionForConnection(retired, 'db1', subscriptions), registered);
		assert.strictEqual(subscriptions.get('db1'), registered);
	});

	it('registers a fresh placeholder when nothing is registered', async () => {
		const subscriptions = new Map();
		const placeholder = subscriptionForDatabase('db1', subscriptions);

		assert.strictEqual(subscriptions.get('db1'), placeholder);
		const registered = { send() {} };
		placeholder.ready(registered);
		assert.strictEqual(await placeholder, registered);
	});
});

describe('persistent setup mismatch', () => {
	it('does not accumulate waiters on one retained promise across retries', async () => {
		const subscriptions = new Map();
		const placeholders = [];
		const failures = [];

		for (let retry = 0; retry < 5; retry++) {
			const placeholder = subscriptions.get('db1') ?? createPendingDatabaseSubscription('db1', subscriptions);
			placeholders.push(placeholder);
			const resolved = await resolveSendSubscriptionSetup(undefined, placeholder, SETUP_TIMEOUT, (gate, reason) => {
				failures.push([gate, reason]);
				expirePendingDatabaseSubscription('db1', placeholder, subscriptions);
			});
			assert.strictEqual(resolved, undefined);
		}

		assert.strictEqual(failures.length, 5);
		assert.deepStrictEqual(failures[0], ['database', 'timeout']);
		assert.strictEqual(new Set(placeholders).size, 5);
		assert.strictEqual(subscriptions.has('db1'), false);
		assert.strictEqual(await whenAllSettled(placeholders), 'settled');
	});
});

describe('a subscription whose stores closed', () => {
	const registered = (status, legacy = false) => {
		const auditStore = legacy ? { status } : { rootStore: { status } };
		const subscription = { auditStore, send() {}, closes: 0 };
		subscription.close = () => subscription.closes++;
		return subscription;
	};

	it('is closed once its audit root or dbis store reports closing or closed, including a legacy root with no rootStore', () => {
		assert.strictEqual(databaseSubscriptionClosed(registered('open')), false);
		assert.strictEqual(databaseSubscriptionClosed(registered('closing')), true);
		assert.strictEqual(databaseSubscriptionClosed(registered('closed')), true);
		assert.strictEqual(databaseSubscriptionClosed(registered('closed', true)), true);
		assert.strictEqual(databaseSubscriptionClosed(registered('open', true)), false);
		const dbisClosedFirst = { auditStore: { rootStore: { status: 'open' } }, dbisDB: { status: 'closed' }, send() {} };
		assert.strictEqual(databaseSubscriptionClosed(dbisClosedFirst), true, 'a close shuts dbisDB before the root');
		assert.strictEqual(databaseSubscriptionClosed({ send() {} }), false);
		assert.strictEqual(databaseSubscriptionClosed(undefined), false);
		assert.strictEqual(databaseSubscriptionClosed(createPendingDatabaseSubscription('db1', new Map())), false);
	});

	it('is retired once: marked and unregistered before its queue closes', () => {
		const subscription = registered('closed');
		const subscriptions = new Map([['db1', subscription]]);
		const seenAtClose = [];
		subscription.close = () => {
			subscription.closes++;
			seenAtClose.push(subscription.retired, subscriptions.has('db1'));
		};

		retireDatabaseSubscription('db1', subscription, subscriptions);
		retireDatabaseSubscription('db1', subscription, subscriptions);

		assert.strictEqual(subscription.closes, 1);
		assert.deepStrictEqual(seenAtClose, [true, false]);
		assert.strictEqual(activeDatabaseSubscription(subscription), undefined);
	});

	it('does not throw, and stays retired, when its queue close throws', () => {
		const subscription = registered('closed');
		const subscriptions = new Map([['db1', subscription]]);
		subscription.close = () => {
			throw new Error('close listener failed');
		};

		retireDatabaseSubscription('db1', subscription, subscriptions);

		assert.strictEqual(subscription.retired, true);
		assert.strictEqual(subscriptions.has('db1'), false);
	});

	it('leaves a replacement registered under its name alone', () => {
		const stale = registered('closed');
		const replacement = registered('open');
		const subscriptions = new Map([['db1', replacement]]);

		retireDatabaseSubscription('db1', stale, subscriptions);

		assert.strictEqual(subscriptions.get('db1'), replacement);
		assert.strictEqual(stale.closes, 1);
	});

	it('is swept out of the registry without touching open subscriptions or placeholders', () => {
		const subscriptions = new Map();
		const open = registered('open');
		const closed = registered('closed');
		subscriptions.set('open', open);
		subscriptions.set('closed', closed);
		const placeholder = createPendingDatabaseSubscription('pending', subscriptions);

		retireClosedDatabaseSubscriptions(subscriptions);

		assert.deepStrictEqual([...subscriptions.keys()], ['open', 'pending']);
		assert.strictEqual(subscriptions.get('pending'), placeholder);
		assert.strictEqual(closed.retired, true);
		assert.strictEqual(open.retired, undefined);
	});

	it('is not reused by a connection that cached it, which re-derives from the registry', () => {
		const cached = registered('closed');
		const replacement = registered('open');
		const subscriptions = new Map([['db1', cached]]);

		assert.strictEqual(cachedDatabaseSubscription(cached, 'db1', subscriptions), undefined);
		assert.strictEqual(cached.retired, true);
		assert.strictEqual(subscriptions.has('db1'), false);
		subscriptions.set('db1', replacement);
		assert.strictEqual(subscriptionForConnection(registered('closed'), 'db1', subscriptions), replacement);
		assert.strictEqual(cachedDatabaseSubscription(replacement, 'db1', subscriptions), replacement);
	});

	it('is not reached through a settled placeholder a connection was built with', () => {
		const subscriptions = new Map();
		const placeholder = createPendingDatabaseSubscription('db1', subscriptions);
		const first = registered('open');
		subscriptions.set('db1', first);
		placeholder.ready(first);
		const replacement = registered('open');
		retireDatabaseSubscription('db1', first, subscriptions);
		subscriptions.set('db1', replacement);

		assert.strictEqual(cachedDatabaseSubscription(placeholder, 'db1', subscriptions), undefined);
		assert.strictEqual(subscriptionForConnection(placeholder, 'db1', subscriptions), replacement);
	});

	it('is never returned by a lookup, which registers a placeholder in its place', () => {
		const closed = registered('closed');
		const subscriptions = new Map([['db1', closed]]);

		assert.strictEqual(registeredDatabaseSubscription('db1', subscriptions), undefined);
		assert.strictEqual(closed.retired, true);
		const alsoClosed = registered('closed');
		subscriptions.set('db1', alsoClosed);
		const placeholder = subscriptionForDatabase('db1', subscriptions);
		assert.ok(placeholder.then);
		assert.strictEqual(alsoClosed.retired, true);
		assert.strictEqual(subscriptions.get('db1'), placeholder);
	});
});
