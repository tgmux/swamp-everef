/**
 * Decoding EVE Ref's files: bzip2 (a port of seek-bzip, in `bzip2.ts`), tar
 * (ustar members, regular files only) and CSV (RFC 4180: quoted fields,
 * doubled quotes, newlines inside quotes).
 *
 * Everything works in memory with explicit size caps, so a corrupt or hostile
 * file fails with an error instead of exhausting memory.
 *
 * @module
 */
import { Bzip2Error, decodeBzip2 } from "./bzip2.ts";

/** A file inside a tar archive. */
export interface TarMember {
  /** Path inside the archive. */
  name: string;
  /** Contents (a view into the archive's bytes). */
  data: Uint8Array;
}

/** The decoded output was larger than allowed. */
export class TooLargeError extends Error {
  /** Create the error. */
  constructor(what: string, limit: number) {
    super(
      `${what}: decoded size is over the ${limit}-byte limit (the global argument maxDecodedMB; for the file method, maxBytes)`,
    );
    this.name = "TooLargeError";
  }
}

/** Collects decoded bytes into 1 MiB chunks and enforces a size cap. */
class ChunkSink {
  readonly #onChunk: (chunk: Uint8Array) => void;
  readonly #limit: number;
  readonly #what: string;
  #buf = new Uint8Array(1 << 20);
  #pos = 0;
  total = 0;

  constructor(onChunk: (c: Uint8Array) => void, limit: number, what: string) {
    this.#onChunk = onChunk;
    this.#limit = limit;
    this.#what = what;
  }

  writeByte(byte: number): void {
    if (this.#pos === this.#buf.length) this.flush();
    this.#buf[this.#pos++] = byte;
    if (++this.total > this.#limit) {
      throw new TooLargeError(this.#what, this.#limit);
    }
  }

  flush(): void {
    if (this.#pos === 0) return;
    this.#onChunk(this.#buf.slice(0, this.#pos));
    this.#pos = 0;
  }
}

/**
 * Decode bzip2 data (one or several concatenated streams), handing the output
 * to `onChunk` in pieces of up to 1 MiB, so large files need not be held whole.
 * Throws {@link TooLargeError} past `limit` decoded bytes; errors thrown by
 * `onChunk` pass through unchanged.
 */
export function bunzip2Chunks(
  data: Uint8Array,
  onChunk: (chunk: Uint8Array) => void,
  limit: number,
  what = "bzip2 data",
): number {
  const sink = new ChunkSink(onChunk, limit, what);
  try {
    decodeBzip2(data, sink);
  } catch (err) {
    if (err instanceof Bzip2Error) {
      throw new Error(
        `${what}: ${
          err.message.startsWith("not bzip2") ? "" : "corrupt bzip2 data: "
        }${err.message}`,
      );
    }
    throw err;
  }
  sink.flush();
  return sink.total;
}

/** Decode bzip2 data into one buffer, at most `limit` bytes. */
export function bunzip2(
  data: Uint8Array,
  limit: number,
  what = "bzip2 data",
): Uint8Array {
  const chunks: Uint8Array[] = [];
  const total = bunzip2Chunks(data, (c) => chunks.push(c), limit, what);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Read a NUL-terminated string field of a tar header. */
function field(block: Uint8Array, start: number, length: number): string {
  let end = start;
  while (end < start + length && block[end] !== 0) end++;
  return new TextDecoder().decode(block.subarray(start, end));
}

/** Parse a tar size field: octal text, or base-256 when the high bit is set. */
function tarSize(block: Uint8Array): number {
  if (block[124] & 0x80) {
    let n = 0;
    for (let i = 125; i < 136; i++) n = n * 256 + block[i];
    return n;
  }
  const text = field(block, 124, 12).trim();
  if (!/^[0-7]*$/.test(text)) throw new Error(`tar: bad size field ${text}`);
  return text === "" ? 0 : parseInt(text, 8);
}

/**
 * The regular files of a tar archive, in archive order. Handles ustar
 * prefixes, GNU long names (`L`) and pax `path` records; directories, links
 * and other entries are skipped.
 */
export function* untar(archive: Uint8Array): Generator<TarMember> {
  let off = 0;
  let longName: string | null = null;
  while (off + 512 <= archive.length) {
    const header = archive.subarray(off, off + 512);
    if (header.every((b) => b === 0)) return; // end of archive
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    const stored = parseInt(field(header, 148, 8).trim(), 8);
    if (stored !== sum) throw new Error(`tar: bad header checksum at ${off}`);
    const size = tarSize(header);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) throw new Error("tar: truncated archive");
    const data = archive.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / 512) * 512;

    if (type === "L") {
      longName = field(data, 0, data.length);
      continue;
    }
    if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(
        new TextDecoder().decode(data),
      );
      if (m) longName = m[1];
      continue;
    }
    const extended = longName;
    longName = null;
    let name = extended ?? field(header, 0, 100);
    // POSIX ustar ("ustar\0") has a name prefix; GNU's "ustar  " does not.
    if (extended === null && field(header, 257, 6) === "ustar") {
      const prefix = field(header, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    if (type === "0" || type === "7") yield { name, data };
  }
}

/**
 * Parse CSV text into rows (RFC 4180). Quoted fields may hold commas, doubled
 * quotes and newlines. Records end at `\n` or `\r\n`; a lone `\r` is part of
 * the field. Like Python's csv
 * module, a quote only opens a quoted field at the start of a field: inside
 * an unquoted field it is a literal character, and text after a closing quote
 * is appended to the field.
 */
export function* parseCsv(text: string): Generator<string[]> {
  let row: string[] = [];
  let i = 0;
  const n = text.length;
  const lineEnd = (j: number) =>
    text[j] === "\n" || (text[j] === "\r" && text[j + 1] === "\n");
  const unquoted = (from: number): number => {
    let j = from;
    while (j < n && text[j] !== "," && !lineEnd(j)) j++;
    return j;
  };
  while (i < n) {
    let value: string;
    if (text[i] === '"') {
      let out = "";
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q === -1) throw new Error("CSV: unterminated quoted field");
        out += text.slice(i, q);
        if (text[q + 1] === '"') {
          out += '"';
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
      const j = unquoted(i); // text after the closing quote, if any
      value = out + text.slice(i, j);
      i = j;
    } else {
      const j = unquoted(i);
      value = text.slice(i, j);
      i = j;
    }
    row.push(value);
    if (i >= n) break;
    const c = text[i];
    if (c === ",") {
      i++;
      if (i >= n) row.push("");
      continue;
    }
    if (c === "\r") i++;
    if (text[i] === "\n") i++;
    yield row;
    row = [];
  }
  if (row.length > 0) yield row;
}

/** Where a CSV scan stands at the end of a line. */
type QuoteState = "field-start" | "quoted" | "unquoted";

/**
 * Scan one line from `state` and return the state at its end, following the
 * same rules as {@link parseCsv}. Linear in the line's length.
 */
function scanLine(line: string, state: QuoteState): QuoteState {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (state === "quoted") {
      if (c !== '"') continue;
      if (line[i + 1] === '"') i++;
      else state = "unquoted";
    } else if (c === ",") {
      state = "field-start";
    } else if (state === "field-start") {
      state = c === '"' ? "quoted" : "unquoted";
    }
  }
  return state === "quoted" ? "quoted" : "field-start";
}

/** Longest record accepted when a quoted field spans lines. */
const MAX_RECORD = 1_000_000;

/**
 * Feed CSV bytes chunk by chunk and get rows back through `onRow`, without
 * holding the whole text. Lines without a quote are split directly (fast
 * path); a record that ends inside a quoted field continues on the next line.
 */
export class CsvStream {
  readonly #onRow: (fields: string[]) => void;
  readonly #decoder = new TextDecoder();
  #rest = "";
  #pending: string[] = [];
  #pendingLength = 0;
  /** Rows passed to `onRow` so far. */
  rows = 0;

  /** Create a stream that calls `onRow` for each record. */
  constructor(onRow: (fields: string[]) => void) {
    this.#onRow = onRow;
  }

  /** Feed the next piece of the file. */
  push(chunk: Uint8Array): void {
    const text = this.#rest + this.#decoder.decode(chunk, { stream: true });
    const lines = text.split("\n");
    this.#rest = lines.pop() ?? "";
    for (const line of lines) this.#line(line);
    if (this.#rest.length > MAX_RECORD) {
      throw new Error("CSV: line longer than 1 MB without a line break");
    }
  }

  /** Finish: handle the last line and check nothing is left open. */
  end(): void {
    const tail = this.#rest + this.#decoder.decode();
    this.#rest = "";
    if (tail !== "") this.#line(tail, false);
    if (this.#pending.length > 0) {
      throw new Error("CSV: unterminated quoted field at end of file");
    }
  }

  /** One line; `ended` when a `\n` followed it (then a final `\r` is its CRLF). */
  #line(raw: string, ended = true): void {
    const line = ended && raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (this.#pending.length > 0) {
      // Kept raw: a "\r\n" inside a quoted field is part of its value.
      this.#pending.push(raw);
      this.#pendingLength += raw.length + 1;
      if (this.#pendingLength > MAX_RECORD) {
        throw new Error("CSV: quoted field longer than 1 MB");
      }
      if (scanLine(line, "quoted") === "quoted") return;
      this.#pending[this.#pending.length - 1] = line;
      const record = this.#pending.join("\n");
      this.#pending = [];
      this.#pendingLength = 0;
      this.#emitQuoted(record);
      return;
    }
    if (line === "") return;
    if (!line.includes('"')) {
      this.rows++;
      this.#onRow(line.split(","));
      return;
    }
    if (scanLine(line, "field-start") === "quoted") {
      this.#pending = [raw];
      this.#pendingLength = raw.length;
    } else {
      this.#emitQuoted(line);
    }
  }

  #emitQuoted(record: string): void {
    for (const row of parseCsv(record)) {
      this.rows++;
      this.#onRow(row);
    }
  }
}

/**
 * Map a CSV header to column positions by name. Throws naming any required
 * column that is missing; optional columns that are missing map to -1.
 */
export function columnIndex<R extends string, O extends string = never>(
  header: string[],
  required: readonly R[],
  optional: readonly O[] = [],
): Record<R | O, number> {
  const at = new Map(header.map((h, i) => [h.trim(), i]));
  const missing = required.filter((r) => !at.has(r));
  if (missing.length > 0) {
    throw new Error(
      `CSV: missing column(s) ${missing.join(", ")} (header: ${
        header.join(",").slice(0, 300)
      })`,
    );
  }
  const out = {} as Record<R | O, number>;
  for (const r of required) out[r] = at.get(r)!;
  for (const o of optional) out[o] = at.get(o) ?? -1;
  return out;
}
