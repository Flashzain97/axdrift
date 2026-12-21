import { MAX_ALLOWED_IMAGE_BYTES } from "../capture/sharedConstants.js";
import type { DiffFinding, DiffResult } from "../types.js";
import { noUsableComparison, reportStatus } from "./status.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_PNG_DIMENSION = 4096;
const MAX_PNG_PIXELS = 8_388_608;

function escapeHtml(value: string): string {
  return value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function validateSafePngBase64(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !BASE64_RE.test(trimmed)) {
    return undefined;
  }
  const estimatedBytes = Math.floor((trimmed.length * 3) / 4);
  if (estimatedBytes > MAX_ALLOWED_IMAGE_BYTES + 4) {
    return undefined;
  }
  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.length < 24 || decoded.length > MAX_ALLOWED_IMAGE_BYTES) {
    return undefined;
  }
  if (!decoded.subarray(0, 8).equals(PNG_MAGIC)) {
    return undefined;
  }
  // Enforce valid IHDR chunk and bounded image dimensions to reject decompression bombs
  if (decoded.subarray(12, 16).toString("ascii") !== "IHDR") {
    return undefined;
  }
  const width = decoded.readUInt32BE(16);
  const height = decoded.readUInt32BE(20);
  if (
    width === 0 ||
    height === 0 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS
  ) {
    return undefined;
  }
  return trimmed;
}

function renderCropPair(label: string, unfocused?: string, focused?: string): string {
  if (!unfocused && !focused) return "";
  const safeUnfocused = validateSafePngBase64(unfocused);
  const safeFocused = validateSafePngBase64(focused);
  return `
    <div class="crop-group">
      <div class="crop-label">${escapeHtml(label)}</div>
      <div class="crop-pair">
        ${unfocused ? (safeUnfocused ? `<div><small>Unfocused</small><img src="data:image/png;base64,${safeUnfocused}" alt="${escapeHtml(label)} unfocused" /></div>` : `<div><small>Unfocused image omitted (invalid PNG)</small></div>`) : ""}
        ${focused ? (safeFocused ? `<div><small>Focused</small><img src="data:image/png;base64,${safeFocused}" alt="${escapeHtml(label)} focused" /></div>` : `<div><small>Focused image omitted (invalid PNG)</small></div>`) : ""}
      </div>
    </div>
  `;
}

function renderFindingCard(f: DiffFinding): string {
  const crops = f.focusCrops
    ? `${renderCropPair("Base", f.focusCrops.baseUnfocused, f.focusCrops.baseFocused)}${renderCropPair("Head", f.focusCrops.headUnfocused, f.focusCrops.headFocused)}`
    : "";

  const severityClass = ["blocking", "warning", "inconclusive", "info"].includes(f.severity)
    ? f.severity
    : "info";

  const tierBadge = f.tier
    ? `<span class="badge badge-tier">${escapeHtml(f.tier.toUpperCase())}</span>`
    : "";
  const rawNote =
    f.rawSeverity && f.rawSeverity !== f.severity
      ? `<span class="badge">RAW: ${escapeHtml(f.rawSeverity.toUpperCase())}</span>`
      : "";

  return `
    <article class="card severity-${severityClass}">
      <header>
        <span class="badge">${escapeHtml(f.severity.toUpperCase())}</span>
        ${tierBadge}${rawNote}
        <code>${escapeHtml(f.ruleId)}</code>
        <span class="target">${escapeHtml(f.targetId)}</span>
      </header>
      <h2>${escapeHtml(f.summary)}</h2>
      <p>${escapeHtml(f.details)}</p>
      ${f.baseSnippet || f.headSnippet ? `<pre>Base: ${escapeHtml(f.baseSnippet ?? "n/a")}\nHead: ${escapeHtml(f.headSnippet ?? "n/a")}</pre>` : ""}
      ${crops ? `<div class="crops">${crops}</div>` : ""}
    </article>
  `;
}

export interface HtmlReportRenderOptions {
  failOnReliable?: boolean;
}

export function renderHtmlReport(
  result: DiffResult,
  options: HtmlReportRenderOptions = {},
): string {
  const cards = result.findings.map((f) => renderFindingCard(f)).join("\n");
  const statusBanner = reportStatus(result, options.failOnReliable);
  const { targetsAdded, targetsRemoved } = result.summary;
  const profileRaw = result.summary.profile ?? "strict";
  const profile = escapeHtml(profileRaw);
  const gateMode = escapeHtml(
    noUsableComparison(result) ? "evaluation error (exit 2)" : profileRaw === "strict"
      ? "strict (exit 1 on blocking)"
      : options.failOnReliable
        ? "CI gate (--fail-on-reliable)"
        : "advisory-first (exit 0)",
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none';" />
  <title>axdrift Accessibility Regression Report</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 980px; margin: 2rem auto; padding: 0 1rem; color: #111827; background: #f9fafb; }
    .status { font-weight: 700; margin-bottom: 1rem; padding: 0.6rem 1rem; border-radius: 6px; background: #fff; border: 1px solid #e5e7eb; }
    .summary { display: flex; gap: 1rem; flex-wrap: wrap; margin-bottom: 1.5rem; }
    .stat { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 0.75rem 1rem; }
    .card { background: #fff; border-left: 5px solid #9ca3af; border-radius: 6px; padding: 1rem; margin-bottom: 1rem; box-shadow: 0 1px 2px rgba(0,0,0,0.05); }
    .severity-blocking { border-left-color: #dc2626; }
    .severity-warning { border-left-color: #d97706; }
    .severity-inconclusive { border-left-color: #7c3aed; }
    .severity-info { border-left-color: #2563eb; }
    .badge { font-weight: 700; font-size: 0.75rem; padding: 2px 6px; border-radius: 4px; background: #f3f4f6; margin-right: 0.5rem; }
    .badge-tier { background: #e0e7ff; color: #3730a3; }
    .target { color: #4b5563; font-size: 0.85rem; margin-left: 0.5rem; }
    pre { background: #f3f4f6; padding: 0.6rem; border-radius: 4px; overflow-x: auto; font-size: 0.85rem; }
    .crops { display: flex; gap: 1.5rem; flex-wrap: wrap; margin-top: 0.75rem; }
    body { overflow-wrap: anywhere; }
    h2 { font-size: 1.15rem; }
    .crop-pair { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: flex-start; }
    .crop-pair img { border: 1px solid #d1d5db; display: block; max-width: min(240px, 100%); }
  </style>
</head>
<body>
  <h1>axdrift Accessibility Regression Report</h1>
  <div class="status">${escapeHtml(statusBanner)}</div>
  <div class="summary">
    <div class="stat">Profile: <strong>${profile}</strong></div>
    <div class="stat">Gate mode: <strong>${gateMode}</strong></div>
    <div class="stat">Targets: <strong>${result.summary.targetsCompared}</strong></div>
    <div class="stat">Blocking: <strong>${result.summary.blockingCount}</strong></div>
    <div class="stat">Warnings: <strong>${result.summary.warningCount}</strong></div>
    <div class="stat">Inconclusive: <strong>${result.summary.inconclusiveCount}</strong></div>
    <div class="stat">Incomplete targets: <strong>${result.summary.incompleteTargetsCount}</strong></div>
    <div class="stat">Info: <strong>${result.summary.infoCount}</strong></div>
  </div>
  ${targetsAdded.length ? `<p>Added without a match — ${targetsAdded.map(escapeHtml).join(", ")}</p>` : ""}
  ${targetsRemoved.length ? `<p>Removed without a match — ${targetsRemoved.map(escapeHtml).join(", ")}</p>` : ""}
  ${cards}
  <footer><small>Visual focus checks use pixel-contrast regression heuristics. Unchanged defects may remain. Review with a keyboard and assistive technology before drawing conclusions about WCAG conformance.</small></footer>
</body>
</html>`;
}
