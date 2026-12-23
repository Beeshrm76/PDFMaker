# PDFMaker Studio

A modern PDF Maker, Digital Page Scanner, Handwritten Note Enhancer, Interactive PDF Editor, PDF Combiner, and **PDF ↔ Docs (`.docx`)** studio.

Works **100% client-side in any browser** (ready for **GitHub Pages / `github.io`** with zero backend required) and also includes a **Python FastAPI** backend for high-speed local processing.

## Key Features

- **Unlimited Upload**: Drop or select any number of images (`PNG`, `JPG`, `WEBP`, `BMP`, `TIFF`, `GIF`), multi-page `PDF`s, and `.docx` / `.md` / `.txt` files.
- **Auto Page Boundary, Background Removal & White Border**: Automatically detects tilted/skewed physical pages against desk/table backgrounds, perspective-flattens them, cleans paper to pure white, and adds a configurable white border (`0–15%`) to replicate a digital page (plus manual 4-corner adjustment).
- **Handwritten Note Enhancer & Noise Removal**: Removes uneven lighting, shadows, faint reverse-page bleed-through ghost text, dust speckles, and optional ruled lines — applied to an **individual page**, **selected pages**, a **certain page range** (`1-3, 5, odd, even`), or **all pages**, with a live Before/After split slider.
- **Rotation, Flip, Crop & Edit PDF**: Rotate (`90° CW/CCW/180°`), fine-angle tilt, flip horizontally/vertically, crop, reorder/duplicate/delete/insert blank pages, edit native PDF text blocks, add text boxes, pen strokes, highlighter, whiteout, redaction, and shapes.
- **Combine PDFs**: Merge unlimited PDFs in custom order with optional per-PDF page ranges and bookmarks, then download or open directly in the Studio editor.
- **Convert to Docs & PDF ↔ Docs**: Export workspace pages or standalone PDFs to `.docx`, and convert `.docx`/`.md`/`.txt` files to PDF.

## Deploy to GitHub Pages (`github.io`)

1. Push this repository to GitHub (default branch `main`).
2. On GitHub, open **Settings → Pages**:
   - **Option A (GitHub Actions — recommended):** Set *Source* to **GitHub Actions**. The included [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) deploys `./docs` automatically on every push to `main`.
   - **Option B (Branch deploy):** Set *Source* to **Deploy from a branch**, branch `main`, folder `/docs`.
3. Open your published URL at `https://<your-username>.github.io/<repo-name>/` — all PDF, scanner, note-enhancement, combine, and DOCX features run directly in the visitor's browser.

## Run Locally with Python Studio Engine

```bash
pip install -r requirements.txt
python run.py
```

Open `http://127.0.0.1:8000` in your browser. When the local FastAPI server is running, the UI automatically uses the Python (`PyMuPDF` + `SciPy` + `python-docx`) backend; when hosted statically on GitHub Pages, it automatically runs the pure-JS browser engine (`pdf-lib` + `pdf.js` + `JSZip`).

## Run Automated Tests

```bash
python -m unittest discover -s tests -v
node tests/test_client_js.mjs
```
