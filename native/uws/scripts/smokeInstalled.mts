/**
 * Installs the facade and its platform package the way a consumer gets them, outside the checkout,
 * then serves a request through them and checks that the checkout-only `uws-checkout` condition
 * cannot load anything there. `--tarballs` unpacks the archives `pack.mts` wrote; `--registry`
 * installs a published version with npm, which also exercises npm's os/cpu/libc filter.
 *
 * @example node scripts/smokeInstalled.mts --tarballs ../../uws-pack
 * @example node scripts/smokeInstalled.mts --registry 0.1.0
 */
import { spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const [mode, source] = process.argv.slice(2);
if (!['--tarballs', '--registry'].includes(mode) || !source) {
	throw new Error('usage: smokeInstalled.mts --tarballs <directory> | --registry <version>');
}

function run(command: string, args: string[], cwd: string) {
	return spawnSync(command, args, {
		cwd,
		encoding: 'utf8',
		shell: process.platform === 'win32' && command === 'npm',
		timeout: 600_000,
	});
}

function check(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

const app = mkdtempSync(join(tmpdir(), 'uws-smoke-'));
const installedPlatforms = () => {
	const scope = join(app, 'node_modules', '@harperfast');
	return existsSync(scope) ? readdirSync(scope).filter((name) => name.startsWith('uws-')) : [];
};
try {
	writeFileSync(join(app, 'package.json'), '{"private":true}\n');
	if (mode === '--tarballs') {
		for (const archive of readdirSync(source).filter((file) => file.endsWith('.tgz'))) {
			const unpacked = mkdtempSync(join(app, 'unpack-'));
			// From the archive's own directory: GNU tar reads a drive letter in an archive path as a remote host.
			const tar = run('tar', ['-xzf', archive, '-C', unpacked, '--strip-components=1'], resolve(source));
			check(tar.status === 0, `tar -xzf ${archive} failed: ${tar.stderr}`);
			const { name } = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'));
			mkdirSync(dirname(join(app, 'node_modules', name)), { recursive: true });
			renameSync(unpacked, join(app, 'node_modules', name));
		}
	} else {
		// The publish job saw the release served, but this runner may reach a registry edge that has not,
		// which fails the install or, for the optional platform package, silently leaves it out.
		const install = () => {
			rmSync(join(app, 'node_modules'), { recursive: true, force: true });
			rmSync(join(app, 'package-lock.json'), { force: true });
			const npm = run(
				'npm',
				['install', '--prefer-online', '--no-audit', '--no-fund', '--ignore-scripts', `@harperfast/uws@${source}`],
				app
			);
			const stale = npm.status === 0 ? installedPlatforms().length === 0 : /E404|ETARGET/.test(npm.stderr);
			return { npm, stale };
		};
		let { npm, stale } = install();
		for (let attempt = 1; stale && attempt < 10; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 15_000));
			({ npm, stale } = install());
		}
		check(npm.status === 0, `npm install @harperfast/uws@${source} failed: ${npm.stderr}`);
	}

	const { platformPackageName } = createRequire(import.meta.url)(
		join(app, 'node_modules', '@harperfast', 'uws', 'dist', 'loadBinding.js')
	);
	const installed = installedPlatforms();
	check(
		installed.length === 1 && `@harperfast/${installed[0]}` === platformPackageName(),
		`expected only ${platformPackageName()} beside the facade, found ${installed.join(', ') || 'none'}`
	);

	const serve = run(
		process.execPath,
		[
			'-e',
			`const uws = require('@harperfast/uws');
			const app = uws.App().get('/*', (res) => res.end('served'));
			app.listen('127.0.0.1', 0, async (socket) => {
				const body = await (await fetch('http://127.0.0.1:' + uws.us_socket_local_port(socket) + '/')).text();
				console.log(body);
				app.close();
			});`,
		],
		app
	);
	check(
		serve.status === 0 && serve.stdout.trim() === 'served',
		`serving through the installed package failed (${serve.status ?? serve.signal}): ${serve.stdout}${serve.stderr}`
	);

	const checkout = run(process.execPath, ['--conditions=uws-checkout', '-e', "require('@harperfast/uws')"], app);
	check(
		checkout.status !== 0 && /build[\\/]Release[\\/]uws\.node/.test(checkout.stderr),
		`the uws-checkout condition must not load anything in an installed package: ${checkout.stdout}${checkout.stderr}`
	);
	console.log(`${installed[0]} installed alone, served a request, and refused uws-checkout`);
} finally {
	rmSync(app, { recursive: true, force: true });
}
