// Compare the reference PDF with a second PDF or with TIFF separations from a RIP.
//
// Both sides are turned into "ink planes" at the same analysis resolution
// (one byte per pixel, 0 = no ink … 255 = 100 %), aligned on the reference
// page, optionally smoothed (to even out halftone dots) and compared plate by
// plate. A pixel counts as different when the ink of any compared plate
// differs by more than the threshold.

import { spectrum, correlate, pow2, tick } from './align.js';

const $ = (id) => document.getElementById(id);

const PROCESS_ALIASES = [
  ['Cyan', ['c', 'cyan', 'cyaan', 'process cyan']],
  ['Magenta', ['m', 'magenta', 'process magenta']],
  ['Yellow', ['y', 'yellow', 'gelb', 'jaune', 'giallo', 'process yellow']],
  ['Black', ['k', 'black', 'schwarz', 'key', 'noir', 'nero', 'process black']],
];
const PROCESS_RGB = {
  Cyan: [0, 158 / 255, 224 / 255], Magenta: [226 / 255, 0, 122 / 255],
  Yellow: [1, 237 / 255, 0], Black: [35 / 255, 31 / 255, 32 / 255],
};
const MAX_PIXELS = 12e6;   // analysis raster limit (keeps memory sane for big sheets)
const CELL = 8;            // grid cell (analysis px) used to group differences into areas
const SKIP = '-';          // mapping value: don't compare this plate
const EMPTY = '';          // mapping value: compare with an empty plate (missing in the other file)

const norm = (s) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const squash = (s) => norm(s).replace(/ /g, '');

// Process ink a channel name stands for, if any ("Job_C.tif" → Cyan).
function processOf(name) {
  const n = norm(name);
  const tokens = n.split(' ');
  const last = tokens[tokens.length - 1];
  for (const [canon, aliases] of PROCESS_ALIASES) {
    if (aliases.includes(n)) return canon;
    if (aliases.includes(last)) return canon;
    if (aliases.some((a) => a.length > 1 && tokens.includes(a))) return canon;
  }
  return null;
}

// How well a comparison channel name matches a reference ink (0 = not at all).
function matchScore(chanName, inkName) {
  if (!chanName) return 0;
  const a = squash(chanName), b = squash(inkName);
  if (!a || !b) return 0;
  if (a === b) return 100;
  if (PROCESS_RGB[inkName]) return processOf(chanName) === inkName ? 90 : 0;
  // Spot colours: the channel name contains the ink name ("Job_PANTONE 185 C").
  if (a.endsWith(b)) return 85 + Math.min(b.length, 15);
  if (a.includes(b)) return 75 + Math.min(b.length, 15);
  if (b.length > 3 && a.length > 3 && b.includes(a)) return 50;
  return 0;
}

const baseName = (n) => n.replace(/\.[^.]+$/, '');
const mm2pt = (v) => v * 72 / 25.4;

export function createCompare(app) {
  // app: { call, state, setStatus, redraw, refreshProbe, pct, css }
  const cmp = {
    active: false,
    kind: null,           // 'pdf' | 'tiff'
    label: '',
    pdfPages: 0,
    tiffFiles: [],        // [{ name, size, ifds }]
    pagesAre: 'seps',     // TIFF IFDs are separations of one page, or pages
    invert: false,
    dpi: 150,
    threshold: 10,        // %
    smooth: 0,            // box blur radius in analysis px
    ignore: 0,            // ignore differences thinner than 2·ignore+1 px (morphological opening)
    offX: 0, offY: 0,     // mm, moves the comparison file
    rot: 0,               // degrees clockwise, rotates the comparison file about its centre
    cmpBoxes: null,       // comparison PDF: { boxes, bounds } of the current page
    dragging: false,      // moving the comparison file by hand (preview)
    fit: 'size',          // 'size' (real size from dpi / page box) | 'page' (scale to the reference page)
    view: 'ref',          // which side is shown
    showDiff: true,
    mapping: new Map(),   // reference ink name → channel key | EMPTY | SKIP
    manual: new Set(),    // reference inks whose mapping the user chose
    extras: new Map(),    // channel key → bool (channels only in the comparison file)
    // computed
    ref: null,            // { W, H, n, data, s }
    chans: [],            // [{ key, name, W, H, ptW, ptH, data, rgb }]
    aligned: new Map(),   // key → Uint8Array(W*H) on the reference raster
    blurred: new Map(),   // cache: 'A:<c>' / 'B:<key>' → blurred plane
    result: null,         // { mask, perPlate: Map, regions, diffPixels }
    regionIdx: -1,
    effDpi: 150,
    busy: 0,
    note: '',
  };

  // ── TIFF worker ───────────────────────────────────────────────────────────
  let tiffWorker = null;
  const tPending = new Map();
  let tNext = 1;
  function tcall(msg, onProgress) {
    if (!tiffWorker) {
      tiffWorker = new Worker(new URL('./tiff-worker.js', import.meta.url), { type: 'module' });
      tiffWorker.onmessage = (e) => {
        const m = e.data;
        const p = tPending.get(m.id);
        if (!p) return;
        if (m.type === 'progress') { p.onProgress?.(m.fraction); return; }
        tPending.delete(m.id);
        if (m.type === 'error') p.reject(new Error(m.message)); else p.resolve(m);
      };
    }
    const id = tNext++;
    return new Promise((resolve, reject) => {
      tPending.set(id, { resolve, reject, onProgress });
      tiffWorker.postMessage({ ...msg, id });
    });
  }

  // Errors go to the status bar and, so they are not missed, to the panel and a toast.
  const fail = (msg) => { app.setStatus(msg); app.error?.(msg); };

  // ── Loading ───────────────────────────────────────────────────────────────
  async function load(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    if (!app.state.pages) { fail('Open the reference PDF first, then the file(s) to compare.'); return; }
    // Illustrator .ai files with an embedded PDF count as PDFs.
    const isPdf = (f) => /\.(pdf|ai)$/i.test(f.name) || f.type === 'application/pdf' || f.type === 'application/illustrator';
    const isTiff = (f) => /\.tiff?$/i.test(f.name) || f.type === 'image/tiff';
    const pdfs = files.filter(isPdf), tiffs = files.filter(isTiff);
    try {
      await close(false);
      if (pdfs.length) {
        if (pdfs.length > 1 || tiffs.length) app.setStatus('Comparing with the first PDF only.');
        const f = pdfs[0];
        app.setStatus(`Loading ${f.name} for comparison…`);
        app.busy?.(`Loading ${f.name}…`);
        const buffer = await f.arrayBuffer();
        const r = await app.call({ type: 'open', doc: 'cmp', buffer }, [buffer]);
        cmp.kind = 'pdf';
        cmp.pdfPages = r.pages;
        cmp.label = f.name;
        cmp.smooth = 0;
        cmp.ignore = 0;
      } else if (tiffs.length) {
        app.setStatus(`Reading ${tiffs.length} TIFF file${tiffs.length > 1 ? 's' : ''}…`);
        app.busy?.(`Reading ${tiffs.length} TIFF file${tiffs.length > 1 ? 's' : ''}…`);
        const r = await tcall({ type: 'open', files: tiffs });
        cmp.kind = 'tiff';
        cmp.tiffFiles = r.files;
        cmp.label = tiffs.length === 1 ? tiffs[0].name : `${tiffs.length} TIFF files`;
        // Several images per file: CMYK/multichannel images are usually pages,
        // grayscale images usually one separation each.
        const multi = r.files.filter((f) => usable(f).length > 1);
        cmp.pagesAre = multi.length && multi.every((f) => usable(f).every((d) => d.channels.length > 1)) ? 'pages' : 'seps';
        // RIP output: even out halftone dots and ignore sub-pixel edge shifts.
        cmp.smooth = r.files.some((f) => f.ifds.some((d) => d.bps === 1)) ? 1 : 0;
        cmp.ignore = 1;
        const problems = r.files.flatMap((f) => f.ifds.filter((d) => d.problem && !d.reduced).map((d) => `${f.name}: ${d.problem}`));
        cmp.note = problems.length ? `Skipped: ${problems.join('; ')}` : '';
      } else {
        fail(`Can’t compare ${files.map((f) => f.name).join(', ')}: choose a PDF, .ai or TIFF file(s).`);
        return;
      }
      // The user's saved defaults win over the automatic choice.
      const d = app.defaults?.();
      if (d) for (const k of ['threshold', 'smooth', 'ignore', 'dpi', 'fit']) if (d[k] != null) cmp[k] = d[k];
      cmp.active = true;
      cmp.rot = 0; cmp.offX = 0; cmp.offY = 0;
      setAlignMsg('');
      cmp.mapping = new Map();
      cmp.manual = new Set();
      cmp.extras = new Map();
      cmp._tiffKey = null;
      cmp.view = 'ref';
      $('mu-compare').hidden = false;
      $('mu-cmp-empty').hidden = true;
      $('mu-swap-group').hidden = false;
      app.onActive?.(true);
      syncControls();
      await refresh();
    } catch (err) {
      fail(`Compare error: ${err.message}`);
    }
  }

  const usable = (f) => f.ifds.filter((d) => !d.reduced && !d.problem);

  async function close(redraw = true) {
    stopBlink();
    if (cmp.kind === 'pdf') { try { await app.call({ type: 'close', doc: 'cmp' }); } catch { /* ignore */ } }
    if (cmp.kind === 'tiff') { try { await tcall({ type: 'close' }); } catch { /* ignore */ } }
    Object.assign(cmp, {
      active: false, kind: null, label: '', ref: null, chans: [], result: null, regionIdx: -1, note: '',
    });
    cmp.aligned = new Map();
    cmp.blurred = new Map();
    if (redraw) {
      $('mu-compare').hidden = true;
      $('mu-cmp-empty').hidden = false;
      $('mu-swap-group').hidden = true;
      app.onActive?.(false);
      $('mu-side-badge').hidden = true;
      $('mu-cmp-detail').hidden = true;
      cmp._detail = null; cmp._detailKey = null;
      drawOverlay();
      drawRegions();
      app.redraw();
    }
  }

  // ── Rendering both sides at the analysis resolution ──────────────────────
  let refreshToken = 0;
  async function refresh() {
    if (!cmp.active || !app.state.bounds) return;
    const token = ++refreshToken;
    const [x0, y0, x1, y1] = app.state.bounds;
    const wPt = x1 - x0, hPt = y1 - y0;
    // Limit the raster size for big sheets.
    const maxDpi = Math.floor(72 * Math.sqrt(MAX_PIXELS / (wPt * hPt)));
    cmp.effDpi = Math.max(18, Math.min(cmp.dpi, maxDpi));
    const s = cmp.effDpi / 72;
    cmp.busy++;
    showBusy();
    try {
      app.setStatus('Comparing…');
      const r = await app.call({ type: 'render', page: app.state.page, scale: s, usage: app.state.usage, box: 'CropBox' });
      if (token !== refreshToken) return;
      cmp.ref = { W: r.W, H: r.H, n: r.n, data: r.data, s, wPt, hPt };
      cmp.chans = await loadChannels(s, token);
      if (token !== refreshToken) return;
      autoMap();
      align();
      compare();
      app.setStatus(statusText());
    } catch (err) {
      if (token === refreshToken) {
        cmp.ref = null; cmp.chans = []; cmp.result = null;
        fail(`Compare error: ${err.message}`);
      }
    } finally {
      cmp.busy--;
      if (token === refreshToken) { buildPanel(); drawOverlay(); drawRegions(); app.redraw(); app.refreshProbe(); }
    }
  }

  async function loadChannels(s, token) {
    if (cmp.kind === 'pdf') {
      if (app.state.page > cmp.pdfPages) throw new Error(`${cmp.label} has no page ${app.state.page}`);
      const r = await app.call({ type: 'render', doc: 'cmp', page: app.state.page, scale: s, usage: 'View', box: 'CropBox' });
      const names = ['Cyan', 'Magenta', 'Yellow', 'Black', ...r.seps.map((x) => x.name)];
      const rgbs = [...['Cyan', 'Magenta', 'Yellow', 'Black'].map((n) => PROCESS_RGB[n]), ...r.seps.map((x) => x.rgb)];
      const ptW = r.bounds[2] - r.bounds[0], ptH = r.bounds[3] - r.bounds[1];
      cmp.cmpBoxes = { boxes: r.boxes, bounds: r.bounds };
      return names.map((name, c) => {
        const data = new Uint8Array(r.W * r.H);
        for (let i = 0, p = c; i < data.length; i++, p += r.n) data[i] = r.data[p];
        // px per pt is exactly s; ptW/ptH are the box size so centring is exact.
        return { key: `pdf:${name}`, name, W: r.W, H: r.H, ptW, ptH, rx: s, ry: s, data, rgb: rgbs[c], ch: c };
      });
    }
    // TIFF: which IFDs belong to this page?
    const items = [];
    const meta = [];
    cmp.tiffFiles.forEach((f, fi) => {
      const list = usable(f);
      const chosen = cmp.pagesAre === 'pages' ? (list[app.state.page - 1] ? [list[app.state.page - 1]] : []) : list;
      chosen.forEach((d, j) => {
        const dpiX = d.xdpi || 72, dpiY = d.ydpi || d.xdpi || 72;
        const ptW = d.width / dpiX * 72, ptH = d.height / dpiY * 72;
        const outW = Math.max(1, Math.min(d.width, Math.round(ptW * s)));
        const outH = Math.max(1, Math.min(d.height, Math.round(ptH * s)));
        items.push({ file: fi, ifd: d.index, outW, outH, invert: cmp.invert });
        meta.push({ f, fi, d, j, ptW, ptH, count: chosen.length });
      });
    });
    if (!items.length) throw new Error(`The TIFF files have no image for page ${app.state.page}`);
    const key = JSON.stringify([items, cmp.pagesAre]);
    if (cmp._tiffKey === key && cmp._tiffChans) return cmp._tiffChans;
    const r = await tcall({ type: 'decode', items }, (p) => {
      if (token === refreshToken) app.setStatus(`Reading TIFF… ${Math.round(p * 100)} %`);
    });
    const out = [];
    r.items.forEach((it, k) => {
      const { f, fi, d, j, ptW, ptH, count } = meta[k];
      d.channels.forEach((ch, c) => {
        let name = ch.name;
        if (!name || d.channels.length === 1) {
          // One channel per image: the image name, else the file name.
          name = ch.name || baseName(f.name) + (count > 1 && !d.pageName ? ` #${j + 1}` : '');
        }
        const keyId = cmp.pagesAre === 'pages' ? `tif:${fi}:${c}` : `tif:${fi}:${d.index}:${c}`;
        out.push({
          key: keyId, name, W: it.W, H: it.H, ptW, ptH, data: it.planes[c], rgb: null, bits: d.bps, dpi: d.xdpi,
          fi, ifd: d.index, ch: c, nativeW: d.width, nativeH: d.height,
        });
      });
      if (it.warnings?.length) cmp.note = `${f.name}: ${it.warnings.join(', ')}`;
    });
    cmp._tiffKey = key;
    cmp._tiffChans = out;
    return out;
  }

  // ── Mapping ───────────────────────────────────────────────────────────────
  // Maps reference inks to comparison channels by name. Choices the user made
  // in the panel are kept as long as that channel exists.
  function autoMap() {
    const inks = app.state.inks;
    const keys = new Set(cmp.chans.map((c) => c.key));
    for (const [ink, key] of [...cmp.mapping]) {
      if (!cmp.manual.has(ink) || (key !== EMPTY && key !== SKIP && !keys.has(key))) {
        cmp.mapping.delete(ink);
        cmp.manual.delete(ink);
      }
    }
    const taken = new Set([...cmp.mapping.values()]);
    const candidates = [];
    for (const ink of inks) {
      if (cmp.mapping.has(ink.name)) continue;
      for (const ch of cmp.chans) {
        if (taken.has(ch.key)) continue;
        const sc = matchScore(ch.name, ink.name);
        if (sc) candidates.push([sc, ink.name, ch.key]);
      }
    }
    candidates.sort((a, b) => b[0] - a[0]);
    for (const [, ink, key] of candidates) {
      if (cmp.mapping.has(ink) || taken.has(key)) continue;
      cmp.mapping.set(ink, key);
      taken.add(key);
    }
    for (const ink of inks) if (!cmp.mapping.has(ink.name)) cmp.mapping.set(ink.name, EMPTY);
    for (const ch of cmp.chans) if (!cmp.extras.has(ch.key)) cmp.extras.set(ch.key, true);
  }

  const mappedKeys = () => new Set([...cmp.mapping.values()].filter((k) => k !== EMPTY && k !== SKIP));

  // ── Alignment on the reference raster ─────────────────────────────────────
  // Where a comparison channel sits on the reference page. Reference pt =
  // refCentre + offset + k · R(rot) · (channel pt − channel centre), with
  // k ≠ 1 only with "fit to page". p overrides rot / offX / offY (auto-align).
  function xform(ch, p = cmp) {
    const refW = cmp.ref.wPt, refH = cmp.ref.hPt;
    const a = (p.rot || 0) * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
    const bw = Math.abs(cos) * ch.ptW + Math.abs(sin) * ch.ptH, bh = Math.abs(sin) * ch.ptW + Math.abs(cos) * ch.ptH;
    const k = cmp.fit === 'page' ? Math.min(refW / bw, refH / bh) : 1;
    const cxR = refW / 2 + mm2pt(p.offX), cyR = refH / 2 + mm2pt(p.offY);
    const cxC = ch.ptW / 2, cyC = ch.ptH / 2;
    return {
      k, cos, sin, cxR, cyR, cxC, cyC,
      // reference pt → channel pt
      toCh: (x, y) => {
        const dx = (x - cxR) / k, dy = (y - cyR) / k;
        return [cos * dx + sin * dy + cxC, -sin * dx + cos * dy + cyC];
      },
      // channel pt → reference pt
      toRef: (x, y) => {
        const dx = x - cxC, dy = y - cyC;
        return [cxR + k * (cos * dx - sin * dy), cyR + k * (sin * dx + cos * dy)];
      },
    };
  }
  const rotated = () => Math.abs(cmp.rot % 360) > 1e-6;

  // Without rotation: reference pt = ox + k · channel pt.
  function placement(ch) {
    const t = xform(ch);
    return { k: t.k, ox: t.cxR - t.k * t.cxC, oy: t.cyR - t.k * t.cyC };
  }

  function align() {
    cmp.aligned = new Map();
    cmp.blurred = new Map();
    const { W, H, s } = cmp.ref;
    for (const ch of cmp.chans) {
      const rx = ch.rx || ch.W / ch.ptW, ry = ch.ry || ch.H / ch.ptH; // channel px per pt
      const out = new Uint8Array(W * H);
      if (!rotated()) {
        const { k, ox, oy } = placement(ch);
        const xmap = new Int32Array(W), ymap = new Int32Array(H);
        for (let x = 0; x < W; x++) {
          const bx = Math.floor(((x + 0.5) / s - ox) / k * rx);
          xmap[x] = bx >= 0 && bx < ch.W ? bx : -1;
        }
        for (let y = 0; y < H; y++) {
          const by = Math.floor(((y + 0.5) / s - oy) / k * ry);
          ymap[y] = by >= 0 && by < ch.H ? by * ch.W : -1;
        }
        for (let y = 0; y < H; y++) {
          const row = ymap[y];
          if (row < 0) continue;
          const o = y * W;
          for (let x = 0; x < W; x++) { const bx = xmap[x]; if (bx >= 0) out[o + x] = ch.data[row + bx]; }
        }
      } else {
        // Rotated: walk each row along the (affine) source line.
        const t = xform(ch);
        const [x0, y0] = t.toCh(0.5 / s, 0);
        const [x1, y1] = t.toCh(1.5 / s, 0);
        const ddx = (x1 - x0) * rx, ddy = (y1 - y0) * ry;
        for (let y = 0; y < H; y++) {
          let [cx, cy] = t.toCh(0.5 / s, (y + 0.5) / s);
          cx *= rx; cy *= ry;
          const o = y * W;
          for (let x = 0; x < W; x++, cx += ddx, cy += ddy) {
            const bx = Math.floor(cx), by = Math.floor(cy);
            if (bx >= 0 && by >= 0 && bx < ch.W && by < ch.H) out[o + x] = ch.data[by * ch.W + bx];
          }
        }
      }
      cmp.aligned.set(ch.key, out);
    }
  }

  // ── Auto-align ────────────────────────────────────────────────────────────
  // Total ink of the reference on a grid of g cells per pt.
  function refInk(g) {
    const { W, H, n, data, s, wPt, hPt } = cmp.ref;
    const gw = Math.max(8, Math.ceil(wPt * g)), gh = Math.max(8, Math.ceil(hPt * g));
    const sum = new Float32Array(gw * gh), cnt = new Float32Array(gw * gh);
    const f = g / s;
    for (let y = 0; y < H; y++) {
      const row = Math.min(gh - 1, Math.floor((y + 0.5) * f)) * gw;
      for (let x = 0, i = y * W * n; x < W; x++) {
        let t = 0;
        for (let c = 0; c < n; c++, i++) t += data[i];
        const cell = row + Math.min(gw - 1, Math.floor((x + 0.5) * f));
        sum[cell] += t; cnt[cell]++;
      }
    }
    for (let i = 0; i < sum.length; i++) sum[i] = cnt[i] ? sum[i] / cnt[i] / 255 : 0;
    return { img: sum, gw, gh };
  }
  // Total ink of the comparison file on the same grid, placed with p.
  function cmpInk(g, gw, gh, p) {
    const img = new Float32Array(gw * gh);
    const subs = [0.25, 0.75];
    for (const ch of cmp.chans) {
      const t = xform(ch, p);
      const rx = ch.rx || ch.W / ch.ptW, ry = ch.ry || ch.H / ch.ptH;
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          let v = 0;
          for (const sy of subs) for (const sx of subs) {
            const [cx, cy] = t.toCh((x + sx) / g, (y + sy) / g);
            const bx = Math.floor(cx * rx), by = Math.floor(cy * ry);
            if (bx >= 0 && by >= 0 && bx < ch.W && by < ch.H) v += ch.data[by * ch.W + bx];
          }
          img[y * gw + x] += v / (4 * 255);
        }
      }
    }
    return img;
  }

  // Finds rotation (90° steps, then fine) and offset from the page content.
  async function autoAlign() {
    if (!cmp.ref || !cmp.chans.length) return null;
    const { wPt, hPt } = cmp.ref;
    const report = (m) => { app.setStatus(m); setAlignMsg(m, true); };
    report('Aligning… finding the rotation');
    await tick();
    // Coarse: about 200 cells on the long side.
    const g1 = 200 / Math.max(wPt, hPt);
    const R1 = refInk(g1);
    const n1 = pow2(Math.max(R1.gw, R1.gh) * 1.5);
    const A1 = spectrum(R1.img, R1.gw, R1.gh, n1);
    const cellMm = 25.4 / 72 / g1;
    const tryAt = (rot, offX, offY) => {
      const B = spectrum(cmpInk(g1, R1.gw, R1.gh, { rot, offX, offY }), R1.gw, R1.gh, n1);
      const c = correlate(A1, B);
      return { rot, offX: offX + c.dx * cellMm, offY: offY + c.dy * cellMm, peak: c.peak };
    };
    let best = null;
    for (const rot of [0, 90, 180, 270]) {
      const r = tryAt(rot, 0, 0);
      if (!best || r.peak > best.peak) best = r;
      await tick();
    }
    report('Aligning… fine angle');
    for (const [span, step] of [[2, 0.5], [0.4, 0.1]]) {
      const base = best;
      for (let a = -span; a <= span + 1e-9; a += step) {
        if (Math.abs(a) < 1e-9) continue;
        const r = tryAt(base.rot + a, base.offX, base.offY);
        if (r.peak > best.peak) best = r;
      }
      await tick();
    }
    // Fine: about 800 cells on the long side, but no finer than the analysis raster.
    report('Aligning… fine position');
    await tick();
    const g2 = Math.min(cmp.ref.s, 800 / Math.max(wPt, hPt));
    const R2 = refInk(g2);
    const n2 = pow2(Math.max(R2.gw, R2.gh) * 1.15);
    const A2 = spectrum(R2.img, R2.gw, R2.gh, n2);
    const B2 = spectrum(cmpInk(g2, R2.gw, R2.gh, best), R2.gw, R2.gh, n2);
    const c2 = correlate(A2, B2);
    const mmPerCell = 25.4 / 72 / g2;
    if (Math.abs(c2.dx * mmPerCell) < 3 && Math.abs(c2.dy * mmPerCell) < 3) {
      best = { ...best, offX: best.offX + c2.dx * mmPerCell, offY: best.offY + c2.dy * mmPerCell };
    }
    best.rot = ((best.rot % 360) + 360) % 360;
    return best;
  }

  // Comparison PDF: put its TrimBox centre on the reference TrimBox centre.
  function trimAlignment() {
    const rb = app.state.boxes, rbo = app.state.bounds, cb = cmp.cmpBoxes;
    if (cmp.kind !== 'pdf' || !cb || !rb?.TrimBox || !cb.boxes?.TrimBox || !cmp.chans.length) return null;
    const rt = rb.TrimBox, ct = cb.boxes.TrimBox;
    const refC = [(rt[0] + rt[2]) / 2 - rbo[0], (rt[1] + rt[3]) / 2 - rbo[1]];
    const chC = [(ct[0] + ct[2]) / 2 - cb.bounds[0], (ct[1] + ct[3]) / 2 - cb.bounds[1]];
    // Trim boxes of different orientation: turn the comparison by 90°.
    const refLand = rt[2] - rt[0] > rt[3] - rt[1], cmpLand = ct[2] - ct[0] > ct[3] - ct[1];
    let rot = Math.round(cmp.rot / 90) * 90;
    if (refLand !== cmpLand && rot % 180 === 0) rot += 90;
    if (refLand === cmpLand && rot % 180 !== 0) rot -= 90;
    rot = ((rot % 360) + 360) % 360;
    const t = xform(cmp.chans[0], { rot, offX: 0, offY: 0 });
    const [x, y] = t.toRef(chC[0], chC[1]);
    const pt2mm = 25.4 / 72;
    return { rot, offX: (refC[0] - x) * pt2mm, offY: (refC[1] - y) * pt2mm };
  }

  function setAlignment(a) {
    cmp.rot = Math.round((((a.rot % 360) + 360) % 360) * 100) / 100;
    cmp.offX = Math.round(a.offX * 100) / 100;
    cmp.offY = Math.round(a.offY * 100) / 100;
    syncAlignControls();
    if (cmp.ref) { align(); recompute(false); drawCmpView(); updateDetail(); }
  }

  function setAlignMsg(text, busy = false) {
    const el = $('cmp-align-msg');
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('busy', busy);
    el.classList.remove('warn');
  }

  async function runAuto() {
    if (!cmp.ref) return;
    $('cmp-auto').disabled = true;
    try {
      const a = await autoAlign();
      if (!a) return;
      setAlignment(a);
      const sure = a.peak > 0.04;
      setAlignMsg(sure
        ? `Aligned: moved ${fmtMm(a.offX)} / ${fmtMm(a.offY)} mm, rotated ${fmtDeg(a.rot)}.`
        : `Best guess (low certainty): ${fmtMm(a.offX)} / ${fmtMm(a.offY)} mm, ${fmtDeg(a.rot)}. Please check and adjust by hand.`, true);
      $('cmp-align-msg').classList.toggle('warn', !sure);
    } catch (err) {
      setAlignMsg(`Auto-align failed: ${err.message}`);
    } finally {
      $('cmp-auto').disabled = false;
    }
  }
  const fmtMm = (v) => (v >= 0 ? '+' : '') + v.toFixed(2);
  const fmtDeg = (v) => { const d = v > 180 ? v - 360 : v; return `${Number.isInteger(d) ? d : d.toFixed(2)}°`; };

  function syncAlignControls() {
    $('mu-cmp-offx').value = cmp.offX;
    $('mu-cmp-offy').value = cmp.offY;
    const base = ((Math.round(cmp.rot / 90) * 90) % 360 + 360) % 360;
    let fine = cmp.rot - base;
    if (fine > 180) fine -= 360;
    if (fine < -180) fine += 360;
    document.querySelectorAll('#cmp-rot90 button').forEach((b) => b.classList.toggle('on', Number(b.dataset.rot) === base));
    $('cmp-rot-fine').value = fine.toFixed(2);
    $('cmp-rot-fine-val').value = fine.toFixed(2);
    const trimOk = cmp.kind === 'pdf' && !!app.state.boxes?.TrimBox && !!cmp.cmpBoxes?.boxes?.TrimBox;
    $('cmp-trim').disabled = !trimOk;
    $('cmp-trim').title = trimOk
      ? 'Put the comparison file’s TrimBox on the reference TrimBox'
      : 'Needs two PDFs (or .ai files) that both have a TrimBox';
  }
  const rotBase = () => ((Math.round(cmp.rot / 90) * 90) % 360 + 360) % 360;

  // Manual moving by dragging the page: preview with a CSS transform of the
  // comparison layer, apply on release.
  function dragStart() {
    if (!cmp.ref) return false;
    cmp.dragging = true;
    stopBlink();
    drawCmpView();
    $('mu-cmp-canvas').classList.add('dragging');
    $('mu-diff').hidden = true;
    $('mu-diff-regions').style.display = 'none';
    $('mu-cmp-detail').hidden = true;
    return true;
  }
  function dragMove(dx, dy) {
    $('mu-cmp-canvas').style.transform = `translate(${dx}px, ${dy}px)`;
  }
  function dragEnd(dx, dy, apply) {
    cmp.dragging = false;
    const c = $('mu-cmp-canvas');
    c.style.transform = '';
    c.classList.remove('dragging');
    $('mu-diff-regions').style.display = '';
    const z = app.state.zoom, pt2mm = 25.4 / 72;
    if (apply && (dx || dy)) setAlignment({ rot: cmp.rot, offX: cmp.offX + dx / z * pt2mm, offY: cmp.offY + dy / z * pt2mm });
    else { drawOverlay(); drawRegions(); }
  }
  function nudge(dxMm, dyMm) {
    if (!cmp.ref) return;
    setAlignment({ rot: cmp.rot, offX: cmp.offX + dxMm, offY: cmp.offY + dyMm });
  }
  const nudgeStep = () => Number($('cmp-step').value) || 0.1;

  // ── Detail at high zoom ───────────────────────────────────────────────────
  // When the comparison file is shown zoomed in further than the analysis
  // raster allows, the visible part is decoded again at up to full resolution
  // (TIFF: single halftone dots, drawn as sharp pixels).
  let detailToken = 0;
  async function updateDetail() {
    const el = $('mu-cmp-detail');
    const token = ++detailToken;
    const screen = window.devicePixelRatio || 1;
    const zoom = app.state.zoom;
    const S = zoom * screen; // device px per reference pt
    // (With rotation the analysis raster is shown; no sharper detail.)
    if (!cmp.active || cmp.view !== 'cmp' || !cmp.ref || S <= cmp.ref.s * 1.3 || rotated()) { el.hidden = true; return; }
    const V = app.visibleRect(0.05);
    if (!V) { el.hidden = true; return; }
    const key = JSON.stringify([V, zoom, cmp.offX, cmp.offY, cmp.rot, cmp.fit, cmp.invert, cmp.pagesAre, app.state.page, cmp.label]);
    if (cmp._detailKey === key && cmp._detail) { paintDetail(); return; }
    const visible = cmp.chans.filter(chanVisible);
    const planes = new Map(); // key → { data, W, H, start: [x, y] channel pt, q: px per channel pt }
    try {
      if (cmp.kind === 'pdf' && visible.length) {
        const { k, ox, oy } = placement(visible[0]);
        const ch0 = visible[0];
        const clip = [Math.max(0, (V[0] - ox) / k), Math.max(0, (V[1] - oy) / k), Math.min(ch0.ptW, (V[2] - ox) / k), Math.min(ch0.ptH, (V[3] - oy) / k)];
        if (clip[2] > clip[0] && clip[3] > clip[1]) {
          const q = Math.min(S * k, 64);
          const r = await app.call({ type: 'render', doc: 'cmp', page: app.state.page, scale: q, usage: 'View', box: 'CropBox', clip });
          if (token !== detailToken) return;
          for (const ch of visible) {
            const data = new Uint8Array(r.W * r.H);
            for (let i = 0, p = ch.ch; i < data.length; i++, p += r.n) data[i] = r.data[p];
            planes.set(ch.key, { data, W: r.W, H: r.H, start: r.origin, q });
          }
        }
      } else if (cmp.kind === 'tiff') {
        // One request per TIFF image; all channels of an image share its placement.
        const groups = new Map();
        for (const ch of visible) {
          const g = `${ch.fi}:${ch.ifd}`;
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g).push(ch);
        }
        const items = [], meta = [];
        for (const chs of groups.values()) {
          const ch = chs[0];
          const { k, ox, oy } = placement(ch);
          const rxN = ch.nativeW / ch.ptW, ryN = ch.nativeH / ch.ptH;
          const sx0 = Math.max(0, Math.floor((V[0] - ox) / k * rxN)), sy0 = Math.max(0, Math.floor((V[1] - oy) / k * ryN));
          const sx1 = Math.min(ch.nativeW, Math.ceil((V[2] - ox) / k * rxN)), sy1 = Math.min(ch.nativeH, Math.ceil((V[3] - oy) / k * ryN));
          if (sx1 <= sx0 || sy1 <= sy0) continue;
          let f = Math.min(1, (S * k) / rxN); // never more pixels than the TIFF has
          const cap = Math.sqrt(16e6 / ((sx1 - sx0) * (sy1 - sy0)));
          if (f > cap) f = cap;
          const outW = Math.max(1, Math.round((sx1 - sx0) * f)), outH = Math.max(1, Math.round((sy1 - sy0) * f));
          items.push({ file: ch.fi, ifd: ch.ifd, outW, outH, invert: cmp.invert, region: [sx0, sy0, sx1, sy1] });
          meta.push({ chs, sx0, sy0, rxN, ryN, qx: outW / (sx1 - sx0) * rxN, qy: outH / (sy1 - sy0) * ryN });
        }
        if (items.length) {
          app.setStatus('Loading TIFF detail…');
          const r = await tcall({ type: 'decode', items });
          if (token !== detailToken) return;
          r.items.forEach((it, i) => {
            const m = meta[i];
            for (const ch of m.chs) {
              planes.set(ch.key, { data: it.planes[ch.ch], W: it.W, H: it.H, start: [m.sx0 / m.rxN, m.sy0 / m.ryN], q: m.qx, qy: m.qy });
            }
          });
          app.setStatus(statusText());
        }
      }
    } catch (err) {
      if (token === detailToken) app.setStatus(`Detail error: ${err.message}`);
      return;
    }
    cmp._detailKey = key;
    cmp._detail = { V, S, zoom, planes };
    paintDetail();
  }

  function paintDetail() {
    const el = $('mu-cmp-detail');
    const det = cmp._detail;
    if (!det || cmp.view !== 'cmp') { el.hidden = true; return; }
    const { V, S, zoom, planes } = det;
    const DW = Math.max(1, Math.ceil((V[2] - V[0]) * S)), DH = Math.max(1, Math.ceil((V[3] - V[1]) * S));
    const N = DW * DH;
    const r = new Float32Array(N).fill(1), g = new Float32Array(N).fill(1), b = new Float32Array(N).fill(1);
    for (const ch of cmp.chans) {
      const pl = planes.get(ch.key);
      if (!pl || !chanVisible(ch)) continue;
      const { k, ox, oy } = placement(ch);
      const qy = pl.qy || pl.q;
      const xmap = new Int32Array(DW), ymap = new Int32Array(DH);
      for (let x = 0; x < DW; x++) {
        const px = Math.floor((((V[0] + (x + 0.5) / S) - ox) / k - pl.start[0]) * pl.q);
        xmap[x] = px >= 0 && px < pl.W ? px : -1;
      }
      for (let y = 0; y < DH; y++) {
        const py = Math.floor((((V[1] + (y + 0.5) / S) - oy) / k - pl.start[1]) * qy);
        ymap[y] = py >= 0 && py < pl.H ? py * pl.W : -1;
      }
      const rgb = chanColour(ch);
      const kr = 1 - rgb[0], kg = 1 - rgb[1], kb = 1 - rgb[2];
      const data = pl.data;
      for (let y = 0; y < DH; y++) {
        const row = ymap[y];
        if (row < 0) continue;
        const o = y * DW;
        for (let x = 0; x < DW; x++) {
          const px = xmap[x];
          if (px < 0) continue;
          const t = data[row + px];
          if (!t) continue;
          const f = t / 255, i = o + x;
          r[i] *= 1 - f * kr; g[i] *= 1 - f * kg; b[i] *= 1 - f * kb;
        }
      }
    }
    el.width = DW; el.height = DH;
    const ctx = el.getContext('2d');
    const img = ctx.createImageData(DW, DH);
    const out = img.data;
    for (let i = 0, p = 0; i < N; i++, p += 4) { out[p] = r[i] * 255; out[p + 1] = g[i] * 255; out[p + 2] = b[i] * 255; out[p + 3] = 255; }
    ctx.putImageData(img, 0, 0);
    const screen = window.devicePixelRatio || 1;
    Object.assign(el.style, {
      left: `${V[0] * zoom}px`, top: `${V[1] * zoom}px`, width: `${DW / screen}px`, height: `${DH / screen}px`,
    });
    el.hidden = false;
  }

  // ── Smoothing ─────────────────────────────────────────────────────────────
  function boxBlur(src, W, H, r) {
    if (!r) return src;
    const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
    const win = 2 * r + 1;
    for (let y = 0; y < H; y++) {
      const o = y * W;
      let sum = 0;
      for (let x = -r; x <= r; x++) sum += src[o + Math.min(W - 1, Math.max(0, x))];
      for (let x = 0; x < W; x++) {
        tmp[o + x] = Math.round(sum / win);
        sum += src[o + Math.min(W - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < W; x++) {
      let sum = 0;
      for (let y = -r; y <= r; y++) sum += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
      for (let y = 0; y < H; y++) {
        out[y * W + x] = Math.round(sum / win);
        sum += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
      }
    }
    return out;
  }

  function refPlane(c) {
    const key = `A:${c}:${cmp.smooth}`;
    if (!cmp.blurred.has(key)) {
      const { W, H, n, data } = cmp.ref;
      const p = new Uint8Array(W * H);
      for (let i = 0, q = c; i < p.length; i++, q += n) p[i] = data[q];
      cmp.blurred.set(key, boxBlur(p, W, H, cmp.smooth));
    }
    return cmp.blurred.get(key);
  }
  function cmpPlane(chKey) {
    const key = `B:${chKey}:${cmp.smooth}`;
    if (!cmp.blurred.has(key)) {
      const { W, H } = cmp.ref;
      cmp.blurred.set(key, boxBlur(cmp.aligned.get(chKey), W, H, cmp.smooth));
    }
    return cmp.blurred.get(key);
  }

  // ── Comparison ────────────────────────────────────────────────────────────
  // Plates that take part: visible reference inks that are not set to "skip",
  // plus channels that only exist in the comparison file (if ticked).
  function pairs() {
    const out = [];
    const nRef = Math.min(app.state.inks.length, cmp.ref.n);
    for (let c = 0; c < nRef; c++) {
      const ink = app.state.inks[c];
      const key = cmp.mapping.get(ink.name);
      if (!ink.enabled || key === SKIP || key === undefined) continue;
      out.push({ id: ink.name, a: c, b: key === EMPTY ? null : key });
    }
    const used = mappedKeys();
    for (const ch of cmp.chans) {
      if (used.has(ch.key) || !cmp.extras.get(ch.key)) continue;
      out.push({ id: ch.key, a: null, b: ch.key });
    }
    return out;
  }

  function compare() {
    const { W, H } = cmp.ref;
    const N = W * H;
    const thr = Math.round(cmp.threshold * 2.55);
    const mask = new Uint8Array(N);      // 0 same, 1 more ink in reference, 2 more ink in comparison
    const best = new Uint8Array(N);      // largest |difference| so far
    const list = pairs().map((p) => ({
      ...p, A: p.a == null ? null : refPlane(p.a), B: p.b == null ? null : cmpPlane(p.b),
    }));
    for (const { A, B } of list) {
      for (let i = 0; i < N; i++) {
        const d = (B ? B[i] : 0) - (A ? A[i] : 0);
        const ad = d < 0 ? -d : d;
        if (ad > thr && ad > best[i]) { best[i] = ad; mask[i] = d < 0 ? 1 : 2; }
      }
    }
    if (cmp.ignore) {
      const keep = opening(mask, W, H, cmp.ignore);
      for (let i = 0; i < N; i++) if (!keep[i]) mask[i] = 0;
    }
    // Per plate: share of the page that differs (only where the pixel is kept).
    const perPlate = new Map();
    for (const { id, A, B } of list) {
      let count = 0, maxD = 0;
      for (let i = 0; i < N; i++) {
        if (!mask[i]) continue;
        const d = (B ? B[i] : 0) - (A ? A[i] : 0);
        const ad = d < 0 ? -d : d;
        if (ad > thr) { count++; if (ad > maxD) maxD = ad; }
      }
      perPlate.set(id, { count, share: count / N, max: maxD / 255 });
    }
    let diffPixels = 0;
    for (let i = 0; i < N; i++) if (mask[i]) diffPixels++;
    cmp.result = { mask, perPlate, regions: findRegions(mask, W, H), diffPixels };
    if (cmp.regionIdx >= cmp.result.regions.length) cmp.regionIdx = -1;
  }

  // Morphological opening with a (2r+1)² square: removes differences that are
  // thinner than that (anti-aliased edges, sub-pixel shifts) and keeps the shape
  // of everything bigger.
  function opening(mask, W, H, r) {
    const boxCount = (src) => { // number of set pixels in the square around each pixel
      const tmp = new Uint16Array(W * H), out = new Uint16Array(W * H);
      for (let y = 0; y < H; y++) {
        const o = y * W;
        let sum = 0;
        for (let x = 0; x <= r && x < W; x++) sum += src[o + x] ? 1 : 0;
        for (let x = 0; x < W; x++) {
          tmp[o + x] = sum;
          if (x + r + 1 < W && src[o + x + r + 1]) sum++;
          if (x - r >= 0 && src[o + x - r]) sum--;
        }
      }
      for (let x = 0; x < W; x++) {
        let sum = 0;
        for (let y = 0; y <= r && y < H; y++) sum += tmp[y * W + x];
        for (let y = 0; y < H; y++) {
          out[y * W + x] = sum;
          if (y + r + 1 < H) sum += tmp[(y + r + 1) * W + x];
          if (y - r >= 0) sum -= tmp[(y - r) * W + x];
        }
      }
      return out;
    };
    const full = (2 * r + 1) * (2 * r + 1);
    const c1 = boxCount(mask);
    const eroded = new Uint8Array(W * H);
    for (let i = 0; i < eroded.length; i++) eroded[i] = c1[i] === full ? 1 : 0;
    const c2 = boxCount(eroded);
    const keep = new Uint8Array(W * H);
    for (let i = 0; i < keep.length; i++) keep[i] = c2[i] > 0 ? 1 : 0;
    return keep;
  }

  // Groups differing pixels into areas (connected grid cells) for navigation.
  function findRegions(mask, W, H) {
    const gw = Math.ceil(W / CELL), gh = Math.ceil(H / CELL);
    const grid = new Uint8Array(gw * gh);
    for (let y = 0; y < H; y++) {
      const gy = (y / CELL) | 0, o = y * W;
      for (let x = 0; x < W; x++) if (mask[o + x]) grid[gy * gw + ((x / CELL) | 0)] = 1;
    }
    const regions = [];
    const stack = [];
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] !== 1) continue;
      let minX = gw, minY = gh, maxX = 0, maxY = 0, cells = 0;
      grid[i] = 2; stack.push(i);
      while (stack.length) {
        const j = stack.pop();
        const cx = j % gw, cy = (j / gw) | 0;
        cells++;
        if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
        // 8 neighbours plus one cell gap, so nearby specks form one area.
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const k = ny * gw + nx;
          if (grid[k] === 1) { grid[k] = 2; stack.push(k); }
        }
      }
      regions.push({
        x0: minX * CELL, y0: minY * CELL,
        x1: Math.min(W, (maxX + 1) * CELL), y1: Math.min(H, (maxY + 1) * CELL), cells,
      });
    }
    // Reading order: top to bottom, left to right (in bands of ~1 cm).
    const band = cmp.ref.s * 28;
    regions.sort((a, b) => Math.floor(a.y0 / band) - Math.floor(b.y0 / band) || a.x0 - b.x0);
    return regions;
  }

  // ── Drawing ───────────────────────────────────────────────────────────────
  // The comparison file in the same ink colours as the reference.
  function chanColour(ch) {
    for (const [ink, key] of cmp.mapping) {
      if (key === ch.key) {
        const i = app.state.inks.find((x) => x.name === ink);
        if (i) return app.state.soloGrey && i.enabled && app.state.inks.filter((x) => x.enabled).length === 1 ? [0, 0, 0] : i.rgb;
      }
    }
    if (ch.rgb) return ch.rgb;
    const p = processOf(ch.name);
    return p ? PROCESS_RGB[p] : [0.45, 0.45, 0.45];
  }

  function chanVisible(ch) {
    for (const [ink, key] of cmp.mapping) {
      if (key === ch.key) return !!app.state.inks.find((x) => x.name === ink)?.enabled;
    }
    return cmp.extras.get(ch.key) !== false;
  }

  function drawCmpView() {
    const canvas = $('mu-cmp-canvas');
    if (!cmp.active || !(cmp.view === 'cmp' || cmp.dragging) || !cmp.ref) { canvas.hidden = true; return; }
    const { W, H } = cmp.ref;
    canvas.width = W; canvas.height = H;
    canvas.hidden = false;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(W, H);
    const r = new Float32Array(W * H).fill(1), g = new Float32Array(W * H).fill(1), b = new Float32Array(W * H).fill(1);
    for (const ch of cmp.chans) {
      if (!chanVisible(ch)) continue;
      const rgb = chanColour(ch);
      const plane = cmp.aligned.get(ch.key);
      const kr = 1 - rgb[0], kg = 1 - rgb[1], kb = 1 - rgb[2];
      for (let i = 0; i < plane.length; i++) {
        const t = plane[i];
        if (!t) continue;
        const f = t / 255;
        r[i] *= 1 - f * kr; g[i] *= 1 - f * kg; b[i] *= 1 - f * kb;
      }
    }
    const out = img.data;
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      out[p] = r[i] * 255; out[p + 1] = g[i] * 255; out[p + 2] = b[i] * 255; out[p + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }

  function drawOverlay() {
    const canvas = $('mu-diff');
    drawCmpView();
    if (!cmp.active || !cmp.showDiff || !cmp.result || blinkTimer) { canvas.hidden = true; return; }
    const { W, H } = cmp.ref;
    canvas.width = W; canvas.height = H;
    canvas.hidden = false;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(W, H);
    const out = img.data, mask = cmp.result.mask;
    for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
      const m = mask[i];
      if (m === 1) { out[p] = 230; out[p + 1] = 0; out[p + 2] = 90; out[p + 3] = 255; }
      else if (m === 2) { out[p] = 0; out[p + 1] = 140; out[p + 2] = 255; out[p + 3] = 255; }
      else { out[p] = 255; out[p + 1] = 255; out[p + 2] = 255; out[p + 3] = 120; } // dim the rest
    }
    ctx.putImageData(img, 0, 0);
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function drawRegions() {
    const svg = $('mu-diff-regions');
    svg.textContent = '';
    if (!cmp.active || !cmp.showDiff || !cmp.result) return;
    const z = app.state.zoom / cmp.ref.s;
    cmp.result.regions.forEach((rg, i) => {
      const pad = 5;
      const el = document.createElementNS(SVG_NS, 'rect');
      el.setAttribute('x', (rg.x0 * z - pad).toFixed(1));
      el.setAttribute('y', (rg.y0 * z - pad).toFixed(1));
      el.setAttribute('width', ((rg.x1 - rg.x0) * z + 2 * pad).toFixed(1));
      el.setAttribute('height', ((rg.y1 - rg.y0) * z + 2 * pad).toFixed(1));
      el.setAttribute('class', i === cmp.regionIdx ? 'mu-region mu-region-current' : 'mu-region');
      svg.append(el);
    });
  }

  function gotoRegion(dir) {
    const regions = cmp.result?.regions;
    if (!regions?.length) return;
    cmp.regionIdx = cmp.regionIdx < 0 ? (dir > 0 ? 0 : regions.length - 1)
      : (cmp.regionIdx + dir + regions.length) % regions.length;
    const rg = regions[cmp.regionIdx];
    drawRegions();
    updateNav();
    // Scroll the area so the region is in the middle.
    const area = $('area'), stage = $('stage');
    const z = app.state.zoom / cmp.ref.s;
    const cx = stage.offsetLeft + (rg.x0 + rg.x1) / 2 * z;
    const cy = stage.offsetTop + (rg.y0 + rg.y1) / 2 * z;
    area.scrollTo({ left: cx - area.clientWidth / 2, top: cy - area.clientHeight / 2, behavior: 'smooth' });
  }

  // ── Panel ─────────────────────────────────────────────────────────────────
  function statusText() {
    if (!cmp.result) return '';
    const n = cmp.result.regions.length;
    const dpi = cmp.effDpi < cmp.dpi ? ` · ${cmp.effDpi} dpi (reduced for page size)` : '';
    return `Compare: ${n ? `${n} area${n > 1 ? 's' : ''} differ` : 'no differences'} above ${cmp.threshold} %${dpi}`;
  }

  function updateNav() {
    const n = cmp.result?.regions.length || 0;
    $('mu-cmp-summary').textContent = !cmp.result ? (cmp.busy ? 'Comparing…' : '')
      : n ? `${n} area${n > 1 ? 's' : ''} with differences${cmp.regionIdx >= 0 ? ` · ${cmp.regionIdx + 1}/${n}` : ''}`
        : `No differences above ${cmp.threshold} %`;
    $('mu-cmp-summary').classList.toggle('mu-ok', !!cmp.result && !n);
    $('mu-cmp-prev').disabled = !n;
    $('mu-cmp-next').disabled = !n;
  }

  function showBusy() { $('mu-cmp-summary').textContent = 'Comparing…'; }

  function option(value, text, selected) {
    const o = document.createElement('option');
    o.value = value; o.textContent = text; o.selected = selected;
    return o;
  }

  function buildPanel() {
    syncAlignControls();
    $('mu-cmp-file').textContent = cmp.label;
    $('mu-cmp-file').title = cmp.label;
    $('mu-cmp-note').textContent = cmp.note;
    $('mu-cmp-note').hidden = !cmp.note;
    const multiIfd = cmp.kind === 'tiff' && cmp.tiffFiles.some((f) => usable(f).length > 1);
    $('mu-cmp-pages-row').hidden = !multiIfd;
    $('mu-cmp-invert-row').hidden = cmp.kind !== 'tiff';
    $('mu-cmp-seps-hint').hidden = !(cmp.kind === 'tiff' && cmp.pagesAre === 'seps');
    updateNav();

    const list = $('mu-cmp-map');
    list.textContent = '';
    const per = cmp.result?.perPlate || new Map();
    const used = mappedKeys();
    for (const ink of app.state.inks) {
      const li = document.createElement('li');
      if (!ink.enabled) li.classList.add('mu-off');
      const sw = document.createElement('span');
      sw.className = 'mu-swatch';
      sw.style.background = app.css(ink.rgb);
      const name = document.createElement('span');
      name.className = 'mu-name';
      name.textContent = ink.name;
      name.title = ink.enabled ? ink.name : `${ink.name} is hidden and not compared`;
      const sel = document.createElement('select');
      sel.title = `Plate in ${cmp.label} to compare ${ink.name} with`;
      const cur = cmp.mapping.get(ink.name);
      for (const ch of cmp.chans) {
        sel.append(option(ch.key, ch.name, cur === ch.key));
      }
      sel.append(option(EMPTY, '(missing – compare with empty)', cur === EMPTY));
      sel.append(option(SKIP, '(don’t compare)', cur === SKIP));
      sel.addEventListener('change', () => {
        // A channel can only be used once: free it where it was used before.
        for (const [other, k] of cmp.mapping) {
          if (other !== ink.name && k === sel.value && k !== EMPTY && k !== SKIP) { cmp.mapping.set(other, EMPTY); cmp.manual.add(other); }
        }
        cmp.mapping.set(ink.name, sel.value);
        cmp.manual.add(ink.name);
        recompute(true);
      });
      const val = document.createElement('span');
      val.className = 'mu-val';
      const r = per.get(ink.name);
      setResult(val, r, ink.enabled && cur !== SKIP);
      li.append(sw, name, sel, val);
      list.append(li);
    }
    // Channels that exist only in the comparison file.
    const extra = cmp.chans.filter((ch) => !used.has(ch.key));
    $('mu-cmp-extra-head').hidden = !extra.length;
    const xl = $('mu-cmp-extra');
    xl.textContent = '';
    for (const ch of extra) {
      const li = document.createElement('li');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = cmp.extras.get(ch.key) !== false;
      cb.title = 'Compare this plate (against no ink in the reference)';
      cb.addEventListener('change', () => { cmp.extras.set(ch.key, cb.checked); recompute(false); });
      const sw = document.createElement('span');
      sw.className = 'mu-swatch';
      sw.style.background = app.css(chanColour(ch));
      const name = document.createElement('span');
      name.className = 'mu-name';
      name.textContent = ch.name;
      name.title = `${ch.name}: only in ${cmp.label}`;
      const val = document.createElement('span');
      val.className = 'mu-val';
      setResult(val, per.get(ch.key), cb.checked);
      const label = document.createElement('label');
      label.append(cb, sw, name);
      li.append(label, val);
      xl.append(li);
    }
  }

  function setResult(el, r, compared) {
    if (!compared) { el.textContent = '–'; el.title = 'Not compared'; return; }
    if (!r) { el.textContent = ''; return; }
    el.textContent = r.count ? app.pct(Math.max(r.share, 0.001)) : '✓';
    el.title = r.count ? `${app.pct(r.share)} of the page differs, up to ${Math.round(r.max * 100)} %` : 'No difference';
    el.classList.toggle('mu-diff-val', !!r.count);
    el.classList.toggle('mu-ok', !r.count);
  }

  function recompute(remap) {
    if (!cmp.ref) return;
    if (remap) cmp.blurred.forEach((_, k) => { if (k.startsWith('B:')) cmp.blurred.delete(k); });
    compare();
    buildPanel();
    drawOverlay();
    drawRegions();
    app.setStatus(statusText());
    if (cmp.view === 'cmp') updateDetail();
  }

  function syncControls() {
    $('mu-cmp-threshold').value = cmp.threshold;
    $('mu-cmp-threshold-val').textContent = `${cmp.threshold} %`;
    $('mu-cmp-smooth').value = String(cmp.smooth);
    $('mu-cmp-ignore').value = String(cmp.ignore);
    $('mu-cmp-smooth')._segSync?.();
    $('mu-cmp-ignore')._segSync?.();
    $('mu-cmp-dpi').value = String(cmp.dpi);
    $('mu-cmp-fit').value = cmp.fit;
    syncAlignControls();
    $('mu-cmp-pages').value = cmp.pagesAre;
    $('mu-cmp-invert').checked = cmp.invert;
    $('mu-cmp-diff').checked = cmp.showDiff;
    setView(cmp.view, false);
  }

  // Short names for the two sides: "PDF" and "TIFF" (or "PDF 2").
  const sideName = (v) => (v === 'ref' ? 'PDF' : cmp.kind === 'tiff' ? 'TIFF' : 'PDF 2');

  function setView(v, redraw = true) {
    cmp.view = v;
    $('mu-cmp-view-ref').classList.toggle('on', v === 'ref');
    $('mu-cmp-view-cmp').classList.toggle('on', v === 'cmp');
    $('mu-cmp-view-ref').textContent = `Reference ${sideName('ref')}`;
    $('mu-cmp-view-cmp').textContent = sideName('cmp');
    const badge = $('mu-side-badge');
    badge.hidden = !cmp.active;
    badge.textContent = v === 'ref' ? `${sideName('ref')} · reference` : `${sideName('cmp')} · ${cmp.label}`;
    badge.classList.toggle('mu-badge-cmp', v === 'cmp');
    if (redraw) { drawCmpView(); if (v === 'cmp') updateDetail(); else $('mu-cmp-detail').hidden = true; }
  }

  // Blink: switch sides automatically; difference marks are hidden meanwhile.
  let blinkTimer = null;
  function startBlink() {
    if (blinkTimer || !cmp.active) return;
    blinkTimer = setInterval(() => setView(cmp.view === 'ref' ? 'cmp' : 'ref'), 700);
    $('mu-blink').classList.add('on');
    $('mu-diff').hidden = true;
    $('mu-diff-regions').style.display = 'none';
  }
  function stopBlink() {
    if (!blinkTimer) return;
    clearInterval(blinkTimer);
    blinkTimer = null;
    $('mu-blink').classList.remove('on');
    $('mu-diff-regions').style.display = '';
    drawOverlay();
  }
  function toggle() { stopBlink(); setView(cmp.view === 'ref' ? 'cmp' : 'ref'); }

  // ── Events ────────────────────────────────────────────────────────────────
  $('cmp-auto').addEventListener('click', runAuto);
  $('cmp-trim').addEventListener('click', () => {
    const a = trimAlignment();
    if (!a) { setAlignMsg('Both files need a TrimBox for this.'); return; }
    setAlignment(a);
    setAlignMsg(`Trim boxes matched: ${fmtMm(a.offX)} / ${fmtMm(a.offY)} mm, ${fmtDeg(a.rot)}.`, true);
  });
  $('cmp-reset').addEventListener('click', () => { setAlignment({ rot: 0, offX: 0, offY: 0 }); setAlignMsg(''); });
  document.querySelectorAll('#cmp-rot90 button').forEach((b) => b.addEventListener('click', () => {
    setAlignment({ rot: Number(b.dataset.rot) + (Number($('cmp-rot-fine').value) || 0), offX: cmp.offX, offY: cmp.offY });
  }));
  const fineRot = (v) => setAlignment({ rot: rotBase() + Math.max(-45, Math.min(45, Number(v) || 0)), offX: cmp.offX, offY: cmp.offY });
  $('cmp-rot-fine').addEventListener('input', (e) => { $('cmp-rot-fine-val').value = Number(e.target.value).toFixed(2); });
  $('cmp-rot-fine').addEventListener('change', (e) => fineRot(e.target.value));
  $('cmp-rot-fine-val').addEventListener('change', (e) => fineRot(e.target.value));
  document.querySelectorAll('[data-nudge]').forEach((b) => b.addEventListener('click', () => {
    const st = nudgeStep();
    const [dx, dy] = { l: [-st, 0], r: [st, 0], u: [0, -st], d: [0, st] }[b.dataset.nudge];
    nudge(dx, dy);
  }));
  $('cmp-drag').addEventListener('change', (e) => { cmp.dragMode = e.target.checked; app.onDragMode?.(cmp.dragMode); });
  $('mu-cmp-file-input').addEventListener('change', (e) => { load(e.target.files); e.target.value = ''; });
  $('mu-cmp-close').addEventListener('click', () => close(true));
  $('mu-cmp-view-ref').addEventListener('click', () => { stopBlink(); setView('ref'); });
  $('mu-cmp-view-cmp').addEventListener('click', () => { stopBlink(); setView('cmp'); });
  $('mu-blink').addEventListener('click', () => (blinkTimer ? stopBlink() : startBlink()));
  // Let X go to the viewer instead of re-pressing the last tapped button.
  ['mu-blink', 'mu-cmp-view-ref', 'mu-cmp-view-cmp'].forEach((id) => $(id).addEventListener('click', (e) => e.currentTarget.blur()));
  $('mu-cmp-diff').addEventListener('change', (e) => { cmp.showDiff = e.target.checked; drawOverlay(); drawRegions(); });
  $('mu-cmp-threshold').addEventListener('input', (e) => {
    cmp.threshold = Number(e.target.value);
    $('mu-cmp-threshold-val').textContent = `${cmp.threshold} %`;
    recompute(false);
  });
  $('mu-cmp-smooth').addEventListener('change', (e) => { cmp.smooth = Number(e.target.value); recompute(false); });
  $('mu-cmp-ignore').addEventListener('change', (e) => { cmp.ignore = Number(e.target.value); recompute(false); });
  $('mu-cmp-dpi').addEventListener('change', (e) => { cmp.dpi = Number(e.target.value); refresh(); });
  $('mu-cmp-fit').addEventListener('change', (e) => { cmp.fit = e.target.value; if (cmp.ref) { align(); recompute(false); } });
  const offset = () => {
    setAlignment({ rot: cmp.rot, offX: Number($('mu-cmp-offx').value) || 0, offY: Number($('mu-cmp-offy').value) || 0 });
  };
  $('mu-cmp-offx').addEventListener('change', offset);
  $('mu-cmp-offy').addEventListener('change', offset);
  $('mu-cmp-pages').addEventListener('change', (e) => {
    cmp.pagesAre = e.target.value;
    cmp.mapping = new Map(); cmp.manual = new Set(); cmp.extras = new Map();
    refresh();
  });
  $('mu-cmp-invert').addEventListener('change', (e) => { cmp.invert = e.target.checked; refresh(); });
  $('mu-cmp-prev').addEventListener('click', () => gotoRegion(-1));
  $('mu-cmp-next').addEventListener('click', () => gotoRegion(1));
  $('mu-cmp-remap').addEventListener('click', () => { cmp.mapping = new Map(); cmp.manual = new Set(); autoMap(); recompute(true); });

  // ── API for the viewer ────────────────────────────────────────────────────
  return {
    get active() { return cmp.active; },
    // Reference page/zoom changed.
    onPageRendered(pageChanged) {
      $('mu-cmp-detail').hidden = true;
      cmp._detail = null; cmp._detailKey = null;
      if (!cmp.active) return;
      if (pageChanged || !cmp.ref) { cmp.regionIdx = -1; refresh(); } else drawRegions();
    },
    // Plate visibility changed in the separations panel.
    onInksToggled() { if (cmp.active && cmp.ref) { recompute(false); if (cmp.view === 'cmp') updateDetail(); } },
    // Scrolled or zoomed: refresh the sharp detail of the comparison file.
    onViewChanged() { if (cmp.active) updateDetail(); },
    // Layer visibility changed: reference content changed.
    onContentChanged() { if (cmp.active) refresh(); },
    toggleView() { if (cmp.active) toggle(); },
    nextRegion(dir) { if (cmp.active) gotoRegion(dir); },
    // Ink values of the comparison file at a point (pt from the page's top-left),
    // in the order of app.state.inks; null where an ink is not mapped.
    valuesAt(ptX, ptY) {
      if (!cmp.active || !cmp.ref) return null;
      const { W, H, s } = cmp.ref;
      const x = Math.floor(ptX * s), y = Math.floor(ptY * s);
      if (x < 0 || y < 0 || x >= W || y >= H) return null;
      const i = y * W + x;
      return app.state.inks.map((ink) => {
        const key = cmp.mapping.get(ink.name);
        if (key === SKIP || key === undefined) return null;
        if (key === EMPTY) return 0;
        const p = cmp.aligned.get(key);
        return p ? p[i] / 255 : null;
      });
    },
    threshold() { return cmp.threshold / 100; },
    // Current values, for "Save as my defaults".
    currentSettings() { return { threshold: cmp.threshold, smooth: cmp.smooth, ignore: cmp.ignore, dpi: cmp.dpi, fit: cmp.fit }; },
    close: () => close(true),
    // Moving the comparison file by hand (drag on the page, or Alt + arrows).
    get dragMode() { return cmp.active && !!cmp.dragMode && !!cmp.ref; },
    dragStart, dragMove, dragEnd,
    nudge: (dx, dy) => { if (cmp.active) nudge(dx * nudgeStep(), dy * nudgeStep()); },
    load,
  };
}
