import { loadNativePackage } from '../utility/packageUtils.js';
('use strict');

import * as path from 'node:path';
import fs from 'fs-extra';
import type * as Forge from 'node-forge';
import * as net from 'node:net';
import { generateKeyPair as generateKeyPairOrig, X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';

import * as util from 'node:util';
const generateKeyPair = util.promisify(generateKeyPairOrig);

const loadForge = () => loadNativePackage('node-forge') as typeof Forge;
import { v4 as uuidv4 } from 'uuid';
import { forComponent } from '../utility/logging/harper_logger.ts';
import * as envManager from '../utility/environment/environmentManager.ts';
import * as hdbTerms from '../utility/hdbTerms.ts';

import * as certificatesTerms from '../utility/terms/certificates.js';
import tls from 'node:tls';
import { relative, join, dirname, resolve } from 'node:path';
import { open } from 'node:fs/promises';

import assignCmdenvVars from '../utility/assignCmdEnvVariables.ts';
import * as configUtils from '../config/configUtils.ts';
import { filterArgsAgainstRuntimeConfig } from '../config/harperConfigEnvVars.ts';
import { table, getDatabases, databases } from '../resources/databases.ts';
import { transaction, contextStorage } from '../resources/transaction.ts';
import { ClientError } from '../utility/errors/hdbError.ts';
let logger = forComponent('tls').conditional;
const { CONFIG_PARAMS } = hdbTerms;
const { CERTIFICATE_VALUES } = certificatesTerms;
import { getThisNodeName, getThisNodeUrl, urlToNodeName, clearThisNodeName } from '../server/nodeName.ts';

export const getPrivateKeys = () => {
	for (const name of configuredPrivateKeyPaths.keys()) {
		try {
			getPrivateKeyByName(name);
		} catch (error) {
			forComponent('tls').conditional.trace?.('Could not refresh configured private key:', name, error);
		}
	}
	return privateKeys;
};

import { readFileSync, statSync, watchFile } from 'node:fs';
import { getTicketKeys, onMessageFromWorkers } from '../server/threads/manageThreads.ts';
import { isMainThread } from 'node:worker_threads';
import {
	POLLING_FALLBACK_OPTIONS,
	claimLostNativeWatchError,
	guardedWatch,
	isWatcherExhaustionError,
	warnWatcherFallback,
} from '../utility/watcherFallback.ts';
import { resolveWatchTarget } from '../utility/watchPath.ts';
import { TLSSocket } from 'node:tls';
import { publishTrustedAuthorities } from './certificateVerification/trustedIssuers.ts';

const CERT_VALIDITY_DAYS = 3650;
// Default interval (ms) for the periodic cert-file re-read safety net. The chokidar (inotify)
// watcher is the fast path; this poll catches changes on filesystems where inotify is unreliable
// (overlayfs, many container setups, network mounts). Overridable via tls.certificateWatchInterval; 0 disables.
const DEFAULT_CERTIFICATE_WATCH_INTERVAL_MS = 300_000;
// Lower bound (ms) for a configured poll interval; a misconfigured sub-second value is clamped up
// to keep the safety-net poll from becoming a tight stat() loop. 0 still disables polling entirely.
const MIN_CERTIFICATE_WATCH_INTERVAL_MS = 1000;
const CERT_DOMAINS = ['127.0.0.1', 'localhost', '::1'];
export const CERT_ATTRIBUTES = [
	{ name: 'countryName', value: 'USA' },
	{ name: 'stateOrProvinceName', value: 'Colorado' },
	{ name: 'localityName', value: 'Denver' },
	{ name: 'organizationName', value: 'HarperDB, Inc.' },
];

/**
 * Generates a cryptographically secure serial number for X.509 certificates.
 *
 * Returns a hex string as expected by node-forge. Ensures the high bit is cleared
 * to create a positive ASN.1 INTEGER per RFC 5280 requirements.
 *
 * @returns {string} 16-character hex string
 */
export function generateSerialNumber() {
	const bytes = randomBytes(8);
	bytes[0] = (bytes[0] & 0x7f) | 0x01; // Clear high bit with bitmask 0x7F (01111111) and ensure that it is non-zero
	return bytes.toString('hex');
}

onMessageFromWorkers(async (message) => {
	if (message.type === hdbTerms.ITC_EVENT_TYPES.RESTART) {
		if (!envManager.reloadOrKeepSync()) return;
		// This will also call loadCertificates
		await reviewSelfSignedCert();
	}
});

let certificateTable;
export function getCertTable() {
	if (!certificateTable) {
		certificateTable = getDatabases()['system']?.['hdb_certificate'];
		if (!certificateTable) {
			certificateTable = table({
				table: 'hdb_certificate',
				database: 'system',
				attributes: [
					{
						name: 'name',
						isPrimaryKey: true,
					},
					{
						attribute: 'uses',
					},
					{
						attribute: 'certificate',
					},
					{
						attribute: 'is_authority',
					},
					{
						attribute: 'private_key_name',
					},
					{
						attribute: 'details',
					},
					{
						attribute: 'is_self_signed',
					},
					{
						attribute: 'file_timestamp',
					},
					{
						attribute: '__updatedtime__',
					},
				],
			});
		}
	}

	return certificateTable;
}

export async function getReplicationCert(excludeSelfSigned = false) {
	const SNICallback = createTLSSelector('replication', undefined, false, excludeSelfSigned);
	const secureTarget = {
		secureContexts: null,
		setSecureContext: (_ctx) => {},
	};
	await (SNICallback as any).initialize(secureTarget);
	const cert = secureTarget.secureContexts.get(getThisNodeName());
	if (!cert) return;
	const certParsed = new X509Certificate(cert.options.cert);
	cert.cert_parsed = certParsed;
	cert.issuer = certParsed.issuer;

	return cert;
}

export async function getReplicationCertAuth() {
	getCertTable();
	const certPem = (await getReplicationCert()).options.cert;
	const repCert = new X509Certificate(certPem);
	const caName = repCert.issuer.match(/CN=(.*)/)?.[1];
	return certificateTable.get(caName);
}

const sameConfigValue = (recordValue, configValue) =>
	JSON.stringify(recordValue ?? null) === JSON.stringify(configValue ?? null);

/** Applies a config edit to ciphers/uses on a record whose file is unchanged; ownership rules are in security/DESIGN.md. */
function reconcileConfiguredFields(certRecord, name, certificatePem, ciphers, uses, syncedNames: Set<string>) {
	if (certRecord.certificate !== certificatePem || syncedNames.has(name)) return;
	const owned = certRecord.from_config === true;
	const adoptable = certRecord.from_config === undefined && certRecord.file_timestamp != null;
	const matches = sameConfigValue(certRecord.ciphers, ciphers) && sameConfigValue(certRecord.uses, uses);
	if (!owned && !(adoptable && matches)) {
		if (adoptable)
			logger.warn?.(
				`TLS config for certificate ${name} differs from its record, which predates config tracking; leaving the record unchanged — touch the certificate file to apply the config`
			);
		else if (!matches)
			logger.info?.(
				`TLS config for certificate ${name} differs from its record, whose ciphers/uses were set outside the config; leaving the record unchanged`
			);
		return;
	}
	syncedNames.add(name);
	if (owned && matches) return;
	if (owned)
		logger.info?.(
			`TLS config for certificate ${name} changed (ciphers: ${certRecord.ciphers ?? 'unset'} -> ${ciphers ?? 'unset'}, uses: ${JSON.stringify(certRecord.uses)} -> ${JSON.stringify(uses)}); updating the certificate record`
		);
	const write = certificateTable.patch(owned ? { name, uses, ciphers: ciphers ?? null } : { name, from_config: true });
	// a failed write must not stop the poll's retry from reconciling
	Promise.resolve(write).catch(() => syncedNames.delete(name));
	return write;
}

let configuredCertsLoaded;
const privateKeys = new Map();
const configuredPrivateKeyPaths = new Map<string, string>();
const filePrivateKeys = new Map<string, string>();

const TLS_REBUILD_DEBOUNCE_MS = 1500;
// Bounds the fingerprint re-checks that unrelated changes in a watched directory can cause.
const TLS_WATCH_RECHECK_DELAY_MS = 1000;
let tlsRebuildDebounce = TLS_REBUILD_DEBOUNCE_MS;
let tlsWatchRecheckDelay = TLS_WATCH_RECHECK_DELAY_MS;

/** Tests only: sets the TLS rebuild debounce and watch re-check, keeping any not given; no argument restores both defaults. Returns the previous values. */
export function setTlsTimingsForTests(timings?: { rebuildDebounce?: number; watchRecheckDelay?: number }) {
	const previous = { rebuildDebounce: tlsRebuildDebounce, watchRecheckDelay: tlsWatchRecheckDelay };
	if (!timings) {
		tlsRebuildDebounce = TLS_REBUILD_DEBOUNCE_MS;
		tlsWatchRecheckDelay = TLS_WATCH_RECHECK_DELAY_MS;
	} else {
		tlsRebuildDebounce = timings.rebuildDebounce ?? tlsRebuildDebounce;
		tlsWatchRecheckDelay = timings.watchRecheckDelay ?? tlsWatchRecheckDelay;
	}
	return previous;
}

// Self-retry backoff cap: a permanently bad record must not cost every selector on every
// thread a table scan + X509 parse per debounce interval, forever.
const TLS_FAILURE_RETRY_MAX_DELAY_MS = 300_000;
// While a failure signature is unchanged, repeat occurrences log a summary at most this often.
const TLS_FAILURE_SUMMARY_INTERVAL_MS = 3_600_000;

/**
 * This is responsible for loading any certificates that are in the harperdb-config.yaml file and putting them into the hdbCertificate table.
 * @return {*}
 */
export function loadCertificates() {
	if (configuredCertsLoaded) return;
	configuredCertsLoaded = true;
	// these are the sections of the config to check
	const CERTIFICATE_CONFIGS = [{ configKey: CONFIG_PARAMS.TLS }, { configKey: CONFIG_PARAMS.OPERATIONSAPI_TLS }];

	getCertTable();

	const rootPath = path.dirname(configUtils.getConfigFilePath());
	let promise;
	const syncedNames = new Set<string>();
	for (let { configKey } of CERTIFICATE_CONFIGS) {
		let configs = configUtils.getConfigFromFile(configKey);
		if (configs) {
			// the configs can be an array, so normalize to an array
			if (!Array.isArray(configs)) {
				configs = [configs] as any;
			}
			for (let config of configs as any) {
				const privateKeyPath = config.privateKey;
				// need to relativize the paths so they aren't exposed
				let private_key_name = privateKeyPath && relative(join(rootPath, 'keys'), privateKeyPath);
				if (private_key_name) {
					configuredPrivateKeyPaths.set(private_key_name, privateKeyPath);
					try {
						cacheFilePrivateKey(private_key_name, readPEM(privateKeyPath));
					} catch (error) {
						forComponent('tls').conditional.error?.('Error loading private key:', privateKeyPath, error);
					}
				}
				for (let ca of [false, true]) {
					let path = config[ca ? 'certificateAuthority' : 'certificate'];
					if (path && isMainThread) {
						let pendingPairTimer;
						const reportPendingPair = () => {
							forComponent('tls').conditional.error?.(
								`TLS certificate at ${path} still has no matching private key at ${privateKeyPath}`
							);
							pendingPairTimer = setTimeout(reportPendingPair, TLS_FAILURE_SUMMARY_INTERVAL_MS).unref();
						};
						loadAndWatch(
							path,
							(certificate, fileStats) => {
								if (CERTIFICATE_VALUES.cert === certificate) {
									// this is the compromised Harper certificate authority, and we do not even want to bother to
									// load it or tempted to use it anywhere
									return;
								}
								let hostnames = config.hostname ?? config.hostnames ?? config.host ?? config.hosts;
								if (hostnames && !Array.isArray(hostnames)) hostnames = [hostnames];
								const certificatePem = certificate;
								const x509Cert = new X509Certificate(certificatePem);
								let certCn;
								try {
									certCn = (!ca && config.name) || getPrimaryHostName(x509Cert);
								} catch (err) {
									logger.error?.('error extracting host name from certificate', err);
									return;
								}

								if (certCn == null) {
									logger.error?.('No host name found on certificate');
									return;
								}

								// Check if cert issued by compromised Harper certificate authority, if it is, do not load it
								if (x509Cert.checkIssued(new X509Certificate(CERTIFICATE_VALUES.cert))) return;

								// The synchronous timestamp guard must not treat a cold RocksDB read Promise as a record.
								const certRecord = certificateTable.primaryStore.getSync(certCn);
								if (!ca && privateKeyPath) {
									const privateKey = readPEM(privateKeyPath);
									if (!x509Cert.checkPrivateKey(createPrivateKey(privateKey))) {
										if (!pendingPairTimer) {
											forComponent('tls').conditional.warn?.(
												`Waiting for matching TLS certificate and private key: ${path}, ${privateKeyPath}`
											);
											if (!certRecord || certRecord.is_self_signed) reportPendingPair();
											else pendingPairTimer = setTimeout(reportPendingPair, 30_000).unref();
										}
										return false;
									}
									cacheFilePrivateKey(private_key_name, privateKey);
									clearTimeout(pendingPairTimer);
									pendingPairTimer = undefined;
								}
								let fileTimestamp = fileStats.mtimeMs;
								let recordTimestamp =
									!certRecord || certRecord.is_self_signed
										? 1
										: (certRecord.file_timestamp ?? certRecord.__updatedtime__);
								const uses = config.uses ?? (configKey.includes('operations') ? ['operations-api'] : []);
								if (certRecord && fileTimestamp <= recordTimestamp) {
									if (fileTimestamp < recordTimestamp)
										logger.info?.(
											`Certificate ${certCn} at ${path} is older (${new Date(
												fileTimestamp
											)}) than the certificate in the database (${
												recordTimestamp > 1 ? new Date(recordTimestamp) : 'only self signed certificate available'
											})`
										);
									const reconciled = reconcileConfiguredFields(
										certRecord,
										certCn,
										certificatePem,
										config.ciphers,
										uses,
										syncedNames
									);
									if (reconciled) return (promise = reconciled);
									return;
								}

								// Returned so loadAndWatch can roll back its fingerprint latch if the write fails —
								// assigned as well to preserve loadCertificates()'s awaited-return contract.
								return (promise = certificateTable.put({
									name: certCn,
									uses,
									ciphers: config.ciphers,
									certificate: certificatePem,
									private_key_name,
									is_authority: ca,
									hostnames,
									file_timestamp: fileTimestamp,
									from_config: true,
									details: {
										issuer: x509Cert.issuer.replace(/\n/g, ' '),
										subject: x509Cert.subject?.replace(/\n/g, ' '),
										subject_alt_name: x509Cert.subjectAltName,
										serial_number: x509Cert.serialNumber,
										valid_from: x509Cert.validFrom,
										valid_to: x509Cert.validTo,
									},
								}));
							},
							ca ? 'certificate authority' : 'certificate',
							!ca && privateKeyPath ? [privateKeyPath] : []
						);
					}
				}
			}
		}
	}
	return promise;
}

/**
 * Resolve the periodic cert-watch poll interval (ms) from config, falling back to the default.
 * Returns 0 (polling disabled) only when explicitly configured to 0.
 *
 * This is a single global watcher-behavior knob, read from the top-level `tls.certificateWatchInterval`
 * (mirrors how `tls.unixDomainSockets`/`tls.ciphers` are read globally via env.get). It is not honored
 * per-cert inside an SNI `tls` array or under `operationsApi.tls`; those configs use the default.
 */
function getCertificateWatchInterval(): number {
	const configured = envManager.get(CONFIG_PARAMS.TLS_CERTIFICATEWATCHINTERVAL);
	if (configured == null) return DEFAULT_CERTIFICATE_WATCH_INTERVAL_MS;
	const interval = Number(configured);
	if (!Number.isFinite(interval) || interval < 0) return DEFAULT_CERTIFICATE_WATCH_INTERVAL_MS;
	// 0 explicitly disables the poll; otherwise floor at MIN to keep a typo (e.g. 1ms) from
	// spinning a stat() loop. This is a safety net, not a hot-poll path, so sub-second is never wanted.
	if (interval === 0) return 0;
	return Math.max(interval, MIN_CERTIFICATE_WATCH_INTERVAL_MS);
}

// Active poll timers, keyed by watched path (exposed for test cleanup).
const certificateWatchTimers = new Map<string, NodeJS.Timeout>();
// The poll callback for each watched path, keyed by path. Exposed so tests can drive a single
// re-read deterministically (simulating a missed inotify event) without waiting for the interval.
const certificateWatchPollers = new Map<string, () => void>();

/**
 * Watch the certificate and related files through filtered parent directories and the main-thread safety poll.
 * A false loader result remains unapplied so an unchanged fingerprint can be retried.
 */
export function loadAndWatch(path, loadCert, type, relatedPaths: string[] = []) {
	let lastModified;
	let lastAttempted;
	// An unstattable related file still yields a fingerprint, so an attempt without it is not repeated until it changes.
	const statRelated = (relatedPath: string) => {
		try {
			return statSync(relatedPath);
		} catch {
			return null;
		}
	};
	const loadFile = (path, stats?, retryUnapplied = true) => {
		// The latch dedupes chokidar/poll but must mean "last successfully APPLIED", or a failed
		// apply is deduplicated forever (#2382). Rollbacks are equality-guarded so an old failure
		// can't unlatch a newer successful reload.
		const previousModified = lastModified;
		let modified;
		try {
			const fileStats = stats ?? statSync(path);
			const fingerprints = [fileStats, ...relatedPaths.map(statRelated)];
			modified = JSON.stringify(
				fingerprints.map((fingerprint) => fingerprint && [fingerprint.mtimeMs, fingerprint.ino, fingerprint.size])
			);
			// Restoring an applied fingerprint after a failed attempt must clear the loader's pending state.
			if (modified !== lastAttempted || (retryUnapplied && modified !== lastModified)) {
				if (lastModified && modified !== lastAttempted && isMainThread) logger.warn?.(`Reloading ${type}:`, path);
				lastAttempted = modified;
				lastModified = modified;
				const rollback = () => {
					if (lastModified === modified) lastModified = previousModified === modified ? undefined : previousModified;
				};
				const applied = loadCert(readPEM(path), fileStats);
				if (applied === false) rollback();
				else if (typeof (applied as any)?.then === 'function') {
					(applied as Promise<unknown>)
						.then((result) => {
							if (result === false) rollback();
						})
						.catch((error) => {
							logger.error?.(`Error applying ${type}:`, path, error);
							rollback();
						});
				}
			}
		} catch (error) {
			logger.error?.(`Error loading ${type}:`, path, error);
			if (modified !== undefined && lastModified === modified)
				lastModified = previousModified === modified ? undefined : previousModified;
		}
	};
	if (fs.existsSync(path)) loadFile(path, statSync(path));
	else logger.error?.(`${type} file not found:`, path);
	const poll = (retryUnapplied = true) => {
		let stats;
		try {
			stats = statSync(path);
		} catch (error) {
			// File may be transiently absent (e.g. atomic-rename renewal in flight); the next watcher
			// event or poll will pick up the replacement.
			logger.trace?.(`Watch poll could not stat ${type}:`, path, error);
			return;
		}
		loadFile(path, stats, retryUnapplied);
	};
	// chokidar's add/change can stop for good after a fast cancelled renewal; raw events still arrive (security/DESIGN.md).
	let recheckTimer: NodeJS.Timeout | undefined;
	const scheduleRecheck = () => {
		recheckTimer ??= setTimeout(() => {
			recheckTimer = undefined;
			poll(false);
		}, tlsWatchRecheckDelay).unref();
	};
	const watchedDirectories = new Map<string, { mustPoll: boolean; files: Set<string> }>();
	for (const filePath of [path, ...relatedPaths]) {
		const target = resolveWatchTarget(filePath);
		const directory = resolveWatchTarget(dirname(target.path));
		let watched = watchedDirectories.get(directory.path);
		if (!watched)
			watchedDirectories.set(
				directory.path,
				(watched = { mustPoll: target.mustPoll || directory.mustPoll, files: new Set() })
			);
		watched.files.add(resolve(target.path));
	}
	for (const [directory, watched] of watchedDirectories) {
		let usingPolling = watched.mustPoll;
		let pollingFiles = false;
		let liveWatcher;
		const openWatcher = () => {
			const opened = (liveWatcher = guardedWatch(directory, {
				persistent: false,
				depth: 0,
				ignoreInitial: true,
				ignored: (filePath) => {
					const resolved = resolve(filePath);
					return resolved !== resolve(directory) && !watched.files.has(resolved);
				},
				...(usingPolling ? POLLING_FALLBACK_OPTIONS : {}),
			}));
			const reload = () => loadFile(path);
			const reopen = () =>
				Promise.resolve()
					.then(() => opened.close())
					.catch(() => {})
					.then(openWatcher)
					.catch((error) => logger.error?.(`Could not reopen the ${type} watch on polling:`, directory, error));
			opened
				.on('add', reload)
				.on('change', reload)
				.on('raw', scheduleRecheck)
				.on('error', (error) => {
					if (claimLostNativeWatchError(error)) return;
					if (pollingFiles || liveWatcher !== opened) return;
					const errorCode = (error as NodeJS.ErrnoException).code;
					if (errorCode === 'EACCES' || errorCode === 'EPERM') {
						forComponent('tls').conditional.warn?.(
							`Cannot watch TLS directory ${directory}; polling its configured files instead`,
							error
						);
						pollingFiles = true;
						Promise.resolve()
							.then(() => opened.close())
							.catch(() => {});
						// watchFile stays armed across ENOENT without needing to list the unreadable parent.
						for (const file of watched.files)
							watchFile(file, { persistent: false, interval: POLLING_FALLBACK_OPTIONS.interval }, (stats) => {
								if (stats.nlink) reload();
							});
						reload();
						return;
					}
					if (isWatcherExhaustionError(error)) {
						if (usingPolling || liveWatcher !== opened) return;
						warnWatcherFallback(directory);
						usingPolling = true;
						reopen();
						return;
					}
					logger.error?.(`Error watching ${type}:`, path, error);
				});
		};
		openWatcher();
	}

	if (isMainThread) {
		certificateWatchPollers.set(path, poll);
		const interval = getCertificateWatchInterval();
		if (interval > 0) {
			const existingTimer = certificateWatchTimers.get(path);
			if (existingTimer) clearInterval(existingTimer);
			const timer = setInterval(poll, interval);
			timer.unref();
			certificateWatchTimers.set(path, timer);
		}
	}
}

function getHost() {
	// urlToNodeName returns undefined for a missing or malformed node/replication URL, so a bad
	// replication.url falls back to the default host here rather than throwing during cert review.
	const name = urlToNodeName(getThisNodeUrl());
	if (name == null) {
		const host = CERT_DOMAINS[0];
		logger.info?.('node url is missing from harperdb-config.yaml, using default host' + host);
		return host;
	}
	return name;
}

export function getCommonName() {
	let node_name = getThisNodeName();
	if (node_name == null) {
		const host = CERT_DOMAINS[0];
		logger.info?.('replication url is missing from harperdb-config.yaml, using default host' + host);
		return host;
	}
	return node_name;
}

export function certExtensions() {
	const altName = CERT_DOMAINS.includes(getCommonName()) ? CERT_DOMAINS : [...CERT_DOMAINS, getCommonName()];
	if (!altName.includes(getHost())) altName.push(getHost());
	return [
		{
			name: 'basicConstraints',
			cA: false,
			critical: true,
		},
		{
			name: 'keyUsage',
			digitalSignature: true,
			keyEncipherment: true,
			critical: true,
		},
		{
			name: 'extKeyUsage',
			serverAuth: true,
			clientAuth: true,
		},
		{
			name: 'nsCertType',
			client: true,
			server: true,
		},
		{
			name: 'subjectAltName',
			altNames: altName.map((domain) => {
				// types https://git.io/fptng
				if (net.isIP(domain)) {
					return { type: 7, ip: domain };
				}
				return { type: 2, value: domain };
			}),
		},
	];
}

async function createCertificateTable(cert, caCert) {
	await setCertTable({
		name: getThisNodeName(),
		uses: ['replication'],
		certificate: cert,
		private_key_name: 'privateKey.pem',
		is_authority: false,
		is_self_signed: true,
	});

	await setCertTable({
		name: caCert.subject.getField('CN').value,
		uses: [],
		certificate: loadForge().pki.certificateToPem(caCert),
		private_key_name: 'privateKey.pem',
		is_authority: true,
		is_self_signed: true,
	});
}

export async function setCertTable(certRecord) {
	let cert;
	try {
		cert = new X509Certificate(certRecord.certificate);
	} catch (error) {
		// Log the specific error for debugging
		logger.error?.(`Failed to parse certificate for ${certRecord.name}:`, error.message);
		// Log the certRecord for context
		logger.debug?.(`Certificate record details:`, JSON.stringify(certRecord, null, 2));

		// Throw a more descriptive error
		const certError = new Error(
			`Invalid certificate format for ${certRecord.name}: ${error.message}. ` +
				`This may be due to corrupted certificate data during transfer or encoding issues.`
		);
		(certError as any).code = 'INVALID_CERTIFICATE_FORMAT';
		certError.cause = error;
		throw certError;
	}

	certRecord.details = {
		issuer: cert.issuer.replace(/\n/g, ' '),
		subject: cert.subject?.replace(/\n/g, ' '),
		subject_alt_name: cert.subjectAltName,
		serial_number: cert.serialNumber,
		valid_from: cert.validFrom,
		valid_to: cert.validTo,
	};

	getCertTable();
	const setsConfigurableFields = certRecord.ciphers !== undefined || certRecord.uses !== undefined;
	await certificateTable.patch(setsConfigurableFields ? { ...certRecord, from_config: null } : certRecord);
}

export async function generateKeys() {
	const keys = await generateKeyPair('rsa', {
		modulusLength: 4096,
		publicKeyEncoding: {
			type: 'spki',
			format: 'pem',
		},
		privateKeyEncoding: {
			type: 'pkcs8',
			format: 'pem',
		},
	});

	return {
		publicKey: loadForge().pki.publicKeyFromPem(keys.publicKey),
		privateKey: loadForge().pki.privateKeyFromPem(keys.privateKey),
	};
}

//https://www.openssl.org/docs/manmaster/man5/x509v3Config.html

async function generateCertificates(caPrivateKey, publicKey, caCert) {
	const publicCert = loadForge().pki.createCertificate();

	if (!publicKey) {
		const repCert = await getReplicationCert();
		const opsCert = loadForge().pki.certificateFromPem(repCert.options.cert);
		publicKey = opsCert.publicKey;
	}

	publicCert.publicKey = publicKey;
	publicCert.serialNumber = generateSerialNumber();
	publicCert.validity.notBefore = new Date();
	const notAfter = new Date();
	publicCert.validity.notAfter = notAfter;
	publicCert.validity.notAfter.setDate(notAfter.getDate() + CERT_VALIDITY_DAYS);

	const subject = [
		{
			name: 'commonName',
			value: getCommonName(),
		},
		...CERT_ATTRIBUTES,
	];

	publicCert.setSubject(subject);
	publicCert.setIssuer(caCert.subject.attributes);
	publicCert.setExtensions(certExtensions());
	publicCert.sign(caPrivateKey, loadForge().md.sha256.create());

	return loadForge().pki.certificateToPem(publicCert);
}

export async function getCertAuthority(excludeSelfSigned = false) {
	const allCerts = await listCertificates();
	let match;
	for (let cert of allCerts) {
		if (!cert.is_authority || (excludeSelfSigned && cert.is_self_signed)) continue;
		let matchingPrivateKey;
		try {
			matchingPrivateKey = getPrivateKeyByName(cert.private_key_name);
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
			continue;
		}
		if (cert.private_key_name && matchingPrivateKey) {
			const keyCheck = new X509Certificate(cert.certificate).checkPrivateKey(createPrivateKey(matchingPrivateKey));
			if (keyCheck) {
				logger.trace?.(`CA named: ${cert.name} found with matching private key`);
				match = { ca: cert, private_key: matchingPrivateKey };
				break;
			}
		}
	}

	if (match) return match;
	logger.trace?.('No CA found with matching private key');
}

async function generateCertAuthority(private_key, publicKey, writeKey = true) {
	const caCert = loadForge().pki.createCertificate();

	caCert.publicKey = publicKey;
	caCert.serialNumber = generateSerialNumber();
	caCert.validity.notBefore = new Date();
	const notAfter = new Date();
	caCert.validity.notAfter = notAfter;
	caCert.validity.notAfter.setDate(notAfter.getDate() + CERT_VALIDITY_DAYS);

	const subject = [
		{
			name: 'commonName',
			value: `Harper-Certificate-Authority-${envManager.get(CONFIG_PARAMS.NODE_HOSTNAME) ?? uuidv4().split('-')[0]}`,
		},
		...CERT_ATTRIBUTES,
	];
	caCert.setSubject(subject);
	caCert.setIssuer(subject);
	caCert.setExtensions([
		{ name: 'basicConstraints', cA: true, critical: true },
		{ name: 'keyUsage', keyCertSign: true, critical: true },
		// Subject Key Identifier is required for OCSP validation - helps OCSP responders
		// efficiently identify certificates in the chain and match them to their issuing CAs
		{ name: 'subjectKeyIdentifier' },
	]);

	caCert.sign(private_key, loadForge().md.sha256.create());

	const keysPath = path.join(envManager.getHdbBasePath(), hdbTerms.LICENSE_KEY_DIR_NAME);
	const privatePath = path.join(keysPath, certificatesTerms.PRIVATEKEY_PEM_NAME);
	if (writeKey) {
		configUtils.atomicWriteFile(privatePath, loadForge().pki.privateKeyToPem(private_key), { ownerOnly: true });
	}

	return caCert;
}

export async function generateCertsKeys() {
	const { privateKey, publicKey } = await generateKeys();
	const caCert = await generateCertAuthority(privateKey, publicKey);
	const publicCert = await generateCertificates(privateKey, publicKey, caCert);
	await createCertificateTable(publicCert, caCert);
	updateConfigCert();
}

/**
 * Replace the self-signed CA and replication certificate. A failed renewal leaves the previous pair in place.
 */
export async function renewSelfSigned() {
	clearThisNodeName();
	await loadCertificates();
	getCertTable();
	const retiring = [];
	for await (const cert of certificateTable.search([{ attribute: 'is_self_signed', value: true }])) {
		retiring.push(cert.name);
	}
	await publishSelfSignedCerts(await prepareSelfSignedCerts(true), { retiring });
}

export async function reviewSelfSignedCert() {
	// Clear any cached node name var
	clearThisNodeName();
	await loadCertificates();
	getCertTable();
	await publishSelfSignedCerts(await prepareSelfSignedCerts(false));
}

/**
 * Write the prepared records and, when renewing, delete the retiring names they do not reuse. Rows are
 * re-read in the transaction because an external certificate may have been installed since they were
 * selected; one that is not self-signed is not replaced. Renewal then fails, and boot review only warns.
 */
async function publishSelfSignedCerts(
	{ records, generatedKeyPath }: { records: any[]; generatedKeyPath?: string },
	{ retiring }: { retiring?: string[] } = {}
) {
	const replaced = new Set(records.map((record) => record.name));
	let keyUnused = false;
	try {
		await transaction({}, async () => {
			for (const name of retiring ?? []) {
				if (!replaced.has(name) && (await certificateTable.get(name))?.is_self_signed)
					await certificateTable.delete(name);
			}
			for (const record of records) {
				const current = await certificateTable.get(record.name);
				if (current && !current.is_self_signed) {
					const message = `Certificate ${record.name} is not self-signed, so it is not replaced with a self-signed certificate`;
					if (retiring) throw new ClientError(message, 409);
					logger.warn?.(message);
					// the leaf is signed by this CA, and would have no issuer in the table
					if (record.is_authority) {
						keyUnused = true;
						break;
					}
					continue;
				}
				await setCertTable(record);
			}
		});
	} catch (error) {
		keyUnused = true;
		throw error;
	} finally {
		if (keyUnused && generatedKeyPath) await fs.remove(generatedKeyPath);
	}
}

/**
 * @param replacing ignore existing self-signed rows, as renewal is about to retire them
 */
async function prepareSelfSignedCerts(replacing: boolean) {
	const records = [];
	const keysPath = path.join(envManager.getHdbBasePath(), hdbTerms.LICENSE_KEY_DIR_NAME);
	let generatedKeyPem: string;
	let caAndKey = await getCertAuthority(replacing);
	if (!caAndKey) {
		logger.notify?.(
			"A matching Certificate Authority and key was not found. A new CA will be created in advance, so it's available if needed."
		);

		const tryToParseKey = (keyPath) => {
			try {
				return loadForge().pki.privateKeyFromPem(fs.readFileSync(keyPath));
			} catch (err) {
				logger.warn?.(`Failed to parse private key from ${keyPath}:`, err.message);
			}
		};

		// TLS config can be an array of cert, so we need to check each one
		const tlsConfig = envManager.get(CONFIG_PARAMS.TLS);
		const configuredKeyPaths = Array.isArray(tlsConfig)
			? tlsConfig.map((config) => config.privateKey)
			: [envManager.get(CONFIG_PARAMS.TLS_PRIVATEKEY)];
		let privateKey;
		let keyName;
		for (const keyPath of configuredKeyPaths) {
			if (!keyPath) continue;
			privateKey = tryToParseKey(keyPath);
			if (privateKey) {
				keyName = relative(keysPath, keyPath);
				break;
			}
		}
		if (!privateKey) {
			logger.warn?.(
				'No usable TLS private key is configured; a new key will be generated for the Certificate Authority'
			);
			// Currently we can only parse RSA keys, so if it's not an RSA key, we need to generate a new one
			// There is a ticket to add support for other key types CORE-2457
			({ privateKey } = await generateKeys());
			generatedKeyPem = loadForge().pki.privateKeyToPem(privateKey);
		}

		const hdbCa = await generateCertAuthority(
			privateKey,
			loadForge().pki.setRsaPublicKey(privateKey.n, privateKey.e),
			false
		);
		const caRecord = {
			name: hdbCa.subject.getField('CN').value,
			uses: [],
			certificate: loadForge().pki.certificateToPem(hdbCa),
			private_key_name: keyName,
			is_authority: true,
			is_self_signed: true,
		};
		records.push(caRecord);
		caAndKey = { ca: caRecord, private_key: generatedKeyPem ?? loadForge().pki.privateKeyToPem(privateKey) };
	}

	if (!(await getReplicationCert(replacing))) {
		let certName = getThisNodeName();
		const existing = await certificateTable.get(certName);
		// an external certificate that cannot serve this node already holds its name
		if (existing && !existing.is_self_signed) certName += '-self-signed';
		logger.notify?.(
			`A suitable replication certificate was not found, creating new self signed cert named: ${certName}`
		);

		const hdbCa = loadForge().pki.certificateFromPem(caAndKey.ca.certificate);
		const newPublicCert = await generateCertificates(
			loadForge().pki.privateKeyFromPem(caAndKey.private_key),
			hdbCa.publicKey,
			hdbCa
		);
		records.push({
			name: certName,
			uses: ['replication'],
			certificate: newPublicCert,
			is_authority: false,
			private_key_name: caAndKey.ca.private_key_name,
			is_self_signed: true,
		});
	}
	if (!generatedKeyPem) return { records };
	// written last, so a failure in building the records leaves no key file behind
	const keyName = await writeGeneratedKey(keysPath, generatedKeyPem);
	for (const record of records) record.private_key_name = keyName;
	return { records, generatedKeyPath: path.join(keysPath, keyName) };
}

async function writeGeneratedKey(keysPath: string, pem: string): Promise<string> {
	let keyName = certificatesTerms.PRIVATEKEY_PEM_NAME;
	let file;
	for (;;) {
		try {
			file = await open(path.join(keysPath, keyName), 'wx', 0o600);
			break;
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
			keyName = `privateKey${uuidv4().split('-')[0]}.pem`;
		}
	}
	try {
		await file.writeFile(pem);
	} catch (error) {
		await file.close();
		await fs.remove(path.join(keysPath, keyName));
		throw error;
	}
	await file.close();
	return keyName;
}

// Update the cert config in harperdb-config.yaml.
// Uses CLI or Env values when present (or the default private key for tls),
// except when the target section (`tls` or `operationsApi.tls`) is configured as an array.
export function updateConfigCert() {
	const cliEnvArgs = assignCmdenvVars(Object.keys(hdbTerms.CONFIG_PARAM_MAP), true);
	const keysPath = path.join(envManager.getHdbBasePath(), hdbTerms.LICENSE_KEY_DIR_NAME);
	const private_key = path.join(keysPath, certificatesTerms.PRIVATEKEY_PEM_NAME);

	// This object is what will be added to the harperdb-config.yaml file.
	// We check for any CLI of Env args and if they are present we use them instead of default values.
	const conf = hdbTerms.CONFIG_PARAMS;
	const newCerts: Record<string, any> = {};
	const isArraySection = (key: string) => Array.isArray(configUtils.getConfigFromFile(key));
	const warnIgnoredFlatArgs = (section: string, paramNames: string[]) => {
		const ignored = paramNames.filter((name) => Boolean(cliEnvArgs[name.toLowerCase()]));
		if (ignored.length > 0) {
			logger.warn?.(
				`Ignoring flat ${section} CLI/env parameter(s) (${ignored.join(', ')}) because ${section} is configured as an array.`
			);
		}
	};

	if (!isArraySection(conf.TLS)) {
		newCerts[conf.TLS_PRIVATEKEY] = cliEnvArgs[conf.TLS_PRIVATEKEY.toLowerCase()]
			? cliEnvArgs[conf.TLS_PRIVATEKEY.toLowerCase()]
			: private_key;

		if (cliEnvArgs[conf.TLS_CERTIFICATE.toLowerCase()]) {
			newCerts[conf.TLS_CERTIFICATE] = cliEnvArgs[conf.TLS_CERTIFICATE.toLowerCase()];
		}

		if (cliEnvArgs[conf.TLS_CERTIFICATEAUTHORITY.toLowerCase()]) {
			newCerts[conf.TLS_CERTIFICATEAUTHORITY] = cliEnvArgs[conf.TLS_CERTIFICATEAUTHORITY.toLowerCase()];
		}
	} else {
		warnIgnoredFlatArgs(conf.TLS, [conf.TLS_PRIVATEKEY, conf.TLS_CERTIFICATE, conf.TLS_CERTIFICATEAUTHORITY]);
	}

	if (!isArraySection(conf.OPERATIONSAPI_TLS)) {
		if (cliEnvArgs[conf.OPERATIONSAPI_TLS_CERTIFICATE.toLowerCase()]) {
			newCerts[conf.OPERATIONSAPI_TLS_CERTIFICATE] = cliEnvArgs[conf.OPERATIONSAPI_TLS_CERTIFICATE.toLowerCase()];
		}
		if (cliEnvArgs[conf.OPERATIONSAPI_TLS_PRIVATEKEY.toLowerCase()]) {
			newCerts[conf.OPERATIONSAPI_TLS_PRIVATEKEY] = cliEnvArgs[conf.OPERATIONSAPI_TLS_PRIVATEKEY.toLowerCase()];
		}
		if (cliEnvArgs[conf.OPERATIONSAPI_TLS_CERTIFICATEAUTHORITY.toLowerCase()]) {
			newCerts[conf.OPERATIONSAPI_TLS_CERTIFICATEAUTHORITY] =
				cliEnvArgs[conf.OPERATIONSAPI_TLS_CERTIFICATEAUTHORITY.toLowerCase()];
		}
	} else {
		warnIgnoredFlatArgs(conf.OPERATIONSAPI_TLS, [
			conf.OPERATIONSAPI_TLS_CERTIFICATE,
			conf.OPERATIONSAPI_TLS_PRIVATEKEY,
			conf.OPERATIONSAPI_TLS_CERTIFICATEAUTHORITY,
		]);
	}

	// Filter out any cert config keys already set by HARPER_CONFIG or HARPER_SET_CONFIG so we don't
	// overwrite them with defaults. On first boot, those env-layer values are written to the config file
	// during createConfigFile(), and updateConfigCert() runs afterward without re-applying the env layers.
	const filteredCerts = filterArgsAgainstRuntimeConfig(newCerts);

	configUtils.updateConfigValue(undefined, undefined, filteredCerts, false, true);
}

function readPEM(path) {
	if (path.startsWith('-----BEGIN')) return path;
	return readFileSync(path, 'utf8');
}
// this horrifying hack is brought to you by https://github.com/nodejs/node/issues/36655
if (typeof globalThis.Bun === 'undefined') {
	const origCreateSecureContext = tls.createSecureContext;
	(tls as any).createSecureContext = function (options: any) {
		if (!options.cert || !options.key) {
			return origCreateSecureContext(options);
		}
		let lessOptions = { ...options };
		delete lessOptions.key;
		delete lessOptions.cert;
		let ctx = origCreateSecureContext(lessOptions);
		if (typeof ctx.context?.setCert !== 'function') {
			// setCert is a Node.js internal — not available in all environments; fall back to default
			return origCreateSecureContext(options);
		}
		ctx.context.setCert(options.cert);
		ctx.context.setKey(options.key, undefined);
		return ctx;
	};
	// Node.js SNI callbacks _add_ the certificate and don't replace it, and so we can't have a default certificate,
	// so we have to assign the default certificate during the cert callback, because the default SNI callback isn't
	// consistently called for all TLS connections (isn't called if no SNI server name is provided).
	// first we have interrupt the socket initialization to add our own cert callback
	const originalInit = (TLSSocket as any).prototype._init;
	(TLSSocket as any).prototype._init = function (socket: any, wrap: any) {
		originalInit.call(this, socket, wrap);
		let tlsSocket = this;
		this._handle.oncertcb = function (info) {
			const servername = info.servername;
			tlsSocket._SNICallback(servername, (err, context) => {
				this.sni_context = context?.context || context;
				// note that this skips the checks for multiple callbacks and entirely skips OCSP, so if we ever need that, we
				// need to call the original oncertcb
				this.certCbDone();
			});
		};
	};
}

let caCerts = new Map();

const SECLEVEL_PATTERN = /@SECLEVEL=(\d+)/i;
/** Split a cipher string into its suite list and its explicit `@SECLEVEL` (undefined when unset). */
function parseCipherString(ciphers) {
	const match = SECLEVEL_PATTERN.exec(ciphers);
	return {
		suite: ciphers.replace(SECLEVEL_PATTERN, '').trim() || undefined,
		level: match ? Number(match[1]) : undefined,
	};
}

// Usage types that resolved to the generic 'server' by default before they were given their own
// explicit usageType — an allowlist, not a denylist, of "type !== 'operations-api'": every OTHER
// existing usageType ('operations-api', 'replication', ...) has had its own dedicated identity
// since inception and never fell back to 'server', so a cert tagged uses: ['server'] was never
// relevant to them and must not newly start winning cipher/quality consideration there. Add a type
// here only when it is migrating away from onSocket()'s old unconditional 'server' default (as
// 'mqtt' is doing now) and existing uses: ['server'] certs must keep matching it.
const LEGACY_SERVER_FALLBACK_TYPES = new Set(['mqtt']);

/**
 * Whether a certificate (record or `tls[]` entry) can affect the given listener, mirroring
 * createTLSSelector's tolerant selection: no `uses` is a generic certificate, `'https'` is the
 * legacy generic use (applies everywhere, including operations-api and replication — pre-existing
 * behavior), `'server'` is the legacy generic use only for LEGACY_SERVER_FALLBACK_TYPES, and an
 * authority matters exactly when the listener verifies client chains.
 */
function ciphersCandidateRelevant(usesRaw, isAuthority, servesCertificate, type, verifiesClientCerts) {
	if (isAuthority && verifiesClientCerts) return true;
	if (!servesCertificate) return false;
	// normalize: stored as scalar in legacy/manual entries, expected array
	const uses = Array.isArray(usesRaw) ? usesRaw : usesRaw ? [usesRaw] : [];
	return (
		uses.length === 0 ||
		uses.includes(type) ||
		uses.includes('https') ||
		(uses.includes('server') && LEGACY_SERVER_FALLBACK_TYPES.has(type))
	);
}

/**
 * Resolve the single cipher string that actually governs a TLS listener.
 *
 * OpenSSL takes the cipher list — and any `@SECLEVEL=n` embedded in it, which controls
 * client-certificate chain verification — from the context the server was created with. A context
 * swapped in later by the SNI callback does not carry its own cipher list onto the connection,
 * so per-certificate `ciphers` — whether on a `tls` array entry or a certificate record — cannot
 * take effect on their own; a listener has exactly one effective cipher string. Historically only
 * `tls.ciphers ?? tls[0].ciphers` was applied and every other configured value was silently
 * ignored, including a CA record needing a relaxed security level to verify legacy client chains
 * (e.g. SHA-1-signed CAs requiring `DEFAULT@SECLEVEL=0`, which fail with
 * `authorizationError: UNSPECIFIED` at the default level).
 *
 * Resolution composes rather than picks a winner, because `@SECLEVEL` and the suite list are
 * separable OpenSSL commands:
 * 1. Candidates come from the listener's config layers in priority order (`configLayers`, e.g.
 *    `operationsApi.tls` before root `tls` — an object's `ciphers` directly, an array's entries
 *    filtered by {@link ciphersCandidateRelevant}) and then from relevant certificate records.
 * 2. The suite list comes from the highest-priority suite-bearing candidate — a CA needing a
 *    relaxed level must not replace or broaden the listener's configured suites.
 * 3. The security level is the minimum explicit `@SECLEVEL` across candidates (a chain that needs
 *    the relaxed level fails outright without it; the others merely also accept it). Candidates
 *    without an explicit `@SECLEVEL` keep the runtime default — no level is assumed for them,
 *    since the OpenSSL default varies across Node builds.
 * Anything composed across sources or dropped (extra suite lists) is logged as a warning.
 */
export function resolveEffectiveTlsCiphers(configLayers, certRecords, type, verifiesClientCerts): string | undefined {
	const candidates = [];
	for (const { source, config } of configLayers ?? []) {
		if (!config) continue;
		if (Array.isArray(config)) {
			for (let index = 0; index < config.length; index++) {
				const entry = config[index];
				if (!entry?.ciphers) continue;
				const isAuthority = Boolean(entry.certificateAuthority);
				const servesCertificate = Boolean(entry.certificate) || !isAuthority;
				if (ciphersCandidateRelevant(entry.uses, isAuthority, servesCertificate, type, verifiesClientCerts)) {
					candidates.push({ source: `${source}[${index}]`, ciphers: entry.ciphers });
				}
			}
		} else if (config.ciphers) {
			// an object layer's ciphers is the listener config's own knob — always relevant
			candidates.push({ source: `${source}.ciphers`, ciphers: config.ciphers });
		}
	}
	for (const cert of certRecords ?? []) {
		if (!cert?.ciphers) continue;
		// authority records are never served as listener certs — they matter only for verification
		if (
			ciphersCandidateRelevant(cert.uses, Boolean(cert.is_authority), !cert.is_authority, type, verifiesClientCerts)
		) {
			candidates.push({ source: `certificate '${cert.name}'`, ciphers: cert.ciphers });
		}
	}
	if (candidates.length === 0) return undefined;

	const parsed = candidates.map((candidate) => ({ ...candidate, ...parseCipherString(candidate.ciphers) }));
	const suiteBearing = parsed.filter((candidate) => candidate.suite);
	const suiteSource = suiteBearing[0];
	let levelSource;
	for (const candidate of parsed) {
		if (candidate.level !== undefined && (levelSource === undefined || candidate.level < levelSource.level)) {
			levelSource = candidate;
		}
	}
	// no suite anywhere means a bare @SECLEVEL override — anchor it to DEFAULT
	const suite = suiteSource?.suite ?? 'DEFAULT';
	const effective = levelSource === undefined ? suite : `${suite}@SECLEVEL=${levelSource.level}`;

	const notes = [];
	const droppedSuites = suiteBearing.filter((candidate) => candidate.suite !== suiteSource.suite);
	if (droppedSuites.length) {
		notes.push(
			`suites from ${suiteSource.source} ('${suiteSource.suite}'); ignoring suite lists from ${droppedSuites
				.map((candidate) => `${candidate.source} ('${candidate.suite}')`)
				.join(', ')}`
		);
	}
	if (levelSource !== undefined && levelSource.source !== suiteSource?.source) {
		notes.push(`security level ${levelSource.level} required by ${levelSource.source}`);
	}
	if (notes.length) {
		logger.warn?.(
			`Composed TLS cipher configuration for the '${type}' listener ('${effective}'): ${notes.join('; ')} — a listener has a single effective cipher string`
		);
	}
	return effective;
}

/**
 * Resolve the effective cipher string for a listener from the live config and certificate table.
 * Safe to call before the certificate table exists (install, early boot) — config-only then.
 */
export function getEffectiveTlsCiphers(type, mtlsOptions?): string | undefined {
	let certRecords;
	try {
		certRecords = databases?.system?.hdb_certificate?.search([]);
	} catch (error) {
		logger.trace?.('Certificate table not available while resolving TLS ciphers', error);
	}
	const configLayers = [];
	// the operations API listener has its own tls section (merged separately by config
	// composition, may inherit the root certificate while overriding ciphers) — it outranks root
	if (type === 'operations-api') {
		configLayers.push({ source: 'operationsApi.tls', config: envManager.get(CONFIG_PARAMS.OPERATIONSAPI_TLS) });
	}
	configLayers.push({ source: 'tls', config: envManager.get('tls') });
	return resolveEffectiveTlsCiphers(configLayers, certRecords, type, Boolean(mtlsOptions));
}

/**
 * Create a TLS selector that will choose the best TLS configuration/context for a given hostname
 * @param type
 * @param mtlsOptions
 * @param liveReload when true (default) the selector subscribes to certificate-table updates.
 *   Pass false for transient, single-use selectors (e.g. getReplicationCert) so they don't accumulate.
 * @return {(function(*, *): (*|undefined))|*}
 */
export function createTLSSelector(type, mtlsOptions?, liveReload = true, excludeSelfSigned = false): any {
	let secureContexts = new Map();
	let defaultContext;
	let hasWildcards = false;
	let lastAttemptRejected = false;
	let retireRejectedAttempt: (() => void) | undefined;
	(SNICallback as any).initialize = (server: any) => {
		if ((SNICallback as any).ready && !lastAttemptRejected) return (SNICallback as any).ready;
		lastAttemptRejected = false;
		retireRejectedAttempt?.();
		retireRejectedAttempt = undefined;
		if (server) {
			server.secureContexts = secureContexts;
			server.secureContextsListeners ??= [];
		}
		let subscribedTable = null;
		let activeSubscription: Promise<any> | null = null;
		return ((SNICallback as any).ready = new Promise<void>((resolve, reject) => {
			// Pass-level failure before `.ready` settles still rejects (boot surfaces it); after,
			// the only safe response is to keep serving live state and retry.
			let readySettled = false;
			let rejectedReady = false;
			const settle = (value?) => {
				readySettled = true;
				if (rejectedReady) {
					rejectedReady = lastAttemptRejected = false;
					retireRejectedAttempt = undefined;
					(SNICallback as any).ready = Promise.resolve(value);
				}
				resolve(value);
			};
			// Self-retry state for passes with per-record failures: the signature identifies the
			// failure set, the delay backs off while it is unchanged, and summaries are rate-limited.
			let failureSignature = '';
			let failureRetryDelay = tlsRebuildDebounce;
			let failureRetryTimer;
			let failureRetryCount = 0;
			let failureLastSummaryAt = 0;
			const scheduleFailureRetry = () => {
				// An armed external rebuild (or an armed retry) will run a pass that re-arms if needed.
				if (failureRetryTimer || rebuildTimer) return;
				failureRetryTimer = setTimeout(() => {
					failureRetryTimer = undefined;
					updateTLS();
				}, failureRetryDelay).unref();
				failureRetryDelay = Math.min(failureRetryDelay * 2, TLS_FAILURE_RETRY_MAX_DELAY_MS);
			};
			// Log each failure on a new/changed failure set; while unchanged, stay silent apart from a
			// rate-limited summary — an un-throttled 1.5s retry would emit ~57k lines/day per selector.
			const reportFailures = (failures: { cert: any; error: any }[]) => {
				const signature = failures
					.map(({ cert, error }) => `${cert.name}: ${error?.message}`)
					.sort()
					.join('; ');
				if (signature !== failureSignature) {
					failureSignature = signature;
					failureRetryDelay = tlsRebuildDebounce;
					failureRetryCount = 0;
					failureLastSummaryAt = Date.now();
					// A timer armed for the previous signature would run the next pass on its stale
					// (possibly maxed-out) delay; re-arm fresh for the new failure set.
					if (failureRetryTimer) {
						clearTimeout(failureRetryTimer);
						failureRetryTimer = undefined;
					}
					for (const { cert, error } of failures)
						logger.error?.('Error applying TLS for', cert.name, `on the '${type}' listener`, error);
				} else {
					failureRetryCount++;
					// Stays at error: a stuck rotation must keep an alertable signal — the retained cert
					// is aging toward its notAfter the whole time.
					if (Date.now() - failureLastSummaryAt >= TLS_FAILURE_SUMMARY_INTERVAL_MS) {
						failureLastSummaryAt = Date.now();
						logger.error?.(
							`TLS rebuild for the '${type}' listener is still failing for [${failures
								.map(({ cert }) => cert.name)
								.join(', ')}] after ${failureRetryCount} retries; serving the last good state`
						);
					}
				}
			};
			const clearFailureState = () => {
				if (failureSignature) {
					logger.warn?.(`TLS rebuild for the '${type}' listener recovered; all certificates applied`);
				}
				failureSignature = '';
				failureRetryDelay = tlsRebuildDebounce;
				failureRetryCount = 0;
				if (failureRetryTimer) {
					clearTimeout(failureRetryTimer);
					failureRetryTimer = undefined;
				}
			};
			let retired = false;
			const retire = () => {
				retired = true;
				clearTimeout(rebuildTimer);
				clearTimeout(failureRetryTimer);
				activeSubscription?.then((subscription: any) => subscription?.end?.()).catch(() => {});
			};
			function updateTLS() {
				if (retired) return;
				// the pass is the selector's own work, never the triggering request's (security/DESIGN.md)
				if (contextStorage.getStore() !== undefined) return contextStorage.exit(updateTLS);
				try {
					if (databases === undefined) {
						settle();
						return;
					}
					if (databases.system?.hdb_certificate === undefined) {
						// The system database (or its hdb_certificate table specifically — the two can
						// become available at different times) isn't loaded on this thread yet. A
						// component can create its listener (and this selector) before that happens;
						// selector creation doesn't control component/database load order.
						//
						// Do NOT resolve here: callers await `.ready` to mean "the certificate state has
						// been determined" — Bun's listenOnPortsBun(), for one, awaits it once and treats
						// a resolved-with-no-context promise as "no TLS configured," starting the listener
						// in plaintext for the rest of the process. Resolving early on a table that simply
						// hasn't loaded YET would turn a transient boot-order race into a silent, permanent
						// downgrade far worse than the empty-cert-list bug this retry exists to fix. Leave
						// `.ready` pending and retry on the same debounce used for cert-table changes; we
						// haven't subscribed yet below, so nothing else would otherwise re-trigger this once
						// system.hdb_certificate becomes available.
						//
						// Surface the race: one breadcrumb is the difference between diagnosing this from a
						// log and diagnosing it from a live cluster (as this bug required).
						if (server && !server.tlsSelectorWaitedForSystemDb) {
							server.tlsSelectorWaitedForSystemDb = true;
							logger.warn?.(
								`TLS selector for the '${type}' listener is waiting for system.hdb_certificate to load; retrying every ${tlsRebuildDebounce}ms`
							);
						}
						scheduleRebuild();
						return;
					}
					// Transactional publication (#2382): build the whole replacement state off to the
					// side and reconcile the live maps only after the pass completes, so a failure of
					// any shape leaves the currently-served state intact.
					const candidateContexts = new Map();
					const candidateCAs = new Map();
					let candidateHasWildcards = false;
					let bestQuality = 0;
					let candidateDefault;
					// Whether THIS pass produced a default. The `defaultContext` closure variable is never
					// reset (a transient zero-cert pass keeps serving the prior default), so keying the
					// zero-cert retry off it would republish empty post-boot — the #1998 symptom.
					let defaultContextSetThisPass = false;
					const failedThisPass: { cert: any; error: any }[] = [];
					// Track the actual table instance, not just whether we've ever subscribed: resetDatabases()
					// (copy_db, ITC restart handling) replaces databases.system.hdb_certificate with a new
					// table object, and a boolean flag would never re-subscribe to it, permanently losing
					// live cert-table updates after a reset. Gate on liveReload so a transient, single-use
					// selector (getReplicationCert) doesn't pin scheduleRebuild — and everything it closes
					// over — onto the long-lived table's subscriber list forever on every call.
					if (liveReload && subscribedTable !== databases.system.hdb_certificate) {
						// End the previous table's subscription before replacing it — otherwise every
						// resetDatabases() (copy_db, ITC restart) appends another permanent listener onto
						// the old (now-orphaned) table instance, so a node that cycles through repeated
						// resets accumulates one dead Subscription (and its scheduleRebuild closure) per
						// reset instead of holding just the current one.
						const previousSubscription = activeSubscription;
						activeSubscription = databases.system.hdb_certificate.subscribe({
							listener: scheduleRebuild,
							omitCurrent: true,
						} as any);
						// only once subscribe() returned: a synchronous throw must leave the next pass to retry it
						subscribedTable = databases.system.hdb_certificate;
						activeSubscription.catch((error) => {
							// Don't leave subscribedTable pointing at a table we failed to subscribe to —
							// otherwise this selector never retries the subscription and silently loses live
							// cert-table updates, the same failure shape this PR fixes elsewhere.
							if (subscribedTable === databases.system?.hdb_certificate) subscribedTable = null;
							logger.warn?.('Failed to subscribe to hdb_certificate table:', error);
						});
						if (previousSubscription) {
							previousSubscription.then((subscription: any) => subscription?.end?.()).catch(() => {});
						}
					}
					// One snapshot drives both loops: separate search() calls own separate read
					// snapshots, and a write committing between them could publish a renewed leaf
					// against the previous CA set.
					const certRecords = Array.from(databases.system.hdb_certificate.search([])) as any[];
					for (const cert of certRecords) {
						const certificate = cert.certificate;
						let certParsed;
						try {
							certParsed = new X509Certificate(certificate);
						} catch (error) {
							// A pass failure like any other (throttle + retry). Its caCerts entry can't be
							// retained — the subject is unrecoverable from a PEM that won't parse.
							failedThisPass.push({ cert, error });
							continue;
						}
						if (cert.is_authority) {
							(certParsed as any).asString = certificate;
							candidateCAs.set(certParsed.subject, certificate);
						}
					}

					for (const cert of certRecords) {
						try {
							if (cert.is_authority || (excludeSelfSigned && cert.is_self_signed)) {
								continue;
							}
							let quality = cert.is_self_signed ? 1 : 3;
							// normalize: stored as scalar in legacy/manual entries, expected array
							const uses = Array.isArray(cert.uses) ? cert.uses : cert.uses ? [cert.uses] : [];
							// prefer operations certificates for operations API
							if (uses.includes(type)) quality += 3;
							else if (uses.includes('https') || (uses.includes('server') && LEGACY_SERVER_FALLBACK_TYPES.has(type)))
								quality += 0.5; // legacy generic-use types (see ciphersCandidateRelevant's docblock)
							else quality -= uses.length / 5; // if there are designed uses for this that don't match, dock points

							const private_key = getPrivateKeyByName(cert.private_key_name);

							let certificate = cert.certificate;
							const certParsed = new X509Certificate(certificate);
							if (candidateCAs.has(certParsed.issuer)) {
								certificate += '\n' + candidateCAs.get(certParsed.issuer);
							}
							if (!private_key || !certificate) {
								throw new Error('Missing private key or certificate for secure server');
							}
							const secureOptions = {
								ciphers: cert.ciphers,
								ticketKeys: getTicketKeys(),
								// the live map, not the candidate: its identity survives publication, so contexts
								// keep seeing the current CA set after later rebuilds
								availableCAs: caCerts,
								ca: mtlsOptions && Array.from(candidateCAs.values()),
								cert: certificate,
								key: private_key,
								key_file: cert.private_key_name,
								is_self_signed: cert.is_self_signed,
							};
							if (server) (secureOptions as any).sessionIdContext = server.sessionIdContext;
							let hostnames = cert.hostnames ?? hostnamesFromCert(certParsed);
							if (!Array.isArray(hostnames)) hostnames = [hostnames];
							for (let hostname of hostnames) {
								if (hostname === getHost()) quality += 0.1; // prefer a certificate that has our hostname in the SANs
							}
							let secureContext = tls.createSecureContext(secureOptions);
							(secureContext as any).name = cert.name;
							(secureContext as any).options = secureOptions;
							(secureContext as any).quality = quality;
							(secureContext as any).certificateAuthorities = Array.from(candidateCAs);
							// we store the first 100 bytes of the certificate just for debug logging
							(secureContext as any).certStart = certificate.toString().slice(0, 100);
							// we want to configure SNI handling to pick the right certificate based on all the registered SANs
							// in the certificate
							for (let hostname of hostnames) {
								if (hostname) {
									if (hostname[0] === '*') {
										candidateHasWildcards = true;
										hostname = hostname.slice(1);
									}
									// we use this certificate if it has a higher quality than the existing one for this hostname
									let existingCertQuality = candidateContexts.get(hostname)?.quality ?? 0;
									logger.trace?.('Assigning TLS for hostname', hostname, 'if', quality, '>', existingCertQuality);
									if (quality > existingCertQuality) {
										candidateContexts.set(hostname, secureContext);
									}
								} else {
									logger.error?.('No hostname found for certificate at', (tls as any).certificate);
								}
							}
							logger.trace?.(
								'Adding TLS',
								(secureContext as any).name,
								'for',
								server?.ports || 'client',
								'cert named',
								cert.name,
								'hostnames',
								hostnames,
								'quality',
								quality,
								'best quality',
								bestQuality
							);
							if (quality > bestQuality /* && hasIpAddress*/) {
								// we use this certificate as the default if it has a higher quality than the existing one
								candidateDefault = secureContext;
								defaultContextSetThisPass = true;
								bestQuality = quality;
							}
						} catch (error) {
							failedThisPass.push({ cert, error });
						}
					}

					// Retain-last-good: a record still in the table whose build failed keeps its live
					// hostname entries and its default candidacy; deletion remains the way to drop them.
					// On an mTLS listener whose CA set changed, the retained pair is rebuilt against the
					// current trust material — new handshakes never see stale trust (established sessions
					// and outstanding tickets are unaffected, as on any build); if the rebuild fails the entries drop
					// unless nothing else is servable (the zero-cert guard below then keeps the old
					// state). Full contract in DESIGN.md "TLS hot-reload".
					const caSetUnchanged = (previous) => {
						const builtWith = (previous as any).certificateAuthorities;
						if (!Array.isArray(builtWith)) return candidateCAs.size === 0;
						return (
							builtWith.length === candidateCAs.size &&
							builtWith.every(([subject, pem]) => candidateCAs.get(subject) === pem)
						);
					};
					const rebuiltRetentions = new Map();
					const retentionFailures: { cert: any; error: any }[] = [];
					const retainable = (previous) => {
						// Without mTLS nothing consulted depends on the CA set — skip the rebuild, but
						// refresh the CA bookkeeping mirrored into socket metadata for fronting proxies.
						if (!mtlsOptions || caSetUnchanged(previous)) {
							(previous as any).certificateAuthorities = Array.from(candidateCAs);
							return previous;
						}
						if (rebuiltRetentions.has(previous)) return rebuiltRetentions.get(previous);
						try {
							const secureOptions = {
								...(previous as any).options,
								ticketKeys: getTicketKeys(),
								availableCAs: caCerts,
								ca: mtlsOptions && Array.from(candidateCAs.values()),
							};
							const rebuilt = tls.createSecureContext(secureOptions);
							(rebuilt as any).name = (previous as any).name;
							(rebuilt as any).options = secureOptions;
							(rebuilt as any).quality = (previous as any).quality;
							(rebuilt as any).certificateAuthorities = Array.from(candidateCAs);
							(rebuilt as any).certStart = (previous as any).certStart;
							rebuiltRetentions.set(previous, rebuilt);
							return rebuilt;
						} catch (error) {
							retentionFailures.push({
								cert: { name: `${(previous as any).name} (retained-context rebuild)` },
								error,
							});
							rebuiltRetentions.set(previous, undefined);
							return undefined;
						}
					};
					for (const { cert } of failedThisPass) {
						// Ties go to the incumbent: a hostname the retained context already owned, and the
						// live default when it is the retained record, must not flip to an equal-quality
						// sibling because of a transient failure. A context retained only for a hostname
						// still needs strict > to become the default.
						const retain = (previous, hostname?) => {
							const retained = retainable(previous);
							if (!retained) return;
							const previousQuality = (retained as any).quality ?? 0;
							if (hostname !== undefined) {
								if (previousQuality >= ((candidateContexts.get(hostname) as any)?.quality ?? 0)) {
									candidateContexts.set(hostname, retained);
								}
								if (hostname[0] === '.') candidateHasWildcards = true;
							}
							const winsDefault =
								previous === defaultContext ? previousQuality >= bestQuality : previousQuality > bestQuality;
							if (winsDefault) {
								candidateDefault = retained;
								defaultContextSetThisPass = true;
								bestQuality = previousQuality;
							}
						};
						for (const [hostname, previous] of secureContexts) {
							if ((previous as any).name === cert.name) retain(previous, hostname);
						}
						if ((defaultContext as any)?.name === cert.name) retain(defaultContext);
					}
					if (liveReload && candidateContexts.size === 0 && !defaultContextSetThisPass) {
						// Every row failed to apply (e.g. keys not yet on this thread). Publishing or
						// resolving would write an empty `certificates:` list (the #1998 symptom), so keep
						// live state and retry. `!defaultContextSetThisPass`, not the persistent
						// `defaultContext`: a cert with no usable hostnames still sets a serviceable
						// default (must resolve, not retry forever), while the closure variable is truthy
						// forever after the first success. Gated on liveReload: transient selectors
						// (getReplicationCert) legitimately resolve empty — bootstrap depends on that
						// meaning "no cert yet". Warn is latched: unlatched would emit ~57k lines/day.
						if (server && !server.tlsSelectorWarnedZeroCerts) {
							server.tlsSelectorWarnedZeroCerts = true;
							logger.warn?.(
								`TLS selector for the '${type}' listener resolved zero certificates; retrying every ${tlsRebuildDebounce}ms`
							);
						}
						if (failedThisPass.length > 0) {
							// Surface WHY the pass came up empty and put the retry on the backoff.
							reportFailures(failedThisPass.concat(retentionFailures));
							scheduleFailureRetry();
						} else {
							scheduleRebuild();
						}
						return;
					}
					// Publish: reconcile the live maps in place (their identity is aliased by
					// server.secureContexts and every context's availableCAs) and advance all default
					// references together so SNI and non-SNI traffic can't diverge.
					secureContexts.clear();
					for (const [hostname, context] of candidateContexts) secureContexts.set(hostname, context);
					caCerts.clear();
					for (const [subject, certificate] of candidateCAs) caCerts.set(subject, certificate);
					// only listener selectors publish: a one-shot client selector's pass may see no authority rows
					if (liveReload) publishTrustedAuthorities(caCerts.values());
					hasWildcards = candidateHasWildcards;
					if (candidateDefault) {
						(SNICallback as any).defaultContext = defaultContext = candidateDefault;
						// note that we can not set the secure context on the server here, because this creates an
						// indeterminate situation of whether openssl will use this certificate or the one from the SNI
						// callback
						if (server) server.defaultContext = candidateDefault;
					}

					if (failedThisPass.length > 0) {
						reportFailures(failedThisPass.concat(retentionFailures));
						scheduleFailureRetry();
					} else {
						clearFailureState();
					}

					// A successful pass ends any warn latches so a later recurrence logs again.
					if (server) {
						server.tlsSelectorWaitedForSystemDb = false;
						server.tlsSelectorWarnedZeroCerts = false;
					}
					// The listener's cipher string (and its @SECLEVEL, which governs client-cert chain
					// verification) is fixed at server creation and cannot be swapped by rebuilding SNI
					// contexts. If a rebuild finds the effective value has changed (e.g. a certificate
					// record with `ciphers` was added), the listener won't honor it until restart — warn
					// instead of silently serving with the stale value.
					if (server && server.appliedCiphers !== undefined) {
						// use the same verifies-client-certs flag the listener was created with (http servers
						// derive it from more than the selector's mtlsOptions) so this compares like with like
						const effectiveCiphers =
							getEffectiveTlsCiphers(type, server.verifiesClientCerts ?? Boolean(mtlsOptions)) ?? null;
						// latch per distinct value: rebuilds recur (cert-table changes, failure retries) and the
						// pending change shouldn't re-warn on every cycle until the restart happens
						if (effectiveCiphers !== server.appliedCiphers && server.lastWarnedCiphers !== effectiveCiphers) {
							server.lastWarnedCiphers = effectiveCiphers;
							logger.warn?.(
								`TLS cipher configuration for the '${type}' listener is now '${effectiveCiphers}' but the listener was started with '${server.appliedCiphers}' — a restart is required to apply it`
							);
						}
					}
					server?.secureContextsListeners.forEach((listener) => listener());
					settle(defaultContext);
				} catch (error) {
					if (readySettled || rejectedReady) {
						// Live state is untouched (candidates are pass-local): keep serving it and retry.
						reportFailures([{ cert: { name: `(${type} rebuild pass)` }, error }]);
						scheduleFailureRetry();
						return;
					}
					rejectedReady = lastAttemptRejected = true;
					reject(error);
					// A listener calls initialize() once, so a live attempt keeps retrying until a later initialize()
					// replaces it; a one-shot attempt has nothing to keep.
					if (liveReload) {
						retireRejectedAttempt = retire;
						scheduleFailureRetry();
					} else retire();
				}
			}
			let rebuildTimer;
			const scheduleRebuild = () => {
				if (rebuildTimer) return; // coalesce bursts of triggers into a single rebuild
				rebuildTimer = setTimeout(() => {
					rebuildTimer = undefined;
					updateTLS();
				}, tlsRebuildDebounce).unref();
			};

			updateTLS();
		}));
	};
	return SNICallback;
	function SNICallback(servername, cb) {
		// find the matching server name, substituting wildcards for each part of the domain to find matches
		logger.debug?.('TLS requested for', servername || '(no SNI)');
		let matchingName = servername;
		while (true) {
			let context = secureContexts.get(matchingName);
			if (context) {
				logger.debug?.('Found certificate for', servername, context.certStart);
				// check if there is a updated context, which is used by replication to replace the context with TLS with
				// full set of CAs
				if (context.updatedContext) context = context.updatedContext;
				return cb(null, context);
			}
			if (hasWildcards && matchingName) {
				let nextDot = matchingName.indexOf('.', 1);
				if (nextDot < 0) matchingName = '';
				else matchingName = matchingName.slice(nextDot);
			} else break;
		}
		if (servername) logger.debug?.('No certificate found to match', servername, 'using the default certificate');
		else logger.debug?.('No SNI, using the default certificate', defaultContext?.name);
		// no matches, return the first/default one
		let context = defaultContext;
		if (!context) logger.info?.('No default certificate found');
		else if (context.updatedContext) context = context.updatedContext;
		cb(null, context);
	}
}

function cacheFilePrivateKey(name: string, key: string) {
	if (!privateKeys.has(name) || privateKeys.get(name) === filePrivateKeys.get(name)) privateKeys.set(name, key);
	filePrivateKeys.set(name, key);
	return privateKeys.get(name);
}

function getPrivateKeyByName(private_key_name) {
	const private_key = privateKeys.get(private_key_name);
	const configuredPath = configuredPrivateKeyPaths.get(private_key_name);
	if (configuredPath && (!private_key || private_key === filePrivateKeys.get(private_key_name))) {
		try {
			return cacheFilePrivateKey(private_key_name, readPEM(configuredPath));
		} catch (error) {
			if (!private_key) throw error;
			forComponent('tls').conditional.trace?.('Could not refresh configured private key:', private_key_name, error);
			return private_key;
		}
	}
	if (!private_key && private_key_name) {
		return fs.readFileSync(
			path.join(envManager.get(CONFIG_PARAMS.ROOTPATH), hdbTerms.LICENSE_KEY_DIR_NAME, private_key_name),
			'utf8'
		);
	}

	return private_key;
}

/**
 * List all the records in hdbCertificate table
 * @returns {Promise<*[]>}
 */
export async function listCertificates() {
	getCertTable();
	let response = [];
	for await (const cert of certificateTable.search([])) {
		response.push(cert);
	}
	return response;
}

export function getPrimaryHostName(cert /*X509Certificate*/) {
	const commonName = cert.subject?.match(/CN=(.*)/)?.[1];
	if (commonName) return commonName;
	return hostnamesFromCert(cert)[0];
}

export function hostnamesFromCert(cert /*X509Certificate*/) {
	if (cert.subjectAltName) {
		return cert.subjectAltName
			.split(',')
			.map((part) => {
				// the subject alt names looks like 'IP Address:127.0.0.1, DNS:localhost, IP
				// Address:0:0:0:0:0:0:0:1, DirName:"CN=localhost"'
				// so we split on commas and then use the part after the colon as the host name

				let colonIndex = part.indexOf(':'); // get the value part
				part = part.slice(colonIndex + 1);
				part = part.trim();
				if (part[0] === '"') {
					// quoted value
					try {
						part = JSON.parse(part);
					} catch {
						// ignore
					}
				}
				// can have name=value inside
				if (part.indexOf('=') > -1) return part.match(/CN=([^,]*)/)?.[1];
				return part;
			})
			.filter((part) => part); // filter out any empty names
	}
	// finally we fall back to the common name
	const commonName = cert.subject?.match(/CN=(.*)/)?.[1];
	return commonName ? [commonName] : [];
}

export function getHostnamesFromCertificate(certificate) {
	return [
		certificate.subject?.CN, // use the subject if it exists
		...certificate.subjectaltname // otherwise use the subject alternative names
			.split(',')
			.filter((n) => n.trim().startsWith('DNS:')) // find the DNS names
			.map((n) => n.trim().substring(4)),
	];
}
