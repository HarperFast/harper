/**
 * Carries Harper's request into a legacy Fastify route reached through `fastify.inject()` (the uWS
 * transport's delegation). On Node, the Fastify app receives the IncomingMessage Harper already
 * authenticated, with `baseRequest`/`user` set on it; an injected request is built by
 * light-my-request from headers alone, and a header is something a client can send. So the Harper
 * request travels in an AsyncLocalStorage store around the inject() call, which a client cannot
 * set, and the app's first hook copies it onto the injected request.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

interface InjectedRequest {
	baseRequest: { ip?: string; user?: unknown };
	claimed: boolean;
}

const injectedRequests = new AsyncLocalStorage<InjectedRequest>();

/**
 * Runs `inject` with `baseRequest` as its Harper request. `fastify.inject()` returns light-my-request's
 * lazy thenable, which dispatches into Fastify only when its `then()` is called, so that call is made
 * here, inside the store's scope.
 */
export function injectWithBaseRequest<T>(
	baseRequest: InjectedRequest['baseRequest'],
	inject: () => PromiseLike<T>
): Promise<T> {
	return injectedRequests.run(
		{ baseRequest, claimed: false },
		() => new Promise<T>((resolve, reject) => inject().then(resolve, reject))
	);
}

/**
 * Gives the request a Fastify app received through {@link injectWithBaseRequest} what the Node path
 * gives it: `raw.baseRequest`, `raw.user` when Harper resolved one, and the client's address. Called
 * from the app's first `onRequest` hook, so the injected request takes it before anything it runs can
 * inject again, and only once, so such an inject does not inherit its principal.
 */
export function adoptInjectedBaseRequest(raw: any): void {
	if (!raw?._lightMyRequest || raw.baseRequest !== undefined) return;
	const injected = injectedRequests.getStore();
	if (!injected || injected.claimed) return;
	const { baseRequest } = injected;
	injected.claimed = true;
	raw.baseRequest = baseRequest;
	if (baseRequest.user) raw.user = baseRequest.user;
	// light-my-request reports 127.0.0.1 for an address it was not given, and loopback is trusted
	if (raw.socket) raw.socket.remoteAddress = baseRequest.ip || undefined;
}
