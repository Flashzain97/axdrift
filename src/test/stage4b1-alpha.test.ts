import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeDiffExitCode, parseArgs, parseDiffProfile, validateCaptureArtifact } from "../cli.js";
import { diffCaptures, renderHtmlReport, renderMarkdownReport, runCapture } from "../index.js";
import type { CaptureArtifact, DiffResult, TargetCapture } from "../types.js";

function emptyStory(id: string): TargetCapture {
  return {
    id, url: "http://127.0.0.1/", durationMs: 1, completeness: "complete", incompleteReasons: [],
    axNodes: [], clickables: [], errors: [],
    keyboard: { stops: [], openDialogs: [], unreachableClickables: [], cycleDetected: false, cycleKind: "none",
      maxTabSteps: 120, traversalTruncated: false, totalTabbableCount: 0, unvisitedTabbableCount: 0 },
  };
}

function artifact(...targets: TargetCapture[]): CaptureArtifact {
  return { schemaVersion: "0.2", sourceType: "storybook", capturedAt: "2026-01-01T00:00:00Z", targets };
}

test("the CLI rejects conflicting options, duplicate flags and malformed saved results", () => {
  for (const argv of [
    ["capture", "--urls", "a", "--storybook", "b"], ["diff", "--urls", "--filter", "a"],
    ["diff", "--profile", "strict", "--fail-on-reliable"], ["diff", "--base", "a", "--base", "b"],
    ["diff", "--out", "ignored"], ["capture", "--fail-on-reliable"], ["diff", "--base", " "],
  ]) assert.throws(() => parseArgs(argv));
  const story = emptyStory("a");
  assert.throws(() => validateCaptureArtifact(artifact(story, story)), /Duplicate/);
  assert.throws(() => diffCaptures(artifact(story, story), artifact(story)), /Duplicate/);
  assert.throws(() => validateCaptureArtifact(artifact({ ...story, errors: ["partial"] })), /inconsistent/);
  for (const fields of [{ maxTabSteps: 99999 }, { cycleKind: "good" }, { traversalTruncated: true }]) {
    assert.throws(() => validateCaptureArtifact({ ...artifact(), targets: [{ ...story, keyboard: { ...story.keyboard, ...fields } }] }));
  }
});

test("empty, disjoint, failed, partial and warning-only comparisons cannot report PASS", () => {
  const a = emptyStory("a");
  const b = emptyStory("b<bad>\\[name](bad)\n::error::line\x1b[31m");
  const unusable = { ...a, completeness: "incomplete" as const };
  for (const [base, head] of [
    [artifact(), artifact()], [artifact(a), artifact(b)], [artifact(a), artifact(unusable)],
    [artifact(a), artifact({ ...unusable, errors: ["failed"] })], [artifact(a), artifact({ ...a, axeViolations: [] })],
  ] as const) {
    const result = diffCaptures(base, head, { profile: "tiered" });
    assert.deepEqual(result, diffCaptures(base, head, { profile: "tiered" }));
    assert.equal(result.comparedAt, head.capturedAt);
    for (const failOnReliable of [true, false]) {
      assert.equal(computeDiffExitCode(result, { profile: "tiered", failOnReliable }), 2);
    }
    for (const report of [renderMarkdownReport(result), renderHtmlReport(result)]) {
      assert.match(report, /INCOMPLETE/);
      assert.doesNotMatch(report, /PASS|No regressions|<bad>|\x1b/);
    }
  }
  const partial = diffCaptures(artifact(a), artifact(a, b));
  const md = renderMarkdownReport(partial);
  assert.match(md, /REVIEW/);
  assert.doesNotMatch(md, /\n::error::|\[name\]\(|\x1b/);
  assert.match(renderHtmlReport(partial), /Added without a match — b&lt;bad&gt;/);
  const incomplete = diffCaptures(artifact(a, b), artifact(unusable, b));
  assert.equal(incomplete.summary.incompleteTargetsCount, 1);
  assert.equal(computeDiffExitCode(incomplete, { profile: "tiered", failOnReliable: true }), 0);
  const warning = diffCaptures(artifact(a), artifact(a));
  warning.summary.warningCount = 1;
  assert.match(renderMarkdownReport(warning), /REVIEW/);
  assert.match(renderHtmlReport(warning), /REVIEW/);
});

test("a saved comparison with no matching IDs writes diagnostics and exits 2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-empty-"));
  try {
    const base = path.join(dir, "base.json");
    const head = path.join(dir, "head.json");
    const html = path.join(dir, "report.html");
    fs.writeFileSync(base, JSON.stringify(artifact(emptyStory("a"))));
    fs.writeFileSync(head, JSON.stringify(artifact(emptyStory("b"))));
    const run = spawnSync(process.execPath, [path.resolve("dist/cli.js"), "diff", "--base", base, "--head", head,
      "--html", html, "--no-step-summary"], { encoding: "utf8" });
    assert.equal(run.status, 2);
    assert.match(run.stdout, /No matching target IDs/);
    assert.match(fs.readFileSync(html, "utf8"), /No matching target IDs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 4B.1 CLI defaults to tiered advisory-first mode with explicit --fail-on-reliable opt-in", () => {
  assert.equal(parseDiffProfile(undefined), "tiered");
  assert.equal(parseDiffProfile("tiered"), "tiered");
  assert.equal(parseDiffProfile("strict"), "strict");

  const parsed = parseArgs(["diff", "--base", "a", "--head", "b", "--fail-on-reliable"]);
  assert.equal(parsed.flags["fail-on-reliable"], true);
  assert.throws(() => parseArgs(["diff", "--base", "a", "--head", "b", "--fail-on-reliable", "false"]), /Boolean flag/);
  assert.deepEqual(parseArgs(["--help"]), { command: "help", flags: {} });

  const reliableBlockingResult: DiffResult = {
    schemaVersion: "0.2",
    comparedAt: "2026-12-16T00:00:00.000Z",
    summary: {
      profile: "tiered",
      targetsCompared: 1,
      targetsAdded: [],
      targetsRemoved: [],
      blockingCount: 1,
      warningCount: 1,
      inconclusiveCount: 0,
      infoCount: 0,
      incompleteTargetsCount: 0,
      tierCounts: { reliable: 1, advisory: 1, experimental: 0 },
    },
    findings: [],
  };

  assert.equal(computeDiffExitCode(reliableBlockingResult, { profile: "tiered", failOnReliable: false }), 0);
  assert.equal(computeDiffExitCode(reliableBlockingResult, { profile: "tiered", failOnReliable: true }), 1);

  const advisoryOnlyResult: DiffResult = {
    ...reliableBlockingResult,
    summary: {
      ...reliableBlockingResult.summary,
      blockingCount: 0,
      warningCount: 2,
      tierCounts: { reliable: 0, advisory: 2, experimental: 0 },
    },
  };
  assert.equal(computeDiffExitCode(advisoryOnlyResult, { profile: "tiered", failOnReliable: true }), 0);

  const strictBlockingResult: DiffResult = {
    ...reliableBlockingResult,
    summary: { ...reliableBlockingResult.summary, profile: "strict" },
  };
  assert.equal(computeDiffExitCode(strictBlockingResult, { profile: "strict", failOnReliable: false }), 1);

  const advMd = renderMarkdownReport(reliableBlockingResult, { failOnReliable: false });
  assert.ok(advMd.includes("advisory-first (exits 0"));
  const gateHtml = renderHtmlReport(reliableBlockingResult, { failOnReliable: true });
  assert.ok(gateHtml.includes("--fail-on-reliable"));
});

test("Stage 4B.1 examples/storybook-demo reproduces genuine reliable & advisory regressions with zero wrapper noise", async () => {
  const demoBase = path.resolve("examples/storybook-demo/base");
  const demoHead = path.resolve("examples/storybook-demo/head");
  assert.ok(fs.existsSync(demoBase));
  assert.ok(fs.existsSync(demoHead));

  const baseCap = await runCapture({ storybook: demoBase, withAxe: true, enableStaticAssetCache: false });
  const headCap = await runCapture({ storybook: demoHead, withAxe: true, enableStaticAssetCache: false });
  const diff = diffCaptures(baseCap, headCap, { profile: "tiered" });

  // Reliable regressions detected (`ROLE_DOWNGRADE` on button--checkout, `NEW_FOCUS_OBSCURED` on dialog--confirm-modal)
  const reliableBlockers = diff.findings.filter((f) => f.severity === "blocking" && f.tier === "reliable");
  assert.ok(
    reliableBlockers.some((f) => f.targetId === "button--checkout" && f.ruleId === "ROLE_DOWNGRADE"),
    "Demo must detect reliable ROLE_DOWNGRADE on button--checkout",
  );
  assert.ok(
    reliableBlockers.some((f) => f.targetId === "dialog--confirm-modal" && f.ruleId === "NEW_FOCUS_OBSCURED"),
    "Demo must detect reliable NEW_FOCUS_OBSCURED on dialog--confirm-modal",
  );

  // Advisory regressions detected on banner--announcement
  const bannerFindings = diff.findings.filter((f) => f.targetId === "banner--announcement");
  assert.ok(bannerFindings.some((f) => f.ruleId === "LANDMARK_LABEL_CHANGED" && f.severity === "warning"));
  assert.ok(bannerFindings.some((f) => f.ruleId === "DISABLED_FOCUSABILITY_CHANGED" && f.severity === "warning"));

  // Harmless wrapper + copy edit card--refactor-benign produces 0 non-info alerts
  const cardNonInfo = diff.findings.filter((f) => f.targetId === "card--refactor-benign" && f.severity !== "info");
  assert.equal(cardNonInfo.length, 0);

  // End-to-end CLI exit codes via serialized captures (fast deterministic check)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-cli-demo-"));
  try {
    const baseJson = path.join(tmpDir, "base.json");
    const headJson = path.join(tmpDir, "head.json");
    fs.writeFileSync(baseJson, JSON.stringify(baseCap), "utf8");
    fs.writeFileSync(headJson, JSON.stringify(headCap), "utf8");

    const advRun = spawnSync(process.execPath, [path.resolve("dist/cli.js"), "diff", "--base", baseJson, "--head", headJson], {
      encoding: "utf8",
    });
    assert.equal(advRun.status, 0, `Default advisory diff must exit 0, got ${advRun.status}: ${advRun.stderr}`);

    const gateRun = spawnSync(
      process.execPath,
      [path.resolve("dist/cli.js"), "diff", "--base", baseJson, "--head", headJson, "--fail-on-reliable"],
      { encoding: "utf8" },
    );
    assert.equal(gateRun.status, 1, `Opt-in --fail-on-reliable must exit 1 on reliable blockers, got ${gateRun.status}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
