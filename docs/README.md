# FastCompute website

This folder is the public website for FastCompute. It is plain HTML, CSS and JavaScript:
no frameworks, no build step, no web fonts, no trackers.

- `index.html`: the page (hero, scroll walkthrough, downloads, footer).
- `css/site.css`: the look. The colours come from the app (`app/ui/styles.css`).
- `js/site.js`: the scroll walkthrough and the download buttons.
- `img/`: app screenshots (WebP) and the logos.
- `.nojekyll`: tells GitHub Pages to serve the files as they are.

## Preview it on your PC

Open `docs/index.html` in a browser. All paths are relative, so it works as a local file.

Or serve the folder, which is closer to the real site:

```
cd docs
python -m http.server 8000
```

Then open http://localhost:8000/ in a browser.

## How it is published

GitHub Pages serves this folder at https://ishaanplaysz.github.io/FastCompute/.

One-time setup: on GitHub open the repository's **Settings > Pages**. Under **Build and deployment** pick
**Deploy from a branch**, then branch **main** and folder **/docs**, and press **Save**. After that, every push
to `main` that changes `docs/` updates the site within a few minutes.

## Download buttons

When the page opens, `js/site.js` asks the GitHub API for the newest release
(`https://api.github.com/repos/Ishaanplaysz/FastCompute/releases/latest`). It is the only network request
the page makes. It picks the `.exe` file whose name starts with `FastCompute-Setup` and the `.apk` file, and
shows their version and size.

If there is no release yet, the API can't be reached, or a file is missing, the buttons open the
[Releases page](https://github.com/Ishaanplaysz/FastCompute/releases) and say "Coming soon".
Releases marked as pre-release or draft are not "latest", so they do not show up here.

## Security

The page sets a strict Content-Security-Policy in a `<meta>` tag: scripts, styles and images only from this
site, and network requests only to `api.github.com`. Inline scripts, inline `style` attributes and files from
other sites are blocked, so put new code in `js/site.js` and new styles in `css/site.css`.

## Changing the screenshots

The screens are WebP files, about 1100 x 760 for the PC and 540 x 1200 for the phone. Keep the same file
names, or update `index.html`. Check that a new screenshot shows no real names, e-mail addresses or keys.
