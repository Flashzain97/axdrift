# Contributing to Axdrift

For a non-security issue, [open a report](https://github.com/Flashzain97/axdrift/issues) with a small reproduction. Show the page before and after the change, what a keyboard user would experience, the expected finding and what Axdrift reported. Include sanitized output, the exact command and your OS, browser, Node and Axdrift versions. Report security concerns privately using [SECURITY.md](SECURITY.md).

## Local setup

Use a maintained Node.js LTS, preferably 24 or 26, and a sandbox-capable Chromium browser. Keep the compiled CLI compatible with 20.0.0 and newer. From a reviewed Axdrift source checkout run

```sh
npm ci --ignore-scripts
npm test
```

If you need a browser, run `node node_modules/playwright-core/cli.js install chromium` after installing dependencies. To choose an existing trusted browser, set `CHROME_PATH` or `PLAYWRIGHT_CHROME_PATH`. Run as a non-root user. Never disable the sandbox to make a check pass.

`npm test` compiles strict TypeScript and runs the Node test suite serially to limit peak browser memory. The tests use temporary local servers. Keep output out of source and fixture folders. Use `.axdrift-out/` for local reports.

## Making a change

- Keep browser orchestration and schema-versioned artifacts in `src/capture/`. Keep alignment, normalization, focus classification and diff logic pure and deterministic. Put presentation in `src/report/`.
- Include a failing example and a nearby harmless control. For timing-sensitive work, control the order of events and test the invariant. Record a failed attempt even when a subsequent run passes.
- Use `src/diff/tiers.ts` to review the effect of every rule under both profiles. Preserve the advisory CLI default. A possible regression or incomplete observation needs a warning, information or explicit uncertainty. A high-confidence blocker requires convincing evidence with an alternative explanation ruled out.
- Check normal wrapping, modal escape routes, composite widgets and actual traps separately. Distinguish descriptive edits from loss of a useful name. Consider text carets, animation, transparent overlays and incomplete keyboard walks before inferring a visual regression.
- Keep runtime dependencies small and free of paid services. Document license and security implications of changes. Use project-owned local fixtures. Never run an unfamiliar repository's install or build scripts on your host.

## Evidence and release checks

Develop on `fixtures/dev/`. When measuring the development set, build first, choose a new output name and preserve the raw results.

```sh
node scripts/run-benchmark.mjs --suite dev --runs 3 --out .axdrift-out/dev-review.json
```

Keep blind fixtures separate. Preserve the original cold results and hashes. Label every later evaluation of known examples as a replay. Report misses, false alarms, incomplete runs, fluctuations, latency, selection bias and sample sizes. The [evaluation report](https://github.com/Flashzain97/axdrift/blob/main/docs/EVALUATION.md) explains the historical results and limitations.

A proposed reliable rule needs evidence on real components. The project targets at least 95% repeatability and fewer than 5% blocking false positives on benign refactors. Include denominators and explain the uncertainty. Passing a small sample alone cannot establish either rate in production.

Run `npm run verify:release` for packaging changes. It needs registry access, npm and a working browser. It runs the suite, checks the production audit, checks the package contents, installs the archive with lifecycle scripts disabled and exercises both CLI exit modes on the bundled demo. A failed audit, unavailable check or skipped test needs investigation. Verification does not publish anything.
