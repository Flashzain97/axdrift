# Axdrift alpha evaluation

These measurements describe a small set of previously examined cases. The [machine-readable summary](evaluation.json) includes source hashes, commit IDs, both comparison directions and counts by rule. Captured page content, upstream builds and internal logs are excluded.

## Design and limitations

The corrected run used Node.js v26.15.0 on Windows. It resumed after a pause. The first six pairs used Chrome 159.0.8154.58 and the other ten used Chrome 159.0.8154.108. All 49 frozen implementation and configuration entries matched at resumption. Each pair used one browser patch for all repetitions. A separate check on the newer patch reproduced the earlier Primer #7915 findings in both directions and all 16 snapshot hashes. That check is excluded from scoring. Equivalence elsewhere is unproven, and timing includes different machine loads.

Stage 4B attempted 21 pairs. Nine could not be evaluated due to build, memory, dependency, revision or sanitization problems. All 12 evaluable pairs returned in Stage 4B.1 with four additional Spectrum refactors. The 16 pairs contain three Primer and 13 Spectrum changes, including six GitHub Pages comparisons. The eight benign or refactor pairs are all Spectrum. The sample is correlated and excludes the failed cases. There is no independent holdout here.

The two replays used 30 existing local builds. The file sets, checksums, byte counts and recorded revision IDs were checked against their local manifests and prior metadata. This cannot independently authenticate their upstream provenance. Each run used a single engine freeze, the same 75 target and 68 control story selections, both builds and three repetitions. That gives 858 captures and 858 separate snapshot attempts per replay. A separate browser context was used for each page. Axdrift and the raw axe comparison use the same page capture. The snapshot comparator serializes a Chromium CDP accessibility tree. It is a custom baseline, distinct from Playwright ARIA snapshots.

Raw axe changes count new serious or critical WCAG-tagged rule and selector fingerprints. Axdrift also aligns findings across selector shifts. Snapshots compare serialized hashes. The original runner dropped snapshot errors from change counts. Replays save error states separately, check HTTP and rendering failures, and bound snapshot readiness. A failed snapshot cannot count as stable.

| Implementation | Complete | Reliable | Advisory | All non-info | Inconclusive self-findings | Registered gate |
| --- | --- | --- | --- | --- | --- | --- |
| Original | 858/858 | 16/16 | 16/16 | 14/16 | 13 | Fail |
| Intermediate | 858/858 | 16/16 | 16/16 | 14/16 | 12 | Fail |
| Corrected | 857/858 | 15/16 | 14/16 | 13/16 | 9 | Fail |

Repeatability requires matching finding signatures across three runs **in both directions** and the relevant self-comparison conditions. The reliable score uses reliable blockers. The advisory score uses advisory non-info findings and checks for advisory self-warnings. The all-tier test additionally rejects non-info self-findings, including recurring uncertainty. Its failures do not necessarily mean the output changed. The final run failed this test on P-POS-1, S-GHP-6813, S-REF-3.

The intermediate run accidentally classified the loss of Escape dismissal as a new keyboard trap in four Primer stories. A controlled local probe verified that Enter on the focused Close button dismissed all four older dialogs. The corrected engine treats a possible dismissal control reached in a modal subcycle as uncertain. It does not activate arbitrary controls. A disabled or unreachable button cannot excuse the cycle. Separate Escape checks remain active. All 16 pairs were rerun after this correction.

### Unstable results and false alarms

The corrected replay did not meet the 95% reliable repeatability threshold. In Spectrum #6813 the complex modal had nine normalized AX nodes in some captures and twenty in others, including an extra menu and two Dismiss controls. The optional axe check reported aria-required-children inconsistently. It would have failed the gate in three of the four same-build comparisons. Those are false regression signals even if a defect exists in a particular state. Duplicate-name and visual focus findings also varied. The forward comparison showed an axe blocker only in the second repetition. The changing state does not establish the cause or demonstrate detection of the intended race.

The corrected Primer #7915 comparison retained four Escape warnings and no trap blockers on all three runs in reverse. Its eight inconclusive focus findings on unchanged captures count against all-tier repeatability even though the directional signatures matched. All scored runs kept axe enabled. The optional CI example omits axe after the evaluation, so the scores here cannot be attributed to that narrower gate.

In S-REF-3 the third after capture of `picker--open` timed out waiting for hydration. It returned HTTP 200 and all six snapshot hashes for that story matched. Axdrift reported incomplete evidence in both directions and one self-comparison. Across all three repetitions the benign cohort recorded 426 directional story checks, zero blockers, zero warnings and two inconclusive comparisons. The missing evidence was retained. The replay command exited 2 because an endpoint was incomplete.

In S-REF-4 the before version of `progress-circle--default` logged an error reading DEBUG from an undefined value in each of the three repetitions. The runner recorded all three as page errors. The pages rendered and these messages were not counted as capture failures. The cause is unconfirmed.

## Final measurements

The table uses the first repetition in the **after → before** direction, restricted to target stories for findings. For fixes this simulates reversing the fix. Counts are findings, except snapshot changes which count stories. The second column gives target plus control selections. Completion and per-pair median latency include both builds and all three repetitions. Unrelated controls and the other direction are in the JSON.

| Pair | Stories | Complete | Median ms | Axe added | AX changed | Blockers | Warnings | Inconclusive | All-tier repeatable |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P-POS-1 | 4 + 4 | 48/48 | 1526 | 0 | 0 | 0 | 4 | 0 | No |
| P-POS-3 | 8 + 4 | 72/72 | 1399 | 0 | 3 | 0 | 3 | 0 | Yes |
| P-POS-4 | 1 + 4 | 30/30 | 1426 | 3 | 1 | 3 | 0 | 0 | Yes |
| S-POS-1 | 5 + 4 | 54/54 | 1676 | 0 | 5 | 0 | 6 | 0 | Yes |
| S-POS-2 | 3 + 4 | 42/42 | 1448 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-POS-3 | 8 + 5 | 78/78 | 1251 | 2 | 2 | 1 | 26 | 0 | Yes |
| S-NEG-2 | 4 + 3 | 42/42 | 2122 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-NEG-3 | 2 + 4 | 36/36 | 2074 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-NEG-4 | 3 + 3 | 36/36 | 2080 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-GHP-6796 | 5 + 5 | 60/60 | 1510 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-GHP-6813 | 3 + 5 | 48/48 | 1700 | 0 | 0 | 0 | 0 | 1 | No |
| S-GHP-6913 | 3 + 5 | 48/48 | 1831 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-REF-1 | 8 + 4 | 72/72 | 1860 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-REF-2 | 8 + 4 | 72/72 | 2284 | 0 | 0 | 0 | 0 | 0 | Yes |
| S-REF-3 | 5 + 5 | 59/60 | 2301 | 0 | 0 | 0 | 0 | 0 | No |
| S-REF-4 | 5 + 5 | 60/60 | 2445 | 0 | 0 | 0 | 0 | 0 | Yes |

- Across the eight benign pairs in both directions the first run produced 0 blockers, 0 warnings and 0 inconclusive results in 142 story checks. This is an observed count only. The 136 unrelated-control checks overlap that set. Repeat measurements are dependent.
- The predefined thresholds were at least 95% reliable pair repeatability, at most 5% benign directions with blockers, at least 95% capture completeness, and strictly lower noise than the custom snapshot comparator on the four refactors. Completeness and the benign blocking threshold passed. Repeatability and strict superiority failed. The last condition compares non-info findings per check with changed snapshot stories per check. It failed with 0 findings versus 0 changed snapshots over 88 checks. Equal counts cannot prove lower noise. The registered gate remains failed.
- Reversing Primer #7915 produced four advisory Escape warnings where the two configured baselines recorded no changes. Primer #7099 produced three label warnings among eight targets and three snapshot changes. Primer #7603 yielded three axe-supported blockers on one target. Those three do not establish an independent advantage.
- Reversing Spectrum #6842 produced six disabled-state warnings. The forward direction also flagged six partial overlaps. Spectrum #5031 yielded substantial reachability noise, including nine experimental warnings in the forward direction. A roving widget can intentionally expose only one Tab stop. Raw axe added two fingerprints in reverse, compared with one Axdrift axe blocker. Review the individual cases before trusting a count.
- Known misses include the subtle border change in #6836, arrow-key skipping in #6796 and the asynchronous overlay race in #6813. An inconclusive focus check does not establish detection of that race. There is no defensible overall recall or general competitive ranking from this set.
- Of 858 captures, 54 rendered without normalized semantic AX nodes. The browser denied 1074 requests in 720 captures, including external font and avatar assets. Fallback fonts or images can alter visual behavior. Recorded page errors numbered 3. The run stored 0 assets in its static cache, so its timing cannot establish caching speedups.
- The pooled target median was 1828.5 ms and the nearest-rank 95th percentile was 2737 ms. These are per-capture timings on one Windows machine, excluding separate snapshot work. There were 0 snapshot errors. 142/143 selections had stable snapshot hashes on both sides across all repetitions.

Earlier synthetic evidence is separate. Phase 1 originally detected six of seven expected blocking cases on its held-out set and missed the async live region. After review the same set reached seven of seven. Neither result measures the current release on unseen data.
