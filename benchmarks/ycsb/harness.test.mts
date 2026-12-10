/**
 * Unit tests for the YCSB harness helpers. Run standalone with:
 *   node --test benchmarks/ycsb/
 */
import { test } from 'node:test';
import { strictEqual, throws } from 'node:assert';
import { join } from 'node:path';
import { harperBinForMeta, medianByThroughput, parseOptions } from './harness.mts';
import type { PhaseResult } from './workload.mts';

function rep(throughput: number): PhaseResult {
	// Tag latency so we can assert the WHOLE rep is returned, not a recomputed metric.
	return {
		ops: 0,
		errors: 0,
		elapsedMs: 0,
		throughput,
		latency: {
			read: {
				count: 1,
				min: throughput,
				max: throughput,
				mean: throughput,
				p50: throughput,
				p95: throughput,
				p99: throughput,
				p999: throughput,
			},
		},
	};
}

test('medianByThroughput returns the middle rep and ignores a single degenerate run', () => {
	const chosen = medianByThroughput([rep(100), rep(50), rep(90)]);
	strictEqual(chosen.throughput, 90, 'median of [100,50,90] is 90; the low outlier is never selected');
	// The returned latency comes from that same rep, kept internally consistent.
	strictEqual(chosen.latency.read!.p99, 90);
});

test('medianByThroughput picks the conservative lower-middle for an even count', () => {
	strictEqual(medianByThroughput([rep(80), rep(120)]).throughput, 80);
	strictEqual(medianByThroughput([rep(120), rep(80)]).throughput, 80, 'order-independent');
});

test('medianByThroughput is a no-op for a single rep', () => {
	strictEqual(medianByThroughput([rep(42)]).throughput, 42);
});

test('parseOptions clamps --reps to a positive integer', () => {
	strictEqual(parseOptions(['--scale=quick']).config.reps, 1, 'defaults to 1');
	strictEqual(parseOptions(['--scale=quick', '--reps=3']).config.reps, 3);
	// Non-numeric, zero, negative, and fractional inputs must never yield NaN/0 — that would
	// make the rep loop never run and medianByThroughput crash on an empty set.
	strictEqual(parseOptions(['--scale=quick', '--reps=foo']).config.reps, 1, 'NaN -> 1');
	strictEqual(parseOptions(['--scale=quick', '--reps=0']).config.reps, 1, '0 -> 1');
	strictEqual(parseOptions(['--scale=quick', '--reps=-2']).config.reps, 1, 'negative -> 1');
	strictEqual(parseOptions(['--scale=quick', '--reps=2.9']).config.reps, 2, 'fractional floors');
});

test('dependent-read workloads refuse a field length that cannot hold the link', () => {
	throws(
		() => parseOptions(['--workloads=C,chain-2', '--field-length=16']),
		/chain-2 need field0 to hold a 23-char link/
	);
	strictEqual(parseOptions(['--workloads=C', '--field-length=16']).config.fieldLength, 16);
	strictEqual(parseOptions(['--workloads=inspect,c', '--field-length=23']).config.workloads.join(), 'inspect,C');
});

test('harperBinForMeta keeps a launcher outside the checkout absolute', () => {
	const root = join('/', 'repo');
	strictEqual(
		harperBinForMeta(root, join(root, 'dist', 'pro', 'bin', 'harper.js')),
		join('dist', 'pro', 'bin', 'harper.js')
	);
	strictEqual(harperBinForMeta(root, join(root, '..x', 'harper.js')), join('..x', 'harper.js'));
	strictEqual(
		harperBinForMeta(root, join('/', 'other', 'dist', 'bin', 'harper.js')),
		join('/', 'other', 'dist', 'bin', 'harper.js')
	);
});
