import { EventEmitter } from 'events';
import { SubscriptionOverflowError } from '../utility/errors/hdbError.ts';

/**
 * Set on a queue class whose end() always closes it (emitting 'close'), so a consumer that listens for
 * 'close' need not also wrap end().
 */
export const CLOSES_WHEN_ENDED = Symbol('closesWhenEnded');
const closingErrors = new WeakSet<Error>();
/** Whether a queue closed with `error`, as told of one that reaches a reader through a stream wrapped around the queue. */
export const closedAQueue = (error: Error): boolean => closingErrors.has(error);

/**
 * Holds an emitter's listeners by event name, as Node's `_events` does. Node creates that as a
 * `{ __proto__: null }` literal, which V8 keeps in dictionary mode; an
 * instance of this has the same lookups (its prototype chain is empty) as an ordinary fast object,
 * and EventEmitter's methods work on it unchanged.
 */
function EventSlots() {}
EventSlots.prototype = Object.create(null);

export class IterableEventQueue<Event extends object = any> extends EventEmitter {
	resolveNext: null | ((args: IteratorResult<Event>) => void) = null;
	queue: any[];
	// declared, not defined, so a queue that never takes the paths that set them (a live subscription's
	// queue never does) has no slot for them
	declare hasDataListeners: boolean;
	declare drainingBacklog: boolean;
	closed = false;
	declare closedWith: Event | undefined;
	declare drainCloseListener: boolean;
	declare currentDrainResolver: null | ((draining: boolean) => void);
	/** Pending waitForDrain calls; with none, an empty read has no one to tell. */
	drainWaiters = 0;
	/**
	 * A consumer that pulls with getNextMessage() rather than iterating: woken when a message is queued
	 * while the queue was empty, and expected to read until getNextMessage() returns undefined; told when
	 * the queue closes, after its 'close' listeners, rather than adding one more listener per queue.
	 */
	consumer: { wake(): void; closed(): void } | null = null;
	declare maxQueued: number;
	/**
	 * `maxQueued` plus the fewest events the consumer has left queued since the limit was set: the queue may grow
	 * `maxQueued` past the lowest it has been, so a consumer working through a backlog faster than events arrive is
	 * never closed, and one that falls `maxQueued` events behind is. Design note: resources/subscription-queue-limit.md.
	 */
	declare queueCeiling: number;
	constructor() {
		super();
		(this as any)._events = new (EventSlots as any)();
	}
	[Symbol.asyncIterator](): AsyncIterator<Event> {
		const iterator = new EventQueueIterator<Event>();
		iterator.queue = this;
		// @ts-expect-error The EventQueueIterator is acceptable as an AsyncIterator
		return iterator;
	}
	push(message: Event) {
		return this.send(message);
	}
	send(message: Event, byteLength?: number) {
		if (this.closed) return false;
		if (this.resolveNext) {
			this.resolveNext({ value: message, done: false });
			this.resolveNext = null;
		} else if (!this.hasDataListeners) {
			return this.enqueue(message, byteLength);
		} else if (!this.emit('data', message)) {
			// no listener took it: the last one went, as from a removal hook, before the flag could follow
			this.hasDataListeners = false;
			return this.enqueue(message, byteLength);
		}
		return true;
	}
	protected enqueue(message: Event, _byteLength?: number): boolean {
		if (!this.queue) this.queue = [];
		const queued = this.queue.push(message);
		if (queued === 1) this.consumer?.wake();
		else if (queued > this.queueCeiling) return this.overflow();
		return true;
	}
	/** `behind`: how many of the queued events the consumer is already behind on, out of the limit. */
	limitQueued(maxQueued: number, behind = 0) {
		this.maxQueued = maxQueued;
		this.queueCeiling = maxQueued + Math.max(0, (this.queue?.length ?? 0) - behind);
	}
	overflow(): false {
		this.close(new SubscriptionOverflowError() as any);
		return false;
	}
	/**
	 * Permanently close the queue. A final message is delivered before iteration ends when supplied. The queue
	 * closes and emits 'close' once even if a listener throws on the final message; that error is then rethrown.
	 * A buffered event with an `onDropped` callback is told once the queue has closed without delivering it.
	 */
	close(finalMessage?: Event) {
		if (this.closed) return;
		// Closing is authoritative: buffered events must not leak after revocation or policy failure.
		const dropped = this.queue?.length ? this.queue.splice(0) : undefined;
		let closeFailed = false;
		try {
			this.closedWith = finalMessage;
			try {
				if (finalMessage instanceof Error) closingErrors.add(finalMessage);
				if (finalMessage !== undefined) this.send(finalMessage);
			} finally {
				// a listener handling the final message may already have closed the queue
				if (!this.closed) this.endIteration(true);
			}
		} catch (error) {
			closeFailed = true;
			throw error;
		} finally {
			if (dropped) {
				let failure: unknown;
				for (const message of dropped) {
					if (typeof message?.onDropped !== 'function') continue;
					try {
						message.onDropped();
					} catch (error) {
						failure ??= error;
					}
				}
				// the close's own failure, already propagating, is the one to report
				if (failure !== undefined && !closeFailed) throw failure;
			}
		}
	}
	protected endIteration(notify: boolean) {
		this.closed = true;
		if (this.resolveNext) {
			this.resolveNext({ value: undefined, done: true });
			this.resolveNext = null;
		}
		try {
			if (notify) this.emit('close');
		} finally {
			this.consumer?.closed();
		}
	}
	getNextMessage() {
		const queue = this.queue;
		// a queue fed at a steady rate holds one message at a time, and V8 shifts a one-element array several
		// times slower than it pops one
		const message = queue?.length === 1 ? queue.pop() : queue?.shift();
		// by length: a message can be undefined
		if (!message && !(queue?.length > 0)) {
			if (this.drainWaiters > 0) this.emit('drained');
		} else {
			const ceiling = this.maxQueued + queue.length;
			if (this.queueCeiling > ceiling) this.queueCeiling = ceiling;
		}
		return message;
	}

	/**
	 * Wait for the queue to be drained, resolving to true to continue or false if the queue was closed before draining.
	 */
	waitForDrain(): Promise<boolean> {
		return new Promise((resolve) => {
			if (this.closed) resolve(false);
			else if (!this.queue || this.queue.length === 0) resolve(true);
			else {
				// The queue can also empty through paths that never emit 'drained' (the on('data')
				// attach loop and the resolveNext bypass), so a waiter relying on the event alone
				// can hang forever on an already-empty queue. Poll as a fallback wakeup.
				let settled = false;
				const settle = (drained: boolean) => {
					clearInterval(poll);
					this.removeListener('drained', onDrained);
					if (!settled) {
						settled = true;
						this.drainWaiters--;
					}
					resolve(drained);
				};
				const onDrained = () => settle(true);
				this.drainWaiters++;
				this.once('drained', onDrained);
				this.currentDrainResolver = settle;
				const poll = setInterval(() => {
					if (!this.queue || this.queue.length === 0) settle(true);
				}, 100);
				poll.unref?.();
				if (!this.drainCloseListener) {
					this.drainCloseListener = true;
					this.on('close', () => {
						this.currentDrainResolver?.(false);
					});
				}
			}
		});
	}
	on(eventName: string | symbol, listener: ((data: Event) => void) | any) {
		if (eventName !== 'data' || this.drainingBacklog) return super.on(eventName, listener);
		return this.registerTakingBacklog(eventName, listener, false);
	}
	// the base `addListener` is the base `on`, and the base `prependListener` takes no backlog
	addListener(eventName: string | symbol, listener: ((data: Event) => void) | any) {
		return this.on(eventName, listener);
	}
	prependListener(eventName: string | symbol, listener: ((data: Event) => void) | any) {
		if (eventName !== 'data' || this.drainingBacklog) return super.prependListener(eventName, listener);
		return this.registerTakingBacklog(eventName, listener, true);
	}
	// Flagged as draining while the base runs its newListener hooks, so a data listener a hook adds joins this
	// drain, and one a hook removes cannot leave the flag behind the listeners there are.
	private registerTakingBacklog(eventName: string | symbol, listener: (data: Event) => void, prepend: boolean) {
		this.drainingBacklog = true;
		try {
			if (prepend) super.prependListener(eventName, listener);
			else super.on(eventName, listener);
		} catch (error) {
			this.drainingBacklog = false;
			try {
				this.takeBacklog();
			} catch {}
			throw error;
		}
		this.drainingBacklog = false;
		return this.takeBacklog();
	}
	/**
	 * Delivers the backlog to the `data` listeners ahead of anything sent meanwhile, all of it before the first
	 * listener error is rethrown; what is left when the last listener goes stays queued.
	 */
	private takeBacklog() {
		this.drainingBacklog = true;
		let failed = false;
		let failure: unknown;
		try {
			while (this.queue?.length > 0 && this.listenerCount('data') > 0) {
				try {
					this.emit('data', this.getNextMessage());
				} catch (error) {
					if (!failed) {
						failed = true;
						failure = error;
					}
				}
			}
			// a listener that removed itself leaves the rest queued, with its allowance
			const ceiling = this.maxQueued + (this.queue?.length ?? 0);
			if (this.queueCeiling > ceiling) this.queueCeiling = ceiling;
		} finally {
			this.drainingBacklog = false;
			this.hasDataListeners = this.listenerCount('data') > 0;
		}
		if (failed) throw failure;
		return this;
	}
	// `hasDataListeners` gates whether `send()` emits 'data' or buffers; keep it in
	// step with reality when a 'data' listener is removed (e.g. an MCP SSE stream
	// torn down on disconnect). Without this it stayed stuck on `true` for the life
	// of the queue once any 'data' listener had ever attached.
	removeListener(eventName: string | symbol, listener: (...args: any[]) => void) {
		try {
			return super.removeListener(eventName, listener);
		} finally {
			// a backlog drain publishes it when it finishes, so nothing sent meanwhile overtakes the backlog
			if (eventName === 'data' && !this.drainingBacklog) this.hasDataListeners = this.listenerCount('data') > 0;
		}
	}
	// `EventEmitter.off` is a direct alias of the *base* `removeListener`, so it
	// would bypass the override above (and SSE teardown unsubscribes via `off`).
	// Route it through our `removeListener` so the flag is recomputed either way.
	off(eventName: string | symbol, listener: (...args: any[]) => void) {
		return this.removeListener(eventName, listener);
	}
	// passed on as given: the base removes every event's listeners only when called with no argument
	removeAllListeners(...args: [eventName?: string | symbol]) {
		try {
			return super.removeAllListeners(...args);
		} finally {
			if ((args.length === 0 || args[0] === 'data') && !this.drainingBacklog)
				this.hasDataListeners = this.listenerCount('data') > 0;
		}
	}
}

IterableEventQueue.prototype.maxQueued = Infinity;
IterableEventQueue.prototype.queueCeiling = Infinity;

class EventQueueIterator<Event extends object = any> implements AsyncIterator<Event> {
	queue: IterableEventQueue<Event>;
	push(message: Event) {
		this.queue.send(message);
	}
	// @ts-expect-error TypeScript is wrong, the JS engine accepts MaybePromise<...>
	next(): IteratorResult<Event> | Promise<IteratorResult<Event>> {
		const queued = this.queue.queue?.length > 0;
		const message = this.queue.getNextMessage();
		if (queued) {
			return {
				value: message,
				done: false,
			};
		} else if (this.queue.closed) {
			return { value: undefined, done: true };
		} else {
			return new Promise((resolve) => (this.queue.resolveNext = resolve));
		}
	}
	// @ts-expect-error TypeScript is wrong, the JS engine accepts MaybePromise<...>
	return(value: Event): { value: Event; done: true } {
		this.queue.close();
		return {
			value,
			done: true,
		};
	}
	// @ts-expect-error TypeScript is wrong, the JS engine accepts MaybePromise<...>
	throw(_error) {
		this.queue.close();
		return {
			done: true,
			value: undefined,
		};
	}
}

/**
 * A queue with a bound on what it holds unread: a message count and the bytes of the messages a sender passed to
 * `deliver()`; the sender checks `canAccept()` before each. A message handed straight to a waiting reader or a 'data'
 * listener is never counted, and a message's bytes are released before it is handed out.
 */
export class BoundedEventQueue<Event extends object = any> extends IterableEventQueue<Event> {
	readonly maxMessages: number;
	readonly maxBytes: number;
	queuedBytes = 0;
	// Unread messages are `queue` from #head on, read by index: shift() on an array past about 16,000 entries copies
	// the rest on every call. `queue` is emptied when the last is read, so the base class's `queue.length > 0` still
	// means unread messages remain. #sizes runs parallel to `queue`.
	#head = 0;
	#sizes: number[] | undefined;
	#endsWhenRead = false;
	#unreadCeiling = Infinity;
	constructor(maxMessages: number, maxBytes: number) {
		super();
		this.maxMessages = maxMessages;
		this.maxBytes = maxBytes;
	}
	/** The base class's limit, kept over the unread messages: `queue` also holds the slots read before #head. */
	limitQueued(maxQueued: number, behind = 0) {
		this.maxQueued = maxQueued;
		this.#unreadCeiling = maxQueued + Math.max(0, this.unreadCount - behind);
	}
	get unreadCount(): number {
		return (this.queue?.length ?? 0) - this.#head;
	}
	/** Whether a message of `byteLength` fits; an empty queue takes any one message, which its transport bounds. */
	canAccept(byteLength: number): boolean {
		const queued = this.unreadCount;
		return queued === 0 || (queued < this.maxMessages && this.queuedBytes + byteLength <= this.maxBytes);
	}
	deliver(message: Event, byteLength: number) {
		return this.send(message, byteLength);
	}
	protected enqueue(message: Event, byteLength = 0): boolean {
		// recorded before the push, which can wake a consumer that reads it at once
		(this.#sizes ??= []).push(byteLength);
		this.queuedBytes += byteLength;
		// the base class's own ceiling is never set on this class
		if (!super.enqueue(message)) return false;
		return this.unreadCount > this.#unreadCeiling ? this.overflow() : true;
	}
	getNextMessage() {
		const queue = this.queue;
		if (!queue || this.#head >= queue.length) return super.getNextMessage();
		const sizes = this.#sizes!;
		const head = this.#head;
		const message = queue[head];
		queue[head] = undefined;
		this.queuedBytes -= sizes[head];
		this.#head = head + 1;
		if (this.#head === queue.length) {
			queue.length = 0;
			sizes.length = 0;
			this.#head = 0;
		} else if (this.#head >= 1024 && this.#head * 2 >= queue.length) {
			queue.copyWithin(0, this.#head);
			queue.length -= this.#head;
			sizes.copyWithin(0, this.#head);
			sizes.length -= this.#head;
			this.#head = 0;
		}
		const ceiling = this.maxQueued + this.unreadCount;
		if (this.#unreadCeiling > ceiling) this.#unreadCeiling = ceiling;
		try {
			if (!message && queue.length === 0 && this.drainWaiters > 0) this.emit('drained');
		} finally {
			if (this.#endsWhenRead && !(queue.length > 0)) {
				this.#endsWhenRead = false;
				// without a second 'close': its listeners were told when the sender went away
				this.endIteration(false);
			}
		}
		return message;
	}
	/**
	 * The sender is gone: emits 'close' now, and ends iteration once the unread messages are taken, so a reader
	 * gets what was sent and then finishes rather than waiting for a message that cannot come.
	 */
	endWhenRead() {
		if (this.closed || this.#endsWhenRead) return;
		if (!(this.queue?.length > 0)) return this.close();
		this.#endsWhenRead = true;
		this.emit('close');
	}
	close(finalMessage?: Event) {
		if (!this.closed) {
			if (this.#sizes) this.#sizes.length = 0;
			this.#head = 0;
			this.queuedBytes = 0;
			if (this.#endsWhenRead) {
				// 'close' was emitted when the sender went away, and a sender that is gone sends no final message
				this.#endsWhenRead = false;
				if (this.queue) this.queue.length = 0;
				return this.endIteration(false);
			}
		}
		return super.close(finalMessage);
	}
}
