/**
 * Measurement prototype (harper#5438), not for release: a stored finest tier of analytics history, finer than the
 * aggregation period. Off unless `HARPER_ANALYTICS_FINE_TIER` holds a JSON config, or a benchmark sets one. Off, every
 * path is the store as it is without this file.
 *
 * - `base`: the finest tier is the store's tier 0. Reports fold into windows of `ms` instead of a period, each window
 *   is one tier-0 entry, and the aggregation-period tier is a rollup of tier 0. Gauges, rollups and maintenance keep
 *   the aggregation period.
 * - `side`: the period fold and its tiers are as without this file; a second fold of each report into `ms` windows is
 *   written to a log of its own, outside the rollup chain.
 */
import type { Tier } from './historyStore.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';

export interface FineTierConfig {
	mode: 'off' | 'base' | 'side';
	// the finest stored period
	ms: number;
	retention: number;
	// keep the reporting thread as a series label
	threadLabel: boolean;
	// flush (fsync) after every fine entry, not only once per aggregation period
	flushEach: boolean;
	// at a clean stop, store every window still waiting, after the workers' last reports
	exitDrain: boolean;
	// benchmarks only: lifts the per-entry series cap, so a thread-labelled entry is not merged into `(other)`
	maxSeriesPerEntry?: number;
}

const OFF: FineTierConfig = {
	mode: 'off',
	ms: 1000,
	retention: 3600000,
	threadLabel: false,
	flushEach: false,
	exitDrain: false,
};

function normalize(partial: Partial<FineTierConfig> | undefined): FineTierConfig {
	if (!partial) return OFF;
	const config = { ...OFF, ...partial };
	if (
		!['off', 'base', 'side'].includes(config.mode) ||
		!(config.ms >= 1000 && config.ms % 1000 === 0) ||
		!(config.retention > 0)
	) {
		harperLogger
			.forComponent('analytics')
			.warn('HARPER_ANALYTICS_FINE_TIER is not a valid fine-tier config; it is off');
		return OFF;
	}
	// the base tier is what a restart keeps, so its windows are stored at a clean stop unless a run says otherwise
	if (config.mode === 'base' && partial.exitDrain === undefined) config.exitDrain = true;
	return config;
}

function fromEnvironment(): FineTierConfig {
	const text = process.env.HARPER_ANALYTICS_FINE_TIER;
	if (!text) return OFF;
	try {
		return normalize(JSON.parse(text));
	} catch {
		harperLogger.forComponent('analytics').warn('HARPER_ANALYTICS_FINE_TIER is not JSON; the fine tier is off');
		return OFF;
	}
}

let config = fromEnvironment();

export function fineTier(): FineTierConfig {
	return config;
}

export function configureFineTierForBenchmarks(partial?: Partial<FineTierConfig>): void {
	config = normalize(partial);
}

/** The store's tiers with the fine tier in, and the index cycles and rollups start from. */
export function withFineTier(tiers: Tier[], aggregatePeriodMs: number): { tiers: Tier[]; baseTier: number } {
	if (config.mode === 'off') return { tiers, baseTier: 0 };
	const fine: Tier = { name: 'tier-fine-' + config.ms, period: 0, retention: config.retention };
	if (config.mode === 'side') return { tiers: [fine, ...tiers], baseTier: 1 };
	// its own name: an aggregation period equal to a coarser tier's period must not share that tier's log
	const period: Tier = {
		name: 'tier-period-' + aggregatePeriodMs,
		period: aggregatePeriodMs,
		retention: tiers[0].retention,
	};
	return { tiers: [fine, period, ...tiers.slice(1)], baseTier: 0 };
}
