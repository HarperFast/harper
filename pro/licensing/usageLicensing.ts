import { type ValidatedLicense, InvalidLicenseError, validateLicense, initPublicKey } from './validation.ts';
import { ClientError } from '../../utility/errors/hdbError.js';
import { onAnalyticsAggregate } from '../../resources/analytics/write.ts';
import { transaction } from '../../resources/transaction.ts';
import { databases } from '../../resources/databases.ts';
import { watch } from 'chokidar';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import type { KeyObject } from 'node:crypto';
import * as configUtils from '../../config/configUtils.js';
import * as logger from '../../utility/logging/harper_logger.js';
import { server } from '../../server/Server.ts';
import { universalHeaders } from '../../server/http.ts';

class ExistingLicenseError extends Error {}

interface InstallLicenseRequest {
	operation: 'install_usage_license';
	license: string;
}

interface UsageLicense extends ValidatedLicense {
	usedReads?: number;
	usedReadBytes?: number;
	usedWrites?: number;
	usedWriteBytes?: number;
	usedRealTimeMessages?: number;
	usedRealTimeBytes?: number;
	usedCpuTime?: number;
	usedStorage?: number;
}

interface StoredLicense extends UsageLicense {
	license?: string;
	__createdtime__?: number;
	__updatedtime__?: number;
}

const USAGE_COUNTERS = [
	'usedReads',
	'usedReadBytes',
	'usedWrites',
	'usedWriteBytes',
	'usedRealTimeMessages',
	'usedRealTimeBytes',
	'usedCpuTime',
	'usedStorage',
] as const;

interface GetUsageLicenseParams {
	region?: string;
}

interface GetUsageLicensesReq extends GetUsageLicenseParams {
	operation: 'get_usage_licenses';
}

interface LicenseComponentConfig {
	region?: string;
	mode?: string;
}

let licenseRegion: string | undefined;
let licenseConsoleErrorPrinted = false;
let licenseWarningIntervalId: NodeJS.Timeout | undefined;
let unlicensedHeaderRefreshIntervalId: NodeJS.Timeout | undefined;
let startedOnMainThread = false;
let usageRecording: Promise<void> = Promise.resolve();
const rejectedLicenses = new Map<string, string>();
const LICENSE_NAG_PERIOD = 600000; // ten minutes
const UNLICENSED_HEADER_REFRESH_PERIOD = 60000;
const UNLICENSED_HEADER: [string, string] = [
	'X-License-Info',
	'Unlicensed Harper Pro, this should only be used for educational and development purposes',
];

/**
 * Main-thread entry point.
 *
 * In v5.1+ the operations API only runs on the main thread, so
 * `install_usage_license` and `get_usage_licenses` must register here. The
 * licenses-directory watcher also lives on the main thread so it isn't
 * duplicated per worker. Analytics are aggregated on the main thread only,
 * so the usage listener registers here too.
 */
export function startOnMainThread(options: LicenseComponentConfig) {
	initPublicKey(options.mode);
	licenseRegion = options.region;
	// An application whose config names `license` runs this again, and a second listener would record usage twice.
	if (startedOnMainThread) return;

	server.registerOperation?.({
		name: 'install_usage_license',
		execute: installUsageLicenseOp,
		httpMethod: 'POST',
	});

	server.registerOperation?.({
		name: 'get_usage_licenses',
		execute: getUsageLicensesOp,
		httpMethod: 'GET',
	});

	const licensesPath = path.join(path.dirname(configUtils.getConfigFilePath()), 'licenses');
	const watchOptions = {
		persistent: false,
		ignoreInitial: false,
		depth: 0,
		ignored: (file: string, stats: Stats) => stats?.isFile() && !file.endsWith('.txt'),
	};
	watch(licensesPath, watchOptions).on('add', loadLicenseFile);

	onAnalyticsAggregate((analytics: any) => {
		recordUsage(analytics).catch((error) => logger.error?.('Failed to record usage into license', error));
	});
	startedOnMainThread = true;
}

/**
 * Worker-thread entry point.
 *
 * `universalHeaders` is per-thread, so each worker keeps its own copy of the
 * unlicensed notice current. Awaited so a worker never answers before its
 * first check.
 */
export async function start(options: LicenseComponentConfig) {
	initPublicKey(options.mode);
	licenseRegion = options.region;
	await refreshUnlicensedHeader();
	unlicensedHeaderRefreshIntervalId ??= setInterval(refreshUnlicensedHeader, UNLICENSED_HEADER_REFRESH_PERIOD).unref();
}

async function refreshUnlicensedHeader() {
	try {
		setUnlicensedHeader(!(await isLicensed()));
	} catch (error) {
		logger.warn?.('Failed to check for an active usage license', error);
	}
}

// `universalHeaders` also carries the configured `http.securityHeaders`, so only this entry is ours to change.
function setUnlicensedHeader(unlicensed: boolean) {
	const index = universalHeaders.indexOf(UNLICENSED_HEADER);
	if (unlicensed) {
		if (index === -1) universalHeaders.push(UNLICENSED_HEADER);
	} else if (index !== -1) universalHeaders.splice(index, 1);
}

async function installUsageLicenseOp(req: InstallLicenseRequest): Promise<string> {
	const license = req.license;
	try {
		await installUsageLicense(license);
	} catch (cause) {
		// A license that's already installed is a benign no-op (e.g. a provisioning retry), not a
		// failure — log at info and report success instead of surfacing a 400 error.
		if (cause instanceof ExistingLicenseError) {
			logger.info?.(cause.message);
			return 'Usage license already installed';
		}
		const error = new ClientError('Failed to install usage license; ' + cause.message);
		error.cause = cause;
		throw error;
	}
	return 'Successfully installed usage license';
}

export async function installUsageLicense(license: string, publicKey?: KeyObject): Promise<void> {
	const validatedLicense = validateLicense(license, publicKey);
	const { id } = validatedLicense;
	const existingLicense = await databases.system.hdb_license.get(id);
	if (!existingLicense) {
		logger.info?.('Installing usage license:', validatedLicense);
		return databases.system.hdb_license.put(id, { ...validatedLicense, license });
	}
	// the optional fields are named so a stale value is cleared
	const signedFields = { region: null, autoRenew: null, ...validatedLicense, license };
	const isStored = Object.keys(signedFields).every((field) => (existingLicense[field] ?? null) === signedFields[field]);
	const hasAnotherLicense =
		existingLicense.license != null &&
		existingLicense.license !== license &&
		readLicense(existingLicense, publicKey) !== undefined;
	if (isStored || hasAnotherLicense) {
		throw new ExistingLicenseError(`A usage license with ${id} already exists`);
	}
	logger.info?.('Storing the signed usage license over the installed one:', id);
	return databases.system.hdb_license.patch(id, signedFields);
}

/** A row installed before 5.5 has no signed license to verify, and is read as it is. */
function readLicense(row: StoredLicense, publicKey?: KeyObject): UsageLicense | undefined {
	if (row.license == null) return row;
	let signedLicense: ValidatedLicense;
	try {
		signedLicense = validateLicense(row.license, publicKey);
		if (signedLicense.id !== row.id) throw new InvalidLicenseError(`License is signed for ${signedLicense.id}`);
	} catch (error) {
		// every thread reads the licenses each minute
		const rejectedLicense = typeof row.license === 'string' ? row.license : typeof row.license;
		if (rejectedLicenses.get(row.id) !== rejectedLicense) {
			rejectedLicenses.set(row.id, rejectedLicense);
			logger.warn?.(`Ignoring usage license ${row.id}, its stored license does not verify:`, error.message);
		}
		return undefined;
	}
	rejectedLicenses.delete(row.id);
	const license: StoredLicense = {
		...signedLicense,
		__createdtime__: row.__createdtime__,
		__updatedtime__: row.__updatedtime__,
	};
	for (const counter of USAGE_COUNTERS) {
		if (row[counter] != null) license[counter] = row[counter];
	}
	return license;
}

function readLicenses(publicKey?: KeyObject) {
	return databases.system.hdb_license
		.search({ sort: { attribute: '__createdtime__' }, conditions: [] } as any)
		.map((row: StoredLicense) => readLicense(row, publicKey))
		.filter(Boolean);
}

export function isActiveLicense(license: UsageLicense): boolean {
	return (
		(license.reads === -1 || (license.usedReads ?? 0) < license.reads) &&
		(license.readBytes === -1 || (license.usedReadBytes ?? 0) < license.readBytes) &&
		(license.writes === -1 || (license.usedWrites ?? 0) < license.writes) &&
		(license.writeBytes === -1 || (license.usedWriteBytes ?? 0) < license.writeBytes) &&
		(license.realTimeMessages === -1 || (license.usedRealTimeMessages ?? 0) < license.realTimeMessages) &&
		(license.realTimeBytes === -1 || (license.usedRealTimeBytes ?? 0) < license.realTimeBytes) &&
		(license.cpuTime === -1 || (license.usedCpuTime ?? 0) < license.cpuTime) &&
		(license.storage === -1 || (license.usedStorage ?? 0) < license.storage)
	);
}

export async function getActiveLicense(publicKey?: KeyObject): Promise<UsageLicense | undefined> {
	if (!databases.system.hdb_license) return undefined;
	const now = new Date().toISOString();
	for await (const license of readLicenses(publicKey)) {
		// the default config sets `license.region: null`
		const inRegion = licenseRegion == null || license.region === licenseRegion;
		if (license.expiration > now && inRegion && isActiveLicense(license)) {
			return license;
		}
	}
	return undefined;
}

export async function isLicensed(): Promise<boolean> {
	const activeLicense = await getActiveLicense();
	return activeLicense !== undefined;
}

/** Calls run one at a time, so two aggregation periods never pick the same license before either commits. */
export function recordUsage(analytics: any): Promise<void> {
	const recording = usageRecording.then(() => recordUsageIntoActiveLicense(analytics));
	usageRecording = recording.catch(() => {});
	return recording;
}

async function recordUsageIntoActiveLicense(analytics: any) {
	logger.trace?.('Recording usage into license from analytics');
	const activeLicenseId = (await getActiveLicense())?.id;
	if (activeLicenseId) {
		logger.trace?.('Found license to record usage into:', activeLicenseId);
		const context: any = {};
		await transaction(context, async () => {
			const updatableActiveLicense = await databases.system.hdb_license.update(activeLicenseId, context);
			for (const analyticsRecord of analytics) {
				logger.trace?.('Processing analytics record:', analyticsRecord);
				switch (analyticsRecord.metric) {
					case 'db-read':
						logger.trace?.('Recording read usage into license');
						updatableActiveLicense.addTo('usedReads', analyticsRecord.count);
						updatableActiveLicense.addTo('usedReadBytes', analyticsRecord.mean * analyticsRecord.count);
						break;
					case 'db-write':
						logger.trace?.('Recording write usage into license');
						updatableActiveLicense.addTo('usedWrites', analyticsRecord.count);
						updatableActiveLicense.addTo('usedWriteBytes', analyticsRecord.mean * analyticsRecord.count);
						break;
					case 'db-message':
						logger.trace?.('Recording message usage into license');
						updatableActiveLicense.addTo('usedRealTimeMessages', analyticsRecord.count);
						updatableActiveLicense.addTo('usedRealTimeBytes', analyticsRecord.mean * analyticsRecord.count);
						break;
					case 'cpu-usage':
						if (analyticsRecord.path === 'user') {
							logger.trace?.('Recording CPU usage into license');
							updatableActiveLicense.addTo('usedCpuTime', (analyticsRecord.mean * analyticsRecord.count) / 3600);
						}
						break;
					default:
						logger.trace?.('Skipping metric:', analyticsRecord.metric);
				}
			}
		});
		setUnlicensedHeader(false);
		if (licenseWarningIntervalId !== undefined) {
			clearInterval(licenseWarningIntervalId);
			licenseWarningIntervalId = undefined;
			licenseConsoleErrorPrinted = false;
		}
	} else {
		setUnlicensedHeader(true);
		if (!process.env.DEV_MODE) {
			const msg =
				'This server does not have valid usage licenses, this should only be used for educational and development purposes.';
			if (!licenseConsoleErrorPrinted) {
				console.error(msg);
				licenseConsoleErrorPrinted = true;
			}
			if (licenseWarningIntervalId === undefined) {
				licenseWarningIntervalId = setInterval(() => {
					logger.notify?.(msg);
				}, LICENSE_NAG_PERIOD).unref();
			}
		}
	}
}

function getUsageLicensesOp(req: GetUsageLicensesReq): AsyncIterable<UsageLicense> {
	const params: GetUsageLicenseParams = {};
	if (req.region) {
		params.region = req.region;
	}
	return getUsageLicenses(params);
}

export function getUsageLicenses(params?: GetUsageLicenseParams, publicKey?: KeyObject): AsyncIterable<UsageLicense> {
	const filters = Object.entries(params ?? {});
	return readLicenses(publicKey).filter((license: UsageLicense) =>
		filters.every(([attribute, value]) => license[attribute] === value)
	);
}

async function loadLicenseFile(filePath: string) {
	logger.trace?.('Loading usage license from file:', filePath);
	const encodedLicense = await fs.readFile(filePath, { encoding: 'utf-8' });
	try {
		await installUsageLicense(encodedLicense);
	} catch (err) {
		if (err instanceof ExistingLicenseError) logger.trace?.('Usage license from file is already installed:', filePath);
		else logger.error?.('Failed to install usage license from file:', filePath, err);
	}
}
