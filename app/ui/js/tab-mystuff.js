'use strict';
// My Stuff tab: things I rent (terminal / connect / stop) and things I share.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};

  const KIND = { minipc: ['cpu', 'Mini-PC'], storage: ['storage', 'Storage'], gpu: ['gpu', 'GPU'] };
  // The small picture in front of a rental or a hosting row (only redrawn when it changes).
  function setIcon(el, name) {
    if (el.dataset.icon === name) return;
    el.dataset.icon = name;
    el.replaceChildren(FC.icon(FC.hasIcon(name) ? name : 'box'));
  }
  const kindOf = (k) => KIND[k] || ['box', 'Rental'];
  // state -> [badge text, tone, show a moving bar]
  const STATE = {
    waiting: ['Not rented', 'amber', false],
    requested: ['Waiting for the host', 'blue', true],
    starting: ['Starting', 'amber', true],
    booting: ['Booting', 'blue', true],
    active: ['Running', 'green', false],
    failover: ['Moving to backup', 'amber', true],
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
    failover: 'Moving to the backup computer…',
    denied: 'The host said no. Nothing was used. Try another host.',
    out_of_credit: 'You ran out of credits. Share your PC to earn more.',
    error: 'Something went wrong with this rental.',
  };
  const t = {};
  const timeLeft = (iso) => fmt.timeLeft(iso);

  function specText(spec) {
    const parts = [];
    if (spec.cores !== undefined && spec.cores !== null) parts.push(fmt.plural(num(spec.cores), 'core', 'cores'));
    if (spec.ramGb !== undefined && spec.ramGb !== null) parts.push(`${num(spec.ramGb)} GB RAM`);
    if (spec.diskGb !== undefined && spec.diskGb !== null) parts.push(`${num(spec.diskGb)} GB disk`);
    if (spec.gb !== undefined && spec.gb !== null) parts.push(`${num(spec.gb)} GB`);
    return parts.join(' · ');
  }

  FC.vmBackupHistory = function () {
    const details = ui.details({ label: 'VM Backup History' });
    const list = h('ul', { class: 'rental-extra' });
    details.body.append(list);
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
          h('time', { dateTime: at, text: new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) }),
          `: Moved to a backup PC. ${diskReset ? 'Started with a new disk.' : 'Kept the original disk.'}`)));
      },
    };
  };

  function mount(panel) {
    t.rentals = h('div', { class: 'rental-grid', id: 'mystuff-rentals' });
    t.rentEmpty = ui.empty({
      icon: 'box',
      title: "You're not renting anything yet",
      text: 'Rent a computer, keep files safe or try a GPU.',
      actions: [ui.button('Find something to rent', { kind: 'primary', icon: 'search', onClick: () => FC.goRent('all') })],
    });
    const reg = ui.button('Sign in', { kind: 'primary', onClick: () => FC.showRegisterPrompt() });
    t.rentSignedOut = ui.empty({ icon: 'user', title: 'Sign in to start', text: 'New accounts get 200 free credits to rent computers.', actions: [reg] });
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
    t.gpuDemo = FC.gpuDemoBox();
    t.statusBoxes = {};
    const statusLabels = { minipc: 'CPU & RAM', storage: 'Storage', gpu: 'GPU' };
    for (const kind of ['minipc', 'storage', 'gpu']) {
      t.statusBoxes[kind] = ui.status({ id: `mystuff-status-${kind}`, label: statusLabels[kind] });
      t.shareStatus.appendChild(t.statusBoxes[kind].el);
    }
    // "Things I rent" / "Things I share" with a small picture in front.
    const section = (icon, text) => h('h2', { class: 'section-title' }, h('span', { class: 'section-icon', aria: { hidden: 'true' } }, FC.icon(icon)), text);
    panel.append(
      section('desktop', 'Things I rent'), t.rentals, t.rentEmpty, t.rentSignedOut,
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
    } else if (r.kind === 'storage') meters.stored = ui.meter({ label: 'Stored', icon: '' });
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
    const conn = ui.button('Connect apps', { kind: 'soft', size: 'sm', icon: 'plug', data: { act: 'connect' } });
    const earn = ui.button('Earn credits', { kind: 'soft', size: 'sm', data: { act: 'earn' } });
    const again = ui.button('Find another host', { kind: 'primary', size: 'sm', icon: 'search', data: { act: 'again' } });
    const stop = ui.button('Stop', { kind: 'danger', size: 'sm', data: { act: 'stop' } });
    // The host gave notice: it is leaving at quitAt and the rental moves to another host by itself.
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
    const el = h('article', { class: 'card rental' },
      h('div', { class: 'rental-head' }, icon, h('div', { class: 'rental-titles' }, title, spec), badge.el),
      quit, working, msg, login.el, inet.el, money, more.el, history?.el, h('div', { class: 'rental-actions' }, desk, term, conn, earn, again, stop, report));
    el.fcRefs = { icon, title, badge, spec, working, meters, meterBox, extra, more: more.el, money, msg, desk, term, conn, earn, again, stop, quit, quitText, report, login, inet, history };
    quitStop.addEventListener('click', () => stopRental(el.fcRental, quitStop));
    desk.addEventListener('click', () => FC.openDesktop(el.fcRental));
    term.addEventListener('click', () => FC.openTerminal(el.fcRental));
    conn.addEventListener('click', () => openConnect(el.fcRental));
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
    if (r.kind === 'storage') return `${who} Download your files before this copy stops.`;
    if (r.kind === 'gpu') return `${who} Your GPU will move to another host by itself.`;
    return `${who} Your PC will move to another host by itself (your files come along).`;
  }

  function updateRental(el, r) {
    el.fcRental = r;
    const x = el.fcRefs;
    const [icon, name0] = kindOf(r.kind);
    // Every Ubuntu (24.04, 26.04, 26.10) is a desktop: "Ubuntu 26.04 @ Host #E5D2" (the picture says desktop), except a
    // Server (V0.0.2.1): "Ubuntu 26.04 Server @ Host #E5D2", Open terminal only.
    const ubuntu = r.kind === 'minipc' && FC.isDesktopOs(r.os);
    const desktop = r.kind === 'minipc' && FC.hasDesktop(r);
    const name = ubuntu ? FC.osName(r.os, r.edition) : name0;
    setIcon(x.icon, desktop ? 'desktop' : ubuntu ? 'server' : icon);
    const waiting = r.state === 'waiting';
    setText(x.title, waiting ? 'Storage to review' : r.hostName || r.host ? `${name} @ ${r.hostName || r.host}` : name);
    const hoursPay = r.payWith === 'cash_hours';
    const noHours = r.state === 'out_of_credit' && hoursPay;
    const st = noHours ? ['Out of Bonus hours', 'red', false] : STATE[r.state] || [String(r.state || '…'), 'grey', false];
    x.badge.set(st[0], st[1]);
    setText(x.spec, specText(r.spec) + (r.backup ? ' · backup' : ''));
    const leaving = !DONE.includes(r.state) && (!!r.notice || (!!r.quitAt && ['active', 'starting', 'booting'].includes(r.state)));
    setText(x.quitText, leaving ? r.notice || leavingText(r) : '');
    show(x.quit, leaving);
    show(x.working, !!st[2]);
    const u = r.usage;
    const sp = r.spec;
    const running = r.state === 'active' || r.state === 'failover';
    if (x.meters.cpu) x.meters.cpu.set(num(u.cpuPct), u.cpuPct === undefined || u.cpuPct === null ? '—' : `${Math.round(num(u.cpuPct))}%`);
    if (x.meters.ram) x.meters.ram.set(num(sp.ramGb) ? (num(u.ramGb) / num(sp.ramGb)) * 100 : 0, `${fmt.gb(u.ramGb)} of ${fmt.gb(sp.ramGb)}`);
    if (x.meters.disk) x.meters.disk.set(num(sp.diskGb) ? (num(u.diskGb) / num(sp.diskGb)) * 100 : 0, `${fmt.gb(u.diskGb)} of ${fmt.gb(sp.diskGb)}`);
    if (x.meters.stored) x.meters.stored.set(num(sp.gb) ? (num(u.storedGb) / num(sp.gb)) * 100 : 0, `${fmt.gb(u.storedGb)} of ${fmt.gb(sp.gb)}`);
    show(x.meterBox, running && x.meterBox.children.length > 0);
    setText(x.extra, r.kind === 'gpu' && u.gpuSeconds !== undefined ? `${num(u.gpuSeconds).toFixed(1)} GPU-seconds used` : '');
    show(x.more, !x.meterBox.hidden || !!x.extra.textContent);
    x.history?.set(r.backupHistory);
    // "14.15 credits/hour · spent 3.20" while it runs.
    const rate = r.ratePerHour !== undefined && r.ratePerHour !== null && !DONE.includes(r.state);
    let moneyParts;
    if (r.state === 'requested') moneyParts = [hoursPay ? 'Pays with Bonus hours' : '', timeLeft(r.requestExpiresAt)];
    else if (r.state === 'denied' || waiting) moneyParts = [];
    else if (r.kind === 'storage') moneyParts = [fmt.renewal(r), `Spent ${fmt.price(r.spentCredits)} credits`];
    else if (hoursPay) moneyParts = ['Paid with Bonus hours', `${fmt.cashHours(r.hoursUsed)} used`];
    else if (rate) moneyParts = [`${fmt.price(r.ratePerHour)} credits/hour`, `spent ${fmt.credits(r.spentCredits)}`];
    else moneyParts = [`Spent ${fmt.credits(r.spentCredits)} credits`];
    setText(x.money, moneyParts.filter(Boolean).join(' · '));
    show(x.money, !!x.money.textContent);
    setText(x.msg, r.message || (noHours ? 'You ran out of Bonus hours. Share your PC to earn more.' : DEFAULT_MSG[r.state]) || '');
    const active = r.state === 'active';
    show(x.desk, desktop && active);
    show(x.term, r.kind === 'minipc' && active);
    // With a desktop, the terminal is the second choice.
    x.term.classList.toggle('btn-primary', !desktop);
    x.term.classList.toggle('btn-soft', desktop);
    show(x.conn, r.kind === 'minipc' && active);
    show(x.earn, r.state === 'out_of_credit');
    show(x.again, waiting || r.state === 'denied');
    ui.setLabel(x.again, waiting ? 'Review storage' : 'Find another host');
    show(x.stop, !DONE.includes(r.state));
    // The login shows while the mini-PC is on or starting (not while it waits for a yes, has a problem, or stopped).
    x.login.set(r.kind === 'minipc' && !DONE.includes(r.state) && !['requested', 'error'].includes(r.state) ? r.login : null, r.id);
    const net = r.kind === 'minipc' && !DONE.includes(r.state) && !['requested', 'error'].includes(r.state) ? r.internet : null;
    show(x.inet.el, !!net);
    if (net) x.inet.set(!!net.on, { sub: internetText(net) });
    ui.setLabel(x.stop, waiting ? 'Remove' : r.state === 'requested' ? 'Cancel' : 'Stop');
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
    } : r.kind === 'storage' ? {
      title: 'Stop this storage copy?',
      text: `Download your files first. This removes the copy on ${r.hostName || r.host} and stops future payments. Stopping an online copy does not refund it.`,
      yes: 'Stop copy', danger: true,
    } : asking ? {
      title: 'Cancel this request?',
      text: `${r.host || 'The host'} will not be asked any more. Nothing was used.`,
      yes: 'Cancel request',
      no: 'Keep waiting',
      danger: true,
    } : {
      title: 'Stop renting this?',
      text: `${kindOf(r.kind)[1]} @ ${r.host || 'Host'} will be turned off. Anything saved on it will be gone.`,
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

  async function openConnect(r) {
    if (!FC.requireAccount()) return;
    const holder = h('div', { class: 'connect-holder' }, h('p', { class: 'dialog-text', text: 'Connecting…' }));
    FC.dialog({ title: `Connect apps to ${r.host || 'your mini-PC'}`, icon: '', body: holder, className: 'dialog-connect', actions: [{ label: 'Done', kind: 'primary', value: true }] });
    try {
      const info = await FC.call('connect.bridge', { rentalId: r.id }, { quiet: true });
      holder.replaceChildren(FC.buildConnectInfo(info && typeof info === 'object' ? info : {}, r.id));
    } catch (e) {
      holder.replaceChildren(h('p', { class: 'dialog-text', text: `${e.message}` }));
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
    setText(x.sub, [specText(item.spec), hoursPay ? 'Pays with Bonus hours' : ''].filter(Boolean).join(' · '));
    if (item.state === 'requested') x.role.set('Waiting for you', 'amber');
    else if (item.state === 'denied') x.role.set('You said no', 'grey');
    else if (item.quitAt) x.role.set(`Stopping at ${fmt.time(item.quitAt)}`, 'amber');
    else if (item.role === 'standby') x.role.set('Backup', 'blue');
    else x.role.set('Main', 'green');
    setText(x.earned, hoursPay ? '+Trust Score' : `+${fmt.credits(item.earnedCredits)} credits`);
  }

  function update(s) {
    const signedIn = !!s.user;
    // Parts assembled together (same computerId) show as one computer card (computers.js).
    const items = FC.rentalItems ? FC.rentalItems(s.rentals) : s.rentals;
    FC.syncList(t.rentals, items, (r) => r.id,
      (r) => (r.isComputer ? FC.computerCard.create(r) : createRental(r)),
      (el, r) => (r.isComputer ? FC.computerCard.update(el, r) : updateRental(el, r)));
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
  FC.openConnect = (r) => openConnect(r);
  FC.tabs.mystuff = { mount, update };
})();
