// for now we are using mqtt-packet, but we may implement some of this ourselves, particularly packet generation so that
// we can implement more efficient progressive buffer allocation.
import { parser as makeParser, generate } from 'mqtt-packet';
import { getSession, DurableSubscriptionsSession } from './DurableSubscriptionsSession.ts';
import { getSuperUser } from '../security/user.ts';
import { getDeserializer } from './serverHelpers/contentTypes.ts';
import {
	getSharedMessageEncoding,
	getSharedFrame,
	setSharedFrame,
	resolveSharedPayload,
} from './serverHelpers/sharedMessageEncoding.ts';
import { recordAction, addAnalyticsListener, recordActionBinary } from '../resources/analytics/write.ts';
import { server } from '../server/Server.ts';
import { get } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS, AUTH_AUDIT_STATUS, AUTH_AUDIT_TYPES } from '../utility/hdbTerms.ts';
import { loggerWithTag } from '../utility/logging/logger.ts';
import { forComponent as loggerForComponent } from '../utility/logging/harper_logger.ts';
import { EventEmitter } from 'events';
import { verifyCertificate } from '../security/certificateVerification/index.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { registeredReplicationConfirmation } from '../resources/DatabaseTransaction.ts';
import { listReplicationPeers } from './replicationMembership.ts';
import { registerMqttProcessDrain } from './threads/mqttProcessShutdown.ts';
import { registerShutdownDrain } from '../components/shutdownDrain.ts';
import { toCloseReason } from './serverHelpers/webSocketCloseReason.ts';
import { DatabaseGenerationChangedError, ResumeHistoryUnavailableError } from '../utility/errors/hdbError.ts';
import {
	assertNoDeferredCredentialRejection,
	getAuthenticationRejectedInPlace,
	getDeferredCredentialRejection,
} from '../security/deferredAuthentication.ts';

/** RFC 6455 private-use close code Harper already maps HTTP 401 to (see server/REST.ts). */
const WEBSOCKET_UNAUTHORIZED_CLOSE_CODE = 3000;
const authEventLog = loggerWithTag('auth-event');
const mqttLog = loggerForComponent('mqtt');

let AUTHORIZE_LOCAL = get(CONFIG_PARAMS.AUTHENTICATION_AUTHORIZELOCAL) ?? process.env.DEV_MODE;
export function bypassAuth() {
	AUTHORIZE_LOCAL = true;
}

const authorizeLocal = (remoteAddress: string) =>
	AUTHORIZE_LOCAL && (remoteAddress.includes('127.0.0.') || remoteAddress === '::1');

export function handleApplication(scope: import('../components/Scope.ts').Scope) {
	const { network, webSocket, requireAuthentication } = scope.options.getAll() as {
		network?: any;
		webSocket?: any;
		requireAuthentication?: boolean;
	};
	const server = scope.server;
	const { port, securePort } = network ?? {};
	// here we basically normalize the different types of sockets to pass to our socket/message handler
	if (!(server as any).mqtt) {
		(server as any).mqtt = {
			requireAuthentication,
			sessions: new Set(),
			events: new EventEmitter(),
		};
		// a no-op error handler to prevent unhandled error events from being rethrown
		(server as any).mqtt.events.on('error', () => {});
		registerShutdownDisconnect();
	}
	const mqttSettings = (server as any).mqtt;
	function emitEvent(type: string, ...args: any[]) {
		try {
			mqttSettings.events.emit(type, ...args);
		} catch (error) {
			mqttLog.warn?.(`Error emitting MQTT event '${type}':`, error);
		}
	}
	let serverInstances = [];
	const mtls = network?.mtls;
	if (webSocket)
		serverInstances = (server as any).ws(
			(ws, request, chainCompletion, next: any) => {
				if (request.headers.get('sec-websocket-protocol') !== 'mqtt') {
					return next(ws, request, chainCompletion);
				}

				emitEvent('connection', ws);
				mqttLog.debug?.('Received WebSocket connection for MQTT from', ws._socket.remoteAddress);
				// Both WebSocket entry points invoke this listener synchronously with the HTTP chain still
				// pending (server/http.ts), so authentication has not recorded a credential rejection yet.
				// It settles on the same promise the session principal comes from, which onSocket awaits
				// before it processes any packet — the handlers below still attach synchronously, so no
				// frame that arrives in the meantime is dropped.
				const authenticated = Promise.resolve(chainCompletion).then(() => {
					assertNoDeferredCredentialRejection(request);
					return request?.user;
				});
				authenticated.catch((error) => {
					mqttLog.info?.('Closing MQTT WebSocket connection, authentication was rejected', error);
					// read the records rather than the error: both hold a client-safe message, while an
					// arbitrary chain rejection landing here would not
					const rejection = getDeferredCredentialRejection(request) ?? getAuthenticationRejectedInPlace(request);
					ws.close(WEBSOCKET_UNAUTHORIZED_CLOSE_CODE, toCloseReason(rejection?.message ?? 'Unauthorized'));
				});
				const { onMessage, onClose } = onSocket(
					ws,
					(message) => {
						ws.send(message);
					},
					request,
					authenticated,
					mqttSettings
				);
				ws.on('message', onMessage);
				ws.on('close', onClose);
				ws.on('error', (error) => {
					mqttLog.info?.('WebSocket error', error);
				});
			},
			{ ...webSocket, after: 'authentication' }
		); // if there is no port, we are piggy-backing off of default app http server
	// standard TCP socket
	if (port || securePort) {
		serverInstances.push(
			server.socket(
				async (socket) => {
					let user;
					emitEvent('connection', socket);
					mqttLog.debug?.(
						`Received ${(socket as any).getCertificate ? 'SSL' : 'TCP'} connection for MQTT from ${socket.remoteAddress}`
					);
					if (mtls) {
						if ((socket as any).authorized) {
							try {
								// Perform certificate verification
								const peerCertificate = (socket as any).getPeerCertificate(true);
								if (peerCertificate?.subject) {
									const verificationResult = await verifyCertificate(peerCertificate, mtls);
									if (!verificationResult.valid) {
										mqttLog.error?.(
											'Certificate verification failed:',
											verificationResult.status,
											'for',
											peerCertificate.subject.CN
										);
										throw new Error('Certificate revoked or verification failed');
									}
								}

								let username = mtls.user;
								if (username !== null) {
									// null means no user is defined from certificate, need regular authentication as well
									if (username === undefined || username === 'Common Name' || username === 'CN')
										username = (socket as any).getPeerCertificate().subject.CN;
									try {
										user = await server.getUser(username, null, null);
										if (get(CONFIG_PARAMS.LOGGING_AUDITAUTHEVENTS_LOGSUCCESSFUL)) {
											authEventLog.notify?.({
												username: user?.username,
												status: AUTH_AUDIT_STATUS.SUCCESS,
												type: AUTH_AUDIT_TYPES.AUTHENTICATION,
												authStrategy: 'MQTT mTLS',
												remoteAddress: socket.remoteAddress,
											});
										}
									} catch (error) {
										if (get(CONFIG_PARAMS.LOGGING_AUDITAUTHEVENTS_LOGFAILED)) {
											authEventLog.error?.({
												username,
												status: AUTH_AUDIT_STATUS.FAILURE,
												type: AUTH_AUDIT_TYPES.AUTHENTICATION,
												authStrategy: 'mqtt',
												remoteAddress: socket.remoteAddress,
											});
										}
										throw error;
									}
								} else {
									mqttLog.debug?.(
										'MQTT mTLS authorized connection (mTLS did not authorize a user)',
										'from',
										socket.remoteAddress
									);
								}
							} catch (error) {
								emitEvent('error', error, socket);
								mqttLog.error?.(error);
							}
						} else if (mtls.required) {
							mqttLog.info?.(
								`Unauthorized connection attempt, no authorized client certificate provided, error: ${(socket as any).authorizationError}`
							);
							return socket.end();
						}
					}
					if (!user && authorizeLocal(socket.remoteAddress)) {
						user = await getSuperUser();
						mqttLog.debug?.('Auto-authorizing local connection', user?.username);
					}

					const { onMessage, onClose } = onSocket(socket, (message) => socket.write(message), null, user, mqttSettings);
					socket.on('data', onMessage);
					socket.on('close', onClose);
					socket.on('error', (error) => {
						mqttLog.info?.('Socket error', error);
					});
				},
				{ port, securePort, mtls, usageType: 'mqtt' }
			)
		);
	}
}
const SERVER_SHUTTING_DOWN = 0x8b; // MQTT v5 DISCONNECT reason code
const REASON_STRING_LIMIT = 256; // bytes
/** Fixed header, message id and reason code, plus the property identifier and its length prefix. */
const ACK_PACKET_OVERHEAD = 16;
/** `AccessViolation` is 401 for a request with no user and 403 for a user lacking permission; an MQTT client sees both as "Not authorized". */
const isNotAuthorized = (error: any) => error?.statusCode === 401 || error?.statusCode === 403;
/** mqtt-packet writes `reasonCode` to a v5 client and `returnCode` to a 3.1/3.1.1 client, so a refusal carries both. */
const CONNACK_REFUSALS = {
	badCredentials: { reasonCode: 0x86, returnCode: 4 },
	notAuthorized: { reasonCode: 0x87, returnCode: 5 },
	unspecified: { reasonCode: 0x80, returnCode: 3 }, // 3.1.1 has no generic refusal; "server unavailable" is closest
};
const V5_CONNACK_REFUSAL_CODES = new Set([
	0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8c, 0x90, 0x95, 0x97, 0x99, 0x9a, 0x9b, 0x9c,
	0x9d, 0x9f,
]);
/** The code goes into one byte: an HTTP status written raw would wrap into an unrelated code. */
function connackRefusalFor(error: any, protocolVersion: number | undefined, fallback = CONNACK_REFUSALS.unspecified) {
	const { code } = error ?? {};
	const allowed =
		protocolVersion === 5 ? V5_CONNACK_REFUSAL_CODES.has(code) : Number.isInteger(code) && code >= 1 && code <= 5;
	if (allowed) return { reasonCode: code, returnCode: code };
	if (isNotAuthorized(error) || code === 401 || code === 403) return CONNACK_REFUSALS.notAuthorized;
	return fallback;
}
/** Only failures this layer maps to a code of their own are safe to describe: any other carries an internal message. */
const hasClientSafeMessage = (error: any) => isNotAuthorized(error) || error?.statusCode === 404;
/** REASON_STRING_LIMIT counts encoded bytes, and a character must not be cut in half. */
function boundedReasonString(message: unknown): string {
	const text = String(message);
	if (Buffer.byteLength(text) <= REASON_STRING_LIMIT) return text;
	const bytes = Buffer.from(text, 'utf8');
	let end = REASON_STRING_LIMIT;
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString('utf8');
}

/**
 * Every live MQTT connection on this worker, so a shutdown can announce itself: a bare socket close
 * is indistinguishable to the client from a network failure.
 */
interface MqttConnection {
	protocolVersion: () => number;
	send: (data: any) => void;
	close: () => void;
	session?: DurableSubscriptionsSession;
	publishing?: number;
	publishesFinished?: () => void;
	drainingWill?: boolean;
}
const liveConnections = new Set<MqttConnection>();
let draining = false;
/** Settles once every CONNECT so far for each client id on this thread has finished or given up its turn. */
const connecting = new Map<string, Promise<void>>();
/** Each client id's sessions on this thread, kept until their last save settles so a takeover can wait for it. */
const clientSessions = new Map<string, Set<DurableSubscriptionsSession>>();
let takeoverTimeout = 10_000;

export function setTakeoverTimeoutForTests(milliseconds: number): number {
	const previous = takeoverTimeout;
	takeoverTimeout = milliseconds;
	return previous;
}

function addClientSession(session: DurableSubscriptionsSession) {
	if (!session.sessionId) return;
	let sessions = clientSessions.get(session.sessionId);
	if (!sessions) clientSessions.set(session.sessionId, (sessions = new Set()));
	sessions.add(session);
}

function releaseClientSession(session: DurableSubscriptionsSession) {
	const sessions = clientSessions.get(session?.sessionId);
	if (!sessions?.has(session)) return;
	const writes = session.writes;
	Promise.resolve(writes).then(() => {
		if (session.writes !== writes) return releaseClientSession(session);
		sessions.delete(session);
		if (sessions.size === 0 && clientSessions.get(session.sessionId) === sessions)
			clientSessions.delete(session.sessionId);
	});
}

function beforeDeadline<T>(promise: Promise<T>, deadline: number, protocolVersion: number): Promise<T> {
	let timer: NodeJS.Timeout;
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() => {
					const error: any = new Error('An earlier connection for this client id did not finish in time');
					error.code = protocolVersion >= 5 ? 0x88 : 0x03; // server unavailable
					reject(error);
				},
				Math.max(0, deadline - Date.now())
			);
			timer.unref?.();
		}),
	]).finally(() => clearTimeout(timer));
}
let shutdownDisconnectRegistered = false;

/** v3.1.1 has no server-to-client DISCONNECT, so those connections are only closed. */
let preparingWills: Promise<() => Promise<void>>;
function prepareWills(deadlineMs: number, signal?: AbortSignal, workerRestart = false) {
	return (preparingWills ??= prepareShutdownWills(deadlineMs, signal, workerRestart));
}
export async function disconnectClientsForShutdown(deadlineMs = Date.now() + 5000, signal?: AbortSignal) {
	const close = await prepareWills(deadlineMs, signal);
	await close();
}

async function prepareShutdownWills(
	deadlineMs: number,
	signal: AbortSignal | undefined,
	workerRestart: boolean
): Promise<() => Promise<void>> {
	draining = true;
	if (liveConnections.size === 0) return async () => {};
	const deadline = Math.min(deadlineMs, Date.now() + 5000);
	const committed = new Map<string, number>();
	const settled: { session: DurableSubscriptionsSession; id: [string, string] }[] = [];
	let closed = false;
	let finished = false;
	const stop = new AbortController();
	const abort = () => stop.abort();
	signal?.addEventListener('abort', abort, { once: true });
	const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
	if (signal?.aborted) abort();
	const wills = Array.from(liveConnections).filter((connection) => connection.session?.willId);
	try {
		const publications = wills.map(async (connection) => {
			const session = connection.session;
			// A replacement worker shares this process generation and cannot recover a timed-out will.
			if (workerRestart) settled.push({ session, id: session.willId });
			connection.drainingWill = true;
			clearTimeout(session.keepaliveTimer);
			session.keepalive = 0;
			if (session.willDelayMs > 0 && Date.now() + session.willDelayMs < deadline)
				await delay(session.willDelayMs, undefined, { signal: stop.signal });
			if (connection.publishing) await new Promise<void>((resolve) => (connection.publishesFinished = resolve));
			const id = session.willId;
			if (!id || finished) return;
			session.willId = undefined;
			if ((await session.publishWill(id, committed, stop.signal)) && !workerRestart) {
				if (closed) await session.deleteShutdownWill(id);
				else settled.push({ session, id });
			}
		});
		const confirm = async () => {
			for (const result of await Promise.allSettled(publications))
				if (result.status === 'rejected' && !stop.signal.aborted)
					mqttLog.warn('MQTT shutdown will failed', result.reason);
			if (!committed.size || finished) return;
			const peers = listReplicationPeers();
			if (!peers.length) return;
			const confirmReplication = registeredReplicationConfirmation();
			if (!confirmReplication) throw new Error('No replication confirmation available for an MQTT will');
			await Promise.all(
				Array.from(committed, ([database, position]) => confirmReplication(database, position, peers.length))
			);
		};
		await Promise.race([
			confirm(),
			new Promise<void>((resolve) => {
				if (stop.signal.aborted) resolve();
				else stop.signal.addEventListener('abort', () => resolve(), { once: true });
			}),
		]);
		if (stop.signal.aborted && wills.length)
			mqttLog.warn('MQTT shutdown timed out waiting for will publication and replication');
	} catch (error) {
		mqttLog.warn('Could not confirm MQTT shutdown wills', error);
	} finally {
		finished = true;
		clearTimeout(timer);
		signal?.removeEventListener('abort', abort);
	}
	// A deadline can interrupt a delay or an earlier publication before the drain takes the will.
	// Closing the socket must not hand that will back to the ordinary disconnect publisher.
	for (const { session } of wills) {
		session.willId = undefined;
	}
	return async () => {
		if (closed) return;
		closed = true;
		const disconnectPacket = generate({ cmd: 'disconnect', reasonCode: SERVER_SHUTTING_DOWN } as any, {
			protocolVersion: 5,
		});
		for (const connection of liveConnections) {
			try {
				if (connection.protocolVersion() >= 5) connection.send(disconnectPacket);
			} catch (error) {
				mqttLog.debug?.('Could not notify MQTT connection of shutdown', error);
			} finally {
				try {
					connection.close();
				} catch (error) {
					mqttLog.debug?.('Could not close MQTT connection during shutdown', error);
				}
			}
		}
		liveConnections.clear();
		for (const result of await Promise.allSettled(settled.map(({ session, id }) => session.deleteShutdownWill(id))))
			if (result.status === 'rejected') mqttLog.warn('Failed to remove a settled MQTT shutdown will', result.reason);
	};
}

function registerShutdownDisconnect() {
	if (shutdownDisconnectRegistered) return;
	shutdownDisconnectRegistered = true;
	registerMqttProcessDrain(prepareWills, disconnectClientsForShutdown);
	registerShutdownDrain({
		// The five-second MQTT budget fits the normal worker backstop. A will alone must
		// never extend that backstop to the ten-minute blob drain ceiling.
		hasWork: () => false,
		async drain(deadline, signal) {
			const close = await prepareWills(deadline, signal, true);
			await close();
		},
	});
}

let addingMetrics,
	numberOfConnections = 0;
function onSocket(socket, send, request, user, mqttSettings) {
	if (!addingMetrics) {
		addingMetrics = true;
		addAnalyticsListener((metrics) => {
			if (numberOfConnections > 0)
				metrics.push({
					metric: 'mqtt-connections',
					connections: numberOfConnections,
					byThread: true,
				});
		});
	}
	function emitEvent(type: string, ...args: any[]) {
		try {
			mqttSettings.events.emit(type, ...args);
		} catch (error) {
			mqttLog.warn?.(`Error emitting MQTT event '${type}':`, error);
		}
	}
	let disconnected;
	// set by a failed delivery, so sibling subscriptions stop writing before the aborted socket's 'close' arrives
	let aborted = false;
	if (draining) {
		if (socket.close) socket.close();
		else socket.end();
		return { onMessage() {}, onClose() {} };
	}
	numberOfConnections++;
	const connection: MqttConnection = {
		protocolVersion: () => mqttOptions.protocolVersion,
		send,
		close: () => (socket.close ? socket.close() : socket.end()),
	};
	liveConnections.add(connection);
	let session: DurableSubscriptionsSession;
	function closeConnection(error?: Error) {
		try {
			if (mqttOptions.protocolVersion >= 5) {
				const packet: any = { cmd: 'disconnect', reasonCode: error ? (isNotAuthorized(error) ? 0x87 : 0x83) : 0x8e };
				// as for PUBACK: only failures this layer describes itself are safe to hand a client
				const describable =
					error instanceof DatabaseGenerationChangedError ||
					error instanceof ResumeHistoryUnavailableError ||
					hasClientSafeMessage(error);
				const reasonString =
					describable && error.message && sendProblemInformation ? boundedReasonString(error.message) : undefined;
				if (
					reasonString &&
					(!maximumPacketSize || maximumPacketSize >= Buffer.byteLength(reasonString) + ACK_PACKET_OVERHEAD)
				)
					packet.properties = { reasonString };
				send(generate(packet, mqttOptions));
			}
		} catch (sendError) {
			mqttLog.warn?.('Could not send DISCONNECT before closing the connection', sendError);
		} finally {
			connection.close();
		}
	}
	// [MQTT-3.1.2-29]: a client that asks for no problem information must not be sent a reason
	// string on a PUBACK/PUBREC, and [MQTT-3.1.2-24] caps what it will accept at all.
	let sendProblemInformation = true;
	let maximumPacketSize: number | undefined;
	const mqttOptions = { protocolVersion: 4 };
	const parser = makeParser({ protocolVersion: 5 });
	function onMessage(data) {
		parser.parse(data);
	}
	function onClose() {
		numberOfConnections--;
		liveConnections.delete(connection);
		if (!disconnected) {
			disconnected = true;
			session?.disconnect?.(false, connection.drainingWill);
			emitEvent('disconnected', session, socket);
			mqttSettings.sessions.delete(session);
			releaseClientSession(session);
			recordActionBinary(false, 'connection', 'mqtt', 'disconnect');
			mqttLog.debug?.('MQTT connection was closed', socket.remoteAddress);
		}
	}

	parser.on('packet', async (packet: any) => {
		try {
			if (user?.then) user = await user;
		} catch (error) {
			socket.close?.(1008, 'Unauthorized');
			mqttLog.info?.(error); // should already be handled elsewhere
			return;
		}
		const command = packet.cmd;
		if (session) {
			if ((session as any).then) {
				try {
					await session;
				} catch {
					return; // the CONNECT has answered its own failure
				}
				if (!session) return; // the client left before its CONNECT finished
			}
		} else if (command !== 'connect') {
			mqttLog.info?.('Received packet before connection was established, closing connection');
			if (socket?.destroy) socket.destroy();
			else socket?.terminate();
			return;
		}
		if (draining && (command === 'connect' || (connection.drainingWill && command === 'publish'))) return;
		const topic = (packet as any).topic;
		const slashIndex = topic?.indexOf('/', 1);
		const generalTopic = slashIndex > 0 ? topic.slice(0, slashIndex) : topic;
		recordAction(packet.length, 'bytes-received', generalTopic, packetMethodName(packet), 'mqtt');

		try {
			session?.receivedPacket?.();
			switch (command) {
				case 'connect':
					mqttOptions.protocolVersion = packet.protocolVersion;
					// mqtt-packet parses this byte into a boolean, and a client may also send the raw 0.
					const requestProblemInformation = packet.properties?.requestProblemInformation;
					sendProblemInformation = requestProblemInformation !== false && requestProblemInformation !== 0;
					maximumPacketSize = packet.properties?.maximumPacketSize;
					if (packet.username) {
						try {
							user = await server.getUser(packet.username, packet.password.toString(), request);
							if (get(CONFIG_PARAMS.LOGGING_AUDITAUTHEVENTS_LOGSUCCESSFUL)) {
								authEventLog.notify?.({
									username: user?.username,
									status: AUTH_AUDIT_STATUS.SUCCESS,
									type: AUTH_AUDIT_TYPES.AUTHENTICATION,
									authStrategy: 'MQTT',
									remoteAddress: socket.remoteAddress,
								});
							}
						} catch (error) {
							if (get(CONFIG_PARAMS.LOGGING_AUDITAUTHEVENTS_LOGFAILED)) {
								authEventLog.error?.({
									username: packet.username,
									status: AUTH_AUDIT_STATUS.FAILURE,
									type: AUTH_AUDIT_TYPES.AUTHENTICATION,
									authStrategy: 'mqtt',
									remoteAddress: socket.remoteAddress,
								});
							}
							emitEvent('auth-failed', packet, socket, error);
							recordActionBinary(false, 'connection', 'mqtt', 'connect');
							return generateAndSendPacket({
								// Send a connection acknowledgment with indication of auth failure
								cmd: 'connack',
								...CONNACK_REFUSALS.badCredentials,
							});
						}
					}
					if (!user && mqttSettings.requireAuthentication) {
						emitEvent('auth-failed', packet, socket);
						recordActionBinary(false, 'connection', 'mqtt', 'connect');
						return generateAndSendPacket({
							// Send a connection acknowledgment with indication of auth failure
							cmd: 'connack',
							...CONNACK_REFUSALS.badCredentials,
						});
					}
					const refuseConnect = (error, fallback?) => {
						mqttLog.error?.(error);
						emitEvent('auth-failed', packet, socket, error);
						recordActionBinary(false, 'connection', 'mqtt', 'connect');
						return generateAndSendPacket({
							// Send a connection acknowledgment with indication of auth failure
							cmd: 'connack',
							...connackRefusalFor(error, packet.protocolVersion, fallback),
						});
					};
					try {
						// TODO: Do we want to prefix the user name to the client id (to prevent collisions when poor ids are used) or is this sufficient?
						try {
							mqttSettings.authorizeClient?.(packet, user);
						} catch (error) {
							// a hook refuses by throwing, and a bare Error is a denial, not a server fault
							return refuseConnect(error, CONNACK_REFUSALS.notAuthorized);
						}

						// TODO: Handle the will & testament, and possibly use the will's content type as a hint for expected content
						if (packet.will) {
							const deserialize =
								socket.deserialize ||
								(socket.deserialize = getDeserializer(request?.headers.get?.('content-type') as string, false));
							(packet.will as any).data =
								packet.will.payload?.length > 0 ? deserialize(packet.will.payload) : undefined;
							delete packet.will.payload;
						}
						const clientId = packet.clientId;
						let releaseClaim: (() => void) | undefined;
						try {
							// assigned before any wait, so packets sent right behind the CONNECT wait for it too
							session = (async () => {
								if (clientId) {
									// simultaneous CONNECTs for one client id take the session over in turn
									const previous = connecting.get(clientId);
									const own = new Promise<void>((resolve) => (releaseClaim = resolve));
									// one that gives up waiting keeps its place until the CONNECT before it finishes
									const turn = previous ? Promise.all([previous, own]).then(() => {}) : own;
									connecting.set(clientId, turn);
									turn.then(() => {
										if (connecting.get(clientId) === turn) connecting.delete(clientId);
									});
									const deadline = Date.now() + takeoverTimeout;
									if (previous) await beforeDeadline(previous, deadline, packet.protocolVersion);
									// a client that left while it waited takes nothing over
									if (disconnected) return;
									// a durable session has one owner: an older connection for this client on this thread gives
									// way, to a clean start too, and its last save lands before this one reads or deletes
									const older = [...(clientSessions.get(clientId) ?? [])];
									for (const other of older) other.yieldTo?.();
									if (older.length > 0) {
										await beforeDeadline(
											Promise.all(older.map((other) => other.writes)),
											deadline,
											packet.protocolVersion
										);
										if (disconnected) return;
									}
								}
								return getSession({
									user,
									...packet,
								} as any);
							})() as any;
							session = await session;
							if (!session) return;
							if (draining) {
								session.disconnect(true);
								return;
							}
							connection.session = session;
							session.closeConnection = closeConnection;
							// the session is used in the context, and we want to make sure we can access this
							session.socket = socket;
							if (request) {
								// if there a request, store it in the session so we can use it as part of the context
								session.request = request;
							}
							mqttSettings.sessions.add(session);
							addClientSession(session);
							if (disconnected) {
								// the client left while this CONNECT waited, and nothing else will end its session
								session.disconnect(false);
								mqttSettings.sessions.delete(session);
								releaseClientSession(session);
								return;
							}
						} finally {
							releaseClaim?.();
						}
					} catch (error) {
						return refuseConnect(error);
					}
					emitEvent('connected', session, socket);
					recordActionBinary(true, 'connection', 'mqtt', 'connect');
					generateAndSendPacket({
						// Send a connection acknowledgment
						cmd: 'connack',
						sessionPresent: session.sessionWasPresent,
						reasonCode: 0,
						returnCode: 0, // success
					});
					const listener = async (topic, message, messageId, subscription, version) => {
						try {
							if (disconnected || aborted) {
								// a delivery already past the subscription when the client left or a failed delivery aborted
								// the connection; onClose ends the session
								mqttLog.debug?.(
									`Session ${session?.sessionId} ${aborted ? 'aborted' : 'disconnected'} while trying to send message to ${topic}`
								);
								return false;
							}
							const slashIndex = topic.indexOf('/', 1);
							const generalTopic = slashIndex > 0 ? topic.slice(0, slashIndex) : topic;
							const qos = subscription.qos || 0;
							// Every subscriber of a topic serializes the same message to the same bytes, so the
							// payload is encoded once per (message, content type) and reused across all of them.
							const encoding = getSharedMessageEncoding(message, request, version);
							const encoded = encoding.payload;
							let payload: Buffer | string;
							// only pay for a microtask when the serialization is genuinely still pending
							if (typeof (encoded as any)?.then === 'function') {
								payload = await resolveSharedPayload(encoding, message, request, version);
								if (disconnected || aborted) return false;
							} else payload = encoded as Buffer | string;
							if (qos > 0) {
								// mqtt-packet requires a numeric message identifier once qos is non-zero
								const packetData: any = {
									cmd: 'publish',
									topic,
									payload,
									messageId: messageId || Math.floor(Math.random() * 100000000),
									qos,
								};
								sendPacket(generate(packetData, mqttOptions), packetMethodName(packetData), generalTopic);
							} else {
								// A QoS 0 PUBLISH carries no message identifier, so the whole packet depends only on
								// the payload, the topic, and the protocol version (v5 emits a properties field that
								// v3.1.1 omits) — share it across every QoS 0 subscriber that matches on those.
								// The frame also varies on dup/retain/properties, which are fixed below; anything
								// that starts varying them per subscriber (RETAIN propagation, v5 subscription
								// identifiers) has to join the key or subscribers will be served the wrong flags.
								const protocolVersion = mqttOptions.protocolVersion;
								let packet = getSharedFrame(encoding, protocolVersion, topic);
								if (packet === undefined) {
									packet = generate({ cmd: 'publish', topic, payload, qos: 0, dup: false, retain: false }, mqttOptions);
									// only worth retaining once a second subscriber has shown up; caching a packet
									// for a fan-out of one just pins a whole buffer nothing will read
									if (encoding.hits > 0) setSharedFrame(encoding, protocolVersion, topic, packet);
								}
								sendPacket(packet, 'publish', generalTopic);
							}
							// wait if there is back-pressure
							const rawSocket = socket._socket ?? socket;
							if (rawSocket.writableNeedDrain) {
								return new Promise((resolve) => rawSocket.once('drain', resolve));
							}
							return !rawSocket.closed;
						} catch (error) {
							mqttLog.error?.(error);
							// Ending only the session would leave the client connected and receiving nothing. An abort,
							// unlike a graceful end, closes without waiting on the peer, and onClose ends the session.
							aborted = true;
							if (socket.destroy) socket.destroy();
							else socket.terminate();
							return false;
						}
					};
					session.setListener(listener);
					if (session.sessionWasPresent) await session.resume();
					break;
				case 'subscribe':
					const granted = [];
					// a SUBACK carries one reason string for the whole packet, so the first refusal's is the one sent
					let refusalMessage: string | undefined;
					for (const subscription of packet.subscriptions) {
						let grantedQos;
						try {
							const grantedSubscription = await session.addSubscription(subscription, subscription.qos >= 1);
							grantedQos = grantedSubscription
								? grantedSubscription.qos || 0
								: mqttOptions.protocolVersion < 5
									? 0x80 // only error code in v3.1.1
									: 0x8f; // invalid topic indicated
						} catch (error) {
							emitEvent('error', error, socket, subscription, session);
							if (error.statusCode) {
								if (error.statusCode === 500) mqttLog.warn?.(error);
								else mqttLog.info?.(error);
							} else mqttLog.error?.(error);
							grantedQos =
								mqttOptions.protocolVersion < 5
									? 0x80 // the only error code in v3.1.1
									: isNotAuthorized(error)
										? 0x87 // unauthorized
										: error.statusCode === 404
											? 0x8f // invalid topic
											: 0x80; // generic failure
							if (mqttOptions.protocolVersion >= 5 && error.message && hasClientSafeMessage(error))
								refusalMessage ??= error.message;
						}
						granted.push(grantedQos);
					}
					await session.committed;
					const subackPacket: any = { cmd: 'suback', granted, messageId: packet.messageId };
					if (refusalMessage !== undefined && sendProblemInformation)
						subackPacket.properties = { reasonString: boundedReasonString(refusalMessage) };
					let suback = generate(subackPacket, mqttOptions);
					// the result vector grows with the filter count, so only the encoded packet says whether the string fits
					if (subackPacket.properties && maximumPacketSize && suback.length > maximumPacketSize) {
						delete subackPacket.properties;
						suback = generate(subackPacket, mqttOptions);
					}
					sendPacket(suback, 'suback');
					break;
				case 'unsubscribe': {
					const granted = [];
					for (const subscription of packet.unsubscriptions) {
						try {
							granted.push((await session.removeSubscription(subscription)) ? 0 : 0x11); // no subscription existed
						} catch (error) {
							if (error?.statusCode < 500) mqttLog.info?.(error);
							else mqttLog.warn?.(error);
							granted.push(0x80); // unspecified error
						}
					}
					generateAndSendPacket({
						// Send a subscription acknowledgment
						cmd: 'unsuback',
						granted,
						messageId: packet.messageId,
					});
					break;
				}
				case 'pubrel':
					generateAndSendPacket({
						// Send a publish response
						cmd: 'pubcomp',
						messageId: packet.messageId,
						reasonCode: 0,
					});
					return;
				case 'publish':
					const responseCmd = packet.qos === 2 ? 'pubrec' : 'puback';
					// deserialize
					const deserialize =
						socket.deserialize ||
						(socket.deserialize = getDeserializer(request?.headers.get?.('content-type') as string, false));
					const messageLength = packet.payload?.length || 0;
					const data = messageLength > 0 ? deserialize(packet.payload) : undefined; // zero payload length maps to a delete
					let published;
					try {
						const publication = session.publish(packet, data);
						const track = Boolean(session.willId);
						if (track) connection.publishing = (connection.publishing ?? 0) + 1;
						try {
							published = await publication;
						} finally {
							if (track && --connection.publishing === 0) connection.publishesFinished?.();
						}
					} catch (error) {
						emitEvent('error', error, socket, packet, session);
						mqttLog.warn?.(error);
						if (packet.qos > 0) {
							// A publish to a topic no resource handles is the same miss addSubscription already
							// answers with a specific code; reporting it as "unspecified error" leaves it
							// indistinguishable from an internal failure.
							const publishPacket: any = {
								// Send a publish acknowledgment
								cmd: responseCmd,
								messageId: packet.messageId,
								reasonCode:
									mqttOptions.protocolVersion < 5
										? 0x80 // the only error code in v3.1.1
										: isNotAuthorized(error)
											? 0x87 // not authorized
											: error?.statusCode === 404
												? 0x90 // topic name invalid
												: 0x80, // unspecified error
							};
							const describable =
								mqttOptions.protocolVersion >= 5 &&
								sendProblemInformation &&
								error?.message &&
								hasClientSafeMessage(error);
							const reasonString = describable ? boundedReasonString(error.message) : undefined;
							if (
								reasonString &&
								(!maximumPacketSize || maximumPacketSize >= Buffer.byteLength(reasonString) + ACK_PACKET_OVERHEAD)
							)
								publishPacket.properties = { reasonString };
							generateAndSendPacket(publishPacket, packet.topic);
						}
						break;
					}
					if (packet.qos > 0) {
						generateAndSendPacket(
							{
								// Send a publish acknowledgment
								cmd: responseCmd,
								messageId: packet.messageId,
								reasonCode:
									published === false
										? 0x90 // Topic name invalid
										: 0, //success
							},
							packet.topic
						);
					}
					break;
				case 'pubrec':
					generateAndSendPacket({
						// Send a publish response
						cmd: 'pubrel',
						messageId: packet.messageId,
						reasonCode: 0,
					});
					break;
				case 'pubcomp':
				case 'puback':
					await session.acknowledge(packet.messageId);
					emitEvent('acknowledged', session, packet);
					break;
				case 'pingreq':
					generateAndSendPacket({ cmd: 'pingresp' });
					break;
				case 'disconnect':
					disconnected = true;
					session?.disconnect(true);
					emitEvent('disconnected', session, socket);
					mqttSettings.sessions.delete(session);
					releaseClientSession(session);
					recordActionBinary(true, 'connection', 'mqtt', 'disconnect');
					mqttLog.debug?.('Received disconnect command, closing MQTT session', socket.remoteAddress);
					if (socket.close) socket.close();
					else socket.end();
					break;
			}
		} catch (error) {
			emitEvent('error', error, socket, packet, session);
			mqttLog.error?.(error);
			generateAndSendPacket({
				// Send a subscription acknowledgment
				cmd: 'disconnect',
			});
		}
		// analytics stay per subscriber even when the packet itself is shared across them
		function sendPacket(packet, methodName, path?) {
			send(packet);
			recordAction(packet.length, 'bytes-sent', path, methodName, 'mqtt');
		}
		function generateAndSendPacket(packetData, path?) {
			sendPacket(generate(packetData, mqttOptions), packetMethodName(packetData), path);
		}
		function packetMethodName(packet) {
			return packet.qos > 0 ? packet.cmd + ',qos=' + packet.qos : packet.cmd;
		}
	});
	parser.on('error', (error) => {
		mqttLog.warn('MQTT parsing error, closing connection:', error.message);
		if (socket?.destroy) socket.destroy();
		else socket?.terminate();
	});
	return { onMessage, onClose };
}
