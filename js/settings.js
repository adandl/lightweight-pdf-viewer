// User settings, kept in this browser (localStorage). They survive reloads and
// updates of the viewer but stay on this device; "Copy settings" / "Paste
// settings" in the dialog move them to another one.

const KEY = 'lpv.settings';
const PAGES_KEY = 'lpv.lastPages';
const VERSION = 1;

export const DEFAULTS = Object.freeze({
  v: VERSION,
  hidePlates: [],          // plate names (or parts of names) hidden when a file opens
  hideLayers: [],          // the same for layers (optional content)
  showAutoHidden: true,    // list auto-hidden plates (greyed out) or leave them out
  defaultTool: 'hand',     // 'hand' | 'zoom' | 'drop'
  openZoom: 'fit',         // 'fit' | 'width' | '100'
  rememberPage: true,      // reopen a file at the last page viewed
  tacLimit: 300,           // % total ink coverage that is flagged
  compare: null,           // { threshold, smooth, ignore, dpi, fit } once saved
  panel: true,             // side panel open (wide screens)
  tab: 'inks',             // last side panel tab
});

function clone(o) { return JSON.parse(JSON.stringify(o)); }

// Older or broken data never stops the viewer: unknown keys are dropped,
// wrong types fall back to the default.
function sanitize(raw) {
  const s = clone(DEFAULTS);
  if (!raw || typeof raw !== 'object') return s;
  for (const k of Object.keys(DEFAULTS)) {
    if (!(k in raw)) continue;
    const d = DEFAULTS[k], v = raw[k];
    if (Array.isArray(d)) { if (Array.isArray(v)) s[k] = v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()); }
    else if (d === null) { if (v && typeof v === 'object') s[k] = v; }
    else if (typeof v === typeof d) s[k] = v;
  }
  s.v = VERSION;
  return s;
}

function read(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}
function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

export const settings = sanitize(read(KEY));

export function save() { return write(KEY, settings); }

export function replace(raw) {
  const s = sanitize(raw);
  for (const k of Object.keys(s)) settings[k] = s[k];
  save();
}

export function reset() { replace(clone(DEFAULTS)); }

export function exportText() { return JSON.stringify(settings, null, 2); }

// The rule (word) that hides a plate or layer of this name, if any.
// Case-insensitive "name contains": "stanz" hides "Stanze" and "Stanzform".
export function ruleFor(name, list) {
  const n = (name || '').toLowerCase();
  return list.find((r) => n.includes(r.toLowerCase())) || null;
}

// Last page per file (name + size), at most 50 files.
export function lastPage(fileKey) {
  if (!settings.rememberPage) return null;
  const m = read(PAGES_KEY) || {};
  return m[fileKey] || null;
}
export function rememberPage(fileKey, page) {
  if (!settings.rememberPage) return;
  const m = read(PAGES_KEY) || {};
  delete m[fileKey];
  m[fileKey] = page;
  const keys = Object.keys(m);
  for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete m[k];
  write(PAGES_KEY, m);
}
