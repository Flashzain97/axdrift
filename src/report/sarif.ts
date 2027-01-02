import { createHash } from "node:crypto";
import type { DiffFinding, DiffResult } from "../types.js";
import { sourcePath } from "../sourcePath.js";
import { noUsableComparison, reportStatus } from "./status.js";

export interface SarifSource {
  /** Path from the root of the repository being scanned. */
  path: string;
  /** One-based line in the proposed revision. */
  line?: number;
}

export interface SarifOptions {
  sources?: ReadonlyMap<string, SarifSource>;
  failOnReliable?: boolean;
}

export function parseSourceMap(input: unknown): Map<string, SarifSource> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected a SARIF map of target IDs to { path, line } objects.");
  }
  const sources = new Map<string, SarifSource>();
  for (const [key, value] of Object.entries(input)) {
    const path = sourcePath(value?.path);
    const line: unknown = value?.line;
    if (!key.trim() || !path || (line !== undefined &&
        (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 || line > 2147483647))) {
      throw new Error("Invalid SARIF location. Use a repository-relative path and an optional positive line number.");
    }
    sources.set(key, { path, ...(line === undefined ? {} : { line }) });
  }
  return sources;
}

function clean(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replaceAll("##[", "# #[").slice(0, 2048);
}

function level(f: DiffFinding) {
  if (f.severity === "blocking") return "error";
  if (f.severity === "warning") return "warning";
  return "note";
}

/** Do not invent a line number, or use the preview URL as a source path. */
export function renderSarifReport(diff: DiffResult, options: SarifOptions = {}): string {
  const rules = [...new Set(diff.findings.map(f => f.ruleId))].sort().map(id => ({
    id, shortDescription: { text: id.toLowerCase().replaceAll("_", " ") },
    properties: { tags: ["accessibility"] },
  }));
  const counts = new Map<string, number>();
  const results = diff.findings.map(f => {
    const source = options.sources?.get(f.targetId);
    const path = sourcePath(source?.path);
    if (source && (!path || (source.line !== undefined && (!Number.isSafeInteger(source.line) ||
        source.line < 1 || source.line > 2147483647)))) throw new Error("Invalid SARIF source location.");
    const location = path ? {
      physicalLocation: {
        artifactLocation: { uri: path.split("/").map(encodeURIComponent).join("/") },
        ...(source?.line ? { region: { startLine: source.line } } : {}),
      },
    } : { logicalLocations: [{ fullyQualifiedName: clean(f.targetId) }] };
    const key = JSON.stringify([f.targetId, f.ruleId, f.summary]);
    const ordinal = counts.get(key) ?? 0;
    counts.set(key, ordinal + 1);
    const message = [clean(f.summary), clean(f.targetId), clean(f.details)].join("\n");
    return {
      ruleId: f.ruleId, level: level(f),
      message: { text: message.replaceAll("{", "{{").replaceAll("}", "}}") },
      locations: [location],
      // GitHub's upload action can add its source-line hash from the checkout.
      partialFingerprints: { "axdrift/v1": createHash("sha256").update(key + "/" + ordinal).digest("hex") },
      properties: { severity: f.severity, tier: f.tier, targetId: clean(f.targetId) },
    };
  });
  const { summary } = diff;
  const partial = summary.incompleteTargetsCount > 0 || summary.inconclusiveCount > 0 ||
    summary.targetsAdded.length > 0 || summary.targetsRemoved.length > 0;
  const failed = noUsableComparison(diff);
  return JSON.stringify({
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: { driver: { name: "Axdrift", informationUri: "https://flashzain97.github.io/axdrift/", rules } },
      invocations: [{
        executionSuccessful: !failed,
        ...(partial || failed ? { toolExecutionNotifications: [{
          level: failed ? "error" : "warning",
          message: { text: reportStatus(diff, options.failOnReliable) },
        }] } : {}),
      }],
      properties: { targetsCompared: summary.targetsCompared, targetsAdded: summary.targetsAdded.length,
        targetsRemoved: summary.targetsRemoved.length, incompleteTargets: summary.incompleteTargetsCount },
      results,
    }],
  }, null, 2);
}
