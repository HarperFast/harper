// Answers the way Fabric's status-check component does: from get_status, on an HTTP worker.
export class AvailabilityProbe extends Resource {
	allowRead() {
		return true;
	}
	async get() {
		const record = await server.operation({ operation: 'get_status', id: 'availability' });
		return { status: record?.status, message: record?.message };
	}
}
