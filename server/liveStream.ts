import { Readable } from 'node:stream';
import { IterableEventQueue } from '../resources/IterableEventQueue.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';

export interface StreamReader {
	/** Undefined while the iterator is being made, null once it ended or was returned. */
	iterator?: AsyncIterator<any> | null;
	/** Set once return() is called, so it is called at most once. */
	returned?: boolean;
}

const GATE = Symbol('gate');

/**
 * The one rule for letting go of a stream a resource returned. `reader` is the read to end; without one the stream was
 * never read. Best effort, and not to be awaited: a generator's return() waits for the read it is suspended at.
 */
export function releaseStream(stream: any, reader?: StreamReader): any {
	const gate: StreamGate | undefined = stream[GATE];
	if (gate) return gate.release();
	// a Node stream's iterator waits the same way, and a Duplex's end() ends only what is written to it
	if (isNodeStream(stream) && typeof stream.destroy === 'function') return destroyNodeStream(stream);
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

/** The resource's own iterator behind one that Harper reads: a gate's has a return() whether or not that does. */
export function sourceIterator(iterator: any): any {
	return iterator instanceof GatedReader ? iterator.iterator : iterator;
}

function isNodeStream(stream: any): boolean {
	return typeof stream.pipe === 'function' && typeof stream.on === 'function';
}

function ignore() {}

function destroyNodeStream(stream: any): void {
	// an error its teardown emits is uncaught if nothing is reading it
	stream.on('error', ignore);
	stream.destroy?.();
}

function openIterator(stream: any): any {
	// the iterators of these two wait for the pending read in return(), so they are read with one that does not
	if (stream instanceof ReadableStream) {
		const reader = stream.getReader();
		return {
			next: async () => {
				const step = await reader.read();
				if (step.done) reader.releaseLock();
				return step;
			},
			return: async (value: any) => {
				const cancelling = reader.cancel(value);
				reader.releaseLock();
				await cancelling;
				return { value, done: true };
			},
		};
	}
	if (!isNodeStream(stream)) return stream[Symbol.asyncIterator]();
	const readable = stream[Symbol.asyncIterator] ? stream : new Readable({ objectMode: true }).wrap(stream);
	const iterator = readable[Symbol.asyncIterator]();
	return {
		next: () => iterator.next(),
		return: async (value: any) => {
			destroyNodeStream(stream);
			return { value, done: true };
		},
	};
}

/**
 * One subscriber's hold on a stream that can not be relied on to stop when told to: an async generator's return() waits
 * for its pending read, and the value that read yields would still be delivered. The subscriber reads through the gate
 * instead, so finishing it stops delivery whatever the stream does. The cutoff is that read: a message already taken,
 * which is being encoded or waits for the socket, may still be sent, as one from a table subscription may.
 */
class StreamGate {
	readonly source: any;
	/** Called once, when the subscriber can no longer be delivered to; dropped then, as a source may never settle. */
	onFinished: (() => void) | undefined;
	readonly #readers = new Set<GatedReader>();
	#lastReader: GatedReader | undefined;
	#ownReader: GatedReader | undefined;
	#finished = false;
	#released = false;

	constructor(source: any) {
		this.source = source;
	}

	/** Stops delivery now; the stream's own release may finish later, or never. */
	readonly release = (): any => {
		if (this.#released) return;
		this.#released = true;
		const readers = this.#readers.size > 0 ? Array.from(this.#readers) : [this.#lastReader];
		this.finish();
		if (readers.length === 1) return releaseStream(this.source, readers[0]);
		return Promise.all(readers.map(async (reader) => releaseStream(this.source, reader)));
	};

	/** Settles every pending read, and lets no other begin. */
	finish(): void {
		if (this.#finished) return;
		this.#finished = true;
		for (const reader of this.#readers) reader.stop();
		this.#readers.clear();
		const onFinished = this.onFinished;
		this.onFinished = undefined;
		onFinished?.();
		try {
			this.source.removeListener?.('close', this.#onClose);
		} catch (error) {
			harperLogger.trace('Could not stop listening to a subscription stream', error);
		}
	}

	/** Returns whether that was the last read, which finishes the gate. */
	readEnded(reader: GatedReader): boolean {
		if (!this.#readers.delete(reader) || this.#readers.size > 0) return false;
		this.#lastReader = reader;
		this.finish();
		return true;
	}

	// ends the hold of a subscriber that takes the stream's events; one that iterates it may have more to read
	readonly #onClose = (): void => {
		if (this.#readers.size === 0 && this.source.listenerCount?.('data') > 0) this.finish();
	};

	#read(iterate: () => any, sync = false): GatedReader {
		const reader = new GatedReader(this, sync);
		if (this.#finished) return reader;
		this.#readers.add(reader);
		reader.open = true;
		try {
			reader.attach(iterate());
		} catch (error) {
			reader.end();
			throw error;
		}
		return reader;
	}

	/** For a stream that is its own iterator, as a generator is, or that is read once however it is consumed. */
	#readOnce(iterate: () => any, sync?: boolean): GatedReader {
		return (this.#ownReader ??= this.#read(iterate, sync));
	}

	/**
	 * What the subscriber is given for the stream. A transport pipes a Node stream and passes on a web stream without
	 * iterating it, so each is replaced by a real one of its kind, which reads no further ahead than it must.
	 */
	view(): any {
		const { source } = this;
		if (source instanceof ReadableStream) {
			const reader = this.#readOnce(() => openIterator(source));
			const stream = new ReadableStream(
				{
					async pull(controller) {
						const { done, value } = await reader.next();
						if (done) controller.close();
						else controller.enqueue(value);
					},
					cancel: async (reason) => void (await reader.return(reason)),
				},
				{ highWaterMark: 0 }
			);
			return this.#replace(stream, reader);
		}
		if (isNodeStream(source)) {
			const reader = this.#readOnce(() => openIterator(source));
			const objectMode = source.readableObjectMode ?? true;
			return this.#replace(Readable.from(reader, { objectMode, highWaterMark: 0 }), reader);
		}
		return this.#proxy();
	}

	#replace(stream: any, reader: GatedReader): any {
		return Object.defineProperties(stream, {
			[GATE]: { value: this },
			// its own iterator waits for its pending read in return()
			[Symbol.asyncIterator]: { value: () => reader },
		});
	}

	#proxy(): any {
		const { source } = this;
		source.on?.('close', this.#onClose);
		// not a proxy of the stream itself, whose own frozen members a trap may not replace
		return new Proxy(Object.create(source), {
			get: (own, key) => {
				if (key === GATE) return this;
				if (Object.hasOwn(own, key)) return own[key];
				const member = source[key];
				if (typeof member !== 'function' || key === 'constructor') return member;
				switch (key) {
					case Symbol.asyncIterator:
						return () => this.#read(() => openIterator(source));
					case Symbol.iterator:
						return () => this.#read(() => source[Symbol.iterator](), true);
					case 'next':
					case 'throw':
					case 'return':
						return (value: any) =>
							(this.#readOnce(() => source, typeof source[Symbol.asyncIterator] !== 'function') as any)[key](value);
					case 'end':
					case 'close':
					case 'onDone':
						return (...args: any[]) => {
							if (this.#released) return;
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

const DONE = Object.freeze({ value: undefined, done: true });

/** The iterator a subscriber reads through; it has the protocol of the one it reads, settled or async. */
class GatedReader implements StreamReader {
	readonly #gate: StreamGate;
	readonly #sync: boolean;
	// a resolver per pending read, rather than a race with one promise that every read would add a reaction to
	readonly #pending = new Set<(step: any) => void>();
	/** Whether what the iterator yields may still be delivered. */
	open = false;
	declare iterator: AsyncIterator<any> | null | undefined;
	declare returned: boolean | undefined;
	declare throw: ((error: any) => any) | undefined;

	constructor(gate: StreamGate, sync: boolean) {
		this.#gate = gate;
		this.#sync = sync;
		this.#describe(gate.source);
	}

	attach(iterator: any): void {
		this.iterator = iterator;
		this.#describe(iterator);
	}

	#describe(iterator: any): void {
		if (typeof iterator?.throw === 'function') this.throw = (error) => this.#step('throw', error);
		const tag = iterator?.[Symbol.toStringTag];
		if (tag !== undefined) Object.defineProperty(this, Symbol.toStringTag, { value: tag, configurable: true });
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

	#settled(step: any): any {
		return this.#sync ? step : Promise.resolve(step);
	}

	#step(method: 'next' | 'throw', value: any): any {
		if (!this.open) return this.#settled(DONE);
		let step: any;
		try {
			step = this.iterator![method]!(value);
		} catch (error) {
			this.end();
			throw error;
		}
		if (typeof step?.then !== 'function') {
			// the call itself may have ended this read
			if (!this.open) return this.#settled(DONE);
			if (Object(step) !== step || step.done) this.end();
			return step;
		}
		return new Promise((resolve, reject) => {
			if (this.open) this.#pending.add(resolve);
			else resolve(DONE);
			step.then(
				(settled: any) => {
					this.#pending.delete(resolve);
					if (!this.open) return this.#returnLate(settled);
					resolve(settled);
					if (Object(settled) !== settled || settled.done) this.end();
				},
				(error: any) => {
					this.#pending.delete(resolve);
					if (!this.open) return;
					reject(error);
					this.end();
				}
			);
		});
	}

	/** The gate finished during this read, by a rule that did not return the iterator. */
	async #returnLate(step: any): Promise<void> {
		if (step?.done || !this.iterator) return;
		try {
			await returnIterator(this.#gate.source, this);
		} catch (error) {
			harperLogger.trace('A released subscription stream failed to end', error);
		}
	}

	return(value?: any): any {
		const step = { value, done: true };
		if (!this.open) return this.#settled(step);
		const iterator = this.iterator;
		if (typeof iterator?.return === 'function') {
			this.returned = true;
			this.end();
			return iterator.return(value);
		}
		// what is left to call would end the stream's other reads too
		const releasing = this.end() ? this.#gate.release() : undefined;
		return typeof releasing?.then === 'function' ? releasing.then(() => step) : this.#settled(step);
	}

	/** Returns whether it was the gate's last read. */
	end(): boolean {
		this.iterator = null;
		this.stop();
		return this.#gate.readEnded(this);
	}

	stop(): void {
		this.open = false;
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
	if (typeof value[Symbol.asyncIterator] === 'function' || isNodeStream(value)) return true;
	// an iterable that is not simply held in memory can be as long-lived
	const held = Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof Map || value instanceof Set;
	return typeof value[Symbol.iterator] === 'function' && !held;
}

/**
 * Finds the stream that a `subscribe()` or `connect()` result delivers: the result itself or, over HTTP, the `body` or
 * `data` of a response-like one. Returns the `queue` if closing it stops it and otherwise the `gate` on the stream, with
 * the `result` to hand on in place of the resource's own.
 */
export function gateResult(result: any, depth = 0): { result: any; queue?: IterableEventQueue; gate?: StreamGate } {
	if (!result || typeof result !== 'object') return { result };
	if (stopsWhenClosed(result)) return { result, queue: result };
	if (isStream(result)) {
		const gate = new StreamGate(result);
		return { result: gate.view(), gate };
	}
	const { status, headers, contentType } = result;
	// a body that writes its own head is not read; and `data` with a content type can itself be the `data` of a response
	if ((!headers && typeof contentType !== 'string') || result.handlesHeaders || depth > 1) return { result };
	const carrier = headers && result.body ? 'body' : 'data';
	const carried = gateResult(result[carrier], depth + 1);
	if (!carried.gate) return { ...carried, result };
	return {
		result:
			result instanceof Response
				? new Response(carried.result, result)
				: // these can be accessors, as on another library's Response
					{ ...result, status, headers, contentType, [carrier]: carried.result },
		gate: carried.gate,
	};
}
