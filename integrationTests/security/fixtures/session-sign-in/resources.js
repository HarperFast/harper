import { Resource, server } from 'harper';

const describeSession = ({ user, session }) => ({ username: user?.username ?? null, cart: session?.cart ?? null });

const headers = { 'Set-Cookie': 'theme=dark; Path=/', 'Cache-Control': 'public, max-age=60' };
// one object for every request
const ANSWERS = {
	'/answer': { status: 200, headers: { ...headers }, body: 'done' },
	'/error': Object.assign(new Error('not now'), { statusCode: 409, headers: { ...headers } }),
	'/missing': { status: -1, headers: { ...headers } }, // as Harper answers itself when no handler does
};
server.http(
	async (request, next) => {
		const credentials = JSON.parse(request.headers.get('x-sign-in') ?? 'null');
		if (credentials) await request.login(credentials.username, credentials.password);
		const answer = ANSWERS[request.pathname];
		if (answer instanceof Error) throw answer;
		return answer ?? next(request);
	},
	{ after: 'authentication' }
);

export class Account extends Resource {
	static get(_target, context) {
		return describeSession(context);
	}
	static async post(_target, data, context) {
		const { signIn, username, password, cart } = await data;
		context.responseHeaders.append('Set-Cookie', 'theme=dark; Path=/');
		if (signIn === 'login') await context.login(username, password);
		// as a component does that has checked the user itself, such as an OAuth one
		else if (signIn === 'update') await context.session.update({ user: username });
		else await context.session.update({ cart });
		return describeSession(context);
	}
	static async *connect(_target, messages, context) {
		if (!messages) yield describeSession(context); // an event stream, whose response starts here at the latest
		for await (const { username, password } of messages ?? [context.headers.get('x-credentials')].map(JSON.parse)) {
			await context.login(username, password);
			yield describeSession(context);
		}
	}
}
