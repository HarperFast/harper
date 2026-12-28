/**
 * MessagePack lets one value be referenced from several places, and a stored record writes each reference out in full,
 * so a request that contains one is refused on every transport and stores nothing.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { encode as encodeCbor, Encoder as CborEncoder } from 'cbor-x';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import { pack, Packr } from 'msgpackr';
import { WebSocket } from 'ws';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error lifecycle.mjs has no type declarations; runtime resolves fine
import { waitForRouteReady } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'request-shared-references');
const CBOR = 'application/cbor';
const MSGPACK = 'application/x-msgpack';
const INVALID_PAYLOAD = 1007;
const TIMEOUT = 10_000;
// mqtt.js's WebSocket transport doesn't complete CONNACK on Bun
const skipMqtt = process.env.HARPER_RUNTIME === 'bun';

const msgpackSharing = new Packr({ structuredClone: true });
type Encode = (value: unknown) => Uint8Array;
const FORMATS: { type: string; share?: Encode; plain: Encode; records: Encode }[] = [
	{
		type: CBOR,
		plain: encodeCbor,
		records: (value: unknown) => new CborEncoder({ useRecords: true } as any).encode(value),
	},
	{
		type: MSGPACK,
		share: (value: unknown) => msgpackSharing.pack(value),
		plain: pack,
		records: (value: unknown) => new Packr({ useRecords: true }).pack(value),
	},
];

function sharedList() {
	const entry = { a: 1 };
	return [entry, entry];
}

suite('Requests that contain shared references', (ctx: ContextWithHarper) => {
	let authorization: string;
	const opened: { close(): void }[] = [];

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: { threads: { count: 1 } }, env: {} });
		const client = createApiClient(ctx.harper);
		authorization = client.headers.Authorization;
		await waitForRouteReady(client, '/Item/', 120_000);
	});

	after(async () => {
		for (const connection of opened) connection.close();
		await teardownHarper(ctx);
	});

	function send(url: string, method: string, type: string, body: Uint8Array, accept = 'application/json') {
		return fetch(url, {
			method,
			headers: { 'Authorization': authorization, 'Content-Type': type, 'Accept': accept },
			body: body as any,
		});
	}

	async function stored(id: string) {
		const response = await fetch(`${ctx.harper.httpURL}/Item/${id}`, { headers: { Authorization: authorization } });
		return response.status === 404 ? undefined : response.json();
	}

	const webSocketURL = (path: string) => ctx.harper.httpURL.replace(/^http/, 'ws') + path;

	async function openSocket(type: string) {
		const socket = new WebSocket(webSocketURL('/Inbox'), {
			headers: { 'Authorization': authorization, 'Content-Type': type, 'Accept': 'application/json' },
		});
		opened.push({ close: () => socket.terminate() });
		await once(socket, 'open', { signal: AbortSignal.timeout(TIMEOUT) });
		return socket;
	}

	async function roundTrip(socket: WebSocket, body: Uint8Array) {
		const reply = once(socket, 'message', { signal: AbortSignal.timeout(TIMEOUT) });
		socket.send(body);
		return JSON.parse(String((await reply)[0]));
	}

	const mqttOptions = (type: string): IClientOptions => ({
		protocolVersion: 5,
		reconnectPeriod: 0,
		connectTimeout: TIMEOUT,
		username: ctx.harper.admin.username,
		password: ctx.harper.admin.password,
		wsOptions: { headers: { 'content-type': type } },
	});

	async function openMqtt(type: string): Promise<MqttClient> {
		const client = mqtt.connect(webSocketURL('/mqtt'), mqttOptions(type));
		opened.push({ close: () => client.end(true) });
		await once(client, 'connect', { signal: AbortSignal.timeout(TIMEOUT) });
		client.on('error', () => {});
		return client;
	}

	function describeRefusals(type: string, name: string, share: Encode, plain: Encode) {
		test(`${type}: the application port answers 400 and stores nothing`, async () => {
			const id = `rest-${name}`;
			const response = await send(`${ctx.harper.httpURL}/Item/${id}`, 'PUT', type, share({ id, list: sharedList() }));
			strictEqual(response.status, 400, await response.text());
			strictEqual(await stored(id), undefined);
		});

		test(`${type}: a GraphQL request answers 400`, async () => {
			const body = share({ query: '{ Item { id } }', variables: { list: sharedList() } });
			const response = await send(`${ctx.harper.httpURL}/graphql`, 'POST', type, body);
			strictEqual(response.status, 400, await response.text());
		});

		test(`${type}: the operations port answers 400 and stores nothing`, async () => {
			const id = `operation-${name}`;
			const body = share({
				operation: 'insert',
				database: 'data',
				table: 'Item',
				records: [{ id, list: sharedList() }],
			});
			const response = await send(ctx.harper.operationsAPIURL, 'POST', type, body);
			strictEqual(response.status, 400, await response.text());
			strictEqual(await stored(id), undefined);
		});

		test(`${type}: a WebSocket message is refused and other connections stay open`, async () => {
			const bystander = await openSocket(type);
			const sender = await openSocket(type);
			const id = `socket-${name}`;
			const closed = once(sender, 'close', { signal: AbortSignal.timeout(TIMEOUT) });
			sender.send(share({ id, list: sharedList() }));
			strictEqual((await closed)[0], INVALID_PAYLOAD);
			strictEqual(await stored(id), undefined);
			const bystanderId = `${id}-bystander`;
			deepStrictEqual(await roundTrip(bystander, plain({ id: bystanderId, list: [1] })), { stored: bystanderId });
			strictEqual(bystander.readyState, WebSocket.OPEN);
		});

		test(`${type}: an MQTT message is refused and other sessions stay connected`, { skip: skipMqtt }, async () => {
			const bystander = await openMqtt(type);
			const sender = await openMqtt(type);
			const id = `mqtt-${name}`;
			const disconnected = once(sender, 'disconnect', { signal: AbortSignal.timeout(TIMEOUT) });
			sender.publish(`Item/${id}`, share({ id, list: sharedList() }), { qos: 1, retain: true }, () => {});
			await disconnected;
			strictEqual(await stored(id), undefined);
			const bystanderId = `${id}-bystander`;
			await bystander.publishAsync(`Item/${bystanderId}`, plain({ id: bystanderId, list: [1] }), {
				qos: 1,
				retain: true,
			});
			ok(bystander.connected);
			deepStrictEqual((await stored(bystanderId))?.list, [1]);
		});

		test(`${type}: an MQTT will is refused and other sessions stay connected`, { skip: skipMqtt }, async () => {
			const bystander = await openMqtt(type);
			const payload = Buffer.from(share({ id: `will-${name}`, list: sharedList() }));
			const refused = mqtt.connect(webSocketURL('/mqtt'), {
				...mqttOptions(type),
				will: { topic: `Item/will-${name}`, payload, qos: 1, retain: true },
			});
			opened.push({ close: () => refused.end(true) });
			await rejects(once(refused, 'connect', { signal: AbortSignal.timeout(TIMEOUT) }), /Connection refused/);
			ok(bystander.connected);
		});
	}

	for (const { type, share, plain, records } of FORMATS) {
		const name = type.split('/')[1];

		if (share) describeRefusals(type, name, share, plain);

		test(`${type}: a truncated GraphQL body answers 400`, async () => {
			const body = plain({ query: '{ Item { id } }' });
			const response = await send(`${ctx.harper.httpURL}/graphql`, 'POST', type, body.subarray(0, body.length - 1));
			strictEqual(response.status, 400, await response.text());
		});

		test(`${type}: a truncated body answers 400 on the application port`, async () => {
			const id = `truncated-${name}`;
			const body = plain({ id, list: [1, 2, 3] });
			const response = await send(`${ctx.harper.httpURL}/Item/${id}`, 'PUT', type, body.subarray(0, body.length - 1));
			strictEqual(response.status, 400, await response.text());
			strictEqual(await stored(id), undefined);
		});

		test(`${type}: equal values and record structures are stored`, async () => {
			for (const [form, encode] of [
				['plain', plain],
				['records', records],
			] as const) {
				const id = `${form}-${name}`;
				const list = [{ a: 1 }, { a: 1 }];
				const response = await send(`${ctx.harper.httpURL}/Item/${id}`, 'PUT', type, encode({ id, list }));
				ok(response.ok, `${form}: ${response.status}`);
				deepStrictEqual((await stored(id)).list, list);
			}
		});
	}

	test('malformed JSON answers 400 on the application port', async () => {
		const response = await send(
			`${ctx.harper.httpURL}/Item/json`,
			'PUT',
			'application/json',
			Buffer.from('{"id":"json",')
		);
		strictEqual(response.status, 400, await response.text());
	});
});
