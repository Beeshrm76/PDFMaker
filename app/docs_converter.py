"""Document conversion utilities: PDF <-> DOCX and Workspace -> DOCX."""

from __future__ import annotations

import base64
import html
import io
from pathlib import Path
from typing import Callable, Iterable, List, Optional, Tuple

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Inches, Pt, RGBColor
import pymupdf
from PIL import Image

from app.models import PageRecord


def _rgb_tuple_from_int(color_int: int) -> Tuple[int, int, int]:
    r = (color_int >> 16) & 0xFF
    g = (color_int >> 8) & 0xFF
    b = color_int & 0xFF
    return r, g, b


def _add_formatted_pdf_page_to_docx(
    doc: Document,
    pdf_page: pymupdf.Page,
    include_tables: bool = True,
    fallback_image: Optional[Image.Image] = None,
    fallback_fn: Optional[Callable[[], Image.Image]] = None,
) -> bool:
    """Extract structured paragraphs, headings, tables, and images from a PyMuPDF page into DOCX.

    Returns True if meaningful text/table content was added, False if the page appears image-only.
    """
    added_content = False

    # Collect table bounding boxes so we don't duplicate table cells as raw paragraphs
    table_rects: List[pymupdf.Rect] = []
    if include_tables:
        try:
            # Skip slow table detection on pages without vector line/box drawings
            if len(pdf_page.get_drawings()) >= 2:
                tabs = pdf_page.find_tables()
            else:
                tabs = None
            for tab in (tabs.tables if tabs else []):
                table_rects.append(pymupdf.Rect(tab.bbox))
                rows = tab.extract()
                if not rows:
                    continue
                num_cols = max((len(r) for r in rows), default=0)
                if num_cols <= 0:
                    continue
                word_table = doc.add_table(rows=len(rows), cols=num_cols)
                word_table.style = "Table Grid"
                for r_idx, row in enumerate(rows):
                    for c_idx in range(num_cols):
                        cell_text = (
                            (row[c_idx] or "").strip() if c_idx < len(row) else ""
                        )
                        word_table.cell(r_idx, c_idx).text = cell_text
                doc.add_paragraph()
                added_content = True
        except Exception:
            table_rects = []

    text_dict = pdf_page.get_text("dict")
    blocks = text_dict.get("blocks", [])
    blocks_sorted = sorted(
        blocks, key=lambda b: (round(b["bbox"][1], 1), round(b["bbox"][0], 1))
    )

    page_w = max(1.0, pdf_page.rect.width)

    for block in blocks_sorted:
        btype = block.get("type", 0)
        bbox = pymupdf.Rect(block["bbox"])

        if btype == 1:
            # Embedded raster block inside PDF
            img_bytes = block.get("image")
            if img_bytes:
                try:
                    stream = io.BytesIO(img_bytes)
                    with Image.open(stream) as im:
                        im_w, _ = im.size
                    width_in = max(1.2, min(6.2, (bbox.width / page_w) * 6.4))
                    if im_w > 40:
                        doc.add_picture(io.BytesIO(img_bytes), width=Inches(width_in))
                        added_content = True
                except Exception:
                    pass
            continue

        if btype != 0:
            continue

        # Skip text inside detected tables
        if any(bbox.intersects(tr) and (bbox & tr).get_area() > 0.4 * max(1.0, bbox.get_area()) for tr in table_rects):
            continue

        lines = block.get("lines", [])
        if not lines:
            continue

        # Determine dominant font size for heading detection
        sizes: List[float] = []
        raw_text_parts: List[str] = []
        for line in lines:
            for span in line.get("spans", []):
                txt = span.get("text", "")
                if txt.strip():
                    sizes.append(float(span.get("size", 11.0)))
                    raw_text_parts.append(txt)
        full_block_text = "".join(raw_text_parts).strip()
        if not full_block_text:
            continue

        avg_size = sum(sizes) / len(sizes) if sizes else 11.0
        if avg_size >= 20.0 and len(full_block_text) < 180:
            para = doc.add_heading("", level=1)
        elif avg_size >= 15.5 and len(full_block_text) < 180:
            para = doc.add_heading("", level=2)
        elif avg_size >= 13.0 and len(full_block_text) < 140:
            para = doc.add_heading("", level=3)
        else:
            para = doc.add_paragraph()

        # Simple center alignment check
        center_x = (bbox.x0 + bbox.x1) / 2.0
        if (
            abs(center_x - page_w / 2.0) < page_w * 0.08
            and bbox.width < page_w * 0.68
            and len(lines) <= 2
        ):
            para.alignment = WD_ALIGN_PARAGRAPH.CENTER

        for line_idx, line in enumerate(lines):
            spans = line.get("spans", [])
            for span in spans:
                stext = span.get("text", "")
                if not stext:
                    continue
                run = para.add_run(stext)
                flags = int(span.get("flags", 0))
                font_name = str(span.get("font", "")).lower()
                is_bold = bool(flags & 16) or ("bold" in font_name)
                is_italic = bool(flags & 2) or ("italic" in font_name) or ("oblique" in font_name)
                run.bold = is_bold
                run.italic = is_italic
                span_size = float(span.get("size", 11.0))
                run.font.size = Pt(max(7.5, min(36.0, span_size)))
                color_val = int(span.get("color", 0))
                if color_val:
                    r, g, b = _rgb_tuple_from_int(color_val)
                    # Avoid pure white invisible text on white DOCX paper
                    if r + g + b < 720:
                        run.font.color.rgb = RGBColor(r, g, b)
            if line_idx < len(lines) - 1:
                para.add_run(" ")

        added_content = True

    if not added_content:
        fb = fallback_image if fallback_image is not None else (fallback_fn() if fallback_fn else None)
        if fb is not None:
            _add_pil_image_to_docx(doc, fb)
            added_content = True

    return added_content


def _add_pil_image_to_docx(
    doc: Document, image: Image.Image, max_width_inches: float = 6.5, max_height_inches: float = 9.0
) -> None:
    """Embed a PIL image scaled proportionally inside Word margins."""
    buf = io.BytesIO()
    rgb_img = image.convert("RGB")
    rgb_img.save(buf, format="JPEG", quality=92)
    buf.seek(0)

    w_px, h_px = rgb_img.size
    aspect = h_px / max(1, w_px)
    target_w = max_width_inches
    target_h = target_w * aspect
    if target_h > max_height_inches:
        target_h = max_height_inches
        target_w = target_h / max(1e-4, aspect)

    para = doc.add_paragraph()
    para.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = para.add_run()
    run.add_picture(buf, width=Inches(target_w))


def pdf_bytes_to_docx_bytes(
    pdf_bytes: bytes,
    mode: str = "auto",
    page_indices: Optional[List[int]] = None,
    title: Optional[str] = None,
) -> bytes:
    """Convert raw PDF bytes directly into a DOCX Word document."""
    doc = Document()
    for section in doc.sections:
        section.top_margin = Inches(0.65)
        section.bottom_margin = Inches(0.65)
        section.left_margin = Inches(0.75)
        section.right_margin = Inches(0.75)

    if title:
        doc.add_heading(title, level=0)

    with pymupdf.open(stream=pdf_bytes, filetype="pdf") as pdf_doc:
        total = len(pdf_doc)
        indices = page_indices if page_indices is not None else list(range(total))
        for idx_pos, page_idx in enumerate(indices):
            if page_idx < 0 or page_idx >= total:
                continue
            pdf_page = pdf_doc[page_idx]
            has_text = bool(pdf_page.get_text("text").strip())

            use_mode = mode
            if use_mode == "auto":
                use_mode = "editable" if has_text else "visual"

            if use_mode == "visual":
                pix = pdf_page.get_pixmap(dpi=180, alpha=False)
                pil_img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
                _add_pil_image_to_docx(doc, pil_img)
            elif use_mode == "hybrid":
                _add_formatted_pdf_page_to_docx(doc, pdf_page, fallback_image=None)
                pix = pdf_page.get_pixmap(dpi=150, alpha=False)
                pil_img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
                _add_pil_image_to_docx(doc, pil_img, max_width_inches=5.8, max_height_inches=7.8)
            else:
                def _lazy_fallback(pg=pdf_page) -> Image.Image:
                    pix = pg.get_pixmap(dpi=180, alpha=False)
                    return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)

                _add_formatted_pdf_page_to_docx(doc, pdf_page, fallback_fn=_lazy_fallback)

            if idx_pos < len(indices) - 1:
                doc.add_page_break()

    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


def workspace_pages_to_docx_bytes(
    pages_with_images: Iterable[Tuple[PageRecord, Image.Image, Optional[pymupdf.Page]]],
    mode: str = "auto",
    title: Optional[str] = None,
) -> bytes:
    """Convert transformed/filtered/edited workspace pages into a DOCX Word document."""
    doc = Document()
    for section in doc.sections:
        section.top_margin = Inches(0.6)
        section.bottom_margin = Inches(0.6)
        section.left_margin = Inches(0.7)
        section.right_margin = Inches(0.7)

    if title:
        doc.add_heading(title, level=0)

    items = list(pages_with_images)
    for pos, (page_rec, rendered_img, native_pdf_page) in enumerate(items):
        # Note: if user applied handwritten enhancement filter, visual transforms (crop/flip),
        # or annotations, prefer embedding the enhanced/edited page image unless mode is explicitly 'editable'
        has_visual_filter = page_rec.filter.preset != "none"
        has_annotations = len(page_rec.annotations) > 0
        has_non_trivial_geom = (
            page_rec.transform.flip_h
            or page_rec.transform.flip_v
            or abs(page_rec.transform.fine_angle) > 0.05
            or page_rec.transform.crop is not None
            or page_rec.transform.page_quad is not None
            or page_rec.transform.white_border_pct > 0
        )

        use_mode = mode
        if use_mode == "auto":
            if (
                native_pdf_page is not None
                and page_rec.has_native_text
                and not has_visual_filter
                and not has_annotations
                and not has_non_trivial_geom
                and page_rec.transform.rotation == 0
            ):
                use_mode = "editable"
            else:
                use_mode = "visual"

        if use_mode == "visual":
            _add_pil_image_to_docx(doc, rendered_img)
        elif use_mode == "hybrid":
            if native_pdf_page is not None and page_rec.has_native_text:
                _add_formatted_pdf_page_to_docx(doc, native_pdf_page, fallback_image=None)
            _add_pil_image_to_docx(doc, rendered_img, max_width_inches=5.8, max_height_inches=7.6)
            for ann in page_rec.annotations:
                if ann.kind in ("text", "text_replace") and ann.text:
                    p = doc.add_paragraph()
                    r = p.add_run(f"[Note] {ann.text}")
                    r.italic = True
        else:
            # 'editable' mode
            if native_pdf_page is not None and page_rec.has_native_text and not has_visual_filter:
                _add_formatted_pdf_page_to_docx(
                    doc, native_pdf_page, fallback_image=rendered_img
                )
                for ann in page_rec.annotations:
                    if ann.kind in ("text", "text_replace") and ann.text:
                        p = doc.add_paragraph()
                        r = p.add_run(ann.text)
                        r.bold = ann.bold
                        r.italic = ann.italic
            else:
                _add_pil_image_to_docx(doc, rendered_img)
                for ann in page_rec.annotations:
                    if ann.kind in ("text", "text_replace") and ann.text:
                        doc.add_paragraph(ann.text)

        if pos < len(items) - 1:
            doc.add_page_break()

    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


def _docx_bytes_to_html(docx_bytes: bytes) -> str:
    """Convert a .docx file to clean HTML preserving headings, formatting, tables, and embedded images."""
    doc = Document(io.BytesIO(docx_bytes))

    # Map relationship IDs to base64 data URIs for embedded images
    rel_images: dict[str, str] = {}
    for rel_id, rel in doc.part.rels.items():
        if "image" in rel.reltype:
            try:
                blob = rel.target_part.blob
                ctype = rel.target_part.content_type or "image/png"
                b64 = base64.b64encode(blob).decode("ascii")
                rel_images[rel_id] = f"data:{ctype};base64,{b64}"
            except Exception:
                pass

    parts: List[str] = [
        """<!DOCTYPE html><html><head><meta charset="utf-8"><style>
        body { font-family: Helvetica, Arial, sans-serif; font-size: 11pt; line-height: 1.48; color: #111827; }
        h1 { font-size: 20pt; margin: 14pt 0 6pt; color: #0f172a; }
        h2 { font-size: 15pt; margin: 12pt 0 5pt; color: #1e293b; }
        h3 { font-size: 12.5pt; margin: 10pt 0 4pt; color: #334155; }
        p { margin: 0 0 7pt; }
        ul, ol { margin: 4pt 0 8pt 18pt; }
        table { border-collapse: collapse; width: 100%; margin: 8pt 0 12pt; }
        td, th { border: 1px solid #cbd5e1; padding: 5pt 7pt; vertical-align: top; font-size: 10pt; }
        img { max-width: 100%; height: auto; margin: 6pt 0; }
        </style></head><body>"""
    ]

    # Walk document body children in exact document order (paragraphs + tables)
    from docx.oxml.ns import qn

    def render_paragraph_elem(p_elem) -> str:
        from docx.text.paragraph import Paragraph

        para = Paragraph(p_elem, doc)
        style_name = (para.style.name or "").lower() if para.style else ""
        tag = "p"
        if "heading 1" in style_name or style_name == "title":
            tag = "h1"
        elif "heading 2" in style_name or style_name == "subtitle":
            tag = "h2"
        elif "heading 3" in style_name or "heading" in style_name:
            tag = "h3"

        align_css = ""
        if para.alignment == WD_ALIGN_PARAGRAPH.CENTER:
            align_css = ' style="text-align:center;"'
        elif para.alignment == WD_ALIGN_PARAGRAPH.RIGHT:
            align_css = ' style="text-align:right;"'

        inner_chunks: List[str] = []
        # Check embedded blip images inside paragraph XML
        for blip in p_elem.findall(f".//{qn('a:blip')}"):
            rid = blip.get(qn("r:embed"))
            if rid and rid in rel_images:
                inner_chunks.append(f'<img src="{rel_images[rid]}" />')

        for run in para.runs:
            txt = html.escape(run.text or "").replace("\n", "<br/>")
            if not txt:
                continue
            styles: List[str] = []
            if run.bold:
                styles.append("font-weight:bold")
            if run.italic:
                styles.append("font-style:italic")
            if run.underline:
                styles.append("text-decoration:underline")
            if run.font and run.font.color and run.font.color.rgb:
                styles.append(f"color:#{run.font.color.rgb}")
            if run.font and run.font.size:
                styles.append(f"font-size:{run.font.size.pt:.1f}pt")
            if styles:
                inner_chunks.append(f'<span style="{";".join(styles)}">{txt}</span>')
            else:
                inner_chunks.append(txt)

        content_html = "".join(inner_chunks) or "&nbsp;"
        if "list bullet" in style_name:
            return f"<p{align_css}>&bull; {content_html}</p>"
        return f"<{tag}{align_css}>{content_html}</{tag}>"

    for child in doc.element.body:
        tag_name = child.tag.split("}")[-1]
        if tag_name == "p":
            parts.append(render_paragraph_elem(child))
        elif tag_name == "tbl":
            from docx.table import Table

            tbl = Table(child, doc)
            parts.append("<table>")
            for row in tbl.rows:
                parts.append("<tr>")
                for cell in row.cells:
                    cell_html = "".join(
                        render_paragraph_elem(p._element) for p in cell.paragraphs
                    )
                    parts.append(f"<td>{cell_html}</td>")
                parts.append("</tr>")
            parts.append("</table>")

    parts.append("</body></html>")
    return "".join(parts)


def _plain_or_markdown_to_html(text: str, is_markdown: bool = False) -> str:
    """Convert .txt or .md text into clean styled HTML for PyMuPDF Story PDF generation."""
    lines = text.splitlines()
    body_parts: List[str] = []
    if not is_markdown:
        for line in lines:
            escaped = html.escape(line) if line.strip() else "&nbsp;"
            body_parts.append(f"<p>{escaped}</p>")
    else:
        in_code = False
        for line in lines:
            stripped = line.strip()
            if stripped.startswith("```"):
                if not in_code:
                    in_code = True
                    body_parts.append("<pre style='background:#f1f5f9;padding:8pt;border-radius:4pt;font-family:monospace;font-size:9.5pt;'>")
                else:
                    in_code = False
                    body_parts.append("</pre>")
                continue
            if in_code:
                body_parts.append(html.escape(line) + "\n")
                continue
            if stripped.startswith("### "):
                body_parts.append(f"<h3>{html.escape(stripped[4:])}</h3>")
            elif stripped.startswith("## "):
                body_parts.append(f"<h2>{html.escape(stripped[3:])}</h2>")
            elif stripped.startswith("# "):
                body_parts.append(f"<h1>{html.escape(stripped[2:])}</h1>")
            elif stripped.startswith(("- ", "* ")):
                body_parts.append(f"<p>&bull; {html.escape(stripped[2:])}</p>")
            elif not stripped:
                body_parts.append("<p>&nbsp;</p>")
            else:
                body_parts.append(f"<p>{html.escape(line)}</p>")
        if in_code:
            body_parts.append("</pre>")

    return (
        """<!DOCTYPE html><html><head><meta charset="utf-8"><style>
        body { font-family: Helvetica, Arial, sans-serif; font-size: 11pt; line-height: 1.5; color: #111827; }
        h1 { font-size: 20pt; margin: 14pt 0 6pt; }
        h2 { font-size: 15pt; margin: 12pt 0 5pt; }
        h3 { font-size: 12.5pt; margin: 10pt 0 4pt; }
        p { margin: 0 0 6pt; }
        </style></head><body>"""
        + "".join(body_parts)
        + "</body></html>"
    )


def html_to_pdf_bytes(html_str: str, page_size: str = "a4") -> bytes:
    """Render HTML string to PDF bytes via PyMuPDF Story + DocumentWriter."""
    mediabox = pymupdf.paper_rect(page_size)
    where = mediabox + (42, 42, -42, -42)
    buf = io.BytesIO()
    writer = pymupdf.DocumentWriter(buf)
    story = pymupdf.Story(html_str)
    more = True
    while more:
        dev = writer.begin_page(mediabox)
        more, _ = story.place(where)
        story.draw(dev, None)
        writer.end_page()
    writer.close()
    return buf.getvalue()


def document_bytes_to_pdf_bytes(
    data: bytes, filename: str, page_size: str = "a4"
) -> bytes:
    """Convert .docx, .md, or .txt bytes to PDF bytes."""
    ext = Path(filename).suffix.lower()
    if ext == ".docx":
        html_str = _docx_bytes_to_html(data)
    elif ext in (".md", ".markdown"):
        text = data.decode("utf-8", errors="replace")
        html_str = _plain_or_markdown_to_html(text, is_markdown=True)
    elif ext in (".txt", ".log", ".csv"):
        text = data.decode("utf-8", errors="replace")
        html_str = _plain_or_markdown_to_html(text, is_markdown=False)
    else:
        raise ValueError(f"Unsupported document format for conversion to PDF: {ext}")
    return html_to_pdf_bytes(html_str, page_size=page_size)
