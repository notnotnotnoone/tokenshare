// One message per line. A line that grows past its limit ends the conversation, so a peer or a
// tool can't fill memory with one that never ends.

export class LineBuffer {
  #parts: Buffer[] = [];
  #size = 0;
  #ready: string[] = [];

  constructor(public maxBytes: number) {}

  /** Adds bytes as they arrive. Throws once an unfinished line is over the limit. */
  push(chunk: Uint8Array): void {
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      this.#add(rest.subarray(0, end));
      const line = Buffer.concat(this.#parts).toString("utf8").replace(/\r$/, "");
      this.#parts = [];
      this.#size = 0;
      if (line) this.#ready.push(line);
      rest = rest.subarray(end + 1);
    }
    if (rest.length) this.#add(Buffer.from(rest));
  }

  #add(part: Buffer): void {
    this.#size += part.length;
    if (this.#size > this.maxBytes) throw new Error("A message was too long.");
    this.#parts.push(part);
  }

  next(): string | undefined {
    const line = this.#ready.shift();
    if (line !== undefined && Buffer.byteLength(line, "utf8") > this.maxBytes) {
      throw new Error("A message was too long.");
    }
    return line;
  }
}

/** The lines of a stream such as a child process's output, as they arrive. */
export async function* readLines(source: AsyncIterable<Uint8Array>, maxBytes: number): AsyncGenerator<string> {
  const buffer = new LineBuffer(maxBytes);
  for await (const chunk of source) {
    buffer.push(chunk);
    for (let line = buffer.next(); line !== undefined; line = buffer.next()) yield line;
  }
}
