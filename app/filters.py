"""Handwritten notes enhancement & unwanted background noise/text removal."""

from __future__ import annotations

from typing import Dict, Optional
import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage

from app.models import FilterPreset, FilterSettings


PRESET_DEFAULTS: Dict[FilterPreset, FilterSettings] = {
    "none": FilterSettings(
        preset="none",
        noise_suppression=0,
        contrast=50,
        ink_darkness=50,
        white_balance=50,
        sharpness=0,
        remove_lines=False,
        preserve_color=True,
    ),
    "omnifix": FilterSettings(
        preset="omnifix",
        noise_suppression=84,
        contrast=78,
        ink_darkness=82,
        white_balance=94,
        sharpness=52,
        remove_lines=False,
        preserve_color=True,
    ),
    "handwritten_clean": FilterSettings(
        preset="handwritten_clean",
        noise_suppression=65,
        contrast=62,
        ink_darkness=65,
        white_balance=78,
        sharpness=38,
        remove_lines=False,
        preserve_color=True,
    ),
    "handwritten_bw": FilterSettings(
        preset="handwritten_bw",
        noise_suppression=72,
        contrast=75,
        ink_darkness=78,
        white_balance=85,
        sharpness=45,
        remove_lines=False,
        preserve_color=False,
    ),
    "bleed_through_killer": FilterSettings(
        preset="bleed_through_killer",
        noise_suppression=88,
        contrast=82,
        ink_darkness=84,
        white_balance=92,
        sharpness=40,
        remove_lines=False,
        preserve_color=False,
    ),
    "grayscale_doc": FilterSettings(
        preset="grayscale_doc",
        noise_suppression=45,
        contrast=58,
        ink_darkness=58,
        white_balance=72,
        sharpness=28,
        remove_lines=False,
        preserve_color=False,
    ),
    "magic_boost": FilterSettings(
        preset="magic_boost",
        noise_suppression=52,
        contrast=68,
        ink_darkness=64,
        white_balance=80,
        sharpness=42,
        remove_lines=False,
        preserve_color=True,
    ),
}


def get_preset_defaults() -> Dict[str, dict]:
    """Return preset defaults serialized for UI controls."""
    return {k: v.model_dump() for k, v in PRESET_DEFAULTS.items()}


def _estimate_local_background_rgb(
    rgb: np.ndarray,
    work_pil: Optional[Image.Image] = None,
) -> np.ndarray:
    """Estimate uneven paper illumination across all 3 RGB channels in one downsampled pass."""
    h, w, _ = rgb.shape
    min_dim = min(h, w)
    if min_dim < 16:
        return np.full_like(rgb, 255.0)

    scale = max(1, min_dim // 320)
    if scale > 1:
        small_w = max(8, w // scale)
        small_h = max(8, h // scale)
        if work_pil is not None:
            rgb_small = np.asarray(
                work_pil.resize((small_w, small_h), Image.Resampling.BILINEAR),
                dtype=np.float32,
            )
        else:
            # Strided numpy slice avoids allocating/clipping a full-res uint8 intermediate
            sampled = rgb[::scale, ::scale]
            rgb_small = np.asarray(
                Image.fromarray(np.clip(sampled, 0, 255).astype(np.uint8), mode="RGB").resize(
                    (small_w, small_h), Image.Resampling.BILINEAR
                ),
                dtype=np.float32,
            )
    else:
        rgb_small = rgb

    k = max(9, (min(rgb_small.shape[:2]) // 22) | 1)
    dilated = ndimage.maximum_filter(rgb_small, size=(k, k, 1))
    bg_small = ndimage.gaussian_filter(dilated, sigma=(max(2.5, k * 0.48), max(2.5, k * 0.48), 0.0))

    if scale > 1:
        pil_bg = Image.fromarray(np.clip(bg_small, 0, 255).astype(np.uint8), mode="RGB")
        bg = np.asarray(
            pil_bg.resize((w, h), Image.Resampling.BILINEAR), dtype=np.float32
        )
    else:
        bg = bg_small

    return np.maximum(bg, 32.0)


def _suppress_ruled_lines(darkness: np.ndarray) -> np.ndarray:
    """Suppress long thin horizontal/vertical ruled notebook lines while keeping strokes."""
    h, w = darkness.shape
    h_len = max(35, min(110, w // 14))
    v_len = max(35, min(110, h // 14))

    # Morphological opening isolates long continuous lines (> h_len or v_len)
    h_eroded = ndimage.minimum_filter(darkness, size=(1, h_len))
    h_lines = ndimage.maximum_filter(h_eroded, size=(1, h_len))

    v_eroded = ndimage.minimum_filter(darkness, size=(v_len, 1))
    v_lines = ndimage.maximum_filter(v_eroded, size=(v_len, 1))

    line_signal = np.maximum(h_lines, v_lines)
    # Only subtract moderate/thin line signal so very bold headers/boxes remain legible
    return np.maximum(0.0, darkness - 0.92 * line_signal)


def _estimate_local_lum_bg(
    lum: np.ndarray,
    work_pil: Optional[Image.Image] = None,
    target_dim: int = 320,
    win_div: int = 22,
    sigma_mult: float = 0.48,
) -> np.ndarray:
    """Estimate uneven illumination on grayscale luminance at a configurable spatial scale."""
    h, w = lum.shape
    min_dim = min(h, w)
    if min_dim < 16:
        return np.full_like(lum, 255.0)
    scale = max(1, min_dim // target_dim)
    if scale > 1:
        sw, sh = max(8, w // scale), max(8, h // scale)
        if work_pil is not None:
            l_sm = np.asarray(
                work_pil.convert("L").resize((sw, sh), Image.Resampling.BILINEAR),
                dtype=np.float32,
            )
        else:
            sampled = lum[::scale, ::scale]
            l_sm = np.asarray(
                Image.fromarray(np.clip(sampled, 0, 255).astype(np.uint8), mode="L").resize(
                    (sw, sh), Image.Resampling.BILINEAR
                ),
                dtype=np.float32,
            )
        k = max(7, (min(sh, sw) // win_div) | 1)
        bg_sm = ndimage.gaussian_filter(
            ndimage.maximum_filter(l_sm, size=k), sigma=max(1.8, k * sigma_mult)
        )
        local_bg = np.asarray(
            Image.fromarray(np.clip(bg_sm, 0, 255).astype(np.uint8), mode="L").resize(
                (w, h), Image.Resampling.BILINEAR
            ),
            dtype=np.float32,
        )
    else:
        k = max(7, (min_dim // win_div) | 1)
        local_bg = ndimage.gaussian_filter(
            ndimage.maximum_filter(lum, size=k), sigma=max(1.8, k * sigma_mult)
        )
    return np.maximum(local_bg, 32.0)


def _filter_noise_components(
    darkness: np.ndarray,
    noise_suppression: int,
    preset: FilterPreset,
    tight_darkness: Optional[np.ndarray] = None,
) -> np.ndarray:
    """Suppress bleed-through ghost text, smudges, and isolated dust speckles via dual-threshold hysteresis."""
    if noise_suppression <= 0:
        return np.ones_like(darkness, dtype=bool)

    h, w = darkness.shape
    min_dim = min(h, w)
    win = max(15, (int(min_dim * 0.032) | 1))

    local_mean = ndimage.uniform_filter(darkness, size=win)
    local_sq = ndimage.uniform_filter(darkness * darkness, size=win)
    local_std = np.sqrt(np.maximum(local_sq - local_mean * local_mean, 0.0))

    ns = noise_suppression / 100.0
    if preset == "omnifix":
        soft_floor = 0.05 + 0.12 * ns
        core_floor = 0.16 + 0.20 * ns
        sauvola_k = 0.20 + 0.22 * ns
    elif preset == "bleed_through_killer":
        soft_floor = 0.06 + 0.14 * ns
        core_floor = 0.18 + 0.24 * ns
        sauvola_k = 0.22 + 0.24 * ns
    elif preset == "handwritten_bw":
        soft_floor = 0.05 + 0.11 * ns
        core_floor = 0.14 + 0.19 * ns
        sauvola_k = 0.18 + 0.20 * ns
    elif preset == "grayscale_doc":
        soft_floor = 0.03 + 0.08 * ns
        core_floor = 0.10 + 0.14 * ns
        sauvola_k = 0.12 + 0.14 * ns
    else:
        soft_floor = 0.04 + 0.11 * ns
        core_floor = 0.13 + 0.18 * ns
        sauvola_k = 0.16 + 0.18 * ns

    # In darkness space (0=paper, 1=ink), real strokes spike above local_mean + k*...
    # Sauvola adapted to darkness: higher local std reduces threshold needed; flat areas require high floor
    std_term = 1.0 - np.clip(local_std / 0.28, 0.0, 1.0)
    adaptive_soft = np.maximum(soft_floor, local_mean + sauvola_k * 0.45 * std_term)
    adaptive_core = np.maximum(core_floor, local_mean + sauvola_k * 0.85 * std_term)

    if preset == "omnifix" and tight_darkness is not None:
        # Require letter-scale stroke contrast so broad smudges/shadows/stains drop out completely
        stroke_sig = 0.65 * tight_darkness + 0.35 * darkness
        mask_soft = (
            (darkness >= adaptive_soft)
            & (tight_darkness >= soft_floor * 0.55)
            & (stroke_sig >= soft_floor * 0.85)
        )
        mask_core = (
            (darkness >= adaptive_core)
            & (tight_darkness >= core_floor * 0.55)
            & (stroke_sig >= core_floor * 0.82)
        )
    else:
        mask_soft = darkness >= adaptive_soft
        mask_core = darkness >= adaptive_core

    if not np.any(mask_soft):
        return np.zeros_like(darkness, dtype=bool)

    # Hysteresis: keep soft connected components only if they contain strong ink core pixels
    # AND exceed tiny dust speckle area unless crisp punctuation/dots near real strokes.
    labeled, num_features = ndimage.label(mask_soft)
    if num_features == 0:
        return np.zeros_like(darkness, dtype=bool)

    # Vectorized O(N) C reductions instead of per-label scipy.ndimage.sum/maximum (which stall on 100k+ labels)
    areas = np.bincount(labeled.ravel(), minlength=num_features + 1)[1:]

    has_core_lut = np.zeros(num_features + 1, dtype=bool)
    core_labs = labeled[mask_core]
    if core_labs.size:
        has_core_lut[core_labs] = True

    peak_thresh = min(0.85, core_floor + 0.22)
    has_peak_lut = np.zeros(num_features + 1, dtype=bool)
    peak_labs = labeled[darkness >= peak_thresh]
    if peak_labs.size:
        has_peak_lut[peak_labs] = True

    # Resolution-scaled minimum speckle area; preserve dark punctuation dots (high peak_darkness)
    min_speckle_area = max(2, int((min_dim / 900.0) ** 2 * (3 + 12 * ns)))

    if preset == "omnifix":
        min_letter_area = max(min_speckle_area * 2, int((min_dim / 650.0) ** 2 * 10))
        major_comp = has_core_lut[1:] & (areas >= min_letter_area)
        if np.any(major_comp):
            major_lut = np.zeros(num_features + 1, dtype=bool)
            major_lut[1:] = major_comp
            major_mask = major_lut[labeled]

            # Fast O(N) downsampled dilation (~2.5% page radius) so dots on i/j & periods stay crisp
            # while stray margin specks/dust far from text are discarded
            step = max(1, min_dim // 420)
            ch = (h + step - 1) // step
            cw = (w + step - 1) // step
            ys, xs = np.nonzero(major_mask)
            coarse = np.zeros((ch, cw), dtype=np.uint8)
            coarse[ys // step, xs // step] = 1
            dot_win = max(5, (min(ch, cw) // 22) | 1)
            coarse_dil = ndimage.maximum_filter(coarse, size=dot_win) > 0
            yi = np.minimum(np.arange(h) // step, ch - 1)[:, None]
            xi = np.minimum(np.arange(w) // step, cw - 1)[None, :]
            near_letter_mask = coarse_dil[yi, xi]

            has_near_lut = np.zeros(num_features + 1, dtype=bool)
            near_labs = labeled[near_letter_mask]
            if near_labs.size:
                has_near_lut[near_labs] = True

            keep_component = has_core_lut[1:] & (
                major_comp | ((areas >= min_speckle_area) & has_peak_lut[1:] & has_near_lut[1:])
            )
        else:
            keep_component = has_core_lut[1:] & (
                (areas >= min_speckle_area) | has_peak_lut[1:]
            )
    else:
        keep_component = has_core_lut[1:] & (
            (areas >= min_speckle_area) | has_peak_lut[1:]
        )

    lookup = np.zeros(num_features + 1, dtype=bool)
    lookup[1:] = keep_component
    kept = lookup[labeled]

    # Slightly dilate kept mask by 1px for soft anti-aliased stroke fringes
    if preset != "handwritten_bw":
        kept = ndimage.binary_dilation(kept, iterations=1) & (
            darkness >= soft_floor * 0.55
        )
    return kept


def enhance_document_image(
    image: Image.Image,
    settings: FilterSettings,
    preview_max_dim: int | None = None,
) -> Image.Image:
    """Apply handwritten-note enhancement and background noise removal to a PIL image."""
    if image.mode not in ("RGB", "RGBA"):
        work = image.convert("RGB")
    elif image.mode == "RGBA":
        # Composite onto white background
        bg = Image.new("RGB", image.size, (255, 255, 255))
        bg.paste(image, mask=image.split()[3])
        work = bg
    else:
        work = image

    if preview_max_dim and max(work.size) > preview_max_dim:
        work = work.copy()
        work.thumbnail((preview_max_dim, preview_max_dim), Image.Resampling.LANCZOS)

    if settings.preset == "none":
        return work

    rgb = np.asarray(work, dtype=np.float32)
    lum = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]

    use_color = settings.preserve_color and settings.preset in (
        "omnifix",
        "handwritten_clean",
        "magic_boost",
    )

    if use_color:
        bg_rgb = _estimate_local_background_rgb(rgb, work_pil=work)
        local_bg = 0.299 * bg_rgb[..., 0] + 0.587 * bg_rgb[..., 1] + 0.114 * bg_rgb[..., 2]
    else:
        bg_rgb = None
        local_bg = _estimate_local_lum_bg(lum, work_pil=work, target_dim=320, win_div=22, sigma_mult=0.48)

    wb = settings.white_balance / 100.0
    # Blend global white point (255) and local paper background by white_balance
    eff_bg = wb * local_bg + (1.0 - wb) * np.maximum(local_bg, 235.0)
    eff_bg = np.maximum(eff_bg, 24.0)

    # Normalized luminance: 1.0 = paper white, 0.0 = solid ink
    norm_lum = np.clip(lum / eff_bg, 0.0, 1.0)
    darkness = 1.0 - norm_lum

    tight_darkness = None
    if settings.preset == "omnifix":
        tight_bg = _estimate_local_lum_bg(lum, work_pil=work, target_dim=440, win_div=38, sigma_mult=0.32)
        tight_eff = wb * tight_bg + (1.0 - wb) * np.maximum(tight_bg, 235.0)
        tight_darkness = 1.0 - np.clip(lum / np.maximum(tight_eff, 24.0), 0.0, 1.0)
        darkness = np.maximum(darkness * 0.35 + tight_darkness * 0.65, np.minimum(darkness, tight_darkness))

    if settings.remove_lines:
        darkness = _suppress_ruled_lines(darkness)

    # Filter out faint bleed-through, unwanted background text, smudges, and dust speckles
    kept_mask = _filter_noise_components(
        darkness,
        noise_suppression=settings.noise_suppression,
        preset=settings.preset,
        tight_darkness=tight_darkness,
    )

    # Suppress paper background cleanly to zero darkness
    ns = settings.noise_suppression / 100.0
    paper_cut = 0.02 + 0.10 * ns
    clean_darkness = np.where(kept_mask, np.maximum(0.0, darkness - paper_cut * 0.45), 0.0)

    # Contrast and ink strengthening curve
    c_factor = 0.8 + (settings.contrast / 100.0) * 1.85
    ink_boost = 0.75 + (settings.ink_darkness / 100.0) * 1.15
    alpha = np.clip(clean_darkness * c_factor * ink_boost, 0.0, 1.0)

    if settings.preset in ("handwritten_bw", "bleed_through_killer", "omnifix"):
        # S-curve for crisp high-contrast letter restoration while keeping clean anti-aliased edges
        gamma = 1.35 if settings.preset == "bleed_through_killer" else 1.28 if settings.preset == "omnifix" else 1.2
        gain = 1.18 if settings.preset == "omnifix" else 1.12
        floor = 0.03 if settings.preset == "omnifix" else 0.04
        alpha = np.where(alpha > floor, np.clip(alpha ** (1.0 / gamma) * gain, 0.0, 1.0), 0.0)

    if use_color:
        eff_bg_rgb = wb * bg_rgb + (1.0 - wb) * np.maximum(bg_rgb, 235.0)
        norm_rgb = np.clip(rgb / np.maximum(eff_bg_rgb, 24.0), 0.0, 1.0)

        # Boost ink saturation & darken strokes proportionally to ink_darkness
        mean_rgb = np.mean(norm_rgb, axis=-1, keepdims=True)
        sat_boost = 1.35 if settings.preset == "magic_boost" else 1.22
        vivid_rgb = np.clip(mean_rgb + (norm_rgb - mean_rgb) * sat_boost, 0.0, 1.0)
        ink_darken = np.clip(1.0 - (settings.ink_darkness - 50) / 140.0, 0.45, 1.2)
        ink_rgb = np.clip(vivid_rgb ** (1.0 / max(0.35, ink_darken)), 0.0, 1.0) * 255.0

        a3 = alpha[..., None]
        # Blend crisp white paper with enriched ink color
        out = 255.0 * (1.0 - a3) + ink_rgb * a3
    else:
        gray = (1.0 - alpha) * 255.0
        out = np.stack([gray, gray, gray], axis=-1)

    out_u8 = np.clip(out, 0, 255).astype(np.uint8)
    result = Image.fromarray(out_u8, mode="RGB")
    if settings.sharpness > 0:
        pct = max(5, int(round((settings.sharpness / 100.0) * 95)))
        result = result.filter(ImageFilter.UnsharpMask(radius=0.9, percent=pct, threshold=2))
    return result
