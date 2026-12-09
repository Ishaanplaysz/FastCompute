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
  // Every Ubuntu is a desktop: "Ubuntu 26.04 computer".
  const osOf = (os) => (FC.isDesktopOs(os) ? [`${FC.osName(os)} computer`, 'desktop'] : OS[os] || OS.terminal);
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
    for (const r of rentals || []) {
      const cid = r.computerId ? String(r.computerId) : '';
      if (!cid) {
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

  function partLine(kind, list) {
    const r = list[0];
    const sp = r.spec || {};
    if (kind === 'minipc') return { icon: 'cpu', title: 'Brain and memory', text: `${fmt.plural(num(sp.cores), 'core', 'cores')}, ${num(sp.ramGb)} GB memory, ${num(sp.diskGb)} GB disk${who(r) ? ` - from ${who(r)}` : ''}` };
    if (kind === 'gpu') return { icon: 'gpu', title: 'Graphics card', text: who(r) ? `From ${who(r)}` : 'A graphics card' };
    const hosts = list.map(who).filter(Boolean);
    const where = hosts.length > 1 ? ` - kept on ${hosts.slice(0, -1).join(', ')} and ${hosts[hosts.length - 1]}` : hosts.length ? ` - kept on ${hosts[0]}` : '';
    return { icon: 'storage', title: 'Storage', text: `${num(sp.gb)} GB${where}` };
  }

  // One row per part (both storage copies are one row). Its state shows when it differs from "Ready".
  function partsOf(parts) {
    const rows = [];
    for (const kind of ['minipc', 'gpu', 'storage']) {
      const list = parts.filter((r) => r.kind === kind);
      if (!list.length) continue;
      if (kind === 'gpu') for (const r of list) rows.push({ kind, list: [r] });
      else rows.push({ kind, list });
    }
    return rows.map(({ kind, list }) => {
      const line = partLine(kind, list);
      const waiting = list.find((r) => r.state === 'waiting');
      const bad = list.find((r) => ['error', 'out_of_credit', 'ended', 'denied'].includes(r.state));
      let note = '';
      if (waiting) note = waiting.message || (waiting.start && waiting.start.text) || 'Waiting for a storage host. Your files wait safely on your PC.';
      else if (bad) note = bad.message || STATE[bad.state][0];
      return Object.assign(line, { key: `${kind}-${list.map((r) => r.id).join('-')}`, state: (waiting || bad || list[0]).state, note });
    });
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
    const msg = h('div', { class: 'rental-msg' });
    const money = h('div', { class: 'rental-money' });
    const desk = ui.button('Open desktop', { kind: 'primary', size: 'sm', icon: 'desktop', data: { act: 'desktop' } });
    const term = ui.button('Open terminal', { kind: 'primary', size: 'sm', icon: 'terminal', data: { act: 'terminal' } });
    const conn = ui.button('Connect apps', { kind: 'soft', size: 'sm', icon: 'plug', data: { act: 'connect' } });
    const stop = ui.button('Stop computer', { kind: 'danger', size: 'sm', data: { act: 'stop' } });
    const report = FC.reportButton ? FC.reportButton(() => FC.reportUser(el.fcBrain, 'host'), 'Report this host') : null;
    // The PC part's login: username fc and its own password (for sudo inside it).
    const login = ui.loginRow({ id: `rent-login-${String(c.computerId || '').replace(/[^\w-]/g, '')}` });
    const el = h('article', { class: 'card rental computer', data: { computer: c.computerId } },
      h('div', { class: 'rental-head' }, icon, h('div', { class: 'rental-titles' }, title, sub), badge.el),
      quit, start, parts, msg, meterBox, login.el, money,
      h('div', { class: 'rental-actions' }, desk, term, conn, stop, report));
    el.fcRefs = { icon, title, sub, badge, start, stepText, stepPct, fill, bar, watch, parts, quit, meters, meterBox, msg, money, desk, term, conn, stop, report, login };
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
    const [name, iconName] = brain ? osOf(os) : ['Your computer', 'box'];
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
          ...(r.note ? [h('span', { class: 'computer-part-note', text: r.note })] : [])))));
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
    show(x.meterBox, ready);
    const live = c.parts.filter((r) => !DONE.includes(r.state));
    const spent = c.parts.reduce((a, r) => a + num(r.spentCredits), 0);
    const rate = live.reduce((a, r) => a + num(r.ratePerHour), 0);
    const since = lead.startedAt && !Number.isNaN(Date.parse(lead.startedAt))
      ? (new Date(lead.startedAt).toDateString() === new Date().toDateString() ? fmt.time(lead.startedAt) : fmt.date(lead.startedAt)) : '';
    setText(x.money, [`Spent ${fmt.credits(spent)} credits`, live.length ? `${fmt.credits(rate)} credits per hour` : '', since ? `since ${since}` : ''].filter(Boolean).join(' · '));
    const ubuntu = FC.isDesktopOs(os);
    show(x.desk, ready && ubuntu);
    show(x.term, ready);
    // With a desktop, the terminal is the second choice.
    x.term.classList.toggle('btn-primary', !ubuntu);
    x.term.classList.toggle('btn-soft', ubuntu);
    show(x.conn, ready);
    show(x.stop, live.length > 0);
    // The PC's login while it is on or starting.
    x.login.set(brain && !DONE.includes(brain.state) && !['requested', 'error'].includes(brain.state) ? brain.login : null, brain ? brain.id : '');
    if (x.report) {
      show(x.report, !!(brain && brain.host));
      const label = `Report ${who(brain || {}) || 'this host'}`;
      if (x.report.title !== label) x.report.title = label;
    }
    const state = starting ? 'starting' : lead.state || '';
    if (el.dataset.state !== state) el.dataset.state = state;
  }

  async function stopComputer(c, btn) {
    if (!c) return;
    const ok = await FC.confirm({
      title: 'Stop this computer?',
      text: 'All its parts are turned off. Anything saved on the computer itself will be gone. Files in your storage stay.',
      yes: 'Stop it',
      danger: true,
    });
    if (!ok) return;
    const live = c.parts.filter((r) => !DONE.includes(r.state));
    try {
      await ui.busy(btn, async () => {
        for (const r of live) await FC.call('rental.end', { rentalId: r.id });
      }, 'Stopping…');
      FC.toast('success', 'Stopped.');
    } catch (_) {
      // toast already shown
    }
  }

  FC.computerCard = { create, update };
})();
