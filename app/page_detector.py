"""Automatic page boundary detection, perspective background removal, and digital white border."""

from __future__ import annotations

from typing import List, Optional, Tuple
import numpy as np
from PIL import Image
from scipy import ndimage


def _otsu_threshold(values: np.ndarray) -> float:
    """Compute Otsu threshold with plateau midpoint for a 2D float array."""
    flat = np.clip(values.ravel(), 0.0, 255.0)
    hist, bin_edges = np.histogram(flat, bins=256, range=(0.0, 255.0))
    total = float(flat.size)
    if total == 0:
        return 128.0
    bin_centers = 0.5 * (bin_edges[:-1] + bin_edges[1:])
    weight1 = np.cumsum(hist).astype(np.float64)
    weight2 = total - weight1
    mean1 = np.cumsum(hist * bin_centers) / np.maximum(weight1, 1.0)
    total_mean = np.sum(hist * bin_centers) / total
    mean2 = (total_mean * total - np.cumsum(hist * bin_centers)) / np.maximum(weight2, 1.0)
    between_var = weight1 * weight2 * (mean1 - mean2) ** 2
    max_var = float(np.max(between_var))
    best_indices = np.where(between_var >= max_var - 1e-6)[0]
    return float(np.mean(bin_centers[best_indices]))


def _convex_hull(points: np.ndarray) -> np.ndarray:
    """Andrew's monotone chain 2D convex hull returning vertices (M, 2)."""
    pts = np.unique(points, axis=0)
    if len(pts) <= 3:
        return pts
    order = np.lexsort((pts[:, 1], pts[:, 0]))
    pts = pts[order]

    def cross(o: np.ndarray, a: np.ndarray, b: np.ndarray) -> float:
        return float((a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - p_x_safe(o))) if False else float(
            (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
        )

    lower: List[np.ndarray] = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)

    upper: List[np.ndarray] = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)

    return np.array(lower[:-1] + upper[:-1], dtype=np.float64)


def _simplify_hull_to_quad(hull: np.ndarray) -> np.ndarray:
    """Iteratively remove the vertex with minimum triangle area until 4 corners remain."""
    pts = [p.copy() for p in hull]
    if len(pts) <= 4:
        return np.array(pts, dtype=np.float64)

    while len(pts) > 4:
        n = len(pts)
        min_area = 1e18
        drop_idx = 0
        for i in range(n):
            p0 = pts[(i - 1) % n]
            p1 = pts[i]
            p2 = pts[(i + 1) % n]
            area = abs(
                (p0[0] * (p1[1] - p2[1]) + p1[0] * (p2[1] - p0[1]) + p2[0] * (p0[1] - p1[1]))
                * 0.5
            )
            if area < min_area:
                min_area = area
                drop_idx = i
        pts.pop(drop_idx)
    return np.array(pts, dtype=np.float64)


def _polygon_area(pts: List[List[float]]) -> float:
    area = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        area += x1 * y2 - x2 * y1
    return abs(area) * 0.5


def _is_convex_quad(pts: List[List[float]]) -> bool:
    if len(pts) != 4:
        return False
    signs = []
    for i in range(4):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % 4]
        x2, y2 = pts[(i + 2) % 4]
        c = (x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1)
        signs.append(c)
    return (all(s > 1e-6 for s in signs) or all(s < -1e-6 for s in signs))


def _order_quad_tl_tr_br_bl(pts: np.ndarray) -> List[List[float]]:
    """Order 4 points reliably into [TL, TR, BR, BL] using top-pair leftmost rule."""
    pts = np.asarray(pts, dtype=np.float64)
    center = pts.mean(axis=0)
    angles = np.arctan2(pts[:, 1] - center[1], pts[:, 0] - center[0])
    pts_cw = pts[np.argsort(angles)]
    # Pick the two topmost vertices (smallest y); whichever is farther left (smaller x) is TL
    top_two = np.argsort(pts_cw[:, 1])[:2]
    tl_idx = int(top_two[0] if pts_cw[top_two[0], 0] <= pts_cw[top_two[1], 0] else top_two[1])
    ordered = np.roll(pts_cw, -tl_idx, axis=0)
    return [[float(p[0]), float(p[1])] for p in ordered]


def _compute_paper_component(arr_rgb: np.ndarray) -> Tuple[Optional[np.ndarray], np.ndarray, np.ndarray]:
    """Segment the paper sheet using neutral-smooth paper score (chroma + texture + closed lum)."""
    sh, sw, _ = arr_rgb.shape

    lum = 0.299 * arr_rgb[..., 0] + 0.587 * arr_rgb[..., 1] + 0.114 * arr_rgb[..., 2]
    chroma = np.max(arr_rgb, axis=-1) - np.min(arr_rgb, axis=-1)
    sat = chroma / np.maximum(np.max(arr_rgb, axis=-1), 1.0)

    # Morphological closing on luminance erases dark pen/ruled lines inside the sheet
    closed_l = ndimage.minimum_filter(ndimage.maximum_filter(lum, size=7), size=7)
    chroma_avg = ndimage.uniform_filter(chroma, size=9)
    sat_avg = ndimage.uniform_filter(sat, size=9)

    lm = ndimage.uniform_filter(closed_l, size=15)
    lstd = np.sqrt(np.maximum(ndimage.uniform_filter(closed_l * closed_l, size=15) - lm * lm, 0.0))

    # Neutral smooth paper score: rejects colorful/patterned backgrounds (floral bedsheets, wood, desks)
    score_neutral = np.clip(
        closed_l - 3.2 * chroma_avg - 240.0 * sat_avg - 2.0 * lstd, 0.0, 255.0
    )

    # Secondary fallback score for lightly tinted/shadowed sheets on solid dark/medium desks
    score_bright = np.clip(closed_l - 0.52 * sat_avg * 255.0, 0.0, 255.0)

    ring_w = max(2, int(sw * 0.03))
    ring_h = max(2, int(sh * 0.03))
    border_mask = np.zeros((sh, sw), dtype=bool)
    border_mask[:ring_h, :] = True
    border_mask[-ring_h:, :] = True
    border_mask[:, :ring_w] = True
    border_mask[:, -ring_w:] = True

    border_bright = float(score_neutral[border_mask].mean())
    center_bright = float(
        score_neutral[sh // 4 : (3 * sh) // 4, sw // 4 : (3 * sw) // 4].mean()
    )
    if border_bright > 212.0 and center_bright > 212.0:
        return None, closed_l, score_neutral

    def eval_sig(sig: np.ndarray) -> Tuple[np.ndarray, float, float]:
        t = _otsu_threshold(sig)
        fg = sig >= t
        if not np.any(fg) or not np.any(~fg):
            return fg, 0.0, t
        return fg, float(sig[fg].mean() - sig[~fg].mean()), t

    fg_n, sep_n, t_n = eval_sig(score_neutral)
    fg_b, sep_b, t_b = eval_sig(score_bright)

    if sep_n >= 14.0:
        fg, sep, thresh, sig_used = fg_n, sep_n, t_n, score_neutral
    elif sep_b >= 14.0:
        fg, sep, thresh, sig_used = fg_b, sep_b, t_b, score_bright
    else:
        return None, closed_l, score_neutral

    mask = ndimage.binary_fill_holes(fg)
    mask = ndimage.binary_opening(mask, iterations=3)

    labeled, num_comp = ndimage.label(mask)
    if num_comp == 0:
        return None, closed_l, sig_used

    areas = ndimage.sum(mask, labels=labeled, index=np.arange(1, num_comp + 1))
    best_idx = int(np.argmax(areas)) + 1
    best_area = float(areas[best_idx - 1])
    area_ratio = best_area / float(sw * sh)

    if area_ratio < 0.05 or area_ratio > 0.985:
        return None, closed_l, sig_used

    comp = labeled == best_idx
    comp = ndimage.binary_dilation(comp, iterations=3) & (sig_used >= thresh)
    comp = ndimage.binary_fill_holes(comp)
    return comp, closed_l, sig_used


def _fit_line_2d_perp(points: np.ndarray) -> Optional[Tuple[np.ndarray, np.ndarray]]:
    """Fit a robust 2D line (point_on_line, unit_dir) via trimmed PCA / TLS."""
    if len(points) < 5:
        return None

    def pca_fit(pts: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        mean = pts.mean(axis=0)
        centered = pts - mean
        _, _, vt = np.linalg.svd(centered, full_matrices=False)
        direction = vt[0]
        norm = np.linalg.norm(direction)
        direction = direction / norm if norm >= 1e-8 else np.array([1.0, 0.0])
        return mean, direction

    mean, direction = pca_fit(points)
    normal = np.array([-direction[1], direction[0]])
    dists = np.abs((points - mean) @ normal)
    cutoff = max(1.2, float(np.percentile(dists, 68)))
    inliers = points[dists <= cutoff]
    if len(inliers) >= 4:
        mean, direction = pca_fit(inliers)
    return mean, direction


def _refine_quad_along_segments(
    quad_px: np.ndarray,
    boundary_pts: np.ndarray,
    grad_mag: np.ndarray,
    sw: int,
    sh: int,
) -> np.ndarray:
    """Refine each hull segment [TL->TR, TR->BR, BR->BL, BL->TL] with strict divergence guards."""
    lines: List[Optional[Tuple[np.ndarray, np.ndarray]]] = []

    for i in range(4):
        p0 = quad_px[i]
        p1 = quad_px[(i + 1) % 4]
        vec = p1 - p0
        seg_len = float(np.linalg.norm(vec))
        if seg_len < 16.0:
            lines.append(None)
            continue
        tang = vec / seg_len
        norm = np.array([-tang[1], tang[0]])

        rel = boundary_pts - p0
        proj_t = rel @ tang
        proj_n = rel @ norm
        band = max(4.0, min(12.0, seg_len * 0.045))
        near = (
            (proj_t >= seg_len * 0.12)
            & (proj_t <= seg_len * 0.88)
            & (np.abs(proj_n) <= band)
        )
        edge_pts = [boundary_pts[near]]

        search_half = max(4, min(14, int(round(seg_len * 0.045))))
        ridge_list: List[np.ndarray] = []
        for frac in np.linspace(0.12, 0.88, 32):
            base = p0 + vec * frac
            offs = np.arange(-search_half, search_half + 1)
            cands = base[None, :] + offs[:, None] * norm[None, :]
            xs = np.round(cands[:, 0]).astype(int)
            ys = np.round(cands[:, 1]).astype(int)
            valid = (xs >= 1) & (xs < sw - 1) & (ys >= 1) & (ys < sh - 1)
            if not np.any(valid):
                continue
            gvals = grad_mag[ys[valid], xs[valid]]
            peak_idx = int(np.argmax(gvals))
            if gvals[peak_idx] > 4.0:
                ridge_list.append(cands[valid][peak_idx])

        if ridge_list:
            edge_pts.append(np.array(ridge_list, dtype=np.float64))

        combined = np.vstack([a for a in edge_pts if len(a) > 0]) if any(len(a) > 0 for a in edge_pts) else np.empty((0, 2))
        lines.append(_fit_line_2d_perp(combined))

    if any(ln is None for ln in lines):
        return quad_px

    def intersect_lines(l1: Tuple[np.ndarray, np.ndarray], l2: Tuple[np.ndarray, np.ndarray]) -> Optional[np.ndarray]:
        p1, d1 = l1
        p2, d2 = l2
        a = np.column_stack([d1, -d2])
        det = float(np.linalg.det(a))
        if abs(det) < 0.08:  # Reject near-parallel intersections that shoot off-image
            return None
        t = np.linalg.solve(a, p2 - p1)
        return p1 + t[0] * d1

    corners = []
    max_shift = max(sw, sh) * 0.14
    for i in range(4):
        prev_l = lines[(i - 1) % 4]
        curr_l = lines[i]
        pt = intersect_lines(prev_l, curr_l)  # type: ignore[arg-type]
        if pt is None or not np.all(np.isfinite(pt)):
            return quad_px
        # Reject corner if refinement drifted way off the hull corner
        if float(np.linalg.norm(pt - quad_px[i])) > max_shift:
            return quad_px
        corners.append(pt)
    return np.array(corners, dtype=np.float64)


def detect_page_boundary(img: Image.Image) -> dict:
    """Detect the 4-corner quadrilateral of a physical page against desk/bedsheet/table background."""
    rgb = img.convert("RGB")
    w, h = rgb.size
    full_quad = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    if min(w, h) < 40:
        return {"quad": full_quad, "detected": False, "confidence": 0.0}

    max_dim = 360
    scale = min(1.0, max_dim / max(w, h))
    sw = max(32, int(round(w * scale)))
    sh = max(32, int(round(h * scale)))
    small = rgb.resize((sw, sh), Image.Resampling.BILINEAR) if scale < 1.0 else rgb

    arr = np.asarray(small, dtype=np.float32)
    comp, lum_closed, sig_used = _compute_paper_component(arr)
    if comp is None:
        return {"quad": full_quad, "detected": False, "confidence": 0.1}

    eroded = ndimage.binary_erosion(comp)
    boundary = comp ^ eroded
    ys, xs = np.where(boundary)
    if len(xs) < 24:
        return {"quad": full_quad, "detected": False, "confidence": 0.1}

    boundary_pts = np.stack([xs.astype(np.float64), ys.astype(np.float64)], axis=1)
    hull = _convex_hull(boundary_pts)
    quad_px = _simplify_hull_to_quad(hull)
    if len(quad_px) != 4:
        return {"quad": full_quad, "detected": False, "confidence": 0.1}

    quad_ordered_norm = _order_quad_tl_tr_br_bl(
        np.stack([quad_px[:, 0] / sw, quad_px[:, 1] / sh], axis=1)
    )
    quad_px_ordered = np.array(
        [[p[0] * sw, p[1] * sh] for p in quad_ordered_norm], dtype=np.float64
    )

    # Gradient of the paper-vs-background signal cleanly marks paper borders even on cream bedsheets
    gx = ndimage.sobel(sig_used, axis=1)
    gy = ndimage.sobel(sig_used, axis=0)
    grad_mag = np.hypot(gx, gy) / 4.0

    refined_px = _refine_quad_along_segments(quad_px_ordered, boundary_pts, grad_mag, sw, sh)
    xy = np.stack(
        [
            np.clip(refined_px[:, 0] / sw, 0.0, 1.0),
            np.clip(refined_px[:, 1] / sh, 0.0, 1.0),
        ],
        axis=1,
    )
    ordered = _order_quad_tl_tr_br_bl(xy)

    hull_area = _polygon_area(quad_ordered_norm)
    ref_area = _polygon_area(ordered)
    if (
        not _is_convex_quad(ordered)
        or ref_area < 0.05
        or ref_area < hull_area * 0.72
        or ref_area > hull_area * 1.30
    ):
        ordered = quad_ordered_norm

    fg_mean = float(np.mean(sig_used[comp]))
    bg_mean = float(np.mean(sig_used[~comp])) if np.any(~comp) else fg_mean
    conf = min(1.0, max(0.35, abs(fg_mean - bg_mean) / 55.0))
    return {"quad": ordered, "detected": True, "confidence": round(conf, 3)}


def _solve_perspective_coeffs(
    dst_pts: List[Tuple[float, float]], src_pts: List[Tuple[float, float]]
) -> Tuple[float, ...]:
    """Solve 8 perspective transform coefficients mapping dst_pts -> src_pts for PIL."""
    matrix = []
    rhs = []
    for (x, y), (sx, sy) in zip(dst_pts, src_pts):
        matrix.append([x, y, 1.0, 0.0, 0.0, 0.0, -sx * x, -sx * y])
        rhs.append(sx)
        matrix.append([0.0, 0.0, 0.0, x, y, 1.0, -sy * x, -sy * y])
        rhs.append(sy)
    a = np.asarray(matrix, dtype=np.float64)
    b = np.asarray(rhs, dtype=np.float64)
    coeffs = np.linalg.solve(a, b)
    return tuple(float(v) for v in coeffs)


def warp_page_quad_pil(
    img: Image.Image,
    quad: List[List[float]],
    edge_clean_pct: float = 0.0,
) -> Image.Image:
    """Perspective-flatten a 4-corner normalized quad [TL, TR, BR, BL] into a straight page."""
    if not quad or len(quad) != 4:
        return img
    w, h = img.size
    src_pts = [(float(p[0]) * w, float(p[1]) * h) for p in quad]
    tl, tr, br, bl = src_pts

    w_top = float(np.hypot(tr[0] - tl[0], tr[1] - tl[1]))
    w_bot = float(np.hypot(br[0] - bl[0], br[1] - bl[1]))
    h_left = float(np.hypot(bl[0] - tl[0], bl[1] - tl[1]))
    h_right = float(np.hypot(br[0] - tr[0], br[1] - tr[1]))

    out_w = max(32, int(round(max(w_top, w_bot))))
    out_h = max(32, int(round(max(h_left, h_right))))

    dst_pts = [
        (0.0, 0.0),
        (float(out_w), 0.0),
        (float(out_w), float(out_h)),
        (0.0, float(out_h)),
    ]
    try:
        coeffs = _solve_perspective_coeffs(dst_pts, src_pts)
    except np.linalg.LinAlgError:
        return img

    resampling = Image.Resampling.BILINEAR if max(out_w, out_h) > 1000 else Image.Resampling.BICUBIC
    warped = img.transform(
        (out_w, out_h),
        Image.Transform.PERSPECTIVE,
        coeffs,
        resample=resampling,
        fillcolor=(255, 255, 255),
    )

    if edge_clean_pct > 0.0:
        frac = min(0.08, max(0.0, edge_clean_pct / 100.0))
        dx = int(round(out_w * frac))
        dy = int(round(out_h * frac))
        if out_w - 2 * dx >= 24 and out_h - 2 * dy >= 24:
            warped = warped.crop((dx, dy, out_w - dx, out_h - dy))

    return warped


def add_white_border_pil(img: Image.Image, border_pct: float) -> Image.Image:
    """Add a uniform crisp pure-white digital page border around the image."""
    if border_pct <= 0.0:
        return img
    w, h = img.size
    pad = max(4, int(round(min(w, h) * (border_pct / 100.0))))
    canvas = Image.new("RGB", (w + 2 * pad, h + 2 * pad), (255, 255, 255))
    rgb = img.convert("RGB") if img.mode != "RGB" else img
    canvas.paste(rgb, (pad, pad))
    return canvas


def transform_quad_for_action(
    quad: Optional[List[List[float]]], action: str
) -> Optional[List[List[float]]]:
    """Keep page_quad corners consistent when user rotates or flips after boundary detection."""
    if not quad or len(quad) != 4:
        return quad
    tl, tr, br, bl = quad

    if action == "rotate_cw":
        rot = lambda p: [round(1.0 - p[1], 6), round(p[0], 6)]
        return [rot(bl), rot(tl), rot(tr), rot(br)]

    if action == "rotate_ccw":
        rot = lambda p: [round(p[1], 6), round(1.0 - p[0], 6)]
        return [rot(tr), rot(br), rot(bl), rot(tl)]

    if action == "rotate_180":
        rot = lambda p: [round(1.0 - p[0], 6), round(1.0 - p[1], 6)]
        return [rot(br), rot(bl), rot(tl), rot(tr)]

    if action == "flip_h":
        fl = lambda p: [round(1.0 - p[0], 6), round(p[1], 6)]
        return [fl(tr), fl(tl), fl(bl), fl(br)]

    if action == "flip_v":
        fl = lambda p: [round(p[0], 6), round(1.0 - p[1], 6)]
        return [fl(bl), fl(br), fl(tr), fl(tl)]

    return quad
