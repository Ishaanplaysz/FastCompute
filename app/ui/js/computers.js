'use strict';
// "Your computers" in My stuff: rentals that were assembled together (same computerId) show as ONE computer card
// that lists its parts. While the PC starts (rentals[].start) the card shows a progress bar with the step and
// "Watch it start" (opens the "Starting your computer" window, js/boot.js); when it
// is ready: Open terminal (Terminal, Alpine) or Open desktop (Ubuntu).
(function () {
  const { h, setText, show, num, fmt, ui } = FC;

  const OS = {
    terminal: ['Terminal computer', 'terminal'],
    alpine: ['Alpine Linux computer', 'code'],
  };
  // Every Ubuntu is a desktop: "Ubuntu 26.04 computer"; a Server (V0.0.2.1) has none: "Ubuntu 26.04 Server computer".
  const osOf = (os, edition) => (FC.isDesktopOs(os)
    ? [`${FC.osName(os, edition)} computer`, edition === 'server' ? 'server' : 'desktop'] : OS[os] || OS.terminal);
  // state -> [badge text, tone]
  const STATE = {
    requested: ['Waiting for the host', 'blue'],
    starting: ['Starting', 'amber'],
    booting: ['Starting', 'amber'],
    waiting: ['Waiting', 'amber'],
    active: ['Ready', 'green'],
    failover: ['Moving to backup', 'amber'],
    ended: ['Stopped', 'grey'],
    denied: ['The host said no', 'grey'],
    out_of_credit: ['Out of credits', 'red'],
    error: ['Problem', 'red'],
  };
  const DONE = ['ended', 'out_of_credit', 'denied'];
  const who = (r) => r.hostName || r.host || '';

  // Rentals -> the list My stuff shows: computers (one item per computerId, where its first part is) and the
  // rentals that are not part of a computer.
  FC.rentalItems = function (rentals) {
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
    return out;
  };

  function partLine(r) {
    const kind = r.kind;
    const sp = r.spec || {};
    if (kind === 'minipc') return { icon: 'cpu', title: 'Brain and memory', text: `${fmt.plural(num(sp.cores), 'core', 'cores')}, ${num(sp.ramGb)} GB memory, ${num(sp.diskGb)} GB disk${who(r) ? ` - from ${who(r)}` : ''}` };
    if (kind === 'gpu') return { icon: 'gpu', title: 'Graphics card', text: who(r) ? `From ${who(r)}` : 'A graphics card' };
    return { icon: 'storage', title: 'Storage copy', text: [`${num(sp.gb)} GB`, who(r), fmt.renewal(r)].filter(Boolean).join(' · ') };
  }

  // Every prepaid copy has its own host, renewal and stop button.
  function partsOf(parts) {
    const rows = [];
    for (const kind of ['minipc', 'gpu', 'storage']) {
      for (const r of parts.filter((p) => p.kind === kind)) {
        const note = DONE.includes(r.state) || r.state === 'error' ? r.message || STATE[r.state][0] : '';
        rows.push({ ...partLine(r), key: r.id, kind, state: r.state, note });
      }
    }
    return rows;
  }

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
    const quit = h('div', { class: 'flash flash-warn rental-quit', hidden: true });
    const meters = { cpu: ui.meter({ label: 'CPU', icon: '' }), ram: ui.meter({ label: 'Memory', icon: '' }), disk: ui.meter({ label: 'Disk', icon: '' }) };
    const meterBox = h('div', { class: 'rental-meters' }, meters.cpu.el, meters.ram.el, meters.disk.el);
    // The live CPU, memory and disk numbers are under Details.
    const more = ui.details();
    more.body.append(meterBox);
    const history = FC.vmBackupHistory();
    const msg = h('div', { class: 'rental-msg' });
    const money = h('div', { class: 'rental-money' });
    const desk = ui.button('Open desktop', { kind: 'primary', size: 'sm', icon: 'desktop', data: { act: 'desktop' } });
    const term = ui.button('Open terminal', { kind: 'primary', size: 'sm', icon: 'terminal', data: { act: 'terminal' } });
    const conn = ui.button('Connect apps', { kind: 'soft', size: 'sm', icon: 'plug', data: { act: 'connect' } });
    const stop = ui.button('Stop computer', { kind: 'danger', size: 'sm', data: { act: 'stop' } });
    const report = FC.reportButton ? FC.reportButton(() => FC.reportUser(el.fcBrain, 'host'), 'Report this host') : null;
    // The PC part's login: username fc and its own password (for sudo inside it).
    const login = ui.loginRow({ id: `rent-login-${String(c.computerId || '').replace(/[^\w-]/g, '')}` });
    // "Internet for this computer" (the PC part's internet is this PC's own) and how much it used.
    const inet = ui.toggle({ label: 'Internet for this computer', id: `comp-inet-${String(c.computerId || '').replace(/[^\w-]/g, '')}`,
      onChange: (on) => (el.fcBrain ? FC.call('rental.internet', { rentalId: el.fcBrain.id, on }) : false) });
    inet.el.classList.add('rental-internet');
    inet.el.hidden = true;
    const el = h('article', { class: 'card rental computer', data: { computer: c.computerId } },
      h('div', { class: 'rental-head' }, icon, h('div', { class: 'rental-titles' }, title, sub), badge.el),
      quit, start, parts, msg, login.el, inet.el, money, more.el, history.el,
      h('div', { class: 'rental-actions' }, desk, term, conn, stop, report));
    el.fcRefs = { icon, title, sub, badge, start, stepText, stepPct, fill, bar, watch, parts, quit, meters, more: more.el, msg, money, desk, term, conn, stop, report, login, inet, history };
    desk.addEventListener('click', () => FC.openDesktop(el.fcBrain));
    term.addEventListener('click', () => FC.openTerminal(el.fcBrain));
    watch.addEventListener('click', () => (FC.openBoot ? FC.openBoot(el.fcBrain) : null));
    conn.addEventListener('click', () => (FC.openConnect ? FC.openConnect(el.fcBrain) : null));
    stop.addEventListener('click', () => stopComputer(el.fcComputer, stop));
    return el;
  }

  function update(el, c) {
    el.fcComputer = c;
    const x = el.fcRefs;
    const brain = c.parts.find((r) => r.kind === 'minipc') || null;
    const lead = brain || c.parts[0];
    el.fcBrain = brain;
    const os = brain ? brain.os : 'terminal';
    const [name, iconName] = brain ? osOf(os, brain.edition) : ['Your computer', 'box'];
    if (x.icon.dataset.icon !== iconName) {
      x.icon.dataset.icon = iconName;
      x.icon.replaceChildren(FC.icon(FC.hasIcon(iconName) ? iconName : 'box'));
    }
    setText(x.title, name);
    setText(x.sub, brain && who(brain) ? `Runs on ${who(brain)}` : '');
    const st = STATE[lead.state] || [String(lead.state || '…'), 'grey'];
    const starting = !!(brain && brain.start && typeof brain.start === 'object' && !DONE.includes(brain.state));
    x.badge.set(starting ? 'Starting' : st[0], starting ? 'amber' : st[1]);
    // The start progress: "Making your disk" 35%.
    show(x.start, starting);
    if (starting) {
      const pct = Math.max(0, Math.min(100, Math.round(num(brain.start.pct))));
      setText(x.stepText, brain.start.text || 'Starting…');
      setText(x.stepPct, `${pct}%`);
      x.fill.style.width = `${pct}%`;
      x.bar.setAttribute('aria-valuenow', String(pct));
      x.bar.setAttribute('aria-valuetext', `${brain.start.text || 'Starting'}, ${pct}%`);
    }
    const rows = partsOf(c.parts);
    const key = JSON.stringify(rows.map((r) => [r.key, r.text, r.state, r.note]));
    if (x.parts.dataset.key !== key) {
      x.parts.dataset.key = key;
      x.parts.replaceChildren(...rows.map((r) => h('li', { class: 'computer-part', data: { kind: r.kind || '', state: r.state || '' } },
        h('span', { class: 'computer-part-icon', aria: { hidden: 'true' } }, FC.icon(r.icon)),
        h('span', { class: 'computer-part-texts' },
          h('span', { class: 'computer-part-title', text: r.title }),
          h('span', { class: 'computer-part-text', text: r.text }),
          ...(r.note ? [h('span', { class: 'computer-part-note', text: r.note })] : [])),
        r.kind === 'storage' && !DONE.includes(r.state) ? ui.button('Stop copy', { size: 'sm', data: { act: 'stop-copy' },
          onClick: (ev) => FC.stopRental(el.fcComputer.parts.find((p) => p.id === r.key), ev.currentTarget) }) : null)));
    }
    const notice = c.parts.find((r) => r.notice && !DONE.includes(r.state));
    setText(x.quit, notice ? notice.notice : '');
    show(x.quit, !!notice);
    const ready = !!brain && brain.state === 'active' && !starting;
    setText(x.msg, !starting && brain && !ready && !DONE.includes(brain.state) ? brain.message || '' : brain && DONE.includes(brain.state) ? brain.message || '' : '');
    show(x.msg, !!x.msg.textContent);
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
    const spent = c.parts.reduce((a, r) => a + num(r.spentCredits), 0);
    const rate = live.reduce((a, r) => a + num(r.ratePerHour), 0);
    // "14.15 credits/hour · spent 3.20" while it runs.
    const money = live.length ? `${fmt.price(rate)} credits/hour · spent ${fmt.credits(spent)}` : `Spent ${fmt.credits(spent)} credits`;
    setText(x.money, money);
    const ubuntu = FC.hasDesktop(brain);
    show(x.desk, ready && ubuntu);
    show(x.term, ready);
    // With a desktop, the terminal is the second choice.
    x.term.classList.toggle('btn-primary', !ubuntu);
    x.term.classList.toggle('btn-soft', ubuntu);
    show(x.conn, ready);
    show(x.stop, live.length > 0);
    // The PC's login while it is on or starting.
    x.login.set(brain && !DONE.includes(brain.state) && !['requested', 'error'].includes(brain.state) ? brain.login : null, brain ? brain.id : '');
    // Its internet switch and "Internet used: 120 MB" (text from tab-mystuff.js) while it is on or starting.
    const net = brain && !DONE.includes(brain.state) && !['requested', 'error'].includes(brain.state) ? brain.internet : null;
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
      text: `The PC and its GPUs stop. Files on the PC disk will be lost. ${storage}`.trim(),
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

  FC.computerCard = { create, update };
})();
