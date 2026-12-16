/**
 * Starts an installed Harper with HARPER_UWS_HTTP set and checks which server answers its HTTP port: `uws`
 * expects uWS, served through the addon in the installed platform package; `node` expects Node's server
 * and one warning naming why the addon did not load (no platform package installed).
 *
 * @example node native/scripts/smokeHarper.mts consumer/node_modules/harper uws
 */
import { currentTarget, platformPackageName } from '../lib/addon.ts';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [installed, expected] = process.argv.slice(2);
if (!installed || !['uws', 'node'].includes(expected)) {
	throw new Error('usage: smokeHarper.mts <installed harper> <uws|node>');
}
const harper = resolve(installed);
const WARNING = "Harper's native addon did not load, so Node's HTTP server serves instead";

function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = createServer();
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolvePort(port));
		});
		server.on('error', reject);
	});
}

function check(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

const platformPackage = platformPackageName(currentTarget());
let platformManifest: string | undefined;
try {
	platformManifest = createRequire(join(harper, 'package.json')).resolve(`${platformPackage}/package.json`);
} catch {}
check(
	(expected === 'uws') === (platformManifest !== undefined),
	`${platformPackage} ${platformManifest ? `is installed at ${platformManifest}` : 'is not installed'}`
);

const root = mkdtempSync(join(tmpdir(), 'harper-native-smoke-'));
const [httpPort, operationsPort] = [await freePort(), await freePort()];
let child: ChildProcess | undefined;
let output = '';
try {
	child = spawn(
		process.execPath,
		[
			join(harper, 'dist', 'bin', 'harper.js'),
			`--ROOTPATH=${join(root, 'hdb')}`,
			'--HDB_ADMIN_USERNAME=admin',
			'--HDB_ADMIN_PASSWORD=smoke-password',
			'--THREADS_COUNT=1',
			`--HTTP_PORT=127.0.0.1:${httpPort}`,
			`--OPERATIONSAPI_NETWORK_PORT=127.0.0.1:${operationsPort}`,
			'--LOGGING_STDSTREAMS=true',
			'--LOGGING_LEVEL=info',
		],
		{ env: { ...process.env, HOME: root, USERPROFILE: root, HARPER_UWS_HTTP: '1' } }
	);
	child.stdout!.on('data', (chunk) => (output += chunk));
	child.stderr!.on('data', (chunk) => (output += chunk));

	let response: Response | undefined;
	const deadline = Date.now() + 120_000;
	while (!response) {
		check(child.exitCode === null, `Harper exited (${child.exitCode}): ${output}`);
		check(Date.now() < deadline, `Harper did not serve HTTP on ${httpPort} within 120 s: ${output}`);
		response = await fetch(`http://127.0.0.1:${httpPort}/`).catch(() => undefined);
		if (!response) await new Promise((wait) => setTimeout(wait, 500));
	}
	const warnings = output.split(WARNING).length - 1;
	const servedByUws = response.headers.get('uwebsockets') !== null;
	if (expected === 'uws') {
		check(servedByUws && warnings === 0, `uWS did not serve HTTP (${warnings} warnings): ${output}`);
	} else {
		check(!servedByUws && warnings === 1, `expected Node's server and one warning, found ${warnings}: ${output}`);
	}
	console.log(
		`Harper ${JSON.parse(readFileSync(join(harper, 'package.json'), 'utf8')).version} served HTTP through ` +
			(expected === 'uws' ? `uWS from ${platformManifest}` : "Node's server, with one warning")
	);
} finally {
	child?.kill('SIGTERM');
	await new Promise((wait) => setTimeout(wait, 2000));
	child?.kill('SIGKILL');
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
