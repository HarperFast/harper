import { Readable } from 'node:stream';
import { IterableEventQueue } from '../resources/IterableEventQueue.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';

/** One read of a stream. */
export interface StreamReader {
	/** Undefined while the iterator is being made, null once it ended or was returned. */
	iterator?: AsyncIterator<any> | null;
	/** Set once return() is called, so it is called at most once. */
	returned?: boolean;
}

/**
 * The one rule for letting go of a stream a resource returned. `reader` is the read to end; without one the stream was
 * never read. Best effort, and not to be awaited: a generator's return() waits for the read it is suspended at.
 */
export function releaseStream(stream: any, reader?: StreamReader): any {
	// a Node stream's iterator waits the same way, and a Duplex's end() ends only what is written to it
	if (isNodeStream(stream)) return destroyNodeStream(stream);
	if (typeof stream.end === 'function') return stream.end();
	if (reader) {
		const iterator = reader.iterator;
		if (iterator) {
			if (typeof iterator.return === 'function') return returnIterator(stream, reader);
		} else if (iterator === undefined || reader.returned) return;
	} else if (typeof stream.return === 'function') return stream.return();
	else if (stream instanceof ReadableStream) return stream.cancel();
	if (typeof stream.close === 'function') return stream.close();
}

export function returnIterator(_stream: any, reader: StreamReader): any {
	const iterator = reader.iterator;
	reader.iterator = null;
	if (typeof iterator?.return !== 'function') return;
	reader.returned = true;
	return iterator.return();
}

function isNodeStream(stream: any): boolean {
	return typeof stream.pipe === 'function' && typeof stream.destroy === 'function';
}

function ignore() {}

function destroyNodeStream(stream: any): void {
	// an error its teardown emits is uncaught if nothing is reading it
	stream.on?.('error', ignore);
	stream.destroy();
}

function openIterator(stream: any): AsyncIterator<any> {
	// the iterators of these two wait for the pending read in return(), so they are read with one that does not
	if (stream instanceof ReadableStream) {
		const reader = stream.getReader();
		return {
			next: () => reader.read(),
			return: async (value) => {
				await reader.cancel();
				return { value, done: true };
			},
		};
	}
	const iterator = stream[Symbol.asyncIterator]();
	if (!isNodeStream(stream)) return iterator;
	return {
		next: () => iterator.next(),
		return: async (value) => {
			destroyNodeStream(stream);
			return { value, done: true };
		},
	};
}

/**
 * One subscriber's hold on a stream that can not be relied on to stop when told to: an async generator's return() waits
 * for its pending read, and the value that read yields would still be delivered. The subscriber reads through the gate
 * instead, so revoking it stops delivery whatever the stream does. The cutoff is that read: a message already taken,
 * which is being encoded or waits for the socket, may still be sent, as one from a table subscription may.
 */
export class StreamGate {
	readonly source: any;
	/** Called once, when the subscriber can no longer be delivered to; dropped then, as a source may never settle. */
	onFinished: (() => void) | undefined;
	readonly readers = new Set<GatedReader>();
	revoked = false;
	/** Every reader that was opened has ended: another would deliver with nothing left to revoke it. */
	exhausted = false;
	#ownReader: GatedReader | undefined;

	constructor(source: any) {
		this.source = source;
	}

	/** Ends every read now; the stream's own release may finish later, or never. */
	readonly revoke = (): any => {
		this.revoked = true;
		const readers = Array.from(this.readers);
		this.readers.clear();
		for (const reader of readers) reader.endPending();
		this.finish();
		if (readers.length === 0) return this.exhausted ? undefined : releaseStream(this.source);
		return Promise.all(readers.map(async (reader) => releaseStream(this.source, reader)));
	};

	readonly finish = (): void => {
		const onFinished = this.onFinished;
		this.onFinished = undefined;
		this.source.removeListener?.('close', this.#onClose);
		onFinished?.();
	};

	// ends the hold of a subscriber that takes the stream's events; one that reads it may have more to read
	readonly #onClose = (): void => {
		if (this.readers.size === 0) this.finish();
	};

	open(iterate: () => any): GatedReader {
		const reader = new GatedReader(this);
		if (this.revoked || this.exhausted) return reader.attach(null);
		this.readers.add(reader);
		try {
			return reader.attach(iterate());
		} catch (error) {
			reader.end();
			throw error;
		}
	}

	/** For a stream that is its own iterator, as a generator is, or that is read once however it is consumed. */
	ownReader(iterate: () => any): GatedReader {
		return (this.#ownReader ??= this.open(iterate));
	}

	/**
	 * What the subscriber is given for the stream. A transport pipes a Node stream and passes on a web stream without
	 * iterating it, so each is replaced by a real one of its kind.
	 */
	get stream(): any {
		const { source } = this;
		if (source instanceof ReadableStream) {
			const reader = this.ownReader(() => openIterator(source));
			return iteratedBy(
				reader,
				new ReadableStream(
					{
						async pull(controller) {
							const { done, value } = await reader.next();
							if (done) controller.close();
							else controller.enqueue(value);
						},
						cancel: async (reason) => void (await reader.return(reason)),
					},
					{ highWaterMark: 0 }
				)
			);
		}
		if (isNodeStream(source)) {
			const reader = this.ownReader(() => openIterator(source));
			const { readableObjectMode: objectMode = true, readableHighWaterMark: highWaterMark = 1 } = source;
			return iteratedBy(reader, Readable.from(reader, { objectMode, highWaterMark }));
		}
		return this.#view();
	}

	#view(): any {
		const { source } = this;
		source.on?.('close', this.#onClose);
		// not a proxy of the stream itself, whose own frozen members a trap may not replace
		return new Proxy(Object.create(source), {
			get: (own, key) => {
				if (Object.hasOwn(own, key)) return own[key];
				const member = source[key];
				if (typeof member !== 'function' || key === 'constructor') return member;
				switch (key) {
					case Symbol.asyncIterator:
						return () => this.open(() => openIterator(source));
					case Symbol.iterator:
						return () => this.open(() => source[Symbol.iterator]());
					case 'next':
					case 'throw':
					case 'return':
						return (value: any) => this.ownReader(() => source)[key](value);
					case 'end':
					case 'close':
					case 'onDone':
						return (...args: any[]) => {
							// revoking released it
							if (this.revoked) return;
							this.finish();
							return member.apply(source, args);
						};
				}
				return member.bind(source);
			},
			// what a session keeps on its subscription (topic, qos) is not another subscriber's to see
			set: (own, key, value) =>
				Reflect.defineProperty(own, key, { value, writable: true, enumerable: true, configurable: true }),
		});
	}
}

/** Iterating `stream` itself waits for its pending read in return(), which `reader` does not. */
function iteratedBy(reader: GatedReader, stream: any): any {
	return Object.defineProperty(stream, Symbol.asyncIterator, { value: () => reader });
}

const DONE = Object.freeze({ value: undefined, done: true });

/** The iterator a subscriber reads through; it has the protocol of the one it reads, settled or async. */
class GatedReader implements StreamReader {
	readonly gate: StreamGate;
	declare iterator: AsyncIterator<any> | null | undefined;
	declare returned: boolean | undefined;
	declare throw: ((error: any) => any) | undefined;
	// a resolver per pending read, rather than a race with one promise that every read would add a reaction to
	readonly #pending = new Set<(step: any) => void>();

	constructor(gate: StreamGate) {
		this.gate = gate;
	}

	attach(iterator: any): this {
		this.iterator = iterator;
		if (typeof iterator?.throw === 'function') this.throw = (error) => this.#step('throw', error);
		const tag = iterator?.[Symbol.toStringTag];
		if (tag !== undefined) Object.defineProperty(this, Symbol.toStringTag, { value: tag });
		return this;
	}

	[Symbol.asyncIterator](): this {
		return this;
	}

	[Symbol.iterator](): this {
		return this;
	}

	next(value?: any): any {
		return this.#step('next', value);
	}

	#step(method: 'next' | 'throw', value: any): any {
		const iterator = this.iterator;
		if (this.gate.revoked || !iterator) return DONE;
		let step: any;
		try {
			step = iterator[method]!(value);
		} catch (error) {
			this.end();
			throw error;
		}
		if (typeof step?.then !== 'function') {
			this.#took(step);
			return step;
		}
		return new Promise((resolve, reject) => {
			this.#pending.add(resolve);
			// once ended, the pending read is already settled and what the stream does with it goes nowhere
			step.then(
				(settled: any) => {
					this.#pending.delete(resolve);
					this.#took(settled);
					resolve(settled);
				},
				(error: any) => {
					this.#pending.delete(resolve);
					this.end();
					reject(error);
				}
			);
		});
	}

	#took(step: any): void {
		if (Object(step) !== step || step.done) this.end();
		// revoked while it was pending, by a rule that did not return the iterator
		else if (this.gate.revoked && this.iterator) void this.#returnLate();
	}

	async #returnLate(): Promise<void> {
		try {
			await returnIterator(this.gate.source, this);
		} catch (error) {
			harperLogger.trace('A revoked subscription stream failed to end', error);
		}
	}

	/** Its consumer lets go of it. */
	return(value?: any): any {
		const step = { value, done: true };
		const iterator = this.iterator;
		if (this.gate.revoked || !iterator) return step;
		this.end();
		this.endPending();
		if (typeof iterator.return === 'function') return iterator.return(value);
		const releasing = releaseStream(this.gate.source, { iterator });
		return typeof releasing?.then === 'function' ? releasing.then(() => step) : step;
	}

	/** The read is over: the registration goes with the last one. */
	end(): void {
		this.iterator = null;
		const { gate } = this;
		if (!gate.readers.delete(this) || gate.readers.size > 0) return;
		gate.exhausted = true;
		gate.finish();
	}

	endPending(): void {
		for (const resolve of this.#pending) resolve(DONE);
		this.#pending.clear();
	}
}

/** Whether closing the stream stops it: a queue drops what it holds, ends its pending read and takes nothing more. */
function stopsWhenClosed(stream: any): boolean {
	return (
		stream instanceof IterableEventQueue &&
		stream[Symbol.asyncIterator] === IterableEventQueue.prototype[Symbol.asyncIterator]
	);
}

function isStream(value: any): boolean {
	return (
		typeof value[Symbol.asyncIterator] === 'function' ||
		// a generator, and not a collection
		(typeof value[Symbol.iterator] === 'function' && typeof value.next === 'function')
	);
}

export interface LiveResult {
	/** What to hand on in place of the resource's own result. */
	result: any;
	/** The stream in it, when closing that stops it. */
	queue?: IterableEventQueue;
	/** The gate on the stream in it otherwise. */
	gate?: StreamGate;
}

/**
 * Finds the stream that a `subscribe()` or `connect()` result delivers: the result itself or, over HTTP, the `body` or
 * `data` of a response-like one.
 */
export function gateResult(result: any): LiveResult {
	if (!result || typeof result !== 'object') return { result };
	if (stopsWhenClosed(result)) return { result, queue: result };
	if (isStream(result)) {
		const gate = new StreamGate(result);
		return { result: gate.stream, gate };
	}
	let carrier: 'body' | 'data';
	if (result.headers && result.body) carrier = 'body';
	else if (result.headers || typeof result.contentType === 'string') carrier = 'data';
	else return { result };
	const carried = gateResult(result[carrier]);
	if (!carried.gate) return { ...carried, result };
	return {
		result:
			result instanceof Response ? new Response(carried.result, result) : { ...result, [carrier]: carried.result },
		gate: carried.gate,
	};
}
