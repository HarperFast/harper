export async function recordTick() {
	await tables.FailoverTick.put({
		id: `${server.hostname}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		node: server.hostname,
	});
}
