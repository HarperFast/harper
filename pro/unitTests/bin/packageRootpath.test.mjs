import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assemble } from '../../build-tools/proPackage.mts';

const run = promisify(execFile);

describe('Packaged Pro clone startup root', function () {
	this.timeout(90_000);
	let scratch;
	let packages;
	let leader;

	before(async () => {
		scratch = mkdtempSync(join(tmpdir(), 'harper-rootpath-'));
		packages = [assemble(join(scratch, 'merged'))];
		const reference = process.env.HARPER_ROOTPATH_REFERENCE;
		if (reference) {
			const { name, version } = JSON.parse(readFileSync(join(reference, 'package.json')));
			assert.equal(name, '@harperfast/harper-pro');
			assert.equal(version, '5.4.2');
			packages.unshift(reference);
		}
		// Stop the real clone after its first status request, before it installs or starts a server.
		leader = createServer((_req, res) => {
			res.writeHead(403).end('rootpath fixture complete');
		});
		leader.listen(0, '127.0.0.1');
		await once(leader, 'listening');
	});

	after(async () => {
		if (leader?.listening) await new Promise((resolve) => leader.close(resolve));
		if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
	});

	for (const selector of ['--rootpath', 'ROOTPATH']) {
		it(`uses the selected config and log directory with ${selector}`, async () => {
			for (const pkg of packages) {
				const home = mkdtempSync(join(scratch, 'home-'));
				const selected = join(home, 'selected');
				const fallback = join(home, 'default');
				const config = (root) =>
					JSON.stringify({
						rootPath: root,
						logging: { root: join(root, 'logs'), level: 'trace', console: true, file: true, stdStreams: true },
					});
				for (const root of [selected, fallback]) {
					mkdirSync(join(root, 'logs'), { recursive: true });
					writeFileSync(join(root, 'harper-config.yaml'), config(root));
				}
				mkdirSync(join(home, '.harperdb'));
				writeFileSync(
					join(home, '.harperdb', 'hdb_boot_properties.file'),
					`settings_path=${join(fallback, 'harper-config.yaml')}\nrootpath=${fallback}\n`
				);
				const env = {
					PATH: process.env.PATH,
					SystemRoot: process.env.SystemRoot,
					HOME: home,
					USERPROFILE: home,
					HDB_LEADER_URL: `http://127.0.0.1:${leader.address().port}`,
					HDB_LEADER_TOKEN: 'fixture',
				};
				const args = [join(pkg, 'dist', 'bin', 'harper.js')];
				if (selector === 'ROOTPATH') env.ROOTPATH = selected;
				else args.push(selector, selected);
				await assert.rejects(run(process.execPath, args, { env, cwd: home, timeout: 30_000 }), (error) => {
					assert.equal(error.code, 1, error.stderr);
					assert.match(error.stderr, /403 Forbidden: rootpath fixture complete/);
					return true;
				});
				const output = readFileSync(join(selected, 'logs', 'hdb.log'), 'utf8');
				assert.ok(output.includes(`Existing config file found at ${join(selected, 'harper-config.yaml')}`), output);
				assert.ok(existsSync(join(selected, '.cloneAttempt.json')));
				assert.deepEqual(readdirSync(join(fallback, 'logs')), []);
				assert.ok(!existsSync(join(fallback, '.cloneAttempt.json')));
				for (const root of [selected, fallback])
					assert.equal(readFileSync(join(root, 'harper-config.yaml'), 'utf8'), config(root));
			}
		});
	}
});
