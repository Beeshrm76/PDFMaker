"""PDF rendering, editing, geometric transformation, and export engine."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import io
import os
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import pymupdf
from PIL import Image, ImageDraw, ImageFont

from app.filters import enhance_document_image
from app.models import AnnotationItem, ExportPdfRequest, PageRecord, PageTransform, parse_page_range
from app.page_detector import add_white_border_pil, warp_page_quad_pil


PAPER_SIZES_PT: Dict[str, Tuple[float, float]] = {
    "a4": (595.28, 841.89),
    "letter": (612.0, 792.0),
    "legal": (612.0, 1008.0),
}


def hex_to_rgb01(hex_color: Optional[str], default=(0.07, 0.09, 0.15)) -> Tuple[float, float, float]:
    """Convert '#rrggbb' to normalized (r, g, b) floats in [0, 1]."""
    if not hex_color:
        return default
    s = hex_color.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        return default
    try:
        r = int(s[0:2], 16) / 255.0
        g = int(s[2:4], 16) / 255.0
        b = int(s[4:6], 16) / 255.0
        return r, g, b
    except ValueError:
        return default


def hex_to_rgba255(hex_color: Optional[str], opacity: float = 1.0, default=(17, 24, 39)) -> Tuple[int, int, int, int]:
    """Convert '#rrggbb' + opacity to (r, g, b, a) in 0..255."""
    r01, g01, b01 = hex_to_rgb01(
        hex_color,
        default=(default[0] / 255.0, default[1] / 255.0, default[2] / 255.0),
    )
    a = int(round(max(0.0, min(1.0, opacity)) * 255))
    return int(round(r01 * 255)), int(round(g01 * 255)), int(round(b01 * 255)), a


def apply_transform_pil(
    img: Image.Image,
    transform: PageTransform,
    include_quad: bool = True,
    include_border: bool = False,
) -> Image.Image:
    """Apply rotation, flip_h, flip_v, perspective page_quad warp, fine angle, crop, and optional border."""
    work = img
    rot = transform.rotation % 360
    if rot == 90:
        work = work.transpose(Image.Transpose.ROTATE_270)
    elif rot == 180:
        work = work.transpose(Image.Transpose.ROTATE_180)
    elif rot == 270:
        work = work.transpose(Image.Transpose.ROTATE_90)

    if transform.flip_h:
        work = work.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    if transform.flip_v:
        work = work.transpose(Image.Transpose.FLIP_TOP_BOTTOM)

    if include_quad and transform.page_quad and len(transform.page_quad) == 4:
        work = warp_page_quad_pil(
            work,
            transform.page_quad,
            edge_clean_pct=transform.edge_clean_pct,
        )

    if include_quad and abs(transform.fine_angle) > 0.05:
        work = work.rotate(
            -transform.fine_angle,
            resample=Image.Resampling.BICUBIC,
            expand=True,
            fillcolor=(255, 255, 255),
        )

    if include_quad and transform.crop is not None:
        w, h = work.size
        c = transform.crop
        x0 = max(0, min(w - 1, int(round(c.x * w))))
        y0 = max(0, min(h - 1, int(round(c.y * h))))
        x1 = max(x0 + 1, min(w, int(round((c.x + c.w) * w))))
        y1 = max(y0 + 1, min(h, int(round((c.y + c.h) * h))))
        if (x0, y0, x1, y1) != (0, 0, w, h):
            work = work.crop((x0, y0, x1, y1))

    if include_border and transform.white_border_pct > 0:
        work = add_white_border_pil(work, transform.white_border_pct)

    return work


def _load_font_for_pil(family: str, size_px: int, bold: bool = False, italic: bool = False) -> ImageFont.ImageFont:
    """Best-effort load a crisp TrueType font matching family/style on Windows/Linux."""
    size_px = max(8, size_px)
    candidates: List[str] = []
    if family == "times":
        if bold and italic:
            candidates += ["timesbi.ttf", "LiberationSerif-BoldItalic.ttf"]
        elif bold:
            candidates += ["timesbd.ttf", "LiberationSerif-Bold.ttf"]
        elif italic:
            candidates += ["timesi.ttf", "LiberationSerif-Italic.ttf"]
        candidates += ["times.ttf", "LiberationSerif-Regular.ttf", "DejaVuSerif.ttf"]
    elif family == "courier":
        if bold and italic:
            candidates += ["courbi.ttf", "LiberationMono-BoldItalic.ttf"]
        elif bold:
            candidates += ["courbd.ttf", "LiberationMono-Bold.ttf"]
        elif italic:
            candidates += ["couri.ttf", "LiberationMono-Italic.ttf"]
        candidates += ["cour.ttf", "LiberationMono-Regular.ttf", "DejaVuSansMono.ttf"]
    else:
        if bold and italic:
            candidates += ["arialbi.ttf", "calibriz.ttf", "LiberationSans-BoldItalic.ttf"]
        elif bold:
            candidates += ["arialbd.ttf", "calibrib.ttf", "DejaVuSans-Bold.ttf"]
        elif italic:
            candidates += ["ariali.ttf", "calibrii.ttf", "LiberationSans-Italic.ttf"]
        candidates += ["arial.ttf", "calibri.ttf", "DejaVuSans.ttf", "segoeui.ttf"]

    for name in candidates:
        try:
            return ImageFont.truetype(name, size_px)
        except OSError:
            continue
    return ImageFont.load_default()


def draw_annotations_pil(img: Image.Image, annotations: List[AnnotationItem]) -> Image.Image:
    """Render annotations onto a copy of a PIL image for thumbnails and visual exports."""
    if not annotations:
        return img

    base = img.convert("RGBA")
    overlay = Image.new("RGBA", base.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay, "RGBA")
    w, h = base.size
    stroke_scale = w / 1000.0
    font_scale = h / 792.0

    for ann in annotations:
        ax = ann.x * w
        ay = ann.y * h
        aw = ann.w * w
        ah = ann.h * h
        sw = max(1, int(round(ann.stroke_width * stroke_scale)))

        if ann.kind in ("whiteout", "redact"):
            fill = (
                hex_to_rgba255(ann.fill_color or "#ffffff", ann.opacity)
                if ann.kind == "whiteout"
                else (15, 23, 42, int(round(ann.opacity * 255)))
            )
            draw.rectangle([ax, ay, ax + aw, ay + ah], fill=fill)

        elif ann.kind == "rect":
            fill = hex_to_rgba255(ann.fill_color, ann.opacity * 0.35) if ann.fill_color else None
            outline = hex_to_rgba255(ann.color, ann.opacity)
            draw.rectangle([ax, ay, ax + aw, ay + ah], fill=fill, outline=outline, width=sw)

        elif ann.kind in ("line", "arrow"):
            x2 = (ann.x2 if ann.x2 is not None else ann.x + ann.w) * w
            y2 = (ann.y2 if ann.y2 is not None else ann.y + ann.h) * h
            col = hex_to_rgba255(ann.color, ann.opacity)
            draw.line([(ax, ay), (x2, y2)], fill=col, width=sw)
            if ann.kind == "arrow":
                import math

                angle = math.atan2(y2 - ay, x2 - ax)
                head_len = max(10.0, sw * 4.0)
                p1 = (
                    x2 - head_len * math.cos(angle - math.pi / 6),
                    y2 - head_len * math.sin(angle - math.pi / 6),
                )
                p2 = (
                    x2 - head_len * math.cos(angle + math.pi / 6),
                    y2 - head_len * math.sin(angle + math.pi / 6),
                )
                draw.polygon([(x2, y2), p1, p2], fill=col)

        elif ann.kind in ("pen", "highlight") and ann.points and len(ann.points) >= 2:
            pts = [(p[0] * w, p[1] * h) for p in ann.points]
            eff_opacity = ann.opacity * (0.35 if ann.kind == "highlight" else 1.0)
            col = hex_to_rgba255(ann.color, eff_opacity)
            pen_w = max(2, int(round(ann.stroke_width * stroke_scale * (4.2 if ann.kind == "highlight" else 1.0))))
            draw.line(pts, fill=col, width=pen_w, joint="curve")

        elif ann.kind in ("text", "text_replace"):
            # If text_replace or fill_color specified, cover old region cleanly
            if ann.kind == "text_replace" or ann.fill_color:
                bg_rgba = hex_to_rgba255(ann.fill_color or "#ffffff", 1.0)
                draw.rectangle([ax, ay, ax + max(aw, 10), ay + max(ah, 10)], fill=bg_rgba)
            if ann.text:
                fsize = max(8, int(round(ann.font_size * font_scale)))
                font = _load_font_for_pil(ann.font_family, fsize, ann.bold, ann.italic)
                tcol = hex_to_rgba255(ann.color, ann.opacity)
                draw.multiline_text((ax + 2, ay + 2), ann.text, font=font, fill=tcol)

    combined = Image.alpha_composite(base, overlay)
    return combined.convert("RGB")


def render_page_base_pil(
    session_dir: Path,
    page: PageRecord,
    dpi: int = 150,
    max_dim: Optional[int] = None,
    apply_filter: bool = True,
    include_quad: bool = True,
    include_border: bool = True,
) -> Image.Image:
    """Render a workspace page (image/pdf/blank) with transform, optional filter, and white border."""
    if page.source_type == "blank":
        w = page.orig_width
        h = page.orig_height
        if max_dim and max(w, h) > max_dim:
            scale = max_dim / max(w, h)
            w = max(1, int(round(w * scale)))
            h = max(1, int(round(h * scale)))
        raw_img = Image.new("RGB", (w, h), (255, 255, 255))
    elif page.source_type == "image":
        src_path = session_dir / page.source_file_rel
        mult = 2.0 if (include_quad and page.transform.page_quad) else 1.35
        with Image.open(src_path) as im:
            if max_dim and im.format == "JPEG":
                target = int(max_dim * mult)
                im.draft("RGB", (target, target))
            raw_img = im.convert("RGB")
        if max_dim and max(raw_img.size) > max_dim * mult:
            raw_img.thumbnail((int(max_dim * mult), int(max_dim * mult)), Image.Resampling.LANCZOS)
    elif page.source_type == "pdf":
        src_path = session_dir / page.source_file_rel
        with pymupdf.open(src_path) as pdf_doc:
            pdf_page = pdf_doc[page.source_page_index]
            render_dpi = dpi
            if max_dim:
                est_max = max(pdf_page.rect.width, pdf_page.rect.height) * (render_dpi / 72.0)
                if est_max > max_dim * 1.25:
                    render_dpi = max(48, int(round(72.0 * max_dim / max(1.0, max(pdf_page.rect.width, pdf_page.rect.height)))))
            pix = pdf_page.get_pixmap(dpi=render_dpi, alpha=False)
            raw_img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    else:
        raise ValueError(f"Unsupported page source_type: {page.source_type}")

    transformed = apply_transform_pil(
        raw_img,
        page.transform,
        include_quad=include_quad,
        include_border=False,
    )

    if max_dim and max(transformed.size) > max_dim:
        transformed.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)

    if apply_filter and page.filter.preset != "none":
        transformed = enhance_document_image(
            transformed, page.filter, preview_max_dim=max_dim
        )

    if include_border and page.transform.white_border_pct > 0:
        transformed = add_white_border_pil(transformed, page.transform.white_border_pct)
        if max_dim and max(transformed.size) > max_dim:
            transformed.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)

    return transformed


def _map_point_through_transform(x: float, y: float, transform: PageTransform) -> Tuple[float, float]:
    """Map a normalized [0,1]x[0,1] point from raw PDF page space through rotation/flip/crop."""
    rot = transform.rotation % 360
    if rot == 90:
        x, y = 1.0 - y, x
    elif rot == 180:
        x, y = 1.0 - x, 1.0 - y
    elif rot == 270:
        x, y = y, 1.0 - x

    if transform.flip_h:
        x = 1.0 - x
    if transform.flip_v:
        y = 1.0 - y

    if transform.crop is not None:
        c = transform.crop
        x = (x - c.x) / max(1e-5, c.w)
        y = (y - c.y) / max(1e-5, c.h)

    return x, y


def extract_native_text_blocks(session_dir: Path, page: PageRecord) -> List[dict]:
    """Extract normalized text blocks from a native PDF page for interactive text editing."""
    if page.source_type != "pdf":
        return []
    src_path = session_dir / page.source_file_rel
    blocks_out: List[dict] = []
    with pymupdf.open(src_path) as pdf_doc:
        pdf_page = pdf_doc[page.source_page_index]
        pw = max(1.0, pdf_page.rect.width)
        ph = max(1.0, pdf_page.rect.height)
        tdict = pdf_page.get_text("dict")
        for idx, block in enumerate(tdict.get("blocks", [])):
            if block.get("type") != 0:
                continue
            bx0, by0, bx1, by1 = block["bbox"]
            lines = block.get("lines", [])
            text_lines: List[str] = []
            sizes: List[float] = []
            color_hex = "#111827"
            bold = False
            italic = False
            for line in lines:
                span_strs: List[str] = []
                for span in line.get("spans", []):
                    st = span.get("text", "")
                    if st:
                        span_strs.append(st)
                    if st.strip():
                        sizes.append(float(span.get("size", 11.0)))
                        cval = int(span.get("color", 0))
                        color_hex = f"#{cval:06x}"
                        flags = int(span.get("flags", 0))
                        fname = str(span.get("font", "")).lower()
                        bold = bold or bool(flags & 16) or ("bold" in fname)
                        italic = italic or bool(flags & 2) or ("italic" in fname)
                if span_strs:
                    text_lines.append("".join(span_strs))
            joined = "\n".join(text_lines).strip()
            if not joined:
                continue

            # Map raw normalized rect corners through page transform
            p1 = _map_point_through_transform(bx0 / pw, by0 / ph, page.transform)
            p2 = _map_point_through_transform(bx1 / pw, by1 / ph, page.transform)
            nx0 = max(0.0, min(p1[0], p2[0]))
            ny0 = max(0.0, min(p1[1], p2[1]))
            nx1 = min(1.0, max(p1[0], p2[0]))
            ny1 = min(1.0, max(p1[1], p2[1]))
            if nx1 - nx0 <= 0.002 or ny1 - ny0 <= 0.002:
                continue

            avg_pt = sum(sizes) / len(sizes) if sizes else 12.0
            # Scale relative to 792pt page height so canvas font size matches
            rel_pt = avg_pt * (792.0 / ph)
            blocks_out.append(
                {
                    "block_id": f"blk_{idx}",
                    "x": round(nx0, 5),
                    "y": round(ny0, 5),
                    "w": round(nx1 - nx0, 5),
                    "h": round(ny1 - ny0, 5),
                    "text": joined,
                    "font_size": round(rel_pt, 1),
                    "color": color_hex,
                    "bold": bold,
                    "italic": italic,
                }
            )
    return blocks_out


def _pymupdf_fontname(family: str, bold: bool, italic: bool) -> str:
    if family == "times":
        if bold and italic:
            return "tibi"
        if bold:
            return "tibo"
        if italic:
            return "tiit"
        return "tiro"
    if family == "courier":
        if bold and italic:
            return "cobi"
        if bold:
            return "cobo"
        if italic:
            return "coit"
        return "cour"
    # helvetica
    if bold and italic:
        return "hebi"
    if bold:
        return "hebo"
    if italic:
        return "heit"
    return "helv"


def _draw_annotations_pdf(
    pdf_page: pymupdf.Page,
    target_rect: pymupdf.Rect,
    annotations: List[AnnotationItem],
) -> None:
    """Draw annotations crisply onto a PyMuPDF page inside `target_rect`."""
    if not annotations:
        return
    rx, ry = target_rect.x0, target_rect.y0
    rw, rh = target_rect.width, target_rect.height
    stroke_scale = rw / 1000.0
    font_scale = rh / 792.0

    # First apply true redactions/whiteout/text_replace covers
    for ann in annotations:
        rect = pymupdf.Rect(
            rx + ann.x * rw,
            ry + ann.y * rh,
            rx + (ann.x + ann.w) * rw,
            ry + (ann.y + ann.h) * rh,
        )
        if ann.kind == "redact":
            pdf_page.add_redact_annot(rect, fill=(0.06, 0.09, 0.16))
        elif ann.kind == "text_replace":
            fill_rgb = hex_to_rgb01(ann.fill_color or "#ffffff", default=(1.0, 1.0, 1.0))
            pdf_page.add_redact_annot(rect, fill=fill_rgb)
    try:
        pdf_page.apply_redactions()
    except Exception:
        pass

    for ann in annotations:
        ax = rx + ann.x * rw
        ay = ry + ann.y * rh
        aw = ann.w * rw
        ah = ann.h * rh
        sw = max(0.6, ann.stroke_width * stroke_scale)

        if ann.kind == "whiteout":
            fill_rgb = hex_to_rgb01(ann.fill_color or "#ffffff", default=(1.0, 1.0, 1.0))
            pdf_page.draw_rect(
                pymupdf.Rect(ax, ay, ax + aw, ay + ah),
                color=None,
                fill=fill_rgb,
                fill_opacity=ann.opacity,
            )

        elif ann.kind == "rect":
            col = hex_to_rgb01(ann.color)
            fill = hex_to_rgb01(ann.fill_color) if ann.fill_color else None
            pdf_page.draw_rect(
                pymupdf.Rect(ax, ay, ax + aw, ay + ah),
                color=col,
                fill=fill,
                width=sw,
                stroke_opacity=ann.opacity,
                fill_opacity=ann.opacity * 0.35 if fill else 1.0,
            )

        elif ann.kind in ("line", "arrow"):
            x2 = rx + (ann.x2 if ann.x2 is not None else ann.x + ann.w) * rw
            y2 = ry + (ann.y2 if ann.y2 is not None else ann.y + ann.h) * rh
            col = hex_to_rgb01(ann.color)
            pdf_page.draw_line(
                pymupdf.Point(ax, ay),
                pymupdf.Point(x2, y2),
                color=col,
                width=sw,
                stroke_opacity=ann.opacity,
            )
            if ann.kind == "arrow":
                import math

                angle = math.atan2(y2 - ay, x2 - ax)
                head_len = max(7.0, sw * 4.0)
                p1 = pymupdf.Point(
                    x2 - head_len * math.cos(angle - math.pi / 6),
                    y2 - head_len * math.sin(angle - math.pi / 6),
                )
                p2 = pymupdf.Point(
                    x2 - head_len * math.cos(angle + math.pi / 6),
                    y2 - head_len * math.sin(angle + math.pi / 6),
                )
                shape = pdf_page.new_shape()
                shape.draw_polyline([pymupdf.Point(x2, y2), p1, p2, pymupdf.Point(x2, y2)])
                shape.finish(color=col, fill=col, fill_opacity=ann.opacity, stroke_opacity=ann.opacity)
                shape.commit()

        elif ann.kind in ("pen", "highlight") and ann.points and len(ann.points) >= 2:
            pts = [pymupdf.Point(rx + p[0] * rw, ry + p[1] * rh) for p in ann.points]
            col = hex_to_rgb01(ann.color)
            eff_opacity = ann.opacity * (0.35 if ann.kind == "highlight" else 1.0)
            pen_w = max(1.0, ann.stroke_width * stroke_scale * (4.2 if ann.kind == "highlight" else 1.0))
            shape = pdf_page.new_shape()
            shape.draw_polyline(pts)
            shape.finish(
                color=col,
                width=pen_w,
                lineCap=1,
                lineJoin=1,
                stroke_opacity=eff_opacity,
            )
            shape.commit()

        elif ann.kind in ("text", "text_replace"):
            if ann.fill_color and ann.kind == "text":
                fill_rgb = hex_to_rgb01(ann.fill_color)
                pdf_page.draw_rect(
                    pymupdf.Rect(ax, ay, ax + max(aw, 12), ay + max(ah, 12)),
                    color=None,
                    fill=fill_rgb,
                )
            if ann.text:
                fsize = max(6.0, ann.font_size * font_scale)
                fname = _pymupdf_fontname(ann.font_family, ann.bold, ann.italic)
                tcol = hex_to_rgb01(ann.color)
                box = pymupdf.Rect(
                    ax + 1,
                    ay + 1,
                    ax + max(aw, rw * 0.45),
                    ay + max(ah, fsize * 2.2),
                )
                # Ensure box stays within page bounds
                box = box & pymupdf.Rect(rx, ry, rx + rw, ry + rh)
                if box.width > 4 and box.height > 4:
                    pdf_page.insert_textbox(
                        box,
                        ann.text,
                        fontsize=fsize,
                        fontname=fname,
                        color=tcol,
                    )


def _compute_target_page_dims(
    natural_w_pt: float,
    natural_h_pt: float,
    req: ExportPdfRequest,
) -> Tuple[float, float]:
    if req.page_size == "original":
        w, h = natural_w_pt, natural_h_pt
    else:
        w, h = PAPER_SIZES_PT[req.page_size]

    if req.orientation == "portrait" and w > h:
        w, h = h, w
    elif req.orientation == "landscape" and h > w:
        w, h = h, w
    elif req.orientation == "auto" and req.page_size != "original":
        # Match source aspect orientation
        if natural_w_pt > natural_h_pt and w < h:
            w, h = h, w
        elif natural_h_pt > natural_w_pt and h < w:
            w, h = h, w
    return w, h


def _can_preserve_vector_pdf(page: PageRecord) -> bool:
    return (
        page.source_type == "pdf"
        and page.filter.preset == "none"
        and not page.transform.flip_h
        and not page.transform.flip_v
        and page.transform.page_quad is None
        and page.transform.white_border_pct == 0
        and abs(page.transform.fine_angle) < 0.05
    )


def _render_raster_pdf_item(
    session_dir: Path,
    page: PageRecord,
    req: ExportPdfRequest,
    max_export_dim: int,
) -> Tuple[int, int, bytes, float]:
    rendered = render_page_base_pil(
        session_dir,
        page,
        dpi=req.dpi,
        max_dim=max_export_dim,
        apply_filter=True,
    )
    img_w, img_h = rendered.size
    px_to_pt = 72.0 / float(req.dpi if page.source_type == "pdf" else 150.0)
    img_buf = io.BytesIO()
    if page.filter.preset in ("handwritten_bw", "bleed_through_killer") or (
        page.filter.preset == "omnifix" and not page.filter.preserve_color
    ):
        rendered.save(img_buf, format="PNG", compress_level=3)
    else:
        rendered.save(img_buf, format="JPEG", quality=req.quality)
    return img_w, img_h, img_buf.getvalue(), px_to_pt


def export_pages_to_pdf_bytes(
    session_dir: Path,
    pages: List[PageRecord],
    req: ExportPdfRequest,
) -> bytes:
    """Build final PDF from selected/transformed/filtered/annotated workspace pages."""
    out_doc = pymupdf.open()
    open_pdf_cache: Dict[str, pymupdf.Document] = {}
    total_out = len(pages)
    # Scale raster cap to chosen export DPI (~1575px @ 150 DPI, ~2100px @ 200 DPI, ~3150px @ 300 DPI)
    max_export_dim = min(3600, max(1500, int(round(req.dpi * 10.5))))

    is_vector = [_can_preserve_vector_pdf(p) for p in pages]
    raster_indices = [i for i, vec in enumerate(is_vector) if not vec]
    rendered_raster: Dict[int, Tuple[int, int, bytes, float]] = {}

    if len(raster_indices) > 1:
        workers = min(6, os.cpu_count() or 4, len(raster_indices))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {
                idx: pool.submit(
                    _render_raster_pdf_item, session_dir, pages[idx], req, max_export_dim
                )
                for idx in raster_indices
            }
            for idx, fut in futures.items():
                rendered_raster[idx] = fut.result()
    elif len(raster_indices) == 1:
        idx = raster_indices[0]
        rendered_raster[idx] = _render_raster_pdf_item(
            session_dir, pages[idx], req, max_export_dim
        )

    try:
        for out_idx, page in enumerate(pages):
            if is_vector[out_idx]:
                rel = page.source_file_rel
                if rel not in open_pdf_cache:
                    open_pdf_cache[rel] = pymupdf.open(session_dir / rel)
                src_doc = open_pdf_cache[rel]
                src_page = src_doc[page.source_page_index]
                src_rect = src_page.rect

                # Compute clip rectangle in unrotated PDF rect if crop is active
                clip_rect = src_rect
                rot = page.transform.rotation % 360
                if page.transform.crop is not None:
                    # Convert display crop back to source PDF rect when rot is 0/90/180/270
                    c = page.transform.crop
                    # Corners in rotated normalized space -> inverse rotation to raw normalized space
                    pts_rot = [
                        (c.x, c.y),
                        (c.x + c.w, c.y + c.h),
                    ]
                    raw_pts = []
                    for rx_n, ry_n in pts_rot:
                        if rot == 90:
                            raw_x, raw_y = ry_n, 1.0 - rx_n
                        elif rot == 180:
                            raw_x, raw_y = 1.0 - rx_n, 1.0 - ry_n
                        elif rot == 270:
                            raw_x, raw_y = 1.0 - ry_n, rx_n
                        else:
                            raw_x, raw_y = rx_n, ry_n
                        raw_pts.append((raw_x, raw_y))
                    nx0 = max(0.0, min(raw_pts[0][0], raw_pts[1][0]))
                    ny0 = max(0.0, min(raw_pts[0][1], raw_pts[1][1]))
                    nx1 = min(1.0, max(raw_pts[0][0], raw_pts[1][0]))
                    ny1 = min(1.0, max(raw_pts[0][1], raw_pts[1][1]))
                    clip_rect = pymupdf.Rect(
                        src_rect.x0 + nx0 * src_rect.width,
                        src_rect.y0 + ny0 * src_rect.height,
                        src_rect.x0 + nx1 * src_rect.width,
                        src_rect.y0 + ny1 * src_rect.height,
                    )

                nat_w = clip_rect.height if rot in (90, 270) else clip_rect.width
                nat_h = clip_rect.width if rot in (90, 270) else clip_rect.height
                page_w, page_h = _compute_target_page_dims(nat_w, nat_h, req)
                out_page = out_doc.new_page(width=page_w, height=page_h)

                avail_w = max(10.0, page_w - 2 * req.margin_pt)
                avail_h = max(10.0, page_h - 2 * req.margin_pt)
                scale = min(avail_w / max(1.0, nat_w), avail_h / max(1.0, nat_h))
                draw_w = nat_w * scale
                draw_h = nat_h * scale
                dx = (page_w - draw_w) / 2.0
                dy = (page_h - draw_h) / 2.0
                target_rect = pymupdf.Rect(dx, dy, dx + draw_w, dy + draw_h)

                # PyMuPDF show_pdf_page `rotate` is counter-clockwise; convert from clockwise `rot`
                pdf_rotate = (360 - rot) % 360
                out_page.show_pdf_page(
                    target_rect,
                    src_doc,
                    page.source_page_index,
                    clip=clip_rect,
                    rotate=pdf_rotate,
                )
                _draw_annotations_pdf(out_page, target_rect, page.annotations)

            else:
                img_w, img_h, img_bytes, px_to_pt = rendered_raster[out_idx]
                nat_w = img_w * px_to_pt
                nat_h = img_h * px_to_pt
                page_w, page_h = _compute_target_page_dims(nat_w, nat_h, req)
                out_page = out_doc.new_page(width=page_w, height=page_h)

                avail_w = max(10.0, page_w - 2 * req.margin_pt)
                avail_h = max(10.0, page_h - 2 * req.margin_pt)
                scale = min(avail_w / max(1.0, nat_w), avail_h / max(1.0, nat_h))
                draw_w = nat_w * scale
                draw_h = nat_h * scale
                dx = (page_w - draw_w) / 2.0
                dy = (page_h - draw_h) / 2.0
                target_rect = pymupdf.Rect(dx, dy, dx + draw_w, dy + draw_h)

                out_page.insert_image(target_rect, stream=img_bytes)
                _draw_annotations_pdf(out_page, target_rect, page.annotations)

            # Optional page numbers
            if req.page_numbers:
                footer_rect = pymupdf.Rect(0, page_h - 26, page_w, page_h - 6)
                out_page.insert_textbox(
                    footer_rect,
                    f"Page {out_idx + 1} of {total_out}",
                    fontsize=9.5,
                    fontname="helv",
                    color=(0.35, 0.4, 0.48),
                    align=pymupdf.TEXT_ALIGN_CENTER,
                )

            # Optional diagonal watermark
            if req.watermark and req.watermark.strip():
                wm_text = req.watermark.strip()
                out_page.insert_text(
                    pymupdf.Point(page_w * 0.14, page_h * 0.54),
                    wm_text,
                    fontsize=min(48.0, max(20.0, page_w * 0.065)),
                    fontname="hebo",
                    color=(0.62, 0.66, 0.72),
                    fill_opacity=0.22,
                    rotate=0,
                )

        return out_doc.tobytes(deflate=True, garbage=3)
    finally:
        for d in open_pdf_cache.values():
            d.close()
        out_doc.close()


def combine_pdfs_bytes(
    items: List[Tuple[str, bytes, Optional[str]]],
    add_bookmarks: bool = True,
) -> bytes:
    """Losslessly combine multiple PDF files (with optional per-PDF page ranges) into one PDF."""
    if not items:
        raise ValueError("At least one PDF file is required to combine.")

    out_doc = pymupdf.open()
    toc: List[list] = []
    try:
        for filename, pdf_bytes, range_expr in items:
            if not pdf_bytes:
                continue
            with pymupdf.open(stream=pdf_bytes, filetype="pdf") as src_doc:
                total = len(src_doc)
                if total == 0:
                    continue
                if range_expr and range_expr.strip():
                    indices = parse_page_range(range_expr, total)
                else:
                    indices = list(range(total))
                if not indices:
                    continue

                start_page_1based = len(out_doc) + 1
                # Group contiguous runs for fast lossless insert_pdf
                run_start = indices[0]
                run_prev = indices[0]
                for idx in indices[1:]:
                    if idx == run_prev + 1:
                        run_prev = idx
                    else:
                        out_doc.insert_pdf(src_doc, from_page=run_start, to_page=run_prev)
                        run_start = idx
                        run_prev = idx
                out_doc.insert_pdf(src_doc, from_page=run_start, to_page=run_prev)

                if add_bookmarks:
                    title = Path(filename or "Document").stem
                    toc.append([1, title, start_page_1based])

        if len(out_doc) == 0:
            raise ValueError("No pages matched across the provided PDFs.")
        if add_bookmarks and toc:
            try:
                out_doc.set_toc(toc)
            except Exception:
                pass
        return out_doc.tobytes(deflate=True, garbage=3)
    finally:
        out_doc.close()
