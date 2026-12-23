"""Automated tests for handwritten note enhancement and background noise removal."""

from __future__ import annotations

import unittest
import numpy as np
from PIL import Image, ImageDraw

from app.filters import PRESET_DEFAULTS, enhance_document_image
from app.models import FilterSettings


def _make_synthetic_handwritten_note() -> Image.Image:
    """Generate a realistic handwritten note image with:
    - Uneven dark shadow gradient across paper
    - Faint reverse-page bleed-through text noise in background
    - Random small dust speckles
    - Faint horizontal ruled lines
    - Bold dark blue foreground handwriting strokes
    """
    w, h = 700, 500
    y_grid, x_grid = np.mgrid[0:h, 0:w].astype(np.float32)

    # Uneven paper illumination (bright top-left ~235, shadowy bottom-right ~145)
    paper = 238.0 - 85.0 * (0.6 * (x_grid / w) + 0.4 * (y_grid / h))
    img_arr = np.stack([paper, paper - 4.0, paper - 14.0], axis=-1)

    # Add tiny camera grain
    rng = np.random.default_rng(42)
    img_arr += rng.normal(0.0, 3.0, size=img_arr.shape)
    img = Image.fromarray(np.clip(img_arr, 0, 255).astype(np.uint8), mode="RGB")
    draw = ImageDraw.Draw(img)

    # Faint horizontal ruled notebook lines
    for ly in range(60, h - 30, 48):
        draw.line([(20, ly), (w - 20, ly)], fill=(185, 198, 210), width=1)

    # Unwanted faint background bleed-through text noise (reverse side of sheet)
    # Drawn in subtle washed-out gray around x=[60..320], y=[110..210]
    for k in range(4):
        yy = 120 + k * 22
        draw.line([(70, yy), (290, yy + 3)], fill=(162, 162, 166), width=3)
        draw.rectangle([90, yy - 6, 135, yy + 6], outline=(165, 165, 168), width=2)

    # Isolated dust speckles
    for sx, sy in [(520, 90), (545, 115), (490, 200), (610, 350)]:
        draw.rectangle([sx, sy, sx + 1, sy + 1], fill=(120, 120, 125))

    # Genuine foreground blue pen handwriting strokes in x=[80..620], y=[290..430]
    draw.line([(90, 340), (150, 300), (190, 370), (260, 310), (320, 365)], fill=(18, 46, 148), width=5)
    draw.line([(360, 335), (450, 335), (420, 390), (520, 345), (595, 380)], fill=(18, 46, 148), width=5)

    return img


class HandwrittenFilterTests(unittest.TestCase):
    def test_bleed_through_killer_removes_noise_and_shadows(self):
        raw = _make_synthetic_handwritten_note()
        out = enhance_document_image(raw, PRESET_DEFAULTS["bleed_through_killer"])
        arr = np.asarray(out)

        # Paper corner in previously shadowed bottom-right should be bright white
        corner = arr[440:485, 620:680]
        self.assertGreater(corner.mean(), 248.0)

        # Unwanted faint bleed-through region should be wiped clean to white
        bleed_region = arr[112:200, 65:300]
        self.assertGreater(bleed_region.min(), 235)

        # Real foreground handwriting strokes should remain crisp and dark
        ink_region = arr[295:395, 85:600]
        self.assertLess(ink_region.min(), 70)
        dark_pixels = np.sum(ink_region.mean(axis=-1) < 120)
        self.assertGreater(dark_pixels, 1000)

    def test_handwritten_clean_preserves_blue_ink_color(self):
        raw = _make_synthetic_handwritten_note()
        out = enhance_document_image(raw, PRESET_DEFAULTS["handwritten_clean"])
        arr = np.asarray(out)

        # Foreground ink region should retain blue channel > red channel
        ink_region = arr[295:395, 85:600]
        lum = ink_region.mean(axis=-1)
        stroke_mask = lum < 160
        self.assertGreater(np.sum(stroke_mask), 800)
        mean_blue = ink_region[stroke_mask][:, 2].mean()
        mean_red = ink_region[stroke_mask][:, 0].mean()
        self.assertGreater(mean_blue, mean_red + 35)

    def test_ruled_line_suppression(self):
        raw = _make_synthetic_handwritten_note()
        settings = FilterSettings(
            preset="handwritten_bw",
            noise_suppression=70,
            contrast=75,
            ink_darkness=78,
            white_balance=85,
            sharpness=30,
            remove_lines=True,
            preserve_color=False,
        )
        out = enhance_document_image(raw, settings)
        arr = np.asarray(out)
        # Check empty ruled line area at y=60 (away from handwriting) is pure white
        line_band = arr[55:66, 40:650]
        self.assertGreater(line_band.min(), 235)


if __name__ == "__main__":
    unittest.main()
