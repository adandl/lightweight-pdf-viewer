# Lightweight PDF Viewer

Client-side prepress PDF viewer. Everything runs in the browser; PDFs are never uploaded.

- `index.html`: the viewer. Renders every process and spot ink into its own plate with MuPDF
  (WebAssembly), including overprint, and composites the enabled plates.
  (`mupdf.html` only redirects there, for old links. The former PDF.js viewer was removed:
  PDF.js converts spot colours to their alternate colour space, so it cannot show real plates.)

### Using it

- Opens PDFs and Illustrator `.ai` files saved as “PDF compatible” (the embedded PDF is used),
  for viewing and on either side of a comparison.
- Toolbar: open, pages, tools (Hand H, Magnifier Z, Eyedropper D; hold Space for the hand),
  page boxes (B), zoom, Compare, keyboard shortcuts (?), settings, side panel (P).
- Side panel tabs: **Inks** (show/hide, three-state Solo: colour → greyscale “B/W” → all, coverage, “Always hide this plate”), **Layers**,
  **Measure** (densitometer, pinned samples, TAC warning) and **Compare**. On narrow screens
  (iPad portrait, phones) the panel is a bottom sheet.
- Touch: one finger does what the tool does, two fingers move and pinch-zoom in every tool.
  Mouse: ⌘/Ctrl + scroll (or trackpad pinch) zooms at the pointer.
- Settings (gear) are stored in the browser (localStorage): plates and layers that are always
  hidden (name contains a word, e.g. “Stanz” or “Varnish”), start tool and zoom, last page per
  file, TAC limit, comparison defaults.
- Compare → Alignment: Auto-align (finds rotation and offset from the page content by phase
  correlation), Match trim boxes (two PDFs), 90° steps and a fine angle, offset in mm, arrow
  pad (or Option/Alt + arrows) and “Move by dragging the page”. “Copy / Paste settings” moves them to another device.

### Code

Plain ES modules, no build step: `js/main.js` (wiring, shortcut list), `viewer.js` (rendering,
zoom, plates, samples), `tools.js` (hand, magnifier, eyedropper, pinch), `panels.js`,
`dialogs.js`, `settings.js`, `shortcuts.js`, `engine.js` (MuPDF worker), `compare.js`,
`tiff-reader.js`; styles in `css/app.css`. `design/ui-mockup.html` is the approved UI draft.

### Compare

“Compare” loads a second PDF or TIFF separations from a RIP and compares them plate by plate
with the open (reference) PDF:

- TIFF input: one 1-bit or grayscale file per separation (several can be picked at once),
  multi-page TIFFs (pages = separations or document pages) and CMYK / multichannel TIFFs
  (ink names from the `InkNames` tag). Compressions: none, CCITT G3/G4, LZW, Deflate, PackBits;
  strips or tiles, BigTIFF. Files are read strip by strip, so 2400 dpi plates do not have to fit
  into memory. Halftone dots are averaged back into tint values.
- Threshold (tone value difference), smoothing, “ignore thin lines” (sub-pixel edge shifts),
  analysis resolution, real size or fit-to-page, offset in mm.
- Plate mapping by name (e.g. `Job_Cyan.tif` → Cyan, `Job_PANTONE 185 C.tif` → PANTONE 185 C),
  editable per plate; hidden plates and plates set to “don’t compare” are excluded.
- Differences are marked (red: more ink in the reference, blue: more ink in the comparison),
  grouped into areas you can step through (‹ ›, keys N / Shift+N); “Reference / Comparison”
  (key X) switches the view; the densitometer shows both values.

The viewer needs to be served over HTTP (for example GitHub Pages or
`python3 -m http.server`), not opened via `file://`. Local test files can go into
`samples/` (ignored by git) and be opened with `index.html?file=samples/<name>.pdf`.

## License

This project is licensed under the **GNU Affero General Public License v3.0** (see `LICENSE`),
because it ships [MuPDF](https://mupdf.com/) by Artifex Software, which is AGPL-licensed.
In practice this means: the project stays free and open source, and anyone who hosts it
(also in modified form) must offer the complete source code to its users. The link in the
footer of `index.html` points to this repository for that reason.

`vendor/mupdf/` contains a custom MuPDF.js 1.28.1 build with a small extension for spot colour
separations; see `vendor/mupdf/README.md` and `vendor/mupdf/build/` for the patch and how to
rebuild it.
