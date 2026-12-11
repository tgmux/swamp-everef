import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import {
  bunzip2,
  bunzip2Chunks,
  columnIndex,
  CsvStream,
  parseCsv,
  TooLargeError,
  untar,
} from "./archive.ts";

const fixture = (name: string) =>
  Deno.readFile(new URL(`../_testdata/${name}`, import.meta.url));

Deno.test("bunzip2 decodes every stream of a multi-stream file", async () => {
  const data = await fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2");
  const text = new TextDecoder().decode(bunzip2(data, 64 << 20));
  const lines = text.trimEnd().split("\n");
  assertEquals(lines.length, 1 + 6 + 100_000);
  assertEquals(lines.at(-1)!.split(",")[5], "100099");
});

Deno.test("bunzip2 stops at the decoded-size limit", async () => {
  const data = await fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2");
  assertThrows(() => bunzip2(data, 1 << 20), TooLargeError);
});

Deno.test("bunzip2 rejects data that is not bzip2, and corrupt data", () => {
  assertThrows(
    () => bunzip2(new TextEncoder().encode("hello"), 1000),
    Error,
    "not bzip2",
  );
  const bad = new Uint8Array([0x42, 0x5a, 0x68, 0x39, 1, 2, 3, 4, 5, 6, 7, 8]);
  assertThrows(() => bunzip2(bad, 1000), Error, "corrupt");
});

Deno.test("bunzip2Chunks passes the consumer's own error through", async () => {
  const data = await fixture("market-history-2026-12-08.csv.bz2");
  assertThrows(
    () =>
      bunzip2Chunks(data, () => {
        throw new RangeError("consumer says no");
      }, 1 << 20),
    RangeError,
    "consumer says no",
  );
});

Deno.test("untar reads ustar members in order", async () => {
  const archive = bunzip2(
    await fixture("killmails-2026-12-09.tar.bz2"),
    1 << 20,
  );
  const names = [...untar(archive)].map((m) => m.name);
  assertEquals(names, [
    "killmails/1004.json",
    "killmails/1001.json",
    "killmails/1002.json",
    "killmails/1003.json",
    "killmails/999.json",
    "killmails/dup/1001.json",
  ]);
});

Deno.test("untar handles GNU long names and pax paths", async () => {
  const long = "killmails/" + "x".repeat(120) + "/2001.json";
  const gnu = [...untar(await fixture("gnu-long.tar"))];
  assertEquals(gnu.map((m) => m.name), [long, "short.txt"]);
  assertEquals(new TextDecoder().decode(gnu[1].data), "hi");
  const pax = [...untar(await fixture("pax-long.tar"))];
  assertEquals(pax.map((m) => m.name), [long]);
});

Deno.test("untar rejects a bad checksum and a truncated archive", async () => {
  const archive = await fixture("gnu-long.tar");
  const bad = archive.slice();
  bad[0] ^= 0xff;
  assertThrows(() => [...untar(bad)], Error, "checksum");
  assertThrows(() => [...untar(archive.slice(0, 600))], Error, "truncated");
});

Deno.test("parseCsv handles quotes, doubled quotes, newlines and empty fields", () => {
  const rows = [...parseCsv('a,"b, c","say ""hi""\nthere",\r\n"",x\n')];
  assertEquals(rows, [["a", "b, c", 'say "hi"\nthere', ""], ["", "x"]]);
  assertThrows(() => [...parseCsv('"open')], Error, "unterminated");
  // As in Python's csv module: a quote inside an unquoted field is literal,
  // and text after a closing quote joins the field.
  assertEquals([...parseCsv('5"x,1\n"a"b,c\n')], [['5"x', "1"], ["ab", "c"]]);
});

Deno.test("CsvStream: a stray quote does not swallow the rest of the file", () => {
  const rows: string[][] = [];
  const s = new CsvStream((r) => rows.push(r));
  s.push(new TextEncoder().encode('a,b\n5"x,1\n2,"q"\n3,4\n'));
  s.end();
  assertEquals(rows, [["a", "b"], ['5"x', "1"], ["2", "q"], ["3", "4"]]);
});

Deno.test("CsvStream: a long multi-line field is joined in linear time", () => {
  const rows: string[][] = [];
  const s = new CsvStream((r) => rows.push(r));
  const lines = 300_000;
  const text = `1,"${"x\n".repeat(lines)}"\n2,y\n`;
  const t = performance.now();
  s.push(new TextEncoder().encode(text));
  s.end();
  assert(performance.now() - t < 2000, "took too long");
  assertEquals(rows.length, 2);
  assertEquals(rows[0][1].length, lines * 2);
});

Deno.test("CsvStream joins lines split across chunks and quoted newlines", () => {
  const rows: string[][] = [];
  const s = new CsvStream((r) => rows.push(r));
  const bytes = new TextEncoder().encode(
    'id,title\n1,"multi\nline, with comma"\n2,plain\n3,"ünïcode"\n',
  );
  // Feed one byte at a time: splits lines and multi-byte characters.
  for (const b of bytes) s.push(new Uint8Array([b]));
  s.end();
  assertEquals(rows, [
    ["id", "title"],
    ["1", "multi\nline, with comma"],
    ["2", "plain"],
    ["3", "ünïcode"],
  ]);
  const open = new CsvStream(() => {});
  open.push(new TextEncoder().encode('1,"never closed\n'));
  assertThrows(() => open.end(), Error, "unterminated");
});

Deno.test("columnIndex maps by name and names missing columns", () => {
  const c = columnIndex(["b", "a", "c"], ["a", "b"] as const, ["z"] as const);
  assertEquals(c, { a: 1, b: 0, z: -1 });
  assertThrows(() => columnIndex(["a"], ["a", "q"] as const), Error, "q");
});

Deno.test("CsvStream and parseCsv agree on random input", () => {
  // A small deterministic PRNG, so a failure is reproducible.
  let seed = 12345;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor(seed / 65536) % n; // the high bits: low ones cycle
  };
  const alphabet = ["a", "b", ",", '"', "\n", "\r", "\r\n", "é"];
  const blank = (r: string[]) => r.length === 1 && r[0] === "";
  const run = (f: () => string[][]) => {
    try {
      return f().filter((r) => !blank(r)); // the stream skips blank lines
    } catch {
      return "error";
    }
  };
  for (let k = 0; k < 20_000; k++) {
    let text = "";
    const len = rand(24);
    for (let i = 0; i < len; i++) text += alphabet[rand(alphabet.length)];
    const whole = run(() => [...parseCsv(text)]);
    const streamed = run(() => {
      const rows: string[][] = [];
      const s = new CsvStream((r) => rows.push(r));
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < bytes.length;) {
        const step = 1 + rand(4);
        s.push(bytes.subarray(i, i + step));
        i += step;
      }
      s.end();
      return rows;
    });
    assertEquals(streamed, whole, JSON.stringify(text));
  }
});

Deno.test("CsvStream: a line without a line break is capped", () => {
  const s = new CsvStream(() => {});
  const chunk = new TextEncoder().encode("x".repeat(600_000));
  s.push(chunk);
  assertThrows(() => s.push(chunk), Error, "without a line break");
});
