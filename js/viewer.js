// The page view: opens a PDF, has MuPDF render every ink into its own channel
// (overprint simulated) and composites the enabled plates. Nothing is guessed
// back from RGB pixels: each channel is the real tint of that ink in the PDF.
// Also: zoom, page navigation, page boxes, sample marks.

import { $, mm, svg, emit, setStatus } from './util.js';
import { call, ready } from './engine.js';
import { settings, ruleFor, lastPage, rememberPage } from './settings.js';

// Approximate sRGB look of 100 % process inks on coated paper.
const PROCESS = [
  { name: 'Cyan',    rgb: [0 / 255, 158 / 255, 224 / 255] },
  { name: 'Magenta', rgb: [226 / 255, 0 / 255, 122 / 255] },
  { name: 'Yellow',  rgb: [255 / 255, 237 / 255, 0 / 255] },
  { name: 'Black',   rgb: [35 / 255, 31 / 255, 32 / 255] },
];
export const ZOOMS = [0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];
export const MAX_ZOOM = 64;
const MIN_ZOOM = 0.05;
const PAD = 24; // px around the page in the view

export const state = {
  fileName: '',
  fileKey: '',
  fileId: 0,
  pages: 0,
  page: 1,
  zoom: 1,
  usage: 'View',  // optional-content usage; layer visibility is set in the Layers tab
  plates: null,   // { W, H, n, data }
  inks: [],       // [{ name, rgb, enabled, coverage, rule }] in channel order
  soloGrey: false, // a solo plate is shown in greyscale (black ink) instead of its colour
  renderId: 0,
  showBoxes: false,
  layers: [],     // [{ index, name, visible, rule }]
  boxes: null,    // { TrimBox: [x0,y0,x1,y1], … } of the current page, in points
  bounds: null,   // rendered box (CropBox) in the same space
  samples: [],    // [{ id, page, px, py }]: px/py in PDF points from the page's top-left
  nextSampleId: 1,
  pending: null,  // eyedropper: finger down, not yet pinned { pointerId, x, y }
  lastProbe: null,
};

// Set by main.js (avoids a circular import).
export const hooks = { compare: null };

const canvas = $('canvas');
const ctx2d = canvas.getContext('2d');
const area = $('area');
const stage = $('stage');

// ── Opening ───────────────────────────────────────────────────────────────────
export async function openFile(file) {
  await ready;
  setStatus(`Loading ${file.name}…`);
  try {
    const buffer = await file.arrayBuffer();
    const r = await call({ type: 'open', buffer }, [buffer]);
    if (hooks.compare?.active) await hooks.compare.close();
    state.fileName = file.name;
    state.fileKey = `${file.name}|${file.size}`;
    state.fileId++;
    state.pages = r.pages;
    const last = lastPage(state.fileKey);
    state.page = last && last <= r.pages ? last : 1;
    state.inks = [];
    state.plates = null;
    state.samples = [];
    state.nextSampleId = 1;
    state.layers = r.layers;
    $('fname').textContent = file.name;
    $('fname').title = file.name;
    document.title = `${file.name} · Lightweight PDF Viewer`;
    $('drop-hint').hidden = true;
    stage.hidden = false;
    // Layers hidden by the user's settings.
    const hide = [];
    for (const l of state.layers) {
      l.rule = ruleFor(l.name, settings.hideLayers);
      if (l.rule && l.visible) hide.push({ index: l.index, visible: false });
    }
    if (hide.length) {
      const res = await call({ type: 'layers', changes: hide });
      state.layers = res.layers.map((l) => ({ ...l, rule: ruleFor(l.name, settings.hideLayers) }));
    }
    emit('opened');
    emit('layers');
    emit('samples');
    await fitZoom(settings.openZoom);
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────────
// Device pixels per CSS pixel for the whole-page raster. Normally the screen's
// ratio, but lowered at high zoom so the raster stays below MAX_RENDER_PX
// (memory on Retina Macs and iPads). The visible part is then rendered again
// at full sharpness as a "detail" raster (see renderDetail).
const MAX_RENDER_PX = 24e6;
function renderRatio(zoom) {
  const screen = window.devicePixelRatio || 1;
  if (!state.bounds || state.renderedPage !== state.page) return screen;
  const a = (state.bounds[2] - state.bounds[0]) * (state.bounds[3] - state.bounds[1]);
  const maxScale = Math.sqrt(MAX_RENDER_PX / a);
  return zoom * screen > maxScale ? maxScale / zoom : screen;
}

export async function renderPage() {
  if (!state.pages) return;
  const myId = ++state.renderId;
  const dpr = renderRatio(state.zoom);
  setStatus(`Rendering page ${state.page}…`);
  try {
    const r = await call({ type: 'render', page: state.page, scale: state.zoom * dpr, usage: state.usage, box: 'CropBox' });
    if (myId !== state.renderId) return; // a newer render was requested meanwhile
    const pageChanged = state.renderedPage !== state.page || state.renderedFile !== state.fileId;
    state.renderedPage = state.page;
    state.renderedFile = state.fileId;
    state.plates = { W: r.W, H: r.H, n: r.n, data: r.data };
    mergeInks(r.seps);
    computeCoverage();

    stage.style.transform = '';
    canvas.width = r.W;
    canvas.height = r.H;
    canvas.style.width = `${r.W / dpr}px`;
    canvas.style.height = `${r.H / dpr}px`;
    state.detail = null;
    $('detail').hidden = true;
    composite();
    state.pxPerPt = state.zoom * dpr;
    state.dpr = dpr;
    state.boxes = r.boxes;
    state.bounds = r.bounds;
    drawBoxes();
    renderMarks();

    const spots = r.seps.length;
    const fmt = r.boxes.TrimBox || r.boxes.CropBox;
    const size = `${mm(fmt[2] - fmt[0])} × ${mm(fmt[3] - fmt[1])} mm${r.boxes.TrimBox ? ' trim' : ''}`;
    setStatus(`${size} · ${4 + spots} inks (${spots} spot) · ${r.overprint ? 'overprint used' : 'no overprint'} · ${r.ms} ms`);
    if (pageChanged) rememberPage(state.fileKey, state.page);
    emit('rendered', { pageChanged });
    hooks.compare?.onPageRendered(pageChanged);
    scheduleDetail();
  } catch (err) {
    if (myId === state.renderId) setStatus(`Render error: ${err.message}`);
  }
}

// Keep the on/off choice of each ink when switching pages or zoom. A plate
// seen for the first time in this file follows the user's "always hide" list.
function mergeInks(seps) {
  const prev = new Map(state.inks.map((i) => [i.name, i.enabled]));
  if (state.inksFile !== state.fileId) { prev.clear(); state.inksFile = state.fileId; }
  state.inks = [...PROCESS, ...seps].map((s) => {
    const rule = ruleFor(s.name, settings.hidePlates);
    return { name: s.name, rgb: s.rgb, enabled: prev.has(s.name) ? prev.get(s.name) : !rule, coverage: 0, rule };
  });
}

function computeCoverage() {
  const { W, H, n, data } = state.plates;
  const sums = new Float64Array(n);
  for (let i = 0, len = W * H * n; i < len; i += n) {
    for (let c = 0; c < n; c++) sums[c] += data[i + c];
  }
  state.inks.forEach((ink, c) => { ink.coverage = sums[c] / (W * H * 255); });
}

// ── Compositing ───────────────────────────────────────────────────────────────
// Each ink acts as a filter on white paper: per channel the remaining light is
// 1 − tint · (1 − inkColour), and inks multiply where they overlap.
export function composite() {
  if (!state.plates) return;
  compositeInto(state.plates, ctx2d);
  if (state.detail) compositeInto(state.detail.plates, $('detail').getContext('2d'));
}

function compositeInto(plates, ctx) {
  const { W, H, n, data } = plates;
  const active = [];
  const grey = state.soloGrey && state.inks.filter((i) => i.enabled).length === 1;
  state.inks.forEach((ink, c) => {
    if (!ink.enabled) return;
    const rgb = grey ? [0, 0, 0] : ink.rgb; // greyscale solo: the plate printed in black
    const lut = new Float32Array(256 * 3);
    for (let t = 0; t < 256; t++) {
      lut[t * 3] = 1 - (t / 255) * (1 - rgb[0]);
      lut[t * 3 + 1] = 1 - (t / 255) * (1 - rgb[1]);
      lut[t * 3 + 2] = 1 - (t / 255) * (1 - rgb[2]);
    }
    active.push([c, lut]);
  });
  const img = ctx.createImageData(W, H);
  const out = img.data;
  for (let p = 0, s = 0; p < out.length; p += 4, s += n) {
    let r = 1, g = 1, b = 1;
    for (let a = 0; a < active.length; a++) {
      const t = data[s + active[a][0]];
      if (t === 0) continue;
      const lut = active[a][1];
      r *= lut[t * 3]; g *= lut[t * 3 + 1]; b *= lut[t * 3 + 2];
    }
    out[p] = r * 255; out[p + 1] = g * 255; out[p + 2] = b * 255; out[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

// ── Plates on/off ─────────────────────────────────────────────────────────────
function inksChanged() {
  composite();
  emit('inks');
  hooks.compare?.onInksToggled();
}
export function setInk(ink, on) { ink.enabled = on; state.soloGrey = false; inksChanged(); }
export function setAllInks(on) { state.inks.forEach((i) => { i.enabled = on; }); state.soloGrey = false; inksChanged(); }
export const isSolo = (ink) => ink.enabled && state.inks.filter((i) => i.enabled).length === 1 && state.inks.length > 1;
// Solo mode of a plate: 'off', 'colour' (only this plate, in its colour) or 'grey'.
export const soloMode = (ink) => (!isSolo(ink) ? 'off' : state.soloGrey ? 'grey' : 'colour');
// Show one plate alone, in colour or in greyscale; mode 'off' = back to all plates.
export function setSolo(ink, mode) {
  state.inks.forEach((i) => { i.enabled = mode === 'off' ? true : i === ink; });
  state.soloGrey = mode === 'grey';
  inksChanged();
}
// Three-state button: off → solo (colour) → solo greyscale → off.
export function solo(ink) {
  setSolo(ink, { off: 'colour', colour: 'grey', grey: 'off' }[soloMode(ink)]);
}
// Back to the user's defaults: everything on except the "always hide" plates and layers.
export async function resetToDefaults() {
  state.inks.forEach((i) => { i.rule = ruleFor(i.name, settings.hidePlates); i.enabled = !i.rule; });
  state.soloGrey = false;
  inksChanged();
  const changes = [];
  for (const l of state.layers) {
    l.rule = ruleFor(l.name, settings.hideLayers);
    if (l.visible === !!l.rule) changes.push({ index: l.index, visible: !l.rule });
  }
  await setLayers(changes);
}
// Re-read the rules after the settings changed (tags only, plates stay as they are).
export function refreshRules() {
  state.inks.forEach((i) => { i.rule = ruleFor(i.name, settings.hidePlates); });
  state.layers.forEach((l) => { l.rule = ruleFor(l.name, settings.hideLayers); });
  emit('inks');
  emit('layers');
}

// ── Layers (optional content) ─────────────────────────────────────────────────
export async function setLayers(changes) {
  if (!changes.length) return;
  try {
    const r = await call({ type: 'layers', changes });
    state.layers = r.layers.map((l) => ({ ...l, rule: ruleFor(l.name, settings.hideLayers) }));
    emit('layers');
    await renderPage();
    hooks.compare?.onContentChanged();
  } catch (err) {
    setStatus(`Layer error: ${err.message}`);
  }
}

// ── Detail raster at high zoom ────────────────────────────────────────────────
// Part of the page that is visible, in points from the page's top-left.
export function visibleRect(margin = 0.15) {
  if (!state.bounds) return null;
  const z = state.zoom;
  const pw = state.bounds[2] - state.bounds[0], ph = state.bounds[3] - state.bounds[1];
  const vw = area.clientWidth / z, vh = area.clientHeight / z;
  const x0 = (area.scrollLeft - stage.offsetLeft) / z - vw * margin;
  const y0 = (area.scrollTop - stage.offsetTop) / z - vh * margin;
  const r = [Math.max(0, x0), Math.max(0, y0), Math.min(pw, x0 + vw * (1 + 2 * margin)), Math.min(ph, y0 + vh * (1 + 2 * margin))];
  return r[2] > r[0] && r[3] > r[1] ? r : null;
}

let detailTimer = null;
export function scheduleDetail() {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(() => { renderDetail(); hooks.compare?.onViewChanged(); }, 150);
}

async function renderDetail() {
  const screen = window.devicePixelRatio || 1;
  const el = $('detail');
  if (!state.plates || !state.dpr || state.dpr >= screen * 0.99) { state.detail = null; el.hidden = true; return; }
  const clip = visibleRect();
  if (!clip) return;
  const zoom = state.zoom, page = state.page, renderId = state.renderId;
  const scale = zoom * screen;
  try {
    const r = await call({ type: 'render', page, scale, usage: state.usage, box: 'CropBox', clip });
    if (renderId !== state.renderId || zoom !== state.zoom || page !== state.page) return;
    state.detail = { plates: { W: r.W, H: r.H, n: r.n, data: r.data }, origin: r.origin, scale };
    el.width = r.W; el.height = r.H;
    Object.assign(el.style, {
      left: `${r.origin[0] * zoom}px`, top: `${r.origin[1] * zoom}px`,
      width: `${r.W / screen}px`, height: `${r.H / screen}px`,
    });
    compositeInto(state.detail.plates, el.getContext('2d'));
    el.hidden = false;
  } catch (err) {
    setStatus(`Detail render error: ${err.message}`);
  }
}
area.addEventListener('scroll', () => { if (state.plates) scheduleDetail(); }, { passive: true });
window.addEventListener('resize', () => { if (state.plates) scheduleDetail(); });

// ── Densitometer ──────────────────────────────────────────────────────────────
// Event → plate pixel coordinates (or null if outside the page).
export function eventToPixel(e) {
  if (!state.plates) return null;
  const rect = canvas.getBoundingClientRect();
  const x = Math.floor((e.clientX - rect.left) * (canvas.width / rect.width));
  const y = Math.floor((e.clientY - rect.top) * (canvas.height / rect.height));
  if (x < 0 || y < 0 || x >= state.plates.W || y >= state.plates.H) return null;
  return { x, y };
}

// Ink values (0…1) of every channel at a plate pixel, plus TAC and the
// composite colour of all inks (independent of the plate toggles).
export function readAt(x, y) {
  const { W, n, data } = state.plates;
  const base = (y * W + x) * n;
  const values = [];
  let tac = 0, r = 1, g = 1, b = 1;
  state.inks.forEach((ink, c) => {
    const t = data[base + c] / 255;
    values.push(t);
    tac += t;
    r *= 1 - t * (1 - ink.rgb[0]); g *= 1 - t * (1 - ink.rgb[1]); b *= 1 - t * (1 - ink.rgb[2]);
  });
  return { values, tac, rgb: [r, g, b] };
}

// Plate pixel → point (pt from the page's top-left), and back.
export const pixelToPt = (p) => ({ x: (p.x + 0.5) / state.pxPerPt, y: (p.y + 0.5) / state.pxPerPt });
export function sampleToPixel(s) {
  return {
    x: Math.min(state.plates.W - 1, Math.max(0, Math.floor(s.px * state.pxPerPt))),
    y: Math.min(state.plates.H - 1, Math.max(0, Math.floor(s.py * state.pxPerPt))),
  };
}

// Reads at a plate pixel and tells the Measure tab and the status bar.
export function probe(p) {
  if (!p) { state.lastProbe = null; emit('probe', null); return; }
  state.lastProbe = p;
  const reading = readAt(p.x, p.y);
  const pt = pixelToPt(p);
  const other = hooks.compare?.active ? hooks.compare.valuesAt(pt.x, pt.y) : null;
  emit('probe', { reading, other, pt });
}
export function refreshProbe() {
  const p = state.lastProbe;
  if (p && state.plates && p.x < state.plates.W && p.y < state.plates.H) probe(p);
}

// ── Samples (eyedropper) ──────────────────────────────────────────────────────
export function addSample(p) {
  const pt = pixelToPt(p);
  state.samples.push({ id: state.nextSampleId++, page: state.page, px: pt.x, py: pt.y });
  renderMarks();
  emit('samples', { added: true });
}
export function removeSample(s) { state.samples = state.samples.filter((x) => x !== s); renderMarks(); emit('samples'); }
export function clearSamples() { state.samples = []; state.nextSampleId = 1; renderMarks(); emit('samples'); }

function markEl(x, y, label) {
  const g = svg('g', { transform: `translate(${x},${y})` });
  for (const [stroke, w] of [['rgba(0,0,0,.7)', 3], ['#fff', 1.5]]) {
    g.append(svg('line', { x1: -10, y1: 0, x2: 10, y2: 0, stroke, 'stroke-width': w }));
    g.append(svg('line', { x1: 0, y1: -10, x2: 0, y2: 10, stroke, 'stroke-width': w }));
  }
  if (label != null) {
    g.append(svg('circle', { cx: 13, cy: -13, r: 9, fill: '#fff', stroke: '#000', 'stroke-width': 1.2 }));
    const t = svg('text', {
      x: 13, y: -13, 'text-anchor': 'middle', 'dominant-baseline': 'central',
      'font-family': 'Inter, system-ui, sans-serif', 'font-size': label >= 10 ? 8 : 10, 'font-weight': 'bold', fill: '#000',
    });
    t.textContent = label;
    g.append(t);
  }
  return g;
}

// Marks are drawn in CSS pixels so they keep their size at every zoom.
export function renderMarks() {
  const marks = $('marks');
  marks.textContent = '';
  if (!state.plates) return;
  const dpr = state.dpr || window.devicePixelRatio || 1;
  for (const s of state.samples) {
    if (s.page !== state.page) continue;
    marks.append(markEl(s.px * state.zoom, s.py * state.zoom, s.id));
  }
  if (state.pending) marks.append(markEl((state.pending.x + 0.5) / dpr, (state.pending.y + 0.5) / dpr, null));
}

// ── Page boxes ────────────────────────────────────────────────────────────────
const BOX_STYLES = {
  // place: where the label sits so neighbouring boxes don't overlap their labels
  TrimBox:  { color: '#4dabf7', dash: null,    width: 1.5, label: 'Trim',  place: 'inside-top' },
  BleedBox: { color: '#ff6b6b', dash: '5 3',   width: 1.5, label: 'Bleed', place: 'outside-top' },
  ArtBox:   { color: '#69db7c', dash: '3 3',   width: 1,   label: 'Art',   place: 'inside-bottom' },
  CropBox:  { color: '#ffd43b', dash: '6 2 2', width: 1,   label: 'Crop',  place: 'inside-top' },
};

function drawBoxes() {
  const overlay = $('boxes-overlay');
  overlay.textContent = '';
  if (!state.showBoxes || !state.boxes || !state.bounds) return;
  const [ox, oy] = state.bounds;
  const z = state.zoom;
  for (const [name, style] of Object.entries(BOX_STYLES)) {
    const b = state.boxes[name];
    if (!b) continue;
    const x = (b[0] - ox) * z, y = (b[1] - oy) * z;
    const w = (b[2] - b[0]) * z, hh = (b[3] - b[1]) * z;
    if (w <= 0 || hh <= 0) continue;
    const rect = svg('rect', {
      x: x.toFixed(1), y: y.toFixed(1), width: w.toFixed(1), height: hh.toFixed(1),
      fill: 'none', stroke: style.color, 'stroke-width': style.width,
    });
    if (style.dash) rect.setAttribute('stroke-dasharray', style.dash);
    const ty = style.place === 'inside-bottom' ? y + hh - 5 : style.place === 'outside-top' && y > 14 ? y - 4 : y + 13;
    const text = svg('text', { x: (x + 4).toFixed(1), y: ty.toFixed(1), fill: style.color });
    text.textContent = `${style.label}  ${mm(b[2] - b[0])}×${mm(b[3] - b[1])} mm`;
    overlay.append(rect, text);
  }
}

export function setShowBoxes(on) {
  state.showBoxes = on;
  drawBoxes();
  emit('view');
}

// ── Zoom & navigation ─────────────────────────────────────────────────────────
const clampZoom = (z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

// Zooms to `z` and puts the page point (ptX, ptY) under the screen point
// (clientX, clientY); without a screen point it is centred in the view.
export async function zoomTo(z, ptX, ptY, clientX, clientY) {
  if (!state.pages) return;
  const a = area.getBoundingClientRect();
  if (ptX === undefined) { // keep the centre of the view
    ptX = (area.scrollLeft + area.clientWidth / 2 - stage.offsetLeft) / state.zoom;
    ptY = (area.scrollTop + area.clientHeight / 2 - stage.offsetTop) / state.zoom;
  }
  if (clientX === undefined) { clientX = a.left + area.clientWidth / 2; clientY = a.top + area.clientHeight / 2; }
  state.zoom = clampZoom(z);
  emit('view');
  await renderPage();
  area.scrollLeft = stage.offsetLeft + ptX * state.zoom - (clientX - a.left);
  area.scrollTop = stage.offsetTop + ptY * state.zoom - (clientY - a.top);
}

export function zoomStep(dir, ptX, ptY, clientX, clientY) {
  const z = state.zoom;
  const next = dir > 0 ? ZOOMS.find((s) => s > z * 1.001) : [...ZOOMS].reverse().find((s) => s < z / 1.001);
  if (next) zoomTo(next, ptX, ptY, clientX, clientY);
}

// mode: 'fit' (whole page), 'width' (page width), '100' (actual size).
export async function fitZoom(mode = 'fit') {
  if (!state.pages) return;
  if (!state.bounds || state.renderedPage !== state.page || state.renderedFile !== state.fileId) {
    state.zoom = 1;
    await renderPage(); // learn the page size
  }
  if (!state.bounds) return;
  const pw = state.bounds[2] - state.bounds[0], ph = state.bounds[3] - state.bounds[1];
  const availW = area.clientWidth - 2 * PAD - 16, availH = area.clientHeight - 2 * PAD - 16;
  const z = mode === '100' ? 1 : mode === 'width' ? availW / pw : Math.min(availW / pw, availH / ph);
  state.zoom = clampZoom(z);
  emit('view');
  await renderPage();
  area.scrollTo(0, 0);
}

export async function goto(p) {
  if (p < 1 || p > state.pages || p === state.page) return;
  state.page = p;
  emit('view');
  await renderPage();
}

export { area, stage, canvas, PAD };
