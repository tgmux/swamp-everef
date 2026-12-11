import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261209.87";
import {
  behavior,
  bestOrders,
  checkDay,
  fitBudget,
  GlobalArgsSchema,
  servedFiles,
  summarise,
} from "./everef.ts";

const globalArgs = GlobalArgsSchema.parse({
  userAgent: "everef-test/1.0 (+https://example.org/test)",
  minIntervalMs: 100,
});
const BASE = "https://data.everef.net";
const NOW = Date.parse("2026-12-11T09:00:00Z");
const now = () => NOW;
const noSleep = () => Promise.resolve();

const fixture = (name: string) =>
  Deno.readFileSync(new URL(`./_testdata/${name}`, import.meta.url));

interface SiteFile {
  name: string;
  body: Uint8Array | string;
  etag?: string;
  fileTime?: string;
  status?: number;
}

/**
 * A fake data.everef.net: directories with files; serves each directory's
 * index.json and the files. Unknown paths are 404 (like EVE Ref). Counts
 * requests.
 */
function site(
  dirs: Record<string, SiteFile[]>,
  extra: Record<string, (init?: RequestInit) => Response> = {},
) {
  const seen: string[] = [];
  const methods: string[] = [];
  const fetchFn = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    methods.push(init?.method ?? "GET");
    const path = url.slice(BASE.length + 1);
    if (extra[path]) return Promise.resolve(extra[path](init));
    for (const [dir, files] of Object.entries(dirs)) {
      const prefix = dir === "" ? "" : `${dir}/`;
      if (path === `${prefix}index.json`) {
        return Promise.resolve(Response.json({
          files: files.map((f) => ({
            etag: f.etag ?? "e1",
            last_modified: "2026-12-10T10:00:00.000Z",
            name: f.name,
            size: typeof f.body === "string" ? f.body.length : f.body.length,
            ...(f.fileTime ? { file_time: f.fileTime } : {}),
            url: `${BASE}/${prefix}${f.name}`,
          })),
          path: dir,
        }));
      }
      const f = files.find((x) => `${prefix}${x.name}` === path);
      if (f) {
        return Promise.resolve(
          new Response(f.body as BodyInit, { status: f.status ?? 200 }),
        );
      }
    }
    return Promise.resolve(
      new Response('{"code":"not_found"}', { status: 404 }),
    );
  };
  return { fetch: fetchFn as typeof fetch, seen, methods };
}

type Ctx = ReturnType<typeof createModelTestContext>;

function written(ctx: Ctx) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const w of ctx.getWrittenResources()) out[w.name] = w.data;
  return out;
}

/** The methods, callable with any arguments (the tests pass test hooks). */
const M = behavior.methods as unknown as Record<
  string,
  { execute: (a: unknown, c: unknown) => Promise<unknown> }
>;

async function run(
  method: string,
  args: Record<string, unknown>,
  s: ReturnType<typeof site>,
  stored: Record<string, Record<string, unknown>> = {},
) {
  const ctx = createModelTestContext({ globalArgs, storedResources: stored });
  await M[method].execute({
    ...args,
    _fetch: s.fetch,
    _sleep: noSleep,
    _now: now,
  }, ctx.context);
  return { ctx, w: written(ctx) };
}

const killmailsSite = (etag = "k1") =>
  site({
    "killmails/2026": [{
      name: "killmails-2026-12-09.tar.bz2",
      body: fixture("killmails-2026-12-09.tar.bz2"),
      etag,
      fileTime: "2026-12-09T00:00:00Z",
    }],
  });

const kmDefaults = { side: "any", maxKills: 500 };

// ---------------------------------------------------------------------------
// index and changes
// ---------------------------------------------------------------------------

Deno.test("index lists files and directories", async () => {
  const s = site({
    "killmails/2026": [{
      name: "killmails-2026-12-09.tar.bz2",
      body: "x",
      fileTime: "2026-12-09T00:00:00Z",
    }],
  });
  const { w } = await run("index", { path: "killmails/2026" }, s);
  const rec = w["index-killmails-2026"];
  assertEquals(rec.fileCount, 1);
  const [f] = rec.files as Array<Record<string, unknown>>;
  assertEquals(f.path, "killmails/2026/killmails-2026-12-09.tar.bz2");
  assertEquals(f.fileTime, "2026-12-09T00:00:00Z");
  assertEquals(f.etag, "e1");
});

Deno.test("index of a missing directory fails", async () => {
  await assertRejects(
    () => run("index", { path: "nope" }, site({})),
    Error,
    "no directory",
  );
});

Deno.test("changes reports added, changed and removed files against the stored baseline", async () => {
  const first = await run(
    "changes",
    { path: "d" },
    site({
      d: [{ name: "a.json", body: "1" }, { name: "b.json", body: "2" }],
    }),
  );
  const rec1 = first.w["changes-d"];
  assertEquals(rec1.firstRun, true);
  assertEquals((rec1.added as unknown[]).length, 2);

  const second = await run(
    "changes",
    { path: "d" },
    site({
      d: [
        { name: "a.json", body: "1" },
        { name: "b.json", body: "22", etag: "e2" },
        { name: "c.json", body: "3" },
      ],
    }),
    { "changes-d": rec1 },
  );
  const rec2 = second.w["changes-d"];
  assertEquals(rec2.firstRun, false);
  assertEquals((rec2.added as Array<{ name: string }>).map((f) => f.name), [
    "c.json",
  ]);
  assertEquals((rec2.changed as Array<{ name: string }>).map((f) => f.name), [
    "b.json",
  ]);
  assertEquals(rec2.unchangedCount, 1);
  assertEquals(rec2.changedCount, 2);

  const third = await run(
    "changes",
    { path: "d" },
    site({ d: [{ name: "a.json", body: "1" }] }),
    {
      "changes-d": rec2,
    },
  );
  assertEquals(third.w["changes-d"].removed, ["b.json", "c.json"]);
});

Deno.test("changes with a different match starts a new baseline", async () => {
  const s = () =>
    site({ d: [{ name: "a.json", body: "1" }, { name: "b.csv", body: "2" }] });
  const first = await run("changes", { path: "d" }, s());
  const second = await run("changes", { path: "d", match: "\\.csv$" }, s(), {
    "changes-d": first.w["changes-d"],
  });
  const rec = second.w["changes-d"];
  assertEquals(rec.firstRun, true);
  assertEquals((rec.added as Array<{ name: string }>).map((f) => f.name), [
    "b.csv",
  ]);
  assertEquals(rec.removed, []);
});

Deno.test("changes rejects a bad regular expression before any request", async () => {
  const s = site({});
  await assertRejects(() => run("changes", { path: "d", match: "(" }, s));
  assertEquals(s.seen.length, 0);
});

// ---------------------------------------------------------------------------
// totals
// ---------------------------------------------------------------------------

Deno.test("killmailTotals normalises YYYYMMDD keys and filters by day", async () => {
  const s = site({}, {
    "killmails/totals.json": () =>
      Response.json({ "20261208": 5, "20261209": 7, "20261210": 0 }),
  });
  const { w } = await run("killmailTotals", { from: "2026-12-09" }, s);
  assertEquals(w["killmails-totals"].days, {
    "2026-12-09": 7,
    "2026-12-10": 0,
  });
  assertEquals(w["killmails-totals"].total, 7);
});

Deno.test("marketHistoryTotals keeps YYYY-MM-DD keys", async () => {
  const s = site({}, {
    "market-history/totals.json": () =>
      Response.json({ "2026-12-08": 5, "2026-12-09": 7 }),
  });
  const { w } = await run("marketHistoryTotals", { to: "2026-12-08" }, s);
  assertEquals(w["market-history-totals"].days, { "2026-12-08": 5 });
});

// ---------------------------------------------------------------------------
// killmails
// ---------------------------------------------------------------------------

Deno.test("killmails keeps only the day's kills, without duplicates", async () => {
  const { w } = await run("killmails", {
    ...kmDefaults,
    day: "2026-12-09",
    systemIds: [30000142],
  }, killmailsSite());
  const rec = w["killmails-2026-12-09"];
  assertEquals(rec.archiveMembers, 6);
  assertEquals(rec.otherDayMembers, 1);
  assertEquals(rec.duplicates, 1);
  assertEquals(rec.killsOfDay, 4);
  const kills = rec.kills as Array<Record<string, unknown>>;
  assertEquals(kills.map((k) => k.killmail_id), [1001, 1003]);
  assertEquals(kills[0].killmail_hash, (1001).toString(16).padStart(40, "0"));
  assert(!("http_last_modified" in kills[0]));
  assertEquals(rec.source, "everef");
});

Deno.test("killmails participant filters: one participant must match all of them", async () => {
  const s = () => killmailsSite();
  // Victim of alliance 99000001 flying a Rifter (587): only 1001 (1004 is a 670).
  let r = await run("killmails", {
    ...kmDefaults,
    day: "2026-12-09",
    side: "victim",
    allianceIds: [99000001],
    shipTypeIds: [587],
  }, s());
  assertEquals(
    (r.w["killmails-2026-12-09"].kills as Array<{ killmail_id: number }>).map((
      k,
    ) => k.killmail_id),
    [1001],
  );
  // Attacker in a Rifter: 1002 and 1004.
  r = await run("killmails", {
    ...kmDefaults,
    day: "2026-12-09",
    side: "attacker",
    shipTypeIds: [587],
  }, s());
  assertEquals(
    (r.w["killmails-2026-12-09"].kills as Array<{ killmail_id: number }>).map((
      k,
    ) => k.killmail_id),
    [1002, 1004],
  );
  // Any side, faction 500001 (an attacker on 1003).
  r = await run("killmails", {
    ...kmDefaults,
    day: "2026-12-09",
    factionIds: [500001],
  }, s());
  assertEquals(
    (r.w["killmails-2026-12-09"].kills as Array<{ killmail_id: number }>).map((
      k,
    ) => k.killmail_id),
    [1003],
  );
  // Corp 98000002 attacking and alliance 99000002 on the same attacker: 1002 only.
  r = await run("killmails", {
    ...kmDefaults,
    day: "2026-12-09",
    side: "attacker",
    corporationIds: [98000002],
    allianceIds: [99000002],
  }, s());
  assertEquals(
    (r.w["killmails-2026-12-09"].kills as Array<{ killmail_id: number }>).map((
      k,
    ) => k.killmail_id),
    [1002],
  );
});

Deno.test("killmails by id, with maxKills and a label", async () => {
  const { w } = await run("killmails", {
    ...kmDefaults,
    day: "2026-12-09",
    killmailIds: [1004, 1001, 999],
    maxKills: 1,
    label: "mine",
  }, killmailsSite());
  const rec = w["killmails-2026-12-09-mine"];
  assertEquals(rec.matched, 2); // 999 is from the day before
  assertEquals(rec.count, 1);
  assertEquals(rec.truncated, true);
  // The archive lists 1004 first; the lowest id is kept.
  assertEquals(
    (rec.kills as Array<{ killmail_id: number }>).map((k) => k.killmail_id),
    [1001],
  );
});

Deno.test("labels must start with a letter, so they can't pass for a date", () => {
  const args = behavior.methods.marketHistory.arguments;
  const base = { from: "2026-12-08", typeIds: [34] };
  assertEquals(args.safeParse({ ...base, label: "2026-12-09" }).success, false);
  assertEquals(args.safeParse({ ...base, label: "jita-2" }).success, true);
});

Deno.test("fitBudget keeps the leading items that fit", () => {
  const warnings: unknown[] = [];
  const ctx = {
    logger: { warning: (...a: unknown[]) => warnings.push(a) },
  } as unknown as Parameters<typeof fitBudget>[0];
  const items = Array.from(
    { length: 10 },
    (_, i) => ({ i, pad: "x".repeat(8) }),
  );
  const kept = fitBudget(ctx, items, "rows", 100);
  // Each item is 24 bytes of JSON plus a separator: four fit in 100.
  assertEquals(kept.map((x) => x.i), [0, 1, 2, 3]);
  assertEquals(warnings.length, 1);
  assertEquals(fitBudget(ctx, items, "rows").length, 10);
  // UTF-8 bytes, not UTF-16 units: "é" is 2 bytes, "😀" 4.
  const wide = [{ t: "éé" }, { t: "😀" }];
  // Each is 12 bytes of JSON (10 UTF-16 units) plus a separator: counting
  // units, both would fit in 25.
  assertEquals(fitBudget(ctx, wide, "rows", 25).length, 1);
  assertEquals(fitBudget(ctx, wide, "rows", 26).length, 2);
});

Deno.test("totals reject impossible days before any request", async () => {
  const s = site({});
  await assertRejects(
    () => run("killmailTotals", { from: "2026-02-31" }, s),
    Error,
    "invalid day",
  );
  assertEquals(s.seen.length, 0);
});

Deno.test("killmails reuses the stored result while the archive is unchanged", async () => {
  const args = { ...kmDefaults, day: "2026-12-09", systemIds: [30000142] };
  const first = await run("killmails", args, killmailsSite());
  const s = killmailsSite();
  const second = await run("killmails", args, s, {
    "killmails-2026-12-09": first.w["killmails-2026-12-09"],
  });
  assertEquals(second.w["killmails-2026-12-09"].source, "stored");
  assertEquals(s.seen, [`${BASE}/killmails/2026/index.json`]);
  // A rewritten archive (new etag) is downloaded again.
  const s3 = killmailsSite("k2");
  const third = await run("killmails", args, s3, {
    "killmails-2026-12-09": first.w["killmails-2026-12-09"],
  });
  assertEquals(third.w["killmails-2026-12-09"].source, "everef");
  assertEquals(s3.seen.length, 2);
  // So is a different query.
  const s4 = killmailsSite();
  await run("killmails", { ...args, systemIds: [30002187] }, s4, {
    "killmails-2026-12-09": first.w["killmails-2026-12-09"],
  });
  assertEquals(s4.seen.length, 2);
});

Deno.test("killmails checks its arguments before any request", async () => {
  const s = killmailsSite();
  await assertRejects(
    () => run("killmails", { ...kmDefaults, day: "2026-12-09" }, s),
    Error,
    "at least one filter",
  );
  await assertRejects(
    () =>
      run("killmails", { ...kmDefaults, day: "2026-12-12", systemIds: [1] }, s),
    Error,
    "future",
  );
  await assertRejects(
    () =>
      run("killmails", { ...kmDefaults, day: "2007-01-01", systemIds: [1] }, s),
    Error,
    "2007-12-05",
  );
  await assertRejects(
    () =>
      run("killmails", { ...kmDefaults, day: "2026-02-30", systemIds: [1] }, s),
    Error,
    "invalid day",
  );
  assertEquals(s.seen.length, 0);
});

Deno.test("killmails for a day without an archive says so", async () => {
  await assertRejects(
    () =>
      run(
        "killmails",
        { ...kmDefaults, day: "2026-12-10", systemIds: [1] },
        killmailsSite(),
      ),
    Error,
    "no killmail archive for 2026-12-10",
  );
});

// ---------------------------------------------------------------------------
// structures and file
// ---------------------------------------------------------------------------

const structuresSite = () =>
  site({
    structures: [{
      name: "structures-latest.v2.json",
      body: fixture("structures-latest.v2.json"),
    }],
    "structures/history/2026/2026-12-10": [
      {
        name: "structures-2026-12-10_06-41-07.v2.json.bz2",
        body: "later snapshot, not read",
        fileTime: "2026-12-10T06:41:07Z",
      },
      {
        name: "structures-2026-12-10_00-41-07.v2.json.bz2",
        body: fixture("structures-2026-12-10_00-41-07.v2.json.bz2"),
        fileTime: "2026-12-10T00:41:07Z",
      },
    ],
  });

Deno.test("structures latest, filtered by region", async () => {
  const { w } = await run("structures", {
    day: "latest",
    regionIds: [10000002],
    maxStructures: 5000,
  }, structuresSite());
  const rec = w["structures-latest"];
  assertEquals(rec.totalInFile, 123); // 3 + 120 filler
  assertEquals(
    (rec.structures as Array<{ structure_id: number }>).map((s) =>
      s.structure_id
    ),
    [1021011818054, 1099999999999],
  );
});

Deno.test("structures for a day reads the day's first snapshot", async () => {
  const { w } = await run("structures", {
    day: "2026-12-10",
    ownerIds: [98000001],
    maxStructures: 5000,
  }, structuresSite());
  const rec = w["structures-2026-12-10"];
  assertEquals(rec.snapshotTime, "2026-12-10T00:41:07.000Z");
  assertEquals(
    (rec.structures as Array<{ name: string }>)[0].name,
    "Amarr - Trade Hub",
  );
});

Deno.test("an empty structures snapshot fails instead of being stored", async () => {
  const s = site({
    structures: [{ name: "structures-latest.v2.json", body: "{}" }],
  });
  const ctx = createModelTestContext({ globalArgs });
  await assertRejects(
    () =>
      M.structures.execute({
        day: "latest",
        maxStructures: 5000,
        _fetch: s.fetch,
        _sleep: noSleep,
        _now: now,
      }, ctx.context),
    Error,
    "empty or truncated",
  );
  assertEquals(ctx.getWrittenResources().length, 0);
});

Deno.test("structures for a finished year points at the yearly rollup", async () => {
  await assertRejects(
    () =>
      run(
        "structures",
        { day: "2025-06-01", maxStructures: 5000 },
        structuresSite(),
      ),
    Error,
    "structures-2025.tar.xz",
  );
});

Deno.test("file fetches a listed JSON file and checks its size first", async () => {
  const s = site({
    incursions: [{
      name: "incursions-latest.json",
      body: '[{"state":"established"}]',
    }],
  });
  const { w } = await run("file", {
    path: "incursions/incursions-latest.json",
    maxBytes: 4_000_000,
  }, s);
  assertEquals(w["file-incursions-incursions-latest.json"].data, [{
    state: "established",
  }]);
  const s2 = site({
    incursions: [{ name: "incursions-latest.json", body: "[1,2,3]" }],
  });
  await assertRejects(
    () =>
      run(
        "file",
        { path: "incursions/incursions-latest.json", maxBytes: 3 },
        s2,
      ),
    Error,
    "over maxBytes",
  );
  assertEquals(s2.seen.length, 1); // the index only
  // A body whose size differs from its index entry is used. Without a
  // Last-Modified its result is keyed as unverified and never reused.
  const mismatched = () =>
    site(
      { incursions: [{ name: "incursions-latest.json", body: "[1,2,3]" }] },
      { "incursions/incursions-latest.json": () => new Response("[1,2,3,4]") },
    );
  const fileArgs = {
    path: "incursions/incursions-latest.json",
    maxBytes: 4_000_000,
  };
  const m1 = await run("file", fileArgs, mismatched());
  const rec = m1.w["file-incursions-incursions-latest.json"];
  assertEquals(rec.data, [1, 2, 3, 4]);
  assert((rec.sourceKey as string).endsWith(";unverified"));
  const s5 = mismatched();
  const m2 = await run("file", fileArgs, s5, {
    "file-incursions-incursions-latest.json": rec,
  });
  assertEquals(m2.w["file-incursions-incursions-latest.json"].source, "everef");
  assertEquals(s5.seen.length, 2);
  // An unchanged file is not downloaded again.
  const s3 = site({
    incursions: [{
      name: "incursions-latest.json",
      body: '[{"state":"established"}]',
    }],
  });
  const again = await run(
    "file",
    {
      path: "incursions/incursions-latest.json",
      maxBytes: 4_000_000,
    },
    s3,
    {
      "file-incursions-incursions-latest.json":
        w["file-incursions-incursions-latest.json"],
    },
  );
  assertEquals(
    again.w["file-incursions-incursions-latest.json"].source,
    "stored",
  );
  assertEquals(s3.seen, [`${BASE}/incursions/index.json`]);
  await assertRejects(
    () => run("file", { path: "incursions/other.json", maxBytes: 100 }, s),
    Error,
    "not listed",
  );
});

// ---------------------------------------------------------------------------
// market history
// ---------------------------------------------------------------------------

const historySite = () =>
  site({
    "market-history/2026": [
      {
        name: "market-history-2026-12-08.csv.bz2",
        body: fixture("market-history-2026-12-08.csv.bz2"),
      },
      {
        name: "market-history-2026-12-09.csv.bz2",
        body: fixture("market-history-2026-12-09.csv.bz2"),
      },
    ],
    "market-history/2017": [
      {
        name: "market-history-2017-03-01.csv.bz2",
        body: fixture("market-history-2017-03-01.csv.bz2"),
      },
    ],
  });

Deno.test("marketHistory finds columns by name and lists missing days", async () => {
  const { w } = await run("marketHistory", {
    from: "2026-12-08",
    to: "2026-12-10",
    typeIds: [34],
    regionIds: [10000002],
    maxRows: 20_000,
  }, historySite());
  const rec = w["market-history-2026-12-08-2026-12-10"];
  assertEquals(rec.missingDays, ["2026-12-10"]);
  assertEquals(rec.rows, [
    {
      date: "2026-12-08",
      region_id: 10000002,
      type_id: 34,
      average: 3.9,
      highest: 3.91,
      lowest: 3.77,
      volume: 6844793597,
      order_count: 1495,
    },
    {
      date: "2026-12-09",
      region_id: 10000002,
      type_id: 34,
      average: 3.9,
      highest: 3.91,
      lowest: 3.77,
      volume: 6844793597,
      order_count: 1495,
    },
  ]);
});

Deno.test("marketHistory keeps the earliest rows when truncated", async () => {
  const { w } = await run("marketHistory", {
    from: "2026-12-08",
    to: "2026-12-09",
    typeIds: [34],
    regionIds: [10000002],
    maxRows: 1,
  }, historySite());
  const rec = w["market-history-2026-12-08-2026-12-09"];
  assertEquals(rec.matched, 2);
  assertEquals((rec.rows as Array<{ date: string }>).map((r) => r.date), [
    "2026-12-08",
  ]);
  assertEquals(rec.truncated, true);
});

Deno.test("marketHistory with regionIds [] keeps every region, and reads old column orders", async () => {
  const { w } = await run("marketHistory", {
    from: "2026-12-08",
    typeIds: [34],
    regionIds: [],
    maxRows: 20_000,
  }, historySite());
  assertEquals((w["market-history-2026-12-08"].rows as unknown[]).length, 2);
  const old = await run("marketHistory", {
    from: "2017-03-01",
    typeIds: [34],
    regionIds: [10000002],
    maxRows: 20_000,
  }, historySite());
  assertEquals(
    (old.w["market-history-2017-03-01"].rows as Array<{ average: number }>)[0]
      .average,
    5.5,
  );
});

Deno.test("marketHistory refuses more than 31 days", async () => {
  await assertRejects(
    () =>
      run("marketHistory", {
        from: "2026-10-01",
        to: "2026-12-01",
        typeIds: [34],
        regionIds: [],
        maxRows: 10,
      }, historySite()),
    Error,
    "at most 31",
  );
});

// ---------------------------------------------------------------------------
// system activity
// ---------------------------------------------------------------------------

const activitySite = () =>
  site({
    "system-kills/history/2026/2026-12-09": ["00", "01"].map((h) => ({
      name: `system-kills-2026-12-09_${h}-44-05.json.bz2`,
      body: fixture(`system-kills-2026-12-09_${h}-44-05.json.bz2`),
      fileTime: `2026-12-09T${h}:44:05Z`,
    })),
    "system-jumps/history/2026/2026-12-09": ["00", "01"].map((h) => ({
      name: `system-jumps-2026-12-09_${h}-44-05.json.bz2`,
      body: fixture(`system-jumps-2026-12-09_${h}-44-05.json.bz2`),
      fileTime: `2026-12-09T${h}:44:05Z`,
    })),
  });

Deno.test("systemActivity sums hours and keeps rows for the systems asked for", async () => {
  const { w } = await run("systemActivity", {
    day: "2026-12-09",
    routes: ["kills", "jumps"],
    systemIds: [30000142],
  }, activitySite());
  const rec = w["activity-2026-12-09"];
  const routes = rec.routes as Array<Record<string, unknown>>;
  assertEquals(routes.map((r) => r.route), ["jumps", "kills"]);
  const kills = routes[1];
  assertEquals(kills.files, 2);
  assertEquals((kills.missingHours as number[]).length, 22);
  const h0 = (kills.hours as Array<Record<string, unknown>>)[0];
  assertEquals(h0.totals, { npc_kills: 400, ship_kills: 2, pod_kills: 1 });
  assertEquals(h0.rows, [{
    system_id: 30000142,
    npc_kills: 100,
    ship_kills: 2,
    pod_kills: 1,
  }]);
  const j0 = (routes[0].hours as Array<Record<string, unknown>>)[0];
  assertEquals(j0.totals, { ship_jumps: 2050 });
});

Deno.test("systemActivity without systemIds stores totals only", async () => {
  const { w } = await run("systemActivity", {
    day: "2026-12-09",
    routes: ["kills"],
  }, activitySite());
  const h = (w["activity-2026-12-09"].routes as Array<
    { hours: Array<{ rows: unknown[] }> }
  >)[0].hours[0];
  assertEquals(h.rows, []);
});

Deno.test("systemActivity reuse recomputes missing hours for the time of the run", async () => {
  const args = { day: "2026-12-09", routes: ["kills"] };
  const early = Date.parse("2026-12-09T02:10:00Z");
  const ctx1 = createModelTestContext({ globalArgs });
  const s1 = activitySite();
  await M.systemActivity.execute({
    ...args,
    _fetch: s1.fetch,
    _sleep: noSleep,
    _now: () => early,
  }, ctx1.context);
  const first = written(ctx1)["activity-2026-12-09"];
  const missing1 = (first.routes as Array<{ missingHours: number[] }>)[0]
    .missingHours;
  assertEquals(missing1, []);
  const s2 = activitySite();
  const { w } = await run("systemActivity", args, s2, {
    "activity-2026-12-09": first,
  });
  const rec = w["activity-2026-12-09"];
  assertEquals(rec.source, "stored");
  assertEquals(
    (rec.routes as Array<{ missingHours: number[] }>)[0].missingHours.length,
    22,
  );
});

Deno.test("systemActivity stores a route without files as empty when the other has data", async () => {
  const s = site({
    "system-jumps/history/2026/2026-12-09": [{
      name: "system-jumps-2026-12-09_00-44-05.json.bz2",
      body: fixture("system-jumps-2026-12-09_00-44-05.json.bz2"),
      fileTime: "2026-12-09T00:44:05Z",
    }],
  });
  const { w } = await run("systemActivity", {
    day: "2026-12-09",
    routes: ["kills", "jumps"],
  }, s);
  const routes = w["activity-2026-12-09"].routes as Array<
    { route: string; files: number; missingHours: number[] }
  >;
  assertEquals(routes.map((r) => [r.route, r.files]), [["jumps", 1], [
    "kills",
    0,
  ]]);
  assertEquals(routes[1].missingHours.length, 24);
});

Deno.test("systemActivity counts an empty hourly file as a missing hour", async () => {
  const emptyArray = Uint8Array.from(
    atob("QlpoOTFBWSZTWR+mXYgAAAACAAAKIAAhAIKxdyRThQkB+mXYgA=="),
    (c) => c.charCodeAt(0),
  ); // bzip2 of "[]"
  const s = site({
    "system-kills/history/2026/2026-12-09": [
      {
        name: "system-kills-2026-12-09_00-44-05.json.bz2",
        body: fixture("system-kills-2026-12-09_00-44-05.json.bz2"),
        fileTime: "2026-12-09T00:44:05Z",
      },
      {
        name: "system-kills-2026-12-09_01-44-05.json.bz2",
        body: emptyArray,
        fileTime: "2026-12-09T01:44:05Z",
      },
    ],
  });
  const { w } = await run("systemActivity", {
    day: "2026-12-09",
    routes: ["kills"],
  }, s);
  const route = (w["activity-2026-12-09"].routes as Array<
    { files: number; missingHours: number[]; hours: unknown[] }
  >)[0];
  assertEquals(route.hours.length, 1);
  assertEquals(route.missingHours.includes(1), true);
  assertEquals(route.missingHours.length, 23);
});

Deno.test("systemActivity for a day without files fails clearly", async () => {
  await assertRejects(
    () =>
      run(
        "systemActivity",
        { day: "2026-12-01", routes: ["kills"] },
        activitySite(),
      ),
    Error,
    "no system-kills files for 2026-12-01",
  );
  await assertRejects(
    () =>
      run(
        "systemActivity",
        { day: "2024-12-01", routes: ["kills"] },
        activitySite(),
      ),
    Error,
    "system-kills-2024.tar.xz",
  );
});

// ---------------------------------------------------------------------------
// market orders
// ---------------------------------------------------------------------------

const ordersSite = () =>
  site({
    "market-orders": [{
      name: "market-orders-latest.v3.csv.bz2",
      body: fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2"),
    }],
    "market-orders/history/2026/2026-12-10": [
      {
        name: "market-orders-2026-12-10_11-45-06.v3.csv.bz2",
        body: fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2"),
        fileTime: "2026-12-10T11:45:06Z",
      },
      {
        name: "market-orders-2026-12-10_12-15-06.v3.csv.bz2",
        body: fixture("market-orders-2026-12-10_12-45-06.v3.csv.bz2"), // truncated
        fileTime: "2026-12-10T12:15:06Z",
      },
      {
        name: "market-orders-2026-12-10_12-45-06.v3.csv.bz2",
        body: fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2"),
        fileTime: "2026-12-10T12:45:06Z",
      },
    ],
  });

const ordersDefaults = {
  at: "latest",
  side: "both",
  mode: "summary",
  maxRows: 5000,
};

Deno.test("marketOrders summary per location, type and side", async () => {
  const { w } = await run("marketOrders", {
    ...ordersDefaults,
    typeIds: [44992],
  }, ordersSite());
  const rec = w["market-orders-latest"];
  assertEquals(rec.ordersInSnapshot, 100_006);
  assertEquals(rec.matchedOrders, 6);
  const summary = rec.summary as Array<Record<string, unknown>>;
  assertEquals(summary.length, 3);
  const jitaSell = summary.find((s) =>
    s.location_id === 60003760 && !s.is_buy_order
  )!;
  assertEquals(jitaSell.orders, 3);
  assertEquals(jitaSell.best_price, 5_200_000);
  assertEquals(jitaSell.volume, 1100);
  // p5 ignores the 99M order (over 10x best): 5% of 100 units = 5 at 5.2M.
  assertEquals(jitaSell.p5_price, 5_200_000);
  const jitaBuy = summary.find((s) =>
    s.location_id === 60003760 && s.is_buy_order
  )!;
  assertEquals(jitaBuy.best_price, 5_000_000);
  assertEquals(jitaBuy.p5_price, 5_000_000); // the 1-ISK junk bid is outside the band
  const structure = summary.find((s) => s.location_id === 1035466617946)!;
  assertEquals(structure.region_id, 10000043);
});

Deno.test("marketOrders orders mode and side filter", async () => {
  const { w } = await run("marketOrders", {
    ...ordersDefaults,
    typeIds: [44992],
    locationIds: [60003760],
    side: "buy",
    mode: "orders",
  }, ordersSite());
  const orders = w["market-orders-latest"].orders as Array<
    Record<string, unknown>
  >;
  assertEquals(orders.map((o) => o.order_id), [4, 5]); // best bid first
  assertEquals(orders[0].range, "station");
  assertEquals(w["market-orders-latest"].summary, []);
});

Deno.test("marketOrders at a time skips a truncated snapshot for the next one", async () => {
  const { w } = await run("marketOrders", {
    ...ordersDefaults,
    at: "2026-12-10T12:00:00Z",
    typeIds: [44992],
  }, ordersSite());
  const rec = w["market-orders-20261210-120000"];
  assertEquals(
    (rec.file as { name: string }).name,
    "market-orders-2026-12-10_12-45-06.v3.csv.bz2",
  );
  assertEquals((rec.rejected as Array<{ file: string }>).map((r) => r.file), [
    "market-orders-2026-12-10_12-15-06.v3.csv.bz2",
  ]);
  assertEquals(rec.snapshotTime, "2026-12-10T12:45:06.000Z");
});

Deno.test("marketOrders needs a type, location or system filter", async () => {
  const s = ordersSite();
  await assertRejects(
    () => run("marketOrders", { ...ordersDefaults, regionIds: [10000002] }, s),
    Error,
    "typeIds, locationIds or systemIds",
  );
  await assertRejects(
    () =>
      run("marketOrders", {
        ...ordersDefaults,
        at: "2020-01-01T00:00:00Z",
        typeIds: [34],
      }, s),
    Error,
    "2021-06-19",
  );
  assertEquals(s.seen.length, 0);
});

Deno.test("marketOrders orders mode keeps the best prices when truncated", async () => {
  const { w } = await run("marketOrders", {
    ...ordersDefaults,
    typeIds: [44992],
    systemIds: [30000142],
    mode: "orders",
    maxRows: 2,
  }, ordersSite());
  const rec = w["market-orders-latest"];
  // The best sell (lowest) and the best buy (highest), not the first two rows.
  assertEquals(
    (rec.orders as Array<{ order_id: number }>).map((o) => o.order_id),
    [1, 4],
  );
  assertEquals(rec.truncated, true);
});

Deno.test("bestOrders takes ranks in turn across types and sides", () => {
  const o = (
    order_id: number,
    type_id: number,
    buy: boolean,
    price: number,
  ) => ({
    order_id,
    location_id: 1,
    system_id: null,
    region_id: null,
    type_id,
    is_buy_order: buy,
    price,
    volume_remain: 1,
    volume_total: 1,
    min_volume: null,
    range: "",
    duration: null,
    issued: "",
  });
  const all = [
    o(1, 34, false, 5),
    o(2, 34, false, 4),
    o(3, 34, false, 6),
    o(4, 34, true, 3),
    o(5, 34, true, 2),
    o(6, 35, false, 9),
  ];
  assertEquals(bestOrders(all, 3).kept.map((x) => x.order_id), [2, 4, 6]);
  assertEquals(bestOrders(all, 4).kept.map((x) => x.order_id), [2, 1, 4, 6]);
  assertEquals(bestOrders(all, 10).kept.map((x) => x.order_id), [
    2,
    1,
    3,
    4,
    5,
    6,
  ]);
});

Deno.test("bestOrders applies the byte budget in rank order too", () => {
  const o = (order_id: number, type_id: number, price: number) => ({
    order_id,
    location_id: 1,
    system_id: null,
    region_id: null,
    type_id,
    is_buy_order: false,
    price,
    volume_remain: 1,
    volume_total: 1,
    min_volume: null,
    range: "",
    duration: null,
    issued: "",
  });
  const all = [o(1, 34, 5), o(2, 34, 4), o(3, 34, 6), o(4, 35, 9), o(5, 36, 1)];
  const one = JSON.stringify(all[0]).length + 1;
  // Room for three orders: the best of each of the three types.
  const r = bestOrders(all, 100, one * 3 + 2);
  assertEquals(r.kept.map((x) => x.order_id), [2, 4, 5]);
  assertEquals(r.budgetCut, true);
  assertEquals(bestOrders(all, 100).budgetCut, false);
});

Deno.test("marketOrders: a failed download fails the run instead of using another snapshot", async () => {
  const s = ordersSite();
  const failing = (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("12-15-06.v3.csv.bz2")) {
      return Promise.reject(new TypeError("connection reset"));
    }
    return s.fetch(input, init);
  };
  await assertRejects(
    () =>
      run("marketOrders", {
        ...ordersDefaults,
        at: "2026-12-10T12:00:00Z",
        typeIds: [44992],
      }, { ...s, fetch: failing as typeof fetch }),
    Error,
    "connection reset",
  );
});

Deno.test("marketOrders reuses a stored snapshot result while the candidates are unchanged", async () => {
  const args = {
    ...ordersDefaults,
    at: "2026-12-10T12:00:00Z",
    typeIds: [44992],
  };
  const first = await run("marketOrders", args, ordersSite());
  const name = "market-orders-20261210-120000";
  const s = ordersSite();
  const second = await run("marketOrders", args, s, { [name]: first.w[name] });
  assertEquals(second.w[name].source, "stored");
  assertEquals(s.seen, [
    `${BASE}/market-orders/history/2026/2026-12-10/index.json`,
  ]);
});

Deno.test("marketOrders reuse survives a later snapshot appearing that day", async () => {
  const args = {
    ...ordersDefaults,
    at: "2026-12-10T12:00:00Z",
    typeIds: [44992],
  };
  const name = "market-orders-20261210-120000";
  const first = await run("marketOrders", args, ordersSite());
  const withLater = site({
    "market-orders/history/2026/2026-12-10": [
      {
        name: "market-orders-2026-12-10_11-45-06.v3.csv.bz2",
        body: fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2"),
        fileTime: "2026-12-10T11:45:06Z",
      },
      {
        name: "market-orders-2026-12-10_12-15-06.v3.csv.bz2",
        body: fixture("market-orders-2026-12-10_12-45-06.v3.csv.bz2"),
        fileTime: "2026-12-10T12:15:06Z",
      },
      {
        name: "market-orders-2026-12-10_12-45-06.v3.csv.bz2",
        body: fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2"),
        fileTime: "2026-12-10T12:45:06Z",
      },
      {
        name: "market-orders-2026-12-10_13-15-06.v3.csv.bz2",
        body: fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2"),
        fileTime: "2026-12-10T13:15:06Z",
      },
    ],
  });
  const second = await run("marketOrders", args, withLater, {
    [name]: first.w[name],
  });
  assertEquals(second.w[name].source, "stored");
  assertEquals(withLater.seen.length, 1);
});

Deno.test("marketOrders: a short snapshot whose size differs from its index fails the run", async () => {
  // The index lists 12:15 at the full snapshot's size, but the short file
  // arrives: a file being replaced, not a bad snapshot to skip.
  const full = fixture("market-orders-2026-12-10_12-15-06.v3.csv.bz2");
  const short = fixture("market-orders-2026-12-10_12-45-06.v3.csv.bz2");
  const swapped = site({
    "market-orders/history/2026/2026-12-10": [
      {
        name: "market-orders-2026-12-10_12-15-06.v3.csv.bz2",
        body: full,
        fileTime: "2026-12-10T12:15:06Z",
      },
    ],
  }, {
    "market-orders/history/2026/2026-12-10/market-orders-2026-12-10_12-15-06.v3.csv.bz2":
      () => new Response(short as BodyInit),
  });
  await assertRejects(
    () =>
      run("marketOrders", {
        ...ordersDefaults,
        at: "2026-12-10T12:00:00Z",
        typeIds: [44992],
      }, swapped),
    Error,
    "probably being replaced",
  );
});

Deno.test("marketOrders rejects impossible times", async () => {
  for (const at of ["2026-02-30T10:00:00Z", "2026-12-10T24:00:00Z"]) {
    await assertRejects(
      () =>
        run("marketOrders", { ...ordersDefaults, at, typeIds: [34] }, site({})),
      Error,
      "invalid time",
    );
  }
});

Deno.test("summarise: p5 over the best 5% of volume within the band", () => {
  const s = summarise({
    location_id: 1,
    system_id: null,
    region_id: null,
    type_id: 34,
    is_buy_order: false,
    prices: [10, 11, 12, 500],
    volumes: [10, 10, 180, 1000],
  });
  // Band: <= 100 (10x best). Band volume 200; 5% = 10 units, all at 10.
  assertEquals(s.p5_price, 10);
  assertEquals(s.best_price, 10);
  assertEquals(s.volume, 1200);
});

// ---------------------------------------------------------------------------
// public contracts
// ---------------------------------------------------------------------------

const contractsSite = () =>
  site({
    "public-contracts": [{
      name: "public-contracts-latest.v2.tar.bz2",
      body: fixture("public-contracts-latest.v2.tar.bz2"),
    }],
  });

const contractDefaults = {
  at: "latest",
  maxContracts: 1000,
  maxItemsPerContract: 200,
};

Deno.test("publicContracts filters by item type and attaches items, bids and dynamic attributes", async () => {
  const { w } = await run("publicContracts", {
    ...contractDefaults,
    typeIds: [44992],
    regionIds: [10000002],
  }, contractsSite());
  const rec = w["contracts-latest"];
  assertEquals(rec.contractsInSnapshot, 124); // 4 + 120 filler
  const contracts = rec.contracts as Array<Record<string, unknown>>;
  assertEquals(contracts.map((c) => c.contract_id), [500]);
  assertEquals(contracts[0].title, "PLEX, cheap");
  assertEquals((contracts[0].items as unknown[]).length, 2);
  assertEquals(rec.snapshotTime, "2026-12-11T08:30:42Z");

  const auction = await run("publicContracts", {
    ...contractDefaults,
    contractTypes: ["auction"],
  }, contractsSite());
  const [a] = auction.w["contracts-latest"].contracts as Array<
    Record<string, unknown>
  >;
  assertEquals(a.title, 'say "hi"\nsecond line');
  assertEquals(a.for_corporation, false);
  assertEquals((a.bids as Array<{ amount: number }>).map((b) => b.amount), [
    700,
    500,
  ]);
  const [item] = a.items as Array<Record<string, unknown>>;
  assertEquals(item.dynamic, {
    mutator_type_id: 47778,
    source_type_id: 400,
    created_by: 9002,
    attributes: { "4": 0.5, "20": 12.25 },
  });
});

Deno.test("publicContracts keeps numeric-looking titles as text", async () => {
  const { w } = await run("publicContracts", {
    ...contractDefaults,
    contractIds: [503],
  }, contractsSite());
  assertEquals(
    (w["contracts-latest"].contracts as Array<{ title: unknown }>)[0].title,
    "123",
  );
});

Deno.test("an empty contracts snapshot fails instead of being stored", async () => {
  const s = site({
    "public-contracts": [{
      name: "public-contracts-latest.v2.tar.bz2",
      body: fixture("public-contracts-empty.v2.tar.bz2"),
    }],
  });
  await assertRejects(
    () =>
      run("publicContracts", { ...contractDefaults, regionIds: [10000002] }, s),
    Error,
    "empty or truncated",
  );
});

Deno.test("publicContracts needs a filter", async () => {
  await assertRejects(
    () => run("publicContracts", contractDefaults, contractsSite()),
    Error,
    "at least one filter",
  );
});

// ---------------------------------------------------------------------------
// holds
// ---------------------------------------------------------------------------

Deno.test("a refusal is recorded as everef-hold, and later runs honour it", async () => {
  const s = site({}, {
    "killmails/totals.json": () => new Response("blocked", { status: 403 }),
  });
  const ctx = createModelTestContext({ globalArgs });
  await assertRejects(() =>
    M.killmailTotals.execute(
      { _fetch: s.fetch, _sleep: noSleep, _now: now },
      ctx.context,
    )
  );
  const hold = written(ctx)["everef-hold"];
  assertEquals(hold.host, "data.everef.net");
  assertEquals(Date.parse(hold.until as string), NOW + 3_600_000);

  const s2 = site({}, { "killmails/totals.json": () => Response.json({}) });
  await assertRejects(
    () => run("killmailTotals", {}, s2, { "everef-hold": hold }),
    Error,
    "paused until",
  );
  assertEquals(s2.seen.length, 0);
});

Deno.test("a stored hold ends a day after it was recorded, whatever its until", async () => {
  const hold = (recordedAgo: number) => ({
    until: "2036-12-08T00:00:00.000Z",
    reason: "HTTP 429 from older code",
    host: "data.everef.net",
    recordedAt: new Date(NOW - recordedAgo).toISOString(),
  });
  const totals = () => Response.json({ "20261209": 5 });
  const s1 = site({}, { "killmails/totals.json": totals });
  await assertRejects(
    () => run("killmailTotals", {}, s1, { "everef-hold": hold(3_600_000) }),
    Error,
    "paused until 2026-12-12T08:00:00.000Z",
  );
  assertEquals(s1.seen.length, 0);
  const s2 = site({}, { "killmails/totals.json": totals });
  const { w } = await run("killmailTotals", {}, s2, {
    "everef-hold": hold(2 * 86_400_000),
  });
  assertEquals(w["killmails-totals"].days, { "2026-12-09": 5 });
});

Deno.test("a hold recorded with a clock running ahead is ignored", async () => {
  const totals = () => Response.json({ "20261209": 5 });
  for (const recordedAt of ["2036-12-08T00:00:00.000Z", "not a time"]) {
    const s = site({}, { "killmails/totals.json": totals });
    const { w } = await run("killmailTotals", {}, s, {
      "everef-hold": {
        until: "2036-12-08T01:00:00.000Z",
        reason: "HTTP 429",
        host: "data.everef.net",
        recordedAt,
      },
    });
    assertEquals(w["killmails-totals"].days, { "2026-12-09": 5 });
  }
});

Deno.test("a pause waited out during the run is not recorded", async () => {
  let t = NOW;
  let calls = 0;
  const s = site({}, {
    "killmails/totals.json": () =>
      calls++ === 0
        ? new Response("busy", { status: 429, headers: { "Retry-After": "5" } })
        : Response.json({ "20261209": 5 }),
  });
  const ctx = createModelTestContext({ globalArgs });
  await M.killmailTotals.execute({
    _fetch: s.fetch,
    _sleep: (ms: number) => {
      t += ms;
      return Promise.resolve();
    },
    _now: () => t,
  }, ctx.context);
  const names = Object.keys(written(ctx));
  assertEquals(names, ["killmails-totals"]);
});

Deno.test("a hold recorded by another everef behavior is honoured", async () => {
  const s = site({}, { "killmails/totals.json": () => Response.json({}) });
  const ctx = createModelTestContext({ globalArgs });
  const withQuery = {
    ...ctx.context,
    queryData: () =>
      Promise.resolve([{
        attributes: {
          until: new Date(NOW + 7_200_000).toISOString(),
          reason: "HTTP 429 from another behavior",
          host: "data.everef.net",
          recordedAt: new Date(NOW).toISOString(),
        },
      }]),
  };
  await assertRejects(
    () =>
      M.killmailTotals.execute(
        { _fetch: s.fetch, _sleep: noSleep, _now: now },
        withQuery,
      ),
    Error,
    "another behavior",
  );
  assertEquals(s.seen.length, 0);
});

Deno.test("if other behaviors' holds can't be read, nothing is sent", async () => {
  const s = site({}, { "killmails/totals.json": () => Response.json({}) });
  const ctx = createModelTestContext({ globalArgs });
  const failing = {
    ...ctx.context,
    queryData: () => Promise.reject(new Error("datastore unavailable")),
  };
  await assertRejects(
    () =>
      M.killmailTotals.execute(
        { _fetch: s.fetch, _sleep: noSleep, _now: now },
        failing,
      ),
    Error,
    "datastore unavailable",
  );
  assertEquals(s.seen.length, 0);
});

Deno.test("the userAgent global argument must be printable ASCII", () => {
  const ok = GlobalArgsSchema.safeParse({
    userAgent: "my-app/1.0 (+https://example.org)",
  });
  assertEquals(ok.success, true);
  const bad = GlobalArgsSchema.safeParse({
    userAgent: "my-app/1.0 — me@example.org",
  });
  assertEquals(bad.success, false);
});

Deno.test("checkDay validates real dates and the range", () => {
  assertEquals(checkDay("2026-12-11", "2007-12-05", NOW, "x"), "2026-12-11");
});

/**
 * A site whose file is newer than its index entry (as wars-current.json is):
 * the index lists "[1,2,3]" (7 bytes), the file is served as `body` with
 * `lastModified`, and a HEAD reports the same.
 */
function laggingIndex(body: string, lastModified: string) {
  return site(
    { wars: [{ name: "wars-current.json", body: "[1,2,3]" }] },
    {
      "wars/wars-current.json": (init) =>
        new Response(init?.method === "HEAD" ? null : body, {
          headers: {
            "Last-Modified": lastModified,
            "Content-Length": String(new TextEncoder().encode(body).length),
          },
        }),
    },
  );
}

Deno.test("file: a file newer than its index entry is reused while a HEAD shows it unchanged", async () => {
  const args = { path: "wars/wars-current.json", maxBytes: 4_000_000 };
  const name = "file-wars-wars-current.json";
  const lm = "Fri, 11 Dec 2026 16:02:12 GMT";
  const first = await run("file", args, laggingIndex("[1,2,3,4]", lm));
  const rec = first.w[name];
  assertEquals(rec.data, [1, 2, 3, 4]);
  assert(
    (rec.sourceKey as string).endsWith(
      `;served=wars/wars-current.json@9@${lm}`,
    ),
    rec.sourceKey as string,
  );

  // Same index entry, same file: one index request and one HEAD.
  const s2 = laggingIndex("[1,2,3,4]", lm);
  const second = await run("file", args, s2, { [name]: rec });
  assertEquals(second.w[name].source, "stored");
  assertEquals(second.w[name].sourceKey, rec.sourceKey);
  assertEquals(s2.methods, ["GET", "HEAD"]);

  // Rewritten again (new Last-Modified): downloaded again.
  const later = "Fri, 11 Dec 2026 17:02:12 GMT";
  const s3 = laggingIndex("[1,2,3,5]", later);
  const third = await run("file", args, s3, { [name]: rec });
  assertEquals(third.w[name].source, "everef");
  assertEquals(third.w[name].data, [1, 2, 3, 5]);
  assertEquals(s3.methods, ["GET", "HEAD", "GET"]);

  // Same time but another size: downloaded again.
  const s4 = laggingIndex("[1,2,3,44]", lm);
  const fourth = await run("file", args, s4, { [name]: rec });
  assertEquals(fourth.w[name].source, "everef");

  // The index caught up (new entry): the normal key, no HEAD.
  const s5 = site({ wars: [{ name: "wars-current.json", body: "[1,2,3,4]" }] });
  const fifth = await run("file", args, s5, { [name]: rec });
  assertEquals(fifth.w[name].source, "everef");
  assert(!(fifth.w[name].sourceKey as string).includes(";served="));
  assertEquals(s5.methods, ["GET", "GET"]);

  // A different query never reuses, and sends no HEAD.
  const s6 = laggingIndex("[1,2,3,4]", lm);
  await run("file", { ...args, maxBytes: 3_000_000 }, s6, { [name]: rec });
  assertEquals(s6.methods, ["GET", "GET"]);
});

Deno.test("servedFiles parses served entries and refuses malformed ones", () => {
  assertEquals(
    servedFiles(";served=a/b.json@12@Fri, 11 Dec 2026 16:02:12 GMT"),
    [{
      path: "a/b.json",
      size: 12,
      lastModified: "Fri, 11 Dec 2026 16:02:12 GMT",
    }],
  );
  assertEquals(servedFiles(";served=a@1@x;served=b@2@y")?.length, 2);
  assertEquals(servedFiles(";unverified"), null);
  assertEquals(servedFiles(";served=a@x@y"), null);
  assertEquals(servedFiles("x;served=a@1@y"), null);
  assertEquals(servedFiles(""), null);
});

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

Deno.test("marketHistory refuses an empty number cell instead of storing 0", async () => {
  // bzip2 of a file whose matching row has no average.
  const s = site({
    "market-history/2026": [{
      name: "market-history-2026-12-08.csv.bz2",
      body: b64(
        "QlpoOTFBWSZTWUTY6q8AABxbgBAQAAd/4AAAruffoCAAdRFNPJNqNHqB6gGjCFMptR6m1GaTQBoAXSJfBLbjni8GCLlVlbTAHRk9gxJbCaYHCRBzHgVNegvbz4vpWyhOD8XogOEYzYy4yjKjwNtYLQEJ1giM/xdyRThQkETY6q8=",
      ),
    }],
  });
  await assertRejects(
    () =>
      run("marketHistory", {
        from: "2026-12-08",
        to: "2026-12-08",
        typeIds: [34],
        maxRows: 100,
      }, s),
    Error,
    "average is empty",
  );
});

Deno.test("systemActivity refuses a count that is not a number", async () => {
  // bzip2 of [{"system_id":30000142,"npc_kills":"many",...}]
  const s = site({
    "system-kills/history/2026/2026-12-09": [{
      name: "system-kills-2026-12-09_00-44-05.json.bz2",
      body: b64(
        "QlpoOTFBWSZTWeWzn3YAAA5bgEAAEAR8EAAKrm/MKiAAVFNAAAAARqaRkYjQ0B7Uj2+G04gyjm7FyTWVFpBE1v7Y1evhvbtgyiAINU60/jIGHQaYPb+LuSKcKEhy2c+7AA==",
      ),
      fileTime: "2026-12-09T00:44:05Z",
    }],
  });
  await assertRejects(
    () =>
      run("systemActivity", {
        day: "2026-12-09",
        routes: ["kills"],
        systemIds: [30000142],
      }, s),
    Error,
    "npc_kills of system 30000142 is not a number",
  );
});

Deno.test("structures: a known field with the wrong type is reported by name", async () => {
  const entries: Record<string, unknown> = {};
  for (let i = 0; i < 120; i++) {
    entries[String(1_100_000_000_000 + i)] = {
      structure_id: 1_100_000_000_000 + i,
      region_id: 10000099,
    };
  }
  entries["1035466617946"] = {
    structure_id: 1035466617946,
    owner_id: "98000001",
    region_id: 10000043,
  };
  const s = site({
    structures: [{
      name: "structures-latest.v2.json",
      body: JSON.stringify(entries),
    }],
  });
  await assertRejects(
    () =>
      run("structures", {
        day: "latest",
        regionIds: [10000043],
        maxStructures: 10,
      }, s),
    Error,
    "unexpected owner_id",
  );
  // Elsewhere in the file it doesn't matter: only kept entries are checked.
  const { w } = await run("structures", {
    day: "latest",
    regionIds: [10000099],
    maxStructures: 10,
  }, s);
  assertEquals(w["structures-latest"].count, 10);
});
