"""Tests for auto page boundary detection, background removal, white border, and Combine PDF."""

from __future__ import annotations

import io
import json
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
import pymupdf
import requests
import uvicorn

from app.filters import PRESET_DEFAULTS, enhance_document_image
from app.main import app, store
from app.page_detector import (
    add_white_border_pil,
    detect_page_boundary,
    warp_page_quad_pil,
)


def _make_tilted_page_on_wooden_desk() -> tuple[Image.Image, np.ndarray]:
    """Create a synthetic camera photo of a tilted note sheet on a dark brown wooden desk.

    Returns (pil_image, expected_corners_norm_4x2).
    """
    w, h = 640, 480
    rng = np.random.default_rng(123)
    # Dark brown desk with subtle horizontal wood grain
    y_idx = np.arange(h)[:, None]
    grain = 8.0 * np.sin(y_idx * 0.28) + rng.normal(0.0, 4.0, size=(h, w))
    desk = np.zeros((h, w, 3), dtype=np.float32)
    desk[..., 0] = np.clip(95.0 + grain, 0, 255)
    desk[..., 1] = np.clip(62.0 + grain * 0.7, 0, 255)
    desk[..., 2] = np.clip(38.0 + grain * 0.5, 0, 255)
    base = Image.fromarray(desk.astype(np.uint8), mode="RGB")

    # Draw a slightly shadowed off-white sheet with handwritten strokes and an asymmetric blue corner marker
    sheet_w, sheet_h = 340, 250
    sheet = Image.new("RGB", (sheet_w, sheet_h), (236, 234, 224))
    sd = ImageDraw.Draw(sheet)
    # Top-left blue marker to verify orientation after warp & rotate
    sd.rectangle([28, 24, 64, 54], fill=(20, 65, 200))
    # Handwritten strokes across sheet center
    sd.line([(60, 120), (140, 95), (220, 145), (290, 110)], fill=(20, 25, 35), width=5)
    sd.line([(70, 175), (270, 175)], fill=(20, 25, 35), width=4)

    # Rotate sheet 16 degrees and paste onto desk
    angle_deg = 16.0
    cx, cy = w * 0.5, h * 0.5
    rad = np.deg2rad(-angle_deg)  # PIL rotate is CCW positive
    cos_r, sin_r = np.cos(rad), np.sin(rad)

    # Compute exact expected corners on canvas
    half_w, half_h = sheet_w / 2.0, sheet_h / 2.0
    local_corners = np.array(
        [[-half_w, -half_h], [half_w, -half_h], [half_w, half_h], [-half_w, half_h]]
    )
    rot_corners = np.stack(
        [
            cx + local_corners[:, 0] * cos_r - local_corners[:, 1] * sin_r,
            cy + local_corners[:, 0] * sin_r + local_corners[:, 1] * cos_r,
        ],
        axis=1,
    )
    rot_corners_norm = np.stack(
        [rot_corners[:, 0] / w, rot_corners[:, 1] / h], axis=1
    )

    sheet_rgba = sheet.convert("RGBA")
    rot_sheet = sheet_rgba.rotate(angle_deg, resample=Image.Resampling.BICUBIC, expand=True)
    rw, rh = rot_sheet.size
    paste_x = int(round(cx - rw / 2.0))
    paste_y = int(round(cy - rh / 2.0))
    base.paste(rot_sheet, (paste_x, paste_y), mask=rot_sheet.split()[3])
    return base, rot_corners_norm


def _pdf_with_labels(prefix: str, count: int) -> bytes:
    doc = pymupdf.open()
    for i in range(count):
        page = doc.new_page(width=400, height=500)
        page.insert_text((45, 70), f"{prefix} Page {i + 1}", fontsize=16)
    data = doc.tobytes()
    doc.close()
    return data


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class PageDetectorAndCombineTests(unittest.TestCase):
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
                if requests.get(f"{cls.base_url}/api/health", timeout=0.5).status_code == 200:
                    break
            except Exception:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.should_exit = True
        cls.thread.join(timeout=5)
        cls._tmp_dir.cleanup()

    def test_auto_detect_tilted_page_removes_desk_and_adds_white_border(self):
        photo, expected_norm = _make_tilted_page_on_wooden_desk()
        det = detect_page_boundary(photo)
        self.assertTrue(det["detected"])
        self.assertGreater(det["confidence"], 0.45)

        detected_quad = np.asarray(det["quad"])
        # Each detected corner should be close to the corresponding true corner
        for exp_pt in expected_norm:
            dists = np.linalg.norm(detected_quad - exp_pt, axis=1)
            self.assertLess(float(dists.min()), 0.06)

        warped = warp_page_quad_pil(photo, det["quad"], edge_clean_pct=1.0)
        cleaned = enhance_document_image(warped, PRESET_DEFAULTS["handwritten_clean"])
        digital = add_white_border_pil(cleaned, border_pct=6.0)

        arr = np.asarray(digital)
        h, w, _ = arr.shape
        # Outer border must be pure white (255, 255, 255)
        self.assertGreaterEqual(int(arr[:8, :, :].min()), 252)
        self.assertGreaterEqual(int(arr[-8:, :, :].min()), 252)
        self.assertGreaterEqual(int(arr[:, :8, :].min()), 252)
        self.assertGreaterEqual(int(arr[:, -8:, :].min()), 252)

        # Brown wooden desk pixels (R > B + 35, dark) must be completely gone
        brown_desk_pixels = np.sum(
            (arr[..., 0].astype(int) - arr[..., 2].astype(int) > 35)
            & (arr.mean(axis=-1) < 130)
        )
        self.assertEqual(int(brown_desk_pixels), 0)

        # Foreground handwriting strokes preserved cleanly
        self.assertLess(int(arr.min()), 90)

    def test_full_white_digital_page_does_not_false_trigger(self):
        digital = Image.new("RGB", (500, 700), (255, 255, 255))
        d = ImageDraw.Draw(digital)
        d.text((60, 80), "Already digital", fill=(10, 10, 10))
        det = detect_page_boundary(digital)
        self.assertFalse(det["detected"])

    def test_api_auto_detect_and_rotate_keeps_digital_page(self):
        photo, _ = _make_tilted_page_on_wooden_desk()
        buf = io.BytesIO()
        photo.save(buf, format="PNG")

        sess = requests.post(f"{self.base_url}/api/sessions", timeout=10).json()
        sid = sess["session_id"]
        up = requests.post(
            f"{self.base_url}/api/sessions/{sid}/upload",
            files=[("files", ("desk_note.png", buf.getvalue(), "image/png"))],
            timeout=15,
        ).json()
        pid = up["session"]["pages"][0]["id"]

        scan_res = requests.post(
            f"{self.base_url}/api/sessions/{sid}/auto-detect-page",
            json={
                "scope": "individual",
                "page_id": pid,
                "apply_boundary": True,
                "white_border_pct": 5.0,
                "edge_clean_pct": 1.0,
                "auto_clean_paper": True,
            },
            timeout=15,
        )
        self.assertEqual(scan_res.status_code, 200, scan_res.text)
        body = scan_res.json()
        self.assertTrue(body["detections"][0]["detected"])
        self.assertEqual(body["session"]["pages"][0]["filter"]["preset"], "handwritten_clean")
        self.assertEqual(body["session"]["pages"][0]["transform"]["white_border_pct"], 5.0)

        # Rotate 90 CW afterwards and verify preview still renders cleanly with white border & no desk
        rot_res = requests.post(
            f"{self.base_url}/api/sessions/{sid}/transform",
            json={"scope": "individual", "page_id": pid, "action": "rotate_cw"},
            timeout=10,
        )
        self.assertEqual(rot_res.status_code, 200)
        prev = requests.get(
            f"{self.base_url}/api/sessions/{sid}/pages/{pid}/preview?variant=editor",
            timeout=15,
        )
        self.assertEqual(prev.status_code, 200)
        with Image.open(io.BytesIO(prev.content)) as out_im:
            oarr = np.asarray(out_im)
            self.assertGreaterEqual(int(oarr[:6, :, :].min()), 250)

    def test_combine_pdfs_and_inspect_pdf(self):
        p1 = _pdf_with_labels("Alpha", 3)
        p2 = _pdf_with_labels("Beta", 4)
        p3 = _pdf_with_labels("Gamma", 2)

        insp = requests.post(
            f"{self.base_url}/api/convert/inspect-pdf",
            files={"file": ("beta.pdf", p2, "application/pdf")},
            timeout=10,
        )
        self.assertEqual(insp.status_code, 200)
        self.assertEqual(insp.json()["page_count"], 4)

        resp = requests.post(
            f"{self.base_url}/api/convert/combine-pdfs",
            files=[
                ("files", ("Alpha.pdf", p1, "application/pdf")),
                ("files", ("Beta.pdf", p2, "application/pdf")),
                ("files", ("Gamma.pdf", p3, "application/pdf")),
            ],
            data={
                "ranges": json.dumps(["1-2", "2, 4", ""]),
                "filename": "merged_pack.pdf",
                "add_bookmarks": "true",
            },
            timeout=15,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        with pymupdf.open(stream=resp.content, filetype="pdf") as merged:
            self.assertEqual(len(merged), 6)
            texts = [merged[i].get_text("text") for i in range(6)]
            self.assertIn("Alpha Page 1", texts[0])
            self.assertIn("Alpha Page 2", texts[1])
            self.assertIn("Beta Page 2", texts[2])
            self.assertIn("Beta Page 4", texts[3])
            self.assertIn("Gamma Page 1", texts[4])
            self.assertIn("Gamma Page 2", texts[5])
            toc = merged.get_toc()
            self.assertEqual(
                toc,
                [
                    [1, "Alpha", 1],
                    [1, "Beta", 3],
                    [1, "Gamma", 5],
                ],
            )


if __name__ == "__main__":
    unittest.main()
