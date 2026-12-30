import { PassThrough, Readable } from 'node:stream';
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

/** Ends a queue. Its own end(), return() or close() may fail or leave it open, and only the base close() stops delivery. */
export function releaseQueue(queue: IterableEventQueue): any {
	try {
		return releaseStream(queue);
	} finally {
		if (!queue.closed) {
			try {
				IterableEventQueue.prototype.close.call(queue);
			} catch (error) {
				logLateFailure(error);
			}
		}
	}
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

/** Once per stream, as one that is returned again, or destroyed after it was read, comes here again. */
function ignoreErrors(stream: any): void {
	if (!stream.listeners?.('error').includes(ignore)) stream.on('error', ignore);
}

function destroyNodeStream(stream: any): any {
	// an error its teardown emits is uncaught if nothing is reading it
	ignoreErrors(stream);
	return stream.destroy?.();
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
	ignoreErrors(stream);
	let readable = stream;
	let start = ignore;
	if (!stream[Symbol.asyncIterator]) {
		readable = new PassThrough({ objectMode: true });
		ignoreErrors(readable);
		const fail = (error: any) => readable.destroy(error);
		stream.on('error', fail);
		readable.on('close', () => stream.removeListener?.('error', fail));
		// not Readable.wrap(), which only listens: being piped can be what starts such a stream
		start = () => {
			start = ignore;
			stream.pipe(readable);
		};
	}
	const iterator = readable[Symbol.asyncIterator]();
	return {
		next: () => {
			start();
			return iterator.next();
		},
		return: async (value: any) => {
			const destroying = destroyNodeStream(stream);
			if (readable !== stream) readable.destroy();
			await destroying;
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
	#onFinished: (() => void) | undefined;
	readonly #readers = new Set<GatedReader>();
	#lastReader: GatedReader | undefined;
	/** What was put on the stream's emitter for the subscriber, by [emitter, event, listener]. */
	#listeners: [any, string, any][] = [];
	#signal: AbortSignal | undefined;
	#released = false;
	finished = false;

	constructor(source: any) {
		this.source = source;
	}

	whenFinished(onFinished: () => void): void {
		if (this.finished) onFinished();
		else this.#onFinished = onFinished;
	}

	/** Lets go of the stream when the client's request is aborted, as one that waits may not see its reader leave. */
	endWith(signal: AbortSignal | undefined): void {
		if (typeof signal?.addEventListener !== 'function') return;
		if (signal.aborted) return this.#abandon();
		signal.addEventListener('abort', this.#abandon);
		this.#signal = signal;
	}

	readonly #abandon = (): void => {
		new Promise((resolve) => resolve(this.release())).catch(logLateFailure);
	};

	/** Stops delivery now; the stream's own release may finish later, or never. */
	readonly release = (): any => {
		if (this.#released) return;
		this.#released = true;
		const readers = this.#readers.size > 0 ? Array.from(this.#readers) : this.#lastReader ? [this.#lastReader] : [];
		this.finish();
		const releases: [any, GatedReader?][] = readers.map((reader) => [reader.source, reader]);
		// one that map() returned does not end what it was made from
		if (!readers.some((reader) => reader.source === this.source)) releases.push([this.source]);
		if (releases.length === 1) return releaseStream(...releases[0]);
		return Promise.all(releases.map(async (release) => releaseStream(...release)));
	};

	finish(): void {
		if (this.finished) return;
		this.finished = true;
		for (const reader of this.#readers) reader.stop();
		this.#readers.clear();
		// dropped, as a source that never settles keeps the gate
		const onFinished = this.#onFinished;
		this.#onFinished = undefined;
		onFinished?.();
		this.#signal?.removeEventListener('abort', this.#abandon);
		for (const [emitter, event, listener] of this.#listeners.splice(0)) {
			try {
				emitter.removeListener(event, listener);
			} catch (error) {
				harperLogger.trace('Could not stop listening to a subscription stream', error);
			}
		}
	}

	/** Returns whether that was the last read, which finishes the gate. */
	readEnded(reader: GatedReader): boolean {
		if (!this.#readers.delete(reader) || this.#readers.size > 0) return false;
		this.#lastReader = reader;
		this.finish();
		return true;
	}

	#listen(emitter: any, listener: any): void {
		if (this.#listeners.length === 0) {
			emitter.on('close', this.#onClose);
			this.#listeners.push([emitter, 'close', this.#onClose]);
		}
		this.#listeners.push([emitter, 'data', listener]);
	}

	// one that iterates the stream may have more to read
	readonly #onClose = (): void => {
		if (this.#readers.size === 0) this.finish();
	};

	#read(source: any, iterate: () => any, sync = false): GatedReader {
		const reader = new GatedReader(this, source, sync);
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

	/**
	 * What the subscriber is given for the stream. A transport pipes a Node stream and passes on a web stream without
	 * iterating it, so each is replaced by a real one of its kind, which reads no further ahead than it must.
	 */
	view(source: any = this.source): any {
		if (typeof source.then === 'function')
			return source.then((settled: any) => (this.finished ? null : isStream(settled) ? this.view(settled) : settled));
		if (source instanceof ReadableStream) {
			const reader = this.#read(source, () => openIterator(source));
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
			return this.#replace(source, stream, reader);
		}
		if (isNodeStream(source)) {
			const reader = this.#read(source, () => openIterator(source));
			const objectMode = source.readableObjectMode ?? true;
			return this.#replace(source, Readable.from(reader, { objectMode, highWaterMark: 0 }), reader);
		}
		return this.#proxy(source);
	}

	#replace(source: any, stream: any, reader: GatedReader): any {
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
		const contents: Record<string, any> = {};
		// for a stream that is its own iterator, as a generator is
		let ownReader: GatedReader | undefined;
		// not a proxy of the stream itself, whose own frozen members a trap may not replace
		const view: any = new Proxy(Object.create(source), {
			get: (own, key) => {
				if (key === HOLD) return this;
				if (Object.hasOwn(own, key)) return own[key];
				const member = source[key];
				// HTTP sends these of a result that has headers, though others iterate it
				if ((key === 'body' || key === 'data') && (isStream(member) || typeof member?.then === 'function'))
					return (contents[key] ??= this.view(member));
				if (typeof member !== 'function' || key === 'constructor') return member;
				switch (key) {
					case Symbol.asyncIterator:
						return () => this.#read(source, () => openIterator(source));
					case Symbol.iterator:
						return () => this.#read(source, () => source[Symbol.iterator](), true);
					case 'next':
					case 'throw':
					case 'return':
						return (value: any) => {
							ownReader ??= this.#read(source, () => source, typeof source[Symbol.asyncIterator] !== 'function');
							return (ownReader as any)[key](value);
						};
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
							return isStream(mapped) ? this.view(mapped) : mapped;
						};
				}
				return (...args: any[]) => {
					if (args[0] === 'data' && ADDS_LISTENER.has(key)) {
						if (this.finished) return view;
						this.#listen(source, args[1]);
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

const ADDS_LISTENER = new Set<string | symbol>(['on', 'addListener', 'once', 'prependListener', 'prependOnceListener']);
const DONE = Object.freeze({ value: undefined, done: true });

/** The iterator a subscriber reads through; it has the protocol of the one it reads, settled or async. */
class GatedReader implements StreamReader {
	readonly #gate: StreamGate;
	readonly #sync: boolean;
	readonly source: any;
	// a resolver per pending read, rather than a race with one promise that every read would add a reaction to
	readonly #pending = new Set<(step: any) => void>();
	/** Whether what the iterator yields may still be delivered. */
	open = false;
	declare iterator: AsyncIterator<any> | null | undefined;
	declare returned: boolean | undefined;

	constructor(gate: StreamGate, source: any, sync: boolean) {
		this.#gate = gate;
		this.#sync = sync;
		this.source = source;
		this.#describe(source);
	}

	attach(iterator: any): void {
		this.iterator = iterator;
		this.#describe(iterator);
	}

	#describe(iterator: any): void {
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

	throw(error: any): any {
		if (!this.open) return this.#settled(DONE);
		if (this.#pending.size === 0 && typeof this.iterator?.throw === 'function') return this.#step('throw', error);
		// what is destroyed while it reads, as a piped body is, has left; a generator would queue this behind that read
		new Promise((resolve) => resolve(this.return())).catch(logLateFailure);
		if (this.#sync) throw error;
		return Promise.reject(error);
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
			void this.#returnLate();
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
				void this.#returnLate();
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
				if (!this.open) return last ? undefined : void this.#returnLate();
				resolve(settled);
				if (last) this.end();
			}, failed);
		});
	}

	/**
	 * For a read that failed, as an iterator may clean up only in its return(), and for one that the gate finished
	 * during, by a rule that did not return the iterator.
	 */
	async #returnLate(): Promise<void> {
		if (!this.iterator) return;
		try {
			await returnIterator(this.source, this);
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
	if (!value || typeof value !== 'object') return false;
	if (typeof value[Symbol.asyncIterator] === 'function' || isNodeStream(value)) return true;
	// an iterable that is not simply held in memory can be as long-lived
	const held = Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof Map || value instanceof Set;
	return typeof value[Symbol.iterator] === 'function' && !held;
}

function withContent(result: any, carrier: 'body' | 'data', content: any): any {
	if (result instanceof Response) return new Response(content, result);
	// these can be accessors, as on another library's Response
	const { status, headers, contentType } = result;
	// a body that is read through a gate does not write the response's head itself
	return { ...result, status, headers, contentType, handlesHeaders: undefined, [carrier]: content };
}

const queueHold = (queue: IterableEventQueue) => ({ release: () => releaseQueue(queue) });

/**
 * A hold on a body that is still a promise, as a listener may stream what it settles to. It may never settle, so what is
 * handed on settles, with no body, once its subscriber is gone.
 */
function holdPromised(promise: any): { result: Promise<any>; gate: StreamGate } {
	const { promise: result, resolve, reject } = Promise.withResolvers<any>();
	const gate = new StreamGate({ [HOLD]: { release: () => resolve(null) } });
	const finish = () => gate.finish();
	const settled = (body: any) => {
		const { result, queue, gate: inner } = gateResult(body);
		const hold = inner ?? (queue && queueHold(queue));
		if (gate.finished) return hold?.release();
		gate.source = { [HOLD]: hold };
		if (inner) inner.whenFinished(finish);
		else if (queue && !queue.closed) queue.prependListener('close', finish);
		else finish();
		resolve(result);
	};
	Promise.resolve(promise)
		.then(settled)
		.catch((error) => {
			if (gate.finished) logLateFailure(error);
			finish();
			reject(error);
		});
	// what reads the body reports this; a response that is refused is read by nothing
	result.catch(ignore);
	Object.assign(result, { [HOLD]: gate });
	return { result, gate };
}

/** Whether HTTP sends something other than what the result yields, which closing the result does not stop. */
export function carriesContent(result: any): boolean {
	if (result.headers) return Boolean(result.body || result.data);
	return typeof result.contentType === 'string' && isStream(result.data);
}

/**
 * Finds the stream that a `subscribe()` or `connect()` result delivers: the result itself or, over HTTP, the `body` or
 * `data` of a response-like one. Returns the `queue` if closing it stops it and otherwise the `gate` on the stream, with
 * the `result` to hand on in place of the resource's own.
 */
export function gateResult(result: any, depth = 0): { result: any; queue?: IterableEventQueue; gate?: StreamGate } {
	if (!result || typeof result !== 'object') return { result };
	if (stopsWhenClosed(result) && !carriesContent(result)) return { result, queue: result };
	if (isStream(result)) {
		const gate = new StreamGate(result);
		return { result: gate.view(), gate };
	}
	const { headers, contentType } = result;
	// `data` with a content type can itself be the `data` of a response
	if ((!headers && typeof contentType !== 'string') || depth > 1) return { result };
	const body = headers && result.body;
	const carrier = body ? 'body' : 'data';
	const content = body || result.data;
	// without headers, HTTP sends only this kind of `data` as a body, and serializes any other as a value
	if (!headers && typeof content?.[Symbol.asyncIterator] !== 'function' && typeof content?.next !== 'function')
		return { result };
	const held: ReturnType<typeof gateResult> =
		carrier === 'body' && typeof content.then === 'function' ? holdPromised(content) : gateResult(content, depth + 1);
	const { queue, gate } = held;
	if (!queue && !gate) return { result };
	const response = withContent(result, carrier, held.result);
	response[HOLD] = gate ?? queueHold(queue!);
	return { result: response, queue, gate };
}
