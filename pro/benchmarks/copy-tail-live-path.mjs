/**
 * Live-path cost of the base-copy tail tie checks (harper#4894, pro/replication/DESIGN.md note 8).
 *
 * Each case is the receiver's own check, run with the state that makes it most expensive, against the
 * blob write it sits beside:
 * - frame: the source/clock window comparisons every log frame runs
 * - blob: the save-tracking guard with the relayed-origin clock window held open, which on a link with no
 *   relayed origin it stays for the life of the connection
 * - alias miss: the transfer-alias lookup a live blob pays until the tail's aliases expire (`blobTimeout`)
 * - tracked save: what the guard's true branch adds to a blob save inside the window (the in-flight count)
 * - alias hit: the `existsSync` an aliased record pays; a same-row borrow then writes nothing, while a cross-row
 *   alias still saves its own file, streamed from the stored one
 *
 * The alias and cross-row cases time only their file-system call (an fs stream copy for the cross-row save),
 * so they are lower bounds for the receiver's path.
 *
 * Usage: npm run pro:build && node pro/benchmarks/copy-tail-live-path.mjs
 */

import { createReadStream, createWriteStream, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyTailSaveTracked } from '../../dist/pro/replication/replicationConnection.js';

const ITERATIONS = 20_000_000;
const IO_ITERATIONS = 20_000;
const BLOB_BYTES = 50 * 1024;

function nsPerOp(iterations, run) {
	run(Math.min(iterations, 100_000)); // warm up
	const start = process.hrtime.bigint();
	const sink = run(iterations);
	const ns = Number(process.hrtime.bigint() - start) / iterations;
	if (sink === Symbol.for('never')) console.log(sink);
	return ns;
}

const sourceOriginId = 1;
const sourceBound = Date.now();
let tieBelowKey = Date.now() + 60_000;
let sourceOpen = false;

const empty = nsPerOp(ITERATIONS, (n) => {
	let hits = 0;
	for (let i = 0; i < n; i++) if ((i & 7) === 3) hits++;
	return hits;
});
const frame = nsPerOp(ITERATIONS, (n) => {
	let hits = 0;
	for (let i = 0; i < n; i++) {
		const frameTxnLogKey = sourceBound + (i & 1023);
		const boundsBySource = sourceBound !== undefined && (i & 7) === sourceOriginId;
		if (boundsBySource) {
			if (sourceOpen && frameTxnLogKey > sourceBound) sourceOpen = false;
		} else if (tieBelowKey !== 0 && frameTxnLogKey >= tieBelowKey) tieBelowKey = 0;
		if (boundsBySource ? sourceOpen : frameTxnLogKey < tieBelowKey) hits++;
	}
	return hits;
});
const blob = nsPerOp(ITERATIONS, (n) => {
	let hits = 0;
	for (let i = 0; i < n; i++)
		if ((tieBelowKey !== 0 || sourceOpen) && copyTailSaveTracked(false, i & 7, tieBelowKey, sourceOpen, sourceBound, 1))
			hits++;
	return hits;
});

const savesInFlight = new Map();
const fileIds = Array.from({ length: 1024 }, (_, i) => `blob-${i}`);
const trackedSave = nsPerOp(ITERATIONS, (n) => {
	for (let i = 0; i < n; i++) {
		const fileId = fileIds[i & 1023];
		savesInFlight.set(fileId, (savesInFlight.get(fileId) ?? 0) + 1);
		const count = savesInFlight.get(fileId) - 1;
		if (count) savesInFlight.set(fileId, count);
		else savesInFlight.delete(fileId);
	}
	return savesInFlight.size;
});

const aliases = new Map();
for (let i = 0; i < 64; i++) aliases.set(`${i}:${i * 31}`, { at: Date.now() });
const transferKeys = Array.from({ length: 1024 }, (_, i) => `${1000 + i}:${i * 17}`);
const aliasMiss = nsPerOp(ITERATIONS, (n) => {
	let hits = 0;
	for (let i = 0; i < n; i++) if (aliases.size !== 0 && aliases.get(transferKeys[i & 1023])) hits++;
	return hits;
});

const dir = mkdtempSync(join(tmpdir(), 'copy-tail-live-path-'));
try {
	const payload = Buffer.alloc(BLOB_BYTES, 7);
	const stored = join(dir, 'stored');
	writeFileSync(stored, payload);
	const aliasHit = nsPerOp(IO_ITERATIONS, (n) => {
		let hits = 0;
		for (let i = 0; i < n; i++) if (existsSync(stored)) hits++;
		return hits;
	});
	const write = nsPerOp(IO_ITERATIONS / 10, (n) => {
		for (let i = 0; i < n; i++) writeFileSync(join(dir, `w${i & 63}`), payload);
		return n;
	});
	const copyRuns = IO_ITERATIONS / 10;
	await pipeline(createReadStream(stored), createWriteStream(join(dir, 'c-warm')));
	const copyStart = process.hrtime.bigint();
	for (let i = 0; i < copyRuns; i++)
		await pipeline(createReadStream(stored), createWriteStream(join(dir, `c${i & 63}`)));
	const crossRowCopy = Number(process.hrtime.bigint() - copyStart) / copyRuns;
	const rows = [
		['empty loop (baseline)', empty],
		['frame: window comparisons', frame - empty],
		['blob: save-tracking guard, clock window open', blob - empty],
		['blob: alias lookup miss (aliases live)', aliasMiss - empty],
		['blob in the window: in-flight save count', trackedSave - empty],
		['aliased record: existsSync on the stored file', aliasHit],
		[`${BLOB_BYTES / 1024} KB blob write (what a same-row borrow skips)`, write],
		[`cross-row alias: ${BLOB_BYTES / 1024} KB streamed from the stored file`, crossRowCopy],
	];
	for (const [name, ns] of rows) console.log(`${name.padEnd(52)} ${ns.toFixed(ns < 10 ? 2 : 0).padStart(10)} ns/op`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
