"""Thread-safe workspace session storage and multi-format asset ingestion."""

from __future__ import annotations

from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import io
import json
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

import pymupdf
from PIL import Image, ImageOps

from app.docs_converter import document_bytes_to_pdf_bytes, workspace_pages_to_docx_bytes
from app.filters import PRESET_DEFAULTS, enhance_document_image
from app.models import (
    AnnotationItem,
    ApplyFilterRequest,
    ApplyTransformRequest,
    AutoDetectPageRequest,
    ExportDocsRequest,
    ExportPdfRequest,
    PageRecord,
    PageTransform,
    SessionState,
    resolve_scope_indices,
)
from app.page_detector import detect_page_boundary, transform_quad_for_action
from app.pdf_engine import (
    draw_annotations_pil,
    export_pages_to_pdf_bytes,
    extract_native_text_blocks,
    render_page_base_pil,
)

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".jfif", ".webp", ".bmp", ".tif", ".tiff", ".gif"}
DOC_EXTS = {".docx", ".txt", ".md", ".markdown", ".csv", ".log"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class SessionStore:
    """Manages workspace sessions, uploaded files, page transforms, filters, and exports."""

    def __init__(self, base_dir: Path | str = ".sessions") -> None:
        self.base_dir = Path(base_dir)
        self.base_dir.mkdir(parents=True, exist_ok=True)
        self._locks: Dict[str, threading.RLock] = {}
        self._global_lock = threading.Lock()
        self._session_cache: Dict[str, SessionState] = {}
        self._preview_cache: OrderedDict[tuple, bytes] = OrderedDict()
        self._cache_lock = threading.Lock()
        self._max_cache_items = 200

    def _lock_for(self, session_id: str) -> threading.RLock:
        with self._global_lock:
            if session_id not in self._locks:
                self._locks[session_id] = threading.RLock()
            return self._locks[session_id]

    def session_dir(self, session_id: str) -> Path:
        safe_id = "".join(ch for ch in session_id if ch.isalnum() or ch in ("-", "_"))
        if not safe_id:
            raise ValueError("Invalid session_id")
        return self.base_dir / safe_id

    def _state_path(self, session_id: str) -> Path:
        return self.session_dir(session_id) / "session.json"

    def create_session(self) -> SessionState:
        session_id = uuid.uuid4().hex[:12]
        sdir = self.session_dir(session_id)
        (sdir / "assets").mkdir(parents=True, exist_ok=True)
        now = _now_iso()
        state = SessionState(session_id=session_id, created_at=now, updated_at=now, pages=[])
        self._save_state(state)
        return state

    def get_session(self, session_id: str) -> SessionState:
        with self._lock_for(session_id):
            cached = self._session_cache.get(session_id)
            if cached is not None:
                return cached.model_copy(deep=True)
            path = self._state_path(session_id)
            if not path.exists():
                raise FileNotFoundError(f"Session '{session_id}' not found.")
            data = json.loads(path.read_text(encoding="utf-8"))
            state = SessionState.model_validate(data)
            self._session_cache[session_id] = state
            return state.model_copy(deep=True)

    def _save_state(self, state: SessionState) -> None:
        state.updated_at = _now_iso()
        self._session_cache[state.session_id] = state
        path = self._state_path(state.session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(state.model_dump_json(indent=2), encoding="utf-8")

    def delete_session(self, session_id: str) -> None:
        with self._lock_for(session_id):
            self._session_cache.pop(session_id, None)
            sdir = self.session_dir(session_id)
            if sdir.exists():
                shutil.rmtree(sdir, ignore_errors=True)

    def ingest_uploaded_files(
        self,
        session_id: str,
        items: Iterable[Tuple[str, bytes]],
    ) -> Tuple[SessionState, List[PageRecord]]:
        """Ingest unlimited images, PDFs, or Docs (.docx/.txt/.md) into a session."""
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            sdir = self.session_dir(session_id)
            assets_dir = sdir / "assets"
            assets_dir.mkdir(parents=True, exist_ok=True)
            added: List[PageRecord] = []

            for raw_name, raw_bytes in items:
                filename = Path(raw_name or "untitled").name
                ext = Path(filename).suffix.lower()
                file_uid = uuid.uuid4().hex[:10]

                if ext in IMAGE_EXTS:
                    with Image.open(io.BytesIO(raw_bytes)) as im:
                        im = ImageOps.exif_transpose(im)
                        if im.mode not in ("RGB", "RGBA"):
                            im = im.convert("RGB")
                        elif im.mode == "RGBA":
                            bg = Image.new("RGB", im.size, (255, 255, 255))
                            bg.paste(im, mask=im.split()[3])
                            im = bg
                        w, h = im.size
                        rel = f"assets/{file_uid}.png"
                        # Save fast lossless PNG for clean editing/filtering; JPEG if very huge
                        if ext in (".jpg", ".jpeg"):
                            rel = f"assets/{file_uid}.jpg"
                            im.save(sdir / rel, format="JPEG", quality=94)
                        else:
                            im.save(sdir / rel, format="PNG")

                    rec = PageRecord(
                        id=uuid.uuid4().hex[:10],
                        source_type="image",
                        source_filename=filename,
                        source_file_rel=rel,
                        source_page_index=0,
                        orig_width=w,
                        orig_height=h,
                        has_native_text=False,
                    )
                    state.pages.append(rec)
                    added.append(rec)

                elif ext == ".pdf":
                    rel = f"assets/{file_uid}.pdf"
                    (sdir / rel).write_bytes(raw_bytes)
                    with pymupdf.open(sdir / rel) as pdf_doc:
                        for pno in range(len(pdf_doc)):
                            pdf_page = pdf_doc[pno]
                            has_txt = bool(pdf_page.get_text("text").strip())
                            rec = PageRecord(
                                id=uuid.uuid4().hex[:10],
                                source_type="pdf",
                                source_filename=f"{filename} (p.{pno + 1})",
                                source_file_rel=rel,
                                source_page_index=pno,
                                orig_width=int(round(pdf_page.rect.width)),
                                orig_height=int(round(pdf_page.rect.height)),
                                has_native_text=has_txt,
                            )
                            state.pages.append(rec)
                            added.append(rec)

                elif ext in DOC_EXTS:
                    pdf_bytes = document_bytes_to_pdf_bytes(raw_bytes, filename)
                    rel = f"assets/{file_uid}.pdf"
                    (sdir / rel).write_bytes(pdf_bytes)
                    with pymupdf.open(sdir / rel) as pdf_doc:
                        for pno in range(len(pdf_doc)):
                            pdf_page = pdf_doc[pno]
                            rec = PageRecord(
                                id=uuid.uuid4().hex[:10],
                                source_type="pdf",
                                source_filename=f"{filename} (p.{pno + 1})",
                                source_file_rel=rel,
                                source_page_index=pno,
                                orig_width=int(round(pdf_page.rect.width)),
                                orig_height=int(round(pdf_page.rect.height)),
                                has_native_text=True,
                            )
                            state.pages.append(rec)
                            added.append(rec)
                else:
                    raise ValueError(
                        f"Unsupported file type '{ext}' for '{filename}'. Supported: images, PDF, DOCX, TXT, MD."
                    )

            self._save_state(state)
            return state, added

    def reorder_pages(self, session_id: str, page_ids: List[str]) -> SessionState:
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            by_id = {p.id: p for p in state.pages}
            reordered: List[PageRecord] = []
            seen = set()
            for pid in page_ids:
                if pid in by_id and pid not in seen:
                    reordered.append(by_id[pid])
                    seen.add(pid)
            for p in state.pages:
                if p.id not in seen:
                    reordered.append(p)
            state.pages = reordered
            self._save_state(state)
            return state

    def delete_pages(self, session_id: str, page_ids: List[str]) -> SessionState:
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            drop = set(page_ids)
            state.pages = [p for p in state.pages if p.id not in drop]
            self._save_state(state)
            return state

    def insert_blank_page(
        self,
        session_id: str,
        after_page_id: Optional[str] = None,
        width: int = 1240,
        height: int = 1754,
    ) -> Tuple[SessionState, PageRecord]:
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            blank = PageRecord(
                id=uuid.uuid4().hex[:10],
                source_type="blank",
                source_filename="Blank Page",
                source_file_rel="",
                orig_width=max(200, min(4000, width)),
                orig_height=max(200, min(4000, height)),
            )
            if after_page_id:
                idx = next(
                    (i for i, p in enumerate(state.pages) if p.id == after_page_id),
                    len(state.pages) - 1,
                )
                state.pages.insert(idx + 1, blank)
            else:
                state.pages.append(blank)
            self._save_state(state)
            return state, blank

    def duplicate_page(self, session_id: str, page_id: str) -> Tuple[SessionState, PageRecord]:
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            idx = next((i for i, p in enumerate(state.pages) if p.id == page_id), -1)
            if idx < 0:
                raise ValueError(f"Page '{page_id}' not found.")
            orig = state.pages[idx]
            clone = orig.model_copy(deep=True)
            clone.id = uuid.uuid4().hex[:10]
            clone.source_filename = f"{orig.source_filename} (Copy)"
            state.pages.insert(idx + 1, clone)
            self._save_state(state)
            return state, clone

    def apply_transform(
        self, session_id: str, req: ApplyTransformRequest
    ) -> Tuple[SessionState, List[int]]:
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            indices = resolve_scope_indices(req, state.pages)
            for idx in indices:
                t = state.pages[idx].transform
                if req.action in ("rotate_cw", "rotate_ccw", "rotate_180", "flip_h", "flip_v"):
                    if req.action == "rotate_cw":
                        t.rotation = (t.rotation + 90) % 360
                    elif req.action == "rotate_ccw":
                        t.rotation = (t.rotation - 90) % 360
                    elif req.action == "rotate_180":
                        t.rotation = (t.rotation + 180) % 360
                    elif req.action == "flip_h":
                        t.flip_h = not t.flip_h
                    elif req.action == "flip_v":
                        t.flip_v = not t.flip_v
                    if t.page_quad is not None:
                        t.page_quad = transform_quad_for_action(t.page_quad, req.action)
                elif req.action == "set_fine_angle":
                    if req.fine_angle is not None:
                        t.fine_angle = max(-45.0, min(45.0, float(req.fine_angle)))
                elif req.action == "set_crop":
                    t.crop = req.crop
                elif req.action == "set_page_quad":
                    t.page_quad = (
                        [[float(pt[0]), float(pt[1])] for pt in req.page_quad]
                        if req.page_quad is not None
                        else None
                    )
                    if req.white_border_pct is not None:
                        t.white_border_pct = req.white_border_pct
                    if req.edge_clean_pct is not None:
                        t.edge_clean_pct = req.edge_clean_pct
                elif req.action == "set_white_border":
                    if req.white_border_pct is not None:
                        t.white_border_pct = req.white_border_pct
                    if req.edge_clean_pct is not None:
                        t.edge_clean_pct = req.edge_clean_pct
                elif req.action == "reset_transform":
                    state.pages[idx].transform = PageTransform()
            self._save_state(state)
            return state, indices

    def detect_page_quad_for_page(self, session_id: str, page_id: str) -> dict:
        state = self.get_session(session_id)
        page = next((p for p in state.pages if p.id == page_id), None)
        if page is None:
            raise ValueError(f"Page '{page_id}' not found.")
        sdir = self.session_dir(session_id)
        oriented = render_page_base_pil(
            sdir,
            page,
            dpi=96,
            max_dim=480,
            apply_filter=False,
            include_quad=False,
            include_border=False,
        )
        return detect_page_boundary(oriented)

    def auto_detect_pages(
        self, session_id: str, req: AutoDetectPageRequest
    ) -> Tuple[SessionState, List[dict]]:
        # Read snapshot without holding the lock during CPU-heavy detection
        snapshot = self.get_session(session_id)
        sdir = self.session_dir(session_id)
        indices = resolve_scope_indices(req, snapshot.pages)
        results: List[dict] = []

        def _detect_one(idx: int) -> Tuple[int, str, dict]:
            page = snapshot.pages[idx]
            det = {"quad": None, "detected": False, "confidence": 0.0}
            if req.apply_boundary:
                oriented = render_page_base_pil(
                    sdir,
                    page,
                    dpi=96,
                    max_dim=440,
                    apply_filter=False,
                    include_quad=False,
                    include_border=False,
                )
                det = detect_page_boundary(oriented)
            return idx, page.id, det

        if len(indices) > 1 and req.apply_boundary:
            with ThreadPoolExecutor(max_workers=min(4, len(indices))) as pool:
                computed = list(pool.map(_detect_one, indices))
        else:
            computed = [_detect_one(idx) for idx in indices]

        det_by_id = {pid: (idx, det) for idx, pid, det in computed}

        with self._lock_for(session_id):
            state = self.get_session(session_id)
            for idx, page in enumerate(state.pages):
                if page.id not in det_by_id:
                    continue
                _, det = det_by_id[page.id]
                if req.apply_boundary and det["detected"]:
                    page.transform.page_quad = det["quad"]
                    page.transform.edge_clean_pct = req.edge_clean_pct
                page.transform.white_border_pct = req.white_border_pct
                if req.auto_clean_paper and page.filter.preset == "none":
                    page.filter = PRESET_DEFAULTS["handwritten_clean"].model_copy(deep=True)
                results.append(
                    {
                        "page_id": page.id,
                        "page_index": idx,
                        "detected": det["detected"],
                        "confidence": det["confidence"],
                        "quad": det["quad"],
                    }
                )
            self._save_state(state)
            return state, results

    def apply_filter(
        self, session_id: str, req: ApplyFilterRequest
    ) -> Tuple[SessionState, List[int]]:
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            indices = resolve_scope_indices(req, state.pages)
            for idx in indices:
                state.pages[idx].filter = req.filter.model_copy(deep=True)
            self._save_state(state)
            return state, indices

    def save_annotations(
        self, session_id: str, page_id: str, annotations: List[AnnotationItem]
    ) -> SessionState:
        with self._lock_for(session_id):
            state = self.get_session(session_id)
            page = next((p for p in state.pages if p.id == page_id), None)
            if page is None:
                raise ValueError(f"Page '{page_id}' not found.")
            page.annotations = [a.model_copy(deep=True) for a in annotations]
            self._save_state(state)
            return state

    def get_page(self, session_id: str, page_id: str) -> PageRecord:
        state = self.get_session(session_id)
        page = next((p for p in state.pages if p.id == page_id), None)
        if page is None:
            raise ValueError(f"Page '{page_id}' not found.")
        return page

    def _page_cache_sig(self, page: PageRecord) -> str:
        return json.dumps(
            {
                "t": page.transform.model_dump(),
                "f": page.filter.model_dump(),
                "a": [a.model_dump() for a in page.annotations],
            },
            sort_keys=True,
        )

    def render_page_bytes(
        self,
        session_id: str,
        page_id: str,
        variant: str = "editor",
        include_annotations: bool = False,
        max_dim: Optional[int] = None,
        override_filter=None,
    ) -> bytes:
        state = self.get_session(session_id)
        page = next((p for p in state.pages if p.id == page_id), None)
        if page is None:
            raise ValueError(f"Page '{page_id}' not found.")

        cache_key = None
        if override_filter is None:
            cache_key = (
                session_id,
                page_id,
                variant,
                include_annotations,
                max_dim,
                self._page_cache_sig(page),
            )
            with self._cache_lock:
                cached = self._preview_cache.get(cache_key)
                if cached is not None:
                    self._preview_cache.move_to_end(cache_key)
                    return cached

        sdir = self.session_dir(session_id)

        if variant == "thumb":
            target_dim = max_dim or 240
            dpi = 72
        elif variant == "original":
            target_dim = max_dim or 1300
            dpi = 140
        elif variant == "raw_oriented":
            target_dim = max_dim or 1300
            dpi = 140
        else:
            target_dim = max_dim or 1350
            dpi = 145

        is_raw_oriented = variant == "raw_oriented"
        apply_f = variant not in ("original", "raw_oriented") and override_filter is None
        img = render_page_base_pil(
            sdir,
            page,
            dpi=dpi,
            max_dim=target_dim,
            apply_filter=apply_f,
            include_quad=not is_raw_oriented,
            include_border=not is_raw_oriented,
        )
        if override_filter is not None and override_filter.preset != "none":
            img = enhance_document_image(img, override_filter, preview_max_dim=target_dim)

        if include_annotations and page.annotations:
            img = draw_annotations_pil(img, page.annotations)

        buf = io.BytesIO()
        if variant == "thumb":
            img.save(buf, format="JPEG", quality=80)
        else:
            # compress_level=1 is ~4-5x faster than default zlib level 6 for interactive previews
            img.save(buf, format="PNG", compress_level=1)
        data = buf.getvalue()

        if cache_key is not None:
            with self._cache_lock:
                self._preview_cache[cache_key] = data
                self._preview_cache.move_to_end(cache_key)
                while len(self._preview_cache) > self._max_cache_items:
                    self._preview_cache.popitem(last=False)

        return data

    def get_native_text_blocks(self, session_id: str, page_id: str) -> List[dict]:
        page = self.get_page(session_id, page_id)
        return extract_native_text_blocks(self.session_dir(session_id), page)

    def export_pdf(self, session_id: str, req: ExportPdfRequest) -> Tuple[str, bytes]:
        state = self.get_session(session_id)
        indices = resolve_scope_indices(req, state.pages)
        selected_pages = [state.pages[i] for i in indices]
        if not selected_pages:
            raise ValueError("No pages selected to export.")
        pdf_bytes = export_pages_to_pdf_bytes(
            self.session_dir(session_id), selected_pages, req
        )
        fname = req.filename.strip() or "pdfmaker_export.pdf"
        if not fname.lower().endswith(".pdf"):
            fname += ".pdf"
        return fname, pdf_bytes

    def export_docs(self, session_id: str, req: ExportDocsRequest) -> Tuple[str, bytes]:
        state = self.get_session(session_id)
        indices = resolve_scope_indices(req, state.pages)
        selected_pages = [state.pages[i] for i in indices]
        if not selected_pages:
            raise ValueError("No pages selected to export.")
        sdir = self.session_dir(session_id)

        def _render_doc_page(pg: PageRecord) -> Image.Image:
            img = render_page_base_pil(
                sdir, pg, dpi=180, max_dim=2100, apply_filter=True
            )
            if pg.annotations:
                img = draw_annotations_pil(img, pg.annotations)
            return img

        if len(selected_pages) > 1:
            with ThreadPoolExecutor(max_workers=min(6, len(selected_pages))) as pool:
                rendered_list = list(pool.map(_render_doc_page, selected_pages))
        else:
            rendered_list = [_render_doc_page(selected_pages[0])]

        open_docs: Dict[str, pymupdf.Document] = {}
        tuples = []
        try:
            for page, rendered in zip(selected_pages, rendered_list):
                native_page = None
                if page.source_type == "pdf":
                    if page.source_file_rel not in open_docs:
                        open_docs[page.source_file_rel] = pymupdf.open(
                            sdir / page.source_file_rel
                        )
                    native_page = open_docs[page.source_file_rel][page.source_page_index]

                tuples.append((page, rendered, native_page))

            docx_bytes = workspace_pages_to_docx_bytes(
                tuples, mode=req.mode, title=req.title
            )
        finally:
            for d in open_docs.values():
                d.close()

        fname = req.filename.strip() or "pdfmaker_export.docx"
        if not fname.lower().endswith(".docx"):
            fname += ".docx"
        return fname, docx_bytes
