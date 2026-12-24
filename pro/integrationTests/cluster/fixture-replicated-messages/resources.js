export class RouteState extends Resource {
	static loadAsInstance = false;
	post(target, data) {
		const auditStore = databases.data.Message.auditStore;
		const nodeLogs = auditStore.loadLogs();
		const peerId = nodeLogs.indexOf(auditStore.logByName.get(data.peer));
		const row = databases.data.Message.dbisDB.getSync([Symbol.for('seq'), peerId]);
		const own = row?.nodes?.find((node) => node.id === peerId);
		return {
			seqId: row?.seqId ?? null,
			closedFloor: own?.closedFloor ?? null,
			originGeneration: own?.originGeneration ?? null,
			fullCoverage: own?.fullCoverage ?? null,
			certifiedFrom: own?.certifiedFrom ?? null,
		};
	}
}

export class OwnOriginEpoch extends Resource {
	static loadAsInstance = false;
	post() {
		return databases.data.Message.dbisDB.getSync(Symbol.for('ownOriginRecovery')) ?? {};
	}
}

export class LoggedMessages extends Resource {
	static loadAsInstance = false;
	post(target, data) {
		const Message = databases.data.Message;
		const counts = {};
		Message.auditStore.loadLogs();
		// getRange would create a peer log it does not find
		if (!data.own && !Message.auditStore.logByName.has(data.peer)) return counts;
		for (const entry of Message.auditStore.getRange({ start: 1, log: data.own ? 'local' : data.peer })) {
			if (entry.type !== 'message' || entry.tableId !== Message.tableId || entry.recordId !== data.topic) continue;
			counts[entry.version] = (counts[entry.version] ?? 0) + 1;
		}
		return counts;
	}
}

export class Publish extends Resource {
	static loadAsInstance = false;
	async post(target, data) {
		for (const n of data.ns) {
			const message = { n };
			if (data.blob) message.payload = createBlob(Buffer.alloc(64 * 1024, n % 256));
			await databases.data.Message.publish(data.topic, message);
		}
		return { published: data.ns };
	}
}
