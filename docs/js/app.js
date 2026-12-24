/** Main application controller for PDFMaker Studio (supports both Python server & GitHub Pages browser mode). */

import { api, triggerDownload } from "./api.js?v=20261224c";
import { CanvasEditor } from "./canvasEditor.js?v=20261224c";
import { WorkspaceState, parsePageRangeClient, resolveScopePageIds } from "./state.js?v=20261224c";

const state = new WorkspaceState();
const el = (id) => document.getElementById(id);

let editor = null;
let livePreviewAbort = null;
let livePreviewTimer = null;
let livePreviewObjectUrl = null;
let splitRatio = 0.5;
let dragSourcePageId = null;
let activeBatchToken = 0;
const combineQueue = []; // [{ id, file, pageCount, range }]

const ICON_DUP = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const ICON_DEL = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>`;

function showToast(msg, kind = "info", linkHref = null, downloadName = null) {
  const toast = el("toast");
  toast.innerHTML = "";
  toast.appendChild(document.createTextNode(msg));
  if (linkHref) {
    const a = document.createElement("a");
    a.className = "toast-link";
    a.href = linkHref;
    if (downloadName) a.download = downloadName;
    a.rel = "noopener";
    a.textContent = "Save file";
    toast.appendChild(a);
  }
  toast.className = `toast ${kind}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add("hidden"), linkHref ? 10000 : 3400);
}

async function withButtonBusy(btn, busyLabel, fn) {
  if (!btn || btn.disabled) return;
  const origHtml = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = busyLabel;
  try {
    return await fn();
  } finally {
    btn.innerHTML = origHtml;
    btn.disabled = false;
  }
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
  el("btn-quick-download-pdf").disabled = !hasPages;
  el("btn-open-export-docx").disabled = !hasPages;
  el("btn-apply-filter").disabled = !hasPages;
  el("btn-reset-filter").disabled = !hasPages;
  el("btn-auto-scan-page").disabled = !hasPages;
  el("btn-adjust-corners").disabled = !hasPages;
  el("btn-apply-border-only").disabled = !hasPages;
  el("btn-clear-boundary").disabled = !hasPages;
  el("btn-apply-boundary-all").disabled = !hasPages;
  el("btn-apply-boundary-range").disabled = !hasPages;
  document.querySelectorAll("[data-scoped-transform]").forEach((b) => {
    b.disabled = !hasPages;
  });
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

function populatePageBadges(badges, page) {
  badges.innerHTML = "";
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
}

function refreshPageCards(pageIds) {
  const idSet = new Set(pageIds || []);
  if (!idSet.size) return;
  for (const pid of idSet) {
    const page = state.pages.find((p) => p.id === pid);
    if (!page) continue;
    const card = document.querySelector(`.page-card[data-page-id="${pid}"]`);
    if (!card) continue;
    const badges = card.querySelector(".page-badges");
    if (badges) populatePageBadges(badges, page);
    const img = card.querySelector(".page-thumb-wrap img");
    if (img) {
      img.loading = "eager";
      api
        .resolvePreviewSrc(state.session.session_id, page.id, "thumb", true, state.getPageVersion(page.id))
        .then((src) => { img.src = src; })
        .catch(() => {});
    }
  }
  updateButtonsState();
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
    img.loading = idx < 16 ? "eager" : "lazy";
    img.decoding = "async";
    img.alt = `Page ${idx + 1}`;
    api
      .resolvePreviewSrc(state.session.session_id, page.id, "thumb", true, state.getPageVersion(page.id))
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
    populatePageBadges(badges, page);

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
      document.querySelectorAll(".page-card.active").forEach((c) => c.classList.remove("active"));
      card.classList.add("active");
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
  const maxW = Math.max(240, viewport.clientWidth - 52);
  const maxH = Math.max(240, viewport.clientHeight - 52);
  const fitScale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1.0);
  state.fitZoom = fitScale;

  const scale = state.actualSize ? 1.0 : fitScale * state.zoom;
  const w = Math.max(40, Math.round(img.naturalWidth * scale));
  const h = Math.max(40, Math.round(img.naturalHeight * scale));
  const frame = el("canvas-frame");
  frame.style.width = `${w}px`;
  frame.style.height = `${h}px`;
  editor.resize(w, h);
  const pct = state.actualSize ? Math.round((1.0 / Math.max(0.05, fitScale)) * 100) : Math.round(state.zoom * 100);
  el("zoom-label").textContent = `${pct}%`;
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

async function loadOriginalCompareImage(page) {
  if (!page) return;
  const origImg = el("page-orig-img");
  const ver = state.getPageVersion(page.id);
  const origUrl = await api.resolvePreviewSrc(state.session.session_id, page.id, "original", false, ver);
  origImg.src = origUrl;
}

function applyInstantTransformCssPreview(action) {
  const bgImg = el("page-bg-img");
  if (!bgImg || !bgImg.src) return;
  if (action === "flip_h") bgImg.style.transform = "scaleX(-1)";
  else if (action === "flip_v") bgImg.style.transform = "scaleY(-1)";
  else if (action === "rotate_180") bgImg.style.transform = "rotate(180deg)";
  else if (action === "rotate_cw") bgImg.style.transform = "rotate(90deg)";
  else if (action === "rotate_ccw") bgImg.style.transform = "rotate(-90deg)";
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
  const variant = editor.quadMode ? "raw_oriented" : "editor";
  const ver = state.getPageVersion(page.id);
  const editorUrl = await api.resolvePreviewSrc(state.session.session_id, page.id, variant, false, ver);

  bgImg.onload = () => {
    bgImg.style.transform = "";
    applyStageDimensions();
  };
  bgImg.src = editorUrl;

  if (el("chk-compare-split").checked) {
    loadOriginalCompareImage(page).catch(() => {});
  }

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
  const files = Array.from(fileList || []);
  if (!files.length) return;
  if (!state.session) {
    const fresh = await api.createSession();
    state.setSession(fresh);
  }
  const wrap = el("upload-progress-wrap");
  const bar = el("upload-progress-bar");
  const txt = el("upload-progress-text");
  wrap.classList.remove("hidden");
  bar.style.width = "6%";
  txt.textContent = `Preparing ${files.length} file(s)...`;

  try {
    const res = await api.uploadFilesUnlimited(
      state.session.session_id,
      files,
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

async function executeScopedWithActiveFirst({
  scopeSpec,
  runOnScope,
  onActiveComplete,
  onAllComplete,
}) {
  const targetIds = resolveScopePageIds(scopeSpec, state.pages);
  if (!targetIds.length) {
    showToast("No matching pages for this scope.", "error");
    return;
  }

  const activeId = state.activePageId;
  const activeIncluded = activeId && targetIds.includes(activeId);

  if (targetIds.length === 1 || !activeIncluded) {
    const res = await runOnScope(scopeSpec);
    state.mergeUpdatedPages(res.session.pages, targetIds);
    refreshPageCards(targetIds);
    if (activeIncluded) await loadActivePageIntoStage();
    if (onActiveComplete) onActiveComplete(res, targetIds);
    if (onAllComplete) onAllComplete([res], targetIds);
    return;
  }

  // Phase 1: Apply to current active page FIRST so user can immediately see & analyse their work
  const activeRes = await runOnScope({
    scope: "individual",
    page_id: activeId,
    page_ids: [],
    page_range: "",
  });
  const activeUpdated = activeRes.session.pages.filter((p) => p.id === activeId);
  state.mergeUpdatedPages(activeUpdated, [activeId]);
  refreshPageCards([activeId]);
  await loadActivePageIntoStage();
  if (onActiveComplete) onActiveComplete(activeRes, [activeId]);

  // Phase 2: Process remaining pages in non-blocking chunks in the background
  const myToken = ++activeBatchToken;
  const remainingIds = targetIds.filter((id) => id !== activeId);
  const allResponses = [activeRes];
  const chunkSize = 6;
  const statusEl = el("page-status-info");
  const baseStatus = statusEl.textContent;

  for (let i = 0; i < remainingIds.length; i += chunkSize) {
    if (myToken !== activeBatchToken) return;
    const chunk = remainingIds.slice(i, i + chunkSize);
    const doneSoFar = Math.min(remainingIds.length, i + chunk.length);
    statusEl.textContent = `${baseStatus} • Applying to other pages (${doneSoFar}/${remainingIds.length})...`;
    const chunkRes = await runOnScope({
      scope: "selected",
      page_id: null,
      page_ids: chunk,
      page_range: "",
    });
    if (myToken !== activeBatchToken) return;
    allResponses.push(chunkRes);
    const chunkSet = new Set(chunk);
    const updatedChunkPages = chunkRes.session.pages.filter((p) => chunkSet.has(p.id));
    state.mergeUpdatedPages(updatedChunkPages, chunk);
    refreshPageCards(chunk);
    await new Promise((r) => setTimeout(r, 15));
  }

  statusEl.textContent = baseStatus;
  if (onAllComplete) onAllComplete(allResponses, targetIds);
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
    viewport: el("canvas-viewport"),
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
        state.setSession(res.session, [page.id]);
        refreshPageCards([page.id]);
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
    const picked = Array.from(e.target.files || []);
    e.target.value = "";
    handleUploadFiles(picked);
  });

  // Prevent browser from navigating away when dropping files outside target zones
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());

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
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length) handleUploadFiles(dropped);
  });

  const vp = el("canvas-viewport");
  vp.addEventListener("dragover", (e) => e.preventDefault());
  vp.addEventListener("drop", (e) => {
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length) {
      e.preventDefault();
      handleUploadFiles(dropped);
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
    const isRange = el("transform-scope").value === "range";
    const inp = el("transform-range-input");
    inp.classList.toggle("hidden", !isRange);
    if (isRange) inp.focus();
  });

  const TRANSFORM_LABELS = {
    rotate_ccw: "Rotated 90° left",
    rotate_cw: "Rotated 90° right",
    rotate_180: "Rotated 180°",
    flip_h: "Flipped horizontally",
    flip_v: "Flipped vertically",
    reset_transform: "Reset transforms",
  };

  async function runTransformAction(scopeSpec, action, rangeInputEl = null) {
    if (!state.pages.length) return;
    if (scopeSpec.scope === "range" && !String(scopeSpec.page_range || "").trim()) {
      showToast("Enter a page range (e.g. 1-3, 5, odd).", "info");
      rangeInputEl?.focus();
      return;
    }
    try {
      const targets = resolveScopePageIds(scopeSpec, state.pages);
      if (!targets.length) {
        showToast("No matching pages for that selection.", "error");
        return;
      }
      if (state.activePageId && targets.includes(state.activePageId)) {
        applyInstantTransformCssPreview(action);
      }
      await executeScopedWithActiveFirst({
        scopeSpec,
        runOnScope: (sc) =>
          api.applyTransform(state.session.session_id, { ...sc, action }),
        onAllComplete: (_responses, doneIds) => {
          if (doneIds.length > 1 || (state.activePageId && !doneIds.includes(state.activePageId))) {
            const label = TRANSFORM_LABELS[action] || "Updated";
            showToast(`${label} on ${doneIds.length} page(s).`, "success");
          }
        },
      });
    } catch (err) {
      el("page-bg-img").style.transform = "";
      showToast(err.message, "error");
    }
  }

  document.querySelectorAll("[data-transform]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const scope = el("transform-scope").value;
      const rangeVal = el("transform-range-input").value;
      const scopeSpec = getScopePayload(scope, rangeVal);
      runTransformAction(scopeSpec, btn.dataset.transform, el("transform-range-input"));
    });
  });

  document.querySelectorAll("[data-scoped-transform]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const scopeSpec = getRightPanelScopePayload();
      runTransformAction(scopeSpec, btn.dataset.scopedTransform, el("input-filter-range"));
    });
  });

  el("slider-fine-angle").addEventListener("input", () => {
    el("val-fine-angle").textContent = `${el("slider-fine-angle").value}°`;
  });
  el("slider-fine-angle").addEventListener("change", async () => {
    if (!state.pages.length) return;
    const scope = el("transform-scope").value;
    const rangeVal = el("transform-range-input").value;
    if (scope === "range" && !rangeVal.trim()) {
      showToast("Enter a page range (e.g. 1-3, 5, odd).", "info");
      el("transform-range-input").focus();
      return;
    }
    const angle = Number(el("slider-fine-angle").value);
    try {
      await executeScopedWithActiveFirst({
        scopeSpec: getScopePayload(scope, rangeVal),
        runOnScope: (sc) =>
          api.applyTransform(state.session.session_id, {
            ...sc,
            action: "set_fine_angle",
            fine_angle: angle,
          }),
      });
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
    editor.setCropMode(false);
    el("btn-toggle-crop").classList.remove("active");
    el("crop-bar").classList.add("hidden");
    await executeScopedWithActiveFirst({
      scopeSpec: getScopePayload(el("transform-scope").value, el("transform-range-input").value),
      runOnScope: (sc) =>
        api.applyTransform(state.session.session_id, { ...sc, action: "set_crop", crop: null }),
    });
  });
  el("btn-crop-apply").addEventListener("click", async () => {
    if (!state.activePage || !editor.cropRect) return;
    const crop = editor.cropRect;
    editor.setCropMode(false);
    el("btn-toggle-crop").classList.remove("active");
    el("crop-bar").classList.add("hidden");
    await executeScopedWithActiveFirst({
      scopeSpec: getScopePayload(el("transform-scope").value, el("transform-range-input").value),
      runOnScope: (sc) =>
        api.applyTransform(state.session.session_id, { ...sc, action: "set_crop", crop }),
    });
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
    const scopeSpec = getRightPanelScopePayload();
    const borderPct = Number(el("sl-white-border").value || 5);
    const autoClean = el("chk-auto-clean-paper").checked;
    try {
      editor.setQuadMode(false);
      el("quad-bar").classList.add("hidden");
      state.actualSize = false;
      state.zoom = 1.0;

      await executeScopedWithActiveFirst({
        scopeSpec,
        runOnScope: (sc) =>
          api.autoDetectPage(state.session.session_id, {
            ...sc,
            apply_boundary: true,
            white_border_pct: borderPct,
            edge_clean_pct: 1.4,
            auto_clean_paper: autoClean,
          }),
        onActiveComplete: (res, ids) => {
          if (ids.length === 1 && resolveScopePageIds(scopeSpec, state.pages).length > 1) {
            showToast("Current page scanned — applying to remaining pages...", "info");
          }
        },
        onAllComplete: (responses, targetIds) => {
          const allDet = responses.flatMap((r) => r.detections || []);
          const detectedCount = allDet.filter((d) => d.detected).length;
          if (detectedCount > 0) {
            showToast(
              `Auto-cropped ${detectedCount}/${targetIds.length} page(s) & added ${borderPct}% white border.`,
              "success"
            );
          } else {
            showToast(
              `Applied ${borderPct}% white border across ${targetIds.length} page(s).`,
              "info"
            );
          }
        },
      });
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-apply-border-only").addEventListener("click", async () => {
    if (!state.pages.length) return;
    const borderPct = Number(el("sl-white-border").value || 0);
    try {
      await executeScopedWithActiveFirst({
        scopeSpec: getRightPanelScopePayload(),
        runOnScope: (sc) =>
          api.applyTransform(state.session.session_id, {
            ...sc,
            action: "set_white_border",
            white_border_pct: borderPct,
          }),
        onAllComplete: (_res, targetIds) => {
          showToast(`Applied ${borderPct}% white border to ${targetIds.length} page(s).`, "success");
        },
      });
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-clear-boundary").addEventListener("click", async () => {
    if (!state.pages.length) return;
    try {
      editor.setQuadMode(false);
      el("quad-bar").classList.add("hidden");
      await executeScopedWithActiveFirst({
        scopeSpec: getRightPanelScopePayload(),
        runOnScope: (sc) =>
          api.applyTransform(state.session.session_id, {
            ...sc,
            action: "set_page_quad",
            page_quad: null,
            white_border_pct: 0,
            edge_clean_pct: 0,
          }),
        onAllComplete: (_res, targetIds) => {
          showToast(`Cleared boundary & white border on ${targetIds.length} page(s).`, "info");
        },
      });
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

  el("btn-quad-rectify").addEventListener("click", () => {
    if (!editor.quadMode) return;
    editor.straightenQuad();
    showToast("Snapped boundary edges to a straight rectangle.", "info");
  });

  async function applyBoundaryToPages(targetIds, quad, borderPct, edgeCleanPct, autoClean, doneMsg = null) {
    if (!targetIds.length || !quad) return;
    const cleanPreset = state.presets.handwritten_clean || { preset: "handwritten_clean" };
    const quadCopy = quad.map((pt) => [Number(pt[0]), Number(pt[1])]);

    const applyChunk = async (chunkIds) => {
      const trRes = await api.applyTransform(state.session.session_id, {
        scope: "selected",
        page_ids: chunkIds,
        action: "set_page_quad",
        page_quad: quadCopy,
        white_border_pct: borderPct,
        edge_clean_pct: edgeCleanPct,
      });
      const chunkSet = new Set(chunkIds);
      state.mergeUpdatedPages(trRes.session.pages.filter((p) => chunkSet.has(p.id)), chunkIds);

      if (autoClean) {
        const noneIds = chunkIds.filter((pid) => {
          const pg = state.pages.find((p) => p.id === pid);
          return pg && pg.filter.preset === "none";
        });
        if (noneIds.length) {
          const fRes = await api.applyFilter(state.session.session_id, {
            scope: "selected",
            page_ids: noneIds,
            filter: cleanPreset,
          });
          const noneSet = new Set(noneIds);
          state.mergeUpdatedPages(fRes.session.pages.filter((p) => noneSet.has(p.id)), noneIds);
        }
      }
      refreshPageCards(chunkIds);
    };

    const activeId = state.activePageId;
    const activeIncluded = activeId && targetIds.includes(activeId);
    if (activeIncluded) {
      await applyChunk([activeId]);
      await loadActivePageIntoStage();
    }

    const remainingIds = activeIncluded ? targetIds.filter((id) => id !== activeId) : targetIds;
    if (!remainingIds.length) {
      showToast(doneMsg || "Applied page boundary & white border.", "success");
      return;
    }

    if (activeIncluded) {
      showToast("Applied to current page — updating remaining pages...", "info");
    }
    const myToken = ++activeBatchToken;
    const statusEl = el("page-status-info");
    const baseStatus = statusEl.textContent;
    const chunkSize = 10;

    for (let i = 0; i < remainingIds.length; i += chunkSize) {
      if (myToken !== activeBatchToken) return;
      const chunk = remainingIds.slice(i, i + chunkSize);
      const doneSoFar = Math.min(remainingIds.length, i + chunk.length);
      statusEl.textContent = `${baseStatus} • Applying boundary (${doneSoFar}/${remainingIds.length})...`;
      await applyChunk(chunk);
      if (myToken !== activeBatchToken) return;
      await new Promise((r) => setTimeout(r, 15));
    }

    statusEl.textContent = baseStatus;
    showToast(doneMsg || `Applied same boundary & white border to ${targetIds.length} page(s).`, "success");
  }

  el("btn-quad-apply").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page || !editor.quadPts) return;
    const quad = editor.quadPts.map((pt) => [pt[0], pt[1]]);
    const borderPct = Number(el("sl-white-border").value || 0);
    const edgeClean = page.transform.edge_clean_pct > 0 ? page.transform.edge_clean_pct : 1.2;
    const autoClean = el("chk-auto-clean-paper").checked;
    editor.setQuadMode(false);
    el("quad-bar").classList.add("hidden");
    try {
      await applyBoundaryToPages([page.id], quad, borderPct, edgeClean, autoClean);
    } catch (err) {
      showToast(err.message || "Failed to apply boundary", "error");
    }
  });

  async function resolveCurrentBoundaryQuad(page) {
    if (editor.quadMode && editor.quadPts) {
      const quad = editor.quadPts.map((pt) => [pt[0], pt[1]]);
      editor.setQuadMode(false);
      el("quad-bar").classList.add("hidden");
      return { quad, wasQuadMode: true };
    }
    if (Array.isArray(page.transform.page_quad) && page.transform.page_quad.length === 4) {
      return {
        quad: page.transform.page_quad.map((pt) => [pt[0], pt[1]]),
        wasQuadMode: false,
      };
    }
    const det = await api.detectPageQuad(state.session.session_id, page.id);
    if (det?.detected && Array.isArray(det.quad) && det.quad.length === 4) {
      return { quad: det.quad, wasQuadMode: false };
    }
    return { quad: null, wasQuadMode: false };
  }

  async function handleApplySameBoundaryToScope(btn, targetIds, doneMsg = null) {
    const page = state.activePage;
    if (!page || !state.pages.length) return;
    await withButtonBusy(btn, "Applying...", async () => {
      try {
        const { quad, wasQuadMode } = await resolveCurrentBoundaryQuad(page);
        if (!quad) {
          showToast("Auto-Scan or adjust Corners on the current page first.", "info");
          return;
        }
        const borderPct = Number(el("sl-white-border").value || 0);
        const edgeClean = page.transform.edge_clean_pct > 0 ? page.transform.edge_clean_pct : 1.4;
        const autoClean = el("chk-auto-clean-paper").checked;
        await applyBoundaryToPages(targetIds, quad, borderPct, edgeClean, autoClean, doneMsg);
        if (wasQuadMode && !targetIds.includes(page.id)) {
          await loadActivePageIntoStage();
        }
      } catch (err) {
        showToast(err.message || "Failed to apply boundary", "error");
      }
    });
    updateButtonsState();
  }

  function handleApplySameBoundaryToRange(btn, rangeInputEl) {
    if (!state.pages.length) return;
    let raw = (rangeInputEl?.value || "").trim();
    if (!raw) {
      const rightScope = document.querySelector('input[name="filter-scope"]:checked')?.value;
      const rightRange = (el("input-filter-range")?.value || "").trim();
      if (rightScope === "range" && rightRange) {
        raw = rightRange;
        if (rangeInputEl) rangeInputEl.value = raw;
        el("input-boundary-range").value = raw;
        el("quad-range-input").value = raw;
      }
    }
    if (!raw) {
      showToast("Enter a page range (e.g. 1-5, 8, odd).", "info");
      rangeInputEl?.focus();
      return;
    }
    const { indices, error } = parsePageRangeClient(raw, state.pages.length);
    if (error) {
      showToast(error, "error");
      rangeInputEl?.focus();
      return;
    }
    const targetIds = indices.map((i) => state.pages[i].id);
    handleApplySameBoundaryToScope(
      btn,
      targetIds,
      `Applied same boundary & white border to ${targetIds.length} page(s) (${raw}).`
    );
  }

  el("input-boundary-range").addEventListener("input", () => {
    el("quad-range-input").value = el("input-boundary-range").value;
  });
  el("quad-range-input").addEventListener("input", () => {
    el("input-boundary-range").value = el("quad-range-input").value;
  });
  el("input-boundary-range").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleApplySameBoundaryToRange(el("btn-apply-boundary-range"), el("input-boundary-range"));
    }
  });
  el("quad-range-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleApplySameBoundaryToRange(el("btn-quad-apply-range"), el("quad-range-input"));
    }
  });

  el("btn-quad-apply-all").addEventListener("click", () =>
    handleApplySameBoundaryToScope(
      el("btn-quad-apply-all"),
      state.pages.map((p) => p.id),
      `Applied same boundary & white border to all ${state.pages.length} page(s).`
    )
  );
  el("btn-apply-boundary-all").addEventListener("click", () =>
    handleApplySameBoundaryToScope(
      el("btn-apply-boundary-all"),
      state.pages.map((p) => p.id),
      `Applied same boundary & white border to all ${state.pages.length} page(s).`
    )
  );
  el("btn-quad-apply-range").addEventListener("click", () =>
    handleApplySameBoundaryToRange(el("btn-quad-apply-range"), el("quad-range-input"))
  );
  el("btn-apply-boundary-range").addEventListener("click", () =>
    handleApplySameBoundaryToRange(el("btn-apply-boundary-range"), el("input-boundary-range"))
  );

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
    state.setSession(res.session, [page.id]);
    refreshPageCards([page.id]);
    await loadActivePageIntoStage();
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
    state.setSession(res.session, [page.id]);
    editor.setAnnotations(prev);
    refreshPageCards([page.id]);
  });
  el("btn-redo").addEventListener("click", async () => {
    const page = state.activePage;
    if (!page) return;
    const next = state.redo(page.id, page.annotations);
    if (!next) return;
    const res = await api.saveAnnotations(state.session.session_id, page.id, next);
    state.setSession(res.session, [page.id]);
    editor.setAnnotations(next);
    refreshPageCards([page.id]);
  });
  el("btn-delete-ann").addEventListener("click", () => {
    if (!editor.deleteSelected()) showToast("Select an item on the canvas first.", "info");
  });

  window.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (!el("view-combine").classList.contains("hidden")) {
        el("btn-combine-download").click();
      } else if (state.pages.length > 0) {
        if (e.shiftKey) {
          el("btn-confirm-export-docx").click();
        } else {
          el("btn-quick-download-pdf").click();
        }
      } else {
        showToast("Upload or add pages first to download.", "info");
      }
      return;
    }
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.code === "Space") {
      editor.spacePressed = true;
      if (editor.tool !== "pan") editor.canvas.style.cursor = "grab";
    } else if (e.key === "Delete" || e.key === "Backspace") {
      editor.deleteSelected();
    } else if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      el("btn-undo").click();
    }
  });
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") {
      editor.spacePressed = false;
      editor.setTool(editor.tool);
    }
  });

  // Zoom, Fit, 1:1 Scrollable View, and Mouse-Wheel Zoom
  el("btn-zoom-in").addEventListener("click", () => {
    state.actualSize = false;
    state.zoom = Math.min(3.0, state.zoom + 0.2);
    applyStageDimensions();
  });
  el("btn-zoom-out").addEventListener("click", () => {
    state.actualSize = false;
    state.zoom = Math.max(0.25, state.zoom - 0.2);
    applyStageDimensions();
  });
  el("btn-zoom-fit").addEventListener("click", () => {
    state.actualSize = false;
    state.zoom = 1.0;
    applyStageDimensions();
  });
  el("btn-zoom-actual").addEventListener("click", () => {
    state.actualSize = !state.actualSize;
    if (!state.actualSize) state.zoom = 1.0;
    applyStageDimensions();
  });
  el("canvas-viewport").addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        state.actualSize = false;
        const delta = e.deltaY < 0 ? 0.15 : -0.15;
        state.zoom = Math.max(0.25, Math.min(3.0, state.zoom + delta));
        applyStageDimensions();
      }
    },
    { passive: false }
  );
  window.addEventListener("resize", () => applyStageDimensions());

  // Automatically re-fit canvas when sidebars or toolbars expand/collapse
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => applyStageDimensions());
    ro.observe(el("canvas-viewport"));
  }

  // Minimize / Expand Toolboxes
  const toggleLeftPanel = () => {
    el("view-studio").classList.toggle("left-collapsed");
    setTimeout(() => applyStageDimensions(), 200);
  };
  const toggleRightPanel = () => {
    el("view-studio").classList.toggle("right-collapsed");
    setTimeout(() => applyStageDimensions(), 200);
  };
  el("btn-toggle-left").addEventListener("click", toggleLeftPanel);
  el("btn-expand-left").addEventListener("click", toggleLeftPanel);
  el("btn-toggle-right").addEventListener("click", toggleRightPanel);
  el("btn-expand-right").addEventListener("click", toggleRightPanel);
  el("btn-toggle-toolbar").addEventListener("click", () => {
    el("editor-stage").classList.toggle("toolbar-collapsed");
    setTimeout(() => applyStageDimensions(), 60);
  });

  // Fullscreen Toggle (native Fullscreen API + CSS zen fallback)
  function syncFullscreenIcons() {
    const isFs = Boolean(document.fullscreenElement) || document.body.classList.contains("is-zen-fullscreen");
    el("icon-fs-enter").classList.toggle("hidden", isFs);
    el("icon-fs-exit").classList.toggle("hidden", !isFs);
    el("btn-fullscreen").classList.toggle("active", isFs);
    el("btn-fullscreen-top").classList.toggle("active", isFs);
    setTimeout(() => applyStageDimensions(), 80);
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        document.body.classList.remove("is-zen-fullscreen");
      } else if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      } else {
        document.body.classList.toggle("is-zen-fullscreen");
      }
    } catch {
      document.body.classList.toggle("is-zen-fullscreen");
    }
    syncFullscreenIcons();
  }
  el("btn-fullscreen").addEventListener("click", toggleFullscreen);
  el("btn-fullscreen-top").addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", syncFullscreenIcons);

  el("chk-compare-split").addEventListener("change", async () => {
    if (el("chk-compare-split").checked && state.activePage) {
      await loadOriginalCompareImage(state.activePage);
    }
    updateSplitOverlay();
  });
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
    const scopeSpec = getRightPanelScopePayload();
    const filterVal = getFilterControlsValue();
    try {
      await executeScopedWithActiveFirst({
        scopeSpec,
        runOnScope: (sc) =>
          api.applyFilter(state.session.session_id, { ...sc, filter: filterVal }),
        onActiveComplete: (_res, ids) => {
          if (ids.length === 1 && resolveScopePageIds(scopeSpec, state.pages).length > 1) {
            showToast("Filter applied to current page — updating remaining pages...", "info");
          }
        },
        onAllComplete: (_responses, targetIds) => {
          showToast(`Applied filter to ${targetIds.length} page(s).`, "success");
        },
      });
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-reset-filter").addEventListener("click", async () => {
    const scopeSpec = getRightPanelScopePayload();
    const noneDefaults = state.presets.none || { preset: "none" };
    try {
      await executeScopedWithActiveFirst({
        scopeSpec,
        runOnScope: (sc) =>
          api.applyFilter(state.session.session_id, { ...sc, filter: noneDefaults }),
        onAllComplete: (_responses, targetIds) => {
          showToast(`Reset filter on ${targetIds.length} page(s).`, "success");
        },
      });
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  el("btn-open-export-pdf").addEventListener("click", () => el("modal-export-pdf").classList.remove("hidden"));
  el("btn-open-export-docx").addEventListener("click", () => el("modal-export-docx").classList.remove("hidden"));
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => el(btn.dataset.close).classList.add("hidden"));
  });
  ["modal-export-pdf", "modal-export-docx"].forEach((id) => {
    el(id).addEventListener("click", (e) => {
      if (e.target === el(id)) el(id).classList.add("hidden");
    });
  });

  el("exp-pdf-scope").addEventListener("change", () => {
    el("exp-pdf-range").disabled = el("exp-pdf-scope").value !== "range";
  });
  el("exp-docx-scope").addEventListener("change", () => {
    el("exp-docx-range").disabled = el("exp-docx-scope").value !== "range";
  });

  el("modal-export-pdf").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.tagName === "INPUT") {
      e.preventDefault();
      el("btn-confirm-export-pdf").click();
    }
  });
  el("modal-export-docx").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.tagName === "INPUT") {
      e.preventDefault();
      el("btn-confirm-export-docx").click();
    }
  });

  async function runPdfExportAndDownload(btn, busyLabel = "Generating PDF...") {
    if (!state.pages.length) {
      showToast("Upload or add at least one page first.", "error");
      return;
    }
    await withButtonBusy(btn, busyLabel, async () => {
      try {
        const scopeVal = el("exp-pdf-scope").value;
        const payload = {
          ...getScopePayload(scopeVal, el("exp-pdf-range").value),
          page_size: el("exp-pdf-size").value,
          orientation: el("exp-pdf-orient").value,
          margin_pt: Number(el("exp-pdf-margin").value || 0),
          dpi: Number(el("exp-pdf-dpi").value || 200),
          watermark: el("exp-pdf-watermark").value || null,
          page_numbers: el("exp-pdf-numbers").checked,
          filename: el("exp-pdf-name").value || "pdfmaker_document.pdf",
        };
        const targetCount = resolveScopePageIds(payload, state.pages).length;
        if (!targetCount) throw new Error("No matching pages selected to export.");
        showToast(`Preparing browser download (${targetCount} page${targetCount === 1 ? "" : "s"})...`, "info");
        const { blob, filename, downloadUrl } = await api.exportSessionPdf(
          state.session.session_id,
          payload
        );
        const outName = filename || payload.filename;
        const href = triggerDownload(blob, outName, downloadUrl);
        el("modal-export-pdf").classList.add("hidden");
        showToast(`Downloading PDF: ${outName}`, "success", href, outName);
      } catch (err) {
        showToast(err.message || "PDF export failed", "error");
      }
    });
    updateButtonsState();
  }

  async function runDocxExportAndDownload(btn, busyLabel = "Creating .docx...") {
    if (!state.pages.length) {
      showToast("Upload or add at least one page first.", "error");
      return;
    }
    await withButtonBusy(btn, busyLabel, async () => {
      try {
        const payload = {
          ...getScopePayload(el("exp-docx-scope").value, el("exp-docx-range").value),
          mode: el("exp-docx-mode").value,
          filename: el("exp-docx-name").value || "pdfmaker_document.docx",
          title: el("exp-docx-title").value || null,
        };
        const targetCount = resolveScopePageIds(payload, state.pages).length;
        if (!targetCount) throw new Error("No matching pages selected to export.");
        showToast(`Converting ${targetCount} page${targetCount === 1 ? "" : "s"} to .docx...`, "info");
        const { blob, filename, downloadUrl } = await api.exportSessionDocs(
          state.session.session_id,
          payload
        );
        const outName = filename || payload.filename;
        const href = triggerDownload(blob, outName, downloadUrl);
        el("modal-export-docx").classList.add("hidden");
        showToast(`Downloading Word doc: ${outName}`, "success", href, outName);
      } catch (err) {
        showToast(err.message || "DOCX export failed", "error");
      }
    });
    updateButtonsState();
  }

  el("btn-quick-download-pdf").addEventListener("click", () =>
    runPdfExportAndDownload(el("btn-quick-download-pdf"), "Downloading...")
  );

  el("btn-confirm-export-pdf").addEventListener("click", () =>
    runPdfExportAndDownload(el("btn-confirm-export-pdf"), "Generating PDF...")
  );

  el("btn-confirm-export-docx").addEventListener("click", () =>
    runDocxExportAndDownload(el("btn-confirm-export-docx"), "Creating .docx...")
  );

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
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    await withButtonBusy(submitBtn, "Converting to .docx...", async () => {
      try {
        const { blob, filename, downloadUrl } = await api.convertPdfToDocs(
          file,
          el("conv-pdf-mode").value,
          el("conv-pdf-range").value
        );
        const outName = filename || file.name.replace(/\.pdf$/i, ".docx");
        const href = triggerDownload(blob, outName, downloadUrl);
        showToast(`Converted PDF: ${outName}`, "success", href, outName);
      } catch (err) {
        showToast(err.message || "Conversion failed", "error");
      }
    });
  });

  el("form-docs-to-pdf").addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = el("conv-doc-file").files[0];
    if (!file) return;
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    await withButtonBusy(submitBtn, "Converting to .pdf...", async () => {
      try {
        const { blob, filename, downloadUrl } = await api.convertDocsToPdf(
          file,
          el("conv-doc-size").value
        );
        const outName = filename || file.name.replace(/\.[^.]+$/, ".pdf");
        const href = triggerDownload(blob, outName, downloadUrl);
        showToast(`Converted document: ${outName}`, "success", href, outName);
      } catch (err) {
        showToast(err.message || "Conversion failed", "error");
      }
    });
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
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length) addFilesToCombine(dropped);
  });
  el("combine-file-input").addEventListener("change", (e) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = "";
    addFilesToCombine(picked);
  });

  el("btn-combine-download").addEventListener("click", async () => {
    if (!combineQueue.length) return;
    await withButtonBusy(el("btn-combine-download"), "Combining PDFs...", async () => {
      try {
        const fname = el("combine-out-name").value || "combined_document.pdf";
        const { blob, filename, downloadUrl } = await api.combinePdfs(
          combineQueue,
          fname,
          el("combine-bookmarks").checked
        );
        const outName = filename || fname;
        const href = triggerDownload(blob, outName, downloadUrl);
        showToast(`Combined ${combineQueue.length} PDF(s)!`, "success", href, outName);
      } catch (err) {
        showToast(err.message || "Combine failed", "error");
      }
    });
  });

  el("btn-combine-to-workspace").addEventListener("click", async () => {
    if (!combineQueue.length) return;
    try {
      const fname = el("combine-out-name").value || "combined_document.pdf";
      const { blob, filename } = await api.combinePdfs(
        combineQueue,
        fname,
        el("combine-bookmarks").checked,
        { directBrowserDownload: false }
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
