#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { runCapture } from "./capture/index.js";
import {
  MAX_MAX_TAB_STEPS,
  MAX_CAPTURE_TARGETS,
  MAX_TARGET_TIMEOUT_MS,
  MIN_MAX_TAB_STEPS,
  MIN_TARGET_TIMEOUT_MS,
} from "./capture/sharedConstants.js";
import { diffCaptures, hasUsableCapture } from "./diff/index.js";
import { noUsableComparison } from "./report/status.js";
import { renderHtmlReport } from "./report/html.js";
import { renderMarkdownReport } from "./report/markdown.js";
import { parseSourceMap, renderSarifReport } from "./report/sarif.js";
import { sourcePath } from "./sourcePath.js";
import type { CaptureArtifact, DiffProfile, DiffResult, TargetCapture } from "./types.js";

const BOOLEAN_CLI_FLAGS = new Set([
  "help",
  "with-axe",
  "no-step-summary",
  "no-asset-cache",
  "fail-on-reliable",
]);

const VALUE_CLI_FLAGS = new Set([
  "storybook",
  "urls",
  "out",
  "format",
  "sarif-map",
  "base",
  "head",
  "filter",
  "allow-hosts",
  "target-timeout-ms",
  "max-tab-steps",
  "executable-path",
  "markdown",
  "html",
  "json",
  "profile",
]);

export function parseArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } {
  const [rawCommand = "help", ...rest] = argv;
  const command = rawCommand === "--help" || rawCommand === "-h" ? "help" : rawCommand;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token !== "-h" && !token.startsWith("--")) {
      throw new Error(`Unexpected positional argument "${token}". Use --flag <value> syntax.`);
    }
    const key = token === "-h" ? "help" : token.slice(2);
    const isBooleanFlag = BOOLEAN_CLI_FLAGS.has(key) || (key === "urls" && command === "diff");
    const isValueFlag = VALUE_CLI_FLAGS.has(key) && !isBooleanFlag;

    if (!isBooleanFlag && !isValueFlag) {
      throw new Error(`Unknown CLI flag "--${key}". Run "axdrift help" for valid flags.`);
    }
    if (Object.hasOwn(flags, key)) throw new Error(`Duplicate flag "--${key}".`);
    if ((command === "diff" && key === "storybook") ||
        (command === "capture" && ["base", "head", "markdown", "html", "json", "profile", "format", "sarif-map", "fail-on-reliable", "no-step-summary"].includes(key))) {
      throw new Error(`Flag "--${key}" does not apply to ${command}.`);
    }

    const next = rest[i + 1];
    if (isBooleanFlag) {
      if (next !== undefined && next !== "-h" && !next.startsWith("--")) {
        throw new Error(`Boolean flag "--${key}" does not take a value ("${next}").`);
      }
      flags[key] = true;
      continue;
    }

    if (!next?.trim() || next === "-h" || next.startsWith("--")) {
      throw new Error(`Flag "--${key}" requires a value.`);
    }
    flags[key] = next;
    i++;
  }
  if (flags["urls"] && (flags["storybook"] || flags["filter"])) {
    throw new Error("--urls cannot be combined with --storybook or --filter.");
  }
  if (command === "diff") {
    if (flags.format !== undefined && flags.format !== "sarif" && flags.format !== "markdown") {
      throw new Error("Expected --format sarif or --format markdown.");
    }
    if ((flags.out || flags["sarif-map"]) && flags.format !== "sarif") {
      throw new Error("On diff, --out and --sarif-map require --format sarif.");
    }
    const paths = ["out", "html", "json", "markdown"].map(key => strFlag(flags, key))
      .filter((file): file is string => !!file).map(file => path.resolve(file));
    if (new Set(paths).size !== paths.length) throw new Error("Choose separate report output paths.");
  }
  if (flags["fail-on-reliable"] && parseDiffProfile(strFlag(flags, "profile")) === "strict") {
    throw new Error("--fail-on-reliable requires the tiered profile.");
  }
  return { command, flags };
}

export function parseDiffProfile(raw: string | undefined): DiffProfile {
  if (raw === undefined) return "tiered";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "strict" || normalized === "tiered") {
    return normalized;
  }
  throw new Error(`Invalid --profile "${raw}": expected "strict" or "tiered".`);
}

export function computeDiffExitCode(
  result: DiffResult,
  options: { profile: DiffProfile; failOnReliable: boolean },
): number {
  if (noUsableComparison(result)) return 2;
  if (options.profile === "strict" || options.failOnReliable) {
    return result.summary.blockingCount > 0 ? 1 : 0;
  }
  return 0;
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === "string" ? val : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true;
}

export function parseMaxTabSteps(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --max-tab-steps "${raw}": must be an integer between ${MIN_MAX_TAB_STEPS} and ${MAX_MAX_TAB_STEPS}.`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n) || n < MIN_MAX_TAB_STEPS || n > MAX_MAX_TAB_STEPS) {
    throw new Error(`Invalid --max-tab-steps ${n}: must be between ${MIN_MAX_TAB_STEPS} and ${MAX_MAX_TAB_STEPS}.`);
  }
  return n;
}

export function parseTargetTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --target-timeout-ms "${raw}": must be an integer between ${MIN_TARGET_TIMEOUT_MS} and ${MAX_TARGET_TIMEOUT_MS}.`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n) || n < MIN_TARGET_TIMEOUT_MS || n > MAX_TARGET_TIMEOUT_MS) {
    throw new Error(`Invalid --target-timeout-ms ${n}: must be between ${MIN_TARGET_TIMEOUT_MS} and ${MAX_TARGET_TIMEOUT_MS}.`);
  }
  return n;
}

const MAX_ARTIFACT_FILE_BYTES = 50 * 1024 * 1024;
const MAX_NODES_PER_TARGET = 2000;
const FOCUS_CLASSES = new Set(["strong", "weak", "none", "caret_only", "inconclusive", "unmeasured"]);
const CYCLE_KINDS = new Set(["none", "normal_wrap", "modal_containment", "composite_widget", "unintentional_trap", "ambiguous"]);
const METRIC_FIELDS = [
  "cropWidth", "cropHeight", "totalPixels", "changedPixels", "perimeterChangedPixels",
  "interiorChangedPixels", "ambientChangedPixels", "maxContrastRatio", "p75ContrastRatio", "p90ContrastRatio",
];
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_KEY_SCAN_NODES = 1_000_000;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertNoDangerousKeys(root: unknown, label: string): void {
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    if (++visited > MAX_KEY_SCAN_NODES) {
      throw new Error(`Invalid ${label}: object structure exceeds safe inspection budget.`);
    }
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) {
        const item = cur[i];
        if (item && typeof item === "object") stack.push(item);
      }
      continue;
    }
    for (const key of Object.keys(cur)) {
      if (DANGEROUS_KEYS.has(key)) {
        throw new Error(`Invalid ${label}: forbidden property key "${key}".`);
      }
      const val = (cur as Record<string, unknown>)[key];
      if (val && typeof val === "object") stack.push(val);
    }
  }
}

function isFiniteBounds(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  return (
    typeof v["x"] === "number" &&
    Number.isFinite(v["x"]) &&
    typeof v["y"] === "number" &&
    Number.isFinite(v["y"]) &&
    typeof v["width"] === "number" &&
    Number.isFinite(v["width"]) &&
    v["width"] >= 0 &&
    typeof v["height"] === "number" &&
    Number.isFinite(v["height"]) && v["height"] >= 0
  );
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function validateClickableShape(el: unknown, label: string): void {
  if (!isPlainObject(el)) {
    throw new Error(`Invalid ${label}: clickable element must be an object.`);
  }
  if (
    typeof el["signature"] !== "string" ||
    typeof el["tagName"] !== "string" ||
    typeof el["role"] !== "string" ||
    typeof el["name"] !== "string" ||
    typeof el["domSelectorHint"] !== "string" ||
    typeof el["reason"] !== "string" ||
    !isFiniteBounds(el["bounds"]) ||
    !isStringArray(el["landmarkPath"])
  ) {
    throw new Error(`Invalid ${label}: clickable element is missing required string/bounds/landmark fields.`);
  }
}

const ALLOWED_RENDER_STATUSES = new Set([
  "rendered",
  "rendered_no_semantic_ax",
  "render_failed",
  "incomplete",
]);

function validateRenderStateShape(rs: unknown, label: string): void {
  if (!isPlainObject(rs)) {
    throw new Error(`Invalid ${label}: renderState must be an object when present.`);
  }
  if (
    typeof rs["status"] !== "string" ||
    !ALLOWED_RENDER_STATUSES.has(rs["status"]) ||
    typeof rs["rootPopulated"] !== "boolean" ||
    typeof rs["rawAxNodeCount"] !== "number" ||
    !Number.isFinite(rs["rawAxNodeCount"]) ||
    typeof rs["visibleTextLength"] !== "number" ||
    !Number.isFinite(rs["visibleTextLength"]) ||
    typeof rs["domElementCount"] !== "number" ||
    !Number.isFinite(rs["domElementCount"]) ||
    (rs["httpStatus"] !== undefined &&
      (typeof rs["httpStatus"] !== "number" || !Number.isFinite(rs["httpStatus"])))
  ) {
    throw new Error(`Invalid ${label}: renderState contains malformed fields.`);
  }
}

export function validateCaptureArtifact(raw: unknown, sourceLabel = "capture artifact"): CaptureArtifact {
  if (!isPlainObject(raw)) {
    throw new Error(`Malformed ${sourceLabel}: expected a JSON object.`);
  }
  assertNoDangerousKeys(raw, sourceLabel);
  if (raw["schemaVersion"] !== "0.2") {
    throw new Error(`Invalid ${sourceLabel}: unsupported schemaVersion "${String(raw["schemaVersion"])}".`);
  }
  if (!Array.isArray(raw["targets"])) {
    throw new Error(`Invalid ${sourceLabel}: "targets" must be an array.`);
  }
  if (raw["targets"].length > MAX_CAPTURE_TARGETS) throw new Error(`Too many targets in ${sourceLabel}.`);
  const seenTargets = new Set<string>();
  for (let i = 0; i < raw["targets"].length; i++) {
    const tObj = raw["targets"][i];
    if (!isPlainObject(tObj)) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}] must be an object.`);
    }
    if (typeof tObj["id"] !== "string" || !tObj["id"].trim()) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}].id must be a non-empty string.`);
    }
    if (seenTargets.has(tObj["id"])) throw new Error(`Duplicate target ID in ${sourceLabel}.`);
    seenTargets.add(tObj["id"]);
    if (tObj["sourcePath"] !== undefined && !sourcePath(tObj["sourcePath"])) {
      throw new Error("Invalid repository-relative source path.");
    }
    if (tObj["completeness"] !== "complete" && tObj["completeness"] !== "incomplete") {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}].completeness must be "complete" or "incomplete".`);
    }
    if (
      !isStringArray(tObj["incompleteReasons"]) ||
      !Array.isArray(tObj["axNodes"]) ||
      !Array.isArray(tObj["clickables"]) ||
      !isStringArray(tObj["errors"])
    ) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}] has invalid array fields.`);
    }
    if (tObj["axNodes"].length > MAX_NODES_PER_TARGET || tObj["clickables"].length > MAX_NODES_PER_TARGET) {
      throw new Error(`Too many nodes in ${sourceLabel} (limit ${MAX_NODES_PER_TARGET} per target).`);
    }
    const nodeIds = new Set<string>();
    for (const node of tObj["axNodes"]) {
      if (
        !isPlainObject(node) ||
        typeof node["id"] !== "string" || !node["id"].trim() || nodeIds.has(node["id"]) ||
        typeof node["role"] !== "string" ||
        typeof node["name"] !== "string" ||
        typeof node["structuralPath"] !== "string" ||
        typeof node["containerKey"] !== "string" ||
        typeof node["domSelectorHint"] !== "string" ||
        typeof node["isInteractive"] !== "boolean" ||
        typeof node["isTextInput"] !== "boolean" ||
        typeof node["isFocusable"] !== "boolean" ||
        (node["nativeDisabled"] !== undefined && typeof node["nativeDisabled"] !== "boolean") ||
        (node["ariaDisabled"] !== undefined && typeof node["ariaDisabled"] !== "boolean") ||
        (node["labelledByPresent"] !== undefined && typeof node["labelledByPresent"] !== "boolean") ||
        (node["disabled"] !== undefined && typeof node["disabled"] !== "boolean") ||
        (node["modal"] !== undefined && typeof node["modal"] !== "boolean") ||
        (node["nameSource"] !== undefined && typeof node["nameSource"] !== "string") ||
        (node["describedByText"] !== undefined && typeof node["describedByText"] !== "string") ||
        (node["testId"] !== undefined && typeof node["testId"] !== "string") ||
        (node["stableId"] !== undefined && typeof node["stableId"] !== "string") ||
        (node["liveRegion"] !== undefined && typeof node["liveRegion"] !== "string") ||
        (node["inCompositeWidget"] !== undefined && typeof node["inCompositeWidget"] !== "string") ||
        (node["headingLevel"] !== undefined &&
          (typeof node["headingLevel"] !== "number" || !Number.isFinite(node["headingLevel"]))) ||
        (node["tabIndex"] !== undefined &&
          (typeof node["tabIndex"] !== "number" || !Number.isFinite(node["tabIndex"]))) ||
        (node["bounds"] !== undefined && !isFiniteBounds(node["bounds"])) ||
        !isStringArray(node["landmarkPath"])
      ) {
        throw new Error(`Invalid ${sourceLabel}: targets[${i}].axNodes contains malformed node.`);
      }
      nodeIds.add(node["id"]);
    }
    for (const cl of tObj["clickables"]) {
      validateClickableShape(cl, `${sourceLabel}: targets[${i}].clickables`);
    }
    if (tObj["renderState"] !== undefined) {
      validateRenderStateShape(tObj["renderState"], `${sourceLabel}: targets[${i}].renderState`);
    }
    if (tObj["blockedRequests"] !== undefined && !isStringArray(tObj["blockedRequests"])) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}].blockedRequests must be a string array when present.`);
    }
    if (tObj["pageErrors"] !== undefined && !isStringArray(tObj["pageErrors"])) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}].pageErrors must be a string array when present.`);
    }
    if (tObj["axeViolations"] !== undefined) {
      if (!Array.isArray(tObj["axeViolations"]) || tObj["axeViolations"].length > MAX_NODES_PER_TARGET) {
        throw new Error(`Invalid ${sourceLabel}: targets[${i}].axeViolations must be an array when present.`);
      }
      for (const av of tObj["axeViolations"]) {
        if (
          !isPlainObject(av) ||
          typeof av["ruleId"] !== "string" ||
          (av["impact"] !== "serious" && av["impact"] !== "critical") ||
          typeof av["description"] !== "string" ||
          typeof av["htmlSnippet"] !== "string" ||
          (av["semanticTarget"] !== undefined &&
            (typeof av["semanticTarget"] !== "string" || !av["semanticTarget"].length || av["semanticTarget"].length > 2048)) ||
          typeof av["targetSignature"] !== "string"
        ) {
          throw new Error(`Invalid ${sourceLabel}: targets[${i}].axeViolations contains malformed entry.`);
        }
      }
    }
    const kbObj = tObj["keyboard"];
    if (!isPlainObject(kbObj)) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}].keyboard must be an object.`);
    }
    if (
      !Array.isArray(kbObj["stops"]) ||
      !Array.isArray(kbObj["openDialogs"]) ||
      !Array.isArray(kbObj["unreachableClickables"]) ||
      typeof kbObj["traversalTruncated"] !== "boolean" ||
      typeof kbObj["maxTabSteps"] !== "number" ||
      !Number.isSafeInteger(kbObj["maxTabSteps"]) ||
      kbObj["maxTabSteps"] < MIN_MAX_TAB_STEPS || kbObj["maxTabSteps"] > MAX_MAX_TAB_STEPS ||
      kbObj["stops"].length > MAX_MAX_TAB_STEPS || kbObj["openDialogs"].length > MAX_NODES_PER_TARGET ||
      kbObj["unreachableClickables"].length > MAX_NODES_PER_TARGET ||
      (kbObj["totalTabbableCount"] !== undefined &&
        (typeof kbObj["totalTabbableCount"] !== "number" || !Number.isFinite(kbObj["totalTabbableCount"]))) ||
      (kbObj["unvisitedTabbableCount"] !== undefined &&
        (typeof kbObj["unvisitedTabbableCount"] !== "number" || !Number.isFinite(kbObj["unvisitedTabbableCount"]))) ||
      (kbObj["cycleDetected"] !== undefined && typeof kbObj["cycleDetected"] !== "boolean") ||
      (kbObj["cycleKind"] !== undefined && (typeof kbObj["cycleKind"] !== "string" || !CYCLE_KINDS.has(kbObj["cycleKind"])))
    ) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}].keyboard is missing required fields.`);
    }
    if ((tObj["completeness"] === "complete" && (tObj["errors"].length || tObj["incompleteReasons"].length)) ||
        kbObj["traversalTruncated"] !== tObj["incompleteReasons"].includes("traversal_truncated")) {
      throw new Error(`Invalid ${sourceLabel}: targets[${i}] has inconsistent capture completeness.`);
    }
    if (kbObj["trapDetails"] !== undefined) {
      const td = kbObj["trapDetails"];
      if (
        !isPlainObject(td) ||
        typeof td["reason"] !== "string" ||
        !isStringArray(td["cycleSignatures"]) ||
        typeof td["cycleStartStep"] !== "number" ||
        !Number.isFinite(td["cycleStartStep"]) ||
        typeof td["cycleLength"] !== "number" ||
        !Number.isFinite(td["cycleLength"]) ||
        typeof td["totalTabbableCount"] !== "number" ||
        !Number.isFinite(td["totalTabbableCount"]) ||
        typeof td["escapedViaShiftTab"] !== "boolean" ||
        typeof td["escapedViaEscape"] !== "boolean"
      ) {
        throw new Error(`Invalid ${sourceLabel}: targets[${i}].keyboard.trapDetails is malformed.`);
      }
    }
    for (const st of kbObj["stops"]) {
      if (
        !isPlainObject(st) ||
        typeof st["step"] !== "number" ||
        !Number.isFinite(st["step"]) ||
        typeof st["signature"] !== "string" ||
        typeof st["role"] !== "string" ||
        typeof st["name"] !== "string" ||
        typeof st["tagName"] !== "string" ||
        typeof st["domSelectorHint"] !== "string" ||
        typeof st["isTextInput"] !== "boolean" ||
        (st["bounds"] !== undefined && !isFiniteBounds(st["bounds"])) ||
        !isStringArray(st["landmarkPath"]) ||
        (st["backdropDismissalContext"] !== undefined &&
          st["backdropDismissalContext"] !== "confirmed_sr_sentinel" &&
          st["backdropDismissalContext"] !== "uncertain_overlay_control") ||
        (st["occlusion"] !== undefined &&
          st["occlusion"] !== "none" &&
          st["occlusion"] !== "partial" &&
          st["occlusion"] !== "full") ||
        (st["occludingSelector"] !== undefined && typeof st["occludingSelector"] !== "string") ||
        (st["occlusionUncertain"] !== undefined && typeof st["occlusionUncertain"] !== "boolean") ||
        (st["outsideActiveModal"] !== undefined && typeof st["outsideActiveModal"] !== "boolean") ||
        (st["inModal"] !== undefined && typeof st["inModal"] !== "boolean") ||
        (st["inCompositeWidget"] !== undefined && typeof st["inCompositeWidget"] !== "string") ||
        (st["testId"] !== undefined && typeof st["testId"] !== "string") ||
        (st["stableId"] !== undefined && typeof st["stableId"] !== "string") ||
        !isPlainObject(st["focusMetrics"]) ||
        typeof st["focusMetrics"]["classification"] !== "string" ||
        !FOCUS_CLASSES.has(st["focusMetrics"]["classification"]) ||
        (st["focusMetrics"]["styleChanged"] !== undefined &&
          typeof st["focusMetrics"]["styleChanged"] !== "boolean") ||
        (st["focusMetrics"]["focusedPngBase64"] !== undefined &&
          typeof st["focusMetrics"]["focusedPngBase64"] !== "string") ||
        (st["focusMetrics"]["unfocusedPngBase64"] !== undefined &&
          typeof st["focusMetrics"]["unfocusedPngBase64"] !== "string") ||
        (st["focusMetrics"]["changedProperties"] !== undefined &&
          !isStringArray(st["focusMetrics"]["changedProperties"]))
      ) {
        throw new Error(`Invalid ${sourceLabel}: targets[${i}].keyboard.stops contains malformed stop.`);
      }
      const metrics = st["focusMetrics"];
      for (const key of METRIC_FIELDS) {
        const metric = metrics[key];
        if (metric !== undefined && (typeof metric !== "number" || !Number.isFinite(metric) || metric < 0)) {
          throw new Error(`Invalid ${sourceLabel}: targets[${i}] has invalid focus metric ${key}.`);
        }
      }
    }
    const arrows = kbObj["arrows"];
    if (arrows !== undefined) {
      if (!Array.isArray(arrows) || arrows.length > 24) throw new Error("Invalid arrow check count.");
      for (const a of arrows) {
        if (!isPlainObject(a) || typeof a["role"] !== "string" ||
            !["tablist", "menu", "listbox", "radiogroup"].includes(a["role"]) ||
            typeof a["widget"] !== "string" || !a["widget"].trim() || a["widget"].length > 256 ||
            (a["key"] !== "ArrowRight" && a["key"] !== "ArrowDown") ||
            typeof a["itemCount"] !== "number" || !Number.isInteger(a["itemCount"]) ||
            a["itemCount"] < 2 || a["itemCount"] > 25_000) throw new Error("Invalid arrow navigation check.");
        for (const pos of [a["from"], a["to"]]) {
          if (pos !== null && (typeof pos !== "number" || !Number.isInteger(pos) ||
              pos < -1 || pos >= a["itemCount"])) throw new Error("Invalid arrow navigation position.");
        }
      }
    }
    for (const dlg of kbObj["openDialogs"]) {
      if (
        !isPlainObject(dlg) ||
        typeof dlg["selectorHint"] !== "string" ||
        typeof dlg["name"] !== "string" ||
        typeof dlg["isModal"] !== "boolean" ||
        typeof dlg["hasCloseButton"] !== "boolean" ||
        typeof dlg["tabContained"] !== "boolean" ||
        typeof dlg["escapeDismissedOrExited"] !== "boolean"
      ) {
        throw new Error(`Invalid ${sourceLabel}: targets[${i}].keyboard.openDialogs contains malformed dialog.`);
      }
    }
    for (const uc of kbObj["unreachableClickables"]) {
      validateClickableShape(uc, `${sourceLabel}: targets[${i}].keyboard.unreachableClickables`);
    }
  }
  if (raw["cacheStats"] !== undefined) {
    const cs = raw["cacheStats"];
    if (
      !isPlainObject(cs) ||
      typeof cs["enabled"] !== "boolean" ||
      typeof cs["hits"] !== "number" ||
      !Number.isFinite(cs["hits"]) ||
      typeof cs["revalidatedHits"] !== "number" ||
      !Number.isFinite(cs["revalidatedHits"]) ||
      typeof cs["misses"] !== "number" ||
      !Number.isFinite(cs["misses"]) ||
      typeof cs["stores"] !== "number" ||
      !Number.isFinite(cs["stores"]) ||
      typeof cs["bypasses"] !== "number" ||
      !Number.isFinite(cs["bypasses"]) ||
      typeof cs["evictions"] !== "number" ||
      !Number.isFinite(cs["evictions"]) ||
      typeof cs["bytesSaved"] !== "number" ||
      !Number.isFinite(cs["bytesSaved"])
    ) {
      throw new Error(`Invalid ${sourceLabel}: cacheStats contains malformed fields.`);
    }
  }
  return raw as unknown as CaptureArtifact;
}

function parseList(value: string, label: string): string[] {
  const entries = value.split(",").map(s => s.trim());
  if (entries.some(entry => !entry)) throw new Error(`Empty entry in ${label}.`);
  return entries;
}

function singleLine(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/g, " ")
    .replaceAll("##[", "# #[").slice(0, 2048);
}

function warnIncomplete(target: TargetCapture, index: number, total: number): void {
  if (target.completeness === "complete") return;
  const reason = singleLine(target.incompleteReasons.join(", ") || "insufficient evidence");
  const id = singleLine(target.id.split(/[?#]/, 1)[0]).slice(0, 160);
  console.error(`axdrift warning [${index + 1}/${total}] ${id} incomplete (${reason}).`);
}

async function resolveCaptureInput(
  input: string,
  opts: {
    mode: "storybook" | "urls";
    filter?: string;
    withAxe?: boolean;
    executablePath?: string;
    maxTabSteps?: number;
    allowHosts?: string[];
    targetTimeoutMs?: number;
    enableStaticAssetCache?: boolean;
  },
): Promise<CaptureArtifact> {
  if (!/^https?:\/\//i.test(input.trim()) && input.toLowerCase().endsWith(".json")) {
    if (!fs.existsSync(input)) {
      throw new Error(`Capture file not found: ${input}`);
    }
    const stat = fs.statSync(input);
    if (!stat.isFile()) throw new Error("Capture input must be a regular file.");
    if (stat.size > MAX_ARTIFACT_FILE_BYTES) {
      throw new Error(`Capture file exceeds ${MAX_ARTIFACT_FILE_BYTES} byte limit: ${input}`);
    }
    if (opts.filter) throw new Error("--filter applies only to live Storybook inputs.");
    const parsed = JSON.parse(fs.readFileSync(input, "utf8")) as unknown;
    const artifact = validateCaptureArtifact(parsed, input);
    if (typeof artifact.capturedAt !== "string" || !Number.isFinite(Date.parse(artifact.capturedAt)) ||
        !["urls", "storybook"].includes(artifact.sourceType)) {
      throw new Error("Invalid capture metadata. Expected capturedAt and sourceType.");
    }
    if (opts.withAxe && artifact.targets.some(t => hasUsableCapture(t) && !t.axeViolations)) {
      throw new Error("--with-axe requires stored captures made with --with-axe.");
    }
    return artifact;
  }
  if (opts.mode === "storybook") {
    return runCapture({
      storybook: input,
      onTargetCaptured: warnIncomplete,
      filter: opts.filter,
      withAxe: opts.withAxe,
      executablePath: opts.executablePath,
      maxTabSteps: opts.maxTabSteps,
      allowHosts: opts.allowHosts,
      targetTimeoutMs: opts.targetTimeoutMs,
      enableStaticAssetCache: opts.enableStaticAssetCache,
    });
  }
  return runCapture({
    urls: parseList(input, "URLs"),
    onTargetCaptured: warnIncomplete,
    withAxe: opts.withAxe,
    executablePath: opts.executablePath,
    maxTabSteps: opts.maxTabSteps,
    allowHosts: opts.allowHosts,
    targetTimeoutMs: opts.targetTimeoutMs,
    enableStaticAssetCache: opts.enableStaticAssetCache,
  });
}

function writeOut(filePath: string | undefined, content: string): void {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === "help" || boolFlag(flags, "help")) {
    console.log(
      [
        "axdrift — compare two builds for accessibility regressions",
        "",
        "Commands:",
        "  axdrift capture (--storybook <dir|url> | --urls <u1,u2>) --out <capture.json> [--filter <regex>] [--allow-hosts <h1,h2>] [--target-timeout-ms <ms>] [--with-axe] [--max-tab-steps <n>] [--no-asset-cache]",
        "  axdrift diff --base <dir|url|capture.json> --head <dir|url|capture.json> [--urls] [--filter <regex>] [--allow-hosts <h1,h2>] [--target-timeout-ms <ms>] [--with-axe] [--max-tab-steps <n>] [--no-asset-cache] [--profile <tiered|strict>] [--fail-on-reliable] [--markdown <file>] [--html <file>] [--json <file>]",
        "",
        "SARIF: add --format sarif [--out results.sarif] [--sarif-map locations.json] to diff.",
        "  Without --out, SARIF is written to stdout. Supply repository paths and lines for inline annotations.",
        "",
        "Defaults:",
        "  diff is advisory-first. Use --fail-on-reliable to exit 1 on reliable blockers, or --profile strict for all raw blockers.",
        "  Exit 2 means an input or runtime error, or no usable comparisons. Inspect incomplete results even on exit 0.",
        "  Use --executable-path <path> for a trusted Chromium executable. Use --no-step-summary to disable GitHub summaries.",
      ].join("\n"),
    );
    return;
  }

  const maxTabSteps = parseMaxTabSteps(strFlag(flags, "max-tab-steps"));
  const targetTimeoutMs = parseTargetTimeoutMs(strFlag(flags, "target-timeout-ms"));
  const allowHostsRaw = strFlag(flags, "allow-hosts");
  const allowHosts = allowHostsRaw
    ? parseList(allowHostsRaw, "--allow-hosts")
    : undefined;

  if (command === "capture") {
    const storybook = strFlag(flags, "storybook");
    const urlsRaw = strFlag(flags, "urls");
    const out = strFlag(flags, "out");
    if (!out) {
      throw new Error("capture requires --out <file.json>");
    }
    const artifact = await runCapture({
      storybook,
      onTargetCaptured: warnIncomplete,
      urls: urlsRaw ? parseList(urlsRaw, "--urls") : undefined,
      filter: strFlag(flags, "filter"),
      withAxe: boolFlag(flags, "with-axe"),
      executablePath: strFlag(flags, "executable-path"),
      maxTabSteps,
      allowHosts,
      targetTimeoutMs,
      enableStaticAssetCache: !boolFlag(flags, "no-asset-cache"),
    });
    writeOut(out, JSON.stringify(artifact, null, 2));
    const incomplete = artifact.targets.filter(t => t.completeness === "incomplete").length;
    console.log(`Captured ${artifact.targets.length} target(s), ${incomplete} incomplete -> ${singleLine(out)}`);
    if (!artifact.targets.some(hasUsableCapture)) {
      console.error("No usable targets. Inspect the saved capture errors and incomplete reasons.");
      process.exitCode = 2;
    }
    return;
  }

  if (command === "diff") {
    const baseInput = strFlag(flags, "base");
    const headInput = strFlag(flags, "head");
    const profile = parseDiffProfile(strFlag(flags, "profile"));
    const failOnReliable = boolFlag(flags, "fail-on-reliable");
    if (!baseInput || !headInput) {
      throw new Error("diff requires --base <dir|url|json> and --head <dir|url|json>");
    }
    const mode = boolFlag(flags, "urls") ? "urls" : "storybook";
    const opts = {
      mode,
      filter: strFlag(flags, "filter"),
      withAxe: boolFlag(flags, "with-axe"),
      executablePath: strFlag(flags, "executable-path"),
      maxTabSteps,
      allowHosts,
      targetTimeoutMs,
      enableStaticAssetCache: !boolFlag(flags, "no-asset-cache"),
    } as const;

    const mapFile = strFlag(flags, "sarif-map");
    if (mapFile) {
      const stat = fs.statSync(mapFile);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("Expected a regular SARIF map up to 2 MiB.");
    }
    const sources = parseSourceMap(mapFile ? JSON.parse(fs.readFileSync(mapFile, "utf8")) : {});
    const baseArtifact = await resolveCaptureInput(baseInput, opts);
    const headArtifact = await resolveCaptureInput(headInput, opts);
    if (baseArtifact.sourceType !== headArtifact.sourceType) {
      throw new Error("Base and head must both be Storybook captures or both be URL captures.");
    }
    const result = diffCaptures(baseArtifact, headArtifact, { profile, comparedAt: new Date().toISOString() });

    const md = renderMarkdownReport(result, { failOnReliable });
    if (flags.format === "sarif") {
      for (const target of headArtifact.targets) {
        if (target.sourcePath && !sources.has(target.id)) sources.set(target.id, { path: target.sourcePath });
      }
      const unmapped = result.findings.filter(f => !sources.get(f.targetId)?.line).length;
      if (unmapped) console.error(`axdrift warning: ${unmapped} finding(s) lack a source line. Use --sarif-map for inline annotations.`);
      const sarif = renderSarifReport(result, { sources, failOnReliable });
      const output = strFlag(flags, "out");
      if (output) writeOut(output, sarif + "\n");
      else console.log(sarif);
    } else {
      console.log(md);
    }

    writeOut(strFlag(flags, "markdown"), md);
    const stepSummaryPath = process.env["GITHUB_STEP_SUMMARY"];
    if (stepSummaryPath && !boolFlag(flags, "no-step-summary")) {
      fs.appendFileSync(stepSummaryPath, md + "\n", "utf8");
    }
    if (strFlag(flags, "html")) {
      writeOut(strFlag(flags, "html"), renderHtmlReport(result, { failOnReliable }));
    }
    if (strFlag(flags, "json")) {
      writeOut(strFlag(flags, "json"), JSON.stringify(result, null, 2));
    }

    process.exitCode = computeDiffExitCode(result, { profile, failOnReliable });
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error("axdrift error:", singleLine(err instanceof Error ? err.message : String(err)));
    process.exitCode = 2;
  });
}
