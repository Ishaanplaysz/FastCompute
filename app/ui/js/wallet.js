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
    left_backup: 'Left a backup job', left_backup_again: 'Left backup jobs again and again',
    mod_added: 'A moderator gave you credits', mod_removed: 'A moderator took credits',
  };
  // 120 instead of 120.00, 12.5 stays 12.50.
  const short = (v) => creditText(num(v)).replace(/\.00$/, '');
  const reasonText = (r) => REASON[r] || String(r || 'Other').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  // At most 2 decimals; only very small amounts show up to 4.
  const creditText = (v) => (v && Math.abs(v) < 0.01 ? Math.max(0.0001, Math.abs(v)).toLocaleString('en-US', { maximumFractionDigits: 4 }) : fmt.credits(Math.abs(v)));

  // Renting is booked every minute. Here it is one line per rental and day, with exact sums (added in whole
  // millionths). Lines without a rental id stay single. cut: older lines are missing, so the oldest one says "the last".
  FC.creditRows = function (ledger, { rentals = [], hosting = [], cut = false } = {}) {
    const groups = new Map();
    ledger.forEach((l, i) => {
      const hours = l.unit === 'cash_hours' || l.currency === 'cash_hours';
      const micro = Math.round(num(l.amount) * 1e6);
      const at = Date.parse(l.at) || 0;
      const key = l.rentalId ? JSON.stringify([l.rentalId, new Date(at).toDateString(), l.reason, hours, l.hold || '', micro < 0]) : i;
      const g = groups.get(key) || { l, hours, micro: 0, count: 0, first: at, last: at };
      groups.set(key, g);
      g.micro += micro;
      g.count++;
      g.first = Math.min(g.first, at);
      g.last = Math.max(g.last, at);
    });
    const oldest = Math.min(...ledger.map((l) => Date.parse(l.at) || 0));
    return [...groups.values()].map(({ l, hours, micro, count, first, last }) => {
      const mine = l.rentalId && (rentals.find((r) => r.id === l.rentalId) || hosting.find((r) => r.id === l.rentalId));
      const kind = l.kind || mine?.kind;
      const who = l.name || mine?.hostName || mine?.host || mine?.renter || '';
      const thing = l.reason === 'rent' ? { minipc: ' a PC', gpu: ' a GPU', storage: ' storage' }[kind] || '' : '';
      const from = who ? (l.reason === 'rent' ? ` from ${who}` : ` · ${who}`) : '';
      // Only a PC is booked every minute.
      const minutes = kind === 'minipc' && count > 1 ? Math.round((last - first) / 60000 / (count - 1) * count) : 0;
      const time = minutes ? ` · ${cut && first === oldest ? 'the last ' : ''}${fmt.plural(minutes, 'minute', 'minutes')}` : '';
      // hub v14: earnings waiting 24 hours, or taken back before they counted
      const mark = l.hold === 'held' ? ' (on hold)' : l.hold === 'taken_back' ? ' (taken back)' : '';
      const amount = micro / 1e6;
      return {
        at: new Date(last).toISOString(), text: `${reasonText(l.reason)}${thing}${from}${time}${mark}`,
        value: `${amount < 0 ? '-' : '+'}${hours ? fmt.cashHours(Math.abs(amount)) : `${creditText(amount)} credits`}`,
        tone: amount < 0 || l.hold === 'taken_back' ? 'out' : 'in', icon: hours ? 'clock' : 'coin',
      };
    });
  };
  // Lost points for leaving a backup job read the same whatever the hub calls them.
  const trustText = (r, delta) => REASON[r] || (delta < 0 && /backup/i.test(String(r))
    ? (delta <= -FC.BACKUP.leaveAgain ? REASON.left_backup_again : REASON.left_backup) : reasonText(r));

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

  function editLimits() {
    const u = FC.state.user;
    const warning = ui.creditField('wallet-warning', 'Warn me at (credits)', u.warningCredits);
    const limit = ui.creditField('wallet-limit', 'Credits I can spend from now', null);
    const capped = u.walletLimit != null;
    const action = ui.select({
      id: 'wallet-limit-action', label: 'Wallet spending limit', value: 'keep',
      options: [
        { value: 'keep', label: capped ? 'Keep my remaining limit' : 'Warning only' },
        { value: 'start', label: capped ? 'Replace with a new limit' : 'Start a Wallet limit' },
        ...(capped ? [{ value: 'remove', label: 'Remove limit (warning only)' }] : []),
      ],
      onChange: (value) => {
        show(limit.el, value === 'start');
        if (value === 'start') limit.input.focus();
      },
    });
    show(limit.el, false);
    FC.dialog({
      title: 'Warnings and spending',
      className: 'dialog-small',
      initialFocus: warning.input,
      body: h('div', { class: 'form' },
        warning.el,
        h('p', { class: 'dialog-note', text: 'A warning only tells you when your balance is low.' }),
        h('label', { class: 'field-label', htmlFor: 'wallet-limit-action', text: 'Wallet spending limit' }),
        action.el, limit.el,
        h('p', { class: 'dialog-note', text: 'A limit covers all credit rentals, including storage renewals. At zero, PCs and GPUs stop. Paid storage lasts for the time you bought. Bonus hours are separate.' }),
        h('p', { class: 'dialog-note', text: 'Use 1 to 1,000,000 whole credits. A new limit starts fresh. Earning credits does not refill it.' })),
      actions: [
        { label: 'Cancel', kind: 'soft', value: false },
        { label: 'Save', kind: 'primary', id: 'wallet-save', onClick: async (btn) => {
          const change = action.select.value;
          if (!warning.input.reportValidity() || (change === 'start' && !limit.input.reportValidity())) return false;
          if (FC.state.user?.id !== u.id) {
            FC.toast('warn', 'Your account changed. Open Wallet again.');
            return false;
          }
          await ui.busy(btn, () => FC.call('wallet.setLimits', {
            warningCredits: warning.input.valueAsNumber, action: change,
            ...(change === 'start' ? { limitCredits: limit.input.valueAsNumber } : {}),
          }), 'Saving…');
          FC.toast('success', 'Wallet settings saved.');
          return true;
        } },
      ],
    });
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

    refs.limitText = h('p', { class: 'wallet-line', id: 'wallet-limit-text' });
    refs.limits = block('wallet-limits', 'Warnings and spending', 'wallet', refs.limitText,
      ui.button('Change settings', { kind: 'soft', size: 'sm', id: 'wallet-edit-limits', onClick: editLimits }));

    const shareBtn = ui.button('Share your PC', { kind: 'soft', size: 'sm', id: 'wallet-share' });
    shareBtn.addEventListener('click', () => {
      if (open) open.d.close(true);
      FC.goTab('rent', { view: 'share-pc' });
    });
    const earn = block('wallet-earn-block', 'How to get more credits', 'sparkle',
      h('div', { class: 'wallet-earn' },
        earnWay('wallet-earn-share', 'share', 'Share your PC', 'People pay you credits when they use it.', shareBtn),
        earnWay('wallet-phone-note', 'phone', 'Watch ads in the phone app', '50 credits per approved ad. At least 5 minutes apart. Daily limits apply.')));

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

    refs.week = h('div', { class: 'wallet-week', id: 'wallet-week' });
    refs.weekBlock = block('wallet-week-block', 'Sharing earnings', 'activity', refs.week);
    refs.weekBlock.hidden = true;
    const body = h('div', { class: 'wallet' }, balance, refs.limits, h('div', { class: 'wallet-pair' }, hours, trust), refs.weekBlock, earn, history);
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
    show(r.limits, u.warningCredits != null && s.hub.version >= 16);
    setText(r.limitText, `${u.lowCredits ? 'Low balance. ' : ''}Warn at ${short(u.warningCredits)} credits.`
      + (fmt.walletLeft(u) || ' Warning only. No Wallet limit.'));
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
    const weekFor = s.hub.version >= 16 ? u.id : null;
    if (open.weekFor !== weekFor) {
      open.weekFor = weekFor;
      show(r.weekBlock, !!weekFor);
      if (weekFor) loadWeek(open, weekFor);
    }
  }

  async function loadWeek(me, userId) {
    const week = me.refs.week;
    week.replaceChildren(ui.skeleton(3, { avatar: false }));
    let days;
    try {
      days = await FC.call('wallet.earnings', {}, { quiet: true });
    } catch (e) {
      if (open === me && me.weekFor === userId) setText(week, `Could not load earnings: ${e.message}`);
      return;
    }
    if (open !== me || me.weekFor !== userId) return;
    const max = Math.max(...days.map((d) => d.credits));
    if (!max) {
      setText(week, 'No credits earned from sharing in the last 7 days.');
      return;
    }
    const total = days.reduce((sum, d) => sum + d.credits, 0);
    const date = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    week.replaceChildren(
      h('p', { class: 'wallet-line' }, h('strong', { class: 'num', text: `${short(total)} credits` }), ' in 7 days (UTC), including credits on hold.'),
      ...days.map(({ day, credits }) => {
        const fill = h('span', { class: 'progress-fill' });
        fill.style.width = `${credits / max * 100}%`;
        return h('div', { class: 'wallet-day' },
          h('time', { dateTime: day, text: date.format(new Date(day)) }),
          h('span', { class: 'progress', aria: { hidden: 'true' } }, fill),
          h('span', { class: 'num', text: short(credits) }));
      }));
  }

  function when(at) {
    const t = new Date(at);
    return Number.isNaN(t.getTime()) ? '' : t.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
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
    const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
    const ledger = list(res && res.ledger);
    const rows = FC.creditRows(ledger, {
      rentals: FC.state.rentals, hosting: FC.state.hosting, cut: typeof res?.more === 'boolean' ? res.more : ledger.length >= 30,
    });
    for (const t of list(res && res.trust)) {
      const d = num(t.delta);
      rows.push({
        at: t.at, text: `${trustText(t.reason, d)} (${KIND_LABEL[t.kind] || t.kind || 'Trust'})`, value: `${d > 0 ? '+' : ''}${d} Trust`,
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

  let lastWarning = null;
  FC.updateWallet = function (s) {
    const u = s.user;
    const notice = u?.walletLeft === 0 ? 'limit' : u?.lowCredits ? 'low' : null;
    const key = notice && `${u.id}:${notice}`;
    if (key && key !== lastWarning) {
      FC.toast('warn', notice === 'limit' ? 'Wallet limit reached. Open Wallet to change it.'
        : `Low balance: ${fmt.credits(u.credits)} credits left. Open Wallet for details.`);
    }
    lastWarning = key;
    paint(s);
  };
})();
