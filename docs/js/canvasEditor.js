/** Interactive 2D Canvas Editor for annotations, redactions, PDF text edits, and visual cropping. */

function uid() {
  return "ann_" + Math.random().toString(36).slice(2, 10);
}

function hexToRgba(hex, alpha = 1.0) {
  const s = (hex || "#111827").replace("#", "");
  const full = s.length === 3 ? s.split("").map((c) => c + c).join("") : s;
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function pointInQuad(pt, quad) {
  let inside = false;
  for (let i = 0, j = quad.length - 1; i < quad.length; j = i++) {
    const xi = quad[i][0], yi = quad[i][1];
    const xj = quad[j][0], yj = quad[j][1];
    const intersect = (yi > pt.y) !== (yj > pt.y) &&
      pt.x < ((xj - xi) * (pt.y - yi)) / ((yj - yi) || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function hitTestQuad(ptNorm, quadPts, cssWidth, cssHeight) {
  if (!quadPts || quadPts.length !== 4 || !cssWidth || !cssHeight) return null;
  const px = ptNorm.x * cssWidth;
  const py = ptNorm.y * cssHeight;
  const ptsPx = quadPts.map(([qx, qy]) => [qx * cssWidth, qy * cssHeight]);

  // 1. Check 4 corner handles first
  let bestCorner = -1;
  let bestCornerDist = 17;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(px - ptsPx[i][0], py - ptsPx[i][1]);
    if (d < bestCornerDist) {
      bestCornerDist = d;
      bestCorner = i;
    }
  }
  if (bestCorner >= 0) {
    return { type: "corner", index: bestCorner, cursor: "grab" };
  }

  // 2. Check 4 boundary lines (edges 0-1, 1-2, 2-3, 3-0)
  let bestEdge = -1;
  let bestEdgeDist = 14;
  let bestCursor = "move";
  for (let edgeIdx = 0; edgeIdx < 4; edgeIdx++) {
    const aIdx = edgeIdx;
    const bIdx = (edgeIdx + 1) % 4;
    const ax = ptsPx[aIdx][0], ay = ptsPx[aIdx][1];
    const bx = ptsPx[bIdx][0], by = ptsPx[bIdx][1];
    const vx = bx - ax, vy = by - ay;
    const len2 = vx * vx + vy * vy;
    const t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
    const nx = ax + t * vx;
    const ny = ay + t * vy;
    const d = Math.hypot(px - nx, py - ny);
    if (d < bestEdgeDist) {
      bestEdgeDist = d;
      bestEdge = edgeIdx;
      const avx = Math.abs(vx), avy = Math.abs(vy);
      if (avx >= 2.2 * avy) bestCursor = "ns-resize";
      else if (avy >= 2.2 * avx) bestCursor = "ew-resize";
      else bestCursor = vx * vy >= 0 ? "nesw-resize" : "nwse-resize";
    }
  }
  if (bestEdge >= 0) {
    return {
      type: "edge",
      index: bestEdge,
      aIdx: bestEdge,
      bIdx: (bestEdge + 1) % 4,
      cursor: bestCursor,
    };
  }

  // 3. Inside quad body drags entire boundary shape
  if (pointInQuad(ptNorm, quadPts)) {
    return { type: "move", index: -1, cursor: "move" };
  }
  return null;
}

export function applyQuadDrag(origQuad, target, startNorm, curNorm, cssWidth, cssHeight) {
  const next = origQuad.map((p) => [p[0], p[1]]);
  if (!target || !cssWidth || !cssHeight) return next;

  if (target.type === "corner") {
    next[target.index] = [clamp01(curNorm.x), clamp01(curNorm.y)];
    return next;
  }

  if (target.type === "move") {
    let minX = 1, maxX = 0, minY = 1, maxY = 0;
    for (const [qx, qy] of origQuad) {
      if (qx < minX) minX = qx;
      if (qx > maxX) maxX = qx;
      if (qy < minY) minY = qy;
      if (qy > maxY) maxY = qy;
    }
    const dx = Math.max(-minX, Math.min(1 - maxX, curNorm.x - startNorm.x));
    const dy = Math.max(-minY, Math.min(1 - maxY, curNorm.y - startNorm.y));
    return origQuad.map(([qx, qy]) => [clamp01(qx + dx), clamp01(qy + dy)]);
  }

  if (target.type === "edge") {
    const a = origQuad[target.aIdx];
    const b = origQuad[target.bIdx];
    const ax = a[0] * cssWidth, ay = a[1] * cssHeight;
    const bx = b[0] * cssWidth, by = b[1] * cssHeight;
    const ex = bx - ax, ey = by - ay;
    const elen = Math.hypot(ex, ey);
    const dxPx = (curNorm.x - startNorm.x) * cssWidth;
    const dyPx = (curNorm.y - startNorm.y) * cssHeight;

    if (elen < 2) {
      next[target.aIdx] = [clamp01(a[0] + dxPx / cssWidth), clamp01(a[1] + dyPx / cssHeight)];
      next[target.bIdx] = [clamp01(b[0] + dxPx / cssWidth), clamp01(b[1] + dyPx / cssHeight)];
      return next;
    }

    // Move edge strictly along its perpendicular normal so the boundary line stays parallel/straight
    const nx = -ey / elen;
    const ny = ex / elen;
    let s = dxPx * nx + dyPx * ny;

    let minS = -1e9;
    let maxS = 1e9;
    const constrainCoord = (coord, nComp, maxVal) => {
      if (Math.abs(nComp) <= 1e-6) return;
      const t0 = -coord / nComp;
      const t1 = (maxVal - coord) / nComp;
      const lo = Math.min(t0, t1);
      const hi = Math.max(t0, t1);
      minS = Math.max(minS, lo);
      maxS = Math.min(maxS, hi);
    };
    constrainCoord(ax, nx, cssWidth);
    constrainCoord(bx, nx, cssWidth);
    constrainCoord(ay, ny, cssHeight);
    constrainCoord(by, ny, cssHeight);
    if (minS <= maxS) {
      s = Math.max(minS, Math.min(maxS, s));
    }

    next[target.aIdx] = [clamp01((ax + s * nx) / cssWidth), clamp01((ay + s * ny) / cssHeight)];
    next[target.bIdx] = [clamp01((bx + s * nx) / cssWidth), clamp01((by + s * ny) / cssHeight)];
    return next;
  }

  return next;
}

export function straightenQuadToRect(quadPts) {
  if (!quadPts || quadPts.length !== 4) {
    return [[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]];
  }
  let minX = 1, maxX = 0, minY = 1, maxY = 0;
  for (const [qx, qy] of quadPts) {
    if (qx < minX) minX = qx;
    if (qx > maxX) maxX = qx;
    if (qy < minY) minY = qy;
    if (qy > maxY) maxY = qy;
  }
  minX = clamp01(minX);
  maxX = clamp01(maxX);
  minY = clamp01(minY);
  maxY = clamp01(maxY);
  if (maxX - minX < 0.04) {
    const cx = clamp01((minX + maxX) * 0.5);
    minX = clamp01(cx - 0.02);
    maxX = clamp01(cx + 0.02);
  }
  if (maxY - minY < 0.04) {
    const cy = clamp01((minY + maxY) * 0.5);
    minY = clamp01(cy - 0.02);
    maxY = clamp01(cy + 0.02);
  }
  return [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]];
}

export class CanvasEditor {
  constructor({
    canvas,
    frame,
    viewport,
    inlineBox,
    inlineInput,
    onAnnotationsChanged,
    onBeforeMutate,
  }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.frame = frame;
    this.viewport = viewport;
    this.inlineBox = inlineBox;
    this.inlineInput = inlineInput;
    this.onAnnotationsChanged = onAnnotationsChanged;
    this.onBeforeMutate = onBeforeMutate;

    this.tool = "select";
    this.spacePressed = false;
    this.style = {
      color: "#1d4ed8",
      fontSize: 16,
      strokeWidth: 3,
      bold: false,
      textBg: false,
    };

    this.annotations = [];
    this.selectedId = null;
    this.cropMode = false;
    this.cropRect = null; // {x, y, w, h} normalized
    this.quadMode = false;
    this.quadPts = null; // [[tlx,tly], [trx,try], [brx,bry], [blx,bly]] normalized
    this.hoverQuadPart = null;
    this.draft = null;
    this.dragAction = null; // { mode: 'move'|'resize'|'draw'|'crop'|'quad', ... }
    this.pendingTextEdit = null; // { mode: 'new'|'edit'|'replace', ... }

    this._bindEvents();
  }

  setAnnotations(list) {
    this.annotations = structuredClone(list || []);
    if (this.selectedId && !this.annotations.some((a) => a.id === this.selectedId)) {
      this.selectedId = null;
    }
    this.render();
  }

  setTool(tool) {
    this.tool = tool;
    if (tool !== "select") {
      this.selectedId = null;
    }
    this.canvas.style.cursor =
      tool === "pan" ? "grab" : tool === "select" ? "default" : tool === "text" ? "text" : "crosshair";
    this.render();
  }

  setCropMode(enabled, existingCrop = null) {
    this.cropMode = enabled;
    if (enabled) this.quadMode = false;
    this.cropRect = existingCrop ? { ...existingCrop } : null;
    this.canvas.style.cursor = enabled ? "crosshair" : this.tool === "select" ? "default" : "crosshair";
    this.render();
  }

  setQuadMode(enabled, existingQuad = null) {
    this.quadMode = enabled;
    if (enabled) this.cropMode = false;
    this.hoverQuadPart = null;
    this.quadPts = existingQuad && existingQuad.length === 4
      ? existingQuad.map((p) => [p[0], p[1]])
      : [[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]];
    this.canvas.style.cursor = enabled ? "default" : this.tool === "select" ? "default" : "crosshair";
    this.render();
  }

  straightenQuad() {
    if (!this.quadMode || !this.quadPts) return;
    this.quadPts = straightenQuadToRect(this.quadPts);
    this.render();
  }

  resize(cssWidth, cssHeight) {
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(cssWidth * dpr));
    this.canvas.height = Math.max(1, Math.round(cssHeight * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.cssWidth = cssWidth;
    this.cssHeight = cssHeight;
    this.render();
  }

  _normPoint(ev) {
    const rect = this.canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  }

  _annBounds(ann) {
    if (ann.kind === "line" || ann.kind === "arrow") {
      const x2 = ann.x2 ?? ann.x + ann.w;
      const y2 = ann.y2 ?? ann.y + ann.h;
      const x0 = Math.min(ann.x, x2);
      const y0 = Math.min(ann.y, y2);
      return {
        x: x0,
        y: y0,
        w: Math.max(0.015, Math.abs(x2 - ann.x)),
        h: Math.max(0.015, Math.abs(y2 - ann.y)),
      };
    }
    if ((ann.kind === "pen" || ann.kind === "highlight") && ann.points?.length) {
      let minX = 1, minY = 1, maxX = 0, maxY = 0;
      for (const [px, py] of ann.points) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      return {
        x: minX,
        y: minY,
        w: Math.max(0.015, maxX - minX),
        h: Math.max(0.015, maxY - minY),
      };
    }
    return {
      x: ann.x,
      y: ann.y,
      w: Math.max(0.03, ann.w || 0.12),
      h: Math.max(0.025, ann.h || 0.04),
    };
  }

  _hitTest(pt) {
    // Check resize handle on selected annotation first
    if (this.selectedId) {
      const sel = this.annotations.find((a) => a.id === this.selectedId);
      if (sel && sel.kind !== "pen" && sel.kind !== "highlight") {
        const b = this._annBounds(sel);
        const hx = b.x + b.w;
        const hy = b.y + b.h;
        if (Math.abs(pt.x - hx) < 0.02 && Math.abs(pt.y - hy) < 0.02) {
          return { ann: sel, part: "resize" };
        }
      }
    }
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      const ann = this.annotations[i];
      const b = this._annBounds(ann);
      if (
        pt.x >= b.x - 0.01 &&
        pt.x <= b.x + b.w + 0.01 &&
        pt.y >= b.y - 0.01 &&
        pt.y <= b.y + b.h + 0.01
      ) {
        return { ann, part: "body" };
      }
    }
    return null;
  }

  _bindEvents() {
    this.canvas.addEventListener("pointerdown", (ev) => {
      if (!this.cssWidth || !this.cssHeight) return;

      // Panning via Hand tool, Space+Drag, or middle mouse button
      if ((this.tool === "pan" || this.spacePressed || ev.button === 1) && this.viewport && !this.cropMode && !this.quadMode) {
        this.canvas.setPointerCapture(ev.pointerId);
        this.canvas.style.cursor = "grabbing";
        this.dragAction = {
          mode: "pan",
          startClientX: ev.clientX,
          startClientY: ev.clientY,
          origScrollLeft: this.viewport.scrollLeft,
          origScrollTop: this.viewport.scrollTop,
        };
        return;
      }

      const pt = this._normPoint(ev);

      if (this.quadMode && this.quadPts) {
        const hit = hitTestQuad(pt, this.quadPts, this.cssWidth, this.cssHeight);
        if (hit) {
          this.hoverQuadPart = hit;
          this.canvas.setPointerCapture(ev.pointerId);
          this.canvas.style.cursor = hit.type === "corner" ? "grabbing" : hit.cursor;
          this.dragAction = {
            mode: "quad",
            target: hit,
            startNorm: pt,
            origQuad: this.quadPts.map((p) => [p[0], p[1]]),
          };
          this.render();
        }
        return;
      }

      if (this.cropMode) {
        this.canvas.setPointerCapture(ev.pointerId);
        this.dragAction = { mode: "crop", startX: pt.x, startY: pt.y };
        this.cropRect = { x: pt.x, y: pt.y, w: 0.01, h: 0.01 };
        this.render();
        return;
      }

      if (this.tool === "select") {
        const hit = this._hitTest(pt);
        if (hit) {
          this.selectedId = hit.ann.id;
          this.onBeforeMutate?.();
          this.canvas.setPointerCapture(ev.pointerId);
          this.dragAction = {
            mode: hit.part === "resize" ? "resize" : "move",
            startX: pt.x,
            startY: pt.y,
            orig: structuredClone(hit.ann),
          };
        } else {
          this.selectedId = null;
        }
        this.render();
        return;
      }

      if (this.tool === "text") {
        this.openInlineTextEditor({
          mode: "new",
          x: pt.x,
          y: pt.y,
          w: Math.min(0.38, 1 - pt.x),
          h: 0.07,
          initialText: "",
        });
        return;
      }

      if (this.tool === "text_edit") {
        return; // handled by native-text-overlay DOM blocks
      }

      // Drawing tools
      this.canvas.setPointerCapture(ev.pointerId);
      if (this.tool === "pen" || this.tool === "highlight") {
        this.draft = {
          id: uid(),
          kind: this.tool,
          x: pt.x,
          y: pt.y,
          w: 0,
          h: 0,
          points: [[pt.x, pt.y]],
          color: this.tool === "highlight" ? "#facc15" : this.style.color,
          stroke_width: this.style.strokeWidth,
          opacity: 1.0,
        };
      } else if (this.tool === "line" || this.tool === "arrow") {
        this.draft = {
          id: uid(),
          kind: this.tool,
          x: pt.x,
          y: pt.y,
          w: 0,
          h: 0,
          x2: pt.x,
          y2: pt.y,
          color: this.style.color,
          stroke_width: this.style.strokeWidth,
          opacity: 1.0,
        };
      } else {
        // rect, whiteout, redact
        this.draft = {
          id: uid(),
          kind: this.tool,
          x: pt.x,
          y: pt.y,
          w: 0,
          h: 0,
          color: this.style.color,
          fill_color: this.tool === "whiteout" ? "#ffffff" : this.tool === "redact" ? "#0f172a" : null,
          stroke_width: this.style.strokeWidth,
          opacity: 1.0,
        };
      }
      this.dragAction = { mode: "draw", startX: pt.x, startY: pt.y };
      this.render();
    });

    this.canvas.addEventListener("pointermove", (ev) => {
      const pt = this._normPoint(ev);

      if (!this.dragAction) {
        if (this.quadMode && this.quadPts) {
          const hit = hitTestQuad(pt, this.quadPts, this.cssWidth, this.cssHeight);
          const changed =
            (hit?.type ?? null) !== (this.hoverQuadPart?.type ?? null) ||
            (hit?.index ?? -1) !== (this.hoverQuadPart?.index ?? -1);
          this.hoverQuadPart = hit;
          this.canvas.style.cursor = hit ? hit.cursor : "default";
          if (changed) this.render();
        }
        return;
      }

      if (this.dragAction.mode === "pan" && this.viewport) {
        this.viewport.scrollLeft = this.dragAction.origScrollLeft - (ev.clientX - this.dragAction.startClientX);
        this.viewport.scrollTop = this.dragAction.origScrollTop - (ev.clientY - this.dragAction.startClientY);
        return;
      }

      if (this.dragAction.mode === "quad" && this.quadPts) {
        this.quadPts = applyQuadDrag(
          this.dragAction.origQuad,
          this.dragAction.target,
          this.dragAction.startNorm,
          pt,
          this.cssWidth,
          this.cssHeight
        );
        this.render();
        return;
      }

      if (this.dragAction.mode === "crop") {
        const x = Math.min(this.dragAction.startX, pt.x);
        const y = Math.min(this.dragAction.startY, pt.y);
        const w = Math.max(0.02, Math.abs(pt.x - this.dragAction.startX));
        const h = Math.max(0.02, Math.abs(pt.y - this.dragAction.startY));
        this.cropRect = { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
        this.render();
        return;
      }

      if (this.dragAction.mode === "move" && this.selectedId) {
        const idx = this.annotations.findIndex((a) => a.id === this.selectedId);
        if (idx < 0) return;
        const dx = pt.x - this.dragAction.startX;
        const dy = pt.y - this.dragAction.startY;
        const orig = this.dragAction.orig;
        const ann = this.annotations[idx];
        ann.x = Math.max(0, Math.min(0.98, orig.x + dx));
        ann.y = Math.max(0, Math.min(0.98, orig.y + dy));
        if (orig.x2 != null) ann.x2 = orig.x2 + dx;
        if (orig.y2 != null) ann.y2 = orig.y2 + dy;
        if (orig.points) {
          ann.points = orig.points.map(([px, py]) => [px + dx, py + dy]);
        }
        this.render();
        return;
      }

      if (this.dragAction.mode === "resize" && this.selectedId) {
        const idx = this.annotations.findIndex((a) => a.id === this.selectedId);
        if (idx < 0) return;
        const ann = this.annotations[idx];
        if (ann.kind === "line" || ann.kind === "arrow") {
          ann.x2 = pt.x;
          ann.y2 = pt.y;
        } else {
          ann.w = Math.max(0.02, pt.x - ann.x);
          ann.h = Math.max(0.02, pt.y - ann.y);
        }
        this.render();
        return;
      }

      if (this.dragAction.mode === "draw" && this.draft) {
        if (this.draft.kind === "pen" || this.draft.kind === "highlight") {
          const pts = this.draft.points;
          const last = pts[pts.length - 1];
          if (Math.hypot(pt.x - last[0], pt.y - last[1]) > 0.002) {
            pts.push([pt.x, pt.y]);
          }
        } else if (this.draft.kind === "line" || this.draft.kind === "arrow") {
          this.draft.x2 = pt.x;
          this.draft.y2 = pt.y;
        } else {
          this.draft.x = Math.min(this.dragAction.startX, pt.x);
          this.draft.y = Math.min(this.dragAction.startY, pt.y);
          this.draft.w = Math.abs(pt.x - this.dragAction.startX);
          this.draft.h = Math.abs(pt.y - this.dragAction.startY);
        }
        this.render();
      }
    });

    const finishDrag = () => {
      if (!this.dragAction) return;
      const mode = this.dragAction.mode;
      this.dragAction = null;

      if (mode === "quad") {
        this.canvas.style.cursor = this.hoverQuadPart ? this.hoverQuadPart.cursor : "default";
        this.render();
        return;
      }

      if (mode === "pan") {
        this.canvas.style.cursor = this.tool === "pan" ? "grab" : this.tool === "select" ? "default" : "crosshair";
        return;
      }

      if (mode === "move" || mode === "resize") {
        this.onAnnotationsChanged?.(this.annotations);
        return;
      }

      if (mode === "draw" && this.draft) {
        const d = this.draft;
        this.draft = null;
        const validStroke = d.points && d.points.length >= 2;
        const validBox = d.w >= 0.008 && d.h >= 0.008;
        const validLine =
          (d.kind === "line" || d.kind === "arrow") &&
          Math.hypot((d.x2 ?? d.x) - d.x, (d.y2 ?? d.y) - d.y) >= 0.01;
        if (validStroke || validBox || validLine) {
          this.onBeforeMutate?.();
          this.annotations.push(d);
          this.selectedId = d.id;
          this.onAnnotationsChanged?.(this.annotations);
        }
        this.render();
      }
    };

    this.canvas.addEventListener("pointerup", finishDrag);
    this.canvas.addEventListener("pointercancel", finishDrag);
    this.canvas.addEventListener("pointerleave", () => {
      if (!this.dragAction && this.quadMode && this.hoverQuadPart) {
        this.hoverQuadPart = null;
        this.canvas.style.cursor = "default";
        this.render();
      }
    });

    this.canvas.addEventListener("dblclick", (ev) => {
      if (this.cropMode) return;
      const pt = this._normPoint(ev);
      const hit = this._hitTest(pt);
      if (hit && (hit.ann.kind === "text" || hit.ann.kind === "text_replace")) {
        this.openInlineTextEditor({
          mode: "edit",
          annId: hit.ann.id,
          x: hit.ann.x,
          y: hit.ann.y,
          w: hit.ann.w,
          h: hit.ann.h,
          initialText: hit.ann.text || "",
          styleOverride: {
            fontSize: hit.ann.font_size,
            color: hit.ann.color,
            bold: hit.ann.bold,
            fill_color: hit.ann.fill_color,
          },
        });
      }
    });
  }

  openInlineTextEditor(cfg) {
    this.pendingTextEdit = cfg;
    this.inlineInput.value = cfg.initialText || "";
    const px = Math.min(Math.max(8, cfg.x * (this.cssWidth || 600)), Math.max(8, (this.cssWidth || 600) - 220));
    const py = Math.min(Math.max(8, cfg.y * (this.cssHeight || 800)), Math.max(8, (this.cssHeight || 800) - 90));
    this.inlineBox.style.left = `${px}px`;
    this.inlineBox.style.top = `${py}px`;
    this.inlineBox.classList.remove("hidden");
    this.inlineInput.focus();
  }

  commitInlineText() {
    if (!this.pendingTextEdit) return;
    const text = this.inlineInput.value.trim();
    const cfg = this.pendingTextEdit;
    this.pendingTextEdit = null;
    this.inlineBox.classList.add("hidden");

    if (!text) return;
    this.onBeforeMutate?.();

    if (cfg.mode === "edit") {
      const target = this.annotations.find((a) => a.id === cfg.annId);
      if (target) {
        target.text = text;
        target.font_size = cfg.styleOverride?.fontSize ?? this.style.fontSize;
        target.color = cfg.styleOverride?.color ?? this.style.color;
      }
    } else if (cfg.mode === "replace") {
      this.annotations.push({
        id: uid(),
        kind: "text_replace",
        x: cfg.x,
        y: cfg.y,
        w: Math.max(0.06, cfg.w),
        h: Math.max(0.025, cfg.h),
        text,
        font_size: cfg.fontSize || this.style.fontSize,
        font_family: "helvetica",
        bold: cfg.bold ?? this.style.bold,
        italic: cfg.italic ?? false,
        color: cfg.color || this.style.color,
        fill_color: "#ffffff",
        stroke_width: 2,
        opacity: 1.0,
      });
    } else {
      const lines = text.split("\n").length;
      const boxH = Math.max(0.04, lines * ((this.style.fontSize * 1.45) / 792));
      this.annotations.push({
        id: uid(),
        kind: "text",
        x: cfg.x,
        y: cfg.y,
        w: Math.max(0.22, cfg.w || 0.28),
        h: boxH,
        text,
        font_size: this.style.fontSize,
        font_family: "helvetica",
        bold: this.style.bold,
        italic: false,
        color: this.style.color,
        fill_color: this.style.textBg ? "#ffffff" : null,
        stroke_width: 2,
        opacity: 1.0,
      });
    }
    this.onAnnotationsChanged?.(this.annotations);
    this.render();
  }

  cancelInlineText() {
    this.pendingTextEdit = null;
    this.inlineBox.classList.add("hidden");
  }

  deleteSelected() {
    if (!this.selectedId) return false;
    this.onBeforeMutate?.();
    this.annotations = this.annotations.filter((a) => a.id !== this.selectedId);
    this.selectedId = null;
    this.onAnnotationsChanged?.(this.annotations);
    this.render();
    return true;
  }

  render() {
    const w = this.cssWidth || 1;
    const h = this.cssHeight || 1;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);

    const strokeScale = w / 1000.0;
    const fontScale = h / 792.0;

    const all = this.draft ? [...this.annotations, this.draft] : this.annotations;
    for (const ann of all) {
      const ax = ann.x * w;
      const ay = ann.y * h;
      const aw = ann.w * w;
      const ah = ann.h * h;
      const sw = Math.max(1, (ann.stroke_width || 3) * strokeScale);

      ctx.save();
      if (ann.kind === "whiteout" || ann.kind === "redact") {
        ctx.fillStyle =
          ann.kind === "whiteout"
            ? hexToRgba(ann.fill_color || "#ffffff", ann.opacity ?? 1)
            : hexToRgba("#0f172a", ann.opacity ?? 1);
        ctx.fillRect(ax, ay, aw, ah);
      } else if (ann.kind === "rect") {
        ctx.strokeStyle = hexToRgba(ann.color, ann.opacity ?? 1);
        ctx.lineWidth = sw;
        if (ann.fill_color) {
          ctx.fillStyle = hexToRgba(ann.fill_color, (ann.opacity ?? 1) * 0.35);
          ctx.fillRect(ax, ay, aw, ah);
        }
        ctx.strokeRect(ax, ay, aw, ah);
      } else if (ann.kind === "line" || ann.kind === "arrow") {
        const x2 = (ann.x2 ?? ann.x + ann.w) * w;
        const y2 = (ann.y2 ?? ann.y + ann.h) * h;
        ctx.strokeStyle = hexToRgba(ann.color, ann.opacity ?? 1);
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
        ctx.strokeStyle = hexToRgba(ann.color, alpha);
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
          ctx.fillStyle = hexToRgba(ann.color, ann.opacity ?? 1);
          ctx.textBaseline = "top";
          const lines = ann.text.split("\n");
          lines.forEach((line, i) => {
            ctx.fillText(line, ax + 2, ay + 2 + i * pxSize * 1.28);
          });
        }
      }
      ctx.restore();

      // Selection bounding box + resize corner
      if (ann.id === this.selectedId && !this.cropMode) {
        const b = this._annBounds(ann);
        ctx.save();
        ctx.strokeStyle = "#3b82f6";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(b.x * w, b.y * h, b.w * w, b.h * h);
        if (ann.kind !== "pen" && ann.kind !== "highlight") {
          ctx.setLineDash([]);
          ctx.fillStyle = "#3b82f6";
          ctx.fillRect((b.x + b.w) * w - 5, (b.y + b.h) * h - 5, 10, 10);
        }
        ctx.restore();
      }
    }

    // Quad 4-corner + draggable boundary lines overlay
    if (this.quadMode && this.quadPts && this.quadPts.length === 4) {
      const ptsPx = this.quadPts.map(([qx, qy]) => [qx * w, qy * h]);
      const activePart = this.dragAction?.mode === "quad" ? this.dragAction.target : this.hoverQuadPart;
      ctx.save();
      // Shade outside the quad using evenodd fill
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.moveTo(ptsPx[0][0], ptsPx[0][1]);
      ctx.lineTo(ptsPx[1][0], ptsPx[1][1]);
      ctx.lineTo(ptsPx[2][0], ptsPx[2][1]);
      ctx.lineTo(ptsPx[3][0], ptsPx[3][1]);
      ctx.closePath();
      ctx.fillStyle = "rgba(2, 6, 23, 0.58)";
      ctx.fill("evenodd");

      // Draw each of the 4 boundary lines + midpoint bar handle so straight edges can be dragged directly
      for (let edgeIdx = 0; edgeIdx < 4; edgeIdx++) {
        const a = ptsPx[edgeIdx];
        const b = ptsPx[(edgeIdx + 1) % 4];
        const isEdgeActive = activePart?.type === "edge" && activePart.index === edgeIdx;
        const isMoveActive = activePart?.type === "move";

        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.strokeStyle = isEdgeActive ? "#facc15" : isMoveActive ? "#7dd3fc" : "#38bdf8";
        ctx.lineWidth = isEdgeActive ? 3.5 : 2.2;
        ctx.stroke();

        // Oriented pill bar at edge midpoint
        const mx = (a[0] + b[0]) * 0.5;
        const my = (a[1] + b[1]) * 0.5;
        const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (segLen >= 34) {
          ctx.save();
          ctx.translate(mx, my);
          ctx.rotate(angle);
          const barW = Math.min(28, Math.max(14, segLen * 0.16));
          const barH = 7;
          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(-barW / 2, -barH / 2, barW, barH, 3.5);
          } else {
            ctx.rect(-barW / 2, -barH / 2, barW, barH);
          }
          ctx.fillStyle = isEdgeActive ? "#facc15" : "#0ea5e9";
          ctx.fill();
          ctx.lineWidth = 1.6;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
          ctx.restore();
        }
      }

      const labels = ["TL", "TR", "BR", "BL"];
      ptsPx.forEach(([px, py], i) => {
        const isCornerActive = activePart?.type === "corner" && activePart.index === i;
        ctx.beginPath();
        ctx.arc(px, py, isCornerActive ? 10.5 : 9, 0, Math.PI * 2);
        ctx.fillStyle = isCornerActive ? "#facc15" : "#3b82f6";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        ctx.fillStyle = isCornerActive ? "#0f172a" : "#ffffff";
        ctx.font = "bold 9px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(labels[i], px, py);
      });
      ctx.restore();
    }

    // Crop overlay
    if (this.cropMode && this.cropRect) {
      const c = this.cropRect;
      ctx.save();
      ctx.fillStyle = "rgba(2, 6, 23, 0.55)";
      ctx.fillRect(0, 0, w, h);
      ctx.clearRect(c.x * w, c.y * h, c.w * w, c.h * h);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(c.x * w, c.y * h, c.w * w, c.h * h);
      ctx.restore();
    }
  }
}
