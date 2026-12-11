// Pointer tools on the page: hand (pan), magnifier (zoom rectangle / click),
// eyedropper (pin samples), plus pinch / two-finger pan on touch screens and
// Ctrl/⌘ + scroll (and trackpad pinch) with the mouse.
//
// One finger or the mouse does what the selected tool does; two fingers always
// move and zoom the page, so the iPad never gets stuck in a tool. Space (held)
// and the middle mouse button pan in every tool.

import { $, emit } from './util.js';
import {
  hooks, state, area, stage, canvas, eventToPixel, probe, addSample, renderMarks, zoomTo, zoomStep, ZOOMS,
} from './viewer.js';
import { settings } from './settings.js';

export const tool = { current: settings.defaultTool, space: false };

export function setTool(name) {
  tool.current = name;
  cancelZoomDrag();
  if (state.pending) { state.pending = null; renderMarks(); }
  updateCursor();
  emit('tool', name);
}
const effective = () => (tool.space ? 'hand' : tool.current);
export function updateCursor(e) {
  const t = effective();
  area.classList.toggle('hand', t === 'hand');
  area.classList.toggle('zoom', t === 'zoom');
  area.classList.toggle('drop', t === 'drop');
  if (e) area.classList.toggle('out', !!(e.altKey || e.ctrlKey));
}

// ── Space = hand while held ──────────────────────────────────────────────────
export function setSpace(on) {
  if (tool.space === on) return;
  tool.space = on;
  if (!on && drag?.kind === 'pan') endDrag();
  updateCursor();
}
window.addEventListener('blur', () => setSpace(false));

// ── Pointer state ────────────────────────────────────────────────────────────
const pointers = new Map(); // pointerId → { x, y, type }
let drag = null;            // { kind: 'pan' | 'zoomrect' | 'pick' | 'tap', … }
let pinch = null;           // two-finger gesture

const stagePoint = (e) => {
  const r = canvas.getBoundingClientRect();
  return { x: Math.min(r.width, Math.max(0, e.clientX - r.left)), y: Math.min(r.height, Math.max(0, e.clientY - r.top)) };
};

area.addEventListener('pointerdown', (e) => {
  if (!state.plates || e.target.closest('#drop-hint')) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
  try { area.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  e.preventDefault();

  if (pointers.size === 2) { startPinch(); return; }
  if (pointers.size > 2) return;

  const t = e.button === 1 ? 'hand' : effective();
  // Compare: "move by dragging" moves the comparison file instead of the page.
  if (t !== 'hand' || !tool.space) {
    if (e.button !== 1 && !tool.space && hooks.compare?.dragMode && hooks.compare.dragStart()) {
      drag = { kind: 'cmpmove', id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
      return;
    }
  }
  if (t === 'hand') {
    drag = { kind: 'pan', id: e.pointerId, x: e.clientX, y: e.clientY, sl: area.scrollLeft, st: area.scrollTop };
    area.classList.add('panning');
  } else if (t === 'zoom') {
    if (e.ctrlKey || e.altKey || e.button === 2) { // zoom out one step
      const p = stagePoint(e);
      zoomStep(-1, p.x / state.zoom, p.y / state.zoom, e.clientX, e.clientY);
      return;
    }
    const p = stagePoint(e);
    drag = { kind: 'zoomrect', id: e.pointerId, type: e.pointerType, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  } else if (t === 'drop') {
    const p = eventToPixel(e);
    if (!p) return;
    drag = { kind: 'pick', id: e.pointerId };
    state.pending = { pointerId: e.pointerId, x: p.x, y: p.y };
    probe(p);
    renderMarks();
  }
});

area.addEventListener('pointermove', (e) => {
  const known = pointers.get(e.pointerId);
  if (known) { known.x = e.clientX; known.y = e.clientY; }
  if (pinch) { movePinch(); return; }

  if (drag && samePointer(drag, e)) {
    if (drag.kind === 'pan') {
      area.scrollLeft = drag.sl - (e.clientX - drag.x);
      area.scrollTop = drag.st - (e.clientY - drag.y);
    } else if (drag.kind === 'zoomrect') {
      const p = stagePoint(e);
      drag.x1 = p.x; drag.y1 = p.y;
      drawZoomRect();
    } else if (drag.kind === 'cmpmove') {
      drag.dx = e.clientX - drag.x; drag.dy = e.clientY - drag.y;
      hooks.compare.dragMove(drag.dx, drag.dy);
    } else if (drag.kind === 'pick') {
      const p = eventToPixel(e);
      if (p) { state.pending.x = p.x; state.pending.y = p.y; probe(p); renderMarks(); }
    }
    return;
  }
  // Mouse hover: live densitometer.
  if (e.pointerType === 'mouse' && state.plates && !drag) {
    const p = eventToPixel(e);
    if (p) probe(p);
  }
});

const finish = (e, ok) => {
  pointers.delete(e.pointerId);
  if (pinch) { if (pointers.size < 2) endPinch(); return; }
  if (!drag || !samePointer(drag, e)) return;
  endDrag(ok && e.type !== 'pointercancel');
};
area.addEventListener('pointerup', (e) => finish(e, true));
area.addEventListener('pointercancel', (e) => finish(e, false));
area.addEventListener('lostpointercapture', (e) => { if (drag && drag.id === e.pointerId && drag.kind !== 'zoomrect') finish(e, true); });
// The mouse can be released outside the area (Safari loses capture sometimes).
window.addEventListener('pointerup', (e) => { if (drag?.kind === 'zoomrect' && samePointer(drag, e)) finish(e, true); });
area.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !drag) probe(null); });
area.addEventListener('contextmenu', (e) => { if (tool.current === 'zoom' || state.pending) e.preventDefault(); });
canvas.addEventListener('dragstart', (e) => e.preventDefault());

// Safari can report a different pointerId for the mouse on release.
function samePointer(d, e) {
  return d.id === e.pointerId || (d.type === 'mouse' && e.pointerType === 'mouse');
}

function endDrag(apply = true) {
  const d = drag;
  drag = null;
  area.classList.remove('panning');
  if (!d) return;
  if (d.kind === 'cmpmove') {
    hooks.compare.dragEnd(d.dx, d.dy, apply);
  } else if (d.kind === 'zoomrect') {
    $('zoom-rect').hidden = true;
    if (apply) applyZoomRect(d);
  } else if (d.kind === 'pick') {
    const p = state.pending;
    state.pending = null;
    if (apply && p) addSample(p); else renderMarks();
  }
}

// ── Magnifier ────────────────────────────────────────────────────────────────
function drawZoomRect() {
  const d = drag, el = $('zoom-rect');
  if (Math.abs(d.x1 - d.x0) < 4 && Math.abs(d.y1 - d.y0) < 4) { el.hidden = true; return; }
  el.hidden = false;
  Object.assign(el.style, {
    left: `${Math.min(d.x0, d.x1)}px`, top: `${Math.min(d.y0, d.y1)}px`,
    width: `${Math.abs(d.x1 - d.x0)}px`, height: `${Math.abs(d.y1 - d.y0)}px`,
  });
}
function cancelZoomDrag() { if (drag?.kind === 'zoomrect') { drag = null; $('zoom-rect').hidden = true; } }

function applyZoomRect(d) {
  const z = state.zoom;
  const x0 = Math.min(d.x0, d.x1) / z, y0 = Math.min(d.y0, d.y1) / z;
  const w = Math.abs(d.x1 - d.x0) / z, hh = Math.abs(d.y1 - d.y0) / z;
  if (w * z < 10 || hh * z < 10) { // a click or tap: one step in, around that point
    const next = ZOOMS.find((s) => s > z * 1.001) || z * 2;
    zoomTo(next, x0, y0, canvas.getBoundingClientRect().left + d.x0, canvas.getBoundingClientRect().top + d.y0);
    return;
  }
  const target = Math.min((area.clientWidth - 48) / w, (area.clientHeight - 48) / hh);
  zoomTo(target, x0 + w / 2, y0 + hh / 2);
}

// ── Pinch / two-finger pan, and Ctrl+scroll: preview with a CSS transform,
//    then render sharply at the new zoom when the gesture ends. ────────────────
let preview = null; // { z0, ox, oy (origin in stage px), cx0, cy0 (origin on screen), s, tx, ty }

function beginPreview(clientX, clientY) {
  const r = stage.getBoundingClientRect();
  preview = { z0: state.zoom, ox: clientX - r.left, oy: clientY - r.top, cx0: clientX, cy0: clientY, s: 1, tx: 0, ty: 0 };
  stage.style.transformOrigin = `${preview.ox}px ${preview.oy}px`;
}
function showPreview() {
  const p = preview;
  const max = 64 / p.z0, min = 0.05 / p.z0;
  p.s = Math.min(max, Math.max(min, p.s));
  stage.style.transform = `translate(${p.tx}px, ${p.ty}px) scale(${p.s})`;
}
function commitPreview() {
  const p = preview;
  preview = null;
  if (!p) return;
  if (Math.abs(p.s - 1) < 0.01) {
    stage.style.transform = '';
    area.scrollLeft -= p.tx; area.scrollTop -= p.ty;
    return;
  }
  // Page point that was under the gesture's centre, and where that centre is now.
  zoomTo(p.z0 * p.s, p.ox / p.z0, p.oy / p.z0, p.cx0 + p.tx, p.cy0 + p.ty);
}

function startPinch() {
  if (drag) { // the first finger started a tool action: drop it
    if (drag.kind === 'pick') { state.pending = null; renderMarks(); }
    if (drag.kind === 'zoomrect') $('zoom-rect').hidden = true;
    if (drag.kind === 'cmpmove') hooks.compare.dragEnd(0, 0, false);
    drag = null;
    area.classList.remove('panning');
  }
  const [a, b] = [...pointers.values()];
  pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  beginPreview(pinch.mx, pinch.my);
}
function movePinch() {
  const [a, b] = [...pointers.values()];
  if (!a || !b) return;
  preview.s = Math.hypot(a.x - b.x, a.y - b.y) / pinch.d0;
  preview.tx = (a.x + b.x) / 2 - pinch.mx;
  preview.ty = (a.y + b.y) / 2 - pinch.my;
  showPreview();
}
function endPinch() {
  pinch = null;
  pointers.clear();
  commitPreview();
}

let wheelTimer = null;
area.addEventListener('wheel', (e) => {
  if (!state.plates || !(e.ctrlKey || e.metaKey)) return; // plain scrolling stays native
  e.preventDefault();
  if (!preview) beginPreview(e.clientX, e.clientY);
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  preview.s *= Math.exp(-dy * 0.01);
  showPreview();
  clearTimeout(wheelTimer);
  wheelTimer = setTimeout(commitPreview, 160);
}, { passive: false });

// Safari (Mac trackpad, iPad with keyboard): native pinch gesture events.
area.addEventListener('gesturestart', (e) => e.preventDefault());

// Zoom-out cursor while Ctrl or Option is held in the magnifier.
window.addEventListener('keydown', updateCursor);
window.addEventListener('keyup', updateCursor);

updateCursor();
