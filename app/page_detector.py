"""Automatic page boundary detection, perspective background removal, and digital white border."""

from __future__ import annotations

from typing import List, Optional, Tuple
import numpy as np
from PIL import Image
from scipy import ndimage


def _otsu_threshold(values: np.ndarray) -> float:
    """Compute Otsu threshold for a 2D float array."""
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


def _fit_trimmed_line(xs: np.ndarray, ys: np.ndarray) -> Optional[Tuple[float, float]]:
    """Fit y = a * x + b robustly via two-pass residual trimming."""
    if len(xs) < 6:
        return None
    spread = float(np.ptp(xs))
    if spread < 4.0:
        return float(0.0), float(np.median(ys))
    try:
        a, b = np.polyfit(xs, ys, 1)
    except Exception:
        return None
    resid = np.abs(ys - (a * xs + b))
    thresh = np.percentile(resid, 75)
    keep = resid <= max(thresh, 1.5)
    if np.sum(keep) >= 4 and np.ptp(xs[keep]) >= 2.0:
        try:
            a, b = np.polyfit(xs[keep], ys[keep], 1)
        except Exception:
            pass
    return float(a), float(b)


def _polygon_area(pts: List[List[float]]) -> float:
    area = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        area += x1 * y2 - x2 * y1
    return abs(area) * 0.5


def _order_quad_tl_tr_br_bl(pts: np.ndarray) -> List[List[float]]:
    """Order 4 points reliably into [TL, TR, BR, BL]."""
    pts = np.asarray(pts, dtype=np.float64)
    center = pts.mean(axis=0)
    angles = np.arctan2(pts[:, 1] - center[1], pts[:, 0] - center[0])
    # Sort clockwise starting from top-left (-pi .. pi):
    # Top-left has angle roughly -3pi/4, TR -pi/4, BR +pi/4, BL +3pi/4
    order = np.argsort(angles)
    pts_cw = pts[order]
    # Rotate so TL (smallest x+y) is index 0
    tl_idx = int(np.argmin(pts_cw[:, 0] + pts_cw[:, 1]))
    ordered = np.roll(pts_cw, -tl_idx, axis=0)
    return [[float(p[0]), float(p[1])] for p in ordered]


def detect_page_boundary(img: Image.Image) -> dict:
    """Detect the 4-corner quadrilateral of a physical page against desk/table background.

    Returns dict with keys:
      - quad: [[tl_x, tl_y], [tr_x, tr_y], [br_x, br_y], [bl_x, bl_y]] in [0, 1]
      - detected: bool
      - confidence: float in [0, 1]
    """
    rgb = img.convert("RGB")
    w, h = rgb.size
    full_quad = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    if min(w, h) < 40:
        return {"quad": full_quad, "detected": False, "confidence": 0.0}

    max_dim = 400
    scale = min(1.0, max_dim / max(w, h))
    sw = max(32, int(round(w * scale)))
    sh = max(32, int(round(h * scale)))
    small = rgb.resize((sw, sh), Image.Resampling.BILINEAR) if scale < 1.0 else rgb

    arr = np.asarray(small, dtype=np.float32)
    smooth = ndimage.gaussian_filter(arr, sigma=(1.2, 1.2, 0.0))

    lum = 0.299 * smooth[..., 0] + 0.587 * smooth[..., 1] + 0.114 * smooth[..., 2]
    max_c = np.max(smooth, axis=-1)
    min_c = np.min(smooth, axis=-1)
    sat = (max_c - min_c) / np.maximum(max_c, 1.0)

    # Paper score: bright & neutral (desk/wood/fabric tends to be darker or more saturated)
    score = np.clip(lum - 0.52 * sat * 255.0, 0.0, 255.0)

    # Check if image already appears to be a clean full-frame digital page
    ring_w = max(2, int(sw * 0.04))
    ring_h = max(2, int(sh * 0.04))
    border_mask = np.zeros((sh, sw), dtype=bool)
    border_mask[:ring_h, :] = True
    border_mask[-ring_h:, :] = True
    border_mask[:, :ring_w] = True
    border_mask[:, -ring_w:] = True
    border_mean = float(score[border_mask].mean())
    center_mean = float(score[sh // 4 : (3 * sh) // 4, sw // 4 : (3 * sw) // 4].mean())

    thresh = _otsu_threshold(score)
    fg = score >= thresh
    bg = ~fg
    if not np.any(fg) or not np.any(bg):
        return {"quad": full_quad, "detected": False, "confidence": 0.0}

    sep = float(score[fg].mean() - score[bg].mean())
    if sep < 18.0 or (border_mean > 215.0 and center_mean > 215.0):
        return {"quad": full_quad, "detected": False, "confidence": 0.1}

    # Clean mask: fill ink holes inside sheet, close small edge breaks, drop tiny desk clutter
    mask = ndimage.binary_fill_holes(fg)
    mask = ndimage.binary_closing(mask, iterations=3)
    mask = ndimage.binary_fill_holes(mask)
    mask = ndimage.binary_opening(mask, iterations=2)

    labeled, num_comp = ndimage.label(mask)
    if num_comp == 0:
        return {"quad": full_quad, "detected": False, "confidence": 0.0}

    areas = ndimage.sum(mask, labels=labeled, index=np.arange(1, num_comp + 1))
    best_idx = int(np.argmax(areas)) + 1
    best_area = float(areas[best_idx - 1])
    total_area = float(sw * sh)
    area_ratio = best_area / total_area

    if area_ratio < 0.07 or area_ratio > 0.965:
        return {"quad": full_quad, "detected": False, "confidence": 0.15}

    comp = labeled == best_idx
    comp = ndimage.binary_fill_holes(comp)
    eroded = ndimage.binary_erosion(comp)
    boundary = comp ^ eroded
    ys, xs = np.where(boundary)
    if len(xs) < 24:
        return {"quad": full_quad, "detected": False, "confidence": 0.1}

    pts = np.stack([xs.astype(np.float64), ys.astype(np.float64)], axis=1)

    # Sweep orientation in [-45, 45) degrees to find minimum-area oriented rectangle
    angles = np.deg2rad(np.arange(-45.0, 45.0, 1.0))
    cos_a = np.cos(angles)
    sin_a = np.sin(angles)
    # Vectorized rotation: shape (num_angles, num_pts)
    u_all = np.outer(cos_a, pts[:, 0]) + np.outer(sin_a, pts[:, 1])
    v_all = np.outer(-sin_a, pts[:, 0]) + np.outer(cos_a, pts[:, 1])
    rect_areas = (u_all.max(axis=1) - u_all.min(axis=1)) * (
        v_all.max(axis=1) - v_all.min(axis=1)
    )
    best_a_idx = int(np.argmin(rect_areas))
    theta = float(angles[best_a_idx])
    u = u_all[best_a_idx]
    v = v_all[best_a_idx]

    u0, u1 = float(u.min()), float(u.max())
    v0, v1 = float(v.min()), float(v.max())
    uw = max(1.0, u1 - u0)
    vh = max(1.0, v1 - v0)

    # Base fallback corners from oriented bounding rectangle
    rect_uv = np.array([[u0, v0], [u1, v0], [u1, v1], [u0, v1]], dtype=np.float64)

    # Refine to perspective quadrilateral by fitting lines to each of the 4 sides
    u_norm = (u - u0) / uw
    v_norm = (v - v0) / vh
    edge_band = 0.14
    corner_excl = 0.10

    top_mask = (v_norm <= edge_band) & (u_norm >= corner_excl) & (u_norm <= 1.0 - corner_excl)
    bot_mask = (v_norm >= 1.0 - edge_band) & (u_norm >= corner_excl) & (u_norm <= 1.0 - corner_excl)
    left_mask = (u_norm <= edge_band) & (v_norm >= corner_excl) & (v_norm <= 1.0 - corner_excl)
    right_mask = (u_norm >= 1.0 - edge_band) & (v_norm >= corner_excl) & (v_norm <= 1.0 - corner_excl)

    top_line = _fit_trimmed_line(u[top_mask], v[top_mask])
    bot_line = _fit_trimmed_line(u[bot_mask], v[bot_mask])
    left_line = _fit_trimmed_line(v[left_mask], u[left_mask])
    right_line = _fit_trimmed_line(v[right_mask], u[right_mask])

    quad_uv = rect_uv
    if top_line and bot_line and left_line and right_line:
        def intersect_hv(h_line: Tuple[float, float], v_line: Tuple[float, float]) -> Optional[Tuple[float, float]]:
            a, b = h_line  # v = a*u + b
            c, d = v_line  # u = c*v + d
            denom = 1.0 - a * c
            if abs(denom) < 1e-4:
                return None
            uu = (c * b + d) / denom
            vv = a * uu + b
            return uu, vv

        tl = intersect_hv(top_line, left_line)
        tr = intersect_hv(top_line, right_line)
        br = intersect_hv(bot_line, right_line)
        bl = intersect_hv(bot_line, left_line)
        if tl and tr and br and bl:
            cand = np.array([tl, tr, br, bl], dtype=np.float64)
            # Validate corners stay close to image bounds
            if np.all(np.isfinite(cand)):
                quad_uv = cand

    # Rotate back from (u, v) to (x, y)
    c_th, s_th = np.cos(theta), np.sin(theta)
    xy = np.stack(
        [
            c_th * quad_uv[:, 0] - s_th * quad_uv[:, 1],
            s_th * quad_uv[:, 0] + c_th * quad_uv[:, 1],
        ],
        axis=1,
    )
    xy[:, 0] = np.clip(xy[:, 0] / sw, 0.0, 1.0)
    xy[:, 1] = np.clip(xy[:, 1] / sh, 0.0, 1.0)

    ordered = _order_quad_tl_tr_br_bl(xy)
    if _polygon_area(ordered) < 0.06:
        # Fallback to oriented rect
        xy_rect = np.stack(
            [
                c_th * rect_uv[:, 0] - s_th * rect_uv[:, 1],
                s_th * rect_uv[:, 0] + c_th * rect_uv[:, 1],
            ],
            axis=1,
        )
        xy_rect[:, 0] = np.clip(xy_rect[:, 0] / sw, 0.0, 1.0)
        xy_rect[:, 1] = np.clip(xy_rect[:, 1] / sh, 0.0, 1.0)
        ordered = _order_quad_tl_tr_br_bl(xy_rect)

    conf = min(1.0, sep / 70.0)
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

    warped = img.transform(
        (out_w, out_h),
        Image.Transform.PERSPECTIVE,
        coeffs,
        resample=Image.Resampling.BICUBIC,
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
        # (x, y) -> (1 - y, x); [TL, TR, BR, BL] <- [BL, TL, TR, BR]
        rot = lambda p: [round(1.0 - p[1], 6), round(p[0], 6)]
        return [rot(bl), rot(tl), rot(tr), rot(br)]

    if action == "rotate_ccw":
        # (x, y) -> (y, 1 - x); [TL, TR, BR, BL] <- [TR, BR, BL, TL]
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
