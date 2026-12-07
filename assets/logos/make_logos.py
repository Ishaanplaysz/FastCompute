#!/usr/bin/env python3
"""Build the FastCompute logo assets in this folder from the two source images.

Usage:
    python make_logos.py [LOGO1_PNG LOGO2_PNG]

Logo 1 supplies the F mark; Logo 2 supplies the full logo (F mark plus the
"FastCompute" word). Both are light-grey AI mockups (logo on a light card with
drop shadows and glows), 600x896, fully opaque. They are only read, never
changed. Every asset in this folder except README.txt and this script is
(re)written, then checked; the script prints a report and exits with status 1
if any check fails.

Requires Python 3.9+, Pillow, numpy and scipy.
"""

import os
import struct
import sys
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage as ndi
from scipy.optimize import minimize
from scipy.spatial import ConvexHull

HERE = os.path.dirname(os.path.abspath(__file__))
# The owner's two uploaded logo images: pass their paths as arguments, or put them in this folder
# (or set FASTCOMPUTE_LOGO_SOURCES to the folder that has them).
ATTACHMENTS = os.environ.get("FASTCOMPUTE_LOGO_SOURCES", HERE)
SRC_LOGO1 = os.path.join(ATTACHMENTS, "21d19260-fef7-4962-a218-5d815bd9906c-row-1-column-1.png")
SRC_LOGO2 = os.path.join(ATTACHMENTS, "56133434-db01-4701-b469-27da99ef0dcf-row-1-column-2.png")

DARK = np.array([0x0D, 0x11, 0x17], float)        # app background #0D1117
TEXT_LIGHT = np.array([0xE6, 0xED, 0xF3], float)  # word colour on dark #E6EDF3
WHITE = np.array([255.0, 255.0, 255.0])
EIGHT = np.ones((3, 3), bool)

# Matting thresholds, 8-bit units. chroma = max(R,G,B) - min(R,G,B); L = mean(R,G,B).
INK_CHROMA = 90          # bright-blue mark pixels (mark interiors measure 101-219)
INK_DARK_L = 150         # navy word pixels: L <= 150 ...
INK_DARK_CHROMA = 25     # ... and chroma >= 25 (card, glows and shadows are grey)
MIN_INK_COMPONENT = 40   # ignore ink specks smaller than this (px)
HIGHLIGHT_CHROMA = 40    # enclosed light-cyan highlight: chroma >= 40 ...
HIGHLIGHT_L = 150        # ... L >= 150 ...
HIGHLIGHT_B_MINUS_R = 50 # ... and B - R >= 50 (the card is neutral, B - R ~ -5..5)
SEED_CHROMA = 9          # grey pixels count as background (card, glow, drop shadow)
BAND_PX = 2              # alpha is solved only within 2 px of the ink
SMOOTH_SIGMA = 1.5       # px; local background / ink colour estimates
ALPHA_LO, ALPHA_HI = 0.03, 0.97  # noise floor and ceiling of the solved alpha
EDGE_LUMA_TOL = 3        # edge colours stay within 3 luma of the nearest interior pixel
EDGE_GAIN = 1.6          # alpha contrast after an upscale (keeps the 0.5 contour)
ALPHA_FLOOR = 2          # 8-bit alpha <= 2 becomes 0

MARK_SIZE, MARK_MARGIN = 1024, 32
MARK_SMALL = (256, 128, 64, 32)
WORD_WIDTH, WORD_PAD = 1200, 24
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
ICO_TIGHT = {16: 0, 24: 1, 32: 1}          # margin (px) of the hand-fitted frames
ICO_SHARPEN = {16: 0.45, 24: 0.35, 32: 0.3}
WIZARD_LARGE = ((164, 314, "wizard-large.bmp"), (328, 628, "wizard-large-2x.bmp"))
WIZARD_SMALL = ((55, "wizard-small.bmp"), (110, "wizard-small-2x.bmp"))
MIN_WIZARD_CAP_PX = 9    # below this cap height the word is left off the wizard image
DENSITIES = (("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192))
FOREGROUND = 432                  # 108 dp at xxxhdpi
SAFE_RADIUS = 132                 # 66 dp safe-zone circle, radius in px at 432
FOREGROUND_RADIUS = 126           # the mark's enclosing circle is scaled to this
LOGO_WORDMARK_WIDTH = 900


# ----------------------------------------------------------------------------
# small helpers

def smoothstep(e0, e1, x):
    t = np.clip((np.asarray(x, float) - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def bbox(mask):
    """(x0, y0, x1, y1) of True pixels, exclusive end; None if empty."""
    ys = np.flatnonzero(mask.any(axis=1))
    xs = np.flatnonzero(mask.any(axis=0))
    if len(ys) == 0:
        return None
    return int(xs[0]), int(ys[0]), int(xs[-1]) + 1, int(ys[-1]) + 1


def drop_small(mask, min_px):
    lab, n = ndi.label(mask, structure=EIGHT)
    if n == 0:
        return mask
    sizes = ndi.sum(mask, lab, index=np.arange(1, n + 1))
    return np.isin(lab, np.flatnonzero(sizes >= min_px) + 1)


def bleed(colour, visible):
    """Give invisible pixels the colour of the nearest visible one, so tools that
    resample without premultiplying do not pull grey or black into the edges."""
    if visible.all() or not visible.any():
        return colour
    idx = ndi.distance_transform_edt(~visible, return_distances=False, return_indices=True)
    return colour[idx[0], idx[1]]


def masked_smooth(rgb, mask, sigma):
    """Gaussian-weighted mean colour of the masked pixels around every pixel."""
    m = mask.astype(float)
    wsum = ndi.gaussian_filter(m, sigma)
    out = np.empty_like(rgb)
    for k in range(3):
        out[..., k] = ndi.gaussian_filter(rgb[..., k] * m, sigma)
    good = wsum > 1e-4
    out[good] /= wsum[good][:, None]
    if (~good).any():
        idx = ndi.distance_transform_edt(~mask, return_distances=False, return_indices=True)
        out[~good] = rgb[idx[0], idx[1]][~good]
    return out


def unpremultiply(prem, alpha, fill=None):
    colour = np.zeros_like(prem) if fill is None else fill.copy()
    vis = alpha > 1e-6
    colour[vis] = prem[vis] / alpha[vis][:, None]
    return np.clip(colour, 0.0, 255.0)


def luma(rgb):
    return rgb @ np.array([0.2126, 0.7152, 0.0722])


class Cut:
    """Straight (not premultiplied) colour 0..255 plus alpha 0..1, float64."""

    def __init__(self, colour, alpha):
        self.colour = colour
        self.alpha = alpha

    @property
    def w(self):
        return self.alpha.shape[1]

    @property
    def h(self):
        return self.alpha.shape[0]

    @staticmethod
    def blank(w, h):
        return Cut(np.zeros((h, w, 3)), np.zeros((h, w)))

    @staticmethod
    def solid(alpha, colour):
        h, w = alpha.shape
        return Cut(np.broadcast_to(colour, (h, w, 3)).astype(float), alpha.astype(float))

    @staticmethod
    def from_image(im):
        arr = np.asarray(im.convert("RGBA"), float)
        return Cut(arr[..., :3].copy(), arr[..., 3] / 255.0)

    def crop(self, box):
        x0, y0, x1, y1 = box
        return Cut(self.colour[y0:y1, x0:x1].copy(), self.alpha[y0:y1, x0:x1].copy())

    def tight(self):
        return self.crop(bbox(self.alpha > 0))

    def masked(self, mask):
        return Cut(self.colour.copy(), self.alpha * mask)

    def to_image(self):
        a8 = np.rint(np.clip(self.alpha, 0.0, 1.0) * 255.0)
        a8[a8 <= ALPHA_FLOOR] = 0
        colour = bleed(np.clip(self.colour, 0.0, 255.0), a8 > 0)
        return Image.fromarray(np.dstack([np.rint(colour), a8]).astype(np.uint8), "RGBA")

    def flatten(self, bg):
        a = np.clip(self.alpha, 0.0, 1.0)[..., None]
        rgb = self.colour * a + bg * (1.0 - a)
        return Image.fromarray(np.rint(np.clip(rgb, 0, 255)).astype(np.uint8), "RGB")


def resize(cut, w, h, edge_gain=True):
    """Resize in premultiplied float space. Upscales use LANCZOS, then the alpha
    ramp is steepened around 0.5 so edges stay crisp but smooth (this also
    removes LANCZOS ripples). Downscales use an area average (BOX), which gives
    exact coverage anti-aliasing and no ringing specks around the shape."""
    if (w, h) == (cut.w, cut.h):
        return Cut(cut.colour.copy(), cut.alpha.copy())
    up = w > cut.w * 1.2
    flt = Image.Resampling.LANCZOS if up else Image.Resampling.BOX
    planes = [cut.colour[..., k] * cut.alpha for k in range(3)] + [cut.alpha]
    out = []
    for p in planes:
        im = Image.fromarray(p.astype(np.float32))  # mode "F"
        out.append(np.asarray(im.resize((w, h), flt), dtype=float))
    a = np.clip(out[3], 0.0, 1.0)
    prem = np.minimum(np.clip(np.stack(out[:3], axis=-1), 0.0, None), 255.0 * a[..., None])
    colour = bleed(unpremultiply(prem, a), a > 1e-6)
    if edge_gain and up:
        a = np.clip((a - 0.5) * EDGE_GAIN + 0.5, 0.0, 1.0)
    return Cut(colour, a)


def fit(cut, box_w, box_h):
    s = min(box_w / cut.w, box_h / cut.h)
    return max(1, int(round(cut.w * s))), max(1, int(round(cut.h * s)))


def over(dst, src, x, y):
    """Composite src over dst with src's top-left corner at integer (x, y)."""
    out = Cut(dst.colour.copy(), dst.alpha.copy())
    x0, y0 = max(x, 0), max(y, 0)
    x1, y1 = min(x + src.w, dst.w), min(y + src.h, dst.h)
    if x0 >= x1 or y0 >= y1:
        return out
    s = src.crop((x0 - x, y0 - y, x1 - x, y1 - y))
    sa = s.alpha[..., None]
    da = out.alpha[y0:y1, x0:x1]
    prem = s.colour * sa + out.colour[y0:y1, x0:x1] * da[..., None] * (1.0 - sa)
    a = s.alpha + da * (1.0 - s.alpha)
    out.colour[y0:y1, x0:x1] = unpremultiply(prem, a, fill=s.colour)
    out.alpha[y0:y1, x0:x1] = a
    return out


def place(canvas, cut, cx, cy, w, h):
    """Resize cut to w x h and centre it on (cx, cy). Returns (canvas, box)."""
    r = resize(cut, w, h)
    x, y = int(round(cx - w / 2.0)), int(round(cy - h / 2.0))
    return over(canvas, r, x, y), (x, y, x + w, y + h)


def place_anchor(canvas, cut, scale, anchor_src, anchor_dst):
    """Resize cut by scale and put source point anchor_src at canvas point anchor_dst."""
    w, h = max(1, int(round(cut.w * scale))), max(1, int(round(cut.h * scale)))
    sx, sy = w / cut.w, h / cut.h
    x = int(round(anchor_dst[0] - anchor_src[0] * sx))
    y = int(round(anchor_dst[1] - anchor_src[1] * sy))
    return over(canvas, resize(cut, w, h), x, y), (x, y, x + w, y + h)


def sharpen(cut, amount, sigma=0.6):
    """Mild unsharp mask on premultiplied colour and alpha (small icon frames)."""
    def us(x):
        return x + amount * (x - ndi.gaussian_filter(x, sigma))
    a = np.clip(us(cut.alpha), 0.0, 1.0)
    prem = np.stack([us(cut.colour[..., k] * cut.alpha) for k in range(3)], axis=-1)
    prem = np.minimum(np.clip(prem, 0.0, None), 255.0 * a[..., None])
    return Cut(bleed(unpremultiply(prem, a), a > 1e-6), a)


def enclosing_circle(alpha):
    """Smallest circle (centre, radius) containing every visible pixel square."""
    ys, xs = np.nonzero(alpha > 0)
    pts = np.column_stack([xs + 0.5, ys + 0.5]).astype(float)
    if len(pts) > 3:
        pts = pts[ConvexHull(pts).vertices]

    def radius(c):
        return float(np.sqrt(((pts - c) ** 2).sum(axis=1)).max())

    res = minimize(radius, pts.mean(axis=0), method="Nelder-Mead",
                   options={"xatol": 1e-3, "fatol": 1e-3, "maxiter": 2000})
    return res.x, radius(res.x) + np.sqrt(0.5)


def shape_cut(size, kind, inset, colour, radius_frac=0.22, ss=8):
    """Anti-aliased filled round-rect or circle (8x supersampled, box-filtered)."""
    big = size * ss
    lo = int(round(inset * ss))
    hi = big - lo
    m = Image.new("L", (big, big), 0)
    d = ImageDraw.Draw(m)
    if kind == "roundrect":
        d.rounded_rectangle([lo, lo, hi - 1, hi - 1], radius=int(round(radius_frac * (hi - lo))), fill=255)
    else:
        d.ellipse([lo, lo, hi - 1, hi - 1], fill=255)
    a = np.asarray(m.resize((size, size), Image.Resampling.BOX), float) / 255.0
    return Cut.solid(a, colour)


# ----------------------------------------------------------------------------
# matting

def load_rgb(path):
    with Image.open(path) as im:
        arr = np.asarray(im.convert("RGBA"), float)
    if arr[..., 3].min() < 255:
        print("warning: %s has transparent pixels; they are read as their RGB values" % path)
    return arr[..., :3]


def matte(rgb):
    """Pull the logo off the light card.

    ink      = clearly logo pixels (bright blue, or dark navy);
    interior = ink eroded by 1 px, taken as fully opaque with its own colour;
    seeds    = grey pixels (card, white glow, drop shadows) = background.
    Near the ink, every pixel C is modelled as alpha*F + (1-alpha)*B, with F the
    local ink colour and B the local background colour (Gaussian-weighted means
    of interior / seed pixels), and alpha = (C-B).(F-B) / |F-B|^2. Because B is
    measured locally, the drop shadow and the white glow both come out
    transparent and pixels lighter than the background (halos) get alpha 0.
    Colours are un-premultiplied against B; where alpha is small they are taken
    from the nearby ink instead, and an edge pixel's luma is kept within
    EDGE_LUMA_TOL of the nearest interior pixel, so edges carry the mark's own
    colours (no light rim on dark backgrounds, no dark rim on light ones).
    Faint specks (alpha components that never reach 0.5) are dropped.
    """
    L = rgb.mean(axis=2)
    chroma = rgb.max(axis=2) - rgb.min(axis=2)
    ink = (chroma >= INK_CHROMA) | ((L <= INK_DARK_L) & (chroma >= INK_DARK_CHROMA))
    ink = drop_small(ink, MIN_INK_COMPONENT)
    if not ink.any():
        raise SystemExit("no logo pixels found")
    # Light-cyan highlight streaks inside the mark (bluer than the card, so not
    # see-through gaps) are part of the logo: count them as ink when enclosed.
    shape = ndi.binary_fill_holes(ndi.binary_closing(ink, EIGHT, iterations=3))
    core = ndi.binary_erosion(shape, EIGHT)
    highlight = (core & ~ink & (chroma >= HIGHLIGHT_CHROMA) & (L >= HIGHLIGHT_L)
                 & (rgb[..., 2] - rgb[..., 0] >= HIGHLIGHT_B_MINUS_R))
    ink |= highlight
    interior = ndi.binary_erosion(ink, EIGHT)
    near = ndi.binary_dilation(ink, EIGHT, iterations=BAND_PX)
    seeds = (chroma <= SEED_CHROMA) & ~ink
    bg = masked_smooth(rgb, seeds, SMOOTH_SIGMA)
    fg = masked_smooth(rgb, interior, SMOOTH_SIGMA)
    d = fg - bg
    a = ((rgb - bg) * d).sum(axis=2) / np.maximum((d * d).sum(axis=2), 1.0)
    a = np.clip((a - ALPHA_LO) / (ALPHA_HI - ALPHA_LO), 0.0, 1.0)
    a[~near] = 0.0
    a[interior] = 1.0
    lab, n = ndi.label(a > 0, structure=EIGHT)
    peak = ndi.maximum(a, lab, index=np.arange(1, n + 1))
    specks = np.isin(lab, np.flatnonzero(np.asarray(peak) < 0.5) + 1)
    a[specks] = 0.0
    with np.errstate(divide="ignore", invalid="ignore"):
        unpre = bg + (rgb - bg) / a[..., None]
    unpre = np.clip(np.nan_to_num(unpre, nan=0.0, posinf=255.0, neginf=0.0), 0.0, 255.0)
    w = smoothstep(0.25, 0.75, a)[..., None]
    colour = w * unpre + (1.0 - w) * fg
    idx = ndi.distance_transform_edt(~interior, return_distances=False, return_indices=True)
    ref = rgb[idx[0], idx[1]]
    dl = luma(colour) - luma(ref)
    k = np.where(np.abs(dl) > EDGE_LUMA_TOL, EDGE_LUMA_TOL / np.maximum(np.abs(dl), 1e-9), 1.0)[..., None]
    colour = ref + (colour - ref) * k
    colour[interior] = rgb[interior]
    stats = {
        "ink_px": int(ink.sum()), "highlight_px": int(highlight.sum()), "interior_px": int(interior.sum()),
        "edge_px": int(((a > 0) & (a < 1)).sum()), "seed_px_near": int((seeds & near).sum()),
        "specks_removed": int(specks.sum()),
        "edge_px_luma_clamped": int(((np.abs(dl) > EDGE_LUMA_TOL) & (a > 0) & ~interior).sum()),
    }
    return Cut(colour, a), stats


def matte_logo(rgb):
    """Matte the logo inside a region of interest around the ink; tight crop."""
    L = rgb.mean(axis=2)
    chroma = rgb.max(axis=2) - rgb.min(axis=2)
    ink = drop_small((chroma >= INK_CHROMA) | ((L <= INK_DARK_L) & (chroma >= INK_DARK_CHROMA)),
                     MIN_INK_COMPONENT)
    x0, y0, x1, y1 = bbox(ink)
    pad = 24
    roi = (max(x0 - pad, 0), max(y0 - pad, 0), min(x1 + pad, rgb.shape[1]), min(y1 + pad, rgb.shape[0]))
    cut, stats = matte(rgb[roi[1]:roi[3], roi[0]:roi[2]])
    tb = bbox(cut.alpha > 0)
    stats["roi"] = roi
    stats["logo_box_in_source"] = (roi[0] + tb[0], roi[1] + tb[1], roi[0] + tb[2], roi[1] + tb[3])
    return cut.crop(tb), stats


def split_text(cut):
    """Mask of the word's components (navy) as opposed to the blue mark."""
    lab, n = ndi.label(cut.alpha > 0, structure=EIGHT)
    text = np.zeros(cut.alpha.shape, bool)
    kinds = []
    for i in range(1, n + 1):
        comp = lab == i
        solid = comp & (cut.alpha >= 0.99)
        c = cut.colour[solid if solid.any() else comp]
        chroma = float((c.max(axis=1) - c.min(axis=1)).mean())
        is_text = chroma < INK_CHROMA
        kinds.append(("text" if is_text else "mark", int(comp.sum()), round(chroma, 1)))
        if is_text:
            text |= comp
    return text, kinds


def recolour_text(cut, text):
    """Navy word pixels -> #E6EDF3 (weight by chroma/lightness, alpha kept)."""
    c = cut.colour
    L = c.mean(axis=2)
    chroma = c.max(axis=2) - c.min(axis=2)
    navy = (1.0 - smoothstep(80, 100, chroma)) * (1.0 - smoothstep(140, 170, L)) * text
    out = c * (1.0 - navy[..., None]) + TEXT_LIGHT * navy[..., None]
    return Cut(out, cut.alpha.copy()), navy


# ----------------------------------------------------------------------------
# outputs

def out_path(*parts):
    p = os.path.join(HERE, *parts)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    return p


def write_text(path, text):
    """UTF-8 without BOM, CRLF line endings."""
    with open(path, "w", encoding="utf-8", newline="\r\n") as f:
        f.write(text)


ADAPTIVE_XML = """<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>
"""

BACKGROUND_XML = """<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#0D1117</color>
</resources>
"""


def build(src1, src2):
    info = {}
    mark_src, info["logo1"] = matte_logo(load_rgb(src1))
    word_src, info["logo2"] = matte_logo(load_rgb(src2))
    text_mask, info["logo2_components"] = split_text(word_src)
    word_dark_src, navy = recolour_text(word_src, text_mask)
    info["navy_weight_min_on_text"] = float(navy[text_mask & (word_src.alpha >= 0.5)].min())
    info["mark_src_size"] = (mark_src.w, mark_src.h)
    info["word_src_size"] = (word_src.w, word_src.h)

    # 1. mark.png (1024 master) and 2. mark-N.png (downscaled from mark.png)
    w, h = fit(mark_src, MARK_SIZE - 2 * MARK_MARGIN, MARK_SIZE - 2 * MARK_MARGIN)
    master, box = place(Cut.blank(MARK_SIZE, MARK_SIZE), mark_src, MARK_SIZE / 2, MARK_SIZE / 2, w, h)
    info["mark_box"] = box
    info["mark_scale"] = w / mark_src.w
    master.to_image().save(out_path("mark.png"))
    mark8 = Cut.from_image(Image.open(out_path("mark.png")))
    for s in MARK_SMALL:
        resize(mark8, s, s).to_image().save(out_path("mark-%d.png" % s))
    mark_hi = mark8.tight()  # tight 8-bit master used for every other render

    # 3. wordmarks (identical geometry and alpha; only the word colour differs)
    ww = WORD_WIDTH - 2 * WORD_PAD
    wh = int(round(word_src.h * ww / word_src.w))
    canvas = Cut.blank(WORD_WIDTH, wh + 2 * WORD_PAD)
    word_light, wbox = place(canvas, word_src, WORD_WIDTH / 2, canvas.h / 2, ww, wh)
    word_dark, _ = place(canvas, word_dark_src, WORD_WIDTH / 2, canvas.h / 2, ww, wh)
    word_dark.alpha = word_light.alpha.copy()
    info["word_box"] = wbox
    word_light.to_image().save(out_path("wordmark-light.png"))
    word_dark_img = word_dark.to_image()
    word_dark_img.save(out_path("wordmark-dark.png"))

    # 4. fastcompute.ico
    frames = {}
    for s in ICO_SIZES:
        if s in ICO_TIGHT:
            m = ICO_TIGHT[s]
            fw, fh = fit(mark_hi, s - 2 * m, s - 2 * m)
            frame, _ = place(Cut.blank(s, s), mark_hi, s / 2, s / 2, fw, fh)
            frame = sharpen(frame, ICO_SHARPEN[s])
        else:
            frame = resize(mark8, s, s)
        frames[s] = frame.to_image()
    frames[256].save(out_path("fastcompute.ico"), format="ICO", sizes=[(s, s) for s in ICO_SIZES],
                     append_images=[frames[s] for s in ICO_SIZES if s != 256])

    # 5. Inno Setup wizard images (24-bit BMP)
    text_cut = word_dark_src.masked(text_mask).tight()
    f_cols = bbox(text_cut.alpha[:, : max(1, text_cut.w // 12)] > 0.5)  # the "F" glyph
    cap_frac = (f_cols[3] - f_cols[1]) / text_cut.w if f_cols else 0.0
    info["wizard"] = {}
    for W, H, name in WIZARD_LARGE:
        canvas = Cut.blank(W, H)
        side = int(round(W * 0.64))
        mw, mh = fit(mark_hi, side, side)
        canvas, mbox = place(canvas, mark_hi, W / 2, H * 0.25, mw, mh)
        tw = int(round(W * 0.84))
        th = int(round(text_cut.h * tw / text_cut.w))
        cap = cap_frac * tw
        tbox = None
        if cap >= MIN_WIZARD_CAP_PX:
            ty = mbox[3] + int(round(W * 0.08))
            canvas, tbox = place(canvas, text_cut, W / 2, ty + th / 2, tw, th)
        canvas.flatten(DARK).save(out_path(name), format="BMP")
        info["wizard"][name] = {"mark_box": mbox, "text_box": tbox, "cap_height_px": round(cap, 1)}
    for S, name in WIZARD_SMALL:
        m = int(round(S * 0.06))
        mw, mh = fit(mark_hi, S - 2 * m, S - 2 * m)
        canvas, mbox = place(Cut.blank(S, S), mark_hi, S / 2, S / 2, mw, mh)
        canvas.flatten(WHITE).save(out_path(name), format="BMP")
        info["wizard"][name] = {"mark_box": mbox}

    # 6. Android resources
    centre, radius = enclosing_circle(mark_hi.alpha)
    info["mark_circle"] = (round(float(centre[0]), 2), round(float(centre[1]), 2), round(float(radius), 2))
    res = ("android", "res")
    info["android"] = {}
    for dens, s in DENSITIES:
        inset = s / 48.0  # 1 dp
        sq = shape_cut(s, "roundrect", inset, DARK)
        mw, mh = fit(mark_hi, 0.60 * s, 0.60 * s)
        sq, _ = place(sq, mark_hi, s / 2, s / 2, mw, mh)
        sq.to_image().save(out_path(*res, "mipmap-" + dens, "ic_launcher.png"))
        rd = shape_cut(s, "circle", inset, DARK)
        r_target = 0.80 * (s / 2.0 - inset)
        rd, _ = place_anchor(rd, mark_hi, r_target / radius, centre, (s / 2.0, s / 2.0))
        rd.to_image().save(out_path(*res, "mipmap-" + dens, "ic_launcher_round.png"))
    fg, fbox = place_anchor(Cut.blank(FOREGROUND, FOREGROUND), mark_hi, FOREGROUND_RADIUS / radius,
                            centre, (FOREGROUND / 2.0, FOREGROUND / 2.0))
    info["android"]["foreground_box"] = fbox
    fg.to_image().save(out_path(*res, "drawable-nodpi", "ic_launcher_foreground.png"))
    lw = LOGO_WORDMARK_WIDTH
    lh = int(round(word_dark_img.height * lw / word_dark_img.width))
    resize(Cut.from_image(word_dark_img), lw, lh).to_image().save(
        out_path(*res, "drawable-nodpi", "logo_wordmark.png"))
    write_text(out_path(*res, "values", "ic_launcher_background.xml"), BACKGROUND_XML)
    write_text(out_path(*res, "mipmap-anydpi-v26", "ic_launcher.xml"), ADAPTIVE_XML)
    write_text(out_path(*res, "mipmap-anydpi-v26", "ic_launcher_round.xml"), ADAPTIVE_XML)

    # 7. review sheet
    make_preview(frames, info)
    return info, frames


# ----------------------------------------------------------------------------
# review sheet

def make_preview(frames, info):
    W, H = 1600, 1000
    tile_rgb = (48, 54, 61)  # #30363D, so the #0D1117 icon shapes stay visible
    sheet = Image.new("RGB", (W, H), tuple(int(v) for v in DARK))
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.load_default(size=13)
    title = ImageFont.load_default(size=16)
    fg_txt, ink_txt = (230, 237, 243), (36, 41, 47)

    def label(x, y, text, fill=fg_txt, f=font):
        draw.text((x, y), text, fill=fill, font=f)

    def on(bg, im):
        """Flatten an RGBA image onto a solid colour."""
        return Cut.from_image(im).flatten(np.asarray(bg, float))

    label(24, 12, "FastCompute logo assets - review sheet from make_logos.py (page colour #0D1117)", f=title)

    # row 1: mark, ico zooms, xxxhdpi launcher icons
    mark = Image.open(out_path("mark.png"))
    sheet.paste(on(DARK, resize(Cut.from_image(mark), 256, 256).to_image()), (24, 44))
    label(24, 304, "mark.png (1024x1024) shown at 256")

    x0 = 300
    sheet.paste(on(DARK, frames[32]).resize((128, 128), Image.Resampling.NEAREST), (x0, 44))
    sheet.paste(on(DARK, frames[32]), (x0 + 142, 44 + 48))
    label(x0, 176, "ico 32: 4x nearest | real")
    sheet.paste(on(DARK, frames[16]).resize((64, 64), Image.Resampling.NEAREST), (x0, 200))
    sheet.paste(on(DARK, frames[16]), (x0 + 78, 200 + 24))
    label(x0, 268, "ico 16: 4x nearest | real")
    fx = x0
    for s in (16, 24, 32, 48, 64):
        sheet.paste(on(DARK, frames[s]), (fx, 292 + 64 - s))
        fx += s + 8
    label(x0, 360, "ico frames 16-64, real size")

    ax = 560
    for i, name in enumerate(("ic_launcher.png", "ic_launcher_round.png")):
        icon = Image.open(out_path("android", "res", "mipmap-xxxhdpi", name))
        sheet.paste(on(tile_rgb, icon), (ax + i * 212, 44))
        label(ax + i * 212, 240, "xxxhdpi/" + name)
    label(ax, 256, "(legacy icons, shown on #30363D)")

    # row 2: wordmark-dark, adaptive icon simulation, legacy densities
    word = Image.open(out_path("wordmark-dark.png"))
    ww = 520
    wh = int(round(word.height * ww / word.width))
    sheet.paste(on(DARK, word.resize((ww, wh), Image.Resampling.LANCZOS)), (24, 392))
    label(24, 392 + wh + 6, "wordmark-dark.png (%dx%d) shown at %d wide" % (word.width, word.height, ww))

    fg = Cut.from_image(Image.open(out_path("android", "res", "drawable-nodpi", "ic_launcher_foreground.png")))
    full = np.asarray(fg.flatten(DARK), float)
    inner = Image.fromarray(full[72:360, 72:360].astype(np.uint8)).resize((160, 160), Image.Resampling.LANCZOS)
    for j, kind in enumerate(("circle", "roundrect")):
        mask = shape_cut(160, kind, 0, DARK, radius_frac=0.25)
        tile = Image.new("RGB", (160, 160), tile_rgb)
        tile.paste(inner, (0, 0), Image.fromarray(np.rint(mask.alpha * 255).astype(np.uint8), "L"))
        sheet.paste(tile, (580 + j * 180, 392))
    label(580, 558, "adaptive icon simulated: foreground on #0D1117,")
    label(580, 574, "inner 72 dp with circle / rounded-square masks")

    lx = 580
    for dens, s in DENSITIES[:4]:
        icon = Image.open(out_path("android", "res", "mipmap-" + dens, "ic_launcher.png"))
        sheet.paste(on(tile_rgb, icon), (lx, 604 + 144 - s))
        lx += s + 10
    label(580, 754, "ic_launcher mdpi / hdpi / xhdpi / xxhdpi, real size")

    # column 4: installer wizard images at 1:1
    wl1 = Image.open(out_path("wizard-large.bmp")).convert("RGB")
    wl2 = Image.open(out_path("wizard-large-2x.bmp")).convert("RGB")
    draw.rectangle([1049, 43, 1050 + 164, 44 + 314], outline=tile_rgb)
    draw.rectangle([1239, 43, 1240 + 328, 44 + 628], outline=tile_rgb)
    sheet.paste(wl1, (1050, 44))
    label(1050, 364, "wizard-large.bmp")
    label(1050, 380, "164x314 at 1:1")
    sheet.paste(wl2, (1240, 44))
    label(1240, 678, "wizard-large-2x.bmp 328x628 at 1:1")

    # strip on white
    top = 790
    draw.rectangle([0, top, W, H], fill=(255, 255, 255))
    label(24, top + 8, "On white", fill=ink_txt, f=title)
    wl = Image.open(out_path("wordmark-light.png"))
    lw = int(round(wl.width * 150 / wl.height))
    sheet.paste(on(WHITE, wl.resize((lw, 150), Image.Resampling.LANCZOS)), (24, top + 30))
    label(24, top + 184, "wordmark-light.png", fill=ink_txt)
    sx = 24 + lw + 40
    ws1 = Image.open(out_path("wizard-small.bmp")).convert("RGB")
    ws2 = Image.open(out_path("wizard-small-2x.bmp")).convert("RGB")
    draw.rectangle([sx - 1, top + 29 + 55, sx + 55, top + 30 + 110], outline=(208, 215, 222))
    draw.rectangle([sx + 74, top + 29, sx + 75 + 110, top + 30 + 110], outline=(208, 215, 222))
    sheet.paste(ws1, (sx, top + 30 + 55))
    sheet.paste(ws2, (sx + 75, top + 30))
    label(sx, top + 150, "wizard-small.bmp 55 | wizard-small-2x.bmp 110", fill=ink_txt)
    mx = sx + 320
    sheet.paste(on(WHITE, Image.open(out_path("mark-128.png"))), (mx, top + 24))
    sheet.paste(on(WHITE, frames[32]), (mx + 142, top + 24 + 48))
    sheet.paste(on(WHITE, frames[16]), (mx + 186, top + 24 + 56))
    label(mx, top + 158, "mark-128.png, ico 32 and 16 on white", fill=ink_txt)
    sheet.save(out_path("preview.png"))


# ----------------------------------------------------------------------------
# verification

def fringe(img, bg):
    """Edge pixels composited on bg, compared with the colour of the nearest
    fully opaque pixel (the mark's own colour there). A clean edge composites to
    a luma between that colour and the background: 'light' counts edge pixels
    brighter than both (light halo), 'dark' those darker than both (dark halo)."""
    cut = Cut.from_image(img)
    a = cut.alpha
    comp = cut.colour * a[..., None] + bg * (1.0 - a[..., None])
    edge = (a > 0) & (a < 1)
    solid = a >= 1
    idx = ndi.distance_transform_edt(~solid, return_distances=False, return_indices=True)
    ref = luma(cut.colour[idx[0], idx[1]][edge])
    y = luma(comp[edge])
    yb = float(luma(np.asarray(bg, float)))
    light = y - np.maximum(ref, yb)
    dark = np.minimum(ref, yb) - y
    col = cut.colour[edge & (a >= 0.1)]
    grey_light = int(((col.mean(axis=1) > 190) & (col.max(axis=1) - col.min(axis=1) < 30)).sum())
    return {"edge_px": int(edge.sum()), "light_max": round(float(light.max()), 2),
            "light_over_4": int((light > 4).sum()), "dark_max": round(float(dark.max()), 2),
            "dark_over_4": int((dark > 4).sum()), "mean_edge_luma": round(float(y.mean()), 1),
            "mean_ref_luma": round(float(ref.mean()), 1), "light_grey_edge_px": grey_light}


def components(alpha):
    lab, n = ndi.label(alpha > 0, structure=EIGHT)
    sizes = ndi.sum(alpha > 0, lab, index=np.arange(1, n + 1)) if n else []
    return n, sorted(int(s) for s in sizes)


def outside(alpha, box, tol=1):
    x0, y0, x1, y1 = box
    m = np.ones(alpha.shape, bool)
    m[max(y0 - tol, 0):y1 + tol, max(x0 - tol, 0):x1 + tol] = False
    return int((alpha[m] > 0).sum())


def read_ico_dir(path):
    with open(path, "rb") as f:
        data = f.read()
    reserved, kind, count = struct.unpack_from("<HHH", data, 0)
    entries = []
    for i in range(count):
        w, h, colors, _, planes, bits, size, offset = struct.unpack_from("<BBBBHHII", data, 6 + 16 * i)
        blob = data[offset:offset + size]
        entries.append({"w": w or 256, "h": h or 256, "bits": bits, "png": blob[:8] == b"\x89PNG\r\n\x1a\n",
                        "bytes": size, "in_file": offset + size <= len(data)})
    return reserved, kind, entries


def read_bmp_header(path):
    with open(path, "rb") as f:
        head = f.read(54)
    sig = head[:2]
    dib, w, h, planes, bits, compression = struct.unpack_from("<IiiHHI", head, 14)
    return sig, dib, w, h, planes, bits, compression


def verify(info, frames, src_hashes_before, src1, src2):
    results = []

    def check(name, ok, detail=""):
        results.append((bool(ok), name, detail))

    def png(rel, size, mode="RGBA"):
        p = out_path(*rel.split("/"))
        im = Image.open(p)
        im.load()
        check("%s is %dx%d %s" % (rel, size[0], size[1], mode), im.size == size and im.mode == mode,
              "got %s %s" % (im.size, im.mode))
        return im

    mark = png("mark.png", (MARK_SIZE, MARK_SIZE))
    ma = np.asarray(mark)[..., 3]
    check("mark.png alpha spans 0..255", ma.min() == 0 and ma.max() == 255, "min %d max %d" % (ma.min(), ma.max()))
    n, sizes = components(ma / 255.0)
    check("mark.png has no stray specks", min(sizes) >= 50, "%d visible components, sizes %s" % (n, sizes))
    check("mark.png: nothing visible outside the placed mark box",
          outside(ma, info["mark_box"]) == 0, "box %s" % (info["mark_box"],))
    fr = fringe(mark, DARK)
    check("mark.png on #0D1117: no light fringe (edge luma never > mark colour + 4)",
          fr["light_over_4"] == 0, str(fr))
    check("mark.png: no light-grey card colour on edges", fr["light_grey_edge_px"] == 0, str(fr["light_grey_edge_px"]))
    fw = fringe(mark, WHITE)
    info["fringe_white"] = fw
    check("mark.png on white: no dark fringe (edge luma never < mark colour - 4)", fw["dark_over_4"] == 0, str(fw))
    for s in MARK_SMALL:
        im = png("mark-%d.png" % s, (s, s))
        a = np.asarray(im)[..., 3]
        check("mark-%d.png alpha 0..255" % s, a.min() == 0 and a.max() == 255, "min %d max %d" % (a.min(), a.max()))
        box = tuple(int(round(v * s / MARK_SIZE)) for v in info["mark_box"])
        n, sizes = components(a / 255.0)
        check("mark-%d.png: nothing visible outside the scaled mark box (+2 px), no specks" % s,
              outside(a, box, tol=2) == 0 and min(sizes) >= 4, "%d components, smallest %d px" % (n, min(sizes)))

    wd = png("wordmark-dark.png", (WORD_WIDTH, Image.open(out_path("wordmark-dark.png")).height))
    wl = png("wordmark-light.png", wd.size)
    wda, wla = np.asarray(wd, float), np.asarray(wl, float)
    check("wordmarks have identical alpha", np.array_equal(wda[..., 3], wla[..., 3]))
    check("wordmark width ~1200, height proportional", wd.width == WORD_WIDTH,
          "%dx%d (source logo %dx%d)" % (wd.width, wd.height, *info["word_src_size"]))
    check("wordmark: nothing visible outside the placed box", outside(wda[..., 3], info["word_box"]) == 0,
          str(info["word_box"]))
    n, sizes = components(wda[..., 3] / 255.0)
    check("wordmark: no specks (every visible part >= 50 px)", min(sizes) >= 50,
          "%d components (mark + letters), smallest %d px" % (n, min(sizes)))
    diff = np.abs(wda[..., :3] - wla[..., :3]).max(axis=2) > 2
    vis = wda[..., 3] > 0
    changed = diff & vis
    lab, _ = ndi.label(vis, structure=EIGHT)
    upper = lab[: wd.height // 2][vis[: wd.height // 2]]
    mark_labels = set(np.unique(upper[upper > 0]).tolist())
    word_rows = bbox(changed)
    solid_text = changed & (wda[..., 3] == 255)
    mean_text = wda[..., :3][solid_text].mean(axis=0) if solid_text.any() else np.zeros(3)
    check("wordmark-dark: word recoloured to #E6EDF3", np.abs(mean_text - TEXT_LIGHT).max() <= 3,
          "mean solid word colour %s" % np.round(mean_text, 1))
    in_mark = np.isin(lab, list(mark_labels)) & vis
    check("wordmark-dark: blue mark left unchanged", not (changed & in_mark).any(),
          "changed rows %s" % (word_rows,))
    check("wordmark-dark: word pixels kept their alpha (anti-aliasing)",
          ((wda[..., 3] > 0) & (wda[..., 3] < 255) & changed).sum() > 500,
          "%d semi-transparent recoloured pixels" % ((wda[..., 3] > 0) & (wda[..., 3] < 255) & changed).sum())
    frw = fringe(wl, DARK)
    info["fringe_wordmark_light_on_dark"] = frw
    check("wordmark-light: no light-grey card colour on edges", frw["light_grey_edge_px"] == 0,
          str(frw["light_grey_edge_px"]))
    frd = fringe(wd, DARK)
    check("wordmark-dark on #0D1117: no light fringe", frd["light_over_4"] == 0, str(frd))
    frl = fringe(wl, WHITE)
    check("wordmark-light on white: no dark fringe", frl["dark_over_4"] == 0, str(frl))

    ico_path = out_path("fastcompute.ico")
    reserved, kind, entries = read_ico_dir(ico_path)
    check("fastcompute.ico header", reserved == 0 and kind == 1, "reserved %d type %d" % (reserved, kind))
    got = sorted(e["w"] for e in entries)
    check("fastcompute.ico frames are %s" % (list(ICO_SIZES),), got == list(ICO_SIZES),
          "; ".join("%dx%d %dbpp %s %dB" % (e["w"], e["h"], e["bits"], "PNG" if e["png"] else "BMP", e["bytes"])
                    for e in entries))
    check("fastcompute.ico entries inside the file", all(e["in_file"] for e in entries))
    ico = Image.open(ico_path)
    same = True
    for s in ICO_SIZES:
        ico.size = (s, s)
        ico.load()
        fr_ = ico.convert("RGBA")
        if fr_.size != (s, s) or not np.array_equal(np.asarray(fr_), np.asarray(frames[s])):
            same = False
    check("fastcompute.ico frames decode back to the rendered frames", same)
    for s in (16, 24, 32):
        a = np.asarray(frames[s])[..., 3]
        bb = bbox(a > 0)
        check("ico %d px frame fills the canvas" % s, max(bb[2] - bb[0], bb[3] - bb[1]) >= s - 2 * ICO_TIGHT[s],
              "visible box %s" % (bb,))
    for s in ICO_SIZES:
        n, sizes = components(np.asarray(frames[s])[..., 3] / 255.0)
        check("ico %d px frame: no specks" % s, n <= 3 and min(sizes) >= 3,
              "%d components, sizes %s" % (n, sizes[:4]))

    for W, H, name in WIZARD_LARGE:
        sig, dib, w, h, planes, bits, comp = read_bmp_header(out_path(name))
        check("%s is a %dx%d 24-bit BMP" % (name, W, H),
              sig == b"BM" and (w, abs(h)) == (W, H) and bits == 24 and comp == 0,
              "sig %s dib %d %dx%d %dbpp compression %d" % (sig, dib, w, h, bits, comp))
        arr = np.asarray(Image.open(out_path(name)).convert("RGB"))
        check("%s corners are #0D1117" % name, all(tuple(arr[y, x]) == tuple(DARK.astype(int))
                                                   for y, x in ((0, 0), (0, W - 1), (H - 1, 0), (H - 1, W - 1))))
        wi = info["wizard"][name]
        check("%s: mark centred in the upper half" % name,
              wi["mark_box"][3] <= H / 2 + 2 and abs((wi["mark_box"][1] + wi["mark_box"][3]) / 2 - H / 4) <= 1,
              "mark box %s; word box %s; cap height %.1f px" % (wi["mark_box"], wi["text_box"], wi["cap_height_px"]))
    for S, name in WIZARD_SMALL:
        sig, dib, w, h, planes, bits, comp = read_bmp_header(out_path(name))
        check("%s is a %dx%d 24-bit BMP" % (name, S, S),
              sig == b"BM" and (w, abs(h)) == (S, S) and bits == 24 and comp == 0,
              "sig %s %dx%d %dbpp" % (sig, w, h, bits))
        arr = np.asarray(Image.open(out_path(name)).convert("RGB"))
        check("%s corners are white" % name, (arr[0, 0] == 255).all() and (arr[-1, -1] == 255).all())

    for dens, s in DENSITIES:
        for name in ("ic_launcher.png", "ic_launcher_round.png"):
            im = png("android/res/mipmap-%s/%s" % (dens, name), (s, s))
            a = np.asarray(im)[..., 3]
            rgb = np.asarray(im)[..., :3]
            corner_clear = a[0, 0] == 0 and a[-1, -1] == 0 and a[0, -1] == 0 and a[-1, 0] == 0
            ring = (a == 255) & (np.abs(rgb.astype(int) - DARK.astype(int)).max(axis=2) == 0)
            check("%s %s: transparent corners, #0D1117 shape" % (dens, name), corner_clear and ring.sum() > s,
                  "corner alpha %d" % a[0, 0])
    fgi = png("android/res/drawable-nodpi/ic_launcher_foreground.png", (FOREGROUND, FOREGROUND))
    fa = np.asarray(fgi)[..., 3]
    ys, xs = np.nonzero(fa > 0)
    rmax = float(np.sqrt((xs + 0.5 - FOREGROUND / 2) ** 2 + (ys + 0.5 - FOREGROUND / 2) ** 2).max()) + np.sqrt(0.5)
    fb = bbox(fa > 0)
    check("foreground: mark inside the 66 dp safe-zone circle (r <= %d px)" % SAFE_RADIUS, rmax <= SAFE_RADIUS,
          "max radius %.1f px, visible box %s (%dx%d)" % (rmax, fb, fb[2] - fb[0], fb[3] - fb[1]))
    n, sizes = components(fa / 255.0)
    check("foreground: transparent outside the mark, no specks",
          outside(fa, info["android"]["foreground_box"], tol=2) == 0 and min(sizes) >= 4,
          "%d components, smallest %d px" % (n, min(sizes)))
    info["foreground_rmax"] = rmax
    lwm = Image.open(out_path("android", "res", "drawable-nodpi", "logo_wordmark.png"))
    check("logo_wordmark.png is 900 px wide RGBA", lwm.width == LOGO_WORDMARK_WIDTH and lwm.mode == "RGBA",
          "%dx%d" % lwm.size)
    for rel, root_tag in (("values/ic_launcher_background.xml", "resources"),
                          ("mipmap-anydpi-v26/ic_launcher.xml", "adaptive-icon"),
                          ("mipmap-anydpi-v26/ic_launcher_round.xml", "adaptive-icon")):
        p = out_path("android", "res", *rel.split("/"))
        raw = open(p, "rb").read()
        root = ET.fromstring(raw)
        lf_only = raw.count(b"\n") - raw.count(b"\r\n")
        check("%s parses, CRLF, no BOM" % rel,
              root.tag == root_tag and lf_only == 0 and not raw.startswith(b"\xef\xbb\xbf"))
    prev = Image.open(out_path("preview.png"))
    check("preview.png is 1600x1000", prev.size == (1600, 1000))

    for path, before in ((src1, src_hashes_before[0]), (src2, src_hashes_before[1])):
        check("source unchanged: %s" % os.path.basename(path), file_hash(path) == before)
    return results


def file_hash(path):
    import hashlib
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def main(argv):
    src1 = argv[1] if len(argv) > 2 else SRC_LOGO1
    src2 = argv[2] if len(argv) > 2 else SRC_LOGO2
    hashes = (file_hash(src1), file_hash(src2))
    info, frames = build(src1, src2)
    results = verify(info, frames, hashes, src1, src2)
    print("Logo 1 matte: %s" % info["logo1"])
    print("Logo 2 matte: %s" % info["logo2"])
    print("Logo 2 components (kind, px, mean chroma): %s" % info["logo2_components"])
    print("navy weight on word pixels (min): %.3f" % info["navy_weight_min_on_text"])
    print("mark source %s, upscale x%.3f into %s" % (info["mark_src_size"], info["mark_scale"], info["mark_box"]))
    print("mark enclosing circle (src px): %s" % (info["mark_circle"],))
    print("mark.png on white: %s" % info["fringe_white"])
    print("wordmark-light on dark: %s" % info["fringe_wordmark_light_on_dark"])
    failed = 0
    for ok, name, detail in results:
        failed += not ok
        print("%s  %s%s" % ("PASS" if ok else "FAIL", name, ("  [" + detail + "]") if detail else ""))
    print("%d checks, %d failed" % (len(results), failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
