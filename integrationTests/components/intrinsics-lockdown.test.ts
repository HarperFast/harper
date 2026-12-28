/**
 * The first suite leaves `applications.lockdown` unset, so it covers whatever `static/defaultConfig.yaml` ships.
 *
 * Run: npm run test:integration -- "integrationTests/components/intrinsics-lockdown.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { authHeader, operation } from '../deploy/redeploy-restart-flag-helpers.ts';

const PROBE_SOURCE = `import { Resource } from 'harper';
import { threadId } from 'node:worker_threads';
function tryAdd(target, name) {
	try {
		target[name] = true;
		return Object.hasOwn(target, name);
	} catch (error) {
		return error.name;
	}
}
let addedAtLoad;
try {
	// non-enumerable, as a polyfill would define it, so for...in over arrays elsewhere in the worker stays clean
	Object.defineProperty(Array.prototype, 'harperLoadTimeProbe', { value: true });
	addedAtLoad = true;
} catch (error) {
	addedAtLoad = error.name;
}
let requests = 0;
export class LockdownProbe extends Resource {
	static loadAsInstance = false;
	get() {
		const name = 'harperRequestProbe' + ++requests;
		const afterLoad = {
			objectPrototype: tryAdd(Object.prototype, name),
			arrayPrototype: tryAdd(Array.prototype, name),
			functionPrototype: tryAdd(Function.prototype, name),
			reflectSet: Reflect.set(Object.prototype, name + 'Reflect', true),
		};
		const visibleOnPlainObject = {}[name] === true || {}[name + 'Reflect'] === true;
		for (const target of [Object.prototype, Array.prototype, Function.prototype]) {
			delete target[name];
			delete target[name + 'Reflect'];
		}
		const shadowing = {};
		shadowing.toString = () => 'shadowed';
		return {
			threadId,
			addedAtLoad,
			loadTimeVisible: [].harperLoadTimeProbe === true,
			afterLoad,
			visibleOnPlainObject,
			shadowedToString: String(shadowing) === 'shadowed',
			sealed: [Object.prototype, Array.prototype, Function.prototype].map((target) => Object.isSealed(target)),
			frozen: [Object.prototype, Array.prototype, Function.prototype].map((target) => Object.isFrozen(target)),
		};
	}
}
`;

type Probe = {
	threadId: number;
	addedAtLoad: true | string;
	loadTimeVisible: boolean;
	afterLoad: {
		objectPrototype: true | string;
		arrayPrototype: true | string;
		functionPrototype: true | string;
		reflectSet: boolean;
	};
	visibleOnPlainObject: boolean;
	shadowedToString: boolean;
	sealed: boolean[];
	frozen: boolean[];
};

const SEALED_AFTER_LOAD = {
	afterLoad: {
		objectPrototype: 'TypeError',
		arrayPrototype: 'TypeError',
		functionPrototype: 'TypeError',
		reflectSet: false,
	},
	visibleOnPlainObject: false,
	shadowedToString: true,
	sealed: [true, true, true],
	frozen: [false, false, false],
};

async function readProbe(ctx: ContextWithHarper, previousThreadId?: number): Promise<Probe> {
	const deadline = Date.now() + 60_000;
	let last = '';
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`${ctx.harper.httpURL}/LockdownProbe`, {
				headers: { Authorization: authHeader(ctx) },
				signal: AbortSignal.timeout(5_000),
			});
			if (response.status === 200) {
				const probe = (await response.json()) as Probe;
				if (probe.threadId !== previousThreadId) return probe;
			} else {
				last = `${response.status}: ${await response.text()}`;
			}
		} catch (error) {
			last = String(error);
		}
		await sleep(250);
	}
	throw new Error(`LockdownProbe never answered from a fresh worker; last answer ${last}`);
}

function lockdownSuite(lockdown: string | undefined, expect: (probe: Probe) => void, afterRestart?: boolean) {
	suite(`intrinsics lockdown: ${lockdown ?? 'default config'}`, (ctx: ContextWithHarper) => {
		let fixtureParent: string;

		before(async () => {
			fixtureParent = await mkdtemp(join(tmpdir(), 'intrinsics-lockdown-'));
			const appDirectory = join(fixtureParent, 'intrinsics-lockdown-app');
			await mkdir(appDirectory);
			await writeFile(join(appDirectory, 'config.yaml'), 'jsResource:\n  files: resources.js\nrest: true\n');
			await writeFile(
				join(appDirectory, 'package.json'),
				JSON.stringify({ name: 'intrinsics-lockdown-app', type: 'module' })
			);
			await writeFile(join(appDirectory, 'resources.js'), PROBE_SOURCE);
			await setupHarperWithFixture(ctx, appDirectory, {
				config: { threads: { count: 1 }, ...(lockdown && { applications: { lockdown } }) },
			});
		});

		after(async () => {
			try {
				await teardownHarper(ctx);
			} finally {
				if (fixtureParent) await rm(fixtureParent, { recursive: true, force: true });
			}
		});

		test('reports what the component could change at load and after it', async () => {
			expect(await readProbe(ctx));
		});

		if (afterRestart) {
			test('a restarted worker locks its own intrinsics the same way', async () => {
				const before = await readProbe(ctx);
				await operation(ctx, { operation: 'restart_service', service: 'http_workers' });
				expect(await readProbe(ctx, before.threadId));
			});
		}
	});
}

lockdownSuite(
	undefined,
	(probe) => {
		strictEqual(probe.addedAtLoad, true, 'a component may extend an intrinsic while it loads');
		strictEqual(probe.loadTimeVisible, true);
		deepStrictEqual(
			{
				afterLoad: probe.afterLoad,
				visibleOnPlainObject: probe.visibleOnPlainObject,
				shadowedToString: probe.shadowedToString,
				sealed: probe.sealed,
				frozen: probe.frozen,
			},
			SEALED_AFTER_LOAD
		);
	},
	true
);

lockdownSuite('seal', (probe) => {
	strictEqual(probe.addedAtLoad, 'TypeError', 'eager seal applies before the first component evaluates');
	strictEqual(probe.loadTimeVisible, false);
	deepStrictEqual(
		{
			afterLoad: probe.afterLoad,
			visibleOnPlainObject: probe.visibleOnPlainObject,
			shadowedToString: probe.shadowedToString,
			sealed: probe.sealed,
			frozen: probe.frozen,
		},
		SEALED_AFTER_LOAD
	);
});

lockdownSuite('freeze-after-load', (probe) => {
	strictEqual(probe.addedAtLoad, true);
	deepStrictEqual(probe.afterLoad, {
		objectPrototype: 'TypeError',
		arrayPrototype: 'TypeError',
		functionPrototype: true,
		reflectSet: false,
	});
	strictEqual(probe.visibleOnPlainObject, false);
	strictEqual(probe.shadowedToString, true);
	deepStrictEqual(probe.frozen, [true, true, false]);
});

lockdownSuite('none', (probe) => {
	strictEqual(probe.addedAtLoad, true);
	deepStrictEqual(probe.afterLoad, {
		objectPrototype: true,
		arrayPrototype: true,
		functionPrototype: true,
		reflectSet: true,
	});
	strictEqual(probe.visibleOnPlainObject, true);
	strictEqual(probe.shadowedToString, true);
	deepStrictEqual(probe.sealed, [false, false, false]);
	deepStrictEqual(probe.frozen, [false, false, false]);
});

const registerSource = (directory: string) => `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
const directory = ${JSON.stringify(directory)};
server.registerOperation({
	name: 'lockdown_forwarded_probe',
	execute: async () => ({ threadId, extensible: Object.isExtensible(Object.prototype) }),
});
writeFileSync(join(directory, 'registered-' + threadId), '');
while (!existsSync(join(directory, 'gate'))) await new Promise((resolve) => setTimeout(resolve, 50));
`;

suite('intrinsics lockdown: an operation registered by a worker that is still loading', (ctx: ContextWithHarper) => {
	let fixtureParent: string;

	before(async () => {
		fixtureParent = await mkdtemp(join(tmpdir(), 'intrinsics-lockdown-'));
		await writeFile(join(fixtureParent, 'gate'), '');
		const appDirectory = join(fixtureParent, 'intrinsics-forwarded-app');
		await mkdir(appDirectory);
		await writeFile(join(appDirectory, 'config.yaml'), 'jsResource:\n  files: resources.js\nrest: true\n');
		await writeFile(
			join(appDirectory, 'package.json'),
			JSON.stringify({ name: 'intrinsics-forwarded-app', type: 'module' })
		);
		await writeFile(join(appDirectory, 'resources.js'), registerSource(fixtureParent));
		await setupHarperWithFixture(ctx, appDirectory, { config: { threads: { count: 1 } } });
	});

	after(async () => {
		try {
			await teardownHarper(ctx);
		} finally {
			if (fixtureParent) await rm(fixtureParent, { recursive: true, force: true });
		}
	});

	async function callProbe(deadline: number): Promise<{ threadId: number; extensible: boolean } | undefined> {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: { 'Authorization': authHeader(ctx), 'Content-Type': 'application/json' },
			body: JSON.stringify({ operation: 'lockdown_forwarded_probe' }),
			signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now()))),
		});
		const body = await response.json();
		return response.ok ? (body as { threadId: number; extensible: boolean }) : undefined;
	}

	test('is not forwarded to that worker until it is locked', async () => {
		const deadline = Date.now() + 90_000;
		const first = await callProbe(deadline);
		ok(first);
		strictEqual(first.extensible, false);
		await rm(join(fixtureParent, 'gate'));
		const registered = async () =>
			(await readdir(fixtureParent)).filter(
				(name) => name.startsWith('registered-') && name !== `registered-${first.threadId}`
			);
		try {
			await operation(ctx, { operation: 'restart_service', service: 'http_workers' });
			while ((await registered()).length === 0) {
				ok(Date.now() < deadline, 'the restarted worker never registered its operation');
				await sleep(50);
			}
			// main rotates between the workers it knows, so a few calls would reach the loading one
			for (let i = 0; i < 20; i++) {
				const answer = await callProbe(deadline);
				ok(!answer || answer.threadId === first.threadId, `worker ${answer?.threadId} answered while still loading`);
				await sleep(25);
			}
		} finally {
			await writeFile(join(fixtureParent, 'gate'), '');
		}
		let answer = await callProbe(deadline);
		while (!answer || answer.threadId === first.threadId) {
			ok(Date.now() < deadline, 'the restarted worker never answered');
			await sleep(50);
			answer = await callProbe(deadline);
		}
		strictEqual(answer.extensible, false);
	});
});
