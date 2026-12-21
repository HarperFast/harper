// The name this node stamps on the rows its scheduler writes.
export class WhoAmI extends Resource {
	static loadAsInstance = false;
	get() {
		return { hostname: server.hostname };
	}
}
