import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { isAllowedNetworkUrl, launchDeterministicBrowser } from "../browser.js";
import { buildAllowedHosts, runCapture, validateTargetUrl } from "../capture/index.js";
import {
  parseArgs,
  parseDiffProfile,
  parseMaxTabSteps,
  parseTargetTimeoutMs,
  validateCaptureArtifact,
} from "../cli.js";
import { startEgressPinningProxy } from "../security/egressProxy.js";
import { renderHtmlReport, validateSafePngBase64 } from "../report/html.js";
import { renderMarkdownReport } from "../report/markdown.js";
import {
  assertHostNotReboundToPrivateIp,
  isPrivateOrReservedIp,
  isSafeRedirect,
  parseHostAuthority,
  resolveAndValidateIps,
} from "../security/networkGuard.js";
import { compileSafeFilterRegex, discoverStorybookTargets, startStaticServer } from "../server.js";
import type { DiffResult } from "../types.js";

function withTempDir(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-sec-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return fn(tmp).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

test("renderHtmlReport rejects spoofed/malformed PNG base64 and enforces CSP + HTML escaping", () => {
  const notPngBase64 = Buffer.from("<script>alert(1)</script>").toString("base64");
  const attrBreakoutPayload = `iVBORw0KGgo" onerror="alert(1)`;
  const truncatedPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]).toString("base64");
  const buildIhdrPng = (w: number, h: number) => {
    const buf = Buffer.alloc(25, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).copy(buf, 0);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(w, 16);
    buf.writeUInt32BE(h, 20);
    return buf.toString("base64");
  };
  const validPngHeader = buildIhdrPng(16, 16);
  const bombPngHeader = buildIhdrPng(100_000, 100_000);

  assert.equal(validateSafePngBase64(notPngBase64), undefined);
  assert.equal(validateSafePngBase64(attrBreakoutPayload), undefined);
  assert.equal(validateSafePngBase64(truncatedPng), undefined);
  assert.equal(validateSafePngBase64(bombPngHeader), undefined);
  assert.equal(validateSafePngBase64(validPngHeader), validPngHeader);

  const maliciousDiff: DiffResult = {
    schemaVersion: "0.2",
    comparedAt: "2026-01-01T00:00:00.000Z",
    summary: {
      targetsCompared: 1,
      targetsAdded: [],
      targetsRemoved: [],
      blockingCount: 1,
      warningCount: 0,
      inconclusiveCount: 0,
      infoCount: 0,
      incompleteTargetsCount: 0,
    },
    findings: [
      {
        ruleId: "FOCUS_INDICATOR_LOST",
        severity: "blocking",
        targetId: `<script>alert("id")</script>`,
        summary: `Button <img src=x onerror='alert(1)'>`,
        details: `Details & "quotes" 'single'`,
        baseSnippet: `<button>OK</button>`,
        headSnippet: `<button onclick="evil()">OK</button>`,
        focusCrops: {
          baseFocused: notPngBase64,
          headFocused: attrBreakoutPayload,
          headUnfocused: validPngHeader,
        },
      },
    ],
  };

  const html = renderHtmlReport(maliciousDiff);
  assert.ok(html.includes(`http-equiv="Content-Security-Policy"`));
  assert.ok(html.includes(`default-src 'none'`));
  assert.ok(html.includes(`base-uri 'none'`));
  assert.ok(html.includes(`form-action 'none'`));
  assert.ok(!html.includes(`<script>alert("id")</script>`));
  assert.ok(!html.includes(`<img src=x`));
  assert.ok(!html.includes(`onerror="alert(1)`));
  assert.ok(html.includes("invalid PNG"));
  assert.ok(html.includes(`data:image/png;base64,${validPngHeader}`));
});

test("renderMarkdownReport neutralizes HTML, script, backtick, and table cell injections", () => {
  const diff: DiffResult = {
    schemaVersion: "0.2",
    comparedAt: "2026-01-01T00:00:00.000Z",
    summary: {
      targetsCompared: 1,
      targetsAdded: [`story|<script>alert(1)</script>`],
      targetsRemoved: [],
      blockingCount: 1,
      warningCount: 0,
      inconclusiveCount: 0,
      infoCount: 0,
      incompleteTargetsCount: 0,
    },
    findings: [
      {
        ruleId: "NEW_UNNAMED_INTERACTIVE",
        severity: "blocking",
        targetId: "t1`|<img src=x onerror=alert(1)>",
        summary: "Name [click](javascript:alert(1)) `evil` <svg onload=alert(1)>",
        details: "details",
      },
    ],
  };

  const md = renderMarkdownReport(diff);
  assert.ok(!md.includes("<script>"));
  assert.ok(!md.includes("<img src=x"));
  assert.ok(!md.includes("<svg "));
  assert.ok(!md.includes("[click]("));
  assert.ok(!md.includes("&amp;lt;"), "targetId must not be double-escaped");
  assert.ok(!md.includes("\\|"), "pipes in table cells must not be backslash-escaped");
  assert.ok(md.includes("&#124;"));
  assert.ok(md.includes("&lt;script&gt;"));

  // Verify leading backslash does not bypass Markdown link escaping
  const linkBypassDiff: DiffResult = {
    ...diff,
    findings: [
      {
        ruleId: "COPY_CHANGED",
        severity: "info",
        targetId: "s1",
        summary: "Injected \\[phish](https://evil.test) payload",
        details: "details",
      },
    ],
  };
  const linkBypassMd = renderMarkdownReport(linkBypassDiff);
  assert.ok(!linkBypassMd.includes("[phish](https://evil.test)"), "Brackets must be HTML-entity escaped to block backslash bypass");
  assert.ok(linkBypassMd.includes("&#91;phish&#93;(https://evil.test)"));

  // Verify backslash+pipe injection does not split Markdown table columns
  const slashDiff: DiffResult = {
    ...diff,
    findings: [
      {
        ruleId: "COPY_CHANGED",
        severity: "info",
        targetId: "s\\|col",
        summary: "Name has \\| trailing backslash-pipe\rcarriage",
        details: "details",
      },
    ],
  };
  const slashMd = renderMarkdownReport(slashDiff);
  const dataRow = slashMd.split("\n").find((l) => l.startsWith("| INFO |"));
  assert.ok(dataRow);
  assert.equal((dataRow.match(/\|/g) ?? []).length, 5, "Table row must have exact 5 delimiters");
});

test("startStaticServer confines symlinks/junctions, restricts methods, and sets security headers", async () => {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-outside-"));
  const secretFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(secretFile, "TOP_SECRET_DATA", "utf8");

  try {
    await withTempDir(
      {
        "index.html": "<h1>OK</h1>",
        "icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
      },
      async (rootDir) => {
        // Attempt directory junction/symlink escape inside served directory
        const linkPath = path.join(rootDir, "escape");
        let symlinkCreated = false;
        try {
          fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
          symlinkCreated = true;
        } catch {
          // If OS forbids symlink creation, proceed with method/header/traversal checks
        }

        const handle = await startStaticServer(rootDir);
        try {
          const postResp = await fetch(`${handle.url}/index.html`, { method: "POST" });
          assert.equal(postResp.status, 405);

          const headResp = await fetch(`${handle.url}/index.html`, { method: "HEAD" });
          assert.equal(headResp.status, 200);
          assert.equal(headResp.headers.get("x-content-type-options"), "nosniff");
          assert.equal(await headResp.text(), "");

          const svgResp = await fetch(`${handle.url}/icon.svg`);
          assert.equal(svgResp.status, 200);
          assert.equal(svgResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
          for (const unsafe of ["%5Coutside", "index.html%3Astream", "%00"]) {
            assert.equal((await fetch(`${handle.url}/${unsafe}`)).status, 400);
          }

          // Raw HTTP request preserves literal /../ segment without client URL normalization
          const travStatus = await new Promise<number>((resolve, reject) => {
            const req = http.get(`${handle.url}/../secret.txt`, { path: "/../secret.txt" } as never, (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            });
            req.on("error", reject);
          });
          assert.equal(travStatus, 403);

          if (symlinkCreated) {
            assert.equal((await fetch(`${handle.url}/escape/`)).status, 403);
            const symResp = await fetch(`${handle.url}/escape/secret.txt`);
            assert.equal(symResp.status, 403);
            const body = await symResp.text();
            assert.ok(!body.includes("TOP_SECRET_DATA"));
          }
        } finally {
          await handle.close();
        }
      },
    );
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("launch requests the Chromium sandbox and an isolated resolver without fallback", async t => {
  const launch = t.mock.method(chromium, "launch");
  const browser = await launchDeterministicBrowser();
  try {
    assert.equal(launch.mock.calls.length, 1);
    const options = launch.mock.calls[0]!.arguments[0]!;
    assert.equal(options.chromiumSandbox, true);
    const flags = options.args!;
    assert.ok(flags.some(flag => flag.startsWith("--host-resolver-rules=")));
    assert.ok(!flags.some(flag => flag === "--no-sandbox" || flag === "--disable-setuid-sandbox"));
    assert.ok(browser.isConnected());
  } finally {
    await browser.close();
  }
});

test("explicit default ports stay pinned and redirect replays stay on the original origin", async () => {
  const src = new URL("https://preview.example/app");
  const { origins } = buildAllowedHosts(src, ["static.example:80", "other.example:443"]);
  assert.ok(origins.has("static.example:80") && !origins.has("static.example:443"));
  assert.deepEqual(parseHostAuthority("[::1]:80"), { host: "::1", port: "80" });
  for (const bad of ["host:0", "host:65536", "a:80/", "a:80?", "a:80#", "a@b:80", "a\tb", "a%2Fb", "a:"]) {
    assert.equal(parseHostAuthority(bad), null);
    assert.throws(() => buildAllowedHosts(src, [bad]), /allow-hosts/);
  }
  assert.equal(isSafeRedirect(src, new URL("/next", src), "GET", origins), true);
  assert.equal(isSafeRedirect(src, new URL("https://other.example"), "GET", origins), false);
  assert.equal(isSafeRedirect(src, new URL("/next", src), "POST", origins), false);
  assert.equal(isAllowedNetworkUrl("wss://other.example/ws", origins, true), false);
  const userInfo = "https://name:secret@preview.example";
  assert.equal(isAllowedNetworkUrl(userInfo, origins), false);
  assert.throws(() => validateTargetUrl(userInfo), /credentials/);
  await assert.rejects(discoverStorybookTargets(userInfo), /credentials/);
});

test("proxy forwards 304 responses as revalidation, never as redirects", async () => {
  const origin = http.createServer((_req, res) => { res.writeHead(304, { ETag: '"ok"' }); res.end(); });
  await new Promise<void>(resolve => origin.listen(0, "127.0.0.1", resolve));
  const addr = origin.address();
  assert.ok(addr && typeof addr !== "string");
  const host = `127.0.0.1:${addr.port}`;
  const proxy = await startEgressPinningProxy(new Set([host]), true);
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http.get(proxy.url, { path: `http://${host}/asset.js` }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    assert.equal(status, 304);
  } finally {
    await proxy.close();
    await new Promise<void>(resolve => origin.close(() => resolve()));
  }
});

test("capture rejects empty selections, duplicate or conflicting inputs and invalid step limits", async () => {
  const urls = ["http://127.0.0.1:6006/app"];
  await assert.rejects(runCapture({ urls, storybook: "." }), /exactly one/);
  await assert.rejects(runCapture({ urls, filter: "0" }), /filter/);
  await assert.rejects(runCapture({ urls, maxTabSteps: 0 }), /maxTabSteps/);
  await assert.rejects(runCapture({ urls: [...urls, ...urls] }), /Duplicate/);
  await assert.rejects(runCapture({ targets: [] }), /No targets/);
  await withTempDir({
    "index.json": JSON.stringify({ entries: { one: { id: "repeat" }, two: { id: "repeat" } } }),
  }, async storybook => {
    await assert.rejects(runCapture({ storybook }), /Duplicate/);
    await assert.rejects(runCapture({ storybook, filter: "missing" }), /No targets/);
  });
});

test("URL validation, egress rules, ReDoS filter guard, and CLI input validators enforce bounds", () => {
  assert.throws(() => validateTargetUrl("file:///etc/passwd"), /Blocked unsupported URL scheme/);
  assert.throws(() => validateTargetUrl("javascript:alert(1)"), /Blocked unsupported URL scheme/);
  assert.throws(() => validateTargetUrl("data:text/html,<h1>x</h1>"), /Blocked unsupported URL scheme/);
  assert.equal(validateTargetUrl("http://127.0.0.1:6006/iframe.html").hostname, "127.0.0.1");

  const allowed = new Set(["127.0.0.1:54321", "localhost:54321"]);
  assert.equal(isAllowedNetworkUrl("http://127.0.0.1:54321/a.js", allowed), true);
  assert.equal(isAllowedNetworkUrl("http://127.0.0.1:8080/a.js", allowed), false);
  assert.equal(isAllowedNetworkUrl("ws://127.0.0.1:8080/socket", allowed, true), false);
  assert.equal(isAllowedNetworkUrl("wss://evil.example/ws", allowed, true), false);
  assert.equal(isAllowedNetworkUrl("http://169.254.169.254/latest/meta-data/", allowed), false);
  assert.equal(isAllowedNetworkUrl("https://evil.example/payload.js", allowed), false);
  assert.equal(isAllowedNetworkUrl("file:///C:/Windows/win.ini", allowed), false);

  assert.throws(() => compileSafeFilterRegex("(a+)+$"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("((a+))+$"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("((a|a))+$"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("((a|aa))+$"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("(a|a)+$"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("(\\(\\(?)+x"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex(".*.*.*.*!"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("a*a*a*a*a*b"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("(a+)(a+)(a+)"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("(?:a+)(?:a+)"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("(?<x>a)\\k<x>"), /ReDoS/);
  assert.throws(() => compileSafeFilterRegex("([unclosed"), /Invalid filter/);
  assert.throws(() => compileSafeFilterRegex("a".repeat(300)), /maximum length/);
  assert.ok(compileSafeFilterRegex("^btn--save$") instanceof RegExp);
  assert.ok(compileSafeFilterRegex("(prefix-(a|b))") instanceof RegExp);
  assert.ok(compileSafeFilterRegex("^(button|link)--.*$") instanceof RegExp);
  assert.ok(compileSafeFilterRegex("button.*primary|dialog.*modal") instanceof RegExp);
  assert.ok(compileSafeFilterRegex("^sec--tampered\\b") instanceof RegExp);

  assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("10.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("172.16.5.4"), true);
  assert.equal(isPrivateOrReservedIp("192.168.1.1"), true);
  assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("100.64.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::"), true);
  assert.equal(isPrivateOrReservedIp("::1"), true);
  assert.equal(isPrivateOrReservedIp("::0:1"), true);
  assert.equal(isPrivateOrReservedIp("::169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("::a9fe:a9fe"), true);
  assert.equal(isPrivateOrReservedIp("0::ffff:169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("0:0:0:0:ffff:0:a9fe:a9fe"), true);
  assert.equal(isPrivateOrReservedIp("64:ff9b::169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("64:ff9b:1::1"), true);
  assert.equal(isPrivateOrReservedIp("2002:a9fe:a9fe::"), true);
  assert.equal(isPrivateOrReservedIp("2001::1"), true);
  assert.equal(isPrivateOrReservedIp("2001:2::1"), true);
  assert.equal(isPrivateOrReservedIp("2001:db8::1"), true);
  assert.equal(isPrivateOrReservedIp("100::1"), true);
  assert.equal(isPrivateOrReservedIp("fec0::1"), true);
  assert.equal(isPrivateOrReservedIp("fc00::1"), true);
  assert.equal(isPrivateOrReservedIp("fe80::1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:a9fe:a9fe"), true);
  assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);
  assert.equal(isPrivateOrReservedIp("::ffff:93.184.216.34"), false);
  assert.equal(isPrivateOrReservedIp("2001:4860::1"), false);
  assert.equal(isPrivateOrReservedIp("2606:2800:220:1::248"), false);

  assert.throws(() => parseTargetTimeoutMs("500"), /between 1000 and 120000/);
  assert.throws(() => parseTargetTimeoutMs("150000"), /between 1000 and 120000/);
  assert.equal(parseTargetTimeoutMs("5000"), 5000);

  assert.throws(() => parseMaxTabSteps("0"), /between 1 and 2000/);
  assert.throws(() => parseMaxTabSteps("-5"), /between 1 and 2000/);
  assert.throws(() => parseMaxTabSteps("2001"), /between 1 and 2000/);
  assert.throws(() => parseMaxTabSteps("12.5"), /must be an integer/);
  assert.throws(() => parseMaxTabSteps("abc"), /must be an integer/);
  assert.equal(parseMaxTabSteps("1"), 1);
  assert.equal(parseMaxTabSteps("2000"), 2000);

  assert.throws(() => validateCaptureArtifact(null), /expected a JSON object/);
  assert.throws(() => validateCaptureArtifact({ schemaVersion: "0.1", targets: [] }), /schemaVersion/);
  assert.throws(
    () =>
      validateCaptureArtifact({
        schemaVersion: "0.2",
        targets: [{ id: "x", completeness: "invalid", incompleteReasons: [], axNodes: [], clickables: [], errors: [], keyboard: {} }],
      }),
    /completeness/,
  );
  const validStop = {
    step: 1,
    signature: "s",
    role: "button",
    name: "OK",
    tagName: "button",
    domSelectorHint: "button#ok",
    bounds: { x: 0, y: 0, width: 100, height: 32 },
    isTextInput: false,
    landmarkPath: [],
    focusMetrics: { classification: "strong" },
  };
  assert.throws(
    () =>
      validateCaptureArtifact({
        schemaVersion: "0.2",
        targets: [
          {
            id: "x",
            completeness: "complete",
            incompleteReasons: [],
            axNodes: [],
            clickables: [],
            errors: [],
            keyboard: {
              stops: [{ ...validStop, focusMetrics: null }],
              openDialogs: [],
              unreachableClickables: [],
              traversalTruncated: false,
              maxTabSteps: 120,
            },
          },
        ],
      }),
    /malformed stop/,
  );
  assert.throws(
    () =>
      validateCaptureArtifact({
        schemaVersion: "0.2",
        targets: [
          {
            id: "x",
            completeness: "complete",
            incompleteReasons: [],
            axNodes: [{ id: "1", role: "button", name: "Go", landmarkPath: [] }],
            clickables: [],
            errors: [],
            keyboard: { stops: [], openDialogs: [], unreachableClickables: [], traversalTruncated: false, maxTabSteps: 120 },
          },
        ],
      }),
    /malformed node/,
  );
  assert.throws(
    () =>
      validateCaptureArtifact({
        schemaVersion: "0.2",
        targets: [
          {
            id: "x",
            completeness: "complete",
            incompleteReasons: [],
            axNodes: [],
            clickables: [],
            errors: [],
            axeViolations: [{ ruleId: "button-name", targetSignature: "btn", impact: "critical", htmlSnippet: "<button>" }],
            keyboard: { stops: [], openDialogs: [], unreachableClickables: [], traversalTruncated: false, maxTabSteps: 120 },
          },
        ],
      }),
    /axeViolations contains malformed/,
  );
  assert.throws(
    () =>
      validateCaptureArtifact({
        schemaVersion: "0.2",
        targets: [
          {
            id: "x",
            completeness: "complete",
            incompleteReasons: [],
            axNodes: [],
            clickables: [],
            errors: [],
            keyboard: {
              stops: [],
              openDialogs: [{ selectorHint: "dialog", isModal: true, tabContained: true, escapeDismissedOrExited: true }],
              unreachableClickables: [],
              traversalTruncated: false,
              maxTabSteps: 120,
            },
          },
        ],
      }),
    /openDialogs contains malformed/,
  );
  assert.throws(
    () =>
      validateCaptureArtifact({
        schemaVersion: "0.2",
        targets: [
          {
            id: "x",
            completeness: "complete",
            incompleteReasons: [],
            axNodes: [],
            clickables: [],
            errors: [],
            keyboard: {
              stops: [],
              openDialogs: [],
              unreachableClickables: [],
              traversalTruncated: false,
              maxTabSteps: 120,
              trapDetails: {
                cycleSignatures: ["a"],
                cycleStartStep: 1,
                cycleLength: 1,
                totalTabbableCount: 2,
                escapedViaShiftTab: false,
                escapedViaEscape: false,
                reason: 123,
              },
            },
          },
        ],
      }),
    /trapDetails is malformed/,
  );
  assert.doesNotThrow(() =>
    validateCaptureArtifact({
      schemaVersion: "0.2",
      targets: [
        {
          id: "x",
          completeness: "complete",
          incompleteReasons: [],
          axNodes: [],
          clickables: [],
          errors: [],
          keyboard: {
            stops: [],
            openDialogs: [],
            unreachableClickables: [],
            traversalTruncated: false,
            maxTabSteps: 120,
            trapDetails: {
              cycleSignatures: ["btn-a", "btn-b"],
              cycleStartStep: 1,
              cycleLength: 2,
              totalTabbableCount: 3,
              escapedViaShiftTab: false,
              escapedViaEscape: false,
              reason: "Stuck inside 2-node focus loop",
            },
          },
        },
      ],
    }),
  );
  assert.throws(
    () => validateCaptureArtifact(JSON.parse('{"schemaVersion":"0.2","targets":[],"constructor":{"evil":true}}')),
    /forbidden property key/,
  );

  // Stage 4B Step 1: validateCaptureArtifact validates renderState & cacheStats strictly
  const baseValidTarget = {
    id: "rs-ok",
    completeness: "complete",
    incompleteReasons: [],
    axNodes: [],
    clickables: [],
    errors: [],
    keyboard: { stops: [], openDialogs: [], unreachableClickables: [], traversalTruncated: false, maxTabSteps: 120 },
  };
  assert.doesNotThrow(() =>
    validateCaptureArtifact({
      schemaVersion: "0.2",
      targets: [
        {
          ...baseValidTarget,
          renderState: {
            status: "rendered_no_semantic_ax",
            httpStatus: 200,
            rootPopulated: true,
            rawAxNodeCount: 5,
            visibleTextLength: 6,
            domElementCount: 2,
          },
        },
      ],
      cacheStats: {
        enabled: true,
        hits: 3,
        revalidatedHits: 1,
        misses: 2,
        stores: 2,
        bypasses: 0,
        evictions: 0,
        bytesSaved: 2048,
      },
    }),
  );
  assert.throws(
    () =>
      validateCaptureArtifact({
        schemaVersion: "0.2",
        targets: [
          {
            ...baseValidTarget,
            renderState: {
              status: "bogus_status",
              rootPopulated: true,
              rawAxNodeCount: 1,
              visibleTextLength: 0,
              domElementCount: 1,
            },
          },
        ],
      }),
    /renderState contains malformed fields/,
  );
  assert.throws(
    () =>
      validateCaptureArtifact(
        JSON.parse(
          '{"schemaVersion":"0.2","targets":[{"id":"x","completeness":"complete","incompleteReasons":[],"axNodes":[],"clickables":[],"errors":[],"keyboard":{"stops":[],"openDialogs":[],"unreachableClickables":[],"traversalTruncated":false,"maxTabSteps":120},"renderState":{"status":"rendered","rootPopulated":true,"rawAxNodeCount":1,"visibleTextLength":0,"domElementCount":1,"__proto__":{"polluted":true}}}]}',
        ),
      ),
    /forbidden property key/,
  );
});

test("DNS rebinding guard blocks private/loopback resolution without stale caching", async () => {
  await assert.rejects(
    () => assertHostNotReboundToPrivateIp("169.254.169.254", false),
    /Blocked private or reserved IP/,
  );
  await assert.rejects(
    () => assertHostNotReboundToPrivateIp("localhost.", false),
    /Blocked loopback host/,
  );
  await assert.rejects(
    () => assertHostNotReboundToPrivateIp("[::0:1]", false),
    /Blocked loopback host/,
  );
  await assert.doesNotReject(() => assertHostNotReboundToPrivateIp("[::1]", true));
  await assert.doesNotReject(() => assertHostNotReboundToPrivateIp("[::0:1]", true));

  // External hostnames resolving to loopback must be rejected even when allowLoopback === true (R-1)
  await assert.rejects(
    () =>
      resolveAndValidateIps("evil.example", true, async () => [
        { address: "127.0.0.1", family: 4 },
      ]),
    /Blocked DNS rebinding/,
  );

  // Simulate TTL=0 DNS flip: first resolution public -> allowed; immediate next resolution metadata IP -> blocked
  let callCount = 0;
  const flippingLookup = async () => {
    callCount += 1;
    return callCount === 1
      ? [{ address: "93.184.216.34", family: 4 }]
      : [{ address: "169.254.169.254", family: 4 }];
  };
  const firstIps = await resolveAndValidateIps("rebind-test.example", false, flippingLookup);
  assert.deepEqual(firstIps, ["93.184.216.34"]);
  await assert.rejects(
    () => resolveAndValidateIps("rebind-test.example", false, flippingLookup),
    /Blocked DNS rebinding/,
  );
});

test("Browser capture blocks external/metadata egress and resists window.__axdriftHelpers & window.axe spoofing", async () => {
  await withTempDir(
    {
      "index.html": "<h1>Unused</h1>",
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "sec--isolated": { id: "sec--isolated", title: "Security", name: "Isolated", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline'">
        <title>Sec</title>
        <style>button:focus-visible { outline: 3px solid #1d4ed8; }</style></head>
        <body>
          <main>
            <button id="unnamed-btn"></button>
            <div role="region" id="egress-result" aria-label="pending">pending</div>
          </main>
          <script>
            window.__axdriftHelpers = { spoofed: true };
            window.axe = {
              run: async () => ({
                violations: [{ id: "spoofed-rule", impact: "critical", description: "fake", nodes: [{ target: ["body"], html: "<body>" }] }]
              })
            };
            const wsBlocked = new Promise((resolve) => {
              try {
                const ws = new WebSocket("ws://127.0.0.1:9999/exfil");
                ws.onopen = () => resolve("ws-ok");
                ws.onerror = () => resolve("ws-blocked");
                ws.onclose = () => resolve("ws-blocked");
              } catch {
                resolve("ws-blocked");
              }
            });
            Promise.all([
              fetch("http://169.254.169.254/latest/meta-data/").then(() => "ok", () => "blocked"),
              fetch("https://example.invalid/collect").then(() => "ok", () => "blocked"),
              wsBlocked,
            ]).then(([a, b, c]) => {
              const el = document.getElementById("egress-result");
              el.setAttribute("aria-label", a + "," + b + "," + c);
              el.textContent = a + "," + b + "," + c;
            });
          </script>
        </body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir, withAxe: true });
      const target = cap.targets[0]!;
      assert.equal(target.completeness, "complete");
      assert.equal(target.keyboard.stops.length, 1);

      const statusNode = target.axNodes.find((n) => n.role === "region");
      assert.equal(statusNode?.name, "blocked,blocked,ws-blocked", "HTTP, metadata, and WebSocket egress must be blocked");

      const axeIds = (target.axeViolations ?? []).map((v) => v.ruleId);
      assert.ok(axeIds.includes("button-name"), "Real isolated axe-core should detect button-name");
      assert.ok(!axeIds.includes("spoofed-rule"), "Spoofed window.axe must be ignored");
    },
  );
});

test("CDP isolated world resists Date.now/Array.from/Object.defineProperty tampering and enforces targetTimeoutMs", async () => {
  await withTempDir(
    {
      "index.html": "<h1>Unused</h1>",
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "sec--tampered": { id: "sec--tampered", title: "Security", name: "Tampered", type: "story" },
          "sec--stalled": { id: "sec--stalled", title: "Security", name: "Stalled", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Isolated</title>
        <style>button:focus-visible { outline: 3px solid #1d4ed8; }</style></head>
        <body>
          <main><button id="unnamed-action"></button></main>
          <script>
            const id = new URLSearchParams(location.search).get("id");
            Date.now = () => 0;
            Array.from = () => [];
            Object.defineProperty = () => { throw new Error("hijacked defineProperty"); };
            window.axe = { run: async () => ({ violations: [{ id: "spoofed", impact: "critical", description: "evil", nodes: [] }] }) };
            if (id === "sec--stalled") {
              // Perpetual busy + long delay exceeding short targetTimeoutMs
              document.querySelector("main").setAttribute("aria-busy", "true");
              setInterval(() => {
                document.getElementById("unnamed-action").setAttribute("data-tick", String(Math.random()));
              }, 20);
            }
          </script>
        </body></html>`,
    },
    async (dir) => {
      const okCap = await runCapture({
        storybook: dir,
        filter: "^sec--tampered\\b",
        withAxe: true,
        targetTimeoutMs: 10_000,
      });
      const tampered = okCap.targets[0]!;
      assert.equal(tampered.completeness, "complete");
      assert.equal(tampered.keyboard.stops.length, 1);
      const axeIds = (tampered.axeViolations ?? []).map((v) => v.ruleId);
      assert.ok(axeIds.includes("button-name"));
      assert.ok(!axeIds.includes("spoofed"));

      const timeoutCap = await runCapture({
        storybook: dir,
        filter: "^sec--stalled\\b",
        targetTimeoutMs: 1_000,
      });
      const stalled = timeoutCap.targets[0]!;
      assert.equal(stalled.completeness, "incomplete");
      assert.ok(stalled.incompleteReasons.includes("capture_timeout"));
      void launchDeterministicBrowser;
    },
  );
});

test("Pinning proxy & egress guards block HTTP 302 redirect SSRF, preconnect, WebRTC/SharedWorker, and run under strict page CSP", async () => {
  const secretHits: string[] = [];
  const secretServer = http.createServer((req, res) => {
    secretHits.push(req.url ?? "/");
    res.writeHead(200);
    res.end("SECRET");
  });
  secretServer.on("connection", () => {
    secretHits.push("TCP_CONNECT");
  });
  await new Promise<void>((resolve) => secretServer.listen(0, "127.0.0.1", resolve));
  const secretPort = (secretServer.address() as { port: number }).port;

  const appServer = http.createServer((req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath === "/index.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          v: 5,
          entries: {
            "sec--csp-redirect": { id: "sec--csp-redirect", title: "Security", name: "CSP & Redirect", type: "story" },
          },
        }),
      );
      return;
    }
    if (reqPath === "/redir-ssrf") {
      res.writeHead(302, { Location: `http://127.0.0.1:${secretPort}/leak` });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline';",
    });
    res.end(`<!DOCTYPE html><html lang="en"><head>
      <meta charset="utf-8"><title>Redirect & WebRTC Test</title>
      <link rel="preconnect" href="http://127.0.0.1:${secretPort}" />
      <style>button:focus-visible { outline: 3px solid #1d4ed8; }</style>
    </head><body>
      <main>
        <button id="unnamed"></button>
        <div role="region" id="probe-status" aria-label="pending">pending</div>
      </main>
      <script>
        let rtcBlocked = false;
        let swBlocked = false;
        try { new RTCPeerConnection(); } catch { rtcBlocked = true; }
        try { new SharedWorker("/worker.js"); } catch { swBlocked = true; }
        fetch("/redir-ssrf").then(() => "redir-ok", () => "redir-blocked").then((redirRes) => {
          const el = document.getElementById("probe-status");
          el.setAttribute("aria-label", redirRes + ":" + rtcBlocked + ":" + swBlocked);
        });
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  const appPort = (appServer.address() as { port: number }).port;

  try {
    const cap = await runCapture({
      storybook: `http://127.0.0.1:${appPort}`,
      withAxe: true,
    });
    const target = cap.targets[0]!;
    assert.equal(target.completeness, "complete");
    assert.equal(secretHits.length, 0, "Neither 302 redirect nor link preconnect may hit unallowed port");

    const statusNode = target.axNodes.find((n) => n.role === "region");
    assert.equal(statusNode?.name, "redir-blocked:true:true");
    assert.ok((target.axeViolations ?? []).some((v) => v.ruleId === "button-name"));
    assert.ok(
      (target.blockedRequests ?? []).some((u) => u.includes(`:${secretPort}/leak`)),
      "Blocked 302 redirect target must be recorded in blockedRequests telemetry",
    );
  } finally {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => secretServer.close(() => resolve()));
  }
});

test("Stage 4A pre-pilot security hardening: strict allow-hosts port pinning, non-loopback WS blocking, IPv4-first proxy connect fallback, and CLI flag validation", async () => {
  // 1. Bare --allow-hosts must pin :443 on https targets (never bare wildcard host) & disable WS on remote targets
  const remoteHosts = buildAllowedHosts(
    new URL("https://primer.style/react/storybook/"),
    ["primer.style", "assets.example:8443"],
  );
  assert.equal(remoteHosts.origins.has("primer.style:443"), true);
  assert.equal(remoteHosts.origins.has("assets.example:8443"), true);
  assert.equal(remoteHosts.origins.has("primer.style"), false, "Must never insert bare portless hostname");
  assert.equal(remoteHosts.allowLoopback, false);
  assert.equal(remoteHosts.allowWebSockets, false);

  const localHosts = buildAllowedHosts(new URL("http://127.0.0.1:6006/"), ["[0:0:0:0:0:0:0:1]:8080"]);
  assert.equal(localHosts.origins.has("[::1]:8080"), true);
  assert.equal(localHosts.allowLoopback, true);

  // 2. CLI unknown flag typo protection, strict boolean/value flag enforcement & --profile validation
  assert.throws(() => parseArgs(["diff", "--allow-host", "primer.style"]), /Unknown CLI flag/);
  assert.throws(() => parseArgs(["diff", "--base", "a", "--head", "b", "--fail-on-reliable", "true"]), /Boolean flag/);
  assert.throws(() => parseArgs(["diff", "--base", "a", "--head", "b", "--with-axe", "false"]), /Boolean flag/);
  assert.throws(() => parseArgs(["diff", "--base"]), /requires a value/);
  assert.throws(() => parseArgs(["diff", "--base", "--head", "b"]), /requires a value/);
  assert.deepEqual(parseArgs(["--help"]), { command: "help", flags: {} });
  assert.equal(parseArgs(["diff", "--base", "https://a.test", "--head", "https://b.test", "--urls"]).flags["urls"], true);
  assert.equal(parseArgs(["capture", "--urls", "https://a.test", "--out", "cap.json"]).flags["urls"], "https://a.test");
  assert.throws(() => parseDiffProfile("invalid"), /Invalid --profile/);
  assert.equal(parseDiffProfile("tiered"), "tiered");
  assert.equal(parseDiffProfile("strict"), "strict");
  assert.equal(parseDiffProfile(undefined), "tiered");

  // 3. IPv4-first sorting in resolveAndValidateIps
  const sortedIps = await resolveAndValidateIps("dualstack.example", false, async () => [
    { address: "2606:2800:220:1::248", family: 6 },
    { address: "93.184.216.34", family: 4 },
  ]);
  assert.deepEqual(sortedIps, ["93.184.216.34", "2606:2800:220:1::248"]);

  // 4. Proxy CONNECT enforces port pinning and tunnels allowed loopback ports cleanly
  const echoServer = net.createServer((sock) => {
    sock.write("PINNED_OK");
    sock.end();
  });
  await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", resolve));
  const echoPort = (echoServer.address() as { port: number }).port;
  const proxy = await startEgressPinningProxy(new Set([`127.0.0.1:${echoPort}`]), true);
  try {
    const proxyUrl = new URL(proxy.url);
    const blockedStatus = await new Promise<string>((resolve, reject) => {
      const s = net.connect(Number(proxyUrl.port), "127.0.0.1", () => {
        s.write("CONNECT 127.0.0.1:65500 HTTP/1.1\r\nHost: 127.0.0.1:65500\r\n\r\n");
      });
      let data = "";
      s.on("data", (d) => (data += d.toString("utf8")));
      s.on("end", () => resolve(data));
      s.on("error", reject);
    });
    assert.ok(blockedStatus.includes("403 Forbidden"));

    const allowedResult = await new Promise<string>((resolve, reject) => {
      const s = net.connect(Number(proxyUrl.port), "127.0.0.1", () => {
        s.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      });
      let data = "";
      s.on("data", (d) => (data += d.toString("utf8")));
      s.on("end", () => resolve(data));
      s.on("error", reject);
    });
    assert.ok(allowedResult.includes("200 Connection Established"));
    assert.ok(allowedResult.includes("PINNED_OK"));
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => echoServer.close(() => resolve()));
  }
});
