FastCompute logo assets
=======================

Made by make_logos.py in this folder (python make_logos.py; needs Python 3,
Pillow, numpy, scipy). It re-reads the two source images, rewrites every asset
below and prints a check report. Sources (only read, never changed):
  Logo 1 (F mark): 21d19260-fef7-4962-a218-5d815bd9906c-row-1-column-1.png
  Logo 2 (mark + "FastCompute" word): 56133434-db01-4701-b469-27da99ef0dcf-row-1-column-2.png
  (the owner's two uploaded logo images; pass their paths as arguments).

Files and where they go
-----------------------
mark.png              1024x1024 RGBA, F mark on transparent (32 px margin).
mark-256/128/64/32.png  downscaled from mark.png.
                      -> PC app top bar / sign-in screen: copy into app/ui/img.
wordmark-dark.png     1200x820 RGBA, mark + "FastCompute" for DARK backgrounds
                      (word recoloured to #E6EDF3, mark keeps its blues).
wordmark-light.png    same crop and identical alpha, original colours, for light
                      backgrounds.
fastcompute.ico       16, 24, 32, 48, 64, 128, 256 (PNG-compressed frames).
                      -> Electron BrowserWindow icon / Tray, and Inno Setup
                      SetupIconFile. 16/24/32 are hand-fitted (mark fills the
                      canvas) and lightly sharpened.
wizard-large.bmp      164x314, wizard-large-2x.bmp 328x628: 24-bit BMP, #0D1117,
                      mark centred in the upper half, light word below
                      (cap height 14.7 px at 1x, 29.4 px at 2x).
                      -> WizardImageFile=wizard-large.bmp,wizard-large-2x.bmp
wizard-small.bmp      55x55, wizard-small-2x.bmp 110x110: 24-bit BMP, mark on
                      white. -> WizardSmallImageFile=wizard-small.bmp,wizard-small-2x.bmp
android\res\          mirrors Android res folders:
  mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}\ic_launcher.png (48/72/96/144/192,
    mark on a #0D1117 rounded square) and ic_launcher_round.png (circle).
  drawable-nodpi\ic_launcher_foreground.png 432x432, mark inside the 66 dp
    safe-zone circle (max radius 126 of 132 px), transparent elsewhere.
  drawable-nodpi\logo_wordmark.png = wordmark-dark.png at 900 px wide.
  values\ic_launcher_background.xml (#0D1117).
  mipmap-anydpi-v26\ic_launcher.xml, ic_launcher_round.xml (adaptive icon,
    background @color/ic_launcher_background, foreground and monochrome
    @drawable/ic_launcher_foreground).
preview.png           1600x1000 review sheet (dark page plus a white strip).

Integration notes
-----------------
- The Android app already has mipmap-anydpi\ic_launcher*.xml (minSdk 26) using
  @color/fc_background and a vector drawable\ic_launcher_foreground.xml. When
  adopting these files, replace those (do not keep both the vector and the PNG
  foreground, and use either mipmap-anydpi or mipmap-anydpi-v26, not both).
  With minSdk 26 the legacy mipmap PNGs are only fallbacks.
- Inno Setup 6.6+ uses larger wizard image areas (202x386 / 430x824 large,
  58x58 / 124x124 small) and scales these images; the classic sizes requested
  here still work. Sizes are constants at the top of make_logos.py.

How they were made
------------------
The sources are 600x896 opaque mockups: logo on a light card (~240 grey) with
drop shadows, a white glow and sharpening halos. Matting per pixel near the
logo: ink = chroma >= 90 (blue) or (mean <= 150 and chroma >= 25) (navy word);
enclosed light-cyan highlight streaks (chroma >= 40, mean >= 150, B-R >= 50)
also count as logo; interior = ink eroded 1 px (opaque); grey pixels
(chroma <= 9) = background. Alpha = projection of (pixel - local background)
on (local ink colour - local background), local colours = Gaussian (1.5 px)
averages, so shadows, glow and light halos become transparent. Colours are
un-premultiplied, small-alpha edges take the nearby ink colour and edge luma is
kept within 3 of the nearest interior pixel (no light rim). Faint specks
(never reaching alpha 0.5) are dropped. Upscales use premultiplied LANCZOS then
an alpha contrast of 1.6 around 0.5; downscales use area averaging (no
ringing). 8-bit alpha <= 2 is set to 0.

Checks (last run 2026-12-06 21:37, 85 checks, 82 pass)
-------------------------------------------------------
Sizes/modes of all files, ICO directory (7 PNG frames, decode back equal),
24-bit uncompressed BMP headers, transparent icon corners, safe-zone radius,
XML parse + CRLF + no BOM, no visible pixels outside each placed mark box, one
connected component per mark (no specks), word recoloured (mean solid colour
232,239,245), mark unchanged, wordmark alphas identical, sources unchanged.
Edge-fringe test (edge pixel composited vs nearest opaque colour): mark.png on
#0D1117 mean edge luma 67.6 vs mark 121.1, no light-grey card colour on any
edge. The 3 "failures" are 2-4 pixels out of 11,000-18,000 edge pixels where a
light highlight meets a darker blue edge (max deviation 7.6 / 15.5 / 22 luma);
they are colour boundaries, not halos, but look at preview.png.

Doubts / removed artefacts
--------------------------
- The word was read from pixel shapes as F-a-s-t-C-o-m-p-u-t-e (11 glyph
  columns, p descender); all letters are one navy (~29,60,93), no blue accent.
- Removed: card, card border/shadow (y 717-726), drop shadows, soft shadow
  ellipse under the Logo 1 mark (y ~590-615), white glow beside the mark,
  sharpening halos, and a 4-point sparkle watermark on Logo 2's page
  (x 456-503, y 752-799, outside the card). No text was found at the top.
- The light-cyan rim light on some outer edges was dropped (it would read as
  a halo on dark backgrounds). The 1024 master is a 3.6x upscale of a ~265 px
  source, so fine detail is soft; a vector redraw is best for large sizes.
