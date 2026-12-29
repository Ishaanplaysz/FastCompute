'use strict';
// My Stuff tab: things I rent (terminal / desktop / stop) and things I share.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};

  const KIND = { minipc: ['cpu', 'PC'], storage: ['storage', 'Storage'], gpu: ['gpu', 'GPU'] };
  // The small picture in front of a rental or a hosting row (only redrawn when it changes).
  function setIcon(el, name) {
    if (el.dataset.icon === name) return;
    el.dataset.icon = name;
    el.replaceChildren(FC.icon(FC.hasIcon(name) ? name : 'box'));
  }
  const kindOf = (k) => KIND[k] || ['box', 'Rental'];
  // One name for one rental: on its card, in its line and in every question about it.
  function nameOf(r) {
    const kind = r.use === 'os' ? 'Extra space' : kindOf(r.kind)[1];
    const name = r.kind === 'minipc' && r.os !== 'terminal' ? FC.osName(r.os, r.edition) || kind : kind;
    const host = r.hostName || r.host;
    return host ? `${name} @ ${host}` : name;
  }
  FC.rentalName = nameOf;
  // state -> [badge text, tone, show a moving bar]
  const STATE = {
    waiting: ['Not rented', 'amber', false],
    searching: ['Finding a GPU', 'amber', true],
    requested: ['Waiting for the host', 'blue', true],
    starting: ['Starting', 'amber', true],
    booting: ['Booting', 'blue', true],
    active: ['Running', 'green', false],
    failover: ['Moving to the backup PC', 'amber', true],
    ended: ['Stopped', 'grey', false],
    denied: ['The host said no', 'grey', false],
    out_of_credit: ['Out of credits', 'red', false],
    error: ['Problem', 'red', false],
  };
  // Rentals in these states no longer run.
  const DONE = ['ended', 'out_of_credit', 'denied'];
  const toSharePc = () => FC.goTab('rent', { view: 'share-pc' });
  const DEFAULT_MSG = {
    requested: 'Waiting for the host to say yes. They have 10 minutes.',
    starting: 'Finding a computer for you…',
    booting: 'Turning the computer on…',
    failover: 'Moving to the backup PC… Open your programs again when it is ready.',
    denied: 'The host said no. Nothing was used. Try another host.',
    out_of_credit: 'You ran out of credits. Share your PC to earn more.',
    error: 'Something went wrong with this rental.',
  };
  const t = {};
  const timeLeft = (iso) => fmt.timeLeft(iso);

  // A datetime-local input uses the offset on the chosen day, not necessarily today's offset.
  function localMinute(date) {
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  const stopLabel = (at) => `Stops ${fmt.dateInText(at)} at ${fmt.time(at)}`;

  function editTimer(pc) {
    const userId = FC.state.user.id;
    const input = h('input', { type: 'datetime-local', class: 'text-input', id: 'stop-timer-at', required: true,
      min: localMinute(new Date(Date.now() + 60000)), max: '9999-12-31T23:59',
      value: localMinute(new Date(pc.stopAt || Date.now() + 3600000)) });
    let saving = false;
    async function save(btn, remove) {
      if (saving) return false;
      const r = FC.state.rentals.find((x) => x.id === pc.id);
      if (FC.state.user?.id !== userId || !r?.canSetTimer || r.stopAt !== pc.stopAt || r.storageOnStop !== pc.storageOnStop) {
        FC.toast('warn', 'This rental changed. Check My stuff again.');
        return true;
      }
      let stopAt = null;
      if (!remove) {
        if (!input.reportValidity()) return false;
        const time = new Date(input.value);
        if (!(time.getTime() > Date.now()) || localMinute(time) !== input.value) {
          FC.toast('warn', 'Pick a future time on this PC.');
          return false;
        }
        stopAt = time.toISOString();
      }
      saving = true;
      try {
        await ui.busy(btn, () => FC.call('rental.setTimer', { rentalId: pc.id, stopAt }), 'Saving…');
        FC.toast('success', stopAt ? `${stopLabel(stopAt)}.` : 'Stop timer removed.');
        return true;
      } finally {
        saving = false;
      }
    }
    FC.dialog({
      title: 'Stop timer', className: 'dialog-small', initialFocus: input,
      body: h('div', { class: 'form' },
        h('label', { class: 'field-label', htmlFor: input.id, text: 'Stop this computer at (your local time)' }), input,
        h('p', { class: 'dialog-note', text: 'Billing for this PC and its GPUs stops then, even if you close the app. The host stops on its next check. Save your work first. Files on the PC disk will be lost.' }),
        pc.storageOnStop === 'end' && h('p', { class: 'dialog-note', text: 'Storage can still renew before this time.' }),
        pc.space && h('p', { class: 'dialog-note', text: FC.spaceStopText }),
        pc.storageOnStop && h('p', { class: 'dialog-note', text: FC.storageStopText(pc.storageOnStop) })),
      actions: [
        { label: 'Cancel', value: false },
        pc.stopAt && { label: 'Remove timer', id: 'stop-timer-remove', onClick: (btn) => save(btn, true) },
        { label: 'Save time', kind: 'primary', id: 'stop-timer-save', onClick: (btn) => save(btn, false) },
      ],
    });
  }

  FC.rentalTimer = function () {
    let pc;
    const el = ui.button('Stop timer', { size: 'sm', icon: 'clock', data: { act: 'timer' }, onClick: () => editTimer(pc) });
    return {
      el,
      set(r) {
        pc = r;
        const visible = r?.kind === 'minipc' && FC.state.hub.version >= 16 && (r.canSetTimer || r.stopAt)
          && !DONE.includes(r.state) && r.state !== 'requested';
        show(el, !!visible);
        if (!visible) return;
        el.disabled = !r.canSetTimer;
        el.title = el.disabled ? 'Change the timer on the PC you rented from.' : r.stopAt ? 'Change or remove the timer' : 'Choose a stop time';
        ui.setLabel(el, r.stopAt ? stopLabel(r.stopAt) : 'Stop timer');
      },
    };
  };

  function specText(spec) {
    const parts = [];
    if (spec.cores !== undefined && spec.cores !== null) parts.push(fmt.plural(num(spec.cores), 'core', 'cores'));
    if (spec.ramGb !== undefined && spec.ramGb !== null) parts.push(`${num(spec.ramGb)} GB RAM`);
    if (spec.diskGb !== undefined && spec.diskGb !== null) parts.push(`${num(spec.diskGb)} GB disk`);
    if (spec.gb !== undefined && spec.gb !== null) parts.push(`${num(spec.gb)} GB`);
    return parts.join(' · ');
  }

  FC.vmBackupHistory = function () {
    const details = ui.details({ label: 'Backup history' });
    const list = h('ul', { class: 'rental-extra' });
    details.body.append(list, h('p', { class: 'rental-history-note', text: 'After a move you pay the price of the new PC. Open your programs again.' }));
    details.el.hidden = true;
    let last;
    return {
      el: details.el,
      set(history) {
        const events = Array.isArray(history) ? history : [];
        const key = JSON.stringify(events);
        if (key === last) return;
        last = key;
        show(details.el, events.length > 0);
        if (!events.length) details.el.open = false;
        list.replaceChildren(...events.map(({ at, diskReset }) => h('li', {},
          h('time', { dateTime: at, text: new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) }),
          `: Moved to a backup PC. ${diskReset ? 'Started with a new disk.' : 'Kept the original disk.'}`)));
      },
    };
  };

  function mount(panel) {
    t.rentals = h('div', { class: 'rental-grid', id: 'mystuff-rentals' });
    // Older stopped rentals: one line each.
    t.oldList = h('div', { class: 'old-list', id: 'mystuff-older' });
    t.oldMore = ui.button('Show older', { size: 'sm', id: 'mystuff-show-older', onClick: () => { allOld = true; update(FC.state); } });
    t.old = h('div', { class: 'old-rentals', hidden: true }, t.oldList, t.oldMore);
    t.rentEmpty = ui.empty({
      icon: 'box',
      title: "You're not renting anything yet",
      text: 'Rent a computer, keep files safe or try a GPU.',
      actions: [ui.button('Find something to rent', { kind: 'primary', icon: 'search', onClick: () => FC.goRent('all') })],
    });
    const reg = ui.button('Sign in', { kind: 'primary', onClick: () => FC.showRegisterPrompt() });
    t.rentSignedOut = ui.empty({ icon: 'user', title: 'Sign in to start', text: FC.welcomeGift, actions: [reg] });
    t.shareStatus = h('div', { class: 'status-list', id: 'mystuff-share-status' });
    t.hosting = h('div', { class: 'host-list', id: 'mystuff-hosting' });
    t.shareEmpty = ui.empty({
      icon: 'share',
      title: "You're not sharing anything yet",
      text: 'Share your spare power and earn credits.',
      actions: [ui.button('Start sharing', { kind: 'soft', icon: 'share', id: 'mystuff-start-sharing', onClick: toSharePc })],
      className: 'empty-small',
    });
    t.shareWaiting = ui.empty({ icon: 'clock', title: "You're sharing", text: 'Waiting for someone to use it.', className: 'empty-small' });
    t.files = FC.filesBox();
    t.farm = FC.renderFarm();
    t.gpuDemo = FC.gpuDemoBox();
    t.statusBoxes = {};
    const statusLabels = { minipc: 'CPU & RAM', storage: 'Storage', gpu: 'GPU' };
    for (const kind of ['minipc', 'storage', 'gpu']) {
      t.statusBoxes[kind] = ui.status({ id: `mystuff-status-${kind}`, label: statusLabels[kind] });
      t.shareStatus.appendChild(t.statusBoxes[kind].el);
    }
    // "Things I rent" / "Things I share" with a small picture in front.
    const section = (icon, text) => h('h2', { class: 'section-title' }, h('span', { class: 'section-icon', aria: { hidden: 'true' } }, FC.icon(icon)), text);
    const rentTitle = section('desktop', 'Things I rent');
    rentTitle.append(t.farm.el);
    panel.append(
      rentTitle, t.rentals, t.old, t.rentEmpty, t.rentSignedOut,
      t.files.el,
      section('share', 'Things I share'), t.shareStatus, t.hosting, t.shareEmpty, t.shareWaiting,
      t.gpuDemo.el,
    );
  }

  function createRental(r) {
    const icon = h('div', { class: 'rental-icon', aria: { hidden: 'true' } });
    const title = h('div', { class: 'rental-title' });
    const badge = ui.badge();
    const spec = h('div', { class: 'rental-spec' });
    const working = h('div', { class: 'progress progress-moving', hidden: true }, h('span', { class: 'progress-fill' }));
    const meters = {};
    const meterBox = h('div', { class: 'rental-meters' });
    if (r.kind === 'minipc') {
      meters.cpu = ui.meter({ label: 'CPU', icon: '' });
      meters.ram = ui.meter({ label: 'RAM', icon: '' });
      meters.disk = ui.meter({ label: 'Disk', icon: '' });
    } else if (r.kind === 'storage' && r.use !== 'os') meters.stored = ui.meter({ label: 'Stored', icon: '' });
    for (const m of Object.values(meters)) meterBox.appendChild(m.el);
    if (!meterBox.children.length) meterBox.hidden = true;
    const extra = h('div', { class: 'rental-extra' });
    // The live numbers (CPU, RAM, disk, GPU time) are under Details.
    const more = ui.details();
    more.body.append(meterBox, extra);
    const history = r.kind === 'minipc' ? FC.vmBackupHistory() : null;
    const money = h('div', { class: 'rental-money' });
    const msg = h('div', { class: 'rental-msg' });
    const term = ui.button('Open terminal', { kind: 'primary', size: 'sm', icon: 'terminal', data: { act: 'terminal' } });
    const desk = ui.button('Open desktop', { kind: 'primary', size: 'sm', icon: 'desktop', data: { act: 'desktop' } });
    const blender = r.kind === 'gpu' ? FC.blenderButton(() => el.fcRental) : null;
    const earn = ui.button('Earn credits', { kind: 'soft', size: 'sm', data: { act: 'earn' } });
    const again = ui.button('Find another host', { kind: 'primary', size: 'sm', icon: 'search', data: { act: 'again' } });
    const timer = r.kind === 'minipc' ? FC.rentalTimer() : null;
    const stop = ui.button('Stop', { kind: 'danger', size: 'sm', data: { act: 'stop' } });
    // The host gave notice: at quitAt the rental moves or ends.
    const quitText = h('span', { class: 'rental-quit-text' });
    const quitStop = ui.button('Stop now', { kind: 'soft', size: 'sm', data: { act: 'stop-now' } });
    const quit = h('div', { class: 'flash flash-warn rental-quit', hidden: true }, quitText, quitStop);
    const report = FC.reportButton(() => FC.reportUser(el.fcRental, 'host'), 'Report this host');
    // Mini-PCs: username fc and this rental's own password (for sudo inside it).
    const login = ui.loginRow({ id: `rent-login-${String(r.id || '').replace(/[^\w-]/g, '')}` });
    // Mini-PCs: "Internet for this computer" (it uses this PC's own internet) and how much it used.
    const inet = ui.toggle({ label: 'Internet for this computer', id: `rent-inet-${String(r.id || '').replace(/[^\w-]/g, '')}`,
      onChange: (on) => FC.call('rental.internet', { rentalId: el.fcRental.id, on }) });
    inet.el.classList.add('rental-internet');
    inet.el.hidden = true;
    // What comes later (login, internet, Details) stands below what is already there, so nothing moves when it appears.
    const el = h('article', { class: 'card rental', data: { kind: r.kind || '' } },
      h('div', { class: 'rental-head' }, icon, h('div', { class: 'rental-titles' }, title, spec), badge.el),
      quit, working, msg, money, login.el, inet.el, more.el, history?.el, h('div', { class: 'rental-actions' }, desk, term, blender, earn, again, timer?.el, stop, report));
    el.fcRefs = { icon, title, badge, spec, working, meters, meterBox, extra, more: more.el, money, msg, desk, term, blender, earn, again, timer, stop, quit, quitText, report, login, inet, history };
    quitStop.addEventListener('click', () => stopRental(el.fcRental, quitStop));
    desk.addEventListener('click', () => FC.openDesktop(el.fcRental));
    term.addEventListener('click', () => FC.openTerminal(el.fcRental));
    earn.addEventListener('click', toSharePc);
    again.addEventListener('click', () => el.fcRental.state === 'waiting'
      ? FC.reviewStorage(el.fcRental) : FC.goRent(el.fcRental.kind === 'gpu' ? 'gpu' : 'cpu'));
    stop.addEventListener('click', () => stopRental(el.fcRental, stop));
    return el;
  }

  // "Host #A7F3 is leaving at 2:30 PM. Your PC will move to another host by itself (your files come along)."
  function leavingText(r) {
    const at = fmt.time(r.quitAt);
    const who = `${r.host || 'The host'} is leaving ${at ? `at ${at}` : 'soon'}.`;
    if (r.kind === 'storage') return `${who} ${r.use === 'os' ? 'Save what you need from the extra space first.' : 'Download your files before this copy stops.'}`;
    if (r.kind === 'gpu') return `${who} ${r.autoReplace ? 'We’ll look for a similar GPU then.' : 'This GPU rental ends then.'} Jobs do not move to another card.`;
    const backup = (FC.state.rented || []).find((x) => x.id === r.id)?.backup;
    if (backup && !backup.on) return `${who} ${backup.why === 'searching' ? 'We look for another PC. If none is free, this rental ends then.' : 'This rental ends then.'} Save what you need.`;
    if (backup && !backup.ready) return `${who} Your PC will move to another host by itself, but your files are not copied yet: save what you need. Then that PC's own price counts, and you open your programs again.`;
    return `${who} Your PC will move to another host by itself (your files come along). Then that PC's own price counts, and you open your programs again.`;
  }

  function updateRental(el, r) {
    el.fcRental = r;
    const x = el.fcRefs;
    const icon = kindOf(r.kind)[0];
    const ubuntu = r.kind === 'minipc' && FC.isDesktopOs(r.os);
    const desktop = r.kind === 'minipc' && FC.hasDesktop(r);
    setIcon(x.icon, desktop ? 'desktop' : ubuntu ? 'server' : icon);
    const waiting = r.state === 'waiting';
    setText(x.title, waiting ? 'Storage to review' : nameOf(r));
    const hoursPay = r.payWith === 'cash_hours';
    const noHours = r.state === 'out_of_credit' && hoursPay;
    const special = FC.rentalSpecial(r);
    const st = special ? [special.badge, special.tone, special.moving]
      : noHours ? ['Out of Bonus hours', 'red', false] : STATE[r.state] || [String(r.state || '…'), 'grey', false];
    x.badge.set(st[0], st[1]);
    setText(x.spec, r.kind === 'gpu' ? r.gpuName || 'Graphics card'
      : specText(r.spec) + (r.backup && r.state !== 'requested' ? ' · backup' : ''));
    const leaving = !DONE.includes(r.state) && (!!r.notice || (!!r.quitAt && ['active', 'starting', 'booting'].includes(r.state)));
    setText(x.quitText, leaving ? r.notice || leavingText(r) : '');
    show(x.quit, leaving);
    // A running card keeps the bar's space.
    show(x.working, !!st[2] || r.state === 'active');
    x.working.classList.toggle('is-still', !st[2]);
    const u = r.usage;
    const sp = r.spec;
    const running = !special && (r.state === 'active' || r.state === 'failover');
    if (x.meters.cpu) x.meters.cpu.set(num(u.cpuPct), u.cpuPct === undefined || u.cpuPct === null ? '—' : `${Math.round(num(u.cpuPct))}%`);
    if (x.meters.ram) x.meters.ram.set(num(sp.ramGb) ? (num(u.ramGb) / num(sp.ramGb)) * 100 : 0, `${fmt.gb(u.ramGb)} of ${fmt.gb(sp.ramGb)}`);
    if (x.meters.disk) x.meters.disk.set(num(sp.diskGb) ? (num(u.diskGb) / num(sp.diskGb)) * 100 : 0, `${fmt.gb(u.diskGb)} of ${fmt.gb(sp.diskGb)}`);
    if (x.meters.stored) x.meters.stored.set(num(sp.gb) ? (num(u.storedGb) / num(sp.gb)) * 100 : 0, `${fmt.gb(u.storedGb)} of ${fmt.gb(sp.gb)}`);
    show(x.meterBox, running && x.meterBox.children.length > 0);
    setText(x.extra, r.kind === 'gpu' && u.gpuSeconds !== undefined ? `${num(u.gpuSeconds).toFixed(1)} seconds of graphics card time used` : '');
    show(x.more, !x.meterBox.hidden || !!x.extra.textContent);
    x.history?.set(r.backupHistory);
    // "14.15 credits per hour · spent 3.20 credits" while it runs.
    const rate = r.ratePerHour !== undefined && r.ratePerHour !== null && !DONE.includes(r.state);
    let moneyParts;
    if (r.state === 'requested') moneyParts = [hoursPay ? 'Pays with Bonus hours' : 'No charge while waiting', timeLeft(r.requestExpiresAt)];
    else if (r.state === 'denied' || waiting) moneyParts = [];
    else if (special?.paused) moneyParts = [FC.PAUSED_TEXT, hoursPay ? `${fmt.cashHours(r.hoursUsed)} used` : `spent ${FC.shortCredits(r.spentCredits)} credits`];
    else if (r.kind === 'storage') moneyParts = [fmt.renewal(r), `Spent ${FC.shortCredits(r.spentCredits)} credits`];
    else if (hoursPay) moneyParts = ['Paid with Bonus hours', `${fmt.cashHours(r.hoursUsed)} used`];
    else if (r.kind === 'gpu') moneyParts = [fmt.gpuRate(r), `Spent ${FC.shortCredits(r.spentCredits)} credits`];
    else if (rate) moneyParts = [`${FC.shortCredits(r.ratePerHour)} credits per hour`, `spent ${FC.shortCredits(r.spentCredits)} credits`];
    else moneyParts = [`Spent ${FC.shortCredits(r.spentCredits)} credits`];
    moneyParts.push(fmt.computerLimit(r));
    if (r.kind !== 'minipc' && r.stopAt) moneyParts.push(stopLabel(r.stopAt));
    setText(x.money, moneyParts.filter(Boolean).join(' · '));
    show(x.money, !!x.money.textContent);
    const active = r.state === 'active' && !special;
    // While it starts, its buttons already have their place, but can't be pressed yet.
    const soon = r.kind === 'minipc' && ['starting', 'booting'].includes(r.state) && !special?.away;
    setText(x.msg, special ? special.text : r.message || (noHours ? 'You ran out of Bonus hours. Share your PC to earn more.' : DEFAULT_MSG[r.state])
      || (active && r.kind === 'minipc' ? `Your PC is ready. Press ${desktop ? 'Open desktop' : 'Open terminal'}.` : ''));
    show(x.desk, desktop && (active || soon));
    show(x.term, r.kind === 'minipc' && (active || soon));
    // With a desktop, the terminal is the second choice.
    x.term.classList.toggle('btn-primary', !desktop);
    x.term.classList.toggle('btn-soft', desktop);
    for (const b of [x.desk, x.term]) if (b.disabled !== !active) b.disabled = !active;
    if (x.blender) show(x.blender, !!r.blender && !special?.away);
    show(x.earn, r.state === 'out_of_credit');
    show(x.again, waiting || r.state === 'denied');
    ui.setLabel(x.again, waiting ? 'Review storage' : 'Find another host');
    x.timer?.set(special?.away ? null : r);
    show(x.stop, !DONE.includes(r.state));
    // The login shows while the PC is on or starting (not while it waits for a yes, has a problem, or stopped).
    const on = r.kind === 'minipc' && !special?.away && !DONE.includes(r.state) && !['requested', 'error'].includes(r.state);
    x.login.set(on ? r.login : null, r.id, r.os);
    const net = on ? r.internet : null;
    show(x.inet.el, !!net);
    if (net) x.inet.set(!!net.on, { sub: internetText(net) });
    ui.setLabel(x.stop, waiting ? 'Remove' : r.state === 'requested' ? 'Cancel' : r.state === 'searching' ? 'Stop search' : 'Stop');
    show(x.report, !waiting && !!r.host);
    if (x.report.title !== `Report ${r.host || 'this host'}`) x.report.title = `Report ${r.host || 'this host'}`;
    if (el.dataset.state !== r.state) el.dataset.state = r.state || '';
  }

  // "Internet used: 120 MB" under the internet switch of a mini-PC (also on the combined cards, computers.js).
  function internetText(net) {
    if (!net.on) return 'Off: this computer has no internet.';
    if (net.pausedUntil) return 'Paused: it used a lot of internet this hour. It comes back by itself.';
    const mb = (Number(net.usedBytes) || 0) / 1048576;
    return `Internet used: ${mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`}`;
  }
  FC.internetText = internetText;

  async function stopRental(r, btn) {
    const asking = r.state === 'requested';
    const ok = await FC.confirm(r.state === 'waiting' ? {
      title: 'Remove this storage request?', text: 'No storage has been rented or paid for.', yes: 'Remove',
    } : r.kind === 'storage' && r.use === 'os' ? {
      title: 'Stop the extra space?',
      text: 'Everything in the extra space will be gone. Save what you need first. Your PC goes on working. You get no credits back for the extra space.',
      yes: 'Stop it', danger: true,
    } : r.kind === 'storage' ? {
      title: 'Stop this storage copy?',
      text: `Download your files first. This removes the copy on ${r.hostName || r.host} and stops future payments. ${FC.storageRefund}`,
      yes: 'Stop copy', danger: true,
    } : asking ? {
      title: 'Cancel this request?',
      text: `${r.host || 'The host'} will not be asked any more. Nothing was used.`,
      yes: 'Cancel request',
      no: 'Keep waiting',
      danger: true,
    } : r.kind === 'gpu' ? {
      title: r.state === 'searching' ? 'Stop looking for a GPU?' : 'Stop renting this GPU?',
      text: 'This stops the GPU and any replacement. Work already done can still be charged.',
      yes: r.state === 'searching' ? 'Stop search' : 'Stop GPU', danger: true,
    } : {
      title: 'Stop renting this?',
      text: `${nameOf(r)} will be turned off. Anything saved on it will be gone. ${r.space ? `${FC.spaceStopText} ` : ''}${FC.storageStopText(r.storageOnStop)}`.trim(),
      yes: 'Stop it',
      danger: true,
    });
    if (!ok) return;
    try {
      await ui.busy(btn, () => FC.call('rental.end', { rentalId: r.id }), asking ? 'Cancelling…' : 'Stopping…');
      FC.toast('success', asking || r.state === 'waiting' ? 'Request cancelled.' : 'Stopped.');
    } catch (_) {
      // toast already shown
    }
  }

  function createHost(item) {
    const icon = h('span', { class: 'host-icon', aria: { hidden: 'true' } });
    const title = h('div', { class: 'host-title' });
    const sub = h('div', { class: 'host-sub' });
    const role = ui.badge();
    const earned = h('div', { class: 'host-earned' });
    const report = FC.reportButton(() => FC.reportUser(el.fcItem, 'renter'), 'Report this renter');
    const el = h('div', { class: 'host-row' }, icon, h('div', { class: 'host-texts' }, title, sub), role.el, earned, report);
    el.fcRefs = { icon, title, sub, role, earned, report };
    return el;
  }

  function updateHost(el, item) {
    el.fcItem = item;
    const x = el.fcRefs;
    const [icon, name] = kindOf(item.kind);
    const hoursPay = item.payWith === 'cash_hours';
    setIcon(x.icon, icon);
    setText(x.title, `${name} for ${item.renter || 'someone'}`);
    const payment = hoursPay ? 'Pays with Bonus hours' : item.free ? 'Free' : 'Pays with credits';
    setText(x.sub, [specText(item.spec), hoursPay || item.state === 'requested' ? payment : ''].filter(Boolean).join(' · '));
    if (item.state === 'requested') x.role.set('Waiting for you', 'amber');
    else if (item.state === 'denied') x.role.set('You said no', 'grey');
    else if (item.quitAt) x.role.set(`Stopping at ${fmt.time(item.quitAt)}`, 'amber');
    else if (item.role === 'standby') x.role.set('Backup', 'blue');
    else x.role.set('Main', 'green');
    setText(x.earned, hoursPay ? '+Trust Score' : `+${FC.shortCredits(item.earnedCredits)} credits`);
  }

  // ---- The list of rentals: running first, then the newest stopped one, then the older ones as one line each

  const OLD_SHOWN = 3;
  let allOld = false;
  // While the page is open every card keeps its place (id -> group) and its height, so nothing jumps when a PC gets
  // ready or stops. Opening the page again sorts them anew.
  const places = new Map();
  const stopped = new Map(); // id -> when this window saw it stop
  const running = new Set();

  function drawCard(el, r) {
    const height = el.offsetHeight;
    const was = el.dataset.state;
    if (r.isComputer) FC.computerCard.update(el, r);
    else updateRental(el, r);
    if (height && was && was !== el.dataset.state) el.style.minHeight = `${height}px`;
  }

  function createOld() {
    const name = h('span', { class: 'old-name' });
    const state = h('span', { class: 'old-state' });
    const when = h('span', { class: 'old-when' });
    const cost = h('span', { class: 'old-cost' });
    const body = h('div', { class: 'old-body' });
    const el = h('details', { class: 'old-rental' }, h('summary', {}, name, state, when, cost), body);
    el.fcRefs = { name, state, when, cost, body, card: null };
    // The whole card (with "Report") is made when the line is opened.
    el.addEventListener('toggle', () => el.open && updateOld(el, el.fcItem));
    return el;
  }

  function updateOld(el, item) {
    el.fcItem = item;
    const x = el.fcRefs;
    const parts = item.isComputer ? item.parts : [item];
    const lead = parts.find((r) => r.kind === 'minipc') || parts[0];
    setText(x.name, item.isComputer ? FC.computerName(item) : nameOf(item));
    setText(x.state, (STATE[lead.state] || STATE.ended)[0]);
    const at = lead.endedAt || lead.startedAt;
    const day = at ? fmt.date(at) : ''; // (a rental the host refused never started)
    setText(x.when, !day ? '' : lead.endedAt ? `${day}, ${fmt.time(at)}` : `Started ${fmt.dateInText(at)}, ${fmt.time(at)}`);
    setText(x.cost, lead.payWith === 'cash_hours' ? fmt.cashHours(lead.hoursUsed)
      : `${FC.shortCredits(parts.reduce((sum, r) => sum + num(r.spentCredits), 0))} credits`);
    if (!el.open) return;
    if (!x.card) x.body.append(x.card = item.isComputer ? FC.computerCard.create(item) : createRental(item));
    if (item.isComputer) FC.computerCard.update(x.card, item);
    else updateRental(x.card, item);
  }

  function updateRentals(rentals) {
    const items = FC.rentalItems(rentals, places, stopped);
    for (const item of items) {
      if (!places.has(item.id)) places.set(item.id, FC.rentalGroup(item));
      if (FC.rentalGroup(item) < 2) running.add(item.id);
      else if (running.delete(item.id)) stopped.set(item.id, Date.now());
    }
    const { cards, old } = FC.splitRentals(items, places);
    FC.syncList(t.rentals, cards, (r) => r.id, (r) => (r.isComputer ? FC.computerCard.create(r) : createRental(r)), drawCard);
    FC.syncList(t.oldList, allOld ? old : old.slice(0, OLD_SHOWN), (r) => r.id, createOld, updateOld);
    show(t.old, old.length > 0);
    show(t.oldMore, !allOld && old.length > OLD_SHOWN);
  }

  function onShow() {
    places.clear();
    allOld = false;
    for (const el of t.rentals.children) {
      el.style.minHeight = '';
      el.fcWasStarting = false;
    }
    if (FC.state) update(FC.state);
  }

  function update(s) {
    const signedIn = !!s.user;
    t.farm.update(s);
    // Parts assembled together (same computerId) show as one computer card (computers.js).
    updateRentals(s.rentals);
    show(t.rentEmpty, signedIn && !s.rentals.length);
    show(t.rentSignedOut, !signedIn && !s.rentals.length);

    const sh = s.sharing;
    for (const kind of ['minipc', 'storage', 'gpu']) t.statusBoxes[kind].set(sh[kind].enabled ? sh[kind].status : null);
    FC.syncList(t.hosting, s.hosting, (x) => x.id, createHost, updateHost);
    const sharingOn = [sh.minipc, sh.storage, sh.gpu].some((x) => x.enabled);
    const anyStatus = ['minipc', 'storage', 'gpu'].some((k) => sh[k].enabled && sh[k].status && sh[k].status.text);
    show(t.shareEmpty, !s.hosting.length && !sharingOn);
    show(t.shareWaiting, !s.hosting.length && sharingOn && !anyStatus);
    t.files.update(s);
    show(t.files.el, signedIn);
  }

  FC.stopRental = stopRental;
  FC.tabs.mystuff = { mount, update, onShow };
})();
