'use strict';
// "Add to My Computer" page: rented parts (RAM, CPU, GPU, storage) shown like the Performance tab of Windows Task
// Manager, and the work packages this PC sends to them. Data: FC.state.computer (app/shared/contract-computer.js).
(function () {
  const { h, setText, show, num, fmt, ui, clamp } = FC;
  FC.tabs = FC.tabs || {};

  const NS = 'http://www.w3.org/2000/svg';
  const W = 300;
  const H = 100;
  const SLOTS = 60;
  const PART_STATE = {
    requested: ['Waiting for the host', 'amber'],
    declined: ['The host said no', 'red'],
    ready: ['Ready', 'green'],
    starting: ['Starting', 'amber'],
    offline: ['Offline', 'grey'],
    error: ['Problem', 'red'],
    ended: ['Stopped', 'grey'],
  };
  const PKG_STATE = { running: ['Running', 'blue'], done: ['Done', 'green'], failed: ['Failed', 'red'], offline: ['Host offline', 'amber'] };
  const TOOL_ICON = { program: 'code', video: 'play', zip: 'box', 'gpu-render': 'gpu', 'gpu-speed': 'activity', store: 'storage' };
  const PART_ICON = { ram: 'ram', cpu: 'cpu', gpu: 'gpu', storage: 'storage' };
  const AMOUNT_LABEL = { ram: 'How much memory?', cpu: 'How many CPU cores?', storage: 'How much space?' };
  const KIND_NOTE = {
    ram: 'You also get 1 free CPU core to run your packages. No disk is needed.',
    cpu: 'Comes with 2 GB of memory per core when the host has it.',
    gpu: 'Draws pictures and runs speed tests on the host’s graphics card.',
    storage: 'Every file is locked on your PC first, then kept on 2 hosts.',
  };

  const t = {};
  let comp = null;
  let signedIn = false;
  let selected = null;
  let visible = false;
  let leaseTimer = 0;
  let clockTimer = 0;
  const openOutputs = new Set();

  const arr = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  const parts = () => arr(comp && comp.parts);
  const packages = () => arr(comp && comp.packages);
  const toolsList = () => arr(comp && comp.tools);
  const toolOf = (id) => toolsList().find((x) => x.id === id) || null;
  const has = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  const gb = (v) => (has(v) ? fmt.gb(v) : '—');
  const pct = (v) => (has(v) ? `${Math.round(num(v))}%` : '—');
  const gb1 = (v) => num(v).toFixed(1).replace(/\.0$/, '');

  // A host's price in credits per hour (older engines sent { platform: n }).
  const perHourOf = (o) => (has(o.perHour) ? num(o.perHour) : num(obj(o.perHour).platform));
  // Bonus hours a part uses per hour (1 per host).
  const hoursPerHourOf = (o) => (has(o.hoursPerHour) && num(o.hoursPerHour) > 0 ? num(o.hoursPerHour) : Math.max(1, strs(o.hosts).length));
  const MIN_HOURS = 0.25;
  // Parts that wait for the host or were turned down never ran.
  const NEVER_RAN = ['requested', 'declined'];

  function uptime(iso) {
    const ms = Date.now() - Date.parse(iso);
    if (!iso || !(ms >= 0)) return '—';
    const s = Math.floor(ms / 1000);
    const p = (n) => String(n).padStart(2, '0');
    const d = Math.floor(s / 86400);
    const hh = Math.floor((s % 86400) / 3600);
    return `${d ? `${d}:${p(hh)}` : hh}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
  }

  function rateText(p) {
    if (p.payWith === 'cash_hours') return `Uses ${fmt.cashHours(p.rate)} per hour`;
    if (p.kind === 'storage') return `About ${fmt.credits(num(p.rate) * 24)} credits per day`;
    return `Up to ${fmt.credits(p.rate)} credits per hour`;
  }

  function spentText(p) {
    if (p.payWith === 'cash_hours') return `${fmt.cashHours(p.spent)} used so far`;
    return `${fmt.credits(p.spent)} credits spent so far`;
  }

  // ---------------------------------------------------------------- line graph (SVG, like Task Manager)

  function svg(tag, attrs, ...kids) {
    const el = document.createElementNS(NS, tag);
    for (const k of Object.keys(attrs || {})) el.setAttribute(k, String(attrs[k]));
    for (const kid of kids) if (kid) el.appendChild(kid);
    return el;
  }

  function gridPath() {
    let d = '';
    for (let i = 1; i < 10; i++) d += `M${(W * i) / 10} 0V${H}`;
    for (let i = 1; i < 5; i++) d += `M0 ${(H * i) / 5}H${W}`;
    return d;
  }

  function graph(cls, withGrid) {
    const area = svg('path', { class: 'pc-graph-area' });
    const line = svg('path', { class: 'pc-graph-line' });
    const el = svg('svg', { class: `pc-graph ${cls}`, viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
      withGrid ? svg('path', { class: 'pc-graph-grid', d: gridPath() }) : null, area, line);
    let key = '';
    return {
      el,
      set(points, max) {
        const list = Array.isArray(points) ? points.map((v) => num(v)).slice(-SLOTS) : [];
        const k = `${max}|${list.join(',')}`;
        if (k === key) return;
        key = k;
        if (!list.length) {
          line.setAttribute('d', '');
          area.setAttribute('d', '');
          return;
        }
        const m = num(max) > 0 ? num(max) : 1;
        const n = list.length;
        const xy = list.map((v, i) => [(W * (SLOTS - n + i)) / (SLOTS - 1), H - clamp(v / m, 0, 1) * (H - 2) - 1]);
        if (n === 1) xy.unshift([xy[0][0] - W / (SLOTS - 1), xy[0][1]]);
        const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
        line.setAttribute('d', d);
        area.setAttribute('d', `${d}L${xy[xy.length - 1][0].toFixed(1)} ${H}L${xy[0][0].toFixed(1)} ${H}Z`);
      },
    };
  }

  // ---------------------------------------------------------------- page

  function mount(panel) {
    t.note = h('div', { class: 'pc-note', id: 'computer-note', role: 'note' }, h('span', { class: 'pc-note-icon' }, FC.icon('info')), h('span', { class: 'pc-note-text' }));
    t.add = ui.button('Add a part', { kind: 'primary', icon: 'plus', id: 'computer-add', onClick: () => openAddDialog({}) });
    t.send = ui.button('Send a package', { kind: 'soft', icon: 'send', id: 'computer-send', onClick: () => openSendDialog({}) });
    const head = h('div', { class: 'pc-head' }, h('h2', { class: 'section-title', text: 'Your parts' }), h('div', { class: 'pc-head-actions' }, t.send, t.add));

    t.signedOut = ui.empty({
      icon: 'user',
      title: 'Sign in to add parts',
      text: 'Rent RAM, CPU, GPU or storage from other computers and send them work. New accounts get 200 free credits.',
      actions: [ui.button('Sign in', { kind: 'primary', onClick: () => FC.showRegisterPrompt() })],
    });
    t.noParts = ui.empty({
      icon: 'cpu',
      title: 'No parts yet',
      text: 'Add memory, CPU power, a GPU or storage from another computer. Your PC sends it packages of work and gets the results back.',
      actions: [ui.button('Add a part', { kind: 'primary', icon: 'plus', onClick: () => openAddDialog({}) })],
    });
    t.noParts.id = 'computer-no-parts';

    // Task Manager "Performance": the list of parts on the left, the chosen part on the right.
    t.list = h('div', { class: 'pc-list', id: 'computer-parts', role: 'tablist', aria: { label: 'Your parts', orientation: 'vertical' } });
    // Up/Down (and Home/End) move between the parts and show the one with the focus.
    t.list.addEventListener('keydown', (e) => {
      const items = [...t.list.querySelectorAll('.pc-item')];
      const i = items.indexOf(document.activeElement);
      if (i < 0) return;
      let next = -1;
      if (e.key === 'ArrowDown') next = Math.min(items.length - 1, i + 1);
      else if (e.key === 'ArrowUp') next = Math.max(0, i - 1);
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = items.length - 1;
      if (next < 0) return;
      e.preventDefault();
      items[next].focus();
      items[next].click();
    });
    buildDetail();
    t.perf = h('div', { class: 'pc-perf', id: 'computer-perf' }, t.list, t.detail);

    t.resultsPath = h('span', { class: 'folder-path pc-results-path', id: 'computer-results-path' });
    const change = h('button', { class: 'link-btn', type: 'button', id: 'computer-results-change', text: 'Change' });
    change.addEventListener('click', async () => {
      try {
        await FC.call('computer.chooseResultsFolder');
      } catch (_) {
        // toast already shown
      }
    });
    const openAll = ui.button('Open results', { kind: 'soft', size: 'sm', icon: 'folder', id: 'computer-results-open' });
    openAll.addEventListener('click', () => FC.call('computer.openResultsFolder').catch(() => {}));
    t.pkgHead = h('div', { class: 'pc-head' }, h('h2', { class: 'section-title', text: 'Packages' }), h('div', { class: 'pc-head-actions' }, openAll));
    t.resultsLine = h('div', { class: 'pc-results' }, h('span', { class: 'pc-results-label', text: 'Results go to' }), t.resultsPath, change);
    t.pkgs = h('div', { class: 'pc-pkgs', id: 'computer-packages' });
    t.pkgEmpty = h('div', { class: 'offers-msg pc-pkg-empty', id: 'computer-no-packages', text: 'No packages yet. Send one to a part and the result comes back to your PC.' });

    panel.append(t.note, head, t.signedOut, t.noParts, t.perf, t.pkgHead, t.resultsLine, t.pkgs, t.pkgEmpty);
  }

  function buildDetail() {
    t.dIcon = h('span', { class: 'pc-d-icon' });
    t.dName = h('h2', { class: 'pc-d-name', id: 'computer-detail-name' });
    t.dSize = h('div', { class: 'pc-d-size' });
    t.dHost = h('div', { class: 'pc-d-host' });
    t.dBadge = ui.badge();
    t.dMsg = h('div', { class: 'pc-d-msg', id: 'computer-detail-msg' });
    t.dGraphLabel = h('span');
    t.dGraphMax = h('span');
    t.dGraph = graph('pc-graph-big', true);
    t.dLive = h('div', { class: 'pc-live', id: 'computer-detail-live' }, h('span', { class: 'pc-live-dot' }), h('span', { class: 'pc-live-text' }));
    t.dStats = h('dl', { class: 'pc-stats', id: 'computer-detail-stats' });
    t.statCells = [];
    for (let i = 0; i < 6; i++) {
      const label = h('dt', { class: 'pc-stat-label' });
      const value = h('dd', { class: 'pc-stat-value' });
      const cell = h('div', { class: 'pc-stat' }, label, value);
      t.statCells.push({ cell, label, value });
      t.dStats.appendChild(cell);
    }
    t.dCost = h('div', { class: 'pc-d-cost', id: 'computer-detail-cost' });
    t.dSend = ui.button('Send a package', { kind: 'primary', size: 'sm', icon: 'send', id: 'computer-detail-send' });
    t.dStop = ui.button('Stop this part', { kind: 'danger', size: 'sm', id: 'computer-detail-stop' });
    t.dAgain = ui.button('Find another host', { kind: 'primary', size: 'sm', icon: 'search', id: 'computer-detail-again' });
    t.dDismiss = ui.button('Remove from list', { kind: 'soft', size: 'sm', icon: 'x', id: 'computer-detail-dismiss' });
    t.dCancel = ui.button('Cancel request', { kind: 'danger', size: 'sm', id: 'computer-detail-cancel' });
    // Report the host of this part (its first rental: the storage part has one per host, so it is not offered there).
    t.dReport = FC.reportButton(() => {
      const p = current();
      const rid = p && Array.isArray(p.rentalIds) && p.rentalIds.length === 1 ? p.rentalIds[0] : p && p.kind !== 'storage' ? p.id : null;
      if (rid) FC.reportUser({ id: rid, host: p.host }, 'host');
    }, 'Report this host');
    t.dReport.id = 'computer-detail-report';
    t.dSend.addEventListener('click', () => {
      const p = current();
      if (p) openSendDialog({ partId: p.id });
    });
    t.dStop.addEventListener('click', () => stopPart(current(), t.dStop));
    t.dCancel.addEventListener('click', () => stopPart(current(), t.dCancel, true));
    t.dAgain.addEventListener('click', () => {
      const p = current();
      if (p) openAddDialog({ kind: p.kind, amount: amountOf(p) });
    });
    t.dDismiss.addEventListener('click', async () => {
      const p = current();
      if (!p) return;
      try {
        await ui.busy(t.dDismiss, () => FC.call('computer.dismissPart', { partId: p.id }));
      } catch (_) {
        // toast already shown
      }
    });
    t.graphBox = h('div', { class: 'pc-graph-box' },
      h('div', { class: 'pc-graph-top' }, t.dGraphLabel, t.dGraphMax),
      t.dGraph.el,
      h('div', { class: 'pc-graph-foot' }, h('span', { text: '3 minutes' }), h('span', { text: '0' })));
    t.detail = h('section', { class: 'pc-detail', id: 'computer-detail', role: 'tabpanel', aria: { labelledby: 'computer-detail-name' } },
      h('div', { class: 'pc-d-head' },
        t.dIcon,
        h('div', { class: 'pc-d-titles' }, t.dName, h('div', { class: 'pc-d-hostline' }, t.dHost, t.dBadge.el)),
        t.dSize),
      t.dMsg, t.graphBox, t.dLive, t.dStats, t.dCost,
      h('div', { class: 'pc-d-actions' }, t.dSend, t.dAgain, t.dStop, t.dCancel, t.dDismiss, t.dReport));
  }

  function amountOf(p) {
    const s = obj(p.spec);
    if (p.kind === 'ram') return num(s.ramGb, 8);
    if (p.kind === 'cpu') return num(s.cores, 4);
    if (p.kind === 'storage') return num(obj(p.numbers).quotaGb, 10);
    return 1;
  }

  function current() {
    return parts().find((p) => p.id === selected) || null;
  }

  function itemValue(p) {
    if (p.state !== 'ready') return (PART_STATE[p.state] || [String(p.state || '…')])[0];
    const n = obj(p.numbers);
    if (p.kind === 'ram') {
      if (!has(n.memUsedGb)) return `${gb1(n.memTotalGb)} GB`;
      const total = num(n.memTotalGb) || 1;
      return `${gb1(n.memUsedGb)}/${gb1(total)} GB (${Math.round((num(n.memUsedGb) / total) * 100)}%)`;
    }
    if (p.kind === 'cpu') return has(n.cpuPct) ? pct(n.cpuPct) : `${num(n.cores)} cores`;
    if (p.kind === 'gpu') return pct(n.busyPct);
    return `${gb(n.usedGb)} of ${gb(n.quotaGb)}`;
  }

  function createItem() {
    const spark = graph('pc-spark', false);
    const name = h('span', { class: 'pc-item-name' });
    const value = h('span', { class: 'pc-item-value' });
    const host = h('span', { class: 'pc-item-host' });
    const el = h('button', { class: 'pc-item', type: 'button', role: 'tab' },
      h('span', { class: 'pc-item-graph' }, spark.el),
      h('span', { class: 'pc-item-texts' }, name, value, host));
    el.fcRefs = { spark, name, value, host };
    el.addEventListener('click', () => {
      selected = el.dataset.key;
      render();
    });
    return el;
  }

  function updateItem(el, p) {
    const r = el.fcRefs;
    el.dataset.kind = p.kind || '';
    el.dataset.state = p.state || '';
    el.id = `computer-part-${p.kind}-${String(p.id).slice(0, 8)}`;
    el.setAttribute('aria-selected', p.id === selected ? 'true' : 'false');
    el.tabIndex = p.id === selected ? 0 : -1;
    setText(r.name, [p.name, p.size].filter(Boolean).join(' '));
    setText(r.value, itemValue(p));
    setText(r.host, p.host || '');
    const g = obj(p.graph);
    r.spark.set(g.points, g.max);
  }

  function stats(p) {
    const n = obj(p.numbers);
    const up = ['Up time', p.state === 'ready' || p.state === 'offline' ? uptime(p.startedAt) : '—'];
    const done = ['Packages done', String(num(p.packagesDone))];
    if (p.kind === 'ram') {
      const used = has(n.memUsedGb) ? num(n.memUsedGb) : null;
      return [['In use', used === null ? '—' : `${gb1(used)} GB`], ['Available', used === null ? '—' : `${gb1(Math.max(0, num(n.memTotalGb) - used))} GB`],
        ['CPU (1 free core)', pct(n.cpuPct)], up, done, ['Disk', `${num(obj(p.spec).diskGb, 1)} GB`]];
    }
    if (p.kind === 'cpu') {
      return [['Use', pct(n.cpuPct)], ['Cores', String(num(n.cores))],
        ['Memory', has(n.memUsedGb) ? `${gb1(n.memUsedGb)} / ${gb1(n.memTotalGb)} GB` : `${gb1(n.memTotalGb)} GB`], up, done, ['Disk', `${num(obj(p.spec).diskGb, 1)} GB`]];
    }
    if (p.kind === 'gpu') {
      return [['Busy', pct(n.busyPct)], ['GPU time used', `${num(n.gpuSeconds).toFixed(1)} s`], ['Graphics card', p.size || '—'], up, done, ['Trust Score', has(p.trust) ? String(p.trust) : '—']];
    }
    return [['Used', gb(n.usedGb)], ['Free', gb(n.freeGb)], ['Files', String(num(n.files))],
      ['Copies', strs(p.hosts).length > 1 ? `${strs(p.hosts).length}, one per host` : '1'], up, done];
  }

  function updateDetail(p) {
    if (!p) return;
    t.detail.dataset.kind = p.kind || '';
    t.detail.dataset.state = p.state || '';
    t.dIcon.replaceChildren(FC.icon(PART_ICON[p.kind] || 'cpu', 24) || '');
    setText(t.dName, p.name || 'Part');
    setText(t.dSize, p.size || '');
    setText(t.dHost, [p.host, has(p.trust) ? `Trust Score ${p.trust}` : ''].filter(Boolean).join(' · '));
    const st = PART_STATE[p.state] || [String(p.state || '…'), 'grey'];
    t.dBadge.set(st[0], st[1]);
    let msg = p.state === 'ready' ? '' : p.message || '';
    if (p.state === 'requested') {
      const left = fmt.timeLeft(p.expiresAt);
      msg = `${p.message || 'Waiting for the host to say yes.'}${left ? ` ${left}.` : ''}`;
    } else if (p.state === 'declined' && !msg) msg = 'The host said no. Nothing was used. Try another host.';
    if (p.state === 'ready' && p.message && /offline/i.test(p.message)) msg = p.message;
    setText(t.dMsg, msg);
    show(t.dMsg, !!msg);
    const waiting = NEVER_RAN.includes(p.state);
    const g = obj(p.graph);
    setText(t.dGraphLabel, g.label || '');
    setText(t.dGraphMax, g.unit === '%' ? '100%' : `${gb1(g.max)} ${g.unit || ''}`.trim());
    t.dGraph.set(g.points, g.max);
    show(t.graphBox, !waiting);
    show(t.dStats, !waiting);
    t.dLive.dataset.live = p.live || 'off';
    setText(t.dLive.lastChild, p.liveText || '');
    show(t.dLive, !!p.liveText && !waiting);
    const list = stats(p);
    t.statCells.forEach((c, i) => {
      const s = list[i];
      show(c.cell, !!s);
      if (!s) return;
      setText(c.label, s[0]);
      setText(c.value, s[1]);
    });
    setText(t.dCost, waiting ? rateText(p) : `${rateText(p)} · ${spentText(p)}`);
    const live = !['ended', 'declined'].includes(p.state);
    show(t.dSend, p.state === 'ready');
    show(t.dStop, live && p.state !== 'requested');
    show(t.dCancel, p.state === 'requested');
    show(t.dAgain, p.state === 'error' || p.state === 'declined');
    show(t.dDismiss, !live);
    show(t.dReport, !!p.host && p.kind !== 'storage' && (Array.isArray(p.rentalIds) ? p.rentalIds.length === 1 : true));
  }

  async function stopPart(p, btn, request) {
    if (!p) return;
    const what = `${[p.name, p.size].filter(Boolean).join(' ')} on ${p.host}`;
    let text = `${what} will be turned off. Packages running on it will stop. Your files on this PC are safe.`;
    if (p.kind === 'storage') text = `Your stored files will be deleted from ${p.host}. Press "Get files back" first for any files you still need.`;
    if (request) text = `${p.host} will not be asked any more. Nothing was used.`;
    const ok = await FC.confirm({ title: request ? 'Cancel this request?' : 'Stop this part?', text,
      yes: request ? 'Cancel request' : 'Stop it', no: request ? 'Keep waiting' : 'Keep it', danger: true });
    if (!ok) return;
    try {
      await ui.busy(btn, () => FC.call('computer.removePart', { partId: p.id }), request ? 'Cancelling…' : 'Stopping…');
      FC.toast('success', request ? 'Request cancelled.' : 'Part stopped.');
    } catch (_) {
      // toast already shown
    }
  }

  // ---------------------------------------------------------------- packages list

  function createPkg() {
    const icon = h('span', { class: 'pc-pkg-icon' });
    const name = h('div', { class: 'pc-pkg-name' });
    const sub = h('div', { class: 'pc-pkg-sub' });
    const badge = ui.badge();
    const steps = h('ol', { class: 'pc-steps' });
    const fill = h('span', { class: 'progress-fill' });
    const bar = h('div', { class: 'progress pc-pkg-progress' }, fill);
    const msg = h('div', { class: 'pc-pkg-msg' });
    const out = h('pre', { class: 'pc-output' });
    const open = ui.button('Open folder', { kind: 'soft', size: 'sm', icon: 'folder', data: { act: 'open' } });
    const retry = ui.button('Retry', { kind: 'primary', size: 'sm', icon: 'refresh', data: { act: 'retry' } });
    const fetch = ui.button('Get files back', { kind: 'primary', size: 'sm', icon: 'download', data: { act: 'fetch' } });
    const toggle = ui.button('Show output', { kind: 'soft', size: 'sm', icon: 'terminal', data: { act: 'output' } });
    const remove = ui.button('Remove', { kind: 'soft', size: 'sm', icon: 'x', data: { act: 'remove' } });
    const el = h('article', { class: 'pc-pkg' },
      h('div', { class: 'pc-pkg-top' }, icon, h('div', { class: 'pc-pkg-titles' }, name, sub), badge.el),
      steps, bar, msg, out, h('div', { class: 'pc-pkg-actions' }, retry, fetch, open, toggle, remove));
    el.fcRefs = { icon, name, sub, badge, steps, bar, fill, msg, out, open, retry, fetch, toggle, remove };
    open.addEventListener('click', () => FC.call('computer.openResult', { packageId: el.dataset.key }).catch(() => {}));
    fetch.addEventListener('click', async () => {
      try {
        await ui.busy(fetch, () => FC.call('computer.fetch', { packageId: el.dataset.key }), 'Starting…');
      } catch (_) {
        // toast already shown
      }
    });
    retry.addEventListener('click', async () => {
      try {
        await ui.busy(retry, () => FC.call('computer.retry', { packageId: el.dataset.key }), 'Sending…');
        FC.toast('success', 'Package sent again.');
      } catch (_) {
        // toast already shown
      }
    });
    toggle.addEventListener('click', () => {
      const id = el.dataset.key;
      if (openOutputs.has(id)) openOutputs.delete(id);
      else openOutputs.add(id);
      render();
    });
    remove.addEventListener('click', () => FC.call('computer.removePackage', { packageId: el.dataset.key }).catch(() => {}));
    return el;
  }

  function stepMark(state) {
    if (state === 'done') return FC.icon('check');
    if (state === 'failed') return FC.icon('x');
    return null;
  }

  function updatePkg(el, p) {
    const r = el.fcRefs;
    el.dataset.state = p.state || '';
    el.id = `computer-package-${p.id}`;
    const icon = TOOL_ICON[p.tool] || 'box';
    if (r.icon.dataset.icon !== icon) {
      r.icon.dataset.icon = icon;
      r.icon.replaceChildren(FC.icon(icon) || '');
    }
    setText(r.name, p.name || 'Package');
    const pb = obj(p.packageBytes);
    let size = num(p.bytes) ? ` · ${fmt.bytes(p.bytes)}` : '';
    if (num(pb.in)) size = ` · ${fmt.plural(num(p.files), 'file', 'files')} in 1 package (${fmt.bytes(pb.in)})`;
    setText(r.sub, `${p.toolLabel || 'Package'} on ${p.host || 'a part'}${size}`);
    const st = PKG_STATE[p.state] || [String(p.state || '…'), 'grey'];
    r.badge.set(st[0], st[1]);
    const steps = arr(p.steps);
    const key = steps.map((s) => `${s.id}:${s.state}:${s.label}:${s.detail || ''}`).join('|');
    if (r.steps.dataset.key !== key) {
      r.steps.dataset.key = key;
      r.steps.replaceChildren(...steps.map((s) => h('li', { class: 'pc-step', data: { state: s.state || 'waiting', step: s.id || '' } },
        h('span', { class: 'pc-step-mark', aria: { hidden: 'true' } }, stepMark(s.state)),
        h('span', { class: 'pc-step-label', text: s.label || '' }),
        s.detail ? h('span', { class: 'pc-step-detail', text: s.detail }) : null,
        h('span', { class: 'sr-only', text: { done: ' (done)', active: ' (now)', failed: ' (stopped here)', waiting: '' }[s.state] || '' }))));
    }
    const hasProgress = p.state === 'running' && has(p.progress);
    show(r.bar, hasProgress);
    if (hasProgress) r.fill.style.width = `${clamp(num(p.progress), 0, 100)}%`;
    setText(r.msg, p.message || '');
    const output = String(p.output || '');
    const outOpen = openOutputs.has(p.id) && !!output;
    show(r.out, outOpen);
    if (outOpen) setText(r.out, output);
    ui.setLabel(r.toggle, outOpen ? 'Hide output' : 'Show output');
    show(r.toggle, !!output);
    show(r.open, !!p.resultPath);
    r.open.title = p.resultPath || '';
    show(r.retry, !!p.canRetry);
    show(r.fetch, !!p.canFetch);
    show(r.remove, p.state !== 'running');
  }

  // ---------------------------------------------------------------- render

  function render() {
    if (!t.list) return;
    const c = comp || {};
    setText(t.note.lastChild, c.note || "These parts live on other computers, so Windows Task Manager can't list them. This page is your task manager for them.");
    const list = parts();
    const pk = packages();
    show(t.signedOut, !signedIn);
    show(t.noParts, signedIn && !list.length);
    show(t.perf, signedIn && list.length > 0);
    t.add.disabled = false;
    if (list.length && !list.some((p) => p.id === selected)) selected = list[0].id;
    FC.syncList(t.list, list, (p) => p.id, createItem, updateItem);
    updateDetail(current());
    setText(t.resultsPath, c.resultsFolder || '');
    t.resultsPath.title = c.resultsFolder || '';
    show(t.pkgHead, signedIn);
    show(t.resultsLine, signedIn && !!c.resultsFolder);
    FC.syncList(t.pkgs, pk, (p) => p.id, createPkg, updatePkg);
    show(t.pkgs, signedIn && pk.length > 0);
    show(t.pkgEmpty, signedIn && !pk.length);
  }

  function update(s) {
    comp = s.computer && typeof s.computer === 'object' ? s.computer : null;
    const was = signedIn;
    signedIn = !!s.user;
    if (visible && signedIn !== was) watch(signedIn && document.visibilityState !== 'hidden');
    render();
  }

  // Live graphs only run while this page is on screen (the engine stops sampling when the lease runs out).
  function watch(on) {
    clearInterval(leaseTimer);
    clearInterval(clockTimer);
    if (on && signedInNow()) {
      FC.call('computer.watch', { on: true }, { quiet: true }).catch(() => {});
      leaseTimer = setInterval(() => FC.call('computer.watch', { on: true }, { quiet: true }).catch(() => {}), 45000);
      clockTimer = setInterval(() => {
        const p = current();
        if (p) updateDetail(p);
      }, 1000);
    } else {
      FC.call('computer.watch', { on: false }, { quiet: true }).catch(() => {});
    }
  }
  const signedInNow = () => !!(FC.state && FC.state.user);

  document.addEventListener('visibilitychange', () => {
    if (visible) watch(document.visibilityState === 'visible');
  });

  // ---------------------------------------------------------------- "Add a part" dialog

  function fieldRow(id, labelText, control, sub) {
    const label = h('span', { class: 'field-label', text: labelText });
    return {
      label,
      el: h('div', { class: 'field-row' },
        h('label', { class: 'field-texts', htmlFor: id }, label, sub ? h('span', { class: 'field-sub', text: sub }) : null),
        h('div', { class: 'select-wrap' }, control)),
    };
  }

  // "1.20 credits/hour" ("0.48 credits/day" for storage).
  function priceText(o, kind) {
    const per = perHourOf(o);
    return kind === 'storage' ? `${fmt.credits(per * 24)} credits/day` : `${fmt.credits(per)} credits/hour`;
  }

  function choiceDetail(o, kind) {
    const s = obj(o.spec);
    const a = obj(o.available);
    if (kind === 'ram') return [o.cpuModel, `${num(a.ramGb)} GB free`].filter(Boolean).join(' · ');
    if (kind === 'cpu') return [o.cpuModel, `${num(s.cores)} cores + ${num(s.ramGb)} GB memory`].filter(Boolean).join(' · ');
    if (kind === 'gpu') return o.gpuName || 'Graphics card';
    return num(o.copies) > 1 ? `${o.copies} copies, one on each host` : 'Only one host has room, so 1 copy for now';
  }

  function openAddDialog(pre) {
    if (!FC.requireAccount('Sign in to add parts to your computer.')) return;
    const kinds = arr(comp && comp.kinds);
    if (!kinds.length) return;
    const startOf = (k) => num((kinds.find((x) => x.id === k) || {}).start, 1);
    let kind = kinds.some((k) => k.id === pre.kind) ? pre.kind : 'ram';
    let amount = num(pre.amount) || startOf(kind);
    let res = null;
    let choice = null;
    let seq = 0;

    const seg = ui.segmented({ id: 'part-kind', label: 'Kind of part', options: kinds.map((k) => ({ value: k.id, label: k.label })), value: kind, onChange: (v) => {
      kind = v;
      amount = startOf(v);
      fillAmounts();
      load();
    } });
    const amountSel = h('select', { class: 'select', id: 'part-amount' });
    const amountRow = fieldRow('part-amount', AMOUNT_LABEL.ram, amountSel);
    const kindNote = h('p', { class: 'dialog-note', id: 'part-kind-note' });
    const choicesEl = h('div', { class: 'pc-choices', id: 'part-choices', role: 'radiogroup', aria: { label: 'Choose a host' } });
    const choicesMsg = h('div', { class: 'offers-msg', id: 'part-choices-msg' });
    // While the hosts load: grey placeholder rows.
    const choicesSkel = ui.skeleton(2, { label: 'Looking for hosts…', className: 'pc-choices-skel', id: 'part-choices-loading' });
    choicesSkel.hidden = true;
    const est = h('div', { class: 'estimate', id: 'part-estimate' });
    const balanceLine = h('p', { class: 'dialog-note', id: 'part-balance' });
    const warn = h('p', { class: 'field-error', id: 'part-warn' });
    // "Pay with: Credits / Bonus hours" when the chosen host(s) take Bonus hours (never for storage).
    const paySel = h('select', { class: 'select', id: 'part-pay' },
      h('option', { value: 'platform', text: 'Credits' }),
      h('option', { value: 'cash_hours', text: 'Bonus hours' }));
    const payRow = fieldRow('part-pay', 'Pay with', paySel);
    const payNote = h('p', { class: 'dialog-note', id: 'part-pay-note', hidden: true });

    function fillAmounts() {
      const k = kinds.find((x) => x.id === kind) || {};
      const unit = k.unit || '';
      const amounts = Array.isArray(k.amounts) ? k.amounts.map(Number).filter(Number.isFinite) : [];
      amountSel.replaceChildren(...amounts.map((v) => h('option', {
        value: String(v),
        text: unit === 'cores' ? fmt.plural(v, 'core', 'cores') : `${v} ${unit}`.trim(),
      })));
      if (!amounts.includes(amount)) amount = startOf(kind);
      amountSel.value = String(amount);
      setText(amountRow.label, AMOUNT_LABEL[kind] || 'How much?');
      show(amountRow.el, kind !== 'gpu');
      setText(kindNote, KIND_NOTE[kind] || '');
      seg.set(kind);
    }

    // My credits and Bonus hours: from the offers answer, or from the state while it loads.
    function balance() {
      if (res && has(res.balance)) return num(res.balance);
      return num(FC.state && FC.state.user && FC.state.user.credits);
    }
    function myHours() {
      if (res && has(res.cashHours)) return num(res.cashHours);
      return num(FC.state && FC.state.user && FC.state.user.cashHours);
    }
    const hoursOk = () => !!choice && choice.cashHours === true && kind !== 'storage';
    const payWith = () => (hoursOk() && myHours() >= MIN_HOURS && paySel.value === 'cash_hours' ? 'cash_hours' : 'platform');

    function paintPay() {
      const offered = hoursOk();
      show(payRow.el, offered);
      const enough = myHours() >= MIN_HOURS;
      paySel.options[1].disabled = !enough;
      if (!enough && paySel.value === 'cash_hours') paySel.value = 'platform';
      const note = offered && !enough ? `You need at least ${MIN_HOURS} Bonus hours to pay with them. You have ${fmt.cashHours(myHours())}.` : '';
      setText(payNote, note);
      show(payNote, !!note);
      paintEstimate();
    }

    function paintEstimate() {
      let text = '';
      let warning = '';
      if (choice) {
        const per = perHourOf(choice);
        if (payWith() === 'cash_hours') text = `Uses ${fmt.cashHours(hoursPerHourOf(choice))} per hour. The host has 10 minutes to say yes.`;
        else if (kind === 'storage') text = `About ${fmt.credits(per * 24)} credits per day`;
        else text = `Up to ${fmt.credits(per)} credits per hour${kind === 'gpu' ? ' (only while it works for you)' : ''}`;
        if (payWith() === 'platform' && balance() < 1) warning = 'You need at least 1 credit to start. Share your PC to earn more.';
      }
      setText(est, text);
      show(est, !!text);
      setText(balanceLine, kind === 'storage' ? `You have ${fmt.credits(balance())} credits.` : `You have ${fmt.credits(balance())} credits and ${fmt.cashHours(myHours())}.`);
      setText(warn, warning);
      show(warn, !!warning);
    }

    function row(o, tags) {
      const on = choice && choice.optionId === o.optionId;
      const top = h('span', { class: 'pc-choice-top' },
        ...tags.map((x) => h('span', { class: 'badge', data: { tone: x === 'Recommended' ? 'green' : 'blue' }, text: x })),
        h('span', { class: 'pc-choice-host', text: strs(o.hosts).join(' + ') || 'Host' }),
        h('span', { class: 'badge', data: { tone: 'grey' }, text: `Trust ${num(o.trust)}` }),
        o.fast ? h('span', { class: 'badge', data: { tone: 'blue' }, text: 'Fast' }) : null);
      const b = h('button', { class: 'pc-choice', type: 'button', role: 'radio', aria: { checked: on ? 'true' : 'false' }, data: { option: o.optionId } },
        h('span', { class: 'pc-choice-radio', aria: { hidden: 'true' } }),
        h('span', { class: 'pc-choice-texts' }, top,
          h('span', { class: 'pc-choice-detail', text: choiceDetail(o, kind) }),
          h('span', { class: 'pc-choice-price', text: [priceText(o, kind), o.cashHours === true && kind !== 'storage' ? 'Takes Bonus hours' : ''].filter(Boolean).join(' · ') })));
      b.addEventListener('click', () => {
        choice = o;
        paintChoices();
        paintPay();
      });
      return b;
    }

    function paintChoices() {
      const rec = arr(res && res.recommended);
      const cheap = res && res.cheapest && typeof res.cheapest === 'object' ? res.cheapest : null;
      const cheapId = res ? res.cheapestId || (cheap && cheap.optionId) : null;
      const rows = rec.map((o, i) => row(o, [i === 0 ? 'Recommended' : null, o.optionId === cheapId ? 'Cheapest' : null].filter(Boolean)));
      if (cheap) rows.push(row(cheap, ['Cheapest']));
      choicesEl.replaceChildren(...rows);
      show(choicesEl, rows.length > 0);
    }

    async function load() {
      const my = ++seq;
      res = null;
      choice = null;
      choicesEl.replaceChildren();
      show(choicesEl, false);
      setText(choicesMsg, '');
      show(choicesMsg, false);
      show(choicesSkel, true);
      paintPay();
      try {
        const r = await FC.call('computer.offers', { kind, amount }, { quiet: true });
        if (my !== seq) return;
        show(choicesSkel, false);
        res = obj(r);
        const all = [...arr(res.recommended), ...(res.cheapest ? [res.cheapest] : [])];
        choice = all[0] || null;
        const what = kind === 'gpu' ? 'a GPU' : kind === 'cpu' ? fmt.plural(amount, 'free core', 'free cores') : `${amount} GB free`;
        setText(choicesMsg, all.length ? '' : `No host has ${what} right now.${kind === 'gpu' ? ' Try again later.' : ' Try a smaller amount.'}`);
        show(choicesMsg, !all.length);
        paintChoices();
        paintPay();
      } catch (e) {
        if (my !== seq) return;
        show(choicesSkel, false);
        setText(choicesMsg, `Couldn't look for hosts: ${e.message}`);
        show(choicesMsg, true);
      }
    }

    amountSel.addEventListener('change', () => {
      amount = num(amountSel.value);
      load();
    });
    paySel.addEventListener('change', paintEstimate);

    const body = h('div', { class: 'form pc-add-form' },
      seg.el, amountRow.el, kindNote,
      h('div', { class: 'field-label pc-choose-label', text: 'Choose a host' }),
      h('p', { class: 'dialog-note', text: 'Recommended hosts have the best Trust Score. Cheapest costs the least.' }),
      choicesSkel, choicesMsg, choicesEl, payRow.el, payNote, est, balanceLine, warn);
    fillAmounts();
    FC.dialog({
      title: 'Add a part to your computer',
      body,
      className: 'dialog-part',
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'part-cancel' },
        {
          label: 'Add part', kind: 'primary', icon: 'plus', id: 'part-add-confirm', value: true,
          onClick: async (b) => {
            if (!choice) {
              FC.toast('warn', 'Pick a host first.');
              return false;
            }
            const pay = payWith();
            const send = { kind, amount, offerIds: choice.offerIds, payWith: pay };
            // A RAM, CPU or storage part starts a mini-PC: the FastCompute rules first, every time.
            if (kind !== 'gpu') {
              const rules = await FC.askRules();
              if (!rules) return false;
              send.agreeRules = rules;
            }
            try {
              // The engine says "Adding your part…" or "Asked Host #… They have 10 minutes to say yes." itself.
              const r = await ui.busy(b, () => FC.call('computer.addPart', send), pay === 'cash_hours' ? 'Asking…' : 'Adding…');
              if (r && r.partId) selected = r.partId;
            } catch (_) {
              return false;
            }
            setTimeout(() => FC.goTab('computer'), 0);
            return true;
          },
        },
      ],
    });
    load();
  }

  // ---------------------------------------------------------------- "Send a package" dialog

  function openSendDialog(pre) {
    if (!FC.requireAccount('Sign in to send packages.')) return;
    const tools = toolsList();
    if (!tools.length) return;
    const prePart = parts().find((p) => p.id === pre.partId) || null;
    let tool = tools.find((x) => x.id === pre.tool) || (prePart ? tools.find((x) => strs(prePart.tools).includes(x.id)) : null) || tools[0];
    let picked = { files: [], folder: null, count: 0, bytes: 0, names: [], command: '' };
    let autoCommand = '';

    const toolSel = h('select', { class: 'select', id: 'pkg-tool' }, tools.map((x) => h('option', { value: x.id, text: x.label })));
    toolSel.value = tool.id;
    const toolRow = fieldRow('pkg-tool', 'What should it do?', toolSel);
    const toolSub = h('p', { class: 'dialog-note', id: 'pkg-tool-sub' });
    const partSel = h('select', { class: 'select', id: 'pkg-part' });
    const partRow = fieldRow('pkg-part', 'Which part?', partSel);
    const noPart = h('div', { class: 'notice pc-no-part', id: 'pkg-no-part' }, h('span', { class: 'notice-text' }));
    const addBtn = ui.button('Add a part', { kind: 'soft', size: 'sm', icon: 'plus', id: 'pkg-add-part' });
    noPart.appendChild(addBtn);
    const pickFiles = ui.button('Pick files', { kind: 'soft', icon: 'upload', id: 'pkg-pick-files' });
    const pickFolder = ui.button('Pick a folder', { kind: 'soft', icon: 'folder', id: 'pkg-pick-folder' });
    const pickedText = h('span', { class: 'pc-picked', id: 'pkg-picked' });
    const pickRow = h('div', { class: 'pc-pick' }, h('div', { class: 'pc-pick-buttons' }, pickFiles, pickFolder), pickedText);
    const cmd = h('input', { class: 'text-input', type: 'text', id: 'pkg-command', placeholder: 'python3 main.py', autocomplete: 'off', spellcheck: false });
    const cmdBox = h('div', { class: 'field' },
      h('label', { class: 'field-texts', htmlFor: 'pkg-command' },
        h('span', { class: 'field-label', text: 'Command to run' }),
        h('span', { class: 'field-sub', text: 'It runs inside the part, in a folder with your files.' })),
      cmd);
    const limit = h('p', { class: 'dialog-note', id: 'pkg-limit' });
    const where = h('p', { class: 'dialog-note', id: 'pkg-where' });

    const compatible = () => parts().filter((p) => strs(p.tools).includes(tool.id));
    function paint() {
      setText(toolSub, tool.sub || '');
      const list = compatible();
      const ready = list.filter((p) => p.state === 'ready');
      const prev = partSel.value || (prePart ? prePart.id : '');
      partSel.replaceChildren(...list.map((p) => {
        const label = `${[p.name, p.size].filter(Boolean).join(' ')} · ${p.host}${p.state === 'ready' ? '' : ` (${(PART_STATE[p.state] || ['not ready'])[0].toLowerCase()})`}`;
        const o = h('option', { value: p.id, text: label });
        o.disabled = p.state !== 'ready';
        return o;
      }));
      const keep = ready.find((p) => p.id === prev) || ready[0];
      if (keep) partSel.value = keep.id;
      show(partRow.el, list.length > 0);
      const need = strs(tool.parts).map((k) => ({ ram: 'RAM', cpu: 'CPU', gpu: 'GPU', storage: 'storage' }[k] || k)).join(' or ');
      setText(noPart.firstChild, list.length ? `Your ${need} parts are not ready yet.` : `${tool.label} needs a ${need} part. You don't have one yet.`);
      show(noPart, !ready.length);
      const files = tool.input !== 'none';
      show(pickRow, files);
      show(pickFolder, tool.input === 'files-or-folder');
      if (picked.folder && tool.input !== 'files-or-folder') picked = { files: [], folder: null, count: 0, bytes: 0, names: [], command: '' };
      let text = 'Nothing picked yet.';
      if (picked.count || picked.folder) {
        const names = strs(picked.names);
        const more = picked.count > names.length ? ` + ${picked.count - names.length} more` : '';
        text = `${picked.folder ? `Folder ${picked.folder.split(/[\\/]/).pop()}: ` : ''}${names.join(', ')}${more} · ${fmt.bytes(picked.bytes)}`;
      }
      setText(pickedText, text);
      show(cmdBox, tool.id === 'program');
      const part = parts().find((p) => p.id === partSel.value);
      let lim = '';
      if (part && (part.kind === 'ram' || part.kind === 'cpu')) lim = `This part can take packages up to ${fmt.bytes(part.maxPackageBytes)}.`;
      if (part && part.kind === 'storage') lim = `Free space: ${gb(obj(part.numbers).freeGb)}.`;
      setText(limit, lim);
      show(limit, !!lim);
      const folder = comp && comp.resultsFolder;
      setText(where, tool.id === 'store'
        ? 'Your files become 1 package that is locked on this PC first. Get them back any time with "Get files back".'
        : folder ? `Your files travel as 1 package. The results come back as 1 package and are unpacked into ${folder}.` : '');
      show(where, !!where.textContent);
      sendBtn().disabled = !ready.length;
    }

    async function pick(method) {
      try {
        const r = obj(await FC.call(method, { tool: tool.id }));
        if (!num(r.count) && !r.folder) return;
        picked = { files: strs(r.files), folder: typeof r.folder === 'string' ? r.folder : null, count: num(r.count), bytes: num(r.bytes), names: strs(r.names), command: r.command || '' };
        if (tool.id === 'program' && r.command && (!cmd.value.trim() || cmd.value === autoCommand)) {
          cmd.value = r.command;
          autoCommand = r.command;
        }
        paint();
      } catch (_) {
        // toast already shown
      }
    }
    pickFiles.addEventListener('click', () => ui.busy(pickFiles, () => pick('computer.pickFiles')));
    pickFolder.addEventListener('click', () => ui.busy(pickFolder, () => pick('computer.pickFolder')));
    toolSel.addEventListener('change', () => {
      tool = tools.find((x) => x.id === toolSel.value) || tools[0];
      paint();
    });
    partSel.addEventListener('change', paint);

    const body = h('div', { class: 'form pc-send-form' }, toolRow.el, toolSub, partRow.el, noPart, pickRow, cmdBox, limit, where);
    const d = FC.dialog({
      title: 'Send a package',
      body,
      className: 'dialog-package',
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'pkg-cancel' },
        {
          label: 'Send', kind: 'primary', icon: 'send', id: 'pkg-send-confirm', value: true,
          onClick: async (b) => {
            if (tool.input !== 'none' && !picked.count && !(tool.id === 'program' && cmd.value.trim())) {
              FC.toast('warn', tool.id === 'program' ? 'Pick your program files or type a command.' : 'Pick the files to send first.');
              return false;
            }
            try {
              await ui.busy(b, () => FC.call('computer.send', {
                tool: tool.id, partId: partSel.value, files: picked.files, folder: picked.folder, command: tool.id === 'program' ? cmd.value.trim() : undefined,
              }), 'Sending…');
            } catch (_) {
              return false;
            }
            FC.toast('success', 'Package sent. Watch it below.');
            return true;
          },
        },
      ],
    });
    const sendBtn = () => d.el.querySelector('#pkg-send-confirm');
    addBtn.addEventListener('click', () => {
      d.close(false);
      openAddDialog({ kind: strs(tool.parts)[0] || 'ram' });
    });
    paint();
  }

  FC.computer = { openAddDialog: (p) => openAddDialog(p || {}), openSendDialog: (p) => openSendDialog(p || {}) };

  FC.tabs.computer = {
    mount,
    update,
    onShow() {
      visible = true;
      watch(document.visibilityState !== 'hidden');
    },
    onHide() {
      visible = false;
      watch(false);
    },
  };
})();
