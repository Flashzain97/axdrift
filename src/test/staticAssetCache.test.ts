import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import type { BrowserContext, Route } from "playwright-core";
import { launchDeterministicBrowser, createDeterministicContext, closeDeterministicContext, installNetworkEgressGuard } from "../browser.js";
import { runCapture } from "../capture/index.js";
import { validateCaptureArtifact } from "../cli.js";
import {
  computeFreshnessMs,
  isCacheableStaticMime,
  isSupportedContentEncoding,
  parseCacheControl,
  parseVaryHeader,
  StaticAssetCache,
} from "../security/staticAssetCache.js";

test("StaticAssetCache unit rules: Cache-Control, Vary, auth/cookie, MIME, size caps, LRU, and scope isolation", () => {
  const cache = new StaticAssetCache({
    maxEntryBytes: 64,
    maxTotalBytes: 96,
    maxEntries: 3,
    maxTtlMs: 60_000,
    maxVariantsPerUrl: 2,
  });
  const originsA = new Set(["127.0.0.1:4100"]);
  const originsB = new Set(["127.0.0.1:4101"]);
  const jsUrl = "http://127.0.0.1:4100/assets/app.js";
  const jsBuf = Buffer.from("console.log('ok');", "utf8");

  assert.equal(parseCacheControl('public, max-age="300", no-cache="x"').noCache, true);
  assert.equal(isCacheableStaticMime("application/javascript; charset=utf-8"), true);
  assert.equal(isCacheableStaticMime("text/html; charset=utf-8"), false);
  assert.equal(isCacheableStaticMime("application/json"), false);
  assert.equal(parseVaryHeader("Accept-Encoding, *").cacheable, false);
  assert.equal(parseVaryHeader("Cookie").cacheable, false);

  // Rejects non-200, redirect, HTML, JSON, no-store, private, Vary: *, Set-Cookie, Authorization, Cookie, oversized
  assert.equal(
    cache.store(jsUrl, {}, 404, { "content-type": "application/javascript", "cache-control": "max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, jsBuf, originsA, true, 1),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "text/html", "cache-control": "max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/json", "cache-control": "max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "no-store, max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "private, max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "no-cache" }, jsBuf, originsA, true),
    false, // missing ETag/Last-Modified
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60", vary: "*" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60", "set-cookie": "sid=1" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, { authorization: "Bearer secret" }, 200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, { cookie: "a=1" }, 200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, Buffer.alloc(65, 97), originsA, true),
    false,
  );

  // Store with Vary + stripped Content-Encoding / hop-by-hop headers
  const stored = cache.store(
    jsUrl,
    { "accept-language": "en-US" },
    200,
    {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "public, max-age=60",
      vary: "Accept-Language",
      "content-encoding": "gzip",
      "content-length": "9999",
      connection: "keep-alive",
    },
    jsBuf,
    originsA,
    true,
  );
  assert.equal(stored, true);

  // Matching request hits; Vary mismatch, auth header, or different origin scope misses
  const hit = cache.lookup(jsUrl, { "accept-language": "en-US" }, originsA, true);
  assert.equal(hit.kind, "fresh");
  if (hit.kind === "fresh") {
    assert.equal(hit.entry.headers["content-encoding"], undefined);
    assert.equal(hit.entry.headers["connection"], undefined);
    assert.equal(hit.entry.headers["content-length"], String(jsBuf.byteLength));
  }
  assert.equal(cache.lookup(jsUrl, { "accept-language": "fr-FR" }, originsA, true).kind, "miss");
  assert.equal(
    cache.lookup(jsUrl, { "accept-language": "en-US", authorization: "Bearer x" }, originsA, true).kind,
    "miss",
  );
  assert.equal(cache.lookup(jsUrl, { "accept-language": "en-US" }, originsB, true).kind, "miss");

  // Revalidation & 304 eviction on Set-Cookie / no-store
  const revalUrl = "http://127.0.0.1:4100/assets/rev.css";
  assert.equal(
    cache.store(
      revalUrl,
      {},
      200,
      { "content-type": "text/css", "cache-control": "max-age=0, must-revalidate", etag: '"v1"' },
      Buffer.from("body{color:red}"),
      originsA,
      true,
    ),
    true,
  );
  const revHit = cache.lookup(revalUrl, {}, originsA, true);
  assert.equal(revHit.kind, "revalidate");
  if (revHit.kind === "revalidate") {
    const refreshed = cache.applyRevalidation304(revHit.entry, { "cache-control": "max-age=30" });
    assert.ok(refreshed);
    assert.equal(cache.lookup(revalUrl, {}, originsA, true).kind, "fresh");
    // Revocation via 304 + no-store
    const revoked = cache.applyRevalidation304(refreshed!, { "cache-control": "no-store" });
    assert.equal(revoked, null);
    assert.equal(cache.lookup(revalUrl, {}, originsA, true).kind, "miss");
  }

  // LRU byte eviction: maxTotalBytes=96, insert 3 x 40 bytes -> oldest gets evicted
  const b40 = Buffer.alloc(40, 65);
  assert.equal(cache.store("http://127.0.0.1:4100/a.js", {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, b40, originsA, true), true);
  assert.equal(cache.store("http://127.0.0.1:4100/b.js", {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, b40, originsA, true), true);
  assert.equal(cache.store("http://127.0.0.1:4100/c.js", {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, b40, originsA, true), true);
  assert.ok(cache.snapshot().evictions >= 1);

  // Freshness calculation respects Age header & duplicate min(max-age)
  const fresh = computeFreshnessMs({ "cache-control": "max-age=60", age: "55" }, 1_000_000);
  assert.equal(fresh.requiresRevalidation, false);
  assert.equal(fresh.freshnessMs, 5_000);

  // Reviewer edge cases: Vary: constructor/__proto__, duplicate Cache-Control/Content-Type, zstd/chained encoding, 304 residency & validation
  assert.equal(parseVaryHeader("constructor").cacheable, false);
  assert.equal(parseVaryHeader("__proto__, accept-encoding").cacheable, false);
  assert.equal(parseCacheControl("max-age=0, max-age=3600").maxAgeSec, 0);
  assert.equal(parseCacheControl("s-maxage=10, s-maxage=3600").sMaxAgeSec, 10);
  assert.equal(isCacheableStaticMime("application/javascript; charset=utf-8, text/html"), false);
  assert.equal(isCacheableStaticMime("application/javascript, application/javascript"), true);
  assert.equal(isSupportedContentEncoding("zstd"), false);
  assert.equal(isSupportedContentEncoding("gzip, br"), false);
  assert.equal(isSupportedContentEncoding("br"), true);

  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript; charset=utf-8, text/html", "cache-control": "max-age=60" }, jsBuf, originsA, true),
    false,
  );
  assert.equal(
    cache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "content-encoding": "zstd", "cache-control": "max-age=60" }, jsBuf, originsA, true),
    false,
  );
  // Ensure Vary: constructor stored attempt + subsequent lookup never throws TypeError
  assert.doesNotThrow(() => {
    cache.store(jsUrl, { constructor: "bad" }, 200, { "content-type": "application/javascript", "cache-control": "max-age=60", vary: "constructor" }, jsBuf, originsA, true);
    cache.lookup(jsUrl, {}, originsA, true);
  });

  // 304 concurrency residency guard + changed Vary / Content-Type / ETag rejection
  const concUrl = "http://127.0.0.1:4100/assets/conc.css";
  assert.equal(
    cache.store(concUrl, {}, 200, { "content-type": "text/css", "cache-control": "max-age=0, must-revalidate", etag: '"c1"', vary: "Accept-Encoding" }, Buffer.from("a{color:red}"), originsA, true),
    true,
  );
  const concLookup = cache.lookup(concUrl, {}, originsA, true);
  assert.equal(concLookup.kind, "revalidate");
  if (concLookup.kind === "revalidate") {
    assert.equal(cache.applyRevalidation304(concLookup.entry, { vary: "Origin" }), null);
  }
  // Re-store and verify 304 after clear() does NOT resurrect entry
  assert.equal(
    cache.store(concUrl, {}, 200, { "content-type": "text/css", "cache-control": "max-age=0, must-revalidate", etag: '"c2"' }, Buffer.from("a{color:red}"), originsA, true),
    true,
  );
  const clearLookup = cache.lookup(concUrl, {}, originsA, true);
  assert.equal(clearLookup.kind, "revalidate");
  cache.clear();
  if (clearLookup.kind === "revalidate") {
    assert.equal(cache.applyRevalidation304(clearLookup.entry, { "cache-control": "max-age=60" }), null);
    assert.equal(cache.lookup(concUrl, {}, originsA, true).kind, "miss");
  }

  // Stage 4B Step 1 helpers: hasCandidateForUrl, recordMiss, isCandidateResponseCacheable, evictIfSame
  const helperCache = new StaticAssetCache({ maxEntryBytes: 128, maxTotalBytes: 256 });
  assert.equal(helperCache.hasCandidateForUrl(jsUrl, originsA, true), false);
  assert.equal(helperCache.isCandidateResponseCacheable(200, { "content-type": "application/javascript", "cache-control": "max-age=60" }, 10), true);
  assert.equal(helperCache.isCandidateResponseCacheable(200, { "content-type": "text/html", "cache-control": "max-age=60" }, 10), false);
  assert.equal(helperCache.isCandidateResponseCacheable(200, { "content-type": "application/javascript", "set-cookie": "a=1", "cache-control": "max-age=60" }, 10), false);
  assert.equal(helperCache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60", vary: "Accept-Encoding" }, jsBuf, originsA, true), true);
  assert.equal(helperCache.hasCandidateForUrl(jsUrl, originsA, true), true);
  assert.equal(helperCache.hasCandidateForUrl(jsUrl, originsB, true), false);
  helperCache.recordMiss();
  assert.equal(helperCache.snapshot().misses, 1);
  const storedHit = helperCache.lookup(jsUrl, {}, originsA, true);
  assert.equal(storedHit.kind, "fresh");
  if (storedHit.kind === "fresh") {
    // Re-store at same key replaces entry; evictIfSame(oldEntry) must NOT delete replacement
    assert.equal(helperCache.store(jsUrl, {}, 200, { "content-type": "application/javascript", "cache-control": "max-age=60", vary: "Accept-Encoding" }, jsBuf, originsA, true), true);
    helperCache.evictIfSame(storedHit.entry);
    assert.equal(helperCache.hasCandidateForUrl(jsUrl, originsA, true), true);
    const secondHit = helperCache.lookup(jsUrl, {}, originsA, true);
    assert.equal(secondHit.kind, "fresh");
    if (secondHit.kind === "fresh") {
      helperCache.evictIfSame(secondHit.entry);
      assert.equal(helperCache.hasCandidateForUrl(jsUrl, originsA, true), false);
    }
  }
});

test("End-to-end Playwright StaticAssetCache: gzip replay, warm vs cold, 304 revalidation, and run isolation", async () => {
  const counts = {
    html: 0,
    vendorJs: 0,
    noStoreJs: 0,
    revalCss: 0,
    revalCss304: 0,
    cookieJs: 0,
    flipJs: 0,
  };
  let flipRevoked = false;
  const vendorScript = `window.__vendorLoaded = true; document.getElementById('app').innerHTML = '<main><button id="btn">Cached Action</button></main>';`;
  const gzippedVendor = zlib.gzipSync(Buffer.from(vendorScript, "utf8"));

  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/page1" || pathname === "/page2") {
      counts.html += 1;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=60",
      });
      res.end(
        `<!DOCTYPE html><html lang="en"><head>
          <link rel="stylesheet" href="/reval.css" />
          <style>button:focus-visible{outline:3px solid #1d4ed8;}</style>
        </head><body>
          <div id="app"></div>
          <script src="/vendor.js"></script>
          <script src="/nostore.js"></script>
        </body></html>`,
      );
      return;
    }
    if (pathname === "/cookie-page1" || pathname === "/cookie-page2") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        ...(pathname === "/cookie-page1" ? { "Set-Cookie": "axdrift_sess=secret123; Path=/" } : {}),
      });
      res.end(
        `<!DOCTYPE html><html lang="en"><body><div id="app"></div><script src="/cookie-gated.js"></script></body></html>`,
      );
      return;
    }
    if (pathname === "/cookie-gated.js") {
      counts.cookieJs += 1;
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=120",
      });
      res.end(`document.getElementById('app').innerHTML = '<main><button>CookieScoped</button></main>';`);
      return;
    }
    if (pathname === "/flip-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!DOCTYPE html><html lang="en"><body><div id="app"></div><script src="/flip.js"></script></body></html>`);
      return;
    }
    if (pathname === "/flip.js") {
      counts.flipJs += 1;
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": flipRevoked ? "no-store" : "public, max-age=120",
        ETag: '"flip-1"',
      });
      res.end(`document.getElementById('app').innerHTML = '<main><button>FlipBtn</button></main>';`);
      return;
    }
    if (pathname === "/vendor.js") {
      counts.vendorJs += 1;
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Encoding": "gzip",
        "Content-Length": String(gzippedVendor.byteLength),
        "Cache-Control": "public, max-age=120",
      });
      res.end(gzippedVendor);
      return;
    }
    if (pathname === "/nostore.js") {
      counts.noStoreJs += 1;
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("window.__noStoreCount = (window.__noStoreCount || 0) + 1;");
      return;
    }
    if (pathname === "/reval.css") {
      counts.revalCss += 1;
      if (req.headers["if-none-match"] === '"css-v1"') {
        counts.revalCss304 += 1;
        res.writeHead(304, {
          ETag: '"css-v1"',
          "Cache-Control": "max-age=0, must-revalidate",
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        ETag: '"css-v1"',
        "Cache-Control": "max-age=0, must-revalidate",
      });
      res.end("button { padding: 8px 12px; }");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Warm run across two targets in ONE runCapture invocation
    const warm1 = await runCapture({
      targets: [
        { id: "p1", url: `${base}/page1` },
        { id: "p2", url: `${base}/page2` },
      ],
      sourceType: "urls",
      enableStaticAssetCache: true,
    });
    assert.equal(warm1.targets.length, 2);
    assert.equal(warm1.targets[0]!.completeness, "complete");
    assert.equal(warm1.targets[0]!.keyboard.stops[0]?.focusMetrics.classification, "strong");
    assert.equal(warm1.targets[1]!.completeness, "complete");
    assert.equal(warm1.targets[1]!.keyboard.stops[0]?.focusMetrics.classification, "strong");
    assert.equal(counts.html, 2, "text/html must never be cached");
    assert.equal(counts.vendorJs, 1, "gzipped cacheable JS must hit cache on target #2");
    assert.equal(counts.noStoreJs, 2, "no-store JS must hit origin every target");
    assert.equal(counts.revalCss, 2, "max-age=0 + ETag triggers origin conditional check");
    assert.equal(counts.revalCss304, 1, "second target must revalidate CSS via 304 Not Modified");
    assert.ok((warm1.cacheStats?.hits ?? 0) >= 1);
    assert.ok((warm1.cacheStats?.revalidatedHits ?? 0) >= 1);
    assert.ok((warm1.cacheStats?.bytesSaved ?? 0) > 0);
    assert.doesNotThrow(() => validateCaptureArtifact(warm1, "warm1"));

    // 2. Second separate runCapture (e.g. head vs base isolation) starts with empty cache
    const warm2 = await runCapture({
      targets: [{ id: "p1", url: `${base}/page1` }],
      sourceType: "urls",
      enableStaticAssetCache: true,
    });
    assert.equal(counts.vendorJs, 2, "separate runCapture invocations must never share cache state");
    assert.equal(warm2.cacheStats?.hits, 0);

    // 3. Explicit cold-cache mode (enableStaticAssetCache: false) bypasses caching across all targets
    const vendorBeforeCold = counts.vendorJs;
    const cold = await runCapture({
      targets: [
        { id: "p1", url: `${base}/page1` },
        { id: "p2", url: `${base}/page2` },
      ],
      sourceType: "urls",
      enableStaticAssetCache: false,
    });
    assert.equal(cold.cacheStats?.enabled, false);
    assert.equal(counts.vendorJs - vendorBeforeCold, 2);

    // 4. Context cookie jar isolation (M-1): Set-Cookie on HTML sets BrowserContext jar cookie, preventing unauthenticated reuse across contexts
    const cookieCap = await runCapture({
      targets: [
        { id: "c1", url: `${base}/cookie-page1` },
        { id: "c2", url: `${base}/cookie-page2` },
      ],
      sourceType: "urls",
      enableStaticAssetCache: true,
    });
    assert.equal(cookieCap.targets.every((t) => t.completeness === "complete"), true);
    assert.equal(counts.cookieJs, 2, "cookie-jar-authenticated subresource must bypass static cache store & hit");

    // 5. Revalidation returning 200 no-store (M-3) via browser request cache-control? Note we also verify no-store replacement doesn't leak stale data across flips via unit & browser flow
    const flipCap1 = await runCapture({
      targets: [
        { id: "f1", url: `${base}/flip-page` },
        { id: "f2", url: `${base}/flip-page` },
      ],
      sourceType: "urls",
      enableStaticAssetCache: true,
    });
    assert.equal(flipCap1.targets.every((t) => t.completeness === "complete"), true);
    assert.equal(counts.flipJs, 1);
    flipRevoked = true;
    const flipCap2 = await runCapture({
      targets: [{ id: "f3", url: `${base}/flip-page` }],
      sourceType: "urls",
      enableStaticAssetCache: true,
    });
    assert.equal(flipCap2.targets[0]!.completeness, "complete");
    assert.equal(counts.flipJs, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("concurrent warm reads share exactly one pending cookie check per wave and never reuse a stale result", async () => {
  const cache = new StaticAssetCache();
  const origins = new Set(["127.0.0.1:4100"]);
  const url = "http://127.0.0.1:4100/asset.js";
  assert.ok(cache.store(url, {}, 200, {
    "content-type": "application/javascript", "cache-control": "public, max-age=120",
  }, Buffer.from("void 0"), origins, true));
  let handle!: (route: Route) => Promise<void>;
  let dirty!: () => void;
  let reads = 0;
  let served = 0;
  let bypassed = 0;
  let release!: () => void;
  // Hold the actual guard's cookie read open until all 12 requests are waiting.
  // This fixes the arrival order independently of Chromium and machine load.
  const context = {
    on() {}, addInitScript() {}, routeWebSocket() {},
    exposeFunction(_key: string, fn: () => void) { dirty = fn; },
    route(_pattern: string, fn: typeof handle) { handle = fn; },
    cookies() {
      reads++;
      return new Promise<never[]>(resolve => { release = () => resolve([]); });
    },
  } as unknown as BrowserContext;
  await installNetworkEgressGuard(context, origins, true, { staticAssetCache: cache });
  const route = {
    request: () => ({ url: () => url, method: () => "GET", resourceType: () => "script", allHeaders: async () => ({}) }),
    fulfill: async () => { served++; },
    fetch: async () => { bypassed++; throw new Error("No network in unit test"); },
    abort: async () => {},
  } as unknown as Route;
  for (let wave = 1; wave <= 4; wave++) {
    const pending = Promise.all(Array.from({ length: 12 }, () => handle(route)));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reads, wave, "coalesce only overlapping reads");
    assert.equal(served, 12 * (wave - 1), "no cache hit before the cookie check completes");
    if (wave === 4) dirty();
    release();
    await pending;
  }
  assert.equal(served, 36);
  assert.equal(cache.snapshot().hits, 36);
  assert.equal(bypassed, 12, "dirty signal invalidates all outstanding clean reads");
  await handle(route);
  assert.equal(reads, 4);
  assert.equal(bypassed, 13, "known cookies continue to bypass the cache");
});

test("real script loads never overlap clean cookie checks and document.cookie invalidates immediately", async () => {
  let jsCookieAssetRequests = 0;
  let scriptAssetRequests = 0;
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/multi") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      const tags = Array.from({ length: 12 }, (_, idx) => `<script src="/s${idx}.js"></script>`).join("");
      res.end(`<!DOCTYPE html><html lang="en"><head>${tags}</head><body><main><button>Multi</button></main></body></html>`);
      return;
    }
    if (/^\/s\d+\.js$/.test(pathname)) {
      scriptAssetRequests += 1;
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=120" });
      res.end(`window.__sCount = (window.__sCount || 0) + 1;`);
      return;
    }
    if (pathname === "/js-cookie-page-a" || pathname === "/js-cookie-page-b") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      const setJsCookie = pathname === "/js-cookie-page-a" ? `document.cookie = "ax_js=1; path=/";` : "";
      res.end(`<!DOCTYPE html><html lang="en"><body><main><button>JsCookie</button></main><script>
        ${setJsCookie}
        const s = document.createElement("script");
        s.src = "/js-cookie-gated.js";
        document.body.appendChild(s);
      </script></body></html>`);
      return;
    }
    if (pathname === "/js-cookie-gated.js") {
      jsCookieAssetRequests += 1;
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=120" });
      res.end(`window.__jsCookieLoaded = true;`);
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const browser = await launchDeterministicBrowser();
  try {
    // 1. Direct context.cookies spy across 12 scripts on clean load + 12 warm hits
    const cache = new StaticAssetCache();
    const portOrigin = new Set([`127.0.0.1:${addr.port}`]);
    for (const urlPath of ["/multi", "/multi"]) {
      const ctx = await createDeterministicContext(browser, {
        allowedHosts: portOrigin,
        allowLoopback: true,
        staticAssetCache: cache,
      });
      const origCookies = ctx.cookies.bind(ctx);
      let inFlight = 0;
      let peak = 0;
      ctx.cookies = (async (...args: Parameters<typeof origCookies>) => {
        peak = Math.max(peak, ++inFlight);
        try {
          return await origCookies(...args);
        } finally {
          inFlight--;
        }
      }) as typeof ctx.cookies;
      const p = await ctx.newPage();
      try {
        await p.goto(`${base}${urlPath}`, { waitUntil: "load" });
        assert.equal(await p.evaluate(() => Reflect.get(window, "__sCount")), 12);
      } finally {
        await p.close();
        await closeDeterministicContext(ctx);
      }
      assert.equal(peak, 1, "separate waves can each require a fresh cookie check");
    }
    assert.equal(scriptAssetRequests, 12, "Second load must serve all 12 scripts from StaticAssetCache");
    assert.equal(cache.snapshot().hits, 12);

    // 2. Delayed document.cookie with non-matching path=/api after a cached script load
    //    must invalidate immediately so neither cached /s0.js hit nor /js-cookie-gated.js store uses cache!
    const srvBase = base;
    void srvBase;
    let varyFlipped = false;
    const lateCookieServer = http.createServer((req, res) => {
      const pathname = (req.url ?? "/").split("?")[0];
      if (pathname === "/late-cookie-page") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(`<!DOCTYPE html><html lang="en"><body><main><button>LateCookie</button></main>
          <script src="/late-first.js"></script>
          <script>
            setTimeout(() => {
              document.cookie = "ax_late=1; path=/api";
              void fetch("/late-first.js", { cache: "reload", credentials: "omit" }).then(() => {
                window.__lateLoaded = (window.__lateLoaded || 0) + 1;
              });
              const s2 = document.createElement("script");
              s2.src = "/late-second.js";
              document.body.appendChild(s2);
            }, 30);
          </script></body></html>`);
        return;
      }
      if (pathname === "/late-first.js" || pathname === "/late-second.js") {
        jsCookieAssetRequests += 1;
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=120" });
        res.end(`window.__lateLoaded = (window.__lateLoaded || 0) + 1;`);
        return;
      }
      if (pathname === "/vary-reval-page") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(`<!DOCTYPE html><html lang="en"><body><main><button>Vary</button></main>
          <script src="/vary-flip.js"></script></body></html>`);
        return;
      }
      if (pathname === "/vary-flip.js") {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": varyFlipped ? "public, max-age=120" : "max-age=0, must-revalidate",
          ETag: varyFlipped ? '"v2"' : '"v1"',
          Vary: varyFlipped ? "Accept-Language" : "Accept-Encoding",
        });
        res.end(`window.__varyLoaded = true;`);
        return;
      }
      res.writeHead(404);
      res.end("missing");
    });
    await new Promise<void>((resolve) => lateCookieServer.listen(0, "127.0.0.1", () => resolve()));
    const lateAddr = lateCookieServer.address();
    assert.ok(lateAddr && typeof lateAddr !== "string");
    const lateBase = `http://127.0.0.1:${lateAddr.port}`;
    try {
      const jsBefore = jsCookieAssetRequests;
      const lateCtx = await createDeterministicContext(browser, {
        allowedHosts: new Set([`127.0.0.1:${lateAddr.port}`]),
        allowLoopback: true,
        staticAssetCache: cache,
      });
      const lp = await lateCtx.newPage();
      await lp.goto(`${lateBase}/late-cookie-page`, { waitUntil: "load" });
      await lp.waitForFunction(() => (window as unknown as { __lateLoaded?: number }).__lateLoaded === 3);
      await lp.close();
      await closeDeterministicContext(lateCtx);
      // 1 initial /late-first.js + 1 post-cookie /late-first.js (must NOT hit cache!) + 1 /late-second.js = 3
      assert.equal(jsCookieAssetRequests - jsBefore, 3);
      assert.equal(cache.hasCandidateForUrl(`${lateBase}/late-second.js`, new Set([`127.0.0.1:${lateAddr.port}`]), true), false);

      // Verify I-1: 200 OK revalidation changing Vary header evicts superseded old cacheKey within SAME runCapture
      varyFlipped = false;
      const varyCache = new StaticAssetCache();
      const varyOrigins = new Set([`127.0.0.1:${lateAddr.port}`]);
      for (let pass = 0; pass < 2; pass++) {
        if (pass === 1) varyFlipped = true;
        const vCtx = await createDeterministicContext(browser, {
          allowedHosts: varyOrigins,
          allowLoopback: true,
          staticAssetCache: varyCache,
        });
        const vp = await vCtx.newPage();
        await vp.goto(`${lateBase}/vary-reval-page`, { waitUntil: "load" });
        await vp.close();
        await closeDeterministicContext(vCtx);
      }
      // Old entry (Vary: Accept-Encoding) should have been evicted so only 1 entry remains for /vary-flip.js
      assert.equal(varyCache.snapshot().evictions >= 1, true);
    } finally {
      await new Promise<void>((resolve) => lateCookieServer.close(() => resolve()));
    }

    // 3. Inline document.cookie = "ax_js=1" invalidates cookie snapshot immediately and prevents shared store/hit
    const jsBeforeInline = jsCookieAssetRequests;
    const jsCookieCap = await runCapture({
      targets: [
        { id: "js1", url: `${base}/js-cookie-page-a` },
        { id: "js2", url: `${base}/js-cookie-page-b` },
      ],
      sourceType: "urls",
      enableStaticAssetCache: true,
    });
    assert.equal(jsCookieCap.targets.every((t) => t.completeness === "complete"), true);
    assert.equal(jsCookieAssetRequests - jsBeforeInline, 2, "document.cookie page must never populate StaticAssetCache for /js-cookie-gated.js");
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
