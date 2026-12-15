/**
 * The identity providers this thread trusts: the rows of the replicated system.hdb_identity_provider table,
 * the single source of truth, as hdb_oidc_trust is for OIDC trust policies. Each thread keeps its own copy and its
 * own signing-key cache, and re-reads the table whenever a row changes, so a provider added from Studio or Fabric
 * applies on every node without a restart.
 */

import { getDatabases, onUpdatedTable } from '../../../resources/databases.ts';
import { contextStorage } from '../../../resources/transaction.ts';
import * as terms from '../../../utility/hdbTerms.ts';
import { loggerWithTag } from '../../../utility/logging/logger.ts';
import { normalizeProvider, type IdentityProvider } from './providerConfig.ts';
import { forgetSigningKeys, prefetchSigningKeys } from '../oidc/jwks.ts';

const logger = loggerWithTag('identity-provider');
export const PROVIDER_TABLE = terms.SYSTEM_TABLE_NAMES.IDENTITY_PROVIDER_TABLE_NAME;
const SUBSCRIPTION_RETRY_MS = 1000;
const RECONCILE_INTERVAL_MS = 60_000;

let tableProviders = new Map<string, IdentityProvider>();
let activeProviders = new Map<string, IdentityProvider>();
/** Enabled providers by normalized issuer, in name order so a lookup is deterministic. */
let providersByIssuer = new Map<string, IdentityProvider[]>();
let prefetchKeys = true;
let loaded = false;
let loadWaiters: (() => void)[] = [];
const changeListeners = new Set<() => void>();

export function onProvidersChanged(listener: () => void): void {
	changeListeners.add(listener);
}

function markLoaded(): void {
	loaded = true;
	for (const wake of loadWaiters.splice(0)) wake();
}

/** Whether this thread has read the provider table, within `timeoutMs`; until then no provider is known here. */
export function whenProvidersLoaded(timeoutMs: number): Promise<boolean> {
	if (loaded) return Promise.resolve(true);
	return new Promise((resolve) => {
		const wake = () => {
			clearTimeout(timer);
			resolve(true);
		};
		const timer = setTimeout(() => {
			loadWaiters = loadWaiters.filter((waiter) => waiter !== wake);
			resolve(false);
		}, timeoutMs);
		timer.unref?.();
		loadWaiters.push(wake);
	});
}

export function providersForIssuer(issuer: string): readonly IdentityProvider[] | undefined {
	return providersByIssuer.get(issuer);
}

/** Whether any provider is enabled, so a request with no provider configured skips the provider path entirely. */
export function hasIdentityProviders(): boolean {
	return providersByIssuer.size > 0;
}

export function getIdentityProvider(name: string): IdentityProvider | undefined {
	return activeProviders.get(name);
}

/** The definition a stored row describes; the row's `id` is the provider's name. */
export function rowDefinition(row: any): Record<string, unknown> {
	return {
		issuer: row.issuer,
		audience: row.audience,
		algorithms: row.algorithms,
		jwksUri: row.jwksUri ?? undefined,
		principal: row.principal ?? undefined,
		roles: row.roles ?? undefined,
		clockTolerance: row.clockTolerance ?? undefined,
		enabled: row.enabled,
		trustEpoch: row.trustEpoch ?? undefined,
	};
}

function parseRows(rows: Iterable<any>): Map<string, IdentityProvider> {
	const providers = new Map<string, IdentityProvider>();
	for (const row of rows) {
		try {
			providers.set(row.id, normalizeProvider(row.id, rowDefinition(row)));
		} catch (error) {
			// a row can arrive by replication from a node that validated it differently, or by a direct write
			logger.warn?.(`Ignoring system.${PROVIDER_TABLE} row: ${(error as Error).message}`);
		}
	}
	return providers;
}

/** Replaces the active set, and loads each enabled provider's keys that are not cached yet. */
function rebuild(): void {
	const merged = tableProviders;
	const byIssuer = new Map<string, IdentityProvider[]>();
	for (const provider of [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))) {
		if (!provider.enabled) continue;
		const list = byIssuer.get(provider.issuer);
		if (list) list.push(provider);
		else byIssuer.set(provider.issuer, [provider]);
	}
	const previous = activeProviders;
	activeProviders = merged;
	providersByIssuer = byIssuer;
	// keys fetched under a definition no longer in effect, possibly one disabled over a compromised key, are not kept
	// for the next; nor are keys another provider of the same key set cached meanwhile, once this one is enabled or
	// added again: it starts from the key set the provider publishes then
	const forget = (name: string, provider: IdentityProvider) => {
		try {
			forgetSigningKeys({ issuer: provider.issuer, jwksUri: provider.jwksUri });
		} catch (error) {
			logger.warn?.(`Could not drop the cached keys of identity provider '${name}'`, error);
		}
	};
	for (const [name, before] of previous) {
		if (before.enabled && merged.get(name)?.revision !== before.revision) forget(name, before);
	}
	for (const [name, after] of merged) {
		if (after.enabled && previous.get(name)?.revision !== after.revision) forget(name, after);
	}
	for (const [name, before] of previous) {
		const after = merged.get(name);
		if (after?.revision === before.revision && after.enabled === before.enabled) continue;
		for (const listener of changeListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn?.('An identity-provider change listener failed', error);
			}
		}
		break;
	}
	if (prefetchKeys) {
		for (const providers of byIssuer.values()) {
			for (const provider of providers)
				void prefetchSigningKeys({ issuer: provider.issuer, jwksUri: provider.jwksUri });
		}
	}
}

/**
 * Replaces the active set with the providers `rows` describe, as a re-read of the table does. A test seam:
 * `prefetch: false` skips fetching keys, for a test that serves them itself.
 */
export function applyProviderRows(rows: Iterable<any>, options: { prefetch?: boolean } = {}): void {
	if (options.prefetch !== undefined) prefetchKeys = options.prefetch;
	tableProviders = parseRows(rows);
	rebuild();
	markLoaded();
}

interface TableWatch {
	reading: boolean;
	dirty: boolean;
	subscribedTable?: any;
	subscription?: Promise<any>;
	timer?: ReturnType<typeof setInterval>;
	tableListener?: { remove(): void };
}
let watch: TableWatch | undefined;

export function startProviderRegistry(): void {
	if (watch) return;
	watch = { reading: false, dirty: false };
	watch.timer = setInterval(reconcile, RECONCILE_INTERVAL_MS).unref();
	watch.tableListener = onUpdatedTable((table: any) => {
		if (table.databaseName === terms.SYSTEM_SCHEMA_NAME && table.tableName === PROVIDER_TABLE) reconcile();
	}) as any;
	reconcile();
}

/** Stops following the table and forgets every provider; for tests. */
export function resetProviderRegistry(): void {
	if (watch) {
		clearInterval(watch.timer);
		watch.tableListener?.remove?.();
		watch.subscription?.then(
			(opened: any) => opened?.end?.(),
			() => {}
		);
	}
	watch = undefined;
	tableProviders = new Map();
	prefetchKeys = true;
	loaded = false;
	rebuild();
}

function reconcile(): void {
	const current = watch;
	if (!current) return;
	if (current.reading) {
		current.dirty = true;
		return;
	}
	current.reading = true;
	current.dirty = false;
	let table: any;
	// outside any request context, whose transaction snapshot the read would otherwise use
	contextStorage
		.exit(async () => {
			table = getDatabases().system?.[PROVIDER_TABLE];
			if (!table) return [];
			subscribe(current, table);
			const rows: any[] = [];
			for await (const row of table.search([])) {
				if (watch !== current) break;
				rows.push(row);
			}
			return rows;
		})
		.then(
			(rows: any[]) => {
				current.reading = false;
				if (watch !== current) return;
				try {
					// a change during the scan may be missing from it, so a dirty scan is not published; it reconciles again
					if (getDatabases().system?.[PROVIDER_TABLE] !== table) current.dirty = true;
					else if (!current.dirty) {
						tableProviders = parseRows(rows);
						rebuild();
						// a missing table is one the system database has not loaded yet, and reconciles again
						if (table) markLoaded();
					}
				} catch (error) {
					// the interval reconciles again
					logger.warn?.(`Could not apply system.${PROVIDER_TABLE}; keeping the last providers`, error);
				}
				if (current.dirty) reconcile();
			},
			(error: Error) => {
				current.reading = false;
				logger.warn?.(`Could not read system.${PROVIDER_TABLE}; keeping the last providers`, error);
				if (current.dirty && watch === current) reconcile();
			}
		);
}

function subscribe(current: TableWatch, table: any): void {
	if (current.subscribedTable === table) return;
	const previous = current.subscription;
	current.subscribedTable = table;
	const subscription = (async () => table.subscribe({ omitCurrent: true, listener: () => reconcile() }))();
	current.subscription = subscription;
	// a retired watch or a replaced subscription is no longer this one's to retry
	const isCurrent = () => watch === current && current.subscription === subscription;
	const lost = () => {
		if (current.subscription === subscription) current.subscribedTable = undefined;
	};
	subscription.then(
		(opened: any) => {
			if (!isCurrent()) return;
			const closed = () => {
				if (!isCurrent()) return;
				lost();
				setTimeout(reconcile, SUBSCRIPTION_RETRY_MS).unref();
			};
			if (opened?.closed) closed();
			else opened?.on?.('close', closed);
		},
		(error: Error) => {
			lost();
			logger.warn?.(`Could not subscribe to system.${PROVIDER_TABLE}; relying on periodic re-reads`, error);
		}
	);
	previous?.then(
		(opened: any) => opened?.end?.(),
		() => {}
	);
}
