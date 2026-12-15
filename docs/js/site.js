/* FastCompute website: the moving sky, the scroll walkthrough, the download links and the small animations. Plain
   JavaScript, no libraries. The only network request is one GitHub API call for the newest release. If it fails, the
   page still works. The sky behind the page moves with the scroll (colour lights glide to the colours of each part
   of the page, the stars rise slower than the page). Other animations: text slides in when it scrolls into view, the
   200 free credits count up, cards light up under the mouse and the network of PCs at the top moves a little with it,
   the header gets a shadow once the page scrolls, and the tour screen shines when it changes. Endless animations in
   site.css run only while their section is on screen (.is-live). This script changes the look only with classes, CSS
   custom properties and the transform and opacity of the sky, all set through element.style (CSSOM), which the
   Content-Security-Policy allows. With prefers-reduced-motion nothing moves. */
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

  // The header gets a shadow once the page is scrolled (it stays on top on wide screens). The scroll position is read
  // right after a frame, where reading it costs no extra style pass (see the sky).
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
      setTimeout(update, 0);
    }, { passive: true });
    update();
  }

  // The sky behind the page (drawn by site.css) moves with the scroll. Every part of the page has a "mood": where
  // the 5 colour lights are (x and y in % of the screen), how big (1 = normal) and how strong (0 to 1). In this
  // order: blue, violet, green, teal, orange. An element with data-mood="..." is where its mood is fully there;
  // between two of them the lights glide from one mood to the next. "hero" must match the values in site.css.
  var MOODS = {
    hero: [[16, 20, 1.15, 0.9], [86, 28, 1.05, 0.75], [60, 115, 0.8, 0], [6, 86, 0.85, 0.35], [94, 104, 0.7, 0]],
    power: [[10, 28, 0.95, 0.75], [90, 20, 0.9, 0.65], [14, 84, 0.9, 0.55], [52, 118, 0.7, 0.1], [88, 82, 0.85, 0.5]],
    start: [[8, 62, 1, 0.6], [50, 6, 1.1, 0.65], [94, 70, 0.9, 0.55], [72, 112, 0.7, 0.15], [26, 112, 0.6, 0]],
    tour: [[26, 46, 1.25, 0.75], [82, 24, 0.95, 0.5], [8, 98, 0.7, 0.15], [94, 82, 0.85, 0.4], [60, 120, 0.6, 0]],
    build: [[20, 28, 1.1, 0.65], [88, 60, 1.1, 0.6], [42, 112, 0.7, 0.1], [8, 88, 0.85, 0.35], [90, 112, 0.6, 0]],
    share: [[28, 72, 1, 0.5], [70, 18, 0.95, 0.45], [90, 66, 1.05, 0.55], [6, 22, 0.85, 0.35], [50, 120, 0.6, 0]],
    wallet: [[14, 70, 0.95, 0.45], [86, 84, 0.85, 0.35], [40, 118, 0.7, 0.1], [8, 18, 0.8, 0.25], [82, 26, 1.1, 0.55]],
    phone: [[14, 24, 0.95, 0.45], [88, 88, 0.85, 0.35], [30, 56, 1.3, 0.62], [86, 30, 0.95, 0.45], [70, 118, 0.6, 0]],
    safety: [[30, 40, 1.2, 0.65], [78, 72, 1.05, 0.5], [12, 104, 0.6, 0.05], [92, 18, 0.95, 0.45], [96, 96, 0.7, 0.12]],
    help: [[70, 30, 1, 0.5], [24, 56, 1.2, 0.65], [50, 118, 0.7, 0.1], [92, 86, 0.85, 0.3], [10, 112, 0.6, 0]],
    download: [[10, 84, 0.95, 0.45], [92, 90, 0.85, 0.3], [50, 40, 1.4, 0.66], [88, 16, 0.95, 0.4], [28, 118, 0.6, 0]],
    faq: [[84, 28, 1.05, 0.55], [16, 70, 1.05, 0.5], [50, 116, 0.8, 0.1], [50, -10, 0.85, 0.25], [92, 112, 0.6, 0]],
    end: [[50, 92, 1.2, 0.55], [18, 80, 1, 0.4], [84, 88, 0.9, 0.3], [50, 120, 0.8, 0.1], [92, 120, 0.6, 0]]
  };

  // The sky follows the scroll softly: the colour lights glide to the mood of the part you are reading (with a slow
  // wave on top, so they also move inside long parts), the far stars rise at 6% of the scroll and the near ones at
  // 16% (they wrap around, see --tile in site.css), the stars stretch a little when you scroll fast, and the network
  // of PCs at the top sinks slower than the page, grows a little and fades away. Each frame only writes the transform
  // and opacity values that changed. The page layout is read only between frames, and the moods are measured again
  // only when the window or the page changes size. With prefers-reduced-motion the sky stays as it is at the top.
  function setupSky() {
    var sky = document.querySelector('.sky');
    if (!sky || !window.requestAnimationFrame) return;
    function rec(el) { return { el: el, v: {} }; }
    var orbs = toArray(sky.querySelectorAll('.orb')).map(rec);
    var layers = toArray(sky.querySelectorAll('.stars')).map(function (el, i) {
      var r = rec(el);
      r.speed = i === 0 ? 0.06 : 0.16;
      r.tile = 0;
      return r;
    });
    var hero = document.querySelector('.hero');
    var net = hero && hero.querySelector('.hero-net');
    net = net ? rec(net) : null;
    var all = orbs.concat(layers, net ? [net] : []);
    var marks = toArray(document.querySelectorAll('[data-mood]'));
    var anchors = [];
    var mood = MOODS.hero.map(function (o) { return o.slice(); });
    var heroH = 1;
    var half = 400;
    var on = false;
    var queued = false;
    var reading = false;
    var target = 0;
    var shown = 0;
    var last = 0;
    var speed = 0;
    var lastTime = 0;
    var timer = 0;

    function scrollTop() {
      return window.pageYOffset || document.documentElement.scrollTop || 0;
    }

    function put(r, name, value) {
      if (r.v[name] === value) return;
      r.v[name] = value;
      r.el.style.setProperty(name, value);
    }

    // Where each mood is fully there: when the top of its part reaches the middle of the screen.
    function measure() {
      var vh = window.innerHeight || document.documentElement.clientHeight || 1;
      var top = scrollTop();
      var maxY = Math.max(0, document.documentElement.scrollHeight - vh);
      target = top;
      half = vh / 2;
      heroH = hero ? Math.max(1, hero.offsetHeight) : vh;
      anchors = [];
      marks.forEach(function (el) {
        var m = MOODS[el.getAttribute('data-mood')];
        if (!m) return;
        var y = Math.max(0, Math.min(maxY, Math.round(el.getBoundingClientRect().top + top - vh * 0.5)));
        if (anchors.length && y < anchors[anchors.length - 1].y) y = anchors[anchors.length - 1].y;
        anchors.push({ y: y, m: m });
      });
      layers.forEach(function (l) {
        l.tile = parseFloat(window.getComputedStyle(l.el).getPropertyValue('--tile')) || 0;
      });
    }

    function blend(y) {
      var n = anchors.length;
      if (!n) return;
      var a = anchors[n - 1];
      var b = a;
      var t = 0;
      for (var i = 0; i < n - 1; i++) {
        if (y < anchors[i + 1].y) {
          a = anchors[i];
          b = anchors[i + 1];
          t = Math.max(0, (y - a.y) / (b.y - a.y));
          break;
        }
      }
      // Straight from one mood to the next (no slow start), so even a small scroll moves the lights.
      for (var o = 0; o < mood.length; o++) {
        for (var k = 0; k < 4; k++) mood[o][k] = a.m[o][k] + (b.m[o][k] - a.m[o][k]) * t;
      }
    }

    function paint() {
      blend(shown);
      var warp = Math.min(1, Math.abs(speed) / 3000);
      orbs.forEach(function (r, i) {
        var m = mood[i];
        if (!m) return;
        // The wave is 0 at the top of the page, so the first frame looks exactly like site.css.
        var x = m[0] + 3.5 * (Math.sin(shown / 1300 + i * 1.7) - Math.sin(i * 1.7));
        var y = m[1] + 3 * (Math.cos(shown / 1700 + i * 2.3) - Math.cos(i * 2.3));
        put(r, 'transform', 'translate3d(' + x.toFixed(2) + 'vw, ' + y.toFixed(2) + 'vh, 0) scale(' + (m[2] * (1 + warp * 0.05)).toFixed(3) + ')');
        put(r, 'opacity', m[3].toFixed(3));
      });
      // Each star layer moves up (wrapping every tile) and stretches around the middle of the screen.
      var stretch = 1 + warp * 0.9;
      layers.forEach(function (l) {
        var up = shown * l.speed;
        if (l.tile > 0) up %= l.tile;
        var y = half - (half + up) * stretch;
        put(l, 'transform', 'translate3d(0, ' + y.toFixed(1) + 'px, 0) scaleY(' + stretch.toFixed(3) + ')');
      });
      if (net) {
        var p = Math.min(1, shown / heroH);
        put(net, 'transform', 'translate3d(0, ' + (Math.min(shown, heroH) * 0.35).toFixed(1) + 'px, 0) scale(' + (1 + p * 0.12).toFixed(3) + ')');
        put(net, 'opacity', (1 - p * 0.85).toFixed(3));
      }
    }

    function frame(now) {
      queued = false;
      if (!on) return;
      var dt = lastTime ? Math.min(0.1, Math.max(0.001, (now - lastTime) / 1000)) : 1 / 60;
      lastTime = now;
      speed += ((target - last) / dt - speed) * (1 - Math.exp(-dt / 0.12));
      last = target;
      shown += (target - shown) * (1 - Math.exp(-dt / 0.09));
      if (Math.abs(target - shown) < 0.5) shown = target;
      if (Math.abs(speed) < 4) speed = 0;
      paint();
      if (shown !== target || speed !== 0) ask();
      else lastTime = 0;
    }

    function ask() {
      if (queued || !on) return;
      queued = true;
      window.requestAnimationFrame(frame);
    }

    // Reading the scroll position makes the browser bring every style up to date first. Inside a frame the CSS
    // animations of the page have just changed, so reading there would cost a whole extra style pass. Right after
    // a frame it costs nothing: the scroll event asks for a read then, and the next frame uses it.
    function read() {
      reading = false;
      if (!on) return;
      target = scrollTop();
      ask();
    }

    function onScroll() {
      if (reading || !on) return;
      reading = true;
      setTimeout(read, 0);
    }

    function remeasure() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (!on) return;
        measure();
        ask();
      }, 120);
    }

    function setOn(want) {
      if (want === on) return;
      on = want;
      if (on) {
        measure();
        shown = last = target;
        speed = 0;
        lastTime = 0;
        ask();
        return;
      }
      // Less motion: back to the still sky from site.css.
      all.forEach(function (r) {
        for (var name in r.v) {
          if (Object.prototype.hasOwnProperty.call(r.v, name)) r.el.style.removeProperty(name);
        }
        r.v = {};
      });
    }

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', remeasure);
    window.addEventListener('load', remeasure);
    // The page gets taller when an answer opens or a picture loads: the moods move with their parts.
    if ('ResizeObserver' in window) new window.ResizeObserver(remeasure).observe(document.body);
    setOn(!(lessMotion && lessMotion.matches));
    onMediaChange(lessMotion, function () { setOn(!lessMotion.matches); });
  }

  function start() {
    setupSky();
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
