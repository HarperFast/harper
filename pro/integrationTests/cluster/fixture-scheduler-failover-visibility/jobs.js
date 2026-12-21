// Each run inserts a unique row tagged with the node that ran it, so a survivor's own writes can be read
// back through both the primary scan and the `node` index after the leader dies.
export async function recordTick() {
	await tables.FailoverTick.put({
		id: `${server.hostname}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		node: server.hostname,
	});
}
