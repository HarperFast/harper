export class WhoAmI extends Resource {
	static loadAsInstance = false;
	get() {
		return { hostname: server.hostname };
	}
}
