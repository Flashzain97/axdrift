import type { StaticAssetCacheSummary } from "../types.js";
import { isAllowedNetworkUrl } from "./networkGuard.js";

export interface StaticAssetCacheOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  maxTtlMs?: number;
  maxVariantsPerUrl?: number;
}

export type StaticAssetCacheStats = StaticAssetCacheSummary;

export interface CachedStaticAsset {
  cacheKey: string;
  urlKey: string;
  scopeKey: string;
  origin: string;
  headers: Record<string, string>;
  body: Buffer;
  varyFields: string[];
  varyValues: Record<string, string>;
  etag?: string;
  lastModified?: string;
  requiresRevalidation: boolean;
  freshUntilMs: number;
}

export type CacheLookupResult =
  | { kind: "fresh"; entry: CachedStaticAsset }
  | { kind: "revalidate"; entry: CachedStaticAsset }
  | { kind: "miss" };

const DEFAULT_MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_TTL_MS = 120_000;
const DEFAULT_MAX_VARIANTS_PER_URL = 4;

const CACHEABLE_STATIC_MIMES = new Set<string>([
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
  "text/css",
  "font/woff",
  "font/woff2",
  "font/ttf",
  "font/otf",
  "application/font-woff",
  "application/font-woff2",
  "application/vnd.ms-fontobject",
  "application/x-font-ttf",
  "application/x-font-woff",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "application/wasm",
]);

const SENSITIVE_REQUEST_HEADERS = new Set<string>([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);

const FORBIDDEN_VARY_FIELDS = new Set<string>([
  "*",
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "__proto__",
  "constructor",
  "prototype",
]);

const VALID_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;

const SUPPORTED_DECOMPRESSED_ENCODINGS = new Set<string>([
  "",
  "identity",
  "gzip",
  "x-gzip",
  "br",
  "deflate",
]);

const HOP_BY_HOP_OR_UNSAFE_RESPONSE_HEADERS = new Set<string>([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "set-cookie2",
  "content-encoding",
  "content-length",
]);

export interface ParsedCacheControl {
  noStore: boolean;
  private: boolean;
  noCache: boolean;
  mustRevalidate: boolean;
  public: boolean;
  immutable: boolean;
  maxAgeSec?: number;
  sMaxAgeSec?: number;
}

/**
 * Splits a Cache-Control header value cleanly while respecting quoted directive values.
 */
function splitCacheControlTokens(rawHeader: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < rawHeader.length; i++) {
    const ch = rawHeader[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === "," && !inQuotes) {
      const trimmed = cur.trim();
      if (trimmed) out.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

export function parseCacheControl(rawHeader: string | undefined): ParsedCacheControl {
  const parsed: ParsedCacheControl = {
    noStore: false,
    private: false,
    noCache: false,
    mustRevalidate: false,
    public: false,
    immutable: false,
  };
  if (!rawHeader) return parsed;

  for (const token of splitCacheControlTokens(rawHeader)) {
    const eqIdx = token.indexOf("=");
    const name = (eqIdx === -1 ? token : token.slice(0, eqIdx)).trim().toLowerCase();
    let val = eqIdx === -1 ? "" : token.slice(eqIdx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }

    switch (name) {
      case "no-store":
        parsed.noStore = true;
        break;
      case "private":
        parsed.private = true;
        break;
      case "no-cache":
        parsed.noCache = true;
        break;
      case "must-revalidate":
        parsed.mustRevalidate = true;
        break;
      case "public":
        parsed.public = true;
        break;
      case "immutable":
        parsed.immutable = true;
        break;
      case "max-age":
      case "s-maxage": {
        if (/^\d+$/.test(val)) {
          const sec = Number.parseInt(val, 10);
          if (Number.isFinite(sec)) {
            if (name === "s-maxage") {
              parsed.sMaxAgeSec =
                parsed.sMaxAgeSec === undefined ? sec : Math.min(parsed.sMaxAgeSec, sec);
            } else {
              parsed.maxAgeSec =
                parsed.maxAgeSec === undefined ? sec : Math.min(parsed.maxAgeSec, sec);
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return parsed;
}

export function normalizeHeaderRecord(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const normalized = Object.create(null) as Record<string, string>;
  if (!headers) return normalized;
  for (const [k, v] of Object.entries(headers)) {
    if (!k || k.startsWith(":")) continue;
    const lower = k.toLowerCase();
    if (lower === "__proto__" || lower === "constructor" || lower === "prototype") {
      Object.defineProperty(normalized, lower, {
        value: String(v),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      normalized[lower] = String(v);
    }
  }
  return normalized;
}

export function isCacheableStaticMime(contentType: string | undefined): boolean {
  if (!contentType) return false;
  // Playwright joins duplicate Content-Type headers with ", "; require all header values to match a single allowlisted static MIME.
  const parts = contentType.split(",").map((p) => p.split(";")[0]?.trim().toLowerCase() ?? "");
  if (parts.length === 0 || parts.some((m) => !m || !CACHEABLE_STATIC_MIMES.has(m))) {
    return false;
  }
  return new Set(parts).size === 1;
}

export function isSupportedContentEncoding(rawEncoding: string | undefined): boolean {
  if (!rawEncoding) return true;
  const parts = rawEncoding
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.length > 1) return false;
  return SUPPORTED_DECOMPRESSED_ENCODINGS.has(parts[0]!);
}

export function parseVaryHeader(
  rawVary: string | undefined,
): { cacheable: boolean; fields: string[] } {
  if (!rawVary) return { cacheable: true, fields: [] };
  const fieldSet = new Set<string>();
  for (const part of rawVary.split(",")) {
    const field = part.trim().toLowerCase();
    if (!field) continue;
    if (FORBIDDEN_VARY_FIELDS.has(field) || !VALID_HEADER_TOKEN_RE.test(field)) {
      return { cacheable: false, fields: [] };
    }
    fieldSet.add(field);
  }
  return { cacheable: true, fields: Array.from(fieldSet).sort() };
}

export function computeFreshnessMs(
  respHeaders: Record<string, string>,
  nowMs: number,
): { allowStore: boolean; requiresRevalidation: boolean; freshnessMs: number } {
  const cc = parseCacheControl(respHeaders["cache-control"]);
  const pragma = (respHeaders["pragma"] ?? "").toLowerCase();
  const hasPragmaNoCache = pragma.split(",").some((t) => t.trim() === "no-cache");

  if (cc.noStore || cc.private) {
    return { allowStore: false, requiresRevalidation: false, freshnessMs: 0 };
  }

  if (
    cc.noCache ||
    hasPragmaNoCache ||
    cc.maxAgeSec === 0 ||
    cc.sMaxAgeSec === 0
  ) {
    return { allowStore: true, requiresRevalidation: true, freshnessMs: 0 };
  }

  const ageRaw = respHeaders["age"];
  const ageMs =
    ageRaw && /^\d+$/.test(ageRaw.trim()) ? Number.parseInt(ageRaw.trim(), 10) * 1000 : 0;

  let rawLifetimeMs = -1;
  if (typeof cc.sMaxAgeSec === "number") {
    rawLifetimeMs = cc.sMaxAgeSec * 1000;
  } else if (typeof cc.maxAgeSec === "number") {
    rawLifetimeMs = cc.maxAgeSec * 1000;
  } else if (respHeaders["expires"]) {
    const expMs = Date.parse(respHeaders["expires"]);
    const dateMs = respHeaders["date"] ? Date.parse(respHeaders["date"]) : nowMs;
    if (Number.isFinite(expMs) && Number.isFinite(dateMs)) {
      rawLifetimeMs = expMs - dateMs;
    } else {
      rawLifetimeMs = 0;
    }
  }

  if (rawLifetimeMs < 0) {
    return { allowStore: true, requiresRevalidation: true, freshnessMs: 0 };
  }

  const remainingMs = Math.max(0, rawLifetimeMs - ageMs);
  if (remainingMs <= 0) {
    return { allowStore: true, requiresRevalidation: true, freshnessMs: 0 };
  }

  return {
    allowStore: true,
    requiresRevalidation: false,
    freshnessMs: remainingMs,
  };
}

export function buildScopeKey(allowedOrigins: Set<string>, allowLoopback: boolean): string {
  const sorted = Array.from(allowedOrigins)
    .map((o) => o.trim().toLowerCase())
    .filter(Boolean)
    .sort();
  return `${allowLoopback ? "1" : "0"}|${sorted.join(",")}`;
}

function readSafeHeader(headers: Record<string, string>, field: string): string {
  return Object.hasOwn(headers, field) ? String(headers[field] ?? "").trim() : "";
}

function buildVarySignature(
  fields: string[],
  reqHeaders: Record<string, string>,
): { varySignature: string; varyValues: Record<string, string> } {
  const varyValues = Object.create(null) as Record<string, string>;
  const parts: string[] = [];
  for (const field of fields) {
    const v = readSafeHeader(reqHeaders, field);
    varyValues[field] = v;
    parts.push(`${field}=${v}`);
  }
  return { varySignature: parts.join("\0"), varyValues };
}

function sanitizeHeadersForReplay(
  rawRespHeaders: Record<string, string>,
  bodyByteLength: number,
  fallbackContentType?: string,
): Record<string, string> {
  const clean = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(rawRespHeaders)) {
    const lower = k.toLowerCase();
    if (
      HOP_BY_HOP_OR_UNSAFE_RESPONSE_HEADERS.has(lower) ||
      lower === "__proto__" ||
      lower === "constructor" ||
      lower === "prototype"
    ) {
      continue;
    }
    clean[lower] = v;
  }
  if (!clean["content-type"] && fallbackContentType) {
    clean["content-type"] = fallbackContentType;
  }
  // Bodies stored in Playwright route.fetch() are already decompressed for supported encodings.
  clean["content-length"] = String(bodyByteLength);
  return clean;
}

function isRequestEligible(
  rawUrl: string,
  method: string,
  normReqHeaders: Record<string, string>,
  allowedOrigins: Set<string>,
): { eligible: boolean; allowFreshHit: boolean; parsed?: URL } {
  if (method.toUpperCase() !== "GET") {
    return { eligible: false, allowFreshHit: false };
  }
  if (!isAllowedNetworkUrl(rawUrl, allowedOrigins, false)) {
    return { eligible: false, allowFreshHit: false };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { eligible: false, allowFreshHit: false };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    return { eligible: false, allowFreshHit: false };
  }

  for (const key of Object.keys(normReqHeaders)) {
    if (SENSITIVE_REQUEST_HEADERS.has(key)) {
      return { eligible: false, allowFreshHit: false };
    }
  }

  const reqCc = parseCacheControl(readSafeHeader(normReqHeaders, "cache-control"));
  const reqPragmaNoCache = readSafeHeader(normReqHeaders, "pragma")
    .toLowerCase()
    .split(",")
    .some((t) => t.trim() === "no-cache");

  if (reqCc.noStore) {
    return { eligible: false, allowFreshHit: false };
  }
  const allowFreshHit = !(reqCc.noCache || reqPragmaNoCache || reqCc.maxAgeSec === 0);
  return { eligible: true, allowFreshHit, parsed };
}

/**
 * Bounded, strictly run-scoped LRU static asset cache obeying RFC 9111 Cache-Control,
 * Vary, auth/cookie exclusions, strict static MIME allowlists, and origin scope pinning.
 */
export class StaticAssetCache {
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntries: number;
  private readonly maxTtlMs: number;
  private readonly maxVariantsPerUrl: number;

  private readonly entries = new Map<string, CachedStaticAsset>();
  private readonly keysByUrl = new Map<string, string[]>();
  private totalBytes = 0;

  private hits = 0;
  private revalidatedHits = 0;
  private misses = 0;
  private stores = 0;
  private bypasses = 0;
  private evictions = 0;
  private bytesSaved = 0;

  constructor(options: StaticAssetCacheOptions = {}) {
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
    this.maxVariantsPerUrl = options.maxVariantsPerUrl ?? DEFAULT_MAX_VARIANTS_PER_URL;
  }

  private deleteKey(cacheKey: string, countAsEviction: boolean): void {
    const existing = this.entries.get(cacheKey);
    if (!existing) return;
    this.entries.delete(cacheKey);
    this.totalBytes = Math.max(0, this.totalBytes - existing.body.byteLength);
    if (countAsEviction) this.evictions += 1;

    const list = this.keysByUrl.get(existing.urlKey);
    if (list) {
      const next = list.filter((k) => k !== cacheKey);
      if (next.length > 0) this.keysByUrl.set(existing.urlKey, next);
      else this.keysByUrl.delete(existing.urlKey);
    }
  }

  private evictIfNeeded(incomingBytes: number): void {
    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.totalBytes + incomingBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.deleteKey(oldestKey, true);
    }
  }

  private touchEntry(entry: CachedStaticAsset): void {
    this.entries.delete(entry.cacheKey);
    this.entries.set(entry.cacheKey, entry);
  }

  public evict(cacheKey: string): void {
    this.deleteKey(cacheKey, true);
  }

  public evictIfSame(entry: CachedStaticAsset): void {
    if (this.entries.get(entry.cacheKey) === entry) {
      this.deleteKey(entry.cacheKey, true);
    }
  }

  public recordMiss(): void {
    this.misses += 1;
  }

  public hasCandidateForUrl(
    rawUrl: string,
    allowedOrigins: Set<string>,
    allowLoopback: boolean,
    method = "GET",
  ): boolean {
    if (method.toUpperCase() !== "GET") return false;
    if (!isAllowedNetworkUrl(rawUrl, allowedOrigins, false)) return false;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return false;
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      return false;
    }
    const scopeKey = buildScopeKey(allowedOrigins, allowLoopback);
    const urlKey = `${scopeKey}\0${parsed.toString()}`;
    const list = this.keysByUrl.get(urlKey);
    return Boolean(list && list.length > 0);
  }

  public isCandidateResponseCacheable(
    status: number,
    rawRespHeaders: Record<string, string>,
    bodyByteLength: number,
    redirectHops = 0,
    method = "GET",
    nowMs = Date.now(),
  ): boolean {
    if (method.toUpperCase() !== "GET" || status !== 200 || redirectHops !== 0) {
      return false;
    }
    if (bodyByteLength <= 0 || bodyByteLength > this.maxEntryBytes || bodyByteLength > this.maxTotalBytes) {
      return false;
    }
    const normResp = normalizeHeaderRecord(rawRespHeaders);
    if (Object.hasOwn(normResp, "set-cookie") || Object.hasOwn(normResp, "set-cookie2")) {
      return false;
    }
    if (!isSupportedContentEncoding(readSafeHeader(normResp, "content-encoding"))) {
      return false;
    }
    if (!isCacheableStaticMime(readSafeHeader(normResp, "content-type"))) {
      return false;
    }
    const vary = parseVaryHeader(readSafeHeader(normResp, "vary") || undefined);
    if (!vary.cacheable) {
      return false;
    }
    const freshness = computeFreshnessMs(normResp, nowMs);
    if (!freshness.allowStore) {
      return false;
    }
    if (
      freshness.requiresRevalidation &&
      !readSafeHeader(normResp, "etag") &&
      !readSafeHeader(normResp, "last-modified")
    ) {
      return false;
    }
    return true;
  }

  public lookup(
    rawUrl: string,
    rawReqHeaders: Record<string, string>,
    allowedOrigins: Set<string>,
    allowLoopback: boolean,
    method = "GET",
    nowMs = Date.now(),
  ): CacheLookupResult {
    const normReq = normalizeHeaderRecord(rawReqHeaders);
    const reqCheck = isRequestEligible(rawUrl, method, normReq, allowedOrigins);
    if (!reqCheck.eligible || !reqCheck.parsed) {
      this.bypasses += 1;
      return { kind: "miss" };
    }

    const scopeKey = buildScopeKey(allowedOrigins, allowLoopback);
    const urlKey = `${scopeKey}\0${reqCheck.parsed.toString()}`;
    const candidateKeys = this.keysByUrl.get(urlKey);
    if (!candidateKeys || candidateKeys.length === 0) {
      this.misses += 1;
      return { kind: "miss" };
    }

    for (let i = candidateKeys.length - 1; i >= 0; i--) {
      const ck = candidateKeys[i]!;
      const entry = this.entries.get(ck);
      if (!entry) continue;
      if (entry.scopeKey !== scopeKey || entry.origin !== reqCheck.parsed.origin) {
        continue;
      }

      let varyMatches = true;
      for (const field of entry.varyFields) {
        if (readSafeHeader(normReq, field) !== readSafeHeader(entry.varyValues, field)) {
          varyMatches = false;
          break;
        }
      }
      if (!varyMatches) continue;

      this.touchEntry(entry);
      if (reqCheck.allowFreshHit && !entry.requiresRevalidation && entry.freshUntilMs > nowMs) {
        this.hits += 1;
        this.bytesSaved += entry.body.byteLength;
        return { kind: "fresh", entry };
      }

      if (entry.etag || entry.lastModified) {
        return { kind: "revalidate", entry };
      }

      this.deleteKey(entry.cacheKey, false);
      this.misses += 1;
      return { kind: "miss" };
    }

    this.misses += 1;
    return { kind: "miss" };
  }

  public store(
    rawUrl: string,
    rawReqHeaders: Record<string, string>,
    status: number,
    rawRespHeaders: Record<string, string>,
    body: Buffer,
    allowedOrigins: Set<string>,
    allowLoopback: boolean,
    redirectHops = 0,
    method = "GET",
    nowMs = Date.now(),
  ): boolean {
    if (status !== 200 || redirectHops !== 0) {
      this.bypasses += 1;
      return false;
    }
    if (
      body.byteLength === 0 ||
      body.byteLength > this.maxEntryBytes ||
      body.byteLength > this.maxTotalBytes
    ) {
      this.bypasses += 1;
      return false;
    }

    const normReq = normalizeHeaderRecord(rawReqHeaders);
    const reqCheck = isRequestEligible(rawUrl, method, normReq, allowedOrigins);
    if (!reqCheck.eligible || !reqCheck.parsed) {
      this.bypasses += 1;
      return false;
    }

    const normResp = normalizeHeaderRecord(rawRespHeaders);
    if (
      Object.hasOwn(normResp, "set-cookie") ||
      Object.hasOwn(normResp, "set-cookie2")
    ) {
      this.bypasses += 1;
      return false;
    }
    if (!isSupportedContentEncoding(readSafeHeader(normResp, "content-encoding"))) {
      this.bypasses += 1;
      return false;
    }
    if (!isCacheableStaticMime(readSafeHeader(normResp, "content-type"))) {
      this.bypasses += 1;
      return false;
    }

    const vary = parseVaryHeader(readSafeHeader(normResp, "vary") || undefined);
    if (!vary.cacheable) {
      this.bypasses += 1;
      return false;
    }

    const freshness = computeFreshnessMs(normResp, nowMs);
    if (!freshness.allowStore) {
      this.bypasses += 1;
      return false;
    }

    const etag = readSafeHeader(normResp, "etag") || undefined;
    const lastModified = readSafeHeader(normResp, "last-modified") || undefined;
    if (freshness.requiresRevalidation && !etag && !lastModified) {
      this.bypasses += 1;
      return false;
    }

    const scopeKey = buildScopeKey(allowedOrigins, allowLoopback);
    const urlKey = `${scopeKey}\0${reqCheck.parsed.toString()}`;
    const { varySignature, varyValues } = buildVarySignature(vary.fields, normReq);
    const cacheKey = `${urlKey}\0${varySignature}`;

    if (this.entries.has(cacheKey)) {
      this.deleteKey(cacheKey, false);
    } else {
      const existingVariants = this.keysByUrl.get(urlKey);
      if (existingVariants && existingVariants.length >= this.maxVariantsPerUrl) {
        const victimKey = existingVariants[0];
        if (victimKey) this.deleteKey(victimKey, true);
      }
    }

    this.evictIfNeeded(body.byteLength);

    const ttlMs = Math.min(this.maxTtlMs, freshness.freshnessMs);
    const entry: CachedStaticAsset = {
      cacheKey,
      urlKey,
      scopeKey,
      origin: reqCheck.parsed.origin,
      headers: sanitizeHeadersForReplay(normResp, body.byteLength),
      body: Buffer.from(body),
      varyFields: vary.fields,
      varyValues,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
      requiresRevalidation: freshness.requiresRevalidation || ttlMs <= 0,
      freshUntilMs: ttlMs > 0 ? nowMs + ttlMs : 0,
    };

    this.entries.set(cacheKey, entry);
    this.totalBytes += entry.body.byteLength;
    const list = this.keysByUrl.get(urlKey) ?? [];
    list.push(cacheKey);
    this.keysByUrl.set(urlKey, list);
    this.stores += 1;
    return true;
  }

  public applyRevalidation304(
    entry: CachedStaticAsset,
    rawRespHeaders: Record<string, string>,
    nowMs = Date.now(),
  ): CachedStaticAsset | null {
    // Reject resurrection if concurrent LRU eviction or clear() removed or replaced this entry.
    if (this.entries.get(entry.cacheKey) !== entry) {
      return null;
    }

    const normResp = normalizeHeaderRecord(rawRespHeaders);
    if (
      Object.hasOwn(normResp, "set-cookie") ||
      Object.hasOwn(normResp, "set-cookie2")
    ) {
      this.deleteKey(entry.cacheKey, true);
      return null;
    }

    const ct = readSafeHeader(normResp, "content-type");
    if (ct && !isCacheableStaticMime(ct)) {
      this.deleteKey(entry.cacheKey, true);
      return null;
    }

    const rawVary = readSafeHeader(normResp, "vary");
    if (rawVary) {
      const vary = parseVaryHeader(rawVary);
      if (
        !vary.cacheable ||
        vary.fields.length !== entry.varyFields.length ||
        vary.fields.some((f, idx) => f !== entry.varyFields[idx])
      ) {
        this.deleteKey(entry.cacheKey, true);
        return null;
      }
    }

    const respEtag = readSafeHeader(normResp, "etag");
    if (entry.etag && respEtag && respEtag !== entry.etag) {
      this.deleteKey(entry.cacheKey, true);
      return null;
    }

    const freshness = computeFreshnessMs(normResp, nowMs);
    if (!freshness.allowStore) {
      this.deleteKey(entry.cacheKey, true);
      return null;
    }

    const ttlMs = Math.min(this.maxTtlMs, freshness.freshnessMs);
    const mergedHeaders = Object.create(null) as Record<string, string>;
    Object.assign(mergedHeaders, entry.headers, normResp);
    const updatedHeaders = sanitizeHeadersForReplay(
      mergedHeaders,
      entry.body.byteLength,
      readSafeHeader(entry.headers, "content-type") || undefined,
    );
    const etag = respEtag || entry.etag;
    const lastModified = readSafeHeader(normResp, "last-modified") || entry.lastModified;

    const updated: CachedStaticAsset = {
      ...entry,
      headers: updatedHeaders,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
      requiresRevalidation: freshness.requiresRevalidation || ttlMs <= 0,
      freshUntilMs: ttlMs > 0 ? nowMs + ttlMs : 0,
    };
    this.entries.delete(entry.cacheKey);
    this.entries.set(entry.cacheKey, updated);
    this.revalidatedHits += 1;
    this.bytesSaved += updated.body.byteLength;
    return updated;
  }

  public snapshot(): StaticAssetCacheStats {
    return {
      enabled: true,
      hits: this.hits,
      revalidatedHits: this.revalidatedHits,
      misses: this.misses,
      stores: this.stores,
      bypasses: this.bypasses,
      evictions: this.evictions,
      bytesSaved: this.bytesSaved,
    };
  }

  public clear(): void {
    this.entries.clear();
    this.keysByUrl.clear();
    this.totalBytes = 0;
  }
}
