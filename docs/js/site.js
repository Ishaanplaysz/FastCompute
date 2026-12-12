/* FastCompute website: the scroll walkthrough, the download links and the small animations. Plain JavaScript, no
   libraries. The only network request is one GitHub API call for the newest release. If it fails, the page still works.
   The animations: text slides in when it scrolls into view, the 200 free credits count up, cards light up under the
   mouse and the network of PCs at the top moves a little with it, the header gets a shadow once the page scrolls, and
   the tour screen shines when it changes. Endless animations in site.css run only while their section is on screen
   (.is-live). This script changes the look only with classes and CSS custom properties set through
   element.style.setProperty, which the Content-Security-Policy allows. With prefers-reduced-motion nothing moves. */
(function () {
  'use strict';

  var REPO = 'Ishaanplaysz/FastCompute';
  var API_URL = 'https://api.github.com/repos/' + REPO + '/releases/latest';
  var RELEASES_URL = 'https://github.com/' + REPO + '/releases';
  var DOWNLOAD_PREFIX = 'https://github.com/' + REPO + '/releases/download/';
  var NARROW_QUERY = '(max-width: 959px)';

  // Hides the not-yet-revealed text only when this script runs (without it, everything is simply shown).
  document.documentElement.classList.add('js');

  function media(query) {
    return window.matchMedia ? window.matchMedia(query) : null;
  }
  var lessMotion = media('(prefers-reduced-motion: reduce)');
  var narrow = media(NARROW_QUERY);

  function onMediaChange(mq, fn) {
    if (!mq) return;
    if (mq.addEventListener) mq.addEventListener('change', fn);
    else if (mq.addListener) mq.addListener(fn);
  }

  function toArray(list) {
    return Array.prototype.slice.call(list);
  }

  // Text fades and slides in the first time it scrolls into view.
  function setupReveal() {
    var items = toArray(document.querySelectorAll('.reveal'));
    if (!items.length) return;
    if (!('IntersectionObserver' in window) || (lessMotion && lessMotion.matches)) {
      items.forEach(function (el) { el.classList.add('is-in'); });
      return;
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        io.unobserve(entry.target);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0 });
    items.forEach(function (el) { io.observe(el); });
  }

  // The sticky device shows the screen of the step that crosses a line on the screen:
  // the middle on wide screens, and the middle of the space under the device on phones.
  function setupTour() {
    var stage = document.getElementById('stage');
    var steps = toArray(document.querySelectorAll('.step[data-step]'));
    if (!stage || !steps.length) return;
    var shots = toArray(stage.querySelectorAll('.shot[data-shot]'));
    var links = toArray(stage.querySelectorAll('.progress-list a'));
    var numEl = document.getElementById('progress-num');
    var titleEl = document.getElementById('progress-title');
    var current = -1;
    var observer = null;
    var resizeTimer = 0;

    function activate(index) {
      if (index === current || index < 0 || index >= steps.length) return;
      current = index;
      var step = steps[index];
      var shot = step.getAttribute('data-step');
      stage.setAttribute('data-device', step.getAttribute('data-device') === 'phone' ? 'phone' : 'pc');
      shots.forEach(function (img) {
        img.classList.toggle('is-active', img.getAttribute('data-shot') === shot);
      });
      // A light sweeps over the screen when it changes (restart the CSS animation).
      stage.classList.remove('is-switching');
      void stage.offsetWidth;
      stage.classList.add('is-switching');
      steps.forEach(function (s, i) {
        s.classList.toggle('is-active', i === index);
      });
      links.forEach(function (a, i) {
        a.classList.toggle('is-done', i < index);
        if (i === index) a.setAttribute('aria-current', 'step');
        else a.removeAttribute('aria-current');
      });
      if (numEl) numEl.textContent = String(index + 1);
      var heading = step.querySelector('h3');
      if (titleEl && heading) titleEl.textContent = heading.textContent;
    }

    function lineY() {
      var vh = window.innerHeight || document.documentElement.clientHeight;
      if (narrow && narrow.matches) {
        var top = Math.min(stage.offsetHeight, vh * 0.6);
        return Math.round(top + (vh - top) * 0.4);
      }
      return Math.round(vh * 0.5);
    }

    function pick() {
      var y = lineY();
      for (var i = 0; i < steps.length; i++) {
        var r = steps[i].getBoundingClientRect();
        if (r.top <= y && r.bottom > y) {
          activate(i);
          return;
        }
      }
    }

    function observe() {
      if (observer) observer.disconnect();
      var vh = window.innerHeight || document.documentElement.clientHeight;
      var y = lineY();
      // A thin band around the line. Any step entering or leaving it re-checks which step is on the line.
      observer = new IntersectionObserver(pick, {
        rootMargin: '-' + Math.max(0, y - 1) + 'px 0px -' + Math.max(0, vh - y - 1) + 'px 0px',
        threshold: 0
      });
      steps.forEach(function (s) { observer.observe(s); });
      pick();
    }

    activate(0);
    if ('IntersectionObserver' in window) {
      observe();
      window.addEventListener('resize', function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(observe, 150);
      });
      onMediaChange(narrow, observe);
    } else {
      var queued = false;
      window.addEventListener('scroll', function () {
        if (queued) return;
        queued = true;
        window.requestAnimationFrame(function () {
          queued = false;
          pick();
        });
      }, { passive: true });
      pick();
    }
  }

  // The visitor's system, from the browser's own description. Only used to suggest the right download.
  function detectPlatform() {
    var ua = (window.navigator && window.navigator.userAgent) || '';
    if (/Android/i.test(ua)) return 'android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
    if (/Windows NT/i.test(ua) && !/Windows Phone/i.test(ua)) return 'windows';
    return 'other';
  }

  function byId(id) {
    return document.getElementById(id);
  }

  // Download buttons: they point at the Releases page until the newest release says which files to use.
  // The hero button downloads the file for this device (Windows or Android) once it is known.
  function setupDownloads() {
    var platform = detectPlatform();
    if (platform === 'android' || platform === 'ios') document.documentElement.classList.add('is-phone');
    var targets = [
      { key: 'windows', label: 'Download for Windows', match: function (name) { return /^FastCompute-Setup.*\.exe$/i.test(name); } },
      { key: 'android', label: 'Download for Android', match: function (name) { return /\.apk$/i.test(name); } }
    ].map(function (t) {
      var id = 'dl-' + t.key;
      return { key: t.key, label: t.label, match: t.match, link: byId(id), meta: byId(id + '-meta'), check: byId(id + '-check'),
        sha: byId(id + '-sha'), forMe: byId(id + '-for'), card: byId('dl-card-' + t.key), asset: null };
    }).filter(function (t) {
      return t.link && t.meta;
    });
    if (!targets.length) return;
    var hero = byId('hero-download');
    var heroLabel = byId('hero-download-label');
    var heroNote = byId('hero-note');
    var released = byId('dl-released');
    var notes = byId('dl-notes');
    var mine = null;
    targets.forEach(function (t) {
      if (t.key === platform) mine = t;
    });
    if (mine) {
      if (mine.forMe) mine.forMe.hidden = false;
      if (mine.card) mine.card.classList.add('is-mine');
      if (heroLabel) heroLabel.textContent = mine.label;
    }

    function comingSoon(t) {
      t.link.href = RELEASES_URL;
      t.meta.textContent = 'Coming soon';
      t.meta.setAttribute('data-state', 'soon');
      t.asset = null;
      if (t.check) t.check.hidden = true;
    }

    // GitHub could not be asked (busy, offline, an old browser): the button opens the newest release on GitHub.
    function unknown(t) {
      t.link.href = RELEASES_URL + '/latest';
      t.meta.textContent = 'Opens the download page on GitHub';
      t.meta.setAttribute('data-state', 'unknown');
      t.asset = null;
      if (t.check) t.check.hidden = true;
    }

    function sizeText(bytes) {
      if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
      return Math.max(1, Math.round(bytes / 1024)) + ' KB';
    }

    function dateText(d) {
      try {
        return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      } catch (e) {
        return d.toISOString().slice(0, 10);
      }
    }

    function usable(asset) {
      return !!asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string' &&
        asset.browser_download_url.indexOf(DOWNLOAD_PREFIX) === 0 && typeof asset.size === 'number' &&
        isFinite(asset.size) && asset.size > 0;
    }

    // The hero button: the file for this device when there is one, otherwise the download section.
    function updateHero(tag, state) {
      if (!hero) return;
      if (mine && mine.asset) {
        hero.href = mine.asset.browser_download_url;
        if (heroNote) heroNote.textContent = 'Free' + (tag ? ' \u00b7 Version ' + tag : '') + ' \u00b7 ' + sizeText(mine.asset.size);
      } else {
        hero.href = '#download';
        if (heroNote) heroNote.textContent = mine && state === 'soon' ? 'Coming soon. Free for Windows and Android.' : 'Free for Windows and Android.';
      }
    }

    function apply(release) {
      var assets = release && Array.isArray(release.assets) ? release.assets.filter(usable) : [];
      var tag = release && typeof release.tag_name === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(release.tag_name)
        ? release.tag_name : '';
      targets.forEach(function (t) {
        var asset = null;
        for (var i = 0; i < assets.length; i++) {
          if (t.match(assets[i].name)) {
            asset = assets[i];
            break;
          }
        }
        if (!asset) {
          comingSoon(t);
          return;
        }
        t.asset = asset;
        t.link.href = asset.browser_download_url;
        t.meta.textContent = (tag ? 'Version ' + tag + ' \u00b7 ' : '') + sizeText(asset.size);
        t.meta.setAttribute('data-state', 'ready');
        var digest = typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(asset.digest) ? asset.digest.slice(7) : '';
        if (t.check && t.sha && digest) {
          t.sha.textContent = digest;
          t.check.hidden = false;
        }
      });
      updateHero(tag, 'soon');
      if (tag) {
        toArray(document.querySelectorAll('[data-version]')).forEach(function (el) { el.textContent = tag; });
      }
      var when = release && typeof release.published_at === 'string' ? new Date(release.published_at) : null;
      if (released && tag && when && !isNaN(when.getTime()) && targets.some(function (t) { return t.asset; })) {
        released.textContent = 'Version ' + tag + ' came out on ' + dateText(when) + '.';
        released.hidden = false;
      }
      if (notes && release && typeof release.html_url === 'string' && release.html_url.indexOf(RELEASES_URL + '/tag/') === 0) {
        notes.href = release.html_url;
      }
    }

    // No release yet (GitHub says 404): "Coming soon". Anything else that went wrong: link to the newest release.
    function fail(err) {
      var none = !!(err && err.noRelease);
      targets.forEach(none ? comingSoon : unknown);
      updateHero('', none ? 'soon' : 'unknown');
    }

    // The answer is kept for 10 minutes in this tab, so moving around the site does not ask GitHub again.
    // (GitHub allows only 60 questions an hour from one internet address.)
    var CACHE_KEY = 'fastcompute-latest-release';
    function cached() {
      try {
        var c = JSON.parse(window.sessionStorage.getItem(CACHE_KEY) || 'null');
        if (c && typeof c.t === 'number' && Date.now() - c.t >= 0 && Date.now() - c.t < 10 * 60 * 1000 && c.r && typeof c.r === 'object') return c.r;
      } catch (e) { /* no storage: just ask GitHub */ }
      return null;
    }
    function remember(release) {
      try {
        window.sessionStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), r: release }));
      } catch (e) { /* no storage */ }
    }

    var saved = cached();
    if (saved) {
      apply(saved);
      return;
    }
    if (typeof window.fetch !== 'function') {
      fail();
      return;
    }
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () {
      if (controller) controller.abort();
    }, 10000);
    var options = { headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', referrerPolicy: 'no-referrer' };
    if (controller) options.signal = controller.signal;
    try {
      window.fetch(API_URL, options)
        .then(function (res) {
          if (res.status === 404) {
            var none = new Error('No release yet');
            none.noRelease = true;
            throw none;
          }
          if (!res.ok) throw new Error('GitHub answered ' + res.status);
          return res.json();
        })
        .then(function (release) {
          if (!release || typeof release !== 'object') throw new Error('Not a release');
          remember(release);
          apply(release);
        })
        .catch(fail)
        .then(function () { clearTimeout(timer); });
    } catch (e) {
      clearTimeout(timer);
      fail(e);
    }
  }

  // Endless decorations run only while their section is on screen (site.css pauses the others).
  function setupLive() {
    var sections = toArray(document.querySelectorAll('main > section'));
    if (!sections.length) return;
    if (!('IntersectionObserver' in window)) {
      sections.forEach(function (s) { s.classList.add('is-live'); });
      return;
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        entry.target.classList.toggle('is-live', entry.isIntersecting);
      });
    }, { rootMargin: '80px 0px' });
    sections.forEach(function (s) { io.observe(s); });
  }

  // A mouse (not a finger or pen) that hovers and points precisely.
  function finePointer() {
    var fine = media('(hover: hover) and (pointer: fine)');
    return !!(fine && fine.matches) && !(lessMotion && lessMotion.matches);
  }

  // Cards light up where the mouse is: site.css draws the light at --mx / --my.
  var GLOW_CARDS = '.power-card, .start-card, .dl-card, .whatsnew, .tips';
  function setupGlow() {
    if (!finePointer() || !window.requestAnimationFrame) return;
    var card = null;
    var x = 0;
    var y = 0;
    var queued = false;
    function paint() {
      queued = false;
      if (!card) return;
      var r = card.getBoundingClientRect();
      card.style.setProperty('--mx', Math.round(x - r.left) + 'px');
      card.style.setProperty('--my', Math.round(y - r.top) + 'px');
    }
    document.addEventListener('pointermove', function (e) {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      var t = e.target;
      card = t && t.closest ? t.closest(GLOW_CARDS) : null;
      if (!card) return;
      x = e.clientX;
      y = e.clientY;
      if (!queued) {
        queued = true;
        window.requestAnimationFrame(paint);
      }
    }, { passive: true });
  }

  // The network of PCs behind the top part moves a little with the mouse.
  function setupParallax() {
    var hero = document.querySelector('.hero');
    if (!hero || !finePointer() || !window.requestAnimationFrame) return;
    var x = 0;
    var y = 0;
    var queued = false;
    function paint() {
      queued = false;
      hero.style.setProperty('--hx', x.toFixed(3));
      hero.style.setProperty('--hy', y.toFixed(3));
    }
    function later() {
      if (queued) return;
      queued = true;
      window.requestAnimationFrame(paint);
    }
    hero.addEventListener('pointermove', function (e) {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      var r = hero.getBoundingClientRect();
      if (!r.width || !r.height) return;
      x = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
      y = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
      later();
    }, { passive: true });
    hero.addEventListener('pointerleave', function () {
      x = 0;
      y = 0;
      later();
    });
  }

  // Numbers that count up once when the page opens, like the 200 free credits at the top.
  function setupCounters() {
    var els = toArray(document.querySelectorAll('[data-count]'));
    if (!els.length || (lessMotion && lessMotion.matches) || !window.requestAnimationFrame || !window.performance) return;
    var DELAY = 600;
    var DURATION = 1400;
    els.forEach(function (el) {
      var target = parseInt(el.getAttribute('data-count'), 10);
      if (!(target > 0) || String(target) !== el.textContent.trim()) return;
      var start = window.performance.now() + DELAY;
      el.textContent = '0';
      function show(now) {
        var p = Math.min(1, Math.max(0, (now - start) / DURATION));
        el.textContent = String(Math.round(target * (1 - Math.pow(1 - p, 3))));
        if (p < 1) window.requestAnimationFrame(show);
      }
      window.requestAnimationFrame(show);
      // A tab in the background draws no frames: still end on the right number.
      setTimeout(function () { el.textContent = String(target); }, DELAY + DURATION + 400);
    });
  }

  // The header gets a shadow once the page is scrolled (it stays on top on wide screens).
  function setupHeader() {
    var header = document.querySelector('.site-header');
    if (!header) return;
    var queued = false;
    function update() {
      queued = false;
      header.classList.toggle('is-scrolled', (window.pageYOffset || document.documentElement.scrollTop || 0) > 8);
    }
    window.addEventListener('scroll', function () {
      if (queued) return;
      queued = true;
      if (window.requestAnimationFrame) window.requestAnimationFrame(update);
      else update();
    }, { passive: true });
    update();
  }

  function start() {
    setupLive();
    setupReveal();
    setupTour();
    setupDownloads();
    setupGlow();
    setupParallax();
    setupCounters();
    setupHeader();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
