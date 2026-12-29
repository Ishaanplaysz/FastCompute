(function () {
  'use strict';

  var REPO = 'Ishaanplaysz/FastCompute';
  var API_URL = 'https://api.github.com/repos/' + REPO + '/releases/latest';
  var RELEASES_URL = 'https://github.com/' + REPO + '/releases';
  var CACHE_KEY = 'fastcompute-latest-release';

  function byId(id) {
    return document.getElementById(id);
  }

  function setupWalkthrough() {
    var video = byId('walkthrough-video');
    var play = byId('play-video');
    var status = byId('video-status');
    var clips = document.querySelectorAll('.clips a');
    var current = clips[0];
    if (!video.canPlayType || !video.canPlayType('video/mp4')) {
      video.parentElement.hidden = true;
      status.textContent = 'Open a clip directly or read the guides.';
      return;
    }
    function unavailable() {
      play.hidden = true;
      status.textContent = 'This clip could not play. Try another clip or read the guides.';
    }
    video.addEventListener('error', unavailable);
    video.addEventListener('play', function () { play.hidden = true; });
    function start(clip, index) {
      if (current !== clip || video.error) {
        current.removeAttribute('aria-current');
        current = clip;
        current.setAttribute('aria-current', 'true');
        // A fresh track drops the old cues while keeping the viewer's CC choice.
        var old = video.querySelector('track');
        var mode = old.track.mode;
        var track = old.cloneNode(false);
        track.src = clip.href.replace(/\.mp4$/, '.vtt');
        old.replaceWith(track);
        track.track.mode = mode;
        byId('open-video').href = video.src = clip.href;
      }
      status.textContent = (index + 1) + ' of ' + clips.length + ' \u00b7 ' + clip.querySelector('span').textContent;
      var started = video.play();
      if (started) started.catch(function (error) {
        if (current !== clip || error.name === 'AbortError') return;
        if (error.name === 'NotAllowedError') status.textContent = 'Press Play in the video to start.';
        else unavailable();
      });
    }
    play.hidden = false;
    play.addEventListener('click', function () {
      video.focus({ preventScroll: true });
      start(clips[0], 0);
    });
    clips.forEach(function (clip, index) {
      clip.addEventListener('click', function (event) {
        if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        start(clip, index);
        var rect = video.getBoundingClientRect();
        if (rect.top < 0 || rect.bottom > window.innerHeight) {
          video.focus({ preventScroll: true });
          video.scrollIntoView({ block: 'center' });
        }
      });
    });
  }

  // On large screens keep one preview in view, following the step at the reading line.
  // Narrow screens, reduced motion and no JS keep each picture next to its instructions.
  function setupGuides() {
    if (!window.matchMedia || !window.IntersectionObserver || !('inert' in HTMLElement.prototype)) return;
    var wide = window.matchMedia('screen and (min-width: 781px) and (min-height: 570px) and (prefers-reduced-motion: no-preference)');
    var observer;
    function observe() {
      if (observer) observer.disconnect();
      if (!wide.matches) return;
      var line = Math.round(window.innerHeight * .54);
      observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var guide = entry.target.closest('.guide');
          var button = entry.target.querySelector('button');
          // Keyboard focus can scroll the page. Don't override that choice or hide a focused link.
          if (button && !guide.querySelector('button:focus-visible, .screen:focus')) button.click();
        });
      }, { rootMargin: -line + 'px 0px ' + (line + 2 - window.innerHeight) + 'px 0px' });
      document.querySelectorAll('.guide li').forEach(function (li) { observer.observe(li); });
    }
    function layout() {
      document.querySelectorAll('.guide').forEach(function (guide) {
        var items = guide.querySelectorAll('li');
        var reel = guide.querySelector('.reel');
        if (wide.matches && !reel) {
          reel = document.createElement('div');
          reel.className = 'reel';
          items.forEach(function (item, i) {
            var button = document.createElement('button');
            button.type = 'button';
            button.appendChild(item.querySelector('.step'));
            button.setAttribute('aria-pressed', i === 0);
            var screen = item.querySelector('.screen');
            screen.inert = i !== 0;
            reel.appendChild(screen);
            item.appendChild(button);
            button.addEventListener('click', function () {
              items.forEach(function (other, j) {
                other.querySelector('button').setAttribute('aria-pressed', i === j);
                reel.children[j].inert = i !== j;
              });
            });
          });
          guide.appendChild(reel);
          guide.classList.add('has-reel');
        } else if (!wide.matches && reel) {
          items.forEach(function (item) {
            var screen = reel.firstElementChild;
            screen.inert = false;
            item.replaceChildren(item.querySelector('.step'), screen);
          });
          reel.remove();
          guide.classList.remove('has-reel');
        }
      });
      observe();
    }
    layout();
    wide.addEventListener('change', layout);
    window.addEventListener('resize', observe);
  }

  // Keep links to the old walkthrough pointing at the matching instructions.
  function followLink() {
    var id = window.location.hash.slice(1);
    var guide;
    if (id === 'share' || id === 'share-steps') guide = byId('share');
    if (id === 'rent' || id === 'rent-steps' || id === 'sign-in' || id === 'build') guide = byId('rent');
    if (guide) {
      var switched = !guide.checked;
      guide.checked = true;
      var target = byId(id);
      if (target.matches('li')) {
        var button = target.querySelector('button');
        if (button) button.click();
      }
      // The browser couldn't scroll to a step while its guide was hidden.
      if (switched) target.scrollIntoView();
    }
    if (id === 'credits' || id === 'wallet') byId('credits').open = true;
    if (id === 'safety') byId('safety').open = true;
    if (id === 'card-risk') {
      openRisks();
      // Not every browser can scroll to text in a closed box.
      byId(id).scrollIntoView();
    }
  }

  function openRisks() {
    byId('card-risk').closest('details').open = true;
  }

  function detectPlatform() {
    var ua = window.navigator.userAgent;
    if (/Android/i.test(ua)) return 'android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
    if (/Windows NT/i.test(ua) && !/Windows Phone/i.test(ua)) return 'windows';
    return 'other';
  }

  function androidTag(name) {
    var m = /^FastCompute-(V\d+(?:\.\d+){2,3})\.apk$/i.exec(name);
    return m ? m[1] : '';
  }

  function sizeText(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KiB';
  }

  function usable(asset) {
    return asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string' &&
      asset.browser_download_url.indexOf(RELEASES_URL + '/download/') === 0 &&
      typeof asset.size === 'number' && isFinite(asset.size) && asset.size > 0;
  }

  var platform = detectPlatform();
  var targets = [
    { key: 'windows', label: 'Download for Windows', match: function (name) { return /^FastCompute-Setup.*\.exe$/i.test(name); } },
    { key: 'android', label: 'Download for Android', match: function (name) { return !!androidTag(name); } }
  ];

  function showDownload(target, asset, pcTag, unavailable) {
    var id = 'dl-' + target.key;
    var link = byId(id);
    var meta = byId(id + '-meta');
    if (!asset) {
      link.href = unavailable ? RELEASES_URL + '/latest' : RELEASES_URL;
      meta.textContent = unavailable ? 'Opens the download page on GitHub' : 'Coming soon';
      meta.setAttribute('data-state', unavailable ? 'unknown' : 'soon');
      if (target.key === platform && !unavailable) byId('hero-note').textContent = 'Coming soon for this device';
      return;
    }

    // A PC patch can carry the previous phone build. Do not give the APK the PC version number.
    var tag = target.key === 'android' ? androidTag(asset.name) : pcTag;
    link.href = asset.browser_download_url;
    meta.textContent = (tag ? tag + ' \u00b7 ' : '') + sizeText(asset.size);
    meta.setAttribute('data-state', 'ready');
    if (typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(asset.digest)) {
      byId(id + '-sha').textContent = asset.digest.slice(7);
      byId(id + '-check').hidden = false;
    }
    if (target.key === platform) {
      byId('hero-download').href = link.href;
      byId('hero-note').textContent = 'Free \u00b7 ' + meta.textContent;
    }
  }

  function showRelease(release) {
    var assets = Array.isArray(release.assets) ? release.assets.filter(usable) : [];
    var tag = typeof release.tag_name === 'string' && /^V?\d+(?:\.\d+){2,3}$/i.test(release.tag_name) ? release.tag_name : '';
    targets.forEach(function (target) {
      var asset = assets.find(function (a) { return target.match(a.name); });
      showDownload(target, asset, tag, false);
      if (!asset || target.key !== 'windows' || !tag) return;
      byId('latest-label').textContent = tag + ' release notes';
      var when = new Date(release.published_at);
      if (release.published_at && !isNaN(when.getTime())) {
        byId('dl-released').textContent = 'Released ' +
          when.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        byId('dl-released').hidden = false;
      }
      var version = tag.replace(/^v/i, '');
      document.querySelectorAll('[data-release]').forEach(function (badge) {
        var target = badge.getAttribute('data-release');
        // A later public tag does not mean an earlier test build was published.
        if (version === target) {
          badge.textContent = 'Released';
          badge.classList.add('released');
        } else if (version.localeCompare(target, 'en', { numeric: true }) > 0) {
          badge.closest('li').hidden = true;
        }
      });
      if (!document.querySelector('.updates li:not([hidden])')) byId('updates-title').textContent = 'Latest release';
    });
    if (typeof release.html_url === 'string' && release.html_url.indexOf(RELEASES_URL + '/tag/') === 0) {
      byId('dl-notes').href = release.html_url;
    }
  }

  function cached() {
    try {
      var c = JSON.parse(window.sessionStorage.getItem(CACHE_KEY) || 'null');
      if (c && typeof c.t === 'number' && Date.now() - c.t >= 0 && Date.now() - c.t < 10 * 60 * 1000 &&
          c.r && Array.isArray(c.r.assets)) return c.r;
    } catch (e) { /* Storage is optional. Ask GitHub instead. */ }
    return null;
  }

  function loadDownloads() {
    if (platform === 'android' || platform === 'ios') document.documentElement.classList.add('is-phone');
    if (platform === 'android') document.querySelector('.dl-grid').prepend(byId('dl-card-android'));
    targets.forEach(function (target) {
      if (platform !== target.key) return;
      byId('dl-' + target.key + '-for').hidden = false;
      byId('dl-card-' + target.key).classList.add('is-mine');
      byId('hero-download-label').textContent = target.label;
    });

    var saved = cached();
    if (saved) return showRelease(saved);
    function unavailable() {
      targets.forEach(function (t) { showDownload(t, null, '', true); });
    }
    if (typeof window.fetch !== 'function') return unavailable();
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller && setTimeout(function () { controller.abort(); }, 10000);
    var options = { headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', referrerPolicy: 'no-referrer' };
    if (controller) options.signal = controller.signal;
    window.fetch(API_URL, options).then(function (res) {
      if (res.status === 404) return { assets: [] };
      if (!res.ok) throw new Error('GitHub answered ' + res.status);
      return res.json();
    }).then(function (release) {
      if (!release || !Array.isArray(release.assets)) throw new Error('Not a release');
      if (release.assets.length) {
        try {
          window.sessionStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), r: release }));
        } catch (e) { /* Downloads also work without storage. */ }
      }
      return release;
    }).then(showRelease, unavailable).finally(function () { clearTimeout(timer); });
  }

  setupWalkthrough();
  setupGuides();
  followLink();
  window.addEventListener('hashchange', followLink);
  document.querySelector('.welcome').addEventListener('click', function () { byId('credits').open = true; });
  document.querySelectorAll('a[href="#card-risk"]').forEach(function (link) { link.addEventListener('click', openRisks); });
  loadDownloads();
})();
