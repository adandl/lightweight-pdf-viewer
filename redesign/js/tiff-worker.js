// Worker that reads TIFF files for the compare feature (see tiff-reader.js).
// Files stay as File objects; only the strips that are needed are read.

import { parseTiff, decodeIfd, compressionName } from './tiff-reader.js';

let files = []; // [{ file, info }]

// What the page needs to know about each IFD (no tag tables or offsets).
function summary(d) {
  return {
    index: d.index, width: d.width, height: d.height, xdpi: d.xdpi, ydpi: d.ydpi,
    bps: d.bps, spp: d.spp, photometric: d.photometric, compression: compressionName(d.compression),
    channels: d.channels, problem: d.problem, reduced: d.reduced, pageName: d.pageName,
  };
}

async function open(list) {
  files = [];
  const out = [];
  for (const file of list) {
    const info = await parseTiff(file);
    files.push({ file, info });
    out.push({ name: file.name, size: file.size, ifds: info.ifds.map(summary) });
  }
  return { files: out };
}

// items: [{ file, ifd, outW, outH, invert }] → planes for every channel of each item.
async function decode(id, items) {
  const results = [];
  const transfer = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const f = files[it.file];
    const d = f.info.ifds[it.ifd];
    const r = await decodeIfd(f.file, d, it.outW, it.outH, {
      invert: it.invert,
      region: it.region || null,
      onProgress: (p) => self.postMessage({ type: 'progress', id, fraction: (i + p) / items.length }),
    });
    results.push({ file: it.file, ifd: it.ifd, W: it.outW, H: it.outH, planes: r.planes, warnings: r.warnings });
    r.planes.forEach((p) => transfer.push(p.buffer));
  }
  return { result: { items: results }, transfer };
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'open') {
      self.postMessage({ type: 'opened', id: msg.id, ...(await open(msg.files)) });
    } else if (msg.type === 'decode') {
      const { result, transfer } = await decode(msg.id, msg.items);
      self.postMessage({ type: 'decoded', id: msg.id, ...result }, transfer);
    } else if (msg.type === 'close') {
      files = [];
      self.postMessage({ type: 'closed', id: msg.id });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
  }
};
