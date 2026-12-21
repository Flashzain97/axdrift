#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { runCapture } from "../dist/capture/index.js";
import { diffCaptures } from "../dist/diff/index.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const k = argv[i].slice(2);
      const v = argv[i + 1];
      args[k] = v && !v.startsWith("--") ? (i++, v) : true;
    }
  }
  return args;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
    : Math.round(sorted[mid]);
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx]);
}

function wilsonCI(successes, total) {
  if (total <= 0) {
    return { point: 0, lower95: 0, upper95: 0 };
  }
  const z = 1.959963984540054;
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    point: Number(p.toFixed(4)),
    lower95: Number(Math.max(0, center - half).toFixed(4)),
    upper95: Number(Math.min(1, center + half).toFixed(4)),
  };
}

function classifyOutcome(findings) {
  if (findings.some((f) => f.severity === "blocking")) return "blocking";
  if (findings.some((f) => f.severity === "inconclusive")) return "inconclusive";
  if (findings.some((f) => f.severity === "warning")) return "warning";
  return "clean";
}

function nullableRate(hits, total) {
  return total > 0 ? Number((hits / total).toFixed(4)) : null;
}

const args = parseArgs(process.argv.slice(2));
const suite = args.suite || "dev";
const runs = Number(args.runs || 3);
if (!Number.isInteger(runs) || runs < 1) {
  throw new Error(`Invalid --runs value: ${args.runs}`);
}
const outPath = args.out || `benchmarks/${suite}.json`;

const suiteDir = path.resolve("fixtures", suite);
const manifest = JSON.parse(fs.readFileSync(path.join(suiteDir, "manifest.json"), "utf8"));
const baseDir = path.join(suiteDir, "base");
const headDir = path.join(suiteDir, "head");

const runRecords = [];
for (let r = 0; r < runs; r++) {
  const t0 = performance.now();
  const baseCap = await runCapture({ storybook: baseDir });
  const headCap = await runCapture({ storybook: headDir });
  const diff = diffCaptures(baseCap, headCap, { profile: "strict" });
  const tieredDiff = diffCaptures(baseCap, headCap, { profile: "tiered" });
  const totalWallMs = Math.round(performance.now() - t0);

  const perStory = manifest.cases.map((c) => {
    const findings = diff.findings.filter((f) => f.targetId === c.id);
    const tieredFindings = tieredDiff.findings.filter((f) => f.targetId === c.id);
    const blocking = findings.filter((f) => f.severity === "blocking");
    const warnings = findings.filter((f) => f.severity === "warning");
    const inconclusives = findings.filter((f) => f.severity === "inconclusive");
    const infos = findings.filter((f) => f.severity === "info");
    const bTarget = baseCap.targets.find((t) => t.id === c.id);
    const hTarget = headCap.targets.find((t) => t.id === c.id);
    const actualOutcome = classifyOutcome(findings);
    const tieredOutcome = classifyOutcome(tieredFindings);
    const triggeredBySeverity = new Set(findings.map((f) => `${f.severity}:${f.ruleId}`));
    const expectedRuleMatched =
      c.expectedRules.length === 0
        ? actualOutcome === c.expectedOutcome
        : c.expectedRules.every((rId) =>
            c.expectedOutcome === "clean"
              ? false
              : triggeredBySeverity.has(`${c.expectedOutcome}:${rId}`),
          );
    const rulesTriggered = findings.map((f) => `${f.severity}:${f.ruleId}`);
    const reclassifiedRules = tieredFindings
      .filter((f) => f.rawSeverity && f.rawSeverity !== f.severity)
      .map((f) => `${f.ruleId}:${f.rawSeverity}->${f.severity}(${f.tier})`);

    return {
      id: c.id,
      category: c.category,
      expectedOutcome: c.expectedOutcome,
      expectedRules: c.expectedRules,
      expectedRuleMatched,
      actualOutcome,
      tieredOutcome,
      reclassifiedRules,
      rulesTriggered,
      signature: `${actualOutcome}:${rulesTriggered.slice().sort().join(",")}`,
      blockingCount: blocking.length,
      warningCount: warnings.length,
      inconclusiveCount: inconclusives.length,
      infoCount: infos.length,
      baseCompleteness: bTarget?.completeness ?? "incomplete",
      headCompleteness: hTarget?.completeness ?? "incomplete",
      baseIncompleteReasons: bTarget?.incompleteReasons ?? [],
      headIncompleteReasons: hTarget?.incompleteReasons ?? [],
      baseAxNodesCount: bTarget?.axNodes?.length ?? 0,
      headAxNodesCount: hTarget?.axNodes?.length ?? 0,
      baseStopsCount: bTarget?.keyboard?.stops?.length ?? 0,
      headStopsCount: hTarget?.keyboard?.stops?.length ?? 0,
      baseDurationMs: bTarget?.durationMs ?? 0,
      headDurationMs: hTarget?.durationMs ?? 0,
      pairComparisonMs: (bTarget?.durationMs ?? 0) + (hTarget?.durationMs ?? 0),
      summaries: findings.map((f) => `[${f.severity}] ${f.ruleId}: ${f.summary}`),
    };
  });

  runRecords.push({ runIndex: r + 1, totalWallMs, perStory });
}

// Aggregate deterministically across ALL repeat runs
const flakyPairsCountByCheck = { flakyPairs: 0, details: [] };
const aggregatedCases = manifest.cases.map((c, idx) => {
  const perRun = runRecords.map((rec) => rec.perStory[idx]);
  const signatures = perRun.map((s) => s.signature);
  const firstSig = signatures[0];
  let isConsistent = true;
  for (let r = 1; r < perRun.length; r++) {
    if (signatures[r] !== firstSig) {
      isConsistent = false;
      flakyPairsCountByCheck.flakyPairs += 1;
      flakyPairsCountByCheck.details.push({
        run: r + 1,
        id: c.id,
        expected: firstSig,
        got: signatures[r],
      });
    }
  }

  const outcomesByRun = perRun.map((s) => s.actualOutcome);
  const rulesByRun = perRun.map((s) => s.rulesTriggered);
  const anyIncomplete = perRun.some(
    (s) => s.baseCompleteness === "incomplete" || s.headCompleteness === "incomplete",
  );
  const anyHydrationTimeout = perRun.some(
    (s) =>
      s.baseIncompleteReasons.includes("hydration_timeout") ||
      s.headIncompleteReasons.includes("hydration_timeout"),
  );
  const allExpectedRuleMatched = perRun.every((s) => s.expectedRuleMatched);
  const anyZeroStop = perRun.some((s) => s.headStopsCount === 0);
  const anyZeroAxNodes = perRun.some((s) => s.baseAxNodesCount === 0 || s.headAxNodesCount === 0);
  const tieredOutcomesByRun = perRun.map((s) => s.tieredOutcome);
  const allReclassifiedRules = Array.from(new Set(perRun.flatMap((s) => s.reclassifiedRules)));

  return {
    ...perRun[0],
    isConsistent,
    outcomesByRun,
    tieredOutcomesByRun,
    allReclassifiedRules,
    rulesByRun,
    anyIncomplete,
    anyHydrationTimeout,
    allExpectedRuleMatched,
    anyZeroStop,
    anyZeroAxNodes,
    medianBaseDurationMs: median(perRun.map((s) => s.baseDurationMs)),
    medianHeadDurationMs: median(perRun.map((s) => s.headDurationMs)),
    medianPairComparisonMs: median(perRun.map((s) => s.pairComparisonMs)),
  };
});

const inconsistentCases = aggregatedCases.filter((c) => !c.isConsistent);

const blockingExpected = aggregatedCases.filter((c) => c.expectedOutcome === "blocking");
const benignCases = aggregatedCases.filter((c) => c.expectedOutcome === "clean");
const warningExpected = aggregatedCases.filter((c) => c.expectedOutcome === "warning");
const inconclusiveExpected = aggregatedCases.filter((c) => c.expectedOutcome === "inconclusive");

// Conservative multi-run scoring:
// - Inconsistent cases are NEVER counted as reliable TPs, clean passes, warning matches, or rule hits
// - Benign cases fail as FP if ANY run emitted blocking (or non-clean for anyNonClean)
// - Incomplete captures on clean/blocking expectations NEVER count as clean passes or reliable TPs
const tpBlocking = blockingExpected.filter(
  (c) => c.isConsistent && !c.anyIncomplete && c.actualOutcome === "blocking",
).length;
const fnBlocking = blockingExpected.filter(
  (c) => !c.isConsistent || c.anyIncomplete || c.actualOutcome !== "blocking",
);

const fpBlockingOnBenign = benignCases.filter((c) =>
  c.outcomesByRun.some((o) => o === "blocking"),
);
const fpAnyOnBenign = benignCases.filter(
  (c) => !c.isConsistent || c.anyIncomplete || c.outcomesByRun.some((o) => o !== "clean"),
);

const warningMatched = warningExpected.filter(
  (c) => c.isConsistent && !c.anyIncomplete && c.actualOutcome === "warning",
).length;
const fpBlockingOnWarning = warningExpected.filter((c) =>
  c.outcomesByRun.some((o) => o === "blocking"),
);

const inconclusiveMatched = inconclusiveExpected.filter(
  (c) => c.isConsistent && c.actualOutcome === "inconclusive",
).length;
const inconclusiveFalsePassAsClean = inconclusiveExpected.filter((c) =>
  c.outcomesByRun.some((o) => o === "clean"),
);

const nonCleanExpected = aggregatedCases.filter((c) => c.expectedRules.length > 0);
const expectedRuleHits = nonCleanExpected.filter(
  (c) =>
    c.isConsistent &&
    (c.expectedOutcome === "inconclusive" ? true : !c.anyIncomplete) &&
    c.allExpectedRuleMatched,
).length;

const blockingWithRules = blockingExpected.filter((c) => c.expectedRules.length > 0);
const blockingRuleHits = blockingWithRules.filter(
  (c) => c.isConsistent && !c.anyIncomplete && c.allExpectedRuleMatched,
).length;
const warningWithRules = warningExpected.filter((c) => c.expectedRules.length > 0);
const warningRuleHits = warningWithRules.filter(
  (c) => c.isConsistent && !c.anyIncomplete && c.allExpectedRuleMatched,
).length;
const inconclusiveWithRules = inconclusiveExpected.filter((c) => c.expectedRules.length > 0);
const inconclusiveRuleHits = inconclusiveWithRules.filter(
  (c) => c.isConsistent && c.allExpectedRuleMatched,
).length;

const tieredTpBlocking = blockingExpected.filter(
  (c) => c.isConsistent && !c.anyIncomplete && c.tieredOutcome === "blocking",
).length;
const tieredFpBlockingOnBenign = benignCases.filter((c) =>
  c.tieredOutcomesByRun.some((o) => o === "blocking"),
);
const tieredWarningMatched = warningExpected.filter(
  (c) => c.isConsistent && !c.anyIncomplete && c.tieredOutcome === "warning",
).length;
const tieredInconclusiveMatched = inconclusiveExpected.filter(
  (c) => c.isConsistent && c.tieredOutcome === "inconclusive",
).length;
const demotedBlockingCases = blockingExpected
  .filter((c) => c.actualOutcome === "blocking" && c.tieredOutcome !== "blocking")
  .map((c) => ({
    id: c.id,
    strictOutcome: c.actualOutcome,
    tieredOutcome: c.tieredOutcome,
    reclassifiedRules: c.allReclassifiedRules,
  }));

// Vacuous-pass & incomplete telemetry across all runs
const incompleteTargetsAnyRun = aggregatedCases.filter((c) => c.anyIncomplete).length;
const unexpectedIncompleteCases = aggregatedCases
  .filter(
    (c) =>
      (c.expectedOutcome === "clean" || c.expectedOutcome === "blocking") &&
      c.anyIncomplete,
  )
  .map((c) => ({
    id: c.id,
    expectedOutcome: c.expectedOutcome,
    baseIncompleteReasons: c.baseIncompleteReasons,
    headIncompleteReasons: c.headIncompleteReasons,
  }));
const asyncHydrationTimeouts = aggregatedCases
  .filter((c) => c.anyHydrationTimeout)
  .map((c) => ({ id: c.id, expectedOutcome: c.expectedOutcome }));
const zeroStopHeadCases = aggregatedCases
  .filter((c) => (c.expectedOutcome === "clean" || c.expectedOutcome === "blocking") && c.anyZeroStop)
  .map((c) => ({
    id: c.id,
    expectedOutcome: c.expectedOutcome,
    actualOutcome: c.actualOutcome,
    headCompleteness: c.headCompleteness,
  }));
const zeroAxNodeCases = aggregatedCases
  .filter((c) => (c.expectedOutcome === "clean" || c.expectedOutcome === "blocking") && c.anyZeroAxNodes)
  .map((c) => ({
    id: c.id,
    expectedOutcome: c.expectedOutcome,
    actualOutcome: c.actualOutcome,
    baseAxNodesCount: c.baseAxNodesCount,
    headAxNodesCount: c.headAxNodesCount,
    headCompleteness: c.headCompleteness,
  }));

// All capture & pair timings across all runs
const allStoryDurationsAllRuns = runRecords.flatMap((rec) =>
  rec.perStory.flatMap((s) => [s.baseDurationMs, s.headDurationMs]),
);
const allPairDurationsAllRuns = runRecords.flatMap((rec) =>
  rec.perStory.map((s) => s.pairComparisonMs),
);

const report = {
  suite,
  executedAt: new Date().toISOString(),
  runs,
  totalCases: aggregatedCases.length,
  expectedOutcomeCounts: {
    clean: benignCases.length,
    blocking: blockingExpected.length,
    warning: warningExpected.length,
    inconclusive: inconclusiveExpected.length,
  },
  determinism: {
    runs,
    flakyPairs: flakyPairsCountByCheck.flakyPairs,
    inconsistentCasesCount: inconsistentCases.length,
    inconsistentCases: inconsistentCases.map((c) => ({
      id: c.id,
      expectedOutcome: c.expectedOutcome,
      outcomesByRun: c.outcomesByRun,
      rulesByRun: c.rulesByRun,
    })),
    flakyDetails: flakyPairsCountByCheck.details,
  },
  metrics: {
    blockingRecall: Number((blockingExpected.length ? tpBlocking / blockingExpected.length : 1).toFixed(4)),
    blockingRecallCI95: wilsonCI(tpBlocking, blockingExpected.length),
    blockingTruePositives: tpBlocking,
    blockingExpectedCount: blockingExpected.length,
    blockingFalseNegatives: fnBlocking.map((c) => ({
      id: c.id,
      isConsistent: c.isConsistent,
      anyIncomplete: c.anyIncomplete,
      outcomesByRun: c.outcomesByRun,
      rules: c.rulesTriggered,
    })),
    benignCount: benignCases.length,
    blockingFalsePositiveRateOnBenign: Number(
      (benignCases.length ? fpBlockingOnBenign.length / benignCases.length : 0).toFixed(4),
    ),
    blockingFalsePositiveRateCI95: wilsonCI(fpBlockingOnBenign.length, benignCases.length),
    blockingFalsePositivesOnBenign: fpBlockingOnBenign.map((c) => ({
      id: c.id,
      outcomesByRun: c.outcomesByRun,
      rules: c.rulesTriggered,
    })),
    anyNonCleanOnBenignCount: fpAnyOnBenign.length,
    anyNonCleanOnBenignRate: Number(
      (benignCases.length ? fpAnyOnBenign.length / benignCases.length : 0).toFixed(4),
    ),
    anyNonCleanOnBenignCI95: wilsonCI(fpAnyOnBenign.length, benignCases.length),
    anyNonCleanOnBenign: fpAnyOnBenign.map((c) => ({
      id: c.id,
      outcomesByRun: c.outcomesByRun,
      rules: c.rulesTriggered,
    })),
    warningExpectedCount: warningExpected.length,
    warningExactMatches: warningMatched,
    warningExactMatchRate: Number(
      (warningExpected.length ? warningMatched / warningExpected.length : 1).toFixed(4),
    ),
    warningExactMatchRateCI95: wilsonCI(warningMatched, warningExpected.length),
    blockingOverreachOnWarnings: fpBlockingOnWarning.map((c) => ({
      id: c.id,
      outcomesByRun: c.outcomesByRun,
      rules: c.rulesTriggered,
    })),
    inconclusiveExpectedCount: inconclusiveExpected.length,
    inconclusiveExactMatches: inconclusiveMatched,
    inconclusiveExactMatchRate: nullableRate(inconclusiveMatched, inconclusiveExpected.length),
    inconclusiveExactMatchRateCI95: wilsonCI(inconclusiveMatched, inconclusiveExpected.length),
    inconclusiveFalsePassAsClean: inconclusiveFalsePassAsClean.map((c) => ({
      id: c.id,
      outcomesByRun: c.outcomesByRun,
      rules: c.rulesTriggered,
    })),
    expectedRuleHitRate: nullableRate(expectedRuleHits, nonCleanExpected.length),
    expectedRuleHitRateCI95: wilsonCI(expectedRuleHits, nonCleanExpected.length),
    expectedRuleHits,
    expectedRuleTotal: nonCleanExpected.length,
    blockingRuleHits,
    blockingRuleTotal: blockingWithRules.length,
    blockingRuleHitRate: nullableRate(blockingRuleHits, blockingWithRules.length),
    blockingRuleHitRateCI95: wilsonCI(blockingRuleHits, blockingWithRules.length),
    warningRuleHits,
    warningRuleTotal: warningWithRules.length,
    warningRuleHitRate: nullableRate(warningRuleHits, warningWithRules.length),
    warningRuleHitRateCI95: wilsonCI(warningRuleHits, warningWithRules.length),
    inconclusiveRuleHits,
    inconclusiveRuleTotal: inconclusiveWithRules.length,
    inconclusiveRuleHitRate: nullableRate(inconclusiveRuleHits, inconclusiveWithRules.length),
    inconclusiveRuleHitRateCI95: wilsonCI(inconclusiveRuleHits, inconclusiveWithRules.length),
  },
  tieredReclassification: {
    profile: "tiered",
    note: "Side-by-side reclassification of non-reliable detectors from blocking to warning (inconclusive untouched).",
    blockingRecall: nullableRate(tieredTpBlocking, blockingExpected.length),
    blockingRecallCI95: wilsonCI(tieredTpBlocking, blockingExpected.length),
    blockingTruePositives: tieredTpBlocking,
    blockingExpectedCount: blockingExpected.length,
    demotedBlockingCasesCount: demotedBlockingCases.length,
    demotedBlockingCases,
    blockingFalsePositiveRateOnBenign: nullableRate(tieredFpBlockingOnBenign.length, benignCases.length),
    blockingFalsePositiveRateCI95: wilsonCI(tieredFpBlockingOnBenign.length, benignCases.length),
    warningExactMatches: tieredWarningMatched,
    inconclusiveExactMatches: tieredInconclusiveMatched,
  },
  vacuousAndIncompleteTelemetry: {
    incompleteTargetsAnyRun,
    unexpectedIncompleteCount: unexpectedIncompleteCases.length,
    unexpectedIncompleteCases,
    asyncHydrationTimeoutsCount: asyncHydrationTimeouts.length,
    asyncHydrationTimeouts,
    zeroStopHeadCasesCount: zeroStopHeadCases.length,
    zeroStopHeadCases,
    zeroAxNodeCasesCount: zeroAxNodeCases.length,
    zeroAxNodeCases,
  },
  timing: {
    medianStoryCaptureMs: median(allStoryDurationsAllRuns),
    p95StoryCaptureMs: percentile(allStoryDurationsAllRuns, 0.95),
    maxStoryCaptureMs: Math.max(0, ...allStoryDurationsAllRuns),
    medianPairComparisonMs: median(allPairDurationsAllRuns),
    p95PairComparisonMs: percentile(allPairDurationsAllRuns, 0.95),
    maxPairComparisonMs: Math.max(0, ...allPairDurationsAllRuns),
    perRunWallMs: runRecords.map((r) => r.totalWallMs),
    meanRunWallMs: Math.round(runRecords.reduce((a, b) => a + b.totalWallMs, 0) / runRecords.length),
  },
  cases: aggregatedCases,
};

fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log(
  JSON.stringify(
    {
      summary: {
        suite,
        expectedOutcomeCounts: report.expectedOutcomeCounts,
        determinism: {
          runs: report.determinism.runs,
          flakyPairs: report.determinism.flakyPairs,
          inconsistentCasesCount: report.determinism.inconsistentCasesCount,
        },
        metrics: report.metrics,
        tieredReclassification: report.tieredReclassification,
        vacuousAndIncompleteTelemetry: report.vacuousAndIncompleteTelemetry,
        timing: report.timing,
      },
    },
    null,
    2,
  ),
);
