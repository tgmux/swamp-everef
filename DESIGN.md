# @telecommuting/everef: design

A swamp behavior for EVE Ref's public datasets at https://data.everef.net/
(docs: https://docs.everef.net/datasets/). It is a sibling of
`@telecommuting/eve-esi` and `@telecommuting/zkill-r2z2` and follows the same
pattern: one behavior type, a small polite HTTP client in `_lib/`, results as
versioned swamp data that workflows read with CEL.

EVE Ref says "Downloading full datasets off data.everef.net is allowed. The
current host does not charge for bandwidth." It states no rate limit and asks
for no User-Agent; this behavior is polite anyway.

## Main constraint: big files are not stored whole

Most EVE Ref files are too large for one swamp data record (a run's resources
lose their inline `attributes` past 16 MiB):

| File                                             | Compressed | Decoded                           |
| ------------------------------------------------ | ---------- | --------------------------------- |
| killmail day `killmails-YYYY-MM-DD.tar.bz2`      | ~2.3 MB    | ~40 MB, ~12.5k kills              |
| order-book snapshot `market-orders-*.v3.csv.bz2` | ~20 MB     | ~225 MB, ~1.7M orders             |
| public contracts `public-contracts-*.v2.tar.bz2` | ~6.4 MB    | ~60 MB, 47k contracts, 380k items |
| market history day `market-history-*.csv.bz2`    | ~0.6 MB    | ~4 MB, ~55k rows                  |
| `structures-latest.v2.json`                      | 0.5 MB     | 1.3k structures (Dec 2026)        |
| `industry-systems-latest.json`                   | 2 MB       |                                   |
| system kills/jumps hour `*.json.bz2`             | ~10 KB     | ~4–5k systems                     |

So every method that reads a large file decodes it in memory, keeps only what
matches its filters, and stores that small result. Filters are required where
the unfiltered result would be too large, and every list has a row cap.

## Verified file layout (2026-12-11)

- **Every directory has `index.json`**:
  `{path, files: [{name, url, size, etag, last_modified, file_time?, type?}], directories: [{name, index_url}]}`.
  `file_time` is the data time (e.g. `2026-12-10T23:45:06Z` for a snapshot,
  `2026-12-09T00:00:00Z` for a day file). `etag` and `last_modified` in the
  index change when a file is rewritten, so change detection uses the index, not
  HTTP headers (the files themselves have carried no ETag since 2026-10-20;
  `x-bz-info-src_last_modified_millis` is absent on Cloudflare cache hits).
- `killmails/{YYYY}/killmails-{date}.tar.bz2`: tar of `killmails/{id}.json` (ESI
  killmail plus `killmail_hash`, `http_last_modified`). Archives can hold other
  days' kills. `killmails/totals.json`: `{"YYYYMMDD": count}` (counts archive
  members).
- `market-history/{YYYY}/market-history-{date}.csv.bz2`. **Column order changes
  over time** (2026-12:
  `average,date,highest,lowest,order_count,volume,http_last_modified,region_id,type_id`);
  find columns by name. The current day's file exists early and is rewritten
  (2026-12-10 was 2.3 KB on 12-11). `market-history/totals.json`: rows per day,
  from 2022-02-22.
- `market-orders/history/{YYYY}/{date}/market-orders-{date}_{HH-MM-SS}.v3.csv.bz2`,
  every 30 min (:15, :45); `market-orders/market-orders-latest.v3.csv.bz2`.
  Columns
  `duration,is_buy_order,issued,location_id,min_volume,order_id,price,range,system_id,type_id,volume_remain,volume_total,http_last_modified,station_id,region_id,constellation_id`.
  Some snapshots are empty or truncated.
- `structures/structures-latest.v2.json` (structures seen within 30 days) and
  `structures/history/{YYYY}/{date}/structures-{date}_{HH-MM-SS}.v2.json.bz2`
  (00:41, 06:41, 12:41, 18:41). JSON object keyed by structure id.
- `system-kills/history/{YYYY}/{date}/system-kills-{date}_{HH-MM-SS}.json.bz2`
  and `system-jumps/...`, hourly: ESI's `/universe/system_kills` and
  `/universe/system_jumps` arrays.
- `public-contracts/public-contracts-latest.v2.tar.bz2` and
  `public-contracts/history/{YYYY}/{date}/public-contracts-{date}_{HH-MM-SS}.v2.tar.bz2`
  (every 30 min). Tar of `meta.json` and CSVs: `contracts.csv`,
  `contract_items.csv`, `contract_bids.csv`, `contract_dynamic_items*.csv`.
- Small "latest" JSON files: `sovereignty-map/sovereignty-map-latest.json`,
  `industry-systems/industry-systems-latest.json`,
  `incursions/incursions-latest.json`, `wars/wars-current.json`.

## Methods

| Method                | Source                                                                                    | Inputs                                                                                                                                                                      | Stored as                                                                                                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index`               | `{path}/index.json`                                                                       | `path`                                                                                                                                                                      | `index-<path>`: files and subdirectories                                                                                                                                                                                                                   |
| `changes`             | `{path}/index.json`, compared with the copy `changes` stored last time                    | `path`, `match` (file-name regex)                                                                                                                                           | `changes-<path>`: new, changed and removed files (by etag, size, last_modified), plus the baseline for next time                                                                                                                                           |
| `killmailTotals`      | `killmails/totals.json`                                                                   | `from`, `to`                                                                                                                                                                | `killmails-totals`                                                                                                                                                                                                                                         |
| `killmails`           | the day's killmail archive                                                                | `day`; at least one of `killmailIds`, `systemIds`, `allianceIds`, `corporationIds`, `characterIds`, `factionIds`, `shipTypeIds`; `side` (victim, attacker, any); `maxKills` | `killmails-<date>`: matching ESI killmails with their hashes, only kills whose `killmail_time` is that UTC day, de-duplicated                                                                                                                              |
| `marketHistoryTotals` | `market-history/totals.json`                                                              | `from`, `to`                                                                                                                                                                | `market-history-totals`                                                                                                                                                                                                                                    |
| `marketHistory`       | the day files for `from`..`to` (at most 31 days)                                          | `typeIds` (required, ≤ 100), `regionIds` (default The Forge)                                                                                                                | `market-history-<from>-<to>`-style instance: rows per day, region, type                                                                                                                                                                                    |
| `marketOrders`        | a snapshot: `latest`, or the first one at/after `at`                                      | `at`, `typeIds`, `locationIds` or `systemIds` (one of them required), `regionIds`, `side`, `mode` (`summary` or `orders`), `maxRows`                                        | `market-orders-<snapshot>`. `summary`: per location, type and side: orders, volume, best price, p5 price, weighted average. Rejects corrupt snapshots or ones with fewer than 100k orders and tries the next one, up to 4; a failed download fails the run |
| `structures`          | `structures-latest.v2.json`, or the first snapshot of `day`                               | `day`, `systemIds`, `regionIds`, `ownerIds`, `typeIds`, `maxStructures`                                                                                                     | `structures-<date or latest>`                                                                                                                                                                                                                              |
| `systemActivity`      | hourly `system-kills` and `system-jumps` files of `day`                                   | `day`, `systemIds` (optional), `routes`                                                                                                                                     | `activity-<date>`: per hour file, per system; hours without a file listed                                                                                                                                                                                  |
| `publicContracts`     | a contracts snapshot                                                                      | `at`, `regionIds`, `contractTypes`, `typeIds` (items), `issuerCorporationIds`, `maxContracts`                                                                               | `contracts-<snapshot>`: contracts with their items and bids                                                                                                                                                                                                |
| `file`                | any small JSON file (e.g. the latest sovereignty map, wars, industry systems, incursions) | `path`, `maxBytes` (default 4 MB, cap 12 MB)                                                                                                                                | `file-<path>`: parsed JSON                                                                                                                                                                                                                                 |

`regionIds` for killmails was left out: ESI killmails carry only the system, so
it would need the SDE. Use `systemIds`.

## Shared behaviour

- **Client** (`_lib/everef_client.ts`): HTTPS GET of paths under
  `https://data.everef.net/` only (validated), `User-Agent` required, requests
  spaced by `minIntervalMs` (default 200 ms = 5/s, floor 100 ms), per-request
  timeout (default 120 s, body included), size cap per download (default 64 MB
  compressed), 5xx and network errors retried twice with backoff, 429/420/403
  honour `Retry-After` (at least 60 s) and become a hold stored as `everef-hold`
  that every `everef` behavior in the repository honours. 404 is returned to the
  caller (a day not published yet is normal).
- **Decompression**: `_lib/bzip2.ts`, a TypeScript port of the decode path of
  seek-bzip 2.0.0 (MIT): the npm package works but calls Node's deprecated
  `Buffer()`, which prints a warning on every run. The port reads concatenated
  streams and fails on truncated input. Measured 2026-12-11 under Deno 2.9: a
  20.7 MB order-book snapshot decodes to 224 MB in 3.0 s (native `bzcat`: 2.3
  s), byte-identical to `bzcat`; a killmail day in 0.5 s. Tar is parsed by a
  small reader in `_lib/` (ustar, GNU long names, pax paths; regular files
  only).
- **Caches**: a stored result is reused when the source file's index entry
  (etag, size) is unchanged, so repeated runs send one index request, not a
  download. Some files are rewritten without their index entry
  (`wars/wars-current.json`): when a download's size differs from the entry, the
  result is marked unverified and not reused. The files have no ETag, and their
  `Last-Modified` is when Cloudflare fetched them from storage (a cache miss
  shows the request time), so it can't identify a version.
- **Known gaps** go in the README: structure coverage collapsed on 2026-05-21;
  system kills are missing 2019-01-10..2021-06-30, and from about June 2026 up
  to four hours on most days; order-book snapshots are missing
  2021-06-24..07-01, 07-03, 07-05 and 2023-01-27..31.

## Left out

- Yearly `.tar.xz` rollups (100 MB to 1.4 GB, xz) and the deep-archive torrents.
- EVE Ref's SDE copy (CCP's SDE API is better).
- Datasets without docs (faction warfare, sovereignty campaigns, SKINR): the
  `file` method reads the small JSON ones.

## How it fits with the other two

- `killmails` with `killmailIds` fills the skipped ranges in
  `@telecommuting/zkill-r2z2`'s `cursor` without touching zKillboard.
- `structures` gives owner corporation ids that `@telecommuting/eve-esi`
  resolves (structures in a region → owner corps → alliances).
- `changes` plus the fetch methods recreate "reload the last 14 days if they
  changed" in a swamp workflow.

## Build order

1. Client, bzip2, tar; `index`, `changes`, `killmailTotals`, `killmails`,
   `structures`, `file`.
2. `marketHistory`, `marketHistoryTotals`, `systemActivity`.
3. `marketOrders`, `publicContracts`.
