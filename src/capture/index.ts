import crypto from "node:crypto";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import {
  closeDeterministicContext,
  createDeterministicContext,
  getActiveRequestCount,
  launchDeterministicBrowser,
} from "../browser.js";
import {
  formatHostPortAuthority,
  isLoopbackHostname,
  normalizeHostname,
  parseHostAuthority,
} from "../security/networkGuard.js";
import { StaticAssetCache, type StaticAssetCacheStats } from "../security/staticAssetCache.js";
import { discoverStorybookTargets, startStaticServer, type StaticServerHandle } from "../server.js";
import type { CaptureArtifact, TargetCapture, TargetRenderState, TargetRenderStatus } from "../types.js";
import { captureNormalizedAXTreeWithMeta } from "./axTree.js";
import { captureAxeViolations } from "./axe.js";
import { sourcePath } from "../sourcePath.js";
import { createIsolatedWorld, type IsolatedWorldSession } from "./isolatedWorld.js";
import { disableMotion, StabilityTimeout, waitForStability } from "./stability.js";
import { captureKeyboardBehavior } from "./keyboard.js";
import {
  DEFAULT_MAX_TAB_STEPS,
  DEFAULT_TARGET_TIMEOUT_MS,
  MAX_CAPTURE_TARGETS,
  MAX_MAX_TAB_STEPS,
  MIN_MAX_TAB_STEPS,
  MAX_TARGET_TIMEOUT_MS,
  MIN_TARGET_TIMEOUT_MS,
} from "./sharedConstants.js";

export interface CaptureTargetDescriptor {
  id: string;
  sourcePath?: string;
  title?: string;
  url: string;
}

export interface CaptureOptions {
  storybook?: string;
  urls?: string[];
  targets?: CaptureTargetDescriptor[];
  sourceType?: "storybook" | "urls";
  filter?: string;
  withAxe?: boolean;
  executablePath?: string;
  settleMs?: number;
  maxTabSteps?: number;
  allowHosts?: string[];
  targetTimeoutMs?: number;
  enableStaticAssetCache?: boolean;
  interTargetDelayMs?: number;
  onTargetCaptured?: (
    target: TargetCapture,
    index: number,
    total: number,
    cacheSnapshot?: StaticAssetCacheStats,
  ) => boolean | void | Promise<boolean | void>;
}

interface TrackerSnapshot {
  pendingFetches: number;
  pendingXhrs: number;
  pendingShortTimers: number;
  activeIntervals: number;
  minActiveIntervalMs: number;
  mutationCount: number;
  postLoadMutationCount: number;
  loadedAt: number;
  lastMutationAt: number;
  now: number;
}

function isHttpUrl(input: string): boolean {
  return /^https?:\/\//i.test(input);
}

export function validateTargetUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid target URL. Expected an HTTP(S) URL.");
  }
  if (parsed.username || parsed.password || parsed.port === "0") {
    throw new Error("Target URLs cannot contain credentials or use port 0.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked unsupported URL scheme "${parsed.protocol}" for target.`);
  }
  return parsed;
}

function normalizeAllowHostEntry(
  rawEntry: string,
  defaultPort: string,
): { entry: string; hostForLoopbackCheck: string } {
  const parsed = parseHostAuthority(rawEntry.trim());
  if (!parsed) throw new Error("Invalid --allow-hosts entry. Expected <host> or <host>:<port>.");
  return {
    entry: formatHostPortAuthority(parsed.host, parsed.port ?? defaultPort),
    hostForLoopbackCheck: parsed.host,
  };
}

export function buildAllowedHosts(
  targetUrl: URL,
  explicitAllowHosts: string[] | undefined,
): { origins: Set<string>; allowLoopback: boolean; allowWebSockets: boolean } {
  const host = normalizeHostname(targetUrl.hostname);
  const schemeDefaultPort = targetUrl.protocol === "https:" ? "443" : "80";
  const port = targetUrl.port || schemeDefaultPort;
  const origins = new Set<string>([formatHostPortAuthority(host, port)]);
  const targetIsLoopback = isLoopbackHostname(host);
  let allowLoopback = targetIsLoopback;

  if (allowLoopback) {
    origins.add(`127.0.0.1:${port}`);
    origins.add(`localhost:${port}`);
    origins.add(`[::1]:${port}`);
  }
  for (const raw of explicitAllowHosts ?? []) {
    const { entry, hostForLoopbackCheck } = normalizeAllowHostEntry(raw, schemeDefaultPort);
    origins.add(entry);
    if (hostForLoopbackCheck && isLoopbackHostname(hostForLoopbackCheck)) {
      allowLoopback = true;
    }
  }
  // Never leave WebSockets open on non-loopback targets (avoids unpinned WS upgrades)
  return { origins, allowLoopback, allowWebSockets: targetIsLoopback };
}

function installHydrationTrackerInitScript(token: string): void {
  const _DateNow = Date.now.bind(Date);
  const _Set = Set;
  const _Map = Map;
  const _MathMin = Math.min;
  const _MathMax = Math.max;
  const _PromiseThen = Promise.prototype.then;
  const _ObjectFreeze = Object.freeze.bind(Object);
  const _ObjectDefineProperty = Object.defineProperty.bind(Object);
  const _origFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  const _origXhrSend = XMLHttpRequest.prototype.send;
  const _origSetTimeout = window.setTimeout.bind(window);
  const _origClearTimeout = window.clearTimeout.bind(window);
  const _origSetInterval = window.setInterval.bind(window);
  const _origClearInterval = window.clearInterval.bind(window);
  const _MutationObserver = MutationObserver;

  const state = {
    pendingFetches: 0,
    pendingXhrs: 0,
    pendingShortTimers: new _Set<number>(),
    activeIntervalDelays: new _Map<number, number>(),
    mutationCount: 0,
    postLoadMutationCount: 0,
    loadedAt: 0,
    lastMutationAt: _DateNow(),
  };

  window.addEventListener(
    "load",
    () => {
      state.loadedAt = _DateNow();
    },
    { once: true },
  );

  if (_origFetch) {
    window.fetch = function (...args: Parameters<typeof fetch>) {
      state.pendingFetches += 1;
      const done = () => {
        state.pendingFetches = _MathMax(0, state.pendingFetches - 1);
      };
      return _PromiseThen.call(
        _origFetch(...args),
        (res: Response) => {
          done();
          return res;
        },
        (err: unknown) => {
          done();
          throw err;
        },
      ) as Promise<Response>;
    };
  }

  XMLHttpRequest.prototype.send = function (...args: Parameters<XMLHttpRequest["send"]>) {
    state.pendingXhrs += 1;
    let decremented = false;
    const done = () => {
      if (!decremented) {
        decremented = true;
        state.pendingXhrs = _MathMax(0, state.pendingXhrs - 1);
      }
    };
    this.addEventListener("loadend", done, { once: true });
    this.addEventListener("error", done, { once: true });
    this.addEventListener("abort", done, { once: true });
    return _origXhrSend.apply(this, args);
  };

  (window as unknown as Record<string, unknown>).setTimeout = function (
    cb: TimerHandler,
    delay?: number,
    ...rest: unknown[]
  ): number {
    const ms = typeof delay === "number" && Number.isFinite(delay) ? delay : 0;
    const track = ms > 0 && ms <= 1500;
    let handle = 0;
    if (track && typeof cb === "function") {
      handle = _origSetTimeout(
        (...cbArgs: unknown[]) => {
          state.pendingShortTimers.delete(handle);
          (cb as (...a: unknown[]) => void)(...cbArgs);
        },
        ms,
        ...rest,
      );
      state.pendingShortTimers.add(handle);
      return handle;
    }
    return _origSetTimeout(cb, delay, ...rest);
  };
  (window as unknown as Record<string, unknown>).clearTimeout = function (id?: number): void {
    if (typeof id === "number") state.pendingShortTimers.delete(id);
    return _origClearTimeout(id);
  };

  (window as unknown as Record<string, unknown>).setInterval = function (
    cb: TimerHandler,
    delay?: number,
    ...rest: unknown[]
  ): number {
    const id = _origSetInterval(cb, delay, ...rest);
    const ms = typeof delay === "number" && Number.isFinite(delay) ? _MathMax(1, msOrZero(delay)) : 10;
    state.activeIntervalDelays.set(id, ms);
    return id;
  };
  function msOrZero(d: number): number {
    return d > 0 ? d : 10;
  }
  (window as unknown as Record<string, unknown>).clearInterval = function (id?: number): void {
    if (typeof id === "number") state.activeIntervalDelays.delete(id);
    return _origClearInterval(id);
  };

  const onMutation = () => {
    state.mutationCount += 1;
    if (state.loadedAt > 0) state.postLoadMutationCount += 1;
    state.lastMutationAt = _DateNow();
  };

  const observer = new _MutationObserver(onMutation);
  const observeRoot = (root: Node) => {
    try {
      observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    } catch {
      // Ignore unobservable node
    }
  };

  if (document.documentElement) {
    observeRoot(document.documentElement);
  } else {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        if (document.documentElement) observeRoot(document.documentElement);
      },
      { once: true },
    );
  }

  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init: ShadowRootInit): ShadowRoot {
    const sr = origAttachShadow.call(this, init);
    if (init.mode === "open") observeRoot(sr);
    return sr;
  };

  _ObjectDefineProperty(window, token, {
    value: () => {
      let minActiveIntervalMs = 0;
      for (const delay of state.activeIntervalDelays.values()) {
        if (delay > 0 && delay <= 1000) {
          minActiveIntervalMs =
            minActiveIntervalMs === 0 ? delay : _MathMin(minActiveIntervalMs, delay);
        }
      }
      return _ObjectFreeze({
        pendingFetches: state.pendingFetches,
        pendingXhrs: state.pendingXhrs,
        pendingShortTimers: state.pendingShortTimers.size,
        activeIntervals: state.activeIntervalDelays.size,
        minActiveIntervalMs,
        mutationCount: state.mutationCount,
        postLoadMutationCount: state.postLoadMutationCount,
        loadedAt: state.loadedAt,
        lastMutationAt: state.lastMutationAt,
        now: _DateNow(),
      });
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

async function captureViewportFrameA(
  _page: Page,
  cdp: CDPSession,
): Promise<{ buffer: Buffer; capturedAtMs: number }> {
  const res = (await cdp.send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    optimizeForSpeed: true,
  })) as { data: string };
  return {
    buffer: Buffer.from(res.data, "base64"),
    capturedAtMs: performance.now(),
  };
}

function computeRenderState(params: {
  incompleteReasons: string[];
  httpStatus?: number;
  rootPopulated: boolean;
  rawAxNodeCount: number;
  visibleTextLength: number;
  domElementCount: number;
  axNodeCount: number;
}): TargetRenderState {
  const renderFailed = params.incompleteReasons.some(
    (r) =>
      r === "storybook_error" ||
      r === "empty_storybook_root" ||
      r === "navigation_error" ||
      r.startsWith("http_error_"),
  );
  const status: TargetRenderStatus = renderFailed
    ? "render_failed"
    : params.incompleteReasons.length > 0
      ? "incomplete"
      : params.axNodeCount === 0
        ? "rendered_no_semantic_ax"
        : "rendered";
  return {
    status,
    ...(params.httpStatus !== undefined ? { httpStatus: params.httpStatus } : {}),
    rootPopulated: params.rootPopulated,
    rawAxNodeCount: params.rawAxNodeCount,
    visibleTextLength: params.visibleTextLength,
    domElementCount: params.domElementCount,
  };
}

function emptyIncompleteCapture(
  target: { id: string; title?: string; url: string },
  durationMs: number,
  reasons: string[],
  errors: string[],
  maxTabSteps: number,
  withAxe?: boolean,
  httpStatus?: number,
): TargetCapture {
  return {
    id: target.id,
    ...(target.title ? { title: target.title } : {}),
    url: target.url,
    durationMs,
    completeness: "incomplete",
    incompleteReasons: reasons,
    renderState: computeRenderState({
      incompleteReasons: reasons,
      httpStatus,
      rootPopulated: false,
      rawAxNodeCount: 0,
      visibleTextLength: 0,
      domElementCount: 0,
      axNodeCount: 0,
    }),
    axNodes: [],
    keyboard: {
      stops: [],
      totalTabbableCount: 0,
      maxTabSteps,
      traversalTruncated: false,
      unvisitedTabbableCount: 0,
      cycleDetected: false,
      cycleKind: "none",
      openDialogs: [],
      unreachableClickables: [],
    },
    clickables: [],
    ...(withAxe ? { axeViolations: [] } : {}),
    errors,
  };
}

async function sleepNode(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface DomReadinessState {
  hasStorybookRoot: boolean;
  storybookRootPopulated: boolean;
  storybookPreparing: boolean;
  storybookError: boolean;
  storybookMainShown: boolean;
  domElementCount: number;
  visibleTextLength: number;
}

const EMPTY_READINESS: DomReadinessState = {
  hasStorybookRoot: false,
  storybookRootPopulated: false,
  storybookPreparing: false,
  storybookError: false,
  storybookMainShown: false,
  domElementCount: 0,
  visibleTextLength: 0,
};

async function readDomReadinessIsolated(
  world: IsolatedWorldSession,
  isStorybook = true,
): Promise<DomReadinessState> {
  try {
    return await world.evaluateExpression<DomReadinessState>(
      `((isSb) => {
        const cls = document.body ? document.body.classList : null;
        const root = isSb
          ? (document.getElementById("storybook-root") || document.getElementById("root"))
          : document.getElementById("storybook-root");
        const hasRoot = Boolean(root);
        const populated = Boolean(
          root &&
            (root.children.length > 0 ||
              (root.textContent || "").trim().length > 0 ||
              Boolean(root.shadowRoot && root.shadowRoot.children.length > 0))
        );
        let domElementCount = 0;
        let visibleTextLength = 0;
        const scanStart = root || document.body;
        if (scanStart) {
          const stack = [scanStart];
          const seen = new Set();
          while (stack.length > 0 && domElementCount < 500) {
            const cur = stack.pop();
            if (!cur || seen.has(cur)) continue;
            seen.add(cur);
            const cs = getComputedStyle(cur);
            if (cs.display === "none" || cs.visibility === "hidden") continue;
            if (cur !== scanStart) domElementCount += 1;
            for (let i = 0; i < cur.childNodes.length; i++) {
              const cn = cur.childNodes[i];
              if (cn && cn.nodeType === 3) {
                visibleTextLength += (cn.textContent || "").trim().length;
              }
            }
            if (cur.shadowRoot) {
              for (let i = 0; i < cur.shadowRoot.children.length; i++) {
                stack.push(cur.shadowRoot.children[i]);
              }
            }
            for (let i = 0; i < cur.children.length; i++) {
              stack.push(cur.children[i]);
            }
          }
        }
        return {
          hasStorybookRoot: hasRoot,
          storybookRootPopulated: populated,
          storybookPreparing: Boolean(cls && cls.contains("sb-show-preparing-story")),
          storybookError: Boolean(
            cls && (cls.contains("sb-show-errordisplay") || cls.contains("sb-show-nopreview"))
          ),
          storybookMainShown: Boolean(cls && cls.contains("sb-show-main")),
          domElementCount,
          visibleTextLength,
        };
      })(${JSON.stringify(isStorybook)})`,
      true,
    );
  } catch {
    return { ...EMPTY_READINESS };
  }
}

async function waitForHydrationFromNode(
  page: Page,
  world: IsolatedWorldSession,
  token: string,
  baseQuietMs: number,
  maxWaitMs: number,
  mountHardCapMs: number,
  getActiveRequests: () => number,
  isStorybook: boolean,
  signal?: AbortSignal,
): Promise<{ settled: boolean; storybookError?: boolean; readiness: DomReadinessState }> {
  // Network idle alone does not prove hydration. Follow it with live request,
  // DOM, font and geometry checks within the same per-story deadline.
  await page.waitForLoadState("networkidle", { timeout: mountHardCapMs });
  await disableMotion(world);
  const startedAt = performance.now();
  let steadyDeadline = startedAt + maxWaitMs;
  const mountDeadline = startedAt + mountHardCapMs;
  let emptyIdleSince: number | null = null;
  let lastReadiness: DomReadinessState = { ...EMPTY_READINESS };

  while (true) {
    if (signal?.aborted) {
      return { settled: false, readiness: lastReadiness };
    }
    const now = performance.now();
    const activeReqs = getActiveRequests();
    const readiness = await readDomReadinessIsolated(world, isStorybook);
    lastReadiness = readiness;
    if (readiness.storybookError) {
      return { settled: false, storybookError: true, readiness };
    }

    let awaitingInitialMount =
      activeReqs > 0 ||
      readiness.storybookPreparing ||
      (readiness.hasStorybookRoot &&
        !readiness.storybookRootPopulated &&
        !readiness.storybookMainShown);

    if (awaitingInitialMount) {
      if (
        activeReqs === 0 &&
        !readiness.storybookPreparing &&
        readiness.hasStorybookRoot &&
        !readiness.storybookRootPopulated
      ) {
        if (emptyIdleSince === null) {
          emptyIdleSince = now;
        } else if (now - emptyIdleSince >= 1500) {
          awaitingInitialMount = false;
        }
      } else {
        emptyIdleSince = null;
      }

      if (awaitingInitialMount) {
        if (now >= mountDeadline) {
          return { settled: false, readiness };
        }
        steadyDeadline = Math.min(mountDeadline, Math.max(steadyDeadline, now + maxWaitMs));
        await sleepNode(25);
        continue;
      }
    }

    if (now >= steadyDeadline) {
      break;
    }

    let st: TrackerSnapshot | undefined;
    let evalOk = true;
    try {
      st = await page.evaluate(
        (tok: string) =>
          (window as unknown as Record<string, (() => TrackerSnapshot) | undefined>)[tok]?.(),
        token,
      );
    } catch {
      evalOk = false;
      st = undefined;
    }

    if (evalOk && !st && getActiveRequests() === 0) {
      await waitForStability(world, maxWaitMs);
      return { settled: true, readiness: await readDomReadinessIsolated(world, isStorybook) };
    }

    if (st) {
      // For active periodic DOM timers <= 600ms, require quiet window strictly longer than the
      // shortest active interval since load/last mutation so pre-load tickers cannot slip past at 80ms.
      const requiredQuiet =
        st.activeIntervals > 0 && st.minActiveIntervalMs > 0 && st.minActiveIntervalMs <= 600
          ? Math.min(650, Math.max(baseQuietMs, st.minActiveIntervalMs + 60))
          : baseQuietMs;
      const baselineAt = Math.max(st.loadedAt || 0, st.lastMutationAt);
      const quietElapsed = st.now - baselineAt;

      if (
        getActiveRequests() === 0 &&
        st.pendingFetches === 0 &&
        st.pendingXhrs === 0 &&
        st.pendingShortTimers === 0 &&
        quietElapsed >= requiredQuiet
      ) {
        await waitForStability(world, maxWaitMs);
        const final = await page.evaluate(
          (tok: string) => (window as unknown as Record<string, () => TrackerSnapshot>)[tok]?.(),
          token,
        );
        if (final && final.mutationCount === st.mutationCount &&
            !final.pendingShortTimers && !final.pendingFetches && !final.pendingXhrs && !getActiveRequests()) {
          const ready = await readDomReadinessIsolated(world, isStorybook);
          return { settled: !ready.storybookPreparing, storybookError: ready.storybookError, readiness: ready };
        }
      }
    }

    await sleepNode(20);
  }

  if (signal?.aborted) {
    return { settled: false, readiness: lastReadiness };
  }

  return { settled: false, readiness: lastReadiness };
}

async function checkBusyAndProgressIsolated(world: IsolatedWorldSession): Promise<boolean> {
  return world.evaluateExpression<boolean>(
    `(() => {
      let busyAttr = false;
      let hasProgressbar = false;
      let interactiveCount = 0;
      const queue = document.documentElement ? [document.documentElement] : [];
      const seen = new Set();
      let head = 0;
      const MAX_VISITED = 25000;
      while (head < queue.length && seen.size < MAX_VISITED) {
        const cur = queue[head++];
        if (!cur || seen.has(cur)) continue;
        seen.add(cur);
        if (cur instanceof Element) {
          if (cur.getAttribute("aria-busy") === "true") busyAttr = true;
          const role = (cur.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/)[0] || "";
          if (role === "progressbar") hasProgressbar = true;
          const tag = cur.tagName.toLowerCase();
          if (
            tag === "button" ||
            tag === "input" ||
            tag === "select" ||
            tag === "textarea" ||
            (tag === "a" && cur.hasAttribute("href")) ||
            role === "button" ||
            role === "link"
          ) {
            interactiveCount += 1;
          }
          if (cur.shadowRoot) queue.push(cur.shadowRoot);
        }
        if (cur.children) {
          for (let i = 0; i < cur.children.length; i++) queue.push(cur.children[i]);
        }
      }
      return busyAttr || (hasProgressbar && interactiveCount === 0);
    })()`,
    false,
  );
}

async function captureSingleTarget(
  browser: Browser,
  target: { id: string; title?: string; url: string },
  options: {
    withAxe?: boolean;
    settleMs?: number;
    maxTabSteps?: number;
    allowHosts?: string[];
    targetTimeoutMs: number;
    isStorybook: boolean;
    staticAssetCache?: StaticAssetCache;
  },
): Promise<TargetCapture> {
  const started = performance.now();
  const maxSteps = options.maxTabSteps ?? DEFAULT_MAX_TAB_STEPS;

  let parsedUrl: URL;
  try {
    parsedUrl = validateTargetUrl(target.url);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return emptyIncompleteCapture(
      target,
      Math.round(performance.now() - started),
      ["invalid_target_url"],
      [msg],
      maxSteps,
      options.withAxe,
    );
  }

  const { origins, allowLoopback, allowWebSockets } = buildAllowedHosts(
    parsedUrl,
    options.allowHosts,
  );
  const blockedRequests: string[] = [];
  const blockedSet = new Set<string>();
  const pageErrors: string[] = [];
  const abortController = new AbortController();
  const { signal } = abortController;

  let context: BrowserContext | undefined;
  const openContext = () => createDeterministicContext(browser, {
    allowedHosts: origins,
    allowLoopback,
    allowWebSockets,
    targetTimeoutMs: options.targetTimeoutMs,
    signal,
    staticAssetCache: options.staticAssetCache,
    onBlockedRequest: (blockedUrl: string) => {
      if (blockedSet.size >= 50) return;
      const truncated = blockedUrl.slice(0, 200);
      if (!blockedSet.has(truncated)) {
        blockedSet.add(truncated);
        blockedRequests.push(truncated);
      }
    },
  });
  let page: Page | undefined;
  let cdp: CDPSession | undefined;
  let cleanupPromise: Promise<void> | undefined;

  const cleanupResources = () => {
    if (!cleanupPromise) {
      cleanupPromise = Promise.race([
        Promise.allSettled([
          cdp ? cdp.detach().catch(() => {}) : Promise.resolve(),
          page ? page.close().catch(() => {}) : Promise.resolve(),
          context && closeDeterministicContext(context),
        ]).then(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, 1500).unref()),
      ]);
    }
    return cleanupPromise;
  };

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<TargetCapture>((resolve) => {
    timeoutHandle = setTimeout(() => {
      abortController.abort(new Error("capture_timeout"));
      void cleanupResources().finally(() => {
        const res = emptyIncompleteCapture(
          target,
          Math.round(performance.now() - started),
          ["capture_timeout"],
          [`Target capture timed out after ${options.targetTimeoutMs}ms`],
          maxSteps,
          options.withAxe,
        );
        if (blockedRequests.length > 0) res.blockedRequests = blockedRequests;
        if (pageErrors.length > 0) res.pageErrors = pageErrors;
        resolve(res);
      });
    }, options.targetTimeoutMs);
  });

  const workPromise = (async (): Promise<TargetCapture> => {
    const errors: string[] = [];
    const incompleteReasons: string[] = [];
    const abortCapture = () => {
      const res = emptyIncompleteCapture(
        target,
        Math.round(performance.now() - started),
        ["capture_timeout"],
        [`Target capture timed out after ${options.targetTimeoutMs}ms`],
        maxSteps,
        options.withAxe,
      );
      if (blockedRequests.length > 0) res.blockedRequests = blockedRequests;
      if (pageErrors.length > 0) res.pageErrors = pageErrors;
      return res;
    };

    let phase = "navigation";
    try {
      const current = context = await openContext();
      if (signal.aborted) {
        await closeDeterministicContext(current);
        return abortCapture();
      }
      page = await context.newPage();
      page.on("pageerror", (err) => {
        if (pageErrors.length < 20) {
          pageErrors.push(err.message.slice(0, 300));
        }
      });
      if (signal.aborted) return abortCapture();
      const trackerToken = `__axdrift_${crypto.randomBytes(12).toString("hex")}`;
      await page.addInitScript(installHydrationTrackerInitScript, trackerToken);

      const navResponse = await page.goto(target.url, {
        waitUntil: "load",
        timeout: options.targetTimeoutMs,
      });
      const httpStatus = navResponse?.status();
      if (httpStatus !== undefined && httpStatus >= 400) {
        incompleteReasons.push(`http_error_${httpStatus}`);
      }
      if (signal.aborted) return abortCapture();

      cdp = await context.newCDPSession(page);
      const isolatedWorld = await createIsolatedWorld(cdp);
      if (signal.aborted) return abortCapture();

      phase = "hydration";
      const baseQuietMs = options.settleMs ?? 100;
      const hardCapMs = Math.min(options.targetTimeoutMs, Math.max(5000, baseQuietMs * 4));
      const mountHardCapMs = Math.min(
        Math.max(hardCapMs, 15_000),
        Math.max(hardCapMs, options.targetTimeoutMs - 5_000),
      );
      const hydration = await waitForHydrationFromNode(
        page,
        isolatedWorld,
        trackerToken,
        baseQuietMs,
        hardCapMs,
        mountHardCapMs,
        () => getActiveRequestCount(current),
        options.isStorybook,
        signal,
      );
      if (signal.aborted) return abortCapture();
      if (hydration.storybookError) {
        incompleteReasons.push("storybook_error");
      } else {
        const rootUnpopulated =
          hydration.readiness.hasStorybookRoot && !hydration.readiness.storybookRootPopulated;
        const blankDocument =
          !hydration.readiness.hasStorybookRoot &&
          hydration.readiness.domElementCount === 0 &&
          hydration.readiness.visibleTextLength === 0;
        if (rootUnpopulated || blankDocument) {
          incompleteReasons.push("empty_storybook_root");
        } else if (!hydration.settled) {
          incompleteReasons.push("hydration_timeout");
        }
      }

      // Skip expensive interaction work on a known bad or unstable render.
      if (incompleteReasons.length) {
        const failed = emptyIncompleteCapture(target, Math.round(performance.now() - started),
          incompleteReasons, errors, maxSteps, options.withAxe, httpStatus);
        if (blockedRequests.length) failed.blockedRequests = blockedRequests;
        if (pageErrors.length) failed.pageErrors = pageErrors;
        return failed;
      }
      const stillBusy = await checkBusyAndProgressIsolated(isolatedWorld);
      if (signal.aborted) return abortCapture();
      if (stillBusy) {
        incompleteReasons.push("still_aria_busy");
      }

      phase = "snapshot";
      // Extract pristine AX tree and optional axe violations BEFORE Tab/Escape interactions
      const { axNodes, rawAxNodeCount } = await captureNormalizedAXTreeWithMeta(page, cdp);
      if (signal.aborted) return abortCapture();
      const axeViolations = options.withAxe
        ? await captureAxeViolations(isolatedWorld)
        : undefined;
      if (signal.aborted) return abortCapture();

      phase = "interaction";
      const unfocusedFrameA = await captureViewportFrameA(page, cdp);
      if (signal.aborted) return abortCapture();
      const { keyboard, clickables } = await captureKeyboardBehavior(page, {
        maxTabSteps: options.maxTabSteps,
        cdp,
        isolatedWorld,
        unfocusedFrameA,
        signal,
      });
      if (signal.aborted) return abortCapture();

      if (keyboard.traversalTruncated) {
        incompleteReasons.push("traversal_truncated");
      }

      const rootPopulated = hydration.readiness.hasStorybookRoot
        ? hydration.readiness.storybookRootPopulated
        : hydration.readiness.domElementCount > 0 || hydration.readiness.visibleTextLength > 0;
      const renderState = computeRenderState({
        incompleteReasons,
        httpStatus,
        rootPopulated,
        rawAxNodeCount,
        visibleTextLength: hydration.readiness.visibleTextLength,
        domElementCount: hydration.readiness.domElementCount,
        axNodeCount: axNodes.length,
      });

      return {
        id: target.id,
        ...(target.title ? { title: target.title } : {}),
        url: target.url,
        durationMs: Math.round(performance.now() - started),
        completeness: incompleteReasons.length > 0 ? "incomplete" : "complete",
        incompleteReasons,
        renderState,
        axNodes,
        keyboard,
        clickables,
        ...(axeViolations ? { axeViolations } : {}),
        ...(blockedRequests.length > 0 ? { blockedRequests } : {}),
        ...(pageErrors.length > 0 ? { pageErrors } : {}),
        errors,
      };
    } catch (err) {
      if (signal.aborted) {
        return abortCapture();
      }
      errors.push(err instanceof Error ? err.message : String(err));
      const timeout = err instanceof StabilityTimeout || (err instanceof Error && err.name === "TimeoutError");
      incompleteReasons.push(phase + (timeout ? "_timeout" : "_error"));
      const res = emptyIncompleteCapture(
        target,
        Math.round(performance.now() - started),
        incompleteReasons,
        errors,
        maxSteps,
        options.withAxe,
      );
      if (blockedRequests.length > 0) res.blockedRequests = blockedRequests;
      if (pageErrors.length > 0) res.pageErrors = pageErrors;
      return res;
    } finally {
      await cleanupResources();
    }
  })();

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

export async function runCapture(options: CaptureOptions): Promise<CaptureArtifact> {
  if ([options.storybook, options.urls, options.targets].filter(v => v !== undefined).length !== 1) {
    throw new Error("Capture requires exactly one of --storybook <dir|url>, --urls <u1,u2>, or targets.");
  }
  if (options.filter && !options.storybook) throw new Error("--filter requires --storybook.");
  const steps = options.maxTabSteps ?? DEFAULT_MAX_TAB_STEPS;
  if (!Number.isInteger(steps) || steps < MIN_MAX_TAB_STEPS || steps > MAX_MAX_TAB_STEPS) {
    throw new Error(`Invalid maxTabSteps. Expected an integer between ${MIN_MAX_TAB_STEPS} and ${MAX_MAX_TAB_STEPS}.`);
  }
  for (const host of options.allowHosts ?? []) normalizeAllowHostEntry(host, "80");

  const targetTimeoutMs = options.targetTimeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
  if (
    !Number.isInteger(targetTimeoutMs) ||
    targetTimeoutMs < MIN_TARGET_TIMEOUT_MS ||
    targetTimeoutMs > MAX_TARGET_TIMEOUT_MS
  ) {
    throw new Error(
      `Invalid targetTimeoutMs ${targetTimeoutMs}: must be an integer between ${MIN_TARGET_TIMEOUT_MS} and ${MAX_TARGET_TIMEOUT_MS}.`,
    );
  }

  const interTargetDelayMs = options.interTargetDelayMs ?? 0;
  if (
    !Number.isInteger(interTargetDelayMs) ||
    interTargetDelayMs < 0 ||
    interTargetDelayMs > 10_000
  ) {
    throw new Error(
      `Invalid interTargetDelayMs ${interTargetDelayMs}: must be an integer between 0 and 10000.`,
    );
  }

  const cacheEnabled = options.enableStaticAssetCache !== false;
  let staticAssetCache: StaticAssetCache | undefined = cacheEnabled
    ? new StaticAssetCache()
    : undefined;

  let serverHandle: StaticServerHandle | undefined;
  let browser: Browser | undefined;
  let sigAborted = false;

  const emergencyShutdown = () => {
    sigAborted = true;
    void browser?.close().catch(() => {});
    void serverHandle?.close().catch(() => {});
  };
  process.once("SIGINT", emergencyShutdown);
  process.once("SIGTERM", emergencyShutdown);

  try {
    let sourceType: "storybook" | "urls" = options.sourceType ?? "urls";
    let targets: CaptureTargetDescriptor[] = [];

    if (options.targets && options.targets.length > 0) {
      sourceType = options.sourceType ?? "storybook";
      targets = options.targets.map((t) => {
        const parsed = validateTargetUrl(t.url);
        return {
          id: t.id,
          sourcePath: sourcePath(t.sourcePath),
          ...(t.title ? { title: t.title } : {}),
          url: parsed.toString(),
        };
      });
    } else if (options.storybook) {
      sourceType = "storybook";
      let baseUrl = options.storybook;
      if (!isHttpUrl(baseUrl)) {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(baseUrl) && !/^[a-zA-Z]:[\\/]/.test(baseUrl)) {
          throw new Error(`Blocked unsupported URL scheme for --storybook: ${baseUrl}`);
        }
        serverHandle = await startStaticServer(baseUrl);
        baseUrl = serverHandle.url;
      } else {
        validateTargetUrl(baseUrl);
      }
      const discovered = await discoverStorybookTargets(baseUrl, options.filter);
      targets = discovered.map((s) => ({
        id: s.id,
        sourcePath: s.sourcePath,
        title: `${s.title} / ${s.name}`.trim(),
        url: s.url,
      }));
    } else if (options.urls) {
      targets = options.urls.map((u) => {
        const parsed = validateTargetUrl(u);
        return { id: parsed.pathname + parsed.search + parsed.hash, url: parsed.toString() };
      });
    }

    if (sigAborted) {
      throw new Error("Capture interrupted by signal.");
    }

    if (targets.length === 0) throw new Error("No targets selected. Check your input and --filter.");
    if (targets.length > MAX_CAPTURE_TARGETS) throw new Error(`Too many targets (maximum ${MAX_CAPTURE_TARGETS}).`);
    const ids = new Set<string>();
    for (const { id } of targets) {
      if (typeof id !== "string" || !id.trim() || ids.has(id)) {
        throw new Error("Duplicate or empty target ID. Each target needs a unique ID.");
      }
      ids.add(id);
    }
    browser = await launchDeterministicBrowser({ executablePath: options.executablePath });

    const captured: TargetCapture[] = [];
    for (let i = 0; i < targets.length; i++) {
      if (sigAborted) break;
      const target = targets[i]!;
      const targetCapture = await captureSingleTarget(browser, target, {
        withAxe: options.withAxe,
        settleMs: options.settleMs,
        maxTabSteps: options.maxTabSteps,
        allowHosts: options.allowHosts,
        targetTimeoutMs,
        isStorybook: sourceType === "storybook",
        staticAssetCache,
      });
      if (target.sourcePath) targetCapture.sourcePath = target.sourcePath;
      captured.push(targetCapture);

      if (options.onTargetCaptured) {
        const keepGoing = await options.onTargetCaptured(
          targetCapture,
          i,
          targets.length,
          staticAssetCache ? staticAssetCache.snapshot() : undefined,
        );
        if (keepGoing === false) {
          break;
        }
      }

      if (interTargetDelayMs > 0 && i < targets.length - 1 && !sigAborted) {
        await sleepNode(interTargetDelayMs);
      }
    }

    if (sigAborted) throw new Error("Capture interrupted by signal.");
    const cacheStats: StaticAssetCacheStats = staticAssetCache
      ? staticAssetCache.snapshot()
      : {
          enabled: false,
          hits: 0,
          revalidatedHits: 0,
          misses: 0,
          stores: 0,
          bypasses: 0,
          evictions: 0,
          bytesSaved: 0,
        };

    return {
      schemaVersion: "0.2",
      capturedAt: new Date().toISOString(),
      sourceType,
      cacheStats,
      targets: captured,
    };
  } finally {
    staticAssetCache?.clear();
    staticAssetCache = undefined;
    process.removeListener("SIGINT", emergencyShutdown);
    process.removeListener("SIGTERM", emergencyShutdown);
    try {
      await browser?.close().catch(() => {});
    } finally {
      if (serverHandle) {
        await serverHandle.close().catch(() => {});
      }
    }
  }
}
