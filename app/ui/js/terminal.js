'use strict';
// Full-window terminal for a rented mini-PC (xterm.js, loaded on first use).
(function () {
  const { h, setText, ui } = FC;
  const FONT = "'Cascadia Mono', 'Cascadia Code', Consolas, 'Courier New', monospace";
  const THEME = {
    background: '#0b0f14', foreground: '#e6edf3', cursor: '#2dd4bf', cursorAccent: '#0b0f14',
    selectionBackground: 'rgba(88,166,255,0.35)',
    black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922', blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
    brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#ffffff',
  };

  let loading = null;
  function loadXterm() {
    if (window.Terminal && window.FitAddon) return Promise.resolve();
    if (!loading) {
      loading = FC.loadScript('vendor/xterm/lib/xterm.js').then(() => FC.loadScript('vendor/xterm-fit/lib/addon-fit.js'));
      loading.catch(() => {
        loading = null;
      });
    }
    return loading;
  }

  let session = null;
  let layer = null;
  let refs = null;

  function buildLayer() {
    layer = document.getElementById('terminal-layer');
    const title = h('div', { class: 'term-title', id: 'term-title' });
    const status = h('span', { class: 'term-status', id: 'term-status' });
    const close = ui.button('Close', { kind: 'soft', size: 'sm', icon: 'x', id: 'term-close' });
    close.addEventListener('click', () => FC.closeTerminal());
    const host = h('div', { class: 'term-host', id: 'term-host' });
    const hint = h('div', { class: 'term-hint', text: 'Type help and press Enter to see what you can do.' });
    // Instant typing: the line is edited here (no waiting for the far-away computer) and sent on Enter.
    const cmd = h('input', { class: 'text-input term-cmd-input', type: 'text', id: 'term-cmd', autocomplete: 'off',
      placeholder: 'Type a command and press Enter', aria: { label: 'Command' } });
    cmd.spellcheck = false;
    const send = ui.button('Run', { kind: 'primary', size: 'sm', icon: 'send', id: 'term-cmd-send' });
    const ctrlc = ui.button('Stop program', { kind: 'soft', size: 'sm', id: 'term-cmd-ctrlc', title: 'Sends Ctrl+C' });
    const cmdBar = h('div', { class: 'term-cmd', id: 'term-cmd-bar' },
      h('span', { class: 'term-cmd-label', text: 'Instant typing' }), cmd, send, ctrlc);
    layer.append(
      h('div', { class: 'term-bar' },
        h('span', { class: 'term-icon', aria: { hidden: 'true' } }, FC.icon('terminal', 20)),
        h('div', { class: 'term-titles' }, title, hint),
        status,
        close),
      h('div', { class: 'term-screen' }, host),
      cmdBar,
    );
    refs = { title, status, host, cmd, send, ctrlc };
    const history = [];
    let back = -1;
    const runLine = () => {
      const me = session;
      if (!me || me.termId === null || me.exited) return;
      const line = cmd.value;
      if (line.trim() && history[history.length - 1] !== line) history.push(line);
      if (history.length > 50) history.shift();
      back = -1;
      cmd.value = '';
      FC.call('terminal.write', { termId: me.termId, data: `${line}\r` }, { quiet: true }).catch(() => {});
    };
    cmd.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runLine();
      } else if (e.key === 'ArrowUp' && history.length) {
        e.preventDefault();
        back = back < 0 ? history.length - 1 : Math.max(0, back - 1);
        cmd.value = history[back];
      } else if (e.key === 'ArrowDown' && back >= 0) {
        e.preventDefault();
        back += 1;
        if (back >= history.length) {
          back = -1;
          cmd.value = '';
        } else cmd.value = history[back];
      } else if (e.key === 'c' && e.ctrlKey && !cmd.value) {
        e.preventDefault();
        ctrlc.click();
      }
    });
    send.addEventListener('click', () => {
      runLine();
      cmd.focus();
    });
    ctrlc.addEventListener('click', () => {
      const me = session;
      if (me && me.termId !== null && !me.exited) FC.call('terminal.write', { termId: me.termId, data: '\x03' }, { quiet: true }).catch(() => {});
      cmd.focus();
    });
  }

  function setStatus(text, mode) {
    setText(refs.status, text);
    refs.status.dataset.mode = mode;
  }

  function fitNow(me) {
    try {
      me.fit.fit();
    } catch (_) {
      // not measurable yet
    }
  }

  FC.openTerminal = async function (rental) {
    if (!rental) return;
    if (!FC.requireAccount()) return;
    if (FC.noteComputerOpened) FC.noteComputerOpened(rental.id);
    if (session) FC.closeTerminal();
    if (FC.closeDesktop) FC.closeDesktop();
    if (!layer) buildLayer();
    const me = { termId: null, term: null, fit: null, offs: [], exited: false, early: [] };
    session = me;
    setText(refs.title, `Mini-PC @ ${rental.host || 'Host'}`);
    setStatus('Connecting…', 'busy');
    refs.host.replaceChildren();
    layer.hidden = false;
    try {
      await loadXterm();
    } catch (e) {
      setStatus('Could not load the terminal', 'error');
      return;
    }
    if (session !== me) return;
    const term = new window.Terminal({ fontFamily: FONT, fontSize: 16, lineHeight: 1.2, cursorBlink: true, scrollback: 3000, theme: THEME });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(refs.host);
    me.term = term;
    me.fit = fit;
    fitNow(me);
    term.focus();
    me.offs.push(FC.on('terminal.data', (m) => {
      if (!m || m.data === undefined || m.data === null) return;
      if (me.termId === null) me.early.push(m);
      else if (m.termId === me.termId) term.write(String(m.data));
    }));
    me.offs.push(FC.on('terminal.exit', (m) => {
      if (!m || m.termId !== me.termId || me.exited) return;
      me.exited = true;
      term.write('\r\n\x1b[2m[The mini-PC closed this session]\x1b[0m\r\n');
      setStatus('Session ended', 'off');
    }));
    try {
      const r = await FC.call('terminal.open', { rentalId: rental.id });
      me.termId = r && r.termId !== undefined ? r.termId : null;
    } catch (_) {
      setStatus('Could not connect', 'error');
      return;
    }
    if (session !== me) {
      if (me.termId !== null) FC.call('terminal.close', { termId: me.termId }, { quiet: true }).catch(() => {});
      return;
    }
    for (const m of me.early) if (m.termId === me.termId) term.write(String(m.data));
    me.early = [];
    setStatus('Connected', 'ok');
    refs.cmd.value = '';
    refs.cmd.focus();
    term.onData((data) => {
      if (me.exited || me.termId === null) return;
      FC.call('terminal.write', { termId: me.termId, data }, { quiet: true }).catch(() => {});
    });
    term.onResize(({ cols, rows }) => {
      if (me.termId !== null && !me.exited) FC.call('terminal.resize', { termId: me.termId, cols, rows }, { quiet: true }).catch(() => {});
    });
    FC.call('terminal.resize', { termId: me.termId, cols: term.cols, rows: term.rows }, { quiet: true }).catch(() => {});
    me.onWinResize = FC.debounce(() => fitNow(me), 120);
    window.addEventListener('resize', me.onWinResize);
  };

  FC.closeTerminal = function () {
    const me = session;
    session = null;
    if (layer) layer.hidden = true;
    if (!me) return;
    for (const off of me.offs) off();
    if (me.onWinResize) window.removeEventListener('resize', me.onWinResize);
    if (me.termId !== null && !me.exited) FC.call('terminal.close', { termId: me.termId }, { quiet: true }).catch(() => {});
    if (me.term) me.term.dispose();
  };

  // Escape stays inside the terminal (vim, nano...), so Ctrl+Shift+W closes it like a browser tab.
  document.addEventListener('keydown', (e) => {
    if (session && e.ctrlKey && e.shiftKey && (e.key === 'W' || e.key === 'w')) {
      e.preventDefault();
      FC.closeTerminal();
    }
  });

  // The terminal belongs to the account that rented the mini-PC: close it when another account takes over.
  if (FC.onAccount) {
    FC.onAccount(() => {
      if (session || (layer && !layer.hidden)) FC.closeTerminal();
    });
  }

  // Read-only snapshot of the terminal text (used by scripts/ui-preview.js to check the output).
  FC.terminalText = function () {
    if (!session || !session.term) return '';
    const buf = session.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i).translateToString(true));
    return lines.join('\n');
  };
})();
