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

  // Shared by the terminal and desktop bars. Don't stack IPC calls if the engine stalls.
  const PING_STALE_MS = 5000;
  FC.watchRentalPing = function (label, target) {
    if (window.fcMock) return;
    let stopped = false;
    let timer;
    const showPing = (ms) => setText(label, Number.isFinite(ms) && ms >= 0 ? `Ping ${ms < 1 ? '<1' : Math.round(ms)} ms` : 'Ping —');
    const poll = async () => {
      const started = Date.now();
      timer = setTimeout(() => showPing(null), PING_STALE_MS);
      const result = document.hidden ? null : await FC.call('rental.ping', target, { quiet: true }).catch(() => null);
      if (stopped) return;
      clearTimeout(timer);
      showPing(Date.now() - started < PING_STALE_MS ? result?.ms : null);
      timer = setTimeout(poll, 3000);
    };
    showPing(null);
    poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      setText(label, '');
    };
  };

  function buildLayer() {
    layer = document.getElementById('terminal-layer');
    const title = h('div', { class: 'term-title', id: 'term-title' });
    const status = h('span', { class: 'term-status', id: 'term-status' });
    const hide = ui.button('Hide', { size: 'sm', id: 'term-hide', title: 'Go back to Rent and keep this PC running' });
    hide.addEventListener('click', () => {
      if (!session?.serverId || !currentServer(session)) return;
      layer.hidden = true;
      FC.goTab('rent', { view: 'market' });
      document.getElementById('pv-open')?.focus();
    });
    const close = ui.button('Close', { kind: 'soft', size: 'sm', icon: 'x', id: 'term-close' });
    close.addEventListener('click', () => FC.closeTerminal());
    const host = h('div', { class: 'term-host', id: 'term-host' });
    const ping = h('span', { id: 'term-ping', title: 'Round trip to this PC over SSH' });
    const help = h('span');
    const hint = h('div', { class: 'term-hint' }, help, ' ', ping);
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
        hide,
        close),
      h('div', { class: 'term-screen' }, host),
      cmdBar,
    );
    const history = [];
    let back = -1;
    refs = { title, help, status, ping, host, cmd, cmdBar, hide, close, clearHistory() {
      history.length = 0;
      back = -1;
      cmd.value = '';
    } };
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
      if (session?.serverId) return;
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

  function begin(title, serverId) {
    if (session) FC.closeTerminal();
    if (FC.closeDesktop) FC.closeDesktop();
    if (!layer) buildLayer();
    refs.hide.hidden = !serverId;
    refs.cmdBar.hidden = refs.ping.hidden = !!serverId;
    refs.cmd.value = '';
    ui.setLabel(refs.close, serverId ? 'Stop' : 'Close');
    setText(refs.title, title);
    setText(refs.help, serverId ? 'Hide keeps this PC running. Stop erases its files.' : 'Type help and press Enter to see what you can do.');
    setStatus('Connecting…', 'busy');
    refs.host.replaceChildren();
    layer.hidden = false;
    session = { serverId, termId: null, term: null, fit: null, offs: [], exited: false, early: [] };
    return session;
  }

  function mountTerminal(me) {
    const term = me.term = new window.Terminal({ fontFamily: FONT, fontSize: 16, lineHeight: 1.2, cursorBlink: true, scrollback: 3000, theme: THEME });
    const fit = me.fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(refs.host);
    if (!layer.hidden) {
      fitNow(me);
      term.focus();
    }
    me.onWinResize = FC.debounce(() => {
      if (session === me && !layer.hidden) fitNow(me);
    }, 120);
    window.addEventListener('resize', me.onWinResize);
    return term;
  }

  FC.openTerminal = async function (rental) {
    if (!rental || !FC.requireAccount()) return;
    if (FC.noteComputerOpened) FC.noteComputerOpened(rental.id);
    const me = begin(`PC @ ${rental.host || 'Host'}`);
    try {
      await loadXterm();
    } catch (_) {
      if (session === me) setStatus('Could not load the terminal', 'error');
      return;
    }
    if (session !== me) return;
    const term = mountTerminal(me);
    me.offs.push(FC.on('terminal.data', (m) => {
      if (!m || m.data === undefined || m.data === null) return;
      if (me.termId === null) me.early.push(m);
      else if (m.termId === me.termId) term.write(String(m.data));
    }));
    const onExit = (m) => {
      if (!m || session !== me || me.exited) return;
      if (me.termId === null) return me.early.push(m);
      if (m.termId !== me.termId) return;
      me.exited = true;
      me.stopPing?.();
      term.write('\r\n\x1b[2m[The PC closed this session]\x1b[0m\r\n');
      setStatus('Session ended', 'off');
    };
    me.offs.push(FC.on('terminal.exit', onExit));
    try {
      const r = await FC.call('terminal.open', { rentalId: rental.id });
      me.termId = r && r.termId !== undefined ? r.termId : null;
    } catch (_) {
      if (session === me) setStatus('Could not connect', 'error');
      return;
    }
    if (session !== me) {
      if (me.termId !== null) FC.call('terminal.close', { termId: me.termId }, { quiet: true }).catch(() => {});
      return;
    }
    if (me.termId === null) {
      setStatus('Could not connect', 'error');
      return;
    }
    for (const m of me.early) {
      if (m.termId !== me.termId) continue;
      if (m.data === undefined) onExit(m);
      else term.write(String(m.data));
    }
    me.early = [];
    if (me.exited) return;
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
    me.stopPing = FC.watchRentalPing(refs.ping, { rentalId: rental.id, termId: me.termId });
  };

  function serverMatches(s, id, userId, opening) {
    const pc = s.gpuPvDesktop;
    return !!userId && userId === s.user?.id && !!id && pc?.rentalId === id && pc.configurable === true
      && pc.choice?.desktop === 'server' && (pc.state === 'ready' || (opening && pc.state === 'open')) && FC.gpuPv.available(s);
  }

  function currentServer(me, s = FC.state) {
    if (session !== me) return false;
    if (serverMatches(s, me.serverId, me.userId, me.opening)) return true;
    dispose(me); // The engine revoked this rental. Don't stop another one.
    return false;
  }

  // Server stdin consists of length-prefixed UTF-8 or an eight-byte resize. stdout is raw bytes.
  function wireServer(me, socket, failed) {
    const term = me.term;
    const send = (frame) => {
      if (!currentServer(me)) return false;
      try {
        if (socket.readyState !== 1) throw new Error('Disconnected');
        socket.send(frame);
        return true;
      } catch (_) {
        failed();
        return false;
      }
    };
    const resize = ({ cols, rows }) => {
      const frame = new DataView(new ArrayBuffer(8));
      frame.setUint16(4, Math.max(1, Math.min(cols || 1, 1000)), true);
      frame.setUint16(6, Math.max(1, Math.min(rows || 1, 500)), true);
      send(frame.buffer);
    };
    const encoder = new TextEncoder();
    const input = (data) => {
      if (layer.hidden || !currentServer(me)) return;
      while (data.length) {
        // encodeInto stops before a partial UTF-8 character at the paste boundary.
        const frame = new Uint8Array(4 + Math.min(16384, data.length * 3));
        const { read, written } = encoder.encodeInto(data, frame.subarray(4));
        new DataView(frame.buffer).setUint32(0, written, true);
        if (!send(frame.subarray(0, 4 + written))) return;
        data = data.slice(read);
      }
    };
    socket.onclose = socket.onerror = failed;
    socket.onopen = () => {
      if (!currentServer(me)) return;
      clearTimeout(me.timer);
      try {
        term.onData(input);
        term.onResize(resize);
        setStatus('Connected', 'ok');
        resize(term);
      } catch (_) {
        failed();
      }
    };
    socket.onmessage = ({ data }) => {
      if (!currentServer(me)) return;
      // ArrayBuffers from the loopback frame belong to a different JS realm.
      if (Object.prototype.toString.call(data) !== '[object ArrayBuffer]') return failed();
      try {
        term.write(new Uint8Array(data));
      } catch (_) {
        failed();
      }
    };
  }

  FC.openPrivateTerminal = async function (id, title) {
    if (id && session?.serverId === id) return FC.showPrivateTerminal(id);
    const userId = FC.state.user?.id;
    if (!serverMatches(FC.state, id, userId, false) || !FC.requireAccount()) return;
    let me;
    const failed = () => {
      if (me && !currentServer(me)) return;
      FC.stopPrivateTerminal(id).catch(() => {});
      FC.toast('error', 'The server terminal disconnected. Check Rent for the shutdown result.');
    };
    try {
      me = begin(title, id);
      me.userId = userId;
      me.live = (s) => currentServer(me, s);
      FC.live.add(me.live);
      me.timer = setTimeout(failed, 45000);
      // index.html cannot make network requests. Only desktop.html owns the loopback connection.
      const frame = me.frame = h('iframe', { src: 'desktop.html#server', title: 'Private terminal connection', hidden: true });
      const loaded = new Promise((resolve, reject) => {
        frame.addEventListener('load', resolve, { once: true });
        frame.addEventListener('error', reject, { once: true });
        layer.append(frame);
      });
      await Promise.all([loadXterm(), loaded]);
      if (!currentServer(me)) return;
      mountTerminal(me);
      const connect = frame.contentWindow?.fcServerSocket;
      if (typeof connect !== 'function') return failed();
      me.opening = true;
      const result = await FC.call('gpuPv.open', { rentalId: id }, { quiet: true });
      if (!currentServer(me)) return;
      if (result?.graphics !== 'hyperv-gpu-pv' || result.terminal !== true || result.fixedPixels === true) return failed();
      me.socket = connect(result.url);
      wireServer(me, me.socket, failed);
    } catch (_) {
      failed();
    }
  };

  FC.showPrivateTerminal = function (id) {
    if (!id || session?.serverId !== id || !currentServer(session)) {
      FC.toast('warn', 'The terminal is no longer available. Use Stop to check shutdown.');
      return;
    }
    layer.hidden = false;
    if (session.term) {
      fitNow(session);
      session.term.focus();
    }
  };

  FC.stopPrivateTerminal = function (id) {
    if (id && session?.serverId === id) dispose(session);
    return FC.call('gpuPv.stop', { rentalId: id });
  };

  function dispose(me) {
    session = null;
    layer.hidden = true;
    me.stopPing?.();
    for (const off of me.offs) off();
    if (me.onWinResize) window.removeEventListener('resize', me.onWinResize);
    me.onWinResize?.cancel?.();
    if (me.serverId) {
      FC.live.delete(me.live);
      clearTimeout(me.timer);
      if (me.socket) {
        me.socket.onopen = me.socket.onclose = me.socket.onerror = me.socket.onmessage = null;
        me.socket.close();
      }
      me.frame?.remove();
    }
    if (me.termId !== null && !me.exited) FC.call('terminal.close', { termId: me.termId }, { quiet: true }).catch(() => {});
    me.term?.dispose();
    if (me.serverId) {
      refs.host.replaceChildren();
      setText(refs.title, '');
      setStatus('', 'off');
    }
  }

  FC.closeTerminal = function () {
    if (!session) return;
    if (session.serverId) FC.stopPrivateTerminal(session.serverId).catch(() => {});
    else dispose(session);
  };

  // Escape stays inside the terminal (vim, nano...), so Ctrl+Shift+W closes it like a browser tab.
  document.addEventListener('keydown', (e) => {
    if (session && !layer.hidden && e.ctrlKey && e.shiftKey && (e.key === 'W' || e.key === 'w')) {
      e.preventDefault();
      FC.closeTerminal();
    }
  });

  // The terminal belongs to the account that rented the mini-PC: close it when another account takes over.
  if (FC.onAccount) {
    FC.onAccount(() => {
      refs?.clearHistory();
      if (session || (layer && !layer.hidden)) FC.closeTerminal();
    });
  }

  // Read-only snapshot of the terminal text (used by scripts/ui-preview.js to check the output).
  FC.terminalText = function () {
    if (!session || !session.term || session.serverId) return '';
    const buf = session.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i).translateToString(true));
    return lines.join('\n');
  };
})();
