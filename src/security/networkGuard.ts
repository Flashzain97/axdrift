import dns from "node:dns";
import net from "node:net";

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) =>
  dns.promises.lookup(hostname, { all: true });

export function normalizeHostname(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
}

/**
 * Parses an IPv6 literal (with optional zone id or embedded IPv4 dotted quad tail)
 * into 8 canonical 16-bit unsigned integer hextets. Returns `null` on invalid syntax.
 */
export function parseIpv6Hextets(rawIp: string): number[] | null {
  const clean = normalizeHostname(rawIp).split("%")[0] ?? "";
  if (!clean || !net.isIPv6(clean)) return null;

  const dblIdx = clean.indexOf("::");
  if (dblIdx !== -1 && clean.indexOf("::", dblIdx + 2) !== -1) {
    return null;
  }

  const expandGroupTokens = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const octets = tok.split(".").map((s) => Number.parseInt(s, 10));
        if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
          return null;
        }
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        out.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (dblIdx === -1) {
    const groups = expandGroupTokens(clean);
    return groups && groups.length === 8 ? groups : null;
  }

  const leftStr = clean.slice(0, dblIdx);
  const rightStr = clean.slice(dblIdx + 2);
  const left = expandGroupTokens(leftStr);
  const right = expandGroupTokens(rightStr);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isCanonicalLoopbackIpv6(rawIp: string): boolean {
  const h = parseIpv6Hextets(rawIp);
  if (!h) return false;
  return (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    h[7] === 1
  );
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (host === "localhost" || host === "127.0.0.1") return true;
  if (net.isIPv4(host)) {
    return host.startsWith("127.");
  }
  if (net.isIPv6(host)) {
    return isCanonicalLoopbackIpv6(host);
  }
  return false;
}

/**
 * Returns true if `rawIp` falls into loopback, unspecified, RFC1918 private,
 * link-local / cloud metadata (169.254.0.0/16), CGNAT, documentation/benchmarking,
 * multicast/reserved, or special-use / embedded-IPv4 IPv6 ranges (fail-closed).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = normalizeHostname(rawIp);
  if (!ip) return true;

  if (net.isIPv4(ip)) {
    const octets = ip.split(".").map((s) => Number.parseInt(s, 10));
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
      return true;
    }
    const [a, b, c] = octets as [number, number, number, number];
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // Multicast & reserved/broadcast
    return false;
  }

  if (net.isIPv6(ip)) {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    // ::/96 covers :: (unspecified), ::1 (loopback), ::0:1, and all IPv4-compatible addresses
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return true;
    }
    // IPv4-mapped ::ffff:0:0/96
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isPrivateOrReservedIp(hextetsToIpv4(h6, h7));
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      return isPrivateOrReservedIp(hextetsToIpv4(h6, h7));
    }
    // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) {
      return true;
    }
    // Discard-Only 100::/64
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
      return true;
    }
    // 2001:: special-use sub-blocks (Teredo 2001::/32, Benchmarking 2001:2::/48, Doc 2001:db8::/32, ORCHID 2001:10::/28 & 2001:20::/28)
    if (h0 === 0x2001) {
      if (h1 === 0x0000) return true;
      if (h1 === 0x0002 && h2 === 0x0000) return true;
      if (h1 === 0x0db8) return true;
      if ((h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020) return true;
    }
    // 6to4 2002::/16
    if (h0 === 0x2002) return true;
    // fc00::/7 Unique local
    if ((h0 & 0xfe00) === 0xfc00) return true;
    // fec0::/10 Deprecated site-local
    if ((h0 & 0xffc0) === 0xfec0) return true;
    // fe80::/10 Link-local
    if ((h0 & 0xffc0) === 0xfe80) return true;
    // ff00::/8 Multicast
    if ((h0 & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}

export function effectivePortForUrl(parsed: URL): string {
  if (parsed.port) return parsed.port;
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") return "443";
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") return "80";
  return "";
}

export function formatHostPortAuthority(rawHost: string, port: string): string {
  const host = normalizeHostname(rawHost);
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

// URL.port omits an explicitly specified default port. Preserve it before
// canonicalising the hostname so an :80 grant cannot become :443 on HTTPS.
export function parseHostAuthority(input: string): { host: string; port?: string } | null {
  const match = /^(\[[a-f0-9:.]+\]|[a-z0-9._-]+)(?::([0-9]{1,5}))?$/i.exec(input);
  if (!match || match[0] !== input) return null;
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (port < 1 || port > 65535)) return null;
  try {
    const host = normalizeHostname(new URL(`http://${match[1]}`).hostname);
    if (!host) return null;
    return { host, ...(port !== undefined ? { port: String(port) } : {}) };
  } catch {
    return null;
  }
}

export function isSafeRedirect(from: URL, to: URL, method: string, allowed: Set<string>): boolean {
  // A manual route.fetch replay would carry the original headers and payload.
  return (method === "GET" || method === "HEAD") && from.origin === to.origin &&
    isAllowedNetworkUrl(to.href, allowed);
}

/**
 * Checks whether a `(host, port)` authority is permitted by `allowedOrigins`.
 * Entries in `allowedOrigins` may be either bare hostnames (`"example.com"`) or
 * canonical port-pinned authorities (`"127.0.0.1:54321"` / `"[::1]:54321"`).
 */
export function isAllowedHostPort(
  rawHost: string,
  port: string,
  allowedOrigins: Set<string>,
): boolean {
  const host = normalizeHostname(rawHost);
  if (!host || !port) return false;
  const authority = formatHostPortAuthority(host, port);
  return allowedOrigins.has(authority) || allowedOrigins.has(host);
}

/**
 * Checks whether a network or WebSocket URL is allowed by `allowedOrigins`.
 */
export function isAllowedNetworkUrl(
  rawUrl: string,
  allowedOrigins: Set<string>,
  allowWebSocket = false,
): boolean {
  if (
    !allowWebSocket &&
    (rawUrl === "about:blank" || rawUrl.startsWith("data:") || rawUrl.startsWith("blob:"))
  ) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    const validProto = allowWebSocket
      ? parsed.protocol === "ws:" || parsed.protocol === "wss:"
      : parsed.protocol === "http:" || parsed.protocol === "https:";
    if (!validProto || parsed.username || parsed.password || parsed.port === "0" ||
        (allowWebSocket && !isLoopbackHostname(parsed.hostname))) {
      return false;
    }
    return isAllowedHostPort(parsed.hostname, effectivePortForUrl(parsed), allowedOrigins);
  } catch {
    return false;
  }
}

/**
 * Resolves `rawHostname` freshly without positive DNS caching and validates every
 * resolved address against `isPrivateOrReservedIp` (or strict loopback rules when
 * `allowLoopback` is enabled), returning validated IP addresses suitable for pinning.
 */
export async function resolveAndValidateIps(
  rawHostname: string,
  allowLoopback: boolean,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<string[]> {
  const cleanHost = normalizeHostname(rawHostname);
  if (!cleanHost) {
    throw new Error("Blocked empty target hostname.");
  }

  if (net.isIP(cleanHost)) {
    if (isLoopbackHostname(cleanHost)) {
      if (!allowLoopback) {
        throw new Error(`Blocked loopback host resolution when loopback is disabled: ${cleanHost}`);
      }
      return [cleanHost];
    }
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new Error(`Blocked private or reserved IP destination: ${cleanHost}`);
    }
    return [cleanHost];
  }

  const records = await lookupFn(cleanHost);
  const ips = records.map((r) => r.address);
  if (ips.length === 0) {
    throw new Error(`Hostname "${cleanHost}" resolved to zero addresses.`);
  }

  if (cleanHost === "localhost") {
    if (!allowLoopback) {
      throw new Error(`Blocked loopback host resolution when loopback is disabled: ${cleanHost}`);
    }
    for (const ip of ips) {
      if (!isLoopbackHostname(ip)) {
        throw new Error(
          `Blocked non-loopback resolution for localhost ("${cleanHost}" -> ${ip})`,
        );
      }
    }
    // Prefer IPv4 loopback first when local static server binds 127.0.0.1
    return [...ips].sort((a, b) => (net.isIPv4(a) ? -1 : net.isIPv4(b) ? 1 : 0));
  }

  for (const ip of ips) {
    if (isPrivateOrReservedIp(ip)) {
      throw new Error(
        `Blocked DNS rebinding / private IP resolution for "${cleanHost}" -> ${ip}`,
      );
    }
  }

  // Prefer IPv4 addresses first when hosts return dual-stack A/AAAA records
  return [...ips].sort((a, b) => (net.isIPv4(a) ? -1 : net.isIPv4(b) ? 1 : 0));
}

/**
 * Mitigates DNS-rebinding SSRF by ensuring non-loopback hostnames resolve exclusively
 * to public, non-reserved IP addresses prior to issuing HTTP/WebSocket requests.
 */
export async function assertHostNotReboundToPrivateIp(
  rawHostname: string,
  allowLoopback: boolean,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<void> {
  await resolveAndValidateIps(rawHostname, allowLoopback, lookupFn);
}
