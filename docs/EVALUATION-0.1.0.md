# Axdrift 0.1.0 historical replay

[Measurement data and hashes](evaluation-0.1.0.json) · [Historical alpha results](EVALUATION.md)

This run used Node.js v26.15.1, Chromium 159.0.8154.113 on Windows and the versioned capture and comparison code in this release. It started on 2027-01-02 UTC. All 16 pairs are reused historical examples. The earlier alpha evaluation reused 12 pairs and introduced four structural refactors. None is an independent holdout for 0.1.0.

## Three repetitions in both directions

| Version | Complete captures | Reliable blockers | Advisory findings | All non-info | Overall registered criteria |
| --- | ---: | ---: | ---: | ---: | --- |
| Final alpha | 857/858 | 15/16 | 14/16 | 13/16 | Fail |
| 0.1.0 | 858/858 | 16/16 | 16/16 | 14/16 | Fail |

The reliable result is 100%. Its descriptive 95% Wilson interval runs from 80.64% to 100%. These overlapping examples come from just two projects. Repeatability measures agreement under the test conditions. It cannot establish general accuracy, false-positive rates on new projects or WCAG conformance.

The 30 local Storybook builds matched their recorded file hashes and counts. Local integrity does not independently authenticate upstream provenance. Each run used the same 75 selected target and 68 control stories, both builds and three rounds. Captures ran with axe and the default Tab budget, a 30-second target limit and fresh sandboxed contexts. On this 8 GB workstation, each round waited for more than 384 MiB of available memory. Axdrift and the separate snapshot browser ran sequentially. Scheduling changed, but story selection, repetitions, comparator code, cutoffs and the scoring rules were retained.

The 48 raw rounds were checked against their recorded hashes and the comparisons recomputed. 858/858 conventional snapshot hashes were verified, with 0 snapshot errors. 141/143 story selections had repeatable snapshot hashes on both sides. All 858 Axdrift captures completed.

## What was measured

Each pair needs identical finding signatures across all three repetitions in both directions. Reliable and advisory scores also check the corresponding same-build blockers and warnings. The broader column rejects non-informational findings on unchanged builds, including reproducible uncertainty. Pairs missing that broader test — P-POS-1, S-GHP-6813. Across the same-build checks there were 0 blockers, 0 warnings and 16 inconclusive findings.

| Predefined criterion | Observed | Result |
| --- | --- | --- |
| At least 95% reliable repeatability | 16/16 | Pass |
| At most 5% benign directions with blockers | 0/16 | Pass |
| At least 95% capture completeness | 858/858 | Pass |
| Strictly lower noise on four refactors | 0 findings and 0 changed snapshots in 88 checks | Fail |

The last test compares non-info findings per story check with changed custom Chromium accessibility-tree snapshots per check. Equal counts fail the strict test. The baseline is a project-specific serializer, different from Playwright ARIA snapshots. The axe comparator counts newly observed rule and raw selector fingerprints from the same capture. Axdrift additionally matches computed roles and names.

## All historical pairs

Finding and comparator counts below cover target stories on the first reverse comparison (after to before). For fixes, this simulates reverting the change. Captures and median milliseconds include controls and both builds across all three repetitions. The final three columns are the repeatability results.

| Pair | Target + control | Complete | Median ms | Axe added | AX changed | Blocking | Warning | Uncertain | Reliable | Advisory | All |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| [P-POS-1](https://github.com/primer/react/pull/7915) | 4 + 4 | 48/48 | 2795 | 0 | 0 | 0 | 4 | 0 | yes | yes | no |
| [P-POS-3](https://github.com/primer/react/pull/7099) | 8 + 4 | 72/72 | 3084 | 0 | 3 | 0 | 3 | 0 | yes | yes | yes |
| [P-POS-4](https://github.com/primer/react/pull/7603) | 1 + 4 | 30/30 | 3137 | 3 | 1 | 3 | 0 | 0 | yes | yes | yes |
| [S-POS-1](https://github.com/adobe/spectrum-web-components/pull/6842) | 5 + 4 | 54/54 | 3516 | 0 | 5 | 0 | 6 | 0 | yes | yes | yes |
| [S-POS-2](https://github.com/adobe/spectrum-web-components/pull/6836) | 3 + 4 | 42/42 | 3094 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-POS-3](https://github.com/adobe/spectrum-web-components/pull/5031) | 8 + 5 | 78/78 | 3315 | 2 | 2 | 1 | 26 | 8 | yes | yes | yes |
| [S-NEG-2](https://github.com/adobe/spectrum-web-components/pull/6969) | 4 + 3 | 42/42 | 3089 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-NEG-3](https://github.com/adobe/spectrum-web-components/pull/6947) | 2 + 4 | 36/36 | 3152 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-NEG-4](https://github.com/adobe/spectrum-web-components/pull/6976) | 3 + 3 | 36/36 | 3039 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-GHP-6796](https://github.com/adobe/spectrum-web-components/pull/6796) | 5 + 5 | 60/60 | 3265 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-GHP-6813](https://github.com/adobe/spectrum-web-components/pull/6813) | 3 + 5 | 48/48 | 3258 | 0 | 0 | 0 | 0 | 2 | yes | yes | no |
| [S-GHP-6913](https://github.com/adobe/spectrum-web-components/pull/6913) | 3 + 5 | 48/48 | 3243 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-REF-1](https://github.com/adobe/spectrum-web-components/pull/6954) | 8 + 4 | 72/72 | 3079 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-REF-2](https://github.com/adobe/spectrum-web-components/pull/6831) | 8 + 4 | 72/72 | 3020 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-REF-3](https://github.com/adobe/spectrum-web-components/pull/6005) | 5 + 5 | 60/60 | 3198 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |
| [S-REF-4](https://github.com/adobe/spectrum-web-components/pull/5881) | 5 + 5 | 60/60 | 3067 | 0 | 0 | 0 | 0 | 0 | yes | yes | yes |

## Limits of the evidence

Completion measures whether the checker collected the required evidence. It does not guarantee a fault-free page. Of the 858 captures, 54 rendered without normalized semantic nodes. In the earlier build of S-REF-4 the progress-circle control story raised a JavaScript error reading `DEBUG` in each of three repetitions. It still rendered. These observations remain in the totals. The static asset cache recorded zero stores, so this run cannot establish a caching speedup.

The first repetition in both directions recorded 0 blockers, 0 warnings and 0 inconclusive findings on 142 benign story checks. The earlier Stage 4B selection excluded nine of 21 pairs that could not be prepared. Controls overlap and repeated measurements are dependent.

The median capture took 3137 ms and the 95th percentile took 3848 ms. Browser and machine load varied. There were 3 page errors and 1074 denied requests across 720 captures. Unavailable external resources can affect the rendering. The raw captures include third-party content and remain private.

## What changed during review

All 858 browser captures and all comparator observations came from the same frozen capture implementation. The first analysis used [the initial comparison code](https://github.com/Flashzain97/axdrift/commit/79661c52b4c2f119aa5afccc98ad5628224c6042). On Spectrum #5031 a shadow host gained an ID while the unnamed inner button stayed unchanged. Comparing fingerprints too strictly reported that pre-existing violation as new in both directions.

We reproduced this with a separate synthetic component, restored matching for the same anchored leaf when a host gains or loses an ID, and tested conflicting IDs and duplicate instances. We reproduced every original pair score from the recorded data, then recomputed all 48 rounds using the corrected diff. Only the spurious button-name finding changed, once per direction in all three repetitions. The separate invalid ARIA value remained visible. The original analysis had 16/16 reliable, 16/16 advisory and 14/16 all-non-info repeatability. This is a post-review replay on known data.

## What the figures mean

The historical builds yielded 144 individual arrow probes across menus, radio groups and tablists, including directions in which focus stayed still. No qualifying listbox was exercised by this historical sample. Separate controlled browser tests cover all four roles. The two checks of each widget share its live state. Starting positions can differ, so the detector withholds a warning if it cannot make a comparable observation.

- Reversing Primer #7915 kept four Escape warnings per run and zero new keyboard-trap blockers. A separate historical manual check found that pressing Enter on Close still dismissed each dialog. This is one fix across four stories.
- Spectrum #6813's complex modal exposed 20 normalized nodes and one `aria-required-children` issue in all six captures. The alpha recorded three false axe blockers in four same-build comparisons. This replay produced zero on that modal. A consistent underlying issue still needs review. The rapid open, close and disconnect sequence for the upstream race was not exercised.
- Spectrum #6005's open picker completed 6/6 captures. That is evidence for this fixture and browser. The runtime limit remains in effect.
- The two visible menus in #6796 responded alike in both versions. The historical hidden-item and right-to-left change remains undetected. Synthetic tests separately exercise roving focus and active descendants in tablists, menus, listboxes and radio groups. The detector tries two keys in the current state. It cannot exhaust a widget's interaction paths.
- The subtle border change in Spectrum #6836 still requires manual review. In #6842 the reverse comparison warned about disabled controls, while forward partial-overlap warnings still need human review. In #5031 roving focus makes reachability noisy and the initial menu focus positions differ, leaving inconclusive comparisons.
- These cases concern historical builds. They do not demonstrate current defects in upstream projects. Continue single-build accessibility checks and manual testing.
