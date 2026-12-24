/** Unified API adapter: uses local FastAPI backend when reachable, or clientEngine seamlessly on GitHub Pages. */

import { PRESET_DEFAULTS, clientEngine } from "./clientEngine.js";

let backendMode = null; // 'server' | 'browser'

async function detectBackendMode() {
  if (backendMode) return backendMode;
  const host = window.location.hostname;
  const isLikelyStaticHost =
    window.location.protocol === "file:" ||
    host.endsWith("github.io") ||
    host.endsWith("netlify.app") ||
    host.endsWith("vercel.app");

  if (!isLikelyStaticHost) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 700);
      const res = await fetch("./api/health", { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const ct = res.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          backendMode = "server";
          return backendMode;
        }
      }
    } catch {
      // Fallback to browser standalone mode
    }
  }
  backendMode = "browser";
  return backendMode;
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data?.detail) msg = data.detail;
    } catch {
      const text = await res.text();
      if (text) msg = text;
    }
    throw new Error(msg);
  }
  return res.json();
}

export const api = {
  async getMode() {
    return detectBackendMode();
  },

  async health() {
    if ((await detectBackendMode()) === "server") {
      return requestJson("./api/health");
    }
    return { status: "ok", mode: "browser", presets: PRESET_DEFAULTS };
  },

  async createSession() {
    if ((await detectBackendMode()) === "server") {
      return requestJson("./api/sessions", { method: "POST" });
    }
    return clientEngine.createSession();
  },

  async getSession(sessionId) {
    if ((await detectBackendMode()) === "server") {
      return requestJson(`./api/sessions/${encodeURIComponent(sessionId)}`);
    }
    return clientEngine.getSession(sessionId);
  },

  async uploadFilesUnlimited(sessionId, fileList, onProgress) {
    const files = Array.from(fileList || []);
    if (!files.length) return null;

    if ((await detectBackendMode()) === "browser") {
      return clientEngine.uploadFilesUnlimited(sessionId, files, onProgress);
    }

    const batchSize = 10;
    let uploadedFiles = 0;
    let latestSession = null;
    let totalAddedPages = 0;
    let lastAddedIds = [];

    for (let i = 0; i < files.length; i += batchSize) {
      const chunk = files.slice(i, i + batchSize);
      const fd = new FormData();
      for (const f of chunk) fd.append("files", f, f.name);
      const res = await requestJson(`./api/sessions/${encodeURIComponent(sessionId)}/upload`, {
        method: "POST",
        body: fd,
      });
      latestSession = res.session;
      totalAddedPages += res.added_count || 0;
      lastAddedIds = res.added_page_ids || [];
      uploadedFiles += chunk.length;
      if (onProgress) onProgress(uploadedFiles, files.length, totalAddedPages);
    }
    return { session: latestSession, addedCount: totalAddedPages, lastAddedIds };
  },

  async resolvePreviewSrc(sessionId, pageId, variant = "editor", includeAnnotations = false, cacheBust = 0) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.resolvePreviewSrc(sessionId, pageId, variant, includeAnnotations);
    }
    return `./api/sessions/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}/preview?variant=${variant}&include_annotations=${includeAnnotations ? "true" : "false"}&t=${cacheBust}`;
  },

  async previewFilterBlob(sessionId, pageId, filterSettings, signal) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.previewFilterBlob(sessionId, pageId, filterSettings);
    }
    const res = await fetch(
      `./api/sessions/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}/filter-preview?max_dim=1250`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(filterSettings),
        signal,
      }
    );
    if (!res.ok) throw new Error(`Filter preview failed (${res.status})`);
    return res.blob();
  },

  async getTextBlocks(sessionId, pageId) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.getTextBlocks(sessionId, pageId);
    }
    return requestJson(
      `./api/sessions/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}/text-blocks`
    );
  },

  async applyTransform(sessionId, payload) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.applyTransform(sessionId, payload);
    }
    return requestJson(`./api/sessions/${encodeURIComponent(sessionId)}/transform`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  async applyFilter(sessionId, payload) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.applyFilter(sessionId, payload);
    }
    return requestJson(`./api/sessions/${encodeURIComponent(sessionId)}/filter`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  async autoDetectPage(sessionId, payload) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.autoDetectPage(sessionId, payload);
    }
    return requestJson(`./api/sessions/${encodeURIComponent(sessionId)}/auto-detect-page`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  async detectPageQuad(sessionId, pageId) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.detectPageQuad(sessionId, pageId);
    }
    return requestJson(
      `./api/sessions/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}/detect-quad`
    );
  },

  async inspectPdf(file) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.inspectPdf(file);
    }
    const fd = new FormData();
    fd.append("file", file, file.name);
    return requestJson("./api/convert/inspect-pdf", { method: "POST", body: fd });
  },

  async combinePdfs(items, filename, addBookmarks, { directBrowserDownload = true } = {}) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.combinePdfs(items, filename, addBookmarks);
    }
    const fd = new FormData();
    const ranges = [];
    for (const item of items) {
      fd.append("files", item.file, item.file.name);
      ranges.push(item.range || "");
    }
    fd.append("ranges", JSON.stringify(ranges));
    fd.append("filename", filename || "combined.pdf");
    fd.append("add_bookmarks", addBookmarks ? "true" : "false");
    return api.exportBlob("./api/convert/combine-pdfs", { method: "POST", body: fd }, { directBrowserDownload });
  },

  async reorderPages(sessionId, pageIds) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.reorderPages(sessionId, pageIds);
    }
    return requestJson(`./api/sessions/${encodeURIComponent(sessionId)}/pages/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page_ids: pageIds }),
    });
  },

  async deletePages(sessionId, pageIds) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.deletePages(sessionId, pageIds);
    }
    return requestJson(`./api/sessions/${encodeURIComponent(sessionId)}/pages/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page_ids: pageIds }),
    });
  },

  async insertBlank(sessionId, afterPageId) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.insertBlank(sessionId, afterPageId);
    }
    return requestJson(`./api/sessions/${encodeURIComponent(sessionId)}/pages/insert-blank`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ after_page_id: afterPageId }),
    });
  },

  async duplicatePage(sessionId, pageId) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.duplicatePage(sessionId, pageId);
    }
    return requestJson(
      `./api/sessions/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}/duplicate`,
      { method: "POST" }
    );
  },

  async saveAnnotations(sessionId, pageId, annotations) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.saveAnnotations(sessionId, pageId, annotations);
    }
    return requestJson(
      `./api/sessions/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}/annotations`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ annotations }),
      }
    );
  },

  async exportSessionPdf(sessionId, payload) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.exportPdf(sessionId, payload);
    }
    return api.exportBlob(`./api/sessions/${encodeURIComponent(sessionId)}/export/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  async exportSessionDocs(sessionId, payload) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.exportDocs(sessionId, payload);
    }
    return api.exportBlob(`./api/sessions/${encodeURIComponent(sessionId)}/export/docx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  async convertPdfToDocs(file, mode, pageRange) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.directPdfToDocs(file, mode, pageRange);
    }
    const fd = new FormData();
    fd.append("file", file);
    fd.append("mode", mode);
    fd.append("page_range", pageRange || "");
    return api.exportBlob("./api/convert/pdf-to-docs", { method: "POST", body: fd });
  },

  async convertDocsToPdf(file, pageSize) {
    if ((await detectBackendMode()) === "browser") {
      return clientEngine.directDocsToPdf(file, pageSize);
    }
    const fd = new FormData();
    fd.append("file", file);
    fd.append("page_size", pageSize || "a4");
    return api.exportBlob("./api/convert/docs-to-pdf", { method: "POST", body: fd });
  },

  async exportBlob(url, options, { directBrowserDownload = true } = {}) {
    const reqUrl = directBrowserDownload
      ? `${url}${url.includes("?") ? "&" : "?"}prepare_only=true`
      : url;
    const res = await fetch(reqUrl, options);
    if (!res.ok) {
      let msg = `Export failed (${res.status})`;
      try {
        const j = await res.json();
        if (j?.detail) msg = j.detail;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const ct = res.headers.get("Content-Type") || "";
    if (ct.includes("application/json")) {
      const meta = await res.json();
      return {
        blob: null,
        filename: meta.filename || null,
        downloadUrl: meta.download_url || null,
      };
    }
    const disp = res.headers.get("Content-Disposition") || "";
    const match = disp.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : null;
    const token = res.headers.get("X-Download-Token");
    const downloadUrl = token ? `./api/downloads/${encodeURIComponent(token)}` : null;
    const blob = await res.blob();
    return { blob, filename, downloadUrl };
  },
};

export function triggerDownload(blob, filename, downloadUrl = null) {
  const safeName = filename || "pdfmaker_download";
  const blobUrl = blob ? URL.createObjectURL(blob) : null;
  const href = downloadUrl || blobUrl;
  if (!href) throw new Error("Empty download payload.");

  const a = document.createElement("a");
  a.style.display = "none";
  a.href = href;
  a.download = safeName;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 250);

  if (blobUrl) {
    const timer = setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    if (typeof timer?.unref === "function") timer.unref();
  }
  return href;
}
