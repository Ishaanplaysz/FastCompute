# FastCompute website

This folder is the public website for FastCompute. It is plain HTML, CSS and JavaScript:
no frameworks, no build step, no web fonts, no trackers.

- `index.html`: the home page, two three-step guides, Coming soon, downloads and quick answers. Keep the
  roadmap short: distinguish testing from plans and only list minor, user-visible fixes here. The V0.0.2.1
  test candidate is separate from V0.0.3.0 development. Only a matching public PC tag gets a Released badge;
  a newer tag hides older plans rather than claiming skipped versions shipped.
- `privacy.html`: a short, plain version of the privacy and connection rules in `legal/terms.txt` (sections 4 and 7). App stores ask
  for a privacy policy web address: use https://ishaanplaysz.github.io/FastCompute/privacy.html. When the
  Privacy Notice changes, change this page too.
- `delete-account.html`: how to delete a FastCompute account (by email from the sign-in address), what is
  deleted and what is kept. Google Play asks for this web address in the Data safety form, and the phone app
  opens it from Me > Delete my account. When the hub keeps or deletes different things, change this page too.
- `404.html`: the "page not found" page. GitHub Pages shows it for any address that does not exist. Its links
  start with `/FastCompute/` so they work from any folder.
- `css/site.css`: shared styling. Native radio buttons switch the guide, even without JavaScript. The background
  and the hardware illustration follow the scroll in browsers with scroll timelines, unless reduced motion is on.
- `js/site.js`: opens the right guide or answer for incoming links and updates the downloads and release labels.
- `img/`: app screenshots (WebP), `power-stack.svg`, the logos, `og.jpg` (the 1200 x 630 picture that chat apps show for a link to
  the site) and `qr-download.svg` (a QR code for `https://ishaanplaysz.github.io/FastCompute/#download`).
- `.nojekyll`: tells GitHub Pages to serve the files as they are.

## Preview it on your PC

Open `docs/index.html` in a browser. The home page uses relative paths, so it works as a local file.

Or serve the folder, which is closer to the real site:

```
cd docs
python -m http.server 8000 --bind 127.0.0.1
```

Then open http://127.0.0.1:8000/ in a browser.

## How it is published

GitHub Pages serves this folder at https://ishaanplaysz.github.io/FastCompute/.

One-time setup: on GitHub open the repository's **Settings > Pages**. Under **Build and deployment** pick
**Deploy from a branch**, then branch **main** and folder **/docs**, and press **Save**. After that, every push
to `main` that changes `docs/` updates the site within a few minutes.

## Download buttons

When the page opens, `js/site.js` asks the GitHub API for the newest release
(`https://api.github.com/repos/Ishaanplaysz/FastCompute/releases/latest`). It is the only network request
the page makes. It picks the `.exe` whose name starts with `FastCompute-Setup` and the phone's
`FastCompute-V<version>.apk` (not a store build). Windows shows the PC release tag; Android shows the
version in the APK filename, even when a newer PC patch carries that same APK. Both cards show the file's
size and SHA-256 ("Check the file"). The answer is kept for 10 minutes in the browser
tab (`sessionStorage`), because GitHub answers only 60 such questions an hour from one internet address.

The big Download button at the top downloads the right file straight away: the `.exe` on Windows, the `.apk`
on Android. On other systems it scrolls to the download section. The download card for the visitor's system
says "For this device". On phones and in narrow windows the QR code is hidden.

If there is no release yet (GitHub answers 404) or the release has no such file, the buttons open the
[Releases page](https://github.com/Ishaanplaysz/FastCompute/releases) and say "Coming soon". If GitHub can't
be asked (busy, offline, a very old browser), they open the newest release on GitHub
(`/releases/latest`) instead. Releases marked as pre-release or draft are not "latest", so they do not show up
here.

## Security

The page sets a strict Content-Security-Policy in a `<meta>` tag: scripts, styles and images only from this
site, and network requests only to `api.github.com`. Inline scripts, inline `style` attributes and files from
other sites are blocked, so put new code in `js/site.js` and new styles in `css/site.css`. The Privacy, Delete
your account and 404 pages run no scripts at all.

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
