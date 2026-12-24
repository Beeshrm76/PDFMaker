/** 100% client-side PDFMaker Studio engine for static GitHub Pages (github.io) deployment. */

import { PRESET_DEFAULTS, enhanceImageData } from "./clientFilters.js";
import {
  addWhiteBorderImageData,
  detectPageBoundaryImageData,
  transformQuadForAction,
  warpPageQuadImageData,
} from "./clientPageDetector.js";
import { buildDocxBlob, parseDocxToBlocks } from "./clientDocx.js";
import { parsePageRangeClient } from "./state.js";

const PAPER_SIZES_PT = {
  a4: [595.28, 841.89],
  letter: [612.0, 792.0],
  legal: [612.0, 1008.0],
};

let pdfjsPromise = null;
async function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("../vendor/pdf.min.mjs").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL(
        "../vendor/pdf.worker.min.mjs",
        import.meta.url
      ).href;
      return lib;
    });
  }
  return pdfjsPromise;
}

function uid(prefix = "") {
  return prefix + Math.random().toString(36).slice(2, 11);
}

function hexToRgb01(hex, def = [0.07, 0.09, 0.15]) {
  if (!hex) return def;
  let s = hex.trim().replace(/^#/, "");
  if (s.length === 3) s = s.split("").map((c) => c + c).join("");
  if (s.length !== 6) return def;
  const r = parseInt(s.slice(0, 2), 16);
  const g = parseInt(s.slice(2, 4), 16);
  const b = parseInt(s.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return def;
  return [r / 255, g / 255, b / 255];
}

function hexToRgbaCss(hex, opacity = 1) {
  const [r, g, b] = hexToRgb01(hex);
  return `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${opacity})`;
}

function canvasToBlob(canvas, type = "image/png", quality = 0.9) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("Canvas encoding failed"))),
      type,
      quality
    );
  });
}

function resolveScopeIndices(spec, pages) {
  const total = pages.length;
  if (!total) return [];
  const scope = spec.scope || "individual";
  if (scope === "all") return Array.from({ length: total }, (_, i) => i);
  if (scope === "individual") {
    if (!spec.page_id) return [0];
    const idx = pages.findIndex((p) => p.id === spec.page_id);
    if (idx < 0) throw new Error(`Page '${spec.page_id}' not found.`);
    return [idx];
  }
  if (scope === "selected") {
    const set = new Set(spec.page_ids || []);
    const matched = pages.map((p, i) => (set.has(p.id) ? i : -1)).filter((i) => i >= 0);
    if (!matched.length) throw new Error("No matching selected pages.");
    return matched;
  }
  if (scope === "range") {
    const { indices, error } = parsePageRangeClient(spec.page_range || "all", total);
    if (error) throw new Error(error);
    return indices;
  }
  throw new Error(`Unknown scope: ${scope}`);
}

function drawAnnotationsOnCanvas(ctx, w, h, annotations) {
  if (!annotations?.length) return;
  const strokeScale = w / 1000.0;
  const fontScale = h / 792.0;

  for (const ann of annotations) {
    const ax = ann.x * w;
    const ay = ann.y * h;
    const aw = (ann.w || 0) * w;
    const ah = (ann.h || 0) * h;
    const sw = Math.max(1, (ann.stroke_width || 3) * strokeScale);

    ctx.save();
    if (ann.kind === "whiteout" || ann.kind === "redact") {
      ctx.fillStyle =
        ann.kind === "whiteout"
          ? hexToRgbaCss(ann.fill_color || "#ffffff", ann.opacity ?? 1)
          : hexToRgbaCss("#0f172a", ann.opacity ?? 1);
      ctx.fillRect(ax, ay, aw, ah);
    } else if (ann.kind === "rect") {
      ctx.strokeStyle = hexToRgbaCss(ann.color, ann.opacity ?? 1);
      ctx.lineWidth = sw;
      if (ann.fill_color) {
        ctx.fillStyle = hexToRgbaCss(ann.fill_color, (ann.opacity ?? 1) * 0.35);
        ctx.fillRect(ax, ay, aw, ah);
      }
      ctx.strokeRect(ax, ay, aw, ah);
    } else if (ann.kind === "line" || ann.kind === "arrow") {
      const x2 = (ann.x2 ?? ann.x + (ann.w || 0)) * w;
      const y2 = (ann.y2 ?? ann.y + (ann.h || 0)) * h;
      ctx.strokeStyle = hexToRgbaCss(ann.color, ann.opacity ?? 1);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = sw;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (ann.kind === "arrow") {
        const angle = Math.atan2(y2 - ay, x2 - ax);
        const head = Math.max(8, sw * 4);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
      }
    } else if ((ann.kind === "pen" || ann.kind === "highlight") && ann.points?.length >= 2) {
      const alpha = (ann.opacity ?? 1) * (ann.kind === "highlight" ? 0.35 : 1.0);
      ctx.strokeStyle = hexToRgbaCss(ann.color, alpha);
      ctx.lineWidth = sw * (ann.kind === "highlight" ? 4.2 : 1.0);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(ann.points[0][0] * w, ann.points[0][1] * h);
      for (let i = 1; i < ann.points.length; i++) {
        ctx.lineTo(ann.points[i][0] * w, ann.points[i][1] * h);
      }
      ctx.stroke();
    } else if (ann.kind === "text" || ann.kind === "text_replace") {
      if (ann.kind === "text_replace" || ann.fill_color) {
        ctx.fillStyle = ann.fill_color || "#ffffff";
        ctx.fillRect(ax, ay, Math.max(aw, 16), Math.max(ah, 16));
      }
      if (ann.text) {
        const pxSize = Math.max(9, (ann.font_size || 16) * fontScale);
        ctx.font = `${ann.italic ? "italic " : ""}${ann.bold ? "bold " : ""}${pxSize}px Helvetica, Arial, sans-serif`;
        ctx.fillStyle = hexToRgbaCss(ann.color, ann.opacity ?? 1);
        ctx.textBaseline = "top";
        ann.text.split("\n").forEach((line, i) => {
          ctx.fillText(line, ax + 2, ay + 2 + i * pxSize * 1.28);
        });
      }
    }
    ctx.restore();
  }
}

async function renderTextBlocksToPdfBytes(blocks, pageSizeName = "a4") {
  const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const [pw, ph] = PAPER_SIZES_PT[pageSizeName] || PAPER_SIZES_PT.a4;
  const margin = 48;
  const maxWidth = pw - margin * 2;

  let page = pdfDoc.addPage([pw, ph]);
  let cursorY = ph - margin;

  const ensureSpace = (needed) => {
    if (cursorY - needed < margin) {
      page = pdfDoc.addPage([pw, ph]);
      cursorY = ph - margin;
    }
  };

  const wrapAndDraw = (text, size, usedFont, color = rgb(0.08, 0.1, 0.15), gapAfter = 8) => {
    const lineHeight = size * 1.42;
    const words = String(text || "").split(/\s+/);
    let line = "";
    for (const w of words) {
      const test = line ? `${line} ${w}` : w;
      if (usedFont.widthOfTextAtSize(test, size) > maxWidth && line) {
        ensureSpace(lineHeight);
        page.drawText(line, { x: margin, y: cursorY - size, size, font: usedFont, color });
        cursorY -= lineHeight;
        line = w;
      } else {
        line = test;
      }
    }
    if (line) {
      ensureSpace(lineHeight);
      page.drawText(line, { x: margin, y: cursorY - size, size, font: usedFont, color });
      cursorY -= lineHeight;
    }
    cursorY -= gapAfter;
  };

  for (const blk of blocks) {
    if (blk.kind === "h1") {
      wrapAndDraw(blk.text, 18, boldFont, rgb(0.05, 0.09, 0.16), 10);
    } else if (blk.kind === "h2") {
      wrapAndDraw(blk.text, 14, boldFont, rgb(0.12, 0.16, 0.24), 8);
    } else if (blk.kind === "table" && blk.rows?.length) {
      for (const row of blk.rows) {
        wrapAndDraw(row.join("   |   "), 10, font, rgb(0.15, 0.2, 0.28), 4);
      }
      cursorY -= 6;
    } else {
      wrapAndDraw(blk.text, 11, font, rgb(0.1, 0.12, 0.18), 6);
    }
  }

  return pdfDoc.save();
}

function plainOrMdToBlocks(text, isMd) {
  const lines = String(text || "").split(/\r?\n/);
  const blocks = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (isMd && t.startsWith("# ")) {
      blocks.push({ kind: "h1", text: t.slice(2) });
    } else if (isMd && (t.startsWith("## ") || t.startsWith("### "))) {
      blocks.push({ kind: "h2", text: t.replace(/^#{2,3}\s+/, "") });
    } else if (isMd && (t.startsWith("- ") || t.startsWith("* "))) {
      blocks.push({ kind: "p", text: "• " + t.slice(2) });
    } else {
      blocks.push({ kind: "p", text: raw });
    }
  }
  return blocks;
}

class ClientEngine {
  constructor() {
    this.sessions = new Map();
    this.assets = new Map(); // assetId -> { kind: 'image'|'pdf', bitmap?, bytes?, pdfDocPromise? }
    this.previewCache = new Map(); // cacheKey -> objectUrl
  }

  createSession() {
    const now = new Date().toISOString();
    const session = {
      session_id: uid("local_"),
      created_at: now,
      updated_at: now,
      pages: [],
    };
    this.sessions.set(session.session_id, session);
    return structuredClone(session);
  }

  getSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error("Session not found.");
    return structuredClone(s);
  }

  _requireSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error("Session not found.");
    return s;
  }

  async uploadFilesUnlimited(sessionId, fileList, onProgress) {
    const s = this._requireSession(sessionId);
    const files = Array.from(fileList || []);
    const addedIds = [];
    let done = 0;

    for (const file of files) {
      const name = file.name || "untitled";
      const ext = name.includes(".") ? "." + name.split(".").pop().toLowerCase() : "";

      if ([".png", ".jpg", ".jpeg", ".jfif", ".webp", ".bmp", ".gif", ".tif", ".tiff"].includes(ext)) {
        const bitmap = await createImageBitmap(file);
        const assetId = uid("img_");
        this.assets.set(assetId, { kind: "image", bitmap });
        const rec = {
          id: uid("pg_"),
          source_type: "image",
          source_filename: name,
          source_file_rel: assetId,
          source_page_index: 0,
          orig_width: bitmap.width,
          orig_height: bitmap.height,
          has_native_text: false,
          transform: {
            rotation: 0,
            fine_angle: 0,
            flip_h: false,
            flip_v: false,
            crop: null,
            page_quad: null,
            white_border_pct: 0,
            edge_clean_pct: 0,
          },
          filter: { ...PRESET_DEFAULTS.none },
          annotations: [],
        };
        s.pages.push(rec);
        addedIds.push(rec.id);
      } else if (ext === ".pdf" || [".docx", ".txt", ".md", ".markdown", ".csv", ".log"].includes(ext)) {
        let pdfBytes;
        let hasTextDefault = false;
        if (ext === ".pdf") {
          pdfBytes = new Uint8Array(await file.arrayBuffer());
        } else {
          const buf = await file.arrayBuffer();
          let blocks;
          if (ext === ".docx") {
            blocks = await parseDocxToBlocks(buf);
          } else {
            const text = new TextDecoder().decode(buf);
            blocks = plainOrMdToBlocks(text, ext === ".md" || ext === ".markdown");
          }
          pdfBytes = await renderTextBlocksToPdfBytes(blocks, "a4");
          hasTextDefault = true;
        }

        const pdfjs = await getPdfJs();
        const pdfDoc = await pdfjs.getDocument({ data: pdfBytes.slice() }).promise;
        const assetId = uid("pdf_");
        this.assets.set(assetId, { kind: "pdf", bytes: pdfBytes, pdfDoc });

        for (let pno = 0; pno < pdfDoc.numPages; pno++) {
          const page = await pdfDoc.getPage(pno + 1);
          const vp = page.getViewport({ scale: 1.0 });
          let hasTxt = hasTextDefault;
          if (!hasTxt) {
            const tc = await page.getTextContent();
            hasTxt = tc.items.some((it) => it.str && it.str.trim());
          }
          const rec = {
            id: uid("pg_"),
            source_type: "pdf",
            source_filename: `${name} (p.${pno + 1})`,
            source_file_rel: assetId,
            source_page_index: pno,
            orig_width: Math.round(vp.width),
            orig_height: Math.round(vp.height),
            has_native_text: hasTxt,
            transform: {
              rotation: 0,
              fine_angle: 0,
              flip_h: false,
              flip_v: false,
              crop: null,
              page_quad: null,
              white_border_pct: 0,
              edge_clean_pct: 0,
            },
            filter: { ...PRESET_DEFAULTS.none },
            annotations: [],
          };
          s.pages.push(rec);
          addedIds.push(rec.id);
        }
      } else {
        throw new Error(`Unsupported file type '${ext}' for '${name}'.`);
      }

      done++;
      if (onProgress) onProgress(done, files.length, addedIds.length);
    }

    s.updated_at = new Date().toISOString();
    return {
      session: structuredClone(s),
      addedCount: addedIds.length,
      lastAddedIds: addedIds,
    };
  }

  async _renderSourceOrientedCanvas(page, maxDim, includeQuad = true) {
    let baseCanvas = document.createElement("canvas");
    if (page.source_type === "blank") {
      let w = page.orig_width, h = page.orig_height;
      if (maxDim && Math.max(w, h) > maxDim) {
        const sc = maxDim / Math.max(w, h);
        w = Math.max(1, Math.round(w * sc));
        h = Math.max(1, Math.round(h * sc));
      }
      baseCanvas.width = w;
      baseCanvas.height = h;
      const ctx = baseCanvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
    } else if (page.source_type === "image") {
      const asset = this.assets.get(page.source_file_rel);
      const bmp = asset.bitmap;
      let w = bmp.width, h = bmp.height;
      if (maxDim && Math.max(w, h) > maxDim * 1.35) {
        const sc = (maxDim * 1.35) / Math.max(w, h);
        w = Math.max(1, Math.round(w * sc));
        h = Math.max(1, Math.round(h * sc));
      }
      baseCanvas.width = w;
      baseCanvas.height = h;
      baseCanvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    } else if (page.source_type === "pdf") {
      const asset = this.assets.get(page.source_file_rel);
      const pdfPage = await asset.pdfDoc.getPage(page.source_page_index + 1);
      const vp1 = pdfPage.getViewport({ scale: 1.0 });
      const targetDim = maxDim || 1800;
      const scale = Math.min(2.6, Math.max(0.5, targetDim / Math.max(vp1.width, vp1.height)));
      const vp = pdfPage.getViewport({ scale });
      baseCanvas.width = Math.max(1, Math.round(vp.width));
      baseCanvas.height = Math.max(1, Math.round(vp.height));
      const ctx = baseCanvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, baseCanvas.width, baseCanvas.height);
      await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
    }

    // Apply rotation + flip
    const t = page.transform;
    const rot = ((t.rotation || 0) % 360 + 360) % 360;
    const swap = rot === 90 || rot === 270;
    const rw = swap ? baseCanvas.height : baseCanvas.width;
    const rh = swap ? baseCanvas.width : baseCanvas.height;

    const orientCanvas = document.createElement("canvas");
    orientCanvas.width = rw;
    orientCanvas.height = rh;
    const octx = orientCanvas.getContext("2d");
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, rw, rh);
    octx.translate(rw / 2, rh / 2);
    octx.scale(t.flip_h ? -1 : 1, t.flip_v ? -1 : 1);
    octx.rotate((rot * Math.PI) / 180);
    octx.drawImage(baseCanvas, -baseCanvas.width / 2, -baseCanvas.height / 2);

    let workCanvas = orientCanvas;

    if (includeQuad && t.page_quad && t.page_quad.length === 4) {
      const ctx = workCanvas.getContext("2d");
      const imgData = ctx.getImageData(0, 0, workCanvas.width, workCanvas.height);
      const warped = warpPageQuadImageData(imgData, t.page_quad, t.edge_clean_pct || 0);
      const wc = document.createElement("canvas");
      wc.width = warped.width;
      wc.height = warped.height;
      wc.getContext("2d").putImageData(new ImageData(warped.data, warped.width, warped.height), 0, 0);
      workCanvas = wc;
    }

    if (includeQuad && Math.abs(t.fine_angle || 0) > 0.05) {
      const rad = (t.fine_angle * Math.PI) / 180;
      const w0 = workCanvas.width, h0 = workCanvas.height;
      const nw = Math.round(Math.abs(w0 * Math.cos(rad)) + Math.abs(h0 * Math.sin(rad)));
      const nh = Math.round(Math.abs(w0 * Math.sin(rad)) + Math.abs(h0 * Math.cos(rad)));
      const rc = document.createElement("canvas");
      rc.width = nw;
      rc.height = nh;
      const rctx = rc.getContext("2d");
      rctx.fillStyle = "#ffffff";
      rctx.fillRect(0, 0, nw, nh);
      rctx.translate(nw / 2, nh / 2);
      rctx.rotate(rad);
      rctx.drawImage(workCanvas, -w0 / 2, -h0 / 2);
      workCanvas = rc;
    }

    if (includeQuad && t.crop) {
      const c = t.crop;
      const w0 = workCanvas.width, h0 = workCanvas.height;
      const x0 = Math.max(0, Math.min(w0 - 1, Math.round(c.x * w0)));
      const y0 = Math.max(0, Math.min(h0 - 1, Math.round(c.y * h0)));
      const cw = Math.max(1, Math.min(w0 - x0, Math.round(c.w * w0)));
      const ch = Math.max(1, Math.min(h0 - y0, Math.round(c.h * h0)));
      if (cw !== w0 || ch !== h0) {
        const cc = document.createElement("canvas");
        cc.width = cw;
        cc.height = ch;
        cc.getContext("2d").drawImage(workCanvas, x0, y0, cw, ch, 0, 0, cw, ch);
        workCanvas = cc;
      }
    }

    if (maxDim && Math.max(workCanvas.width, workCanvas.height) > maxDim) {
      const sc = maxDim / Math.max(workCanvas.width, workCanvas.height);
      const dc = document.createElement("canvas");
      dc.width = Math.max(1, Math.round(workCanvas.width * sc));
      dc.height = Math.max(1, Math.round(workCanvas.height * sc));
      dc.getContext("2d").drawImage(workCanvas, 0, 0, dc.width, dc.height);
      workCanvas = dc;
    }

    return workCanvas;
  }

  async renderPageCanvas(sessionId, pageId, { variant = "editor", includeAnnotations = false, maxDim = null, overrideFilter = null } = {}) {
    const s = this._requireSession(sessionId);
    const page = s.pages.find((p) => p.id === pageId);
    if (!page) throw new Error("Page not found.");

    const targetDim = maxDim || (variant === "thumb" ? 320 : 1400);
    const isRawOriented = variant === "raw_oriented";
    const canvas = await this._renderSourceOrientedCanvas(page, targetDim, !isRawOriented);

    const filterToUse = overrideFilter || (variant !== "original" && !isRawOriented ? page.filter : null);
    if (filterToUse && filterToUse.preset !== "none") {
      const ctx = canvas.getContext("2d");
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const enhanced = enhanceImageData(imgData, filterToUse);
      ctx.putImageData(new ImageData(enhanced.data, enhanced.width, enhanced.height), 0, 0);
    }

    let finalCanvas = canvas;
    if (!isRawOriented && (page.transform.white_border_pct || 0) > 0) {
      const ctx = finalCanvas.getContext("2d");
      const imgData = ctx.getImageData(0, 0, finalCanvas.width, finalCanvas.height);
      const bordered = addWhiteBorderImageData(imgData, page.transform.white_border_pct);
      const bc = document.createElement("canvas");
      bc.width = bordered.width;
      bc.height = bordered.height;
      bc.getContext("2d").putImageData(new ImageData(bordered.data, bordered.width, bordered.height), 0, 0);
      finalCanvas = bc;
    }

    if (includeAnnotations && page.annotations?.length) {
      drawAnnotationsOnCanvas(finalCanvas.getContext("2d"), finalCanvas.width, finalCanvas.height, page.annotations);
    }
    return finalCanvas;
  }

  async resolvePreviewSrc(sessionId, pageId, variant = "editor", includeAnnotations = false) {
    const s = this._requireSession(sessionId);
    const page = s.pages.find((p) => p.id === pageId);
    if (!page) throw new Error("Page not found.");
    const sig = JSON.stringify({
      v: variant,
      ia: includeAnnotations,
      t: page.transform,
      f: page.filter,
      a: page.annotations,
    });
    const cacheKey = `${sessionId}|${pageId}|${sig}`;
    if (this.previewCache.has(cacheKey)) {
      const hit = this.previewCache.get(cacheKey);
      this.previewCache.delete(cacheKey);
      this.previewCache.set(cacheKey, hit);
      return hit;
    }

    const canvas = await this.renderPageCanvas(sessionId, pageId, {
      variant,
      includeAnnotations,
    });
    const blob = await canvasToBlob(canvas, variant === "thumb" ? "image/jpeg" : "image/png", 0.84);
    const url = URL.createObjectURL(blob);
    this.previewCache.set(cacheKey, url);
    if (this.previewCache.size > 100) {
      const oldestKey = this.previewCache.keys().next().value;
      URL.revokeObjectURL(this.previewCache.get(oldestKey));
      this.previewCache.delete(oldestKey);
    }
    return url;
  }

  async previewFilterBlob(sessionId, pageId, filterSettings) {
    const canvas = await this.renderPageCanvas(sessionId, pageId, {
      variant: "editor",
      includeAnnotations: false,
      maxDim: 1200,
      overrideFilter: filterSettings,
    });
    return canvasToBlob(canvas, "image/png");
  }

  async getTextBlocks(sessionId, pageId) {
    const s = this._requireSession(sessionId);
    const page = s.pages.find((p) => p.id === pageId);
    if (!page || page.source_type !== "pdf") return { blocks: [] };
    const asset = this.assets.get(page.source_file_rel);
    const pdfPage = await asset.pdfDoc.getPage(page.source_page_index + 1);
    const vp = pdfPage.getViewport({ scale: 1.0 });
    const pw = Math.max(1, vp.width);
    const ph = Math.max(1, vp.height);
    const tc = await pdfPage.getTextContent();

    const blocks = [];
    tc.items.forEach((item, idx) => {
      const txt = (item.str || "").trim();
      if (!txt) return;
      const tr = item.transform; // [a, b, c, d, tx, ty]
      const x = tr[4] / pw;
      const hNorm = Math.max(0.015, (item.height || Math.abs(tr[3]) || 12) / ph);
      const y = Math.max(0, 1.0 - tr[5] / ph - hNorm);
      const wNorm = Math.max(0.02, (item.width || txt.length * 6) / pw);
      blocks.push({
        block_id: `blk_${idx}`,
        x: Math.min(0.98, Math.max(0, x)),
        y: Math.min(0.98, Math.max(0, y)),
        w: Math.min(1.0 - x, wNorm),
        h: Math.min(1.0 - y, hNorm * 1.2),
        text: item.str,
        font_size: Math.round(((item.height || 12) * 792) / ph),
        color: "#111827",
        bold: false,
        italic: false,
      });
    });
    return { blocks };
  }

  applyTransform(sessionId, req) {
    const s = this._requireSession(sessionId);
    const indices = resolveScopeIndices(req, s.pages);
    for (const idx of indices) {
      const t = s.pages[idx].transform;
      if (["rotate_cw", "rotate_ccw", "rotate_180", "flip_h", "flip_v"].includes(req.action)) {
        if (req.action === "rotate_cw") t.rotation = (t.rotation + 90) % 360;
        else if (req.action === "rotate_ccw") t.rotation = (t.rotation + 270) % 360;
        else if (req.action === "rotate_180") t.rotation = (t.rotation + 180) % 360;
        else if (req.action === "flip_h") t.flip_h = !t.flip_h;
        else if (req.action === "flip_v") t.flip_v = !t.flip_v;
        if (t.page_quad) t.page_quad = transformQuadForAction(t.page_quad, req.action);
      } else if (req.action === "set_fine_angle" && req.fine_angle != null) {
        t.fine_angle = req.fine_angle;
      } else if (req.action === "set_crop") {
        t.crop = req.crop;
      } else if (req.action === "set_page_quad") {
        t.page_quad = req.page_quad ? structuredClone(req.page_quad) : null;
        if (req.white_border_pct != null) t.white_border_pct = req.white_border_pct;
        if (req.edge_clean_pct != null) t.edge_clean_pct = req.edge_clean_pct;
      } else if (req.action === "set_white_border") {
        if (req.white_border_pct != null) t.white_border_pct = req.white_border_pct;
        if (req.edge_clean_pct != null) t.edge_clean_pct = req.edge_clean_pct;
      } else if (req.action === "reset_transform") {
        s.pages[idx].transform = {
          rotation: 0, fine_angle: 0, flip_h: false, flip_v: false,
          crop: null, page_quad: null, white_border_pct: 0, edge_clean_pct: 0,
        };
      }
    }
    return { session: structuredClone(s), affected_indices: indices };
  }

  applyFilter(sessionId, req) {
    const s = this._requireSession(sessionId);
    const indices = resolveScopeIndices(req, s.pages);
    for (const idx of indices) {
      s.pages[idx].filter = { ...req.filter };
    }
    return { session: structuredClone(s), affected_indices: indices };
  }

  async detectPageQuad(sessionId, pageId) {
    const s = this._requireSession(sessionId);
    const page = s.pages.find((p) => p.id === pageId);
    if (!page) throw new Error("Page not found.");
    const canvas = await this._renderSourceOrientedCanvas(page, 640, false);
    const imgData = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    return detectPageBoundaryImageData(imgData);
  }

  async autoDetectPage(sessionId, req) {
    const s = this._requireSession(sessionId);
    const indices = resolveScopeIndices(req, s.pages);
    const detections = [];
    for (const idx of indices) {
      const page = s.pages[idx];
      let det = { quad: null, detected: false, confidence: 0 };
      if (req.apply_boundary) {
        const canvas = await this._renderSourceOrientedCanvas(page, 640, false);
        const imgData = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
        det = detectPageBoundaryImageData(imgData);
        if (det.detected) {
          page.transform.page_quad = det.quad;
          page.transform.edge_clean_pct = req.edge_clean_pct ?? 1.4;
        }
      }
      page.transform.white_border_pct = req.white_border_pct ?? 5.0;
      if (req.auto_clean_paper && page.filter.preset === "none") {
        page.filter = { ...PRESET_DEFAULTS.handwritten_clean };
      }
      detections.push({ page_id: page.id, page_index: idx, ...det });
    }
    return { session: structuredClone(s), detections };
  }

  reorderPages(sessionId, pageIds) {
    const s = this._requireSession(sessionId);
    const map = new Map(s.pages.map((p) => [p.id, p]));
    const next = [];
    const seen = new Set();
    for (const id of pageIds) {
      if (map.has(id) && !seen.has(id)) {
        next.push(map.get(id));
        seen.add(id);
      }
    }
    for (const p of s.pages) if (!seen.has(p.id)) next.push(p);
    s.pages = next;
    return { session: structuredClone(s) };
  }

  deletePages(sessionId, pageIds) {
    const s = this._requireSession(sessionId);
    const drop = new Set(pageIds);
    s.pages = s.pages.filter((p) => !drop.has(p.id));
    return { session: structuredClone(s) };
  }

  insertBlank(sessionId, afterPageId) {
    const s = this._requireSession(sessionId);
    const blank = {
      id: uid("pg_"),
      source_type: "blank",
      source_filename: "Blank Page",
      source_file_rel: "",
      source_page_index: 0,
      orig_width: 1240,
      orig_height: 1754,
      has_native_text: false,
      transform: {
        rotation: 0, fine_angle: 0, flip_h: false, flip_v: false,
        crop: null, page_quad: null, white_border_pct: 0, edge_clean_pct: 0,
      },
      filter: { ...PRESET_DEFAULTS.none },
      annotations: [],
    };
    const idx = afterPageId ? s.pages.findIndex((p) => p.id === afterPageId) : s.pages.length - 1;
    s.pages.splice(idx + 1, 0, blank);
    return { session: structuredClone(s), page: structuredClone(blank) };
  }

  duplicatePage(sessionId, pageId) {
    const s = this._requireSession(sessionId);
    const idx = s.pages.findIndex((p) => p.id === pageId);
    if (idx < 0) throw new Error("Page not found.");
    const clone = structuredClone(s.pages[idx]);
    clone.id = uid("pg_");
    clone.source_filename += " (Copy)";
    s.pages.splice(idx + 1, 0, clone);
    return { session: structuredClone(s), page: structuredClone(clone) };
  }

  saveAnnotations(sessionId, pageId, annotations) {
    const s = this._requireSession(sessionId);
    const page = s.pages.find((p) => p.id === pageId);
    if (!page) throw new Error("Page not found.");
    page.annotations = structuredClone(annotations || []);
    return { session: structuredClone(s) };
  }

  async exportPdf(sessionId, payload) {
    const s = this._requireSession(sessionId);
    const indices = resolveScopeIndices(payload, s.pages);
    const selected = indices.map((i) => s.pages[i]);
    if (!selected.length) throw new Error("No pages selected to export.");

    const { PDFDocument, StandardFonts, rgb, degrees } = window.PDFLib;
    const outPdf = await PDFDocument.create();
    const helv = await outPdf.embedFont(StandardFonts.Helvetica);
    const helvBold = await outPdf.embedFont(StandardFonts.HelveticaBold);
    const loadedSrcPdfs = new Map();

    const marginPt = Number(payload.margin_pt || 0);
    const dpi = Number(payload.dpi || 200);
    const maxRenderDim = Math.round((dpi / 150) * 1650);

    for (let i = 0; i < selected.length; i++) {
      const page = selected[i];
      const canPreserveVector =
        page.source_type === "pdf" &&
        page.filter.preset === "none" &&
        !page.transform.flip_h &&
        !page.transform.flip_v &&
        !page.transform.page_quad &&
        !(page.transform.white_border_pct > 0) &&
        !page.transform.crop &&
        Math.abs(page.transform.fine_angle || 0) < 0.05 &&
        !page.annotations?.length &&
        payload.page_size === "original" &&
        marginPt === 0;

      let outPage;
      if (canPreserveVector) {
        if (!loadedSrcPdfs.has(page.source_file_rel)) {
          const asset = this.assets.get(page.source_file_rel);
          loadedSrcPdfs.set(page.source_file_rel, await PDFDocument.load(asset.bytes));
        }
        const srcDoc = loadedSrcPdfs.get(page.source_file_rel);
        const [copied] = await outPdf.copyPages(srcDoc, [page.source_page_index]);
        const curRot = copied.getRotation().angle || 0;
        copied.setRotation(degrees((curRot + (page.transform.rotation || 0)) % 360));
        outPage = outPdf.addPage(copied);
      } else {
        const canvas = await this.renderPageCanvas(sessionId, page.id, {
          variant: "editor",
          includeAnnotations: true,
          maxDim: maxRenderDim,
        });
        const pxToPt = 72.0 / 150.0;
        const natW = canvas.width * pxToPt;
        const natH = canvas.height * pxToPt;
        let [pw, ph] = payload.page_size === "original" ? [natW, natH] : (PAPER_SIZES_PT[payload.page_size] || [natW, natH]);
        if (payload.orientation === "portrait" && pw > ph) [pw, ph] = [ph, pw];
        else if (payload.orientation === "landscape" && ph > pw) [pw, ph] = [ph, pw];
        else if (payload.orientation === "auto" && payload.page_size !== "original") {
          if (natW > natH && pw < ph) [pw, ph] = [ph, pw];
          else if (natH > natW && ph < pw) [pw, ph] = [ph, pw];
        }
        outPage = outPdf.addPage([pw, ph]);
        const avW = Math.max(10, pw - 2 * marginPt);
        const avH = Math.max(10, ph - 2 * marginPt);
        const sc = Math.min(avW / natW, avH / natH);
        const dw = natW * sc, dh = natH * sc;
        const dx = (pw - dw) / 2, dy = (ph - dh) / 2;

        const isBw =
          page.filter.preset === "handwritten_bw" ||
          page.filter.preset === "bleed_through_killer" ||
          (page.filter.preset === "omnifix" && page.filter.preserve_color === false);
        const blob = await canvasToBlob(canvas, isBw ? "image/png" : "image/jpeg", 0.88);
        const ab = await blob.arrayBuffer();
        const imgObj = isBw ? await outPdf.embedPng(ab) : await outPdf.embedJpg(ab);
        outPage.drawImage(imgObj, { x: dx, y: dy, width: dw, height: dh });
      }
      if (i % 3 === 2) await new Promise((r) => setTimeout(r, 0));

      const { width: pw, height: ph } = outPage.getSize();
      if (payload.page_numbers) {
        const label = `Page ${i + 1} of ${selected.length}`;
        const tw = helv.widthOfTextAtSize(label, 9.5);
        outPage.drawText(label, {
          x: (pw - tw) / 2,
          y: 12,
          size: 9.5,
          font: helv,
          color: rgb(0.35, 0.4, 0.48),
        });
      }
      if (payload.watermark && payload.watermark.trim()) {
        const wm = payload.watermark.trim();
        outPage.drawText(wm, {
          x: pw * 0.14,
          y: ph * 0.46,
          size: Math.min(46, Math.max(20, pw * 0.065)),
          font: helvBold,
          color: rgb(0.62, 0.66, 0.72),
          opacity: 0.25,
        });
      }
    }

    const pdfBytes = await outPdf.save();
    let fname = (payload.filename || "pdfmaker_document.pdf").trim();
    if (!fname.toLowerCase().endsWith(".pdf")) fname += ".pdf";
    return {
      blob: new Blob([pdfBytes], { type: "application/pdf" }),
      filename: fname,
    };
  }

  async exportDocs(sessionId, payload) {
    const s = this._requireSession(sessionId);
    const indices = resolveScopeIndices(payload, s.pages);
    const selected = indices.map((i) => s.pages[i]);
    if (!selected.length) throw new Error("No pages selected.");

    const items = [];
    for (const page of selected) {
      const canvas = await this.renderPageCanvas(sessionId, page.id, {
        variant: "editor",
        includeAnnotations: true,
        maxDim: 1650,
      });
      const blob = await canvasToBlob(canvas, "image/png");
      const imgBytes = new Uint8Array(await blob.arrayBuffer());

      let textLines = [];
      if (page.source_type === "pdf" && page.has_native_text) {
        const asset = this.assets.get(page.source_file_rel);
        const pdfPage = await asset.pdfDoc.getPage(page.source_page_index + 1);
        const tc = await pdfPage.getTextContent();
        textLines = this._groupTextItemsToLines(tc.items);
      }
      for (const ann of page.annotations || []) {
        if ((ann.kind === "text" || ann.kind === "text_replace") && ann.text) {
          textLines.push(ann.text);
        }
      }

      const mode = payload.mode || "auto";
      const useEditable =
        mode === "editable" ||
        (mode === "auto" && page.has_native_text && page.filter.preset === "none" && !page.transform.page_quad);
      const useHybrid = mode === "hybrid";

      items.push({
        textLines,
        imageBytes: imgBytes,
        width: canvas.width,
        height: canvas.height,
        includeText: (useEditable || useHybrid) && textLines.length > 0,
        includeImage: !useEditable || useHybrid || textLines.length === 0,
      });
    }

    const docxBlob = await buildDocxBlob(items, { title: payload.title || null });
    let fname = (payload.filename || "pdfmaker_document.docx").trim();
    if (!fname.toLowerCase().endsWith(".docx")) fname += ".docx";
    return { blob: docxBlob, filename: fname };
  }

  _groupTextItemsToLines(items) {
    const rows = new Map();
    for (const it of items || []) {
      if (!it.str) continue;
      const y = Math.round((it.transform?.[5] || 0) / 4) * 4;
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push({ x: it.transform?.[4] || 0, str: it.str });
    }
    const sortedYs = Array.from(rows.keys()).sort((a, b) => b - a);
    return sortedYs
      .map((y) =>
        rows
          .get(y)
          .sort((a, b) => a.x - b.x)
          .map((c) => c.str)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
      )
      .filter(Boolean);
  }

  async inspectPdf(file) {
    const pdfjs = await getPdfJs();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjs.getDocument({ data: bytes }).promise;
    return { filename: file.name, page_count: doc.numPages, size_bytes: file.size };
  }

  async combinePdfs(items, filename, addBookmarks) {
    const { PDFDocument } = window.PDFLib;
    const out = await PDFDocument.create();
    for (const item of items) {
      const bytes = new Uint8Array(await item.file.arrayBuffer());
      const src = await PDFDocument.load(bytes);
      const total = src.getPageCount();
      let indices;
      if (item.range && item.range.trim()) {
        const { indices: parsed, error } = parsePageRangeClient(item.range, total);
        if (error) throw new Error(`${item.file.name}: ${error}`);
        indices = parsed;
      } else {
        indices = Array.from({ length: total }, (_, i) => i);
      }
      const copied = await out.copyPages(src, indices);
      for (const p of copied) out.addPage(p);
    }
    if (out.getPageCount() === 0) throw new Error("No pages matched to combine.");
    const pdfBytes = await out.save();
    let outName = (filename || "combined_document.pdf").trim();
    if (!outName.toLowerCase().endsWith(".pdf")) outName += ".pdf";
    return {
      blob: new Blob([pdfBytes], { type: "application/pdf" }),
      filename: outName,
    };
  }

  async directPdfToDocs(file, mode = "auto", pageRange = "") {
    const pdfjs = await getPdfJs();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjs.getDocument({ data: bytes }).promise;
    let indices;
    if (pageRange && pageRange.trim()) {
      const { indices: parsed, error } = parsePageRangeClient(pageRange, doc.numPages);
      if (error) throw new Error(error);
      indices = parsed;
    } else {
      indices = Array.from({ length: doc.numPages }, (_, i) => i);
    }

    const items = [];
    for (const idx of indices) {
      const page = await doc.getPage(idx + 1);
      const tc = await page.getTextContent();
      const textLines = this._groupTextItemsToLines(tc.items);
      const vp = page.getViewport({ scale: 2.0 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const blob = await canvasToBlob(canvas, "image/png");
      const imgBytes = new Uint8Array(await blob.arrayBuffer());

      const hasText = textLines.length > 0;
      const useMode = mode === "auto" ? (hasText ? "editable" : "visual") : mode;
      items.push({
        textLines,
        imageBytes: imgBytes,
        width: canvas.width,
        height: canvas.height,
        includeText: useMode !== "visual" && hasText,
        includeImage: useMode === "visual" || useMode === "hybrid" || !hasText,
      });
    }
    const docxBlob = await buildDocxBlob(items);
    const fname = (file.name || "converted.pdf").replace(/\.pdf$/i, "") + ".docx";
    return { blob: docxBlob, filename: fname };
  }

  async directDocsToPdf(file, pageSize = "a4") {
    const ext = file.name.includes(".") ? "." + file.name.split(".").pop().toLowerCase() : "";
    const buf = await file.arrayBuffer();
    let blocks;
    if (ext === ".docx") {
      blocks = await parseDocxToBlocks(buf);
    } else {
      const text = new TextDecoder().decode(buf);
      blocks = plainOrMdToBlocks(text, ext === ".md" || ext === ".markdown");
    }
    const pdfBytes = await renderTextBlocksToPdfBytes(blocks, pageSize);
    const fname = (file.name || "document").replace(/\.[^.]+$/, "") + ".pdf";
    return {
      blob: new Blob([pdfBytes], { type: "application/pdf" }),
      filename: fname,
    };
  }
}

export const clientEngine = new ClientEngine();
export { PRESET_DEFAULTS };
