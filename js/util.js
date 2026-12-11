// Small helpers shared by all modules.

export const $ = (id) => document.getElementById(id);

export const pct = (v) => `${(v * 100).toFixed(v >= 0.995 || v === 0 ? 0 : 1)} %`;
export const mm = (pt) => (pt * 25.4 / 72).toFixed(1);
export const css = (rgb) => `rgb(${rgb.map((v) => Math.round(v * 255)).join(',')})`;

const SVG_NS = 'http://www.w3.org/2000/svg';
export function svg(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

// Creates an element: h('span', { className: 'x', title: 'y' }, child, 'text', …)
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

// Inline icon from the sprite in index.html.
export function icon(name) {
  const s = svg('svg', { class: 'i', 'aria-hidden': 'true' });
  s.append(svg('use', { href: `#i-${name}` }));
  return s;
}

// Tiny event bus between modules: emit('rendered'), on('rendered', fn).
const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
export const on = (type, fn) => bus.addEventListener(type, (e) => fn(e.detail));

// Turns a <select data-seg> into segmented buttons. The select stays the
// source of truth (hidden); call el._segSync() after setting .value in code.
export function segmented(select) {
  const box = h('div', { className: 'segs', role: 'group', title: select.title });
  const buttons = [...select.options].map((o) => h('button', {
    type: 'button', textContent: o.textContent,
    onclick: () => {
      if (select.value === o.value) return;
      select.value = o.value;
      select.dispatchEvent(new Event('change'));
      sync();
    },
  }));
  function sync() { buttons.forEach((b, i) => b.classList.toggle('on', select.options[i].selected)); }
  box.append(...buttons);
  select.hidden = true;
  select.after(box);
  select._segSync = sync;
  sync();
}

let toastTimer;
export function toast(text, error = false) {
  const el = $('toast');
  el.textContent = text;
  el.classList.toggle('err', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), error ? 7000 : 2400);
}

export function setStatus(text) { $('status').textContent = text; }

// Small popup menu next to a button: items = [[label, fn], …]
let menuEl = null;
export function closeMenu() { menuEl?.remove(); menuEl = null; }
export function menu(anchor, items) {
  closeMenu();
  menuEl = h('div', { className: 'menu', role: 'menu' },
    items.map(([label, fn]) => h('button', { role: 'menuitem', textContent: label, onclick: () => { closeMenu(); fn(); } })));
  document.body.append(menuEl);
  const r = anchor.getBoundingClientRect(), m = menuEl.getBoundingClientRect();
  menuEl.style.left = `${Math.max(8, Math.min(r.right - m.width, innerWidth - m.width - 8))}px`;
  menuEl.style.top = `${r.bottom + m.height + 8 > innerHeight ? r.top - m.height - 4 : r.bottom + 4}px`;
  const away = (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); else if (menuEl) document.addEventListener('pointerdown', away, { once: true }); };
  setTimeout(() => document.addEventListener('pointerdown', away, { once: true }));
}

export const isTyping = (e) => !!e.target.closest?.('input, select, textarea');
