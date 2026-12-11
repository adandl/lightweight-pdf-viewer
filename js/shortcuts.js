// Keyboard shortcuts: one list drives the key handling, the overview dialog
// and (through `keyOf`) the hints in tooltips.

import { $, h, isTyping } from './util.js';

// [group, keys shown, description, matches(e), run(e)]; matches = null: listed only.
let list = [];

export function defineShortcuts(entries) { list = entries; }

export function keyOf(description) { return list.find((s) => s[2] === description)?.[1] || ''; }

export function openOverview() {
  const body = $('keys-body');
  body.textContent = '';
  for (const g of [...new Set(list.map((s) => s[0]))]) {
    body.append(h('div', {},
      h('h4', {}, g),
      list.filter((s) => s[0] === g).map((s) => h('div', { className: 'k' }, h('span', {}, s[2]), h('kbd', {}, s[1])))));
  }
  $('dlg-keys').showModal();
}

window.addEventListener('keydown', (e) => {
  if (isTyping(e) || document.querySelector('dialog[open]')) return;
  if (e.metaKey || e.ctrlKey) return; // leave browser shortcuts alone
  const s = list.find((x) => x[3] && x[3](e));
  if (!s) return;
  e.preventDefault();
  s[4](e);
});
