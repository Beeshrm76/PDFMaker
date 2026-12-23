/** Node.js tests for the pure-JS browser engine (used on GitHub Pages). */

import assert from "node:assert/strict";
import { PRESET_DEFAULTS, enhanceImageData } from "../docs/js/clientFilters.js";
import {
  addWhiteBorderImageData,
  detectPageBoundaryImageData,
  warpPageQuadImageData,
} from "../docs/js/clientPageDetector.js";
import { parsePageRangeClient } from "../docs/js/state.js";

function makeSyntheticDeskAndNote() {
  const w = 320, h = 240;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      // Dark wooden desk background
      data[p] = 95;
      data[p + 1] = 62;
      data[p + 2] = 36;
      data[p + 3] = 255;
    }
  }

  // Tilted white sheet centered at (160, 120), rotated 12 degrees
  const rad = (-12 * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - 160, dy = y - 120;
      const lx = c * dx + s * dy;
      const ly = -s * dx + c * dy;
      if (Math.abs(lx) <= 95 && Math.abs(ly) <= 72) {
        const p = (y * w + x) * 4;
        // Shadowed paper gradient
        const paper = 225 - Math.round((lx + 95) * 0.2);
        data[p] = paper;
        data[p + 1] = paper - 4;
        data[p + 2] = paper - 12;

        // Faint bleed-through ghost line in upper zone
        if (ly >= -45 && ly <= -42 && lx >= -50 && lx <= 50) {
          data[p] = paper - 22;
          data[p + 1] = paper - 22;
          data[p + 2] = paper - 22;
        }
        // Bold dark blue handwriting stroke in middle
        if (ly >= 10 && ly <= 15 && lx >= -60 && lx <= 60) {
          data[p] = 20;
          data[p + 1] = 45;
          data[p + 2] = 155;
        }
      }
    }
  }
  return { width: w, height: h, data };
}

// 1. Test page range parsing
{
  const res = parsePageRangeClient("1-3, 5", 6);
  assert.deepEqual(res.indices, [0, 1, 2, 4]);
  assert.equal(res.error, null);
  assert.ok(parsePageRangeClient("9-10", 5).error);
}

// 2. Test auto page boundary detection + desk removal + filter + white border
{
  const img = makeSyntheticDeskAndNote();
  const det = detectPageBoundaryImageData(img);
  assert.equal(det.detected, true);
  assert.ok(det.confidence > 0.4);

  const warped = warpPageQuadImageData(img, det.quad, 1.5);
  const cleaned = enhanceImageData(warped, PRESET_DEFAULTS.bleed_through_killer);
  const digital = addWhiteBorderImageData(cleaned, 6);

  // Verify pure white outer border
  for (let x = 0; x < digital.width; x++) {
    const p = x * 4;
    assert.ok(digital.data[p] >= 252 && digital.data[p + 1] >= 252 && digital.data[p + 2] >= 252);
  }

  // Verify no dark brown desk pixels remain
  let deskPixels = 0;
  let darkInkPixels = 0;
  for (let i = 0; i < digital.data.length; i += 4) {
    const r = digital.data[i], g = digital.data[i + 1], b = digital.data[i + 2];
    const mean = (r + g + b) / 3;
    if (r - b > 35 && mean < 130) deskPixels++;
    if (mean < 100) darkInkPixels++;
  }
  assert.equal(deskPixels, 0, "Desk background should be completely removed");
  assert.ok(darkInkPixels > 120, "Foreground handwritten stroke should remain crisp");
}

console.log("CLIENT_JS_TESTS_OK");
