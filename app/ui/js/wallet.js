'use strict';
// Wallet: your credits, how to get more (share your PC, watch ads in the phone app), your Bonus hours (free rental
// hours earned by sharing), the Trust Score and the history.
(function () {
  const { h, setText, show, num, fmt, ui, clamp } = FC;
  let open = null; // { d, refs, userId } while the dialog is open

  const KIND_LABEL = { renter: 'As a renter', minipc: 'CPU + RAM host', gpu: 'GPU host', storage: 'Storage host' };
  const REASON = {
    signup_bonus: 'Welcome bonus', rent: 'You rented', earn: 'Someone used what you share', earn_backup: 'You were a backup host',
    ad_reward: 'Watched an ad', refund: 'Money back', backup_bonus: 'Backup bonus', taken_back: 'Taken back (cheating)',
    stayed_online: 'Stayed online until the end', finished_job: 'Finished a job properly', served_cash_hours: 'Said yes to Bonus hours',
    went_offline: 'Went offline during a rental', stopped_early: 'Stopped sharing during a rental',
    left_with_short_notice: 'Stopped sharing with short notice', quit_without_notice: 'Stopped sharing without notice',
  };
  // 120 instead of 120.00, 12.5 stays 12.50.
  const short = (v) => fmt.credits(v).replace(/\.00$/, '');
  const reasonText = (r) => REASON[r] || String(r || 'Other').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

  function block(id, title, icon, ...children) {
    return h('section', { class: 'wallet-block', id },
      h('h3', { class: 'wallet-block-title' }, h('span', { class: 'wallet-block-icon', aria: { hidden: 'true' } }, FC.icon(icon, 14)), title),
      ...children);
  }

  function earnWay(id, icon, title, text, action) {
    return h('div', { class: 'wallet-earn-item', id },
      h('span', { class: 'wallet-earn-icon' }, FC.icon(icon)),
      h('span', { class: 'wallet-earn-texts' },
        h('span', { class: 'wallet-earn-title', text: title }),
        h('span', { class: 'wallet-earn-sub', text })),
      action || null);
  }

  function build() {
    const refs = {};
    refs.credits = h('span', { class: 'wallet-big num', id: 'wallet-credits' });
    const balance = h('section', { class: 'wallet-block wallet-hero', id: 'wallet-balance-block' },
      h('div', { class: 'wallet-hero-row' },
        h('span', { class: 'wallet-hero-icon', aria: { hidden: 'true' } }, FC.icon('coin', 28)),
        h('div', { class: 'wallet-hero-texts' },
          h('h3', { class: 'wallet-block-title', text: 'Your credits' }),
          h('div', { class: 'wallet-hero-amount' }, refs.credits, h('span', { class: 'wallet-unit', text: 'credits' })))),
      refs.earned = h('p', { class: 'wallet-line', id: 'wallet-earned', hidden: true }),
      refs.held = h('p', { class: 'wallet-line', id: 'wallet-held', hidden: true }));

    const shareBtn = ui.button('Share your PC', { kind: 'soft', size: 'sm', id: 'wallet-share' });
    shareBtn.addEventListener('click', () => {
      if (open) open.d.close(true);
      FC.goTab('rent', { view: 'share-pc' });
    });
    const earn = block('wallet-earn-block', 'How to get more credits', 'sparkle',
      h('div', { class: 'wallet-earn' },
        earnWay('wallet-earn-share', 'share', 'Share your PC', 'People pay you credits when they use it.', shareBtn),
        earnWay('wallet-phone-note', 'phone', 'Watch ads in the phone app', 'Each ad gives 50 credits. You can watch one every 5 minutes.')));

    // Bonus hours: free rental hours earned by sharing (1 for every 500 credits earned). The rules are in Help.
    refs.hours = h('div', { class: 'wallet-big num', id: 'wallet-hours' });
    refs.hoursText = h('div', { class: 'wallet-progress-text', id: 'wallet-hours-progress' });
    refs.hoursFill = h('span', { class: 'progress-fill' });
    const hours = block('wallet-hours-block', 'Bonus hours', 'clock',
      refs.hours,
      h('div', { class: 'wallet-progress' }, refs.hoursText, h('div', { class: 'progress', aria: { hidden: 'true' } }, refs.hoursFill)),
      refs.backupMinutes = h('p', { class: 'wallet-line', id: 'wallet-backup-minutes', hidden: true }));

    // Trust Score: the number; the score for each kind of sharing is under Details.
    refs.trust = h('div', { class: 'wallet-big num', id: 'wallet-trust' });
    refs.trustKinds = h('div', { class: 'wallet-trust-kinds', id: 'wallet-trust-kinds' });
    const trustMore = ui.details({ id: 'wallet-trust-details' });
    trustMore.body.append(refs.trustKinds);
    const trust = block('wallet-trust-block', 'Trust Score', 'shield', refs.trust, trustMore.el);

    refs.history = h('div', { class: 'wallet-history', id: 'wallet-history' }, ui.skeleton(3, { avatar: false }));
    const history = block('wallet-history-block', 'History', 'list', refs.history);

    const body = h('div', { class: 'wallet' }, balance, h('div', { class: 'wallet-pair' }, hours, trust), earn, history);
    return { body, refs };
  }

  function paint(s) {
    if (!open) return;
    const u = s && s.user;
    if (!u) {
      open.d.close(false);
      return;
    }
    const r = open.refs;
    setText(r.credits, fmt.credits(u.credits));
    // What sharing earned (only once there is something).
    const sh = (s && s.sharing) || {};
    const earnedAll = num(sh.earnedTotal);
    setText(r.earned, earnedAll > 0 ? `Earned by sharing: ${short(num(sh.earnedToday))} today, ${short(earnedAll)} in all` : '');
    show(r.earned, earnedAll > 0);
    // Hub v14: what new accounts earn by sharing counts 24 hours later. Older engines do not send it.
    const held = num(u.heldCredits);
    setText(r.held, held > 0 ? `+${short(held)} credits on hold until ${when(u.heldUntil) || 'tomorrow'}. `
      + 'New accounts get what they earn by sharing 24 hours later.' : '');
    show(r.held, held > 0);
    const per = num(u.cashHourCredits) > 0 ? num(u.cashHourCredits) : 500;
    const progress = clamp(num(u.cashProgress), 0, per);
    setText(r.hours, fmt.hours(u.cashHours));
    setText(r.hoursText, `${Math.floor(progress)} of ${short(per)} credits to the next hour`);
    r.hoursFill.style.width = `${(progress / per) * 100}%`;
    // Minutes as someone's backup toward the next +0.25 Bonus hour (60 needed). Older engines do not send it.
    const backup = Number(u.backupMinutes);
    const hasBackup = Number.isFinite(backup) && backup > 0;
    setText(r.backupMinutes, hasBackup ? `Backup: ${Math.min(60, Math.floor(backup))} of 60 minutes` : '');
    show(r.backupMinutes, hasBackup);
    setText(r.trust, String(num(u.trust)));
    const by = u.trustByKind && typeof u.trustByKind === 'object' ? u.trustByKind : {};
    const key = Object.keys(KIND_LABEL).map((k) => num(by[k])).join('|');
    if (r.trustKinds.dataset.key !== key) {
      r.trustKinds.dataset.key = key;
      r.trustKinds.replaceChildren(...Object.keys(KIND_LABEL).map((k) => h('span', { class: 'trust-chip', data: { kind: k } },
        h('span', { class: 'muted', text: KIND_LABEL[k] }), h('strong', { class: 'num', text: String(num(by[k])) }))));
    }
    // Another account became current while the wallet was open (e.g. a Google sign-in finished): its own history.
    if (open.userId !== u.id) {
      open.userId = u.id;
      loadHistory();
    }
  }

  function when(at) {
    const t = new Date(at);
    return Number.isNaN(t.getTime()) ? '' : t.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  async function loadHistory() {
    if (!open) return;
    const me = open;
    const asked = me.userId;
    me.refs.history.replaceChildren(ui.skeleton(3, { avatar: false }));
    let res;
    try {
      res = await FC.call('wallet.history', {}, { quiet: true });
    } catch (e) {
      if (open === me && me.userId === asked) me.refs.history.replaceChildren(h('p', { class: 'muted', text: `Could not load: ${e.message}` }));
      return;
    }
    if (open !== me || me.userId !== asked) return;
    const rows = [];
    const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
    for (const l of list(res && res.ledger)) {
      const amount = num(l.amount);
      const isHours = l.unit === 'cash_hours' || l.currency === 'cash_hours';
      const value = isHours ? fmt.cashHours(Math.abs(amount)) : `${fmt.credits(Math.abs(amount))} credits`;
      // hub v14: earnings waiting 24 hours, or taken back before they counted
      const mark = l.hold === 'held' ? ' (on hold)' : l.hold === 'taken_back' ? ' (taken back)' : '';
      rows.push({
        at: l.at, text: `${reasonText(l.reason)}${mark}`, value: `${amount < 0 ? '-' : '+'}${value}`,
        tone: amount < 0 || l.hold === 'taken_back' ? 'out' : 'in', icon: isHours ? 'clock' : 'coin',
      });
    }
    for (const t of list(res && res.trust)) {
      const d = num(t.delta);
      rows.push({
        at: t.at, text: `${reasonText(t.reason)} (${KIND_LABEL[t.kind] || t.kind || 'Trust'})`, value: `${d > 0 ? '+' : ''}${d} Trust`,
        tone: d < 0 ? 'out' : 'in', icon: 'shield',
      });
    }
    rows.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
    me.refs.history.replaceChildren(...(rows.length
      ? rows.slice(0, 30).map((x) => h('div', { class: 'wallet-row', data: { tone: x.tone } },
        h('span', { class: 'wallet-row-icon', aria: { hidden: 'true' } }, FC.icon(x.icon, 16)),
        h('span', { class: 'wallet-row-text', text: x.text, title: x.text }),
        h('span', { class: 'wallet-row-when muted', text: when(x.at) }),
        h('span', { class: 'wallet-row-value num', text: x.value })))
      : [h('p', { class: 'muted wallet-empty', text: 'Nothing yet. When you rent or share, it shows up here.' })]));
  }

  FC.openWallet = function () {
    if (open) return open.d;
    if (!FC.state || !FC.state.user) return null;
    const { body, refs } = build();
    const d = FC.dialog({
      title: 'Wallet',
      body,
      className: 'dialog-wallet',
      actions: [{ label: 'Close', kind: 'soft', value: true, id: 'wallet-close' }],
    });
    open = { d, refs, userId: null };
    d.closed.then(() => {
      if (open && open.d === d) open = null;
    });
    paint(FC.state);
    return d;
  };

  FC.updateWallet = paint;
})();
