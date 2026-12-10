// The operations API refuses writes to the system database; the benchmark seeds hdb_analytics through this.
export class SeedAnalytics extends Resource {
	static loadAsInstance = false;
	async post(_target, records) {
		const table = databases.system.hdb_analytics;
		for (const record of records) await table.put(record);
		return { seeded: records.length };
	}
}
