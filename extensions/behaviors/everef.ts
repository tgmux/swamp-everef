/**
 * EVE Ref behavior for swamp: read EVE Ref's public EVE Online datasets
 * (https://data.everef.net/, docs: https://docs.everef.net/datasets/) into
 * versioned swamp data that workflows and CEL expressions can use.
 *
 * Most EVE Ref files are far larger than one swamp data record should be (a
 * killmail day is ~40 MB decoded, an order-book snapshot ~225 MB), so the
 * methods that read them decode in memory, keep only what matches their
 * filters, and store that. Directory listings (`index.json`) give each file's
 * etag and size: a stored result is reused while its source files are
 * unchanged, and `changes` reports which files were added or rewritten.
 *
 * Every request carries the caller's User-Agent and is spaced (default 5/s).
 * A refusal (HTTP 403, 420, 429) is recorded as an `everef-hold` resource that
 * every `everef` behavior in the repository honours.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  cleanPath,
  DEFAULT_BASE_URL,
  EverefClient,
  EverefError,
  type EverefHead,
  type EverefLogLevel,
  type Hold,
  MAX_HOLD_MS,
  MIN_INTERVAL_FLOOR_MS,
  USER_AGENT_PATTERN,
} from "./_lib/everef_client.ts";
import {
  bunzip2,
  bunzip2Chunks,
  columnIndex,
  CsvStream,
  TooLargeError,
  untar,
} from "./_lib/archive.ts";

// ---------------------------------------------------------------------------
// Global arguments
// ---------------------------------------------------------------------------

/** Global arguments shared by every method of an `everef` behavior. */
export const GlobalArgsSchema = z.object({
  userAgent: z.string().trim().min(8).regex(
    USER_AGENT_PATTERN,
    "printable ASCII only (HTTP headers can't carry characters like an em dash)",
  ).describe(
    "User-Agent sent on every request: name your app and give contact details (email or project URL). Printable ASCII.",
  ),
  baseUrl: z.url({ protocol: /^https$/ }).default(DEFAULT_BASE_URL).describe(
    "EVE Ref dataset base URL.",
  ),
  minIntervalMs: z.number().int().min(MIN_INTERVAL_FLOOR_MS).default(200)
    .describe(
      "Minimum spacing between requests of one run in milliseconds (default 200 = 5/s; floor 100).",
    ),
  maxWaitSeconds: z.number().int().min(10).max(900).default(60).describe(
    "Longest pause a run waits out (e.g. after HTTP 429); a longer one fails the run and is recorded for later runs.",
  ),
  requestTimeoutSeconds: z.number().int().min(10).max(600).default(120)
    .describe("Time limit for one request, download included."),
  maxDownloadMB: z.number().int().min(1).max(256).default(64).describe(
    "Largest file downloaded, in MiB as sent (compressed). Order-book snapshots are ~21 MB.",
  ),
  maxDecodedMB: z.number().int().min(16).max(2048).default(512).describe(
    "Largest decompressed size accepted, in MiB. Order-book snapshots decode to ~225 MB.",
  ),
});

/** Validated global arguments. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TYPE = "@telecommuting/everef";
const HOLD_INSTANCE = "everef-hold";
const MiB = 1024 * 1024;
const FIRST_KILLMAIL_DAY = "2007-12-05";
const FIRST_STRUCTURES_DAY = "2024-03-27"; // first v2 structure snapshot
const FIRST_ACTIVITY_DAY = "2017-11-29";
const FIRST_ORDERS_TIME = "2021-06-19T00:00:00Z";
const FIRST_CONTRACTS_TIME = "2021-06-17T00:00:00Z"; // first v2 snapshot
const FIRST_MARKET_HISTORY_DAY = "2003-05-06"; // EVE's launch; files start later
const MIN_SNAPSHOT_ORDERS = 100_000;
/**
 * Fewest structures or contracts a snapshot may hold: EVE Ref has published
 * empty or truncated files, and a stored empty answer would be reused.
 * (Real ones: 1,000-20,000 structures, ~45,000 contracts.)
 */
const MIN_SNAPSHOT_ROWS = 100; // fewer: an empty or truncated snapshot
const MAX_SNAPSHOT_TRIES = 4;
const THE_FORGE = 10000002;
/**
 * Part of every reuse key: bump it when a change alters what a method stores
 * for the same files and query, so results stored by older code are not
 * reused.
 */
const RESULT_VERSION = 5;
/** How far ahead a hold's recordedAt may be (another machine's clock). */
const CLOCK_SKEW_MS = 3_600_000;
/**
 * Most JSON one result's rows may take. swamp stops returning a run's
 * resources inline past 16 MiB; rows past this budget are dropped and the
 * result is marked truncated.
 */
const RECORD_BUDGET = 12 * 1024 * 1024;
const REFRESH_HOLD_EVERY = 20; // requests between re-reads of the shared hold

// ---------------------------------------------------------------------------
// Schemas: EVE Ref
// ---------------------------------------------------------------------------

/** One file in an EVE Ref `index.json`. */
const IndexFile = z.looseObject({
  name: z.string().min(1),
  url: z.string().optional(),
  size: z.number().int().nonnegative(),
  etag: z.string().optional(),
  last_modified: z.string().optional(),
  file_time: z.string().optional(),
  type: z.string().optional(),
});

/** An EVE Ref `index.json`. */
const IndexDoc = z.looseObject({
  path: z.string().optional(),
  files: z.array(IndexFile).default([]),
  directories: z.array(
    z.looseObject({ name: z.string(), index_url: z.string().optional() }),
  ).default([]),
});

type IndexDocT = z.infer<typeof IndexDoc>;

// ---------------------------------------------------------------------------
// Schemas: stored records
// ---------------------------------------------------------------------------

const FileRef = z.object({
  name: z.string(),
  path: z.string().describe("Path under the base URL"),
  url: z.string(),
  size: z.number().int().describe("Size in bytes as stored (compressed)"),
  etag: z.string().nullable(),
  lastModified: z.string().nullable().describe(
    "When EVE Ref last wrote the file",
  ),
  fileTime: z.string().nullable().describe(
    "Data time from the index (the day for day files, the scrape time for snapshots)",
  ),
});

type FileRefT = z.infer<typeof FileRef>;

const Source = z.enum(["everef", "stored"]).describe(
  "everef: fetched now; stored: the source files were unchanged, so the stored result was reused",
);

const IndexRecord = z.object({
  path: z.string(),
  url: z.string(),
  fetchedAt: z.string(),
  fileCount: z.number().int(),
  directoryCount: z.number().int(),
  files: z.array(FileRef),
  directories: z.array(z.string()),
});

const Baseline = z.record(
  z.string(),
  z.object({
    etag: z.string().nullable(),
    size: z.number().int(),
    lastModified: z.string().nullable(),
  }),
);

const ChangesRecord = z.object({
  path: z.string(),
  match: z.string().nullable(),
  url: z.string(),
  checkedAt: z.string(),
  previousCheckedAt: z.string().nullable(),
  firstRun: z.boolean().describe(
    "True when there was no earlier baseline (or its match differed): every file is listed as added",
  ),
  added: z.array(FileRef),
  changed: z.array(FileRef.extend({
    previous: z.object({
      etag: z.string().nullable(),
      size: z.number().int(),
      lastModified: z.string().nullable(),
    }),
  })),
  removed: z.array(z.string()),
  changedCount: z.number().int().describe("added + changed"),
  unchangedCount: z.number().int(),
  baseline: Baseline.describe(
    "Every matching file as seen now, for the next run",
  ),
});

const TotalsRecord = z.object({
  dataset: z.enum(["killmails", "market-history"]),
  url: z.string(),
  fetchedAt: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  days: z.record(z.string(), z.number()).describe(
    "Count per UTC day, keyed YYYY-MM-DD (killmails: archive members; market history: rows)",
  ),
  dayCount: z.number().int(),
  total: z.number(),
});

const Participant = z.looseObject({
  character_id: z.number().int().optional(),
  corporation_id: z.number().int().optional(),
  alliance_id: z.number().int().optional(),
  faction_id: z.number().int().optional(),
  ship_type_id: z.number().int().optional(),
});

const Killmail = z.looseObject({
  killmail_id: z.number().int(),
  killmail_hash: z.string().optional(),
  killmail_time: z.string(),
  solar_system_id: z.number().int(),
  victim: Participant,
  attackers: z.array(Participant),
});

type KillmailT = z.infer<typeof Killmail>;

const KillmailsRecord = z.object({
  day: z.string(),
  query: z.record(z.string(), z.unknown()),
  file: FileRef,
  sourceKey: z.string(),
  fetchedAt: z.string(),
  source: Source,
  archiveMembers: z.number().int(),
  otherDayMembers: z.number().int().describe(
    "Archive members whose killmail_time is another day (EVE Ref archives can hold them); skipped",
  ),
  duplicates: z.number().int(),
  killsOfDay: z.number().int(),
  matched: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean().describe(
    "More kills matched than were kept (maxKills, or the ~12 MB record budget)",
  ),
  kills: z.array(Killmail),
});

/**
 * One structure as EVE Ref's v2 file has it. Only `structure_id` is always
 * there; the rest come with ESI details (docking access) and EVE Ref's own
 * tracking. Other fields are kept as they are.
 */
const StructureEntry = z.looseObject({
  structure_id: z.number(),
  name: z.string().nullish(),
  owner_id: z.number().nullish().describe("Owner corporation"),
  solar_system_id: z.number().nullish(),
  constellation_id: z.number().nullish(),
  region_id: z.number().nullish(),
  type_id: z.number().nullish(),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() })
    .nullish(),
  is_gettable_structure: z.boolean().nullish(),
  last_structure_get: z.string().nullish(),
  is_public_structure: z.boolean().nullish(),
  last_seen_public_structure: z.string().nullish(),
  is_market_structure: z.boolean().nullish(),
  last_seen_market_structure: z.string().nullish(),
  first_seen: z.string().nullish(),
});

const StructuresRecord = z.object({
  snapshot: z.string().describe("'latest' or the UTC day asked for"),
  snapshotTime: z.string().nullable().describe(
    "When EVE Ref took the snapshot (from the file's time or name); for latest files without one, when the file was uploaded",
  ),
  query: z.record(z.string(), z.unknown()),
  file: FileRef,
  sourceKey: z.string(),
  fetchedAt: z.string(),
  source: Source,
  totalInFile: z.number().int(),
  matched: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  structures: z.array(StructureEntry),
});

const FileRecord = z.object({
  path: z.string(),
  query: z.record(z.string(), z.unknown()),
  file: FileRef,
  sourceKey: z.string(),
  fetchedAt: z.string(),
  source: Source,
  bytes: z.number().int().describe("Size of the JSON as decoded"),
  data: z.unknown(),
});

const HistoryRow = z.object({
  date: z.string(),
  region_id: z.number().int(),
  type_id: z.number().int(),
  average: z.number(),
  highest: z.number(),
  lowest: z.number(),
  volume: z.number(),
  order_count: z.number(),
});

const MarketHistoryRecord = z.object({
  from: z.string(),
  to: z.string(),
  query: z.record(z.string(), z.unknown()),
  files: z.array(FileRef),
  missingDays: z.array(z.string()).describe(
    "Days with no file in EVE Ref's index",
  ),
  sourceKey: z.string(),
  fetchedAt: z.string(),
  source: Source,
  matched: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  rows: z.array(HistoryRow),
});

const KillsRow = z.object({
  system_id: z.number().int(),
  npc_kills: z.number(),
  ship_kills: z.number(),
  pod_kills: z.number(),
});

const JumpsRow = z.object({
  system_id: z.number().int(),
  ship_jumps: z.number(),
});

const ActivityHour = z.object({
  file: z.string(),
  fileTime: z.string().nullable().describe(
    "When EVE Ref fetched the file; the counts cover roughly the hour before ESI last updated them",
  ),
  systems: z.number().int().describe("Systems with activity in the file"),
  totals: z.record(z.string(), z.number()),
  rows: z.array(z.union([KillsRow, JumpsRow])).describe(
    "Rows for the systemIds asked for (empty without systemIds); a system missing from a file had 0",
  ),
});

const ActivityRoute = z.object({
  route: z.enum(["kills", "jumps"]),
  files: z.number().int(),
  missingHours: z.array(z.number().int()).describe(
    "UTC hours of the day (0-23) without a file; for today, up to the last full hour",
  ),
  hours: z.array(ActivityHour),
});

const ActivityRecord = z.object({
  day: z.string(),
  query: z.record(z.string(), z.unknown()),
  files: z.array(FileRef),
  sourceKey: z.string(),
  fetchedAt: z.string(),
  source: Source,
  routes: z.array(ActivityRoute),
});

const OrderSummary = z.object({
  location_id: z.number(),
  system_id: z.number().nullable(),
  region_id: z.number().nullable(),
  type_id: z.number(),
  is_buy_order: z.boolean(),
  orders: z.number().int(),
  volume: z.number().describe("Sum of volume_remain"),
  best_price: z.number().describe("Lowest sell or highest buy"),
  p5_price: z.number().describe(
    "Volume-weighted average of the best 5% of volume, counting only orders within 10x of the best price",
  ),
  wavg_price: z.number().describe("Volume-weighted average of every order"),
});

const Order = z.object({
  order_id: z.number(),
  location_id: z.number(),
  system_id: z.number().nullable(),
  region_id: z.number().nullable(),
  type_id: z.number(),
  is_buy_order: z.boolean(),
  price: z.number(),
  volume_remain: z.number(),
  volume_total: z.number(),
  min_volume: z.number().nullable(),
  range: z.string(),
  duration: z.number().nullable(),
  issued: z.string(),
});
type OrderT = z.infer<typeof Order>;

const Rejected = z.object({ file: z.string(), reason: z.string() });

const MarketOrdersRecord = z.object({
  at: z.string().describe("'latest' or the time asked for"),
  mode: z.enum(["summary", "orders"]),
  query: z.record(z.string(), z.unknown()),
  file: FileRef.describe("The snapshot used"),
  snapshotTime: z.string().nullable().describe(
    "When EVE Ref took the snapshot (from the file's time or name); for latest files without one, when the file was uploaded",
  ),
  rejected: z.array(Rejected).describe(
    "Snapshots skipped as corrupt, malformed, or empty or truncated (fewer than 100,000 orders)",
  ),
  candidatesKey: z.string(),
  fetchedAt: z.string(),
  source: Source,
  ordersInSnapshot: z.number().int(),
  matchedOrders: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  summary: z.array(OrderSummary),
  orders: z.array(Order),
});

const ContractItem = z.looseObject({
  record_id: z.number().nullable(),
  type_id: z.number().nullable(),
  quantity: z.number().nullable(),
  is_included: z.boolean().nullable(),
});

/** One bid on an auction (ESI's public bids: no bidder). */
const ContractBid = z.looseObject({
  bid_id: z.number().nullish(),
  amount: z.number().nullish(),
  date_bid: z.string().nullish(),
});

const Contract = z.looseObject({
  contract_id: z.number(),
  type: z.string().nullable(),
  items: z.array(ContractItem),
  itemsTruncated: z.boolean(),
  bids: z.array(ContractBid),
});

const ContractsRecord = z.object({
  at: z.string(),
  query: z.record(z.string(), z.unknown()),
  file: FileRef,
  snapshotTime: z.string().nullable().describe(
    "scrape_end from meta.json; else the file's time, or its upload time",
  ),
  scrape: z.record(z.string(), z.unknown()).nullable().describe(
    "meta.json of the snapshot",
  ),
  sourceKey: z.string(),
  fetchedAt: z.string(),
  source: Source,
  contractsInSnapshot: z.number().int(),
  matched: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  contracts: z.array(Contract),
});

const HoldRecord = z.object({
  until: z.string().describe("Requests resume after this (ISO-8601)"),
  reason: z.string(),
  host: z.string(),
  recordedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Method arguments
// ---------------------------------------------------------------------------

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Ids = (max: number) =>
  z.array(z.number().int().positive()).max(max).optional();
const Label = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional()
  .describe(
    "Appended to the data name, so several queries on the same file keep separate results; starts with a letter, so it can't be mistaken for a date",
  );
const At = z.union([
  z.literal("latest"),
  z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/),
]);

const IndexArgs = z.object({
  path: z.string().default("").describe(
    "Directory under the base URL, e.g. 'killmails/2026' ('' = the root)",
  ),
});

const ChangesArgs = z.object({
  path: z.string().min(1).describe("Directory to watch, e.g. 'killmails/2026'"),
  match: z.string().max(200).optional().describe(
    "Only files whose name matches this regular expression",
  ),
  label: Label,
});

const TotalsArgs = z.object({
  from: Day.optional().describe("First UTC day to keep (YYYY-MM-DD)"),
  to: Day.optional().describe("Last UTC day to keep (YYYY-MM-DD)"),
});

const KillmailsArgs = z.object({
  day: Day.describe("UTC day (YYYY-MM-DD), 2007-12-05 to today"),
  killmailIds: Ids(10_000),
  systemIds: Ids(1000),
  characterIds: Ids(1000),
  corporationIds: Ids(1000),
  allianceIds: Ids(1000),
  factionIds: Ids(100),
  shipTypeIds: Ids(1000),
  side: z.enum(["any", "victim", "attacker"]).default("any").describe(
    "Which participants character/corporation/alliance/faction/shipType filters look at; one participant must match all of them",
  ),
  maxKills: z.number().int().min(1).max(5000).default(500),
  label: Label,
});

const StructuresArgs = z.object({
  day: z.union([z.literal("latest"), Day]).default("latest").describe(
    "'latest' (structures seen in the last 30 days) or a UTC day from 2024-03-27 (its first snapshot)",
  ),
  structureIds: Ids(10_000),
  systemIds: Ids(1000),
  regionIds: Ids(100),
  ownerIds: Ids(1000).describe("Owner corporation ids"),
  typeIds: Ids(100),
  maxStructures: z.number().int().min(1).max(20_000).default(5000),
  label: Label,
});

const FileArgs = z.object({
  path: z.string().min(1).regex(/\.json(\.bz2)?$/).describe(
    "Path of a JSON file, e.g. 'sovereignty-map/sovereignty-map-latest.json'",
  ),
  maxBytes: z.number().int().min(1).max(12_000_000).default(4_000_000)
    .describe("Largest JSON size (decoded) to store"),
});

const MarketHistoryArgs = z.object({
  from: Day.describe("First UTC day"),
  to: Day.optional().describe("Last UTC day (default: from); at most 31 days"),
  typeIds: z.array(z.number().int().positive()).min(1).max(100),
  regionIds: z.array(z.number().int().positive()).max(100).default([
    THE_FORGE,
  ]).describe("Regions (default The Forge); [] = every region"),
  maxRows: z.number().int().min(1).max(50_000).default(20_000),
  label: Label,
});

const ActivityArgs = z.object({
  day: Day.describe("UTC day, from 2017-11-29"),
  routes: z.array(z.enum(["kills", "jumps"])).min(1).default([
    "kills",
    "jumps",
  ]),
  systemIds: Ids(1000).describe(
    "Systems to keep per-system rows for; without it only hourly totals are stored",
  ),
  label: Label,
});

const MarketOrdersArgs = z.object({
  at: At.default("latest").describe(
    "'latest', or a UTC time (from 2021-06-19): the first snapshot at or after it that day, else the closest before",
  ),
  typeIds: Ids(500),
  locationIds: Ids(500).describe("Stations or structures"),
  systemIds: Ids(500),
  regionIds: Ids(100),
  side: z.enum(["both", "sell", "buy"]).default("both"),
  mode: z.enum(["summary", "orders"]).default("summary").describe(
    "summary: one row per location, type and side; orders: the orders themselves",
  ),
  maxRows: z.number().int().min(1).max(50_000).default(5000),
  label: Label,
});

const ContractsArgs = z.object({
  at: At.default("latest").describe(
    "'latest', or a UTC time: the first snapshot at or after it that day, else the closest before",
  ),
  contractIds: Ids(10_000),
  regionIds: Ids(100),
  locationIds: Ids(500).describe("Start or end location"),
  contractTypes: z.array(
    z.enum(["item_exchange", "auction", "courier", "unknown"]),
  ).max(4).optional(),
  typeIds: Ids(500).describe("Contracts with an item of one of these types"),
  issuerIds: Ids(1000),
  issuerCorporationIds: Ids(1000),
  maxContracts: z.number().int().min(1).max(5000).default(1000),
  maxItemsPerContract: z.number().int().min(1).max(5000).default(200),
  label: Label,
});

// ---------------------------------------------------------------------------
// Context and helpers
// ---------------------------------------------------------------------------

/** Handle returned by `writeResource`. */
type DataHandle = { name: string };

/** The parts of swamp's method context these methods use. */
interface MethodContext {
  globalArgs: GlobalArgs;
  methodName?: string;
  signal?: AbortSignal;
  logger: {
    debug(message: string, properties?: Record<string, unknown>): void;
    info(message: string, properties?: Record<string, unknown>): void;
    warning(message: string, properties?: Record<string, unknown>): void;
    error?(message: string, properties?: Record<string, unknown>): void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
  readResource?: (
    name: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  queryData?: (predicate: string) => Promise<unknown[]>;
}

/** Test hooks (stripped by swamp's argument parsing). */
type Injected = {
  _fetch?: typeof fetch;
  _sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  _now?: () => number;
};

/** Method result. */
type MethodResult = { dataHandles: DataHandle[] };

/** A client plus the per-run index cache and shared-hold plumbing. */
interface Run {
  client: EverefClient;
  context: MethodContext;
  /** Current time (injectable for tests). */
  now: () => number;
  /** A directory's index (cached for the run); null when it does not exist. */
  index(dir: string): Promise<{ doc: IndexDocT; url: string } | null>;
  /** Download a listed file; fails if it is gone. */
  download(ref: FileRefT): Promise<Uint8Array>;
  /** HEAD a file: its size and time as served now. */
  head(path: string): Promise<EverefHead>;
  /** Re-read holds other behaviors recorded since the run started. */
  refreshHold(): Promise<void>;
  /**
   * A reuse key to store. When a download's size differed from its index
   * entry, the key also names the file as served (`;served=path@size@time`),
   * so a later run can check it with a HEAD; without a `Last-Modified` to go
   * by, it is marked `;unverified` and never matches again.
   */
  key(k: string): string;
  /** True when this file's download differed in size from its index entry. */
  mismatched(path: string): boolean;
}

/** Parse an ISO time; 0 when absent or malformed. */
function ms(value: unknown): number {
  if (typeof value !== "string") return 0;
  const t = Date.parse(value);
  return Number.isNaN(t) ? 0 : t;
}

/** Message of an unknown error. */
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * This record and the same instance of every other `everef` behavior in the
 * repo. Fails closed: if other behaviors' records can't be read, the run
 * fails rather than ignore a hold they recorded.
 */
async function acrossBehaviors(
  context: MethodContext,
  instance: string,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  if (context.readResource) {
    const own = await context.readResource(instance);
    if (own) out.push(own);
  }
  if (context.queryData) {
    let records: unknown[];
    try {
      records = await context.queryData(
        `modelType == "${TYPE}" && name == "${instance}"`,
      );
    } catch (err) {
      throw new Error(
        `could not read ${instance} of other everef behaviors, so a hold they recorded can't be honoured; not contacting EVE Ref: ${
          errText(err)
        }`,
      );
    }
    for (const r of records) {
      const a = (r as { attributes?: unknown }).attributes;
      if (a && typeof a === "object") out.push(a as Record<string, unknown>);
    }
  }
  return out;
}

/** The latest hold any `everef` behavior recorded for `host`, or null. */
async function storedHold(
  context: MethodContext,
  host: string,
  now: number,
  warned: Set<string> = new Set(),
): Promise<Hold | null> {
  let hold: Hold | null = null;
  for (const rec of await acrossBehaviors(context, HOLD_INSTANCE)) {
    if (typeof rec.host === "string" && rec.host !== host) continue;
    // No hold lasts more than a day from when it was recorded, so one stored
    // far in the future (older code) still ends. A record without a time, or
    // recorded more than an hour in the future (a clock running ahead), can't
    // be bounded that way: it is ignored rather than block every run.
    const recordedAt = ms(rec.recordedAt);
    if (recordedAt === 0 || recordedAt > now + CLOCK_SKEW_MS) {
      const seen = `${rec.recordedAt}|${rec.until}`;
      if (warned.has(seen)) continue;
      warned.add(seen);
      context.logger.warning(
        "ignoring {instance} with recordedAt {recordedAt}: missing or in the future (until {until})",
        {
          instance: HOLD_INSTANCE,
          recordedAt: String(rec.recordedAt),
          until: String(rec.until),
        },
      );
      continue;
    }
    const until = Math.min(ms(rec.until), recordedAt + MAX_HOLD_MS);
    if (until === 0) continue;
    if (!hold || until > hold.until) {
      hold = {
        until,
        reason: typeof rec.reason === "string" ? rec.reason : "unknown",
      };
    }
  }
  return hold;
}

/**
 * Why a day directory is missing: EVE Ref keeps day directories of some
 * datasets (structures, system kills and jumps) for the current year only and
 * rolls finished years into `<dataset>/history/<dataset>-<year>.tar.xz`, which
 * this behavior does not read.
 */
function missingDayHint(dataset: string, day: string, now: number): string {
  const year = day.slice(0, 4);
  return year < today(now).slice(0, 4)
    ? `; EVE Ref keeps day directories for the current year only: ${year} is in ${dataset}/history/${dataset}-${year}.tar.xz, which this behavior does not read`
    : "";
}

/** A file entry of an index as a stored reference. */
function fileRef(
  baseUrl: string,
  dir: string,
  f: z.infer<typeof IndexFile>,
): FileRefT {
  const path = dir === "" ? f.name : `${dir}/${f.name}`;
  return {
    name: f.name,
    path,
    url: `${baseUrl}/${path}`,
    size: f.size,
    etag: f.etag ?? null,
    lastModified: f.last_modified ?? null,
    fileTime: f.file_time ?? null,
  };
}

/** Key that changes whenever one of the files changes. */
function sourceKeyOf(files: FileRefT[]): string {
  // EVE Ref's etag is a content hash: the modification time counts only
  // without one, so a re-upload of identical bytes is not downloaded again.
  return `r${RESULT_VERSION};` +
    files.map((f) =>
      `${f.path}|${f.size}|${f.etag ?? `mtime:${f.lastModified ?? ""}`}`
    ).join(";");
}

/** A data-name-safe form of a path. */
function slug(path: string): string {
  return path === "" ? "root" : path.replaceAll("/", "-");
}

/** Append the optional label to a data name. */
function named(base: string, label: string | undefined): string {
  return label ? `${base}-${label}` : base;
}

/** Sorted, de-duplicated ids, or undefined when none were given. */
function idList(ids: number[] | undefined): number[] | undefined {
  if (!ids || ids.length === 0) return undefined;
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** A set of ids, or null when the filter is not used. */
function idSet(ids: number[] | undefined): Set<number> | null {
  return ids && ids.length > 0 ? new Set(ids) : null;
}

/** Today's UTC day. */
function today(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Check a UTC day: a real date between `min` and today. */
export function checkDay(
  day: string,
  min: string,
  now: number,
  what: string,
): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day) {
    throw new Error(`invalid day ${day}`);
  }
  if (day > today(now)) throw new Error(`day ${day} is in the future (UTC)`);
  if (day < min) throw new Error(`${what} start on ${min}; ${day} is earlier`);
  return day;
}

/** The UTC days from `from` to `to`, inclusive. */
function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** Check an `at` time; returns epoch ms, or null for 'latest'. */
function checkAt(
  at: string,
  min: string,
  now: number,
  what: string,
): number | null {
  if (at === "latest") return null;
  const t = Date.parse(at);
  // Date.parse rolls impossible times over (02-30 -> 03-02, 24:00 -> next day).
  const given = at.replace(/Z$/, "").replace(/\.\d+$/, "");
  if (
    Number.isNaN(t) ||
    new Date(t).toISOString().slice(0, given.length) !== given
  ) {
    throw new Error(`invalid time ${at}`);
  }
  if (t > now) throw new Error(`time ${at} is in the future`);
  if (t < Date.parse(min)) {
    throw new Error(`${what} start on ${min.slice(0, 10)}; ${at} is earlier`);
  }
  return t;
}

/** A compact, data-name-safe form of a time: 20261210-121500. */
function timeKey(t: number): string {
  const iso = new Date(t).toISOString();
  return `${iso.slice(0, 10).replaceAll("-", "")}-${
    iso.slice(11, 19).replaceAll(":", "")
  }`;
}

/** Size of a value as UTF-8 JSON. */
function jsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  let n = json.length;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    // Code units past ASCII take 2-3 bytes; a surrogate pair (2 units) takes 4.
    if (c >= 0x80) n += c < 0x800 ? 1 : (c >= 0xd800 && c < 0xe000) ? 1 : 2;
  }
  return n;
}

/**
 * How many leading `items` fit in {@link RECORD_BUDGET} as JSON; logs when
 * some don't.
 */
export function fitBudget<T>(
  context: Pick<MethodContext, "logger">,
  items: T[],
  what: string,
  budget = RECORD_BUDGET,
): T[] {
  let size = 0;
  for (let i = 0; i < items.length; i++) {
    size += jsonBytes(items[i]) + 1;
    if (size > budget) {
      context.logger.warning(
        "only {kept} of {total} {what} fit in one result ({budget} bytes of JSON); the rest are dropped and the result is marked truncated",
        { kept: i, total: items.length, what, budget },
      );
      return items.slice(0, i);
    }
  }
  return items;
}

/**
 * A stored result for the same query whose source files are unchanged, or
 * null. `key` names the field holding the source key, `value` the key the
 * index gives now. A stored key that adds `;served=` entries was made from a
 * file that differed from its index entry: it is reused only while the index
 * entry is still the same and a HEAD shows each file served as it was then.
 */
async function reusable<T extends Record<string, unknown>>(
  run: Run,
  instance: string,
  schema: z.ZodType<T>,
  query: Record<string, unknown>,
  key: string,
  value: string,
): Promise<T | null> {
  const context = run.context;
  if (!context.readResource) return null;
  const parsed = schema.safeParse(await context.readResource(instance));
  if (!parsed.success) return null;
  const rec = parsed.data as Record<string, unknown>;
  if (JSON.stringify(rec.query) !== JSON.stringify(query)) return null;
  const stored = rec[key];
  if (stored === value) return parsed.data;
  if (typeof stored !== "string" || !stored.startsWith(`${value};served=`)) {
    return null;
  }
  const files = servedFiles(stored.slice(value.length));
  if (files === null) return null;
  for (const f of files) {
    const now = await run.head(f.path);
    if (
      now.status !== 200 || now.size !== f.size ||
      now.lastModified?.trim() !== f.lastModified
    ) {
      context.logger.info(
        "{url}: changed since the stored result (served {size} bytes, {lastModified}); downloading it again",
        { url: now.url, size: now.size, lastModified: now.lastModified },
      );
      return null;
    }
    context.logger.info(
      "{url}: its index entry is still out of date, but a HEAD shows the file unchanged since {lastModified}",
      { url: now.url, lastModified: f.lastModified },
    );
  }
  return parsed.data;
}

/** Parse `;served=path@size@time` entries; null if any is malformed. */
export function servedFiles(
  suffix: string,
): Array<{ path: string; size: number; lastModified: string }> | null {
  const parts = suffix.split(";served=");
  if (parts[0] !== "" || parts.length < 2) return null;
  const out = [];
  for (const part of parts.slice(1)) {
    const m = /^([^@;]+)@(\d+)@([^@;]+)$/.exec(part);
    if (!m) return null;
    out.push({ path: m[1], size: Number(m[2]), lastModified: m[3] });
  }
  return out;
}

/** Write a reused record again, marked as stored. */
async function writeStored(
  context: MethodContext,
  spec: string,
  instance: string,
  record: Record<string, unknown>,
): Promise<MethodResult> {
  context.logger.info(
    "{instance}: source files unchanged; stored result reused",
    { instance },
  );
  return {
    dataHandles: [
      await context.writeResource(spec, instance, {
        ...record,
        source: "stored",
      }),
    ],
  };
}

/**
 * Build a client for this run, honouring the shared hold, and record any new
 * hold when the method ends, whether it succeeded or not.
 */
async function withClient<T extends MethodResult>(
  context: MethodContext,
  injected: Injected,
  fn: (run: Run) => Promise<T>,
): Promise<T> {
  const g = context.globalArgs;
  const method = context.methodName ?? "method";
  const host = new URL(g.baseUrl).host;
  const now = injected._now ?? Date.now;
  const warnedHolds = new Set<string>();
  const started = await storedHold(context, host, now(), warnedHolds);
  const log = (
    level: EverefLogLevel,
    message: string,
    properties: Record<string, unknown>,
  ) => context.logger[level](message, properties);
  const client = new EverefClient({
    userAgent: g.userAgent,
    baseUrl: g.baseUrl,
    minIntervalMs: g.minIntervalMs,
    maxWaitSeconds: g.maxWaitSeconds,
    requestTimeoutMs: g.requestTimeoutSeconds * 1000,
    maxBytes: g.maxDownloadMB * MiB,
    hold: started,
    signal: context.signal,
    fetch: injected._fetch,
    sleep: injected._sleep,
    now,
    log,
  });
  let recordedUntil = started?.until ?? 0;
  let refreshedAt = 0;
  // Downloads whose size differed from their index entry: with the time and
  // size they were served at, or (no Last-Modified) only marked unverified.
  const served: Array<{ path: string; size: number; lastModified: string }> =
    [];
  const unverified: string[] = [];
  const indexes = new Map<string, { doc: IndexDocT; url: string } | null>();
  // Long runs take on holds other behaviors record meanwhile.
  const maybeRefresh = async () => {
    if (client.requestCount - refreshedAt >= REFRESH_HOLD_EVERY) {
      refreshedAt = client.requestCount;
      await run.refreshHold();
    }
  };
  const run: Run = {
    client,
    context,
    now,
    async index(dir) {
      const clean = dir.replace(/^\/+|\/+$/g, "");
      if (indexes.has(clean)) return indexes.get(clean)!;
      await maybeRefresh();
      const resp = await client.getJson<unknown>(
        clean === "" ? "index.json" : `${clean}/index.json`,
      );
      let result: { doc: IndexDocT; url: string } | null = null;
      if (resp.status === 200) {
        const parsed = IndexDoc.safeParse(resp.data);
        if (!parsed.success) {
          throw new EverefError(
            `${resp.url}: unexpected index format: ${
              parsed.error.message.slice(0, 300)
            }`,
            200,
            resp.url,
          );
        }
        result = { doc: parsed.data, url: resp.url };
      }
      indexes.set(clean, result);
      return result;
    },
    async download(ref) {
      await maybeRefresh();
      const resp = await client.get(ref.path);
      if (resp.status === 404) {
        throw new EverefError(
          `${ref.url} is listed in its index but returned 404; try again later`,
          404,
          ref.url,
        );
      }
      // A body whose size differs from its index entry is from another time:
      // the index and the file are cached separately (Cloudflare), and some
      // files (wars-current.json) are rewritten without their index. The body
      // is used, and the result is keyed on the file as served (its
      // Last-Modified and size), which a later run checks with a HEAD while
      // the index entry stays the same. (Compressed files are served as they
      // are, and JSON compressed for transfer is decoded by fetch, so sizes
      // compare exactly.)
      if (ref.size > 0 && resp.body.length !== ref.size) {
        const lastModified = resp.lastModified?.trim() ?? "";
        if (lastModified !== "" && !/[;@]/.test(ref.path)) {
          served.push({ path: ref.path, size: resp.body.length, lastModified });
        } else {
          unverified.push(ref.path);
        }
        context.logger.info(
          "{url}: got {got} bytes but its index lists {listed}: the file and its index are from different times; {reuse}",
          {
            url: ref.url,
            got: resp.body.length,
            listed: ref.size,
            reuse: lastModified !== ""
              ? `the result is kept for reuse while the file is still served as of ${lastModified} (checked with a HEAD request)`
              : "the file has no Last-Modified, so this result won't be reused",
          },
        );
      }
      return resp.body;
    },
    async head(path) {
      await maybeRefresh();
      return await client.head(path);
    },
    key(k) {
      if (unverified.length > 0) return `${k};unverified`;
      return k +
        served.map((f) => `;served=${f.path}@${f.size}@${f.lastModified}`)
          .join("");
    },
    mismatched(path) {
      return unverified.includes(path) || served.some((f) => f.path === path);
    },
    async refreshHold() {
      const shared = await storedHold(context, host, now(), warnedHolds);
      client.adoptHold(shared);
      if (shared) recordedUntil = Math.max(recordedUntil, shared.until);
    },
  };
  const persistHold = async (): Promise<DataHandle | null> => {
    const hold = client.hold;
    // A pause that is already over (waited out during the run) needs no record.
    if (!hold || hold.until <= recordedUntil || hold.until <= now()) {
      return null;
    }
    try {
      const handle = await context.writeResource("hold", HOLD_INSTANCE, {
        until: new Date(hold.until).toISOString(),
        reason: hold.reason,
        host,
        recordedAt: new Date(now()).toISOString(),
      });
      recordedUntil = hold.until;
      context.logger.warning(
        "EVE Ref refused requests; recorded {instance} until {until}: every everef behavior waits until then",
        { instance: HOLD_INSTANCE, until: new Date(hold.until).toISOString() },
      );
      return handle;
    } catch (err) {
      (context.logger.error ?? context.logger.warning).call(
        context.logger,
        "could NOT record the hold until {until}; other runs won't know about it: {error}",
        { until: new Date(hold.until).toISOString(), error: errText(err) },
      );
      return null;
    }
  };
  const summary = (outcome: string) =>
    context.logger.info(
      "EVE Ref {method}: {outcome} after {requests} request(s), {bytes} bytes",
      {
        method,
        outcome,
        requests: client.requestCount,
        bytes: client.bytesReceived,
      },
    );
  context.logger.info("EVE Ref {method}: starting", { method });
  let result: T;
  try {
    result = await fn(run);
  } catch (err) {
    await persistHold();
    summary("failed");
    throw err;
  }
  const holdHandle = await persistHold();
  if (holdHandle) result.dataHandles.push(holdHandle);
  summary("done");
  return result;
}

/** Find a file in a directory's index; null if the directory or file is absent. */
async function findFile(
  run: Run,
  dir: string,
  name: string,
): Promise<FileRefT | null> {
  const idx = await run.index(dir);
  const f = idx?.doc.files.find((x) => x.name === name);
  return f ? fileRef(run.client.baseUrl, dir, f) : null;
}

/** Decode a file: bzip2 if its name ends in .bz2, else as is. */
function decoded(ref: FileRefT, body: Uint8Array, g: GlobalArgs): Uint8Array {
  return ref.name.endsWith(".bz2")
    ? bunzip2(body, g.maxDecodedMB * MiB, ref.name)
    : body;
}

/** Parse JSON bytes, naming the file on failure. */
function parseJson(ref: FileRefT, bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (err) {
    throw new EverefError(
      `${ref.url}: not valid JSON: ${errText(err)}`,
      200,
      ref.url,
    );
  }
}

/**
 * An entry checked against the schema it is stored under, so a field whose
 * type changed is reported by name rather than failing the write.
 */
function entryOf<T extends Record<string, unknown>>(
  schema: z.ZodType<T>,
  value: Record<string, unknown>,
  url: string,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new EverefError(
    `${url}: unexpected ${issue?.path.join(".") || "entry"} in ${
      JSON.stringify(value).slice(0, 200)
    }: ${issue?.message ?? "invalid"}`,
    200,
    url,
  );
}

/** A CSV number, or null for an empty field; throws on garbage. */
function num(value: string | undefined, column: string): number | null {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`CSV: ${column} is not a number: ${value}`);
  }
  return n;
}

/** A CSV number that must be there; throws on an empty field or garbage. */
function need(value: string | undefined, column: string): number {
  const n = num(value, column);
  if (n === null) throw new Error(`CSV: ${column} is empty`);
  return n;
}

/**
 * A count in an hourly activity file: 0 when the field is absent (ESI lists
 * only systems with activity), and an error when it is not a number.
 */
function activityCount(
  row: Record<string, unknown>,
  field: string,
  url: string,
): number {
  const v = row[field];
  if (v === undefined || v === null) return 0;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new EverefError(
      `${url}: ${field} of system ${row.system_id} is not a number`,
      200,
      url,
    );
  }
  return v;
}

/** Resource lifetime and retention. */
const keep = { lifetime: "infinite" as const, garbageCollection: 10 };

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

/** `index`: a directory listing. */
async function indexMethod(
  run: Run,
  args: z.infer<typeof IndexArgs>,
): Promise<MethodResult> {
  const path = cleanPath(args.path);
  const idx = await run.index(path);
  if (!idx) {
    throw new EverefError(
      `no directory ${path || "/"} on EVE Ref (index.json returned 404)`,
      404,
      run.client.urlOf(path === "" ? "index.json" : `${path}/index.json`),
    );
  }
  const files = idx.doc.files.map((f) => fileRef(run.client.baseUrl, path, f));
  const handle = await run.context.writeResource(
    "index",
    `index-${slug(path)}`,
    {
      path,
      url: idx.url,
      fetchedAt: new Date(run.now()).toISOString(),
      fileCount: files.length,
      directoryCount: idx.doc.directories.length,
      files,
      directories: idx.doc.directories.map((d) => d.name),
    },
  );
  return { dataHandles: [handle] };
}

/** `changes`: files added, rewritten or removed since the last `changes` run. */
async function changesMethod(
  run: Run,
  args: z.infer<typeof ChangesArgs>,
): Promise<MethodResult> {
  const path = cleanPath(args.path);
  const match = args.match ?? null;
  const re = match === null ? null : new RegExp(match);
  const instance = named(`changes-${slug(path)}`, args.label);
  const idx = await run.index(path);
  if (!idx) {
    throw new EverefError(
      `no directory ${path} on EVE Ref (index.json returned 404)`,
      404,
      run.client.urlOf(`${path}/index.json`),
    );
  }
  const files = idx.doc.files
    .filter((f) => re === null || re.test(f.name))
    .map((f) => fileRef(run.client.baseUrl, path, f));

  const prevRaw = run.context.readResource
    ? await run.context.readResource(instance)
    : null;
  const prev = ChangesRecord.safeParse(prevRaw);
  const usable = prev.success && prev.data.path === path &&
    prev.data.match === match;
  const base = usable ? prev.data.baseline : {};

  const added: FileRefT[] = [];
  const changed: Array<
    FileRefT & { previous: z.infer<typeof Baseline>[string] }
  > = [];
  const baseline: z.infer<typeof Baseline> = {};
  let unchanged = 0;
  for (const f of files) {
    const now = { etag: f.etag, size: f.size, lastModified: f.lastModified };
    baseline[f.name] = now;
    const before = base[f.name];
    if (!before) added.push(f);
    else if (
      before.etag !== now.etag || before.size !== now.size ||
      before.lastModified !== now.lastModified
    ) changed.push({ ...f, previous: before });
    else unchanged++;
  }
  const removed = Object.keys(base).filter((n) => !(n in baseline)).sort();
  run.context.logger.info(
    "{path}: {added} added, {changed} changed, {removed} removed, {unchanged} unchanged",
    {
      path,
      added: added.length,
      changed: changed.length,
      removed: removed.length,
      unchanged,
    },
  );
  const handle = await run.context.writeResource("changes", instance, {
    path,
    match,
    url: idx.url,
    checkedAt: new Date(run.now()).toISOString(),
    previousCheckedAt: usable ? prev.data.checkedAt : null,
    firstRun: !usable,
    added,
    changed,
    removed,
    changedCount: added.length + changed.length,
    unchangedCount: unchanged,
    baseline,
  });
  return { dataHandles: [handle] };
}

/** `killmailTotals` / `marketHistoryTotals`: counts per day. */
async function totalsMethod(
  run: Run,
  dataset: "killmails" | "market-history",
  args: z.infer<typeof TotalsArgs>,
): Promise<MethodResult> {
  for (const d of [args.from, args.to]) {
    if (d) {
      checkDay(
        d,
        dataset === "killmails" ? FIRST_KILLMAIL_DAY : FIRST_MARKET_HISTORY_DAY,
        run.now(),
        `${dataset} totals`,
      );
    }
  }
  if (args.from && args.to && args.from > args.to) {
    throw new Error(`from ${args.from} is after to ${args.to}`);
  }
  const resp = await run.client.getJson<unknown>(`${dataset}/totals.json`);
  const parsed = z.record(z.string(), z.number()).safeParse(resp.data);
  if (resp.status === 404 || !parsed.success) {
    throw new EverefError(
      `${dataset} totals: ${
        resp.status === 404 ? "not found" : "unexpected format"
      }`,
      resp.status,
      resp.url,
    );
  }
  const days: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    const day = /^\d{8}$/.test(k)
      ? `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`
      : k;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (args.from && day < args.from) continue;
    if (args.to && day > args.to) continue;
    days[day] = v;
  }
  const sorted = Object.fromEntries(
    Object.entries(days).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const values = Object.values(sorted);
  const handle = await run.context.writeResource(
    "totals",
    `${dataset}-totals`,
    {
      dataset,
      url: resp.url,
      fetchedAt: new Date(run.now()).toISOString(),
      from: args.from ?? null,
      to: args.to ?? null,
      days: sorted,
      dayCount: values.length,
      total: values.reduce((a, b) => a + b, 0),
    },
  );
  return { dataHandles: [handle] };
}

/** `killmails`: the kills of one UTC day that match the filters. */
async function killmailsMethod(
  run: Run,
  args: z.infer<typeof KillmailsArgs>,
): Promise<MethodResult> {
  const g = run.context.globalArgs;
  const day = args.day;
  const query = {
    killmailIds: idList(args.killmailIds),
    systemIds: idList(args.systemIds),
    characterIds: idList(args.characterIds),
    corporationIds: idList(args.corporationIds),
    allianceIds: idList(args.allianceIds),
    factionIds: idList(args.factionIds),
    shipTypeIds: idList(args.shipTypeIds),
    side: args.side,
    maxKills: args.maxKills,
  };
  const instance = named(`killmails-${day}`, args.label);
  const dir = `killmails/${day.slice(0, 4)}`;
  const ref = await findFile(run, dir, `killmails-${day}.tar.bz2`);
  if (!ref) {
    throw new EverefError(
      `no killmail archive for ${day} in ${dir}/index.json (EVE Ref publishes a day some hours after it ends; some days have none)`,
      404,
      run.client.urlOf(`${dir}/killmails-${day}.tar.bz2`),
    );
  }
  const sourceKey = sourceKeyOf([ref]);
  const stored = await reusable(
    run,
    instance,
    KillmailsRecord,
    query,
    "sourceKey",
    sourceKey,
  );
  if (stored) return writeStored(run.context, "killmails", instance, stored);

  const wantIds = idSet(query.killmailIds);
  const systems = idSet(query.systemIds);
  const participant: Array<[keyof z.infer<typeof Participant>, Set<number>]> =
    [];
  for (
    const [key, ids] of [
      ["character_id", query.characterIds],
      ["corporation_id", query.corporationIds],
      ["alliance_id", query.allianceIds],
      ["faction_id", query.factionIds],
      ["ship_type_id", query.shipTypeIds],
    ] as const
  ) {
    const s = idSet(ids);
    if (s) participant.push([key, s]);
  }
  const pMatch = (p: z.infer<typeof Participant>) =>
    participant.every(([k, s]) => typeof p[k] === "number" && s.has(p[k]!));

  const archive = bunzip2(
    await run.download(ref),
    g.maxDecodedMB * MiB,
    ref.name,
  );
  let members = 0, otherDay = 0, duplicates = 0, ofDay = 0, matched = 0;
  const seen = new Set<number>();
  const kills: KillmailT[] = [];
  const decoder = new TextDecoder();
  for (const m of untar(archive)) {
    if (!m.name.endsWith(".json")) continue;
    members++;
    const idFromName = Number(/(\d+)\.json$/.exec(m.name)?.[1] ?? NaN);
    if (wantIds && Number.isFinite(idFromName) && !wantIds.has(idFromName)) {
      continue; // not asked for: skip parsing (time and duplicates not counted)
    }
    let raw: unknown;
    try {
      raw = JSON.parse(decoder.decode(m.data));
    } catch (err) {
      throw new Error(
        `${ref.name}: ${m.name} is not valid JSON: ${errText(err)}`,
      );
    }
    const parsed = Killmail.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `${ref.name}: ${m.name} is not a killmail: ${
          parsed.error.message.slice(0, 300)
        }`,
      );
    }
    const k = parsed.data;
    const t = ms(k.killmail_time);
    if (t === 0) throw new Error(`${ref.name}: ${m.name}: bad killmail_time`);
    if (new Date(t).toISOString().slice(0, 10) !== day) {
      otherDay++;
      continue;
    }
    if (seen.has(k.killmail_id)) {
      duplicates++;
      continue;
    }
    seen.add(k.killmail_id);
    ofDay++;
    if (wantIds && !wantIds.has(k.killmail_id)) continue;
    if (systems && !systems.has(k.solar_system_id)) continue;
    if (participant.length > 0) {
      const v = args.side !== "attacker" && pMatch(k.victim);
      const a = !v && args.side !== "victim" && k.attackers.some(pMatch);
      if (!v && !a) continue;
    }
    matched++;
    const { http_last_modified: _drop, ...rest } = k as KillmailT & {
      http_last_modified?: unknown;
    };
    kills.push(rest as KillmailT);
  }
  // Archive order is by file name, not by id: sort first, keep the lowest ids.
  kills.sort((a, b) => a.killmail_id - b.killmail_id);
  const keptKills = fitBudget(
    run.context,
    kills.slice(0, args.maxKills),
    "kills",
  );
  run.context.logger.info(
    "{day}: {matched} of {ofDay} kills match; {count} stored",
    { day, matched, ofDay, count: keptKills.length },
  );
  const handle = await run.context.writeResource("killmails", instance, {
    day,
    query,
    file: ref,
    sourceKey: run.key(sourceKey),
    fetchedAt: new Date(run.now()).toISOString(),
    source: "everef",
    archiveMembers: members,
    otherDayMembers: otherDay,
    duplicates,
    killsOfDay: ofDay,
    matched,
    count: keptKills.length,
    truncated: matched > keptKills.length,
    kills: keptKills,
  });
  return { dataHandles: [handle] };
}

/** `structures`: the latest structure list, or a day's first snapshot. */
async function structuresMethod(
  run: Run,
  args: z.infer<typeof StructuresArgs>,
): Promise<MethodResult> {
  const g = run.context.globalArgs;
  const query = {
    structureIds: idList(args.structureIds),
    systemIds: idList(args.systemIds),
    regionIds: idList(args.regionIds),
    ownerIds: idList(args.ownerIds),
    typeIds: idList(args.typeIds),
    maxStructures: args.maxStructures,
  };
  const instance = named(`structures-${args.day}`, args.label);
  let ref: FileRefT | null;
  if (args.day === "latest") {
    ref = await findFile(run, "structures", "structures-latest.v2.json");
    if (!ref) {
      throw new EverefError(
        "structures-latest.v2.json is not listed in structures/index.json",
        404,
        run.client.urlOf("structures/structures-latest.v2.json"),
      );
    }
  } else {
    const dir = `structures/history/${args.day.slice(0, 4)}/${args.day}`;
    const idx = await run.index(dir);
    const first = (idx?.doc.files ?? [])
      .filter((f) => f.name.endsWith(".v2.json.bz2"))
      .sort((a, b) => (a.name < b.name ? -1 : 1))[0];
    if (!first) {
      throw new EverefError(
        `no v2 structure snapshot for ${args.day} in ${dir}/index.json${
          idx ? "" : missingDayHint("structures", args.day, run.now())
        }`,
        404,
        run.client.urlOf(`${dir}/index.json`),
      );
    }
    ref = fileRef(run.client.baseUrl, dir, first);
  }
  const sourceKey = sourceKeyOf([ref]);
  const stored = await reusable(
    run,
    instance,
    StructuresRecord,
    query,
    "sourceKey",
    sourceKey,
  );
  if (stored) return writeStored(run.context, "structures", instance, stored);

  const data = parseJson(ref, decoded(ref, await run.download(ref), g));
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new EverefError(
      `${ref.url}: expected a JSON object keyed by structure id`,
      200,
      ref.url,
    );
  }
  const sIds = idSet(query.structureIds);
  const systems = idSet(query.systemIds);
  const regions = idSet(query.regionIds);
  const owners = idSet(query.ownerIds);
  const types = idSet(query.typeIds);
  const has = (s: Set<number> | null, v: unknown) =>
    s === null || (typeof v === "number" && s.has(v));
  let total = 0, matched = 0;
  const out: Array<Record<string, unknown> & { structure_id: number }> = [];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    total++;
    const s = value as Record<string, unknown>;
    const id = typeof s.structure_id === "number"
      ? s.structure_id
      : Number(key);
    if (!Number.isSafeInteger(id)) continue;
    if (
      !has(sIds, id) || !has(systems, s.solar_system_id) ||
      !has(regions, s.region_id) || !has(owners, s.owner_id) ||
      !has(types, s.type_id)
    ) continue;
    matched++;
    out.push(entryOf(StructureEntry, { ...s, structure_id: id }, ref.url));
  }
  if (total < MIN_SNAPSHOT_ROWS) {
    const problem =
      `${total} structures (fewer than ${MIN_SNAPSHOT_ROWS}: empty or truncated)`;
    if (run.mismatched(ref.path)) throw replacing(ref, problem);
    throw new EverefError(
      `${ref.url}: ${problem}; not stored`,
      200,
      ref.url,
    );
  }
  out.sort((a, b) => a.structure_id - b.structure_id);
  const kept = fitBudget(
    run.context,
    out.slice(0, args.maxStructures),
    "structures",
  );
  const handle = await run.context.writeResource("structures", instance, {
    snapshot: args.day,
    snapshotTime: indexTime(run, ref, ms(ref.fileTime)),
    query,
    file: ref,
    sourceKey: run.key(sourceKey),
    fetchedAt: new Date(run.now()).toISOString(),
    source: "everef",
    totalInFile: total,
    matched,
    count: kept.length,
    truncated: matched > kept.length,
    structures: kept,
  });
  return { dataHandles: [handle] };
}

/** `file`: any small JSON file, parsed. */
async function fileMethod(
  run: Run,
  args: z.infer<typeof FileArgs>,
): Promise<MethodResult> {
  const g = run.context.globalArgs;
  const path = cleanPath(args.path);
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? "" : path.slice(0, slash);
  const name = path.slice(slash + 1);
  const instance = `file-${slug(path)}`;
  const ref = await findFile(run, dir, name);
  if (!ref) {
    throw new EverefError(
      `${path} is not listed in ${dir === "" ? "" : `${dir}/`}index.json`,
      404,
      run.client.urlOf(path),
    );
  }
  if (!name.endsWith(".bz2") && ref.size > args.maxBytes) {
    throw new Error(
      `${path} is ${ref.size} bytes, over maxBytes ${args.maxBytes}`,
    );
  }
  const query = { maxBytes: args.maxBytes };
  const sourceKey = sourceKeyOf([ref]);
  const stored = await reusable(
    run,
    instance,
    FileRecord,
    query,
    "sourceKey",
    sourceKey,
  );
  if (stored) return writeStored(run.context, "file", instance, stored);
  const body = await run.download(ref);
  const bytes = name.endsWith(".bz2")
    ? bunzip2(body, Math.min(args.maxBytes, g.maxDecodedMB * MiB), name)
    : body;
  if (bytes.length > args.maxBytes) {
    throw new Error(
      `${path} is ${bytes.length} bytes, over maxBytes ${args.maxBytes}`,
    );
  }
  const handle = await run.context.writeResource("file", instance, {
    path,
    query,
    file: ref,
    sourceKey: run.key(sourceKey),
    fetchedAt: new Date(run.now()).toISOString(),
    source: "everef",
    bytes: bytes.length,
    data: parseJson(ref, bytes),
  });
  return { dataHandles: [handle] };
}

/** `marketHistory`: daily market history rows for some types and regions. */
async function marketHistoryMethod(
  run: Run,
  args: z.infer<typeof MarketHistoryArgs>,
): Promise<MethodResult> {
  const g = run.context.globalArgs;
  const from = args.from;
  const to = args.to ?? args.from;
  if (from > to) throw new Error(`from ${from} is after to ${to}`);
  const days = daysBetween(from, to);
  if (days.length > 31) {
    throw new Error(`${days.length} days asked for; at most 31 per run`);
  }
  const query = {
    typeIds: idList(args.typeIds),
    regionIds: idList(args.regionIds) ?? "all",
    maxRows: args.maxRows,
  };
  const instance = named(
    from === to ? `market-history-${from}` : `market-history-${from}-${to}`,
    args.label,
  );
  const files: FileRefT[] = [];
  const missing: string[] = [];
  for (const day of days) {
    const ref = await findFile(
      run,
      `market-history/${day.slice(0, 4)}`,
      `market-history-${day}.csv.bz2`,
    );
    if (ref) files.push(ref);
    else missing.push(day);
  }
  const sourceKey = sourceKeyOf(files) + `|missing:${missing.join(",")}`;
  const stored = await reusable(
    run,
    instance,
    MarketHistoryRecord,
    query,
    "sourceKey",
    sourceKey,
  );
  if (stored) {
    return writeStored(run.context, "marketHistory", instance, stored);
  }

  const types = new Set(args.typeIds);
  const regions = idSet(args.regionIds);
  const rows: z.infer<typeof HistoryRow>[] = [];
  let matched = 0;
  for (const ref of files) {
    const fileDay = ref.name.slice(
      "market-history-".length,
      -".csv.bz2".length,
    );
    let col: Record<string, number> | null = null;
    const csv = new CsvStream((f) => {
      if (col === null) {
        col = columnIndex(
          f,
          [
            "region_id",
            "type_id",
            "average",
            "highest",
            "lowest",
            "volume",
            "order_count",
          ] as const,
          ["date"] as const,
        );
        return;
      }
      const c = col;
      const type = need(f[c.type_id], "type_id");
      if (!types.has(type)) return;
      const region = need(f[c.region_id], "region_id");
      if (regions && !regions.has(region)) return;
      matched++;
      if (rows.length >= args.maxRows) return;
      rows.push({
        date: c.date >= 0 && f[c.date] ? f[c.date] : fileDay,
        region_id: region,
        type_id: type,
        average: need(f[c.average], "average"),
        highest: need(f[c.highest], "highest"),
        lowest: need(f[c.lowest], "lowest"),
        volume: need(f[c.volume], "volume"),
        order_count: need(f[c.order_count], "order_count"),
      });
    });
    bunzip2Chunks(
      await run.download(ref),
      (chunk) => csv.push(chunk),
      g.maxDecodedMB * MiB,
      ref.name,
    );
    csv.end();
    if (col === null) {
      throw new EverefError(`${ref.url}: empty file`, 200, ref.url);
    }
  }
  rows.sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.region_id - b.region_id ||
      a.type_id - b.type_id
  );
  const keptRows = fitBudget(run.context, rows, "market history rows");
  if (missing.length > 0) {
    run.context.logger.info("no market history file for {days}", {
      days: missing.join(", "),
    });
  }
  const handle = await run.context.writeResource("marketHistory", instance, {
    from,
    to,
    query,
    files,
    missingDays: missing,
    sourceKey: run.key(sourceKey),
    fetchedAt: new Date(run.now()).toISOString(),
    source: "everef",
    matched,
    count: keptRows.length,
    truncated: matched > keptRows.length,
    rows: keptRows,
  });
  return { dataHandles: [handle] };
}

/** UTC hours 0..lastHour that no file's time falls in. */
function missingHoursOf(
  hours: Array<{ fileTime: string | null }>,
  lastHour: number,
): number[] {
  const seen = new Set<number>();
  for (const h of hours) {
    const t = h.fileTime ? Date.parse(h.fileTime) : NaN;
    if (!Number.isNaN(t)) seen.add(new Date(t).getUTCHours());
  }
  const out: number[] = [];
  for (let h = 0; h <= lastHour; h++) if (!seen.has(h)) out.push(h);
  return out;
}

/** `systemActivity`: ESI's hourly per-system kills and jumps, for one day. */
async function activityMethod(
  run: Run,
  args: z.infer<typeof ActivityArgs>,
): Promise<MethodResult> {
  const g = run.context.globalArgs;
  const day = args.day;
  const routes = [...new Set(args.routes)].sort() as Array<"jumps" | "kills">;
  const query = { routes, systemIds: idList(args.systemIds) };
  const instance = named(`activity-${day}`, args.label);
  const perRoute: Array<{ route: "kills" | "jumps"; refs: FileRefT[] }> = [];
  const missing: string[] = [];
  for (const route of routes) {
    const dir = `system-${route}/history/${day.slice(0, 4)}/${day}`;
    const idx = await run.index(dir);
    if (!idx) {
      missing.push(
        `no system-${route} files for ${day} (${dir}/index.json returned 404${
          day >= "2019-01-10" && day <= "2021-06-30"
            ? "; EVE Ref has none for 2019-01-10..2021-06-30"
            : day === today(run.now())
            ? "; today's first file appears after 00:45 UTC"
            : ""
        })${
          day >= "2019-01-10" && day <= "2021-06-30"
            ? ""
            : missingDayHint(`system-${route}`, day, run.now())
        }`,
      );
      perRoute.push({ route, refs: [] });
      continue;
    }
    const refs = idx.doc.files
      .filter((f) => f.name.endsWith(".json.bz2"))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((f) => fileRef(run.client.baseUrl, dir, f));
    perRoute.push({ route, refs });
  }
  if (missing.length === routes.length) {
    throw new EverefError(
      missing.join("; "),
      404,
      run.client.urlOf(
        `system-${routes[0]}/history/${day.slice(0, 4)}/${day}/index.json`,
      ),
    );
  }
  for (const m of missing) {
    run.context.logger.warning("{message}; that route is stored empty", {
      message: m,
    });
  }
  const all = perRoute.flatMap((r) => r.refs);
  const sourceKey = sourceKeyOf(all);
  const isToday = day === today(run.now());
  const lastHour = isToday ? new Date(run.now()).getUTCHours() - 1 : 23;
  const stored = await reusable(
    run,
    instance,
    ActivityRecord,
    query,
    "sourceKey",
    sourceKey,
  );
  if (stored) {
    // Missing hours depend on the time of the run, not only on the files.
    const routesNow = stored.routes.map((r) => ({
      ...r,
      missingHours: missingHoursOf(r.hours, lastHour),
    }));
    return writeStored(run.context, "systemActivity", instance, {
      ...stored,
      routes: routesNow,
    });
  }

  const systems = idSet(query.systemIds);
  const out: z.infer<typeof ActivityRoute>[] = [];
  for (const { route, refs } of perRoute) {
    const hours: z.infer<typeof ActivityHour>[] = [];
    for (const ref of refs) {
      const data = parseJson(ref, decoded(ref, await run.download(ref), g));
      if (!Array.isArray(data)) {
        throw new EverefError(
          `${ref.url}: expected a JSON array`,
          200,
          ref.url,
        );
      }
      // ESI always lists thousands of systems: an empty file is a failed
      // fetch, not a quiet hour, so its hour counts as missing.
      if (data.length === 0) {
        run.context.logger.warning(
          "{file} is empty (a failed fetch); its hour is listed as missing",
          { file: ref.name },
        );
        continue;
      }
      const totals: Record<string, number> = route === "kills"
        ? { npc_kills: 0, ship_kills: 0, pod_kills: 0 }
        : { ship_jumps: 0 };
      const rows: Array<z.infer<typeof KillsRow> | z.infer<typeof JumpsRow>> =
        [];
      for (const r of data as Array<Record<string, unknown>>) {
        if (!r || typeof r.system_id !== "number") continue;
        for (const k of Object.keys(totals)) {
          totals[k] += activityCount(r, k, ref.url);
        }
        if (systems && systems.has(r.system_id)) {
          rows.push(
            route === "kills"
              ? {
                system_id: r.system_id,
                npc_kills: activityCount(r, "npc_kills", ref.url),
                ship_kills: activityCount(r, "ship_kills", ref.url),
                pod_kills: activityCount(r, "pod_kills", ref.url),
              }
              : {
                system_id: r.system_id,
                ship_jumps: activityCount(r, "ship_jumps", ref.url),
              },
          );
        }
      }
      rows.sort((a, b) => a.system_id - b.system_id);
      const t = ms(ref.fileTime) || fileNameTime(ref.name);
      hours.push({
        file: ref.name,
        fileTime: t > 0 ? new Date(t).toISOString() : null,
        systems: data.length,
        totals,
        rows,
      });
    }
    out.push({
      route,
      files: refs.length,
      missingHours: missingHoursOf(hours, lastHour),
      hours,
    });
  }
  const handle = await run.context.writeResource("systemActivity", instance, {
    day,
    query,
    files: all,
    sourceKey: run.key(sourceKey),
    fetchedAt: new Date(run.now()).toISOString(),
    source: "everef",
    routes: out,
  });
  return { dataHandles: [handle] };
}

/** The time in a file name like `x-2026-12-10_23-45-06.v3.csv.bz2`; 0 if none. */
export function fileNameTime(name: string): number {
  const m = /(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(name);
  if (!m) return 0;
  const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Snapshot candidates in a day directory: the first at or after `at`, then
 * later ones that day, then earlier ones closest first.
 */
async function snapshotCandidates(
  run: Run,
  dataset: string,
  suffix: string,
  at: number,
): Promise<FileRefT[]> {
  const day = new Date(at).toISOString().slice(0, 10);
  const dir = `${dataset}/history/${day.slice(0, 4)}/${day}`;
  const idx = await run.index(dir);
  const refs = (idx?.doc.files ?? [])
    .filter((f) => f.name.endsWith(suffix))
    .map((f) => fileRef(run.client.baseUrl, dir, f))
    .map((r) => ({ r, t: ms(r.fileTime) || fileNameTime(r.name) }))
    .filter((x) => x.t > 0);
  const after = refs.filter((x) => x.t >= at).sort((a, b) => a.t - b.t);
  const before = refs.filter((x) => x.t < at).sort((a, b) => b.t - a.t);
  const out = [...after, ...before].map((x) => x.r);
  if (out.length === 0) {
    throw new EverefError(
      `no ${dataset} snapshots for ${day} in ${dir}/index.json`,
      404,
      run.client.urlOf(`${dir}/index.json`),
    );
  }
  return out;
}

/** Orders of one group, for the summary. */
interface Group {
  location_id: number;
  system_id: number | null;
  region_id: number | null;
  type_id: number;
  is_buy_order: boolean;
  prices: number[];
  volumes: number[];
}

/** Summarise one group of orders (one location, type and side). */
export function summarise(g: Group): z.infer<typeof OrderSummary> {
  const idx = g.prices.map((_, i) => i).sort((a, b) =>
    g.is_buy_order ? g.prices[b] - g.prices[a] : g.prices[a] - g.prices[b]
  );
  let volume = 0, value = 0;
  for (let i = 0; i < g.prices.length; i++) {
    volume += g.volumes[i];
    value += g.prices[i] * g.volumes[i];
  }
  const best = g.prices[idx[0]];
  const inBand = (
    p: number,
  ) => (g.is_buy_order ? p * 10 >= best : p <= best * 10);
  let bandVolume = 0;
  for (const i of idx) if (inBand(g.prices[i])) bandVolume += g.volumes[i];
  const target = bandVolume * 0.05;
  let taken = 0, takenValue = 0;
  for (const i of idx) {
    if (!inBand(g.prices[i])) continue;
    const take = Math.min(g.volumes[i], Math.max(target - taken, 0));
    if (take <= 0) break;
    taken += take;
    takenValue += take * g.prices[i];
  }
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    location_id: g.location_id,
    system_id: g.system_id,
    region_id: g.region_id,
    type_id: g.type_id,
    is_buy_order: g.is_buy_order,
    orders: g.prices.length,
    volume,
    best_price: best,
    p5_price: taken > 0 ? round(takenValue / taken) : best,
    wavg_price: volume > 0 ? round(value / volume) : best,
  };
}

/** Best price first: lowest sell, highest buy. */
function byBestPrice(a: OrderT, b: OrderT): number {
  return a.is_buy_order ? b.price - a.price : a.price - b.price;
}

/**
 * Up to `max` orders and `budget` bytes of JSON, best prices first in every
 * type and side: each group is ranked by price, and ranks are taken in turn
 * across groups (every group's best, then every group's second best, ...),
 * so a cut by either limit keeps the best orders of each group. Returned
 * sorted by type, side, then price; `budgetCut` when the byte budget cut.
 */
export function bestOrders(
  orders: OrderT[],
  max: number,
  budget = Infinity,
): { kept: OrderT[]; budgetCut: boolean } {
  const group = (o: OrderT) => o.type_id * 2 + (o.is_buy_order ? 1 : 0);
  const order = (a: OrderT, b: OrderT) =>
    group(a) - group(b) || byBestPrice(a, b) || a.order_id - b.order_id;
  const sorted = [...orders].sort(order);
  const rank = new Map<OrderT, number>();
  let prev = -1, r = 0;
  for (const o of sorted) {
    const gk = group(o);
    r = gk === prev ? r + 1 : 0;
    prev = gk;
    rank.set(o, r);
  }
  // Stable sort: within a rank, groups stay in type order.
  const byRank = sorted.sort((a, b) => rank.get(a)! - rank.get(b)!);
  const kept: OrderT[] = [];
  let size = 0, budgetCut = false;
  for (const o of byRank) {
    if (kept.length >= max) break;
    size += jsonBytes(o) + 1;
    if (size > budget) {
      budgetCut = true;
      break;
    }
    kept.push(o);
  }
  return { kept: kept.sort(order), budgetCut };
}

/**
 * A snapshot's time: `t` (from the file's index time or name) else the
 * upload time. A time from the name holds for the bytes we got; one from the
 * index entry doesn't when the body differed from it, so that is null.
 */
function indexTime(run: Run, ref: FileRefT, t: number): string | null {
  const fromName = fileNameTime(ref.name);
  if (fromName > 0) return new Date(fromName).toISOString();
  if (run.mismatched(ref.path)) return null;
  return t > 0 ? new Date(t).toISOString() : ref.lastModified ?? null;
}

/**
 * The error for a snapshot that looks bad but whose download also differed
 * in size from its index entry: most likely a file being replaced.
 */
function replacing(ref: FileRefT, problem: string): EverefError {
  return new EverefError(
    `${ref.url}: ${problem}; its size also differed from its index entry, so it is probably being replaced: try again in a few minutes`,
    200,
    ref.url,
  );
}

/** `marketOrders`: one order-book snapshot, filtered and summarised. */
async function marketOrdersMethod(
  run: Run,
  args: z.infer<typeof MarketOrdersArgs>,
): Promise<MethodResult> {
  const g = run.context.globalArgs;
  if (
    !args.typeIds?.length && !args.locationIds?.length &&
    !args.systemIds?.length
  ) {
    throw new Error(
      "give typeIds, locationIds or systemIds: a whole snapshot has ~1.7 million orders",
    );
  }
  const at = checkAt(
    args.at,
    FIRST_ORDERS_TIME,
    run.now(),
    "order-book snapshots",
  );
  const query = {
    typeIds: idList(args.typeIds),
    locationIds: idList(args.locationIds),
    systemIds: idList(args.systemIds),
    regionIds: idList(args.regionIds),
    side: args.side,
    mode: args.mode,
    maxRows: args.maxRows,
  };
  const instance = named(
    `market-orders-${at === null ? "latest" : timeKey(at)}`,
    args.label,
  );
  let candidates: FileRefT[];
  if (at === null) {
    const ref = await findFile(
      run,
      "market-orders",
      "market-orders-latest.v3.csv.bz2",
    );
    if (!ref) {
      throw new EverefError(
        "market-orders-latest.v3.csv.bz2 is not listed in market-orders/index.json",
        404,
        run.client.urlOf("market-orders/market-orders-latest.v3.csv.bz2"),
      );
    }
    candidates = [ref];
  } else {
    candidates =
      (await snapshotCandidates(run, "market-orders", ".v3.csv.bz2", at))
        .slice(0, MAX_SNAPSHOT_TRIES);
  }
  // The key covers the candidates up to the one used: later snapshots that
  // appear the same day don't change the answer.
  const prefixKey = (n: number) => sourceKeyOf(candidates.slice(0, n + 1));
  let storedKey: string | null = null;
  if (run.context.readResource) {
    const prev = MarketOrdersRecord.safeParse(
      await run.context.readResource(instance),
    );
    const i = prev.success
      ? candidates.findIndex((c) => c.path === prev.data.file.path)
      : -1;
    if (i >= 0) storedKey = prefixKey(i);
  }
  const stored = storedKey === null ? null : await reusable(
    run,
    instance,
    MarketOrdersRecord,
    query,
    "candidatesKey",
    storedKey,
  );
  if (stored) return writeStored(run.context, "marketOrders", instance, stored);

  const types = idSet(query.typeIds);
  const locations = idSet(query.locationIds);
  const systemSet = idSet(query.systemIds);
  const regions = idSet(query.regionIds);
  const rejected: z.infer<typeof Rejected>[] = [];
  for (const [index, ref] of candidates.entries()) {
    const groups = new Map<string, Group>();
    const orders: z.infer<typeof Order>[] = [];
    let total = 0, matched = 0;
    let col: Record<string, number> | null = null;
    const csv = new CsvStream((f) => {
      if (col === null) {
        col = columnIndex(
          f,
          [
            "is_buy_order",
            "location_id",
            "order_id",
            "price",
            "type_id",
            "volume_remain",
          ] as const,
          [
            "duration",
            "issued",
            "min_volume",
            "range",
            "system_id",
            "region_id",
            "volume_total",
          ] as const,
        );
        return;
      }
      const c = col;
      total++;
      const type = need(f[c.type_id], "type_id");
      if (types && !types.has(type)) return;
      const location = need(f[c.location_id], "location_id");
      if (locations && !locations.has(location)) return;
      const system = c.system_id >= 0 ? num(f[c.system_id], "system_id") : null;
      if (systemSet && (system === null || !systemSet.has(system))) return;
      const region = c.region_id >= 0 ? num(f[c.region_id], "region_id") : null;
      if (regions && (region === null || !regions.has(region))) return;
      const isBuy = f[c.is_buy_order] === "true";
      if (args.side === "buy" && !isBuy) return;
      if (args.side === "sell" && isBuy) return;
      const price = need(f[c.price], "price");
      const remain = need(f[c.volume_remain], "volume_remain");
      matched++;
      if (args.mode === "orders") {
        orders.push({
          order_id: need(f[c.order_id], "order_id"),
          location_id: location,
          system_id: system,
          region_id: region,
          type_id: type,
          is_buy_order: isBuy,
          price,
          volume_remain: remain,
          volume_total: c.volume_total >= 0
            ? num(f[c.volume_total], "volume_total") ?? remain
            : remain,
          min_volume: c.min_volume >= 0
            ? num(f[c.min_volume], "min_volume")
            : null,
          range: c.range >= 0 ? f[c.range] ?? "" : "",
          duration: c.duration >= 0 ? num(f[c.duration], "duration") : null,
          issued: c.issued >= 0 ? f[c.issued] ?? "" : "",
        });
        return;
      }
      const key = `${location}|${type}|${isBuy ? 1 : 0}`;
      let grp = groups.get(key);
      if (!grp) {
        grp = {
          location_id: location,
          system_id: system,
          region_id: region,
          type_id: type,
          is_buy_order: isBuy,
          prices: [],
          volumes: [],
        };
        groups.set(key, grp);
      }
      grp.prices.push(price);
      grp.volumes.push(remain);
    });
    // Download failures (network, timeout, hold, size cap) end the run: only
    // a file whose content is bad moves on to the next candidate, so a stored
    // result stays valid while the candidates' etags are unchanged.
    const body = await run.download(ref);
    try {
      bunzip2Chunks(
        body,
        (chunk) => csv.push(chunk),
        g.maxDecodedMB * MiB,
        ref.name,
      );
      csv.end();
    } catch (err) {
      // A body that didn't match its index entry is a download problem (a
      // file being replaced), not a bad snapshot to skip.
      if (err instanceof TooLargeError || run.context.signal?.aborted) {
        throw err;
      }
      if (run.mismatched(ref.path)) throw replacing(ref, errText(err));
      rejected.push({ file: ref.name, reason: errText(err).slice(0, 300) });
      run.context.logger.warning("snapshot {file} rejected: {reason}", {
        file: ref.name,
        reason: errText(err),
      });
      continue;
    }
    if (total < MIN_SNAPSHOT_ORDERS) {
      const reason =
        `${total} orders (fewer than ${MIN_SNAPSHOT_ORDERS}: empty or truncated)`;
      if (run.mismatched(ref.path)) throw replacing(ref, reason);
      rejected.push({ file: ref.name, reason });
      run.context.logger.warning("snapshot {file} rejected: {reason}", {
        file: ref.name,
        reason,
      });
      continue;
    }
    const summary = [...groups.values()].map(summarise).sort((a, b) =>
      a.type_id - b.type_id || a.location_id - b.location_id ||
      Number(a.is_buy_order) - Number(b.is_buy_order)
    );
    const keptSummary = fitBudget(
      run.context,
      summary.slice(0, args.maxRows),
      "summary rows",
    );
    const best = bestOrders(orders, args.maxRows, RECORD_BUDGET);
    if (best.budgetCut) {
      run.context.logger.warning(
        "only {kept} of {total} orders fit in one result ({budget} bytes of JSON); the best-priced of each type and side are kept and the result is marked truncated",
        { kept: best.kept.length, total: orders.length, budget: RECORD_BUDGET },
      );
    }
    const keptOrders = best.kept;
    const count = args.mode === "orders"
      ? keptOrders.length
      : keptSummary.length;
    const available = args.mode === "orders" ? matched : summary.length;
    run.context.logger.info(
      "{file}: {matched} of {total} orders match; {count} {mode} rows stored",
      { file: ref.name, matched, total, count, mode: args.mode },
    );
    const t = ms(ref.fileTime) || fileNameTime(ref.name);
    const handle = await run.context.writeResource("marketOrders", instance, {
      at: args.at,
      mode: args.mode,
      query,
      file: ref,
      snapshotTime: indexTime(run, ref, t),
      rejected,
      candidatesKey: run.key(prefixKey(index)),
      fetchedAt: new Date(run.now()).toISOString(),
      source: "everef",
      ordersInSnapshot: total,
      matchedOrders: matched,
      count,
      truncated: available > count,
      summary: args.mode === "summary" ? keptSummary : [],
      orders: args.mode === "orders" ? keptOrders : [],
    });
    return { dataHandles: [handle] };
  }
  throw new Error(
    `no usable order-book snapshot among ${candidates.length}: ${
      rejected.map((r) => `${r.file}: ${r.reason}`).join("; ")
    }`,
  );
}

/** Contract CSV columns kept as text; the rest become numbers or booleans. */
const TEXT_COLUMNS = new Set([
  "date_expired",
  "date_issued",
  "date_bid",
  "title",
  "type",
  "http_last_modified",
]);

/** Convert one CSV value of a contracts file. */
function contractValue(column: string, value: string): unknown {
  if (value === "") return null;
  if (TEXT_COLUMNS.has(column)) return value;
  if (value === "true") return true;
  if (value === "false") return false;
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

/** Rows of one CSV member as objects, filtered by `keep`. */
function csvObjects(
  data: Uint8Array | undefined,
  name: string,
  keep: (row: Record<string, unknown>) => boolean,
): Array<Record<string, unknown>> {
  if (!data) throw new Error(`contracts archive has no ${name}`);
  const out: Array<Record<string, unknown>> = [];
  let header: string[] | null = null;
  const csv = new CsvStream((f) => {
    if (header === null) {
      header = f.map((h) => h.trim());
      return;
    }
    const row: Record<string, unknown> = {};
    for (let i = 0; i < header.length; i++) {
      row[header[i]] = contractValue(header[i], f[i] ?? "");
    }
    if (keep(row)) out.push(row);
  });
  csv.push(data);
  csv.end();
  return out;
}

/** `publicContracts`: one public-contracts snapshot, filtered. */
async function contractsMethod(
  run: Run,
  args: z.infer<typeof ContractsArgs>,
): Promise<MethodResult> {
  const g = run.context.globalArgs;
  const filters = [
    args.contractIds,
    args.regionIds,
    args.locationIds,
    args.contractTypes,
    args.typeIds,
    args.issuerIds,
    args.issuerCorporationIds,
  ];
  if (!filters.some((f) => f && f.length > 0)) {
    throw new Error(
      "give at least one filter (contractIds, regionIds, locationIds, contractTypes, typeIds, issuerIds, issuerCorporationIds): a snapshot has ~50,000 contracts",
    );
  }
  const at = checkAt(
    args.at,
    FIRST_CONTRACTS_TIME,
    run.now(),
    "public contracts",
  );
  const query = {
    contractIds: idList(args.contractIds),
    regionIds: idList(args.regionIds),
    locationIds: idList(args.locationIds),
    contractTypes: args.contractTypes?.length
      ? [...new Set(args.contractTypes)].sort()
      : undefined,
    typeIds: idList(args.typeIds),
    issuerIds: idList(args.issuerIds),
    issuerCorporationIds: idList(args.issuerCorporationIds),
    maxContracts: args.maxContracts,
    maxItemsPerContract: args.maxItemsPerContract,
  };
  const instance = named(
    `contracts-${at === null ? "latest" : timeKey(at)}`,
    args.label,
  );
  let ref: FileRefT | null;
  if (at === null) {
    ref = await findFile(
      run,
      "public-contracts",
      "public-contracts-latest.v2.tar.bz2",
    );
    if (!ref) {
      throw new EverefError(
        "public-contracts-latest.v2.tar.bz2 is not listed in public-contracts/index.json",
        404,
        run.client.urlOf("public-contracts/public-contracts-latest.v2.tar.bz2"),
      );
    }
  } else {
    ref =
      (await snapshotCandidates(run, "public-contracts", ".v2.tar.bz2", at))[0];
  }
  const sourceKey = sourceKeyOf([ref]);
  const stored = await reusable(
    run,
    instance,
    ContractsRecord,
    query,
    "sourceKey",
    sourceKey,
  );
  if (stored) {
    return writeStored(run.context, "publicContracts", instance, stored);
  }

  const archive = bunzip2(
    await run.download(ref),
    g.maxDecodedMB * MiB,
    ref.name,
  );
  const members = new Map<string, Uint8Array>();
  for (const m of untar(archive)) {
    members.set(m.name.slice(m.name.lastIndexOf("/") + 1), m.data);
  }
  let scrape: Record<string, unknown> | null = null;
  const meta = members.get("meta.json");
  if (meta) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(meta));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        scrape = parsed;
      }
    } catch {
      scrape = null;
    }
  }

  const cIds = idSet(query.contractIds);
  const regions = idSet(query.regionIds);
  const locations = idSet(query.locationIds);
  const kinds = query.contractTypes
    ? new Set<string>(query.contractTypes)
    : null;
  const issuers = idSet(query.issuerIds);
  const corps = idSet(query.issuerCorporationIds);
  const types = idSet(query.typeIds);
  const has = (s: Set<number> | null, v: unknown) =>
    s === null || (typeof v === "number" && s.has(v));
  let inSnapshot = 0;
  let contracts = csvObjects(
    members.get("contracts.csv"),
    "contracts.csv",
    (c) => {
      inSnapshot++;
      return has(cIds, c.contract_id) && has(regions, c.region_id) &&
        (locations === null ||
          has(locations, c.start_location_id) ||
          has(locations, c.end_location_id)) &&
        (kinds === null || kinds.has(String(c.type))) &&
        has(issuers, c.issuer_id) && has(corps, c.issuer_corporation_id);
    },
  );
  if (inSnapshot < MIN_SNAPSHOT_ROWS) {
    const problem =
      `${inSnapshot} contracts (fewer than ${MIN_SNAPSHOT_ROWS}: empty or truncated)`;
    if (run.mismatched(ref.path)) throw replacing(ref, problem);
    throw new EverefError(
      `${ref.url}: ${problem}; not stored`,
      200,
      ref.url,
    );
  }
  const selected = new Set(contracts.map((c) => c.contract_id as number));
  if (types) {
    const withType = new Set<number>();
    csvObjects(members.get("contract_items.csv"), "contract_items.csv", (i) => {
      if (selected.has(i.contract_id as number) && has(types, i.type_id)) {
        withType.add(i.contract_id as number);
      }
      return false;
    });
    contracts = contracts.filter((c) => withType.has(c.contract_id as number));
  }
  const matched = contracts.length;
  contracts.sort((a, b) =>
    (a.contract_id as number) - (b.contract_id as number)
  );
  contracts = contracts.slice(0, args.maxContracts);
  const keptIds = new Set(contracts.map((c) => c.contract_id as number));

  const itemsBy = new Map<number, Array<Record<string, unknown>>>();
  const truncatedItems = new Set<number>();
  csvObjects(members.get("contract_items.csv"), "contract_items.csv", (i) => {
    const id = i.contract_id as number;
    if (!keptIds.has(id)) return false;
    const list = itemsBy.get(id) ?? [];
    if (list.length >= args.maxItemsPerContract) truncatedItems.add(id);
    else {
      const { contract_id: _c, http_last_modified: _h, ...rest } = i;
      list.push(rest);
    }
    itemsBy.set(id, list);
    return false;
  });
  const dynamicBy = new Map<number, Record<string, unknown>>();
  const dynamicMember = members.get("contract_dynamic_items.csv");
  if (dynamicMember) {
    csvObjects(dynamicMember, "contract_dynamic_items.csv", (d) => {
      if (
        keptIds.has(d.contract_id as number) && typeof d.item_id === "number"
      ) {
        dynamicBy.set(d.item_id, {
          mutator_type_id: d.mutator_type_id ?? null,
          source_type_id: d.source_type_id ?? null,
          created_by: d.created_by ?? null,
          attributes: {} as Record<string, number>,
        });
      }
      return false;
    });
    const attrs = members.get("contract_dynamic_items_dogma_attributes.csv");
    if (attrs && dynamicBy.size > 0) {
      csvObjects(attrs, "contract_dynamic_items_dogma_attributes.csv", (a) => {
        const d = dynamicBy.get(a.item_id as number);
        if (
          d && typeof a.attribute_id === "number" && typeof a.value === "number"
        ) {
          (d.attributes as Record<string, number>)[String(a.attribute_id)] =
            a.value;
        }
        return false;
      });
    }
  }
  const bidsBy = new Map<number, Array<Record<string, unknown>>>();
  const bidsMember = members.get("contract_bids.csv");
  if (bidsMember) {
    csvObjects(bidsMember, "contract_bids.csv", (b) => {
      const id = b.contract_id as number;
      if (!keptIds.has(id)) return false;
      const { contract_id: _c, http_last_modified: _h, ...rest } = b;
      const list = bidsBy.get(id) ?? [];
      list.push(entryOf(ContractBid, rest, ref.url));
      bidsBy.set(id, list);
      return false;
    });
  }
  const all = contracts.map((c) => {
    const id = c.contract_id as number;
    const items = (itemsBy.get(id) ?? []).map((i) => {
      const dyn = typeof i.item_id === "number"
        ? dynamicBy.get(i.item_id)
        : undefined;
      return dyn ? { ...i, dynamic: dyn } : i;
    });
    const { http_last_modified: _h, ...rest } = c;
    return {
      ...rest,
      contract_id: id,
      type: typeof c.type === "string" ? c.type : null,
      items,
      itemsTruncated: truncatedItems.has(id),
      bids: (bidsBy.get(id) ?? []).sort((a, b) =>
        Number(b.amount ?? 0) - Number(a.amount ?? 0)
      ),
    };
  });
  const out = fitBudget(run.context, all, "contracts");
  run.context.logger.info(
    "{file}: {matched} of {total} contracts match; {count} stored",
    { file: ref.name, matched, total: inSnapshot, count: out.length },
  );
  const t = ms(ref.fileTime) || fileNameTime(ref.name);
  const handle = await run.context.writeResource("publicContracts", instance, {
    at: args.at,
    query,
    file: ref,
    snapshotTime: typeof scrape?.scrape_end === "string"
      ? scrape.scrape_end
      : indexTime(run, ref, t),
    scrape,
    sourceKey: run.key(sourceKey),
    fetchedAt: new Date(run.now()).toISOString(),
    source: "everef",
    contractsInSnapshot: inSnapshot,
    matched,
    count: out.length,
    truncated: matched > out.length,
    contracts: out,
  });
  return { dataHandles: [handle] };
}

// ---------------------------------------------------------------------------
// Behavior
// ---------------------------------------------------------------------------

/** Run a method body with argument checks done before any request. */
function method<A>(
  check: (args: A, now: number) => void,
  body: (run: Run, args: A) => Promise<MethodResult>,
) {
  return (
    args: A & Injected,
    context: MethodContext,
  ): Promise<MethodResult> => {
    try {
      check(args, (args._now ?? Date.now)());
    } catch (err) {
      return Promise.reject(err);
    }
    return withClient(context, args, (run) => body(run, args));
  };
}

const noCheck = () => {};

/** The `@telecommuting/everef` behavior type. */
export const behavior = {
  type: "@telecommuting/everef",
  version: "2026.12.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    index: {
      description: "A directory listing (GET {path}/index.json)",
      schema: IndexRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    changes: {
      description:
        "Files added, rewritten or removed in a directory since the last changes run, plus the baseline for the next one",
      schema: ChangesRecord,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    totals: {
      description:
        "Counts per UTC day: killmails-totals (archive members) and market-history-totals (rows)",
      schema: TotalsRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    killmails: {
      description: "Killmails of one UTC day that match a query",
      schema: KillmailsRecord,
      ...keep,
    },
    structures: {
      description: "Player structures from the latest list or a day's snapshot",
      schema: StructuresRecord,
      ...keep,
    },
    file: {
      description: "A small JSON file, parsed",
      schema: FileRecord,
      ...keep,
    },
    marketHistory: {
      description: "Daily market history rows for some types and regions",
      schema: MarketHistoryRecord,
      ...keep,
    },
    systemActivity: {
      description:
        "Hourly per-system NPC kills, ship kills and jumps for one UTC day",
      schema: ActivityRecord,
      ...keep,
    },
    marketOrders: {
      description: "One order-book snapshot, filtered (summary or orders)",
      schema: MarketOrdersRecord,
      ...keep,
    },
    publicContracts: {
      description:
        "One public-contracts snapshot, filtered, with items and bids",
      schema: ContractsRecord,
      ...keep,
    },
    hold: {
      description:
        "Pause shared by every everef behavior after EVE Ref refused requests (HTTP 403/420/429) or asked for a long wait on a 5xx",
      schema: HoldRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    index: {
      description:
        "List a directory: files (size, etag, times) and subdirectories (stored as index-<path>)",
      kind: "read" as const,
      arguments: IndexArgs,
      execute: method<z.infer<typeof IndexArgs>>(
        (a) => void cleanPath(a.path),
        indexMethod,
      ),
    },
    changes: {
      description:
        "Files added, rewritten or removed in a directory since the last run (stored as changes-<path>)",
      kind: "action" as const,
      arguments: ChangesArgs,
      execute: method<z.infer<typeof ChangesArgs>>((a) => {
        cleanPath(a.path);
        if (a.match !== undefined) new RegExp(a.match);
      }, changesMethod),
    },
    killmailTotals: {
      description:
        "Killmails per UTC day in EVE Ref's archives (stored as killmails-totals)",
      kind: "read" as const,
      arguments: TotalsArgs,
      execute: method<z.infer<typeof TotalsArgs>>(
        noCheck,
        (run, a) => totalsMethod(run, "killmails", a),
      ),
    },
    marketHistoryTotals: {
      description:
        "Market history rows per UTC day, from 2022-02-22 (stored as market-history-totals)",
      kind: "read" as const,
      arguments: TotalsArgs,
      execute: method<z.infer<typeof TotalsArgs>>(
        noCheck,
        (run, a) => totalsMethod(run, "market-history", a),
      ),
    },
    killmails: {
      description:
        "Killmails of one UTC day matching ids, systems or participants (stored as killmails-<day>)",
      kind: "read" as const,
      arguments: KillmailsArgs,
      execute: method<z.infer<typeof KillmailsArgs>>((a, now) => {
        checkDay(a.day, FIRST_KILLMAIL_DAY, now, "killmail archives");
        const any = [
          a.killmailIds,
          a.systemIds,
          a.characterIds,
          a.corporationIds,
          a.allianceIds,
          a.factionIds,
          a.shipTypeIds,
        ].some((x) => x && x.length > 0);
        if (!any) {
          throw new Error(
            "give at least one filter (killmailIds, systemIds, characterIds, corporationIds, allianceIds, factionIds, shipTypeIds): a day has ~15,000 kills",
          );
        }
      }, killmailsMethod),
    },
    structures: {
      description:
        "Player structures from the latest list or a day's first snapshot, filtered (stored as structures-<day|latest>)",
      kind: "read" as const,
      arguments: StructuresArgs,
      execute: method<z.infer<typeof StructuresArgs>>((a, now) => {
        if (a.day !== "latest") {
          checkDay(a.day, FIRST_STRUCTURES_DAY, now, "v2 structure snapshots");
        }
      }, structuresMethod),
    },
    file: {
      description:
        "Fetch a small JSON file, e.g. the latest sovereignty map (stored as file-<path>)",
      kind: "read" as const,
      arguments: FileArgs,
      execute: method<z.infer<typeof FileArgs>>(
        (a) => void cleanPath(a.path),
        fileMethod,
      ),
    },
    marketHistory: {
      description:
        "Daily market history for up to 100 types over up to 31 days (stored as market-history-<from>[-<to>])",
      kind: "read" as const,
      arguments: MarketHistoryArgs,
      execute: method<z.infer<typeof MarketHistoryArgs>>((a, now) => {
        checkDay(a.from, FIRST_MARKET_HISTORY_DAY, now, "market history files");
        if (a.to) {
          checkDay(a.to, FIRST_MARKET_HISTORY_DAY, now, "market history files");
        }
      }, marketHistoryMethod),
    },
    systemActivity: {
      description:
        "ESI's hourly per-system NPC kills, ship kills and jumps for one UTC day (stored as activity-<day>)",
      kind: "read" as const,
      arguments: ActivityArgs,
      execute: method<z.infer<typeof ActivityArgs>>(
        (a, now) =>
          void checkDay(
            a.day,
            FIRST_ACTIVITY_DAY,
            now,
            "system activity files",
          ),
        activityMethod,
      ),
    },
    marketOrders: {
      description:
        "One order-book snapshot filtered by type, location, system or region: per-location summary or orders (stored as market-orders-<latest|time>)",
      kind: "read" as const,
      arguments: MarketOrdersArgs,
      execute: method<z.infer<typeof MarketOrdersArgs>>(
        noCheck,
        marketOrdersMethod,
      ),
    },
    publicContracts: {
      description:
        "One public-contracts snapshot, filtered, with items and bids (stored as contracts-<latest|time>)",
      kind: "read" as const,
      arguments: ContractsArgs,
      execute: method<z.infer<typeof ContractsArgs>>(noCheck, contractsMethod),
    },
  },
};
