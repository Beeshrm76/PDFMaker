/** Pure-JS handwritten note enhancement & unwanted background noise/text removal (TypedArray engine). */

export const PRESET_DEFAULTS = {
  none: {
    preset: "none",
    noise_suppression: 0,
    contrast: 50,
    ink_darkness: 50,
    white_balance: 50,
    sharpness: 0,
    remove_lines: false,
    preserve_color: true,
  },
  omnifix: {
    preset: "omnifix",
    noise_suppression: 84,
    contrast: 78,
    ink_darkness: 82,
    white_balance: 94,
    sharpness: 52,
    remove_lines: false,
    preserve_color: true,
  },
  handwritten_clean: {
    preset: "handwritten_clean",
    noise_suppression: 65,
    contrast: 62,
    ink_darkness: 65,
    white_balance: 78,
    sharpness: 38,
    remove_lines: false,
    preserve_color: true,
  },
  handwritten_bw: {
    preset: "handwritten_bw",
    noise_suppression: 72,
    contrast: 75,
    ink_darkness: 78,
    white_balance: 85,
    sharpness: 45,
    remove_lines: false,
    preserve_color: false,
  },
  bleed_through_killer: {
    preset: "bleed_through_killer",
    noise_suppression: 88,
    contrast: 82,
    ink_darkness: 84,
    white_balance: 92,
    sharpness: 40,
    remove_lines: false,
    preserve_color: false,
  },
  grayscale_doc: {
    preset: "grayscale_doc",
    noise_suppression: 45,
    contrast: 58,
    ink_darkness: 58,
    white_balance: 72,
    sharpness: 28,
    remove_lines: false,
    preserve_color: false,
  },
  magic_boost: {
    preset: "magic_boost",
    noise_suppression: 52,
    contrast: 68,
    ink_darkness: 64,
    white_balance: 80,
    sharpness: 42,
    remove_lines: false,
    preserve_color: true,
  },
};

function boxBlur2D(src, w, h, radius) {
  const r = Math.max(1, radius | 0);
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  // Horizontal pass with sliding sum
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    const win = 2 * r + 1;
    for (let k = -r; k <= r; k++) {
      const cx = k < 0 ? 0 : k >= w ? w - 1 : k;
      sum += src[row + cx];
    }
    tmp[row] = sum / win;
    for (let x = 1; x < w; x++) {
      const addX = x + r >= w ? w - 1 : x + r;
      const remX = x - r - 1 < 0 ? 0 : x - r - 1;
      sum += src[row + addX] - src[row + remX];
      tmp[row + x] = sum / win;
    }
  }

  // Vertical pass
  const win = 2 * r + 1;
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -r; k <= r; k++) {
      const cy = k < 0 ? 0 : k >= h ? h - 1 : k;
      sum += tmp[cy * w + x];
    }
    dst[x] = sum / win;
    for (let y = 1; y < h; y++) {
      const addY = y + r >= h ? h - 1 : y + r;
      const remY = y - r - 1 < 0 ? 0 : y - r - 1;
      sum += tmp[addY * w + x] - tmp[remY * w + x];
      dst[y * w + x] = sum / win;
    }
  }
  return dst;
}

function maxFilter2D(src, w, h, radius) {
  const r = Math.max(1, radius | 0);
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let mx = -1e9;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      for (let kx = x0; kx <= x1; kx++) {
        const v = src[row + kx];
        if (v > mx) mx = v;
      }
      tmp[row + x] = mx;
    }
  }

  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      let mx = -1e9;
      for (let ky = y0; ky <= y1; ky++) {
        const v = tmp[ky * w + x];
        if (v > mx) mx = v;
      }
      dst[y * w + x] = mx;
    }
  }
  return dst;
}

function estimateLocalBackgroundChannel(ch, w, h, targetDim = 260, winDiv = 28) {
  const minDim = Math.min(w, h);
  if (minDim < 16) {
    const out = new Float32Array(w * h);
    out.fill(255.0);
    return out;
  }
  const scale = Math.max(1, Math.floor(minDim / targetDim));
  const sw = Math.max(8, Math.floor(w / scale));
  const sh = Math.max(8, Math.floor(h / scale));

  const small = new Float32Array(sw * sh);
  for (let sy = 0; sy < sh; sy++) {
    const iy = Math.min(h - 1, Math.floor((sy * h) / sh));
    for (let sx = 0; sx < sw; sx++) {
      const ix = Math.min(w - 1, Math.floor((sx * w) / sw));
      small[sy * sw + sx] = ch[iy * w + ix];
    }
  }

  const rad = Math.max(3, Math.floor(Math.min(sw, sh) / winDiv));
  const dilated = maxFilter2D(small, sw, sh, rad);
  const bgSmall = boxBlur2D(boxBlur2D(dilated, sw, sh, rad), sw, sh, Math.max(2, rad >> 1));

  const bg = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = (y * (sh - 1)) / Math.max(1, h - 1);
    const y0 = fy | 0;
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = (x * (sw - 1)) / Math.max(1, w - 1);
      const x0 = fx | 0;
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const v00 = bgSmall[y0 * sw + x0];
      const v10 = bgSmall[y0 * sw + x1];
      const v01 = bgSmall[y1 * sw + x0];
      const v11 = bgSmall[y1 * sw + x1];
      const val =
        (v00 * (1 - wx) + v10 * wx) * (1 - wy) +
        (v01 * (1 - wx) + v11 * wx) * wy;
      bg[y * w + x] = val < 32.0 ? 32.0 : val;
    }
  }
  return bg;
}

function suppressRuledLines(darkness, w, h) {
  const hRad = Math.max(16, Math.min(50, Math.floor(w / 28)));
  const vRad = Math.max(16, Math.min(50, Math.floor(h / 28)));
  const out = new Float32Array(w * h);

  // Horizontal morphological opening
  const hErode = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let mn = 1e9;
      const x0 = Math.max(0, x - hRad);
      const x1 = Math.min(w - 1, x + hRad);
      for (let k = x0; k <= x1; k++) {
        if (darkness[row + k] < mn) mn = darkness[row + k];
      }
      hErode[row + x] = mn;
    }
  }
  const hOpen = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let mx = 0;
      const x0 = Math.max(0, x - hRad);
      const x1 = Math.min(w - 1, x + hRad);
      for (let k = x0; k <= x1; k++) {
        if (hErode[row + k] > mx) mx = hErode[row + k];
      }
      hOpen[row + x] = mx;
    }
  }

  // Vertical morphological opening
  const vErode = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - vRad);
    const y1 = Math.min(h - 1, y + vRad);
    for (let x = 0; x < w; x++) {
      let mn = 1e9;
      for (let k = y0; k <= y1; k++) {
        const v = darkness[k * w + x];
        if (v < mn) mn = v;
      }
      vErode[y * w + x] = mn;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - vRad);
    const y1 = Math.min(h - 1, y + vRad);
    for (let x = 0; x < w; x++) {
      let mx = 0;
      for (let k = y0; k <= y1; k++) {
        const v = vErode[k * w + x];
        if (v > mx) mx = v;
      }
      const lineSig = Math.max(hOpen[y * w + x], mx);
      const d = darkness[y * w + x] - 0.92 * lineSig;
      out[y * w + x] = d > 0 ? d : 0;
    }
  }
  return out;
}

function filterNoiseComponents(darkness, w, h, noiseSuppression, preset, tightDarkness = null) {
  const n = w * h;
  if (noiseSuppression <= 0) {
    const all = new Uint8Array(n);
    all.fill(1);
    return all;
  }

  const minDim = Math.min(w, h);
  const winRad = Math.max(7, Math.floor(minDim * 0.016));
  const localMean = boxBlur2D(darkness, w, h, winRad);
  const sq = new Float32Array(n);
  for (let i = 0; i < n; i++) sq[i] = darkness[i] * darkness[i];
  const localSqMean = boxBlur2D(sq, w, h, winRad);

  const ns = noiseSuppression / 100.0;
  let softFloor, coreFloor, sauvolaK;
  if (preset === "omnifix") {
    softFloor = 0.05 + 0.12 * ns;
    coreFloor = 0.16 + 0.20 * ns;
    sauvolaK = 0.20 + 0.22 * ns;
  } else if (preset === "bleed_through_killer") {
    softFloor = 0.06 + 0.14 * ns;
    coreFloor = 0.18 + 0.24 * ns;
    sauvolaK = 0.22 + 0.24 * ns;
  } else if (preset === "handwritten_bw") {
    softFloor = 0.05 + 0.11 * ns;
    coreFloor = 0.14 + 0.19 * ns;
    sauvolaK = 0.18 + 0.20 * ns;
  } else if (preset === "grayscale_doc") {
    softFloor = 0.03 + 0.08 * ns;
    coreFloor = 0.10 + 0.14 * ns;
    sauvolaK = 0.12 + 0.14 * ns;
  } else {
    softFloor = 0.04 + 0.11 * ns;
    coreFloor = 0.13 + 0.18 * ns;
    sauvolaK = 0.16 + 0.18 * ns;
  }

  const maskSoft = new Uint8Array(n);
  const maskCore = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const variance = Math.max(0, localSqMean[i] - localMean[i] * localMean[i]);
    const std = Math.sqrt(variance);
    const stdTerm = 1.0 - Math.min(1.0, std / 0.28);
    const aSoft = Math.max(softFloor, localMean[i] + sauvolaK * 0.45 * stdTerm);
    const aCore = Math.max(coreFloor, localMean[i] + sauvolaK * 0.85 * stdTerm);
    if (preset === "omnifix" && tightDarkness) {
      const td = tightDarkness[i];
      const sig = 0.65 * td + 0.35 * darkness[i];
      if (darkness[i] >= aSoft && td >= softFloor * 0.55 && sig >= softFloor * 0.85) maskSoft[i] = 1;
      if (darkness[i] >= aCore && td >= coreFloor * 0.55 && sig >= coreFloor * 0.82) maskCore[i] = 1;
    } else {
      if (darkness[i] >= aSoft) maskSoft[i] = 1;
      if (darkness[i] >= aCore) maskCore[i] = 1;
    }
  }

  // BFS connected components for dual-threshold hysteresis + speckle pruning
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  const minSpeckleArea = Math.max(2, Math.floor((minDim / 900.0) ** 2 * (3 + 12 * ns)));
  const minLetterArea = Math.max(minSpeckleArea * 2, Math.floor((minDim / 650.0) ** 2 * 10));
  const highDotDark = Math.min(0.85, coreFloor + 0.22);

  let labelId = 0;
  const keepLabel = [false];
  const compCore = [false];
  const compArea = [0];
  const compPeak = [0];
  let hasMajor = false;

  for (let i = 0; i < n; i++) {
    if (!maskSoft[i] || labels[i] !== 0) continue;
    labelId++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    labels[i] = labelId;

    let area = 0;
    let hasCore = false;
    let peak = 0;

    while (head < tail) {
      const idx = queue[head++];
      area++;
      if (maskCore[idx]) hasCore = true;
      if (darkness[idx] > peak) peak = darkness[idx];

      const x = idx % w;
      const y = (idx / w) | 0;
      const nbs = [];
      if (x > 0) nbs.push(idx - 1);
      if (x + 1 < w) nbs.push(idx + 1);
      if (y > 0) nbs.push(idx - w);
      if (y + 1 < h) nbs.push(idx + w);
      for (let k = 0; k < nbs.length; k++) {
        const nb = nbs[k];
        if (maskSoft[nb] && labels[nb] === 0) {
          labels[nb] = labelId;
          queue[tail++] = nb;
        }
      }
    }

    compCore[labelId] = hasCore;
    compArea[labelId] = area;
    compPeak[labelId] = peak;
    if (hasCore && area >= minLetterArea) hasMajor = true;
    keepLabel[labelId] = hasCore && (area >= minSpeckleArea || peak >= highDotDark);
  }

  if (preset === "omnifix" && hasMajor) {
    const step = Math.max(1, Math.floor(minDim / 420));
    const cw = Math.ceil(w / step);
    const ch = Math.ceil(h / step);
    const coarse = new Float32Array(cw * ch);
    for (let y = 0; y < h; y++) {
      const cy = Math.floor(y / step);
      for (let x = 0; x < w; x++) {
        const lbl = labels[y * w + x];
        if (lbl > 0 && compCore[lbl] && compArea[lbl] >= minLetterArea) {
          coarse[cy * cw + Math.floor(x / step)] = 1;
        }
      }
    }
    const rDot = Math.max(2, Math.floor(Math.min(cw, ch) / 44));
    const coarseDil = maxFilter2D(coarse, cw, ch, rDot);
    const hasNear = new Uint8Array(labelId + 1);
    for (let y = 0; y < h; y++) {
      const cy = Math.min(ch - 1, Math.floor(y / step));
      for (let x = 0; x < w; x++) {
        const lbl = labels[y * w + x];
        if (lbl > 0 && !hasNear[lbl] && coarseDil[cy * cw + Math.min(cw - 1, Math.floor(x / step))] > 0) {
          hasNear[lbl] = 1;
        }
      }
    }
    for (let lbl = 1; lbl <= labelId; lbl++) {
      const isMajor = compCore[lbl] && compArea[lbl] >= minLetterArea;
      const isDot =
        compCore[lbl] &&
        compArea[lbl] >= minSpeckleArea &&
        compPeak[lbl] >= highDotDark &&
        hasNear[lbl] === 1;
      keepLabel[lbl] = isMajor || isDot;
    }
  }

  const kept = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (labels[i] > 0 && keepLabel[labels[i]]) kept[i] = 1;
  }

  if (preset !== "handwritten_bw") {
    const dilated = new Uint8Array(kept);
    const fringeFloor = softFloor * 0.55;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        if (kept[idx]) continue;
        if (darkness[idx] < fringeFloor) continue;
        if (
          (x > 0 && kept[idx - 1]) ||
          (x + 1 < w && kept[idx + 1]) ||
          (y > 0 && kept[idx - w]) ||
          (y + 1 < h && kept[idx + w])
        ) {
          dilated[idx] = 1;
        }
      }
    }
    return dilated;
  }
  return kept;
}

/**
 * Apply handwritten-note enhancement and noise/bleed-through suppression to RGBA ImageData-like object.
 * @param {{width:number, height:number, data:Uint8ClampedArray}} imgData
 * @param {object} settings
 * @returns {{width:number, height:number, data:Uint8ClampedArray}}
 */
export function enhanceImageData(imgData, settings) {
  if (!settings || settings.preset === "none") {
    return {
      width: imgData.width,
      height: imgData.height,
      data: new Uint8ClampedArray(imgData.data),
    };
  }

  const w = imgData.width;
  const h = imgData.height;
  const n = w * h;
  const src = imgData.data;

  const rCh = new Float32Array(n);
  const gCh = new Float32Array(n);
  const bCh = new Float32Array(n);
  const lum = new Float32Array(n);

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = src[p];
    const g = src[p + 1];
    const b = src[p + 2];
    rCh[i] = r;
    gCh[i] = g;
    bCh[i] = b;
    lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }

  const localBg = estimateLocalBackgroundChannel(lum, w, h);
  const wb = (settings.white_balance ?? 70) / 100.0;
  let darkness = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const effBg = Math.max(24.0, wb * localBg[i] + (1.0 - wb) * Math.max(localBg[i], 235.0));
    const normLum = Math.min(1.0, Math.max(0.0, lum[i] / effBg));
    darkness[i] = 1.0 - normLum;
  }

  let tightDarkness = null;
  if (settings.preset === "omnifix") {
    const tightBg = estimateLocalBackgroundChannel(lum, w, h, 420, 76);
    tightDarkness = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const te = Math.max(24.0, wb * tightBg[i] + (1.0 - wb) * Math.max(tightBg[i], 235.0));
      const td = 1.0 - Math.min(1.0, Math.max(0.0, lum[i] / te));
      tightDarkness[i] = td;
      const blend = 0.35 * darkness[i] + 0.65 * td;
      const mn = Math.min(darkness[i], td);
      darkness[i] = Math.max(blend, mn);
    }
  }

  if (settings.remove_lines) {
    darkness = suppressRuledLines(darkness, w, h);
  }

  const keptMask = filterNoiseComponents(
    darkness,
    w,
    h,
    settings.noise_suppression ?? 65,
    settings.preset,
    tightDarkness
  );

  const ns = (settings.noise_suppression ?? 65) / 100.0;
  const paperCut = 0.02 + 0.10 * ns;
  const cFactor = 0.8 + ((settings.contrast ?? 55) / 100.0) * 1.85;
  const inkBoost = 0.75 + ((settings.ink_darkness ?? 60) / 100.0) * 1.15;
  const isBwHigh =
    settings.preset === "handwritten_bw" ||
    settings.preset === "bleed_through_killer" ||
    settings.preset === "omnifix";
  const gamma =
    settings.preset === "bleed_through_killer" ? 1.35 : settings.preset === "omnifix" ? 1.28 : 1.2;
  const curveGain = settings.preset === "omnifix" ? 1.18 : 1.12;
  const curveFloor = settings.preset === "omnifix" ? 0.03 : 0.04;

  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!keptMask[i]) {
      alpha[i] = 0;
      continue;
    }
    const cleanD = Math.max(0.0, darkness[i] - paperCut * 0.45);
    let a = Math.min(1.0, Math.max(0.0, cleanD * cFactor * inkBoost));
    if (isBwHigh && a > curveFloor) {
      a = Math.min(1.0, Math.pow(a, 1.0 / gamma) * curveGain);
    } else if (isBwHigh) {
      a = 0;
    }
    alpha[i] = a;
  }

  const useColor =
    settings.preserve_color !== false &&
    (settings.preset === "omnifix" ||
      settings.preset === "handwritten_clean" ||
      settings.preset === "magic_boost");

  const outFloat = new Float32Array(n * 3);
  if (useColor) {
    const bgR = estimateLocalBackgroundChannel(rCh, w, h);
    const bgG = estimateLocalBackgroundChannel(gCh, w, h);
    const bgB = estimateLocalBackgroundChannel(bCh, w, h);
    const satBoost = settings.preset === "magic_boost" ? 1.35 : 1.22;
    const inkDarken = Math.min(1.2, Math.max(0.45, 1.0 - ((settings.ink_darkness ?? 60) - 50) / 140.0));
    const powExp = 1.0 / Math.max(0.35, inkDarken);

    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const a = alpha[i];
      if (a <= 0.001) {
        outFloat[o] = 255;
        outFloat[o + 1] = 255;
        outFloat[o + 2] = 255;
        continue;
      }
      const er = Math.max(24.0, wb * bgR[i] + (1.0 - wb) * Math.max(bgR[i], 235.0));
      const eg = Math.max(24.0, wb * bgG[i] + (1.0 - wb) * Math.max(bgG[i], 235.0));
      const eb = Math.max(24.0, wb * bgB[i] + (1.0 - wb) * Math.max(bgB[i], 235.0));

      const nr = Math.min(1.0, Math.max(0.0, rCh[i] / er));
      const ng = Math.min(1.0, Math.max(0.0, gCh[i] / eg));
      const nb = Math.min(1.0, Math.max(0.0, bCh[i] / eb));
      const mean = (nr + ng + nb) / 3.0;

      const vr = Math.min(1.0, Math.max(0.0, mean + (nr - mean) * satBoost));
      const vg = Math.min(1.0, Math.max(0.0, mean + (ng - mean) * satBoost));
      const vb = Math.min(1.0, Math.max(0.0, mean + (nb - mean) * satBoost));

      const ir = Math.pow(vr, powExp) * 255.0;
      const ig = Math.pow(vg, powExp) * 255.0;
      const ib = Math.pow(vb, powExp) * 255.0;

      outFloat[o] = 255.0 * (1.0 - a) + ir * a;
      outFloat[o + 1] = 255.0 * (1.0 - a) + ig * a;
      outFloat[o + 2] = 255.0 * (1.0 - a) + ib * a;
    }
  } else {
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const g = (1.0 - alpha[i]) * 255.0;
      outFloat[o] = g;
      outFloat[o + 1] = g;
      outFloat[o + 2] = g;
    }
  }

  const sharpness = settings.sharpness ?? 0;
  const out = new Uint8ClampedArray(n * 4);
  if (sharpness > 0) {
    const amt = (sharpness / 100.0) * 0.65;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const o = i * 3;
        const p = i * 4;
        const xm = x > 0 ? i - 1 : i;
        const xp = x + 1 < w ? i + 1 : i;
        const ym = y > 0 ? i - w : i;
        const yp = y + 1 < h ? i + w : i;
        for (let c = 0; c < 3; c++) {
          const blur =
            (outFloat[o + c] * 4 +
              outFloat[xm * 3 + c] +
              outFloat[xp * 3 + c] +
              outFloat[ym * 3 + c] +
              outFloat[yp * 3 + c]) /
            8.0;
          const v = outFloat[o + c] + amt * (outFloat[o + c] - blur);
          out[p + c] = v < 0 ? 0 : v > 255 ? 255 : v | 0;
        }
        out[p + 3] = 255;
      }
    }
  } else {
    for (let i = 0, o = 0, p = 0; i < n; i++, o += 3, p += 4) {
      out[p] = outFloat[o];
      out[p + 1] = outFloat[o + 1];
      out[p + 2] = outFloat[o + 2];
      out[p + 3] = 255;
    }
  }

  return { width: w, height: h, data: out };
}
