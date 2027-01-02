import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCapture } from "../capture/index.js";
import { diffCaptures, diffTarget } from "../diff/index.js";
import { validateCaptureArtifact } from "../cli.js";
import type { CaptureOptions } from "../capture/index.js";

async function stories(ids: string[], body: string, options: Partial<CaptureOptions> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-stable-"));
  try {
    fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ v: 5,
      entries: Object.fromEntries(ids.map(id => [id, { id, type: "story" }])) }));
    fs.writeFileSync(path.join(dir, "iframe.html"),
      `<!doctype html><html lang="en"><title>Fixture</title><div id="storybook-root"><main id="fixture"></main></div>
      <script>const story = new URL(location.href).searchParams.get("id");const host = document.querySelector("#fixture");</script>
      ${body}</html>`);
    const cap = await runCapture({ storybook: dir, ...options });
    return validateCaptureArtifact(JSON.parse(JSON.stringify(cap)), "test");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("arrow checks compare roving focus and referenced descendants independently of generated IDs", async () => {
  const cap = await stories(["ok", "clone", "broken"], `<script>
    for (const [group, member, expected] of [["tablist","tab","ArrowRight"],["menu","menuitem","ArrowDown"],
        ["listbox","option","ArrowDown"], ["radiogroup","radio","ArrowRight"]]) {
      const root=document.createElement("div");
      root.setAttribute("role",group);
      root.setAttribute("aria-label",group+" choices");
      const reference = group==="listbox" || group==="menu";
      const items=["One", "Two"].map((text,i)=>{
        const item=document.createElement("div");
        item.id=story+"-"+group+i;
        item.setAttribute("role",member);
        item.textContent=text;
        if(!reference) item.tabIndex=i===0?0:-1;
        root.append(item);return item;
      });
      if(reference) {root.tabIndex=0;root.setAttribute("aria-activedescendant",items[0].id)}
      root.onkeydown=e=>{
        if(e.key===expected){
          e.preventDefault();
          if(story==="broken") return;
          requestAnimationFrame(()=>requestAnimationFrame(()=>{
            if(reference) root.setAttribute("aria-activedescendant",items[1].id);
            else items[1].focus();
          }));
        }
      };
      host.append(root);
    }
    host.insertAdjacentHTML("beforeend",'<div role="listbox" tabindex="0"><div role="option">Only</div></div>');
  </script>`);
  const [first, clone, broken] = cap.targets;
  assert.deepEqual(cap.targets.map(t => t.incompleteReasons), [[], [], []]);
  assert.equal(first.keyboard.arrows?.length, 8);
  assert.equal(first.keyboard.arrows!.filter(a => a.from !== a.to).length, 4);
  assert.deepEqual(first.keyboard.arrows, clone.keyboard.arrows);
  const before = { ...cap, targets: [first] };
  const result = diffCaptures(before, { ...cap, targets: [{ ...broken, id: first.id }] }, { profile: "tiered" });
  const loss = result.findings.filter(f => f.ruleId === "ARROW_NAVIGATION_LOST");
  assert.equal(loss.length, 4);
  assert.ok(loss.every(f => f.severity === "warning" && f.tier === "advisory"));
  assert.ok(!diffTarget(first, clone).some(f => f.ruleId.includes("ARROW")));
  const changed = structuredClone(broken);
  changed.keyboard.arrows!.forEach(v => v.itemCount++);
  const uncertain = diffTarget(first, changed).filter(f => f.ruleId.includes("ARROW"));
  assert.ok(uncertain.length && uncertain.every(f => f.severity === "inconclusive"));
  const invalid = structuredClone(before);
  invalid.targets[0].keyboard.arrows![0].from = 9;
  assert.throws(() => validateCaptureArtifact(invalid, "bad"), /arrow navigation position/);
});

test("axe matches computed names and unnamed controls through ID churn without hiding a second violation", async () => {
  const cap = await stories(["one", "two", "more"], `<script>
    const render = i => '<span id="lbl-'+i+'">Colour</span><div role="listbox" id="react-aria-'+story+i+
      '" aria-labelledby="lbl-'+i+'"><button>Wrong child</button></div>';
    host.innerHTML = render(1)+'<button id="radix-'+story+'"></button>'+(story==="more" ? render(2) : "");
  </script>`, { withAxe: true });
  const [one, two, more] = cap.targets;
  assert.deepEqual(cap.targets.map(t => t.errors), [[], [], []]);
  const list = one.axeViolations?.find(v => v.ruleId === "aria-required-children");
  assert.ok(list?.semanticTarget?.includes("Colour"), JSON.stringify(one.axeViolations));
  assert.ok(one.axeViolations?.find(v => v.ruleId === "button-name")?.semanticTarget);
  assert.ok(!list!.semanticTarget!.includes("react-aria-"));
  const deltas = (other: typeof one) => diffTarget(one, other).filter(f => f.ruleId === "NEW_AXE_VIOLATION");
  assert.deepEqual(deltas(two), []);
  assert.equal(deltas(more).filter(f => f.summary.includes("aria-required-children")).length, 1);
});

test("snapshot waits for a late render and two focus frames, including a moving overlay", async () => {
  const cap = await stories(["late"], `<style>button {transition: color 10s; animation: none 5s}</style>
  <script>
    setTimeout(()=>{
      host.innerHTML='<button id="b">Loaded</button><div id="layer" style="position:fixed;top:0;left:0;width:160px;height:70px;background:black;display:none"></div>';
      const button = host.querySelector("button"), cover = host.querySelector("#layer");
      button.onfocus=()=>{
        cover.style.display="block";
        let n=0;
        function draw(){cover.style.left = ++n*45+"px";if(n<5)requestAnimationFrame(draw)}
        requestAnimationFrame(draw);
        if(getComputedStyle(button).transitionDuration!=="0s")throw new Error("transition still active");
      };
    }, 240);
  </script>`);
  const t = cap.targets[0];
  assert.deepEqual(t.pageErrors ?? [], []);
  assert.ok(t.axNodes.some(n => n.name === "Loaded"));
  assert.equal(t.keyboard.stops[0].occlusion, "none");
});

test("a moving overlay reaches its interaction deadline and the next story still runs", async () => {
  const cap = await stories(["stalled", "healthy"], `<button id="go">Go</button>
    <div id="layer" style="position:fixed;width:32px;height:32px;top:120px"></div>
    <script>if(story==="stalled")document.querySelector("#go").onfocus=()=>{
      let n=0;function move(){document.querySelector("#layer").style.left=(++n%50)+"px";requestAnimationFrame(move)}
      move()
    }</script>`, {targetTimeoutMs: 12000});
  assert.deepEqual(cap.targets[0].incompleteReasons, ["interaction_timeout"]);
  assert.equal(cap.targets[1].completeness, "complete");
  assert.equal(cap.targets[1].keyboard.stops[0].name, "Go");
  const diff = diffCaptures(cap,cap);
  assert.equal(diff.summary.incompleteTargetsCount, 1);
  assert.equal(diff.summary.blockingCount, 0);
});
