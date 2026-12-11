import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { Bzip2Error, decodeBzip2 } from "./bzip2.ts";

const fixture = (name: string) =>
  Deno.readFileSync(new URL(`../_testdata/${name}`, import.meta.url));

function decode(data: Uint8Array): string {
  const out: number[] = [];
  decodeBzip2(data, { writeByte: (b) => out.push(b) });
  return new TextDecoder().decode(new Uint8Array(out));
}

// "hello " and "world\n" compressed separately and concatenated.
const HELLO = Uint8Array.from(
  atob(
    "QlpoOTFBWSZTWXZp4NQAAAERAEAAAkSgADDNAMNGKZcXckU4UJB2aeDUQlpoOTFBWSZTWQpYBpUAAALBgAAQBASQgCAAIhhoMAToGF3JFOFCQClgGlQ=",
  ),
  (c) => c.charCodeAt(0),
);

Deno.test("decodes concatenated streams", () => {
  assertEquals(decode(HELLO), "hello world\n");
});

Deno.test("decodes a real-sized multi-block file", () => {
  const text = decode(fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2"));
  assertEquals(text.length > 9_000_000, true);
  assertEquals(text.startsWith("duration,is_buy_order"), true);
  assertEquals(text.endsWith("10000043,20000322\n"), true);
});

Deno.test("truncated input fails instead of reading past the end", () => {
  const data = fixture("market-history-2026-12-08.csv.bz2");
  for (const cut of [5, 20, data.length - 3]) {
    assertThrows(() => decode(data.slice(0, cut)), Bzip2Error);
  }
});

Deno.test("a damaged block fails its CRC or its structure", () => {
  const data = fixture("market-history-2026-12-08.csv.bz2").slice();
  data[60] ^= 0x10;
  assertThrows(() => decode(data), Bzip2Error);
});

Deno.test("trailing garbage after the last stream is an error", () => {
  const data = new Uint8Array([...HELLO, 0x00, 0x01, 0x02, 0x03]);
  assertThrows(() => decode(data), Bzip2Error, "bad magic");
});
