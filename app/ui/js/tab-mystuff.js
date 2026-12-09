'use strict';
// My Stuff tab: things I rent (terminal / connect / stop) and things I share.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};

  const KIND = { minipc: ['cpu', 'Mini-PC'], storage: ['storage', 'Safe storage'], gpu: ['gpu', 'GPU'] };
  // The small picture in front of a rental or a hosting row (only redrawn when it changes).
  function setIcon(el, name) {
    if (el.dataset.icon === name) return;
    el.dataset.icon = name;
    el.replaceChildren(FC.icon(FC.hasIcon(name) ? name : 'box'));
  }
  const kindOf = (k) => KIND[k] || ['box', 'Rental'];
  // state -> [badge text, tone, show a moving bar]
  const STATE = {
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

  function mount(panel) {
    t.earned = h('div', { class: 'pill pill-soft', id: 'mystuff-earned' });
    const head = h('div', { class: 'earned-line' }, t.earned);
    t.rentals = h('div', { class: 'rental-grid', id: 'mystuff-rentals' });
    t.rentEmpty = ui.empty({
      icon: 'box',
      title: "You're not renting anything yet",
      text: 'Rent a computer, keep files safe or try GPU magic.',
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
    panel.append(
      head,
      h('h2', { class: 'section-title', text: 'Things I rent' }), t.rentals, t.rentEmpty, t.rentSignedOut,
      t.files.el,
      h('h2', { class: 'section-title', text: 'Things I share' }), t.shareStatus, t.hosting, t.shareEmpty, t.shareWaiting,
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
    const el = h('article', { class: 'card rental' },
      h('div', { class: 'rental-head' }, icon, h('div', { class: 'rental-titles' }, title, spec), badge.el),
      quit, working, msg, meterBox, extra, login.el, money, h('div', { class: 'rental-actions' }, desk, term, conn, earn, again, stop, report));
    el.fcRefs = { icon, title, badge, spec, working, meters, meterBox, extra, money, msg, desk, term, conn, earn, again, stop, quit, quitText, report, login };
    quitStop.addEventListener('click', () => stopRental(el.fcRental, quitStop));
    desk.addEventListener('click', () => FC.openDesktop(el.fcRental));
    term.addEventListener('click', () => FC.openTerminal(el.fcRental));
    conn.addEventListener('click', () => openConnect(el.fcRental));
    earn.addEventListener('click', toSharePc);
    again.addEventListener('click', () => FC.goRent(el.fcRental && el.fcRental.kind === 'gpu' ? 'gpu' : 'cpu'));
    stop.addEventListener('click', () => stopRental(el.fcRental, stop));
    return el;
  }

  function sinceText(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toDateString() === new Date().toDateString() ? fmt.time(iso) : fmt.date(iso);
  }

  // "Host #A7F3 is leaving at 2:30 PM. Your PC will move to another host by itself (your files come along)."
  function leavingText(r) {
    const at = fmt.time(r.quitAt);
    const who = `${r.host || 'The host'} is leaving ${at ? `at ${at}` : 'soon'}.`;
    if (r.kind === 'storage') return `${who} Your files will move to another host by themselves.`;
    if (r.kind === 'gpu') return `${who} Your GPU will move to another host by itself.`;
    return `${who} Your PC will move to another host by itself (your files come along).`;
  }

  function updateRental(el, r) {
    el.fcRental = r;
    const x = el.fcRefs;
    const [icon, name0] = kindOf(r.kind);
    // Every Ubuntu (24.04, 26.04, 26.10) is a desktop: "Ubuntu 26.04 @ Host #E5D2" (the picture says desktop).
    const ubuntu = r.kind === 'minipc' && FC.isDesktopOs(r.os);
    const name = ubuntu ? FC.osName(r.os) : name0;
    setIcon(x.icon, ubuntu ? 'desktop' : icon);
    setText(x.title, r.hostName || r.host ? `${name} @ ${r.hostName || r.host}` : name);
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
    const since = r.startedAt ? sinceText(r.startedAt) : '';
    const hasRate = r.ratePerHour !== undefined && r.ratePerHour !== null;
    let moneyParts;
    if (r.state === 'requested') moneyParts = [hoursPay ? 'Pays with Bonus hours' : '', timeLeft(r.requestExpiresAt)];
    else if (r.state === 'denied') moneyParts = [];
    else if (hoursPay) moneyParts = ['Paid with Bonus hours', `${fmt.cashHours(r.hoursUsed)} used`, since ? `since ${since}` : ''];
    else moneyParts = [`Spent ${fmt.credits(r.spentCredits)} credits`, hasRate ? `${fmt.credits(r.ratePerHour)} credits/hour` : '', since ? `since ${since}` : ''];
    setText(x.money, moneyParts.filter(Boolean).join(' · '));
    show(x.money, !!x.money.textContent);
    setText(x.msg, r.message || (noHours ? 'You ran out of Bonus hours. Share your PC to earn more.' : DEFAULT_MSG[r.state]) || '');
    const active = r.state === 'active';
    show(x.desk, ubuntu && active);
    show(x.term, r.kind === 'minipc' && active);
    // With a desktop, the terminal is the second choice.
    x.term.classList.toggle('btn-primary', !ubuntu);
    x.term.classList.toggle('btn-soft', ubuntu);
    show(x.conn, r.kind === 'minipc' && active);
    show(x.earn, r.state === 'out_of_credit');
    show(x.again, r.state === 'denied');
    show(x.stop, !DONE.includes(r.state));
    // The login shows while the mini-PC is on or starting (not while it waits for a yes, has a problem, or stopped).
    x.login.set(r.kind === 'minipc' && !DONE.includes(r.state) && !['requested', 'error'].includes(r.state) ? r.login : null, r.id);
    ui.setLabel(x.stop, r.state === 'requested' ? 'Cancel' : 'Stop');
    show(x.report, !!r.host);
    if (x.report.title !== `Report ${r.host || 'this host'}`) x.report.title = `Report ${r.host || 'this host'}`;
    if (el.dataset.state !== r.state) el.dataset.state = r.state || '';
  }

  async function stopRental(r, btn) {
    const asking = r.state === 'requested';
    const ok = await FC.confirm(asking ? {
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
      FC.toast('success', asking ? 'Request cancelled.' : 'Stopped.');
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
    setText(t.earned, `Earned today: ${fmt.credits(s.sharing.earnedToday)} credits · All time: ${fmt.credits(s.sharing.earnedTotal)} credits`);
    show(t.earned, signedIn);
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

  FC.openConnect = (r) => openConnect(r);
  FC.tabs.mystuff = { mount, update };
})();
