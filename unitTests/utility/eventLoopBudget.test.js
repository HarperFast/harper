'use strict';

const assert = require('node:assert');
const { EventLoopBudget, EVENT_LOOP_BUDGET_MS } = require('#src/utility/eventLoopBudget');

function spin(milliseconds) {
	const until = performance.now() + milliseconds;
	while (performance.now() < until);
}

describe('EventLoopBudget', () => {
	it('does not pause while the run is within budget', () => {
		const budget = new EventLoopBudget();
		for (let i = 0; i < 1000; i++) assert.strictEqual(budget.pause(), undefined);
	});

	it('starts its clock at the first check, not at construction', async () => {
		const budget = new EventLoopBudget();
		await new Promise((resolve) => setTimeout(resolve, EVENT_LOOP_BUDGET_MS * 5));
		assert.strictEqual(budget.pause(), undefined);
	});

	it('pauses once the budget is spent, until a later turn', async () => {
		const budget = new EventLoopBudget();
		budget.pause();
		spin(EVENT_LOOP_BUDGET_MS + 1);
		const pause = budget.pause();
		assert.ok(pause instanceof Promise);
		let resumed = false;
		pause.then(() => (resumed = true));
		await Promise.resolve();
		assert.strictEqual(resumed, false, 'a pause is not a microtask');
		await pause;
		assert.strictEqual(budget.pause(), undefined, 'the resumed run has a fresh budget');
	});

	it('lets timers and earlier immediates run before a paused reader resumes', async () => {
		const order = [];
		const budget = new EventLoopBudget();
		budget.pause();
		setImmediate(() => order.push('immediate'));
		spin(EVENT_LOOP_BUDGET_MS + 1);
		await budget.pause();
		order.push('resumed');
		assert.deepStrictEqual(order, ['immediate', 'resumed']);
	});

	it('resumes one paused reader per turn, in the order they paused', async () => {
		const readers = [new EventLoopBudget(), new EventLoopBudget(), new EventLoopBudget()];
		for (const reader of readers) reader.pause();
		spin(EVENT_LOOP_BUDGET_MS + 1);
		const resumed = [];
		const turnOf = [];
		let turn = 0;
		const markTurns = () => {
			turn++;
			if (turn < 10) setImmediate(markTurns);
		};
		setImmediate(markTurns);
		await Promise.all(
			readers.map((reader, index) =>
				reader.pause().then(() => {
					resumed.push(index);
					turnOf.push(turn);
				})
			)
		);
		assert.deepStrictEqual(resumed, [0, 1, 2]);
		assert.strictEqual(new Set(turnOf).size, 3, `each reader resumed on its own turn: ${turnOf}`);
	});

	it('shares a drained run between the reader it resumed and a stage that starts inside it', async () => {
		const reader = new EventLoopBudget();
		reader.pause();
		spin(EVENT_LOOP_BUDGET_MS + 1);
		await reader.pause();
		const stage = new EventLoopBudget();
		assert.strictEqual(stage.pause(), undefined);
		spin(EVENT_LOOP_BUDGET_MS + 1);
		const pause = stage.pause();
		assert.ok(pause instanceof Promise, 'the stage inherited the drained run, so its own short life does not reset it');
		await pause;
	});

	it('gives a stage that starts after the drained run its own budget', async () => {
		const reader = new EventLoopBudget();
		reader.pause();
		spin(EVENT_LOOP_BUDGET_MS + 1);
		await reader.pause();
		await new Promise((resolve) => setTimeout(resolve, EVENT_LOOP_BUDGET_MS * 2));
		const stage = new EventLoopBudget();
		assert.strictEqual(stage.pause(), undefined);
		assert.strictEqual(stage.pause(), undefined);
	});
});
