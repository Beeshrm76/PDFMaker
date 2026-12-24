import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument } from 'pdf-lib';
import { DEFAULT_FILTER, PageItem } from '../types';
import { applyFilterToDataUrl, renderTransformedDataUrl } from './filters';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

let pageCounter = 0;
export function createPageId(): string {
  pageCounter += 1;
  return `page-${Date.now()}-${pageCounter}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Loads all pages of a PDF file into editable PageItem objects.
 */
export async function loadPdfFile(
  file: File,
  onProgress?: (current: number, total: number) => void
): Promise<PageItem[]> {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pages: PageItem[] = [];

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const scale = 1.6;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
    }

    let extractedText = '';
    try {
      const textContent = await page.getTextContent();
      extractedText = textContent.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
    } catch {
      extractedText = '';
    }

    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    pages.push({
      id: createPageId(),
      name: `${file.name} (p.${i})`,
      originalDataUrl: dataUrl,
      previewDataUrl: dataUrl,
      width: canvas.width,
      height: canvas.height,
      rotation: 0,
      flipH: false,
      flipV: false,
      filter: { ...DEFAULT_FILTER },
      extractedText,
      sourceType: 'pdf',
    });

    onProgress?.(i, pdf.numPages);
  }

  return pages;
}

/**
 * Loads an image file (JPG, PNG, WEBP, etc.) into a PageItem.
 */
export async function loadImageFile(file: File): Promise<PageItem> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`Failed to load ${file.name}`));
    el.src = dataUrl;
  });

  return {
    id: createPageId(),
    name: file.name,
    originalDataUrl: dataUrl,
    previewDataUrl: dataUrl,
    width: img.naturalWidth || 1240,
    height: img.naturalHeight || 1754,
    rotation: 0,
    flipH: false,
    flipV: false,
    filter: { ...DEFAULT_FILTER },
    sourceType: 'image',
  };
}

/**
 * Creates a clean blank A4 page (1240 x 1754 px at ~150 DPI).
 */
export function createBlankPage(label = 'Blank Page'): PageItem {
  const width = 1240;
  const height = 1754;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);

  return {
    id: createPageId(),
    name: label,
    originalDataUrl: dataUrl,
    previewDataUrl: dataUrl,
    width,
    height,
    rotation: 0,
    flipH: false,
    flipV: false,
    filter: { ...DEFAULT_FILTER },
    sourceType: 'blank',
  };
}

/**
 * Exports all PageItems into a single downloadable PDF file using pdf-lib.
 */
export async function exportPagesToPdf(
  pages: PageItem[],
  filename: string,
  quality = 0.88,
  onProgress?: (current: number, total: number) => void
): Promise<void> {
  if (pages.length === 0) return;

  const pdfDoc = await PDFDocument.create();

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const filteredUrl = await applyFilterToDataUrl(p.originalDataUrl, p.filter, {
      mimeType: 'image/jpeg',
      quality,
    });
    const transformed = await renderTransformedDataUrl(
      filteredUrl,
      p.rotation,
      p.flipH,
      p.flipV,
      quality
    );

    const jpgBytes = await fetch(transformed.dataUrl).then((r) => r.arrayBuffer());
    const jpgImage = await pdfDoc.embedJpg(jpgBytes);

    // Scale page dimensions to fit standard PDF points while preserving aspect ratio
    const maxPt = 842; // A4 height in pt
    const scale = maxPt / Math.max(transformed.width, transformed.height);
    const pageW = Math.max(100, Math.round(transformed.width * scale));
    const pageH = Math.max(100, Math.round(transformed.height * scale));

    const pdfPage = pdfDoc.addPage([pageW, pageH]);
    pdfPage.drawImage(jpgImage, {
      x: 0,
      y: 0,
      width: pageW,
      height: pageH,
    });

    onProgress?.(i + 1, pages.length);
  }

  const pdfBytes = await pdfDoc.save();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const safeName = filename.toLowerCase().endsWith('.pdf')
    ? filename
    : `${filename || 'StudyPDF'}.pdf`;

  triggerDownload(blob, safeName);
}

export function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
