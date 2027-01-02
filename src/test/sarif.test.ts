import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { parseArgs } from "../cli.js";
import { renderSarifReport, diffCaptures, discoverStorybookTargets, startStaticServer } from "../index.js";
import type { CaptureArtifact, TargetCapture } from "../types.js";
import { parseSourceMap } from "../report/sarif.js";

function sample(): TargetCapture {
  return { id: "button--checkout", url: "https://example.invalid/story", durationMs: 40, axNodes: [],
    sourcePath: "ui/Checkout field.stories.ts", clickables: [], errors: [], completeness: "complete",
    incompleteReasons: [], axeViolations: [], keyboard: { stops: [], openDialogs: [], unreachableClickables: [],
      totalTabbableCount: 0, maxTabSteps: 10, unvisitedTabbableCount: 0, cycleDetected: false,
      traversalTruncated: false, cycleKind: "none" } };
}

function make(...targets: TargetCapture[]): CaptureArtifact {
  return { schemaVersion: "0.2", capturedAt: "2027-01-02T00:00:00Z", sourceType: "storybook", targets };
}

function regression() {
  const head = sample();
  head.axeViolations = [{ ruleId: "button-name", impact: "critical", targetSignature: "#cart",
    htmlSnippet: "<private-details>", description: "Label {item}\n##[error] fixture" }];
  return make(head);
}

test("SARIF is stable, reports real regions and omits raw HTML, screenshot data and machine paths", () => {
  const diff = diffCaptures(make(sample()), regression());
  const sources = parseSourceMap({ "button--checkout": { path: "./src/Checkout field.tsx", line: 42 } });
  const raw = renderSarifReport(diff, { sources });
  assert.equal(raw, renderSarifReport(diff, { sources }));
  assert.doesNotMatch(raw, /private-details|example.invalid|##\[error\]/);
  const sarif = JSON.parse(raw), run = sarif.runs[0], finding = run.results[0];
  assert.equal(sarif.version, "2.1.0");
  assert.equal(run.invocations[0].executionSuccessful, true);
  assert.equal(finding.ruleId, run.tool.driver.rules[0].id);
  assert.equal(finding.level, "error");
  assert.deepEqual(finding.locations[0].physicalLocation,
    { artifactLocation: { uri: "src/Checkout%20field.tsx" }, region: { startLine: 42 } });
  assert.ok(finding.partialFingerprints["axdrift/v1"]);
  const noMap = JSON.parse(renderSarifReport(diff)).runs[0].results[0];
  assert.equal(noMap.locations[0].physicalLocation, undefined);
  assert.equal(noMap.locations[0].logicalLocations[0].fullyQualifiedName, "button--checkout");
  for (const type of ["warning", "info", "inconclusive"] as const) {
    const report = renderSarifReport({ ...diff, findings: [{ ...diff.findings[0], severity: type }] });
    assert.equal(JSON.parse(report).runs[0].results[0].level, type === "warning" ? "warning" : "note");
  }
});

test("SARIF surfaces empty, unmatched and incomplete coverage, and never invents source lines", () => {
  const bad = { ...sample(), errors: ["unavailable"], completeness: "incomplete" as const };
  for (const pair of [[make(), make()], [make(sample()), make(bad)], [make(sample()), make()]] as const) {
    const [base, head] = pair;
    const run = JSON.parse(renderSarifReport(diffCaptures(base, head))).runs[0];
    assert.equal(run.invocations[0].executionSuccessful, false);
    assert.equal(run.invocations[0].toolExecutionNotifications[0].level, "error");
  }
  const good = JSON.parse(renderSarifReport(diffCaptures(make(sample()), make(sample())))).runs[0];
  assert.equal(good.invocations[0].executionSuccessful, true);
  assert.equal(good.results.length, 0);
  for (const name of ["", "..", "../src/x", "https://host", "C:\\a", "\\\\host\\x", "a/%2e%2e/x", ".git/HEAD", "a#b", "a\n"]) {
    assert.throws(() => parseSourceMap({ id: { path: name, line: 1 } }));
  }
  for (const line of [-1, 0, 1.5, "4", null, 9999999999999]) {
    assert.throws(() => parseSourceMap({ id: { path: "a", line } }));
  }
  for (const args of [["capture", "--format", "sarif"], ["diff", "--sarif-map", "x"],
    ["diff", "--format", "xml"], ["diff", "--format", "sarif", "--out", "a", "--json", "a"]]) {
    assert.throws(() => parseArgs(args));
  }
});

test("Storybook discovery carries only repository-relative import paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-paths-"));
  try {
    fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ entries: {
      ok: { importPath: "./ui/Details.stories.jsx" }, unsafe: { importPath: "../other/project.jsx" },
    } }));
    const server = await startStaticServer(dir);
    try {
      const [ok, unsafe] = await discoverStorybookTargets(server.url);
      assert.equal(ok.sourcePath, "ui/Details.stories.jsx");
      assert.equal(unsafe.sourcePath, undefined);
    } finally { await server.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("SARIF CLI streams clean JSON or writes --out and preserves exit codes 0, 1 and 2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-sarif-"));
  try {
    const base = path.join(dir, "base.json"), head = path.join(dir, "head.json");
    const file = path.join(dir, "report.sarif"), map = path.join(dir, "map.json");
    fs.writeFileSync(base, JSON.stringify(make(sample())));
    fs.writeFileSync(head, JSON.stringify(regression()));
    fs.writeFileSync(map, JSON.stringify({ "button--checkout": { path: "src/Checkout.tsx", line: 65 } }));
    const cli = (...extra: string[]) => spawnSync(process.execPath,
      [path.resolve("dist/cli.js"), "diff", "--base", base, "--head", head, "--format", "sarif", "--no-step-summary", ...extra],
      { encoding: "utf8" });
    const stdout = cli();
    assert.equal(stdout.status, 0, stdout.stderr);
    const auto = JSON.parse(stdout.stdout).runs[0].results[0].locations[0].physicalLocation;
    assert.deepEqual(auto, { artifactLocation: { uri: "ui/Checkout%20field.stories.ts" } });
    assert.match(stdout.stderr, /source line/);
    const saved = cli("--sarif-map", map, "--out", file, "--fail-on-reliable");
    assert.equal(saved.status, 1, saved.stderr);
    assert.equal(saved.stdout, "");
    assert.equal(JSON.parse(fs.readFileSync(file,"utf8")).runs[0].results[0].locations[0].physicalLocation.region.startLine, 65);
    fs.writeFileSync(head, JSON.stringify(make()));
    const empty = cli();
    assert.equal(empty.status, 2);
    assert.equal(JSON.parse(empty.stdout).runs[0].invocations[0].executionSuccessful, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
