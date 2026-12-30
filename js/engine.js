// Talks to the MuPDF worker (js/mupdf-worker.js): every call returns a promise.

import { setStatus } from './util.js';

const worker = new Worker(new URL('./mupdf-worker.js', import.meta.url), { type: 'module' });
const pending = new Map();
let nextId = 1;
let markReady;
export const ready = new Promise((res) => { markReady = res; });

worker.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'ready') { markReady(); setStatus('Ready. Open a PDF.'); return; }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.type === 'error') p.reject(new Error(msg.message));
  else p.resolve(msg);
};
worker.onerror = (e) => setStatus(`MuPDF failed to load: ${e.message || 'see console'}`);

export function call(msg, transfer = []) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer);
  });
}
