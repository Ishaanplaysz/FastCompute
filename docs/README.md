# FastCompute website

This folder is the public website for FastCompute. It is plain HTML, CSS and JavaScript:
no frameworks, no build step, no web fonts, no trackers.

- `index.html`: the page (hero, the four kinds of power, 3 steps, scroll walkthrough, downloads, questions,
  footer).
- `privacy.html`: a short, plain version of the Privacy Notice in `legal/terms.txt` (section 7). App stores ask
  for a privacy policy web address: use https://ishaanplaysz.github.io/FastCompute/privacy.html. When the
  Privacy Notice changes, change this page too.
- `delete-account.html`: how to delete a FastCompute account (by email from the sign-in Gmail address), what is
  deleted and what is kept. Google Play asks for this web address in the Data safety form, and the phone app
  opens it from Me > Delete my account. When the hub keeps or deletes different things, change this page too.
- `404.html`: the "page not found" page. GitHub Pages shows it for any address that does not exist. Its links
  start with `/FastCompute/` so they work from any folder.
- `css/site.css`: the look and the animations. The colours come from the app (`app/ui/styles.css`). Behind every
  page is "the sky": a fixed background with soft colour lights and two layers of tiny stars. The animations: the
  sky moves with the scroll, power dots fly between PCs at the top, a glow on the cards follows the mouse, and a few
  small moving parts. Animations that never end pause while their part of the page is off screen. People who ask
  their computer or phone for less motion get no animations at all: everything is shown at once, and the sky stands
  still.
- `js/site.js`: the moving sky, the scroll walkthrough and the download buttons. The sky: every part of the page has
  a "mood" (`MOODS`: where the 5 colour lights are, how big and how strong), marked in `index.html` with
  `data-mood="..."`. While you scroll, the lights glide from one mood to the next, the stars rise slower than the page
  (and stretch a little when you scroll fast), and the network of PCs at the top sinks, grows and fades away. It only
  changes `transform` and `opacity`, reads the scroll position between frames (reading it inside a frame would cost
  the browser an extra style pass), and draws the colours and stars in `::before` parts that never change. The other
  pages run no script; in browsers with CSS scroll timelines their sky turns slowly as you scroll. The script also
  counts up the 200 free credits, moves the mouse glow and the PCs at the top a little with the mouse, gives the
  header a shadow when you scroll, and tells `css/site.css` which parts of the page are on screen.
- `img/`: app screenshots (WebP), the logos, `og.jpg` (the 1200 x 630 picture that chat apps show for a link to
  the site) and `qr-download.svg` (a QR code for `https://ishaanplaysz.github.io/FastCompute/#download`).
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
shows their version, size and SHA-256 ("Check the file"). The answer is kept for 10 minutes in the browser
tab (`sessionStorage`), because GitHub answers only 60 such questions an hour from one internet address.

The big Download button at the top downloads the right file straight away: the `.exe` on Windows, the `.apk`
on Android. On other systems it scrolls to the download section. The download card for the visitor's system
says "Best for this device". On phones the QR code is hidden.

If there is no release yet (GitHub answers 404) or the release has no such file, the buttons open the
[Releases page](https://github.com/Ishaanplaysz/FastCompute/releases) and say "Coming soon". If GitHub can't
be asked (busy, offline, a very old browser), they open the newest release on GitHub
(`/releases/latest`) instead. Releases marked as pre-release or draft are not "latest", so they do not show up
here.

## Security

The page sets a strict Content-Security-Policy in a `<meta>` tag: scripts, styles and images only from this
site, and network requests only to `api.github.com`. Inline scripts, inline `style` attributes and files from
other sites are blocked, so put new code in `js/site.js` and new styles in `css/site.css`. For the mouse glow and the
sky, `js/site.js` only sets CSS custom properties (like `--mx`) and `transform` / `opacity` through `element.style`,
which the policy allows. The Privacy, Delete your account and 404 pages run no scripts at all.

## The QR code and the link picture

To make the QR code again (for example for a new address), with Python and `pip install segno`:

```
python -c "import segno; segno.make('https://ishaanplaysz.github.io/FastCompute/#download', error='m').save('docs/img/qr-download.svg', scale=4, border=4, dark='#0d1117', light='#ffffff', xmldecl=False, omitsize=True, title='FastCompute download page')"
```

Then scan it with a phone to check it. `og.jpg` must stay 1200 x 630 pixels and show no real names or
e-mail addresses.

## Changing the screenshots

The screens are WebP files, about 1100 x 760 for the PC and 540 x 1200 for the phone. Keep the same file
names, or update `index.html`. Check that a new screenshot shows no real names, e-mail addresses or keys.
