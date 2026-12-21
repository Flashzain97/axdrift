import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCapture } from "../capture/index.js";
import { diffCaptures } from "../diff/index.js";
import { renderMarkdownReport } from "../report/markdown.js";

function withTempStorybook(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-int-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return fn(tmp).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

function storybookPage(bodyHtml: string, scriptJs = ""): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #fff; color: #111; }
    button:focus-visible, a:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
  </style></head><body><div id="storybook-root">${bodyHtml}</div><script>${scriptJs}</script></body></html>`;
}

test("Pass 1 fires zero programmatic onBlur events on above-the-fold controls", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: { "s--blur": { id: "s--blur", title: "T", name: "Blur", type: "story" } },
      }),
      "iframe.html": storybookPage(
        `<main><button id="b1">First</button><button id="b2">Second</button><div id="panel">Open</div></main>`,
        `window.__blurEvents = 0;
         document.getElementById('b1').addEventListener('blur', (e) => {
           // Only real Tab away to b2 is expected; programmatic blur with relatedTarget===null would collapse panel
           if (!e.relatedTarget) {
             window.__blurEvents++;
             document.getElementById('panel').style.display = 'none';
           }
         });`
      ),
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      assert.equal(cap.targets[0].completeness, "complete");
      assert.equal(cap.targets[0].keyboard.stops.length, 2);
      assert.equal(cap.targets[0].keyboard.stops[0].focusMetrics.classification, "strong");
      assert.equal(cap.targets[0].keyboard.stops[1].focusMetrics.classification, "strong");
    }
  );
});

test("Open Shadow DOM custom element Tab traversal and unreachable shadow button detection", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: { "s--shadow": { id: "s--shadow", title: "T", name: "Shadow", type: "story" } },
      }),
      "iframe.html": storybookPage(
        `<main><my-widget></my-widget></main>`,
        `class MyWidget extends HTMLElement {
           constructor() {
             super();
             const sr = this.attachShadow({ mode: 'open' });
             sr.innerHTML = '<style>button:focus-visible{outline:3px solid #1d4ed8;}</style><button id="s1">Save Shadow</button><button id="s2" tabindex="-1">Hidden Tab</button>';
           }
         }
         customElements.define('my-widget', MyWidget);`
      ),
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const t = cap.targets[0];
      assert.equal(t.keyboard.stops.length, 1);
      assert.equal(t.keyboard.stops[0].name, "Save Shadow");
      assert.equal(t.keyboard.stops[0].focusMetrics.classification, "strong");
      assert.equal(t.keyboard.unreachableClickables.length, 1);
      assert.equal(t.keyboard.unreachableClickables[0].name, "Hidden Tab");
    }
  );
});

test("Active modal excludes background controls, while non-modal role=dialog does not", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s--modal": { id: "s--modal", title: "T", name: "Modal", type: "story" },
          "s--nonmodal": { id: "s--nonmodal", title: "T", name: "NonModal", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html><head><style>
        button:focus-visible{outline:3px solid #1d4ed8;}
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');
        if (id === 's--modal') {
          root.innerHTML = '<main><button id="bg">Background</button><dialog open aria-modal="true" aria-label="Confirm"><button id="ok">OK</button></dialog></main>';
          const d = root.querySelector('dialog');
          d.addEventListener('keydown', (e) => {
            if (e.key === 'Tab') { e.preventDefault(); document.getElementById('ok').focus(); }
            if (e.key === 'Escape') d.removeAttribute('open');
          });
        } else {
          root.innerHTML = '<main><div role="dialog" aria-label="Drawer"><button id="d1">DrawerBtn</button></div><button id="pg">PageBtn</button></main>';
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const modalTarget = cap.targets.find((t) => t.id === "s--modal")!;
      assert.equal(modalTarget.keyboard.unreachableClickables.length, 0);
      assert.equal(modalTarget.keyboard.openDialogs[0].isModal, true);

      const nonModalTarget = cap.targets.find((t) => t.id === "s--nonmodal")!;
      assert.equal(nonModalTarget.keyboard.openDialogs[0].isModal, false);
      assert.equal(nonModalTarget.keyboard.stops.length, 2);
    }
  );
});

test("Truncated traversal reports INCOMPLETE_TRAVERSAL (inconclusive) without false unreachable alerts", async () => {
  const buttons = Array.from({ length: 12 }, (_, i) => `<button id="b${i}">Btn ${i}</button>`).join("");
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: { "s--many": { id: "s--many", title: "T", name: "Many", type: "story" } },
      }),
      "iframe.html": storybookPage(`<main>${buttons}</main>`),
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir, maxTabSteps: 5 });
      const t = cap.targets[0];
      assert.equal(t.completeness, "incomplete");
      assert.equal(t.keyboard.traversalTruncated, true);
      assert.equal(t.keyboard.unvisitedTabbableCount, 7);

      const diff = diffCaptures(cap, cap);
      assert.equal(diff.summary.blockingCount, 0);
      assert.equal(diff.summary.inconclusiveCount, 1);
      assert.equal(diff.findings[0].ruleId, "INCOMPLETE_TRAVERSAL");
      const mdReport = renderMarkdownReport(diff);
      assert.ok(mdReport.includes("INCOMPLETE / INCONCLUSIVE — Manual Review Required"));
      assert.ok(!mdReport.includes("— PASS"));
    }
  );
});

test("Stuck aria-busy=true marks capture incomplete and yields INCOMPLETE_CAPTURE", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: { "s--busy": { id: "s--busy", title: "T", name: "Busy", type: "story" } },
      }),
      "iframe.html": storybookPage(`<main aria-busy="true"><div role="progressbar">Loading...</div></main>`),
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      assert.equal(cap.targets[0].completeness, "incomplete");
      assert.ok(cap.targets[0].incompleteReasons.includes("still_aria_busy"));
      const diff = diffCaptures(cap, cap);
      assert.equal(diff.summary.inconclusiveCount, 1);
      assert.equal(diff.findings[0].ruleId, "INCOMPLETE_CAPTURE");
    }
  );
});

test("Ambient animated canvas behind outline:none button emits INCONCLUSIVE_FOCUS_CHECK", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: { "s--anim": { id: "s--anim", title: "T", name: "Anim", type: "story" } },
      }),
      "iframe.html": storybookPage(
        `<main style="position:relative;width:240px;height:120px;">
           <canvas id="bg" width="240" height="120" style="position:absolute;inset:0;"></canvas>
           <button id="btn" style="position:relative;z-index:2;background:transparent;outline:none;border:none;padding:12px 20px;">Watch</button>
         </main>`,
        `const ctx = document.getElementById('bg').getContext('2d');
         let f = 0;
         const draw = () => {
           f = (f + 17) % 360;
           ctx.fillStyle = 'hsl(' + f + ', 85%, 55%)';
           ctx.fillRect(0, 0, 240, 120);
         };
         draw();
         setInterval(draw, 20);`
      ),
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir, settleMs: 120 });
      const stop = cap.targets[0].keyboard.stops[0];
      assert.ok(stop, "Should visit the button");
      assert.equal(stop.focusMetrics.classification, "inconclusive");

      const base = { ...cap, targets: [{ ...cap.targets[0] }] };
      const diff = diffCaptures(base, cap);
      assert.equal(diff.summary.blockingCount, 0);
      assert.equal(diff.summary.inconclusiveCount, 1);
      assert.equal(diff.findings[0].ruleId, "INCONCLUSIVE_FOCUS_CHECK");
    }
  );
});

test("AccName 1.2 keeps unlabelled <main> landmarkPath invariant across copy changes and tracks 280ms timers", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s--landmark": { id: "s--landmark", title: "T", name: "Landmark", type: "story" },
          "s--async280": { id: "s--async280", title: "T", name: "Async280", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><style>
        body { margin: 0; }
        button:focus-visible { outline: 3px solid #1d4ed8; }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');
        if (id === 's--landmark') {
          root.innerHTML = '<main><p>Different Copy Here</p><button id="go">Continue</button></main>';
        } else {
          root.innerHTML = '<main><button id="async-btn">Initial</button></main>';
          setTimeout(() => {
            document.getElementById('async-btn').textContent = 'Hydrated Ready';
          }, 280);
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const landmarkTarget = cap.targets.find((t) => t.id === "s--landmark")!;
      assert.deepEqual(landmarkTarget.keyboard.stops[0]?.landmarkPath, ["main"]);

      const asyncTarget = cap.targets.find((t) => t.id === "s--async280")!;
      assert.equal(asyncTarget.completeness, "complete");
      assert.equal(asyncTarget.keyboard.stops[0]?.name, "Hydrated Ready");
    },
  );
});

test("Empty modal ignores Escape, modal sub-cycle trap triggers unintentional_trap, and pointer-events:none overlay triggers full occlusion", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s--emptymodal": { id: "s--emptymodal", title: "T", name: "EmptyModal", type: "story" },
          "s--modalsubtrap": { id: "s--modalsubtrap", title: "T", name: "ModalSubTrap", type: "story" },
          "s--pointernone": { id: "s--pointernone", title: "T", name: "PointerNone", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><style>
        body { margin: 0; }
        button:focus-visible { outline: 3px solid #1d4ed8; }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');
        if (id === 's--emptymodal') {
          root.innerHTML = '<main><dialog open aria-modal="true" aria-label="Empty"><p>Stuck</p></dialog></main>';
        } else if (id === 's--modalsubtrap') {
          root.innerHTML = '<main><dialog open aria-modal="true" aria-label="TwoBtns"><button id="m1">One</button><button id="m2">Two</button></dialog></main>';
          document.getElementById('m1').addEventListener('keydown', (e) => {
            if (e.key === 'Tab' || e.key === 'Escape') { e.preventDefault(); document.getElementById('m1').focus(); }
          });
        } else {
          root.innerHTML = '<main><button id="covered" style="margin:20px;padding:10px 20px;">Behind Curtain</button><div style="position:fixed;inset:0;background:rgba(0,0,0,0.85);pointer-events:none;z-index:50;"></div></main>';
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const emptyModal = cap.targets.find((t) => t.id === "s--emptymodal")!;
      assert.equal(emptyModal.keyboard.openDialogs[0]?.isModal, true);
      assert.equal(emptyModal.keyboard.openDialogs[0]?.escapeDismissedOrExited, false);

      const modalTrap = cap.targets.find((t) => t.id === "s--modalsubtrap")!;
      assert.equal(modalTrap.keyboard.cycleKind, "unintentional_trap");

      const pointerNone = cap.targets.find((t) => t.id === "s--pointernone")!;
      assert.equal(pointerNone.keyboard.stops[0]?.occlusion, "full");
    },
  );
});

test("Inherited cursor:pointer inside <a><span> does not trigger unreachable clickable, while pre-load 120ms ticker fails to settle and 2000ms polling settles cleanly", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s--wrappedspan": { id: "s--wrappedspan", title: "T", name: "WrappedSpan", type: "story" },
          "s--ticker120": { id: "s--ticker120", title: "T", name: "Ticker120", type: "story" },
          "s--poll2000": { id: "s--poll2000", title: "T", name: "Poll2000", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><style>
        a:focus-visible, button:focus-visible { outline: 3px solid #1d4ed8; }
        a { cursor: pointer; }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');
        if (id === 's--wrappedspan') {
          root.innerHTML = '<nav><a href="#dash"><span style="cursor:pointer;">Dashboard</span></a><a href="#docs"><span>Docs</span></a></nav>';
        } else if (id === 's--ticker120') {
          root.innerHTML = '<main><button id="ok">Pause</button><div id="feed">0</div></main>';
          let n = 0;
          setInterval(() => {
            document.getElementById('feed').textContent = String(++n);
          }, 120);
        } else {
          root.innerHTML = '<main><button id="ok">Refresh</button><div id="poll">Ready</div></main>';
          setInterval(() => {
            document.getElementById('poll').textContent = 'Synced';
          }, 2000);
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const wrapped = cap.targets.find((t) => t.id === "s--wrappedspan")!;
      assert.equal(wrapped.completeness, "complete");
      assert.equal(wrapped.keyboard.unreachableClickables.length, 0);

      const ticker = cap.targets.find((t) => t.id === "s--ticker120")!;
      assert.equal(ticker.completeness, "incomplete");
      assert.ok(ticker.incompleteReasons.includes("hydration_timeout"));

      const poll = cap.targets.find((t) => t.id === "s--poll2000")!;
      assert.equal(poll.completeness, "complete");
    },
  );
});

test("Above-the-fold blur-vanishing control in Pass 1 marks focus check inconclusive cleanly and 15% top overlap triggers partial occlusion", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s--blurvanish": { id: "s--blurvanish", title: "T", name: "BlurVanish", type: "story" },
          "s--edgeoverlap": { id: "s--edgeoverlap", title: "T", name: "EdgeOverlap", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><style>
        body { margin: 0; }
        button:focus-visible { outline: 3px solid #1d4ed8; }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');
        if (id === 's--blurvanish') {
          root.innerHTML = '<main><button id="ephemeral">Temporary</button><button id="next-btn">Next</button></main>';
          const eph = document.getElementById('ephemeral');
          eph.addEventListener('blur', () => { eph.style.display = 'none'; });
        } else {
          root.innerHTML = '<main><div style="position:fixed;top:0;left:0;right:0;height:28px;background:#0f172a;z-index:50;"></div><button id="edge-btn" style="margin-top:21px;height:40px;width:140px;padding:0;">Edge Target</button></main>';
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const vanish = cap.targets.find((t) => t.id === "s--blurvanish")!;
      assert.equal(vanish.completeness, "complete");
      assert.equal(vanish.keyboard.stops[0]?.focusMetrics.classification, "inconclusive");

      const edge = cap.targets.find((t) => t.id === "s--edgeoverlap")!;
      assert.equal(edge.keyboard.stops[0]?.occlusion, "partial");
    },
  );
});

test("Tall scrollable page keeps scrolled Pass-1 buttons strong, scores scrolled Pass-2 #0b5fff outlines >=4.5:1, and flags blur-vanishing Pass-1 control inconclusive", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s--tallscroll": { id: "s--tallscroll", title: "T", name: "TallScroll", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><style>
        body { margin: 0; padding: 24px; background: #ffffff; color: #0f172a; }
        button { padding: 8px 14px; border: 1px solid #cbd5e1; border-radius: 6px; background: #f8fafc; cursor: pointer; }
        button:focus { outline: 2px solid #0b5fff; outline-offset: 2px; }
      </style></head><body><div id="storybook-root"></div><script>
        const root = document.getElementById('storybook-root');
        root.innerHTML = '<main>'
          + '<div style="display:flex;gap:12px;">'
          + '  <button type="button" id="top-1">Top Action 1</button>'
          + '  <button type="button" id="ephemeral-top">Pin Temporary</button>'
          + '  <button type="button" id="top-2">Top Action 2</button>'
          + '</div>'
          + '<div style="height:1600px;"></div>'
          + '<div style="display:flex;gap:12px;">'
          + '  <button type="button" id="bottom-1">Bottom Action 1</button>'
          + '  <button type="button" id="bottom-2">Bottom Action 2</button>'
          + '</div>'
          + '</main>';
        const eph = document.getElementById('ephemeral-top');
        eph.addEventListener('blur', () => { eph.style.display = 'none'; });
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const target = cap.targets.find((t) => t.id === "s--tallscroll")!;
      assert.equal(target.completeness, "complete");

      const top1 = target.keyboard.stops.find((s) => s.name === "Top Action 1")!;
      const top2 = target.keyboard.stops.find((s) => s.name === "Top Action 2")!;
      const vanish = target.keyboard.stops.find((s) => s.name === "Pin Temporary")!;
      const bot1 = target.keyboard.stops.find((s) => s.name === "Bottom Action 1")!;
      const bot2 = target.keyboard.stops.find((s) => s.name === "Bottom Action 2")!;

      assert.equal(top1.focusMetrics.classification, "strong");
      assert.equal(top2.focusMetrics.classification, "strong");
      assert.equal(vanish.focusMetrics.classification, "inconclusive");
      assert.equal(bot1.focusMetrics.classification, "strong");
      assert.equal(bot2.focusMetrics.classification, "strong");
      assert.ok(
        bot1.focusMetrics.p75ContrastRatio >= 4.5,
        `Expected Bottom Action 1 p75 >= 4.5, got ${bot1.focusMetrics.p75ContrastRatio}`,
      );
      assert.ok(
        bot2.focusMetrics.p75ContrastRatio >= 4.5,
        `Expected Bottom Action 2 p75 >= 4.5, got ${bot2.focusMetrics.p75ContrastRatio}`,
      );
    },
  );
});

test("Delayed dynamic Storybook <script> bundle mounts cleanly before AX/keyboard capture, and sb-show-errordisplay triggers storybook_error", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s--asyncchunk": { id: "s--asyncchunk", title: "T", name: "AsyncChunk", type: "story" },
          "s--sberror": { id: "s--sberror", title: "T", name: "SbError", type: "story" },
        },
      }),
      "delayed-bundle.js": `
        setTimeout(() => {
          const root = document.getElementById('storybook-root');
          if (!root) return;
          root.innerHTML = '<main><button type="button" id="delayed-cta">Launch Build</button></main>';
          document.body.className = 'sb-show-main';
        }, 350);
      `,
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><style>
        body { margin: 0; padding: 24px; background: #ffffff; }
        button:focus { outline: 2px solid #0b5fff; outline-offset: 2px; }
      </style></head><body class="sb-show-preparing-story"><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        if (id === 's--asyncchunk') {
          const s = document.createElement('script');
          s.src = '/delayed-bundle.js';
          document.head.appendChild(s);
        } else {
          document.body.className = 'sb-show-errordisplay';
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const asyncChunk = cap.targets.find((t) => t.id === "s--asyncchunk")!;
      assert.equal(asyncChunk.completeness, "complete");
      assert.ok(asyncChunk.axNodes.length >= 1, "Expected mounted AX nodes");
      assert.equal(asyncChunk.keyboard.stops.length, 1);
      assert.equal(asyncChunk.keyboard.stops[0]?.name, "Launch Build");
      assert.equal(asyncChunk.blockedRequests?.length ?? 0, 0);

      const sbErr = cap.targets.find((t) => t.id === "s--sberror")!;
      assert.equal(sbErr.completeness, "incomplete");
      assert.ok(sbErr.incompleteReasons.includes("storybook_error"));
    },
  );
});
