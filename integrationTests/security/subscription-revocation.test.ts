/**
 * Continuous re-authorization for live subscriptions (HarperFast/harper#1414).
 *
 * Subscribe-time authorization is a point-in-time check — once an SSE/WS/MQTT stream is open it
 * keeps delivering even if the principal later loses access or its bearer token expires. These
 * tests open a live subscription and assert delivery STOPS after:
 *   1. the user's permission is revoked (drop_user) — event-driven via the user-change broadcast,
 *   2. an in-place role-permission edit (alter_role) removes the read grant — same event-driven path
 *      but revokes via the ROLE rather than the user record, and
 *   3. the bearer token the subscription was opened with expires — terminated by the expiry timer, and
 *   4. an MQTT connection authenticated before drop_user SUBSCRIBEs after it — rejected at registration, and
 *   5. the user is dropped, or the token expires, while a resource's own stream (an async generator, or a Node or
 *      web stream sent as the response body) is waiting for its next value.
 *
 * The periodic pass is configured longer than the suite, so every revocation here comes from a targeted
 * recheck (or the expiry timer), never from a sweep that would mask a targeting defect.
 *
 * Each trigger is exercised on at least two transports (SSE/WS/MQTT) so the fix is verified at the
 * shared re-auth registry, not one protocol's wiring:
 *   drop_user     -> SSE, MQTT (also a SUBSCRIBE after it on an older connection)
 *   alter_role    -> WS,  MQTT
 *   token expiry  -> SSE, WS
 * A persistent oracle subscription (never revoked) runs for the whole suite and is checked after
 * every new-trigger test to rule out a global delivery stall masquerading as a targeted revocation.
 *
 * Re-authorization is table/RBAC-level (matching how the subscription was granted); there is no
 * per-record evaluation.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';

import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import WebSocket from 'ws';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, '../fixtures/subscription-revocation');
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

const ROLE = 'subrevoke_role';
// A dedicated role for the alter_role tests, which strip its read grant in place and restore it —
// keeping it separate from ROLE avoids any cross-test ordering dependency on the other users' access.
const ROLE_ALTER = 'subrevoke_role_alter';
const ALICE = { username: 'subrevoke_alice', password: 'Alice-pw-1414!' };
const BOB = { username: 'subrevoke_bob', password: 'Bobby-pw-1414!' };
const CAROL = { username: 'subrevoke_carol', password: 'Carol-pw-1414!' }; // drop_user / MQTT
const DAVE = { username: 'subrevoke_dave', password: 'Davey-pw-1414!' }; // token expiry / WS
const EVE = { username: 'subrevoke_eve', password: 'Evelyn-pw-1414!' }; // alter_role / WS
const FRANK = { username: 'subrevoke_frank', password: 'Franky-pw-1414!' }; // alter_role / MQTT
const OBS = { username: 'subrevoke_obs', password: 'Observ-pw-1414!' }; // never revoked — global-stall oracle
const HEIDI = { username: 'subrevoke_heidi', password: 'Heidi1-pw-1414!' }; // drop_user / a resource's own streams
const IVAN = { username: 'subrevoke_ivan', password: 'Ivan12-pw-1414!' }; // token expiry / a resource's own streams
const GRACE = { username: 'subrevoke_grace', password: 'Gracie-pw-1414!' }; // drop_user between CONNECT and SUBSCRIBE

/** An open SSE stream that records how many record events have arrived. */
interface SseStream {
	count: () => number;
	ended: () => boolean;
	status: () => number;
	close: () => void;
}

// Returns synchronously — Harper flushes SSE headers on the first delivered event, so we must not
// block on the response callback before producing a write. Handlers are attached when the response
// begins; the caller seeds writes after a short settle so the subscription is established first.
function openSse(restURL: string, path: string, headers: Record<string, string>): SseStream {
	const url = new URL(restURL);
	let events = 0;
	let ended = false;
	let status = 0;
	const req = httpRequest(
		{
			protocol: url.protocol,
			hostname: url.hostname,
			port: url.port,
			method: 'GET',
			path,
			headers: { Accept: 'text/event-stream', ...headers },
		},
		(res) => {
			status = res.statusCode ?? 0;
			res.setEncoding('utf8');
			res.on('data', (chunk: string) => {
				// Count SSE data lines carrying a record payload (one per delivered event).
				for (const line of chunk.split('\n')) {
					if (line.startsWith('data:') && line.slice(5).trim().length > 0) events++;
				}
			});
			res.on('end', () => (ended = true));
			res.on('close', () => (ended = true));
		}
	);
	req.on('error', () => (ended = true));
	req.end();
	return { count: () => events, ended: () => ended, status: () => status, close: () => req.destroy() };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 6000, intervalMs = 50): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleepMs(intervalMs);
	}
	return predicate();
}

/** An open WS subscription that records incoming frames. */
interface WsSub {
	frames: string[];
	closed: boolean;
	terminate: () => void;
}

function openWs(wsBase: string, path: string, authHeader: string): Promise<WsSub> {
	const frames: string[] = [];
	const ws = new WebSocket(`${wsBase}${path}`, { headers: { Authorization: authHeader }, rejectUnauthorized: false });
	const sub: WsSub = {
		frames,
		closed: false,
		terminate: () => {
			try {
				ws.terminate();
			} catch {
				/* ignore */
			}
		},
	};
	ws.on('message', (d: Buffer) => frames.push(d.toString()));
	ws.on('close', () => (sub.closed = true));
	ws.on('error', () => {});
	return new Promise<WsSub>((resolveP) => {
		const timer = setTimeout(() => {
			ws.off('open', onOpenOrError);
			ws.off('error', onOpenOrError);
			resolveP(sub);
		}, 8000);
		const onOpenOrError = () => {
			clearTimeout(timer);
			resolveP(sub);
		};
		ws.once('open', onOpenOrError);
		ws.once('error', onOpenOrError);
	});
}

function mqttConnect(
	url: string,
	user: Pick<IClientOptions, 'username' | 'password' | 'wsOptions'>,
	clientId: string
): Promise<MqttClient> {
	const opts: IClientOptions = {
		protocolVersion: 5,
		reconnectPeriod: 0,
		connectTimeout: 8000,
		clean: true,
		rejectUnauthorized: false, // parity with openWs: tolerate self-signed TLS if the harness serves wss
		...user,
		clientId,
	};
	return new Promise((resolveP, reject) => {
		const mqttClient = mqtt.connect(url, opts);
		const onError = (err: Error) => {
			mqttClient.removeListener('connect', onConnect);
			mqttClient.end(true);
			reject(err);
		};
		const onConnect = () => {
			mqttClient.removeListener('error', onError);
			mqttClient.on('error', () => {});
			resolveP(mqttClient);
		};
		mqttClient.once('error', onError);
		mqttClient.once('connect', onConnect);
	});
}

function endQuiet(mqttClient: MqttClient | undefined): Promise<void> {
	return new Promise((resolveP) => {
		if (!mqttClient) return resolveP();
		mqttClient.end(true, {}, () => resolveP());
	});
}

suite('Live subscription re-authorization (#1414)', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	let client: ReturnType<typeof createApiClient>;
	let restURL = '';
	let wsBase = '';
	let mqttURL = '';
	let seq = 0;
	let obsStream: SseStream;
	const wsSubs = new Set<WsSub>();
	const mqttClients = new Set<MqttClient>();

	const insert = (record: Record<string, unknown>) =>
		client
			.req()
			.send({ operation: 'insert', schema: 'data', table: 'Owned', records: [record] })
			.expect(200);

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: {},
			env: {
				AUTHENTICATION_AUTHORIZELOCAL: 'false',
				// No periodic pass during the suite: revocation must come from targeted rechecks and the expiry timer.
				HARPER_SUBSCRIPTION_REAUTH_INTERVAL_MS: '600000',
			},
		});
		client = createApiClient(ctx.harper);
		restURL = ctx.harper.httpURL;
		wsBase = restURL.replace(/^http/, 'ws'); // http→ws, https→wss
		mqttURL = `${wsBase}/mqtt`;

		// Wait for the route.
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			try {
				const probe = await client.reqRest('/Owned/').timeout(3_000);
				if (probe.status !== 404) break;
			} catch {
				/* not ready */
			}
			await sleep(200);
		}

		const readPermission = (read: boolean) => ({
			super_user: false,
			data: { tables: { Owned: { read, insert: false, update: false, delete: false, attribute_permissions: [] } } },
		});
		await client
			.req()
			.send({ operation: 'add_role', role: ROLE, permission: readPermission(true) })
			.expect(200);
		await client
			.req()
			.send({ operation: 'add_role', role: ROLE_ALTER, permission: readPermission(true) })
			.expect(200);
		for (const u of [ALICE, BOB, CAROL]) {
			await client
				.req()
				.send({ operation: 'add_user', role: ROLE, username: u.username, password: u.password, active: true })
				.expect(200);
		}
		for (const u of [DAVE, OBS, GRACE, HEIDI, IVAN]) {
			await client
				.req()
				.send({ operation: 'add_user', role: ROLE, username: u.username, password: u.password, active: true })
				.expect(200);
		}
		for (const u of [EVE, FRANK]) {
			await client
				.req()
				.send({ operation: 'add_user', role: ROLE_ALTER, username: u.username, password: u.password, active: true })
				.expect(200);
		}

		// Persistent oracle — opened once here, stays live across every trigger test. Since it is
		// never revoked, continued delivery after each trigger proves that trigger targeted only the
		// revoked principal rather than stalling delivery for everyone.
		const obsHeaders = { Authorization: 'Basic ' + Buffer.from(`${OBS.username}:${OBS.password}`).toString('base64') };
		obsStream = openSse(restURL, '/Owned/', obsHeaders);
		await sleep(500);
	});

	after(async () => {
		try {
			obsStream?.close();
		} catch {
			/* ignore */
		}
		for (const s of wsSubs) s.terminate();
		for (const c of mqttClients) await endQuiet(c).catch(() => {});
		await teardownHarper(ctx);
	});

	// Checked after every new-trigger test to rule out a global delivery stall.
	async function assertOracleAlive(tag: string): Promise<void> {
		const before = obsStream.count();
		await insert({ id: `r-${seq++}`, value: tag });
		const delivered = await waitFor(() => obsStream.count() > before, 6000);
		ok(delivered, `ORACLE STALL: the always-authorized oracle subscription stopped receiving writes during "${tag}"`);
	}

	test('permission loss (drop_user) terminates an active subscription', async () => {
		const headers = { Authorization: 'Basic ' + Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64') };
		const stream = openSse(restURL, '/Owned/', headers);
		try {
			await sleep(800); // let the subscription establish
			// Baseline: a write while authorized is delivered.
			await insert({ id: `r-${seq++}`, value: 'before' });
			await sleep(1000);
			ok(stream.status() === 0 || stream.status() === 200, `unexpected SSE status ${stream.status()}`);
			const afterFirst = stream.count();
			ok(afterFirst >= 1, `expected delivery while authorized, saw ${afterFirst} events`);

			// Revoke access mid-stream. drop_user broadcasts a user-change → a recheck of that user.
			await client.req().send({ operation: 'drop_user', username: ALICE.username }).expect(200);
			await sleep(2000);

			// A write after revocation must NOT be delivered.
			const beforeRevokeProbe = stream.count();
			await insert({ id: `r-${seq++}`, value: 'after-revoke' });
			await sleep(1500);
			strictEqual(
				stream.count(),
				beforeRevokeProbe,
				`subscription kept delivering after drop_user (got ${stream.count() - beforeRevokeProbe} extra events)`
			);
		} finally {
			stream.close();
		}
	});

	test('bearer token expiry terminates an active subscription', async () => {
		// Issue a short-lived operation token for Bob (independent of the dropped Alice).
		const tokenResp = await client.req().send({
			operation: 'create_authentication_tokens',
			username: BOB.username,
			password: BOB.password,
			expires_in: 3,
		});
		strictEqual(tokenResp.status, 200, `token issue failed: ${tokenResp.status} ${tokenResp.text}`);
		const token = tokenResp.body?.operation_token;
		ok(token, 'expected an operation_token');

		const stream = openSse(restURL, '/Owned/', { Authorization: `Bearer ${token}` });
		try {
			await sleep(800); // let the subscription establish
			await insert({ id: `r-${seq++}`, value: 'token-before' });
			await sleep(1000);
			ok(stream.count() >= 1, `expected delivery while token valid, saw ${stream.count()}`);

			// Wait past token expiry (3s); the expiry timer fires at exp.
			await sleep(4000);
			const probe = stream.count();
			await insert({ id: `r-${seq++}`, value: 'token-after' });
			await sleep(1500);
			strictEqual(
				stream.count(),
				probe,
				`subscription kept delivering after token expiry (${stream.count() - probe} extra)`
			);
		} finally {
			stream.close();
		}
	});

	test('permission loss (drop_user) terminates an active MQTT connection', async () => {
		const mqttClient = await mqttConnect(mqttURL, CAROL, 'subrevoke-drop-mqtt');
		mqttClients.add(mqttClient);
		const msgs: string[] = [];
		mqttClient.on('message', (_t, payload) => msgs.push(payload.toString()));
		await new Promise<void>((res, rej) =>
			mqttClient.subscribe('Owned/#', { qos: 1 }, (err) => (err ? rej(err) : res()))
		);

		await insert({ id: `r-${seq++}`, value: 'mqtt-drop-pre' });
		const gotPre = await waitFor(() => msgs.length >= 1, 6000);
		ok(gotPre, 'positive control failed — MQTT subscription never delivered while authorized');

		await client.req().send({ operation: 'drop_user', username: CAROL.username }).expect(200);
		await sleep(2000); // match the SSE drop_user window; give the user-change broadcast / targeted recheck time to land under CI load

		const preCount = msgs.length;
		await insert({ id: `r-${seq++}`, value: 'mqtt-drop-post' });
		await sleep(1500);
		await assertOracleAlive('mqtt-drop-oracle');
		strictEqual(
			msgs.length,
			preCount,
			`MQTT connection kept delivering after drop_user (connected=${mqttClient.connected})`
		);
	});

	test('a SUBSCRIBE after drop_user on a connection authenticated before it delivers nothing', async () => {
		const mqttClient = await mqttConnect(mqttURL, GRACE, 'subrevoke-stale-mqtt');
		mqttClients.add(mqttClient);
		const msgs: string[] = [];
		mqttClient.on('message', (_t, payload) => msgs.push(payload.toString()));

		await client.req().send({ operation: 'drop_user', username: GRACE.username }).expect(200);
		// the user-change notification lands before this connection registers anything
		await sleep(1000);
		const granted = await new Promise<number | undefined>((res) =>
			mqttClient.subscribe('Owned/#', { qos: 1 }, (err, grants) => res(err ? 128 : grants?.[0]?.qos))
		);

		await insert({ id: `r-${seq++}`, value: 'mqtt-stale-post' });
		await sleep(1500);
		await assertOracleAlive('mqtt-stale-oracle');
		strictEqual(msgs.length, 0, `a SUBSCRIBE by the dropped user delivered (granted qos ${granted})`);
		ok(granted === undefined || granted >= 128, `the SUBSCRIBE was granted qos ${granted}`);
	});

	test('alter_role (removing read in place) terminates an active WS subscription', async () => {
		const auth = 'Basic ' + Buffer.from(`${EVE.username}:${EVE.password}`).toString('base64');
		const sub = await openWs(wsBase, '/Owned/', auth);
		wsSubs.add(sub);

		await insert({ id: `r-${seq++}`, value: 'ws-alter-pre' });
		const gotPre = await waitFor(() => sub.frames.length >= 1, 6000);
		ok(gotPre, 'positive control failed — WS subscription never delivered while authorized');

		try {
			await client
				.req()
				.send({
					operation: 'alter_role',
					id: ROLE_ALTER,
					permission: {
						super_user: false,
						data: {
							tables: {
								Owned: { read: false, insert: false, update: false, delete: false, attribute_permissions: [] },
							},
						},
					},
				})
				.expect(200);
			await sleep(2000); // match the SSE drop_user window; give the user-change broadcast / targeted recheck time to land under CI load

			const preCount = sub.frames.length;
			await insert({ id: `r-${seq++}`, value: 'ws-alter-post' });
			await sleep(1500);
			await assertOracleAlive('ws-alter-oracle');
			strictEqual(
				sub.frames.length,
				preCount,
				`WS subscription kept delivering after alter_role removed read (closed=${sub.closed})`
			);
		} finally {
			// Restore ROLE_ALTER's read grant so it doesn't bleed into the MQTT alter_role test.
			await client
				.req()
				.send({
					operation: 'alter_role',
					id: ROLE_ALTER,
					permission: {
						super_user: false,
						data: {
							tables: { Owned: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] } },
						},
					},
				})
				.catch(() => {});
		}
	});

	test('alter_role (removing read in place) terminates an active MQTT connection', async () => {
		const mqttClient = await mqttConnect(mqttURL, FRANK, 'subrevoke-alter-mqtt');
		mqttClients.add(mqttClient);
		const msgs: string[] = [];
		mqttClient.on('message', (_t, payload) => msgs.push(payload.toString()));
		await new Promise<void>((res, rej) =>
			mqttClient.subscribe('Owned/#', { qos: 1 }, (err) => (err ? rej(err) : res()))
		);

		await insert({ id: `r-${seq++}`, value: 'mqtt-alter-pre' });
		const gotPre = await waitFor(() => msgs.length >= 1, 6000);
		ok(gotPre, 'positive control failed — MQTT subscription never delivered while authorized');

		try {
			await client
				.req()
				.send({
					operation: 'alter_role',
					id: ROLE_ALTER,
					permission: {
						super_user: false,
						data: {
							tables: {
								Owned: { read: false, insert: false, update: false, delete: false, attribute_permissions: [] },
							},
						},
					},
				})
				.expect(200);
			await sleep(2000); // match the SSE drop_user window; give the user-change broadcast / targeted recheck time to land under CI load

			const preCount = msgs.length;
			await insert({ id: `r-${seq++}`, value: 'mqtt-alter-post' });
			await sleep(1500);
			await assertOracleAlive('mqtt-alter-oracle');
			strictEqual(
				msgs.length,
				preCount,
				`MQTT connection kept delivering after alter_role removed read (connected=${mqttClient.connected})`
			);
		} finally {
			await client
				.req()
				.send({
					operation: 'alter_role',
					id: ROLE_ALTER,
					permission: {
						super_user: false,
						data: {
							tables: { Owned: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] } },
						},
					},
				})
				.catch(() => {});
		}
	});

	test('bearer token expiry terminates an active WS subscription', async () => {
		const tokenResp = await client.req().send({
			operation: 'create_authentication_tokens',
			username: DAVE.username,
			password: DAVE.password,
			expires_in: 3,
		});
		strictEqual(tokenResp.status, 200, `token issue failed: ${tokenResp.status} ${tokenResp.text}`);
		const token = tokenResp.body?.operation_token;
		ok(token, 'expected an operation_token');

		const sub = await openWs(wsBase, '/Owned/', `Bearer ${token}`);
		wsSubs.add(sub);

		await insert({ id: `r-${seq++}`, value: 'ws-token-pre' });
		const gotPre = await waitFor(() => sub.frames.length >= 1, 6000);
		ok(gotPre, 'positive control failed — WS subscription never delivered while token valid');

		// Wait past token expiry (3s); the expiry timer fires at exp.
		await sleep(4200);
		const preCount = sub.frames.length;
		await insert({ id: `r-${seq++}`, value: 'ws-token-post' });
		await sleep(1500);
		await assertOracleAlive('ws-token-oracle');
		strictEqual(
			sub.frames.length,
			preCount,
			`WS subscription kept delivering after bearer token expired (closed=${sub.closed})`
		);
	});

	async function openTickers(authorization: string, clientId: string) {
		const headers = { Authorization: authorization };
		const events = openSse(restURL, '/Ticker/tick', headers);
		const nodeBody = openSse(restURL, '/TickerBody/tick', headers);
		const webBody = openSse(restURL, '/TickerResponse/tick', headers);
		const streams = [events, nodeBody, webBody];
		let messages = 0;
		const [mqttClient, ws] = await Promise.all([
			mqttConnect(mqttURL, { wsOptions: { headers } }, clientId).then(async (mqttClient) => {
				mqttClients.add(mqttClient);
				mqttClient.on('message', () => messages++);
				const unanswered = sleep(8000).then(() => Promise.reject(new Error('no SUBACK')));
				await Promise.race([mqttClient.subscribeAsync('Ticker/tick', { qos: 1 }), unanswered]);
				return mqttClient;
			}),
			openWs(wsBase, '/Ticker/tick', authorization).then((ws) => {
				wsSubs.add(ws);
				return ws;
			}),
		]);
		return {
			counts: () => ({
				mqtt: messages,
				ws: ws.frames.length,
				sse: events.count(),
				nodeBody: nodeBody.count(),
				webBody: webBody.count(),
			}),
			closed: () => ws.closed && streams.every((stream) => stream.ended()),
			close: () => {
				ws.terminate();
				for (const stream of streams) stream.close();
				return endQuiet(mqttClient);
			},
		};
	}

	/** `open` comes after the observer's streams, as a token's time is running once it is made. */
	async function assertTickersEnd(open: () => ReturnType<typeof openTickers>, end?: () => Promise<unknown>) {
		const observer = await openTickers(
			'Basic ' + Buffer.from(`${OBS.username}:${OBS.password}`).toString('base64'),
			`subrevoke-ticker-observer-${seq++}`
		);
		let tickers: Awaited<ReturnType<typeof openTickers>> | undefined;
		try {
			tickers = await open();
			const { counts, closed } = tickers;
			const delivering = (counts: Record<string, number>) => Object.values(counts).every((count) => count >= 2);
			ok(
				await waitFor(() => delivering(counts()) && delivering(observer.counts())),
				`positive control failed: ${JSON.stringify(counts())}`
			);
			await end?.();
			ok(await waitFor(closed, 25_000), 'a WebSocket or event stream was left open');
			const atEnd = counts();
			const observed = observer.counts();
			await sleep(1000);
			deepStrictEqual(counts(), atEnd, 'delivery went on');
			for (const [transport, count] of Object.entries(observer.counts()))
				ok(count > observed[transport as keyof typeof observed], `the other user's ${transport} stream stopped too`);
		} finally {
			await Promise.all([tickers?.close(), observer.close()]);
		}
	}

	test("permission loss (drop_user) ends a resource's own streams", async () => {
		const authorization = 'Basic ' + Buffer.from(`${HEIDI.username}:${HEIDI.password}`).toString('base64');
		await assertTickersEnd(
			() => openTickers(authorization, 'subrevoke-ticker-drop'),
			() => client.req().send({ operation: 'drop_user', username: HEIDI.username }).expect(200)
		);
	});

	test("bearer token expiry ends a resource's own streams", async () => {
		await assertTickersEnd(async () => {
			const { body } = await client
				.req()
				.send({
					operation: 'create_authentication_tokens',
					username: IVAN.username,
					password: IVAN.password,
					expires_in: 20,
				})
				.expect(200);
			return openTickers(`Bearer ${body.operation_token}`, 'subrevoke-ticker-token');
		});
	});

	test('a client that disconnects lets go of a stream that is still waiting', async () => {
		const authorization = 'Basic ' + Buffer.from(`${OBS.username}:${OBS.password}`).toString('base64');
		const releases = async () => {
			const response = await fetch(new URL('/Held/any', restURL), {
				headers: { authorization, accept: 'application/json' },
			});
			return (await response.json()).released;
		};
		const events = openSse(restURL, '/Held/any', { Authorization: authorization });
		const ws = await openWs(wsBase, '/Held/any', authorization);
		wsSubs.add(ws);
		const disconnects = [() => events.close(), () => ws.terminate()];
		try {
			ok(
				await waitFor(() => events.count() === 1 && ws.frames.length === 1),
				`no event was delivered (${events.status()}, ${ws.frames.length})`
			);
			for (const [before, disconnect] of disconnects.entries()) {
				strictEqual(await releases(), before);
				disconnect();
				const deadline = Date.now() + 6000;
				while ((await releases()) === before && Date.now() < deadline) await sleep(50);
				strictEqual(await releases(), before + 1);
			}
		} finally {
			for (const disconnect of disconnects) disconnect();
		}
	});

	test('a scoped-token subscription survives rechecks and terminates at token expiry', async () => {
		// A scoped token's attribution username is not a real hdb_user, so the recheck must use the
		// token's embedded role — not re-resolve by name. Read is granted via the operations allowlist
		// plus the same table read the other tests use.
		const tokenResp = await client.req().send({
			operation: 'create_authentication_tokens',
			username: 'scoped_collider',
			role: {
				permission: {
					operations: ['read_only'],
					data: {
						tables: {
							Owned: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] },
						},
					},
				},
			},
			// Long enough that the multi-step recheck phase below (add_role + add_user + recheck +
			// delivery probe, up to ~8s) completes well before expiry, so the survives-recheck
			// assertion never races the expiry timer.
			expires_in: 20,
		});
		strictEqual(tokenResp.status, 200, `scoped token issue failed: ${tokenResp.status} ${tokenResp.text}`);
		const token = tokenResp.body?.operation_token;
		const mintedAt = Date.now();
		ok(token, 'expected a scoped operation_token');
		strictEqual(tokenResp.body?.refresh_token, undefined, 'scoped token must not carry a refresh token');

		const stream = openSse(restURL, '/Owned/', { Authorization: `Bearer ${token}` });
		try {
			await sleep(800); // let the subscription establish
			const before = stream.count();
			await insert({ id: `r-${seq++}`, value: 'scoped-before' });
			ok(
				await waitFor(() => stream.count() > before, 6000),
				`expected delivery while scoped token valid, saw ${stream.count()}`
			);

			// Now create a REAL user colliding with the token's attribution name, holding a role with
			// NO read on Owned. This both triggers a recheck of that username and sets up the substitution trap:
			// if the recheck re-resolved the scoped principal by name it would adopt this user's
			// (no-read) permissions and terminate the subscription. Continued delivery proves the
			// embedded scoped role — not the colliding hdb_user — governs the recheck.
			await client
				.req()
				.send({ operation: 'add_role', role: 'scoped_collider_role', permission: { super_user: false } })
				.expect(200);
			await client
				.req()
				.send({
					operation: 'add_user',
					role: 'scoped_collider_role',
					username: 'scoped_collider',
					password: 'Collide-pw-1414!',
					active: true,
				})
				.expect(200);
			await sleep(1500);
			const afterRecheck = stream.count();
			await insert({ id: `r-${seq++}`, value: 'scoped-after-recheck' });
			ok(
				await waitFor(() => stream.count() > afterRecheck, 5000),
				'scoped subscription was wrongly re-resolved to the colliding hdb_user (terminated or substituted)'
			);

			// It must still expire with the token. Anchor on the mint time so the recheck phase's
			// variable duration can't leave us short: wait until well past the 20s lifetime.
			await sleep(Math.max(0, mintedAt + 22000 - Date.now()));
			const probe = stream.count();
			await insert({ id: `r-${seq++}`, value: 'scoped-post-expiry' });
			await sleep(1500);
			await assertOracleAlive('scoped-token-oracle');
			strictEqual(
				stream.count(),
				probe,
				`scoped subscription kept delivering after token expiry (${stream.count() - probe} extra)`
			);
		} finally {
			stream.close();
		}
	});
});
