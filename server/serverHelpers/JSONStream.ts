import { Readable } from 'stream';
import * as harperLogger from '../../utility/logging/harper_logger.ts';
import { when } from '../../utility/when.ts';
import { CHECKS_BUDGET, EventLoopBudget, observePending } from '../../utility/eventLoopBudget.ts';
import JSONbig from 'json-bigint-fixes';
const JSONbigint = JSONbig({ useNativeBigInt: true });
const BUFFER_SIZE = 10000;
// an iterator step that rejected: the serializer resumes at once to throw it, whatever the backpressure
const STEP_FAILED = Symbol('iterator step failed');
const BIGINT_SERIALIZATION = { message: 'Cannot serialize BigInt to JSON' };
(BigInt.prototype as any).toJSON = function () {
	throw BIGINT_SERIALIZATION;
};
const { errorToString } = harperLogger;
function streamError(error) {
	const record: { error: string; replicationUnconfirmed?: true; retryable?: false } = { error: errorToString(error) };
	try {
		if (error?.replicationUnconfirmed === true) {
			record.replicationUnconfirmed = true;
			record.retryable = false;
		} else if (error?.retryable === false) record.retryable = false;
	} catch {}
	return record;
}

export function streamAsJSON(value) {
	return new JSONStream({ value });
}
// a readable stream for serializing a set of variables to a JSON stream
class JSONStream extends Readable {
	buffer: (string | Buffer)[];
	bufferSize: number;
	jsonIterator: Iterator<string | Buffer | Promise<unknown>> | AsyncIterator<string | Buffer>;
	activeIterators: (Iterator<any> | AsyncIterator<any>)[];
	_amReading?: boolean;
	readRequested?: boolean;
	done?: boolean;
	failed?: boolean;
	failure?: Error;
	budget?: EventLoopBudget;
	pendingPause?: Promise<void>;

	constructor(options) {
		// Calls the stream.Readable(options) constructor
		super(options);
		this.buffer = [];
		this.bufferSize = 0;
		this.jsonIterator = this.serialize(options.value, true);
		this.activeIterators = [];
	}

	*serialize(
		object: any,
		_topLevel?: boolean
	): Generator<string | Buffer | Promise<unknown>, string | Buffer | void, unknown> {
		// using a generator to serialize JSON for convenience of recursive pause and resume functionality
		// serialize a value to an iterator that can be consumed by streaming API
		if (object && typeof object === 'object') {
			const hasAsyncIterator = object[Symbol.asyncIterator];
			const hasIterator = object[Symbol.iterator];
			if ((hasIterator || hasAsyncIterator) && !object.then) {
				yield '[';
				let first = true;
				if ((hasAsyncIterator || hasIterator) && !(object instanceof Array)) {
					const iterator = hasAsyncIterator ? object[Symbol.asyncIterator]() : object[Symbol.iterator]();
					const checkedSource = Boolean(object[CHECKS_BUDGET]);
					this.activeIterators.push(iterator);
					let iteratorResult;
					let stepDone;
					let row;
					let failed = false;
					let failure;
					// each field read once; a full readable can hold a row back, and a promise row must not reject unobserved
					const takeRow = (result) => {
						stepDone = result.done;
						if (stepDone) return;
						row = result.value;
						observePending(row);
					};
					while (true) {
						let asyncStep = false;
						try {
							iteratorResult = iterator.next();
							if (iteratorResult.then) {
								asyncStep = true;
								yield iteratorResult.then(
									(result) => {
										// don't send anything here, assign the iteratorResult and continue
										// with the serialization loop
										iteratorResult = result;
										if (!this.destroyed) takeRow(result);
										return ''; // return nothing now and serialization will continue below
									},
									(error) => {
										failed = true;
										failure = error;
										return STEP_FAILED;
									}
								);
							}
						} catch (error) {
							failed = true;
							failure = error;
						}
						if (failed) {
							this.untrackIterator(iterator);
							// thrown rather than yielded, so backpressure cannot stall between the element and the failure
							throw new StreamFailure(failure, (first ? '' : ',') + stringify(streamError(failure)));
						}
						// outside the step's try: a throwing field fails the stream with the iterator still tracked for cleanup
						if (!asyncStep) takeRow(iteratorResult);
						if (stepDone) {
							this.untrackIterator(iterator);
							yield ']';
							return;
						} else {
							if (first) {
								first = false;
							} else {
								yield ',';
							}
							yield* this.serialize(row);
							if (!checkedSource) {
								const pause = (this.budget ??= new EventLoopBudget()).pause();
								if (pause) yield (this.pendingPause = pause);
							}
						}
					}
				}
				for (const element of object) {
					if (first) first = false;
					else {
						yield ',';
					}
					yield* this.serialize(element);
					const pause = (this.budget ??= new EventLoopBudget()).pause();
					if (pause) yield (this.pendingPause = pause);
				}
				yield ']';
				return;
			}
			if (typeof object.then === 'function') {
				let promise;
				try {
					promise = object.then((object) => this.serialize(object));
				} catch (error) {
					throw elementFailure(error);
				}
				yield promise;
			} else {
				let json;
				try {
					json = stringify(object);
				} catch (error) {
					throw elementFailure(error);
				}
				yield json;
			}
		} else {
			yield stringify(object);
		}
	}

	_read() {
		if (this.failed) return;
		if (this._amReading) {
			// Node calls _read once per demand, so one that arrives mid-read is replayed when the read ends
			this.readRequested = true;
			return;
		}
		this._amReading = true;
		if (this.done) {
			return this.push(null);
		}
		when(
			this.readIterator(this.jsonIterator),
			(done) => {
				if (done) {
					this.done = true;
					this.push(null);
				} else {
					this._amReading = false;
					if (this.readRequested && !this.destroyed) {
						this.readRequested = false;
						this._read();
					}
				}
			},
			(error) => this.fail(error)
		);
	}

	fail(error: unknown) {
		if (this.failed || this.destroyed) return;
		this.failed = true;
		if (error instanceof StreamFailure) {
			this.buffer.push(error.diagnostic);
			this.bufferSize += error.diagnostic.length;
			error = error.error;
		}
		this.failure = (error || new Error('JSON stream failed')) as Error;
		if (this.bufferSize > 0) this.flush();
		// destroy() discards unread data; a consumer that is not applying backpressure takes the diagnostic first
		setImmediate(() => this.destroy(this.failure));
	}

	untrackIterator(iterator: Iterator<any> | AsyncIterator<any>) {
		const activeIndex = this.activeIterators.indexOf(iterator);
		if (activeIndex >= 0) this.activeIterators.splice(activeIndex, 1);
	}

	push(content) {
		if (content === null || content instanceof Buffer) {
			if (this.bufferSize > 0) this.flush();
			this.readRequested = false;
			return super.push(content);
		}
		this.bufferSize += content.length || content.toString().length;
		this.buffer.push(content);
		if (this.bufferSize > BUFFER_SIZE) {
			return this.flush();
		}
		return true;
	}

	flush() {
		// a push answers any demand recorded before it, and a _read it triggers records demand afresh
		this.readRequested = false;
		const pushResult = super.push(this.buffer.join(''));
		this.buffer = [];
		this.bufferSize = 0;
		return pushResult;
	}

	readIterator(iterator) {
		try {
			if (!iterator || typeof iterator.next !== 'function') {
				console.error('DEBUG iterator is not valid:', typeof iterator, iterator);
			}
			// eventually we should be able to just put this around iterator.next()
			let nextString;
			if (iterator.childIterator) {
				// resuming in a child iterator
				return when(this.readIterator(iterator.childIterator), (done) => {
					if (done) {
						iterator.childIterator = null;
						// continue on with the current iterator
						return this.readIterator(iterator);
					}
				});
			}
			do {
				const stepReturn = iterator.next();
				if (stepReturn.done) {
					return true;
				}
				nextString = stepReturn.value;
				if (nextString == null) {
					nextString = 'null';
				} else {
					if (nextString === this.pendingPause) {
						this.pendingPause = undefined;
						if (this.bufferSize > 0 && !this.flush()) return false;
						return nextString.then(() => (this.destroyed ? false : this.readIterator(iterator)));
					}
					if (nextString.then) {
						const canPushMore = this.flush();
						// an iterator step never rejects, so a rejection here is an element's: a promise row or a deferred stringify
						return Promise.resolve(nextString).then((resolved) => {
							// destroy() has already closed the iterators this would pull from
							if (this.destroyed) return false;
							if (resolved === STEP_FAILED) return this.readIterator(iterator);
							if (resolved && typeof resolved.return === 'function') iterator.childIterator = resolved;
							else if (!this.push(resolved + '')) return false;
							if (!canPushMore && !this.readRequested) return false;
							this.readRequested = false;
							return this.readIterator(iterator);
						}, rethrowElementFailure);
					}
					if (typeof nextString.return === 'function') {
						iterator.childIterator = nextString;
						return this.readIterator(iterator);
					}
				}
			} while (this.push(nextString));
		} catch (error) {
			this.fail(error);
			return false;
		}
	}

	_destroy(error, callback) {
		if (this.activeIterators.length > 0) {
			// throw(error) hands the error back when the iterator does not handle it; that is not a cleanup failure
			const onCleanupError = (cleanupError) => {
				if (cleanupError !== error) harperLogger.warn('Error closing a streamed iterator', cleanupError);
			};
			for (const iterator of this.activeIterators) {
				try {
					const result = error && !this.failed && iterator.throw ? iterator.throw(error) : iterator.return?.();
					(result as any)?.then?.(null, onCleanupError);
				} catch (cleanupError) {
					onCleanupError(cleanupError);
				}
			}
		}
		callback(this.failure ?? error);
	}
}

class StreamFailure {
	error: unknown;
	diagnostic: string;
	constructor(error: unknown, diagnostic: string) {
		this.error = error;
		this.diagnostic = diagnostic;
	}
}

// the element's comma is already written, so its diagnostic takes the element's place
function elementFailure(error: unknown) {
	return new StreamFailure(error, stringify(streamError(error)));
}

function rethrowElementFailure(error: unknown): never {
	throw elementFailure(error);
}

export function stringify(value) {
	try {
		return JSON.stringify(value) ?? 'null';
	} catch (error) {
		if (error === BIGINT_SERIALIZATION) {
			return jsStringify(value);
		}
		if (error.resolution) {
			return error.resolution.then(() => stringify(value));
		}
		throw error;
	}
}

function jsStringify(value) {
	const type = typeof value;
	if (type === 'object') {
		if (value === null) return 'null';
		if (value.toJSON) value = value.toJSON();
		let str;
		if (Array.isArray(value)) {
			str = '[';
			for (let i = 0; i < value.length; i++) {
				if (i > 0) str += ',';
				// we continue to use jsStringify assuming that if one element has a BigInt, they all do
				str += jsStringify(value[i]);
			}
			return str + ']';
		} else {
			str = '{';
			let first = true;
			for (const key in value) {
				if (first) first = false;
				else str += ',';
				// we assume probably only one element has a BigInt, so we can use stringify for the rest
				str += JSON.stringify(key) + ':' + stringify(value[key]);
			}
			return str + '}';
		}
	} else if (type === 'string') {
		return JSON.stringify(value);
	} else if (type === 'undefined') {
		return 'null';
	}
	return value.toString(); // this handles bigint, number, boolean, undefined, symbol
}
const HAS_BIG_NUMBER = /[[,:]\s*-?\d{16,}/;
export function parse(json) {
	if (!(json?.length > 0)) return null; // empty string or null
	if (typeof json !== 'string') json = json.toString(); // make sure we just do this once
	// we use JSONbig if there is a big number in the JSON, otherwise we use the native JSON parser
	// because JSONbig is much slower (about 4x slower)
	if (!HAS_BIG_NUMBER.test(json)) return JSON.parse(json);
	try {
		return JSONbigint.parse(json);
	} catch (error) {
		// JSONbig throws a plain object that also holds the whole text
		throw error instanceof Error ? error : new SyntaxError(error.message);
	}
}
