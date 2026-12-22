// The cost of harper.node's record filter per key a RocksDB compaction rewrites.
//
//   node benchmarks/compaction-filter/run.mjs [rows=2000000] [rounds=5]
//
// Needs `npm run build:native` and a rocksdb-js that takes `compactionFilter` (later than 2.17.0).
// Every row is kept, so each compaction does the same work with and without the filter and the
// difference is the callback. Both compact with `bottommost: true`, so the baseline rewrites every file too.
import { RocksDatabase } from '@harperfast/rocksdb-js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRecordFilter, setRecordFilterRules } from '../../native/lib/compaction.ts';

const ROWS = Number(process.argv[2] ?? 2_000_000);
const ROUNDS = Number(process.argv[3] ?? 5);
const HAS_EXPIRATION = 0x10;
const NULL_RECORD = 0x80000;
const DAY = 86_400_000;

function row(index, { flags = 0, expiresAt, body }) {
	const head = Buffer.alloc(expiresAt === undefined ? 12 : 20);
	head.writeDoubleBE(Date.now() - (index % 1000));
	head.writeUInt32BE((14 << 24) | flags, 8);
	if (expiresAt !== undefined) head.writeDoubleBE(expiresAt, 12);
	return Buffer.concat([head, body]);
}
// incompressible enough that the codec does not dominate, and unique per row
const body = (index, size) => {
	const bytes = Buffer.alloc(size, 0x61 + (index % 26));
	bytes.writeUInt32BE(Math.imul(index, 2654435761) >>> 0, 1);
	bytes[0] = 0x81;
	return bytes;
};
const MIXES = {
	'live, 100-byte body': (index) => row(index, { body: body(index, 100) }),
	'live, 1500-byte body': (index) => row(index, { body: body(index, 1500) }),
	'expiring, not yet due': (index) =>
		row(index, { flags: HAS_EXPIRATION, expiresAt: Date.now() + 30 * DAY, body: body(index, 100) }),
	'deleted, inside retention': (index) => row(index, { flags: NULL_RECORD, body: Buffer.from([0xc0]) }),
};

async function measure(makeRow, withFilter, label) {
	const directory = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'compaction-filter-bench-'));
	try {
		const root = RocksDatabase.open(directory, { compactionFilter: {} });
		let compactionFilter = {};
		if (withFilter) {
			const filter = createRecordFilter(directory, 'rows');
			setRecordFilterRules(filter, { expiration: { graceMs: 0 }, tombstone: { retentionMs: 3 * DAY } });
			compactionFilter = { native: filter };
		}
		const store = RocksDatabase.open(directory, { name: 'rows', encoding: false, disableWAL: true, compactionFilter });
		const key = Buffer.alloc(8);
		const rows = makeRow === MIXES['live, 1500-byte body'] ? Math.max(1, Math.floor(ROWS / 4)) : ROWS;
		for (let index = 0; index < rows; index++) {
			key.writeDoubleBE(index);
			store.putSync(key, makeRow(index));
		}
		await store.flush();
		await store.compact({ bottommost: true });
		const times = [];
		for (let round = 0; round < ROUNDS; round++) {
			const cpu = process.cpuUsage();
			const started = performance.now();
			await store.compact({ bottommost: true });
			const elapsed = performance.now() - started;
			const used = process.cpuUsage(cpu);
			times.push({ elapsed, cpu: (used.user + used.system) / 1000 });
		}
		let kept = 0;
		for (const _ of store.getKeys()) kept++;
		if (kept !== rows) throw new Error(`${label}: ${rows - kept} rows were removed`);
		store.close();
		root.close();
		times.sort((a, b) => a.cpu - b.cpu);
		return { rows, ...times[Math.floor(times.length / 2)] };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

// rocksdb-js throws on an option of `compactionFilter` it does not know once it takes the option at all
{
	const directory = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'compaction-filter-bench-'));
	let honoured = true;
	try {
		RocksDatabase.open(directory, { compactionFilter: { notAnOption: true } }).close();
		honoured = false;
	} catch {}
	rmSync(directory, { recursive: true, force: true });
	if (!honoured) {
		console.error('This rocksdb-js ignores compactionFilter: no compaction would call the filter');
		process.exit(1);
	}
}

console.log(`rows ${ROWS}, median of ${ROUNDS} full compactions each; CPU is the whole process`);
for (const [name, makeRow] of Object.entries(MIXES)) {
	const baseline = await measure(makeRow, false, name);
	const filtered = await measure(makeRow, true, name);
	const perKey = ((filtered.cpu - baseline.cpu) * 1e6) / baseline.rows;
	console.log(
		`${name.padEnd(28)} rows ${String(baseline.rows).padStart(8)}  no filter ${baseline.cpu.toFixed(0)} ms CPU (${baseline.elapsed.toFixed(0)} ms)` +
			`  filter ${filtered.cpu.toFixed(0)} ms CPU (${filtered.elapsed.toFixed(0)} ms)  ${perKey.toFixed(1)} ns/key  ${(((filtered.cpu - baseline.cpu) / baseline.cpu) * 100).toFixed(1)}%`
	);
}
