// Side panel: tabs (Inks, Layers, Measure, Compare); a bottom sheet on narrow screens.

import { $, h, icon, css, pct, menu, on, emit, toast } from './util.js';
import { settings, save } from './settings.js';
import {
  state, hooks, setInk, setAllInks, solo, setSolo, soloMode, setLayers, resetToDefaults, readAt, sampleToPixel,
  removeSample, clearSamples,
} from './viewer.js';

const TABS = ['inks', 'layers', 'measure', 'compare'];
const narrow = matchMedia('(max-width: 860px)');
const panel = { open: narrow.matches ? false : settings.panel, tab: TABS.includes(settings.tab) ? settings.tab : 'inks' };

export function showTab(tab, open = true) {
  panel.tab = tab;
  settings.tab = tab;
  save();
  document.querySelectorAll('.tab').forEach((b) => {
    const sel = b.dataset.tab === tab;
    b.classList.toggle('on', sel);
    b.setAttribute('aria-selected', sel);
  });
  for (const t of TABS) $(`tab-${t}`).hidden = t !== tab;
  if (open && !panel.open) setPanel(true);
}

export function setPanel(open) {
  panel.open = open;
  $('main').classList.toggle('closed', !open);
  $('panel-btn').classList.toggle('on', open);
  if (!narrow.matches) { settings.panel = open; save(); }
  // The canvas area changes size: the detail raster has to follow.
  setTimeout(() => window.dispatchEvent(new Event('resize')), 260);
}
export const togglePanel = () => setPanel(!panel.open);

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('panel-btn').addEventListener('click', togglePanel);
$('grip').addEventListener('click', togglePanel);
narrow.addEventListener('change', () => setPanel(!narrow.matches && settings.panel));

// ── Inks ─────────────────────────────────────────────────────────────────────
const autoTag = (rule, what) => h('span', { className: 'tag', title: `Hidden when a file opens, because of your setting “${rule}” (${what})` }, icon('lock'), 'auto');

export function buildInks() {
  const box = $('tab-inks');
  box.textContent = '';
  if (!state.inks.length) {
    box.append(h('p', { className: 'sub' }, state.pages ? 'Rendering…' : 'Open a PDF to see its plates.'));
    return;
  }
  const autoHidden = state.inks.filter((i) => i.rule).length;
  box.append(h('div', { className: 'hd' },
    h('h3', {}, `${state.inks.length} plates on page ${state.page}`),
    h('button', { className: 'lnk', textContent: 'All', title: 'Show all plates (A)', onclick: () => setAllInks(true) }),
    h('button', { className: 'lnk', textContent: 'None', onclick: () => setAllInks(false) }),
    h('button', { className: 'lnk', textContent: 'Defaults', title: 'Back to your saved defaults (plates and layers)', onclick: async () => { await resetToDefaults(); toast('Plates and layers reset to your defaults'); } }),
  ));
  if (autoHidden) box.append(h('p', { className: 'sub' }, `${autoHidden} plate${autoHidden > 1 ? 's are' : ' is'} hidden automatically by your settings.`));
  const list = h('ul', { className: 'rows' });
  state.inks.forEach((ink, n) => {
    if (!settings.showAutoHidden && ink.rule && !ink.enabled) return;
    const key = n < 9 ? ` (${n + 1})` : '';
    list.append(h('li', { className: `row${ink.enabled ? '' : ' off'}` },
      h('button', { className: 'b', title: `Show or hide ${ink.name}${key}`, 'aria-pressed': String(ink.enabled), onclick: () => setInk(ink, !ink.enabled) }, icon(ink.enabled ? 'eye' : 'eyeoff')),
      h('span', { className: 'sw', style: { background: css(ink.rgb) } }),
      h('span', { className: 'nm', title: `${ink.name}: click to show only this plate`, onclick: () => solo(ink) }, ink.name, ink.rule && autoTag(ink.rule, 'plates')),
      h('span', { className: 'cov', title: 'Average coverage of this page' }, pct(ink.coverage), h('i', {}, h('b', { style: { width: `${Math.min(100, ink.coverage * 100)}%` } }))),
      soloButton(ink, n),
      h('button', { className: 'b', title: 'More', 'aria-label': `More for ${ink.name}`, onclick: (e) => menu(e.currentTarget, [
        ['Show only this plate', () => setSolo(ink, 'colour')],
        ['Show only this plate in greyscale', () => setSolo(ink, 'grey')],
        ink.rule
          ? [`Stop hiding “${ink.rule}” automatically`, () => { removeRule('hidePlates', ink.rule); }]
          : ['Always hide this plate', () => { addRule('hidePlates', ink.name); if (ink.enabled) setInk(ink, false); toast(`“${ink.name}” will be hidden in every file`); }],
      ]) }, icon('more')),
    ));
  });
  box.append(list);
  box.append(h('p', { className: 'fine', style: { marginTop: '12px' } }, 'Coverage is the average over the rendered page. Keys 1–9 switch plates; Solo and Alt/Option + number switch a plate alone in colour, then in greyscale, then back to all.'));
}

// Three-state Solo button: off → Solo (colour) → B/W (greyscale) → off.
function soloButton(ink, n) {
  const mode = soloMode(ink);
  const key = n < 9 ? ` (Alt+${n + 1})` : '';
  const title = {
    off: `Show only this plate${key}`,
    colour: `Solo in colour. Click for greyscale${key}`,
    grey: `Solo in greyscale. Click to show all plates${key}`,
  }[mode];
  return h('button', {
    className: `b solo${mode === 'off' ? '' : ' on'}${mode === 'grey' ? ' bw' : ''}`,
    textContent: mode === 'grey' ? 'B/W' : 'Solo',
    title, 'aria-label': `${title.split('.')[0]}: ${ink.name}`,
    onclick: () => solo(ink),
  });
}

export function addRule(list, word) {
  if (!settings[list].some((r) => r.toLowerCase() === word.toLowerCase())) settings[list].push(word);
  save();
  emit('rules');
}
export function removeRule(list, word) {
  settings[list] = settings[list].filter((r) => r !== word);
  save();
  toast('Setting saved in this browser');
  emit('rules');
}

// ── Layers ───────────────────────────────────────────────────────────────────
export function buildLayers() {
  const box = $('tab-layers');
  box.textContent = '';
  if (!state.pages) { box.append(h('p', { className: 'sub' }, 'Open a PDF to see its layers.')); return; }
  if (!state.layers.length) { box.append(h('p', { className: 'sub' }, 'No layers in this document.')); return; }
  box.append(h('div', { className: 'hd' },
    h('h3', {}, 'Layers (optional content)'),
    h('button', { className: 'lnk', textContent: 'All', onclick: () => setLayers(state.layers.filter((l) => !l.visible).map((l) => ({ index: l.index, visible: true }))) }),
    h('button', { className: 'lnk', textContent: 'None', onclick: () => setLayers(state.layers.filter((l) => l.visible).map((l) => ({ index: l.index, visible: false }))) }),
  ));
  const list = h('ul', { className: 'rows' });
  for (const l of state.layers) {
    const name = l.name || `Layer ${l.index + 1}`;
    list.append(h('li', { className: `row lyr${l.visible ? '' : ' off'}` },
      h('button', { className: 'b', title: `Show or hide ${name}`, 'aria-pressed': String(l.visible), onclick: () => setLayers([{ index: l.index, visible: !l.visible }]) }, icon(l.visible ? 'eye' : 'eyeoff')),
      h('span', { className: 'nm', title: name }, name, l.rule && autoTag(l.rule, 'layers')),
      h('button', { className: 'b', title: 'More', 'aria-label': `More for ${name}`, onclick: (e) => menu(e.currentTarget, [
        l.rule
          ? [`Stop hiding “${l.rule}” automatically`, () => removeRule('hideLayers', l.rule)]
          : ['Always hide this layer', () => { addRule('hideLayers', name); if (l.visible) setLayers([{ index: l.index, visible: false }]); toast(`Layer “${name}” will be hidden in every file`); }],
      ]) }, icon('more')),
    ));
  }
  box.append(list);
}

// ── Measure: densitometer and pinned samples ─────────────────────────────────
function inkLines(values, other, withBars) {
  const thr = other ? hooks.compare.threshold() : 0;
  const rows = [];
  state.inks.forEach((ink, c) => {
    const t = values[c], o = other ? other[c] : null;
    if (!t && !o) return;
    const diff = o != null && Math.abs(o - t) > thr;
    rows.push(h('div', { className: `r${ink.enabled ? '' : ' off'}` },
      h('span', { className: 'sw', style: { background: css(ink.rgb) } }),
      h('span', { className: 'ell', title: ink.name }, ink.name),
      withBars ? h('span', { className: 'bar2' }, h('b', { style: { width: `${t * 100}%`, background: css(ink.rgb) } })) : h('span'),
      h('span', { className: diff ? 'diff' : '', title: o != null ? 'Reference / comparison' : '' }, o != null ? `${pct(t)} / ${pct(o)}` : pct(t)),
    ));
  });
  return rows;
}

function tacRow(tac) {
  const v = Math.round(tac * 100), hot = v > settings.tacLimit;
  return h('div', { className: `tac${hot ? ' hot' : ''}` }, h('span', {}, 'Total ink (TAC)'), h('span', {}, `${v} %${hot ? ' · over limit' : ''}`));
}

export function showProbe(p) {
  const box = $('probe');
  box.textContent = '';
  $('tac-limit').textContent = `TAC limit ${settings.tacLimit} %`;
  if (!p) {
    box.append(h('p', { className: 'sub', style: { margin: 0 } }, state.pages ? 'Move the mouse over the page. On iPad: choose the eyedropper and tap.' : 'Open a PDF first.'));
    return;
  }
  const rows = inkLines(p.reading.values, p.other, true);
  box.append(...(rows.length ? rows : [h('p', { className: 'sub', style: { margin: 0 } }, 'No ink (paper white).')]), tacRow(p.reading.tac));
}

export function buildSamples() {
  const box = $('samples');
  box.textContent = '';
  $('clear-samples').hidden = !state.samples.length;
  if (!state.samples.length) {
    box.append(h('div', { className: 'empty' },
      h('strong', {}, 'No samples yet'),
      'Choose the eyedropper (D) and tap or click the page to pin a measurement.', h('br'),
      h('button', { className: 'b out', onclick: () => emit('set-tool', 'drop') }, icon('drop'), 'Eyedropper')));
    return;
  }
  for (const s of state.samples) {
    let reading = null;
    if (s.page === state.page && state.plates) { const p = sampleToPixel(s); reading = readAt(p.x, p.y); }
    const info = h('div', {},
      h('div', { className: 'fine' }, `Page ${s.page}${reading ? ` · TAC ${Math.round(reading.tac * 100)} %` : ''}`),
      reading
        ? h('div', { className: 'vals' }, state.inks.map((ink, c) => (reading.values[c] ? h('span', {}, h('b', {}, ink.name), ` ${pct(reading.values[c])}`) : null)).filter(Boolean).concat(reading.tac ? [] : ['Paper white']))
        : h('div', { className: 'vals' }, `Go to page ${s.page} to read it.`));
    if (reading && Math.round(reading.tac * 100) > settings.tacLimit) info.firstChild.classList.add('warn');
    box.append(h('div', { className: 'smp' },
      h('span', { className: 'badge', style: reading ? { background: css(reading.rgb), color: reading.rgb.reduce((a, b) => a + b) > 1.6 ? '#000' : '#fff' } : {} }, String(s.id)),
      info,
      h('button', { className: 'b', title: 'Remove this sample', 'aria-label': `Remove sample ${s.id}`, onclick: () => removeSample(s) }, icon('x'))));
  }
}
$('clear-samples').addEventListener('click', clearSamples);

// ── Wiring ───────────────────────────────────────────────────────────────────
on('inks', buildInks);
on('rendered', () => { buildInks(); buildSamples(); });
on('layers', buildLayers);
on('opened', () => { buildInks(); buildLayers(); showProbe(null); });
on('samples', (d) => { buildSamples(); if (d?.added) showTab('measure', !narrow.matches || panel.open); });
on('probe', showProbe);

export function initPanels() {
  setPanel(panel.open);
  showTab(panel.tab, false);
  buildInks();
  buildLayers();
  showProbe(null);
  buildSamples();
}
