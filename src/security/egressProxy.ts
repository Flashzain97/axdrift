import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import {
  isAllowedHostPort,
  isAllowedNetworkUrl,
  isSafeRedirect,
  parseHostAuthority,
  resolveAndValidateIps,
} from "./networkGuard.js";

export interface EgressProxyHandle {
  url: string;
  close: () => Promise<void>;
}

const PROXY_CONNECT_TIMEOUT_MS = 10_000;
const PROXY_IDLE_TIMEOUT_MS = 30_000;

function rejectConnect(socket: Duplex, status = 403, message = "Forbidden"): void {
  try {
    if (!socket.destroyed) {
      socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    }
  } catch {
    // Ignore already-closed socket errors
  }
}

function openConnectWithFallback(
  pinnedIps: string[],
  port: number,
  head: Buffer,
  clientSock: Duplex,
  trackSocket: (sock: Duplex) => void,
): void {
  let idx = 0;

  const tryNext = () => {
    if (clientSock.destroyed) return;
    if (idx >= pinnedIps.length) {
      rejectConnect(clientSock, 502, "Bad Gateway");
      return;
    }
    const pinnedIp = pinnedIps[idx++]!;
    const upstreamSock = net.connect({
      host: pinnedIp,
      port,
      family: net.isIP(pinnedIp) || undefined,
    });
    trackSocket(upstreamSock);

    let established = false;
    let settledAttempt = false;
    upstreamSock.setTimeout(PROXY_CONNECT_TIMEOUT_MS);

    upstreamSock.once("connect", () => {
      established = true;
      settledAttempt = true;
      upstreamSock.setTimeout(PROXY_IDLE_TIMEOUT_MS);
      if (clientSock.destroyed) {
        upstreamSock.destroy();
        return;
      }
      clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstreamSock.write(head);
      upstreamSock.pipe(clientSock);
      clientSock.pipe(upstreamSock);
    });

    upstreamSock.on("timeout", () => {
      upstreamSock.destroy();
      if (!established && !settledAttempt) {
        settledAttempt = true;
        tryNext();
      } else {
        clientSock.destroy();
      }
    });

    upstreamSock.on("error", () => {
      if (!established && !settledAttempt) {
        settledAttempt = true;
        upstreamSock.destroy();
        tryNext();
      } else if (!clientSock.destroyed) {
        clientSock.destroy();
      }
    });

    upstreamSock.once("close", () => {
      if (established && !clientSock.destroyed) {
        clientSock.destroy();
      }
    });

    clientSock.once("close", () => {
      if (!upstreamSock.destroyed) upstreamSock.destroy();
    });
    clientSock.once("error", () => {
      if (!upstreamSock.destroyed) upstreamSock.destroy();
    });
  };

  tryNext();
}

function forwardHttpWithFallback(
  pinnedIps: string[],
  port: number,
  parsed: URL,
  rawUrl: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  headers: http.OutgoingHttpHeaders,
  allowedOrigins: Set<string>,
  allowLoopback: boolean,
): void {
  const bufferedChunks: Buffer[] = [];
  let bufferedBytes = 0;
  let reqEnded = false;
  let aborted = false;

  req.on("data", (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bufferedBytes += buf.byteLength;
    if (bufferedBytes > 10 * 1024 * 1024) {
      aborted = true;
      if (!res.headersSent) {
        res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Request body exceeds 10 MiB proxy limit");
      }
      req.destroy();
      return;
    }
    bufferedChunks.push(buf);
  });
  req.on("end", () => {
    reqEnded = true;
    startAttempt(0);
  });
  req.on("error", () => {
    aborted = true;
  });

  const startAttempt = (idx: number) => {
    if (aborted || res.writableEnded || res.destroyed) return;
    if (idx >= pinnedIps.length) {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end("Upstream connection failed");
      } else {
        res.destroy();
      }
      return;
    }

    const pinnedIp = pinnedIps[idx]!;
    let responded = false;
    let attemptSettled = false;

    const advanceFallback = () => {
      if (attemptSettled) return;
      attemptSettled = true;
      if (!responded && !res.headersSent) {
        startAttempt(idx + 1);
      }
    };

    const upstream = http.request(
      {
        host: pinnedIp,
        port,
        family: net.isIP(pinnedIp) || undefined,
        method: req.method,
        path: parsed.pathname + parsed.search,
        headers,
        timeout: PROXY_CONNECT_TIMEOUT_MS,
      },
      async (upRes) => {
        responded = true;
        attemptSettled = true;
        const status = upRes.statusCode ?? 502;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = upRes.headers["location"];
          let redirectAllowed = false;
          if (typeof location === "string" && location.trim()) {
            try {
              const nextUrl = new URL(location, rawUrl);
              if (isSafeRedirect(parsed, nextUrl, req.method ?? "", allowedOrigins)) {
                await resolveAndValidateIps(nextUrl.hostname, allowLoopback);
                redirectAllowed = true;
              }
            } catch {
              redirectAllowed = false;
            }
          }
          if (!redirectAllowed) {
            upRes.resume();
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Blocked disallowed redirect destination");
            return;
          }
        }
        res.writeHead(status, upRes.headers);
        upRes.pipe(res);
      },
    );

    upstream.on("timeout", () => {
      upstream.destroy();
      advanceFallback();
    });

    upstream.on("error", () => {
      if (!attemptSettled && !responded && !res.headersSent) {
        advanceFallback();
      } else if (responded && !res.headersSent) {
        res.writeHead(502);
        res.end("Upstream error");
      } else if (responded) {
        res.destroy();
      }
    });

    res.once("close", () => {
      upstream.destroy();
    });

    if (reqEnded && bufferedChunks.length > 0) {
      upstream.write(Buffer.concat(bufferedChunks));
    }
    upstream.end();
  };
}

/**
 * Embedded loopback HTTP/CONNECT proxy that enforces host/port allowlists,
 * resolves DNS once via `resolveAndValidateIps`, pins outbound TCP connections
 * directly across validated fallback IPs with connect/idle timeouts, and blocks
 * external preconnect/TURN-TCP/WebSocket tunnels outside `allowedOrigins`.
 */
export async function startEgressPinningProxy(
  allowedOrigins: Set<string>,
  allowLoopback: boolean,
): Promise<EgressProxyHandle> {
  const activeSockets = new Set<Duplex>();

  const trackSocket = (sock: Duplex) => {
    if (activeSockets.has(sock)) return;
    activeSockets.add(sock);
    sock.once("close", () => {
      activeSockets.delete(sock);
    });
  };

  const server = http.createServer(async (req, res) => {
    if (req.socket) trackSocket(req.socket);
    const rawUrl = req.url ?? "";
    if (!isAllowedNetworkUrl(rawUrl, allowedOrigins, false) || !rawUrl.startsWith("http://")) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Blocked by axdrift egress pinning proxy");
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    let pinnedIps: string[];
    try {
      pinnedIps = await resolveAndValidateIps(parsed.hostname, allowLoopback);
    } catch {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Blocked DNS rebinding / private IP destination");
      return;
    }

    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    headers["host"] = parsed.host;

    forwardHttpWithFallback(
      pinnedIps,
      port,
      parsed,
      rawUrl,
      req,
      res,
      headers,
      allowedOrigins,
      allowLoopback,
    );
  });

  server.on("connection", (sock) => trackSocket(sock));

  server.on("connect", async (req, clientSock, head) => {
    trackSocket(clientSock);
    const parsed = parseHostAuthority(req.url ?? "");
    if (!parsed?.port) {
      rejectConnect(clientSock, 400, "Bad Request");
      return;
    }

    if (!isAllowedHostPort(parsed.host, String(parsed.port), allowedOrigins)) {
      rejectConnect(clientSock);
      return;
    }

    let pinnedIps: string[];
    try {
      pinnedIps = await resolveAndValidateIps(parsed.host, allowLoopback);
    } catch {
      rejectConnect(clientSock);
      return;
    }

    openConnectWithFallback(pinnedIps, Number(parsed.port), head, clientSock, trackSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind egress pinning proxy on 127.0.0.1");
  }

  let closed = false;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const sock of activeSockets) {
        try {
          sock.destroy();
        } catch {
          // Ignore socket teardown errors
        }
      }
      activeSockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
