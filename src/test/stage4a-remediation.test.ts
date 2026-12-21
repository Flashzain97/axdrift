import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { runCapture } from "../capture/index.js";
import { diffCaptures } from "../diff/index.js";
import { renderMarkdownReport } from "../report/markdown.js";

function withTempStorybook(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-s4a1-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return fn(tmp).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

function page(body: string, extraCss = "", script = ""): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #fff; color: #111; }
    button:focus-visible, input:focus-visible, a:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
    ${extraCss}
  </style></head><body><div id="storybook-root">${body}</div><script>${script}</script></body></html>`;
}

test("Stage 4A.1 keyboard reachability: associated <label cursor:pointer>, native radio groups, aria-disabled, Shadow delegatesFocus, nested menus, and SR overlay sentinels", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "r--labels": { id: "r--labels", title: "R", name: "Labels", type: "story" },
          "r--radio-ok": { id: "r--radio-ok", title: "R", name: "RadioOk", type: "story" },
          "r--radio-broken": { id: "r--radio-broken", title: "R", name: "RadioBroken", type: "story" },
          "r--aria-disabled": { id: "r--aria-disabled", title: "R", name: "AriaDisabled", type: "story" },
          "r--shadow-delegates": { id: "r--shadow-delegates", title: "R", name: "ShadowDelegates", type: "story" },
          "r--nested-menu": { id: "r--nested-menu", title: "R", name: "NestedMenu", type: "story" },
          "r--sr-popover-dismiss": { id: "r--sr-popover-dismiss", title: "R", name: "SrPopoverDismiss", type: "story" },
          "r--modal-radio-delegates": { id: "r--modal-radio-delegates", title: "R", name: "ModalRadioDelegates", type: "story" },
          "r--nondelegated-broken": { id: "r--nondelegated-broken", title: "R", name: "NonDelegatedBroken", type: "story" },
          "r--closed-overlay-trigger": { id: "r--closed-overlay-trigger", title: "R", name: "ClosedOverlayTrigger", type: "story" },
          "r--hidden-label-target": { id: "r--hidden-label-target", title: "R", name: "HiddenLabelTarget", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
        body { font-family: system-ui, sans-serif; margin: 24px; background: #fff; color: #111; }
        button:focus-visible, input:focus-visible, [role="menuitem"]:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
        label { cursor: pointer; }
        .sr-only-wrap { position: fixed; top: 0; left: 0; width: 1px; height: 1px; overflow: hidden; clip: rect(0px, 0px, 0px, 0px); }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');
        if (id === 'r--labels') {
          root.innerHTML = '<main><form><input id="cb1" type="checkbox"><label for="cb1">Accept Terms</label><input id="dis-cb" type="checkbox" disabled><label for="dis-cb" style="cursor:pointer">Disabled Option</label></form><label id="orphan" style="cursor:pointer">Orphan Fake Link</label></main>';
        } else if (id === 'r--radio-ok') {
          root.innerHTML = '<main><form><input type="radio" name="choice" value="a" id="ra"><label for="ra">A</label><input type="radio" name="choice" value="b" id="rb"><label for="rb">B</label><input type="radio" name="choice" value="c" id="rc"><label for="rc">C</label></form></main>';
        } else if (id === 'r--radio-broken') {
          root.innerHTML = '<main><form><input type="radio" name="broken" tabindex="-1" id="r1"><input type="radio" name="broken" tabindex="-1" id="r2"><input type="radio" name="broken" tabindex="-1" id="r3"></form></main>';
        } else if (id === 'r--aria-disabled') {
          root.innerHTML = '<main><button aria-disabled="true" id="loading-btn">Loading</button></main>';
        } else if (id === 'r--shadow-delegates') {
          class SpCb extends HTMLElement {
            constructor() {
              super();
              const sr = this.attachShadow({ mode: 'open', delegatesFocus: true });
              sr.innerHTML = '<style>input:focus-visible{outline:3px solid #1d4ed8;}</style><input id="in" type="checkbox">';
            }
          }
          customElements.define('sp-cb', SpCb);
          root.innerHTML = '<main><sp-cb tabindex="0" aria-label="First"></sp-cb><sp-cb tabindex="0" aria-label="Second"></sp-cb><div id="broken-host" tabindex="-1" style="cursor:pointer;width:80px;height:24px;">Broken Click</div></main>';
        } else if (id === 'r--nested-menu') {
          class OuterMenuHost extends HTMLElement {
            constructor() {
              super();
              const sr = this.attachShadow({ mode: 'open' });
              sr.innerHTML = '<style>[role="menuitem"]:focus-visible{outline:3px solid #1d4ed8;}</style><div role="menu" id="main-menu"><div role="menuitem" tabindex="0">Primary Item</div><div role="menu" aria-label="Submenu"><div role="menuitem" tabindex="-1">Nested Submenu Item</div></div></div><div role="menu" id="second-menu"><div role="menuitem" tabindex="-1">Unvisited Separate Menu Item</div></div>';
            }
          }
          customElements.define('outer-menu-host', OuterMenuHost);
          root.innerHTML = '<main><outer-menu-host></outer-menu-host></main>';
        } else if (id === 'r--sr-popover-dismiss') {
          root.innerHTML = '<main><div role="dialog" style="position:fixed;top:20px;left:20px;width:240px;height:140px;background:#fff;border:1px solid #333;"><button id="close-vis">Close</button><div class="sr-only-wrap"><button id="sr-dismiss" tabindex="-1" style="width:16px;height:6px;">Dismiss</button></div><button id="vis-dismiss" tabindex="-1" style="width:16px;height:6px;">Dismiss</button></div></main>';
        } else if (id === 'r--modal-radio-delegates') {
          class MDel extends HTMLElement {
            constructor() {
              super();
              const sr = this.attachShadow({ mode: 'open', delegatesFocus: true });
              sr.innerHTML = '<style>input:focus-visible{outline:3px solid #1d4ed8;}</style><input id="mc" type="checkbox">';
            }
          }
          customElements.define('m-del', MDel);
          root.innerHTML = '<main><button id="bg-outside">Outside</button><dialog open aria-modal="true" aria-label="Settings"><form><input type="radio" name="mgrp" id="mr1" value="1"><input type="radio" name="mgrp" id="mr2" value="2"><input type="radio" name="mgrp" id="mr3" value="3"></form><m-del tabindex="0" aria-label="Agree"></m-del></dialog></main>';
          const dlg = root.querySelector('dialog');
          const m1 = root.querySelector('#mr1');
          const mdel = root.querySelector('m-del');
          dlg.addEventListener('keydown', (e) => {
            if (e.key === 'Tab') {
              e.preventDefault();
              const active = (root.getRootNode() === document ? document.activeElement : null);
              if (e.shiftKey) m1.focus();
              else if (mdel && active !== mdel) mdel.focus();
              else m1.focus();
            }
            if (e.key === 'Escape') dlg.removeAttribute('open');
          });
        } else if (id === 'r--nondelegated-broken') {
          class NonDelHost extends HTMLElement {
            constructor() {
              super();
              const sr = this.attachShadow({ mode: 'open', delegatesFocus: false });
              sr.innerHTML = '<style>button:focus-visible{outline:3px solid #1d4ed8;}</style><button id="inner-ok">Inner OK</button>';
            }
          }
          customElements.define('non-del-host', NonDelHost);
          root.innerHTML = '<main><non-del-host style="cursor:pointer;display:inline-block;padding:8px;" aria-label="Host Action"></non-del-host></main>';
        } else if (id === 'r--closed-overlay-trigger') {
          class SpOverlayClosed extends HTMLElement {}
          customElements.define('sp-overlay', SpOverlayClosed);
          root.innerHTML = '<main><sp-overlay><button id="trig-unreach" tabindex="-1" style="opacity:0.01">Hidden Closed Trig</button></sp-overlay><button id="vis">Visible</button></main>';
        } else if (id === 'r--hidden-label-target') {
          root.innerHTML = '<main><input id="hidden-cb" type="checkbox" style="display:none"><label for="hidden-cb" style="cursor:pointer">Hidden Toggle Label</label></main>';
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });

      // 1. <label for="cb1"> exempted, orphan <label> flagged
      const labelsT = cap.targets.find((t) => t.id === "r--labels")!;
      assert.equal(labelsT.keyboard.unreachableClickables.length, 1);
      assert.equal(labelsT.keyboard.unreachableClickables[0]?.name, "Orphan Fake Link");

      // 2. Reachable native radio group counts 1 tabbable stop & 0 unreachable
      const radioOk = cap.targets.find((t) => t.id === "r--radio-ok")!;
      assert.equal(radioOk.keyboard.totalTabbableCount, 1);
      assert.equal(radioOk.keyboard.stops.length, 1);
      assert.equal(radioOk.keyboard.unreachableClickables.length, 0);
      assert.equal(radioOk.keyboard.unvisitedTabbableCount, 0);

      // 3. Completely unreachable native radio group still flags all 3 radios
      const radioBroken = cap.targets.find((t) => t.id === "r--radio-broken")!;
      assert.equal(radioBroken.keyboard.stops.length, 0);
      assert.equal(radioBroken.keyboard.unreachableClickables.length, 3);

      // 4. aria-disabled="true" keeps totalTabbableCount === 1 and unvisitedTabbableCount === 0
      const ariaDisabled = cap.targets.find((t) => t.id === "r--aria-disabled")!;
      assert.equal(ariaDisabled.keyboard.totalTabbableCount, 1);
      assert.equal(ariaDisabled.keyboard.stops.length, 1);
      assert.equal(ariaDisabled.keyboard.unvisitedTabbableCount, 0);

      // 5. Shadow delegatesFocus hosts: reached children exempt hosts, broken sibling stays flagged
      const shadowDel = cap.targets.find((t) => t.id === "r--shadow-delegates")!;
      assert.equal(shadowDel.keyboard.totalTabbableCount, 2);
      assert.equal(shadowDel.keyboard.stops.length, 2);
      assert.equal(shadowDel.keyboard.unreachableClickables.length, 1);
      assert.equal(shadowDel.keyboard.unreachableClickables[0]?.name, "Broken Click");

      // 6. Nested shadow menu submenu inherits outermost menu, separate unvisited menu stays flagged
      const nestedMenu = cap.targets.find((t) => t.id === "r--nested-menu")!;
      assert.equal(nestedMenu.keyboard.unreachableClickables.length, 1);
      assert.equal(
        nestedMenu.keyboard.unreachableClickables[0]?.name,
        "Unvisited Separate Menu Item",
      );

      // 7. SR-only hidden tabindex=-1 dismiss excluded, whereas visible 16x6 "Dismiss" without SR CSS stays flagged
      const srPopover = cap.targets.find((t) => t.id === "r--sr-popover-dismiss")!;
      assert.equal(srPopover.keyboard.unreachableClickables.length, 1);
      assert.equal(srPopover.keyboard.unreachableClickables[0]?.name, "Dismiss");

      // 8. Compliant active modal containing native radio group + delegatesFocus custom element must NOT trigger NEW_KEYBOARD_TRAP
      const modalRadio = cap.targets.find((t) => t.id === "r--modal-radio-delegates")!;
      assert.equal(modalRadio.keyboard.totalTabbableCount, 2); // 1 modal radio group + 1 modal delegated checkbox (background excluded in modal scope)
      assert.equal(modalRadio.keyboard.unvisitedTabbableCount, 0);
      assert.equal(modalRadio.keyboard.cycleKind, "modal_containment");
      const modalSelfDiff = diffCaptures(
        { schemaVersion: "0.2", capturedAt: cap.capturedAt, sourceType: "storybook", targets: [modalRadio] },
        { schemaVersion: "0.2", capturedAt: cap.capturedAt, sourceType: "storybook", targets: [modalRadio] },
      );
      assert.equal(modalSelfDiff.summary.blockingCount, 0);
      assert.ok(renderMarkdownReport(modalSelfDiff).includes("pixel-contrast regression heuristics"));

      // 9. delegatesFocus: false unreachable host MUST remain flagged even when inner shadow button is visited
      const nonDelBroken = cap.targets.find((t) => t.id === "r--nondelegated-broken")!;
      assert.equal(nonDelBroken.keyboard.stops.length, 1);
      assert.equal(nonDelBroken.keyboard.unreachableClickables.length, 1);
      assert.equal(nonDelBroken.keyboard.unreachableClickables[0]?.name, "Host Action");

      // 10. Closed custom <sp-overlay> does not masquerade as an open active overlay wrapper
      const closedOverlay = cap.targets.find((t) => t.id === "r--closed-overlay-trigger")!;
      assert.equal(closedOverlay.keyboard.openDialogs.length, 0);
      assert.ok(
        closedOverlay.keyboard.unreachableClickables.some((c) => c.name === "Hidden Closed Trig"),
      );

      // 11. <label for> pointing to display:none checkbox MUST stay flagged in unreachableClickables
      const hiddenLbl = cap.targets.find((t) => t.id === "r--hidden-label-target")!;
      assert.equal(hiddenLbl.keyboard.unreachableClickables.length, 1);
      assert.equal(hiddenLbl.keyboard.unreachableClickables[0]?.name, "Hidden Toggle Label");
    },
  );
});

test("Stage 4A.1 finite CSS transition waiting (including shadow sibling ring) stabilizes focus checks while ignoring infinite keyframes", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: { "r--css-trans": { id: "r--css-trans", title: "R", name: "CssTrans", type: "story" } },
      }),
      "iframe.html": page(
        `<main><div class="spinner" aria-hidden="true"></div><trans-cb></trans-cb><div class="light-row"><input id="light-in" type="checkbox"><span id="light-box"></span><label for="light-in">Light Sibling Checkbox</label></div></main>`,
        `@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
         .spinner { width: 14px; height: 14px; border: 2px solid #999; animation: spin 1s linear infinite; margin-bottom: 12px; }
         .light-row { position: relative; width: 220px; height: 32px; display: flex; align-items: center; padding-left: 28px; margin-top: 8px; }
         #light-in { position: absolute; inset: 0; opacity: 0.0001; margin: 0; cursor: pointer; }
         #light-box { position: absolute; left: 4px; top: 8px; width: 16px; height: 16px; border: 2px solid #555; border-radius: 3px; background: #fff; }
         #light-box::after { content: ""; position: absolute; inset: -5px; border-radius: 5px; outline: 3px solid transparent; transition: outline-color 140ms linear; }
         #light-in:focus-visible ~ #light-box::after { outline-color: #0265dc; }`,
        `class TransCb extends HTMLElement {
           constructor() {
             super();
             const sr = this.attachShadow({ mode: 'open', delegatesFocus: true });
             sr.innerHTML = '<style>' +
               '.row { position: relative; width: 220px; height: 32px; display: flex; align-items: center; padding-left: 28px; }' +
               'input { position: absolute; inset: 0; opacity: 0.0001; margin: 0; cursor: pointer; }' +
               '#box { position: absolute; left: 4px; top: 8px; width: 16px; height: 16px; border: 2px solid #555; border-radius: 3px; background: #fff; }' +
               '#box::after { content: ""; position: absolute; inset: -5px; border-radius: 5px; outline: 3px solid transparent; transition: outline-color 140ms linear; }' +
               'input:focus-visible ~ #box::after { outline-color: #0265dc; }' +
               '</style><div class="row"><input id="in" type="checkbox"><span id="box"></span><span>Transition Checkbox</span></div>';
           }
         }
         customElements.define('trans-cb', TransCb);`,
      ),
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const t = cap.targets[0]!;
      assert.equal(t.completeness, "complete");
      assert.equal(t.keyboard.stops.length, 2);
      assert.equal(t.keyboard.stops[0]?.focusMetrics.classification, "strong");
      assert.equal(t.keyboard.stops[1]?.focusMetrics.classification, "strong");
      assert.equal(t.keyboard.unreachableClickables.length, 0);
    },
  );
});

test("Stage 4A.1 contextual backdrop occlusion: confirmed SR sentinel -> warning/advisory, uncertain overlay -> inconclusive/advisory, ordinary small main Dismiss -> blocking/reliable", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "o--base": { id: "o--base", title: "O", name: "Base", type: "story" },
          "o--sr-sentinel": { id: "o--sr-sentinel", title: "O", name: "SrSentinel", type: "story" },
          "o--uncertain-overlay": { id: "o--uncertain-overlay", title: "O", name: "UncertainOverlay", type: "story" },
          "o--real-obscured": { id: "o--real-obscured", title: "O", name: "RealObscured", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
        body { font-family: system-ui, sans-serif; margin: 0; background: #fff; }
        .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 100; }
        .sr-wrap { position: fixed; top: 40px; left: 40px; width: 1px; height: 1px; overflow: hidden; clip: rect(0px, 0px, 0px, 0px); z-index: 10; }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');
        if (id === 'o--base') {
          root.innerHTML = '<main><button id="ok">Ready</button></main>';
        } else if (id === 'o--sr-sentinel') {
          // Backdrop + open dialog + control inside tray/dialog subtree + SR-only CSS wrapper -> confirmed_sr_sentinel
          root.innerHTML = '<div class="custom-tray" style="position:fixed;inset:0;"><div class="backdrop underlay" aria-hidden="true"></div><div class="sr-wrap"><button style="width:16px;height:6px;">Dismiss</button></div><div role="dialog" aria-label="Tray" style="position:fixed;top:120px;left:120px;z-index:110;background:#fff;padding:12px;">Messages</div></div>';
        } else if (id === 'o--uncertain-overlay') {
          // Backdrop + open dialog + control inside overlay subtree, WITHOUT SR-only CSS hiding -> uncertain_overlay_control
          root.innerHTML = '<div class="custom-tray" style="position:fixed;inset:0;"><div class="backdrop underlay" aria-hidden="true"></div><div role="dialog" aria-label="Tray" style="position:fixed;top:120px;left:120px;z-index:10;background:#fff;padding:12px;"><button style="width:16px;height:6px;">Dismiss</button></div></div>';
        } else if (id === 'o--real-obscured') {
          // Small 16x6 "Dismiss" button in <main> occluded by fixed banner (NOT inside overlay, NO backdrop) -> MUST remain BLOCKING / reliable!
          root.innerHTML = '<div style="position:fixed;top:0;left:0;width:400px;height:120px;background:#111;color:#fff;z-index:200;">Fixed Banner</div><main><button style="position:fixed;top:24px;left:24px;width:16px;height:6px;z-index:1;">Dismiss</button></main>';
        }
      </script></body></html>`,
    },
    async (dir) => {
      const cap = await runCapture({ storybook: dir });
      const baseT = cap.targets.find((t) => t.id === "o--base")!;
      const srT = cap.targets.find((t) => t.id === "o--sr-sentinel")!;
      const uncT = cap.targets.find((t) => t.id === "o--uncertain-overlay")!;
      const realT = cap.targets.find((t) => t.id === "o--real-obscured")!;

      assert.equal(srT.keyboard.stops[0]?.backdropDismissalContext, "confirmed_sr_sentinel");
      assert.equal(uncT.keyboard.stops[0]?.backdropDismissalContext, "uncertain_overlay_control");
      assert.equal(realT.keyboard.stops[0]?.backdropDismissalContext, undefined);

      const pair = (headT: typeof srT) => ({
        base: { ...baseT, id: headT.id },
        head: headT,
      });

      const makeArtifact = (t: typeof baseT) => ({
        schemaVersion: "0.2" as const,
        capturedAt: cap.capturedAt,
        sourceType: "storybook" as const,
        targets: [t],
      });

      const srFinding = diffCaptures(makeArtifact(pair(srT).base), makeArtifact(srT)).findings.find(
        (f) => f.ruleId === "NEW_FOCUS_OBSCURED",
      );
      assert.ok(srFinding);
      assert.equal(srFinding.severity, "warning");
      assert.equal(srFinding.tier, "advisory");

      const uncFinding = diffCaptures(makeArtifact(pair(uncT).base), makeArtifact(uncT)).findings.find(
        (f) => f.ruleId === "NEW_FOCUS_OBSCURED",
      );
      assert.ok(uncFinding);
      assert.equal(uncFinding.severity, "inconclusive");
      assert.equal(uncFinding.tier, "advisory");

      const realFinding = diffCaptures(makeArtifact(pair(realT).base), makeArtifact(realT)).findings.find(
        (f) => f.ruleId === "NEW_FOCUS_OBSCURED",
      );
      assert.ok(realFinding);
      assert.equal(realFinding.severity, "blocking");
      assert.equal(realFinding.tier, "reliable");
    },
  );
});

test("Stage 4B Step 1: static table headers do not false-flag, while renderState distinguishes empty AX vs failed renders", async () => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/index.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          v: 5,
          entries: {
            "r--static-table-headers": { id: "r--static-table-headers", title: "Table", name: "Headers", type: "story" },
            "r--static-wrapper-text": { id: "r--static-wrapper-text", title: "Static", name: "Wrapper", type: "story" },
            "r--broken-empty-root": { id: "r--broken-empty-root", title: "Broken", name: "EmptyRoot", type: "story" },
          },
        }),
      );
      return;
    }
    if (u.pathname === "/http-500") {
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><html><body><main>Server Error</main></body></html>");
      return;
    }
    if (u.pathname === "/non-sb-unused-root") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html lang="en"><body><div id="root"></div><main><button>Real Page</button></main></body></html>`);
      return;
    }
    const id = u.searchParams.get("id");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (id === "r--static-table-headers") {
      res.end(
        page(`<main><table role="grid"><thead><tr>
          <th role="columnheader">Grid Col</th>
          <th role="rowheader">Grid Row</th>
        </tr></thead><tbody><tr><td>GridVal</td><td>RowVal</td></tr></tbody></table>
        <table><thead><tr>
          <th role="columnheader">Name</th>
          <th role="rowheader">Row</th>
          <th role="columnheader" tabindex="0">Tabbable Header</th>
          <th role="columnheader" onclick="void 0" id="onclick-th">Onclick Header</th>
          <th role="columnheader"><button id="sort-btn">Sort</button></th>
          <th role="columnheader" style="cursor:pointer" id="bad-sort">Clickable Unreachable Header</th>
        </tr></thead><tbody><tr><td>Alpha</td><td>1</td><td>TabVal</td><td>ClkVal</td><td>Asc</td><td>Beta</td></tr></tbody></table></main>`),
      );
      return;
    }
    if (id === "r--static-wrapper-text") {
      res.end(page(`<div class="label-wrapper"><span>Severe</span></div>`));
      return;
    }
    if (id === "r--broken-empty-root") {
      res.end(page(``, "", `window.__throwBoom = true; setTimeout(() => { throw new Error("boom"); }, 1);`));
      return;
    }
    res.end(page(`<main><button>Default</button></main>`));
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cap = await runCapture({ storybook: baseUrl });

    // 1. Static columnheader/rowheader ignored; tabindex=0 & button reached; onclick & cursor:pointer <th> caught
    const tbl = cap.targets.find((t) => t.id === "r--static-table-headers")!;
    assert.equal(tbl.completeness, "complete");
    assert.equal(tbl.renderState?.status, "rendered");
    assert.equal(tbl.renderState?.httpStatus, 200);
    assert.equal(tbl.keyboard.unreachableClickables.length, 2);
    const unreachNames = tbl.keyboard.unreachableClickables.map((c) => c.name);
    assert.ok(unreachNames.includes("Onclick Header"));
    assert.ok(unreachNames.includes("Clickable Unreachable Header"));
    assert.ok(tbl.keyboard.stops.some((s) => s.name === "Tabbable Header"));
    assert.ok(tbl.keyboard.stops.some((s) => s.name === "Sort"));

    // 5. Non-Storybook --urls page with empty <div id="root"> alongside <main> renders as rendered
    const nonSbCap = await runCapture({ urls: [`${baseUrl}/non-sb-unused-root`] });
    assert.equal(nonSbCap.targets[0]!.completeness, "complete");
    assert.equal(nonSbCap.targets[0]!.renderState?.status, "rendered");

    // 2. Genuine static wrapper with 0 semantic AX nodes -> complete + rendered_no_semantic_ax
    const wrapper = cap.targets.find((t) => t.id === "r--static-wrapper-text")!;
    assert.equal(wrapper.completeness, "complete");
    assert.equal(wrapper.axNodes.length, 0);
    assert.equal(wrapper.renderState?.status, "rendered_no_semantic_ax");
    assert.equal(wrapper.renderState?.rootPopulated, true);
    assert.ok((wrapper.renderState?.rawAxNodeCount ?? 0) > 0);

    // 3. Unpopulated #storybook-root -> incomplete + empty_storybook_root + render_failed
    const broken = cap.targets.find((t) => t.id === "r--broken-empty-root")!;
    assert.equal(broken.completeness, "incomplete");
    assert.ok(broken.incompleteReasons.includes("empty_storybook_root"));
    assert.equal(broken.renderState?.status, "render_failed");
    assert.equal(broken.renderState?.rootPopulated, false);

    // Self-diff of broken empty root emits inconclusive INCOMPLETE_CAPTURE
    const brokenDiff = diffCaptures(
      { schemaVersion: "0.2", capturedAt: cap.capturedAt, sourceType: "storybook", targets: [wrapper, broken] },
      { schemaVersion: "0.2", capturedAt: cap.capturedAt, sourceType: "storybook", targets: [wrapper, broken] },
    );
    const incFinding = brokenDiff.findings.find(
      (f) => f.targetId === "r--broken-empty-root" && f.ruleId === "INCOMPLETE_CAPTURE",
    );
    assert.ok(incFinding);
    assert.equal(incFinding.severity, "inconclusive");

    // 4. HTTP 500 target URL -> incomplete + http_error_500 + render_failed
    const errCap = await runCapture({ urls: [`${baseUrl}/http-500`] });
    const errT = errCap.targets[0]!;
    assert.equal(errT.completeness, "incomplete");
    assert.ok(errT.incompleteReasons.includes("http_error_500"));
    assert.equal(errT.renderState?.status, "render_failed");
    assert.equal(errT.renderState?.httpStatus, 500);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
