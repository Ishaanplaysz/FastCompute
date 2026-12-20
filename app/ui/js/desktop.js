'use strict';
// Full-window desktop for a rented Ubuntu PC. The screen itself is shown by desktop.html (noVNC) in a frame:
// that page is the only one allowed to connect to ws://127.0.0.1, the engine's local address for the screen.
(function () {
  const { h, setText, show, num, ui } = FC;
  // noVNC floors fractional pixels. Rounding up at 125/150% scale forces a redraw just after connecting.
  const clampSize = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(num(v, lo))));
  let layer = null;
  let refs = null;
  let session = null; // { rental, gen, live, tries, busyText, retryTimer, slowTimer }
  // A screen that drops (or can't connect yet) while the PC still runs tries again by itself, up to MAX_TRIES times;
  // a screen that never answers counts as failed after CONNECT_MS (16 Dec 2026: a frozen host left this window on
  // "Connecting…" until the renter pressed Stop).
  const MAX_TRIES = 8;
  const CONNECT_MS = 45000;

  function build() {
    layer = document.getElementById('desktop-layer');
    const title = h('div', { class: 'term-title', id: 'desktop-title' });
    const hint = h('div', { class: 'term-hint', text: 'In full screen, move to the top center for controls.' });
    const status = h('span', { class: 'term-status', id: 'desktop-status' });
    const full = ui.button('Full screen', { kind: 'soft', size: 'sm', id: 'desktop-fullscreen' });
    full.addEventListener('click', toggleFullScreen);
    const close = ui.button('Close', { kind: 'soft', size: 'sm', icon: 'x', id: 'desktop-close' });
    close.addEventListener('click', () => FC.closeDesktop());
    const coverText = h('p', { class: 'desktop-cover-text', id: 'desktop-cover-text' });
    const coverBar = h('div', { class: 'progress progress-moving desktop-cover-bar' }, h('span', { class: 'progress-fill' }));
    const again = ui.button('Reconnect', { kind: 'primary', id: 'desktop-reconnect' });
    again.addEventListener('click', () => {
      if (!session || session.ended) return;
      session.tries = 0;
      connect(session);
    });
    const coverIcon = h('span', { class: 'desktop-cover-icon', aria: { hidden: 'true' } }, FC.icon('desktop', 30));
    const cover = h('div', { class: 'desktop-cover', id: 'desktop-cover', role: 'status', aria: { live: 'polite' } }, coverIcon, coverText, coverBar, again);
    const stage = h('div', { class: 'desktop-stage', id: 'desktop-stage', tabIndex: -1 }, cover);
    const icon = h('span', { class: 'term-icon', aria: { hidden: 'true' } }, FC.icon('desktop', 20));
    layer.append(h('div', { class: 'term-bar' }, icon, h('div', { class: 'term-titles' }, title, hint), status, full, close), stage);
    refs = { title, status, full, cover, coverText, coverBar, again, stage, frame: null, demo: null };
  }

  function setStatus(text, mode) {
    setText(refs.status, text);
    refs.status.dataset.mode = mode;
  }

  // The message over the screen: busy (moving bar) or a problem (Reconnect button). null hides it.
  function setCover(text, busy) {
    show(refs.cover, !!text);
    setText(refs.coverText, text || '');
    show(refs.coverBar, !!busy);
    show(refs.again, !!text && !busy);
  }

  function toggleFullScreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (layer) layer.requestFullscreen().catch(() => FC.toast('warn', 'Full screen is not available right now.'));
  }
  document.addEventListener('fullscreenchange', () => {
    if (refs) ui.setLabel(refs.full, document.fullscreenElement ? 'Exit full screen' : 'Full screen');
    if (layer && document.fullscreenElement === layer) {
      // Release the toolbar's focus even while the viewer is still connecting.
      refs.stage.focus({ preventScroll: true });
      viewer()?.focus();
    }
  });

  function viewer() {
    const w = refs.frame && refs.frame.contentWindow;
    return w && w.fcDesktop ? w.fcDesktop : null;
  }

  // Load noVNC while the PC starts its screen. It cannot connect until desktop.open returns the private URL.
  function loadViewer(fresh) {
    const api = viewer();
    if (api) return Promise.resolve(api);
    if (refs.frame) refs.frame.remove();
    const frame = h('iframe', { class: 'desktop-frame', id: 'desktop-frame', title: 'Ubuntu desktop', src: 'desktop.html' });
    refs.frame = frame;
    return new Promise((resolve) => {
      frame.addEventListener('load', () => {
        // The viewer's modules can finish after the frame's load event.
        const until = Date.now() + 10000;
        const look = () => {
          if (!fresh() || refs.frame !== frame) return resolve(null);
          const api = viewer();
          if (api || Date.now() > until) resolve(api);
          else setTimeout(look, 100);
        };
        look();
      }, { once: true });
      refs.stage.insertBefore(frame, refs.cover);
    });
  }

  // Demo engine (no real PC): a picture of a desktop instead of the real screen.
  function showDemo() {
    if (!refs.demo) {
      refs.demo = h('div', { class: 'desktop-demo', id: 'desktop-demo' },
        h('div', { class: 'desktop-demo-panel' }, h('span', { text: 'Applications' }), h('span', { text: 'Firefox' }), h('span', { text: 'Files' }),
          h('span', { text: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })),
        h('div', { class: 'desktop-demo-body' },
          h('div', {},
            h('p', { class: 'desktop-demo-title', text: 'Ubuntu desktop (demo)' }),
            h('p', { class: 'desktop-demo-text', text: 'In the real app you see and use the PC\'s screen here.' }))));
      refs.stage.insertBefore(refs.demo, refs.cover);
    }
    setCover(null);
    setStatus('Connected', 'ok');
  }

  // Busy over the screen; while it shows, the rental's own words come after it (watch: "Reconnecting…", "Unlocking…").
  function waitCover(me, text) {
    me.busyText = text;
    setCover(text, true);
  }

  function stopScreen(me) {
    viewer()?.disconnect();
    FC.call('desktop.close', { rentalId: me.rental.id }, { quiet: true })
      .catch((e) => console.warn('Could not close the desktop connection:', e.message));
  }

  // Something went wrong while the PC still runs: try again by itself (after 2, 4, 8, then 15 seconds), then show the
  // Reconnect button.
  function problem(me, why) {
    if (session !== me || me.ended) return;
    me.gen++;
    clearTimeout(me.retryTimer);
    clearTimeout(me.slowTimer);
    stopScreen(me);
    if (me.tries < MAX_TRIES) {
      me.tries += 1;
      waitCover(me, `${why} Trying again…`);
      setStatus('Reconnecting…', 'busy');
      me.retryTimer = setTimeout(() => {
        if (session === me && !me.ended) connect(me);
      }, Math.min(15000, 1000 * 2 ** me.tries));
      return;
    }
    me.busyText = null;
    setCover(why, false);
    setStatus('Not connected', 'error');
  }

  async function connect(me) {
    const gen = ++me.gen;
    clearTimeout(me.retryTimer);
    clearTimeout(me.slowTimer);
    const fresh = () => session === me && !me.ended && me.gen === gen;
    waitCover(me, me.tries ? 'Reconnecting to your desktop…' : 'Connecting to your desktop…');
    setStatus(me.tries ? 'Reconnecting…' : 'Connecting…', 'busy');
    const box = refs.stage.getBoundingClientRect();
    const width = clampSize(box.width, 800, 3840);
    const height = clampSize(box.height, 600, 2160);
    const loading = window.fcMock ? null : loadViewer(fresh);
    let res;
    try {
      res = await FC.call('desktop.open', { rentalId: me.rental.id, width, height }, { quiet: true });
    } catch (e) {
      if (!fresh()) return;
      problem(me, `Could not open the desktop. ${e.message}`);
      return;
    }
    if (!fresh()) return;
    if (window.fcMock) {
      me.busyText = null;
      showDemo();
      return;
    }
    const url = res && typeof res.url === 'string' ? res.url : '';
    if (!url) {
      problem(me, 'Could not open the desktop.');
      return;
    }
    // Count a stuck frame load as well as a stalled VNC handshake.
    me.slowTimer = setTimeout(() => {
      if (!fresh()) return;
      problem(me, 'The desktop did not answer.');
    }, CONNECT_MS);
    const api = await loading;
    if (!fresh()) return;
    if (!api) {
      problem(me, 'Could not load the desktop viewer.');
      return;
    }
    api.connect(url, (news) => {
      if (!fresh() || !news) return;
      if (news.type === 'connected') {
        clearTimeout(me.slowTimer);
        me.tries = 0;
        me.busyText = null;
        setCover(null);
        setStatus('Connected', 'ok');
      } else if (news.type === 'failed') {
        problem(me, `Could not connect to the desktop.${news.reason ? ` ${news.reason}` : ''}`);
      } else if (news.type === 'disconnected') {
        problem(me, 'The desktop was disconnected.');
      }
    }, res.fastInput === true);
  }

  // Stops the screen when the rented PC stops (or is gone).
  function watch(me) {
    return (s) => {
      if (session !== me || me.ended) return;
      const r = (s.rentals || []).find((x) => x.id === me.rental.id);
      if (r && !['ended', 'out_of_credit', 'error', 'denied'].includes(r.state)) {
        if (me.busyText) setText(refs.coverText, r.message && r.message !== 'Ready' ? `${me.busyText} (${r.message})` : me.busyText);
        return;
      }
      me.ended = true;
      me.busyText = null;
      clearTimeout(me.retryTimer);
      clearTimeout(me.slowTimer);
      stopScreen(me);
      setCover('This PC is not running any more.', false);
      show(refs.again, false);
      setStatus('Stopped', 'off');
    };
  }

  FC.openDesktop = function (rental) {
    if (!rental || !FC.requireAccount()) return;
    if (FC.noteComputerOpened) FC.noteComputerOpened(rental.id);
    if (session) FC.closeDesktop();
    if (FC.closeTerminal) FC.closeTerminal();
    if (!layer) build();
    const me = { rental, gen: 0, ended: false, tries: 0, busyText: null, retryTimer: null, slowTimer: null };
    me.live = watch(me);
    session = me;
    setText(refs.title, `${FC.osName(rental.os) || 'Ubuntu'} desktop @ ${rental.host || 'Host'}`);
    layer.hidden = false;
    if (FC.live) FC.live.add(me.live);
    connect(me);
  };

  FC.closeDesktop = function () {
    const me = session;
    session = null;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (layer) layer.hidden = true;
    if (!me) return;
    clearTimeout(me.retryTimer);
    clearTimeout(me.slowTimer);
    if (FC.live) FC.live.delete(me.live);
    if (!me.ended) stopScreen(me);
    for (const k of ['frame', 'demo']) {
      if (refs[k]) refs[k].remove();
      refs[k] = null;
    }
  };

  // The desktop belongs to the account that rented the PC: close it when another account takes over.
  if (FC.onAccount) {
    FC.onAccount(() => {
      if (session) FC.closeDesktop();
    });
  }
})();
