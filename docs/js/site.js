(function () {
  'use strict';

  var REPO = 'Ishaanplaysz/FastCompute';
  var API_URL = 'https://api.github.com/repos/' + REPO + '/releases/latest';
  var RELEASES_URL = 'https://github.com/' + REPO + '/releases';
  var CACHE_KEY = 'fastcompute-latest-release';

  function byId(id) {
    return document.getElementById(id);
  }

  // Keep links to the old walkthrough pointing at the matching instructions.
  function followLink() {
    var id = window.location.hash.slice(1);
    var guide;
    if (id === 'share' || id === 'share-steps') guide = byId('share');
    if (id === 'rent' || id === 'rent-steps' || id === 'sign-in' || id === 'build') guide = byId('rent');
    if (guide && !guide.checked) {
      guide.checked = true;
      // The browser couldn't scroll to a step while its guide was hidden.
      byId(id).scrollIntoView();
    }
    if (id === 'credits' || id === 'wallet') byId('credits').open = true;
    if (id === 'safety') byId('safety').open = true;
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
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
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
    meta.textContent = (tag ? 'Version ' + tag + ' \u00b7 ' : '') + sizeText(asset.size);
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
      byId('latest-label').textContent = 'Latest: ' + tag + ' release notes';
      var when = new Date(release.published_at);
      if (release.published_at && !isNaN(when.getTime())) {
        byId('dl-released').textContent = 'PC release ' + tag + ' \u00b7 ' +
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

  followLink();
  window.addEventListener('hashchange', followLink);
  document.querySelector('.welcome').addEventListener('click', function () { byId('credits').open = true; });
  loadDownloads();
})();
