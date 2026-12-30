import { Readable } from 'node:stream';
import { IterableEventQueue } from '../resources/IterableEventQueue.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';

export interface StreamReader {
	/** Undefined while the iterator is being made, null once it ended or was returned. */
	iterator?: AsyncIterator<any> | null;
	/** Set once return() is called, so it is called at most once. */
	returned?: boolean;
}

/** On what is handed on in place of a resource's result: the hold to release in it. */
const HOLD = Symbol('hold');

/**
 * The one rule for letting go of a stream a resource returned. `reader` is the read to end; without one the stream was
 * never read. Best effort, and not to be awaited: a generator's return() waits for the read it is suspended at.
 */
export function releaseStream(stream: any, reader?: StreamReader): any {
	const hold: { release(): any } | undefined = stream[HOLD];
	if (hold) return hold.release();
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
	while (iterator instanceof GatedReader) iterator = iterator.iterator;
	return iterator;
}

function isNodeStream(stream: any): boolean {
	return typeof stream.pipe === 'function' && typeof stream.on === 'function';
}

function ignore() {}

function logLateFailure(error: unknown): void {
	harperLogger.trace('A released subscription stream failed to end', error);
}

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
				let over = true;
				try {
					const step = await reader.read();
					over = step.done;
					return step;
				} finally {
					if (over) reader.releaseLock();
				}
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
	// it listens for an error only once it is read, and then still reports an earlier one
	stream.on('error', ignore);
	const readable = stream[Symbol.asyncIterator] ? stream : new Readable({ objectMode: true }).wrap(stream);
	if (readable !== stream) readable.on('error', ignore);
	const iterator = readable[Symbol.asyncIterator]();
	return {
		next: () => iterator.next(),
		return: async (value: any) => {
			destroyNodeStream(stream);
			readable.destroy();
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
	source: any;
	/** Called once, when the subscriber can no longer be delivered to; dropped then, as a source may never settle. */
	onFinished: (() => void) | undefined;
	readonly #readers = new Set<GatedReader>();
	#lastReader: GatedReader | undefined;
	#ownReader: GatedReader | undefined;
	#emitter: any;
	#released = false;
	finished = false;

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
		if (this.finished) return;
		this.finished = true;
		for (const reader of this.#readers) reader.stop();
		this.#readers.clear();
		const onFinished = this.onFinished;
		this.onFinished = undefined;
		onFinished?.();
		try {
			this.#emitter?.removeListener('close', this.#onClose);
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

	// one that iterates the stream may have more to read
	readonly #onClose = (): void => {
		if (this.#readers.size === 0) this.finish();
	};

	#read(iterate: () => any, sync = false): GatedReader {
		const reader = new GatedReader(this, sync);
		if (this.finished) return reader;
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
		return this.#proxy(source);
	}

	#replace(stream: any, reader: GatedReader): any {
		const { source } = this;
		// what REST reads of an upstream response, and the mark of a body that a serializer made
		for (const key of ['headers', 'status', ...Object.getOwnPropertySymbols(source)])
			if (key in source && !(key in stream)) stream[key] = source[key];
		return Object.defineProperties(stream, {
			[HOLD]: { value: this },
			// its own iterator waits for its pending read in return()
			[Symbol.asyncIterator]: { value: () => reader },
		});
	}

	#proxy(source: any): any {
		// not a proxy of the stream itself, whose own frozen members a trap may not replace
		const view: any = new Proxy(Object.create(source), {
			get: (own, key) => {
				if (key === HOLD) return this;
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
					case 'destroy':
					case 'cancel':
						return (...args: any[]) => {
							if (this.#released) return;
							this.finish();
							return member.apply(source, args);
						};
					case 'map':
					case 'mapError':
						// a serializer reads what these return instead
						return (...args: any[]) => {
							const mapped = member.apply(source, args);
							return mapped && isStream(mapped) ? this.#proxy(mapped) : mapped;
						};
				}
				return (...args: any[]) => {
					if (args[0] === 'data' && (key === 'on' || key === 'addListener') && !this.#emitter && !this.finished) {
						this.#emitter = source;
						source.on('close', this.#onClose);
					}
					const returned = member.apply(source, args);
					return returned === source ? view : returned;
				};
			},
			// what a session keeps on its subscription (topic, qos) is not another subscriber's to see
			set: (own, key, value) =>
				Reflect.defineProperty(own, key, { value, writable: true, enumerable: true, configurable: true }),
		});
		return view;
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
		this.throw = typeof iterator?.throw === 'function' ? (error) => this.#step('throw', error) : undefined;
		Object.defineProperty(this, Symbol.toStringTag, { value: iterator?.[Symbol.toStringTag], configurable: true });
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
		let last: boolean | undefined;
		try {
			step = this.iterator![method]!(value);
			if (typeof step?.then !== 'function') last = isLast(step);
		} catch (error) {
			this.end();
			throw error;
		}
		if (last !== undefined) {
			// the call itself may have ended this read
			if (!this.open) return this.#settled(DONE);
			if (last) this.end();
			return step;
		}
		return new Promise((resolve, reject) => {
			if (this.open) this.#pending.add(resolve);
			else resolve(DONE);
			const failed = (error: any) => {
				this.#pending.delete(resolve);
				if (!this.open) return;
				reject(error);
				this.end();
			};
			// a native promise is itself here, and any other thenable is held to settling once
			Promise.resolve(step).then((settled: any) => {
				let last: boolean;
				try {
					last = isLast(settled);
				} catch (error) {
					return failed(error);
				}
				this.#pending.delete(resolve);
				if (!this.open) return void this.#returnLate(last);
				resolve(settled);
				if (last) this.end();
			}, failed);
		});
	}

	/** The gate finished during this read, by a rule that did not return the iterator. */
	async #returnLate(last: boolean): Promise<void> {
		if (last || !this.iterator) return;
		try {
			await returnIterator(this.#gate.source, this);
		} catch (error) {
			logLateFailure(error);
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

function isLast(step: any): boolean {
	return Object(step) !== step || Boolean(step.done);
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

/** A copy of a response-like result with another `body` or `data`. */
function withContent(result: any, carrier: 'body' | 'data', content: any): any {
	if (result instanceof Response) return new Response(content, result);
	// these can be accessors, as on another library's Response
	const { status, headers, contentType } = result;
	return { ...result, status, headers, contentType, [carrier]: content };
}

/** A hold on a body that is still a promise, as a listener may stream what it settles to. */
function holdPromised(promise: any): { result: Promise<any>; gate: StreamGate } {
	const gate = new StreamGate({});
	const result = promise.then(
		(body: any) => {
			const held = gateResult(body);
			if (gate.finished) {
				if (body) Promise.resolve(releaseStream(held.result)).catch(logLateFailure);
				return null;
			}
			gate.source = held.result;
			if (held.gate) held.gate.onFinished = () => gate.finish();
			else if (held.queue) held.queue.on('close', () => gate.finish());
			else gate.finish();
			return held.result;
		},
		(error: any) => {
			gate.finish();
			throw error;
		}
	);
	return { result, gate };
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
	const { headers, contentType } = result;
	// `data` with a content type can itself be the `data` of a response; one that writes its own head is left alone
	if ((!headers && typeof contentType !== 'string') || result.handlesHeaders || depth > 1) return { result };
	const carrier = headers && result.body ? 'body' : 'data';
	const content = result[carrier];
	// without headers, HTTP sends only this kind of `data` as a body, and serializes any other as a value
	if (!headers && typeof content?.[Symbol.asyncIterator] !== 'function' && typeof content?.next !== 'function')
		return { result };
	const held: ReturnType<typeof gateResult> =
		carrier === 'body' && typeof content.then === 'function' ? holdPromised(content) : gateResult(content, depth + 1);
	const { queue, gate } = held;
	if (!queue && !gate) return { result };
	const response = withContent(result, carrier, held.result);
	response[HOLD] = gate ?? { release: () => releaseStream(queue) };
	return { result: response, queue, gate };
}
