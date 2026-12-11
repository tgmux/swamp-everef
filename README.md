# @telecommuting/everef

A swamp behavior for [EVE Ref](https://everef.net)'s public EVE Online datasets
at https://data.everef.net/ (docs: https://docs.everef.net/datasets/). Each
method stores its result as versioned swamp data, so workflows and CEL
expressions can use it.

- `index` and `changes` list a directory and report which files were added or
  rewritten since the last run.
- `killmails` gives one UTC day's killmails that match ids, systems or
  participants; `killmailTotals` gives archive members per day (kills, plus any
  of other days the archive also holds).
- `marketHistory` gives daily market history for some types and regions;
  `marketHistoryTotals` gives rows per day.
- `marketOrders` reads an order-book snapshot: a per-location price summary
  (best, p5, weighted average, volume) or the orders themselves.
- `structures` lists player structures, from the latest list or a day's
  snapshot.
- `systemActivity` gives ESI's hourly per-system NPC kills, ship kills and jumps
  for one day.
- `publicContracts` reads a public-contracts snapshot, with items, bids and
  mutated-item attributes.
- `file` fetches any small JSON file, such as the latest sovereignty map, wars,
  industry cost indices or incursions.

No login is needed. EVE Ref allows downloading full datasets.

## Installation

```sh
swamp extension pull @telecommuting/everef
```

## Usage

Create a behavior. Give a User-Agent that names your app and has contact details
(an email address or project URL):

```sh
swamp behavior create @telecommuting/everef everef \
  --global-arg 'userAgent=my-app/1.0 (you@example.com; +https://example.com/my-app)'
```

Then run methods:

```sh
swamp behavior run everef killmails --input day=2026-12-09 --input 'systemIds=[30000142]'
swamp behavior run everef killmails --input day=2026-12-09 --input side=victim \
  --input 'allianceIds=[99003581]' --input 'shipTypeIds=[11567]'
swamp behavior run everef marketOrders --input 'typeIds=[44992]' --input 'locationIds=[60003760]'
swamp behavior run everef marketHistory --input from=2026-12-01 --input to=2026-12-09 --input 'typeIds=[34,35]'
swamp behavior run everef structures --input 'regionIds=[10000002]'
swamp behavior run everef systemActivity --input day=2026-12-09 --input 'systemIds=[30000142]'
swamp behavior run everef publicContracts --input 'typeIds=[44992]' --input 'regionIds=[10000002]'
swamp behavior run everef file --input path=sovereignty-map/sovereignty-map-latest.json
swamp behavior run everef changes --input path=killmails/2026 --input 'match=^killmails-'
```

Read results with CEL, for example in a workflow step:

```yaml
kills: ${{ data.latest("everef", "killmails-2026-12-09").attributes.kills }}
jitaPlex: ${{ data.latest("everef", "market-orders-latest").attributes.summary }}
rewritten: ${{ data.latest("everef", "changes-killmails-2026").attributes.changed }}
```

## Methods

| Method                | Reads                                                                          | Stored as                                   |
| --------------------- | ------------------------------------------------------------------------------ | ------------------------------------------- |
| `index`               | `{path}/index.json`                                                            | `index-<path>` (slashes as `-`)             |
| `changes`             | `{path}/index.json`, against the previous run's baseline                       | `changes-<path>`                            |
| `killmailTotals`      | `killmails/totals.json`                                                        | `killmails-totals`                          |
| `marketHistoryTotals` | `market-history/totals.json` (from 2022-02-22)                                 | `market-history-totals`                     |
| `killmails`           | `killmails/{YYYY}/killmails-{day}.tar.bz2`                                     | `killmails-<day>`                           |
| `structures`          | `structures/structures-latest.v2.json`, or a day's first snapshot              | `structures-<latest or day>`                |
| `file`                | any JSON file listed in its directory's index                                  | `file-<path>`                               |
| `marketHistory`       | `market-history/{YYYY}/market-history-{day}.csv.bz2`, up to 31 days            | `market-history-<from>[-<to>]`              |
| `systemActivity`      | `system-{kills,jumps}/history/{YYYY}/{day}/*.json.bz2`                         | `activity-<day>`                            |
| `marketOrders`        | `market-orders/market-orders-latest.v3.csv.bz2`, or a snapshot near `at`       | `market-orders-<latest or YYYYMMDD-HHMMSS>` |
| `publicContracts`     | `public-contracts/public-contracts-latest.v2.tar.bz2`, or a snapshot near `at` | `contracts-<latest or YYYYMMDD-HHMMSS>`     |

The methods that filter also take `label`, which is appended to the data name
(`killmails-2026-12-09-mylabel`), so different queries on the same file keep
separate results. A label is lowercase: a letter, then letters, digits and `-`,
up to 32 characters, so it can't be mistaken for a date in the name. Names built
from a path turn `/` into `-`, so `index`, `changes` and `file` on two paths
that differ only that way (`a-b`, `a/b`) share a name; for `changes` that
restarts the baseline, so give one of them a `label` (one that doesn't spell the
other's path: `changes` on `a` with label `b` is also `changes-a-b`).

- **`killmails`** needs at least one filter: `killmailIds`, `systemIds`,
  `characterIds`, `corporationIds`, `allianceIds`, `factionIds`, `shipTypeIds`.
  Within one filter any id matches. Different filters must all match. The
  character, corporation, alliance, faction and ship filters apply to one
  participant, which must match all of them; `side` picks which participants
  count (`victim`, `attacker` or `any`, the default). Kills come with
  `killmail_hash`. Only kills whose `killmail_time` falls on that UTC day are
  kept, once each, sorted by id; EVE Ref's archives can also hold other days'
  kills, and those are counted in `otherDayMembers`. `maxKills` defaults to 500
  (at most 5000); when more matched, the lowest ids are kept and `truncated` is
  true. With `killmailIds`, other kills are not parsed, so `killsOfDay`,
  `duplicates` and `otherDayMembers` count only those parsed. EVE Ref publishes
  a day some hours after it ends, and rewrites recent days when late kills
  arrive.
- **`marketHistory`** needs `typeIds` (up to 100). `regionIds` defaults to The
  Forge; `[]` means every region. `maxRows` defaults to 20,000; when more match,
  the earliest days are kept (rows in file order). Columns are found by name,
  since EVE Ref's column order has changed over the years. The current day's
  file is written early and rewritten as the day's data arrives. Days without a
  file are listed in `missingDays`.
- **`marketOrders`** needs `typeIds`, `locationIds` or `systemIds` (a snapshot
  has ~1.7 million orders); `regionIds` and `side` (`both`, `sell`, `buy`)
  narrow it further. `mode=summary` (the default) gives one row per location,
  type and side: `orders`, `volume` (sum of `volume_remain`), `best_price`,
  `p5_price` and `wavg_price`. `p5_price` is the volume-weighted average of the
  best 5% of the volume, counting only orders within 10× of the best price, so
  junk orders (for example billions of PLEX wanted at 1 ISK) don't swamp it;
  `wavg_price` counts every order. `mode=orders` gives the orders, sorted by
  type, side and best price first (lowest sell, highest buy). `maxRows` (default
  5000, at most 50,000) caps the rows of either mode; in `orders` mode a cut
  keeps the best-priced orders of each type and side, taking ranks in turn
  across them (the best of every group, then the second best, ...); with fewer
  rows than groups, the lowest type ids come first. `at` is `latest` or a UTC
  time from 2021-06-19: the first snapshot at or after it that day, else the
  closest before. A snapshot that is corrupt, malformed or has fewer than
  100,000 orders is treated as empty or truncated (EVE Ref publishes some): with
  `at`, the next candidate is tried, up to four, and skipped ones are listed in
  `rejected`; with `latest`, the run fails. A download that fails (network,
  timeout, size cap) fails the run instead. Snapshots are every 30 minutes.
  Downloading and decoding one takes a few seconds (~21 MB compressed, ~225 MB
  decoded). PLEX orders at Jita are reported in region 19000001, EVE's global
  PLEX market.
- **`structures`** filters by `structureIds`, `systemIds`, `regionIds`,
  `ownerIds` (corporations) and `typeIds`; with none, every structure is kept up
  to `maxStructures` (default 5000). `latest` holds structures seen in the last
  30 days. `day` reads that day's first v2 snapshot (from 2024-03-27).
  Structures EVE Ref can't see the details of carry only their id flags and
  usually `region_id`, so `systemIds` skips them. A snapshot with fewer than 100
  structures is treated as empty or truncated and fails the run.
- **`systemActivity`** reads one file per hour per route (48 requests for a
  day). Without `systemIds` it stores hourly totals only; with them, it also
  keeps those systems' rows (a system missing from a file had 0 that hour).
  `missingHours` lists UTC hours with no file (for today, up to the last full
  hour; recomputed when a stored result is reused). If only one route has files
  for the day, the other is stored with no hours. `fileTime` is when EVE Ref
  fetched the file: the counts cover roughly the hour before ESI last updated
  them.
- **`publicContracts`** needs a filter: `contractIds`, `regionIds`,
  `locationIds` (start or end location), `contractTypes` (`item_exchange`,
  `auction`, `courier`, `unknown`), `typeIds` (contracts with an item of that
  type, offered or wanted), `issuerIds` or `issuerCorporationIds`. Each contract
  comes with its `items` (at most `maxItemsPerContract`, default 200;
  `itemsTruncated` says when cut), its `bids` (highest first) and, for mutated
  items, `dynamic` (mutaplasmid, source type, creator and dogma attributes). A
  snapshot with fewer than 100 contracts is treated as empty or truncated and
  fails the run. Snapshots are every 30 minutes, from 2021-06-17.
- **`file`** reads a `.json` or `.json.bz2` file that is listed in its
  directory's `index.json`, up to `maxBytes` (default 4 MB, at most 12 MB).
- **`changes`** compares a directory's files (optionally those whose name
  matches `match`, a regular expression) with the baseline it stored last time,
  by etag, size and modification time. The first run, or a run with a different
  `match`, lists every file as added. It is an `action`, since it moves the
  baseline; the other methods are `read`s. The baseline moves even if work you
  start from its result fails, so a workflow that fetches each changed day
  should, after a failure, fetch those days again by hand (or fetch every recent
  day each time: unchanged ones cost one index request).

## How it works

- **Big files are filtered, not stored.** Files are decoded in memory (bzip2 by
  a TypeScript port of seek-bzip's decoder, tar by a small reader), and only
  what matches is stored. Each download is capped by `maxDownloadMB` (default
  64, as received: compressed files arrive as they are, JSON that the server
  compresses for transfer is counted decoded) and each decoded file by
  `maxDecodedMB` (default 512). An order-book snapshot is decoded and parsed as
  a stream; killmail and contract archives are decoded whole (40–60 MB) before
  reading. Peak memory measured on real files: `killmails` ~165 MB,
  `marketOrders` summary ~250 MB, `publicContracts` ~480 MB. In `orders` mode
  every matching order is held until the best are picked, so memory grows with
  the orders matched, not with `maxRows`: ~450 MB for all of Jita (350,000
  orders), ~600 MB for ten trade hubs; a filter matching the whole book would
  need over 1 GB.
- **Downloads are checked against their index entry.** EVE Ref is behind a
  cache, and some files (`wars/wars-current.json`) are rewritten without their
  `index.json`, so a file and its index entry can be from different times. When
  a download's size differs from the size the index lists, the file is used and
  its result is keyed on the file as served:
  `;served=<path>@<size>@<Last-Modified>` at the end of its `sourceKey`. While
  the index entry stays the same, the next run sends a `HEAD` for the file and
  reuses the result if its size and `Last-Modified` are unchanged. A file served
  without `Last-Modified` gets `;unverified` instead and is downloaded again
  every run.
- **Unchanged files are not downloaded again.** Each result records its source
  files' size and etag (a content hash; the modification time only when a file
  has no etag) from `index.json`, and a result format version. If they are
  unchanged and the query is the same, the stored result is written again with
  `source: stored`, at the cost of the index requests (one per directory read).
  For a snapshot chosen by `at`, only the candidates up to the one used count,
  so a later snapshot appearing that day doesn't force a new download.
- **Stored data grows with use.** Each run writes its result as a new version
  (reused ones too); swamp keeps the last 10 versions of each name (5 for
  `index`, totals and the hold record, 20 for `changes`). Names that carry a day
  or time (`killmails-<day>`, `market-orders-<time>`, ...) are new instances and
  are kept until deleted, so a schedule that passes a new `at` every run adds
  one each time (up to ~12 MB). Prune old ones with
  `swamp data delete <behavior> --prefix <name>`, or reuse a fixed `label`.
- **Politeness.** Every request carries your User-Agent. Requests of one run are
  at least `minIntervalMs` apart (default 200 ms = 5/s, floor 100 ms), the first
  one included. Only plain paths under the base URL are requested, and redirects
  are followed (up to 3) only within the base URL's origin. Runs that send many
  requests re-read the shared hold every 20 requests.
- **Refusals.** HTTP 420 and 429 pause requests for at least 60 s (`Retry-After`
  if longer), and 403 for an hour. A pause up to `maxWaitSeconds` (default 60)
  is waited out, up to the retry limit (after three refusals in a row the run
  fails and records the pause); a longer one fails the run at once and is stored
  as `everef-hold`, which every `everef` behavior in the repository honours
  before sending anything. A 5xx whose `Retry-After` is longer than
  `maxWaitSeconds` is recorded the same way. No pause lasts more than 24 h,
  whatever `Retry-After` says. To lift one early (for example after asking EVE
  Ref), delete it: `swamp data delete <behavior> everef-hold`, for each behavior
  that recorded one. A hold recorded with no time, or more than an hour in the
  future (a clock running ahead), is ignored with a warning. If other behaviors'
  holds can't be read, the run fails rather than risk ignoring one.
- Each request, download included, times out after `requestTimeoutSeconds`
  (default 120). 5xx responses and network errors are retried twice with
  backoff. Days and times are checked before anything is sent.

Global arguments: `userAgent` (required), `baseUrl`, `minIntervalMs` (default
200), `maxWaitSeconds` (default 60), `requestTimeoutSeconds` (default 120),
`maxDownloadMB` (default 64), `maxDecodedMB` (default 512).

## Coverage gaps in EVE Ref's data

- **Finished years:** structure snapshots and system kills and jumps keep day
  directories for the current year only; earlier years are in yearly `.tar.xz`
  rollups (100 MB to 1.4 GB), which this behavior does not read. Killmails,
  market history, order-book and contract snapshots keep every day.
- Structure coverage follows the docking access of EVE Ref's characters: it
  dropped sharply on 2026-05-21 (from ~19,000 structures with details to
  ~1,000), and nullsec has always been thin.
- System kills and jumps are missing from 2019-01-10 to 2021-06-30. From about
  June 2026 some hourly system-kills files are missing on most days (up to four
  a day, often among 00, 06, 12 and 18 UTC); `missingHours` shows which.
- Order-book snapshots are missing for 2021-06-24..07-01, 07-03, 07-05 and
  2023-01-27..31.

## License

MIT; see LICENSE. The bzip2 decoder (`_lib/bzip2.ts`) is a port of
[seek-bzip](https://github.com/cscott/seek-bzip) (MIT; its notice is kept in the
file). Data comes from EVE Ref; EVE Online data belongs to CCP Games.
