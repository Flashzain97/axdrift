#!/usr/bin/env node
/**
 * Release verification and clean-install smoke test for Axdrift.
 *
 * Verifies:
 *  1. TypeScript build & full automated test suite pass.
 *  2. Governance, license, notice, documentation, and example files are present.
 *  3. Production dependency audit succeeds with a complete, zero-vulnerability response.
 *  4. `npm pack` tarball contains expected release artifacts and zero benchmark/sandbox/git leaks.
 *  5. Installing `.tgz` into an isolated temporary directory (`--ignore-scripts`) works cleanly and
 *     running the installed CLI against `examples/storybook-demo` verifies:
 *       - Advisory-first default (`exit 0`), Markdown/HTML/JSON report generation
 *       - Detection of reliable & advisory regressions + zero alerts on benign wrapper card
 *       - Opt-in blocking gate (`--fail-on-reliable` -> `exit 1`)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(".");
const smokeEnv = { ...process.env, GITHUB_STEP_SUMMARY: "" };
const IS_WIN = process.platform === "win32";
const NPM_CLI_JS =
  process.env["npm_execpath"] && process.env["npm_execpath"].endsWith(".js")
    ? process.env["npm_execpath"]
    : path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

function runNpm(args, opts = {}) {
  const useNodeCli = fs.existsSync(NPM_CLI_JS);
  const cmd = useNodeCli ? process.execPath : IS_WIN ? "npm.cmd" : "npm";
  const fullArgs = useNodeCli ? [NPM_CLI_JS, ...args] : args;
  const res = spawnSync(cmd, fullArgs, {
    cwd: opts.cwd ?? ROOT,
    encoding: "utf8",
    shell: false,
    env: opts.env ?? smokeEnv,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!opts.allowNonZero && res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${fullArgs.join(" ")}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    encoding: "utf8",
    shell: false,
    env: opts.env ?? smokeEnv,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!opts.allowNonZero && res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${args.join(" ")}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

function expectedPayload(requiredFiles) {
  function collect(dir = "") {
    return fs.readdirSync(path.join("src", dir), { withFileTypes: true })
      .flatMap(entry => entry.isDirectory()
        ? collect(dir + entry.name + "/")
        : [dir + entry.name]);
  }
  const sources = collect().filter(file => !file.startsWith("test/") && file.endsWith(".ts"));
  return ["package.json", ...requiredFiles, ...sources.flatMap(file =>
    [".js", ".d.ts"].map(ext => `dist/${file.slice(0, -3)}${ext}`))].sort();
}

function checkTestSummary(stdout) {
  const counts = {};
  for (const key of ["tests", "pass", "fail", "skipped", "cancelled", "todo"]) {
    const m = stripVTControlCharacters(stdout).match(new RegExp(`^(?:ℹ|#)\\s+${key}\\s+(\\d+)\\s*$`, "m"));
    assert.ok(m, `Missing test count for ${key}`);
    counts[key] = Number(m[1]);
  }
  assert.ok(counts.tests > 0 && counts.pass === counts.tests, "Expected all automated tests to pass");
  for (const key of ["fail", "skipped", "cancelled", "todo"]) assert.equal(counts[key], 0, key);
  return counts;
}

function inspectPayload(dir, files) {
  // Defense in depth for the exact allowlist. A pattern scan cannot prove that
  // a package has no sensitive content, so also review the file list manually.
  const suspect = /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/(?:Users|home)\/[^/\s]+\/|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:npm_|gh[pousr]_)[A-Za-z0-9]{32,}|github_pat_[A-Za-z0-9_]{30,}|_authToken\s*=\s*\S+|AKIA[A-Z0-9]{16})/i;
  for (const file of files) {
    const full = path.join(dir, file);
    assert.ok(fs.lstatSync(full).isFile(), `Unexpected link or non-file: ${file}`);
    const text = fs.readFileSync(full, "utf8");
    assert.ok(!suspect.test(text), `Potential private path or credential in ${file}`);
    assert.ok(!text.includes("\0"), `Unexpected binary payload: ${file}`);
    if (file.endsWith(".js")) assert.ok(!text.includes("sourceMappingURL="), `Stale source map reference: ${file}`);
    if (file !== "package.json") assert.deepEqual(fs.readFileSync(full), fs.readFileSync(path.join(ROOT, file)), file);
  }
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  console.log(`[verify:release] Checking package ${pkg.name}@${pkg.version}...`);

  // 1. Required files check
  const requiredFiles = [
    "README.md",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "CHANGELOG.md",
    "examples/storybook-demo/README.md",
    "examples/storybook-demo/sources.json",
    "examples/storybook-demo/base/index.json",
    "examples/storybook-demo/base/iframe.html",
    "examples/storybook-demo/head/index.json",
    "examples/storybook-demo/head/iframe.html",
    "examples/github-actions/axdrift-advisory.yml",
    "examples/github-actions/axdrift-reliable-gate.yml",
    "examples/github-actions/axdrift-sarif.yml",
  ];
  for (const rel of requiredFiles) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing required release file: ${rel}`);
  }

  // 2. Full test suite (also rebuilds dist/)
  console.log("[verify:release] Running npm test...");
  const testResult = runNpm(["test"]);
  process.stdout.write(testResult.stdout);
  if (testResult.stderr) process.stderr.write(testResult.stderr);
  const tests = checkTestSummary(testResult.stdout);

  // 3. Runtime dependency vulnerability check (fail-closed if audit output lacks metadata)
  console.log("[verify:release] Auditing production dependencies...");
  const auditRes = runNpm(["audit", "--omit=dev", "--audit-level=low", "--json"], { allowNonZero: true });
  let auditSummary;
  try {
    const rawAuditOut = (auditRes.stdout || "").trim();
    if (!rawAuditOut) {
      throw new Error(`npm audit returned empty stdout (exit=${auditRes.status}): ${auditRes.stderr || "no stderr"}`);
    }
    const parsedAudit = JSON.parse(rawAuditOut);
    if (parsedAudit?.error) {
      throw new Error(`npm audit error: ${parsedAudit.error.summary || parsedAudit.error.code}`);
    }
    const vulns = parsedAudit?.metadata?.vulnerabilities;
    if (!vulns || typeof vulns !== "object") {
      throw new Error("npm audit JSON missing metadata.vulnerabilities");
    }
    assert.equal(auditRes.status, 0, "npm audit did not exit successfully");
    assert.ok(parsedAudit.metadata.dependencies?.prod >= Object.keys(pkg.dependencies).length,
      "Production dependency inventory missing from npm audit");
    for (const key of ["info", "low", "moderate", "high", "critical", "total"]) {
      assert.equal(vulns[key], 0, `Missing or nonzero vulnerability count: ${key}`);
    }
    assert.deepEqual(parsedAudit.vulnerabilities, {}, "Audit returned production advisories");
    auditSummary = vulns;
  } catch (err) {
    throw new Error(`Production npm audit check failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. Pack tarball & inspect contents in isolated temp workspace
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-release-smoke-"));
  const packDir = path.join(tempRoot, "pack");
  const installDir = path.join(tempRoot, "install");
  const reportsDir = path.join(tempRoot, "reports");
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });

  try {
    console.log("[verify:release] Packing npm tarball...");
    const packJsonRes = runNpm(["pack", "--ignore-scripts", "--json", "--pack-destination", packDir]);
    const packInfo = JSON.parse(packJsonRes.stdout)[0];
    const tgzPath = path.join(packDir, packInfo.filename);
    assert.ok(fs.existsSync(tgzPath), `Packed tarball missing at ${tgzPath}`);

    const packedFiles = (packInfo.files || []).map((f) => f.path);
    assert.deepEqual([...packedFiles].sort(), expectedPayload(requiredFiles), "Unexpected or missing package files");
    assert.deepEqual(packInfo.bundled, [], "Bundled dependencies require separate review");
    assert.equal(fs.statSync(tgzPath).size, packInfo.size);
    const tarballSHA256 = createHash("sha256").update(fs.readFileSync(tgzPath)).digest("hex");
    console.log(`[verify:release] SHA-256 ${tarballSHA256}`);

    // 5. Clean install with --ignore-scripts
    console.log("[verify:release] Installing tarball into clean temp directory...");
    fs.writeFileSync(
      path.join(installDir, "package.json"),
      JSON.stringify({ name: "axdrift-smoke-consumer", private: true, type: "module" }, null, 2),
      "utf8",
    );
    runNpm(["install", "--no-audit", "--no-fund", "--ignore-scripts", tgzPath], {
      cwd: installDir,
    });

    const installedRoot = path.join(installDir, "node_modules", "axdrift");
    inspectPayload(installedRoot, packedFiles);
    const consumerLock = JSON.parse(fs.readFileSync(path.join(installDir, "package-lock.json"), "utf8"));
    const projectLock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      const id = "node_modules/" + name;
      assert.equal(consumerLock.packages[id]?.version, version);
      assert.equal(consumerLock.packages[id]?.integrity, projectLock.packages[id]?.integrity);
    }
    const installedCli = path.join(installedRoot, "dist", "cli.js");
    assert.ok(fs.existsSync(installedCli), "Installed CLI entrypoint missing");

    const baseDemo = path.join(installedRoot, "examples", "storybook-demo", "base");
    const headDemo = path.join(installedRoot, "examples", "storybook-demo", "head");
    const mdOut = path.join(reportsDir, "report.md");
    const htmlOut = path.join(reportsDir, "report.html");
    const jsonOut = path.join(reportsDir, "report.json");
    const sarifOut = path.join(reportsDir, "report.sarif");

    console.log("[verify:release] Smoke-testing installed CLI in advisory default mode (exit 0)...");
    const advSmoke = runCmd(process.execPath, [
      installedCli,
      "diff",
      "--base",
      baseDemo,
      "--head",
      headDemo,
      "--with-axe",
      "--markdown",
      mdOut,
      "--html",
      htmlOut,
      "--json",
      jsonOut,
      "--format",
      "sarif",
      "--sarif-map",
      path.join(installedRoot, "examples", "storybook-demo", "sources.json"),
      "--out",
      sarifOut,
    ], { cwd: installDir });
    assert.equal(advSmoke.status, 0);
    assert.ok(fs.existsSync(mdOut) && fs.readFileSync(mdOut, "utf8").includes("axdrift Accessibility Regression Report"));
    assert.ok(fs.existsSync(htmlOut) && fs.readFileSync(htmlOut, "utf8").includes("Content-Security-Policy"));
    const diffJson = JSON.parse(fs.readFileSync(jsonOut, "utf8"));
    const sarif = JSON.parse(fs.readFileSync(sarifOut, "utf8"));
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].invocations[0].executionSuccessful, true);
    assert.equal(sarif.runs[0].results.length, diffJson.findings.length);
    const demoLines = fs.readFileSync(path.join(headDemo, "iframe.html"), "utf8").split(/\r?\n/);
    for (const result of sarif.runs[0].results) {
      const loc = result.locations[0].physicalLocation;
      assert.equal(loc.artifactLocation.uri, "examples/storybook-demo/head/iframe.html");
      assert.ok(demoLines[loc.region.startLine - 1].includes("root.innerHTML"), "Outdated demo mapping");
    }
    assert.equal(diffJson.summary.profile, "tiered");
    assert.equal(diffJson.summary.targetsCompared, 4);
    assert.equal(diffJson.summary.incompleteTargetsCount, 0);
    assert.equal(diffJson.summary.inconclusiveCount, 0);
    assert.equal(diffJson.summary.targetsAdded.length + diffJson.summary.targetsRemoved.length, 0);
    for (const [targetId, ruleId, tier, severity] of [
      ["button--checkout", "ROLE_DOWNGRADE", "reliable", "blocking"],
      ["dialog--confirm-modal", "NEW_FOCUS_OBSCURED", "reliable", "blocking"],
      ["banner--announcement", "LANDMARK_LABEL_CHANGED", "advisory", "warning"],
      ["banner--announcement", "DISABLED_FOCUSABILITY_CHANGED", "advisory", "warning"],
    ]) {
      assert.ok(diffJson.findings.some(f => f.targetId === targetId && f.ruleId === ruleId &&
        f.tier === tier && f.severity === severity), `Missing ${tier} ${ruleId}`);
    }
    assert.ok(diffJson.summary.blockingCount >= 2, `Expected >=2 reliable blocking findings, got ${diffJson.summary.blockingCount}`);
    assert.equal(
      diffJson.findings.filter((f) => f.targetId === "card--refactor-benign" && f.severity !== "info").length,
      0,
      "Benign refactor demo story must produce zero non-info alerts",
    );

    console.log("[verify:release] Smoke-testing installed CLI with --fail-on-reliable (exit 1)...");
    const gateSmoke = runCmd(
      process.execPath,
      [installedCli, "diff", "--base", baseDemo, "--head", headDemo, "--with-axe", "--fail-on-reliable"],
      { allowNonZero: true, cwd: installDir },
    );
    assert.equal(gateSmoke.status, 1, `Expected --fail-on-reliable exit 1, got ${gateSmoke.status}`);

    // Programmatic export check from clean consumer directory
    console.log("[verify:release] Testing programmatic package import...");
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", `import * as ax from "axdrift"; if (typeof ax.runCapture !== "function" || typeof ax.diffCaptures !== "function") process.exit(1);`],
      { cwd: installDir, stdio: "inherit" },
    );

    console.log(
      JSON.stringify(
        {
          verifiedPackage: `${pkg.name}@${pkg.version}`,
          tests,
          tarballSHA256,
          tarballFileCount: packedFiles.length,
          tarballSizeBytes: packInfo.size,
          unpackedSizeBytes: packInfo.unpackedSize,
          runtimeAudit: auditSummary,
          smokeDiffSummary: diffJson.summary,
          advisoryExitCode: advSmoke.status,
          failOnReliableExitCode: gateSmoke.status,
        },
        null,
        2,
      ),
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main();
