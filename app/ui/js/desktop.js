'use strict';
// Full-window desktop for a rented Ubuntu PC. The screen itself is shown by desktop.html (noVNC) in a frame:
// that page is the only one allowed to connect to ws://127.0.0.1, the engine's local address for the screen.
(function () {
  const { h, setText, show, num, ui } = FC;
  const clampSize = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(num(v, lo))));
  let layer = null;
  let refs = null;
  let session = null; // { rental, gen, live }

  function build() {
    layer = document.getElementById('desktop-layer');
    const title = h('div', { class: 'term-title', id: 'desktop-title' });
    const hint = h('div', { class: 'term-hint', text: 'Click inside to use it.' });
    const status = h('span', { class: 'term-status', id: 'desktop-status' });
    const full = ui.button('Full screen', { kind: 'soft', size: 'sm', id: 'desktop-fullscreen' });
    full.addEventListener('click', toggleFullScreen);
    const close = ui.button('Close', { kind: 'soft', size: 'sm', icon: 'x', id: 'desktop-close' });
    close.addEventListener('click', () => FC.closeDesktop());
    const coverText = h('p', { class: 'desktop-cover-text', id: 'desktop-cover-text' });
    const coverBar = h('div', { class: 'progress progress-moving desktop-cover-bar' }, h('span', { class: 'progress-fill' }));
    const again = ui.button('Reconnect', { kind: 'primary', id: 'desktop-reconnect' });
    again.addEventListener('click', () => {
      if (session) connect(session);
    });
    const coverIcon = h('span', { class: 'desktop-cover-icon', aria: { hidden: 'true' } }, FC.icon('desktop', 30));
    const cover = h('div', { class: 'desktop-cover', id: 'desktop-cover', role: 'status', aria: { live: 'polite' } }, coverIcon, coverText, coverBar, again);
    const stage = h('div', { class: 'desktop-stage', id: 'desktop-stage' }, cover);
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
  });

  function viewer() {
    const w = refs.frame && refs.frame.contentWindow;
    return w && w.fcDesktop ? w.fcDesktop : null;
  }

  // Loads desktop.html once per opened desktop; calls back with its viewer (or null when it could not load).
  function withViewer(me, done) {
    const api = viewer();
    if (api) {
      done(api);
      return;
    }
    if (refs.frame) refs.frame.remove();
    const frame = h('iframe', { class: 'desktop-frame', id: 'desktop-frame', title: 'Ubuntu desktop', src: 'desktop.html' });
    refs.frame = frame;
    frame.addEventListener('load', () => {
      // The viewer's modules can finish after the frame's load event: wait for it (up to 10 seconds).
      const until = Date.now() + 10000;
      const look = () => {
        if (session !== me || refs.frame !== frame) return;
        const api = viewer();
        if (api || Date.now() > until) done(api);
        else setTimeout(look, 100);
      };
      look();
    }, { once: true });
    refs.stage.insertBefore(frame, refs.cover);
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

  async function connect(me) {
    const gen = ++me.gen;
    const fresh = () => session === me && me.gen === gen;
    setCover('Connecting to your desktop…', true);
    setStatus('Connecting…', 'busy');
    const box = refs.stage.getBoundingClientRect();
    const width = clampSize(box.width, 800, 3840);
    const height = clampSize(box.height, 600, 2160);
    let res;
    try {
      res = await FC.call('desktop.open', { rentalId: me.rental.id, width, height }, { quiet: true });
    } catch (e) {
      if (!fresh()) return;
      setCover(`Could not open the desktop. ${e.message}`, false);
      setStatus('Not connected', 'error');
      return;
    }
    if (!fresh()) return;
    if (window.fcMock) {
      showDemo();
      return;
    }
    const url = res && typeof res.url === 'string' ? res.url : '';
    if (!url) {
      setCover('Could not open the desktop. Try again in a moment.', false);
      setStatus('Not connected', 'error');
      return;
    }
    withViewer(me, (api) => {
      if (!fresh()) return;
      if (!api) {
        setCover('Could not load the desktop viewer.', false);
        setStatus('Not connected', 'error');
        return;
      }
      api.connect(url, (news) => {
        if (!fresh() || !news) return;
        if (news.type === 'connected') {
          setCover(null);
          setStatus('Connected', 'ok');
        } else if (news.type === 'failed') {
          setCover(`Could not connect to the desktop.${news.reason ? ` ${news.reason}` : ''}`, false);
          setStatus('Not connected', 'error');
        } else if (news.type === 'disconnected') {
          setCover('The desktop was disconnected.', false);
          setStatus('Disconnected', 'error');
        }
      });
    });
  }

  // Stops the screen when the rented PC stops (or is gone).
  function watch(me) {
    return (s) => {
      if (session !== me || me.ended) return;
      const r = (s.rentals || []).find((x) => x.id === me.rental.id);
      if (r && !['ended', 'out_of_credit', 'error', 'denied'].includes(r.state)) return;
      me.ended = true;
      const api = viewer();
      if (api) api.disconnect();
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
    const me = { rental, gen: 0, ended: false };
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
    if (FC.live) FC.live.delete(me.live);
    const api = viewer();
    if (api) api.disconnect();
    for (const k of ['frame', 'demo']) {
      if (refs[k]) refs[k].remove();
      refs[k] = null;
    }
    FC.call('desktop.close', { rentalId: me.rental.id }, { quiet: true }).catch(() => {});
  };

  // The desktop belongs to the account that rented the PC: close it when another account takes over.
  if (FC.onAccount) {
    FC.onAccount(() => {
      if (session) FC.closeDesktop();
    });
  }
})();
