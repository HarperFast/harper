// for now we are using mqtt-packet, but we may implement some of this ourselves, particularly packet generation so that
// we can implement more efficient progressive buffer allocation.
import _mqtt_packet, { type QoS } from 'mqtt-packet';
const { parser: makeParser, generate } = _mqtt_packet;
import {
	getSession,
	DurableSubscriptionsSession,
	RECEIVE_MAXIMUM,
	SERIALIZING,
	SessionEndedError,
} from './DurableSubscriptionsSession.ts';
import {
	certificatePrincipal,
	getTrackedUser,
	isCurrentUser,
	localPrincipal,
	type UserProvenance,
} from '../security/user.ts';
import {
	authenticateProviderToken,
	decodeProviderToken,
	isCurrentProviderPrincipal,
	isProviderPrincipal,
	userChangeCount,
} from '../security/authn/jwtProviders/providerTokens.ts';
import { getDeserializer } from './serverHelpers/contentTypes.ts';
import {
	getSharedMessageEncoding,
	getSharedFrame,
	setSharedFrame,
	resolveSharedPayload,
	topicByteLength,
	type SharedMessageEncoding,
} from './serverHelpers/sharedMessageEncoding.ts';
import { recordAction, addAnalyticsListener, recordActionBinary } from '../resources/analytics/write.ts';
import { get } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS, AUTH_AUDIT_STATUS, AUTH_AUDIT_TYPES } from '../utility/hdbTerms.ts';
import { rowAccessRulesVersion } from '../resources/rowAccess.ts';
import { loggerWithTag } from '../utility/logging/logger.ts';
import { forComponent as loggerForComponent } from '../utility/logging/harper_logger.ts';
import { EventEmitter } from 'node:events';
import { verifyCertificate } from '../security/certificateVerification/index.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { listReplicationPeers } from './replicationMembership.ts';
import { registerMqttProcessDrain } from './threads/mqttProcessShutdown.ts';
import { registerShutdownDrain } from '../components/shutdownDrain.ts';
import { STOP_ACCEPTING, type SocketServer } from './Server.ts';
import { onStartup } from '../utility/lifecycle.ts';
import { toCloseReason } from './serverHelpers/webSocketCloseReason.ts';
import {
	PRE_VERDICT_LIMIT_REASON,
	WEBSOCKET_MESSAGE_TOO_BIG,
	WEBSOCKET_OPEN,
	preVerdictBudget,
	closeAndStopReading,
} from './serverHelpers/webSocketAdmission.ts';
import { isLocalPeerAddress } from './serverHelpers/peerAddress.ts';
import { isBun } from './serverHelpers/Request.ts';
import {
	MQTT_REASON,
	type MqttReason,
	certificateRefusalReason,
	closeCauseOf,
	markClose,
	parseFailureReason,
	recordBackpressure,
	recordDisconnect,
	recordRefusal,
	sampleDeliveryLatency,
	reportDeliveryHealth,
	verificationRefusalReason,
} from './mqttMetrics.ts';
import {
	DatabaseGenerationChangedError,
	ResumeHistoryUnavailableError,
	SubscriptionOverflowError,
} from '../utility/errors/hdbError.ts';
import { METRIC } from '../resources/analytics/metadata.ts';
import {
	assertNoDeferredCredentialRejection,
	getAuthenticationRejectedInPlace,
	getDeferredCredentialRejection,
	isCredentialRejection,
} from '../security/deferredAuthentication.ts';

/** RFC 6455 private-use close code Harper already maps HTTP 401 to (see server/REST.ts). */
const WEBSOCKET_UNAUTHORIZED_CLOSE_CODE = 3000;
// how stale a provider principal's role may get on an open MQTT connection with no change notification
const ROLE_RECHECK_MS = 30_000;
const authEventLog = loggerWithTag('auth-event');
const mqttLog = loggerForComponent('mqtt');

let AUTHORIZE_LOCAL = get(CONFIG_PARAMS.AUTHENTICATION_AUTHORIZELOCAL) ?? process.env.DEV_MODE;
/** Keeps QoS 1/2 PUBLISH template keys apart from the QoS 0 frame keys in the shared frame cache. */
const QOS_TEMPLATE_KEY = 0x100;
/** Where a QoS 1/2 PUBLISH's packet identifier sits: after the fixed header and the length-prefixed topic. */
function packetIdOffset(packet: Buffer): number {
	let offset = 1;
	while (packet[offset++] & 0x80); // the remaining-length varint
	return offset + 2 + packet.readUInt16BE(offset);
}
/** `properties` is a whole MQTT 5 property section, its length byte first. */
interface EventTypeProperty {
	key: number;
	properties: Buffer;
}
function eventTypeProperty(type: string, key: number): EventTypeProperty {
	const name = Buffer.from('type');
	const value = Buffer.from(type);
	const properties = Buffer.alloc(1 + 1 + 2 + name.length + 2 + value.length);
	properties[0] = properties.length - 1;
	properties[1] = 0x26; // User Property
	properties.writeUInt16BE(name.length, 2);
	name.copy(properties, 4);
	properties.writeUInt16BE(value.length, 4 + name.length);
	value.copy(properties, 6 + name.length);
	return Object.freeze({ key, properties });
}
/** Complete for what SubscriptionsSession delivers; each key keeps clear of the protocol versions and QOS_TEMPLATE_KEY. */
const EVENT_TYPE_PROPERTIES = new Map<string, EventTypeProperty>([
	['put', eventTypeProperty('put', 0x10)],
	['patch', eventTypeProperty('patch', 0x20)],
	['delete', eventTypeProperty('delete', 0x30)],
	['message', eventTypeProperty('message', 0x40)],
]);
/** The most a four-byte Variable Byte Integer holds. */
const MAX_REMAINING_LENGTH = 268_435_455;
function variableByteIntegerLength(value: number): number {
	return value < 0x80 ? 1 : value < 0x4000 ? 2 : value < 0x200000 ? 3 : 4;
}
/** Measured once per shared encoding, so a fan-out does not scan a text payload per subscriber. */
function payloadLength(encoding: SharedMessageEncoding, payload: unknown): number {
	let length = encoding.payloadBytes;
	if (length === undefined) {
		if (typeof payload === 'string') length = Buffer.byteLength(payload);
		else if (Buffer.isBuffer(payload)) length = payload.length;
		// mqtt-packet sends nothing for a falsy payload, and rejects anything but text or a Buffer
		else if (!payload) length = 0;
		else throw new TypeError(`An MQTT payload must be a string or a Buffer, not ${typeof payload}`);
		encoding.payloadBytes = length;
	}
	return length;
}
function typedFits(
	typed: EventTypeProperty,
	topicBytes: number,
	payloadBytes: number,
	qos: number,
	maximumPacketSize: number | undefined
): boolean {
	const remaining = 2 + topicBytes + (qos > 0 ? 2 : 0) + typed.properties.length + payloadBytes;
	return (
		remaining <= MAX_REMAINING_LENGTH &&
		(!maximumPacketSize || 1 + variableByteIntegerLength(remaining) + remaining <= maximumPacketSize)
	);
}
/** A v5 PUBLISH carrying its event's `type`, written in one pass: mqtt-packet's generic property writer costs more than the rest of the frame. */
function typedPublish(
	topic: string,
	payload: Buffer | string | undefined,
	payloadBytes: number,
	qos: number,
	messageId: number,
	dup: boolean,
	typed: EventTypeProperty
): Buffer {
	const remaining = 2 + Buffer.byteLength(topic) + (qos > 0 ? 2 : 0) + typed.properties.length + payloadBytes;
	const frame = Buffer.allocUnsafe(1 + variableByteIntegerLength(remaining) + remaining);
	frame[0] = 0x30 | (dup ? 0x08 : 0) | (qos << 1);
	let offset = 1;
	let rest = remaining;
	do {
		const digit = rest & 0x7f;
		rest >>>= 7;
		frame[offset++] = rest > 0 ? digit | 0x80 : digit;
	} while (rest > 0);
	const topicLength = frame.write(topic, offset + 2);
	frame.writeUInt16BE(topicLength, offset);
	offset += 2 + topicLength;
	if (qos > 0) offset = frame.writeUInt16BE(messageId, offset);
	offset += typed.properties.copy(frame, offset);
	if (typeof payload === 'string') frame.write(payload, offset);
	else if (payload) frame.set(payload, offset);
	return frame;
}
function untypedPublish(topic: string, payload, qos: QoS, messageId: number | undefined, mqttOptions): Buffer {
	return generate({ cmd: 'publish', topic, payload, messageId, qos, dup: false, retain: false }, mqttOptions);
}
/** The first byte of each acknowledgement packet (PUBREL's carries its required flags), by its name. */
const ACKNOWLEDGEMENT_COMMANDS = { 0x40: 'puback', 0x50: 'pubrec', 0x62: 'pubrel', 0x70: 'pubcomp' };
/**
 * Whether data is nothing but whole acknowledgements (PUBACK, PUBREC, PUBREL, PUBCOMP) of the 4-byte form
 * every protocol version shares: success, with no reason code or properties.
 */
function onlyAcknowledgements(data: any): boolean {
	const length = data?.length;
	if (!(length > 0) || length % 4 !== 0 || !Buffer.isBuffer(data)) return false;
	for (let offset = 0; offset < length; offset += 4) {
		if (ACKNOWLEDGEMENT_COMMANDS[data[offset]] === undefined || data[offset + 1] !== 2) return false;
	}
	return true;
}
/** The packet mqtt-packet's parser emits for a 4-byte acknowledgement; only v5 gives it a reason code. */
function acknowledgementPacket(firstByte: number, messageId: number, protocolVersion: number) {
	const packet: any = {
		cmd: ACKNOWLEDGEMENT_COMMANDS[firstByte],
		retain: false,
		qos: (firstByte >> 1) & 3,
		dup: false,
		length: 2,
		topic: null,
		payload: null,
		messageId,
	};
	if (protocolVersion === 5) packet.reasonCode = 0;
	return packet;
}

onStartup(() => {
	AUTHORIZE_LOCAL = get(CONFIG_PARAMS.AUTHENTICATION_AUTHORIZELOCAL) ?? process.env.DEV_MODE;
});
/** Test mode: trust loopback connections. Returns a function that restores the previous setting. */
export function bypassAuth(): () => void {
	const previous = AUTHORIZE_LOCAL;
	AUTHORIZE_LOCAL = true;
	return () => {
		AUTHORIZE_LOCAL = previous;
	};
}

const authorizeLocal = (remoteAddress: string) => AUTHORIZE_LOCAL && isLocalPeerAddress(remoteAddress);

// shared by every connection, rather than a closure each connection keeps
function logWebSocketError(this: any, error) {
	markClose(this, MQTT_REASON.SOCKET_ERROR);
	mqttLog.info?.('WebSocket error', error);
}
function logSocketError(this: any, error) {
	markClose(this, MQTT_REASON.SOCKET_ERROR);
	mqttLog.info?.('Socket error', error);
}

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
	const mtls = network?.mtls;
	if (webSocket)
		(server as any).ws(
			(ws, request, chainCompletion, next: any) => {
				// a host that calls the chain without a handshake sets no negotiated token
				if ((request.webSocketProtocol ?? request.headers.get('sec-websocket-protocol')) !== 'mqtt') {
					return next(ws, request, chainCompletion);
				}
				// the HTTP listener stays open through every shutdown drain, so a draining worker still receives these
				if (draining) {
					ws.on('error', logWebSocketError);
					recordRefusal(MQTT_REASON.SHUTDOWN, 'connect');
					return closeAndStopReading(ws, WEBSOCKET_GOING_AWAY, 'Server shutting down');
				}

				emitEvent('connection', ws);
				mqttLog.debug?.('Received WebSocket connection for MQTT from', ws._socket.remoteAddress);
				// Both WebSocket entry points invoke this listener synchronously with the HTTP chain still
				// pending (server/http.ts), so authentication has not recorded a credential rejection yet.
				// It settles on the same promise the session principal comes from. The handlers below still
				// attach synchronously, and hold what arrives in the meantime.
				const authenticated = Promise.resolve(chainCompletion).then(() => {
					assertNoDeferredCredentialRejection(request);
					return request?.user;
				});
				const sendFrame = (message) => {
					ws.send(message);
				};
				// held only on a Node socket: uWS's shim has no cork, and Bun's is unverified
				const rawSocket = ws._socket;
				const send = !isBun && typeof rawSocket?.cork === 'function' ? holdingWriter(rawSocket, sendFrame) : sendFrame;
				// the principal is set at the verdict, before any held frame is parsed
				const { onMessage, onClose, setUser, connection } = onSocket(ws, send, request, undefined, mqttSettings);
				// unparsed until the verdict: a parsed packet costs more than its bytes, and each would wait
				// on the verdict in a handler of its own
				let heldFrames: Buffer[] | undefined = [];
				const withinPreVerdictBudget = preVerdictBudget();
				const holdFrame = (data) => {
					if (withinPreVerdictBudget(data.length)) return heldFrames?.push(data);
					heldFrames = undefined;
					mqttLog.info?.('Closing MQTT WebSocket connection,', PRE_VERDICT_LIMIT_REASON);
					if (connection) refuseConnection(connection, MQTT_REASON.PROTOCOL_ERROR);
					closeAndStopReading(ws, WEBSOCKET_MESSAGE_TOO_BIG, PRE_VERDICT_LIMIT_REASON, holdFrame);
				};
				ws.on('message', holdFrame);
				ws.on('close', () => {
					heldFrames = undefined;
					onClose();
				});
				ws.on('error', logWebSocketError);
				authenticated.then(
					(user) => {
						setUser(user);
						const admittedFrames = heldFrames;
						// a shutdown can start the close before the verdict; the bounded listener stays
						if (!admittedFrames || ws.readyState > WEBSOCKET_OPEN) return;
						heldFrames = undefined;
						ws.removeListener('message', holdFrame);
						ws.on('message', onMessage);
						for (const frame of admittedFrames) {
							// a held packet can close the connection, and a shutdown can overtake the verdict
							if (ws.readyState > WEBSOCKET_OPEN) break;
							onMessage(frame);
						}
					},
					(error) => {
						if (!heldFrames) return;
						heldFrames = undefined;
						mqttLog.info?.('Closing MQTT WebSocket connection, authentication was rejected', error);
						// read the records rather than the error: both hold a client-safe message, while an
						// arbitrary chain rejection landing here would not
						const deferred = getDeferredCredentialRejection(request);
						const inPlace = getAuthenticationRejectedInPlace(request);
						const rejection = deferred ?? inPlace;
						if (connection) refuseConnection(connection, webSocketRefusalReason(deferred, inPlace?.cause));
						closeAndStopReading(
							ws,
							WEBSOCKET_UNAUTHORIZED_CLOSE_CODE,
							toCloseReason(rejection?.message ?? 'Unauthorized'),
							holdFrame
						);
					}
				);
			},
			{ ...webSocket, after: 'authentication', subProtocol: 'mqtt' }
		); // if there is no port, we are piggy-backing off of default app http server
	// standard TCP socket
	if (port || securePort) {
		mqttListeners.push(
			server.socket(
				async (socket) => {
					if (draining) {
						recordRefusal(MQTT_REASON.SHUTDOWN, 'connect');
						return socket.on('error', logSocketError).end();
					}
					let user;
					const admission: { provenance?: UserProvenance } = {};
					emitEvent('connection', socket);
					mqttLog.debug?.(
						`Received ${(socket as any).getCertificate ? 'SSL' : 'TCP'} connection for MQTT from ${socket.remoteAddress}`
					);
					if (mtls) {
						if ((socket as any).authorized) {
							let certificateRefusal: MqttReason = MQTT_REASON.CERTIFICATE_UNVERIFIED;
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
										certificateRefusal = verificationRefusalReason(verificationResult.status);
										throw new Error('Certificate revoked or verification failed');
									}
								}

								let username = mtls.user;
								if (username !== null) {
									// null means no user is defined from certificate, need regular authentication as well
									if (username === undefined || username === 'Common Name' || username === 'CN')
										username = (socket as any).getPeerCertificate().subject.CN;
									try {
										const getUser = server.getUser;
										user = certificatePrincipal(await getTrackedUser(username, null, null, admission, server), getUser);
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
										certificateRefusal = isCredentialRejection(error)
											? MQTT_REASON.BAD_CREDENTIALS
											: MQTT_REASON.SERVER_ERROR;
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
								// the connection goes on, and can still be admitted by credentials in its CONNECT
								recordRefusal(certificateRefusal, 'certificate');
								emitEvent('error', error, socket);
								mqttLog.error?.(error);
							}
						} else if (mtls.required) {
							const authorizationError = (socket as any).authorizationError;
							recordRefusal(
								authorizationError ? certificateRefusalReason(authorizationError) : MQTT_REASON.CERTIFICATE_MISSING,
								'connect'
							);
							mqttLog.info?.(
								`Unauthorized connection attempt, no authorized client certificate provided, error: ${(socket as any).authorizationError}`
							);
							return socket.end();
						} else if (
							(socket as any).authorizationError &&
							Object.keys((socket as any).getPeerCertificate?.() ?? {}).length > 0
						) {
							// optional mTLS: the connection goes on without the certificate TLS rejected; a client that
							// presented none also carries an authorizationError, and was refused nothing
							recordRefusal(certificateRefusalReason((socket as any).authorizationError), 'certificate');
						}
					}
					if (!user && authorizeLocal(socket.remoteAddress)) {
						user = localPrincipal();
						mqttLog.debug?.('Auto-authorizing local connection');
					}

					const write = (message) => socket.write(message);
					const send = typeof socket.cork === 'function' ? holdingWriter(socket, write) : write;
					const { onMessage, onClose } = onSocket(socket, send, null, user, mqttSettings, admission.provenance);
					socket.on('data', onMessage);
					socket.on('close', onClose);
					socket.on('error', logSocketError);
				},
				{ port, securePort, mtls, usageType: 'mqtt' }
			)
		);
		// a process stop can reach this worker before its components finish loading
		if (draining) mqttListeners.at(-1)?.[STOP_ACCEPTING]?.();
	}
}
/** MQTT v5 reason codes for a client breaking the protocol: malformed, protocol error, receive maximum, topic alias, size. */
const CLIENT_VIOLATION_CODES = new Set([0x81, 0x82, 0x93, 0x94, 0x95]);
function closeCauseFor(error: any): MqttReason {
	return CLIENT_VIOLATION_CODES.has(error?.mqttReasonCode) ? MQTT_REASON.PROTOCOL_ERROR : MQTT_REASON.SERVER_ERROR;
}
function webSocketRefusalReason(deferred: unknown, inPlaceCause: string | undefined): MqttReason {
	if (deferred || inPlaceCause === 'credentials') return MQTT_REASON.BAD_CREDENTIALS;
	if (inPlaceCause === 'certificate') return MQTT_REASON.CERTIFICATE_UNVERIFIED;
	return MQTT_REASON.SERVER_ERROR;
}
const SERVER_SHUTTING_DOWN = 0x8b; // MQTT v5 DISCONNECT reason code
const WEBSOCKET_GOING_AWAY = 1001;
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
	unavailable: { reasonCode: 0x88, returnCode: 3 },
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
function refusalReasonFor(error: any): MqttReason {
	if (isNotAuthorized(error)) return MQTT_REASON.NOT_AUTHORIZED;
	return error?.statusCode === 404 ? MQTT_REASON.TOPIC_INVALID : MQTT_REASON.SERVER_ERROR;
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
	mqttOptions: { protocolVersion: number };
	send: (data: any) => void;
	socket: any;
	/** Set once the CONNECT is accepted; a connection with one ends with exactly one `mqtt-disconnect`. */
	session: DurableSubscriptionsSession | undefined;
	disconnectRecorded: boolean;
	publishing?: number;
	publishesFinished?: () => void;
	drainingWill?: boolean;
	/** A connection is refused at most once, however many packets it sends after the first refusal. */
	refused: boolean;
	/** Its DISCONNECT is sent and its socket is closing: a shutdown still takes its will, and sends it nothing more. */
	closing?: boolean;
}
const liveConnections = new Set<MqttConnection>();
const mqttListeners: (SocketServer | void)[] = [];
let draining = false;

function refuseConnection(connection: MqttConnection, reason: MqttReason) {
	if (connection.refused) return;
	connection.refused = true;
	recordRefusal(reason, 'connect');
}
function recordConnectionEnd(connection: MqttConnection, cause: MqttReason) {
	// a CONNECT that completes sets `session` even on a connection already refused, which was not accepted
	if (connection.session === undefined || connection.refused || connection.disconnectRecorded) return;
	connection.disconnectRecorded = true;
	recordDisconnect(cause);
}
/** Settles once every CONNECT so far for each client id on this thread has finished or given up its turn. */
const connecting = new Map<string, Promise<void>>();
/**
 * Each client id's sessions on this thread, kept until their last save settles so a takeover can wait for it: the
 * session itself while it is the only one, as it is for nearly every client, and a set only while connections overlap.
 */
const clientSessions = new Map<string, DurableSubscriptionsSession | Set<DurableSubscriptionsSession>>();
let takeoverTimeout = 10_000;

export function resetShutdownDrainForTests() {
	draining = false;
	preparingWills = undefined;
	closingClients = undefined;
}

export function setTakeoverTimeoutForTests(milliseconds: number): number {
	const previous = takeoverTimeout;
	takeoverTimeout = milliseconds;
	return previous;
}

function clientSessionsOf(clientId: string): DurableSubscriptionsSession[] {
	const held = clientSessions.get(clientId);
	return held === undefined ? [] : held instanceof Set ? [...held] : [held];
}

function addClientSession(session: DurableSubscriptionsSession) {
	const clientId = session.sessionId;
	if (!clientId) return;
	const held = clientSessions.get(clientId);
	if (held === undefined) clientSessions.set(clientId, session);
	else if (held instanceof Set) held.add(session);
	else if (held !== session) clientSessions.set(clientId, new Set([held, session]));
}

function holdsClientSession(session: DurableSubscriptionsSession): boolean {
	if (!session) return false;
	const held = clientSessions.get(session.sessionId);
	return held === session || (held instanceof Set && held.has(session));
}

function releaseClientSession(session: DurableSubscriptionsSession) {
	if (!holdsClientSession(session)) return;
	const writes = session.writes;
	Promise.resolve(writes).then(() => {
		if (session.writes !== writes) return releaseClientSession(session);
		const held = clientSessions.get(session.sessionId);
		if (held === session) clientSessions.delete(session.sessionId);
		else if (held instanceof Set && held.delete(session) && held.size === 0) clientSessions.delete(session.sessionId);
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

let preparingWills: Promise<() => Promise<void>>;
export function prepareWills(deadlineMs: number, signal?: AbortSignal, workerRestart = false) {
	return (preparingWills ??= prepareShutdownWills(deadlineMs, signal, workerRestart));
}
let closingClients: Promise<void>;
export function disconnectClientsForShutdown(
	deadlineMs = Date.now() + 5000,
	signal?: AbortSignal,
	workerRestart = false
) {
	return (closingClients ??= prepareWills(deadlineMs, signal, workerRestart).then((close) => close()));
}

async function prepareShutdownWills(
	deadlineMs: number,
	signal: AbortSignal | undefined,
	workerRestart: boolean
): Promise<() => Promise<void>> {
	draining = true;
	for (const listening of mqttListeners) listening?.[STOP_ACCEPTING]?.();
	if (liveConnections.size === 0) return async () => {};
	const deadline = Math.min(deadlineMs, Date.now() + 5000);
	const settled: { session: DurableSubscriptionsSession; id: [string, string] }[] = [];
	let closed = false;
	let finished = false;
	const stop = new AbortController();
	const abort = () => stop.abort();
	signal?.addEventListener('abort', abort, { once: true });
	const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
	if (signal?.aborted) abort();
	const wills = Array.from(liveConnections).filter((connection) => connection.session?.willId);
	let confirmations = 0;
	try {
		confirmations = listReplicationPeers().length;
	} catch (error) {
		mqttLog.warn('Could not read replication peers to confirm MQTT shutdown wills', error);
	}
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
			if ((await session.publishWill(id, confirmations, stop.signal)) && !workerRestart) {
				if (closed) await session.deleteShutdownWill(id);
				else settled.push({ session, id });
			}
		});
		await Promise.race([
			Promise.allSettled(publications).then((results) => {
				for (const result of results)
					if (result.status === 'rejected' && !stop.signal.aborted)
						mqttLog.warn('MQTT shutdown will failed', result.reason);
			}),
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
		closed = true;
		const disconnectPacket = generate({ cmd: 'disconnect', reasonCode: SERVER_SHUTTING_DOWN } as any, {
			protocolVersion: 5,
		});
		for (const connection of liveConnections) {
			// one already closing has sent its DISCONNECT, its last packet, and ended its socket
			const alreadyClosing = connection.closing;
			connection.closing = true;
			try {
				// recorded now: the close events can arrive after the exit flush has sent its last report
				markClose(connection.socket, MQTT_REASON.SHUTDOWN);
				recordConnectionEnd(connection, closeCauseOf(connection.socket));
				if (!alreadyClosing && connection.mqttOptions.protocolVersion >= 5) connection.send(disconnectPacket);
			} catch (error) {
				mqttLog.debug?.('Could not notify MQTT connection of shutdown', error);
			} finally {
				try {
					if (!alreadyClosing) closeSocket(connection.socket);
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
		drain: (deadline, signal) => disconnectClientsForShutdown(deadline, signal, true),
	});
}

/**
 * mqtt-packet's parser buffers a packet's bytes in a stream of its own and is stateless between packets, so the
 * parsers here serve every connection on this thread that is between packets. A connection holds one of its own
 * while a packet it began is incomplete, and while it streams packets across reads: it gives the parser back
 * once two reads in a row end between packets, so a quiet client holds none, and one whose packets straddle
 * reads does not take a parser for each.
 */
const idleParsers: any[] = [];
const MAX_IDLE_PARSERS = 64;
/** What a connection may send before its CONNECT is complete, and again behind it until its session is ready. */
export const MAX_BYTES_BEFORE_CONNECT = 4 * 1024 * 1024;
/** The packets that may wait behind a CONNECT whose session is still being set up. */
export const MAX_PACKETS_BEFORE_SESSION = 1024;
const AWAITING_CONNECT = 0;
const CONNECT_RECEIVED = 1;
const REFUSED = 2;
const SESSION_READY = 3;
function newParser() {
	const parser: any = makeParser({ protocolVersion: 5 });
	parser.target = null;
	// the connection parsing with it, which a parse error closes
	parser.connection = null;
	// the parser goes along so that a refusal can stop it mid-message
	parser.on('packet', (packet) => parser.target(packet, parser));
	parser.on('error', (error) => parseFailed(parser.connection, error));
	return parser;
}
/** What mqtt-packet's parser reads its settings for: the protocol version, and whether a client is a bridge. */
const PARSER_SETTINGS = {
	3: Object.freeze({ protocolVersion: 3 }),
	4: Object.freeze({ protocolVersion: 4 }),
	5: Object.freeze({ protocolVersion: 5 }),
};
/** A CONNECT becomes the parser's settings: what the next packets parse by is kept, not the packet itself. */
function parserSettingsFor(settings: any) {
	if (!settings.bridgeMode && PARSER_SETTINGS[settings.protocolVersion] === settings) return settings;
	if (settings.bridgeMode) return { protocolVersion: settings.protocolVersion, bridgeMode: true };
	return PARSER_SETTINGS[settings.protocolVersion] ?? { protocolVersion: settings.protocolVersion };
}

/**
 * A writer that can hold a run of packets for one writev on `socket`, the TCP socket that `write` sends on
 * (directly, or as WebSocket frames). The session holds its sends while one of its deliveries sends more than one
 * message (the drain in DurableSubscriptionsSession.ts) and releases them when that turn ends, so a burst to one
 * client costs a write syscall per turn, not per packet, and no other client's work runs between a packet and its
 * write. The `ws` library corks around each frame's header and payload; that nests inside this hold. Past
 * MAX_HELD_BYTES what is held goes out at once, keeping it far below the socket's high-water mark, so
 * `writableNeedDrain`, which the delivery path waits on, still means the kernel is not taking what was written.
 */
const MAX_HELD_BYTES = 4096;
function holdingWriter(socket, send: (packet: Buffer) => void) {
	let holding = false;
	const write = (packet: Buffer) => {
		if (holding && socket.writableLength + packet.length > MAX_HELD_BYTES) {
			socket.uncork();
			socket.cork();
		}
		send(packet);
	};
	write.hold = () => {
		if (holding) return;
		holding = true;
		socket.cork();
	};
	write.release = () => {
		if (!holding) return;
		holding = false;
		socket.uncork();
	};
	return write;
}

/** Analytics stay per subscriber even when the packet itself is shared across them. */
function sendPacket(send: (packet: Buffer) => void, packet: Buffer, methodName: string, path?: string) {
	send(packet);
	recordAction(packet.length, 'bytes-sent', path, methodName, 'mqtt');
}
function packetMethodName(packet) {
	return packet.qos > 0 ? packet.cmd + ',qos=' + packet.qos : packet.cmd;
}
function emitMqttEvent(mqttSettings, type: string, ...args: any[]) {
	try {
		mqttSettings.events.emit(type, ...args);
	} catch (error) {
		mqttLog.warn?.(`Error emitting MQTT event '${type}':`, error);
	}
}
function refuseDrainingConnect(connection: MqttConnection, protocolVersion: number, disconnected: boolean) {
	liveConnections.delete(connection);
	const { socket } = connection;
	// a WebSocket's readyState is numeric (1 is open); a net.Socket's is a string, so it is judged by writableEnded
	const webSocketClosing = typeof socket.readyState === 'number' && socket.readyState !== 1;
	if (disconnected || socket.writableEnded || socket.destroyed || webSocketClosing) return;
	refuseConnection(connection, MQTT_REASON.SHUTDOWN);
	connection.mqttOptions.protocolVersion = protocolVersion;
	try {
		connection.send(generate({ cmd: 'connack', ...CONNACK_REFUSALS.unavailable } as any, connection.mqttOptions));
	} catch (error) {
		mqttLog.debug?.('Could not refuse an MQTT CONNECT during shutdown', error);
	} finally {
		closeSocket(socket);
	}
}
let closeGrace = 10_000;
export function setCloseGraceForTests(milliseconds: number): number {
	const previous = closeGrace;
	closeGrace = milliseconds;
	return previous;
}
function closeSocket(socket) {
	return socket.close ? socket.close() : socket.end();
}
function dropSocket(socket) {
	if (socket?.destroy) socket.destroy();
	else socket?.terminate?.();
}
function parseFailed(connection: MqttConnection | null, error) {
	mqttLog.warn?.('MQTT parsing error, closing connection:', error?.message);
	const socket = connection?.socket;
	if (connection && connection.session === undefined) {
		const reason = parseFailureReason(error);
		refuseConnection(connection, reason);
		markClose(socket, reason);
	} else markClose(socket, MQTT_REASON.PROTOCOL_ERROR);
	dropSocket(socket);
}
function releaseParser(reading) {
	reading.target = reading.connection = null;
	if (idleParsers.length < MAX_IDLE_PARSERS) idleParsers.push(reading);
}

let addingMetrics,
	numberOfConnections = 0;
function reportConnections(metrics) {
	if (numberOfConnections > 0)
		metrics.push({
			metric: 'mqtt-connections',
			connections: numberOfConnections,
			byThread: true,
		});
	reportDeliveryHealth(metrics, liveConnections);
}
function onSocket(socket, send, request, user, mqttSettings, userProvenance?: UserProvenance) {
	if (!addingMetrics) {
		addingMetrics = true;
		addAnalyticsListener(reportConnections);
	}
	// What a connection keeps lives in this scope for as long as it is open, so helpers that need nothing of it are
	// module functions, and what only some connections need (a stall timer's callback) is built when they do.
	let disconnected;
	// set by a failed delivery, so sibling subscriptions stop writing before the aborted socket's 'close' arrives
	let aborted = false;
	// an identity-provider principal's token has no other revocation than its expiry, which ends the connection
	let authExpiryTimer: ReturnType<typeof setTimeout> | undefined;
	numberOfConnections++;
	const mqttOptions = { protocolVersion: 4 };
	if (draining) {
		// announced before an asynchronous admission step that the drain overtook
		recordRefusal(MQTT_REASON.SHUTDOWN, 'connect');
		closeSocket(socket);
		numberOfConnections--;
		return {
			onMessage() {},
			setUser() {},
			onClose() {
				if (disconnected) return;
				disconnected = true;
				emitMqttEvent(mqttSettings, 'disconnected', undefined, socket);
			},
		};
	}
	const connection: MqttConnection = {
		mqttOptions,
		send,
		socket,
		session: undefined,
		disconnectRecorded: false,
		refused: false,
		closing: false,
	};
	liveConnections.add(connection);
	let session: DurableSubscriptionsSession;
	/** A SUBSCRIBE that settles after the session or the connection ended was cancelled, not refused. */
	function subscriberGone() {
		return session.terminated || disconnected || aborted || !liveConnections.has(connection);
	}
	function closeConnection(error?: Error) {
		// a failure can reach here through its session and again through the packet that raised it
		if (connection.closing) return;
		connection.closing = true;
		if (error) markClose(socket, closeCauseFor(error));
		aborted = true;
		const overflowed = error instanceof SubscriptionOverflowError;
		if (overflowed) {
			// the keepalive could drop the connection before a client that reads again takes its DISCONNECT
			session?.stopKeepalive?.();
			try {
				recordActionBinary(true, METRIC.SUBSCRIPTION_OVERFLOW, 'mqtt');
			} catch (recordError) {
				mqttLog.warn?.('Could not record a subscription overflow', recordError);
			}
		}
		try {
			if (mqttOptions.protocolVersion >= 5) {
				const packet: any = {
					cmd: 'disconnect',
					reasonCode: error ? ((error as any).mqttReasonCode ?? (isNotAuthorized(error) ? 0x87 : 0x83)) : 0x8e,
				};
				// as for PUBACK: only failures this layer describes itself are safe to hand a client
				const describable =
					error instanceof DatabaseGenerationChangedError ||
					error instanceof ResumeHistoryUnavailableError ||
					error instanceof SubscriptionOverflowError ||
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
			// A peer that is gone, or stopped reading, never answers the end. Its keepalive drops it then; with none
			// running (an overflow stopped it, or the client asked for none) this does.
			if (!session?.keepaliveTimer) {
				const dropTimer = setTimeout(dropSocket, closeGrace, socket).unref();
				// before the close: a transport can emit 'close' from within it
				socket.once('close', () => clearTimeout(dropTimer));
			}
			closeSocket(socket);
		}
	}
	// [MQTT-3.1.2-29]: a client that asks for no problem information must not be sent a reason
	// string on a PUBACK/PUBREC, and [MQTT-3.1.2-24] caps what it will accept at all.
	let sendProblemInformation = true;
	let maximumPacketSize: number | undefined;
	let parser: any;
	let midPacket = false;
	let lastReadStraddled = false;
	let parserSettings = PARSER_SETTINGS[5];
	// A connection has no session until its CONNECT is accepted, and until then what it sends is refused or bounded
	// (server/serverHelpers/DESIGN.md, "A connection the server has not admitted costs only bounded bytes").
	let admission = AWAITING_CONNECT;
	let bytesBeforeSession = 0;
	let packetsBeforeSession = 0;
	/** `reading` is the parser inside parse(), which stops there: one message can hold millions of packets. */
	function refuse(reason: string, reading?: any) {
		// also when a refused CONNECT has already ended the connection, and its CONNACK is still going out
		if (reading) reading.error = new Error(reason);
		if (admission === REFUSED) return;
		// an accepted connection is not refused: breaking the protocol is the cause of its disconnect
		if (admission !== SESSION_READY) refuseConnection(connection, MQTT_REASON.PROTOCOL_ERROR);
		markClose(socket, MQTT_REASON.PROTOCOL_ERROR);
		admission = REFUSED;
		mqttLog.info?.(reason + ', closing connection');
		if (socket?.destroy) socket.destroy();
		else socket?.terminate();
	}
	function onMessage(data) {
		if (connection.closing) return;
		// a destroyed socket can still deliver what it had already read
		if (admission === REFUSED) {
			parser = undefined;
			return;
		}
		if (!midPacket && onlyAcknowledgements(data)) {
			// a second read in a row that ends between packets: a parser kept for a stream goes back
			if (parser) {
				releaseParser(parser);
				parser = undefined;
			}
			for (let offset = 0; offset < data.length && admission !== REFUSED; offset += 4) {
				handlePacket(acknowledgementPacket(data[offset], data.readUInt16BE(offset + 2), mqttOptions.protocolVersion));
			}
			return;
		}
		// taken out of the idle ones while it parses, since a packet it emits can lead, in the same turn, to data
		// for another connection
		let reading = parser;
		if (!reading) {
			reading = idleParsers.pop() ?? newParser();
			reading.target = handlePacket;
			reading.connection = connection;
			reading.settings = parserSettings;
		}
		let remaining: number;
		try {
			remaining = reading.parse(data);
		} finally {
			// parsing a CONNECT makes its packet, credentials included, the parser's settings: what the next packets
			// parse by is kept instead
			if (reading.settings !== parserSettings) reading.settings = parserSettings = parserSettingsFor(reading.settings);
		}
		// The parser consumes a packet's fixed header before its body arrives, so holding no bytes does not
		// mean it is between packets; its state counter returns to 0 only once a packet is complete.
		if (admission !== SESSION_READY) {
			// counted per read, so a packet still arriving is counted too
			if (admission !== REFUSED && (bytesBeforeSession += data.length) > MAX_BYTES_BEFORE_CONNECT)
				refuse('Received too much data before the MQTT CONNECT was accepted');
			if (admission === REFUSED) {
				// not pooled: it still holds the rest of the message
				parser = undefined;
				return;
			}
		}
		midPacket = !(remaining === 0 && reading._stateCounter === 0 && !reading.error);
		// uWS runs the close handler inside parse() when a DISCONNECT closes the socket
		if (midPacket || lastReadStraddled) parser = disconnected ? undefined : reading;
		else {
			releaseParser(reading);
			parser = undefined;
		}
		lastReadStraddled = midPacket;
	}
	let seenUserChanges: number | undefined;
	let nextRoleCheck = 0;
	let rulesAtAuthentication = rowAccessRulesVersion();
	// closed at its next packet or delivery once its provider, role or @rowAccess rules change: the client reconnects
	// with its token, verified under the provider and role as they are now, and resubscribes under the rules as they are
	// now (a rule change has already ended its table subscriptions). A role is reread after a change notification, and at
	// most ROLE_RECHECK_MS apart regardless, since an hdb_role that keeps no audit log sends none.
	function providerChanged(): boolean {
		if (!principalStale()) return false;
		if (!connection.closing)
			closeConnection(Object.assign(new Error('Identity provider changed'), { mqttReasonCode: 0x87 }));
		return true;
	}
	function principalStale(): boolean {
		if (!isProviderPrincipal(user)) return false;
		if (isCurrentProviderPrincipal(user) && rowAccessRulesVersion() === rulesAtAuthentication) {
			const userChanges = userChangeCount();
			// monotonic, so a wall-clock step back does not postpone the recheck
			const now = performance.now();
			if (userChanges === seenUserChanges && now < nextRoleCheck) return false;
			let current: boolean;
			try {
				current = isCurrentUser(user);
			} catch {
				current = false;
			}
			if (current) {
				seenUserChanges = userChanges;
				nextRoleCheck = now + ROLE_RECHECK_MS;
				return false;
			}
		}
		return true;
	}
	/** A CONNECT to refuse with a CONNACK: its provider or role changed, or its token lapsed, while it waited. */
	function admissionLapsed(): boolean {
		return principalStale() || (isProviderPrincipal(user) && user.authExpiresAt * 1000 <= Date.now());
	}
	function armAuthExpiry(expiresAt: number) {
		clearTimeout(authExpiryTimer);
		// setTimeout holds at most 2^31-1 ms; a later expiry re-arms when that fires
		const remaining = Math.min(Math.max(expiresAt * 1000 - Date.now(), 0), 0x7fffffff);
		authExpiryTimer = setTimeout(() => {
			if (disconnected || connection.closing || aborted) return;
			if (expiresAt * 1000 > Date.now()) return armAuthExpiry(expiresAt);
			// 0xA0, Maximum connect time: the client reconnects with a fresh token
			closeConnection(Object.assign(new Error('Authentication expired'), { mqttReasonCode: 0xa0 }));
		}, remaining);
		authExpiryTimer.unref?.();
	}
	function onClose() {
		clearTimeout(authExpiryTimer);
		// not pooled: one held mid-packet has that packet's bytes, which a socket outliving its close would also keep
		parser = undefined;
		numberOfConnections--;
		liveConnections.delete(connection);
		recordConnectionEnd(connection, closeCauseOf(socket) ?? MQTT_REASON.CONNECTION_LOST);
		if (!disconnected) {
			disconnected = true;
			session?.disconnect?.(false, connection.drainingWill);
			emitMqttEvent(mqttSettings, 'disconnected', session, socket);
			mqttSettings.sessions.delete(session);
			releaseClientSession(session);
			recordActionBinary(false, 'connection', 'mqtt', 'disconnect');
			mqttLog.debug?.('MQTT connection was closed', socket.remoteAddress);
		}
	}

	// The delivery path is built here rather than where the CONNECT installs it, so what a connection keeps for its
	// deliveries is this scope, not that packet's handling: the CONNECT packet (its credentials included) and the
	// helpers of that call would otherwise live as long as the connection.
	// A failed delivery aborts the connection: ending only the session would leave the client connected
	// and receiving nothing. An abort, unlike a graceful end, closes without waiting on the peer, and
	// onClose ends the session.
	const failDelivery = (error) => {
		mqttLog.error?.(error);
		aborted = true;
		markClose(socket, MQTT_REASON.SERVER_ERROR);
		// what this turn sent before the failed delivery goes out, as it would had it not been held
		send.release?.();
		// a closing connection has its DISCONNECT queued, which a destroy would discard
		if (!connection.closing) dropSocket(socket);
		return false;
	};
	// consecutive messages under one topic string (a record's, or one fan-out's) share its first
	// level, so it is sliced out once rather than per message
	let lastTopic: string;
	let lastGeneralTopic: string;
	// returns a promise only on socket back-pressure, so a delivery costs the session no microtask
	const deliver = (topic, payload, encoding, messageId, subscription, dup, latencySample, eventType) => {
		try {
			if (topic !== lastTopic) {
				const slashIndex = topic.indexOf('/', 1);
				lastGeneralTopic = slashIndex > 0 ? topic.slice(0, slashIndex) : topic;
				lastTopic = topic;
			}
			const generalTopic = lastGeneralTopic;
			const qos = subscription.qos || 0;
			let typed = mqttOptions.protocolVersion === 5 ? EVENT_TYPE_PROPERTIES.get(eventType) : undefined;
			if (typed !== undefined) {
				const payloadBytes = payloadLength(encoding, payload);
				// a UTF-16 code unit is at most 3 UTF-8 bytes, so the topic is measured only for a frame near a limit
				if (!typedFits(typed, 3 * topic.length, payloadBytes, qos, maximumPacketSize)) {
					// a frame the property would not fit in goes without it, as a SUBACK drops its reason
					if (!typedFits(typed, topicByteLength(encoding, topic), payloadBytes, qos, maximumPacketSize))
						typed = undefined;
				}
			}
			if (qos > 0 && messageId && !dup) {
				// A QoS 1/2 PUBLISH differs between its subscribers only in the packet identifier, so
				// one generated frame serves as the template and each subscriber gets a copy with its
				// own identifier written in, rather than re-encoding the payload into a new packet.
				// Templates share the frame cache under a key apart from the protocol versions QoS 0
				// frames use. A resend (dup) is generated on its own.
				const key = QOS_TEMPLATE_KEY * qos + mqttOptions.protocolVersion + (typed?.key ?? 0);
				const template = getSharedFrame(encoding, key, topic);
				let packet: Buffer;
				if (template === undefined) {
					packet = typed
						? typedPublish(topic, payload, payloadLength(encoding, payload), qos, messageId, false, typed)
						: untypedPublish(topic, payload, qos, messageId, mqttOptions);
					if (encoding.hits > 0) setSharedFrame(encoding, key, topic, packet);
				} else {
					packet = Buffer.allocUnsafe(template.length);
					template.copy(packet);
					packet.writeUInt16BE(messageId, packetIdOffset(template));
				}
				sendPacket(send, packet, qos === 1 ? 'publish,qos=1' : 'publish,qos=' + qos, generalTopic);
			} else if (qos > 0) {
				// mqtt-packet requires a numeric message identifier once qos is non-zero
				const packetData: any = {
					cmd: 'publish',
					topic,
					payload,
					messageId: messageId || 1 + Math.floor(Math.random() * 0xffff),
					qos,
					dup,
				};
				const packet = typed
					? typedPublish(topic, payload, payloadLength(encoding, payload), qos, packetData.messageId, dup, typed)
					: generate(packetData, mqttOptions);
				sendPacket(send, packet, packetMethodName(packetData), generalTopic);
			} else {
				// A QoS 0 PUBLISH carries no message identifier, so the whole packet depends only on
				// the payload, the topic, the protocol version (v5 emits a properties field that
				// v3.1.1 omits) and, in v5, the event type — share it across every QoS 0 subscriber
				// that matches on those.
				// The frame also varies on dup/retain/properties, which are fixed below; anything
				// that starts varying them per subscriber (RETAIN propagation, v5 subscription
				// identifiers) has to join the key or subscribers will be served the wrong flags.
				const key = mqttOptions.protocolVersion + (typed?.key ?? 0);
				let packet = getSharedFrame(encoding, key, topic);
				if (packet === undefined) {
					packet = typed
						? typedPublish(topic, payload, payloadLength(encoding, payload), 0, 0, false, typed)
						: untypedPublish(topic, payload, 0, undefined, mqttOptions);
					// only worth retaining once a second subscriber has shown up; caching a packet
					// for a fan-out of one just pins a whole buffer nothing will read
					if (encoding.hits > 0) setSharedFrame(encoding, key, topic, packet);
				}
				sendPacket(send, packet, 'publish', generalTopic);
			}
			if (latencySample !== undefined && liveConnections.has(connection)) sampleDeliveryLatency(latencySample);
			// wait if there is back-pressure
			const rawSocket = socket._socket ?? socket;
			if (rawSocket.writableNeedDrain) {
				recordBackpressure(true);
				// the uWS shim also emits 'drain' when its connection closes, so the wait reports the loss
				return new Promise((resolve) => rawSocket.once('drain', () => resolve(!rawSocket.closed)));
			}
			return !rawSocket.closed;
		} catch (error) {
			return failDelivery(error);
		}
	};
	const listener = (topic, message, messageId, subscription, version, dup, latencySample, eventType) => {
		try {
			if (disconnected || aborted || connection.closing) {
				// a delivery already past the subscription when the client left, a failed delivery aborted the
				// connection, or the server sent DISCONNECT; onClose ends the session
				mqttLog.debug?.(
					`Session ${session?.sessionId} ${disconnected ? 'disconnected' : aborted ? 'aborted' : 'closing'} while trying to send message to ${topic}`
				);
				return false;
			}
			if (providerChanged()) return false;
			// Every subscriber of a topic serializes the same message to the same bytes, so the
			// payload is encoded once per (message, content type) and reused across all of them.
			const encoding = getSharedMessageEncoding(message, request, version);
			const encoded = encoding.payload;
			// only pay for a promise when the serialization is genuinely still pending
			if (typeof (encoded as any)?.then === 'function') {
				const serialized: any = resolveSharedPayload(encoding, message, request, version).then(
					(payload) =>
						disconnected || aborted || connection.closing || providerChanged()
							? false
							: deliver(topic, payload, encoding, messageId, subscription, dup, latencySample, eventType),
					failDelivery
				);
				serialized[SERIALIZING] = true;
				return serialized;
			}
			return deliver(
				topic,
				encoded as Buffer | string,
				encoding,
				messageId,
				subscription,
				dup,
				latencySample,
				eventType
			);
		} catch (error) {
			return failDelivery(error);
		}
	};

	const handlePacket = async (packet: any, reading?: any) => {
		if (connection.closing) return;
		const command = packet.cmd;
		// before any wait, so a refusal lands in the turn that parsed the packet, and stops its parser
		if (command === 'connect') {
			// [MQTT-3.1.0-2]; each would otherwise start a credential check of its own
			if (admission !== AWAITING_CONNECT) return refuse('Received a second CONNECT', reading);
			admission = CONNECT_RECEIVED;
		}
		if (session) {
			if ((session as any).then) {
				// each waits on the session in a handler of its own, so what may wait is bounded
				if (++packetsBeforeSession > MAX_PACKETS_BEFORE_SESSION)
					return refuse('Received too much data before the MQTT CONNECT was accepted', reading);
				try {
					await session;
				} catch {
					return; // the CONNECT has answered its own failure
				}
				if (!session) return; // the client left before its CONNECT finished
			}
		} else if (command !== 'connect') {
			// no CONNECT yet, or one that was refused or is still checking its credentials
			return refuse('Received packet before connection was established', reading);
		}
		// nothing a client sends after the server's DISCONNECT is acted on
		if (command !== 'connect' && command !== 'disconnect' && (connection.closing || providerChanged())) return;
		if (draining) {
			if (command === 'connect') return refuseDrainingConnect(connection, packet.protocolVersion, disconnected);
			if (connection.drainingWill && command === 'publish') return;
		}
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
					// an identity provider's JWT is accepted as the password; the username is not read
					const password = packet.password ? packet.password.toString() : undefined;
					const providerPayload = password !== undefined ? decodeProviderToken(password) : undefined;
					if (packet.username || providerPayload) {
						try {
							if (providerPayload) {
								rulesAtAuthentication = rowAccessRulesVersion();
								user = await authenticateProviderToken(password, providerPayload);
								userProvenance = undefined;
							} else {
								const admission: { provenance?: UserProvenance } = {};
								user = await getTrackedUser(
									packet.username,
									password ?? packet.password.toString(),
									request,
									admission
								);
								userProvenance = admission.provenance;
							}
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
							emitMqttEvent(mqttSettings, 'auth-failed', packet, socket, error);
							recordActionBinary(false, 'connection', 'mqtt', 'connect');
							// a username with no password fails before the user store is asked
							return refuseWithConnack(
								CONNACK_REFUSALS.badCredentials,
								isCredentialRejection(error) || !packet.password
									? MQTT_REASON.BAD_CREDENTIALS
									: MQTT_REASON.SERVER_ERROR
							);
						}
					}
					if (!user && mqttSettings.requireAuthentication) {
						emitMqttEvent(mqttSettings, 'auth-failed', packet, socket);
						recordActionBinary(false, 'connection', 'mqtt', 'connect');
						return refuseWithConnack(CONNACK_REFUSALS.badCredentials, MQTT_REASON.AUTHENTICATION_REQUIRED);
					}
					const refuseConnect = (error, fallback?) => {
						mqttLog.error?.(error);
						emitMqttEvent(mqttSettings, 'auth-failed', packet, socket, error);
						recordActionBinary(false, 'connection', 'mqtt', 'connect');
						return refuseWithConnack(
							connackRefusalFor(error, packet.protocolVersion, fallback),
							fallback === CONNACK_REFUSALS.notAuthorized || isNotAuthorized(error)
								? MQTT_REASON.NOT_AUTHORIZED
								: MQTT_REASON.SESSION_FAILURE
						);
					};
					// refused while its credentials were being checked
					if (admission === REFUSED) return;
					// closed while its token was verified
					if (isProviderPrincipal(user) && (disconnected || connection.closing || aborted)) return;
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
									if (disconnected || connection.closing || admission === REFUSED || draining) return;
									// nor does one whose provider or role changed, or whose token lapsed, meanwhile
									if (admissionLapsed())
										return void refuseWithConnack(CONNACK_REFUSALS.notAuthorized, MQTT_REASON.NOT_AUTHORIZED);
									// a durable session has one owner: an older connection for this client on this thread gives
									// way, to a clean start too, and its last save lands before this one reads or deletes
									const older = clientSessionsOf(clientId);
									for (const other of older) other.yieldTo?.();
									if (older.length > 0) {
										await beforeDeadline(
											Promise.all(older.map((other) => other.writes)),
											deadline,
											packet.protocolVersion
										);
										if (disconnected || connection.closing || admission === REFUSED || draining) return;
									}
								}
								// [MQTT-3.2.0-1] a CONNACK answers a provider or role change made, or a token that lapsed, while this
								// CONNECT waited, before the session is read
								if (admissionLapsed())
									return void refuseWithConnack(CONNACK_REFUSALS.notAuthorized, MQTT_REASON.NOT_AUTHORIZED);
								return getSession({
									user,
									...packet,
								} as any);
							})() as any;
							session = await session;
							if (draining) {
								// Packets waiting on CONNECT must see that this session was never admitted.
								const rejected = session;
								session = undefined;
								rejected?.disconnect(true);
								return refuseDrainingConnect(connection, packet.protocolVersion, disconnected);
							}
							if (!session) return;
							connection.session = session;
							session.closeConnection = closeConnection;
							session.userProvenance = userProvenance;
							if (send.hold) {
								session.holdSends = send.hold;
								session.releaseSends = send.release;
							}
							// the session is used in the context, and we want to make sure we can access this
							session.socket = socket;
							if (request) {
								// if there a request, store it in the session so we can use it as part of the context
								session.request = request;
							}
							mqttSettings.sessions.add(session);
							addClientSession(session);
							const stale = admissionLapsed();
							if (disconnected || connection.closing || admission === REFUSED || stale) {
								// the client left, is being closed, or was refused while this CONNECT waited, and nothing else will end its
								// session; packets waiting on it must see none
								const ended = session;
								session = undefined;
								connection.session = undefined;
								// a session refused at admission was never the client's, so it sends no will
								ended.disconnect(stale);
								mqttSettings.sessions.delete(ended);
								releaseClientSession(ended);
								if (stale) refuseWithConnack(CONNACK_REFUSALS.notAuthorized, MQTT_REASON.NOT_AUTHORIZED);
								return;
							}
							admission = SESSION_READY;
							// armed only once admitted: no DISCONNECT may precede the CONNACK [MQTT-3.2.0-1], so a token that
							// lapses before this is refused above
							if (isProviderPrincipal(user)) armAuthExpiry(user.authExpiresAt);
						} finally {
							releaseClaim?.();
						}
					} catch (error) {
						return refuseConnect(error);
					}
					emitMqttEvent(mqttSettings, 'connected', session, socket);
					recordActionBinary(true, 'connection', 'mqtt', 'connect');
					generateAndSendPacket({
						// Send a connection acknowledgment
						cmd: 'connack',
						sessionPresent: session.sessionWasPresent,
						reasonCode: 0,
						returnCode: 0, // success
						properties: { receiveMaximum: RECEIVE_MAXIMUM },
					});
					session.setListener(listener);
					if (session.sessionWasPresent) {
						// [MQTT-4.4.0-1] a PUBREL the client never completed is sent again before anything new
						for (const messageId of session.awaitingCompletion?.keys() ?? [])
							generateAndSendPacket({ cmd: 'pubrel', messageId, reasonCode: 0 });
						await session.resume();
					}
					break;
				case 'subscribe':
					const granted = [];
					// a SUBACK carries one reason string for the whole packet, so the first refusal's is the one sent
					let refusalMessage: string | undefined;
					for (const subscription of packet.subscriptions) {
						if (connection.closing) break;
						let grantedQos;
						try {
							const grantedSubscription = await session.addSubscription(subscription, subscription.qos >= 1);
							grantedQos = grantedSubscription
								? grantedSubscription.qos || 0
								: mqttOptions.protocolVersion < 5
									? 0x80 // only error code in v3.1.1
									: 0x8f; // invalid topic indicated
							if (!grantedSubscription && !subscriberGone()) recordRefusal(MQTT_REASON.TOPIC_INVALID, 'subscribe');
						} catch (error) {
							if (!subscriberGone()) recordRefusal(refusalReasonFor(error), 'subscribe');
							emitMqttEvent(mqttSettings, 'error', error, socket, subscription, session);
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
					sendReply(suback, 'suback');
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
				case 'pubrel': {
					const released = await session.release(packet.messageId);
					generateAndSendPacket({
						cmd: 'pubcomp',
						messageId: packet.messageId,
						reasonCode: released ? 0 : 0x92, // packet identifier not found
					});
					return;
				}
				case 'publish': {
					const publication =
						packet.qos === 2 ? session.receiveExactlyOnce(packet.messageId, () => publish(packet)) : publish(packet);
					const track = Boolean(session.willId);
					if (track) connection.publishing = (connection.publishing ?? 0) + 1;
					try {
						const acknowledgement = await publication;
						if (acknowledgement && !(disconnected || aborted || connection.closing))
							generateAndSendPacket(acknowledgement, packet.topic);
					} finally {
						if (track && --connection.publishing === 0) connection.publishesFinished?.();
					}
					break;
				}
				case 'pubrec': {
					const failed = packet.reasonCode >= 0x80;
					const known = await session.received(packet.messageId, failed);
					if (failed) break;
					if (known) {
						// a successful PUBREL is the same four bytes in every protocol version
						const pubrel = Buffer.allocUnsafe(4);
						pubrel[0] = 0x62;
						pubrel[1] = 2;
						pubrel.writeUInt16BE(packet.messageId, 2);
						sendReply(pubrel, 'pubrel');
					} else generateAndSendPacket({ cmd: 'pubrel', messageId: packet.messageId, reasonCode: 0x92 }); // packet identifier not found
					break;
				}
				case 'pubcomp':
					await session.completed(packet.messageId);
					emitMqttEvent(mqttSettings, 'acknowledged', session, packet);
					break;
				case 'puback':
					await session.acknowledge(packet.messageId);
					emitMqttEvent(mqttSettings, 'acknowledged', session, packet);
					break;
				case 'pingreq':
					generateAndSendPacket({ cmd: 'pingresp' });
					break;
				case 'disconnect':
					markClose(socket, MQTT_REASON.CLIENT_DISCONNECT);
					disconnected = true;
					session?.disconnect(true);
					emitMqttEvent(mqttSettings, 'disconnected', session, socket);
					mqttSettings.sessions.delete(session);
					releaseClientSession(session);
					recordActionBinary(true, 'connection', 'mqtt', 'disconnect');
					mqttLog.debug?.('Received disconnect command, closing MQTT session', socket.remoteAddress);
					if (socket.close) socket.close();
					else socket.end();
					break;
			}
		} catch (error) {
			emitMqttEvent(mqttSettings, 'error', error, socket, packet, session);
			mqttLog.error?.(error);
			if (error?.mqttReasonCode) closeConnection(error);
			else
				generateAndSendPacket({
					// Send a subscription acknowledgment
					cmd: 'disconnect',
				});
		}
		// [MQTT-3.2.2-5]: a refused CONNECT ends the connection, so nothing sent behind it is read
		function refuseWithConnack(refusal, reason: MqttReason) {
			// a packet sent behind the CONNECT has already ended the connection
			if (admission === REFUSED) return;
			refuseConnection(connection, reason);
			admission = REFUSED;
			// nothing may follow a DISCONNECT, or reach a peer that has left
			if (disconnected || connection.closing) return;
			try {
				generateAndSendPacket({ cmd: 'connack', ...refusal });
			} finally {
				closeSocket(socket);
			}
		}
		// a reply to a packet still being handled when the server sent its DISCONNECT, the peer left or a delivery
		// aborted the socket is dropped
		function generateAndSendPacket(packetData, path?) {
			if (!(connection.closing || disconnected || aborted))
				sendPacket(send, generate(packetData, mqttOptions), packetMethodName(packetData), path);
		}
		function sendReply(packet: Buffer, methodName: string) {
			if (!(connection.closing || disconnected || aborted)) sendPacket(send, packet, methodName);
		}
		async function publish(packet) {
			const responseCmd = packet.qos === 2 ? 'pubrec' : 'puback';
			const deserialize =
				socket.deserialize ||
				(socket.deserialize = getDeserializer(request?.headers.get?.('content-type') as string, false));
			const messageLength = packet.payload?.length || 0;
			let data;
			try {
				data = messageLength > 0 ? deserialize(packet.payload) : undefined; // zero payload length maps to a delete
			} catch (error) {
				recordRefusal(MQTT_REASON.PAYLOAD_INVALID, 'publish');
				throw error;
			}
			let published;
			try {
				published = await session.publish(packet, data);
			} catch (error) {
				// refused by an ended session (publishQueued), not a failure: a QoS 1 or 2 client sends it again on resume
				if (error instanceof SessionEndedError) mqttLog.debug?.(error);
				else {
					recordRefusal(refusalReasonFor(error), 'publish');
					emitMqttEvent(mqttSettings, 'error', error, socket, packet, session);
					mqttLog.warn?.(error);
				}
				if (!(packet.qos > 0)) return;
				// A publish to a topic no resource handles is the same miss addSubscription already
				// answers with a specific code; reporting it as "unspecified error" leaves it
				// indistinguishable from an internal failure.
				const acknowledgement: any = {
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
					mqttOptions.protocolVersion >= 5 && sendProblemInformation && error?.message && hasClientSafeMessage(error);
				const reasonString = describable ? boundedReasonString(error.message) : undefined;
				if (
					reasonString &&
					(!maximumPacketSize || maximumPacketSize >= Buffer.byteLength(reasonString) + ACK_PACKET_OVERHEAD)
				)
					acknowledgement.properties = { reasonString };
				return acknowledgement;
			}
			if (published === false) recordRefusal(MQTT_REASON.TOPIC_INVALID, 'publish');
			if (packet.qos > 0)
				return {
					cmd: responseCmd,
					messageId: packet.messageId,
					reasonCode:
						published === false
							? 0x90 // Topic name invalid
							: 0, //success
				};
		}
	};
	return {
		onMessage,
		onClose,
		connection,
		setUser(verdict) {
			user = verdict;
		},
	};
}
