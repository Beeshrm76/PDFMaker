"""Integration & unit tests for unlimited uploads, rotation/flip, PDF editing, and PDF <-> Docs."""

from __future__ import annotations

import io
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path

from docx import Document
import numpy as np
from PIL import Image, ImageDraw
import pymupdf
import requests
import uvicorn

from app.main import app, store
from app.models import parse_page_range


def _png_bytes(w=320, h=220, rect_color=(220, 30, 30)) -> bytes:
    im = Image.new("RGB", (w, h), (255, 255, 255))
    d = ImageDraw.Draw(im)
    # Asymmetric marker in top-left quadrant to test rotation/flip accuracy
    d.rectangle([15, 15, 85, 55], fill=rect_color)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def _sample_pdf_bytes(num_pages=4) -> bytes:
    doc = pymupdf.open()
    for i in range(num_pages):
        page = doc.new_page(width=400, height=500)
        page.insert_text((45, 70), f"Sample Heading Page {i + 1}", fontsize=18)
        page.insert_text((45, 115), f"Body paragraph text on page {i + 1}.", fontsize=12)
        if i == 0:
            # Top-left colored corner marker for rotation verification
            page.draw_rect(pymupdf.Rect(20, 20, 90, 60), fill=(0.9, 0.1, 0.1))
    data = doc.tobytes()
    doc.close()
    return data


def _sample_docx_bytes() -> bytes:
    d = Document()
    d.add_heading("Project Notes Summary", level=1)
    d.add_paragraph("First paragraph from Word document.")
    tbl = d.add_table(rows=2, cols=2)
    tbl.cell(0, 0).text = "Item"
    tbl.cell(0, 1).text = "Status"
    tbl.cell(1, 0).text = "OCR"
    tbl.cell(1, 1).text = "Ready"
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class PdfMakerEndToEndTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp_dir = tempfile.TemporaryDirectory()
        store.base_dir = Path(cls._tmp_dir.name)
        cls.port = _free_port()
        cls.base_url = f"http://127.0.0.1:{cls.port}"

        config = uvicorn.Config(app, host="127.0.0.1", port=cls.port, log_level="warning")
        cls.server = uvicorn.Server(config)
        cls.thread = threading.Thread(target=cls.server.run, daemon=True)
        cls.thread.start()

        for _ in range(50):
            try:
                r = requests.get(f"{cls.base_url}/api/health", timeout=0.5)
                if r.status_code == 200:
                    break
            except Exception:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.should_exit = True
        cls.thread.join(timeout=5)
        cls._tmp_dir.cleanup()

    def test_range_parser(self):
        self.assertEqual(parse_page_range("1-3, 5", 6), [0, 1, 2, 4])
        self.assertEqual(parse_page_range("odd", 5), [0, 2, 4])
        self.assertEqual(parse_page_range("even", 5), [1, 3])
        self.assertEqual(parse_page_range("all", 3), [0, 1, 2])
        with self.assertRaises(ValueError):
            parse_page_range("2-9", 5)

    def test_unlimited_upload_and_mixed_formats(self):
        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]

        # Upload 25 images + 1 4-page PDF + 1 DOCX in one session
        files = [
            ("files", (f"img_{i}.png", _png_bytes(), "image/png"))
            for i in range(25)
        ]
        files.append(("files", ("notes.pdf", _sample_pdf_bytes(4), "application/pdf")))
        files.append(
            (
                "files",
                (
                    "summary.docx",
                    _sample_docx_bytes(),
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                ),
            )
        )
        r = requests.post(
            f"{self.base_url}/api/sessions/{sid}/upload", files=files, timeout=30
        )
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertGreaterEqual(body["added_count"], 30)
        self.assertEqual(len(body["session"]["pages"]), body["added_count"])

    def test_rotation_flip_and_vector_pdf_match_preview(self):
        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]
        up = requests.post(
            f"{self.base_url}/api/sessions/{sid}/upload",
            files=[("files", ("sample.pdf", _sample_pdf_bytes(1), "application/pdf"))],
            timeout=15,
        ).json()
        pid = up["session"]["pages"][0]["id"]

        # Rotate 90° clockwise
        tr = requests.post(
            f"{self.base_url}/api/sessions/{sid}/transform",
            json={"scope": "individual", "page_id": pid, "action": "rotate_cw"},
            timeout=10,
        )
        self.assertEqual(tr.status_code, 200)

        # Check preview image red marker position (top-left rotated 90° CW -> top-right)
        prev_bytes = requests.get(
            f"{self.base_url}/api/sessions/{sid}/pages/{pid}/preview?variant=editor",
            timeout=10,
        ).content
        with Image.open(io.BytesIO(prev_bytes)) as pim:
            parr = np.asarray(pim)
        pys, pxs = np.where((parr[..., 0] > 180) & (parr[..., 2] < 80))
        prev_cx = pxs.mean() / parr.shape[1]
        prev_cy = pys.mean() / parr.shape[0]
        self.assertGreater(prev_cx, 0.75)
        self.assertLess(prev_cy, 0.25)

        # Export vector PDF and check exported marker matches top-right!
        pdf_resp = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/pdf",
            json={"scope": "all"},
            timeout=15,
        )
        self.assertEqual(pdf_resp.status_code, 200)
        with pymupdf.open(stream=pdf_resp.content, filetype="pdf") as out_doc:
            pix = out_doc[0].get_pixmap(dpi=72, alpha=False)
            earr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(
                pix.height, pix.width, 3
            )
        eys, exs = np.where((earr[..., 0] > 180) & (earr[..., 2] < 80))
        exp_cx = exs.mean() / earr.shape[1]
        exp_cy = eys.mean() / earr.shape[0]
        self.assertGreater(exp_cx, 0.75)
        self.assertLess(exp_cy, 0.25)

        # Also test flip_h on same page -> moves marker to top-left
        requests.post(
            f"{self.base_url}/api/sessions/{sid}/transform",
            json={"scope": "individual", "page_id": pid, "action": "flip_h"},
            timeout=10,
        )
        pdf_flipped = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/pdf",
            json={"scope": "all"},
            timeout=15,
        )
        with pymupdf.open(stream=pdf_flipped.content, filetype="pdf") as out_doc:
            pix = out_doc[0].get_pixmap(dpi=72, alpha=False)
            farr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(
                pix.height, pix.width, 3
            )
        fys, fxs = np.where((farr[..., 0] > 180) & (farr[..., 2] < 80))
        self.assertLess(fxs.mean() / farr.shape[1], 0.25)
        self.assertLess(fys.mean() / farr.shape[0], 0.25)

    def test_filter_scopes_edit_pdf_and_convert_to_docs(self):
        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]

        files = [
            ("files", (f"note_{i}.png", _png_bytes(), "image/png"))
            for i in range(5)
        ]
        up = requests.post(
            f"{self.base_url}/api/sessions/{sid}/upload", files=files, timeout=15
        ).json()
        pages = up["session"]["pages"]

        # 1. Apply filter to a range (pages 2-4)
        res_range = requests.post(
            f"{self.base_url}/api/sessions/{sid}/filter",
            json={
                "scope": "range",
                "page_range": "2-4",
                "filter": {"preset": "handwritten_bw", "noise_suppression": 75},
            },
            timeout=10,
        )
        self.assertEqual(res_range.status_code, 200)
        self.assertEqual(res_range.json()["affected_indices"], [1, 2, 3])
        updated = res_range.json()["session"]["pages"]
        self.assertEqual(updated[0]["filter"]["preset"], "none")
        self.assertEqual(updated[1]["filter"]["preset"], "handwritten_bw")
        self.assertEqual(updated[4]["filter"]["preset"], "none")

        # 2. Apply filter to individual page (page 1)
        res_ind = requests.post(
            f"{self.base_url}/api/sessions/{sid}/filter",
            json={
                "scope": "individual",
                "page_id": pages[0]["id"],
                "filter": {"preset": "bleed_through_killer", "noise_suppression": 90},
            },
            timeout=10,
        )
        self.assertEqual(res_ind.json()["affected_indices"], [0])

        # 3. Apply filter to all pages
        res_all = requests.post(
            f"{self.base_url}/api/sessions/{sid}/filter",
            json={
                "scope": "all",
                "filter": {"preset": "handwritten_clean", "noise_suppression": 60},
            },
            timeout=10,
        )
        self.assertEqual(res_all.json()["affected_indices"], [0, 1, 2, 3, 4])

        # 4. Edit PDF: add text, whiteout, and pen annotations on page 1
        ann_res = requests.put(
            f"{self.base_url}/api/sessions/{sid}/pages/{pages[0]['id']}/annotations",
            json={
                "annotations": [
                    {
                        "id": "a1",
                        "kind": "text",
                        "x": 0.2,
                        "y": 0.2,
                        "w": 0.5,
                        "h": 0.1,
                        "text": "Edited PDF Heading",
                        "font_size": 18,
                        "color": "#111827",
                    },
                    {
                        "id": "a2",
                        "kind": "pen",
                        "points": [[0.1, 0.5], [0.5, 0.55], [0.8, 0.5]],
                        "color": "#2563eb",
                        "stroke_width": 4,
                    },
                ]
            },
            timeout=10,
        )
        self.assertEqual(ann_res.status_code, 200)

        # 5. Export PDF range '1-2, 5' with page numbers & watermark
        pdf_out = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/pdf",
            json={
                "scope": "range",
                "page_range": "1-2, 5",
                "page_size": "a4",
                "page_numbers": True,
                "watermark": "TEST",
            },
            timeout=20,
        )
        self.assertEqual(pdf_out.status_code, 200)
        with pymupdf.open(stream=pdf_out.content, filetype="pdf") as d:
            self.assertEqual(len(d), 3)
            self.assertIn("Edited PDF Heading", d[0].get_text("text"))
            self.assertIn("Page 1 of 3", d[0].get_text("text"))

        # 6. Export workspace to DOCX ("convert to docs")
        docx_out = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/docx",
            json={"scope": "range", "page_range": "1-2", "mode": "auto"},
            timeout=20,
        )
        self.assertEqual(docx_out.status_code, 200)
        doc = Document(io.BytesIO(docx_out.content))
        # Should embed 2 enhanced/edited page images cleanly
        self.assertGreaterEqual(len(doc.inline_shapes), 2)

    def test_direct_pdf_to_docs_and_docs_to_pdf(self):
        # PDF -> DOCX
        pdf_data = _sample_pdf_bytes(2)
        r1 = requests.post(
            f"{self.base_url}/api/convert/pdf-to-docs",
            files={"file": ("input.pdf", pdf_data, "application/pdf")},
            data={"mode": "editable", "page_range": "1-2"},
            timeout=15,
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        word_doc = Document(io.BytesIO(r1.content))
        full_txt = "\n".join(p.text for p in word_doc.paragraphs)
        self.assertIn("Sample Heading Page 1", full_txt)
        self.assertIn("Body paragraph text on page 2.", full_txt)

        # DOCX -> PDF
        docx_data = _sample_docx_bytes()
        r2 = requests.post(
            f"{self.base_url}/api/convert/docs-to-pdf",
            files={
                "file": (
                    "input.docx",
                    docx_data,
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                )
            },
            data={"page_size": "a4"},
            timeout=15,
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        with pymupdf.open(stream=r2.content, filetype="pdf") as out_pdf:
            self.assertGreaterEqual(len(out_pdf), 1)
            txt = out_pdf[0].get_text("text")
            self.assertIn("Project Notes Summary", txt)
            self.assertIn("First paragraph from Word document.", txt)

    def test_static_frontend_served(self):
        r = requests.get(f"{self.base_url}/", timeout=5)
        self.assertEqual(r.status_code, 200)
        self.assertIn("PDFMaker Studio", r.text)
        self.assertIn("no-cache", r.headers.get("Cache-Control", ""))

        r_js = requests.get(f"{self.base_url}/js/app.js", timeout=5)
        self.assertEqual(r_js.status_code, 200)
        self.assertIn("no-cache", r_js.headers.get("Cache-Control", ""))

    def test_over_1000_files_single_upload(self):
        """Ensure upload genuinely has no 1000-file Starlette limit."""
        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]
        tiny = _png_bytes(12, 12)
        files = [("files", (f"p_{i}.png", tiny, "image/png")) for i in range(1020)]
        r = requests.post(
            f"{self.base_url}/api/sessions/{sid}/upload", files=files, timeout=45
        )
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["added_count"], 1020)

    def test_native_text_block_replace_crop_and_reorder(self):
        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]
        up = requests.post(
            f"{self.base_url}/api/sessions/{sid}/upload",
            files=[("files", ("edit.pdf", _sample_pdf_bytes(2), "application/pdf"))],
            timeout=15,
        ).json()
        pages = up["session"]["pages"]
        p0_id, p1_id = pages[0]["id"], pages[1]["id"]

        # Reorder pages: [p1, p0]
        ro = requests.post(
            f"{self.base_url}/api/sessions/{sid}/pages/reorder",
            json={"page_ids": [p1_id, p0_id]},
            timeout=10,
        )
        self.assertEqual(ro.status_code, 200)
        self.assertEqual([p["id"] for p in ro.json()["session"]["pages"]], [p1_id, p0_id])

        # Extract native text blocks on p0 and replace heading
        blocks = requests.get(
            f"{self.base_url}/api/sessions/{sid}/pages/{p0_id}/text-blocks",
            timeout=10,
        ).json()["blocks"]
        self.assertGreaterEqual(len(blocks), 1)
        blk = blocks[0]
        requests.put(
            f"{self.base_url}/api/sessions/{sid}/pages/{p0_id}/annotations",
            json={
                "annotations": [
                    {
                        "id": "rep1",
                        "kind": "text_replace",
                        "x": blk["x"],
                        "y": blk["y"],
                        "w": max(blk["w"], 0.55),
                        "h": max(blk["h"], 0.08),
                        "text": "Updated Title Here",
                        "font_size": blk["font_size"],
                        "color": "#000000",
                        "fill_color": "#ffffff",
                    }
                ]
            },
            timeout=10,
        )

        # Apply visual crop on p1
        crop_res = requests.post(
            f"{self.base_url}/api/sessions/{sid}/transform",
            json={
                "scope": "individual",
                "page_id": p1_id,
                "action": "set_crop",
                "crop": {"x": 0.05, "y": 0.05, "w": 0.8, "h": 0.8},
            },
            timeout=10,
        )
        self.assertEqual(crop_res.status_code, 200)

        pdf_out = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/pdf",
            json={"scope": "all"},
            timeout=15,
        )
        self.assertEqual(pdf_out.status_code, 200)
        with pymupdf.open(stream=pdf_out.content, filetype="pdf") as d:
            self.assertEqual(len(d), 2)
            p1_txt = d[1].get_text("text")
            self.assertIn("Updated Title Here", p1_txt)
            self.assertNotIn("Sample Heading Page 1", p1_txt)

    def test_download_token_endpoint_and_sanitized_filename(self):
        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]
        files = [("files", (f"p_{i}.png", _png_bytes(400, 560), "image/png")) for i in range(4)]
        up = requests.post(f"{self.base_url}/api/sessions/{sid}/upload", files=files, timeout=15)
        self.assertEqual(up.status_code, 200)

        requests.post(
            f"{self.base_url}/api/sessions/{sid}/filter",
            json={"scope": "all", "filter": {"preset": "handwritten_clean", "sharpness": 40}},
            timeout=15,
        )

        # Export PDF with quotes/path in filename -> sanitized + X-Download-Token works
        pdf_res = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/pdf",
            json={"scope": "all", "filename": '../my"notes_export'},
            timeout=30,
        )
        self.assertEqual(pdf_res.status_code, 200, pdf_res.text)
        disp = pdf_res.headers.get("Content-Disposition", "")
        self.assertIn('filename="mynotes_export.pdf"', disp)
        token = pdf_res.headers.get("X-Download-Token")
        self.assertTrue(token)

        dl = requests.get(f"{self.base_url}/api/downloads/{token}", timeout=10)
        self.assertEqual(dl.status_code, 200)
        self.assertEqual(dl.content, pdf_res.content)
        self.assertIn("attachment", dl.headers.get("Content-Disposition", ""))

        # Same for DOCX export
        docx_res = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/docx",
            json={"scope": "all", "mode": "auto", "filename": "study_notes"},
            timeout=30,
        )
        self.assertEqual(docx_res.status_code, 200, docx_res.text)
        dtok = docx_res.headers.get("X-Download-Token")
        self.assertTrue(dtok)
        dl_docx = requests.get(f"{self.base_url}/api/downloads/{dtok}", timeout=10)
        self.assertEqual(dl_docx.status_code, 200)
        self.assertEqual(dl_docx.content, docx_res.content)

        # Expired / missing download token returns 404
        missing = requests.get(f"{self.base_url}/api/downloads/nonexistenttoken", timeout=10)
        self.assertEqual(missing.status_code, 404)

        # prepare_only=True shortcut returns lightweight JSON with direct browser download URL
        prep = requests.post(
            f"{self.base_url}/api/sessions/{sid}/export/pdf?prepare_only=true",
            json={"scope": "all", "filename": "quick_shortcut.pdf"},
            timeout=30,
        )
        self.assertEqual(prep.status_code, 200, prep.text)
        pdata = prep.json()
        self.assertEqual(pdata["filename"], "quick_shortcut.pdf")
        self.assertTrue(pdata["download_url"].startswith("./api/downloads/"))
        dl_prep = requests.get(f"{self.base_url}/{pdata['download_url'].lstrip('./')}", timeout=10)
        self.assertEqual(dl_prep.status_code, 200)
        self.assertEqual(dl_prep.content[:4], b"%PDF")

    def test_apply_rotation_and_boundary_to_certain_range(self):
        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]
        files = [("files", (f"r_{i}.png", _png_bytes(120, 180), "image/png")) for i in range(5)]
        up = requests.post(f"{self.base_url}/api/sessions/{sid}/upload", files=files, timeout=15)
        self.assertEqual(up.status_code, 200)

        # Rotate only pages 2-4, 5? Wait: test '2-3, 5' leaves pages 1 and 4 unrotated
        rot_res = requests.post(
            f"{self.base_url}/api/sessions/{sid}/transform",
            json={"scope": "range", "page_range": "2-3, 5", "action": "rotate_cw"},
            timeout=10,
        )
        self.assertEqual(rot_res.status_code, 200, rot_res.text)
        self.assertEqual(rot_res.json()["affected_indices"], [1, 2, 4])
        rots = [p["transform"]["rotation"] for p in rot_res.json()["session"]["pages"]]
        self.assertEqual(rots, [0, 90, 90, 0, 90])

        # Apply same boundary to certain range '1-2, 4' leaves pages 3 and 5 untouched
        quad = [[0.15, 0.12], [0.85, 0.12], [0.85, 0.88], [0.15, 0.88]]
        b_res = requests.post(
            f"{self.base_url}/api/sessions/{sid}/transform",
            json={
                "scope": "range",
                "page_range": "1-2, 4",
                "action": "set_page_quad",
                "page_quad": quad,
                "white_border_pct": 4.0,
            },
            timeout=10,
        )
        self.assertEqual(b_res.status_code, 200, b_res.text)
        self.assertEqual(b_res.json()["affected_indices"], [0, 1, 3])
        quads = [p["transform"]["page_quad"] for p in b_res.json()["session"]["pages"]]
        self.assertEqual(quads, [quad, quad, None, quad, None])


if __name__ == "__main__":
    unittest.main()
