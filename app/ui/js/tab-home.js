'use strict';
// Home: welcome + sign in when signed out (with "Continue as" rows for accounts saved on this PC); credits,
// what you share, what you rent and quick actions when signed in.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};
  const t = {};
  const toSharePc = () => FC.goTab('rent', { view: 'share-pc' });
  // Rentals and hosting rows in these states no longer run.
  const DONE = ['ended', 'out_of_credit', 'denied'];
  const LIVE = (x) => !DONE.includes(x.state) && x.state !== 'requested' && x.state !== 'waiting';
  const KIND_NAME = { minipc: 'your PC', storage: 'storage', gpu: 'your graphics card' };

  function row(kind, icon, name) {
    const label = ui.badge();
    const detail = h('span', { class: 'list-row-detail' });
    const open = () => {
      toSharePc();
      const card = document.getElementById(`share-${kind}-card`);
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'start' });
    };
    const el = h('button', { class: 'list-row', type: 'button', id: `home-share-${kind}`, on: { click: open } },
      h('span', { class: 'list-row-icon' }, FC.icon(icon)),
      h('span', { class: 'list-row-texts' }, h('span', { class: 'list-row-title', text: name }), detail),
      label.el, FC.icon('chevron', 14));
    return { el, label, detail };
  }

  function action(id, icon, label, note, onClick, tag) {
    const badge = tag ? ui.badge() : null;
    badge?.set(tag, 'amber');
    return h('button', { class: 'home-action', id, type: 'button', on: { click: onClick } },
      h('span', { class: 'home-action-icon' }, FC.icon(icon, 24)),
      h('span', { class: 'home-action-copy' }, h('strong', { text: label }), h('span', { text: note })),
      badge?.el, FC.icon('chevron', 18));
  }

  // "Join our Discord" opens only a real Discord invite (state.discordInvite), nothing else.
  const inviteLink = (x) => (/^https:\/\/(?:discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+$/.test(String(x || '')) ? x : null);
  function joinDiscord() {
    const url = inviteLink(FC.state?.discordInvite);
    if (url) FC.call('app.openExternal', { url }).catch(() => {}); // (a toast says why it did not open)
  }

  function mount(panel) {
    t.heading = panel.querySelector('.page-title');
    t.onlineCount = h('strong');
    t.online = h('span', { id: 'home-online', hidden: true }, FC.icon('user', 15), 'Users online on PCs: ', t.onlineCount);
    t.heading.after(t.online);
    t.welcome = h('section', { class: 'card welcome', id: 'home-welcome' });
    const google = FC.googleButton('home-google', (b) => FC.startRegister(b));
    t.saved = FC.savedAccounts('home-saved-accounts');
    t.or = h('div', { class: 'or-line', text: 'or', hidden: true });
    t.testLogin = h('button', { class: 'link-btn', type: 'button', id: 'home-test-login', text: 'Use a test login instead', hidden: true,
      on: { click: () => FC.openTestLogin() } });
    t.welcome.append(
      h('div', { class: 'welcome-intro' },
        ui.logoPieces({ cls: 'welcome-logo', src: 'img/logo-mark.png', width: 72, height: 72 }),
        h('h2', { class: 'welcome-title' }, 'Rent a PC.', h('span', { text: 'Share yours.' })),
        h('p', { class: 'welcome-text', text: 'Use credits for a Linux PC. Earn more by sharing spare CPU, RAM, graphics or storage.' })),
      h('div', { class: 'welcome-actions' },
        h('h2', { text: 'Sign in' }), t.saved.el, t.or, google,
        h('p', { class: 'welcome-note' }, FC.icon('sparkle', 16), FC.welcomeGift), t.testLogin),
    );

    const tile = (id, icon, label, main) => {
      const value = h('div', { class: 'stat-tile-value', id });
      const el = h('div', { class: `stat-tile${main ? ' stat-tile-main' : ''}` },
        h('div', { class: 'stat-tile-label' }, FC.icon(icon, 14), h('span', { text: label })), value);
      return { el, value };
    };
    t.tiles = {
      credits: tile('home-balance', 'coin', 'Credits', true),
      hours: tile('home-hours', 'clock', 'Bonus hours'),
      earned: tile('home-earned', 'activity', 'Earned today'),
    };
    const walletBtn = ui.button('Open wallet', { kind: 'soft', size: 'sm', icon: 'wallet', id: 'home-wallet', onClick: () => FC.openWallet() });
    t.walletNote = h('p', { class: 'home-wallet-note', hidden: true });
    const wallet = h('section', { class: 'card home-wallet', aria: { label: 'Wallet' } },
      h('div', { class: 'stat-tiles' }, ...Object.values(t.tiles).map((x) => x.el), walletBtn), t.walletNote);

    // Whole-PC and Bonus-hours requests waiting for my yes or no
    t.requestList = h('div', { class: 'requests', id: 'home-requests' });
    t.requestsCard = ui.card({ icon: 'inbox', title: 'Rental requests', id: 'home-requests-card',
      sub: 'Say yes to start a rental or no to release the space.' });
    t.requestsCard.body.append(t.requestList);

    const shareCard = ui.card({ title: 'What you share' });
    t.rows = {
      minipc: row('minipc', 'cpu', 'CPU and RAM'),
      storage: row('storage', 'storage', 'Storage'),
      gpu: row('gpu', 'gpu', 'Graphics card'),
    };
    shareCard.body.classList.add('card-list');
    shareCard.body.append(t.rows.minipc.el, t.rows.storage.el, t.rows.gpu.el);

    const rentCard = ui.card({ title: 'What you rent', className: 'home-rentals' });
    t.rentText = h('p', { class: 'card-text', id: 'home-rent-summary' });
    const view = ui.button('View my stuff', { kind: 'soft', size: 'sm', id: 'home-view-mystuff', onClick: () => FC.goTab('mystuff') });
    rentCard.body.append(FC.icon('box', 32), t.rentText, view);

    t.quick = h('div', { class: 'quick-actions' },
      action('home-rent', 'desktop', 'Rent a PC', 'Spend credits on a PC or parts', () => FC.goRent('all')),
      action('home-share', 'share', 'Share your PC', 'Earn credits for spare power', toSharePc));
    t.discord = action('home-discord', 'chat', 'Join our Discord', 'Chat, get help and hear the news', joinDiscord, 'FREE CREDIT GIVEAWAYS');
    t.signedIn = h('div', { class: 'home-grid', id: 'home-signed-in' },
      t.quick, t.requestsCard.el, wallet,
      h('div', { class: 'home-activity' }, rentCard.el, shareCard.el));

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
        other.disabled = other.dataset.locked === 'true'; // (Yes stays off in view only)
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
    // View only (hub v15): this version can't share any more, so Yes is off (No still works).
    const locked = !!(FC.state && FC.state.rentShareBlocked);
    const yes = el.fcRefs.yes;
    if (locked || yes.dataset.locked === 'true') {
      yes.dataset.locked = String(locked);
      yes.disabled = locked;
      yes.title = locked ? 'Update FastCompute to share again.' : '';
    }
    const what = KIND_NAME[x.kind] || 'your PC';
    setText(el.fcRefs.title, `${x.renter || 'Someone'} wants to use ${what}`);
    const payment = x.payWith === 'cash_hours' ? 'Bonus hours: earn Trust Score instead of credits' : x.free ? 'Free' : 'Pays with credits';
    setText(el.fcRefs.sub, [payment, specLine(x), `Their Trust Score: ${num(x.renterTrust)}`, fmt.timeLeft(x.requestExpiresAt)]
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
    if (!sh.enabled) return ['Off', 'grey', ''];
    const st = fromStatus(sh.status);
    if (st) return st;
    // Only rows from Share your PC count (old engines may still send other shareAs values).
    const users = s.hosting.filter((x) => x.kind === kind && (!x.shareAs || x.shareAs === 'pc') && LIVE(x)).length;
    return ['On', 'green', users ? `${fmt.plural(users, 'person is', 'people are')} using it.` : 'Waiting for someone to use it.'];
  }

  // "You rent 1 mini-PC, 1 GPU and 2 storage copies."
  function rentSummary(rentals) {
    const live = rentals.filter(LIVE);
    const asking = rentals.filter((r) => r.state === 'requested').length;
    const count = (pred) => live.filter(pred).length;
    const parts = [];
    const add = (n, one, many) => {
      if (n) parts.push(fmt.plural(n, one, many));
    };
    add(count((r) => r.kind === 'minipc'), 'PC', 'PCs');
    add(count((r) => r.kind === 'gpu'), 'GPU', 'GPUs');
    add(count((r) => r.kind === 'storage' && r.use !== 'os'), 'storage copy', 'storage copies');
    if (!parts.length) return asking ? `Waiting for ${fmt.plural(asking, 'host', 'hosts')} to approve your request${asking > 1 ? 's' : ''}.` : "You're not renting anything yet.";
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
    return `You rent ${list}.${asking ? ` Waiting for ${fmt.plural(asking, 'host', 'hosts')} to say yes.` : ''}`;
  }

  function update(s) {
    const u = s.user;
    const name = String(u?.name || '').trim().split(/\s+/, 1)[0];
    setText(t.heading, name ? `Hi, ${name}` : 'Home');
    const count = s.hub.usersOnline;
    const known = !!u && s.hub.connected && s.hub.status === 'ok' && Number.isSafeInteger(count) && count >= 0;
    show(t.online, !!u);
    setText(t.onlineCount, known ? count.toLocaleString('en-US') : 'Unavailable');
    t.online.title = known ? 'Each account seen on a PC in the last 90 seconds counts once. View-only versions do not count.'
      : s.hub.status === 'old' ? 'The online count needs a newer hub.'
        : 'No recent online count is available from the hub.';
    show(t.welcome, !u);
    show(t.signedIn, !!u);
    show(t.testLogin, !u && s.hub.mode === 'local');
    // It stands below the two big buttons, or below the sign-in card.
    show(t.discord, !!inviteLink(s.discordInvite));
    const place = u ? t.quick : t.welcome;
    if (t.discordPlace !== place) {
      t.discordPlace = place;
      place.after(t.discord);
    }
    if (!u) {
      t.saved.set(s.accounts);
      show(t.or, !t.saved.el.hidden);
      return;
    }
    const x = t.tiles;
    setText(x.credits.value, fmt.credits(u.credits));
    setText(x.hours.value, String(Math.round(num(u.cashHours) * 100) / 100));
    show(x.earned.el, s.sharing.earnedToday != null);
    setText(x.earned.value, fmt.price(s.sharing.earnedToday));
    const note = u.walletLeft === 0 ? 'Wallet limit reached. Open Wallet to change it.'
      : ((u.lowCredits ? 'Low balance.' : '') + fmt.walletLeft(u)).trim();
    setText(t.walletNote, note);
    show(t.walletNote, !!note);
    t.walletNote.classList.toggle('is-low', u.walletLeft === 0 || !!u.lowCredits);
    const requests = s.hosting.filter((x) => x.state === 'requested');
    FC.syncList(t.requestList, requests, (x) => x.id, createRequest, updateRequest);
    show(t.requestsCard.el, requests.length > 0);
    for (const kind of ['minipc', 'storage', 'gpu']) {
      const [label, tone, detail] = shareState(kind, s);
      t.rows[kind].label.set(label, tone);
      setText(t.rows[kind].detail, detail);
    }
    setText(t.rentText, rentSummary(s.rentals));
  }

  FC.tabs.home = { mount, update };
})();
