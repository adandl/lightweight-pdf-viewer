# Lightweight PDF Viewer

Client-side prepress PDF viewer. Everything runs in the browser; PDFs are never uploaded.

- `index.html`: the classic viewer, rendered with PDF.js.
- `mupdf.html`: **Separations (MuPDF beta)**. Renders every process and spot ink into its own
  plate with MuPDF (WebAssembly), including overprint, and composites the enabled plates.
  Use it whenever spot colours (Separation / DeviceN) matter. PDF.js converts spot colours to
  their alternate colour space while parsing, so it cannot show real spot plates.

### Compare (in `mupdf.html`)

“Compare…” loads a second PDF or TIFF separations from a RIP and compares them plate by plate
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

Both pages need to be served over HTTP (for example GitHub Pages or
`python3 -m http.server`), not opened via `file://`. Local test files can go into
`samples/` (ignored by git) and be opened with `mupdf.html?file=samples/<name>.pdf`.

## License

This project is licensed under the **GNU Affero General Public License v3.0** (see `LICENSE`),
because it ships [MuPDF](https://mupdf.com/) by Artifex Software, which is AGPL-licensed.
In practice this means: the project stays free and open source, and anyone who hosts it
(also in modified form) must offer the complete source code to its users. The link in the
footer of `mupdf.html` points to this repository for that reason.

`vendor/mupdf/` contains a custom MuPDF.js 1.28.1 build with a small extension for spot colour
separations; see `vendor/mupdf/README.md` and `vendor/mupdf/build/` for the patch and how to
rebuild it.
