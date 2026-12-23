/** Main application controller for PDFMaker Studio (supports both Python server & GitHub Pages browser mode). */

import { api, triggerDownload } from "./api.js";
import { CanvasEditor } from "./canvasEditor.js";
import { WorkspaceState, parsePageRangeClient } from "./state.js";

const state = new WorkspaceState();
const el = (id) => document.getElementById(id);

let editor = null;
let livePreviewAbort = null;
let livePreviewTimer = null;
let livePreviewObjectUrl = null;
let splitRatio = 0.5;
let dragSourcePageId = null;
const combineQueue = []; // [{ id, file, pageCount, range }]

const ICON_DUP = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const ICON_DEL = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>`;

function showToast(msg, kind = "info") {
  const toast = el("toast");
  toast.textContent = msg;
  toast.className = `toast ${kind}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add("hidden"), 3400);
}

function getFilterControlsValue() {
  const activePresetBtn = document.querySelector(".preset-card.active");
  return {
    preset: activePresetBtn?.dataset.preset || "none",
    noise_suppression: Number(el("sl-noise").value),
    white_balance: Number(el("sl-wb").value),
    contrast: Number(el("sl-contrast").value),
    ink_darkness: Number(el("sl-darkness").value),
    sharpness: Number(el("sl-sharpness").value),
    remove_lines: el("chk-remove-lines").checked,
    preserve_color: el("chk-preserve-color").checked,
  };
}

function setFilterControlsValue(filter) {
  const f = filter || state.presets.none;
  if (!f) return;
  document.querySelectorAll(".preset-card").forEach((b) => {
    b.classList.toggle("active", b.dataset.preset === f.preset);
  });
  el("sl-noise").value = f.noise_suppression ?? 65;
  el("sl-wb").value = f.white_balance ?? 78;
  el("sl-contrast").value = f.contrast ?? 62;
  el("sl-darkness").value = f.ink_darkness ?? 65;
  el("sl-sharpness").value = f.sharpness ?? 38;
  el("chk-remove-lines").checked = Boolean(f.remove_lines);
  el("chk-preserve-color").checked = f.preserve_color !== false;
  syncSliderValueLabels();
}

function syncSliderValueLabels() {
  el("val-noise").textContent = el("sl-noise").value;
  el("val-wb").textContent = el("sl-wb").value;
  el("val-contrast").textContent = el("sl-contrast").value;
  el("val-darkness").textContent = el("sl-darkness").value;
  el("val-sharpness").textContent = el("sl-sharpness").value;
}

function updateButtonsState() {
  const hasPages = state.pages.length > 0;
  el("page-count-badge").textContent = String(state.pages.length);
  el("selected-count-label").textContent = String(state.selectedPageIds.size);
  el("btn-open-export-pdf").disabled = !hasPages;
  el("btn-open-export-docx").disabled = !hasPages;
  el("btn-apply-filter").disabled = !hasPages;
  el("btn-reset-filter").disabled = !hasPages;
  el("btn-auto-scan-page").disabled = !hasPages;
  el("btn-adjust-corners").disabled = !hasPages;
  el("btn-apply-border-only").disabled = !hasPages;
  el("btn-clear-boundary").disabled = !hasPages;
  el("btn-delete-selected").disabled = state.selectedPageIds.size === 0;

  el("canvas-empty").classList.toggle("hidden", hasPages);
  el("page-stage").classList.toggle("hidden", !hasPages);
  validateFilterRangePreview();
}

function validateFilterRangePreview() {
  const scope = document.querySelector('input[name="filter-scope"]:checked')?.value || "individual";
  const box = el("filter-range-box");
  box.classList.toggle("hidden", scope !== "range");
  if (scope !== "range") return;

  const total = state.pages.length;
  const info = el("filter-range-preview");
  if (!total) {
    info.textContent = "Upload pages first";
    info.className = "range-help";
    return;
  }
  const { indices, error } = parsePageRangeClient(el("input-filter-range").value, total);
  if (error) {
    info.textContent = error;
    info.className = "range-help error";
  } else {
    const nums = indices.map((i) => i + 1);
    const preview =
      nums.length > 10
        ? `${nums.slice(0, 10).join(", ")}... (${nums.length} pages)`
        : `${nums.join(", ")} (${nums.length} pages)`;
    info.textContent = `Applies to: ${preview}`;
    info.className = "range-help ok";
  }
}

function renderPageList() {
  const listEl = el("pages-list");
  listEl.innerHTML = "";
  if (!state.pages.length) {
    listEl.innerHTML = '<div class="empty-state-small">Drop images, PDFs, or Word files to start.</div>';
    updateButtonsState();
    return;
  }

  state.pages.forEach((page, idx) => {
    const card = document.createElement("div");
    card.className = "page-card" + (page.id === state.activePageId ? " active" : "");
    card.draggable = true;
    card.dataset.pageId = page.id;

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = state.selectedPageIds.has(page.id);
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => {
      if (chk.checked) state.selectedPageIds.add(page.id);
      else state.selectedPageIds.delete(page.id);
      updateButtonsState();
    });

    const thumbWrap = document.createElement("div");
    thumbWrap.className = "page-thumb-wrap";
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = `Page ${idx + 1}`;
    api
      .resolvePreviewSrc(state.session.session_id, page.id, "thumb", true, state.cacheBust)
      .then((src) => {
        img.src = src;
      })
      .catch(() => {});
    thumbWrap.appendChild(img);

    const meta = document.createElement("div");
    meta.className = "page-meta";

    const titleRow = document.createElement("div");
    titleRow.className = "page-title-row";
    const numSpan = document.createElement("span");
    numSpan.className = "page-num";
    numSpan.textContent = String(idx + 1);
    const nameSpan = document.createElement("span");
    nameSpan.className = "page-name";
    nameSpan.title = page.source_filename;
    nameSpan.textContent = page.source_filename;
    titleRow.append(numSpan, nameSpan);

    const badges = document.createElement("div");
    badges.className = "page-badges";
    if (page.filter.preset !== "none") {
      const b = document.createElement("span");
      b.className = "tag-mini filter";
      b.textContent = page.filter.preset.replace(/_/g, " ");
      badges.appendChild(b);
    }
    if (page.annotations.length > 0) {
      const b = document.createElement("span");
      b.className = "tag-mini edit";
      b.textContent = `${page.annotations.length} edits`;
      badges.appendChild(b);
    }
    if (
      page.transform.rotation ||
      page.transform.flip_h ||
      page.transform.flip_v ||
      page.transform.crop ||
      page.transform.page_quad ||
      page.transform.white_border_pct
    ) {
      const b = document.createElement("span");
      b.className = "tag-mini";
      b.textContent = `${page.transform.rotation}°${page.transform.flip_h ? " ⇄" : ""}${page.transform.flip_v ? " ⇅" : ""}${page.transform.page_quad ? " ▭" : ""}${page.transform.white_border_pct ? " □" : ""}${page.transform.crop ? " ✂" : ""}`;
      badges.appendChild(b);
    }

    const actions = document.createElement("div");
    actions.className = "page-card-actions";

    const btnDup = document.createElement("button");
    btnDup.className = "mini-icon-btn";
    btnDup.type = "button";
    btnDup.title = "Duplicate Page";
    btnDup.setAttribute("aria-label", "Duplicate Page");
    btnDup.innerHTML = ICON_DUP;
    btnDup.addEventListener("click", async (e) => {
      e.stopPropagation();
      const res = await api.duplicatePage(state.session.session_id, page.id);
      state.setSession(res.session);
      state.activePageId = res.page.id;
      renderAll();
    });

    const btnDel = document.createElement("button");
    btnDel.className = "mini-icon-btn danger";
    btnDel.type = "button";
    btnDel.title = "Delete Page";
    btnDel.setAttribute("aria-label", "Delete Page");
    btnDel.innerHTML = ICON_DEL;
    btnDel.addEventListener("click", async (e) => {
      e.stopPropagation();
      const res = await api.deletePages(state.session.session_id, [page.id]);
      state.setSession(res.session);
      renderAll();
    });

    actions.append(btnDup, btnDel);
    meta.append(titleRow, badges, actions);
    card.append(chk, thumbWrap, meta);

    card.addEventListener("click", () => {
      if (editor.quadMode) {
        editor.setQuadMode(false);
        el("quad-bar").classList.add("hidden");
      }
      if (editor.cropMode) {
        editor.setCropMode(false);
        el("crop-bar").classList.add("hidden");
        el("btn-toggle-crop").classList.remove("active");
      }
      state.activePageId = page.id;
      renderPageList();
      loadActivePageIntoStage();
    });

    card.addEventListener("dragstart", () => {
      dragSourcePageId = page.id;
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => {
      card.classList.remove("dragging");
      dragSourcePageId = null;
    });
    card.addEventListener("dragover", (e) => e.preventDefault());
    card.addEventListener("drop", async (e) => {
      e.preventDefault();
      if (!dragSourcePageId || dragSourcePageId === page.id) return;
      const ids = state.pages.map((p) => p.id);
      const fromIdx = ids.indexOf(dragSourcePageId);
      const toIdx = ids.indexOf(page.id);
      if (fromIdx < 0 || toIdx < 0) return;
      ids.splice(fromIdx, 1);
      ids.splice(toIdx, 0, dragSourcePageId);
      const res = await api.reorderPages(state.session.session_id, ids);
      state.setSession(res.session);
      renderAll();
    });

    listEl.appendChild(card);
  });

  updateButtonsState();
}

function applyStageDimensions() {
  const img = el("page-bg-img");
  if (!img.naturalWidth || !img.naturalHeight) return;

  const viewport = el("canvas-viewport");
  const maxW = Math.max(240, viewport.clientWidth - 72);
  const maxH = Math.max(240, viewport.clientHeight - 72);
  const fitScale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1.0);
  state.fitZoom = fitScale;

  const w = Math.round(img.naturalWidth * fitScale * state.zoom);
  const h = Math.round(img.naturalHeight * fitScale * state.zoom);
  const frame = el("canvas-frame");
  frame.style.width = `${w}px`;
  frame.style.height = `${h}px`;
  editor.resize(w, h);
  el("zoom-label").textContent = `${Math.round(state.zoom * 100)}%`;
  updateSplitOverlay();
}

function updateSplitOverlay() {
  const enabled = el("chk-compare-split").checked && Boolean(state.activePage);
  el("split-original-layer").classList.toggle("hidden", !enabled);
  el("split-divider").classList.toggle("hidden", !enabled);
  if (enabled) {
    const pct = Math.max(0, Math.min(100, splitRatio * 100));
    el("split-original-layer").style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    el("split-divider").style.left = `${pct}%`;
  }
}

async function loadActivePageIntoStage() {
  const page = state.activePage;
  if (!page) {
    el("page-status-info").textContent = "Ready";
    updateButtonsState();
    return;
  }

  el("slider-fine-angle").value = String(page.transform.fine_angle || 0);
  el("val-fine-angle").textContent = `${page.transform.fine_angle || 0}°`;
  if (page.transform.white_border_pct > 0) {
    el("sl-white-border").value = String(page.transform.white_border_pct);
    el("val-white-border").textContent = `${page.transform.white_border_pct}%`;
  }
  setFilterControlsValue(page.filter);

  const idx = state.pages.findIndex((p) => p.id === page.id);
  el("page-status-info").textContent = `Page ${idx + 1} / ${state.pages.length} • ${page.source_filename} • ${page.orig_width}×${page.orig_height}`;

  const bgImg = el("page-bg-img");
  const origImg = el("page-orig-img");
  const variant = editor.quadMode ? "raw_oriented" : "editor";

  const [editorUrl, origUrl] = await Promise.all([
    api.resolvePreviewSrc(state.session.session_id, page.id, variant, false, state.cacheBust),
    api.resolvePreviewSrc(state.session.session_id, page.id, "original", false, state.cacheBust),
  ]);

  bgImg.onload = () => applyStageDimensions();
  bgImg.src = editorUrl;
  origImg.src = origUrl;

  editor.setAnnotations(page.annotations);
  if (editor.cropMode) editor.setCropMode(true, page.transform.crop);

  if (editor.tool === "text_edit") {
    await refreshNativeTextOverlay();
  } else {
    el("native-text-overlay").classList.add("hidden");
  }
}

async function refreshNativeTextOverlay() {
  const overlay = el("native-text-overlay");
  const page = state.activePage;
  if (!page || editor.tool !== "text_edit") {
    overlay.classList.add("hidden");
    return;
  }
  overlay.innerHTML = "";
  if (page.source_type !== "pdf") {
    overlay.classList.add("hidden");
    showToast("Edit PDF Text works on native PDF text layers. Use Whiteout + Text for scans.", "info");
    return;
  }
  overlay.classList.remove("hidden");
  const data = await api.getTextBlocks(state.session.session_id, page.id);
  if (!data.blocks.length) {
    showToast("No native text blocks found on this PDF page.", "info");
    return;
  }
  for (const blk of data.blocks) {
    const div = document.createElement("div");
    div.className = "native-text-block";
    div.style.left = `${blk.x * 100}%`;
    div.style.top = `${blk.y * 100}%`;
    div.style.width = `${blk.w * 100}%`;
    div.style.height = `${blk.h * 100}%`;
    div.title = "Click to edit/replace this PDF text block";
    div.addEventListener("click", (e) => {
      e.stopPropagation();
      editor.openInlineTextEditor({
        mode: "replace",
        x: blk.x,
        y: blk.y,
        w: blk.w,
        h: blk.h,
        initialText: blk.text,
        fontSize: blk.font_size,
        color: blk.color,
        bold: blk.bold,
        italic: blk.italic,
      });
    });
    overlay.appendChild(div);
  }
}

function scheduleLiveFilterPreview() {
  if (!el("chk-live-preview").checked || !state.activePage) return;
  clearTimeout(livePreviewTimer);
  livePreviewTimer = setTimeout(async () => {
    const page = state.activePage;
    if (!page) return;
    if (livePreviewAbort) livePreviewAbort.abort();
    livePreviewAbort = new AbortController();
    const settings = getFilterControlsValue();
    try {
      const blob = await api.previewFilterBlob(
        state.session.session_id,
        page.id,
        settings,
        livePreviewAbort.signal
      );
      if (livePreviewObjectUrl) URL.revokeObjectURL(livePreviewObjectUrl);
      livePreviewObjectUrl = URL.createObjectURL(blob);
      el("page-bg-img").src = livePreviewObjectUrl;
    } catch (err) {
      if (err.name !== "AbortError") {
        console.warn("Live preview error:", err);
      }
    }
  }, 140);
}

function getScopePayload(scopeSelectValue, rangeExpr) {
  const page = state.activePage;
  return {
    scope: scopeSelectValue,
    page_id: page?.id || null,
    page_ids: Array.from(state.selectedPageIds),
    page_range: rangeExpr || "",
  };
}

async function handleUploadFiles(fileList) {
  if (!fileList || !fileList.length) return;
  const wrap = el("upload-progress-wrap");
  const bar = el("upload-progress-bar");
  const txt = el("upload-progress-text");
  wrap.classList.remove("hidden");
  bar.style.width = "6%";
  txt.textContent = `Preparing ${fileList.length} file(s)...`;

  try {
    const res = await api.uploadFilesUnlimited(
      state.session.session_id,
      fileList,
      (done, total, pagesAdded) => {
        const pct = Math.round((done / total) * 100);
        bar.style.width = `${pct}%`;
        txt.textContent = `Uploaded ${done}/${total} files (${pagesAdded} pages)`;
      }
    );
    if (res?.session) {
      state.setSession(res.session);
      if (res.lastAddedIds?.length) state.activePageId = res.lastAddedIds[0];
      renderAll();
      showToast(`Added ${res.addedCount} page(s) to workspace.`, "success");
    }
  } catch (err) {
    showToast(err.message || "Upload failed", "error");
  } finally {
    setTimeout(() => wrap.classList.add("hidden"), 1100);
  }
}

function renderAll() {
  renderPageList();
  loadActivePageIntoStage();
}

async function init() {
  const mode = await api.getMode();
  el("engine-badge").textContent = mode === "server" ? "Python Studio" : "Browser Offline";
  try {
    const h = await api.health();
    state.presets = h.presets || {};
  } catch {
    showToast("Initialization warning", "error");
  }

  let session = null;
  if (mode === "server") {
    const savedId = localStorage.getItem("pdfmaker_session_id");
    if (savedId) {
      try {
        session = await api.getSession(savedId);
      } catch {
        session = null;
      }
    }
  }
  if (!session) {
    session = await api.createSession();
    if (mode === "server") {
      localStorage.setItem("pdfmaker_session_id", session.session_id);
    }
  }
  state.setSession(session);

  editor = new CanvasEditor({
    canvas: el("annotation-canvas"),
    frame: el("canvas-frame"),
    inlineBox: el("inline-text-box"),
    inlineInput: el("inline-text-input"),
    onBeforeMutate: () => {
      if (state.activePage) {
        state.pushUndo(state.activePage.id, state.activePage.annotations);
      }
    },
    onAnnotationsChanged: async (annotations) => {
      const page = state.activePage;
      if (!page) return;
      page.annotations = structuredClone(annotations);
      try {
        const res = await api.saveAnnotations(state.session.session_id, page.id, annotations);
        state.setSession(res.session);
        renderPageList();
      } catch (err) {
        showToast(err.message, "error");
      }
    },
  });

  bindUIEvents();
  renderAll();
}

function bindUIEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const view = btn.dataset.view;
      el("view-studio").classList.toggle("hidden", view !== "studio");
      el("view-combine").classList.toggle("hidden", view !== "combine");
      el("view-converter").classList.toggle("hidden", view !== "converter");
    });
  });

  el("btn-new-session").addEventListener("click", async () => {
    const sess = await api.createSession();
    if ((await api.getMode()) === "server") {
      localStorage.setItem("pdfmaker_session_id", sess.session_id);
    }
    state.selectedPageIds.clear();
    state.activePageId = null;
    state.setSession(sess);
    renderAll();
    showToast("Started fresh workspace.", "success");
  });

  el("file-input-main").addEventListener("change", (e) => {
    handleUploadFiles(e.target.files);
    e.target.value = "";
  });

  const dz = el("dropzone-left");
  dz.addEventListener("click", () => el("file-input-main").click());
  ["dragenter", "dragover"].forEach((ev) => {
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((ev) => {
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.remove("drag-over");
    });
  });
  dz.addEventListener("drop", (e) => {
    if (e.dataTransfer?.files?.length) handleUploadFiles(e.dataTransfer.files);
  });

  const vp = el("canvas-viewport");
  vp.addEventListener("dragover", (e) => e.preventDefault());
  vp.addEventListener("drop", (e) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      handleUploadFiles(e.dataTransfer.files);
    }
  });

  el("btn-select-all").addEventListener("click", () => {
    state.pages.forEach((p) => state.selectedPageIds.add(p.id));
    renderPageList();
  });
  el("btn-select-none").addEventListener("click", () => {
    state.selectedPageIds.clear();
    renderPageList();
  });
  el("btn-apply-select-range").addEventListener("click", () => {
    const { indices, error } = parsePageRangeClient(el("input-select-range").value, state.pages.length);
    if (error) {
      showToast(error, "error");
      return;
    }
    state.selectedPageIds.clear();
    indices.forEach((i) => state.selectedPageIds.add(state.pages[i].id));
    renderPageList();
  });
  el("btn-insert-blank").addEventListener("click", async () => {
    const res = await api.insertBlank(state.session.session_id, state.activePageId);
    state.setSession(res.session);
    state.activePageId = res.page.id;
    renderAll();
  });
  el("btn-delete-selected").addEventListener("click", async () => {
    if (!state.selectedPageIds.size) return;
    const res = await api.deletePages(state.session.session_id, Array.from(state.selectedPageIds));
    state.setSession(res.session);
    renderAll();
  });

  el("transform-scope").addEventListener("change", () => {
    el("transform-range-input").classList.toggle("hidden", el("transform-scope").value !== "range");
  });

  document.querySelectorAll("[data-transform]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.pages.length) return;
      const scope = el("transform-scope").value;
      const rangeVal = el("transform-range-input").value;
      try {
        const res = await api.applyTransform(state.session.session_id, {
          ...getScopePayload(scope, rangeVal),
          action: btn.dataset.transform,
        });
        state.setSession(res.session);
        renderAll();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  el("slider-fine-angle").addEventListener("input", () => {
    el("val-fine-angle").textContent = `${el("slider-fine-angle").value}°`;
  });
  el("slider-fine-angle").addEventListener("change", async () => {
    if (!state.pages.length) return;
    const scope = el("transform-scope").value;
    try {
      const res = await api.applyTransform(state.session.session_id, {
        ...getScopePayload(scope, el("transform-range-input").value),
        action: "set_fine_angle",
        fine_angle: Number(el("slider-fine-angle").value),
      });
      state.setSession(res.session);
      renderAll();
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-toggle-crop").addEventListener("click", () => {
    if (!state.activePage) return;
    const next = !editor.cropMode;
    editor.setCropMode(next, state.activePage.transform.crop);
    el("btn-toggle-crop").classList.toggle("active", next);
    el("crop-bar").classList.toggle("hidden", !next);
    if (next) el("quad-bar").classList.add("hidden");
  });
  el("btn-crop-cancel").addEventListener("click", () => {
    editor.setCropMode(false);
    el("btn-toggle-crop").classList.remove("active");
    el("crop-bar").classList.add("hidden");
  });
  el("btn-crop-clear").addEventListener("click", async () => {
    if (!state.activePage) return;
    const res = await api.applyTransform(state.session.session_id, {
      ...getScopePayload(el("transform-scope").value, el("transform-range-input").value),
      action: "set_crop",
      crop: null,
    });
    editor.setCropMode(false);
    el("btn-toggle-crop").classList.remove("active");
    el("crop-bar").classList.add("hidden");
    state.setSession(res.session);
    renderAll();
  });
  el("btn-crop-apply").addEventListener("click", async () => {
    if (!state.activePage || !editor.cropRect) return;
    const res = await api.applyTransform(state.session.session_id, {
      ...getScopePayload(el("transform-scope").value, el("transform-range-input").value),
      action: "set_crop",
      crop: editor.cropRect,
    });
    editor.setCropMode(false);
    el("btn-toggle-crop").classList.remove("active");
    el("crop-bar").classList.add("hidden");
    state.setSession(res.session);
    renderAll();
  });

  // Auto-Detect Page Boundary + White Border + 4-Corner Adjust
  el("sl-white-border").addEventListener("input", () => {
    el("val-white-border").textContent = `${el("sl-white-border").value}%`;
  });

  function getRightPanelScopePayload() {
    const scope = document.querySelector('input[name="filter-scope"]:checked')?.value || "individual";
    return getScopePayload(scope, el("input-filter-range").value);
  }

  el("btn-auto-scan-page").addEventListener("click", async () => {
    if (!state.pages.length) return;
    const payload = {
      ...getRightPanelScopePayload(),
      apply_boundary: true,
      white_border_pct: Number(el("sl-white-border").value || 5),
      edge_clean_pct: 0.8,
      auto_clean_paper: el("chk-auto-clean-paper").checked,
    };
    try {
      const res = await api.autoDetectPage(state.session.session_id, payload);
      state.setSession(res.session);
      editor.setQuadMode(false);
      el("quad-bar").classList.add("hidden");
      renderAll();
      const detectedCount = (res.detections || []).filter((d) => d.detected).length;
      showToast(
        `Scanned ${res.detections.length} page(s) (${detectedCount} boundaries detected, ${payload.white_border_pct}% white border).`,
        "success"
      );
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-apply-border-only").addEventListener("click", async () => {
    if (!state.pages.length) return;
    const borderPct = Number(el("sl-white-border").value || 0);
    try {
      const res = await api.applyTransform(state.session.session_id, {
        ...getRightPanelScopePayload(),
        action: "set_white_border",
        white_border_pct: borderPct,
      });
      state.setSession(res.session);
      renderAll();
      showToast(`Applied ${borderPct}% white border to ${res.affected_indices.length} page(s).`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-clear-boundary").addEventListener("click", async () => {
    if (!state.pages.length) return;
    try {
      const res = await api.applyTransform(state.session.session_id, {
        ...getRightPanelScopePayload(),
        action: "set_page_quad",
        page_quad: null,
        white_border_pct: 0,
        edge_clean_pct: 0,
      });
      editor.setQuadMode(false);
      el("quad-bar").classList.add("hidden");
      state.setSession(res.session);
      renderAll();
      showToast("Cleared boundary & white border on scope.", "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-adjust-corners").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page) return;
    let quad = page.transform.page_quad;
    if (!quad) {
      try {
        const det = await api.detectPageQuad(state.session.session_id, page.id);
        quad = det.quad;
      } catch {
        quad = null;
      }
    }
    el("crop-bar").classList.add("hidden");
    el("btn-toggle-crop").classList.remove("active");
    editor.setQuadMode(true, quad);
    el("quad-bar").classList.remove("hidden");
    loadActivePageIntoStage();
  });

  el("btn-quad-autodetect").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page) return;
    const det = await api.detectPageQuad(state.session.session_id, page.id);
    editor.setQuadMode(true, det.quad);
    showToast(det.detected ? "Page boundary detected." : "Full frame used.", "info");
  });

  el("btn-quad-apply").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page || !editor.quadPts) return;
    const borderPct = Number(el("sl-white-border").value || 0);
    const res = await api.applyTransform(state.session.session_id, {
      scope: "individual",
      page_id: page.id,
      action: "set_page_quad",
      page_quad: editor.quadPts,
      white_border_pct: borderPct,
      edge_clean_pct: 0.8,
    });
    editor.setQuadMode(false);
    el("quad-bar").classList.add("hidden");
    state.setSession(res.session);
    if (el("chk-auto-clean-paper").checked && page.filter.preset === "none") {
      const cleanPreset = state.presets.handwritten_clean || { preset: "handwritten_clean" };
      const fRes = await api.applyFilter(state.session.session_id, {
        scope: "individual",
        page_id: page.id,
        filter: cleanPreset,
      });
      state.setSession(fRes.session);
    }
    renderAll();
    showToast("Applied page boundary & white border.", "success");
  });

  el("btn-quad-clear").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page) return;
    const res = await api.applyTransform(state.session.session_id, {
      scope: "individual",
      page_id: page.id,
      action: "set_page_quad",
      page_quad: null,
      white_border_pct: 0,
      edge_clean_pct: 0,
    });
    editor.setQuadMode(false);
    el("quad-bar").classList.add("hidden");
    state.setSession(res.session);
    renderAll();
  });

  el("btn-quad-cancel").addEventListener("click", () => {
    editor.setQuadMode(false);
    el("quad-bar").classList.add("hidden");
    loadActivePageIntoStage();
  });

  document.querySelectorAll(".tool-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll(".tool-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      editor.setTool(btn.dataset.tool);
      await refreshNativeTextOverlay();
    });
  });

  el("edit-color").addEventListener("input", () => { editor.style.color = el("edit-color").value; });
  el("edit-font-size").addEventListener("change", () => { editor.style.fontSize = Number(el("edit-font-size").value); });
  el("edit-stroke-width").addEventListener("change", () => { editor.style.strokeWidth = Number(el("edit-stroke-width").value); });
  el("edit-bold").addEventListener("change", () => { editor.style.bold = el("edit-bold").checked; });
  el("edit-text-bg").addEventListener("change", () => { editor.style.textBg = el("edit-text-bg").checked; });

  el("btn-inline-save").addEventListener("click", () => editor.commitInlineText());
  el("btn-inline-cancel").addEventListener("click", () => editor.cancelInlineText());

  el("btn-undo").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page) return;
    const prev = state.undo(page.id, page.annotations);
    if (!prev) return;
    const res = await api.saveAnnotations(state.session.session_id, page.id, prev);
    state.setSession(res.session);
    renderAll();
  });
  el("btn-redo").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page) return;
    const next = state.redo(page.id, page.annotations);
    if (!next) return;
    const res = await api.saveAnnotations(state.session.session_id, page.id, next);
    state.setSession(res.session);
    renderAll();
  });
  el("btn-delete-ann").addEventListener("click", () => {
    if (!editor.deleteSelected()) showToast("Select an item on the canvas first.", "info");
  });

  window.addEventListener("keydown", (e) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      editor.deleteSelected();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      el("btn-undo").click();
    }
  });

  el("btn-zoom-in").addEventListener("click", () => {
    state.zoom = Math.min(2.5, state.zoom + 0.15);
    applyStageDimensions();
  });
  el("btn-zoom-out").addEventListener("click", () => {
    state.zoom = Math.max(0.3, state.zoom - 0.15);
    applyStageDimensions();
  });
  el("btn-zoom-fit").addEventListener("click", () => {
    state.zoom = 1.0;
    applyStageDimensions();
  });
  window.addEventListener("resize", () => applyStageDimensions());

  el("chk-compare-split").addEventListener("change", updateSplitOverlay);
  const divider = el("split-divider");
  let draggingSplit = false;
  divider.addEventListener("pointerdown", (e) => {
    draggingSplit = true;
    divider.setPointerCapture(e.pointerId);
  });
  divider.addEventListener("pointermove", (e) => {
    if (!draggingSplit) return;
    const rect = el("canvas-frame").getBoundingClientRect();
    splitRatio = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / Math.max(1, rect.width)));
    updateSplitOverlay();
  });
  divider.addEventListener("pointerup", () => { draggingSplit = false; });

  document.querySelectorAll(".preset-card").forEach((card) => {
    card.addEventListener("click", () => {
      const preset = card.dataset.preset;
      const defaults = state.presets[preset];
      if (defaults) setFilterControlsValue(defaults);
      else {
        document.querySelectorAll(".preset-card").forEach((c) => c.classList.remove("active"));
        card.classList.add("active");
      }
      scheduleLiveFilterPreview();
    });
  });

  ["sl-noise", "sl-wb", "sl-contrast", "sl-darkness", "sl-sharpness"].forEach((id) => {
    el(id).addEventListener("input", () => {
      syncSliderValueLabels();
      scheduleLiveFilterPreview();
    });
  });
  ["chk-remove-lines", "chk-preserve-color"].forEach((id) => {
    el(id).addEventListener("change", scheduleLiveFilterPreview);
  });

  document.querySelectorAll('input[name="filter-scope"]').forEach((r) => {
    r.addEventListener("change", validateFilterRangePreview);
  });
  el("input-filter-range").addEventListener("input", validateFilterRangePreview);

  el("btn-apply-filter").addEventListener("click", async () => {
    const scope = document.querySelector('input[name="filter-scope"]:checked')?.value || "individual";
    try {
      const res = await api.applyFilter(state.session.session_id, {
        ...getScopePayload(scope, el("input-filter-range").value),
        filter: getFilterControlsValue(),
      });
      state.setSession(res.session);
      renderAll();
      showToast(`Applied filter to ${res.affected_indices.length} page(s).`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-reset-filter").addEventListener("click", async () => {
    const scope = document.querySelector('input[name="filter-scope"]:checked')?.value || "individual";
    const noneDefaults = state.presets.none || { preset: "none" };
    try {
      const res = await api.applyFilter(state.session.session_id, {
        ...getScopePayload(scope, el("input-filter-range").value),
        filter: noneDefaults,
      });
      state.setSession(res.session);
      renderAll();
      showToast(`Reset filter on ${res.affected_indices.length} page(s).`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-open-export-pdf").addEventListener("click", () => el("modal-export-pdf").classList.remove("hidden"));
  el("btn-open-export-docx").addEventListener("click", () => el("modal-export-docx").classList.remove("hidden"));
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => el(btn.dataset.close).classList.add("hidden"));
  });

  el("exp-pdf-scope").addEventListener("change", () => {
    el("exp-pdf-range").disabled = el("exp-pdf-scope").value !== "range";
  });
  el("exp-docx-scope").addEventListener("change", () => {
    el("exp-docx-range").disabled = el("exp-docx-scope").value !== "range";
  });

  el("btn-confirm-export-pdf").addEventListener("click", async () => {
    const payload = {
      ...getScopePayload(el("exp-pdf-scope").value, el("exp-pdf-range").value),
      page_size: el("exp-pdf-size").value,
      orientation: el("exp-pdf-orient").value,
      margin_pt: Number(el("exp-pdf-margin").value || 0),
      dpi: Number(el("exp-pdf-dpi").value || 200),
      watermark: el("exp-pdf-watermark").value || null,
      page_numbers: el("exp-pdf-numbers").checked,
      filename: el("exp-pdf-name").value || "pdfmaker_document.pdf",
    };
    try {
      const { blob, filename } = await api.exportSessionPdf(state.session.session_id, payload);
      triggerDownload(blob, filename || payload.filename);
      el("modal-export-pdf").classList.add("hidden");
      showToast("PDF exported!", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-confirm-export-docx").addEventListener("click", async () => {
    const payload = {
      ...getScopePayload(el("exp-docx-scope").value, el("exp-docx-range").value),
      mode: el("exp-docx-mode").value,
      filename: el("exp-docx-name").value || "pdfmaker_document.docx",
      title: el("exp-docx-title").value || null,
    };
    try {
      const { blob, filename } = await api.exportSessionDocs(state.session.session_id, payload);
      triggerDownload(blob, filename || payload.filename);
      el("modal-export-docx").classList.add("hidden");
      showToast("Converted workspace to .docx!", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // PDF <-> Docs Converter Forms
  el("conv-pdf-file").addEventListener("change", (e) => {
    el("conv-pdf-name").textContent = e.target.files[0]?.name || "No file selected";
  });
  el("conv-doc-file").addEventListener("change", (e) => {
    el("conv-doc-name").textContent = e.target.files[0]?.name || "No file selected";
  });

  el("form-pdf-to-docs").addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = el("conv-pdf-file").files[0];
    if (!file) return;
    try {
      const { blob, filename } = await api.convertPdfToDocs(
        file,
        el("conv-pdf-mode").value,
        el("conv-pdf-range").value
      );
      triggerDownload(blob, filename || file.name.replace(/\.pdf$/i, ".docx"));
      showToast("Converted PDF to .docx!", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("form-docs-to-pdf").addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = el("conv-doc-file").files[0];
    if (!file) return;
    try {
      const { blob, filename } = await api.convertDocsToPdf(file, el("conv-doc-size").value);
      triggerDownload(blob, filename || file.name.replace(/\.[^.]+$/, ".pdf"));
      showToast("Converted document to .pdf!", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Combine PDFs View
  function renderCombineQueue() {
    const list = el("combine-list");
    list.innerHTML = "";
    const hasItems = combineQueue.length > 0;
    el("btn-combine-download").disabled = !hasItems;
    el("btn-combine-to-workspace").disabled = !hasItems;

    if (!hasItems) {
      list.innerHTML = '<div class="empty-state-small">No PDFs added yet. Add 2 or more PDF files to combine.</div>';
      return;
    }

    combineQueue.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "combine-item";

      const badge = document.createElement("div");
      badge.className = "combine-idx";
      badge.textContent = String(idx + 1);

      const meta = document.createElement("div");
      meta.className = "combine-meta";
      const nameEl = document.createElement("div");
      nameEl.className = "combine-name";
      nameEl.textContent = item.file.name;
      const subEl = document.createElement("div");
      subEl.className = "combine-sub";
      const kb = Math.max(1, Math.round(item.file.size / 1024));
      subEl.textContent = `${item.pageCount ?? "?"} pages • ${kb} KB`;
      meta.append(nameEl, subEl);

      const rangeInput = document.createElement("input");
      rangeInput.className = "combine-range";
      rangeInput.type = "text";
      rangeInput.placeholder = "Pages: All (or 1-3, 5)";
      rangeInput.value = item.range;
      rangeInput.addEventListener("input", () => { item.range = rangeInput.value; });

      const actions = document.createElement("div");
      actions.className = "combine-actions";

      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "btn-pill btn-tint-slate";
      upBtn.textContent = "↑";
      upBtn.disabled = idx === 0;
      upBtn.addEventListener("click", () => {
        [combineQueue[idx - 1], combineQueue[idx]] = [combineQueue[idx], combineQueue[idx - 1]];
        renderCombineQueue();
      });

      const dnBtn = document.createElement("button");
      dnBtn.type = "button";
      dnBtn.className = "btn-pill btn-tint-slate";
      dnBtn.textContent = "↓";
      dnBtn.disabled = idx === combineQueue.length - 1;
      dnBtn.addEventListener("click", () => {
        [combineQueue[idx + 1], combineQueue[idx]] = [combineQueue[idx], combineQueue[idx + 1]];
        renderCombineQueue();
      });

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn-pill btn-tint-rose";
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => {
        combineQueue.splice(idx, 1);
        renderCombineQueue();
      });

      actions.append(upBtn, dnBtn, rmBtn);
      row.append(badge, meta, rangeInput, actions);
      list.appendChild(row);
    });
  }

  async function addFilesToCombine(fileList) {
    const pdfs = Array.from(fileList || []).filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    if (!pdfs.length) {
      showToast("Please select PDF files.", "error");
      return;
    }
    for (const file of pdfs) {
      const entry = { id: Math.random().toString(36).slice(2), file, pageCount: "...", range: "" };
      combineQueue.push(entry);
      renderCombineQueue();
      api
        .inspectPdf(file)
        .then((info) => {
          entry.pageCount = info.page_count;
          renderCombineQueue();
        })
        .catch(() => {
          entry.pageCount = "?";
          renderCombineQueue();
        });
    }
  }

  const cdz = el("combine-dropzone");
  cdz.addEventListener("click", () => el("combine-file-input").click());
  ["dragenter", "dragover"].forEach((ev) => {
    cdz.addEventListener(ev, (e) => { e.preventDefault(); cdz.classList.add("drag-over"); });
  });
  ["dragleave", "drop"].forEach((ev) => {
    cdz.addEventListener(ev, (e) => { e.preventDefault(); cdz.classList.remove("drag-over"); });
  });
  cdz.addEventListener("drop", (e) => {
    if (e.dataTransfer?.files?.length) addFilesToCombine(e.dataTransfer.files);
  });
  el("combine-file-input").addEventListener("change", (e) => {
    addFilesToCombine(e.target.files);
    e.target.value = "";
  });

  el("btn-combine-download").addEventListener("click", async () => {
    if (!combineQueue.length) return;
    try {
      const fname = el("combine-out-name").value || "combined_document.pdf";
      const { blob, filename } = await api.combinePdfs(
        combineQueue,
        fname,
        el("combine-bookmarks").checked
      );
      triggerDownload(blob, filename || fname);
      showToast(`Combined ${combineQueue.length} PDF(s)!`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-combine-to-workspace").addEventListener("click", async () => {
    if (!combineQueue.length) return;
    try {
      const fname = el("combine-out-name").value || "combined_document.pdf";
      const { blob, filename } = await api.combinePdfs(
        combineQueue,
        fname,
        el("combine-bookmarks").checked
      );
      const mergedFile = new File([blob], filename || fname, { type: "application/pdf" });
      await handleUploadFiles([mergedFile]);
      el("tab-studio").click();
      showToast("Combined PDF opened in Studio.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

init();
