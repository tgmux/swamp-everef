/**
 * bzip2 decoder: a TypeScript port of the decode path of seek-bzip 2.0.0
 * (https://github.com/cscott/seek-bzip), using `Uint8Array` instead of Node's
 * deprecated `Buffer()`, reading concatenated streams, and failing on
 * truncated input instead of reading past the end.
 *
 * seek-bzip - a pure-javascript module for seeking within bzip2 data
 *
 * Copyright (C) 2013 C. Scott Ananian
 * Copyright (C) 2012 Eli Skeggs
 * Copyright (C) 2011 Kevin Kwok
 * CRC32 from jbzip2, Copyright (c) 2011 Matthew Francis
 *
 * Permission is hereby granted, free of charge, to any person obtaining
 * a copy of this software and associated documentation files (the
 * "Software"), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish,
 * distribute, sublicense, and/or sell copies of the Software, and to
 * permit persons to whom the Software is furnished to do so, subject to
 * the following conditions:
 *
 * The above copyright notice and this permission notice shall be
 * included in all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
 * LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
 * OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
 * WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 *
 * Adapted from node-bzip, copyright 2012 Eli Skeggs.
 * Adapted from bzip2.js, copyright 2011 Kevin Kwok (antimatter15@gmail.com).
 * Based on micro-bunzip by Rob Landley (rob@landley.net).
 * Based on bzip2 decompression code by Julian R Seward (jseward@acm.org),
 * which also acknowledges contributions by Mike Burrows, David Wheeler,
 * Peter Fenwick, Alistair Moffat, Radford Neal, Ian H. Witten,
 * Robert Sedgewick, and Jon L. Bentley.
 *
 * @module
 */

const MAX_HUFCODE_BITS = 20;
const MAX_SYMBOLS = 258;
const SYMBOL_RUNA = 0;
const SYMBOL_RUNB = 1;
const MIN_GROUPS = 2;
const MAX_GROUPS = 6;
const GROUP_SIZE = 50;
const BITMASK = [0x00, 0x01, 0x03, 0x07, 0x0f, 0x1f, 0x3f, 0x7f, 0xff];

/** CRC32 as bzip2 uses it (polynomial 0x04c11db7, most significant bit first). */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) {
      c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

/** The input is not valid bzip2 data. */
export class Bzip2Error extends Error {
  /** Create the error. */
  constructor(message: string) {
    super(message);
    this.name = "Bzip2Error";
  }
}

/** Reads bits, most significant first, from a byte array. */
class BitReader {
  readonly #data: Uint8Array;
  pos: number;
  #bitOffset = 0;
  #curByte = 0;
  #hasByte = false;

  constructor(data: Uint8Array, pos: number) {
    this.#data = data;
    this.pos = pos;
  }

  read(bits: number): number {
    let result = 0;
    while (bits > 0) {
      if (!this.#hasByte) {
        if (this.pos >= this.#data.length) {
          throw new Bzip2Error("unexpected end of bzip2 data");
        }
        this.#curByte = this.#data[this.pos++];
        this.#hasByte = true;
      }
      const remaining = 8 - this.#bitOffset;
      if (bits >= remaining) {
        result <<= remaining;
        result |= BITMASK[remaining] & this.#curByte;
        this.#hasByte = false;
        this.#bitOffset = 0;
        bits -= remaining;
      } else {
        result <<= bits;
        const shift = remaining - bits;
        result |= (this.#curByte & (BITMASK[bits] << shift)) >> shift;
        this.#bitOffset += bits;
        bits = 0;
      }
    }
    return result;
  }
}

/** A Huffman coding group of a block. */
interface HufGroup {
  permute: Uint16Array;
  limit: Uint32Array;
  base: Uint32Array;
  minLen: number;
  maxLen: number;
}

/** Move the entry at `index` to the front; returns it. */
function mtf(array: Uint8Array, index: number): number {
  const src = array[index];
  for (let i = index; i > 0; i--) array[i] = array[i - 1];
  array[0] = src;
  return src;
}

/** Receives decoded bytes. */
export interface ByteSink {
  writeByte(byte: number): void;
}

/**
 * Decode one block into `dbuf`, ready for the inverse BWT. Returns the state
 * to start writing from, or null at the end-of-stream marker (with the
 * stream's stored CRC).
 */
function readBlock(
  reader: BitReader,
  dbuf: Uint32Array,
  dbufSize: number,
):
  | { end: false; crc: number; count: number; pos: number; current: number }
  | { end: true; crc: number } {
  const hi = reader.read(24);
  const lo = reader.read(24);
  if (hi === 0x177245 && lo === 0x385090) {
    return { end: true, crc: reader.read(32) >>> 0 };
  }
  if (hi !== 0x314159 || lo !== 0x265359) {
    throw new Bzip2Error("bzip2 data error: bad block header");
  }
  const crc = reader.read(32) >>> 0;
  if (reader.read(1)) {
    throw new Bzip2Error("obsolete randomised bzip2 blocks are not supported");
  }
  const origPointer = reader.read(24);
  if (origPointer > dbufSize) {
    throw new Bzip2Error("bzip2 data error: initial position out of bounds");
  }

  let t = reader.read(16);
  const symToByte = new Uint8Array(256);
  let symTotal = 0;
  for (let i = 0; i < 16; i++) {
    if (t & (1 << (0xf - i))) {
      const o = i * 16;
      const k = reader.read(16);
      for (let j = 0; j < 16; j++) {
        if (k & (1 << (0xf - j))) symToByte[symTotal++] = o + j;
      }
    }
  }

  const groupCount = reader.read(3);
  if (groupCount < MIN_GROUPS || groupCount > MAX_GROUPS) {
    throw new Bzip2Error("bzip2 data error: bad group count");
  }
  const nSelectors = reader.read(15);
  if (nSelectors === 0) throw new Bzip2Error("bzip2 data error: no selectors");
  const mtfSymbol = new Uint8Array(256);
  for (let i = 0; i < groupCount; i++) mtfSymbol[i] = i;
  const selectors = new Uint8Array(nSelectors);
  for (let i = 0; i < nSelectors; i++) {
    let j = 0;
    while (reader.read(1)) {
      // Checked inside the loop too, so a long run of 1 bits stops early.
      if (++j >= groupCount) {
        throw new Bzip2Error("bzip2 data error: bad selector");
      }
    }
    selectors[i] = mtf(mtfSymbol, j);
  }

  let symCount = symTotal + 2;
  const groups: HufGroup[] = [];
  for (let g = 0; g < groupCount; g++) {
    const length = new Uint8Array(symCount);
    const temp = new Uint16Array(MAX_HUFCODE_BITS + 1);
    t = reader.read(5);
    for (let i = 0; i < symCount; i++) {
      for (;;) {
        if (t < 1 || t > MAX_HUFCODE_BITS) {
          throw new Bzip2Error("bzip2 data error: bad code length");
        }
        if (!reader.read(1)) break;
        if (!reader.read(1)) t++;
        else t--;
      }
      length[i] = t;
    }
    let minLen = length[0], maxLen = length[0];
    for (let i = 1; i < symCount; i++) {
      if (length[i] > maxLen) maxLen = length[i];
      else if (length[i] < minLen) minLen = length[i];
    }
    const group: HufGroup = {
      permute: new Uint16Array(MAX_SYMBOLS),
      limit: new Uint32Array(MAX_HUFCODE_BITS + 2),
      base: new Uint32Array(MAX_HUFCODE_BITS + 1),
      minLen,
      maxLen,
    };
    groups.push(group);
    let pp = 0;
    for (let i = minLen; i <= maxLen; i++) {
      temp[i] = group.limit[i] = 0;
      for (let s = 0; s < symCount; s++) {
        if (length[s] === i) group.permute[pp++] = s;
      }
    }
    for (let i = 0; i < symCount; i++) temp[length[i]]++;
    pp = t = 0;
    for (let i = minLen; i < maxLen; i++) {
      pp += temp[i];
      group.limit[i] = pp - 1;
      pp <<= 1;
      t += temp[i];
      group.base[i + 1] = pp - t;
    }
    group.limit[maxLen] = pp + temp[maxLen] - 1;
    group.base[minLen] = 0;
  }

  const byteCount = new Uint32Array(256);
  for (let i = 0; i < 256; i++) mtfSymbol[i] = i;
  let runPos = 0, dbufCount = 0, selector = 0;
  let group = groups[0];
  symCount = 0;
  for (;;) {
    if (!(symCount--)) {
      symCount = GROUP_SIZE - 1;
      if (selector >= nSelectors) {
        throw new Bzip2Error("bzip2 data error: ran out of selectors");
      }
      group = groups[selectors[selector++]];
      if (!group) throw new Bzip2Error("bzip2 data error: bad selector");
    }
    let i = group.minLen;
    let j = reader.read(i);
    for (;; i++) {
      if (i > group.maxLen) throw new Bzip2Error("bzip2 data error: bad code");
      if (j <= group.limit[i]) break;
      j = (j << 1) | reader.read(1);
    }
    j -= group.base[i];
    if (j < 0 || j >= MAX_SYMBOLS) {
      throw new Bzip2Error("bzip2 data error: bad symbol");
    }
    const nextSym = group.permute[j];
    if (nextSym === SYMBOL_RUNA || nextSym === SYMBOL_RUNB) {
      if (!runPos) {
        runPos = 1;
        t = 0;
      }
      t += nextSym === SYMBOL_RUNA ? runPos : 2 * runPos;
      runPos <<= 1;
      continue;
    }
    if (runPos) {
      runPos = 0;
      if (dbufCount + t > dbufSize) {
        throw new Bzip2Error("bzip2 data error: run past block size");
      }
      const uc = symToByte[mtfSymbol[0]];
      byteCount[uc] += t;
      while (t--) dbuf[dbufCount++] = uc;
    }
    if (nextSym > symTotal) break;
    if (dbufCount >= dbufSize) {
      throw new Bzip2Error("bzip2 data error: block larger than its size");
    }
    const uc = symToByte[mtf(mtfSymbol, nextSym - 1)];
    byteCount[uc]++;
    dbuf[dbufCount++] = uc;
  }

  if (origPointer < 0 || origPointer >= dbufCount) {
    throw new Bzip2Error("bzip2 data error: bad origin pointer");
  }
  let j = 0;
  for (let i = 0; i < 256; i++) {
    const k = j + byteCount[i];
    byteCount[i] = j;
    j = k;
  }
  for (let i = 0; i < dbufCount; i++) {
    const uc = dbuf[i] & 0xff;
    dbuf[byteCount[uc]] |= i << 8;
    byteCount[uc]++;
  }
  let pos = 0, current = 0;
  if (dbufCount) {
    pos = dbuf[origPointer];
    current = pos & 0xff;
    pos >>= 8;
  }
  return { end: false, crc, count: dbufCount, pos, current };
}

/** Undo the BWT and the final run-length coding of one block; returns its CRC. */
function writeBlock(
  dbuf: Uint32Array,
  state: { count: number; pos: number; current: number },
  sink: ByteSink,
): number {
  let crc = 0xffffffff;
  let { count, pos, current } = state;
  let run = count ? -1 : 0;
  while (count) {
    count--;
    const previous = current;
    pos = dbuf[pos];
    current = pos & 0xff;
    pos >>= 8;
    let copies: number, outbyte: number;
    if (run++ === 3) {
      copies = current;
      outbyte = previous;
      current = -1;
    } else {
      copies = 1;
      outbyte = current;
    }
    while (copies-- > 0) {
      crc = (crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ outbyte) & 0xff];
      sink.writeByte(outbyte);
    }
    if (current !== previous) run = 0;
  }
  return (~crc) >>> 0;
}

/**
 * Decode bzip2 data, all concatenated streams, writing each byte to `sink`.
 * Throws {@link Bzip2Error} on bad or truncated data and on CRC mismatches.
 */
export function decodeBzip2(data: Uint8Array, sink: ByteSink): void {
  let pos = 0;
  // One block buffer for all streams (reused like between blocks): files of
  // many small streams don't allocate up to 3.6 MB per stream.
  let dbuf = new Uint32Array(0);
  do {
    if (
      data.length - pos < 4 || data[pos] !== 0x42 || data[pos + 1] !== 0x5a ||
      data[pos + 2] !== 0x68
    ) {
      throw new Bzip2Error("not bzip2 data (bad magic)");
    }
    const level = data[pos + 3] - 0x30;
    if (level < 1 || level > 9) {
      throw new Bzip2Error("not bzip2 data (block size out of range)");
    }
    const dbufSize = 100_000 * level;
    if (dbuf.length < dbufSize) dbuf = new Uint32Array(dbufSize);
    const reader = new BitReader(data, pos + 4);
    let streamCrc = 0;
    for (;;) {
      const block = readBlock(reader, dbuf, dbufSize);
      if (block.end) {
        if (block.crc !== streamCrc) {
          throw new Bzip2Error(
            `bad bzip2 stream CRC (got ${streamCrc.toString(16)}, expected ${
              block.crc.toString(16)
            })`,
          );
        }
        break;
      }
      const got = writeBlock(dbuf, block, sink);
      if (got !== block.crc) {
        throw new Bzip2Error(
          `bad bzip2 block CRC (got ${got.toString(16)}, expected ${
            block.crc.toString(16)
          })`,
        );
      }
      streamCrc = (block.crc ^ ((streamCrc << 1) | (streamCrc >>> 31))) >>> 0;
    }
    // The next stream starts at the next whole byte.
    pos = reader.pos;
  } while (pos < data.length);
}
