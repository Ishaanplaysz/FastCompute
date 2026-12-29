'use strict';
// "Your computers" in My stuff: rentals that were assembled together (same computerId) show as ONE computer card
// that lists its parts. While the PC starts (rentals[].start) the card shows a progress bar with the step and
// "Watch it start" (opens the "Starting your computer" window, js/boot.js); when it
// is ready: Open terminal (Terminal, Alpine) or Open desktop (Ubuntu).
(function () {
  const { h, setText, show, num, fmt, ui } = FC;

  const OS = {
    terminal: ['PC with a terminal', 'terminal'],
    alpine: ['Alpine Linux computer', 'code'],
  };
  const osOf = (os, edition) => (FC.isDesktopOs(os)
    ? [`${FC.osName(os, edition)} computer`, edition === 'server' ? 'server' : 'desktop'] : OS[os] || OS.terminal);
  // state -> [badge text, tone]
  const STATE = {
    requested: ['Waiting for the host', 'blue'],
    starting: ['Starting', 'amber'],
    booting: ['Starting', 'amber'],
    waiting: ['Waiting', 'amber'],
    searching: ['Finding a GPU', 'amber'],
    active: ['Ready', 'green'],
    failover: ['Moving to the backup PC', 'amber'],
    ended: ['Stopped', 'grey'],
    denied: ['The host said no', 'grey'],
    out_of_credit: ['Out of credits', 'red'],
    error: ['Problem', 'red'],
  };
  const DONE = ['ended', 'out_of_credit', 'denied'];
  const who = (r) => r.hostName || r.host || '';

  const allOf = (item) => (item.isComputer ? item.parts : [item]);
  const leadOf = (item) => item.isComputer ? item.parts.find((r) => r.kind === 'minipc') || item.parts[0] : item;
  const group = (r) => r.state === 'active' ? 0 : DONE.includes(r.state) ? 2 : 1;
  FC.rentalGroup = (item) => group(leadOf(item)); // 0 running, 1 on its way, 2 over

  // The backup PC costs more and waits for a yes on the Rented page: nothing is charged until then.
  const waitsForPrice = (r) => (Array.isArray(FC.state?.rented) ? FC.state.rented : [])
    .some((e) => e && e.id === r.id && e.role === 'renter' && e.ask && Number.isFinite(Number(e.ask.after ?? NaN)));

  // A rental whose state alone would tell the wrong thing: { badge, tone, moving, text, paused, away }, or null.
  // paused: nothing is charged now. away: it can only be used on the person's other PC.
  FC.rentalSpecial = function (r) {
    if (!r || DONE.includes(r.state) || r.state === 'requested') return null;
    const paused = waitsForPrice(r);
    if (paused) return { badge: 'Waiting for your answer', tone: 'amber', moving: false, paused, text: 'Your backup PC is ready, but it costs more. Open Rented to say yes or stop.' };
    if (r.otherPc === true) {
      return { badge: 'On your other PC', tone: 'blue', moving: false, away: true,
        text: 'You started this on your other PC. Open FastCompute there to use it. You can stop it here.' };
    }
    if (r.reconnecting === true && ['starting', 'booting'].includes(r.state)) {
      return { badge: 'Connecting again…', tone: 'amber', moving: true,
        text: FC.state?.hub?.connected === false ? 'Your internet is gone. Your PC connects again by itself when it is back.'
          : 'The connection to your PC is gone. It connects again by itself.' };
    }
    return null;
  };
  FC.PAUSED_TEXT = 'Paused. Nothing is charged until you answer.';

  // At most 2 decimals; only very small amounts show up to 4.
  FC.shortCredits = (v) => {
    const n = Math.abs(num(v));
    if (!n || n >= 0.01) return fmt.credits(v);
    return n < 0.0001 ? '0.0001' : num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  };

  // Sort the cards, not the rentals: the PC determines the status and date of an assembled computer. Running ones come
  // first, stopped ones last, always the newest first. places (id -> group): cards that keep the place they had.
  // stopped (id -> time): when this window saw a rental stop.
  FC.rentalItems = function (rentals, places, stopped) {
    const out = [];
    const byId = new Map();
    const running = new Set((rentals || []).filter((r) => r.kind === 'minipc' && !DONE.includes(r.state)).map((r) => r.computerId));
    for (const r of rentals || []) {
      const cid = r.computerId ? String(r.computerId) : '';
      // Waiting is a local request, not a paid copy. After a PC stops, its remaining rentals have their own controls.
      if (!cid || r.state === 'waiting' || (!running.has(cid) && !DONE.includes(r.state))) {
        out.push(r);
        continue;
      }
      let c = byId.get(cid);
      if (!c) {
        c = { id: `computer-${cid}`, computerId: cid, isComputer: true, parts: [] };
        byId.set(cid, c);
        out.push(c);
      }
      c.parts.push(r);
    }
    const place = (item) => places?.get(item.id) ?? group(leadOf(item));
    const since = (item) => {
      const r = leadOf(item);
      return (place(item) === 2 && (Date.parse(r.endedAt) || stopped?.get(item.id))) || Date.parse(r.startedAt) || 0;
    };
    return out.sort((a, b) => place(a) - place(b) || since(b) - since(a));
  };

  // The full cards: everything that runs, costs or can still be used, and the newest stopped one. old: the rest.
  FC.splitRentals = function (items, places) {
    let newest = true;
    const cards = [];
    const old = [];
    for (const item of items) {
      const over = (places?.get(item.id) ?? group(leadOf(item))) === 2;
      const needed = allOf(item).some((r) => !DONE.includes(r.state) || r.blender);
      (!over || needed || newest ? cards : old).push(item);
      if (over) newest = false;
    }
    return { cards, old };
  };

  function partLine(r) {
    const kind = r.kind;
    const sp = r.spec || {};
    if (kind === 'minipc') return { icon: 'cpu', title: 'CPU and RAM', text: `${fmt.plural(num(sp.cores), 'core', 'cores')}, ${num(sp.ramGb)} GB RAM, ${num(sp.diskGb)} GB disk${who(r) ? ` - from ${who(r)}` : ''}` };
    if (kind === 'gpu') {
      const name = r.gpuName || FC.offerById?.(r.offerId)?.gpuName || 'Graphics card';
      const title = DONE.includes(r.state) ? 'Stopped GPU' : r.gpuReplaced ? 'Replacement GPU' : 'Remote GPU';
      return { icon: 'gpu', title, text: [name, who(r), fmt.gpuRate(r)].filter(Boolean).join(' · ') };
    }
    return { icon: 'storage', title: r.use === 'os' ? 'Extra space' : 'Storage copy', text: [`${num(sp.gb)} GB`, who(r), fmt.renewal(r), r.stopAt && 'Stops with PC'].filter(Boolean).join(' · ') };
  }

  // Every prepaid copy has its own host, renewal and stop button. said: what the card itself already says.
  function partsOf(parts, said) {
    const rows = [];
    const space = parts.find((p) => p.space)?.space;
    for (const kind of ['minipc', 'gpu', 'storage']) {
      const sameKind = parts.filter((p) => p.kind === kind);
      if (kind === 'gpu') sameKind.sort((a, b) => group(a) - group(b));
      for (const r of sameKind) {
        const note = r.use === 'os' && space ? space.text : DONE.includes(r.state) || r.state === 'error' || (kind === 'gpu' && (r.gpuReplaced || r.state !== 'active'))
          ? r.message || STATE[r.state]?.[0] : '';
        rows.push({ ...partLine(r), key: r.id, kind, state: r.state, note: note === said ? '' : note, blender: !!r.blender });
      }
    }
    return rows;
  }
  FC.computerParts = partsOf;

  function create(c) {
    const icon = h('div', { class: 'rental-icon', aria: { hidden: 'true' } });
    const title = h('div', { class: 'rental-title' });
    const sub = h('div', { class: 'rental-spec' });
    const badge = ui.badge();
    const stepText = h('span', { class: 'computer-step-text' });
    const stepPct = h('span', { class: 'computer-step-pct num' });
    const fill = h('span', { class: 'progress-fill' });
    const bar = h('div', { class: 'progress computer-progress', role: 'progressbar', aria: { valuemin: '0', valuemax: '100', label: 'Starting' } }, fill);
    const watch = ui.button('Watch it start', { kind: 'soft', size: 'sm', icon: 'play', data: { act: 'watch' } });
    const start = h('div', { class: 'computer-start', hidden: true }, h('div', { class: 'computer-step' }, stepText, stepPct), bar,
      h('div', { class: 'computer-watch' }, watch));
    const parts = h('ul', { class: 'computer-parts', aria: { label: 'Parts' } });
    const gpuNote = h('div', { class: 'rental-spec', text: FC.gpuBillingNote, hidden: true });
    const quit = h('div', { class: 'flash flash-warn rental-quit', hidden: true });
    const meters = { cpu: ui.meter({ label: 'CPU', icon: '' }), ram: ui.meter({ label: 'RAM', icon: '' }), disk: ui.meter({ label: 'Disk', icon: '' }) };
    const meterBox = h('div', { class: 'rental-meters' }, meters.cpu.el, meters.ram.el, meters.disk.el);
    // The live CPU, RAM and disk numbers are under Details.
    const more = ui.details();
    more.body.append(meterBox);
    const history = FC.vmBackupHistory();
    const msg = h('div', { class: 'rental-msg' });
    const money = h('div', { class: 'rental-money' });
    const desk = ui.button('Open desktop', { kind: 'primary', size: 'sm', icon: 'desktop', data: { act: 'desktop' } });
    const term = ui.button('Open terminal', { kind: 'primary', size: 'sm', icon: 'terminal', data: { act: 'terminal' } });
    const timer = FC.rentalTimer();
    const stop = ui.button('Stop computer', { kind: 'danger', size: 'sm', data: { act: 'stop' } });
    const report = FC.reportButton ? FC.reportButton(() => FC.reportUser(el.fcBrain, 'host'), 'Report this host') : null;
    // The PC part's login: username fc and its own password (for sudo inside it).
    const login = ui.loginRow({ id: `rent-login-${String(c.computerId || '').replace(/[^\w-]/g, '')}` });
    // "Internet for this computer" (the PC part's internet is this PC's own) and how much it used.
    const inet = ui.toggle({ label: 'Internet for this computer', id: `comp-inet-${String(c.computerId || '').replace(/[^\w-]/g, '')}`,
      onChange: (on) => (el.fcBrain ? FC.call('rental.internet', { rentalId: el.fcBrain.id, on }) : false) });
    inet.el.classList.add('rental-internet');
    inet.el.hidden = true;
    // What comes later (login, internet, Details) stands below what is already there, so nothing moves when it appears.
    const el = h('article', { class: 'card rental computer', data: { computer: c.computerId } },
      h('div', { class: 'rental-head' }, icon, h('div', { class: 'rental-titles' }, title, sub), badge.el),
      quit, start, parts, gpuNote, msg, money, login.el, inet.el, more.el, history.el,
      h('div', { class: 'rental-actions' }, desk, term, timer.el, stop, report));
    el.fcRefs = { icon, title, sub, badge, start, stepText, stepPct, fill, bar, watch, parts, gpuNote, quit, meters, more: more.el, msg, money, desk, term, timer, stop, report, login, inet, history };
    desk.addEventListener('click', () => FC.openDesktop(el.fcBrain));
    term.addEventListener('click', () => FC.openTerminal(el.fcBrain));
    watch.addEventListener('click', () => (FC.openBoot ? FC.openBoot(el.fcBrain) : null));
    stop.addEventListener('click', () => stopComputer(el.fcComputer, stop));
    return el;
  }

  // The computer's name on its card and in its line.
  FC.computerName = function (c) {
    const lead = leadOf(c);
    return lead.kind === 'minipc' ? osOf(lead.os, lead.edition)[0] : 'Your computer';
  };

  function update(el, c) {
    el.fcComputer = c;
    const x = el.fcRefs;
    const lead = leadOf(c);
    const brain = lead.kind === 'minipc' ? lead : null;
    el.fcBrain = brain;
    const os = brain ? brain.os : 'terminal';
    const [name, iconName] = brain ? osOf(os, brain.edition) : ['Your computer', 'box'];
    if (x.icon.dataset.icon !== iconName) {
      x.icon.dataset.icon = iconName;
      x.icon.replaceChildren(FC.icon(FC.hasIcon(iconName) ? iconName : 'box'));
    }
    setText(x.title, name);
    setText(x.sub, brain && who(brain) ? `Runs on ${who(brain)}` : '');
    const special = FC.rentalSpecial(brain);
    const st = special ? [special.badge, special.tone] : STATE[lead.state] || [String(lead.state || '…'), 'grey'];
    const starting = !!(brain && !special && brain.start && typeof brain.start === 'object' && !DONE.includes(brain.state));
    x.badge.set(starting ? 'Starting' : st[0], starting ? 'amber' : st[1]);
    // The start progress: "Making your disk" 35%.
    // It got ready while you look: the box says so in the same place until the page is opened again.
    if (starting) el.fcWasStarting = true;
    const ready = !!brain && brain.state === 'active' && !starting && !special;
    const justReady = ready && !!el.fcWasStarting;
    show(x.start, starting || justReady);
    x.start.classList.toggle('is-done', justReady);
    if (starting || justReady) {
      const pct = justReady ? 100 : Math.max(0, Math.min(100, Math.round(num(brain.start.pct))));
      const step = justReady ? `Your PC is ready. Press ${FC.hasDesktop(brain) ? 'Open desktop' : 'Open terminal'}.` : brain.start.text || 'Starting…';
      setText(x.stepText, step);
      setText(x.stepPct, `${pct}%`);
      x.fill.style.width = `${pct}%`;
      x.bar.setAttribute('aria-valuenow', String(pct));
      x.bar.setAttribute('aria-valuetext', `${step}, ${pct}%`);
    }
    const message = special ? special.text : brain && !starting && !ready ? brain.message || '' : '';
    const rows = partsOf(c.parts, message);
    const key = JSON.stringify(rows.map((r) => [r.key, r.text, r.state, r.note, r.blender]));
    if (x.parts.dataset.key !== key) {
      x.parts.dataset.key = key;
      x.parts.replaceChildren(...rows.map((r) => h('li', { class: 'computer-part', data: { kind: r.kind || '', state: r.state || '' } },
        h('span', { class: 'computer-part-icon', aria: { hidden: 'true' } }, FC.icon(r.icon)),
        h('span', { class: 'computer-part-texts' },
          h('span', { class: 'computer-part-title', text: r.title }),
          h('span', { class: 'computer-part-text', text: r.text }),
          ...(r.note ? [h('span', { class: 'computer-part-note', text: r.note })] : [])),
        r.blender ? FC.blenderButton(() => el.fcComputer.parts.find((p) => p.id === r.key)) : null,
        r.kind === 'gpu' && r.state === 'searching' ? ui.button('Stop search', { size: 'sm', data: { act: 'stop-search' },
          onClick: (ev) => FC.stopRental(el.fcComputer.parts.find((p) => p.id === r.key), ev.currentTarget) }) : null,
        r.kind === 'storage' && !DONE.includes(r.state) ? ui.button(r.title === 'Extra space' ? 'Stop extra space' : 'Stop copy', { size: 'sm', data: { act: 'stop-copy' },
          onClick: (ev) => FC.stopRental(el.fcComputer.parts.find((p) => p.id === r.key), ev.currentTarget) }) : null)));
    }
    const notice = c.parts.find((r) => r.notice && !DONE.includes(r.state));
    setText(x.quit, notice ? notice.notice : '');
    show(x.quit, !!notice);
    setText(x.msg, message);
    show(x.msg, !!message);
    if (ready) {
      const u = brain.usage || {};
      const sp = brain.spec || {};
      x.meters.cpu.set(num(u.cpuPct), u.cpuPct === undefined || u.cpuPct === null ? '—' : `${Math.round(num(u.cpuPct))}%`);
      x.meters.ram.set(num(sp.ramGb) ? (num(u.ramGb) / num(sp.ramGb)) * 100 : 0, `${fmt.gb(u.ramGb)} of ${fmt.gb(sp.ramGb)}`);
      x.meters.disk.set(num(sp.diskGb) ? (num(u.diskGb) / num(sp.diskGb)) * 100 : 0, `${fmt.gb(u.diskGb)} of ${fmt.gb(sp.diskGb)}`);
    }
    show(x.more, ready);
    x.history.set(brain?.backupHistory);
    const live = c.parts.filter((r) => !DONE.includes(r.state));
    const hasGpu = live.some((r) => r.kind === 'gpu');
    show(x.gpuNote, hasGpu);
    // Storage is paid ahead for 30 days, so it has its own number: "spent" is what the price per hour adds up to.
    const paidFor = (storage) => c.parts.reduce((a, r) => a + ((r.kind === 'storage') === storage ? num(r.spentCredits) : 0), 0);
    const spent = paidFor(false);
    const stored = paidFor(true);
    // While the price question waits, the PC part costs nothing.
    const rate = live.reduce((a, r) => a + (special?.paused && r === brain ? 0 : num(r.ratePerHour)), 0);
    const now = !special?.paused ? '' : rate ? 'The PC is paused. It costs nothing until you answer.' : FC.PAUSED_TEXT;
    const money = live.length ? [now, !now || rate ? `${FC.shortCredits(rate)} credits per hour${hasGpu ? ' at full use' : ''}` : '', `spent ${FC.shortCredits(spent)} credits`].filter(Boolean).join(' · ')
      : `Spent ${FC.shortCredits(spent)} credits`;
    setText(x.money, [money, stored ? `storage ${FC.shortCredits(stored)} credits` : '', fmt.computerLimit(brain)].filter(Boolean).join(' · '));
    const ubuntu = FC.hasDesktop(brain);
    // While it starts, its buttons already have their place, but can't be pressed yet.
    const soon = starting || (!!brain && !special?.away && ['starting', 'booting'].includes(brain.state));
    show(x.desk, ubuntu && (ready || soon));
    show(x.term, ready || soon);
    for (const b of [x.desk, x.term]) if (b.disabled !== !ready) b.disabled = !ready;
    // With a desktop, the terminal is the second choice.
    x.term.classList.toggle('btn-primary', !ubuntu);
    x.term.classList.toggle('btn-soft', ubuntu);
    x.timer.set(special?.away ? null : brain);
    show(x.stop, live.length > 0);
    // The PC's login while it is on or starting.
    const on = !!brain && !special?.away && !DONE.includes(brain.state) && !['requested', 'error'].includes(brain.state);
    x.login.set(on ? brain.login : null, brain ? brain.id : '', brain?.os);
    // Its internet switch and "Internet used: 120 MB" (text from tab-mystuff.js) while it is on or starting.
    const net = on ? brain.internet : null;
    show(x.inet.el, !!net);
    if (net) x.inet.set(!!net.on, { sub: FC.internetText ? FC.internetText(net) : '' });
    if (x.report) {
      show(x.report, !!(brain && brain.host));
      const label = `Report ${who(brain || {}) || 'this host'}`;
      if (x.report.title !== label) x.report.title = label;
    }
    const state = starting ? 'starting' : lead.state || '';
    if (el.dataset.state !== state) el.dataset.state = state;
  }

  async function stopComputer(c, btn) {
    const pc = c?.parts.find((r) => r.kind === 'minipc');
    if (!pc) return;
    const storage = FC.storageStopText(pc.storageOnStop);
    const ok = await FC.confirm({
      title: 'Stop this computer?',
      text: `The PC and its GPUs stop. Files on the PC disk will be lost. ${pc.space ? `${FC.spaceStopText} ` : ''}${storage}`.trim(),
      yes: 'Stop it',
      danger: true,
    });
    if (!ok) return;
    try {
      await ui.busy(btn, () => FC.call('rental.end', { rentalId: pc.id }), 'Stopping…');
      FC.toast('success', pc.storageOnStop === 'keep' ? 'Computer stopped. Storage is still on.' : 'Stopped.');
    } catch (_) {
      // toast already shown
    }
  }

  FC.computerCard = { create, update, stop: stopComputer };
})();
