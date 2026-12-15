// Endpoints the cluster record-lock tests drive. Every error keeps its statusCode so the test sees
// core's 423 / 503 / 409 as the HTTP status. Holds live in this worker's memory: at threads.count > 1 a
// LockWrite/LockRelease must reach the worker that served the LockHold, so take locks with LockOnce.
import { threadId } from 'node:worker_threads';

const holds = new Map();
let nextToken = 1;

// Runs on whichever http worker the ops API routes it to, and reports that thread, so a test can tell
// a non-owner worker served the lock (harper-pro#852).
server.registerOperation?.({
	name: 'lock_probe',
	execute: async function lockProbe(data) {
		const record = await tables.Counter.lock(data.id, { hold: true, lease: 5_000, timeout: 10_000 });
		await record.unlock();
		return { locked: true, threadId };
	},
});

function lockOptions(data) {
	const options = {};
	for (const key of ['lease', 'timeout', 'scope', 'hold']) if (data?.[key] !== undefined) options[key] = data[key];
	return options;
}

/**
 * POST { id, op?, scope? }: lock inside the request transaction, read, increment, save; released at
 * commit. An `op` is recorded in CounterIncrement in the same transaction, so a test can count the
 * increments that committed even when a response was lost.
 */
export class LockedIncrement extends Resource {
	async post(data) {
		const record = await tables.Counter.lock(data.id, lockOptions(data));
		const n = (record.getProperty('n') ?? 0) + 1;
		record.set('n', n);
		await record.save();
		if (data.op !== undefined) await tables.CounterIncrement.put(data.op, { id: data.op, counter: data.id });
		return { n };
	}
}

/** POST { database, table, id, timeout? }: LockedIncrement on a table this fixture does not declare. */
export class LockedIncrementIn extends Resource {
	async post(data) {
		const table = databases[data.database]?.[data.table];
		if (!table) throw Object.assign(new Error(`no table ${data.database}.${data.table}`), { statusCode: 404 });
		const record = await table.lock(data.id, lockOptions(data));
		const n = (record.getProperty('n') ?? 0) + 1;
		record.set('n', n);
		await record.save();
		return { n };
	}
}

/** POST { id, timeout?, lease?, scope? }: LockedIncrement on BigIntCounter with a decimal-string BigInt id. */
export class BigIntLockedIncrement extends Resource {
	async post(data) {
		const id = BigInt(data.id);
		const record = await tables.BigIntCounter.lock(id, lockOptions(data));
		const n = (record.getProperty('n') ?? 0) + 1;
		record.set('n', n);
		await record.save();
		return { n };
	}
}

/** POST { id, ifMatch, revision, workMs? }: an application's read-check-write under a cluster lock. */
export class LockedRevision extends Resource {
	async post(data) {
		const record = await tables.Counter.lock(data.id, lockOptions(data));
		if (data.workMs) await new Promise((resolve) => setTimeout(resolve, data.workMs));
		const current = record.getProperty('n');
		if (current !== data.ifMatch)
			throw Object.assign(new Error(`revision ${current} does not match ${data.ifMatch}`), { statusCode: 412 });
		record.set('n', data.revision);
		await record.save();
		return { n: data.revision };
	}
}

/** POST { id, timeout?, scope? }: take and release a lock within one request, so any worker can serve it. */
export class LockOnce extends Resource {
	async post(data) {
		await tables.Counter.lock(data.id, { ...lockOptions(data), hold: false });
		return { threadId };
	}
}

/** POST { id, lease?, timeout?, scope? }: take a held lock that outlives the request; answers a token. */
export class LockHold extends Resource {
	async post(data) {
		const record = await tables.Counter.lock(data.id, { ...lockOptions(data), hold: true });
		const token = `${threadId}:${nextToken++}`;
		holds.set(token, record);
		return { token, threadId, n: record.getProperty('n') ?? null };
	}
}

/** POST { token, n }: write through a held record; 409 from core once its lease has elapsed. */
export class LockWrite extends Resource {
	async post(data) {
		const record = holds.get(data.token);
		if (!record) throw Object.assign(new Error('unknown hold'), { statusCode: 404 });
		record.set('n', data.n);
		await record.save();
		return { n: data.n };
	}
}

/** POST { token }: release a hold; 409 when this worker does not hold the token (a retry may reach the holder). */
export class LockRelease extends Resource {
	async post(data) {
		const record = holds.get(data.token);
		if (!record) throw Object.assign(new Error(`worker ${threadId} does not hold ${data.token}`), { statusCode: 409 });
		holds.delete(data.token);
		await record.unlock();
		return { released: true, threadId };
	}
}

const gates = new Map();

// a test that fails before opening a gate must not leave the transaction staged for the rest of the suite
function waitForGate(id) {
	return new Promise((resolve, reject) => {
		const open = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			if (gates.get(id) === open) gates.delete(id);
			reject(Object.assign(new Error(`gate ${id} was never opened`), { statusCode: 504 }));
		}, 60_000);
		gates.set(id, open);
	});
}

/**
 * POST { id, n, lease?, afterSave? }: lock, wait for GateControl to open this id's gate, then write `n`. With
 * `afterSave`, write `n` first, which reserves the commit's log key, and wait before the commit instead.
 */
export class GatedLockedWrite extends Resource {
	async post(data) {
		const record = await tables.Counter.lock(data.id, lockOptions(data));
		if (!data.afterSave) await waitForGate(data.id);
		record.set('n', data.n);
		await record.save();
		if (data.afterSave) await waitForGate(data.id);
		return { n: data.n };
	}
}

/** POST { id, open? }: whether GatedLockedWrite holds this id's lock; `open: true` lets it continue. */
export class GateControl extends Resource {
	async post(data) {
		const open = gates.get(data.id);
		if (open && data.open) {
			gates.delete(data.id);
			open();
		}
		return { waiting: Boolean(open) };
	}
}

/** This node's own Counter entries in its local transaction log, in log (commit) order: id, log key and type. */
export class CounterLog extends Resource {
	async get() {
		const entries = [];
		for (const entry of tables.Counter.auditStore.getRange({ start: 1, log: 'local' })) {
			if (entry.tableId === tables.Counter.tableId)
				entries.push({ id: entry.recordId, key: entry.txnLogKey, type: entry.type });
		}
		return entries;
	}
}

/** The lock release entries in this node's Counter transaction log: type and local origin id (0 = self). */
export class LockControlEntries extends Resource {
	async get() {
		const entries = [];
		for (const entry of tables.Counter.auditStore.getRange({ start: 1 })) {
			if (entry.tableId !== tables.Counter.tableId) continue;
			if (entry.type === 'lockRelease') entries.push({ type: entry.type, nodeId: entry.nodeId ?? 0 });
		}
		return entries;
	}
}

/**
 * POST { databases }: per database, the peers with a clean and with a purged own-origin recovery report for its
 * current epoch (pro/replication/ownOriginRecovery.ts); null for a database without one.
 */
export class OwnOriginRecovery extends Resource {
	async post(data) {
		const state = {};
		for (const name of data.databases) {
			let dbisDB;
			for (const tableName in databases[name]) if ((dbisDB = databases[name][tableName]?.dbisDB)) break;
			const epoch = dbisDB?.getSync(Symbol.for('ownOriginRecovery'));
			if (typeof epoch?.after !== 'number' || typeof epoch.before !== 'number') {
				state[name] = null;
				continue;
			}
			const peersReporting = (kind) => {
				const prefix = Symbol.for(kind);
				const peers = [];
				for (const { key, value } of dbisDB.getRange({ start: [prefix], end: [prefix, Buffer.from([0xff])] }))
					if (value?.epoch === epoch.before) peers.push(key[1]);
				return peers;
			};
			state[name] = {
				finished: epoch.finished === true,
				requiredPeers: epoch.requiredPeers,
				clean: peersReporting('ownOriginRecovered'),
				purged: peersReporting('ownOriginPurged'),
			};
		}
		return state;
	}
}
