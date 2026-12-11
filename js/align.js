// Image registration for the comparison: finds how far (and at which angle)
// the comparison file has to be moved to sit on the reference.
//
// Both sides are reduced to a coarse "total ink" image on the same grid, and
// the shift between them is found by phase correlation (FFT): the peak of the
// normalised cross-power spectrum sits at the displacement. Rotation is found
// by trying candidate angles and keeping the one with the strongest peak.

// ── 2-D FFT (radix 2, in place) ──────────────────────────────────────────────
const plans = new Map();
function plan(n) {
  if (plans.has(n)) return plans.get(n);
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n); }
  const p = { rev, cos, sin };
  plans.set(n, p);
  return p;
}

// 1-D FFT of n values at re[off + k·stride] (inverse: conjugate twiddles).
function fft1(re, im, off, stride, n, inverse, tr, ti) {
  const { rev, cos, sin } = plan(n);
  for (let i = 0; i < n; i++) { tr[rev[i]] = re[off + i * stride]; ti[rev[i]] = im[off + i * stride]; }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let j = 0; j < half; j++) {
        const wr = cos[j * step], wi = inverse ? -sin[j * step] : sin[j * step];
        const a = start + j, b = a + half;
        const xr = tr[b] * wr - ti[b] * wi, xi = tr[b] * wi + ti[b] * wr;
        tr[b] = tr[a] - xr; ti[b] = ti[a] - xi;
        tr[a] += xr; ti[a] += xi;
      }
    }
  }
  for (let i = 0; i < n; i++) { re[off + i * stride] = tr[i]; im[off + i * stride] = ti[i]; }
}

function fft2(re, im, n, inverse = false) {
  const tr = new Float64Array(n), ti = new Float64Array(n);
  for (let y = 0; y < n; y++) fft1(re, im, y * n, 1, n, inverse, tr, ti);
  for (let x = 0; x < n; x++) fft1(re, im, x, n, n, inverse, tr, ti);
}

// ── Phase correlation ────────────────────────────────────────────────────────
// Image (gw × gh floats) → spectrum on an n × n grid, mean removed and edges
// faded out (a window), so the page border does not dominate.
export function spectrum(img, gw, gh, n) {
  const re = new Float64Array(n * n), im = new Float64Array(n * n);
  let mean = 0;
  for (let i = 0; i < gw * gh; i++) mean += img[i];
  mean /= gw * gh;
  const wx = new Float64Array(gw), wy = new Float64Array(gh);
  for (let x = 0; x < gw; x++) wx[x] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (x + 0.5) / gw);
  for (let y = 0; y < gh; y++) wy[y] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (y + 0.5) / gh);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) re[y * n + x] = (img[y * gw + x] - mean) * wx[x] * wy[y];
  }
  fft2(re, im, n);
  return { re, im, n };
}

// Shift d (grid cells) so that b moved by d matches a, and the peak height
// (0…1, higher = more certain).
export function correlate(A, B) {
  const { n } = A;
  const re = new Float64Array(n * n), im = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) {
    const r = A.re[i] * B.re[i] + A.im[i] * B.im[i];
    const m = A.im[i] * B.re[i] - A.re[i] * B.im[i];
    const mag = Math.hypot(r, m) || 1;
    re[i] = r / mag; im[i] = m / mag;
  }
  fft2(re, im, n, true);
  let best = -Infinity, bi = 0;
  for (let i = 0; i < n * n; i++) if (re[i] > best) { best = re[i]; bi = i; }
  const px = bi % n, py = (bi / n) | 0;
  const at = (x, y) => re[((y + n) % n) * n + ((x + n) % n)];
  // Sub-cell position from a parabola through the peak and its neighbours.
  const sub = (l, c, r) => { const d = l - 2 * c + r; return d ? 0.5 * (l - r) / d : 0; };
  let dx = px + sub(at(px - 1, py), best, at(px + 1, py));
  let dy = py + sub(at(px, py - 1), best, at(px, py + 1));
  if (dx > n / 2) dx -= n;
  if (dy > n / 2) dy -= n;
  return { dx, dy, peak: best / (n * n) };
}

export const pow2 = (v) => 2 ** Math.ceil(Math.log2(Math.max(2, v)));
export const tick = () => new Promise((r) => setTimeout(r, 0));
