export class WhoAmI extends Resource {
	static loadAsInstance = false;
	allowRead() {
		return true;
	}
	get() {
		return { username: this.getContext()?.user?.username ?? null };
	}
}

export class Private extends Resource {
	allowRead(user) {
		return Boolean(user);
	}
	get() {
		return { username: this.getContext().user.username };
	}
}

// The sign-in example from docs/reference/resources/resource-api.md.
export class SignIn extends Resource {
	static async post(_target, data, context) {
		const { username, password } = (await data) ?? {};
		try {
			await context.login(username, password);
		} catch {
			return new Response('Invalid credentials', { status: 403 });
		}
		return new Response('Logged in', { status: 200 });
	}
}
