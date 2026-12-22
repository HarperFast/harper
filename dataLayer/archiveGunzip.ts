import { Duplex, PassThrough } from 'node:stream';
import { createGunzip } from 'node:zlib';

/**
 * Inflates a gzip stream and passes anything else through, told apart by the gzip magic number: the two
 * forms `get_backup` writes. Native streams only: `pipeline` waits forever on a legacy stream destroyed by
 * a premature close once the last of its input is buffered, because that stream never records the error.
 */
export class ArchiveGunzip extends Duplex {
	#firstByte: number | undefined;
	#decoder: Duplex | undefined;

	#withFirstByte(chunk: Buffer): Buffer {
		return this.#firstByte === undefined ? chunk : Buffer.concat([Buffer.of(this.#firstByte), chunk]);
	}

	#startDecoder(head: Buffer): Duplex {
		const decoder = head[0] === 0x1f && head[1] === 0x8b ? createGunzip() : new PassThrough();
		decoder.on('data', (chunk) => {
			if (!this.push(chunk)) decoder.pause();
		});
		decoder.on('end', () => this.push(null));
		// never removed: zlib can report a failure after this stream is destroyed
		decoder.on('error', (error) => this.destroy(error));
		this.#decoder = decoder;
		return decoder;
	}

	override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
		if (this.#decoder) {
			this.#decoder.write(chunk, callback);
			return;
		}
		const head = this.#withFirstByte(chunk);
		if (head.length < 2) {
			this.#firstByte = head[0];
			callback();
		} else this.#startDecoder(head).write(head, callback);
	}

	override _final(callback: (error?: Error | null) => void) {
		if (this.#decoder) {
			this.#decoder.end(callback);
			return;
		}
		const head = this.#withFirstByte(Buffer.alloc(0));
		this.#startDecoder(head).end(head, callback);
	}

	override _read() {
		this.#decoder?.resume();
	}

	override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
		this.#decoder?.destroy();
		callback(error);
	}
}
