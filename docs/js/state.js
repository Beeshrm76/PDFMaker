/** Client-side workspace state, range parser, and undo/redo history. */

export function parsePageRangeClient(expr, totalPages) {
  if (!totalPages || totalPages <= 0) return { indices: [], error: null };
  const cleaned = (expr || "").trim().toLowerCase();
  if (!cleaned || cleaned === "all") {
    return { indices: Array.from({ length: totalPages }, (_, i) => i), error: null };
  }
  if (cleaned === "odd") {
    return {
      indices: Array.from({ length: totalPages }, (_, i) => i).filter((i) => (i + 1) % 2 === 1),
      error: null,
    };
  }
  if (cleaned === "even") {
    return {
      indices: Array.from({ length: totalPages }, (_, i) => i).filter((i) => (i + 1) % 2 === 0),
      error: null,
    };
  }

  const out = new Set();
  const parts = cleaned.split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { indices: [], error: "Range cannot be empty" };

  for (const part of parts) {
    if (part.includes("-")) {
      const bounds = part.split("-").map((b) => b.trim());
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return { indices: [], error: `Invalid segment "${part}"` };
      }
      const a = Number(bounds[0]);
      const b = Number(bounds[1]);
      if (a < 1 || b < 1 || a > totalPages || b > totalPages) {
        return { indices: [], error: `"${part}" out of bounds (1-${totalPages})` };
      }
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let p = lo; p <= hi; p++) out.add(p - 1);
    } else {
      if (!/^\d+$/.test(part)) {
        return { indices: [], error: `Invalid page "${part}"` };
      }
      const num = Number(part);
      if (num < 1 || num > totalPages) {
        return { indices: [], error: `Page ${num} out of bounds (1-${totalPages})` };
      }
      out.add(num - 1);
    }
  }
  return { indices: Array.from(out).sort((a, b) => a - b), error: null };
}

export class WorkspaceState {
  constructor() {
    this.session = null;
    this.presets = {};
    this.activePageId = null;
    this.selectedPageIds = new Set();
    this.zoom = 1.0;
    this.fitZoom = 1.0;
    this.cacheBust = Date.now();
    this.history = new Map(); // pageId -> { undo: [], redo: [] }
  }

  get pages() {
    return this.session?.pages || [];
  }

  get activePage() {
    return this.pages.find((p) => p.id === this.activePageId) || null;
  }

  setSession(session) {
    this.session = session;
    const validIds = new Set(this.pages.map((p) => p.id));
    for (const id of Array.from(this.selectedPageIds)) {
      if (!validIds.has(id)) this.selectedPageIds.delete(id);
    }
    if (!this.activePageId || !validIds.has(this.activePageId)) {
      this.activePageId = this.pages[0]?.id || null;
    }
    this.cacheBust = Date.now();
  }

  bumpCache() {
    this.cacheBust = Date.now();
  }

  pushUndo(pageId, annotationsSnapshot) {
    if (!this.history.has(pageId)) {
      this.history.set(pageId, { undo: [], redo: [] });
    }
    const entry = this.history.get(pageId);
    entry.undo.push(structuredClone(annotationsSnapshot));
    if (entry.undo.length > 40) entry.undo.shift();
    entry.redo = [];
  }

  undo(pageId, currentAnnotations) {
    const entry = this.history.get(pageId);
    if (!entry || !entry.undo.length) return null;
    entry.redo.push(structuredClone(currentAnnotations));
    return entry.undo.pop();
  }

  redo(pageId, currentAnnotations) {
    const entry = this.history.get(pageId);
    if (!entry || !entry.redo.length) return null;
    entry.undo.push(structuredClone(currentAnnotations));
    return entry.redo.pop();
  }
}
