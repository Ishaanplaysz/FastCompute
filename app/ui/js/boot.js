'use strict';
// The "Starting your computer" window (boot.html?id=<rentalId>, opened by the main process for one mini-PC): the start
// progress, the mini-PC's screen while it starts (the text it prints; it comes from the host, so it is only ever shown
// as text), and when it is ready: the main window opens it (terminal or Ubuntu desktop) and this window closes.
// Closing this window never stops the computer.
// While the host is still getting Ubuntu ready (one time), the window shows THAT first: "Getting Ubuntu ready" with the
// host's real progress (it moves every second: MB downloaded, parts installed), its screen, and two ways out:
// "Use Alpine instead (starts now)" and "Cancel computer".
(function () {
  const { h, setText, show, num, ui } = FC;
  const rentalId = new URLSearchParams(location.search).get('id') || '';
  // 'ubuntu2604' = Ubuntu 26.04, 'ubuntu2610' = Ubuntu 26.10 (FC.osName); every Ubuntu is a
  // desktop, except a Server (edition 'server', V0.0.2.1: "Ubuntu 26.04 Server").
  const osNameOf = (os, edition) => FC.osName(os, edition) || '';
  // Rough seconds left when each step starts (not used while Ubuntu gets ready: that shows the real numbers).
  const TYPICAL = {
    small: { asking: 45, disk: 40, booting: 25, connecting: 5 },
    ubuntu: { asking: 150, disk: 145, image: 150, booting: 120, connecting: 10 },
  };
  const FAILED = { error: 'Your computer could not start', ended: 'Your computer stopped', denied: 'Your computer stopped', out_of_credit: 'Your computer stopped' };
  const POLL_MS = 1000;
  const AUTO_OPEN_MS = 2000;
  // With the login (username and password) on screen, a little longer, so it can be read (Show or Copy stops it).
  const AUTO_OPEN_LOGIN_MS = 6000;
  const openedAt = Date.now();

  let refs = null;
  let stepKey = '';
  let stepSince = 0;
  let imageSamples = [];
  let stickToBottom = true;
  let shownKey = '';
  let finished = false; // ready or failed: stop asking
  let autoTimer = 0;
  let autoPending = false;
  let readyAt = 0;
  let opening = false;
  let callFailures = 0;
  let cancelled = false;
  let storageOnStop = null;

  function build() {
    const root = document.getElementById('boot');
    const r = (refs = {});
    r.icon = h('div', { class: 'boot-icon', aria: { hidden: 'true' } }, FC.icon('cpu'));
    r.title = h('h1', { class: 'boot-title', id: 'boot-title', text: 'Starting your computer' });
    r.sub = h('p', { class: 'boot-sub', id: 'boot-sub' });
    r.step = h('span', { class: 'boot-step', id: 'boot-step', text: 'Getting ready…' });
    r.pct = h('span', { class: 'boot-pct num', id: 'boot-pct', text: '0%' });
    r.fill = h('span', { class: 'progress-fill' });
    r.bar = h('div', {
      class: 'progress boot-progress', id: 'boot-progress', role: 'progressbar',
      aria: { valuemin: '0', valuemax: '100', valuenow: '0', label: 'Starting your computer' },
    }, r.fill);
    r.eta = h('p', { class: 'boot-eta', id: 'boot-eta', aria: { live: 'polite' } });
    r.detail = h('p', { class: 'boot-detail', id: 'boot-detail', hidden: true });
    r.free = h('p', { class: 'boot-free', id: 'boot-free', text: FC.pcBilling });
    // When it is ready: username fc and this computer's own password (for sudo inside it).
    r.login = ui.loginRow({ id: 'boot-login', onUse: () => stopAuto() });
    r.login.el.classList.add('boot-login');
    r.problem = h('div', { class: 'boot-problem', id: 'boot-problem', role: 'alert', hidden: true });
    r.wait = h('p', { class: 'boot-screen-wait', id: 'boot-screen-wait', text: "Waiting for the computer's screen…" });
    r.text = h('pre', { class: 'boot-screen-text', id: 'boot-screen-text', hidden: true });
    r.screen = h('div', { class: 'boot-screen', id: 'boot-screen', tabindex: '0', role: 'region', aria: { label: "Your computer's screen" } }, r.wait, r.text);
    r.note = h('p', { class: 'boot-note', id: 'boot-note', text: 'Closing this window does not stop your computer. It keeps starting. You can open it from My stuff.' });
    r.alpine = ui.button('Use Alpine instead (starts now)', { kind: 'soft', id: 'boot-alpine', icon: 'terminal', onClick: useAlpine });
    r.alpine.hidden = true;
    r.cancel = ui.button('Cancel computer', { kind: 'ghost', id: 'boot-cancel', onClick: cancelComputer });
    r.cancel.hidden = true;
    r.choices = h('div', { class: 'boot-choices', id: 'boot-choices', hidden: true }, r.alpine, r.cancel);
    r.close = ui.button('Close', { kind: 'soft', id: 'boot-close', onClick: closeWindow });
    r.open = ui.button('Open my computer', { kind: 'primary', id: 'boot-open', icon: 'play', onClick: () => openComputer(false) });
    r.open.hidden = true;
    root.append(
      h('header', { class: 'boot-head' }, r.icon, h('div', { class: 'boot-titles' }, r.title, r.sub)),
      h('section', { class: 'boot-status', aria: { label: 'How far it is' } },
        h('div', { class: 'boot-step-row' }, r.step, r.pct), r.bar, r.eta, r.detail, r.choices),
      r.free, r.login.el, r.problem, r.screen,
      h('footer', { class: 'boot-foot' }, r.note, h('div', { class: 'boot-actions' }, r.close, r.open)),
    );
    r.screen.addEventListener('scroll', () => {
      stickToBottom = r.screen.scrollTop + r.screen.clientHeight >= r.screen.scrollHeight - 24;
    });
  }

  function timeLeft(sec) {
    if (sec <= -10) return 'Taking a bit longer than usual…';
    if (sec <= 15) return 'Almost ready…';
    if (sec <= 45) return 'Less than a minute left';
    if (sec <= 90) return 'About 1 minute left';
    return `About ${Math.round(sec / 60)} minutes left`;
  }

  // A rough guess, never a promise: the typical time for this step, counted down from when this window saw it start.
  function etaText(info) {
    const s = info.start;
    if (info.state === 'requested') return 'Waiting for the host to say yes.';
    if (!s) return '';
    const now = Date.now();
    if (s.step !== stepKey) {
      stepKey = s.step;
      stepSince = now;
      imageSamples = [];
    }
    if (s.step === 'image') {
      const done = Math.max(0, Math.min(100, (num(s.pct) - 20) / 0.4)); // how far the Ubuntu setup is, 0..100
      imageSamples = imageSamples.filter((x) => now - x[0] <= 120000);
      imageSamples.push([now, done]);
      const [t0, p0] = imageSamples[0];
      if (now - t0 >= 8000 && done > p0) {
        const perSecond = (done - p0) / ((now - t0) / 1000);
        return timeLeft((100 - done) / perSecond + TYPICAL.ubuntu.image);
      }
      if (now - stepSince > 90000) return 'Taking a bit longer than usual…';
      return 'Getting Ubuntu ready the first time. This can take a few minutes.';
    }
    const typical = TYPICAL[FC.isDesktopOs(info.os) ? 'ubuntu' : 'small'][s.step];
    return typical ? timeLeft(typical - (now - stepSince) / 1000) : '';
  }

  function setProgress(pct, label) {
    const exact = Math.max(0, Math.min(100, num(pct)));
    const p = Math.floor(exact);
    setText(refs.step, label);
    setText(refs.pct, `${p}%`);
    refs.fill.style.width = `${exact}%`; // moves a little every second, even between whole numbers
    refs.bar.setAttribute('aria-valuenow', String(p));
    refs.bar.setAttribute('aria-valuetext', `${label}, ${p}%`);
  }

  function setDetail(text) {
    setText(refs.detail, text || '');
    show(refs.detail, !!text);
  }

  function renderScreen(info) {
    const lines = Array.isArray(info.lines) ? info.lines.map((l) => String(l)) : [];
    const key = `${lines.length}\n${lines[0] || ''}\n${lines[lines.length - 1] || ''}`;
    if (key !== shownKey) {
      shownKey = key;
      refs.text.textContent = lines.join('\n'); // text only: the host is not trusted
      show(refs.text, lines.length > 0);
      if (stickToBottom) refs.screen.scrollTop = refs.screen.scrollHeight;
    }
    let wait = '';
    if (!lines.length) {
      if (info.screen === 'none' && !finished) wait = "This computer can't show its screen here. The bar above still shows how far it is.";
      else if (!finished) wait = "Waiting for the computer's screen…";
    }
    setText(refs.wait, wait);
    show(refs.wait, !!wait);
    show(refs.screen, lines.length > 0 || !!wait);
  }

  function setTitle(text) {
    if (refs.title.textContent !== text) {
      setText(refs.title, text);
      document.title = text;
    }
  }

  // The two ways out while it is not on yet: "Use Alpine instead" (only while the host gets Ubuntu ready, or could
  // not) and "Cancel computer".
  function setActions(info) {
    show(refs.alpine, !finished && !!info.canUseAlpine);
    show(refs.cancel, !finished && !cancelled && info.found !== false);
    show(refs.choices, !refs.alpine.hidden || !refs.cancel.hidden);
  }

  function render(info) {
    const osName = osNameOf(info.os, info.edition);
    const host = info.hostName || info.host || '';
    setText(refs.sub, [osName, host ? `Runs on ${host}` : ''].filter(Boolean).join(' · '));
    const wantIcon = FC.hasDesktop(info) ? 'desktop' : FC.isDesktopOs(info.os) ? 'server' : 'cpu';
    if (refs.icon.dataset.icon !== wantIcon) {
      refs.icon.dataset.icon = wantIcon;
      refs.icon.replaceChildren(FC.icon(wantIcon));
    }
    if (!info.found) {
      // Right after renting, this PC may not know the new computer for a moment.
      if (Date.now() - openedAt < 20000) {
        setProgress(5, 'Asking the host');
        setText(refs.eta, '');
        renderScreen(info);
        return;
      }
      fail('Your computer could not start', info.message || 'This computer is not in your list any more.');
      renderScreen(info);
      return;
    }
    storageOnStop = info.storageOnStop;
    setText(refs.free, FC.pcBilling + (storageOnStop ? ' Storage is billed separately.' : ''));
    if (FAILED[info.state]) {
      if (cancelled) done('Cancelled', 'Check My stuff for any remaining rentals.');
      else fail(FAILED[info.state], info.message || 'It stopped before it was ready.');
      renderScreen(info);
      return;
    }
    if (info.ready) {
      ready(info);
      renderScreen(info);
      return;
    }
    const s = info.start || { pct: 95, step: 'connecting', text: 'Connecting' };
    const prep = s.step === 'image' && s.prep && typeof s.prep === 'object' ? s.prep : null;
    if (prep) {
      // The host is getting a system ready (one time): its own real progress, not a guess. prep.name: which Ubuntu
      // ("Ubuntu 26.04"; older hosts send none).
      const ubuntu = prep.what !== 'small';
      const name = (prep.name && String(prep.name)) || (FC.isDesktopOs(info.os) && info.os !== 'ubuntu' ? osName : 'Ubuntu');
      setTitle(ubuntu ? `Getting ${name} ready` : 'Getting your computer ready');
      setProgress(prep.pct, prep.label || `Getting ${name} ready`);
      setText(refs.eta, ubuntu ? `This PC gets ${name} ready one time. Then your computer starts right here.`
        : 'This PC gets ready one time. Then your computer starts right here.');
      setDetail(String(prep.detail || ''));
    } else {
      setTitle('Starting your computer');
      setProgress(s.pct, s.text || 'Starting…');
      setText(refs.eta, etaText(info));
      const msg = String(info.message || '');
      setDetail(msg && !/^(Starting|Ready)…?$/.test(msg) && msg !== s.text ? msg : '');
    }
    // The Ubuntu setup could not finish: say so (it can still switch to Alpine).
    const problem = info.canUseAlpine && !prep && /could not get Ubuntu[\w .]* ready/i.test(String(info.message || '')) ? String(info.message) : '';
    setText(refs.problem, problem);
    show(refs.problem, !!problem);
    setActions(info);
    renderScreen(info);
  }

  async function useAlpine() {
    try {
      await ui.busy(refs.alpine, () => FC.call('rental.useAlpine', { rentalId }), 'Switching…');
      FC.toast('success', 'Switched to Alpine Linux. It starts now.');
      stepKey = '';
      show(refs.alpine, false);
    } catch (_) {
      // the toast says why
    }
  }

  async function cancelComputer() {
    const ok = await FC.confirm({
      title: 'Cancel this computer?',
      text: `The PC and its GPUs will stop. Any use so far still counts. ${(FC.state?.rentals || []).find((r) => r.id === rentalId)?.space ? `${FC.spaceStopText} ` : ''}${FC.storageStopText(storageOnStop)}`.trim(),
      yes: 'Cancel it',
      no: 'Keep waiting',
      danger: true,
    });
    if (!ok) return;
    try {
      await ui.busy(refs.cancel, () => FC.call('rental.end', { rentalId }), 'Cancelling…');
      cancelled = true;
      done('Cancelled', storageOnStop === 'keep' ? 'Storage is still on. Stop copies in My stuff.' : 'Check Wallet for any charges.');
    } catch (_) {
      // toast already shown
    }
  }

  // Cancelled by me: a calm ending (not a failure), and the window closes by itself.
  function done(title, message) {
    if (finished) return;
    finished = true;
    clearTimeout(autoTimer);
    setTitle(title);
    setText(refs.step, title);
    setText(refs.eta, message);
    setDetail('');
    show(refs.free, false);
    show(refs.problem, false);
    show(refs.alpine, false);
    show(refs.cancel, false);
    show(refs.choices, false);
    show(refs.open, false);
    setText(refs.note, 'This window closes by itself.');
    setTimeout(closeWindow, 2500);
  }

  function ready(info) {
    finished = true;
    setTitle('Your computer is ready!');
    refs.bar.classList.add('is-done');
    setProgress(100, 'Ready');
    setText(refs.eta, 'Opening it for you…');
    setDetail('');
    show(refs.problem, false);
    show(refs.alpine, false);
    show(refs.cancel, false);
    show(refs.choices, false);
    setText(refs.free, `It's on now, so it uses your ${info.payWith === 'cash_hours' ? 'Bonus hours' : 'credits'}. Stop it in My stuff when you're done.`);
    setText(refs.note, FC.hasDesktop(info) ? 'It opens as a desktop in the FastCompute window.' : 'It opens as a terminal in the FastCompute window.');
    show(refs.open, true);
    const login = info.login && typeof info.login === 'object' ? info.login : null;
    refs.login.set(login, rentalId, info.os);
    readyAt = Date.now();
    armAuto(login ? AUTO_OPEN_LOGIN_MS : AUTO_OPEN_MS);
    if (!login && !('login' in info)) probeLogin();
  }

  // Opens the computer by itself after ms (Show or Copy on the login stops it: then "Open my computer" does it).
  function armAuto(ms) {
    clearTimeout(autoTimer);
    autoPending = true;
    autoTimer = setTimeout(() => {
      autoPending = false;
      openComputer(true);
    }, ms);
  }
  function stopAuto() {
    clearTimeout(autoTimer);
    autoPending = false;
  }

  // An engine that does not send the login in rental.bootConsole: ask for it once (an older engine has none: no row).
  async function probeLogin() {
    let res = null;
    try {
      res = await FC.call('rental.login', { rentalId }, { quiet: true });
    } catch (_) {
      return;
    }
    if (!res || typeof res !== 'object') return;
    refs.login.set({ username: res.username, status: res.status || (res.password ? 'ready' : 'pending') }, rentalId, (FC.state?.rentals || []).find((r) => r.id === rentalId)?.os);
    if (autoPending) armAuto(Math.max(0, readyAt + AUTO_OPEN_LOGIN_MS - Date.now()));
  }

  function fail(title, message) {
    finished = true;
    clearTimeout(autoTimer);
    setTitle(title);
    refs.bar.classList.add('is-failed');
    setText(refs.step, 'Stopped');
    setText(refs.eta, '');
    setDetail('');
    setText(refs.problem, message);
    show(refs.problem, true);
    setText(refs.note, 'You can close this window.');
    show(refs.open, false);
    show(refs.alpine, false);
    show(refs.cancel, false);
    show(refs.choices, false);
  }

  async function openComputer(auto) {
    stopAuto();
    if (opening) return;
    opening = true;
    let opened = false;
    try {
      opened = await FC.appWindow('openComputer', { rentalId, auto: auto === true });
    } catch (_) {
      opened = false;
    }
    if (opened) {
      closeWindow();
      return;
    }
    opening = false;
    setText(refs.eta, 'Open it from My stuff in the FastCompute window.');
  }

  async function closeWindow() {
    clearTimeout(autoTimer);
    let closed = false;
    try {
      closed = await FC.appWindow('close');
    } catch (_) {
      closed = false;
    }
    if (!closed) window.close();
  }

  async function poll() {
    if (finished) return;
    try {
      const info = await FC.call('rental.bootConsole', { rentalId }, { quiet: true });
      callFailures = 0;
      if (info && typeof info === 'object') render(info);
    } catch (e) {
      callFailures += 1;
      if (callFailures >= 3) setDetail("Can't reach FastCompute right now. Trying again…");
    }
    if (!finished) setTimeout(poll, POLL_MS);
  }

  async function start() {
    build();
    try {
      await FC.apiReady;
    } catch (e) {
      fail('Your computer could not start', 'FastCompute could not start this window. Please close it.');
      return;
    }
    if (!rentalId) {
      fail('Your computer could not start', 'This window does not know which computer to show.');
      return;
    }
    poll();
  }

  start();
})();
