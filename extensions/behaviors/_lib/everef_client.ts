/**
 * A small, polite HTTP client for EVE Ref's public datasets
 * (https://data.everef.net/, docs: https://docs.everef.net/datasets/).
 *
 * EVE Ref allows downloading full datasets and states no rate limit. The
 * client is polite anyway:
 *
 * - every request carries the caller's `User-Agent`;
 * - requests are spaced by a minimum interval (default 200 ms = 5/s, never
 *   below 100 ms), the first request of a client included;
 * - only GETs of plain paths under the base URL are sent (no query strings,
 *   no `..`);
 * - each download is capped in size (checked against `Content-Length` before
 *   reading, and while reading) and in time (response body included);
 * - 5xx responses and network errors are retried a few times with backoff;
 * - HTTP 403, 420 and 429 pause the client: at least 60 s for 420/429
 *   (`Retry-After` if longer) and an hour for 403. A pause the caller will not
 *   wait for raises {@link EverefHoldError}, and the caller records it so
 *   later runs honour it. A 404 is returned to the caller: a file that is not
 *   published yet is normal.
 *
 * @module
 */

/** EVE Ref's dataset host. */
export const DEFAULT_BASE_URL = "https://data.everef.net";

/** Hard floor for the spacing between two requests (10 requests/s). */
export const MIN_INTERVAL_FLOOR_MS = 100;

/** Shortest pause after HTTP 420 or 429. */
export const MIN_RATE_HOLD_MS = 60_000;

/** Pause after HTTP 403 (a refusal, likely a firewall block). */
export const FORBIDDEN_HOLD_MS = 3_600_000;

/**
 * Longest pause a response can set (24 h): a huge or bogus `Retry-After`
 * must not stop every everef behavior for years.
 */
export const MAX_HOLD_MS = 86_400_000;

/** Severity levels the client logs at. */
export type EverefLogLevel = "debug" | "info" | "warning";

/** Receives the client's log lines; properties are structured fields. */
export type EverefLogFn = (
  level: EverefLogLevel,
  message: string,
  properties: Record<string, unknown>,
) => void;

/** A pause carried between runs. */
export interface Hold {
  /** Epoch ms when requests may resume. */
  until: number;
  /** Why. */
  reason: string;
}

/** What a User-Agent may contain: printable ASCII (an HTTP header value). */
export const USER_AGENT_PATTERN = /^[\x20-\x7e]+$/;

/** Options for {@link EverefClient}. Only `userAgent` is required. */
export interface EverefClientOptions {
  /** User-Agent sent on every request; include an email or project URL. */
  userAgent: string;
  /** Base URL. Defaults to {@link DEFAULT_BASE_URL}. */
  baseUrl?: string;
  /** Minimum spacing between requests in ms; clamped to {@link MIN_INTERVAL_FLOOR_MS}. Default 200. */
  minIntervalMs?: number;
  /** Longest pause the client sleeps through before giving up with {@link EverefHoldError}. Default 60 s. */
  maxWaitSeconds?: number;
  /** Retries for 5xx responses and network errors. Default 2. */
  maxRetries?: number;
  /** Time limit for one request, response body included. Default 120 s. */
  requestTimeoutMs?: number;
  /** Largest response body accepted, in bytes. Default 64 MiB. */
  maxBytes?: number;
  /** A pause carried over from an earlier run, honoured before the first request. */
  hold?: Hold | null;
  /** Cancels sleeps and requests. */
  signal?: AbortSignal;
  /** Log sink. Defaults to no logging. */
  log?: EverefLogFn;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Injected for tests. Defaults to an abortable `setTimeout`. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** A 200 (with its body) or a 404. */
export type EverefResponse =
  | {
    status: 200;
    body: Uint8Array;
    url: string;
    /** The response's `Last-Modified` header, if any. */
    lastModified: string | null;
  }
  | { status: 404; body: undefined; url: string; lastModified: null };

/** Result of {@link EverefClient.head}: a file's size and time as served. */
export type EverefHead =
  | {
    status: 200;
    url: string;
    /** `Last-Modified`, if sent. */
    lastModified: string | null;
    /** `Content-Length` of the uncompressed file, if sent. */
    size: number | null;
  }
  | { status: 404; url: string; lastModified: null; size: null };

/** EVE Ref answered with an error the client does not retry, or a body it can't use. */
export class EverefError extends Error {
  /** HTTP status (0 when no response applies). */
  readonly status: number;
  /** Request URL. */
  readonly url: string;

  /** Create an error for an EVE Ref response. */
  constructor(message: string, status: number, url: string) {
    super(message);
    this.name = "EverefError";
    this.status = status;
    this.url = url;
  }
}

/**
 * Requests are paused and the caller will not wait that long: after a refusal
 * (403/420/429, or a 5xx asking for a long wait), or because of a hold
 * recorded earlier.
 */
export class EverefHoldError extends Error {
  /** The pause, to record so later runs honour it. */
  readonly hold: Hold;

  /** Create a hold error. */
  constructor(hold: Hold) {
    super(
      `EVE Ref requests paused until ${
        new Date(hold.until).toISOString()
      } (${hold.reason}); no requests are sent until then`,
    );
    this.name = "EverefHoldError";
    this.hold = hold;
  }
}

/** Sleep that rejects when the signal aborts. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Parse `Retry-After` in seconds, from either form (delay-seconds or an HTTP
 * date); null when absent or malformed.
 */
export function retryAfterSeconds(
  headers: Headers,
  now: number,
): number | null {
  const raw = headers.get("Retry-After");
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  const max = MAX_HOLD_MS / 1000;
  if (Number.isFinite(n)) return n >= 0 ? Math.min(Math.trunc(n), max) : null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return null;
  return Math.min(max, Math.max(0, Math.ceil((t - now) / 1000)));
}

/**
 * Check a dataset path: relative to the base URL, made of plain segments
 * (letters, digits, `.`, `_`, `-`), no `..`, no empty segment. Returns it
 * without leading or trailing slashes.
 */
export function cleanPath(path: string): string {
  const p = path.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (p === "") return "";
  if (p.length > 300) throw new Error(`path too long: ${p.slice(0, 50)}…`);
  for (const seg of p.split("/")) {
    if (!/^[A-Za-z0-9._-]+$/.test(seg) || seg === "." || seg === "..") {
      throw new Error(`invalid EVE Ref path ${JSON.stringify(path)}`);
    }
  }
  return p;
}

/** Shorten text for errors and logs. */
function short(text: string, n = 200): string {
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

/**
 * Polite client for data.everef.net. One instance per run: it keeps the
 * request spacing and any pause in memory; the caller records
 * {@link EverefClient.hold} so later runs honour it.
 */
export class EverefClient {
  /** Base URL requests resolve against. */
  readonly baseUrl: string;
  readonly #userAgent: string;
  readonly #minIntervalMs: number;
  readonly #maxWaitMs: number;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #signal?: AbortSignal;
  readonly #log: EverefLogFn;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  #lastRequestAt: number;
  #hold: Hold | null;
  #requests = 0;
  #bytes = 0;

  /** Create a client; throws if the User-Agent is blank or not plain ASCII. */
  constructor(options: EverefClientOptions) {
    if (!options.userAgent || options.userAgent.trim() === "") {
      throw new Error(
        "a descriptive User-Agent with contact details (email or project URL) is required",
      );
    }
    if (!USER_AGENT_PATTERN.test(options.userAgent.trim())) {
      throw new Error(
        "the User-Agent must be printable ASCII (HTTP headers can't carry characters like an em dash)",
      );
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#userAgent = options.userAgent.trim();
    this.#minIntervalMs = Math.max(
      options.minIntervalMs ?? 200,
      MIN_INTERVAL_FLOOR_MS,
    );
    this.#maxWaitMs = (options.maxWaitSeconds ?? 60) * 1000;
    this.#maxRetries = options.maxRetries ?? 2;
    this.#timeoutMs = options.requestTimeoutMs ?? 120_000;
    this.#maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
    this.#signal = options.signal;
    this.#log = options.log ?? (() => {});
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
    this.#hold = null;
    this.adoptHold(options.hold ?? null);
    // An earlier run may have sent a request just now: space the first one too.
    this.#lastRequestAt = this.#now();
  }

  /** The current pause, if any (possibly expired). */
  get hold(): Hold | null {
    return this.#hold;
  }

  /** Take on a pause recorded elsewhere if it ends later than the current one. */
  adoptHold(other: Hold | null): void {
    if (!other) return;
    const until = Math.min(other.until, this.#now() + MAX_HOLD_MS);
    if (!this.#hold || until > this.#hold.until) {
      this.#hold = { until, reason: other.reason };
    }
  }

  /** Requests sent so far, retries included. */
  get requestCount(): number {
    return this.#requests;
  }

  /** Response body bytes received so far (compressed, as sent). */
  get bytesReceived(): number {
    return this.#bytes;
  }

  /** The full URL of a dataset path. */
  urlOf(path: string): string {
    const p = cleanPath(path);
    return p === "" ? `${this.baseUrl}/` : `${this.baseUrl}/${p}`;
  }

  /** GET a JSON file; 404 returns undefined data. */
  async getJson<T>(
    path: string,
  ): Promise<{ status: 200 | 404; data: T | undefined; url: string }> {
    const resp = await this.get(path);
    if (resp.status === 404) {
      return { status: 404, data: undefined, url: resp.url };
    }
    try {
      return {
        status: 200,
        data: JSON.parse(new TextDecoder().decode(resp.body)) as T,
        url: resp.url,
      };
    } catch {
      throw new EverefError(
        `GET ${resp.url}: HTTP 200 with a body that is not JSON`,
        200,
        resp.url,
      );
    }
  }

  /** Send one GET with spacing, size and time limits, pauses and retries. */
  async get(path: string): Promise<EverefResponse> {
    const r = await this.#request(path, "GET");
    return r.status === 200
      ? {
        status: 200,
        body: r.body,
        url: r.url,
        lastModified: r.headers.get("Last-Modified"),
      }
      : { status: 404, body: undefined, url: r.url, lastModified: null };
  }

  /**
   * Send one HEAD, like {@link get} without the body: the file's size and
   * modification time as EVE Ref serves it now. Asks for no transfer
   * compression, so `size` is the file's own length.
   */
  async head(path: string): Promise<EverefHead> {
    const r = await this.#request(path, "HEAD");
    if (r.status === 404) {
      return { status: 404, url: r.url, lastModified: null, size: null };
    }
    const n = Number(r.headers.get("Content-Length") ?? "NaN");
    return {
      status: 200,
      url: r.url,
      lastModified: r.headers.get("Last-Modified"),
      size: Number.isSafeInteger(n) && n >= 0 ? n : null,
    };
  }

  /** One request with spacing, pauses and retries; 200 and 404 are answers. */
  async #request(
    path: string,
    method: "GET" | "HEAD",
  ): Promise<
    { status: 200 | 404; headers: Headers; body: Uint8Array; url: string }
  > {
    const url = this.urlOf(path);
    for (let attempt = 0;; attempt++) {
      await this.#waitTurn();
      let resp: { status: number; headers: Headers; body: Uint8Array };
      try {
        this.#requests++;
        this.#lastRequestAt = this.#now();
        resp = await this.#send(url, method);
      } catch (err) {
        if (err instanceof EverefError) throw err; // too large: don't retry
        if (this.#signal?.aborted || attempt >= this.#maxRetries) throw err;
        const backoff = 2000 * 2 ** attempt;
        this.#log(
          "warning",
          "EVE Ref request failed; retrying in {backoffMs} ms",
          {
            url,
            error: err instanceof Error ? err.message : String(err),
            backoffMs: backoff,
          },
        );
        await this.#sleep(backoff, this.#signal);
        continue;
      }
      // Counted from the response's arrival, so a slow download still gets the spacing.
      this.#lastRequestAt = this.#now();

      if (resp.status === 200 || resp.status === 404) {
        this.#log("debug", "{method} {url}: HTTP {status}, {bytes} bytes", {
          method,
          url,
          status: resp.status,
          bytes: resp.body.length,
        });
        return {
          status: resp.status,
          headers: resp.headers,
          body: resp.body,
          url,
        };
      }

      const text = short(new TextDecoder().decode(resp.body.subarray(0, 600)));
      const now = this.#now();
      const retryAfter = retryAfterSeconds(resp.headers, now);
      if (resp.status === 403 || resp.status === 420 || resp.status === 429) {
        const ms = resp.status === 403
          ? Math.max(FORBIDDEN_HOLD_MS, (retryAfter ?? 0) * 1000)
          : Math.max(MIN_RATE_HOLD_MS, (retryAfter ?? 0) * 1000);
        this.#pause(
          now + ms,
          `HTTP ${resp.status} from ${method} ${url}: ${text}`,
        );
        this.#log(
          "warning",
          "EVE Ref refused a request (HTTP {status}); no requests until {until}",
          {
            status: resp.status,
            url,
            until: new Date(this.#hold!.until).toISOString(),
            retryAfter,
            body: text,
          },
        );
        if (
          resp.status === 403 || this.#hold!.until - now > this.#maxWaitMs ||
          attempt >= this.#maxRetries
        ) {
          throw new EverefHoldError(this.#hold!);
        }
        continue; // #waitTurn sleeps through the pause
      }

      this.#log("warning", "{method} {url}: HTTP {status}", {
        method,
        url,
        status: resp.status,
        body: text,
      });
      if (resp.status >= 500 && attempt < this.#maxRetries) {
        const waitMs = Math.max((retryAfter ?? 0) * 1000, 2000 * 2 ** attempt);
        if (waitMs > this.#maxWaitMs) {
          this.#pause(
            now + waitMs,
            `HTTP ${resp.status} from ${method} ${url} with Retry-After ${retryAfter} s`,
          );
          throw new EverefHoldError(this.#hold!);
        }
        await this.#sleep(waitMs, this.#signal);
        continue;
      }
      // Out of retries, but asked to stay away longer than we wait: record it.
      if (
        resp.status >= 500 && retryAfter !== null &&
        retryAfter * 1000 > this.#maxWaitMs
      ) {
        this.#pause(
          now + retryAfter * 1000,
          `HTTP ${resp.status} from ${method} ${url} with Retry-After ${retryAfter} s`,
        );
        throw new EverefHoldError(this.#hold!);
      }
      throw new EverefError(
        `${method} ${url}: HTTP ${resp.status}: ${text}`,
        resp.status,
        url,
      );
    }
  }

  /**
   * One request with a time limit covering the response body too, and a size
   * cap checked against Content-Length and while reading.
   */
  async #send(
    url: string,
    method: "GET" | "HEAD",
  ): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
    const timeout = new AbortController();
    const timer = setTimeout(
      () =>
        timeout.abort(
          new DOMException(
            `request timed out after ${this.#timeoutMs} ms`,
            "TimeoutError",
          ),
        ),
      this.#timeoutMs,
    );
    const signal = this.#signal
      ? AbortSignal.any([this.#signal, timeout.signal])
      : timeout.signal;
    try {
      // Redirects are followed by hand, and only within the base URL's
      // origin, so neither requests nor the User-Agent leave EVE Ref.
      const origin = new URL(this.baseUrl).origin;
      let target = url;
      let resp: Response;
      for (let hop = 0;; hop++) {
        resp = await this.#fetch(target, {
          method,
          headers: method === "HEAD"
            ? { "User-Agent": this.#userAgent, "Accept-Encoding": "identity" }
            : { "User-Agent": this.#userAgent },
          redirect: "manual",
          signal,
        });
        if (![301, 302, 303, 307, 308].includes(resp.status)) break;
        await resp.body?.cancel().catch(() => {});
        // Each hop is a request: spaced and counted like any other.
        this.#lastRequestAt = this.#now();
        const location = resp.headers.get("Location");
        const next = location ? new URL(location, target) : null;
        if (!next || next.origin !== origin || hop >= 3) {
          throw new EverefError(
            `${method} ${url}: HTTP ${resp.status} redirect to ${
              location ?? "nowhere"
            } is not followed (only up to 3 redirects within ${origin})`,
            resp.status,
            url,
          );
        }
        target = next.href;
        await this.#waitTurn();
        this.#requests++;
        this.#lastRequestAt = this.#now();
      }
      const limit = resp.status === 200 ? this.#maxBytes : 64 * 1024;
      const declared = Number(resp.headers.get("Content-Length") ?? "NaN");
      if (
        method === "GET" && resp.status === 200 && Number.isFinite(declared) &&
        declared > limit
      ) {
        await resp.body?.cancel().catch(() => {});
        throw new EverefError(
          `GET ${url}: ${declared} bytes is over the ${limit}-byte limit (maxDownloadMB)`,
          200,
          url,
        );
      }
      let body: Uint8Array;
      try {
        body = await this.#readBody(resp, limit, url);
      } catch (err) {
        // Only a 200 or a 5xx needs its body; for a 4xx the status decides.
        if (
          err instanceof EverefError || resp.status === 200 ||
          resp.status >= 500
        ) {
          throw err;
        }
        body = new Uint8Array();
      }
      this.#bytes += body.length;
      return { status: resp.status, headers: resp.headers, body };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read a body up to `limit` bytes; past it, a 200 fails and others are cut. */
  async #readBody(
    resp: Response,
    limit: number,
    url: string,
  ): Promise<Uint8Array> {
    if (!resp.body) return new Uint8Array();
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          if (resp.status === 200) {
            throw new EverefError(
              `GET ${url}: body is over the ${limit}-byte limit (maxDownloadMB)`,
              200,
              url,
            );
          }
          break;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(Math.min(total, limit));
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out.subarray(0, off);
  }

  /** Start or extend a pause; never shortens one. */
  #pause(until: number, reason: string): void {
    until = Math.min(until, this.#now() + MAX_HOLD_MS);
    if (this.#hold && this.#hold.until >= until) return;
    this.#hold = { until, reason };
  }

  /** Wait out a pause (or give up), then keep the minimum spacing. */
  async #waitTurn(): Promise<void> {
    const h = this.#hold;
    const now = this.#now();
    if (h && h.until > now) {
      const wait = h.until - now;
      if (wait > this.#maxWaitMs) throw new EverefHoldError(h);
      this.#log("info", "EVE Ref paused; waiting {waitMs} ms ({reason})", {
        waitMs: wait,
        reason: h.reason,
      });
      await this.#sleep(wait, this.#signal);
    }
    const since = this.#now() - this.#lastRequestAt;
    if (since < this.#minIntervalMs) {
      await this.#sleep(this.#minIntervalMs - since, this.#signal);
    }
  }
}
