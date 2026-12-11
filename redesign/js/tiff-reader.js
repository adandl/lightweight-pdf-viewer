// Streaming TIFF reader for separation files from a RIP (1-bit, 8/16-bit
// grayscale and CMYK / multichannel TIFFs, single- or multi-page).
//
// Large 1-bit plates (2400 dpi and more) never fit into memory as full-size
// bitmaps, so this reader decodes one strip or tile row at a time, straight
// from the File, and averages every block of source pixels into a smaller
// "ink plane" (0 = no ink … 255 = 100 % ink). Averaging also turns the
// halftone dots back into tint values that can be compared with a PDF.
//
// Supported: classic TIFF and BigTIFF, strips and tiles, PlanarConfiguration
// 1 and 2, compressions None, CCITT RLE / G3 / G4, LZW, Deflate, PackBits,
// horizontal predictor. Not supported: JPEG, RGB/Lab images.

const TAG = {
  NewSubfileType: 254, ImageWidth: 256, ImageLength: 257, BitsPerSample: 258, Compression: 259,
  Photometric: 262, FillOrder: 266, DocumentName: 269, ImageDescription: 270, StripOffsets: 273,
  SamplesPerPixel: 277, RowsPerStrip: 278, StripByteCounts: 279, XResolution: 282,
  YResolution: 283, PlanarConfiguration: 284, PageName: 285, T4Options: 292, ResolutionUnit: 296,
  Predictor: 317, TileWidth: 322, TileLength: 323, TileOffsets: 324, TileByteCounts: 325,
  InkSet: 332, InkNames: 333, ExtraSamples: 338, SampleFormat: 339,
};
const COMPRESSION_NAMES = {
  1: 'none', 2: 'CCITT RLE', 3: 'CCITT G3', 4: 'CCITT G4', 5: 'LZW', 6: 'JPEG (old)', 7: 'JPEG',
  8: 'Deflate', 32946: 'Deflate', 32773: 'PackBits',
};
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8 };

// ── File access ───────────────────────────────────────────────────────────────
async function readBytes(file, off, len) {
  return new Uint8Array(await file.slice(off, off + len).arrayBuffer());
}

function getUint(dv, off, size, le) {
  if (size === 1) return dv.getUint8(off);
  if (size === 2) return dv.getUint16(off, le);
  if (size === 4) return dv.getUint32(off, le);
  const lo = dv.getUint32(off + (le ? 0 : 4), le), hi = dv.getUint32(off + (le ? 4 : 0), le);
  return hi * 2 ** 32 + lo;
}

function readValues(bytes, type, count, le) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 2) { // ASCII, possibly several NUL-separated strings
    let s = '';
    for (let i = 0; i < count; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }
  const size = TYPE_SIZE[type] || 1;
  const out = [];
  for (let i = 0; i < count; i++) {
    const o = i * size;
    if (type === 5 || type === 10) {
      const n = type === 5 ? dv.getUint32(o, le) : dv.getInt32(o, le);
      const d = type === 5 ? dv.getUint32(o + 4, le) : dv.getInt32(o + 4, le);
      out.push(d ? n / d : 0);
    } else if (type === 11) out.push(dv.getFloat32(o, le));
    else if (type === 12) out.push(dv.getFloat64(o, le));
    else if (type === 8) out.push(dv.getInt16(o, le));
    else if (type === 9) out.push(dv.getInt32(o, le));
    else if (type === 6) out.push(dv.getInt8(o));
    else out.push(getUint(dv, o, size, le));
  }
  return out;
}

// Reads all IFDs (pages) of a TIFF file. Values that live outside the IFD are
// fetched with extra small reads, so huge files are never loaded as a whole.
export async function parseTiff(file) {
  const head = await readBytes(file, 0, 16);
  const order = String.fromCharCode(head[0], head[1]);
  if (order !== 'II' && order !== 'MM') throw new Error(`${file.name} is not a TIFF file`);
  const le = order === 'II';
  const hv = new DataView(head.buffer);
  const magic = hv.getUint16(2, le);
  const big = magic === 43;
  if (magic !== 42 && !big) throw new Error(`${file.name} is not a TIFF file`);
  let ifdOff = big ? getUint(hv, 8, 8, le) : hv.getUint32(4, le);
  const cntSize = big ? 8 : 2, entSize = big ? 20 : 12, offSize = big ? 8 : 4;

  const ifds = [];
  const seen = new Set();
  while (ifdOff && !seen.has(ifdOff) && ifds.length < 1000) {
    seen.add(ifdOff);
    const cb = await readBytes(file, ifdOff, cntSize);
    const n = getUint(new DataView(cb.buffer), 0, cntSize, le);
    const block = await readBytes(file, ifdOff + cntSize, n * entSize + offSize);
    const dv = new DataView(block.buffer);
    const tags = {};
    for (let i = 0; i < n; i++) {
      const e = i * entSize;
      const tag = dv.getUint16(e, le), type = dv.getUint16(e + 2, le);
      const count = big ? getUint(dv, e + 4, 8, le) : dv.getUint32(e + 4, le);
      const size = (TYPE_SIZE[type] || 1) * count;
      const inline = size <= offSize;
      const valBytes = inline
        ? block.subarray(e + (big ? 12 : 8), e + (big ? 12 : 8) + size)
        : await readBytes(file, getUint(dv, e + (big ? 12 : 8), offSize, le), size);
      tags[tag] = readValues(valBytes, type, count, le);
    }
    ifds.push(describeIfd(tags, ifds.length, le));
    ifdOff = getUint(dv, n * entSize, offSize, le);
  }
  return { name: file.name, ifds };
}

function first(v, dflt) { return v == null ? dflt : (Array.isArray(v) ? v[0] : v); }
function str(v) { return typeof v === 'string' ? v.replace(/\0+$/, '').trim() : ''; }

function describeIfd(t, index, le) {
  const spp = first(t[TAG.SamplesPerPixel], 1);
  const bpsArr = t[TAG.BitsPerSample] || [1];
  const photometric = first(t[TAG.Photometric], 0);
  const unit = first(t[TAG.ResolutionUnit], 2);
  let xres = first(t[TAG.XResolution], 0), yres = first(t[TAG.YResolution], 0);
  if (unit === 3) { xres *= 2.54; yres *= 2.54; } // per cm → dpi
  const hasRes = unit !== 1 && xres > 0 && yres > 0;
  const tiled = t[TAG.TileWidth] != null;
  const inkNames = str(t[TAG.InkNames]) ? t[TAG.InkNames].split('\0').map((s) => s.trim()).filter(Boolean) : [];
  const info = {
    index, le, tags: t,
    width: first(t[TAG.ImageWidth], 0),
    height: first(t[TAG.ImageLength], 0),
    bps: bpsArr[0], spp, photometric,
    compression: first(t[TAG.Compression], 1),
    fillOrder: first(t[TAG.FillOrder], 1),
    planar: first(t[TAG.PlanarConfiguration], 1),
    predictor: first(t[TAG.Predictor], 1),
    t4options: first(t[TAG.T4Options], 0),
    sampleFormat: first(t[TAG.SampleFormat], 1),
    reduced: (first(t[TAG.NewSubfileType], 0) & 1) === 1,
    xdpi: hasRes ? xres : 0, ydpi: hasRes ? yres : 0,
    tiled,
    tileW: tiled ? first(t[TAG.TileWidth]) : first(t[TAG.ImageWidth], 0),
    tileH: tiled ? first(t[TAG.TileLength]) : Math.min(first(t[TAG.RowsPerStrip], 2 ** 32 - 1), first(t[TAG.ImageLength], 0)),
    offsets: t[tiled ? TAG.TileOffsets : TAG.StripOffsets] || [],
    counts: t[tiled ? TAG.TileByteCounts : TAG.StripByteCounts] || [],
    pageName: str(t[TAG.PageName]) || str(t[TAG.DocumentName]),
    description: str(t[TAG.ImageDescription]),
    inkSet: first(t[TAG.InkSet], photometric === 5 ? 1 : 0),
    inkNames,
    extraSamples: t[TAG.ExtraSamples] || [],
  };
  info.channels = channelsOf(info);
  info.problem = problemOf(info);
  return info;
}

// Names of the ink channels in sample order. Alpha samples are left out.
function channelsOf(d) {
  const out = [];
  const alpha = new Set();
  const nColor = d.photometric === 5 ? d.spp - d.extraSamples.length : 1;
  d.extraSamples.forEach((type, i) => { if (type === 1 || type === 2) alpha.add(nColor + i); });
  if (d.photometric === 5) {
    const cmyk = ['Cyan', 'Magenta', 'Yellow', 'Black'];
    let names = d.inkNames.slice();
    if (d.inkSet === 1 && names.length < d.spp) names = cmyk.concat(names);
    for (let s = 0; s < d.spp; s++) {
      if (alpha.has(s)) continue;
      out.push({ sample: s, name: names[s] || (d.inkSet === 1 && s < 4 ? cmyk[s] : `Channel ${s + 1}`) });
    }
  } else if (d.photometric === 0 || d.photometric === 1) {
    out.push({ sample: 0, name: d.inkNames[0] || d.pageName || '' });
  }
  return out;
}

function problemOf(d) {
  if (!d.width || !d.height) return 'no image data';
  if (d.spp > 64) return `${d.spp} channels are not supported`;
  if (![0, 1, 5].includes(d.photometric)) {
    return d.photometric === 2 ? 'RGB image (separations are needed)' : `unsupported colour type ${d.photometric}`;
  }
  if (![1, 8, 16].includes(d.bps)) return `${d.bps}-bit samples are not supported`;
  if (d.bps === 1 && d.spp !== 1) return '1-bit images with several channels are not supported';
  if (d.sampleFormat === 3) return 'floating-point samples are not supported';
  if (!(d.compression in COMPRESSION_NAMES) || d.compression === 6 || d.compression === 7) {
    return `compression ${COMPRESSION_NAMES[d.compression] || d.compression} is not supported`;
  }
  if ([2, 3, 4].includes(d.compression) && d.bps !== 1) return 'CCITT compression needs 1-bit images';
  if (!d.offsets.length) return 'no image data';
  return null;
}

// ── Decompression ─────────────────────────────────────────────────────────────
function unpackBits(src, outLen) {
  const out = new Uint8Array(outLen);
  let i = 0, o = 0;
  while (i < src.length && o < outLen) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) {
      const end = Math.min(i + n + 1, src.length);
      while (i < end && o < outLen) out[o++] = src[i++];
      i = end;
    } else if (n !== -128) {
      const v = src[i++];
      for (let k = 0; k < 1 - n && o < outLen; k++) out[o++] = v;
    }
  }
  return out;
}

// TIFF LZW: MSB-first codes of 9 … 12 bits with "early change".
function unLzw(src, outLen) {
  const out = new Uint8Array(outLen);
  const prefix = new Int16Array(4096), suffix = new Uint8Array(4096);
  const len = new Uint16Array(4096), firstCh = new Uint8Array(4096);
  for (let i = 0; i < 256; i++) { suffix[i] = i; firstCh[i] = i; len[i] = 1; }
  const total = src.length * 8;
  let o = 0, bitPos = 0, width = 9, next = 258, prev = -1;
  const write = (code) => { // writes the string of `code` at o
    const L = len[code];
    let c = code;
    for (let i = L - 1; i >= 0; i--) { if (o + i < outLen) out[o + i] = suffix[c]; c = prefix[c]; }
    o += L;
  };
  while (o < outLen && bitPos + width <= total) {
    let code = 0;
    for (let i = 0; i < width; i++, bitPos++) code = (code << 1) | ((src[bitPos >> 3] >> (7 - (bitPos & 7))) & 1);
    if (code === 257) break;
    if (code === 256) { width = 9; next = 258; prev = -1; continue; }
    if (prev < 0) { if (code > 255) break; write(code); prev = code; continue; }
    let fc;
    if (code < next) { write(code); fc = firstCh[code]; }
    else if (code === next) { write(prev); if (o < outLen) out[o] = firstCh[prev]; o++; fc = firstCh[prev]; }
    else break; // corrupt data
    if (next < 4096) {
      prefix[next] = prev; suffix[next] = fc; len[next] = len[prev] + 1; firstCh[next] = firstCh[prev];
      next++;
    }
    prev = code;
    if (next >= (1 << width) - 1 && width < 12) width++;
  }
  return out;
}

async function inflate(src) {
  const stream = new Blob([src]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ── CCITT (T.4 / T.6) ─────────────────────────────────────────────────────────
// Code tables from ITU-T T.4. Each entry is "code:run length".
const WHITE_CODES = (
  '00110101,000111,0111,1000,1011,1100,1110,1111,10011,10100,00111,01000,001000,000011,110100,110101,' +
  '101010,101011,0100111,0001100,0001000,0010111,0000011,0000100,0101000,0101011,0010011,0100100,0011000,00000010,00000011,00011010,' +
  '00011011,00010010,00010011,00010100,00010101,00010110,00010111,00101000,00101001,00101010,00101011,00101100,00101101,00000100,00000101,00001010,' +
  '00001011,01010010,01010011,01010100,01010101,00100100,00100101,01011000,01011001,01011010,01011011,01001010,01001011,00110010,00110011,00110100').split(',');
const BLACK_CODES = (
  '0000110111,010,11,10,011,0011,0010,00011,000101,000100,0000100,0000101,0000111,00000100,00000111,000011000,' +
  '0000010111,0000011000,0000001000,00001100111,00001101000,00001101100,00000110111,00000101000,00000010111,00000011000,000011001010,000011001011,000011001100,000011001101,000001101000,000001101001,' +
  '000001101010,000001101011,000011010010,000011010011,000011010100,000011010101,000011010110,000011010111,000001101100,000001101101,000011011010,000011011011,000001010100,000001010101,000001010110,000001010111,' +
  '000001100100,000001100101,000001010010,000001010011,000000100100,000000110111,000000111000,000000100111,000000101000,000001011000,000001011001,000000101011,000000101100,000001011010,000001100110,000001100111').split(',');
const WHITE_MAKEUP = (
  '11011,10010,010111,0110111,00110110,00110111,01100100,01100101,01101000,01100111,011001100,011001101,011010010,011010011,011010100,011010101,011010110,' +
  '011010111,011011000,011011001,011011010,011011011,010011000,010011001,010011010,011000,010011011').split(',');
const BLACK_MAKEUP = (
  '0000001111,000011001000,000011001001,000001011011,000000110011,000000110100,000000110101,0000001101100,0000001101101,0000001001010,0000001001011,0000001001100,' +
  '0000001001101,0000001110010,0000001110011,0000001110100,0000001110101,0000001110110,0000001110111,0000001010010,0000001010011,0000001010100,0000001010101,0000001011010,' +
  '0000001011011,0000001100100,0000001100101').split(',');
const EXT_MAKEUP = '00000001000,00000001100,00000001101,000000010010,000000010011,000000010100,000000010101,000000010110,000000010111,000000011100,000000011101,000000011110,000000011111'.split(',');

// 13-bit lookup tables: entry = (code length << 16) | (run length + 1).
function buildRunTable(term, makeup) {
  const tbl = new Uint32Array(1 << 13);
  const add = (code, run) => {
    const len = code.length, v = parseInt(code, 2) << (13 - len);
    for (let i = 0; i < 1 << (13 - len); i++) tbl[v | i] = (len << 16) | (run + 1);
  };
  term.forEach((c, i) => add(c, i));
  makeup.forEach((c, i) => add(c, 64 + i * 64));
  EXT_MAKEUP.forEach((c, i) => add(c, 1792 + i * 64));
  return tbl;
}
let RUN_TABLES = null;

// 2D mode codes (max 7 bits): P, H, V0, VR1-3, VL1-3, EXT.
const MODE_P = 1, MODE_H = 2, MODE_V = 3, MODE_EXT = 4;
const MODE_TABLE = (() => {
  const tbl = new Int32Array(128);
  const add = (code, mode, k = 0) => {
    const len = code.length, v = parseInt(code, 2) << (7 - len);
    for (let i = 0; i < 1 << (7 - len); i++) tbl[v | i] = (len << 16) | (mode << 8) | (k + 8);
  };
  add('1', MODE_V, 0); add('011', MODE_V, 1); add('000011', MODE_V, 2); add('0000011', MODE_V, 3);
  add('010', MODE_V, -1); add('000010', MODE_V, -2); add('0000010', MODE_V, -3);
  add('0001', MODE_P); add('001', MODE_H); add('0000001', MODE_EXT);
  return tbl;
})();

const REVERSE = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let r = 0;
    for (let b = 0; b < 8; b++) if (i & (1 << b)) r |= 1 << (7 - b);
    t[i] = r;
  }
  return t;
})();

class BitReader {
  constructor(data) { this.d = data; this.pos = 0; this.end = data.length * 8; }
  peek(n) {
    let v = 0;
    let p = this.pos;
    // Read up to 4 bytes and cut out n bits (n ≤ 24).
    const byte = p >> 3, sh = p & 7, d = this.d;
    const w = ((d[byte] | 0) << 24) | ((d[byte + 1] | 0) << 16) | ((d[byte + 2] | 0) << 8) | (d[byte + 3] | 0);
    v = (w << sh) >>> (32 - n);
    return v;
  }
  skip(n) { this.pos += n; }
  done() { return this.pos >= this.end; }
  align() { this.pos = (this.pos + 7) & ~7; }
}

function setBits(row, a, b) {
  // Sets bits [a, b) to 1 (MSB first).
  if (b <= a) return;
  let i = a >> 3;
  const last = (b - 1) >> 3;
  if (i === last) { row[i] |= (0xff >> (a & 7)) & (0xff << (7 - ((b - 1) & 7))); return; }
  row[i++] |= 0xff >> (a & 7);
  while (i < last) row[i++] = 0xff;
  row[last] |= 0xff << (7 - ((b - 1) & 7)) & 0xff;
}

// Decodes CCITT data of one strip/tile into packed rows where 1 = "black"
// run, as the TIFF spec defines it (Photometric decides what black means).
function decodeCcitt(src, width, rows, mode, t4options, fillOrder) {
  if (!RUN_TABLES) RUN_TABLES = [buildRunTable(WHITE_CODES, WHITE_MAKEUP), buildRunTable(BLACK_CODES, BLACK_MAKEUP)];
  if (fillOrder === 2) { const r = new Uint8Array(src.length); for (let i = 0; i < src.length; i++) r[i] = REVERSE[src[i]]; src = r; }
  const bpl = (width + 7) >> 3;
  const out = new Uint8Array(bpl * rows);
  const br = new BitReader(src);
  let ref = new Int32Array(width + 8), refN = 0, cur = new Int32Array(width + 8), curN = 0;
  const twoD = mode === 4 || (mode === 3 && (t4options & 1));
  let error = false;

  const readRun = (color) => {
    let total = 0;
    for (;;) {
      const e = RUN_TABLES[color][br.peek(13)];
      if (!e) { error = true; return total; }
      br.skip(e >>> 16);
      const run = (e & 0xffff) - 1;
      total += run;
      if (run < 64) return total;
    }
  };

  for (let y = 0; y < rows && !error && !br.done(); y++) {
    let rowIs2D = mode === 4;
    if (mode === 3) {
      // Skip fill bits and the EOL (000000000001), then the 1D/2D tag bit.
      let zeros = 0;
      while (!br.done() && br.peek(1) === 0 && zeros < 64) { br.skip(1); zeros++; }
      if (zeros >= 11) br.skip(1);
      else if (zeros) { br.pos -= zeros; }
      if (twoD) { rowIs2D = br.peek(1) === 0; br.skip(1); }
    } else if (mode === 2 && y > 0) br.align();
    if (mode === 4 && br.peek(12) === 1) break; // EOFB

    curN = 0;
    if (!rowIs2D) {
      let a0 = 0, color = 0;
      while (a0 < width && !error) {
        a0 += readRun(color);
        if (a0 > width) a0 = width;
        if (curN < width + 4) cur[curN++] = a0;
        color ^= 1;
      }
    } else {
      // Reference line changes, terminated by sentinels.
      ref[refN] = width; ref[refN + 1] = width; ref[refN + 2] = width;
      let a0 = -1, color = 0, p = 0;
      while (a0 < width && !error) {
        // b1: first change on the reference line right of a0 whose new colour
        // is opposite to the current colour (index parity == colour).
        while (ref[p] <= a0 && p < refN) p++;
        const bi = (p & 1) === color ? p : p + 1;
        const b1 = ref[bi], b2 = ref[bi + 1];
        const m = MODE_TABLE[br.peek(7)];
        if (!m) { error = true; break; }
        br.skip(m >>> 16);
        const kind = (m >> 8) & 0xff;
        if (kind === MODE_P) {
          a0 = b2;
        } else if (kind === MODE_H) {
          const start = a0 < 0 ? 0 : a0;
          const r1 = readRun(color), r2 = readRun(color ^ 1);
          const a1 = Math.min(width, start + r1), a2 = Math.min(width, a1 + r2);
          if (curN < width + 4) { cur[curN++] = a1; cur[curN++] = a2; }
          a0 = a2;
        } else if (kind === MODE_V) {
          const k = (m & 0xff) - 8;
          let a1 = b1 + k;
          if (a1 < (a0 < 0 ? 0 : a0)) a1 = a0 < 0 ? 0 : a0;
          if (a1 > width) a1 = width;
          if (curN < width + 4) cur[curN++] = a1;
          a0 = a1;
          color ^= 1;
        } else { error = true; break; } // extensions (uncompressed mode) are not supported
      }
    }
    // Render the black runs [c0,c1), [c2,c3) … into the output row.
    const row = out.subarray(y * bpl, (y + 1) * bpl);
    for (let i = 0; i + 1 < curN; i += 2) setBits(row, cur[i], Math.min(width, cur[i + 1]));
    if (curN & 1) setBits(row, cur[curN - 1], width);
    const t = ref; ref = cur; cur = t; refN = curN;
  }
  return { data: out, error };
}

// ── Decoding into ink planes ──────────────────────────────────────────────────
const POPCOUNT = (() => { const t = new Uint8Array(256); for (let i = 0; i < 256; i++) t[i] = (i & 1) + t[i >> 1]; return t; })();

// Averages source rows into an output plane of size outW × outH.
class Downsampler {
  constructor(srcW, srcH, outW, outH, channels) {
    this.outW = outW; this.outH = outH; this.channels = channels;
    this.colOf = new Uint32Array(srcW);
    const colCount = new Float64Array(outW);
    for (let x = 0; x < srcW; x++) { const c = Math.min(outW - 1, Math.floor(x * outW / srcW)); this.colOf[x] = c; colCount[c]++; }
    this.colCount = colCount;
    this.rowOf = (y) => Math.min(outH - 1, Math.floor(y * outH / srcH));
    this.rowsIn = new Float64Array(outH);
    for (let y = 0; y < srcH; y++) this.rowsIn[this.rowOf(y)]++;
    this.acc = Array.from({ length: channels }, () => new Float64Array(outW));
    this.planes = Array.from({ length: channels }, () => new Uint8Array(outW * outH));
    this.curRow = 0;
  }
  flushTo(ty) {
    while (this.curRow < ty) {
      const r = this.curRow;
      const n = this.rowsIn[r];
      for (let c = 0; c < this.channels; c++) {
        const acc = this.acc[c], plane = this.planes[c];
        const base = r * this.outW;
        for (let x = 0; x < this.outW; x++) {
          const cnt = this.colCount[x] * n;
          plane[base + x] = cnt ? Math.round(acc[x] / cnt) : 0;
          acc[x] = 0;
        }
      }
      this.curRow++;
    }
  }
  // 1-bit row (packed): adds 255 for every pixel whose bit equals inkBit.
  addBitRow(y, row, srcW, inkBit) {
    this.flushTo(this.rowOf(y));
    const acc = this.acc[0], colOf = this.colOf;
    const bytes = (srcW + 7) >> 3;
    const tailMask = srcW & 7 ? (0xff << (8 - (srcW & 7))) & 0xff : 0xff;
    for (let i = 0; i < bytes; i++) {
      let v = inkBit ? row[i] : ~row[i] & 0xff;
      if (i === bytes - 1) v &= tailMask;
      if (!v) continue;
      const x0 = i << 3;
      const x7 = Math.min(srcW - 1, x0 + 7);
      if (colOf[x0] === colOf[x7]) { acc[colOf[x0]] += 255 * POPCOUNT[v]; continue; }
      for (let b = 0; b < 8; b++) if (v & (0x80 >> b)) acc[colOf[x0 + b]] += 255;
    }
  }
  // 8-bit or 16-bit samples, interleaved; `map` gives the 0…255 ink value.
  addSampleRow(y, row, srcW, spp, bytesPerSample, sampleList, inkOf, le) {
    this.flushTo(this.rowOf(y));
    const colOf = this.colOf;
    for (let k = 0; k < sampleList.length; k++) {
      const s = sampleList[k], acc = this.acc[k], lut = inkOf[k];
      if (bytesPerSample === 1) {
        for (let x = 0, p = s; x < srcW; x++, p += spp) acc[colOf[x]] += lut[row[p]];
      } else {
        const hiOff = le ? 1 : 0;
        for (let x = 0, p = s * 2 + hiOff; x < srcW; x++, p += spp * 2) acc[colOf[x]] += lut[row[p]];
      }
    }
  }
  finish() { this.flushTo(this.outH); return this.planes; }
}

function undoPredictor(buf, rows, bpl, spp, bytesPerSample, le) {
  if (bytesPerSample === 1) {
    for (let y = 0; y < rows; y++) {
      const o = y * bpl;
      for (let i = spp; i < bpl; i++) buf[o + i] = (buf[o + i] + buf[o + i - spp]) & 0xff;
    }
  } else {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let y = 0; y < rows; y++) {
      const o = y * bpl;
      for (let i = spp * 2; i + 1 < bpl; i += 2) {
        dv.setUint16(o + i, (dv.getUint16(o + i, le) + dv.getUint16(o + i - spp * 2, le)) & 0xffff, le);
      }
    }
  }
}

async function decompress(d, src, tileW, tileRows, samplesInChunk, ccittRows = tileRows) {
  const bpl = d.bps === 1 ? (tileW + 7) >> 3 : tileW * samplesInChunk * (d.bps >> 3);
  const outLen = bpl * tileRows;
  let out;
  let warning = null;
  switch (d.compression) {
    case 1: out = new Uint8Array(outLen); out.set(src.subarray(0, outLen)); break;
    case 2: case 3: case 4: {
      // CCITT rows depend on the previous ones, but decoding can stop early.
      const r = decodeCcitt(src, tileW, Math.min(tileRows, ccittRows), d.compression, d.t4options, d.fillOrder);
      out = r.data;
      if (r.error) warning = 'CCITT data could not be fully decoded';
      break;
    }
    case 5: out = unLzw(src, outLen); break;
    case 8: case 32946: { const raw = await inflate(src); out = new Uint8Array(outLen); out.set(raw.subarray(0, outLen)); break; }
    case 32773: out = unpackBits(src, outLen); break;
    default: throw new Error(`Compression ${d.compression} is not supported`);
  }
  if (d.bps === 1 && d.fillOrder === 2 && d.compression !== 2 && d.compression !== 3 && d.compression !== 4) {
    out = Uint8Array.from(out, (b) => REVERSE[b]);
  }
  if (d.predictor === 2 && d.bps >= 8) undoPredictor(out, tileRows, bpl, samplesInChunk, d.bps >> 3, d.le);
  return { out, bpl, warning };
}

// Decodes one IFD into ink planes (one per channel) of size outW × outH.
// Ink value: 0 = no ink, 255 = full ink. `onProgress(fraction)` is optional.
// `region` [x0, y0, x1, y1] (image pixels) decodes only that part; the
// planes then cover the region (used to show single dots at high zoom).
export async function decodeIfd(file, d, outW, outH, { invert = false, onProgress, region = null } = {}) {
  if (d.problem) throw new Error(d.problem);
  const W = d.width, H = d.height;
  const [rx0, ry0, rx1, ry1] = region
    ? [Math.max(0, Math.floor(region[0])), Math.max(0, Math.floor(region[1])), Math.min(W, Math.ceil(region[2])), Math.min(H, Math.ceil(region[3]))]
    : [0, 0, W, H];
  if (rx1 <= rx0 || ry1 <= ry0) throw new Error('Empty region');
  const rw = rx1 - rx0, rh = ry1 - ry0;
  const shift = rx0 & 7, byte0 = rx0 >> 3;
  const tmpRow = d.bps === 1 && shift ? new Uint8Array(((rw + 7) >> 3) + 1) : null;
  const tilesX = Math.ceil(W / d.tileW), tilesY = Math.ceil(H / d.tileH);
  const tilesPerPlane = tilesX * tilesY;
  const planesInFile = d.planar === 2 && d.spp > 1 ? d.spp : 1;
  const samplesInChunk = planesInFile > 1 ? 1 : d.spp;
  const bytesPerSample = d.bps >> 3;
  const tileBpl = d.bps === 1 ? (d.tileW + 7) >> 3 : d.tileW * samplesInChunk * bytesPerSample;
  const bandBpl = d.bps === 1 ? (W + 7) >> 3 : W * samplesInChunk * bytesPerSample;
  const result = new Array(d.channels.length);
  const warnings = new Set();

  // Ink value per (top byte of a) sample. BlackIsZero: dark = ink.
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = (d.photometric === 1) !== invert ? 255 - v : v;
  // 1-bit: with WhiteIsZero (0) a set bit is black, i.e. ink.
  const inkBit = (d.photometric === 1 ? 0 : 1) ^ (invert ? 1 : 0);

  for (let plane = 0; plane < planesInFile; plane++) {
    const chanIdx = [], sampleList = [];
    d.channels.forEach((c, k) => {
      if (planesInFile > 1 && c.sample !== plane) return;
      chanIdx.push(k);
      sampleList.push(planesInFile > 1 ? 0 : c.sample);
    });
    if (!chanIdx.length) continue;
    const ds = new Downsampler(rw, rh, outW, outH, chanIdx.length);
    const luts = chanIdx.map(() => lut);
    const ty0 = Math.floor(ry0 / d.tileH), ty1 = Math.ceil(ry1 / d.tileH);
    for (let ty = ty0; ty < ty1; ty++) {
      const rows = Math.min(d.tileH, H - ty * d.tileH);
      const band = tilesX === 1 ? null : new Uint8Array(bandBpl * rows);
      let single = null;
      for (let tx = 0; tx < tilesX; tx++) {
        const idx = plane * tilesPerPlane + ty * tilesX + tx;
        const off = d.offsets[idx], cnt = d.counts[idx];
        const codedRows = d.tiled ? d.tileH : rows;
        let tile;
        if (off == null || !cnt) {
          tile = { out: new Uint8Array(tileBpl * codedRows), bpl: tileBpl };
        } else {
          const src = await readBytes(file, off, cnt);
          tile = await decompress(d, src, d.tileW, codedRows, samplesInChunk, ry1 - ty * d.tileH);
          if (tile.warning) warnings.add(tile.warning);
        }
        if (!band) { single = tile; break; }
        // Copy the tile into the band (tile widths are multiples of 16 px).
        const xByte = d.bps === 1 ? (tx * d.tileW) >> 3 : tx * d.tileW * samplesInChunk * bytesPerSample;
        const copy = Math.min(tile.bpl, bandBpl - xByte);
        for (let r = 0; r < rows; r++) band.set(tile.out.subarray(r * tile.bpl, r * tile.bpl + copy), r * bandBpl + xByte);
      }
      const buf = band || single.out;
      const bpl = band ? bandBpl : single.bpl;
      for (let r = 0; r < rows; r++) {
        const y = ty * d.tileH + r;
        if (y < ry0) continue;
        if (y >= ry1) break;
        let row = buf.subarray(r * bpl, (r + 1) * bpl);
        if (d.bps === 1) {
          if (tmpRow) { // shift the bits so the region starts at bit 0
            for (let i = 0; i < tmpRow.length; i++) {
              tmpRow[i] = ((row[byte0 + i] << shift) | ((row[byte0 + i + 1] | 0) >> (8 - shift))) & 0xff;
            }
            row = tmpRow;
          } else if (byte0) row = row.subarray(byte0);
          ds.addBitRow(y - ry0, row, rw, inkBit);
        } else {
          if (rx0) row = row.subarray(rx0 * samplesInChunk * bytesPerSample);
          ds.addSampleRow(y - ry0, row, rw, samplesInChunk, bytesPerSample, sampleList, luts, d.le);
        }
      }
      if (onProgress) onProgress((plane * (ty1 - ty0) + ty - ty0 + 1) / (planesInFile * (ty1 - ty0)));
    }
    const planes = ds.finish();
    chanIdx.forEach((k, j) => { result[k] = planes[j]; });
  }
  return { planes: result, warnings: [...warnings] };
}

export const compressionName = (c) => COMPRESSION_NAMES[c] || String(c);
