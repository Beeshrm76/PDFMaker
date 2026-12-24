/** Node.js tests for the pure-JS browser engine (used on GitHub Pages). */

import assert from "node:assert/strict";
import { PRESET_DEFAULTS, enhanceImageData } from "../docs/js/clientFilters.js";
import {
  addWhiteBorderImageData,
  detectPageBoundaryImageData,
  warpPageQuadImageData,
} from "../docs/js/clientPageDetector.js";
import { WorkspaceState, parsePageRangeClient, resolveScopePageIds } from "../docs/js/state.js";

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

// 2b. Test tilted shadowed page on light beige/gray table
{
  const w = 320, h = 240;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) {
    data[i] = 172; data[i + 1] = 164; data[i + 2] = 148; data[i + 3] = 255;
  }
  const rad = (-10 * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - 160, dy = y - 120;
      const lx = c * dx + s * dy, ly = -s * dx + c * dy;
      if (Math.abs(lx) <= 95 && Math.abs(ly) <= 72) {
        const p = (y * w + x) * 4;
        const paper = 234 - Math.round((lx + 95) * 0.22);
        data[p] = paper; data[p + 1] = paper - 2; data[p + 2] = paper - 6;
        if (Math.abs(ly) <= 3 && Math.abs(lx) <= 50) {
          data[p] = 20; data[p + 1] = 25; data[p + 2] = 40;
        }
      }
    }
  }
  const det = detectPageBoundaryImageData({ width: w, height: h, data });
  assert.equal(det.detected, true, "Should detect sheet even on light beige desk");
  const warped = warpPageQuadImageData({ width: w, height: h, data }, det.quad, 1.5);
  const cleaned = enhanceImageData(warped, PRESET_DEFAULTS.handwritten_clean);
  const digital = addWhiteBorderImageData(cleaned, 5);
  assert.ok(digital.data[0] >= 252, "Top-left white border should be pure white");
}

// 2c. Test keystone trapezoid with brighter upper desk lighting
{
  const w = 320, h = 240;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const deskL = 174 - 90 * (y / h);
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      data[p] = Math.min(255, deskL + 8);
      data[p + 1] = Math.min(255, deskL);
      data[p + 2] = Math.max(0, deskL - 12);
      data[p + 3] = 255;
    }
  }
  // Fill trapezoid: narrower at top (u 0.24..0.75 at y=0.14), wider at bottom (u 0.10..0.90 at y=0.88)
  for (let y = Math.round(0.14 * h); y <= Math.round(0.88 * h); y++) {
    const t = (y - 0.14 * h) / (0.74 * h);
    const xL = (0.24 * (1 - t) + 0.10 * t) * w;
    const xR = (0.75 * (1 - t) + 0.90 * t) * w;
    for (let x = Math.round(xL); x <= Math.round(xR); x++) {
      const p = (y * w + x) * 4;
      data[p] = 235; data[p + 1] = 232; data[p + 2] = 224;
      if (y >= 0.45 * h && y <= 0.48 * h && x >= 0.3 * w && x <= 0.7 * w) {
        data[p] = 20; data[p + 1] = 25; data[p + 2] = 40;
      }
    }
  }
  const det = detectPageBoundaryImageData({ width: w, height: h, data });
  assert.equal(det.detected, true);
  assert.ok(Math.hypot(det.quad[0][0] - 0.24, det.quad[0][1] - 0.14) < 0.055, "TL corner accurate");
  assert.ok(Math.hypot(det.quad[1][0] - 0.75, det.quad[1][1] - 0.14) < 0.055, "TR corner accurate");
  assert.ok(Math.hypot(det.quad[2][0] - 0.90, det.quad[2][1] - 0.88) < 0.055, "BR corner accurate");
  assert.ok(Math.hypot(det.quad[3][0] - 0.10, det.quad[3][1] - 0.88) < 0.055, "BL corner accurate");
}

// 3. Regression test: clearing a live FileList immediately after calling uploadFilesUnlimited
// must not drop files before async detectBackendMode resolves.
{
  globalThis.window = {
    location: { protocol: "https:", hostname: "demo.github.io" },
  };
  const { api } = await import("../docs/js/api.js");
  // Simulate a browser FileList mutated synchronously when input.value = "" runs
  const liveFileList = {
    0: { name: "note.txt", arrayBuffer: async () => new TextEncoder().encode("Hello PDFMaker").buffer },
    length: 1,
    [Symbol.iterator]: function* () {
      for (let i = 0; i < this.length; i++) yield this[i];
    },
  };
  const sess = await api.createSession();
  let errorCaught = null;
  const uploadPromise = api.uploadFilesUnlimited(sess.session_id, liveFileList).catch((e) => {
    errorCaught = e;
    return null;
  });
  // Mutate liveFileList synchronously just like input.value = "" does
  delete liveFileList[0];
  liveFileList.length = 0;

  // In Node, pdfjs worker/getDocument may throw or complete depending on environment,
  // but what matters here is it MUST attempt to process note.txt rather than returning null!
  const res = await uploadPromise;
  assert.ok(res !== null || errorCaught !== null, "Must not silently return null when FileList clears");
}

// 4. Test resolveScopePageIds & per-page version caching
{
  const ws = new WorkspaceState();
  ws.setSession({
    session_id: "s1",
    pages: [{ id: "p1" }, { id: "p2" }, { id: "p3" }, { id: "p4" }],
  });
  assert.deepEqual(resolveScopePageIds({ scope: "all" }, ws.pages), ["p1", "p2", "p3", "p4"]);
  assert.deepEqual(resolveScopePageIds({ scope: "range", page_range: "2-3" }, ws.pages), ["p2", "p3"]);
  assert.deepEqual(resolveScopePageIds({ scope: "individual", page_id: "p2" }, ws.pages), ["p2"]);

  assert.equal(ws.getPageVersion("p1"), 1);
  assert.equal(ws.getPageVersion("p2"), 1);
  ws.mergeUpdatedPages([{ id: "p2", updated: true }], ["p2"]);
  assert.equal(ws.getPageVersion("p1"), 1, "Untouched pages keep cached version");
  assert.equal(ws.getPageVersion("p2"), 2, "Only changed page bumps cache version");
}

// 5. Test triggerDownload handles both direct downloadUrl and blob URL fallback
{
  const clicked = [];
  const prevDoc = globalThis.document;
  const prevCreate = globalThis.URL.createObjectURL;
  const prevRevoke = globalThis.URL.revokeObjectURL;

  let revokedUrl = null;
  globalThis.URL.createObjectURL = () => "blob:mock-pdf-1";
  globalThis.URL.revokeObjectURL = (u) => { revokedUrl = u; };
  globalThis.document = {
    createElement: (tag) => ({
      tag,
      style: {},
      click() { clicked.push({ href: this.href, download: this.download }); },
      remove() {},
    }),
    body: { appendChild() {} },
  };

  try {
    const { triggerDownload } = await import("../docs/js/api.js");
    const fakeBlob = new Blob(["%PDF-1.4"], { type: "application/pdf" });
    const hrefToken = triggerDownload(fakeBlob, "notes.pdf", "./api/downloads/abc123");
    assert.equal(hrefToken, "./api/downloads/abc123");
    const hrefDirectOnly = triggerDownload(null, "quick.pdf", "./api/downloads/xyz987");
    assert.equal(hrefDirectOnly, "./api/downloads/xyz987");
    const hrefBlob = triggerDownload(fakeBlob, "offline.pdf", null);
    assert.equal(hrefBlob, "blob:mock-pdf-1");
    assert.equal(clicked.length, 3);
    assert.equal(clicked[0].download, "notes.pdf");
    assert.equal(clicked[1].download, "quick.pdf");
    assert.equal(clicked[2].download, "offline.pdf");
  } finally {
    globalThis.document = prevDoc;
    globalThis.URL.createObjectURL = prevCreate;
    globalThis.URL.revokeObjectURL = prevRevoke;
  }
}

// 6. Test clientEngine set_page_quad across all pages clones quads independently
{
  const { clientEngine } = await import("../docs/js/clientEngine.js");
  const sess = clientEngine.createSession();
  const b1 = clientEngine.insertBlank(sess.session_id, null).page.id;
  const b2 = clientEngine.insertBlank(sess.session_id, b1).page.id;
  const sharedQuad = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]];
  clientEngine.applyTransform(sess.session_id, {
    scope: "all",
    action: "set_page_quad",
    page_quad: sharedQuad,
    white_border_pct: 5,
    edge_clean_pct: 1.4,
  });
  const rotRes = clientEngine.applyTransform(sess.session_id, {
    scope: "individual",
    page_id: b1,
    action: "rotate_cw",
  });
  assert.notDeepEqual(rotRes.session.pages[0].transform.page_quad, sharedQuad);
  assert.deepEqual(rotRes.session.pages[1].transform.page_quad, sharedQuad);
  assert.equal(rotRes.session.pages[1].transform.white_border_pct, 5);
}

// 7. Test draggable straight boundary lines, whole-quad move, and Straight Box rectify
{
  const { hitTestQuad, applyQuadDrag, straightenQuadToRect } = await import("../docs/js/canvasEditor.js");
  const w = 800, h = 1000;
  const rectQuad = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]];

  // Hit-test corner vs top edge line vs interior body
  assert.equal(hitTestQuad({ x: 0.2, y: 0.2 }, rectQuad, w, h)?.type, "corner");
  const hitTop = hitTestQuad({ x: 0.5, y: 0.2 }, rectQuad, w, h);
  assert.equal(hitTop?.type, "edge");
  assert.equal(hitTop?.index, 0);
  assert.equal(hitTop?.cursor, "ns-resize");

  const hitRight = hitTestQuad({ x: 0.8, y: 0.5 }, rectQuad, w, h);
  assert.equal(hitRight?.type, "edge");
  assert.equal(hitRight?.index, 1);
  assert.equal(hitRight?.cursor, "ew-resize");

  const hitMove = hitTestQuad({ x: 0.5, y: 0.5 }, rectQuad, w, h);
  assert.equal(hitMove?.type, "move");

  // Dragging Top edge line moves TL.y and TR.y straight vertically while locking X!
  const draggedTop = applyQuadDrag(rectQuad, hitTop, { x: 0.5, y: 0.2 }, { x: 0.62, y: 0.35 }, w, h);
  assert.ok(Math.abs(draggedTop[0][0] - 0.2) < 1e-6);
  assert.ok(Math.abs(draggedTop[1][0] - 0.8) < 1e-6);
  assert.ok(Math.abs(draggedTop[0][1] - 0.35) < 1e-6);
  assert.ok(Math.abs(draggedTop[1][1] - 0.35) < 1e-6);
  assert.deepEqual(draggedTop[2], [0.8, 0.8]);
  assert.deepEqual(draggedTop[3], [0.2, 0.8]);

  // Dragging a tilted edge shifts both endpoints parallel along the edge normal
  const tilted = [[0.2, 0.2], [0.8, 0.3], [0.8, 0.8], [0.2, 0.8]];
  const hitTiltedTop = hitTestQuad({ x: 0.5, y: 0.25 }, tilted, w, h);
  const movedTilted = applyQuadDrag(tilted, hitTiltedTop, { x: 0.5, y: 0.25 }, { x: 0.5, y: 0.45 }, w, h);
  const origSlope = (tilted[1][1] - tilted[0][1]) / (tilted[1][0] - tilted[0][0]);
  const newSlope = (movedTilted[1][1] - movedTilted[0][1]) / (movedTilted[1][0] - movedTilted[0][0]);
  assert.ok(Math.abs(origSlope - newSlope) < 1e-4, "Tilted edge remains straight/parallel");

  // Dragging interior body translates all 4 vertices together clamped inside [0,1]
  const movedBox = applyQuadDrag(rectQuad, hitMove, { x: 0.5, y: 0.5 }, { x: 0.6, y: 0.45 }, w, h);
  assert.ok(Math.abs(movedBox[0][0] - 0.3) < 1e-6 && Math.abs(movedBox[0][1] - 0.15) < 1e-6);
  assert.ok(Math.abs(movedBox[2][0] - 0.9) < 1e-6 && Math.abs(movedBox[2][1] - 0.75) < 1e-6);

  // Straight Box snaps skewed quad to axis-aligned straight edges
  const rect = straightenQuadToRect([[0.18, 0.14], [0.82, 0.22], [0.88, 0.86], [0.12, 0.81]]);
  assert.deepEqual(rect, [[0.12, 0.14], [0.88, 0.14], [0.88, 0.86], [0.12, 0.86]]);
}

// 8. Test OmniFix client preset isolates letters and erases smudges, shadow, and stray dust
{
  const w = 360, h = 260;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      let lum = y > 140 ? 150 : 235;
      if (Math.hypot(x - 270, y - 65) < 28) lum -= 50; // Broad smudge/stain
      data[p] = lum;
      data[p + 1] = lum - 3;
      data[p + 2] = lum - 10;
      data[p + 3] = 255;
    }
  }
  // Margin 1x1 dust speck at (40, 40)
  const sp = (40 * w + 40) * 4;
  data[sp] = 90; data[sp + 1] = 90; data[sp + 2] = 95;
  // Crisp blue stroke + 'i' dot inside shadowed zone (y=170..215, x=80..180)
  for (let x = 80; x <= 180; x++) {
    for (let dy = 0; dy < 4; dy++) {
      const p = ((185 + dy) * w + x) * 4;
      data[p] = 18; data[p + 1] = 44; data[p + 2] = 152;
    }
  }
  const res = enhanceImageData({ width: w, height: h, data }, PRESET_DEFAULTS.omnifix);
  // Margin speck at (40, 40) erased to white
  assert.ok(res.data[sp] >= 250 && res.data[sp + 1] >= 250);
  // Broad smudge at (270, 65) wiped to white
  const sm = (65 * w + 270) * 4;
  assert.ok(res.data[sm] >= 250 && res.data[sm + 1] >= 250);
  // Shadowed blank region at (300, 220) wiped to white
  const sh = (220 * w + 300) * 4;
  assert.ok(res.data[sh] >= 250);
  // Real blue stroke in shadow preserved vivid blue
  const st = (186 * w + 130) * 4;
  assert.ok(res.data[st + 2] > res.data[st] + 30 && res.data[st] < 120);
}

// 9. Test clientEngine applying rotation and boundary to a certain range
{
  const { clientEngine } = await import("../docs/js/clientEngine.js");
  const sess = clientEngine.createSession();
  let prev = null;
  for (let i = 0; i < 5; i++) {
    prev = clientEngine.insertBlank(sess.session_id, prev).page.id;
  }
  const rotRes = clientEngine.applyTransform(sess.session_id, {
    scope: "range",
    page_range: "2-4",
    action: "rotate_cw",
  });
  assert.deepEqual(
    rotRes.session.pages.map((p) => p.transform.rotation),
    [0, 90, 90, 90, 0]
  );

  const quad = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]];
  const bRes = clientEngine.applyTransform(sess.session_id, {
    scope: "range",
    page_range: "1, 3-4",
    action: "set_page_quad",
    page_quad: quad,
    white_border_pct: 5,
  });
  assert.deepEqual(
    bRes.session.pages.map((p) => p.transform.page_quad),
    [quad, null, quad, quad, null]
  );
}

console.log("CLIENT_JS_TESTS_OK");
