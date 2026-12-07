'use strict';
// Home: welcome + sign in when signed out (with "Continue as" rows for accounts saved on this PC); credits,
// what you share, what you rent and quick actions when signed in.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};
  const t = {};
  const toSharePc = () => FC.goTab('rent', { view: 'share-pc' });
  const toSharePart = () => FC.goTab('rent', { view: 'share-part' });
  // Parts shared in "Share a part" (state.sharing.parts) and how hosting rows name them (hosting[].shareAs).
  const PARTS = ['ram', 'cpu', 'gpu', 'storage'];
  const PART_NAME = { ram: 'RAM part', cpu: 'CPU part', gpu: 'GPU part', storage: 'Storage part' };
  // Rentals and hosting rows in these states no longer run.
  const DONE = ['ended', 'out_of_credit', 'denied'];
  const LIVE = (x) => !DONE.includes(x.state) && x.state !== 'requested';
  const KIND_NAME = { minipc: 'your PC', storage: 'storage', gpu: 'your graphics card' };

  function row(icon, name, open, id) {
    const label = ui.badge();
    const detail = h('span', { class: 'list-row-detail' });
    const btn = ui.button('Open', { kind: 'soft', size: 'sm', onClick: open });
    btn.setAttribute('aria-label', `Open ${name}`);
    const el = h('div', { class: 'list-row', id },
      h('span', { class: 'list-row-icon' }, FC.icon(icon)),
      h('div', { class: 'list-row-texts' }, h('span', { class: 'list-row-title', text: name }), detail),
      label.el, btn);
    return { el, label, detail };
  }

  function mount(panel) {
    // Signed out
    t.welcome = h('section', { class: 'card welcome', id: 'home-welcome' });
    const google = FC.googleButton('home-google', (b) => FC.startRegister(b));
    t.saved = FC.savedAccounts('home-saved-accounts');
    t.or = h('div', { class: 'or-line', text: 'or', hidden: true });
    t.testLogin = h('button', { class: 'link-btn', type: 'button', id: 'home-test-login', text: 'Use a test login instead', hidden: true,
      on: { click: () => FC.openTestLogin() } });
    t.welcome.append(
      h('img', { class: 'welcome-logo', src: 'img/logo-full.png', alt: 'FastCompute', width: 280, height: 191 }),
      h('h2', { class: 'welcome-title', text: 'Share and rent computer power' }),
      h('p', { class: 'welcome-text', text: 'Earn credits when others use your spare CPU, memory, graphics card or disk. Spend them to rent more power when you need it.' }),
      h('div', { class: 'welcome-actions' }, t.saved.el, t.or, google),
      h('p', { class: 'welcome-note', text: 'New accounts get 200 free credits.' }),
      t.testLogin,
    );

    // Signed in: the main actions, then the numbers that matter (credits first), then what you share and rent.
    const tile = (id, icon, label, main) => {
      const value = h('div', { class: 'stat-tile-value', id });
      const sub = h('div', { class: 'stat-tile-sub' });
      const el = h('div', { class: `stat-tile${main ? ' stat-tile-main' : ''}` },
        h('div', { class: 'stat-tile-label' }, FC.icon(icon, 14), h('span', { text: label })), value, sub);
      return { el, value, sub };
    };
    t.tiles = {
      credits: tile('home-balance', 'coin', 'Credits', true),
      hours: tile('home-hours', 'clock', 'Bonus hours'),
      trust: tile('home-trust', 'shield', 'Trust Score'),
      earned: tile('home-earned', 'activity', 'Earned today'),
    };
    const walletBtn = ui.button('Open wallet', { kind: 'soft', size: 'sm', icon: 'wallet', id: 'home-wallet', onClick: () => FC.openWallet() });
    const creditsCard = ui.card({ icon: 'coin', title: 'Your credits', extra: walletBtn });
    creditsCard.body.append(h('div', { class: 'stat-tiles' }, ...Object.values(t.tiles).map((x) => x.el)));

    // Bonus-hours requests waiting for my yes or no
    t.requestList = h('div', { class: 'requests', id: 'home-requests' });
    t.requestsCard = ui.card({ icon: 'inbox', title: 'Requests for you', id: 'home-requests-card',
      sub: 'Someone wants to pay with Bonus hours. If you say yes, you get Trust Score.' });
    t.requestsCard.body.append(t.requestList);

    const shareCard = ui.card({ icon: 'activity', title: 'What you share' });
    t.rows = {
      minipc: row('cpu', 'CPU and RAM', toSharePc, 'home-share-minipc'),
      storage: row('storage', 'Storage', toSharePc, 'home-share-storage'),
      gpu: row('gpu', 'Graphics card', toSharePc, 'home-share-gpu'),
    };
    // Only the parts that are on are listed.
    t.partRows = {};
    for (const part of PARTS) t.partRows[part] = row(part, PART_NAME[part], toSharePart, `home-share-part-${part}`);
    shareCard.body.classList.add('card-list');
    shareCard.body.append(t.rows.minipc.el, t.rows.storage.el, t.rows.gpu.el, ...PARTS.map((p) => t.partRows[p].el));

    const rentCard = ui.card({ icon: 'box', title: 'What you rent' });
    t.rentText = h('p', { class: 'card-text', id: 'home-rent-summary' });
    const view = ui.button('View my stuff', { kind: 'soft', size: 'sm', id: 'home-view-mystuff', onClick: () => FC.goTab('mystuff') });
    rentCard.body.append(h('div', { class: 'split-row' }, t.rentText, view));

    const rentBtn = ui.button('Find computer power', { kind: 'primary', icon: 'search', id: 'home-rent', onClick: () => FC.goRent('all') });
    const shareBtn = ui.button('Share your PC', { kind: 'soft', icon: 'share', id: 'home-share', onClick: toSharePc });
    const jobBtn = ui.button('Send a job', { kind: 'soft', icon: 'send', id: 'home-send-job', onClick: () => FC.goTab('turbo') });
    t.signedIn = h('div', { class: 'home-grid', id: 'home-signed-in' },
      h('div', { class: 'quick-actions' }, rentBtn, shareBtn, jobBtn),
      t.requestsCard.el, creditsCard.el, shareCard.el, rentCard.el);

    panel.append(t.welcome, t.signedIn);
  }

  function specLine(x) {
    const s = x.spec || {};
    if (x.kind === 'gpu') return 'Your graphics card';
    if (x.kind === 'storage') return `${num(s.gb)} GB of storage`;
    return [s.cores ? fmt.plural(num(s.cores), 'core', 'cores') : '', s.ramGb ? `${num(s.ramGb)} GB RAM` : '', s.diskGb ? `${num(s.diskGb)} GB disk` : ''].filter(Boolean).join(' · ');
  }

  // One request row: who asks, what they want, their Trust Score, time left, and Yes / No.
  function createRequest() {
    const yes = ui.button('Yes', { kind: 'primary', size: 'sm', data: { act: 'accept' } });
    const no = ui.button('No', { kind: 'soft', size: 'sm', data: { act: 'deny' } });
    const title = h('span', { class: 'request-title' });
    const sub = h('span', { class: 'request-sub' });
    const report = FC.reportButton(() => FC.reportUser(el.fcItem, 'renter'), 'Report this renter');
    const el = h('div', { class: 'request-row' },
      h('div', { class: 'request-texts' }, title, sub),
      h('div', { class: 'request-actions' }, yes, no, report));
    const answer = async (accept, btn) => {
      const other = accept ? no : yes;
      other.disabled = true;
      try {
        await ui.busy(btn, () => FC.call('rental.answer', { rentalId: el.fcItem.id, accept }), accept ? 'Saying yes…' : 'Saying no…');
        // The engine says "You said yes. It is starting now…" itself.
        if (!accept) FC.toast('info', 'You said no.');
      } catch (_) {
        // toast already shown
      } finally {
        other.disabled = false;
      }
    };
    yes.addEventListener('click', () => answer(true, yes));
    no.addEventListener('click', () => answer(false, no));
    el.fcRefs = { title, sub, yes, no };
    return el;
  }

  function updateRequest(el, x) {
    el.fcItem = x;
    el.dataset.rental = x.id;
    const what = PART_NAME[x.shareAs] || KIND_NAME[x.kind] || 'your PC';
    setText(el.fcRefs.title, `${x.renter || 'Someone'} wants to use ${what}`);
    setText(el.fcRefs.sub, [specLine(x), `Their Trust Score: ${num(x.renterTrust)}`, fmt.timeLeft(x.requestExpiresAt)]
      .filter(Boolean).join(' · '));
  }

  // [badge, tone, detail] from the engine's status line, or null when it says nothing special.
  function fromStatus(status) {
    const st = status && status.text ? status : null;
    if (st && st.kind === 'error') return ['Problem', 'red', st.text];
    if (st && st.kind === 'busy') return ['Getting ready', 'amber', st.text];
    if (st && st.kind === 'warn') return ['On', 'amber', st.text];
    return null;
  }

  function shareState(kind, s) {
    const sh = s.sharing[kind];
    if (kind === 'gpu' && s.machine.gpuSupported === false) return ['Not available', 'grey', 'This graphics card cannot be shared.'];
    if (!sh.enabled) return ['Off', 'grey', 'Turn it on to earn credits.'];
    const st = fromStatus(sh.status);
    if (st) return st;
    // Rows from Share a part (shareAs 'ram', 'cpu', ...) are counted on their own rows.
    const users = s.hosting.filter((x) => x.kind === kind && (!x.shareAs || x.shareAs === 'pc') && LIVE(x)).length;
    return ['On', 'green', users ? `${fmt.plural(users, 'person is', 'people are')} using it.` : 'Waiting for someone to use it.'];
  }

  function partState(part, s) {
    const p = s.sharing.parts[part];
    if (part === 'gpu' && s.machine.gpuSupported === false) return ['Not available', 'grey', 'This graphics card cannot be shared.'];
    const st = fromStatus(p.status);
    if (st) return st;
    const users = p.guests !== undefined && p.guests !== null ? num(p.guests) : s.hosting.filter((x) => x.shareAs === part && LIVE(x)).length;
    let detail = users ? `${fmt.plural(users, 'person is', 'people are')} using it.` : 'Waiting for someone to use it.';
    if (part === 'gpu' && p.busy) detail = 'Running a job right now.';
    return ['On', 'green', detail];
  }

  // "You rent 1 mini-PC, 1 RAM part and 2 storage copies."
  function rentSummary(rentals) {
    const live = rentals.filter(LIVE);
    const asking = rentals.filter((r) => r.state === 'requested').length;
    const count = (pred) => live.filter(pred).length;
    const parts = [];
    const add = (n, one, many) => {
      if (n) parts.push(fmt.plural(n, one, many));
    };
    add(count((r) => r.kind === 'minipc' && r.purpose !== 'ram' && r.purpose !== 'cpu'), 'mini-PC', 'mini-PCs');
    add(count((r) => r.kind === 'minipc' && r.purpose === 'ram'), 'RAM part', 'RAM parts');
    add(count((r) => r.kind === 'minipc' && r.purpose === 'cpu'), 'CPU part', 'CPU parts');
    add(count((r) => r.kind === 'gpu'), 'GPU', 'GPUs');
    add(count((r) => r.kind === 'storage'), 'storage copy', 'storage copies');
    if (!parts.length) return asking ? `You asked ${fmt.plural(asking, 'host', 'hosts')} to say yes to Bonus hours.` : "You're not renting anything yet.";
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
    return `You rent ${list}.${asking ? ` Waiting for ${fmt.plural(asking, 'host', 'hosts')} to say yes.` : ''}`;
  }

  function update(s) {
    const u = s.user;
    show(t.welcome, !u);
    show(t.signedIn, !!u);
    show(t.testLogin, !u && s.hub.mode === 'local');
    if (!u) {
      t.saved.set(s.accounts);
      show(t.or, !t.saved.el.hidden);
      return;
    }
    const x = t.tiles;
    setText(x.credits.value, fmt.credits(u.credits));
    setText(x.credits.sub, 'Use them to rent');
    setText(x.hours.value, String(Math.round(num(u.cashHours) * 100) / 100));
    setText(x.hours.sub, 'Free rental time');
    setText(x.trust.value, String(num(u.trust)));
    setText(x.trust.sub, 'Higher is better');
    setText(x.earned.value, fmt.credits(s.sharing.earnedToday));
    setText(x.earned.sub, `All time: ${fmt.credits(s.sharing.earnedTotal)}`);
    x.earned.sub.title = `All time: ${fmt.credits(s.sharing.earnedTotal)} credits`;
    const requests = s.hosting.filter((x) => x.state === 'requested');
    FC.syncList(t.requestList, requests, (x) => x.id, createRequest, updateRequest);
    show(t.requestsCard.el, requests.length > 0);
    for (const kind of ['minipc', 'storage', 'gpu']) {
      const [label, tone, detail] = shareState(kind, s);
      t.rows[kind].label.set(label, tone);
      setText(t.rows[kind].detail, detail);
    }
    for (const part of PARTS) {
      const r = t.partRows[part];
      const on = !!s.sharing.parts[part].enabled;
      show(r.el, on);
      if (!on) continue;
      const [label, tone, detail] = partState(part, s);
      r.label.set(label, tone);
      setText(r.detail, detail);
    }
    setText(t.rentText, rentSummary(s.rentals));
  }

  FC.tabs.home = { mount, update };
})();
