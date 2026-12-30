// Entry point: wires toolbar, panels, tools, shortcuts and the comparison.

import { $, on, emit, css, pct, setStatus, closeMenu, segmented, toast } from './util.js';
import { settings, save } from './settings.js';
import {
  state, hooks, openFile, goto, zoomStep, fitZoom, setShowBoxes, setInk, solo, setAllInks,
  visibleRect, refreshProbe, refreshRules, area,
} from './viewer.js';
import { call } from './engine.js';
import { tool, setTool, setSpace } from './tools.js';
import { initPanels, showTab, togglePanel, buildInks } from './panels.js';
import { openSettings } from './dialogs.js';
import { defineShortcuts, openOverview } from './shortcuts.js';
import { createCompare } from './compare.js';

// ── Comparison ───────────────────────────────────────────────────────────────
document.querySelectorAll('select[data-seg]').forEach(segmented);
const compare = createCompare({
  call, state, setStatus, pct, css,
  visibleRect: (m) => visibleRect(m),
  redraw: () => buildInks(),
  refreshProbe,
  defaults: () => settings.compare,
  onDragMode: (on) => area.classList.toggle('movecmp', on),
  busy: (msg) => cmpMessage(msg, true),
  error: (msg) => { cmpMessage(msg); toast(msg, true); },
  onActive: (active) => {
    cmpMessage('');
    $('compare-dot').hidden = !active;
    $('compare-btn').classList.toggle('on', active);
    if (active) showTab('compare');
    else { showCmpDefaults(); area.classList.remove('movecmp'); $('cmp-drag').checked = false; }
  },
});
hooks.compare = compare;

// A message in the Compare tab (error, or progress while loading).
function cmpMessage(text, busy = false) {
  for (const id of ['cmp-msg', 'cmp-msg-active']) {
    const el = $(id);
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('busy', busy);
  }
  if (text && !busy) showTab('compare');
}

$('cmp-save').addEventListener('click', () => {
  settings.compare = compare.currentSettings();
  save();
  toast('Comparison settings saved as your defaults');
  showCmpDefaults();
});
function showCmpDefaults() {
  const c = settings.compare;
  $('cmp-defaults').textContent = c
    ? `Your defaults: threshold ${c.threshold} %, ${c.dpi} dpi. Change them in Settings.`
    : '';
}
// Drop files on the compare box.
const cmpDrop = $('cmp-drop');
cmpDrop.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); cmpDrop.classList.add('dragover'); });
cmpDrop.addEventListener('dragleave', () => cmpDrop.classList.remove('dragover'));
cmpDrop.addEventListener('drop', (e) => {
  e.preventDefault(); e.stopPropagation();
  cmpDrop.classList.remove('dragover');
  if (e.dataTransfer.files.length) { cmpMessage(''); compare.load(e.dataTransfer.files); }
});

// ── Toolbar ──────────────────────────────────────────────────────────────────
const pick = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('file-input').addEventListener('change', pick);
$('file-input-2').addEventListener('change', pick);
$('prev').addEventListener('click', () => goto(state.page - 1));
$('next').addEventListener('click', () => goto(state.page + 1));
$('zoom-in').addEventListener('click', () => zoomStep(1));
$('zoom-out').addEventListener('click', () => zoomStep(-1));
$('fit').addEventListener('click', () => fitZoom('fit'));
$('boxes').addEventListener('click', () => setShowBoxes(!state.showBoxes));
document.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
$('compare-btn').addEventListener('click', () => showTab('compare'));
$('keys-btn').addEventListener('click', openOverview);
$('settings-btn').addEventListener('click', openSettings);
// Tapped buttons keep focus; let keys like X and Space go to the viewer instead.
document.querySelectorAll('.bar .b, .pill .b').forEach((b) => b.addEventListener('click', () => b.blur()));

function updateToolbar() {
  const has = !!state.pages;
  $('prev').disabled = !has || state.page <= 1;
  $('next').disabled = !has || state.page >= state.pages;
  for (const id of ['zoom-in', 'zoom-out', 'fit', 'boxes']) $(id).disabled = !has;
  $('page-num').textContent = has ? `${state.page} / ${state.pages}` : '– / –';
  $('zoom-val').textContent = `${Math.round(state.zoom * 100)} %`;
  $('boxes').classList.toggle('on', state.showBoxes);
  document.querySelectorAll('[data-tool]').forEach((b) => {
    const sel = b.dataset.tool === tool.current;
    b.classList.toggle('on', sel);
    b.setAttribute('aria-checked', String(sel));
  });
}
on('view', updateToolbar);
on('rendered', updateToolbar);
on('tool', updateToolbar);
on('opened', () => { setTool(settings.defaultTool); updateToolbar(); });
on('set-tool', (t) => setTool(t));
on('rules', refreshRules);

// ── Status bar: position and a short densitometer reading ────────────────────
on('probe', (p) => {
  const cur = $('cursor'), rd = $('readout');
  if (!p) { cur.textContent = ''; rd.textContent = ''; return; }
  cur.textContent = `x ${(p.pt.x * 25.4 / 72).toFixed(1)}  y ${(p.pt.y * 25.4 / 72).toFixed(1)} mm`;
  rd.textContent = '';
  state.inks.forEach((ink, c) => {
    const v = p.reading.values[c];
    if (!v) return;
    const s = document.createElement('span');
    s.textContent = ink.name.length > 10 ? `${ink.name.slice(0, 9)}…` : ink.name;
    const b = document.createElement('b');
    b.textContent = Math.round(v * 100);
    s.append(b);
    rd.append(s);
  });
  const tac = Math.round(p.reading.tac * 100);
  const t = document.createElement('span');
  t.textContent = 'TAC';
  const b = document.createElement('b');
  b.textContent = `${tac} %`;
  if (tac > settings.tacLimit) t.className = 'hot';
  t.append(b);
  rd.append(t);
});

// ── Open by drag & drop anywhere, or ?file= (same origin, for testing) ────────
window.addEventListener('dragover', (e) => { e.preventDefault(); area.classList.add('dragover'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) area.classList.remove('dragover'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  area.classList.remove('dragover');
  const f = e.dataTransfer.files[0];
  if (f) openFile(f);
});
const qp = new URLSearchParams(location.search).get('file');
if (qp) {
  fetch(qp).then((r) => {
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return r.blob();
  }).then((b) => openFile(new File([b], qp.split('/').pop()))).catch((err) => setStatus(`Error: ${err.message}`));
}

// ── Keyboard ─────────────────────────────────────────────────────────────────
// Letters by the character typed (e.key), so they follow the keyboard layout:
// on a German keyboard Z is where Y is on an English one. Digits use e.code,
// because Option/Alt changes the character on a Mac.
const letter = (ch) => (e) => !e.altKey && e.key.toLowerCase() === ch;
const plate = (e) => state.inks[Number(e.code.slice(5)) - 1];
const has = () => !!state.plates;
defineShortcuts([
  ['Pages', '← / Page Up', 'Previous page', (e) => (e.key === 'ArrowLeft' && !e.altKey) || e.key === 'PageUp', () => goto(state.page - 1)],
  ['Pages', '→ / Page Down', 'Next page', (e) => (e.key === 'ArrowRight' && !e.altKey) || e.key === 'PageDown', () => goto(state.page + 1)],
  ['Zoom', '+', 'Zoom in', (e) => e.key === '+' || e.key === '=', () => zoomStep(1)],
  ['Zoom', '−', 'Zoom out', (e) => e.key === '-', () => zoomStep(-1)],
  ['Zoom', '0', 'Fit page', (e) => e.key === '0' && !e.altKey, () => fitZoom('fit')],
  ['Zoom', '⌘ / Ctrl + scroll', 'Zoom at the pointer (also trackpad pinch)', null],
  ['Zoom', 'Two fingers', 'Move and pinch-zoom on iPad', null],
  ['Tools', 'H', 'Hand', letter('h'), () => setTool('hand')],
  ['Tools', 'Space (hold)', 'Hand while held', null],
  ['Tools', 'Z', 'Magnifier', letter('z'), () => has() && setTool('zoom')],
  ['Tools', 'Option / Ctrl + click', 'Magnifier: zoom out', null],
  ['Tools', 'D', 'Eyedropper', letter('d'), () => has() && setTool('drop')],
  ['Tools', 'Esc', 'Back to the hand', (e) => e.key === 'Escape', () => { closeMenu(); setTool('hand'); }],
  ['View', 'B', 'Page boxes', letter('b'), () => has() && setShowBoxes(!state.showBoxes)],
  ['View', '1 – 9', 'Show or hide plate 1–9', (e) => /^Digit[1-9]$/.test(e.code) && !e.altKey && !e.shiftKey, (e) => { const i = plate(e); if (i) setInk(i, !i.enabled); }],
  ['View', 'Option / Alt + 1 – 9', 'Plate alone: colour → greyscale → all', (e) => /^Digit[1-9]$/.test(e.code) && e.altKey, (e) => { const i = plate(e); if (i) solo(i); }],
  ['View', 'A', 'All plates on', letter('a'), () => setAllInks(true)],
  ['View', 'P', 'Side panel', letter('p'), togglePanel],
  ['Compare', 'C', 'Compare tab', letter('c'), () => showTab('compare')],
  ['Compare', 'X', 'Reference ⇄ comparison', letter('x'), () => compare.toggleView()],
  ['Compare', 'N', 'Next difference', (e) => letter('n')(e) && !e.shiftKey, () => compare.nextRegion(1)],
  ['Compare', 'Shift + N', 'Previous difference', (e) => letter('n')(e) && e.shiftKey, () => compare.nextRegion(-1)],
  ['Compare', 'Option / Alt + arrows', 'Move the comparison file one step', (e) => e.altKey && compare.active && /^Arrow/.test(e.key),
    (e) => compare.nudge(...{ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key])],
  ['Help', '?', 'This overview', (e) => e.key === '?', openOverview],
]);
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.target.closest?.('input, select, textarea, dialog') || !state.plates) return;
  e.preventDefault(); // no page scroll, no button press
  setSpace(true);
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space') setSpace(false); });

// ── Start ────────────────────────────────────────────────────────────────────
initPanels();
showCmpDefaults();
setTool(settings.defaultTool);
updateToolbar();
emit('view');
