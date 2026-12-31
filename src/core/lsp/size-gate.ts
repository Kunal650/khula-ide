import { Transform, type TransformCallback } from "node:stream";

const MAX_HEADER = 8 * 1024;

/**
 * Passes a server's output on, but fails as soon as a message announces more than
 * `max` bytes, or when what comes is not a message at all. The library behind it
 * would go on collecting without end.
 */
export class SizeGate extends Transform {
  readonly #max: number;
  #header = "";
  /** Bytes of the current message that are still to come. */
  #left = 0;

  constructor(max: number) {
    super();
    this.#max = max;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    let at = 0;
    while (at < chunk.length) {
      if (this.#left > 0) {
        const taken = Math.min(this.#left, chunk.length - at);
        this.#left -= taken;
        at += taken;
        continue;
      }
      // Headers are short, so going through them one byte at a time is fine.
      this.#header += String.fromCharCode(chunk[at++]!);
      if (this.#header.endsWith("\r\n\r\n")) {
        const length = Number(/^content-length: *(\d{1,15}) *$/im.exec(this.#header)?.[1] ?? NaN);
        if (Number.isNaN(length)) return done(new Error("The server sent a message without a length."));
        if (length > this.#max) return done(new Error("The server sent a message that is too large."));
        this.#header = "";
        this.#left = length;
      } else if (this.#header.length > MAX_HEADER) {
        return done(new Error("The server sent something that is not a message."));
      }
    }
    done(null, chunk);
  }
}
