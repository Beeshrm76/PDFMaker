"""Pydantic schemas and range parsing helpers for PDFMaker Studio."""

from __future__ import annotations

from typing import List, Literal, Optional
from pydantic import BaseModel, Field


FilterPreset = Literal[
    "none",
    "omnifix",
    "handwritten_clean",
    "handwritten_bw",
    "bleed_through_killer",
    "grayscale_doc",
    "magic_boost",
]

AnnotationKind = Literal[
    "text",
    "pen",
    "highlight",
    "rect",
    "whiteout",
    "redact",
    "line",
    "arrow",
    "text_replace",
]


class CropRect(BaseModel):
    """Normalized crop rectangle in [0, 1] relative to the rotated/flipped page."""

    x: float = Field(default=0.0, ge=0.0, le=1.0)
    y: float = Field(default=0.0, ge=0.0, le=1.0)
    w: float = Field(default=1.0, gt=0.0, le=1.0)
    h: float = Field(default=1.0, gt=0.0, le=1.0)


class PageTransform(BaseModel):
    """Geometric transforms applied to a page."""

    rotation: int = 0  # 0, 90, 180, 270 clockwise
    fine_angle: float = Field(default=0.0, ge=-45.0, le=45.0)
    flip_h: bool = False
    flip_v: bool = False
    crop: Optional[CropRect] = None
    page_quad: Optional[List[List[float]]] = None  # [TL, TR, BR, BL] normalized in rotated/flipped space
    white_border_pct: float = Field(default=0.0, ge=0.0, le=20.0)
    edge_clean_pct: float = Field(default=0.0, ge=0.0, le=5.0)


class FilterSettings(BaseModel):
    """Handwritten note enhancement & background noise removal settings."""

    preset: FilterPreset = "none"
    noise_suppression: int = Field(default=65, ge=0, le=100)
    contrast: int = Field(default=55, ge=0, le=100)
    ink_darkness: int = Field(default=60, ge=0, le=100)
    white_balance: int = Field(default=70, ge=0, le=100)
    sharpness: int = Field(default=35, ge=0, le=100)
    remove_lines: bool = False
    preserve_color: bool = True


class AnnotationItem(BaseModel):
    """An editable visual/text annotation or PDF text replacement on a page."""

    id: str
    kind: AnnotationKind
    x: float = 0.0
    y: float = 0.0
    w: float = 0.0
    h: float = 0.0
    x2: Optional[float] = None
    y2: Optional[float] = None
    points: Optional[List[List[float]]] = None
    text: Optional[str] = None
    original_bbox: Optional[List[float]] = None
    font_size: float = 16.0  # Relative to 792pt page height (or standard pt)
    font_family: Literal["helvetica", "times", "courier"] = "helvetica"
    bold: bool = False
    italic: bool = False
    color: str = "#111827"
    fill_color: Optional[str] = None
    stroke_width: float = 3.0
    opacity: float = Field(default=1.0, ge=0.05, le=1.0)


class PageRecord(BaseModel):
    """Represents a single page in an active workspace session."""

    id: str
    source_type: Literal["image", "pdf", "blank"]
    source_filename: str
    source_file_rel: str = ""
    source_page_index: int = 0
    orig_width: int
    orig_height: int
    has_native_text: bool = False
    transform: PageTransform = Field(default_factory=PageTransform)
    filter: FilterSettings = Field(default_factory=FilterSettings)
    annotations: List[AnnotationItem] = Field(default_factory=list)


class SessionState(BaseModel):
    """Persisted workspace session state."""

    session_id: str
    created_at: str
    updated_at: str
    pages: List[PageRecord] = Field(default_factory=list)


class ScopeSpec(BaseModel):
    """Target pages for batch operations: all, individual, selected, or range."""

    scope: Literal["all", "individual", "selected", "range"] = "individual"
    page_id: Optional[str] = None
    page_ids: List[str] = Field(default_factory=list)
    page_range: Optional[str] = None


class ApplyFilterRequest(ScopeSpec):
    filter: FilterSettings


class ApplyTransformRequest(ScopeSpec):
    action: Literal[
        "rotate_cw",
        "rotate_ccw",
        "rotate_180",
        "flip_h",
        "flip_v",
        "set_fine_angle",
        "set_crop",
        "set_page_quad",
        "set_white_border",
        "reset_transform",
    ]
    fine_angle: Optional[float] = None
    crop: Optional[CropRect] = None
    page_quad: Optional[List[List[float]]] = None
    white_border_pct: Optional[float] = Field(default=None, ge=0.0, le=20.0)
    edge_clean_pct: Optional[float] = Field(default=None, ge=0.0, le=5.0)


class AutoDetectPageRequest(ScopeSpec):
    apply_boundary: bool = True
    white_border_pct: float = Field(default=5.0, ge=0.0, le=20.0)
    edge_clean_pct: float = Field(default=1.4, ge=0.0, le=5.0)
    auto_clean_paper: bool = True


class ReorderRequest(BaseModel):
    page_ids: List[str]


class InsertBlankRequest(BaseModel):
    after_page_id: Optional[str] = None
    width: int = 1240
    height: int = 1754


class DeletePagesRequest(BaseModel):
    page_ids: List[str]


class SaveAnnotationsRequest(BaseModel):
    annotations: List[AnnotationItem]


class ExportPdfRequest(ScopeSpec):
    page_size: Literal["original", "a4", "letter", "legal"] = "original"
    orientation: Literal["auto", "portrait", "landscape"] = "auto"
    margin_pt: float = Field(default=0.0, ge=0.0, le=72.0)
    quality: int = Field(default=88, ge=30, le=100)
    dpi: int = Field(default=200, ge=96, le=300)
    watermark: Optional[str] = None
    page_numbers: bool = False
    filename: str = "pdfmaker_export.pdf"


class ExportDocsRequest(ScopeSpec):
    mode: Literal["auto", "editable", "hybrid", "visual"] = "auto"
    filename: str = "pdfmaker_export.docx"
    title: Optional[str] = None


def parse_page_range(range_expr: str, total_pages: int) -> List[int]:
    """Parse 1-based page range strings like '1-3, 5, 8-10', 'all', 'odd', 'even'.

    Returns sorted unique 0-based page indices.
    Raises ValueError on malformed or out-of-range expressions.
    """
    if total_pages <= 0:
        return []
    expr = (range_expr or "").strip().lower()
    if not expr or expr == "all":
        return list(range(total_pages))
    if expr == "odd":
        return [i for i in range(total_pages) if (i + 1) % 2 == 1]
    if expr == "even":
        return [i for i in range(total_pages) if (i + 1) % 2 == 0]

    indices: set[int] = set()
    parts = [p.strip() for p in expr.split(",") if p.strip()]
    if not parts:
        raise ValueError("Page range cannot be empty.")

    for part in parts:
        if "-" in part:
            bounds = [b.strip() for b in part.split("-")]
            if len(bounds) != 2 or not bounds[0].isdigit() or not bounds[1].isdigit():
                raise ValueError(f"Invalid range segment: '{part}'")
            start, end = int(bounds[0]), int(bounds[1])
            if start < 1 or end < 1 or start > total_pages or end > total_pages:
                raise ValueError(
                    f"Page range '{part}' is out of bounds (1-{total_pages})."
                )
            lo, hi = min(start, end), max(start, end)
            for p in range(lo, hi + 1):
                indices.add(p - 1)
        else:
            if not part.isdigit():
                raise ValueError(f"Invalid page number: '{part}'")
            num = int(part)
            if num < 1 or num > total_pages:
                raise ValueError(f"Page {num} is out of bounds (1-{total_pages}).")
            indices.add(num - 1)

    return sorted(indices)


def resolve_scope_indices(spec: ScopeSpec, pages: List[PageRecord]) -> List[int]:
    """Resolve ScopeSpec into sorted 0-based indices into `pages`."""
    total = len(pages)
    if total == 0:
        return []

    if spec.scope == "all":
        return list(range(total))

    if spec.scope == "individual":
        if not spec.page_id:
            return [0]
        for idx, page in enumerate(pages):
            if page.id == spec.page_id:
                return [idx]
        raise ValueError(f"Page '{spec.page_id}' not found in session.")

    if spec.scope == "selected":
        id_set = set(spec.page_ids)
        matched = [idx for idx, page in enumerate(pages) if page.id in id_set]
        if not matched:
            raise ValueError("No matching selected pages found.")
        return matched

    if spec.scope == "range":
        return parse_page_range(spec.page_range or "all", total)

    raise ValueError(f"Unknown scope: {spec.scope}")
