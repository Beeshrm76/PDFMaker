import { FilterSettings } from '../types';

/**
 * Parses a human-friendly page range string (1-based) like "1-3, 5, 7-9"
 * into sorted, unique 0-based page indices.
 */
export function parsePageRange(input: string, totalPages: number): number[] {
  const result = new Set<number>();
  const parts = input
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  for (const part of parts) {
    if (part.includes('-')) {
      const [startStr, endStr] = part.split('-').map((s) => s.trim());
      const start = parseInt(startStr, 10);
      const end = parseInt(endStr, 10);
      if (!isNaN(start) && !isNaN(end)) {
        const lo = Math.max(1, Math.min(start, end));
        const hi = Math.min(totalPages, Math.max(start, end));
        for (let i = lo; i <= hi; i++) {
          result.add(i - 1);
        }
      }
    } else {
      const num = parseInt(part, 10);
      if (!isNaN(num) && num >= 1 && num <= totalPages) {
        result.add(num - 1);
      }
    }
  }

  return Array.from(result).sort((a, b) => a - b);
}

/**
 * Loads an image data URL into an HTMLImageElement.
 */
export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

/**
 * Simple 3x3 unsharp mask convolution for crisp handwritten strokes.
 */
function applySharpness(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  amount: number
) {
  if (amount <= 0) return;
  const strength = amount / 100; // 0 to 1
  const copy = new Uint8ClampedArray(data);
  const kernel = [0, -1, 0, -1, 5, -1, 0, -1, 0];

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        let k = 0;
        for (let ky = -1; ky <= 1; ky++) {
          for (let kx = -1; kx <= 1; kx++) {
            const pIdx = ((y + ky) * width + (x + kx)) * 4 + c;
            sum += copy[pIdx] * kernel[k++];
          }
        }
        const sharpened = Math.max(0, Math.min(255, sum));
        data[idx + c] = Math.round(
          copy[idx + c] * (1 - strength) + sharpened * strength
        );
      }
    }
  }
}

/**
 * Applies handwritten-document enhancement filters onto an image data URL.
 */
export async function applyFilterToDataUrl(
  dataUrl: string,
  filter: FilterSettings,
  options?: { maxDim?: number; mimeType?: string; quality?: number }
): Promise<string> {
  const isDefault =
    filter.preset === 'original' &&
    filter.brightness === 0 &&
    filter.contrast === 0 &&
    filter.sharpness === 0;

  if (isDefault && !options?.maxDim) {
    return dataUrl;
  }

  const img = await loadImage(dataUrl);
  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;

  if (options?.maxDim && (width > options.maxDim || height > options.maxDim)) {
    const scale = options.maxDim / Math.max(width, height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return dataUrl;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  if (!isDefault) {
    const imageData = ctx.getImageData(0, 0, width, height);
    const data = imageData.data;

    const brightnessOffset = (filter.brightness / 100) * 120;
    const contrastFactor = Math.pow((filter.contrast + 100) / 100, 2);

    // Optional whiteboard background normalization sample
    let avgLum = 180;
    if (filter.preset === 'whiteboard' || filter.preset === 'magic') {
      let sum = 0;
      let count = 0;
      const step = Math.max(1, Math.floor(data.length / (4 * 4000)));
      for (let i = 0; i < data.length; i += 4 * step) {
        const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        if (lum > 100) {
          sum += lum;
          count++;
        }
      }
      if (count > 0) avgLum = sum / count;
    }

    for (let i = 0; i < data.length; i += 4) {
      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];

      if (filter.preset === 'whiteboard') {
        // Normalize paper background toward pure white while keeping dark ink crisp
        const gain = 245 / Math.max(110, avgLum);
        r = Math.min(255, r * gain);
        g = Math.min(255, g * gain);
        b = Math.min(255, b * gain);
      } else if (filter.preset === 'magic') {
        // Gentle paper whitening + saturation boost for blue/black/red ink
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum > avgLum * 0.82) {
          const boost = 1.18;
          r = Math.min(255, r * boost + 12);
          g = Math.min(255, g * boost + 12);
          b = Math.min(255, b * boost + 12);
        } else {
          // Deepen ink strokes
          r = r * 0.82;
          g = g * 0.82;
          b = b * 0.82;
        }
      }

      // Brightness & contrast
      r = (r - 128) * contrastFactor + 128 + brightnessOffset;
      g = (g - 128) * contrastFactor + 128 + brightnessOffset;
      b = (b - 128) * contrastFactor + 128 + brightnessOffset;

      r = Math.max(0, Math.min(255, r));
      g = Math.max(0, Math.min(255, g));
      b = Math.max(0, Math.min(255, b));

      if (filter.preset === 'grayscale') {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = g = b = gray;
      } else if (filter.preset === 'bw') {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        const val = gray >= filter.threshold ? 255 : 0;
        r = g = b = val;
      } else if (filter.preset === 'invert') {
        r = 255 - r;
        g = 255 - g;
        b = 255 - b;
      }

      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }

    if (filter.sharpness > 0) {
      applySharpness(data, width, height, filter.sharpness);
    }

    ctx.putImageData(imageData, 0, 0);
  }

  return canvas.toDataURL(
    options?.mimeType ?? 'image/jpeg',
    options?.quality ?? 0.9
  );
}

/**
 * Renders a transformed (rotated + flipped) version of an image data URL.
 */
export async function renderTransformedDataUrl(
  dataUrl: string,
  rotation: number,
  flipH: boolean,
  flipV: boolean,
  quality = 0.92
): Promise<{ dataUrl: string; width: number; height: number }> {
  const img = await loadImage(dataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const normRot = ((rotation % 360) + 360) % 360;
  const swap = normRot === 90 || normRot === 270;

  const canvas = document.createElement('canvas');
  canvas.width = swap ? srcH : srcW;
  canvas.height = swap ? srcW : srcH;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { dataUrl, width: srcW, height: srcH };
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((normRot * Math.PI) / 180);
  ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
  ctx.drawImage(img, -srcW / 2, -srcH / 2, srcW, srcH);

  return {
    dataUrl: canvas.toDataURL('image/jpeg', quality),
    width: canvas.width,
    height: canvas.height,
  };
}
