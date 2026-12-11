# To do

- **Finished years of structures and system kills/jumps** live only in yearly
  `.tar.xz` rollups (100 MB to 1.4 GB). Reading them needs an xz decoder and
  streaming tar, and the results would need a datastore rather than a data
  record. Until then, `structures` and `systemActivity` cover the current year.
- **Whole-file output.** Some uses want a full day (every kill, every order).
  swamp's file specs (`createFileWriter`, JSONL) could hold those without the 16
  MiB record budget; the filtered resources would stay as they are.
- **`killmails` across several days** in one run (a week of a corporation's
  losses), with a cap on days like `marketHistory`.
- **Snapshots across midnight.** `at` looks only in that UTC day's directory: if
  it has no snapshot yet (just after midnight), `marketOrders` and
  `publicContracts` fail instead of using the previous day's last one.
- **Memory.** An order-book snapshot is decoded in 1 MiB chunks and parsed as it
  streams, but killmail and contract archives are decoded whole (40-60 MB)
  before the tar is read. A streaming tar reader would lower the peak.
- **Contract item-type matching** looks at every item (offered or wanted); an
  option for offered-only (`is_included`) would help "who is selling X".
- If EVE Ref documents a rate limit, put it in the defaults and the README.
- **`publicContracts` with `typeIds`** parses `contract_items.csv` twice (once
  to select contracts, once to attach items to the kept ones). One pass would
  save ~0.3 s and some memory.
- **Files that don't match their `index.json`.** Some files are rewritten
  without their index entry being updated. On 2026-12-11
  `wars/wars-current.json` was 33,044 bytes with `Last-Modified` 16:02 UTC,
  while `wars/index.json` still listed 35,141 bytes from 2026-12-10 00:13. Today
  such a result is marked `;unverified` and never reused, so `file` downloads it
  again on every run. Fix: when the index can't be trusted, key the result on
  the response's own `Last-Modified` and `Content-Length` (it sends no ETag) and
  check them with a `HEAD` before downloading. Also worth reporting to EVE Ref,
  since its other consumers trust the index too.
