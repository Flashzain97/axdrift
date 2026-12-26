'use strict';
const $ = selector => document.querySelector(selector);
const all = selector => Array.from(document.querySelectorAll(selector));

const theme = $('#theme');
function themeLabel() {
  theme.setAttribute('aria-label', page.dataset.theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
}
themeLabel();
theme.addEventListener('click', () => {
  page.dataset.theme = page.dataset.theme === 'light' ? 'dark' : 'light';
  themeLabel();
  try { localStorage.setItem('axdrift-theme', page.dataset.theme); } catch { /* Session only. */ }
});

const menu = $('#menu');
const links = $('#links');
function setMenu(open) {
  links.classList.toggle('open', open);
  menu.setAttribute('aria-expanded', String(open));
}
menu.addEventListener('click', () => setMenu(!links.classList.contains('open')));
links.addEventListener('click', () => setMenu(false));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && links.classList.contains('open')) {
    setMenu(false);
    menu.focus();
  }
});
document.addEventListener('focusin', event => {
  if (!event.target.closest('.bar')) setMenu(false);
});
// Keep keyboard order aligned with the compact header's visual order.
const smallHeader = matchMedia('(max-width: 800px)');
function orderHeader() {
  const actions = $('.actions');
  const focused = document.activeElement;
  if (smallHeader.matches) menu.before(actions);
  else links.after(actions);
  setMenu(false);
  if (actions.contains(focused)) focused.focus({preventScroll:true});
  if (smallHeader.matches && links.contains(focused)) menu.focus();
  if (!smallHeader.matches && focused === menu) links.querySelector('a').focus();
}
orderHeader();
smallHeader.addEventListener('change', orderHeader);

// These are descriptions of simulated states, never results of an in-page scan.
// Keep all real controls operable even when their illustrations lose semantics or focus.
const cases = [
  {
    title: 'Escape stops working', rule: 'OPEN_DIALOG_ESCAPE_BROKEN', level: 'Warning',
    diff: ['Escape closes the dialog', 'Escape leaves the dialog open'],
    explanation: 'Axdrift checks whether Escape dismisses an open dialog or moves focus out. In the Primer replay, four dialogs ignored Escape. Close still worked, so a broken shortcut alone didn’t prove a keyboard trap.',
    hints: ['Press Escape in this preview or use Send Escape to dismiss the dialog.', 'Press Escape in this preview or use Send Escape. Close still works, and Tab lets you leave.'],
    evidence: ['#primer', 'Primer #7915 evidence']
  },
  {
    title: 'Button role lost', rule: 'ROLE_DOWNGRADE', level: 'Blocking',
    diff: ['<button>Complete Checkout</button>', '<div role="presentation">…</div>'],
    explanation: 'Axdrift matches the checkout control across builds. The new element still handles clicks, but its button role is missing from the accessibility tree.',
    hints: ['Try a click and compare it with Enter on the native button.', 'Try a click and compare it with Enter on the clickable div.']
  },
  {
    title: 'Focus fully obscured', rule: 'NEW_FOCUS_OBSCURED', level: 'Blocking',
    diff: ['Confirm Purchase → visible', 'Confirm Purchase → fully covered'],
    explanation: 'Axdrift follows keyboard focus and checks whether another element covers the focused control. Here a fixed header hides the entire button and its focus ring.',
    hints: ['Simulated focus is visible on Confirm Purchase below the header.', 'Simulated focus is on Confirm Purchase, hidden by the sticky header.']
  },
  {
    title: 'Disabled control skipped', rule: 'DISABLED_FOCUSABILITY_CHANGED', level: 'Warning',
    diff: ['aria-disabled="true" → in Tab order', 'disabled → skipped by Tab'],
    explanation: 'Axdrift compares Tab stops. The disabled Publish Changes button was reachable with aria-disabled. Native disabled removes it from the sequence. Review whether that change is intentional.',
    hints: ['Simulated focus starts on Edit. Simulate Tab to reach Publish Changes.', 'Simulated focus starts on Edit. Simulate Tab to skip Publish Changes.']
  }
];
const lab = $('.lab');
const scene = $('#scene');
const tabs = all('[role="tab"]');
const variants = all('.switch button');
const hint = $('#hint');
const announce = $('#announcement');
const path = all('.path span');
const closeDialog = $('#close-dialog');
const escapeButton = $('#escape');
const peek = $('#peek');
const evidence = $('#evidence');
let current = 0;
let after = true;
let step = 0;
let pending;

// Repeating an ignored Escape must still produce a fresh live-region event.
function speak(text) {
  clearTimeout(pending);
  if (announce.textContent === text) announce.textContent = '';
  if (text) pending = setTimeout(() => { announce.textContent = text; }, 60);
}
function status(text) {
  hint.textContent = text;
  speak(text);
}
function position(index) {
  step = index;
  path.forEach((item, i) => item.classList.toggle('sim-focus', i === step));
}
function render(reason) {
  const data = cases[current];
  scene.setAttribute('aria-labelledby', tabs[current].id);
  scene.classList.toggle('after', after);
  tabs.forEach((tab, i) => {
    tab.setAttribute('aria-selected', String(i === current));
    tab.tabIndex = i === current ? 0 : -1;
  });
  variants.forEach((v, i) => v.setAttribute('aria-pressed', String(Boolean(i) === after)));
  all('[data-scene]').forEach((panel, i) => { panel.hidden = i !== current; });
  $('.mock-dialog').hidden = false;
  $('.dismissed').hidden = true;
  escapeButton.textContent = 'Send Escape';
  peek.hidden = !after;
  peek.setAttribute('aria-pressed', 'false');
  $('.occlusion').classList.remove('revealed');
  position(0);
  $('.role-label span').textContent = after ? 'presentation' : 'button';
  hint.textContent = data.hints[Number(after)];
  $('#finding').textContent = data.title;
  $('#severity').className = 'pill ' + data.level.toLowerCase();
  $('#severity').textContent = data.level;
  $('.diff').className = 'diff ' + data.level.toLowerCase();
  all('.diff code').forEach((line, i) => { line.textContent = data.diff[i]; });
  $('#detection').textContent = data.explanation;
  $('#rule').textContent = data.rule;
  const [target, label] = data.evidence ?? ['#report', 'Recorded report'];
  evidence.setAttribute('href', target);
  evidence.querySelector('span').textContent = label;
  speak(reason ? reason + ' ' + (after ? 'After. ' : 'Before. ') + hint.textContent : '');
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => {
    current = index;
    render('Simulation. ' + cases[index].title + '.');
  });
  tab.addEventListener('keydown', event => {
    const keys = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 };
    if (tabs[2].offsetTop !== tabs[0].offsetTop) {
      const stride = tabs[1].offsetTop === tabs[0].offsetTop ? 2 : 1;
      keys.ArrowDown = index + stride;
      keys.ArrowUp = index - stride;
    }
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    const next = tabs[(keys[event.key] + tabs.length) % tabs.length];
    next.focus();
    next.click();
  });
});
variants.forEach((v, index) => v.addEventListener('click', () => {
  after = index === 1;
  render('Preview.');
}));
$('#reset').addEventListener('click', () => {
  after = false;
  render('Example reset.');
});
function checkoutKey(key) {
  status(after ? 'Simulated ' + key + ' did nothing. This div only handles clicks.' :
    'Simulated ' + key + ' activated the native button. No order was placed.');
}
$('.checkout').addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  checkoutKey(event.key === ' ' ? 'Space' : 'Enter');
});
$('.checkout').addEventListener('click', () => {
  status('Simulated click activated checkout. No order was placed.');
});
$('#enter-example').addEventListener('click', () => checkoutKey('Enter'));
function dialog(open) {
  const keepFocus = document.activeElement === closeDialog;
  $('.mock-dialog').hidden = !open;
  $('.dismissed').hidden = open;
  escapeButton.textContent = open ? 'Send Escape' : 'Reopen dialog';
  if (open) closeDialog.focus();
  else if (keepFocus) escapeButton.focus();
}
function simulateEscape() {
  if (after) {
    status('Escape was ignored. Use Close to dismiss, or keep pressing Tab to leave.');
  } else {
    dialog(false);
    status('Escape dismissed the dialog. Reopen it to try again.');
  }
}
closeDialog.addEventListener('click', () => {
  dialog(false);
  status('Close worked. The dialog can still be dismissed.');
});
escapeButton.addEventListener('click', () => {
  if (!$('.mock-dialog').hidden) return simulateEscape();
  dialog(true);
  hint.textContent = cases[current].hints[Number(after)];
  speak('Dialog reopened. Focus returned to Close.');
});
$('.canvas').addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('[data-scene="escape"]').hidden && !$('.mock-dialog').hidden) simulateEscape();
});
peek.addEventListener('click', () => {
  const revealed = $('.occlusion').classList.toggle('revealed');
  peek.setAttribute('aria-pressed', String(revealed));
  status(revealed ? 'Header lifted for inspection. The focus ring was there all along.' : cases[2].hints[1]);
});
$('#step').addEventListener('click', () => {
  const next = after && step === 0 ? 2 : (step + 1) % 3;
  position(next);
  status(['Simulated focus returned to Edit.', 'Simulated focus reached Publish Changes. The button is disabled but discoverable.',
    after ? 'Simulated focus moved straight to Done, skipping Publish Changes.' : 'Simulated focus moved from Publish Changes to Done.'][step]);
});
render();
lab.hidden = false;

let notice;
const copyStatus = $('#copy-status');
all('[data-copy]').forEach(button => {
  let feedback;
  button.addEventListener('click', async () => {
    const code = button.closest('.snippet').querySelector('code');
    button.classList.remove('copied');
    button.querySelector('span').textContent = 'Copy';
    copyStatus.textContent = '';
    clearTimeout(notice);
    button.closest('.snippet').querySelector('.fallback')?.remove();
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.classList.add('copied');
      button.querySelector('span').textContent = 'Copied';
      copyStatus.textContent = 'Copied to clipboard';
      clearTimeout(feedback);
      feedback = setTimeout(() => {
        button.classList.remove('copied');
        button.querySelector('span').textContent = 'Copy';
      }, 2400);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const message = document.createElement('p');
      message.className = 'fallback';
      message.textContent = 'Text selected. Use your device’s Copy command.';
      code.closest('.snippet').append(message);
      copyStatus.textContent = message.textContent;
    }
    notice = setTimeout(() => { copyStatus.textContent = ''; }, 3500);
  });
});
