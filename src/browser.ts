import crypto from "node:crypto";
import fs from "node:fs";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { VIEWPORT_HEIGHT, VIEWPORT_WIDTH } from "./capture/sharedConstants.js";
import { startEgressPinningProxy, type EgressProxyHandle } from "./security/egressProxy.js";
import {
  isAllowedNetworkUrl,
  isSafeRedirect,
  isLoopbackHostname,
  resolveAndValidateIps,
} from "./security/networkGuard.js";
import { normalizeHeaderRecord, StaticAssetCache } from "./security/staticAssetCache.js";

export { isAllowedNetworkUrl } from "./security/networkGuard.js";

const MAX_BROWSER_RESPONSE_BYTES = 25 * 1024 * 1024;
const proxyClosers = new WeakMap<BrowserContext, () => Promise<void>>();
const activeRequestCounters = new WeakMap<BrowserContext, () => number>();

export function getActiveRequestCount(context: BrowserContext): number {
  return activeRequestCounters.get(context)?.() ?? 0;
}

export interface BrowserLaunchOptions {
  executablePath?: string;
  headless?: boolean;
  isolateDns?: boolean;
}

const WINDOWS_CHROME_CANDIDATES = [
  process.env["PROGRAMFILES"]
    ? `${process.env["PROGRAMFILES"]}\\Google\\Chrome\\Application\\chrome.exe`
    : "",
  process.env["PROGRAMFILES(X86)"]
    ? `${process.env["PROGRAMFILES(X86)"]}\\Google\\Chrome\\Application\\chrome.exe`
    : "",
  process.env["LOCALAPPDATA"]
    ? `${process.env["LOCALAPPDATA"]}\\Google\\Chrome\\Application\\chrome.exe`
    : "",
  process.env["PROGRAMFILES"]
    ? `${process.env["PROGRAMFILES"]}\\Microsoft\\Edge\\Application\\msedge.exe`
    : "",
  process.env["PROGRAMFILES(X86)"]
    ? `${process.env["PROGRAMFILES(X86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`
    : "",
];

const UNIX_CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

/**
 * Resolves a local Chromium-compatible browser executable path when available,
 * falling back to Playwright's managed Chromium if none is explicitly present.
 */
export function resolveChromiumExecutable(explicitPath?: string): string | undefined {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Specified browser executable not found: ${explicitPath}`);
    }
    return explicitPath;
  }

  const envPath = process.env["PLAYWRIGHT_CHROME_PATH"] || process.env["CHROME_PATH"];
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }

  const candidates =
    process.platform === "win32" ? WINDOWS_CHROME_CANDIDATES : UNIX_CHROME_CANDIDATES;
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

export async function launchDeterministicBrowser(
  options: BrowserLaunchOptions = {},
): Promise<Browser> {
  const executablePath = resolveChromiumExecutable(options.executablePath);
  const args = [
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-background-networking",
    "--dns-prefetch-disable",
    "--disable-features=NetworkTimeServiceQuerying",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--enforce-webrtc-ip-permission-check",
  ];
  if (options.isolateDns !== false) {
    args.push("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1");
  }
  return chromium.launch({
    executablePath,
    chromiumSandbox: true,
    headless: options.headless ?? true,
    args,
  });
}

function sanitizeWsCloseCode(code?: number): number {
  if (typeof code === "number" && (code === 1000 || (code >= 3000 && code <= 4999))) {
    return code;
  }
  return 1000;
}

function sanitizeWsCloseReason(reason?: string): string {
  return typeof reason === "string" ? reason.slice(0, 100) : "";
}

async function safeRouteAbort(route: { abort: (errorCode?: string) => Promise<void> }): Promise<void> {
  try {
    await route.abort("blockedbyclient");
  } catch {
    // Target/page may already be closed during timeout cancellation
  }
}

async function safeRouteContinue(route: { continue: () => Promise<void> }): Promise<void> {
  try {
    await route.continue();
  } catch {
    // Target/page may already be closed
  }
}

function installBrowserSurfaceEgressGuards(cookieDirtyToken?: string): void {
  const blockCtor = (name: string) => {
    const Blocked = function () {
      throw new DOMException(`${name} is disabled by axdrift egress isolation`, "SecurityError");
    };
    try {
      Object.defineProperty(globalThis, name, {
        value: Blocked,
        writable: false,
        configurable: false,
      });
    } catch {
      // Ignore if environment already locked property
    }
  };
  blockCtor("RTCPeerConnection");
  blockCtor("webkitRTCPeerConnection");
  blockCtor("mozRTCPeerConnection");
  blockCtor("SharedWorker");

  if (typeof cookieDirtyToken === "string" && cookieDirtyToken) {
    const dirtyFn = (globalThis as Record<string, unknown>)[cookieDirtyToken];
    const fnCall = Function.prototype.call;
    const fnApply = Function.prototype.apply;
    try {
      Object.defineProperty(globalThis, cookieDirtyToken, {
        value: dirtyFn,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    } catch {
      // Ignore if host runtime locked binding
    }
    const notifyDirty = () => {
      try {
        if (typeof dirtyFn === "function") {
          fnCall.call(dirtyFn, globalThis);
        }
      } catch {
        // Ignore binding notification failure
      }
    };
    try {
      const cookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
      if (cookieDesc && typeof cookieDesc.set === "function" && typeof cookieDesc.get === "function") {
        const origGet = cookieDesc.get;
        const origSet = cookieDesc.set;
        Object.defineProperty(Document.prototype, "cookie", {
          configurable: false,
          enumerable: cookieDesc.enumerable ?? false,
          get: function () {
            return fnCall.call(origGet, this);
          },
          set: function (val: string) {
            notifyDirty();
            return fnCall.call(origSet, this, val);
          },
        });
      }
    } catch {
      // Ignore if Document.prototype.cookie cannot be wrapped
    }
    try {
      const csProto = (globalThis as Record<string, unknown>)["CookieStore"] as
        | { prototype?: Record<string, unknown> }
        | undefined;
      if (csProto?.prototype) {
        for (const mName of ["set", "delete"]) {
          const origFn = csProto.prototype[mName];
          if (typeof origFn === "function") {
            Object.defineProperty(csProto.prototype, mName, {
              configurable: false,
              writable: false,
              enumerable: false,
              value: function (...args: unknown[]) {
                notifyDirty();
                return fnApply.call(origFn, this, args);
              },
            });
          }
        }
      }
    } catch {
      // Ignore if CookieStore is unavailable or non-writable
    }
  }
}

const MAX_REDIRECT_HOPS = 5;

export interface NetworkEgressGuardOptions {
  allowWebSockets?: boolean;
  targetTimeoutMs?: number;
  onBlockedRequest?: (url: string) => void;
  signal?: AbortSignal;
  staticAssetCache?: StaticAssetCache;
}

export async function installNetworkEgressGuard(
  context: BrowserContext,
  allowedOrigins: Set<string>,
  allowLoopback = true,
  guardOptions: NetworkEgressGuardOptions = {},
): Promise<void> {
  const allowWebSockets = guardOptions.allowWebSockets ?? allowLoopback;
  const fetchTimeoutMs = Math.min(30_000, guardOptions.targetTimeoutMs ?? 30_000);
  const recordBlocked = (rawUrl: string) => {
    guardOptions.onBlockedRequest?.(rawUrl);
  };
  let activeRequests = 0;
  let contextClosed = false;
  context.on("close", () => {
    contextClosed = true;
  });
  activeRequestCounters.set(context, () => activeRequests);

  // 0ms stale TTL: only active in-flight context.cookies() bursts coalesce cleanly across
  // parallel subresources (plus sticky knownHasCookies bypass), eliminating async JS-cookie races.
  let dirtyEpoch = 0;
  let knownHasCookies = false;
  let pendingCookieCheck: { epoch: number; promise: Promise<boolean> } | null = null;

  const markCookieJarDirty = (forceKnownHasCookies = false): void => {
    dirtyEpoch += 1;
    pendingCookieCheck = null;
    if (forceKnownHasCookies) {
      knownHasCookies = true;
    }
  };

  let cookieDirtyToken: string | undefined;
  if (guardOptions.staticAssetCache) {
    const candidateToken = `__axdrift_cd_${crypto.randomBytes(12).toString("hex")}`;
    try {
      await context.exposeFunction(candidateToken, () => {
        markCookieJarDirty(true);
      });
      cookieDirtyToken = candidateToken;
    } catch {
      knownHasCookies = true;
    }
  }

  const checkContextHasCookies = async (depth = 0): Promise<boolean> => {
    if (knownHasCookies || depth >= 2) {
      return true;
    }
    const existing = pendingCookieCheck;
    if (existing && existing.epoch === dirtyEpoch) {
      return existing.promise;
    }
    const startEpoch = dirtyEpoch;
    const p = context
      .cookies()
      .then((cookies) => {
        const anyCookie = cookies.length > 0;
        if (anyCookie) {
          knownHasCookies = true;
        }
        if (dirtyEpoch !== startEpoch) {
          // Dirty event fired while IPC was in flight: fail closed or bound retry
          return anyCookie || knownHasCookies ? true : checkContextHasCookies(depth + 1);
        }
        return anyCookie;
      })
      .catch(() => {
        markCookieJarDirty(true);
        return true;
      })
      .finally(() => {
        if (pendingCookieCheck?.promise === p) {
          pendingCookieCheck = null;
        }
      });
    pendingCookieCheck = { epoch: startEpoch, promise: p };
    return p;
  };

  await context.addInitScript(installBrowserSurfaceEgressGuards, cookieDirtyToken);

  await context.route("**/*", async (route) => {
    const reqUrl = route.request().url();
    if (guardOptions.signal?.aborted) {
      await safeRouteAbort(route);
      return;
    }
    if (!isAllowedNetworkUrl(reqUrl, allowedOrigins, false)) {
      recordBlocked(reqUrl);
      await safeRouteAbort(route);
      return;
    }

    if (!reqUrl.startsWith("http://") && !reqUrl.startsWith("https://")) {
      await safeRouteContinue(route);
      return;
    }

    const cache = guardOptions.staticAssetCache;
    const reqMethod = route.request().method();
    const reqResourceType = route.request().resourceType();
    let reqHeaders: Record<string, string> | undefined;
    let revalidatingEntry: ReturnType<StaticAssetCache["lookup"]> | undefined;
    let reqHasContextCookie = false;

    const readReqHeadersWithCookieFlag = async (): Promise<{
      headers: Record<string, string>;
      hasCookie: boolean;
    }> => {
      const rawHeaders = await route.request().allHeaders();
      const norm = normalizeHeaderRecord(rawHeaders);
      const hasCookie = await checkContextHasCookies();
      if (hasCookie && !Object.hasOwn(norm, "cookie")) {
        norm["cookie"] = "__context_cookie__";
      }
      return { headers: norm, hasCookie };
    };

    if (cache && reqMethod.toUpperCase() === "GET" && reqResourceType !== "document") {
      if (!cache.hasCandidateForUrl(reqUrl, allowedOrigins, allowLoopback, reqMethod)) {
        cache.recordMiss();
      } else {
        try {
          const checked = await readReqHeadersWithCookieFlag();
          reqHeaders = checked.headers;
          reqHasContextCookie = checked.hasCookie;
          const lookup = cache.lookup(reqUrl, reqHeaders, allowedOrigins, allowLoopback, reqMethod);
          if (lookup.kind === "fresh") {
            activeRequests += 1;
            try {
              await route.fulfill({
                status: 200,
                headers: lookup.entry.headers,
                body: lookup.entry.body,
              });
            } catch {
              if (!guardOptions.signal?.aborted && !contextClosed) {
                recordBlocked(reqUrl);
              }
              await safeRouteAbort(route);
            } finally {
              activeRequests = Math.max(0, activeRequests - 1);
            }
            return;
          }
          if (lookup.kind === "revalidate") {
            revalidatingEntry = lookup;
          }
        } catch {
          revalidatingEntry = undefined;
        }
      }
    }

    try {
      const parsed = new URL(reqUrl);
      if (!isLoopbackHostname(parsed.hostname) || !allowLoopback) {
        await resolveAndValidateIps(parsed.hostname, allowLoopback);
      }
    } catch {
      recordBlocked(reqUrl);
      await safeRouteAbort(route);
      return;
    }

    activeRequests += 1;
    try {
      let currentUrl = reqUrl;
      let hops = 0;
      let fetchHeaders: Record<string, string> | undefined;
      if (
        revalidatingEntry &&
        revalidatingEntry.kind === "revalidate" &&
        reqHeaders &&
        !reqHasContextCookie
      ) {
        fetchHeaders = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries(reqHeaders)) {
          if (k !== "cookie") fetchHeaders[k] = v;
        }
        if (revalidatingEntry.entry.etag && !Object.hasOwn(fetchHeaders, "if-none-match")) {
          fetchHeaders["if-none-match"] = revalidatingEntry.entry.etag;
        }
        if (revalidatingEntry.entry.lastModified && !Object.hasOwn(fetchHeaders, "if-modified-since")) {
          fetchHeaders["if-modified-since"] = revalidatingEntry.entry.lastModified;
        }
      }
      let resp = await route.fetch({
        maxRedirects: 0,
        timeout: fetchTimeoutMs,
        ...(fetchHeaders ? { headers: fetchHeaders } : {}),
      });

      if (
        cache &&
        revalidatingEntry &&
        revalidatingEntry.kind === "revalidate" &&
        resp.status() === 304
      ) {
        const hasRespSetCookie = resp.headersArray().some((h) => {
          const n = h.name.toLowerCase();
          return n === "set-cookie" || n === "set-cookie2";
        });
        if (hasRespSetCookie) {
          markCookieJarDirty(true);
        }
        const refreshed = cache.applyRevalidation304(revalidatingEntry.entry, resp.headers());
        await resp.dispose().catch(() => {});
        if (refreshed) {
          await route.fulfill({
            status: 200,
            headers: refreshed.headers,
            body: refreshed.body,
          });
          return;
        }
        // Entry was evicted (revoked headers or concurrent eviction): re-verify DNS before unconditional re-fetch.
        try {
          const parsedReval = new URL(currentUrl);
          if (!isLoopbackHostname(parsedReval.hostname) || !allowLoopback) {
            await resolveAndValidateIps(parsedReval.hostname, allowLoopback);
          }
        } catch {
          recordBlocked(currentUrl);
          await safeRouteAbort(route);
          return;
        }
        if (guardOptions.signal?.aborted) {
          await safeRouteAbort(route);
          return;
        }
        resp = await route.fetch({ maxRedirects: 0, timeout: fetchTimeoutMs });
      }

      const checkSetCookieOnResp = (r: { headersArray: () => Array<{ name: string; value: string }> }) => {
        if (
          r.headersArray().some((h) => {
            const n = h.name.toLowerCase();
            return n === "set-cookie" || n === "set-cookie2";
          })
        ) {
          markCookieJarDirty(true);
        }
      };

      const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
      while (REDIRECT_STATUSES.has(resp.status())) {
        checkSetCookieOnResp(resp);
        if (cache && revalidatingEntry?.kind === "revalidate") {
          cache.evictIfSame(revalidatingEntry.entry);
        }
        const location = resp.headers()["location"];
        await resp.dispose().catch(() => {});
        if (!location || hops >= MAX_REDIRECT_HOPS) {
          recordBlocked(location ? `${currentUrl} -> ${location}` : currentUrl);
          await safeRouteAbort(route);
          return;
        }
        let parsedNext: URL;
        try {
          parsedNext = new URL(location, currentUrl);
        } catch {
          recordBlocked(location);
          await safeRouteAbort(route);
          return;
        }
        const nextUrl = parsedNext.toString();
        if (!isSafeRedirect(new URL(currentUrl), parsedNext, reqMethod, allowedOrigins)) {
          recordBlocked(nextUrl);
          await safeRouteAbort(route);
          return;
        }
        try {
          if (!isLoopbackHostname(parsedNext.hostname) || !allowLoopback) {
            await resolveAndValidateIps(parsedNext.hostname, allowLoopback);
          }
        } catch {
          recordBlocked(nextUrl);
          await safeRouteAbort(route);
          return;
        }
        hops += 1;
        currentUrl = nextUrl;
        if (guardOptions.signal?.aborted) {
          await safeRouteAbort(route);
          return;
        }
        resp = await route.fetch({
          url: currentUrl,
          method: reqMethod,
          maxRedirects: 0,
          timeout: fetchTimeoutMs,
        });
      }

      checkSetCookieOnResp(resp);

      const contentLenRaw = resp.headers()["content-length"];
      const contentLen = contentLenRaw ? Number.parseInt(contentLenRaw, 10) : 0;
      if (Number.isFinite(contentLen) && contentLen > MAX_BROWSER_RESPONSE_BYTES) {
        if (cache && revalidatingEntry?.kind === "revalidate") {
          cache.evictIfSame(revalidatingEntry.entry);
        }
        recordBlocked(currentUrl);
        await resp.dispose().catch(() => {});
        await safeRouteAbort(route);
        return;
      }

      const body = await resp.body();
      if (body.byteLength > MAX_BROWSER_RESPONSE_BYTES) {
        if (cache && revalidatingEntry?.kind === "revalidate") {
          cache.evictIfSame(revalidatingEntry.entry);
        }
        recordBlocked(currentUrl);
        await resp.dispose().catch(() => {});
        await safeRouteAbort(route);
        return;
      }

      if (cache) {
        let storedOk = false;
        if (
          hops === 0 &&
          reqMethod.toUpperCase() === "GET" &&
          reqResourceType !== "document" &&
          cache.isCandidateResponseCacheable(
            resp.status(),
            resp.headers(),
            body.byteLength,
            hops,
            reqMethod,
          )
        ) {
          try {
            if (!reqHeaders) {
              const checkedPost = await readReqHeadersWithCookieFlag();
              reqHeaders = checkedPost.headers;
              reqHasContextCookie = checkedPost.hasCookie;
            }
            const postHasCookie = reqHasContextCookie || (await checkContextHasCookies());
            const headersForStore = postHasCookie
              ? Object.assign(Object.create(null) as Record<string, string>, reqHeaders, {
                  cookie: "__context_cookie__",
                })
              : reqHeaders;
            storedOk = cache.store(
              currentUrl,
              headersForStore,
              resp.status(),
              resp.headers(),
              body,
              allowedOrigins,
              allowLoopback,
              hops,
              reqMethod,
            );
          } catch {
            storedOk = false;
          }
        }
        if (revalidatingEntry?.kind === "revalidate") {
          // Drop stale revalidated entry on failure OR if stored under a new Vary cacheKey (I-1).
          cache.evictIfSame(revalidatingEntry.entry);
        }
      }

      if (
        reqResourceType === "document" ||
        reqResourceType === "xhr" ||
        reqResourceType === "fetch"
      ) {
        markCookieJarDirty(false);
      }

      try {
        await route.fulfill({ response: resp });
      } finally {
        await resp.dispose().catch(() => {});
      }
    } catch {
      if (cache && revalidatingEntry?.kind === "revalidate") {
        cache.evictIfSame(revalidatingEntry.entry);
      }
      if (!guardOptions.signal?.aborted && !contextClosed) {
        recordBlocked(reqUrl);
      }
      await safeRouteAbort(route);
    } finally {
      activeRequests = Math.max(0, activeRequests - 1);
    }
  });

  await context.routeWebSocket("**/*", async (ws) => {
    const wsUrl = ws.url();
    if (!allowWebSockets || !isAllowedNetworkUrl(wsUrl, allowedOrigins, true)) {
      recordBlocked(wsUrl);
      await ws.close({ code: 1008, reason: "Blocked by axdrift egress guard" }).catch(() => {});
      return;
    }
    try {
      const parsed = new URL(wsUrl);
      if (!isLoopbackHostname(parsed.hostname) || !allowLoopback) {
        await resolveAndValidateIps(parsed.hostname, allowLoopback);
      }
    } catch {
      recordBlocked(wsUrl);
      await ws
        .close({ code: 1008, reason: "Blocked by axdrift DNS rebinding guard" })
        .catch(() => {});
      return;
    }

    try {
      const server = ws.connectToServer();
      markCookieJarDirty(false);
      ws.onMessage((msg) => {
        try {
          server.send(msg);
        } catch {
          // Ignore closed server socket
        }
      });
      server.onMessage((msg) => {
        try {
          ws.send(msg);
        } catch {
          // Ignore closed client socket
        }
      });
      ws.onClose((code, reason) => {
        try {
          server.close({
            code: sanitizeWsCloseCode(code),
            reason: sanitizeWsCloseReason(reason),
          });
        } catch {
          // Ignore already-closed server socket
        }
      });
      server.onClose((code, reason) => {
        ws.close({
          code: sanitizeWsCloseCode(code),
          reason: sanitizeWsCloseReason(reason),
        }).catch(() => {});
      });
    } catch {
      await ws.close({ code: 1011, reason: "WebSocket relay error" }).catch(() => {});
    }
  });
}

export async function closeDeterministicContext(context: BrowserContext): Promise<void> {
  const closeProxy = proxyClosers.get(context);
  proxyClosers.delete(context);
  activeRequestCounters.delete(context);
  await context.close().catch(() => {});
  if (closeProxy) {
    await closeProxy().catch(() => {});
  }
}

export async function createDeterministicContext(
  browser: Browser,
  options: {
    allowedHosts?: Set<string>;
    allowLoopback?: boolean;
    allowWebSockets?: boolean;
    targetTimeoutMs?: number;
    onBlockedRequest?: (url: string) => void;
    signal?: AbortSignal;
    staticAssetCache?: StaticAssetCache;
  } = {},
): Promise<BrowserContext> {
  const allowLoopback = options.allowLoopback ?? true;
  let proxy: EgressProxyHandle | undefined;
  if (options.allowedHosts) {
    proxy = await startEgressPinningProxy(options.allowedHosts, allowLoopback);
  }

  try {
    const context = await browser.newContext({
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
      serviceWorkers: "block",
      ...(proxy ? { proxy: { server: proxy.url, bypass: "<-loopback>" } } : {}),
    });
    if (proxy) {
      proxyClosers.set(context, proxy.close);
      context.on("close", () => {
        void proxy?.close();
      });
    }
    if (options.allowedHosts) {
      await installNetworkEgressGuard(context, options.allowedHosts, allowLoopback, {
        allowWebSockets: options.allowWebSockets,
        targetTimeoutMs: options.targetTimeoutMs,
        onBlockedRequest: options.onBlockedRequest,
        signal: options.signal,
        staticAssetCache: options.staticAssetCache,
      });
    }
    return context;
  } catch (err) {
    if (proxy) {
      await proxy.close().catch(() => {});
    }
    throw err;
  }
}
