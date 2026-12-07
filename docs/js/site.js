/* FastCompute website: the scroll walkthrough and the download links. Plain JavaScript, no libraries.
   The only network request is one GitHub API call for the newest release. If it fails, the page still works. */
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

  // Download buttons: they point at the Releases page until the newest release says which files to use.
  function setupDownloads() {
    var targets = [
      { id: 'dl-windows', match: function (name) { return /^FastCompute-Setup.*\.exe$/i.test(name); } },
      { id: 'dl-android', match: function (name) { return /\.apk$/i.test(name); } }
    ].map(function (t) {
      return { link: document.getElementById(t.id), meta: document.getElementById(t.id + '-meta'), match: t.match };
    }).filter(function (t) {
      return t.link && t.meta;
    });
    if (!targets.length) return;

    function comingSoon(t) {
      t.link.href = RELEASES_URL;
      t.meta.textContent = 'Coming soon';
      t.meta.setAttribute('data-state', 'soon');
    }

    function sizeText(bytes) {
      if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
      return Math.max(1, Math.round(bytes / 1024)) + ' KB';
    }

    function usable(asset) {
      return !!asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string' &&
        asset.browser_download_url.indexOf(DOWNLOAD_PREFIX) === 0 && typeof asset.size === 'number' &&
        isFinite(asset.size) && asset.size > 0;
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
        t.link.href = asset.browser_download_url;
        t.meta.textContent = (tag ? 'Version ' + tag + ' \u00b7 ' : '') + sizeText(asset.size);
        t.meta.setAttribute('data-state', 'ready');
      });
      if (tag) {
        toArray(document.querySelectorAll('[data-version]')).forEach(function (el) { el.textContent = tag; });
      }
    }

    function fail() {
      targets.forEach(comingSoon);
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
          if (!res.ok) throw new Error('GitHub answered ' + res.status);
          return res.json();
        })
        .then(apply, fail)
        .catch(fail)
        .then(function () { clearTimeout(timer); });
    } catch (e) {
      clearTimeout(timer);
      fail();
    }
  }

  function start() {
    setupReveal();
    setupTour();
    setupDownloads();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
