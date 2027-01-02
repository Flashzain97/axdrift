import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type dns from "node:dns";
import { sourcePath } from "./sourcePath.js";
import {
  FETCH_TIMEOUT_MS,
  MAX_CAPTURE_TARGETS,
  MAX_FETCH_BYTES,
  MAX_FILTER_PATTERN_LENGTH,
} from "./capture/sharedConstants.js";
import {
  isLoopbackHostname,
  resolveAndValidateIps,
} from "./security/networkGuard.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

export interface StaticServerHandle {
  url: string;
  close: () => Promise<void>;
}

export interface StorybookTarget {
  id: string;
  sourcePath?: string;
  title: string;
  name: string;
  url: string;
}

/**
 * Scans regex source in O(n) with a parenthesis stack to reject nested quantifiers,
 * quantified alternations, lookarounds, backreferences, and excessive/adjacent
 * ungrouped variable quantifiers (mitigating both exponential and polynomial ReDoS).
 */
function hasUnsafeRegexConstruct(pattern: string): boolean {
  if (/\\[1-9]/.test(pattern) || /\\k</.test(pattern) || /\(\?[=!<]/.test(pattern)) {
    return true;
  }

  const stack: Array<{
    hasQuantifier: boolean;
    hasAlternation: boolean;
    endsWithVarQuantifier: boolean;
    anyBranchEndedWithVar: boolean;
    preAdjacentVarAtoms: number;
  }> = [];
  let inCharClass = false;
  let lastUnescapedOpenParenIdx = -2;
  let totalVarQuantifiers = 0;
  let adjacentVarAtoms = 0;
  let lastTokenEnd = -2;
  let lastTokenHadVarQuantifier = false;

  const readQuantifierEnd = (idx: number): { end: number; variable: boolean } | null => {
    const ch = pattern[idx];
    if (ch === "+" || ch === "*") {
      const lazy = pattern[idx + 1] === "?" || pattern[idx + 1] === "+";
      return { end: lazy ? idx + 1 : idx, variable: true };
    }
    if (ch === "?" && idx !== lastUnescapedOpenParenIdx + 1) {
      const lazy = pattern[idx + 1] === "?" || pattern[idx + 1] === "+";
      return { end: lazy ? idx + 1 : idx, variable: true };
    }
    if (ch === "{") {
      const m = pattern.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}[?+]?/);
      if (m) {
        const min = Number.parseInt(m[1]!, 10);
        const hasComma = m[2] !== undefined;
        const maxStr = m[2] ?? "";
        const variable = hasComma && (maxStr === "" || Number.parseInt(maxStr, 10) !== min);
        return { end: idx + m[0].length - 1, variable };
      }
    }
    return null;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      lastTokenEnd = i;
      lastTokenHadVarQuantifier = false;
      adjacentVarAtoms = 0;
      const top = stack[stack.length - 1];
      if (top) top.endsWithVarQuantifier = false;
      continue;
    }
    if (ch === "[" && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === "]" && inCharClass) {
      inCharClass = false;
      lastTokenEnd = i;
      lastTokenHadVarQuantifier = false;
      const top = stack[stack.length - 1];
      if (top) top.endsWithVarQuantifier = false;
      continue;
    }
    if (inCharClass) continue;

    if (ch === "(") {
      const preAdjacent =
        lastTokenEnd === i - 1 && lastTokenHadVarQuantifier ? adjacentVarAtoms : 0;
      lastUnescapedOpenParenIdx = i;
      stack.push({
        hasQuantifier: false,
        hasAlternation: false,
        endsWithVarQuantifier: false,
        anyBranchEndedWithVar: false,
        preAdjacentVarAtoms: preAdjacent,
      });
      if (pattern[i + 1] === "?" && pattern[i + 2] === ":") {
        i += 2;
      }
      lastTokenHadVarQuantifier = false;
      adjacentVarAtoms = 0;
      continue;
    }
    if (ch === "|") {
      const top = stack[stack.length - 1];
      if (top) {
        top.hasAlternation = true;
        if (top.endsWithVarQuantifier) top.anyBranchEndedWithVar = true;
        top.endsWithVarQuantifier = false;
      }
      adjacentVarAtoms = 0;
      lastTokenHadVarQuantifier = false;
      continue;
    }
    if (ch === ")") {
      const closed = stack.pop();
      const parent = stack[stack.length - 1];
      const quant = readQuantifierEnd(i + 1);
      const nextIsQuantifier = Boolean(quant);
      if (closed) {
        if (nextIsQuantifier && (closed.hasQuantifier || closed.hasAlternation)) {
          return true;
        }
        if (parent) {
          if (closed.hasQuantifier || nextIsQuantifier) {
            parent.hasQuantifier = true;
          }
          if (closed.hasAlternation) {
            parent.hasAlternation = true;
          }
        }
      }
      if (quant) {
        if (quant.variable) {
          totalVarQuantifiers += 1;
          if (totalVarQuantifiers > 3) return true;
        }
        i = quant.end;
      }
      lastTokenEnd = i;
      const endedVar = Boolean(
        quant?.variable || closed?.endsWithVarQuantifier || closed?.anyBranchEndedWithVar,
      );
      lastTokenHadVarQuantifier = endedVar;
      if (parent) {
        parent.endsWithVarQuantifier = endedVar;
      }
      if (endedVar) {
        adjacentVarAtoms = (closed?.preAdjacentVarAtoms ?? 0) + 1;
        if (adjacentVarAtoms >= 2) return true;
      } else {
        adjacentVarAtoms = 0;
      }
      continue;
    }

    const quant = readQuantifierEnd(i);
    if (quant) {
      const top = stack[stack.length - 1];
      if (top) {
        top.hasQuantifier = true;
        if (quant.variable) top.endsWithVarQuantifier = true;
      }
      if (quant.variable) {
        totalVarQuantifiers += 1;
        if (totalVarQuantifiers > 3) return true;
        if (lastTokenEnd === i - 1 && lastTokenHadVarQuantifier) {
          return true;
        }
        adjacentVarAtoms = lastTokenEnd === i - 1 ? adjacentVarAtoms + 1 : 1;
        if (adjacentVarAtoms >= 2) return true;
        lastTokenHadVarQuantifier = true;
      }
      i = quant.end;
      lastTokenEnd = i;
      continue;
    }

    if (lastTokenEnd !== i - 1) {
      adjacentVarAtoms = 0;
    } else if (!lastTokenHadVarQuantifier) {
      adjacentVarAtoms = 0;
    }
    const top = stack[stack.length - 1];
    if (top) top.endsWithVarQuantifier = false;
    lastTokenEnd = i;
    lastTokenHadVarQuantifier = false;
  }
  return false;
}

export function compileSafeFilterRegex(pattern: string): RegExp {
  if (pattern.length > MAX_FILTER_PATTERN_LENGTH) {
    throw new Error(`Filter pattern exceeds maximum length of ${MAX_FILTER_PATTERN_LENGTH} characters.`);
  }
  if (hasUnsafeRegexConstruct(pattern)) {
    throw new Error(`Unsafe regular expression pattern rejected (potential ReDoS): ${pattern}`);
  }
  try {
    return new RegExp(pattern, "i");
  } catch (err) {
    throw new Error(
      `Invalid filter regular expression "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Starts a local read-only HTTP server on 127.0.0.1 with an ephemeral port
 * to serve static Storybook builds or local HTML test fixtures.
 */
export async function startStaticServer(rootDir: string): Promise<StaticServerHandle> {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Static root directory does not exist: ${resolvedRoot}`);
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  const insideRoot = (file: string) => {
    const rel = path.relative(realRoot, file);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  };

  const server = http.createServer((req, res) => {
    const commonHeaders: Record<string, string> = {
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    };

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, {
        ...commonHeaders,
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.end("Method Not Allowed");
      return;
    }

    const rawUrl = req.url ?? "/";
    let pathname: string;
    try {
      pathname = decodeURIComponent(rawUrl.split("?")[0] || "/");
    } catch {
      res.writeHead(400, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    if (!pathname.startsWith("/") || /[\0\\:]/.test(pathname)) {
      res.writeHead(400, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    const safeRel = pathname.replace(/^\/+/, "");
    let filePath = path.resolve(realRoot, safeRel || "index.html");

    if (!insideRoot(filePath)) {
      res.writeHead(403, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(filePath);
      if (!insideRoot(realPath)) {
        res.writeHead(403, commonHeaders);
        res.end("Forbidden");
        return;
      }
      if (fs.statSync(realPath).isDirectory()) {
        filePath = path.join(realPath, "index.html");
        realPath = fs.realpathSync(filePath);
        if (!insideRoot(realPath)) {
          res.writeHead(403, commonHeaders);
          res.end("Forbidden");
          return;
        }
      }
      if (!fs.statSync(realPath).isFile()) throw new Error("Not a regular file");
    } catch {
      res.writeHead(404, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Not Found: ${pathname}`);
      return;
    }

    const ext = path.extname(realPath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const headers: Record<string, string> = {
      ...commonHeaders,
      "Content-Type": contentType,
      ...(ext === ".svg"
        ? { "Content-Security-Policy": "sandbox; default-src 'none'" }
        : {}),
    };

    if (req.method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    const stream = fs.createReadStream(realPath);
    res.on("close", () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.once("open", () => {
      res.writeHead(200, headers);
      stream.pipe(res);
    });
    stream.once("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" });
        res.end("Internal Server Error");
      } else {
        res.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local static server port.");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface RawStoryEntry {
  id?: string;
  importPath?: string;
  title?: string;
  name?: string;
  type?: string;
}

interface RawStorybookIndex {
  v?: number;
  entries?: Record<string, RawStoryEntry>;
  stories?: Record<string, RawStoryEntry>;
}

async function fetchJsonWithLimit(
  rawUrl: string,
  allowLoopback: boolean,
): Promise<RawStorybookIndex | null> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported scheme for Storybook manifest: ${parsed.protocol}`);
  }
  const pinnedIps = await resolveAndValidateIps(parsed.hostname, allowLoopback);
  const client = parsed.protocol === "https:" ? https : http;

  const pinnedLookup = (
    _hostname: string,
    opts: dns.LookupOptions,
    cb: (...args: unknown[]) => void,
  ) => {
    if (opts && (opts as { all?: boolean }).all) {
      cb(
        null,
        pinnedIps.map((ip) => ({ address: ip, family: net.isIPv6(ip) ? 6 : 4 })),
      );
      return;
    }
    const first = pinnedIps[0]!;
    cb(null, first, net.isIPv6(first) ? 6 : 4);
  };

  return new Promise<RawStorybookIndex | null>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, val?: RawStorybookIndex | null) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val ?? null);
    };

    const req = client.request(
      parsed,
      {
        method: "GET",
        // Socket idle timers alone do not bound a slow, continuous response.
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        agent: false,
        lookup: pinnedLookup as unknown as http.RequestOptions["lookup"],
        timeout: FETCH_TIMEOUT_MS,
        headers: {
          Accept: "application/json",
        },
        ...(parsed.protocol === "https:" && !net.isIP(parsed.hostname)
          ? { servername: parsed.hostname }
          : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          finish(new Error(`Storybook manifest redirect blocked (HTTP ${status}): ${rawUrl}`));
          return;
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          finish(undefined, null);
          return;
        }

        const contentLength = res.headers["content-length"];
        if (contentLength && Number.parseInt(contentLength, 10) > MAX_FETCH_BYTES) {
          res.resume();
          req.destroy();
          finish(new Error(`Storybook manifest exceeded ${MAX_FETCH_BYTES} byte limit: ${rawUrl}`));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > MAX_FETCH_BYTES) {
            res.destroy();
            req.destroy();
            finish(new Error(`Storybook manifest exceeded ${MAX_FETCH_BYTES} byte limit: ${rawUrl}`));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (settled) return;
          try {
            const combined = Buffer.concat(chunks).toString("utf8");
            finish(undefined, JSON.parse(combined) as RawStorybookIndex);
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err)));
          }
        });
        res.on("error", (err) => finish(err));
      },
    );

    req.on("timeout", () => {
      req.destroy();
      finish(new Error(`Storybook manifest request timed out after ${FETCH_TIMEOUT_MS}ms: ${rawUrl}`));
    });
    req.on("error", (err) => finish(err));
    req.end();
  });
}

/**
 * Discovers isolated story iframe URLs from a Storybook v7/v8/v9 index.json
 * (or legacy stories.json fallback).
 */
export async function discoverStorybookTargets(
  baseUrl: string,
  filterPattern?: string,
): Promise<StorybookTarget[]> {
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error("Invalid Storybook base URL.");
  }
  if (parsedBase.username || parsedBase.password || parsedBase.port === "0" || parsedBase.search || parsedBase.hash) {
    throw new Error("Storybook base URLs cannot include credentials, port 0, a query or a fragment.");
  }
  if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
    throw new Error(`Unsupported Storybook URL scheme "${parsedBase.protocol}": ${baseUrl}`);
  }
  const allowLoopback = isLoopbackHostname(parsedBase.hostname);

  const normalizedBase = parsedBase.href.replace(/\/+$/, "");
  let raw: RawStorybookIndex | null = null;

  for (const manifest of ["index.json", "stories.json"]) {
    const candidate = await fetchJsonWithLimit(`${normalizedBase}/${manifest}`, allowLoopback);
    if (candidate) {
      raw = candidate;
      break;
    }
  }

  if (!raw) {
    throw new Error(`Could not fetch Storybook index.json or stories.json at ${normalizedBase}`);
  }

  const record = raw.entries ?? raw.stories ?? {};
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("Invalid Storybook index. Expected a story record.");
  }
  const filterRegex = filterPattern ? compileSafeFilterRegex(filterPattern) : null;
  const targets: StorybookTarget[] = [];
  const selected = new Set<string>();

  for (const [key, entry] of Object.entries(record)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const id = typeof entry.id === "string" && entry.id ? entry.id : key;
    if (entry.type && entry.type !== "story") {
      continue;
    }
    const title = typeof entry.title === "string" ? entry.title : "";
    const name = typeof entry.name === "string" ? entry.name : id;
    if (filterRegex && !filterRegex.test(`${id} ${title} ${name}`.slice(0, 512))) {
      continue;
    }
    if (!id.trim() || selected.has(id)) throw new Error("Duplicate or empty Storybook story ID.");
    if (targets.length >= MAX_CAPTURE_TARGETS) {
      throw new Error(`More than ${MAX_CAPTURE_TARGETS} matching stories. Narrow the --filter selection.`);
    }
    selected.add(id);
    const source = sourcePath(entry.importPath);
    targets.push({
      id,
      ...(source ? { sourcePath: source } : {}),
      title,
      name,
      url: `${normalizedBase}/iframe.html?id=${encodeURIComponent(id)}&viewMode=story`,
    });
  }

  return targets;
}
