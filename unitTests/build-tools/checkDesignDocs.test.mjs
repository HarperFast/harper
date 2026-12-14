import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
	CEILING_HEADROOM,
	CEILINGS_FILE,
	DESIGN_BUDGET,
	MAP_BUDGET,
	MAP_LINES,
	checkDesignDocs,
	checkDesignDocsOnto,
	isolatedEnv,
	classifySpan,
	codeSpans,
	staleReport,
	updateCeilings,
} from '../../build-tools/check-design-docs.mjs';

const CLI = resolve(import.meta.dirname, '../../build-tools/check-design-docs.mjs');
const DEADLINE = 60_000;

const INDEX = '- [Note](lib/DESIGN.md#note) — one line.\n';
const NOTE = '## Note\n\nThe invariant.\n';
const SOURCE = `export function makeStore(options) {
	const cache = new Map();
	// #section: reads
	class Store {
		get(id) {
			return cache.get(id);
		}
		// #section: writes
		put(id, value) {
			cache.set(id, value);
		}
	}
	return Store;
}
`;
const MAP = [
	'# lib/ map',
	'',
	'- `store.ts` — the store factory, `makeStore()`.',
	'- reading a record → `Store.get`; the write path → `#section: writes`; the cache → `cache`.',
	'- symbol inventory: `npm run outline -- lib/store.ts`; `true`, `null` and `await` are not symbols; `schema.graphql` is a file; `makeStore.Store.get` is nested.',
	'',
	'```',
	'`notAName` inside a fence is ignored',
	'```',
	'',
].join('\n');
const AGENTS = '- [lib/ map](lib/MAP.md)\n';

// Many one-letter words, so a smaller or larger version of the file reads as a cut or an addition, not a rewrite.
const sized = (bytes) => `## Note\n${'x '.repeat(bytes).slice(0, bytes - 9)}\n`;
// About `bytes` of prose whose words no other `seed` uses.
const prose = (seed, bytes) => {
	let text = '';
	for (let i = 0; text.length < bytes; i++) text += ` ${seed}${i}`;
	return `${text.slice(1, bytes)}\n`;
};
const bytesOf = (text) => Buffer.byteLength(text);
const formatted = (n) => n.toLocaleString('en-US');

function createTree(files = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'design-docs-'));
	write(dir, { 'DESIGN.md': INDEX, 'lib/DESIGN.md': NOTE, ...files });
	return dir;
}
function write(dir, files) {
	for (const [file, content] of Object.entries(files)) {
		const full = join(dir, file);
		if (content === null) rmSync(full);
		else {
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
	}
}
const ceilings = (entries) => `${JSON.stringify(entries, null, '\t')}\n`;
const mapTree = (files = {}) =>
	createTree({
		'lib/store.ts': SOURCE,
		'lib/schema.graphql': 'type Store {}\n',
		'lib/MAP.md': MAP,
		'lib/CLAUDE.md': '@MAP.md\n',
		'AGENTS.md': AGENTS,
		...files,
	});

function isolatedGit(dir) {
	const config = join(dir, '.git-test-config');
	writeFileSync(
		config,
		'[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[user]\n\tname = Test\n\temail = test@example.com\n'
	);
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
		GIT_CONFIG_GLOBAL: config,
		GIT_CONFIG_NOSYSTEM: '1',
	};
	const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: DEADLINE }).trim();
	writeFileSync(join(dir, '.gitignore'), '.git-test-config\n');
	git('init', '-q');
	const commit = (message) => {
		git('add', '-A');
		git('commit', '-q', '-m', message);
		return git('rev-parse', 'HEAD');
	};
	return { git, commit };
}

describe('build-tools/check-design-docs.mjs', function () {
	let dir;
	afterEach(function () {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});
	const errorsOf = async (options = {}) => (await checkDesignDocs({ root: dir, ...options })).errors;

	it('passes a tree within its budgets', async function () {
		dir = createTree();
		assert.deepStrictEqual(await errorsOf(), []);
	});

	describe('links and anchors', function () {
		const note = (extra) => `${NOTE}\n${extra}\n`;
		const TOPIC = '# Topic\n\n## Part\n\nBody.\n';
		const withTopic = { 'DESIGN.md': `${INDEX}- [Part](lib/topic.md#part) — x\n`, 'lib/topic.md': TOPIC };
		const errorsFor = async (files) => {
			if (dir) rmSync(dir, { recursive: true, force: true });
			dir = createTree(files);
			return (await errorsOf()).join('\n');
		};
		const passes = async (files) => assert.strictEqual(await errorsFor(files), '');
		const fails = async (files, message) => assert.match(await errorsFor(files), message);

		describe('the index', function () {
			it('rejects a section of a note that the index does not link', async function () {
				await fails(
					{ 'lib/DESIGN.md': note('## Other') },
					/lib\/DESIGN\.md section "Other" is not indexed in DESIGN\.md/
				);
			});

			it('rejects an index link to a missing file, and to a heading that is not ##', async function () {
				await fails(
					{ 'DESIGN.md': `${INDEX}- [Gone](lib/gone.md#x) — x\n` },
					/^DESIGN\.md:2 links to missing file lib\/gone\.md/
				);
				await fails(
					{ 'DESIGN.md': `${INDEX}- [Sub](lib/DESIGN.md#sub) — x\n`, 'lib/DESIGN.md': note('### Sub') },
					/^DESIGN\.md:2 links to lib\/DESIGN\.md#sub, which no ## heading there produces/
				);
			});

			it('requires every ## section of a markdown file that an index entry links to', async function () {
				await passes(withTopic);
				await fails(
					{ ...withTopic, 'lib/topic.md': `${TOPIC}\n## Other\n` },
					/lib\/topic\.md section "Other" is not indexed in DESIGN\.md/
				);
			});

			it('checks a link in the index prose without registering its target, but registers the target of an entry', async function () {
				await passes({
					'DESIGN.md': `See [the guide](GUIDE.md#guide).\n${INDEX}`,
					'GUIDE.md': '# Guide\n\n## Unindexed section\n',
				});
				await fails(
					{ 'DESIGN.md': `See [the guide](GONE.md).\n${INDEX}` },
					/^DESIGN\.md:1 links to missing file GONE\.md/
				);
				await fails(
					{ 'DESIGN.md': `${INDEX.trimEnd()} See [the guide](GUIDE.md).\n`, 'GUIDE.md': '# Guide\n\n## Part\n' },
					/GUIDE\.md section "Part" is not indexed/
				);
			});

			it('registers the target of an entry written with any list marker', async function () {
				for (const marker of ['- ', '* ', '+ ', '1. ', '2) ', '-\t'])
					await fails(
						{
							'DESIGN.md': `${INDEX}${marker}[Part](lib/topic.md#part) — x\n`,
							'lib/topic.md': `${TOPIC}\n## Other\n`,
						},
						/lib\/topic\.md section "Other" is not indexed/
					);
			});

			it('indexes a repeated ## heading by its de-duplicated anchor', async function () {
				const repeated = note('## Note');
				await fails({ 'lib/DESIGN.md': repeated }, /section "Note" is not indexed/);
				await passes({ 'DESIGN.md': `${INDEX}- [Note again](lib/DESIGN.md#note-1) — x\n`, 'lib/DESIGN.md': repeated });
			});
		});

		describe('inside the notes', function () {
			it('accepts links to files, anchors at any heading level, the same file, and the web', async function () {
				await passes({
					'DESIGN.md': `## lib/\n\n${INDEX}`,
					'lib/DESIGN.md': note(
						'### Sub heading\n[root](../DESIGN.md#lib) [self](#sub-heading) [sibling](./other.ts) [line](other.ts#L10) [web](https://example.com/x#y) [cdn](//example.com/x#y)'
					),
					'lib/other.ts': 'export {};\n',
				});
			});

			it('rejects a stale anchor, naming the file and line', async function () {
				await fails(
					{ 'lib/DESIGN.md': note('[root](../DESIGN.md#renamed-away)') },
					/lib\/DESIGN\.md:5 links to \.\.\/DESIGN\.md#renamed-away, which no heading there produces/
				);
				await fails(
					{ 'lib/DESIGN.md': note('[self](#nope)') },
					/lib\/DESIGN\.md:5 links to #nope, which no heading there produces/
				);
			});

			it('rejects a link to a missing file, resolved against the directory of the note that carries it', async function () {
				await fails(
					{ 'lib/DESIGN.md': note('[gone](./gone.ts)') },
					/lib\/DESIGN\.md:5 links to missing file \.\/gone\.ts/
				);
				await fails(
					{ 'lib/DESIGN.md': note('[wrong](lib/other.ts)'), 'lib/other.ts': 'export {};\n' },
					/links to missing file lib\/other\.ts/
				);
			});

			it('rejects a link that leaves the repository, and reads a leading slash from the repository root', async function () {
				await fails(
					{ 'lib/DESIGN.md': note('[out](../../outside.md)') },
					/lib\/DESIGN\.md:5 links outside the repository: \.\.\/\.\.\/outside\.md/
				);
				await passes({ 'lib/DESIGN.md': note('[root](/lib/other.ts)'), 'lib/other.ts': 'export {};\n' });
			});

			it('checks a titled link in each of its three forms, and a heading indented up to three spaces', async function () {
				for (const title of ['"the title"', "'t'", '(t)'])
					await fails({ 'lib/DESIGN.md': note(`[gone](./gone.ts ${title})`) }, /links to missing file \.\/gone\.ts/);
				await passes({ 'lib/DESIGN.md': `${NOTE}\n   ### Indented\n\n[ok](#indented "title")\n` });
			});

			it('reads headings and fences in a file with CRLF line endings', async function () {
				const crlf = (text) => text.replaceAll('\n', '\r\n');
				await passes({
					'DESIGN.md': crlf(INDEX),
					'lib/DESIGN.md': crlf(note('```md\n[x](./gone.ts)\n```\n\n[self](#note)')),
				});
			});

			it('checks the notes under test directories and the files an index entry registers', async function () {
				await fails(
					{
						'DESIGN.md': `${INDEX}- [Lanes](unitTests/DESIGN.md#lanes) — x\n`,
						'unitTests/DESIGN.md': '# Unit tests\n\n## Lanes\n\n[gone](./gone.js)\n',
					},
					/unitTests\/DESIGN\.md:5 links to missing file \.\/gone\.js/
				);
				await fails(
					{ ...withTopic, 'lib/topic.md': `${TOPIC}\n[stale](DESIGN.md#nope)\n` },
					/lib\/topic\.md:\d+ links to DESIGN\.md#nope/
				);
			});

			it('ignores links in code spans and fenced blocks, and headings in fenced blocks', async function () {
				await passes({
					'lib/DESIGN.md': note('`[x](./gone.ts)`\n\n```md\n[y](./gone.ts)\n## Fake\n```\n\n~~~\n[z](./gone.ts)\n~~~'),
				});
				await fails(
					{ 'lib/DESIGN.md': note('```md\n### Fake\n```\n\n[into the fence](#fake)') },
					/links to #fake, which no heading there produces/
				);
			});

			it('ignores a link in a nested code span, and a code span that opens a line is not a fence', async function () {
				await passes({ 'lib/DESIGN.md': note('`` `[x](./gone.ts)` ``') });
				await fails(
					{ 'lib/DESIGN.md': note('```inline``` text\n\n## Unindexed') },
					/section "Unindexed" is not indexed/
				);
			});

			it('reports a code fence that is never closed', async function () {
				await fails(
					{ 'lib/DESIGN.md': note('```md\n[x](./gone.ts)') },
					/lib\/DESIGN\.md:5 opens a code fence that is never closed/
				);
			});

			it('de-duplicates heading anchors across levels as GitHub does', async function () {
				const headings = '# a\n\n## Note\n\n### Note\n\n### Note 1\n\n### Note\n';
				await passes({ 'lib/DESIGN.md': `${headings}\n[a](#note-1) [b](#note-1-1) [c](#note-2)\n` });
				await fails({ 'lib/DESIGN.md': `${headings}\n[d](#note-3)\n` }, /links to #note-3/);
			});
		});
	});

	describe('byte budgets', function () {
		it('fails a two-line DESIGN.md over 40 KiB that the old 1000-line budget let through', async function () {
			dir = createTree({ 'lib/DESIGN.md': sized(DESIGN_BUDGET + 1) });
			const errors = await errorsOf();
			assert.strictEqual(errors.length, 1, errors.join('\n'));
			assert.match(errors[0], /lib\/DESIGN\.md is 40,961 bytes, over its budget of 40,960/);
		});

		it('allows exactly the budget, counting UTF-8 bytes and ignoring CRLF', async function () {
			dir = createTree({ 'lib/DESIGN.md': sized(DESIGN_BUDGET) });
			assert.deepStrictEqual(await errorsOf(), []);
			write(dir, { 'lib/DESIGN.md': sized(DESIGN_BUDGET).replace(/\n/g, '\r\n') });
			assert.deepStrictEqual(await errorsOf(), []);
			write(dir, { 'lib/DESIGN.md': `## Note\n${'é'.repeat(DESIGN_BUDGET / 2)}\n` });
			assert.match((await errorsOf()).join('\n'), /over its budget/);
		});

		it('holds DESIGN.md files under test directories, but not under fixtures', async function () {
			dir = createTree({
				'unitTests/DESIGN.md': sized(DESIGN_BUDGET + 1),
				'unitTests/fixtures/app/DESIGN.md': sized(DESIGN_BUDGET + 1),
				'DESIGN.md': `${INDEX}- [Tests](unitTests/DESIGN.md#note) — tests.\n`,
			});
			const errors = await errorsOf();
			assert.strictEqual(errors.length, 1, errors.join('\n'));
			assert.match(errors[0], /^unitTests\/DESIGN\.md is 40,961 bytes/);
		});

		it('holds the root index to the same budget', async function () {
			dir = createTree({ 'DESIGN.md': `${INDEX}${'x'.repeat(DESIGN_BUDGET)}\n` });
			assert.match((await errorsOf()).join('\n'), /^DESIGN\.md is [\d,]+ bytes, over its budget/);
		});
	});

	describe('ceilings', function () {
		const over = DESIGN_BUDGET + 10 * 1024;
		const ceiling = 100_000;
		const floor = 60_000;
		const withCeiling = (size, limit, extra = {}) =>
			createTree({ 'lib/DESIGN.md': sized(size), [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': limit }), ...extra });

		it(`lets a file over budget sit anywhere from its ceiling down to ${100 - CEILING_HEADROOM}% of it`, async function () {
			dir = withCeiling(ceiling, ceiling);
			for (const size of [ceiling, ceiling - 1, 70_000, floor]) {
				write(dir, { 'lib/DESIGN.md': sized(size) });
				assert.deepStrictEqual(await errorsOf(), [], `${size} bytes needs no ceiling change`);
			}
		});

		it('fails a file that grows past its ceiling, naming the size a cut must reach', async function () {
			dir = withCeiling(ceiling + 1, ceiling);
			assert.match(
				(await errorsOf()).join('\n'),
				/^lib\/DESIGN\.md is 100,001 bytes, over its ceiling of 100,000 — prune it to at most 60,000 bytes \(60% of the ceiling\), then run `npm run check:design-docs -- --update-ceilings`$/
			);
			write(dir, { 'lib/DESIGN.md': sized(over + 1), [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over }) });
			assert.match(
				(await errorsOf()).join('\n'),
				/prune it to at most 30,720 bytes \(60% of the ceiling, and within the budget, so the ceiling goes\)/
			);
		});

		it('fails a trim more than 40% under the ceiling until --update-ceilings lowers it, keeping 40% of room', async function () {
			dir = withCeiling(floor - 1, ceiling);
			assert.match(
				(await errorsOf()).join('\n'),
				/^lib\/DESIGN\.md is 59,999 bytes, more than 40% under its ceiling of 100,000; a trim that deep lowers the ceiling — run `npm run check:design-docs -- --update-ceilings`$/
			);
			write(dir, { 'lib/DESIGN.md': sized(50_000) });
			assert.deepStrictEqual(updateCeilings({ root: dir }), { 'lib/DESIGN.md': 83_334 });
			assert.deepStrictEqual(await errorsOf(), []);
		});

		it('--update-ceilings writes the highest ceiling a size fits, never above the old one', function () {
			dir = withCeiling(ceiling + 500, ceiling);
			assert.deepStrictEqual(updateCeilings({ root: dir }), { 'lib/DESIGN.md': ceiling }, 'over its ceiling');
			for (const size of [floor, 70_000, ceiling - 1]) {
				write(dir, { 'lib/DESIGN.md': sized(size), [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': ceiling }) });
				assert.deepStrictEqual(updateCeilings({ root: dir }), { 'lib/DESIGN.md': ceiling }, `${size} is in the band`);
			}
			for (const size of [41_000, 50_001, 50_002, 59_999]) {
				write(dir, { 'lib/DESIGN.md': sized(size), [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': ceiling }) });
				const lowered = updateCeilings({ root: dir })['lib/DESIGN.md'];
				assert.ok(lowered < ceiling, `${size}`);
				assert.ok(Math.floor((lowered * 3) / 5) <= size && Math.floor(((lowered + 1) * 3) / 5) > size, `${size}`);
			}
		});

		it('fails a spent ceiling, a ceiling for a missing file, and one for a non-DESIGN.md file', async function () {
			dir = withCeiling(100, over);
			assert.match((await errorsOf()).join('\n'), /within the [\d,]+-byte budget, so its ceiling is spent/);
			write(dir, { [CEILINGS_FILE]: ceilings({ 'gone/DESIGN.md': over, 'lib/NOTES.md': over }) });
			const errors = (await errorsOf()).join('\n');
			assert.match(errors, /lists gone\/DESIGN\.md, which does not exist/);
			assert.match(errors, /lists lib\/NOTES\.md; only DESIGN\.md files get ceilings/);
		});

		it('rejects a ceilings file that is not path → positive integer', async function () {
			for (const bad of [
				'[]',
				ceilings({ 'lib/DESIGN.md': 0 }),
				ceilings({ 'lib/DESIGN.md': 1.5 }),
				ceilings({ 'lib/DESIGN.md': '1' }),
			]) {
				dir = createTree({ [CEILINGS_FILE]: bad });
				await assert.rejects(errorsOf(), /must be/);
				rmSync(dir, { recursive: true, force: true });
			}
			dir = undefined;
		});

		it('--update-ceilings records a DESIGN.md new to the list at its size and drops the ones within budget', async function () {
			dir = createTree({
				'lib/DESIGN.md': sized(over),
				'other/DESIGN.md': sized(DESIGN_BUDGET),
				'DESIGN.md': `${INDEX}- [Other](other/DESIGN.md#note) — another.\n`,
				[CEILINGS_FILE]: ceilings({ 'other/DESIGN.md': over }),
			});
			assert.deepStrictEqual(updateCeilings({ root: dir }), { 'lib/DESIGN.md': over });
			assert.strictEqual(readFileSync(join(dir, CEILINGS_FILE), 'utf8'), ceilings({ 'lib/DESIGN.md': over }));
			assert.deepStrictEqual(await errorsOf(), []);
		});
	});

	describe('--base', function () {
		const over = DESIGN_BUDGET + 4096;
		let git;
		let commit;
		let base;
		beforeEach(function () {
			dir = createTree({
				'lib/DESIGN.md': sized(over),
				'big/DESIGN.md': '## Big\n',
				'DESIGN.md': `${INDEX}- [Big](big/DESIGN.md#big) — another.\n`,
				'lib/code.ts': 'export const a = 1;\n',
				[CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over }),
			});
			({ git, commit } = isolatedGit(dir));
			base = commit('base');
		});

		it('rejects a raised or new ceiling that the tree alone would accept', async function () {
			write(dir, { [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over + 100 }) });
			assert.deepStrictEqual(await errorsOf(), []);
			assert.match(
				(await errorsOf({ base })).join('\n'),
				/raises lib\/DESIGN\.md from [\d,]+ to [\d,]+; a ceiling only ever falls/
			);
			write(dir, {
				'big/DESIGN.md': sized(over),
				[CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over, 'big/DESIGN.md': over }),
			});
			assert.match((await errorsOf({ base })).join('\n'), /adds a ceiling for big\/DESIGN\.md/);
		});

		it('accepts a lowered ceiling and skips the ratchet when the base has no ceilings file', async function () {
			write(dir, { 'lib/DESIGN.md': sized(over - 2048), [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over - 2048 }) });
			assert.deepStrictEqual(await errorsOf({ base }), []);
			write(dir, { [CEILINGS_FILE]: null, 'lib/DESIGN.md': sized(over) });
			const bootstrap = commit('no ceilings');
			write(dir, { [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over }) });
			assert.deepStrictEqual(await errorsOf({ base: bootstrap }), []);
		});

		it('holds only the files a change touches to their ceilings, warning about the rest', async function () {
			write(dir, { 'lib/DESIGN.md': sized(over + 100) });
			commit('a stale-CI merge left lib/DESIGN.md over its ceiling');
			const head = git('rev-parse', 'HEAD');
			write(dir, { 'lib/code.ts': 'export const a = 2;\n' });
			const unrelated = await checkDesignDocs({ root: dir, base: head });
			assert.deepStrictEqual(unrelated.errors, []);
			assert.match(
				unrelated.warnings.join('\n'),
				/lib\/DESIGN\.md is [\d,]+ bytes, over its ceiling .*not failing this change/
			);
			assert.match((await errorsOf()).join('\n'), /over its ceiling/, 'without --base every file is held');
			write(dir, { 'lib/DESIGN.md': `${sized(over + 100)}more\n` });
			assert.match((await errorsOf({ base: head })).join('\n'), /over its ceiling/);
		});

		it('holds an unchanged file whose ceiling the change lowers', async function () {
			write(dir, {
				'big/DESIGN.md': sized(over),
				[CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over, 'big/DESIGN.md': over }),
			});
			const head = commit('big grows with a ceiling');
			write(dir, { [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over - 10, 'big/DESIGN.md': over }) });
			assert.match((await errorsOf({ base: head })).join('\n'), /lib\/DESIGN\.md is [\d,]+ bytes, over its ceiling/);
		});

		it('retires the ceiling of a pruned file without holding another file left over its unchanged one', async function () {
			const bigOver = sized(over + 100).replace('## Note', '## Big');
			write(dir, {
				'big/DESIGN.md': bigOver,
				[CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over, 'big/DESIGN.md': over }),
			});
			const raced = commit('a race left big/DESIGN.md over its ceiling');
			const bigOverCeiling = /big\/DESIGN\.md is [\d,]+ bytes, over its ceiling/;

			write(dir, { 'lib/DESIGN.md': sized(20_000) });
			assert.deepStrictEqual(updateCeilings({ root: dir }), { 'big/DESIGN.md': over });
			const { errors, warnings } = await checkDesignDocs({ root: dir, base: raced });
			assert.deepStrictEqual(errors, []);
			assert.match(warnings.join('\n'), bigOverCeiling);
			for (const args of [[], ['--push']]) {
				const run = spawnSync(process.execPath, [CLI, '--root', dir, '--base', raced, ...args], {
					encoding: 'utf8',
					timeout: DEADLINE,
				});
				assert.strictEqual(run.status, 0, run.stderr);
				assert.match(run.stderr, bigOverCeiling);
			}
			assert.match((await errorsOf()).join('\n'), bigOverCeiling, 'without --base every file is held');

			write(dir, { [CEILINGS_FILE]: JSON.stringify({ 'big/DESIGN.md': over }, null, 2) });
			assert.deepStrictEqual(await errorsOf({ base: raced }), [], 'reformatting leaves an entry unchanged');
			write(dir, { [CEILINGS_FILE]: ceilings({ 'big/DESIGN.md': over - 1 }) });
			assert.match((await errorsOf({ base: raced })).join('\n'), bigOverCeiling, 'a lowered entry holds its file');
			write(dir, { [CEILINGS_FILE]: ceilings({ 'big/DESIGN.md': over }), 'big/DESIGN.md': `${bigOver}more\n` });
			assert.match((await errorsOf({ base: raced })).join('\n'), bigOverCeiling, 'an edited file is held');
		});

		it('rejects dropping the ceiling of a file still over budget, or deleting the ceilings file', async function () {
			write(dir, { [CEILINGS_FILE]: '{}\n' });
			assert.match(
				(await errorsOf({ base })).join('\n'),
				/drops the ceiling for lib\/DESIGN\.md, which is still over the [\d,]+-byte budget/
			);
			write(dir, { [CEILINGS_FILE]: null });
			const errors = (await errorsOf({ base })).join('\n');
			assert.match(errors, /design-docs-ceilings\.json was deleted/);
			assert.match(errors, /lib\/DESIGN\.md is [\d,]+ bytes, over its budget/);
		});

		it('counts a deleted ceilinged file as changed', async function () {
			write(dir, { 'lib/DESIGN.md': null, 'DESIGN.md': '- [Big](big/DESIGN.md#big) — another.\n' });
			assert.match((await errorsOf({ base })).join('\n'), /lists lib\/DESIGN\.md, which does not exist/);
		});

		it('fails on a base that does not resolve rather than skipping the ratchet', async function () {
			await assert.rejects(errorsOf({ base: 'no-such-ref' }), /--base no-such-ref does not resolve to a commit/);
			await assert.rejects(errorsOf({ base: '--output=x' }), /--base --output=x does not resolve to a commit/);
		});
	});

	describe('--onto', function () {
		const over = DESIGN_BUDGET + 4096;
		const KEY = /lib\/DESIGN\.md is [\d,]+ bytes, over its budget/;
		const filler = Array.from({ length: 30 }, (_, i) => `Filler line ${i}.`).join('\n');
		// Head and tail sit far enough apart for two changes, one in each, to merge cleanly.
		const noteOf = (size, { head = '', tail = '' } = {}) => {
			const build = (pad) => `## Note\n\n${head}\n\n${prose('pad', pad)}\n${filler}\n\n${tail}\n`;
			let pad = size - bytesOf(build(2));
			pad += size - bytesOf(build(pad));
			const doc = build(pad);
			assert.strictEqual(bytesOf(doc), size);
			return doc;
		};
		const base = DESIGN_BUDGET - 400;
		let git;
		let commit;
		let fork;
		const branch = (name, files, from = 'main') => {
			git('checkout', '-q', '-B', name, from);
			write(dir, files);
			return commit(name);
		};
		const unrelated = () => {
			git('checkout', '-q', '--orphan', 'unrelated');
			git('rm', '-rfq', '.');
			write(dir, { '.gitignore': '.git-test-config\n', 'DESIGN.md': INDEX, 'lib/DESIGN.md': NOTE });
			return commit('unrelated');
		};
		const worktrees = () => git('worktree', 'list').split('\n').length;
		const TMP_VARS = ['TMPDIR', 'TEMP', 'TMP'];
		const withEnv = async (vars, fn) => {
			const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
			Object.assign(process.env, vars);
			try {
				return await fn();
			} finally {
				for (const [key, value] of Object.entries(saved)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}
		};
		beforeEach(function () {
			dir = createTree({ 'lib/DESIGN.md': noteOf(base) });
			({ git, commit } = isolatedGit(dir));
			fork = commit('base');
		});

		it('fails the second of two changes that each fit but overflow together, which the stale base passes', async function () {
			branch('a', { 'lib/DESIGN.md': noteOf(base + 300, { head: prose('a', 300) }) });
			branch('b', { 'lib/DESIGN.md': noteOf(base + 300, { tail: prose('b', 300) }) });
			assert.deepStrictEqual(await errorsOf({ base: fork }), [], 'b fits against the base it was made on');
			git('checkout', '-q', 'main');
			git('merge', '-q', '--no-ff', '-m', 'merge a', 'a');
			git('checkout', '-q', 'b');
			assert.deepStrictEqual(await errorsOf({ base: fork }), [], 'the base GitHub built its merge on still passes');

			const { errors, tip, change } = await checkDesignDocsOnto({ root: dir, onto: 'main' });
			assert.match(errors.join('\n'), KEY);
			assert.strictEqual(tip, git('rev-parse', 'main'));
			assert.strictEqual(change, git('rev-parse', 'b'));
			git('checkout', '-q', 'a');
			assert.deepStrictEqual(
				(await checkDesignDocsOnto({ root: dir, onto: 'main' })).errors,
				[],
				'a merged first and fits'
			);
		});

		it('merges the head, not the merge commit that already holds the base side of a hunk', async function () {
			const hunk = prose('h', 200);
			const tail = prose('t', 250);
			const p = branch('p', { 'lib/DESIGN.md': noteOf(base + 200, { head: hunk }) });
			branch('main', { 'lib/DESIGN.md': noteOf(base + 200, { head: hunk }) });
			git('checkout', '-q', '--detach', 'main');
			git('merge', '-q', '--no-ff', '-m', 'the merge ref GitHub built', p);
			const event = git('rev-parse', 'HEAD');
			branch('main', { 'lib/DESIGN.md': noteOf(base + 250, { tail }) });
			git('checkout', '-q', '--detach', event);
			assert.deepStrictEqual(await errorsOf({ base: 'HEAD^1' }), []);

			assert.match((await checkDesignDocsOnto({ root: dir, onto: 'main', head: p })).errors.join('\n'), KEY);
			assert.deepStrictEqual(
				(await checkDesignDocsOnto({ root: dir, onto: 'main' })).errors,
				[],
				'the old merge commit lost the head side of the hunk the new tip reverted'
			);
		});

		it('fails a conflict, naming the paths, and a head that shares no history with the tip', async function () {
			branch('a', { 'lib/DESIGN.md': noteOf(base, { head: prose('a', 90) }) });
			branch('b', { 'lib/DESIGN.md': noteOf(base, { head: prose('b', 90) }) });
			git('checkout', '-q', 'main');
			git('merge', '-q', '--no-ff', '-m', 'merge a', 'a');
			git('checkout', '-q', 'b');
			const { errors, tip, change } = await checkDesignDocsOnto({ root: dir, onto: 'main' });
			assert.strictEqual(tip, undefined, 'a merge that did not happen is not reported as one');
			assert.strictEqual(change, undefined);
			assert.strictEqual(errors.length, 1);
			assert.match(
				errors[0],
				/^HEAD \([0-9a-f]{10}\) does not merge cleanly onto main \([0-9a-f]{10}\); conflicts in lib\/DESIGN\.md — merge or rebase it/
			);

			unrelated();
			await assert.rejects(
				checkDesignDocsOnto({ root: dir, onto: 'main' }),
				/cannot merge HEAD onto main: .*unrelated histories/
			);
		});

		it('judges against the tip: a file left over its ceiling there stays a warning for a change that does not touch it', async function () {
			write(dir, {
				'lib/DESIGN.md': sized(over),
				'lib/code.ts': 'export const a = 1;\n',
				[CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': over - 50 }),
			});
			branch('feature', { 'lib/code.ts': 'export const a = 2;\n' }, commit('main left red by a race'));
			const { errors, warnings } = await checkDesignDocsOnto({ root: dir, onto: 'main' });
			assert.deepStrictEqual(errors, []);
			assert.match(warnings.join('\n'), /over its ceiling .*unchanged since main/);
			write(dir, { 'lib/DESIGN.md': `${sized(over)}more\n` });
			const touched = commit('touches it');
			assert.match(
				(await checkDesignDocsOnto({ root: dir, onto: 'main', head: touched })).errors.join('\n'),
				/over its ceiling/
			);
		});

		it('judges a head that descends from the tip, and a tip that holds the head', async function () {
			branch('b', { 'lib/DESIGN.md': noteOf(base + 500, { tail: prose('b', 500) }) });
			assert.match((await checkDesignDocsOnto({ root: dir, onto: 'main' })).errors.join('\n'), KEY);
			assert.deepStrictEqual((await checkDesignDocsOnto({ root: dir, onto: 'b' })).errors, []);
			assert.deepStrictEqual((await checkDesignDocsOnto({ root: dir, onto: 'b', head: 'main' })).errors, []);
		});

		it('leaves the checkout, its worktree list and the temp directory as it found them', async function () {
			const tmp = mkdtempSync(join(tmpdir(), 'design-docs-private-'));
			try {
				await withEnv(Object.fromEntries(TMP_VARS.map((key) => [key, tmp])), async () => {
					branch('a', { 'lib/DESIGN.md': noteOf(base + 500, { head: prose('a', 500) }) });
					write(dir, { 'lib/uncommitted.txt': 'x\n' });
					await checkDesignDocsOnto({ root: dir, onto: 'main' });
					assert.deepStrictEqual(readdirSync(tmp), []);
					assert.strictEqual(worktrees(), 1);
					assert.strictEqual(git('status', '--porcelain'), '?? lib/uncommitted.txt');
					await assert.rejects(
						checkDesignDocsOnto({ root: dir, onto: 'no-such-ref' }),
						/--onto no-such-ref does not resolve/
					);
					await assert.rejects(
						checkDesignDocsOnto({ root: dir, onto: 'main', head: '--all' }),
						/--head --all does not resolve/
					);
					await assert.rejects(
						checkDesignDocsOnto({ root: dir, onto: '--output=x' }),
						/--onto --output=x does not resolve/
					);
					unrelated();
					await assert.rejects(checkDesignDocsOnto({ root: dir, onto: 'main' }), /cannot merge HEAD onto main/);
					assert.deepStrictEqual(readdirSync(tmp), []);
					assert.strictEqual(worktrees(), 1);
				});
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		});

		it('ignores git configuration and attributes outside the repository, as CI has none', async function () {
			if (process.platform === 'win32') this.skip();
			const driver = join(dir, 'driver-ran');
			writeFileSync(join(dir, '.gitattributes'), 'lib/DESIGN.md merge=probe\n');
			commit('attributes');
			branch('a', { 'lib/DESIGN.md': noteOf(base, { head: prose('a', 90) }) });
			branch('b', { 'lib/DESIGN.md': noteOf(base, { head: prose('b', 90) }) });
			const config = join(dir, '.git-test-config');
			git(
				'config',
				'--file',
				config,
				'merge.probe.driver',
				`sh -c 'echo ran > "${driver}"; cp %A %A.out; mv %A.out %A'`
			);
			const conflicts = () =>
				withEnv({ GIT_CONFIG_GLOBAL: config }, () => checkDesignDocsOnto({ root: dir, onto: 'a', head: 'b' }));
			assert.match((await conflicts()).errors.join('\n'), /conflicts in lib\/DESIGN\.md/);
			assert.throws(() => readFileSync(driver), /ENOENT/);

			git('checkout', '-q', 'main');
			git('rm', '-q', '.gitattributes');
			commit('without repository attributes');
			branch('c', { 'lib/DESIGN.md': noteOf(base, { head: prose('c', 90) }) });
			branch('d', { 'lib/DESIGN.md': noteOf(base, { head: prose('d', 90) }) });
			const xdg = join(dir, 'xdg');
			mkdirSync(join(xdg, 'git'), { recursive: true });
			writeFileSync(join(xdg, 'git', 'attributes'), 'lib/DESIGN.md merge=union\n');
			const union = () =>
				withEnv({ XDG_CONFIG_HOME: xdg }, () => checkDesignDocsOnto({ root: dir, onto: 'c', head: 'd' }));
			assert.match((await union()).errors.join('\n'), /conflicts in lib\/DESIGN\.md/, 'a user-level union merge');
		});

		it("runs none of the repository's hooks and checks out the whole tree despite a sparse checkout", async function () {
			if (process.platform === 'win32') this.skip();
			const ran = `${dir}-hook-ran`;
			const hooks = join(dir, '.git', 'hooks');
			mkdirSync(hooks, { recursive: true });
			for (const hook of ['post-checkout', 'post-merge', 'post-index-change']) {
				writeFileSync(join(hooks, hook), `#!/bin/sh\necho ${hook} >> "${ran}"\n`);
				chmodSync(join(hooks, hook), 0o755);
			}
			branch('a', { 'lib/DESIGN.md': noteOf(base + 100, { head: prose('a', 100) }) });
			branch('b', { 'lib/DESIGN.md': noteOf(base + 100, { tail: prose('b', 100) }) });
			git('sparse-checkout', 'set', '--cone', 'elsewhere');
			assert.strictEqual(existsSync(join(dir, 'lib')), false, 'the caller checkout is sparse');
			rmSync(ran, { force: true });
			const result = await checkDesignDocsOnto({ root: dir, onto: 'a', head: 'b' });
			assert.deepStrictEqual(result.errors, [], 'the index links into lib, which the sparse checkout omits');
			const hooksRan = existsSync(ran);
			rmSync(ran, { force: true });
			assert.strictEqual(hooksRan, false, 'no hook ran');
			assert.strictEqual(git('config', '--get', 'core.sparseCheckout'), 'true', "the caller's setting is left alone");
		});

		it('keeps the ownership trust of the user-level git config and nothing else from it', async function () {
			const config = join(dir, '.git-test-trust');
			git('config', '--file', config, '--add', 'safe.directory', '/srv/shared-checkout');
			git('config', '--file', config, 'merge.probe.driver', 'true');
			const settings = await withEnv({ GIT_CONFIG_GLOBAL: config }, () => {
				const env = isolatedEnv(join(dir, 'no-hooks'));
				return execFileSync('git', ['config', '--list'], { cwd: dir, env, encoding: 'utf8' });
			});
			assert.match(settings, /^safe\.directory=\/srv\/shared-checkout$/m);
			assert.doesNotMatch(settings, /merge\.probe/);
		});

		it('reads the merged tree, not the repository an inherited GIT_DIR names', async function () {
			branch('a', { 'lib/DESIGN.md': noteOf(base + 500, { head: prose('a', 500) }) });
			const decoy = join(dir, '..', `${dir.split(/[\\/]/).pop()}-decoy`);
			execFileSync('git', ['clone', '-q', '--branch', 'main', dir, decoy], {
				env: { PATH: process.env.PATH },
				timeout: DEADLINE,
			});
			try {
				const { errors } = await withEnv({ GIT_DIR: join(decoy, '.git'), GIT_WORK_TREE: decoy }, () =>
					checkDesignDocsOnto({ root: dir, onto: 'main', head: 'a' })
				);
				assert.match(errors.join('\n'), KEY);
			} finally {
				rmSync(decoy, { recursive: true, force: true });
			}
		});

		describe('command line', function () {
			const run = (...args) =>
				spawnSync(process.execPath, [CLI, '--root', dir, ...args], { encoding: 'utf8', timeout: DEADLINE });

			it('exits 1 with the error and the merge it judged, 0 when the merge fits', function () {
				branch('a', { 'lib/DESIGN.md': noteOf(base + 300, { head: prose('a', 300) }) });
				branch('b', { 'lib/DESIGN.md': noteOf(base + 300, { tail: prose('b', 300) }) }, fork);
				git('checkout', '-q', 'main');
				git('merge', '-q', '--no-ff', '-m', 'merge a', 'a');
				const failing = run('--onto', 'main', '--head', 'b');
				assert.strictEqual(failing.status, 1, failing.stderr);
				assert.match(failing.stdout, /^design docs: [0-9a-f]{10} merged onto main \([0-9a-f]{10}\)$/m);
				assert.match(failing.stderr, KEY);
				const passing = run('--onto', 'main', '--head', 'a');
				assert.strictEqual(passing.status, 0, passing.stderr);
			});

			it('exits 2 for flags that do not combine, and for refs that do not resolve', function () {
				for (const args of [
					['--onto', 'main', '--base', 'main'],
					['--onto', 'main', '--push'],
					['--onto', 'main', '--stale'],
					['--onto', 'main', '--update-ceilings'],
					['--head', 'main'],
					['--onto'],
					['--onto', 'no-such-ref'],
				]) {
					const result = run(...args);
					assert.strictEqual(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
				}
			});
		});
	});

	describe('a cut a ceiling forces', function () {
		const head = '## Note\n\n';
		const paragraphs = { a: prose('a', 40_000), b: prose('b', 30_000), c: prose('c', 20_000), d: prose('d', 9_000) };
		const base = head + Object.values(paragraphs).join('\n');
		const ceiling = bytesOf(base) + 1_000;
		const floor = Math.floor((ceiling * 3) / 5);
		const fill = (text, bytes) => text + prose('z', bytes - bytesOf(text));
		let baseRef;
		beforeEach(function () {
			dir = createTree({ 'lib/DESIGN.md': base, [CEILINGS_FILE]: ceilings({ 'lib/DESIGN.md': ceiling }) });
			baseRef = isolatedGit(dir).commit('base');
		});
		const errorsSince = async (options) => (await errorsOf({ base: baseRef, ...options })).join('\n');

		it('fails a change whose new text passes the ceiling and that cuts back only to just under it', async function () {
			const added = prose('e', 2_000);
			write(dir, {
				'lib/DESIGN.md': `${head}${paragraphs.a}\n${paragraphs.b}\n${paragraphs.c}\n${prose('d', 7_500)}\n${added}`,
			});
			const size = bytesOf(readFileSync(join(dir, 'lib/DESIGN.md'), 'utf8'));
			assert.ok(size < ceiling && size > ceiling - 1_000, `${size} sits just under ${ceiling}`);
			assert.deepStrictEqual(await errorsOf(), [], 'without --base only the size is judged');
			const errors = await errorsSince();
			assert.match(
				errors,
				new RegExp(
					`^lib/DESIGN\\.md: this change adds 1,[\\d,]{3} bytes of new text to a file 1,000 bytes under its ceiling of ${formatted(ceiling)} at ${baseRef}, and cuts it back only to ${formatted(size)}; a change that has to cut to fit cuts to at most ${formatted(floor)} bytes \\(60% of the ceiling\\) — prune ${formatted(size - floor)} more, then run \`npm run check:design-docs -- --update-ceilings\`$`
				)
			);
			assert.strictEqual(errors.split('\n').length, 1, errors);
		});

		it('catches new text added and paid for inside the same paragraph line', async function () {
			write(dir, {
				'lib/DESIGN.md': `${head}${prose('e', 2_000).trimEnd()} ${paragraphs.a.slice(1_500)}\n${paragraphs.b}\n${paragraphs.c}\n${paragraphs.d}`,
			});
			assert.match(await errorsSince(), /adds 1,[\d,]{3} bytes of new text/);
		});

		it('counts the whitespace a change adds', async function () {
			write(dir, {
				'lib/DESIGN.md': `${head}${paragraphs.a}\n${paragraphs.b}\n${paragraphs.c.replaceAll(' ', '  ')}\n${prose('d', 6_000)}`,
			});
			assert.match(await errorsSince(), /adds [\d,]+ bytes of new text/);
		});

		it('passes the same change once it is cut to the floor, and after --update-ceilings when cut deeper', async function () {
			write(dir, { 'lib/DESIGN.md': fill(`${head}${prose('e', 2_000)}${paragraphs.b}`, floor) });
			assert.strictEqual(await errorsSince(), '');
			write(dir, { 'lib/DESIGN.md': fill(`${head}${prose('e', 2_000)}${paragraphs.b}`, floor - 5_000) });
			assert.match(await errorsSince(), /more than 40% under its ceiling/);
			const lowered = updateCeilings({ root: dir })['lib/DESIGN.md'];
			assert.ok(lowered < ceiling && lowered > floor, `${lowered}`);
			assert.strictEqual(await errorsSince(), '');
		});

		it('passes a cut that takes the file within budget once --update-ceilings drops its ceiling', async function () {
			write(dir, { 'lib/DESIGN.md': `${head}${prose('e', 2_000)}${paragraphs.c}` });
			assert.match(await errorsSince(), /within the [\d,]+-byte budget, so its ceiling is spent/);
			assert.deepStrictEqual(updateCeilings({ root: dir }), {});
			assert.strictEqual(await errorsSince(), '');
		});

		it('passes changes that bring no new text past the room: a cut, a move, an edited move, a re-wrap, CRLF', async function () {
			const variants = {
				'cut': `${head}${paragraphs.a}\n${paragraphs.b}\n${paragraphs.d}`,
				'move': `${head}${paragraphs.d}\n${paragraphs.b}\n${paragraphs.a}\n${paragraphs.c}`,
				'edited move': `${head}${paragraphs.b.replace('b7 ', 'b7, ')}\n${paragraphs.a}\n${paragraphs.c}\n${paragraphs.d.trimEnd()}.\n`,
				're-wrap': `${head}${paragraphs.a.replaceAll(/(a\d*0) /g, '$1\n')}\n${paragraphs.b}\n${paragraphs.c}\n${paragraphs.d}`,
				'one token edited': base.replace(' c10 ', ' c10x '),
				'CRLF': base.replaceAll('\n', '\r\n'),
			};
			for (const [name, text] of Object.entries(variants)) {
				write(dir, { 'lib/DESIGN.md': text });
				assert.strictEqual(await errorsSince(), '', name);
			}
		});

		it('fails a small cut of a file that was already over its ceiling at the base', async function () {
			write(dir, { 'lib/DESIGN.md': `${base}${prose('e', 1_300)}` });
			const red = isolatedGit(dir).commit('a race left it over its ceiling');
			write(dir, { 'lib/DESIGN.md': `${base}${prose('e', 900)}` });
			assert.match(
				(await errorsOf({ base: red })).join('\n'),
				/adds \d+ bytes of new text to a file 300 bytes over its ceiling .* cuts to at most/
			);
		});

		it('skips the rule under --push, and on the command line', async function () {
			write(dir, {
				'lib/DESIGN.md': `${head}${paragraphs.a}\n${paragraphs.b}\n${paragraphs.c}\n${prose('d', 7_500)}\n${prose('e', 2_000)}`,
			});
			assert.strictEqual(await errorsSince({ push: true }), '');
			const run = (...args) =>
				spawnSync(process.execPath, [CLI, '--root', dir, '--base', baseRef, ...args], {
					encoding: 'utf8',
					timeout: DEADLINE,
				});
			assert.match(run().stderr, /^error: lib\/DESIGN\.md: this change adds/m);
			assert.strictEqual(run('--push').status, 0);
		});
	});

	describe('directory maps', function () {
		it('passes a map whose names resolve in its directory', async function () {
			dir = mapTree();
			assert.deepStrictEqual(await errorsOf(), []);
		});

		it('fails a map naming a symbol, member, path or section its directory does not declare', async function () {
			dir = mapTree({
				'lib/MAP.md': `${MAP}- \`Missing\`, \`Other.get\`, \`gone.ts\`, \`#section: nowhere\` and \`store.ts:5\`.\n`,
			});
			const errors = (await errorsOf()).join('\n');
			assert.strictEqual(errors.split('\n').length, 5, errors);
			assert.match(errors, /lib\/MAP\.md:10 `Missing`: not declared in lib\/ source/);
			assert.match(errors, /`Other\.get`: not declared/);
			assert.match(errors, /`gone\.ts`: no such file/);
			assert.match(errors, /`#section: nowhere`: no `\/\/ #section: nowhere` marker/);
			assert.match(errors, /`store\.ts:5`: MAP\.md names symbols, not line numbers/);
			assert.doesNotMatch(errors, /notAName|`true`|`null`|outline/);
		});

		it('checks the symbol of a `file:symbol` span in that file, and a call span even when it is a keyword', async function () {
			dir = mapTree({
				'lib/store.ts': SOURCE.replace('put(id, value)', 'delete(id, value)'),
				'lib/MAP.md': `${MAP}- \`store.ts:Store.get\`, \`store.ts:Store.read\`, \`delete()\` and \`return()\`.\n`,
			});
			const errors = (await errorsOf()).join('\n');
			assert.match(errors, /`store\.ts:Store\.read`: not declared in lib\/store\.ts/);
			assert.match(errors, /`return\(\)`: not declared/);
			assert.doesNotMatch(errors, /Store\.get`|`delete/);
		});

		it('requires a dotted name to be declared directly in its qualifier', async function () {
			dir = mapTree({ 'lib/MAP.md': `${MAP}- \`makeStore.get\` and \`Store.cache\`.\n` });
			const errors = (await errorsOf()).join('\n');
			assert.match(errors, /`makeStore\.get`: not declared/);
			assert.match(errors, /`Store\.cache`: not declared/);
		});

		it('fails an unchanged map once the source renames what it names', async function () {
			dir = mapTree({ 'lib/store.ts': SOURCE.replace('get(id)', 'read(id)') });
			assert.match((await errorsOf()).join('\n'), /`Store\.get`: not declared/);
		});

		it('requires CLAUDE.md to be exactly @MAP.md', async function () {
			dir = mapTree({ 'lib/CLAUDE.md': '@MAP.md\nAlso read DESIGN.md.\n' });
			assert.match((await errorsOf()).join('\n'), /lib\/CLAUDE\.md must be exactly `@MAP\.md`/);
			write(dir, { 'lib/CLAUDE.md': null });
			assert.match((await errorsOf()).join('\n'), /lib\/MAP\.md needs lib\/CLAUDE\.md/);
		});

		it('requires AGENTS.md to link the map, and rejects a root map', async function () {
			dir = mapTree({ 'AGENTS.md': 'no maps listed\n', 'MAP.md': '# root\n' });
			const errors = (await errorsOf()).join('\n');
			assert.match(errors, /lib\/MAP\.md is not linked from AGENTS\.md/);
			assert.match(errors, /MAP\.md at the repository root/);
		});

		it('holds a map to 80 lines and 8 KiB', async function () {
			const lines = (n) => Array.from({ length: n }, (_, i) => `- line ${i}`).join('\n');
			dir = mapTree({ 'lib/MAP.md': `${lines(MAP_LINES)}\n` });
			assert.deepStrictEqual(await errorsOf(), []);
			write(dir, { 'lib/MAP.md': lines(MAP_LINES) });
			assert.deepStrictEqual(await errorsOf(), [], 'no final newline is still 80 lines');
			write(dir, { 'lib/MAP.md': `${lines(MAP_LINES + 1)}\n` });
			assert.match((await errorsOf()).join('\n'), /lib\/MAP\.md is 81 lines/);
			write(dir, { 'lib/MAP.md': `- ${'x'.repeat(MAP_BUDGET)}\n` });
			assert.match((await errorsOf()).join('\n'), /lib\/MAP\.md is [\d,]+ bytes, over its budget of 8,192/);
		});
	});

	describe('--stale', function () {
		it('lists names the repository once had and no longer does, and files over ceiling', async function () {
			dir = createTree({
				'lib/old.ts': 'export function retiredHelper() {}\n// #section: retired\n',
				'lib/methods.ts': 'export class Methods {\n\tdelete() {}\n\tremovedMethod() {}\n}\n',
				'lib/keep.ts': [
					'export function keptHelper() {}',
					'const key = "configuredName";',
					'// commentOnlyName',
					'const a = 1;// trailingComment',
					'const b = 2; /* blockComment */',
					'const c = 1// tightComment',
					'const t = `${a} text`; // templateComment',
					"const s = '/* inStringName */';",
					'const current = 1;',
					'',
				].join('\n'),
				'lib/schema.graphql': 'type Retired {}\n',
				'lib/current.graphql': 'type Current {}\n',
			});
			const { commit } = isolatedGit(dir);
			commit('add helpers');
			write(dir, {
				'lib/old.ts': null,
				'lib/schema.graphql': null,
				'lib/keep.ts': 'export function keptHelper() {}\nconst key = "configuredName";\n',
				'lib/methods.ts': 'export class Methods {\n\tremove() {}\n}\n',
				'big/DESIGN.md': sized(DESIGN_BUDGET + 1),
				'DESIGN.md': `${INDEX}- [Big](big/DESIGN.md#note) — big.\n`,
				'lib/DESIGN.md': `${NOTE}\nNames: \`retiredHelper()\`, \`lib/old.ts\`, \`#section: retired\`, \`keptHelper\`, \`configuredName\`, \`commentOnlyName\`, \`neverHadThis()\`, \`otherRepo.ts\`, \`mdb_env_open\`.\n\nMethods: \`delete()\`, \`lib/methods.ts:removedMethod\`, \`lib/methods.ts:remove\`, \`Methods.removedMethod\`, \`schema.graphql\`, \`current.graphql\`, \`trailingComment\`, \`blockComment\`, \`tightComment\`, \`templateComment\`, \`inStringName\`.\n`,
			});
			commit('retire old.ts');
			const report = await staleReport({ root: dir });
			assert.match(report, /- `big\/DESIGN\.md`: 40,961 bytes, budget 40,960/);
			assert.match(
				report,
				/### `lib\/DESIGN\.md`\n\n- line 5: `retiredHelper\(\)` \(symbol\)\n- line 5: `lib\/old\.ts` \(path\)\n- line 5: `#section: retired` \(section\)\n- line 7: `delete\(\)` \(symbol\)\n- line 7: `lib\/methods\.ts:removedMethod` \(symbol\)\n- line 7: `Methods\.removedMethod` \(symbol\)\n- line 7: `schema\.graphql` \(path\)\n- line 7: `inStringName` \(symbol\)\n\n/
			);
			for (const live of [
				'keptHelper',
				'configuredName',
				'commentOnlyName',
				'current.graphql',
				'trailingComment',
				'blockComment',
				'tightComment',
				'templateComment',
				'neverHadThis',
				'otherRepo',
				'mdb_env_open',
			])
				assert.doesNotMatch(report, new RegExp(`\`${live}`), live);
		});

		it('lists unresolved MAP.md names under their own heading, and caps the report on request', async function () {
			dir = mapTree({ 'lib/MAP.md': `${MAP}- \`Missing\`.\n` });
			isolatedGit(dir).commit('map');
			const report = await staleReport({ root: dir });
			assert.match(report, /^## Map references that do not resolve\n\n1 backticked names/);
			assert.match(report, /- line 10: `Missing` \(not declared in lib\/ source\)/);
			assert.doesNotMatch(report, /Dead references/);
			const capped = await staleReport({ root: dir, limit: 60 });
			assert.match(capped, /- … 1 more not shown; run `npm run check:design-docs -- --stale` for the full list\.\n$/);
		});

		it('is empty for a clean tree and exits 0 either way', async function () {
			dir = createTree({ 'lib/a.ts': 'export const a = 1;\n' });
			isolatedGit(dir).commit('clean');
			assert.strictEqual(await staleReport({ root: dir }), '');
			const result = spawnSync(process.execPath, [CLI, '--stale', '--root', dir], {
				encoding: 'utf8',
				timeout: DEADLINE,
			});
			assert.strictEqual(result.status, 0, result.stderr);
			assert.strictEqual(result.stdout, '');
		});
	});

	describe('CLI', function () {
		const run = (...args) =>
			spawnSync(process.execPath, [CLI, '--root', dir, ...args], { encoding: 'utf8', timeout: DEADLINE });

		it('exits 0 when the tree passes, 1 with errors, 2 when it cannot check', function () {
			dir = createTree();
			assert.strictEqual(run().status, 0);
			write(dir, { 'lib/DESIGN.md': sized(DESIGN_BUDGET + 1) });
			const failed = run();
			assert.strictEqual(failed.status, 1);
			assert.match(failed.stderr, /^error: lib\/DESIGN\.md is 40,961 bytes/m);
			const unresolved = run('--base', 'no-such-ref');
			assert.strictEqual(unresolved.status, 2);
			assert.match(unresolved.stderr, /^error: --base no-such-ref does not resolve/m);
			assert.strictEqual(run('--bogus').status, 2);
		});

		it('--update-ceilings writes the ceilings that make the tree pass', function () {
			dir = createTree({ 'lib/DESIGN.md': sized(DESIGN_BUDGET + 1), [CEILINGS_FILE]: '{}\n' });
			assert.strictEqual(run('--update-ceilings').status, 0);
			assert.strictEqual(run().status, 0);
		});
	});

	describe('markdown references', function () {
		it('reads inline code spans outside fences', function () {
			assert.deepStrictEqual(
				codeSpans('a `one` b ``two `x` two`` c\n~~~\n`fenced`\n~~~\n```js\n`also`\n```\n`after`\n'),
				[
					{ text: 'one', line: 1 },
					{ text: 'two `x` two', line: 1 },
					{ text: 'after', line: 8 },
				]
			);
		});

		it('classifies sections, paths and symbols, and skips everything else', function () {
			assert.deepStrictEqual(classifySpan('#section: read-path'), { type: 'section', name: 'read-path' });
			assert.deepStrictEqual(classifySpan('resources/Table.ts'), {
				type: 'path',
				path: 'resources/Table.ts',
				line: false,
			});
			assert.deepStrictEqual(classifySpan('./Table.ts:120-130'), { type: 'path', path: 'Table.ts', line: true });
			assert.deepStrictEqual(classifySpan('utility/mount_hdb.ts:createTables'), {
				type: 'path',
				path: 'utility/mount_hdb.ts',
				line: false,
				symbol: ['createTables'],
			});
			assert.deepStrictEqual(classifySpan('store.ts:find(#L1)'), {
				type: 'path',
				path: 'store.ts',
				line: false,
				symbol: ['find'],
			});
			assert.deepStrictEqual(classifySpan('Table.ts#L10-L20'), { type: 'path', path: 'Table.ts', line: true });
			assert.deepStrictEqual(classifySpan('store.ts:missing()'), {
				type: 'path',
				path: 'store.ts',
				line: false,
				symbol: ['missing'],
			});
			assert.deepStrictEqual(classifySpan('sub/missing.graphql'), {
				type: 'path',
				path: 'sub/missing.graphql',
				line: false,
			});
			assert.deepStrictEqual(classifySpan('schema.graphql:5'), { type: 'path', path: 'schema.graphql', line: true });
			assert.deepStrictEqual(classifySpan('my-schema.graphql'), {
				type: 'path',
				path: 'my-schema.graphql',
				line: false,
			});
			assert.deepStrictEqual(classifySpan('TableResource._writeUpdate'), {
				type: 'symbol',
				parts: ['TableResource', '_writeUpdate'],
				call: false,
			});
			assert.deepStrictEqual(classifySpan('makeTable(options)'), { type: 'symbol', parts: ['makeTable'], call: true });
			assert.deepStrictEqual(classifySpan('#lockHandle'), { type: 'symbol', parts: ['#lockHandle'], call: false });
			for (const other of [
				'null',
				'true',
				'.ts',
				'text/event-stream',
				'node:fs',
				'npm run outline -- <file>',
				'X-Replicate-To',
				'@relationship',
				'https://x.io/a.md',
				'v5.3',
				'5.4.0',
				'*.test.js',
			])
				assert.strictEqual(classifySpan(other), undefined, other);
		});
	});
});
