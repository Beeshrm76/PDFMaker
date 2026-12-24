"""FastAPI application for PDFMaker Studio."""

from __future__ import annotations

from collections import OrderedDict
import io
import threading
import uuid
from pathlib import Path
from typing import Optional, Tuple

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import UploadFile

from app.docs_converter import document_bytes_to_pdf_bytes, pdf_bytes_to_docx_bytes
from app.filters import get_preset_defaults
from app.models import (
    ApplyFilterRequest,
    ApplyTransformRequest,
    AutoDetectPageRequest,
    DeletePagesRequest,
    ExportDocsRequest,
    ExportPdfRequest,
    FilterSettings,
    InsertBlankRequest,
    ReorderRequest,
    SaveAnnotationsRequest,
    parse_page_range,
)
from app.pdf_engine import combine_pdfs_bytes
from app.session_store import SessionStore

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "docs"
SESSIONS_DIR = BASE_DIR / ".sessions"

app = FastAPI(title="PDFMaker Studio", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition", "X-Download-Token"],
)


@app.middleware("http")
async def _no_stale_static_cache(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if not path.startswith("/api/") and (
        path == "/" or path.endswith((".html", ".js", ".css"))
    ):
        response.headers["Cache-Control"] = "no-cache, must-revalidate"
    return response

store = SessionStore(SESSIONS_DIR)

# Bounded LRU cache so browsers/webviews can download exported files via direct GET attachment URL
_DOWNLOAD_LOCK = threading.Lock()
_DOWNLOAD_CACHE: "OrderedDict[str, Tuple[str, str, bytes]]" = OrderedDict()
_MAX_DOWNLOAD_ITEMS = 16
_MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024


def _safe_download_filename(name: str, default_ext: str) -> str:
    clean = Path(str(name or "").replace('"', "").replace("\r", "").replace("\n", "")).name.strip()
    if not clean:
        clean = f"pdfmaker_document{default_ext}"
    if not clean.lower().endswith(default_ext.lower()):
        clean += default_ext
    return clean


def _register_download(filename: str, media_type: str, data: bytes) -> str:
    token = uuid.uuid4().hex
    with _DOWNLOAD_LOCK:
        _DOWNLOAD_CACHE[token] = (filename, media_type, data)
        _DOWNLOAD_CACHE.move_to_end(token)
        while len(_DOWNLOAD_CACHE) > _MAX_DOWNLOAD_ITEMS:
            _DOWNLOAD_CACHE.popitem(last=False)
        total_bytes = sum(len(item[2]) for item in _DOWNLOAD_CACHE.values())
        while len(_DOWNLOAD_CACHE) > 1 and total_bytes > _MAX_DOWNLOAD_BYTES:
            _, evicted = _DOWNLOAD_CACHE.popitem(last=False)
            total_bytes -= len(evicted[2])
    return token


def _build_download_response(
    raw_name: str,
    default_ext: str,
    media_type: str,
    data: bytes,
    prepare_only: bool = False,
):
    safe_name = _safe_download_filename(raw_name, default_ext)
    token = _register_download(safe_name, media_type, data)
    if prepare_only:
        return {
            "download_url": f"./api/downloads/{token}",
            "filename": safe_name,
            "size_bytes": len(data),
        }
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{safe_name}"',
            "X-Download-Token": token,
        },
    )


@app.get("/api/downloads/{token}")
def fetch_cached_download(token: str):
    """Serve recently generated exports as a standard HTTP GET attachment download."""
    with _DOWNLOAD_LOCK:
        entry = _DOWNLOAD_CACHE.get(token)
        if entry is None:
            raise HTTPException(status_code=404, detail="Download link expired. Please export again.")
        _DOWNLOAD_CACHE.move_to_end(token)
        filename, media_type, data = entry
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "presets": get_preset_defaults(),
    }


@app.get("/api/presets")
def list_presets():
    return {"presets": get_preset_defaults()}


@app.post("/api/sessions")
def create_session():
    state = store.create_session()
    return state.model_dump()


@app.get("/api/sessions/{session_id}")
def get_session(session_id: str):
    try:
        return store.get_session(session_id).model_dump()
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.delete("/api/sessions/{session_id}")
def delete_session(session_id: str):
    store.delete_session(session_id)
    return {"deleted": True}


@app.post("/api/sessions/{session_id}/upload")
async def upload_files(session_id: str, request: Request):
    """Upload unlimited files (images, PDFs, DOCX, TXT, MD) into the session."""
    try:
        form = await request.form(max_files=100000, max_fields=100000)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to parse upload: {exc}") from exc

    uploaded_items = []
    try:
        for _, value in form.multi_items():
            if isinstance(value, UploadFile) or (hasattr(value, "read") and hasattr(value, "filename")):
                data = await value.read()
                if data:
                    uploaded_items.append((value.filename or "upload.bin", data))
    finally:
        await form.close()

    if not uploaded_items:
        raise HTTPException(status_code=400, detail="No files provided.")

    try:
        state, added = store.ingest_uploaded_files(session_id, uploaded_items)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Upload processing failed: {exc}") from exc

    return {
        "session": state.model_dump(),
        "added_count": len(added),
        "added_page_ids": [p.id for p in added],
    }


@app.get("/api/sessions/{session_id}/pages/{page_id}/preview")
def get_page_preview(
    session_id: str,
    page_id: str,
    variant: str = Query("editor", pattern="^(thumb|editor|original|raw_oriented)$"),
    include_annotations: bool = Query(False),
    max_dim: Optional[int] = Query(None, ge=100, le=3000),
):
    try:
        data = store.render_page_bytes(
            session_id,
            page_id,
            variant=variant,
            include_annotations=include_annotations,
            max_dim=max_dim,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    media_type = "image/jpeg" if variant == "thumb" else "image/png"
    # Preview URLs include a per-page version query param (?t=v), so private caching prevents redundant fetches
    return Response(
        content=data,
        media_type=media_type,
        headers={"Cache-Control": "private, max-age=3600"},
    )


@app.post("/api/sessions/{session_id}/pages/{page_id}/filter-preview")
def preview_filter_on_page(
    session_id: str,
    page_id: str,
    settings: FilterSettings,
    max_dim: int = Query(1200, ge=200, le=2400),
):
    """Non-destructive live filter preview for slider adjustments."""
    try:
        data = store.render_page_bytes(
            session_id,
            page_id,
            variant="editor",
            include_annotations=False,
            max_dim=max_dim,
            override_filter=settings,
        )
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(content=data, media_type="image/png", headers={"Cache-Control": "no-store"})


@app.get("/api/sessions/{session_id}/pages/{page_id}/text-blocks")
def get_text_blocks(session_id: str, page_id: str):
    try:
        blocks = store.get_native_text_blocks(session_id, page_id)
        return {"blocks": blocks}
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/transform")
def apply_transform(session_id: str, req: ApplyTransformRequest):
    try:
        state, indices = store.apply_transform(session_id, req)
        return {"session": state.model_dump(), "affected_indices": indices}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/auto-detect-page")
def auto_detect_page(session_id: str, req: AutoDetectPageRequest):
    """Detect page boundaries, perspective-remove desk background, and add a white digital border."""
    try:
        state, detections = store.auto_detect_pages(session_id, req)
        return {"session": state.model_dump(), "detections": detections}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/sessions/{session_id}/pages/{page_id}/detect-quad")
def detect_page_quad(session_id: str, page_id: str):
    """Preview detected 4-corner page boundary [TL, TR, BR, BL] for interactive corner tuning."""
    try:
        return store.detect_page_quad_for_page(session_id, page_id)
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/filter")
def apply_filter(session_id: str, req: ApplyFilterRequest):
    try:
        state, indices = store.apply_filter(session_id, req)
        return {"session": state.model_dump(), "affected_indices": indices}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/pages/reorder")
def reorder_pages(session_id: str, req: ReorderRequest):
    try:
        state = store.reorder_pages(session_id, req.page_ids)
        return {"session": state.model_dump()}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/pages/delete")
def delete_pages(session_id: str, req: DeletePagesRequest):
    try:
        state = store.delete_pages(session_id, req.page_ids)
        return {"session": state.model_dump()}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/pages/insert-blank")
def insert_blank_page(session_id: str, req: InsertBlankRequest):
    try:
        state, blank = store.insert_blank_page(
            session_id, req.after_page_id, req.width, req.height
        )
        return {"session": state.model_dump(), "page": blank.model_dump()}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/pages/{page_id}/duplicate")
def duplicate_page(session_id: str, page_id: str):
    try:
        state, clone = store.duplicate_page(session_id, page_id)
        return {"session": state.model_dump(), "page": clone.model_dump()}
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.put("/api/sessions/{session_id}/pages/{page_id}/annotations")
def save_annotations(session_id: str, page_id: str, req: SaveAnnotationsRequest):
    try:
        state = store.save_annotations(session_id, page_id, req.annotations)
        return {"session": state.model_dump()}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/sessions/{session_id}/export/pdf")
def export_pdf(
    session_id: str,
    req: ExportPdfRequest,
    prepare_only: bool = Query(False),
):
    try:
        fname, pdf_bytes = store.export_pdf(session_id, req)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return _build_download_response(
        fname, ".pdf", "application/pdf", pdf_bytes, prepare_only=prepare_only
    )


@app.post("/api/sessions/{session_id}/export/docx")
def export_docs(
    session_id: str,
    req: ExportDocsRequest,
    prepare_only: bool = Query(False),
):
    try:
        fname, docx_bytes = store.export_docs(session_id, req)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    return _build_download_response(
        fname, ".docx", mime, docx_bytes, prepare_only=prepare_only
    )


@app.post("/api/convert/pdf-to-docs")
async def direct_pdf_to_docs(
    request: Request,
    prepare_only: bool = Query(False),
):
    """Direct PDF -> DOCX converter endpoint."""
    form = await request.form()
    try:
        file = form.get("file")
        if file is None or not hasattr(file, "read"):
            raise HTTPException(status_code=400, detail="A PDF file is required.")
        mode = str(form.get("mode", "auto"))
        page_range = str(form.get("page_range", "")).strip()
        filename = getattr(file, "filename", None) or "converted.pdf"
        pdf_bytes = await file.read()
    finally:
        await form.close()
    if not pdf_bytes:
        raise HTTPException(status_code=400, detail="Uploaded PDF is empty.")

    try:
        import pymupdf

        with pymupdf.open(stream=pdf_bytes, filetype="pdf") as d:
            total = len(d)
        indices = parse_page_range(page_range, total) if page_range else None
        docx_bytes = pdf_bytes_to_docx_bytes(
            pdf_bytes, mode=mode, page_indices=indices
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"PDF to DOCX failed: {exc}") from exc

    mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    return _build_download_response(
        f"{Path(filename).stem}.docx", ".docx", mime, docx_bytes, prepare_only=prepare_only
    )


@app.post("/api/convert/docs-to-pdf")
async def direct_docs_to_pdf(
    request: Request,
    prepare_only: bool = Query(False),
):
    """Direct DOCX / MD / TXT -> PDF converter endpoint."""
    form = await request.form()
    try:
        file = form.get("file")
        if file is None or not hasattr(file, "read"):
            raise HTTPException(status_code=400, detail="A document file (.docx/.md/.txt) is required.")
        page_size = str(form.get("page_size", "a4")).lower()
        if page_size not in ("a4", "letter", "legal"):
            page_size = "a4"
        filename = getattr(file, "filename", None) or "document.docx"
        data = await file.read()
    finally:
        await form.close()
    try:
        pdf_bytes = document_bytes_to_pdf_bytes(data, filename, page_size=page_size)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Document to PDF failed: {exc}") from exc

    return _build_download_response(
        f"{Path(filename).stem}.pdf", ".pdf", "application/pdf", pdf_bytes, prepare_only=prepare_only
    )


@app.post("/api/convert/inspect-pdf")
async def inspect_pdf_endpoint(request: Request):
    """Return page count for an uploaded PDF (used by Combine PDFs UI)."""
    form = await request.form()
    try:
        file = form.get("file")
        if file is None or not hasattr(file, "read"):
            raise HTTPException(status_code=400, detail="PDF file is required.")
        data = await file.read()
        filename = getattr(file, "filename", None) or "document.pdf"
    finally:
        await form.close()
    try:
        import pymupdf

        with pymupdf.open(stream=data, filetype="pdf") as d:
            pages = len(d)
        return {"filename": filename, "page_count": pages, "size_bytes": len(data)}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid PDF: {exc}") from exc


@app.post("/api/convert/combine-pdfs")
async def combine_pdfs_endpoint(
    request: Request,
    prepare_only: bool = Query(False),
):
    """Combine multiple PDFs (in order, with optional per-PDF page ranges & bookmarks) into one PDF."""
    import json

    form = await request.form(max_files=100000, max_fields=100000)
    try:
        raw_ranges = str(form.get("ranges", "[]"))
        try:
            ranges_list = json.loads(raw_ranges) if raw_ranges else []
        except Exception:
            ranges_list = []

        add_bookmarks = str(form.get("add_bookmarks", "true")).lower() != "false"
        out_name = str(form.get("filename", "combined.pdf")).strip() or "combined.pdf"
        if not out_name.lower().endswith(".pdf"):
            out_name += ".pdf"

        pdf_files = []
        for key, value in form.multi_items():
            if key == "files" and (
                isinstance(value, UploadFile)
                or (hasattr(value, "read") and hasattr(value, "filename"))
            ):
                data = await value.read()
                if data:
                    idx = len(pdf_files)
                    rng = (
                        str(ranges_list[idx])
                        if idx < len(ranges_list) and ranges_list[idx]
                        else None
                    )
                    pdf_files.append((value.filename or f"doc_{idx + 1}.pdf", data, rng))
    finally:
        await form.close()

    if len(pdf_files) < 1:
        raise HTTPException(status_code=400, detail="Upload at least 1 PDF to combine.")

    try:
        combined = combine_pdfs_bytes(pdf_files, add_bookmarks=add_bookmarks)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Combine PDFs failed: {exc}") from exc

    return _build_download_response(
        out_name, ".pdf", "application/pdf", combined, prepare_only=prepare_only
    )


if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
