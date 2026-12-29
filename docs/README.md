# FastCompute website

This folder is the public website for FastCompute. It is plain HTML, CSS and JavaScript:
no frameworks, no build step, no web fonts, no trackers.

- `index.html`: the home page, Windows and Android downloads, a ten-clip walkthrough, two three-step guides,
  Blender results, updates and quick answers. The public release is Windows V0.0.3.0 with Android V0.3.0.
  A matching public PC tag marks a planned release as released; a newer tag hides older plans rather than
  claiming skipped versions shipped.
- `privacy.html`: a short, plain version of the privacy and connection rules in `legal/terms.txt` (sections 4 and 7). App stores ask
  for a privacy policy web address: use https://ishaanplaysz.github.io/FastCompute/privacy.html. When the
  Privacy Notice changes, change this page too.
- `terms.html`: the full Terms, word for word the same as `legal/terms.txt`. When one of them changes, change the
  other one too: `tests/support.test.js` fails when they are different. Bold labels and links may differ.
- `delete-account.html`: how to delete a FastCompute account (in the app, or by email from the sign-in address),
  what is deleted and what is kept. Google Play asks for this web address in the Data safety form, and the phone
  app links to it in Me > Delete my account. When the hub keeps or deletes different things, change this page too.
- `404.html`: the "page not found" page. GitHub Pages shows it for any address that does not exist. Its links
  start with `/FastCompute/` so they work from any folder.
- `css/site.css`: native radio buttons switch guides without JavaScript. The hardware layers, reading progress,
  device previews and section accents follow native scroll timelines where available. Reduced motion keeps them still.
- `js/site.js`: opens the right guide or answer for incoming links and updates downloads and release labels.
  On large screens a sticky preview follows the step crossing the middle of the viewport. Select a step
  to change it manually or open the screenshot at full size. Small screens, reduced motion and no JavaScript
  show all three screenshots next to their steps. No wheel or touch gestures are intercepted.
- `img/`: app screenshots (WebP), `power-stack.svg`, the logos, `og.jpg` (the 1200 x 630 picture that chat apps show for a link to
  the site) and `qr-download.svg` (a QR code for `https://ishaanplaysz.github.io/FastCompute/#download`).
- `assets/walkthrough/`: the ten approved MP4 clips, their matching English WebVTT files and `poster.webp`.
- `.nojekyll`: tells GitHub Pages to serve the files as they are.

## Walkthrough

`#walkthrough` shows V0.0.3.0 (Alpha). The eight chapters are
ten short clips: the Windows chapter is split into sharing, renting Ubuntu, and GPU jobs and settings.
The footage includes sample data and a simulated GPU job, not public GPU gaming. Use only the approved
web cuts. Keep the full master, production files and private app builds out of `docs/`.

The ordered list in `index.html` is the playlist. Each link points to a same-origin MP4 with its own
zero-based `.vtt` file of the same name. The picture already includes captions, so the optional text
track starts off. The player uses `preload="none"` and never autoplays the next clip. Without JavaScript
the first clip has native controls, all ten links open their MP4s directly and `#tour` still works.

When updating clips, deploy the video, captions, durations and poster together. Keep the first clip in
sync with the initial video, track, status and Open MP4 link. Test over HTTP, including switching clips
with captions on, seeking, keyboard navigation, narrow screens and playback errors. Check that no MP4
is fetched on page load. Some browsers block local-file text tracks.

## Blender results

`#blender` links to WebP previews of two 800 x 600 Cycles renders of the same 160-object FastCompute scene
(16 samples, source SHA-256 `1cf59f830a7fa5a8e1896673239c37628e4eed4360301fe9fa73b2253bcf2660`).
The rented Ubuntu desktop ran Blender 5.2.6 on its CPU (47.9 s). A separate run of Blender 5.2.0 on Windows
used only Intel Arc for path tracing via oneAPI (6.97 s). These are individual render-and-save times,
not transfer times, a controlled benchmark or evidence of GPU access in the guest.
The Linux note under [the Blender comparison](https://ishaanplaysz.github.io/FastCompute/#blender) is about GPU PCs (new in V0.0.3.0):
the owner's real card inside Ubuntu 26.04 or 26.10 Desktop, free from a friend or for credits from anyone, after the owner turned on
**Graphics card** on the Share page and picked who can use it. Keep the risk text there (`#card-risk`, other parts of the page link to it).
It was tested on one PC with Windows 11 Enterprise and Intel Arc. A card rented by itself still only runs separate GPU jobs. More:
"GPU PCs" in `DEVELOPERS.md`.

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
(`https://api.github.com/repos/Ishaanplaysz/FastCompute/releases/latest`). It is the only cross-origin request
the page makes. It picks the `.exe` whose name starts with `FastCompute-Setup` and the phone's
`FastCompute-V<version>.apk` (not a store build). Windows shows the PC release tag; Android shows the
version in the APK filename, even when a newer PC patch carries that same APK. Both cards show the file's
size in MiB and SHA-256 when provided by GitHub. The answer is kept for 10 minutes in the browser
tab (`sessionStorage`), because GitHub answers only 60 such questions an hour from one internet address.

The big Download button at the top downloads the right file straight away: the `.exe` on Windows, the `.apk`
on Android. On other systems it scrolls to the download section. The download card for the visitor's system
says "For this device". Android shows its card first. On phones and in narrow windows the QR code is hidden.

If there is no release yet (GitHub answers 404) or the release has no such file, the buttons open the
[Releases page](https://github.com/Ishaanplaysz/FastCompute/releases) and say "Coming soon". If GitHub can't
be asked (busy, offline, a very old browser), they open the newest release on GitHub
(`/releases/latest`) instead. Without JavaScript the cards link to the Releases page. Releases marked as
pre-release or draft are not "latest", so they do not show up here.

## Security

The page sets a strict Content-Security-Policy in a `<meta>` tag: scripts, styles, images and media only from this
site, and API requests only to `api.github.com`. Inline scripts, inline `style` attributes and files from
other sites are blocked, so put new code in `js/site.js` and new styles in `css/site.css`. The Privacy, Terms,
Delete your account and 404 pages run no scripts at all.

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
