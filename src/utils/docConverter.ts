import mammoth from 'mammoth';
import {
  Document,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  TextRun,
} from 'docx';
import { DEFAULT_FILTER, PageItem } from '../types';
import { applyFilterToDataUrl, renderTransformedDataUrl } from './filters';
import { createPageId, triggerDownload } from './pdfEngine';

/**
 * Converts a DOCX file into paginated A4 canvas PageItems so it can be edited
 * and exported as a PDF (or merged with other PDFs/images).
 */
export async function convertDocxToPages(file: File): Promise<PageItem[]> {
  const arrayBuffer = await file.arrayBuffer();
  const result = await mammoth.extractRawText({ arrayBuffer });
  const rawText = result.value || '';

  const pageW = 1240;
  const pageH = 1754;
  const marginX = 96;
  const marginY = 104;
  const maxWidth = pageW - marginX * 2;
  const fontSize = 26;
  const lineHeight = 40;

  const lines: string[] = [];
  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d')!;
  mCtx.font = `${fontSize}px Georgia, "Times New Roman", serif`;

  const paragraphs = rawText.replace(/\r\n/g, '\n').split('\n');
  for (const para of paragraphs) {
    if (!para.trim()) {
      lines.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let currentLine = '';
    for (const word of words) {
      const test = currentLine ? `${currentLine} ${word}` : word;
      if (mCtx.measureText(test).width > maxWidth && currentLine) {
        lines.push(currentLine);
        currentLine = word;
      } else {
        currentLine = test;
      }
    }
    if (currentLine) lines.push(currentLine);
  }

  if (lines.length === 0) {
    lines.push('(Empty document)');
  }

  const linesPerPage = Math.floor((pageH - marginY * 2) / lineHeight);
  const pages: PageItem[] = [];

  for (let i = 0; i < lines.length; i += linesPerPage) {
    const chunk = lines.slice(i, i + linesPerPage);
    const canvas = document.createElement('canvas');
    canvas.width = pageW;
    canvas.height = pageH;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pageW, pageH);
    ctx.fillStyle = '#1e293b';
    ctx.font = `${fontSize}px Georgia, "Times New Roman", serif`;
    ctx.textBaseline = 'top';

    chunk.forEach((line, idx) => {
      ctx.fillText(line, marginX, marginY + idx * lineHeight);
    });

    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    const pageNum = Math.floor(i / linesPerPage) + 1;
    pages.push({
      id: createPageId(),
      name: `${file.name} (p.${pageNum})`,
      originalDataUrl: dataUrl,
      previewDataUrl: dataUrl,
      width: pageW,
      height: pageH,
      rotation: 0,
      flipH: false,
      flipV: false,
      filter: { ...DEFAULT_FILTER },
      extractedText: chunk.join('\n'),
      sourceType: 'docx',
    });
  }

  return pages;
}

/**
 * Exports PageItems to a downloadable .docx file.
 * Embeds each page (with filters, rotation & flips applied) as a crisp full-page
 * image, and includes extracted text when available.
 */
export async function exportPagesToDocx(
  pages: PageItem[],
  filename: string,
  includeText = true,
  onProgress?: (current: number, total: number) => void
): Promise<void> {
  if (pages.length === 0) return;

  const children: Paragraph[] = [];

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const filteredUrl = await applyFilterToDataUrl(p.originalDataUrl, p.filter, {
      mimeType: 'image/jpeg',
      quality: 0.88,
    });
    const transformed = await renderTransformedDataUrl(
      filteredUrl,
      p.rotation,
      p.flipH,
      p.flipV,
      0.88
    );

    const bytes = new Uint8Array(
      await fetch(transformed.dataUrl).then((r) => r.arrayBuffer())
    );

    const targetWidth = 590;
    const targetHeight = Math.round(
      targetWidth * (transformed.height / transformed.width)
    );

    children.push(
      new Paragraph({
        children: [
          new ImageRun({
            data: bytes,
            transformation: {
              width: Math.min(targetWidth, 595),
              height: Math.min(targetHeight, 780),
            },
            type: 'jpg',
          }),
        ],
      })
    );

    if (includeText && p.extractedText && p.extractedText.trim()) {
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: p.extractedText.trim(),
              size: 20,
              color: '334155',
            }),
          ],
          spacing: { before: 120, after: 120 },
        })
      );
    }

    if (i < pages.length - 1) {
      children.push(new Paragraph({ children: [new PageBreak()] }));
    }

    onProgress?.(i + 1, pages.length);
  }

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: { top: 400, right: 400, bottom: 400, left: 400 },
          },
        },
        children,
      },
    ],
  });

  const blob = await Packer.toBlob(doc);
  const safeName = filename.toLowerCase().endsWith('.docx')
    ? filename
    : `${filename || 'StudyPDF'}.docx`;

  triggerDownload(blob, safeName);
}
