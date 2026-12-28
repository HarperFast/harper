// Application code that runs an operation as the caller, with whatever `authorize` the test names.
export class RunOperation extends Resource {
	static loadAsInstance = false;

	allowCreate() {
		return true;
	}

	async post(target, { operation, authorize }) {
		return server.operation(operation, this.getContext(), authorize);
	}
}
