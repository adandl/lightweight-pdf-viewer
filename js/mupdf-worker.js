// MuPDF render worker for the viewer (index.html).
// Runs the WASM build in vendor/mupdf off the main thread and returns raw
// separation pixmaps: C, M, Y, K, spot1 … spotN, one byte per channel.

import * as mupdf from '../vendor/mupdf/mupdf.js';

// Two documents can be open: the reference ('ref', the one shown) and an
// optional second PDF to compare it with ('cmp').
const docs = { ref: null, cmp: null };
let doc = null; // the reference document; layers always apply to it

// Illustrator files saved with "Create PDF Compatible File" are PDFs inside
// (usually starting with %PDF, sometimes after a PostScript/EPS header).
// Returns the bytes from the PDF header on, or throws a helpful error.
function pdfBytes(buffer) {
  const bytes = new Uint8Array(buffer);
  const sig = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
  const limit = Math.min(bytes.length - sig.length, 4 * 1024 * 1024);
  for (let i = 0; i <= limit; i++) {
    if (bytes[i] === 0x25 && sig.every((c, k) => bytes[i + k] === c)) return i === 0 ? bytes : bytes.subarray(i);
  }
  throw new Error('No PDF inside this file. For Illustrator (.ai) files, save them with “Create PDF Compatible File” turned on.');
}

function open(buffer, key = 'ref') {
  if (docs[key]) { docs[key].destroy(); docs[key] = null; }
  const d = mupdf.Document.openDocument(pdfBytes(buffer), 'application/pdf');
  if (!(d instanceof mupdf.PDFDocument)) { d.destroy(); throw new Error('Not a PDF file'); }
  docs[key] = d;
  if (key === 'ref') { doc = d; return { pages: d.countPages(), layers: listLayers() }; }
  return { pages: d.countPages(), layers: [] };
}

function close(key) {
  if (docs[key]) { docs[key].destroy(); docs[key] = null; }
  if (key === 'ref') doc = null;
  return {};
}

// Optional content groups. Visibility set here applies to both the View and
// Print usage; Print additionally hides OCGs whose /Usage /Print is OFF.
function listLayers() {
  const out = [];
  const n = doc.countLayers();
  for (let i = 0; i < n; i++) out.push({ index: i, name: doc.getLayerName(i), visible: doc.isLayerVisible(i) });
  return out;
}

function setLayers(changes) {
  for (const { index, visible } of changes) doc.setLayerVisible(index, visible);
  return { layers: listLayers() };
}

const BOXES = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'];

// Page boxes in the same coordinate space as the render (points, origin top-left
// of the page after /Rotate). MuPDF substitutes the CropBox for missing boxes,
// so only boxes that are really in the page dictionary are reported.
function pageBoxes(page) {
  const obj = page.getObject();
  const boxes = {};
  for (const name of BOXES) {
    let present = name === 'MediaBox' || name === 'CropBox';
    if (!present) {
      const v = obj.get(name);
      present = v && !v.isNull();
    }
    if (present) boxes[name] = page.getBounds(name);
  }
  return boxes;
}

// `clip` (optional): [x0, y0, x1, y1] in points from the top-left of `box`.
// Only that part of the page is rendered (used for the sharp detail view at
// high zoom). The page's ArtBox is set to the clip for the render and restored
// afterwards; the document itself is never saved.
function render({ page: pageNo, scale, usage, box, doc: key = 'ref', clip = null }) {
  const t0 = performance.now();
  const d = docs[key];
  if (!d) throw new Error('No document');
  if (pageNo < 1 || pageNo > d.countPages()) throw new Error(`Page ${pageNo} does not exist`);
  const page = d.loadPage(pageNo - 1);
  const bounds = page.getBounds(box);
  let pix;
  if (clip) {
    const obj = page.getObject();
    const orig = obj.get('ArtBox');
    const keep = orig && !orig.isNull() ? orig : null;
    try {
      page.setPageBox('ArtBox', [bounds[0] + clip[0], bounds[1] + clip[1], bounds[0] + clip[2], bounds[1] + clip[3]]);
      pix = page.toSeparationsPixmap(mupdf.Matrix.scale(scale, scale), usage, 'ArtBox');
    } finally {
      if (keep) obj.put('ArtBox', keep); else obj.delete('ArtBox');
    }
  } else {
    pix = page.toSeparationsPixmap(mupdf.Matrix.scale(scale, scale), usage, box);
  }
  const W = pix.getWidth(), H = pix.getHeight();
  const n = pix.getNumberOfComponents();
  const stride = pix.getStride();
  const src = pix.getPixels();

  // Copy out of WASM memory (it can move or be reused) into a tightly packed buffer.
  const data = new Uint8Array(W * H * n);
  const row = W * n;
  for (let y = 0; y < H; y++) data.set(src.subarray(y * stride, y * stride + row), y * row);

  const seps = pix.getSeparations();
  // Where the raster starts, in points from the top-left of `box`.
  const origin = [pix.getX() / scale - bounds[0], pix.getY() / scale - bounds[1]];
  const overprint = clip ? null : page.usesOverprint();
  const boxes = clip ? null : pageBoxes(page);
  pix.destroy();
  page.destroy();
  return { W, H, n, data, seps, overprint, bounds, boxes, origin, ms: Math.round(performance.now() - t0) };
}

self.onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'open') {
      self.postMessage({ type: 'opened', id: msg.id, ...open(msg.buffer, msg.doc) });
    } else if (msg.type === 'close') {
      self.postMessage({ type: 'closed', id: msg.id, ...close(msg.doc) });
    } else if (msg.type === 'layers') {
      self.postMessage({ type: 'layers', id: msg.id, ...setLayers(msg.changes) });
    } else if (msg.type === 'render') {
      const r = render(msg);
      self.postMessage({ type: 'rendered', id: msg.id, ...r }, [r.data.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
  }
};

self.postMessage({ type: 'ready' });
