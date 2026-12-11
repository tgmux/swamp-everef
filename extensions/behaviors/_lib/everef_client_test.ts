import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  cleanPath,
  EverefClient,
  EverefError,
  EverefHoldError,
  FORBIDDEN_HOLD_MS,
  MAX_HOLD_MS,
  MIN_RATE_HOLD_MS,
  retryAfterSeconds,
} from "./everef_client.ts";

const UA = "everef-test/1.0 (+https://example.org/test)";
const BASE = "https://data.everef.net";

/** A fake clock whose sleeps advance time instantly; records each sleep. */
function clock(start = 1_765_400_000_000) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: (ms: number) => {
      sleeps.push(ms);
      t += ms;
      return Promise.resolve();
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}

/** Responses served in order; records request URLs and headers. */
function script(...responses: Array<() => Response>) {
  const seen: Array<{ url: string; ua: string | null }> = [];
  const fetchFn = (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input),
      ua: new Headers(init?.headers).get("User-Agent"),
    });
    const r = responses.shift();
    if (!r) throw new Error(`unexpected request ${input}`);
    return Promise.resolve(r());
  };
  return { fetch: fetchFn as typeof fetch, seen };
}

const ok = (body: string, headers: HeadersInit = {}) => () =>
  new Response(body, { status: 200, headers });
const status = (code: number, headers: HeadersInit = {}) => () =>
  new Response("nope", { status: code, headers });

function client(
  fetchFn: typeof fetch,
  c: ReturnType<typeof clock>,
  extra: Partial<ConstructorParameters<typeof EverefClient>[0]> = {},
) {
  return new EverefClient({
    userAgent: UA,
    fetch: fetchFn,
    sleep: c.sleep,
    now: c.now,
    ...extra,
  });
}

Deno.test("requires a User-Agent and sends it", async () => {
  assertThrows(
    () => new EverefClient({ userAgent: "  " }),
    Error,
    "User-Agent",
  );
  const c = clock();
  const s = script(ok('{"a":1}'));
  const resp = await client(s.fetch, c).getJson<{ a: number }>("x/y.json");
  assertEquals(resp.data, { a: 1 });
  assertEquals(s.seen[0], { url: `${BASE}/x/y.json`, ua: UA });
});

Deno.test("spaces requests, the first one included", async () => {
  const c = clock();
  const s = script(ok("1"), ok("2"), ok("3"));
  const cl = client(s.fetch, c, { minIntervalMs: 300 });
  await cl.get("a");
  await cl.get("b");
  c.advance(1000); // plenty of time passed: no sleep needed
  await cl.get("c");
  assertEquals(c.sleeps, [300, 300]);
});

Deno.test("the spacing floor is 100 ms", async () => {
  const c = clock();
  const s = script(ok("1"));
  await client(s.fetch, c, { minIntervalMs: 1 }).get("a");
  assertEquals(c.sleeps, [100]);
});

Deno.test("404 is returned, not thrown", async () => {
  const c = clock();
  const resp = await client(script(status(404)).fetch, c).get("missing");
  assertEquals(resp.status, 404);
  assertEquals(resp.body, undefined);
});

Deno.test("only plain paths under the base URL are requested", () => {
  assertEquals(cleanPath("/killmails/2026/"), "killmails/2026");
  assertEquals(cleanPath(""), "");
  for (
    const bad of [
      "../etc",
      "a/../b",
      "a//b",
      "a?b=1",
      "a b",
      "https://x/y",
      "a/./b",
    ]
  ) {
    assertThrows(() => cleanPath(bad), Error, "invalid", bad);
  }
});

Deno.test("5xx is retried with backoff, then fails", async () => {
  const c = clock();
  const s = script(status(502), status(503), ok("fine"));
  const resp = await client(s.fetch, c).get("a");
  assertEquals(resp.status, 200);
  assertEquals(s.seen.length, 3);
  assert(c.sleeps.includes(2000) && c.sleeps.includes(4000));

  const s2 = script(status(500), status(500), status(500));
  await assertRejects(
    () => client(s2.fetch, clock()).get("a"),
    EverefError,
    "HTTP 500",
  );
  assertEquals(s2.seen.length, 3);
});

Deno.test("network errors are retried", async () => {
  const c = clock();
  let n = 0;
  const f = (() => {
    n++;
    return n === 1
      ? Promise.reject(new TypeError("connection reset"))
      : Promise.resolve(new Response("ok"));
  }) as typeof fetch;
  const resp = await client(f, c).get("a");
  assertEquals(resp.status, 200);
  assertEquals(n, 2);
});

Deno.test("429 pauses at least 60 s and the client waits it out when allowed", async () => {
  const c = clock();
  const s = script(status(429, { "Retry-After": "5" }), ok("later"));
  const cl = client(s.fetch, c, { maxWaitSeconds: 120 });
  const resp = await cl.get("a");
  assertEquals(resp.status, 200);
  assert(c.sleeps.some((ms) => ms >= MIN_RATE_HOLD_MS));
  assertEquals(cl.hold?.reason.startsWith("HTTP 429"), true);
});

Deno.test("a pause longer than maxWaitSeconds fails without another request", async () => {
  const c = clock();
  const s = script(status(429, { "Retry-After": "600" }));
  const cl = client(s.fetch, c, { maxWaitSeconds: 60 });
  const err = await assertRejects(() => cl.get("a"), EverefHoldError);
  assertEquals(err.hold.until, c.now() + 600_000);
  assertEquals(s.seen.length, 1);
  // Later requests of this client are refused too, without sending.
  await assertRejects(() => cl.get("b"), EverefHoldError);
  assertEquals(s.seen.length, 1);
});

Deno.test("403 holds for an hour and is never retried", async () => {
  const c = clock();
  const s = script(status(403));
  const cl = client(s.fetch, c, { maxWaitSeconds: 900 });
  const err = await assertRejects(() => cl.get("a"), EverefHoldError);
  assertEquals(err.hold.until, c.now() + FORBIDDEN_HOLD_MS);
  assertEquals(s.seen.length, 1);
});

Deno.test("a hold from an earlier run is honoured before the first request", async () => {
  const c = clock();
  const s = script(ok("x"));
  const cl = client(s.fetch, c, {
    hold: { until: c.now() + 3_600_000, reason: "HTTP 429 earlier" },
  });
  await assertRejects(() => cl.get("a"), EverefHoldError, "HTTP 429 earlier");
  assertEquals(s.seen.length, 0);

  // A short one is waited out.
  const c2 = clock();
  const cl2 = client(script(ok("x")).fetch, c2, {
    hold: { until: c2.now() + 5000, reason: "short" },
  });
  assertEquals((await cl2.get("a")).status, 200);
  assert(c2.sleeps.includes(5000));
});

Deno.test("adoptHold keeps the later pause", () => {
  const c = clock();
  const cl = client(script().fetch, c);
  cl.adoptHold({ until: 10, reason: "a" });
  cl.adoptHold({ until: 5, reason: "b" });
  assertEquals(cl.hold, { until: 10, reason: "a" });
});

Deno.test("downloads over the size cap fail: by Content-Length, and while reading", async () => {
  const c = clock();
  const big = "x".repeat(2000);
  const s = script(ok(big, { "Content-Length": "2000" }));
  await assertRejects(
    () => client(s.fetch, c, { maxBytes: 1000 }).get("a"),
    EverefError,
    "limit",
  );
  // No Content-Length: the body is cut while streaming.
  const stream = () =>
    new Response(
      new ReadableStream({
        start(ctrl) {
          for (let i = 0; i < 4; i++) {
            ctrl.enqueue(new TextEncoder().encode(big));
          }
          ctrl.close();
        },
      }),
    );
  await assertRejects(
    () => client(script(stream).fetch, clock(), { maxBytes: 5000 }).get("a"),
    EverefError,
    "limit",
  );
});

Deno.test("a non-JSON 200 is an error, not a retry", async () => {
  const s = script(ok("<html>"));
  await assertRejects(
    () => client(s.fetch, clock()).getJson("a.json"),
    EverefError,
    "not JSON",
  );
  assertEquals(s.seen.length, 1);
});

Deno.test("other 4xx statuses fail at once", async () => {
  const s = script(status(410));
  await assertRejects(
    () => client(s.fetch, clock()).get("a"),
    EverefError,
    "HTTP 410",
  );
  assertEquals(s.seen.length, 1);
});

Deno.test("retryAfterSeconds reads both forms", () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  assertEquals(
    retryAfterSeconds(new Headers({ "Retry-After": "30" }), now),
    30,
  );
  assertEquals(
    retryAfterSeconds(
      new Headers({ "Retry-After": "Fri, 11 Dec 2026 00:01:00 GMT" }),
      now,
    ),
    60,
  );
  assertEquals(
    retryAfterSeconds(new Headers({ "Retry-After": "soon" }), now),
    null,
  );
  assertEquals(retryAfterSeconds(new Headers(), now), null);
});

Deno.test("redirects are followed only within the base URL's origin", async () => {
  const c = clock();
  const s = script(
    () =>
      new Response(null, {
        status: 302,
        headers: { Location: "/moved/y.json" },
      }),
    ok('{"a":2}'),
  );
  const resp = await client(s.fetch, c).getJson<{ a: number }>("x/y.json");
  assertEquals(resp.data?.a, 2);
  assertEquals(s.seen.map((r) => r.url), [
    `${BASE}/x/y.json`,
    `${BASE}/moved/y.json`,
  ]);
  assertEquals(s.seen[1].ua, UA);

  const away = script(() =>
    new Response(null, {
      status: 301,
      headers: { Location: "https://elsewhere.example/y.json" },
    })
  );
  await assertRejects(
    () => client(away.fetch, clock()).get("x/y.json"),
    EverefError,
    "not followed",
  );
  assertEquals(away.seen.length, 1);

  const loop = script(
    ...Array.from(
      { length: 5 },
      () => () =>
        new Response(null, { status: 307, headers: { Location: "/x/y.json" } }),
    ),
  );
  await assertRejects(
    () => client(loop.fetch, clock()).get("x/y.json"),
    EverefError,
    "up to 3 redirects",
  );
  assertEquals(loop.seen.length, 4);
});

Deno.test("redirect hops are spaced and counted like other requests", async () => {
  const c = clock();
  const s = script(
    () => new Response(null, { status: 302, headers: { Location: "/b" } }),
    () => new Response(null, { status: 302, headers: { Location: "/c" } }),
    ok("{}"),
  );
  const cl = client(s.fetch, c, { minIntervalMs: 1000 });
  await cl.get("a");
  assertEquals(cl.requestCount, 3);
  // The first request waits for the constructor's spacing, then each hop.
  assertEquals(c.sleeps, [1000, 1000, 1000]);
});

Deno.test("a huge Retry-After is capped at a day", async () => {
  for (const ra of ["315360000", "1e13"]) {
    const c = clock();
    const s = script(status(429, { "Retry-After": ra }));
    const cl = client(s.fetch, c);
    await assertRejects(() => cl.get("x"), EverefHoldError);
    assertEquals(cl.hold!.until - c.now(), MAX_HOLD_MS);
  }
  // A stored hold from older code is capped too.
  const c = clock();
  const cl = client(script().fetch, c, {
    hold: { until: c.now() + 10 * 365 * 86_400_000, reason: "old" },
  });
  assertEquals(cl.hold!.until - c.now(), MAX_HOLD_MS);
});

Deno.test("a long Retry-After on the last 5xx is recorded as a hold", async () => {
  const c = clock();
  const s = script(
    status(503, { "Retry-After": "5" }),
    status(503, { "Retry-After": "5" }),
    status(503, { "Retry-After": "3600" }),
  );
  const cl = client(s.fetch, c);
  await assertRejects(() => cl.get("x"), EverefHoldError);
  assertEquals(cl.hold!.until - c.now(), 3_600_000);
});

Deno.test("a User-Agent that isn't printable ASCII is refused up front", () => {
  assertThrows(
    () => new EverefClient({ userAgent: "my-app/1.0 — me@example.org" }),
    Error,
    "printable ASCII",
  );
});

Deno.test("head reports the file's size and time, without transfer compression", async () => {
  const c = clock();
  const inits: RequestInit[] = [];
  const fetchFn = (_input: RequestInfo | URL, init?: RequestInit) => {
    inits.push(init ?? {});
    return Promise.resolve(
      inits.length === 1
        ? new Response(null, {
          status: 200,
          headers: {
            "Content-Length": "33044",
            "Last-Modified": "Fri, 11 Dec 2026 16:02:12 GMT",
          },
        })
        : new Response(null, { status: 404 }),
    );
  };
  const cl = client(fetchFn as typeof fetch, c, { maxBytes: 10 });
  // A HEAD's Content-Length is not a download, so maxBytes doesn't apply.
  assertEquals(await cl.head("wars/wars-current.json"), {
    status: 200,
    url: `${BASE}/wars/wars-current.json`,
    lastModified: "Fri, 11 Dec 2026 16:02:12 GMT",
    size: 33044,
  });
  assertEquals(inits[0].method, "HEAD");
  assertEquals(
    new Headers(inits[0].headers).get("Accept-Encoding"),
    "identity",
  );
  assertEquals((await cl.head("wars/gone.json")).status, 404);
  assertEquals(cl.requestCount, 2);
});

Deno.test("get returns the response's Last-Modified", async () => {
  const c = clock();
  const s = script(
    ok("[1]", { "Last-Modified": "Fri, 11 Dec 2026 16:02:12 GMT" }),
  );
  const resp = await client(s.fetch, c).get("wars/wars-current.json");
  assertEquals(resp.lastModified, "Fri, 11 Dec 2026 16:02:12 GMT");
});
