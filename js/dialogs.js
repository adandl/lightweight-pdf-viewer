// Settings dialog (stored in this browser) and dialog plumbing.

import { $, h, icon, toast, emit } from './util.js';
import { settings, save, replace, reset, exportText } from './settings.js';

document.querySelectorAll('dialog').forEach((d) => {
  d.querySelector('[data-close]')?.addEventListener('click', () => d.close());
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); }); // click on the backdrop
});

function chips(listName) {
  const items = settings[listName];
  if (!items.length) return h('span', { className: 'fine' }, 'None yet');
  return items.map((word, n) => h('span', { className: 'chip' }, word,
    h('button', { type: 'button', 'aria-label': `Remove ${word}`, onclick: () => { settings[listName].splice(n, 1); changed(); } }, icon('x'))));
}

function adder(listName, id, placeholder, label) {
  const input = h('input', { type: 'text', id, placeholder, 'aria-label': label, autocomplete: 'off' });
  const add = () => {
    const v = input.value.trim();
    if (!v) return;
    if (!settings[listName].some((r) => r.toLowerCase() === v.toLowerCase())) settings[listName].push(v);
    changed();
    $(id)?.focus();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  return h('div', { className: 'add' }, input, h('button', { type: 'button', className: 'b out', textContent: 'Add', onclick: add }));
}

const toggle = (key, label) => h('label', { className: 'tg' }, h('span', {}, label),
  h('input', { type: 'checkbox', className: 'sw2', checked: settings[key], onchange: (e) => { settings[key] = e.target.checked; changed(false); } }));

function select(key, label, options) {
  const id = `set-${key}`;
  return h('div', { className: 'fld' }, h('label', { htmlFor: id }, label),
    h('select', { id, onchange: (e) => { settings[key] = e.target.value; changed(false); } },
      options.map(([v, t]) => h('option', { value: v, textContent: t, selected: settings[key] === v }))));
}

function changed(rebuild = true) {
  save();
  emit('rules');
  if (rebuild) build();
}

function build() {
  const body = $('settings-body');
  body.textContent = '';
  const c = settings.compare;
  const smoothName = { 0: 'no', 1: 'light', 2: 'medium', 4: 'strong' };
  const tac = h('input', { type: 'range', id: 'set-tac', min: 200, max: 400, step: 5, value: settings.tacLimit });
  const tacOut = h('output', {}, `${settings.tacLimit} %`);
  tac.addEventListener('input', () => { settings.tacLimit = Number(tac.value); tacOut.textContent = `${settings.tacLimit} %`; });
  tac.addEventListener('change', () => changed(false));
  const json = h('textarea', { hidden: true, 'aria-label': 'Settings as text' });

  body.append(
    h('p', { className: 'fine' }, 'Saved in this browser only (on this Mac or this iPad). Use “Copy settings” to move them to another device.'),
    h('h4', {}, 'Always hide these plates when a file opens'),
    h('p', { className: 'fine', style: { margin: 0 } }, 'A plate is hidden if its name contains one of these words (upper or lower case does not matter). You can still switch it on.'),
    h('div', { className: 'chips' }, chips('hidePlates')),
    adder('hidePlates', 'add-plate', 'e.g. Die cut, Stanz, Varnish, White', 'Plate name to hide'),
    h('h4', {}, 'Always hide these layers'),
    h('div', { className: 'chips' }, chips('hideLayers')),
    adder('hideLayers', 'add-layer', 'e.g. Technical info', 'Layer name to hide'),
    toggle('showAutoHidden', 'List auto-hidden plates (greyed out)'),
    h('h4', {}, 'When a file opens'),
    select('defaultTool', 'Tool', [['hand', 'Hand'], ['zoom', 'Magnifier'], ['drop', 'Eyedropper']]),
    select('openZoom', 'Zoom', [['fit', 'Fit page'], ['width', 'Fit width'], ['100', '100 %']]),
    toggle('rememberPage', 'Reopen a file at the last page viewed'),
    h('h4', {}, 'Measuring'),
    h('div', { className: 'fld' }, h('label', { htmlFor: 'set-tac' }, 'TAC warning'), tac, tacOut),
    h('h4', {}, 'Comparison defaults'),
    h('p', { className: 'fine', style: { margin: 0 } }, c
      ? `Threshold ${c.threshold} % · ${smoothName[c.smooth] || c.smooth} smoothing · ${c.dpi} dpi. `
      : 'Not set: the viewer picks values to suit the file (e.g. smoothing for 1-bit TIFFs). ',
      'Change them in the Compare tab and press “Save as my defaults”.'),
    c ? h('button', { className: 'lnk', textContent: 'Forget comparison defaults', onclick: () => { settings.compare = null; changed(); } }) : null,
    h('h4', {}, 'Backup'),
    h('div', { className: 'actions', style: { marginTop: 0 } },
      h('button', { className: 'b out', textContent: 'Copy settings', onclick: async () => {
        json.hidden = false; json.value = exportText();
        try { await navigator.clipboard.writeText(json.value); toast('Settings copied'); } catch { json.select(); }
      } }),
      h('button', { className: 'b out', textContent: 'Paste settings', onclick: () => {
        if (json.hidden || json.value === exportText()) { json.hidden = false; json.value = ''; json.placeholder = 'Paste the settings text here, then press “Paste settings” again.'; json.focus(); return; }
        try { replace(JSON.parse(json.value)); emit('rules'); build(); toast('Settings imported'); } catch { toast('That is not a settings text'); }
      } }),
      h('button', { className: 'b out', textContent: 'Reset all', onclick: () => { reset(); emit('rules'); build(); toast('Settings reset'); } })),
    json,
  );
}

export function openSettings() { build(); $('dlg-settings').showModal(); }
