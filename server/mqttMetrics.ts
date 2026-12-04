/**
 * MQTT connection-lifecycle and delivery-health analytics. Every label written here is a member of
 * MQTT_REASON, so the rows have bounded cardinality and never carry a client id, username, topic or
 * certificate name.
 */
import {
	actionRecorder,
	checkAnalyticsEnabled,
	recordAction,
	requestAnalyticsFlush,
} from '../resources/analytics/write.ts';
import { forComponent as loggerForComponent } from '../utility/logging/harper_logger.ts';

const mqttLog = loggerForComponent('mqtt');

export const MQTT_REASON = Object.freeze({
	BAD_CREDENTIALS: 'bad-credentials',
	AUTHENTICATION_REQUIRED: 'authentication-required',
	NOT_AUTHORIZED: 'not-authorized',
	CERTIFICATE_MISSING: 'certificate-missing',
	CERTIFICATE_UNTRUSTED: 'certificate-untrusted',
	CERTIFICATE_EXPIRED: 'certificate-expired',
	CERTIFICATE_REVOKED: 'certificate-revoked',
	CERTIFICATE_UNVERIFIED: 'certificate-unverified',
	TLS_HANDSHAKE: 'tls-handshake',
	PROTOCOL_ERROR: 'protocol-error',
	PROTOCOL_VERSION: 'protocol-version',
	SESSION_FAILURE: 'session-failure',
	TOPIC_INVALID: 'topic-invalid',
	PAYLOAD_INVALID: 'payload-invalid',
	SERVER_ERROR: 'server-error',
	CLIENT_DISCONNECT: 'client-disconnect',
	CONNECTION_LOST: 'connection-lost',
	KEEPALIVE_TIMEOUT: 'keepalive-timeout',
	TAKEOVER: 'takeover',
	SHUTDOWN: 'shutdown',
	SOCKET_ERROR: 'socket-error',
} as const);
export type MqttReason = (typeof MQTT_REASON)[keyof typeof MQTT_REASON];

/** What was refused: the connection, a certificate the connection then proceeded without, a SUBSCRIBE filter, or a PUBLISH. */
type RefusedAction = 'connect' | 'certificate' | 'subscribe' | 'publish';

const REFUSED_METRIC = 'mqtt-refused';
const DISCONNECT_METRIC = 'mqtt-disconnect';
const DELIVERY_LATENCY_METRIC = 'mqtt-delivery-latency';

export function recordRefusal(reason: MqttReason, action: RefusedAction) {
	recordAction(true, REFUSED_METRIC, reason, action);
}

export function recordDisconnect(cause: MqttReason) {
	recordAction(true, DISCONNECT_METRIC, cause);
}

export const recordBackpressure = actionRecorder('mqtt-backpressure');

// a WeakMap rather than a property, so noting a cause cannot throw midway through a session state change
const closeCauses = new WeakMap<object, MqttReason>();

/** Notes why the transport is closing; the first cause noted for a socket is the one reported. */
export function markClose(socket: any, cause: MqttReason) {
	if (socket && typeof socket === 'object' && !closeCauses.has(socket)) closeCauses.set(socket, cause);
}

export function closeCauseOf(socket: any): MqttReason | undefined {
	return socket && typeof socket === 'object' ? closeCauses.get(socket) : undefined;
}

export function certificateRefusalReason(authorizationError: unknown): MqttReason {
	const code = typeof authorizationError === 'string' ? authorizationError : (authorizationError as any)?.code;
	if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') return MQTT_REASON.CERTIFICATE_EXPIRED;
	if (code === 'CERT_REVOKED') return MQTT_REASON.CERTIFICATE_REVOKED;
	return MQTT_REASON.CERTIFICATE_UNTRUSTED;
}

/**
 * The reason a TLS handshake on an MQTT listener was refused, or undefined when the client only went away. A
 * certificate Node rejects after verifying it surfaces as a generic ECONNRESET, its cause on the socket instead;
 * an ECONNRESET with no cause is a client (or a TCP health check) that hung up.
 */
export function tlsRefusalReason(error: any, tlsSocket: any): MqttReason | undefined {
	const authorizationError = tlsSocket?.authorizationError;
	if (authorizationError) return certificateRefusalReason(authorizationError);
	const code = error?.code;
	if (code === 'ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE') return MQTT_REASON.CERTIFICATE_MISSING;
	if (code === 'ECONNRESET') return undefined;
	return MQTT_REASON.TLS_HANDSHAKE;
}

/** Node's `tlsClientError` on the MQTT secure listener: a handshake that failed before the connection reached MQTT. */
export function recordTlsRefusal(error: any, tlsSocket: any) {
	const reason = tlsRefusalReason(error, tlsSocket);
	if (reason) recordRefusal(reason, 'connect');
}

/** A `verifyCertificate` result that rejected the certificate: only a revocation verdict counts as revoked. */
export function verificationRefusalReason(status: unknown): MqttReason {
	return status === 'revoked' ? MQTT_REASON.CERTIFICATE_REVOKED : MQTT_REASON.CERTIFICATE_UNVERIFIED;
}

/** mqtt-packet reports an unsupported protocol level with this message and no code. */
export function parseFailureReason(error: any): MqttReason {
	return error?.message === 'Invalid protocol version' ? MQTT_REASON.PROTOCOL_VERSION : MQTT_REASON.PROTOCOL_ERROR;
}

// A prime stride does not line up with fan-outs of a power of two, which would sample the same subscriber every time.
export const LATENCY_SAMPLE_STRIDE = 31;
const MAX_LATENCY_SAMPLES_PER_SECOND = 1000;
let latencySamples = 0;
let latencyWindowEndsAt = 0;

/**
 * Records one delivery just written to its connection; the session counts down LATENCY_SAMPLE_STRIDE so an unsampled
 * delivery makes no call. `localTime` is the write's transaction log key, reserved when it starts writing. A snapshot
 * row (`fromScan`) is current state rather than a write being delivered, and an app-yielded message may have no
 * `localTime` at all.
 */
export function sampleDeliveryLatency(update: { localTime?: unknown; fromScan?: boolean }) {
	if (!checkAnalyticsEnabled()) return;
	try {
		const committedAt = update.localTime;
		if (typeof committedAt !== 'number' || !Number.isFinite(committedAt) || committedAt <= 0 || update.fromScan) return;
		const now = Date.now();
		if (now >= latencyWindowEndsAt) {
			latencyWindowEndsAt = now + 1000;
			latencySamples = 0;
		} else if (latencySamples >= MAX_LATENCY_SAMPLES_PER_SECOND) return;
		latencySamples++;
		// the log-key clock can lead this thread's Date.now() by a millisecond or two
		const age = now - committedAt;
		recordAction(age > 0 ? age : 0, DELIVERY_LATENCY_METRIC);
	} catch (error) {
		// runs after the delivery was written, so a resource's event that throws on these reads must not fail it
		mqttLog.debug?.('Could not sample MQTT delivery latency', error);
	}
}

export interface BacklogTotals {
	subscriptions: number;
	unacknowledged: number;
	maxUnacknowledged: number;
	queued: number;
	maxQueued: number;
	/** The transaction timestamp of the oldest message a session holds unacknowledged or not yet sent. */
	oldestCommittedAt: number;
}

interface ReportedConnection {
	socket: any;
	session: { addBacklogTo(totals: BacklogTotals): void } | undefined;
	refused?: boolean;
}

// a report averages a thread's samples within its period, so a period that also held sessions would not read 0
const ZERO_REPORTS = 2;
let zeroReportsLeft = 0;

/**
 * The thread's delivery-health gauges, from one walk of its live connections at each analytics flush. Sums go in a
 * `byThread` row, which aggregation sums across threads; per-session maxima go in a `perThread` row, since a sum of
 * maxima across threads would overstate them.
 */
export function reportDeliveryHealth(metrics: any[], connections: Iterable<ReportedConnection>) {
	const totals: BacklogTotals = {
		subscriptions: 0,
		unacknowledged: 0,
		maxUnacknowledged: 0,
		queued: 0,
		maxQueued: 0,
		oldestCommittedAt: Infinity,
	};
	let connected = 0;
	let waitingOnDrain = 0;
	let failure;
	for (const { socket, session, refused } of connections) {
		if (session === undefined || refused) continue;
		const own: BacklogTotals = {
			subscriptions: 0,
			unacknowledged: 0,
			maxUnacknowledged: 0,
			queued: 0,
			maxQueued: 0,
			oldestCommittedAt: Infinity,
		};
		try {
			session.addBacklogTo(own);
		} catch (error) {
			// a resource's subscription can throw from its queue; it only drops that session from the gauges
			failure = error;
			continue;
		}
		connected++;
		if ((socket?._socket ?? socket)?.writableNeedDrain) waitingOnDrain++;
		totals.subscriptions += own.subscriptions;
		totals.unacknowledged += own.unacknowledged;
		totals.queued += own.queued;
		if (own.maxUnacknowledged > totals.maxUnacknowledged) totals.maxUnacknowledged = own.maxUnacknowledged;
		if (own.maxQueued > totals.maxQueued) totals.maxQueued = own.maxQueued;
		if (own.oldestCommittedAt < totals.oldestCommittedAt) totals.oldestCommittedAt = own.oldestCommittedAt;
	}
	if (failure) mqttLog.debug?.('Could not read the backlog of an MQTT session', failure);
	if (connected === 0) {
		// aggregation keeps a thread's last row until it reports again, so a thread whose last session left reports zeros
		if (zeroReportsLeft === 0) return;
		if (--zeroReportsLeft > 0) requestAnalyticsFlush();
	} else {
		zeroReportsLeft = ZERO_REPORTS;
		// the flusher otherwise runs only after other analytics are recorded, which an idle or stalled thread records none of
		requestAnalyticsFlush();
	}
	metrics.push({ metric: 'mqtt-subscriptions', subscriptions: totals.subscriptions, byThread: true });
	metrics.push({
		metric: 'mqtt-backlog',
		unacknowledged: totals.unacknowledged,
		queued: totals.queued,
		waitingOnDrain,
		byThread: true,
	});
	metrics.push({
		metric: 'mqtt-backlog-peak',
		maxUnacknowledged: totals.maxUnacknowledged,
		maxQueued: totals.maxQueued,
		maxAge: totals.oldestCommittedAt === Infinity ? 0 : Math.max(0, Date.now() - totals.oldestCommittedAt),
		perThread: true,
	});
}
