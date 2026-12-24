/** Pure-JS page boundary detection (neutral-smooth paper score + hull quad + guarded ridge snap). */

function otsuThreshold(values) {
  const hist = new Uint32Array(256);
  const total = values.length;
  if (!total) return 128;
  let totalSum = 0;
  for (let i = 0; i < total; i++) {
    const v = Math.min(255, Math.max(0, Math.round(values[i])));
    hist[v]++;
    totalSum += v;
  }
  let w1 = 0;
  let sum1 = 0;
  let maxVar = -1;
  let firstBest = 127;
  let lastBest = 127;
  for (let t = 0; t < 255; t++) {
    w1 += hist[t];
    if (w1 === 0) continue;
    const w2 = total - w1;
    if (w2 === 0) break;
    sum1 += t * hist[t];
    const m1 = sum1 / w1;
    const m2 = (totalSum - sum1) / w2;
    const v = w1 * w2 * (m1 - m2) * (m1 - m2);
    if (v > maxVar + 1e-6) {
      maxVar = v;
      firstBest = t;
      lastBest = t;
    } else if (Math.abs(v - maxVar) <= 1e-6) {
      lastBest = t;
    }
  }
  return 0.5 * (firstBest + lastBest) + 0.5;
}

function boxBlur2D(src, w, h, rad) {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const win = 2 * rad + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let k = -rad; k <= rad; k++) {
      const cx = k < 0 ? 0 : k >= w ? w - 1 : k;
      sum += src[row + cx];
    }
    tmp[row] = sum / win;
    for (let x = 1; x < w; x++) {
      const ax = x + rad >= w ? w - 1 : x + rad;
      const rx = x - rad - 1 < 0 ? 0 : x - rad - 1;
      sum += src[row + ax] - src[row + rx];
      tmp[row + x] = sum / win;
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -rad; k <= rad; k++) {
      const cy = k < 0 ? 0 : k >= h ? h - 1 : k;
      sum += tmp[cy * w + x];
    }
    dst[x] = sum / win;
    for (let y = 1; y < h; y++) {
      const ay = y + rad >= h ? h - 1 : y + rad;
      const ry = y - rad - 1 < 0 ? 0 : y - rad - 1;
      sum += tmp[ay * w + x] - tmp[ry * w + x];
      dst[y * w + x] = sum / win;
    }
  }
  return dst;
}

function separableMaxMinFloat(src, w, h, rad, isMax) {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let best = isMax ? -1e9 : 1e9;
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(w - 1, x + rad);
      for (let kx = x0; kx <= x1; kx++) {
        const val = src[row + kx];
        if (isMax ? val > best : val < best) best = val;
      }
      tmp[row + x] = best;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - rad);
    const y1 = Math.min(h - 1, y + rad);
    for (let x = 0; x < w; x++) {
      let best = isMax ? -1e9 : 1e9;
      for (let ky = y0; ky <= y1; ky++) {
        const val = tmp[ky * w + x];
        if (isMax ? val > best : val < best) best = val;
      }
      dst[y * w + x] = best;
    }
  }
  return dst;
}

function fillHoles(mask, w, h) {
  const n = w * h;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;

  for (let x = 0; x < w; x++) {
    if (!mask[x]) { visited[x] = 1; queue[tail++] = x; }
    const bot = (h - 1) * w + x;
    if (!mask[bot] && !visited[bot]) { visited[bot] = 1; queue[tail++] = bot; }
  }
  for (let y = 0; y < h; y++) {
    const left = y * w;
    if (!mask[left] && !visited[left]) { visited[left] = 1; queue[tail++] = left; }
    const right = y * w + (w - 1);
    if (!mask[right] && !visited[right]) { visited[right] = 1; queue[tail++] = right; }
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % w;
    const y = (idx / w) | 0;
    if (x > 0 && !mask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; queue[tail++] = idx - 1; }
    if (x + 1 < w && !mask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; queue[tail++] = idx + 1; }
    if (y > 0 && !mask[idx - w] && !visited[idx - w]) { visited[idx - w] = 1; queue[tail++] = idx - w; }
    if (y + 1 < h && !mask[idx + w] && !visited[idx + w]) { visited[idx + w] = 1; queue[tail++] = idx + w; }
  }

  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = mask[i] || !visited[i] ? 1 : 0;
  return out;
}

function morphStep(mask, w, h, isDilate) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (isDilate) {
        let hit = mask[idx];
        if (!hit && x > 0) hit = mask[idx - 1];
        if (!hit && x + 1 < w) hit = mask[idx + 1];
        if (!hit && y > 0) hit = mask[idx - w];
        if (!hit && y + 1 < h) hit = mask[idx + w];
        out[idx] = hit;
      } else {
        let hit = mask[idx];
        if (hit && (x === 0 || !mask[idx - 1])) hit = 0;
        if (hit && (x + 1 >= w || !mask[idx + 1])) hit = 0;
        if (hit && (y === 0 || !mask[idx - w])) hit = 0;
        if (hit && (y + 1 >= h || !mask[idx + w])) hit = 0;
        out[idx] = hit;
      }
    }
  }
  return out;
}

function convexHull(pts) {
  if (pts.length <= 3) return pts.map((p) => [p[0], p[1]]);
  const sorted = [...pts].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function simplifyHullToQuad(hull) {
  const pts = hull.map((p) => [p[0], p[1]]);
  while (pts.length > 4) {
    const n = pts.length;
    let minArea = 1e18;
    let dropIdx = 0;
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n];
      const p1 = pts[i];
      const p2 = pts[(i + 1) % n];
      const area = Math.abs(
        (p0[0] * (p1[1] - p2[1]) + p1[0] * (p2[1] - p0[1]) + p2[0] * (p0[1] - p1[1])) * 0.5
      );
      if (area < minArea) {
        minArea = area;
        dropIdx = i;
      }
    }
    pts.splice(dropIdx, 1);
  }
  return pts;
}

function fitLine2dTrimmed(pts) {
  if (pts.length < 5) return null;
  const pca = (arr) => {
    let mx = 0, my = 0;
    for (const [x, y] of arr) { mx += x; my += y; }
    mx /= arr.length; my /= arr.length;
    let sxx = 0, sxy = 0, syy = 0;
    for (const [x, y] of arr) {
      const dx = x - mx, dy = y - my;
      sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
    }
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return [[mx, my], [Math.cos(theta), Math.sin(theta)]];
  };
  let [mean, dir] = pca(pts);
  const nx = -dir[1], ny = dir[0];
  const dists = pts.map(([x, y]) => Math.abs((x - mean[0]) * nx + (y - mean[1]) * ny));
  const sorted = [...dists].sort((a, b) => a - b);
  const cutoff = Math.max(1.2, sorted[Math.floor(sorted.length * 0.68)]);
  const inliers = pts.filter((_, i) => dists[i] <= cutoff);
  if (inliers.length >= 4) [mean, dir] = pca(inliers);
  return [mean, dir];
}

function isConvexQuad(pts) {
  if (pts.length !== 4) return false;
  const signs = [];
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % 4];
    const [x2, y2] = pts[(i + 2) % 4];
    signs.push((x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1));
  }
  return signs.every((s) => s > 1e-6) || signs.every((s) => s < -1e-6);
}

function orderQuadTlTrBrBl(pts) {
  let cx = 0, cy = 0;
  for (const [x, y] of pts) { cx += x; cy += y; }
  cx /= 4; cy /= 4;
  const cw = [...pts].sort(
    (a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx)
  );
  // Topmost 2 vertices -> whichever has smaller x is TL
  const byY = [0, 1, 2, 3].sort((i, j) => cw[i][1] - cw[j][1]);
  const tlIdx = cw[byY[0]][0] <= cw[byY[1]][0] ? byY[0] : byY[1];
  return [cw[tlIdx], cw[(tlIdx + 1) % 4], cw[(tlIdx + 2) % 4], cw[(tlIdx + 3) % 4]];
}

function polyArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) * 0.5;
}

export function detectPageBoundaryImageData(imgData) {
  const w = imgData.width, h = imgData.height;
  const fullQuad = [[0, 0], [1, 0], [1, 1], [0, 1]];
  if (Math.min(w, h) < 40) return { quad: fullQuad, detected: false, confidence: 0 };

  const scale = Math.min(1.0, 360.0 / Math.max(w, h));
  const sw = Math.max(32, Math.round(w * scale));
  const sh = Math.max(32, Math.round(h * scale));
  const sn = sw * sh;
  const src = imgData.data;

  const lum = new Float32Array(sn);
  const chroma = new Float32Array(sn);
  const sat = new Float32Array(sn);
  for (let sy = 0; sy < sh; sy++) {
    const iy = Math.min(h - 1, Math.floor((sy * h) / sh));
    for (let sx = 0; sx < sw; sx++) {
      const ix = Math.min(w - 1, Math.floor((sx * w) / sw));
      const p = (iy * w + ix) * 4;
      const r = src[p], g = src[p + 1], b = src[p + 2];
      const idx = sy * sw + sx;
      lum[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      chroma[idx] = mx - mn;
      sat[idx] = (mx - mn) / Math.max(mx, 1.0);
    }
  }

  // Closing on luminance erases dark pen/ruled lines inside sheet
  const dilL = separableMaxMinFloat(lum, sw, sh, 3, true);
  const closedL = separableMaxMinFloat(dilL, sw, sh, 3, false);
  const chromaAvg = boxBlur2D(chroma, sw, sh, 4);
  const satAvg = boxBlur2D(sat, sw, sh, 4);

  const lm = boxBlur2D(closedL, sw, sh, 7);
  const sq = new Float32Array(sn);
  for (let i = 0; i < sn; i++) sq[i] = closedL[i] * closedL[i];
  const lsq = boxBlur2D(sq, sw, sh, 7);

  const scoreNeutral = new Float32Array(sn);
  const scoreBright = new Float32Array(sn);
  let bSum = 0, bCnt = 0, cSum = 0, cCnt = 0;
  const rw = Math.max(2, (sw * 0.03) | 0);
  const rh = Math.max(2, (sh * 0.03) | 0);

  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = y * sw + x;
      const lstd = Math.sqrt(Math.max(0, lsq[i] - lm[i] * lm[i]));
      const snVal = closedL[i] - 3.2 * chromaAvg[i] - 240.0 * satAvg[i] - 2.0 * lstd;
      scoreNeutral[i] = snVal < 0 ? 0 : snVal > 255 ? 255 : snVal;
      const sbVal = closedL[i] - 0.52 * satAvg[i] * 255.0;
      scoreBright[i] = sbVal < 0 ? 0 : sbVal > 255 ? 255 : sbVal;

      if (y < rh || y >= sh - rh || x < rw || x >= sw - rw) {
        bSum += scoreNeutral[i]; bCnt++;
      } else if (x >= sw >> 2 && x < (3 * sw) >> 2 && y >= sh >> 2 && y < (3 * sh) >> 2) {
        cSum += scoreNeutral[i]; cCnt++;
      }
    }
  }

  if (bSum / Math.max(1, bCnt) > 212.0 && cSum / Math.max(1, cCnt) > 212.0) {
    return { quad: fullQuad, detected: false, confidence: 0.1 };
  }

  const evalSignal = (arrVals) => {
    const t = otsuThreshold(arrVals);
    let fgS = 0, fgC = 0, bgS = 0, bgC = 0;
    const m = new Uint8Array(sn);
    for (let i = 0; i < sn; i++) {
      if (arrVals[i] >= t) { m[i] = 1; fgS += arrVals[i]; fgC++; }
      else { bgS += arrVals[i]; bgC++; }
    }
    return { mask: m, sep: fgC && bgC ? fgS / fgC - bgS / bgC : 0, thresh: t };
  };

  const resN = evalSignal(scoreNeutral);
  const resB = evalSignal(scoreBright);
  let mask, sep, thresh, sigUsed;
  if (resN.sep >= 14.0) {
    mask = resN.mask; sep = resN.sep; thresh = resN.thresh; sigUsed = scoreNeutral;
  } else if (resB.sep >= 14.0) {
    mask = resB.mask; sep = resB.sep; thresh = resB.thresh; sigUsed = scoreBright;
  } else {
    return { quad: fullQuad, detected: false, confidence: 0.1 };
  }

  mask = fillHoles(mask, sw, sh);
  for (let k = 0; k < 3; k++) mask = morphStep(mask, sw, sh, false);
  for (let k = 0; k < 3; k++) mask = morphStep(mask, sw, sh, true);

  const labels = new Int32Array(sn);
  const queue = new Int32Array(sn);
  let bestLabel = 0, bestArea = 0, curLabel = 0;
  for (let i = 0; i < sn; i++) {
    if (!mask[i] || labels[i]) continue;
    curLabel++;
    let head = 0, tail = 0, area = 0;
    queue[tail++] = i; labels[i] = curLabel;
    while (head < tail) {
      const idx = queue[head++]; area++;
      const x = idx % sw, y = (idx / sw) | 0;
      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) { labels[idx - 1] = curLabel; queue[tail++] = idx - 1; }
      if (x + 1 < sw && mask[idx + 1] && !labels[idx + 1]) { labels[idx + 1] = curLabel; queue[tail++] = idx + 1; }
      if (y > 0 && mask[idx - sw] && !labels[idx - sw]) { labels[idx - sw] = curLabel; queue[tail++] = idx - sw; }
      if (y + 1 < sh && mask[idx + sw] && !labels[idx + sw]) { labels[idx + sw] = curLabel; queue[tail++] = idx + sw; }
    }
    if (area > bestArea) { bestArea = area; bestLabel = curLabel; }
  }

  const ratio = bestArea / sn;
  if (ratio < 0.05 || ratio > 0.985) {
    return { quad: fullQuad, detected: false, confidence: 0.15 };
  }

  let comp = new Uint8Array(sn);
  for (let i = 0; i < sn; i++) if (labels[i] === bestLabel) comp[i] = 1;
  for (let k = 0; k < 3; k++) comp = morphStep(comp, sw, sh, true);
  for (let i = 0; i < sn; i++) if (sigUsed[i] < thresh) comp[i] = 0;
  comp = fillHoles(comp, sw, sh);

  const eroded = morphStep(comp, sw, sh, false);
  const bPts = [];
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const idx = y * sw + x;
      if (comp[idx] && !eroded[idx]) bPts.push([x, y]);
    }
  }
  if (bPts.length < 24) return { quad: fullQuad, detected: false, confidence: 0.1 };

  const hull = convexHull(bPts);
  const quadRaw = simplifyHullToQuad(hull);
  if (quadRaw.length !== 4) return { quad: fullQuad, detected: false, confidence: 0.1 };

  const quadNorm = orderQuadTlTrBrBl(quadRaw.map(([x, y]) => [x / sw, y / sh]));
  const quadPx = quadNorm.map(([x, y]) => [x * sw, y * sh]);

  const gradMag = new Float32Array(sn);
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const idx = y * sw + x;
      const gx = sigUsed[idx + 1] - sigUsed[idx - 1];
      const gy = sigUsed[idx + sw] - sigUsed[idx - sw];
      gradMag[idx] = Math.hypot(gx, gy) * 0.5;
    }
  }

  const lines = [];
  let validLines = true;
  for (let i = 0; i < 4; i++) {
    const p0 = quadPx[i], p1 = quadPx[(i + 1) % 4];
    const vx = p1[0] - p0[0], vy = p1[1] - p0[1];
    const segLen = Math.hypot(vx, vy);
    if (segLen < 16) { validLines = false; break; }
    const tx = vx / segLen, ty = vy / segLen;
    const nx = -ty, ny = tx;
    const band = Math.max(4, Math.min(12, segLen * 0.045));
    const edgePts = [];

    for (const [bx, by] of bPts) {
      const rx = bx - p0[0], ry = by - p0[1];
      const pt = rx * tx + ry * ty;
      const pn = rx * nx + ry * ny;
      if (pt >= segLen * 0.12 && pt <= segLen * 0.88 && Math.abs(pn) <= band) {
        edgePts.push([bx, by]);
      }
    }

    const half = Math.max(4, Math.min(14, Math.round(segLen * 0.045)));
    for (let k = 0; k < 32; k++) {
      const frac = 0.12 + (0.76 * k) / 31;
      const bx = p0[0] + vx * frac, by = p0[1] + vy * frac;
      let bestG = 4.0, bestPt = null;
      for (let off = -half; off <= half; off++) {
        const cx = bx + off * nx, cy = by + off * ny;
        const xi = Math.round(cx), yi = Math.round(cy);
        if (xi < 1 || xi >= sw - 1 || yi < 1 || yi >= sh - 1) continue;
        const g = gradMag[yi * sw + xi];
        if (g > bestG) { bestG = g; bestPt = [cx, cy]; }
      }
      if (bestPt) edgePts.push(bestPt);
    }

    const ln = fitLine2dTrimmed(edgePts);
    if (!ln) { validLines = false; break; }
    lines.push(ln);
  }

  let finalPx = quadPx;
  const maxShift = Math.max(sw, sh) * 0.14;
  if (validLines) {
    const intersect = ([p1, d1], [p2, d2]) => {
      const det = d1[0] * (-d2[1]) - d1[1] * (-d2[0]);
      if (Math.abs(det) < 0.08) return null;
      const dx = p2[0] - p1[0], dy = p2[1] - p1[1];
      const t = (dx * (-d2[1]) - dy * (-d2[0])) / det;
      return [p1[0] + t * d1[0], p1[1] + t * d1[1]];
    };
    const cands = [];
    let ok = true;
    for (let i = 0; i < 4; i++) {
      const pt = intersect(lines[(i + 3) % 4], lines[i]);
      if (
        !pt ||
        !Number.isFinite(pt[0]) ||
        !Number.isFinite(pt[1]) ||
        Math.hypot(pt[0] - quadPx[i][0], pt[1] - quadPx[i][1]) > maxShift
      ) {
        ok = false;
        break;
      }
      cands.push(pt);
    }
    if (ok) finalPx = cands;
  }

  let ordered = orderQuadTlTrBrBl(
    finalPx.map(([x, y]) => [Math.min(1, Math.max(0, x / sw)), Math.min(1, Math.max(0, y / sh))])
  );
  const hullArea = polyArea(quadNorm);
  const refArea = polyArea(ordered);
  if (!isConvexQuad(ordered) || refArea < 0.05 || refArea < hullArea * 0.72 || refArea > hullArea * 1.30) {
    ordered = quadNorm;
  }

  let fgS = 0, fgC = 0, bgS = 0, bgC = 0;
  for (let i = 0; i < sn; i++) {
    if (comp[i]) { fgS += sigUsed[i]; fgC++; }
    else { bgS += sigUsed[i]; bgC++; }
  }
  const diff = fgC && bgC ? Math.abs(fgS / fgC - bgS / bgC) : 0;
  return {
    quad: ordered,
    detected: true,
    confidence: Math.min(1.0, Math.max(0.35, Math.round((diff / 55.0) * 1000) / 1000)),
  };
}

function solveLinear8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    const tmp = M[col]; M[col] = M[pivot]; M[pivot] = tmp;
    if (Math.abs(M[col][col]) < 1e-10) return null;
    const div = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

export function warpPageQuadImageData(imgData, quad, edgeCleanPct = 0) {
  if (!quad || quad.length !== 4) return imgData;
  const w = imgData.width, h = imgData.height;
  const srcPts = quad.map(([x, y]) => [x * w, y * h]);
  const [tl, tr, br, bl] = srcPts;

  const wTop = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]);
  const wBot = Math.hypot(br[0] - bl[0], br[1] - bl[1]);
  const hLeft = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
  const hRight = Math.hypot(br[0] - tr[0], br[1] - tr[1]);

  const outW = Math.max(32, Math.round(Math.max(wTop, wBot)));
  const outH = Math.max(32, Math.round(Math.max(hLeft, hRight)));

  const dstPts = [[0, 0], [outW, 0], [outW, outH], [0, outH]];
  const A = [];
  const rhs = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = dstPts[i];
    const [sx, sy] = srcPts[i];
    A.push([x, y, 1, 0, 0, 0, -sx * x, -sx * y]);
    rhs.push(sx);
    A.push([0, 0, 0, x, y, 1, -sy * x, -sy * y]);
    rhs.push(sy);
  }
  const c = solveLinear8(A, rhs);
  if (!c) return imgData;

  const src = imgData.data;
  const dst = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const denom = c[6] * x + c[7] * y + 1.0;
      const sx = (c[0] * x + c[1] * y + c[2]) / denom;
      const sy = (c[3] * x + c[4] * y + c[5]) / denom;
      const dp = (y * outW + x) * 4;
      if (sx < 0 || sy < 0 || sx >= w - 1 || sy >= h - 1) {
        dst[dp] = 255; dst[dp + 1] = 255; dst[dp + 2] = 255; dst[dp + 3] = 255;
        continue;
      }
      const x0 = sx | 0, y0 = sy | 0;
      const wx = sx - x0, wy = sy - y0;
      const i00 = (y0 * w + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + w * 4;
      const i11 = i01 + 4;
      for (let k = 0; k < 3; k++) {
        dst[dp + k] =
          (src[i00 + k] * (1 - wx) + src[i10 + k] * wx) * (1 - wy) +
          (src[i01 + k] * (1 - wx) + src[i11 + k] * wx) * wy;
      }
      dst[dp + 3] = 255;
    }
  }

  if (edgeCleanPct > 0) {
    const frac = Math.min(0.08, Math.max(0, edgeCleanPct / 100.0));
    const dx = Math.round(outW * frac);
    const dy = Math.round(outH * frac);
    const cw = outW - 2 * dx;
    const ch = outH - 2 * dy;
    if (cw >= 24 && ch >= 24 && (dx > 0 || dy > 0)) {
      const cropped = new Uint8ClampedArray(cw * ch * 4);
      for (let y = 0; y < ch; y++) {
        const sRow = ((y + dy) * outW + dx) * 4;
        const dRow = y * cw * 4;
        cropped.set(dst.subarray(sRow, sRow + cw * 4), dRow);
      }
      return { width: cw, height: ch, data: cropped };
    }
  }

  return { width: outW, height: outH, data: dst };
}

export function addWhiteBorderImageData(imgData, borderPct) {
  if (!borderPct || borderPct <= 0) return imgData;
  const w = imgData.width, h = imgData.height;
  const pad = Math.max(4, Math.round(Math.min(w, h) * (borderPct / 100.0)));
  const nw = w + 2 * pad;
  const nh = h + 2 * pad;
  const out = new Uint8ClampedArray(nw * nh * 4);
  out.fill(255);
  const src = imgData.data;
  for (let y = 0; y < h; y++) {
    const sRow = y * w * 4;
    const dRow = ((y + pad) * nw + pad) * 4;
    out.set(src.subarray(sRow, sRow + w * 4), dRow);
  }
  return { width: nw, height: nh, data: out };
}

export function transformQuadForAction(quad, action) {
  if (!quad || quad.length !== 4) return quad;
  const [tl, tr, br, bl] = quad;
  if (action === "rotate_cw") {
    const r = (p) => [1 - p[1], p[0]];
    return [r(bl), r(tl), r(tr), r(br)];
  }
  if (action === "rotate_ccw") {
    const r = (p) => [p[1], 1 - p[0]];
    return [r(tr), r(br), r(bl), r(tl)];
  }
  if (action === "rotate_180") {
    const r = (p) => [1 - p[0], 1 - p[1]];
    return [r(br), r(bl), r(tl), r(tr)];
  }
  if (action === "flip_h") {
    const f = (p) => [1 - p[0], p[1]];
    return [f(tr), f(tl), f(bl), f(br)];
  }
  if (action === "flip_v") {
    const f = (p) => [p[0], 1 - p[1]];
    return [f(bl), f(br), f(tr), f(tl)];
  }
  return quad;
}
