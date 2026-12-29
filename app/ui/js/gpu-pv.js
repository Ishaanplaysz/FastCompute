'use strict';
// GPU-PV for rented Ubuntu PCs: the one question before it is set up. Plus the words for sharing a card, and the private
// Intel Arc PC of test builds with its own Hyper-V check (also in Settings).
(function () {
  const { h } = FC;
  const shareIntro = 'Others can run short jobs on your card. FastCompute asks Windows to give those jobs extra priority. You can keep using your PC, but games may slow down. '
    + 'To let someone use the card inside the PC they rent, turn on "Graphics card" under CPU and RAM.';
  const reasons = {
    needed: "GPU-PV isn't enabled.",
    windows: 'This version of Windows cannot run this Hyper-V setup.',
    hardware: 'This PC does not meet the hardware requirements for Hyper-V.',
    firmware: 'Virtualization is turned off in the PC settings (BIOS or UEFI). FastCompute cannot turn it on.',
    restart: 'Restart your PC when you are ready, then check GPU-PV again.',
    service: 'Hyper-V is installed but not running. Restart your PC and check again.',
    unavailable: 'Windows could not confirm the Hyper-V settings.',
  };

  const SET_UP = 'Set up GPU-PV for me';
  let asked = false; // the question opens by itself only once, until FastCompute is closed

  // The same question on Share your PC and in Settings. true: the person wants it. Any other answer changes nothing.
  // This set-up needs no Hyper-V, so it should work on Windows 11 Home too (never tried on one).
  function askSetUp() {
    asked = true;
    const on = FC.state.gpuPc?.windows?.state === 'on'; // (then only the Ubuntu for it is missing)
    return FC.dialog({
      title: "GPU-PV isn't set up yet", className: 'dialog-small',
      body: [
        h('p', { class: 'dialog-text', text: "With GPU-PV, an Ubuntu PC rented from you can use this PC's real graphics card." }),
        h('p', { class: 'dialog-note', text: `Press Yes once when Windows asks (on a child's account a grown-up types their password). ${FC.helperNote(on ? 'may' : 'will')}` }),
      ],
      actions: [
        { label: 'Cancel', id: 'gpu-pv-setup-cancel', value: false, autofocus: true },
        { label: SET_UP, id: 'gpu-pv-setup-go', kind: 'primary', value: true },
      ],
    }).closed;
  }

  /** Sets it up and tells the person how it went. Returns why it did not work, or null. shared: someone can use the card
   * already (else only Windows gets ready now). */
  async function setUp({ shared = FC.state.gpuPc?.state !== 'off' } = {}) {
    asked = true;
    const r = await FC.call('gpuPc.setup', {});
    if (r.ok) {
      const done = shared ? 'Thanks! This PC is getting ready now.' : 'GPU-PV is on! Now turn on "Graphics card" in Share your PC.';
      FC.toast('success', r.restart ? `Almost done! Restart Windows once.${shared ? ' Then open FastCompute: it goes on by itself.' : ''}` : done);
      return null;
    }
    const why = r.cancelled ? null : r.error || 'That did not work. Please try again.';
    FC.toast(why ? 'warn' : 'info', why || 'Not set up yet. You can try again any time.');
    return why;
  }

  const mayAsk = () => !asked && FC.dialogCount() === 0;

  const check = () => FC.call('settings.checkGpuPv', {}, { quiet: true });
  function askSetup() {
    return FC.dialog({
      title: "Sorry! GPU-PV isn't enabled.", className: 'dialog-small',
      body: h('p', { class: 'dialog-text', text: 'Windows will ask for permission to turn on the missing Hyper-V features. You may need to restart later.' }),
      actions: [
        { label: 'Cancel', id: 'gpu-pv-enable-cancel', value: false, autofocus: true },
        { label: 'Continue', id: 'gpu-pv-enable', kind: 'primary', value: true },
      ],
    }).closed;
  }

  async function enable() {
    const result = await FC.call('settings.enableGpuPv', { confirmed: true }, { quiet: true });
    if (result.status === 'cancelled') return { stopped: 'Windows setup was cancelled.' };
    if (result.status === 'failed') throw new Error(`Windows setup failed (code ${result.code}). Check Windows again in Settings.`);
    if (result.status !== 'installed') return { stopped: reasons[result.status] || reasons.unavailable };
    // A successful feature install does not mean Hyper-V has listed this card.
    const report = await check();
    if (report.setup === 'needed') return { stopped: 'Windows has not enabled GPU-PV. Check again after restarting your PC.' };
    return { report };
  }

  const editions = { gnome: 'Desktop', server: 'Server' };
  const editionOptions = Object.entries(editions).map(([value, label]) => ({ value, label }));
  const isEdition = (value) => typeof value === 'string' && Object.hasOwn(editions, value);
  const resources = ({ cores, ramGb, diskGb }) => `${cores} CPU cores, ${ramGb} GB RAM and ${diskGb} GB storage`;
  const sameOffer = (a, b) => !!a?.id && a.id === b?.id && a.desktop === b.desktop
    && a.cores === b.cores && a.ramGb === b.ramGb && a.diskGb === b.diskGb;
  const available = (s) => !s.rentShareBlocked && !s.blocked && !['blocked', 'unavailable'].includes(s.gpuPvDesktop?.state)
    && (s.gpuPvDesktop?.release === true || !!s.hub.connected);
  const server = (pc) => pc.choice?.desktop === 'server';
  const viewer = (pc) => server(pc) ? 'terminal' : 'desktop';
  const knownEdition = (pc) => pc.configurable ? isEdition(pc.choice?.desktop) : !pc.choice;
  function pcTitle(pc) {
    const desktop = pc.choice?.desktop ?? pc.share?.desktop;
    return isEdition(desktop) ? `Ubuntu ${editions[desktop]} on Intel Arc` : pc.configurable ? 'Intel Arc on this PC' : 'Intel Arc desktop';
  }

  // The normal Windows account can check setup, but only the approved worker
  // can verify the exact partition and allocate it. Never substitute short jobs.
  async function hostDesktop(size, status, current) {
    if (!isEdition(size.desktop)) throw new Error('Select Desktop or Server.');
    const userId = FC.state.user.id;
    status.set({ kind: 'busy', text: 'Checking GPU-PV with Windows...' });
    let report = await check();
    if (!current()) return;
    if (report.setup === 'needed') {
      status.set(null);
      if (await askSetup() !== true || !current()) return;
      status.set({ kind: 'busy', text: 'Waiting for Windows setup. Hosting is still off.' });
      const result = await enable();
      if (!current()) return;
      if (result.stopped) throw new Error(result.stopped);
      report = result.report;
    }
    if (report.setup !== 'installed') throw new Error(reasons[report.setup] || reasons.unavailable);
    const cards = report.cards.filter(c => /\bintel\b.*\barc\b/i.test(c.name));
    if (cards.length !== 1 || cards[0].privateArc !== true || cards[0].listed === false) {
      throw new Error('This PC needs one supported, active Intel Arc display with GPU-PV.');
    }
    const listed = report.partitionQuery === 'checked' && cards[0].listed === true;
    const pending = report.partitionQuery === 'denied' && cards[0].listed === null;
    if (!listed && !pending) {
      throw new Error('Windows could not confirm GPU-PV for Intel Arc.');
    }
    if (report.hcsRunning !== true || !['checked', 'denied'].includes(report.hcsQuery)) {
      throw new Error('Windows could not check the VM service for GPU-PV.');
    }
    const needsPermission = pending || report.hcsQuery === 'denied';
    status.set(null);
    const agreeHost = await FC.askHost({
      intro: `Set aside ${resources(size)} for one offline Ubuntu ${editions[size.desktop]} PC. Only you can rent it, for 0 credits. `
        + (needsPermission ? 'Windows needs your permission to check if Ubuntu can use Intel Arc. ' : 'Windows lists Intel Arc for GPU-PV. ')
        + 'Nothing starts until you confirm in Rent and approve the Windows and PowerShell prompts.',
    });
    if (!agreeHost || !current()) return;
    return FC.call('gpuPv.share', { userId, agreeHost, ...size }, { quiet: true });
  }

  function chooseEdition(share) {
    return FC.dialog({
      title: 'How do you want to use Ubuntu?', className: 'dialog-small',
      body: [
        h('p', { class: 'dialog-text', text: `Intel Arc with ${resources(share)}. Free and offline on this PC.` }),
        h('p', { class: 'dialog-note', text: 'Desktop opens apps and windows. Server gives you a terminal to run commands, without a graphical desktop.' }),
      ],
      actions: [
        { label: 'Cancel', id: 'pv-choice-cancel', autofocus: true },
        { label: editions.server, id: 'pv-choice-server', value: 'server' },
        { label: editions.gnome, id: 'pv-choice-desktop', value: 'gnome', kind: 'primary' },
      ],
    });
  }

  function desktopCard() {
    const { ui, show, setText } = FC;
    const title = h('strong');
    const info = h('span', { role: 'status', id: 'pv-desktop-status' });
    const host = ui.button('Share your PC', { id: 'pv-go-share', onClick() {
      FC.goTab('rent', { view: 'share-pc' });
      FC.views.sharePc.focusGpu();
    } });
    const rent = ui.button('Rent for free', { id: 'pv-rent', kind: 'primary', onClick: start });
    const open = ui.button('Open desktop', { id: 'pv-open', kind: 'primary', onClick: openPc });
    const stop = ui.button('Stop', { id: 'pv-stop', onClick: () => stopPc(stop) });
    const el = h('section', { class: 'market-note', id: 'pv-desktop', tabIndex: -1, aria: { label: 'Local GPU-PV PC' } },
      FC.icon('gpu'), h('div', {}, title, info), host, rent, open, stop);
    let asking = false;
    let account = 0;
    let picker = null;
    let startup = null;
    let openingId = null;
    let autoOpen = null;

    FC.onAccount?.(() => {
      account++;
      asking = false;
      picker?.close();
      picker = null;
      startup?.close();
      openingId = null;
      cancelAutoOpen();
    });

    function cancelAutoOpen() {
      if (autoOpen?.timer) clearTimeout(autoOpen.timer);
      if (autoOpen?.onVisible) document.removeEventListener('visibilitychange', autoOpen.onVisible);
      autoOpen = null;
    }

    function openPc() {
      const pc = FC.state.gpuPvDesktop;
      if (!pc?.rentalId || !knownEdition(pc) || !FC.state.user?.id || !available(FC.state) || open.disabled) return;
      if (pc.state === 'open' || (pc.state === 'ready' && pc.rentalId === openingId)) {
        return server(pc) ? FC.showPrivateTerminal(pc.rentalId) : FC.showPrivateDesktop(pc.rentalId);
      }
      if (pc.state !== 'ready') return;
      // The engine pushes state on a delay. Never consume the one-use link twice.
      cancelAutoOpen();
      openingId = pc.rentalId;
      ui.setLabel(open, `Show ${viewer(pc)}`);
      startup?.close();
      if (server(pc)) return FC.openPrivateTerminal(pc.rentalId, pcTitle(pc));
      FC.openDesktop({ id: pc.rentalId, os: 'ubuntu2604', host: 'This PC', privateGpuPv: true,
        privateTitle: pc.choice && pcTitle(pc) });
    }

    function stopPc(button) {
      cancelAutoOpen();
      const pc = FC.state.gpuPvDesktop;
      // The startup dialog may appear before the engine's "starting" event replaces the offer.
      const params = button === stop && pc?.share ? { shareId: pc.share.id } : pc?.rentalId ? { rentalId: pc.rentalId } : {};
      return ui.busy(button, () => params.rentalId && server(pc)
        ? FC.stopPrivateTerminal(params.rentalId) : FC.call('gpuPv.stop', params), 'Stopping...').catch(() => {});
    }

    // This rental lives on a separate hub, so it never appears in the ordinary boot window.
    function showStartup(pc) {
      if (!startup) {
        const count = h('span', { id: 'pv-start-count' });
        const percent = h('strong', { class: 'num', id: 'pv-start-percent' });
        const bar = h('progress', { id: 'pv-start-progress', max: 100, value: 0, aria: { label: 'Startup steps completed' } });
        const message = h('p', { id: 'pv-start-message', class: 'dialog-text', role: 'status', tabIndex: -1 });
        const cancel = ui.button('Cancel', { id: 'pv-start-cancel', onClick: () => stopPc(cancel) });
        const launch = ui.button(`Open ${viewer(pc)}`, { id: 'pv-start-open', kind: 'primary', onClick: openPc });
        const dialog = FC.dialog({
          title: pcTitle(pc), dismissible: false, initialFocus: message,
          body: [
            h('div', { class: 'field-row' }, count, percent), bar, message,
            h('p', { class: 'dialog-note', text: `Offline, 0 credits. Your ${viewer(pc)} opens here. Keep FastCompute and PowerShell open until the PC stops.` }),
            h('div', { class: 'field-row' }, cancel, launch),
          ],
          onClose() { startup = null; },
        });
        startup = { close: dialog.close, count, percent, bar, message, cancel, launch };
      }
      const ready = pc.state === 'ready';
      const steps = pc.startup;
      const pct = ready ? 100 : steps ? Math.round(100 * steps.completed / steps.total) : 0;
      setText(startup.count, steps ? `${steps.completed} of ${steps.total} steps complete` : 'Starting your computer');
      setText(startup.percent, `${pct}%`);
      startup.bar.value = pct;
      setText(startup.message, pc.message);
      ui.setLabel(startup.cancel, ready ? 'Stop' : 'Cancel');
      show(startup.launch, ready && knownEdition(pc));
      // The rental reply and the ready state can arrive in either order.
      const request = autoOpen;
      if (ready && pc.rentalId && request?.rentalId === pc.rentalId && !request.timer) {
        request.timer = setTimeout(function openWhenVisible() {
          if (autoOpen !== request) return;
          const current = FC.state.gpuPvDesktop;
          if (FC.state.user?.id !== request.userId || current?.state !== 'ready' || current.choice?.desktop !== request.desktop
            || current.rentalId !== request.rentalId) return cancelAutoOpen();
          // Windows approval can leave FastCompute minimized. Keep the one-use link until the user returns.
          if (document.hidden) {
            request.onVisible = openWhenVisible;
            document.addEventListener('visibilitychange', openWhenVisible, { once: true });
            return;
          }
          openPc();
        }, 2000);
      }
    }

    async function start() {
      if (asking || rent.disabled || !FC.state.gpuPvDesktop || !FC.requireAccount()) return;
      const userId = FC.state.user.id;
      const owner = account;
      const { configurable, release } = FC.state.gpuPvDesktop;
      const share = { ...FC.state.gpuPvDesktop.share };
      const current = () => {
        const pc = FC.state.gpuPvDesktop;
        return owner === account && FC.state.user?.id === userId && available(FC.state) && pc && pc.configurable === configurable
          && (configurable ? pc.state === 'shared' && sameOffer(pc.share, share) : pc.state === 'idle');
      };
      if (!current()) return;
      asking = rent.disabled = true;
      try {
        let order, choice;
        if (configurable) {
          let desktop = share.desktop;
          // Older private offers reserved the amounts but not the edition.
          if (desktop === undefined && !release) {
            picker = chooseEdition(share);
            desktop = await picker.closed;
            if (owner === account) picker = null;
          }
          if (!isEdition(desktop) || !current()) return;
          order = { shareId: share.id, desktop };
          choice = { ...share, desktop };
        } else {
          const agreeHost = await FC.askHost({
            intro: 'This PC hosts your own offline Ubuntu desktop. Windows will ask for permission, then PowerShell will ask to start the VM and its private connection.',
          });
          if (!agreeHost || !current()) return;
          order = { agreeHost };
        }
        const agreeRules = await FC.askRules([
          `0 credits. One offline ${choice ? pcTitle({ choice }) : 'Ubuntu desktop'} on this PC. No backup.`,
          ...(choice ? [`${resources(choice)}. Windows checks Intel Arc before PowerShell asks you to start.`] : []),
          'Hide keeps it running. Stop turns it off and erases its files. Closing FastCompute, signing out or losing the local connection also stops it.',
        ]);
        if (!agreeRules || !current()) return;
        showStartup({ state: 'starting', configurable, choice, message: 'Requesting your offline PC...' });
        const request = autoOpen = { userId, desktop: choice?.desktop };
        try {
          const result = await FC.call('gpuPv.rent', { userId, ...order, agreeRules });
          request.rentalId = result.rentalId;
        } catch (_) {
          // FC.call reports the error. Only engine state can restore or withdraw the offer.
        }
      } finally {
        if (owner === account) {
          if (autoOpen && !autoOpen.rentalId) cancelAutoOpen();
          asking = false;
          update(FC.state);
        }
      }
    }

    function update(s) {
      const pc = s.gpuPvDesktop;
      show(el, !!pc && pc.state !== 'unavailable');
      if (!['ready', 'open'].includes(pc?.state) || pc.rentalId !== openingId) openingId = null;
      const opened = pc?.state === 'open' || (pc?.state === 'ready' && pc.rentalId === openingId);
      if (autoOpen && (s.user?.id !== autoOpen.userId || opened || !pc || pc.state === 'stopping' || pc.state === 'blocked'
        || (autoOpen.timer && (pc.state !== 'ready' || pc.rentalId !== autoOpen.rentalId)))) cancelAutoOpen();
      if (pc?.state === 'starting' || (pc?.state === 'ready' && !opened)) showStartup(pc);
      else if (!asking || !['idle', 'shared'].includes(pc?.state)) startup?.close();
      if (!pc) return;
      const shared = pc.configurable && pc.state === 'shared' && !!pc.share?.id;
      setText(title, pcTitle(pc));
      let text = pc.message || 'Free offline Ubuntu PC. Runs until you press Stop. Files are erased when it stops.';
      if (pc.state === 'blocked') {
        const warning = pc.release ? 'GPU-PV is paused on this PC.' : 'Only this test is paused.';
        text = `${warning} ${pc.message || 'FastCompute could not confirm that the PC stopped safely.'} No new permission prompt will open.`;
      } else if (shared) {
        text = `${resources(pc.share)}. Free and offline, only on this PC.`;
      } else if (pc.configurable && pc.state === 'idle') {
        text = pc.message || 'In Share your PC, choose Intel Arc and Desktop or Server under CPU and RAM.';
      }
      setText(info, text);
      show(host, pc.configurable && pc.state === 'idle');
      show(rent, pc.configurable ? shared : pc.state === 'idle');
      rent.disabled = asking || rent.hidden || !available(s) || (shared && (pc.release || pc.share.desktop !== undefined) && !isEdition(pc.share.desktop));
      show(open, pc.state === 'ready' || pc.state === 'open');
      open.disabled = open.hidden || !knownEdition(pc) || !available(s);
      ui.setLabel(open, `${opened ? 'Show' : 'Open'} ${viewer(pc)}`);
      show(stop, shared || ['starting', 'ready', 'open'].includes(pc.state));
      ui.setLabel(stop, shared ? 'Withdraw offer' : pc.state === 'starting' ? 'Cancel' : 'Stop');
    }

    return { el, update };
  }

  FC.gpuPv = { SET_UP, askSetUp, setUp, mayAsk, askSetup, check, enable, shareIntro, reasons, desktopCard, available, hostDesktop, sameOffer, editionOptions };
})();
