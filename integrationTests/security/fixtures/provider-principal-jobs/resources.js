export class RunOperation extends Resource {
	static loadAsInstance = false;

	async post(target, { operation, authorize }) {
		return server.operation(operation, this.getContext(), authorize);
	}
}
