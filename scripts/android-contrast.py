"""Measures the text contrast in screenshots taken by `scripts/android-e2e.js --tour` (WCAG AA).

For every piece of text on a screenshot (from the screen's node list saved next to it), the background is the most
common colour inside the text's box and the text colour is the pixel in that box that differs most from it. The
contrast of the two is compared with WCAG AA: 4.5:1 for normal text, 3:1 for large text (24 sp, or 18.7 sp bold).
Text inside pictures (the logo) and disabled buttons is skipped. Prints the lowest values and a summary.

    python scripts/android-contrast.py <tour folder> [--json out.json]
"""
import json
import sys
from collections import Counter
from pathlib import Path

from PIL import Image


def luminance(rgb):
    def channel(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (channel(x) for x in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def ratio(a, b):
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def measure(img, box):
    x1, y1, x2, y2 = box
    crop = img.crop((x1, y1, x2, y2))
    counts = Counter(crop.getdata())
    if sum(counts.values()) < 20:
        return None
    background = counts.most_common(1)[0][0]
    # Each distinct colour once (antialiased text has only a few hundred), not every pixel.
    best = max(counts, key=lambda p: ratio(p, background))
    return ratio(best, background), background, best


def main():
    folder = Path(sys.argv[1])
    out = sys.argv[sys.argv.index('--json') + 1] if '--json' in sys.argv else None
    rows = []
    for meta in sorted(folder.glob('*.json')):
        png = meta.with_suffix('.png')
        if not png.exists() or meta.name in ('results.json', 'tour-issues.json', 'contrast.json'):
            continue
        data = json.loads(meta.read_text(encoding='utf-8'))
        screen = data.get('screen', {})
        scale = screen.get('scale', 2.625)
        img = Image.open(png).convert('RGB')
        nodes = data.get('nodes', [])
        scrollers = [s for s in nodes if s.get('scrollable') == 'true']

        def clipped(n):
            # Cut by a scrolling list's top or bottom edge: only a sliver of the text is on screen.
            for s in scrollers:
                if n['x1'] >= s['x1'] and n['x2'] <= s['x2'] and n['y2'] > s['y1'] and n['y1'] < s['y2']:
                    if n['y1'] <= s['y1'] + 2 or n['y2'] >= s['y2'] - 2:
                        return True
            return False

        for n in nodes:
            text = (n.get('text') or '').strip()
            if not text or n.get('enabled') == 'false':
                continue
            if 'x1' not in n or clipped(n):
                continue
            x1, y1, x2, y2 = n.get('x1', 0), n.get('y1', 0), n.get('x2', 0), n.get('y2', 0)
            x1, y1, x2, y2 = max(0, x1), max(0, y1), min(img.width, x2), min(img.height, y2)
            if x2 - x1 < 4 or y2 - y1 < 4:
                continue
            m = measure(img, (x1, y1, x2, y2))
            if m is None:
                continue
            value, bg, fg = m
            # One line of text is about 1.35 x its size high: big text gets the 3:1 rule.
            lines = max(1, text.count('\n') + 1)
            size_sp = (y2 - y1) / lines / scale / 1.35
            need = 3.0 if size_sp >= 23.5 else 4.5
            rows.append({
                'screen': png.stem, 'text': text[:60], 'ratio': round(value, 2), 'need': need,
                'background': '#%02x%02x%02x' % bg, 'text_color': '#%02x%02x%02x' % fg, 'size_sp': round(size_sp, 1),
            })
    low = sorted(rows, key=lambda r: r['ratio'] - r['need'])
    failing = [r for r in rows if r['ratio'] < r['need']]
    for r in low[:15]:
        print(f"{r['ratio']:5.2f} (needs {r['need']})  {r['screen']}: \"{r['text']}\"  text {r['text_color']} on {r['background']}")
    print(f"\n{len(rows)} texts measured on {len({r['screen'] for r in rows})} screens; {len(failing)} below WCAG AA")
    if out:
        Path(out).write_text(json.dumps({'measured': len(rows), 'failing': failing, 'lowest': low[:40]}, indent=2), encoding='utf-8')
    return 1 if failing else 0


if __name__ == '__main__':
    sys.exit(main())
