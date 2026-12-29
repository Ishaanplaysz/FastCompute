'use strict';
// The page "Mod" (only the owner and the mods have it) and the MOD badge. A mod sees only the buttons for the rights in
// state.user.rights. That is just for the eyes: the hub checks every action again and writes it down (engine/mods.js).
(function () {
  const { h, ui, fmt, show, setText } = FC;
  FC.tabs = FC.tabs || {};

  const RIGHTS = [
    { id: 'ban', label: 'Ban people' },
    { id: 'stop_rental', label: 'Stop rents' },
    { id: 'stop_share', label: 'Stop shares' },
    { id: 'add_credits', label: 'Give credits' },
    { id: 'remove_credits', label: 'Take credits' },
  ];
  const KINDS = {
    minipc: { icon: 'desktop', label: 'PC' },
    gpu: { icon: 'gpu', label: 'Graphics card' },
    storage: { icon: 'storage', label: 'Storage' },
  };
  const RENTAL_STATE = { requested: 'Waiting for a yes', pending: 'Waiting', starting: 'Starting', active: 'Running', failover: 'Moving to another PC' };
  const SHARE_STATE = { on: ['On', 'green'], off: ['Off', 'grey'], stopped: ['Stopped by a mod', 'amber'] };
  const amount = (n) => `${Number(n).toLocaleString('en-US')} ${Number(n) === 1 ? 'credit' : 'credits'}`;

  // ---------------------------------------------------------------- the badge

  // "MOD" next to a name, gold for the owner. set(role): 'owner', 'mod', or nothing.
  FC.modBadge = function (role) {
    const el = h('span', { class: 'mod-badge', text: 'MOD' });
    const set = (r) => {
      const on = r === 'owner' || r === 'mod';
      show(el, on);
      if (!on || el.dataset.role === r) return;
      el.dataset.role = r;
      el.title = r === 'owner' ? 'Owner of FastCompute' : 'FastCompute mod';
    };
    set(role);
    return { el, set };
  };

  // ---------------------------------------------------------------- the page

  let els = null;
  let me = { id: null, role: null, rights: [] };
  let people = null; // the last answer: null = nothing looked up yet
  let person = null; // the one on the card
  let look = 0; // only the newest search may paint
  let seen = ''; // who I am and what I may do, as painted

  const may = (right) => me.rights.includes(right);

  function mount(panel) {
    const input = h('input', { class: 'text-input', type: 'text', id: 'mods-who', autocomplete: 'off', spellcheck: false, maxLength: 100, placeholder: 'Name or ID' });
    const find = ui.button('Find', { kind: 'primary', icon: 'search', id: 'mods-find' });
    const form = h('form', { class: 'mods-search', id: 'mods-search', role: 'search' },
      h('label', { class: 'sr-only', htmlFor: 'mods-who', text: 'Name or ID of the person' }), input, find);
    const go = () => search(input.value.trim());
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      go();
    });
    find.addEventListener('click', go);
    const result = h('div', { class: 'mods-result', id: 'mods-result', aria: { live: 'polite' } });
    const team = ui.card({ icon: 'user', title: 'Mods', sub: 'These people can use this page.', id: 'mods-team', className: 'mods-list-card' });
    const log = ui.card({ icon: 'list', title: 'What happened', id: 'mods-log', className: 'mods-list-card' });
    panel.append(form, result, team.el, log.el);
    els = { input, find, result, team, log };
  }

  function update(s) {
    const u = s.user;
    const now = JSON.stringify(u && u.role ? [u.id, u.role, u.rights] : null);
    if (now === seen) return;
    const other = !u || u.id !== me.id;
    seen = now;
    me = u && u.role ? { id: u.id, role: u.role, rights: Array.isArray(u.rights) ? u.rights : [] } : { id: null, role: null, rights: [] };
    if (other || !me.role) {
      // Nothing about other people stays for the next account.
      look++;
      people = person = null;
      els.input.value = '';
      els.team.body.replaceChildren();
      els.log.body.replaceChildren();
    }
    show(els.team.el, me.role === 'owner');
    paintResult();
    if (me.role && FC.currentTab() === 'mods') loadOverview();
  }

  function onShow() {
    loadOverview();
    els.input.focus();
  }

  async function search(who) {
    if (!who) {
      els.input.focus();
      return;
    }
    const mine = ++look;
    await ui.busy(els.find, async () => {
      els.result.replaceChildren(ui.skeleton(1, { label: 'Looking…' }));
      try {
        const r = await FC.call('mods.find', { who }, { quiet: true });
        if (mine !== look) return;
        people = r.users;
        person = people.length === 1 ? people[0] : null;
        paintResult();
      } catch (e) {
        if (mine !== look) return;
        people = person = null;
        els.result.replaceChildren(h('p', { class: 'mods-message', id: 'mods-error', role: 'alert', text: e.message }));
      }
    });
  }

  // After an action: the same person again, as the hub sees them now.
  async function refresh(id) {
    loadOverview();
    if (!people || !people.some((u) => u.id === id)) return;
    const mine = ++look;
    try {
      const r = await FC.call('mods.find', { who: id }, { quiet: true });
      if (mine !== look) return;
      const fresh = r.users.find((u) => u.id === id);
      if (!fresh) return;
      people = people.map((u) => (u.id === id ? fresh : u));
      if (person && person.id === id) person = fresh;
      paintResult();
    } catch (_) {
      // The action itself worked. "Find" shows the newest.
    }
  }

  const face = (u, big) => h('img', { class: big ? 'mods-face is-big' : 'mods-face', src: FC.avatarSrc(u), alt: '' });
  const nameOf = (u) => u.name || 'No name';
  const nameLine = (u, el) => h(el, { class: 'mods-name' }, h('span', { class: 'mods-name-text', text: nameOf(u), title: nameOf(u) }), FC.modBadge(u.role).el);

  function paintResult() {
    const hadFocus = els.result.contains(document.activeElement);
    if (!people) els.result.replaceChildren();
    else if (person) els.result.replaceChildren(personCard(person));
    else if (people.length) els.result.replaceChildren(pickList());
    else els.result.replaceChildren(ui.empty({ icon: 'search', title: 'Nobody found', text: 'Check the name, or paste the whole ID.', className: 'empty-small' }));
    if (hadFocus) (els.result.querySelector('button') || els.input).focus();
  }

  function pickList() {
    const card = ui.card({ icon: 'user', title: 'Who do you mean?', id: 'mods-people', className: 'mods-list-card' });
    for (const u of people) {
      // Two people can have the same name: the start of the ID tells them apart.
      const twin = people.some((x) => x !== u && nameOf(x) === nameOf(u));
      const row = h('button', { class: 'list-row mods-pick', type: 'button', data: { id: u.id } },
        face(u), h('span', { class: 'list-row-texts' }, nameLine(u, 'span'), twin ? h('span', { class: 'mods-id', text: `ID ${u.id.slice(0, 8)}…` }) : null),
        u.banned ? tag('Banned', 'red') : null,
        h('span', { class: 'mods-go', aria: { hidden: 'true' } }, FC.icon('chevron', 12)));
      row.addEventListener('click', () => {
        person = u;
        paintResult();
      });
      card.body.appendChild(row);
    }
    return card.el;
  }

  function tag(label, tone) {
    const b = ui.badge();
    b.set(label, tone);
    return b.el;
  }

  // Why nobody (or not this mod) can do something to this person, like the hub says it. '' = go ahead.
  function handsOff(u) {
    if (u.id === me.id) return 'This is you.';
    if (u.role === 'owner') return 'This is the owner. Nobody can change anything here.';
    if (u.role === 'mod' && me.role !== 'owner') return 'This is a mod. Only the owner can change something here.';
    return '';
  }

  function personCard(u) {
    const note = handsOff(u);
    const can = (right) => !note && may(right);
    const button = (label, action, kind, icon, onClick) => ui.button(label, { kind, icon, size: 'sm', data: { action }, onClick });
    const buttons = [
      can('ban') && u.banned && button('Unban', 'unban', 'soft', 'check', () => askUnban(u)),
      can('ban') && !u.banned && button('Ban', 'ban', 'danger-solid', 'x-circle', () => askBan(u)),
      can('add_credits') && button('Give credits', 'add_credits', 'soft', 'plus', () => askCredits(u, true)),
      can('remove_credits') && button('Take credits', 'remove_credits', 'soft', 'coin', () => askCredits(u, false)),
      !note && me.role === 'owner' && (u.role || !u.banned) && button(u.role ? 'Mod rights' : 'Make mod', 'set_rights', 'soft', 'shield', () => askRights(u)),
    ].filter(Boolean);
    const back = people.length > 1
      ? h('button', { class: 'link-btn mods-back', type: 'button', id: 'mods-back', text: 'Show all people found' }) : null;
    if (back) {
      back.addEventListener('click', () => {
        person = null;
        paintResult();
      });
    }
    return h('section', { class: 'card mods-person', id: 'mods-person', data: { id: u.id } },
      h('div', { class: 'mods-person-head' },
        face(u, true),
        h('div', { class: 'mods-person-texts' }, nameLine(u, 'h2'),
          u.credits === null ? null : h('p', { class: 'mods-credits', text: `${fmt.credits(u.credits)} credits` })),
        u.banned ? tag('Banned', 'red') : null),
      u.banned && u.banReason ? h('p', { class: 'mods-why', text: `Why: ${u.banReason}` }) : null,
      note ? h('p', { class: 'mods-none', id: 'mods-hands-off', text: note }) : null,
      buttons.length ? h('div', { class: 'mods-buttons' }, ...buttons) : null,
      things('Rents', u.rentals, 'No rents right now.', (r) => ({
        text: [r.side === 'host' ? 'Somebody rents this from them' : 'They rent this', RENTAL_STATE[r.state]].filter(Boolean).join(' · '),
        stop: can('stop_rental') ? button('Stop rent', 'stop_rental', 'soft', 'stop', () => askStop(u, r, false)) : null,
      })),
      things('Shares', u.shares, 'No shares.', (o) => ({
        badge: tag(...(SHARE_STATE[o.state] || SHARE_STATE.off)),
        stop: can('stop_share') && o.state === 'on' ? button('Stop share', 'stop_share', 'soft', 'stop', () => askStop(u, o, true)) : null,
      })),
      back);
  }

  const titleOf = (x) => x.title || (KINDS[x.kind] || KINDS.minipc).label;

  function things(title, list, none, more) {
    return h('div', { class: 'mods-things' },
      h('h3', { class: 'mods-things-title', text: title }),
      list.length
        ? h('div', { class: 'mods-rows' }, ...list.map((x) => {
          const { text, badge, stop } = more(x);
          return h('div', { class: 'mods-row', data: { id: x.id } },
            h('span', { class: 'mods-row-icon', aria: { hidden: 'true' } }, FC.icon((KINDS[x.kind] || KINDS.minipc).icon)),
            h('div', { class: 'mods-row-texts' }, h('div', { class: 'mods-row-title', text: titleOf(x), title: titleOf(x) }), text ? h('div', { class: 'mods-row-sub', text }) : null),
            badge || null, stop);
        }))
        : h('p', { class: 'mods-none', text: none }));
  }

  // ---------------------------------------------------------------- one question before each action

  // work(reason) sends it. When it fails the window stays as it is, so pressing the button again is the same click
  // (engine/mods.js) and never counts twice.
  function ask({ id, title, text, yes, danger, field, needsReason = false, work, done }) {
    const reason = h('input', { class: 'text-input', type: 'text', id: 'mods-reason', autocomplete: 'off', maxLength: 200, required: needsReason,
      placeholder: needsReason ? 'They will see this' : 'You can leave this empty' });
    reason.addEventListener('invalid', () => reason.setCustomValidity('Please write why. They will see it.'));
    reason.addEventListener('input', () => reason.setCustomValidity(''));
    const wrong = h('p', { class: 'mods-message', id: 'mods-ask-error', role: 'alert', hidden: true });
    const d = FC.dialog({
      title,
      className: 'dialog-small mods-ask',
      body: h('div', { class: 'form' }, text ? h('p', { class: 'dialog-text', text }) : null, field ? field.el : null,
        h('label', { class: 'field-label', htmlFor: 'mods-reason', text: 'Why?' }), reason, wrong),
      initialFocus: field ? field.input : reason,
      actions: [
        { label: 'Cancel', kind: 'ghost', id: 'mods-ask-no' },
        { label: yes, kind: danger ? 'danger-solid' : 'primary', id: 'mods-ask-yes', onClick: (btn) => ui.busy(btn, async () => {
          reason.value = reason.value.trim();
          if ((field && !field.input.reportValidity()) || !reason.reportValidity()) return false;
          show(wrong, false);
          try {
            await work(reason.value);
          } catch (e) {
            setText(wrong, e.message);
            show(wrong, true);
            return false;
          }
          FC.toast('success', done());
          refresh(id);
          return true;
        }) },
      ],
    });
    d.el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
      e.preventDefault();
      d.el.querySelector('#mods-ask-yes').click();
    });
  }

  const act = (action, u, more) => (reason) => FC.call('mods.act', { action, userId: u.id, reason, ...(more ? more() : {}) }, { quiet: true });

  function askBan(u) {
    ask({
      id: u.id, title: `Ban ${nameOf(u)}?`, text: `${nameOf(u)} can't use FastCompute any more. All their rents and shares stop now.`,
      yes: 'Ban', danger: true, needsReason: true, work: act('ban', u), done: () => `${nameOf(u)} is banned.`,
    });
  }

  function askUnban(u) {
    ask({ id: u.id, title: `Unban ${nameOf(u)}?`, text: `${nameOf(u)} can use FastCompute again.`, yes: 'Unban', work: act('unban', u), done: () => `${nameOf(u)} is not banned any more.` });
  }

  function askCredits(u, give) {
    const field = ui.creditField('mods-credits', 'How many credits?', '');
    ask({
      id: u.id, title: give ? `Give credits to ${nameOf(u)}?` : `Take credits from ${nameOf(u)}?`, field, yes: give ? 'Give' : 'Take', danger: !give,
      work: act(give ? 'add_credits' : 'remove_credits', u, () => ({ credits: field.input.valueAsNumber })),
      done: () => (give ? `${nameOf(u)} got ${amount(field.input.valueAsNumber)}.` : `${amount(field.input.valueAsNumber)} taken from ${nameOf(u)}.`),
    });
  }

  function askStop(u, x, share) {
    ask({
      id: u.id, title: share ? 'Stop this share?' : 'Stop this rent?', yes: share ? 'Stop share' : 'Stop rent', danger: true,
      text: share ? `Nobody new can rent it: ${titleOf(x)}. ${nameOf(u)} can turn it on again.` : `It ends now: ${titleOf(x)}.`,
      work: act(share ? 'stop_share' : 'stop_rental', u, () => (share ? { offerId: x.id } : { rentalId: x.id })),
      done: () => (share ? 'The share is stopped.' : 'The rent is stopped.'),
    });
  }

  // The owner picks what a mod may do, one switch for each right. All off: not a mod.
  function askRights(u) {
    const wrong = h('p', { class: 'mods-message', id: 'mods-ask-error', role: 'alert', hidden: true });
    const switches = RIGHTS.map((r) => {
      const t = ui.toggle({ label: r.label, id: `mods-right-${r.id}` });
      t.set(u.rights.includes(r.id));
      return { id: r.id, t };
    });
    const was = !!u.role;
    FC.dialog({
      title: was ? `What may ${nameOf(u)} do?` : `Make ${nameOf(u)} a mod?`,
      className: 'dialog-small mods-ask',
      body: h('div', { class: 'form' },
        h('p', { class: 'dialog-text', text: was ? 'Turn everything off and they are not a mod any more.' : 'Turn on what they may do.' }),
        h('div', { class: 'mods-switches', on: { click: () => show(wrong, false) } }, ...switches.map((s) => s.t.el)), wrong),
      actions: [
        { label: 'Cancel', kind: 'ghost', id: 'mods-ask-no' },
        { label: was ? 'Save' : 'Make mod', kind: 'primary', id: 'mods-ask-yes', onClick: (btn) => ui.busy(btn, async () => {
          const rights = switches.filter((s) => s.t.get()).map((s) => s.id);
          const say = (text) => {
            setText(wrong, text);
            show(wrong, true);
            return false;
          };
          if (!rights.length && !was) return say('Turn on at least one switch.');
          show(wrong, false);
          try {
            await FC.call('mods.setRights', { userId: u.id, rights }, { quiet: true });
          } catch (e) {
            return say(e.message);
          }
          FC.toast('success', !rights.length ? `${nameOf(u)} is not a mod any more.` : was ? 'Saved.' : `${nameOf(u)} is a mod now.`);
          refresh(u.id);
          return true;
        }) },
      ],
    });
  }

  // ---------------------------------------------------------------- the mods and what happened

  let overviewRun = 0;
  async function loadOverview() {
    if (!me.role) return;
    const mine = ++overviewRun;
    const { id } = me;
    try {
      const o = await FC.call('mods.overview', {}, { quiet: true });
      if (mine === overviewRun && id === me.id) paintOverview(o);
    } catch (e) {
      if (mine !== overviewRun || id !== me.id) return;
      for (const card of [els.team, els.log]) card.body.replaceChildren(h('p', { class: 'mods-none', text: e.message }));
    }
  }

  function sentence(l) {
    const who = l.actorName || 'A mod';
    const whom = l.targetName || 'somebody';
    const credits = l.credits === null ? 'credits' : amount(l.credits);
    switch (l.action) {
      case 'ban': return `${who} banned ${whom}`;
      case 'unban': return `${who} unbanned ${whom}`;
      case 'stop_rental': return `${who} stopped a rent of ${whom}`;
      case 'stop_share': return `${who} stopped a share of ${whom}`;
      case 'add_credits': return `${who} gave ${credits} to ${whom}`;
      case 'remove_credits': return `${who} took ${credits} from ${whom}`;
      case 'set_owner': return `${whom} is the owner now`;
      case 'set_rights': return l.rights && !l.rights.length ? `${who} ended the mod job of ${whom}` : `${who} chose what ${whom} may do as a mod`;
      default: return `${who} changed something for ${whom}`;
    }
  }

  const SHORT_LOG = 10;

  function paintOverview({ mods, log }, all) {
    els.team.body.replaceChildren(...(mods.length ? mods.map((m) => {
      const words = RIGHTS.filter((r) => m.rights.includes(r.id)).map((r) => r.label);
      const change = ui.button('Change', { kind: 'soft', size: 'sm', data: { action: 'change' } });
      const u = { ...m, role: 'mod' };
      change.addEventListener('click', () => askRights(u));
      return h('div', { class: 'list-row', data: { id: m.id } }, face(u),
        h('div', { class: 'list-row-texts' }, nameLine(u, 'div'), h('div', { class: 'mods-row-sub', text: words.join(', ') })), change);
    }) : [h('p', { class: 'mods-none', text: 'No mods yet. Find a person and press "Make mod".' })]));
    const lines = (all ? log : log.slice(0, SHORT_LOG)).map((l) => h('div', { class: 'list-row' },
      h('div', { class: 'list-row-texts' },
        h('div', { class: 'mods-log-text', text: sentence(l) }),
        h('div', { class: 'mods-row-sub', text: [`${fmt.date(l.at)} at ${fmt.time(l.at)}`, l.reason].filter(Boolean).join(' · ') }))));
    if (!lines.length) lines.push(h('p', { class: 'mods-none', text: 'Nothing yet.' }));
    if (!all && log.length > SHORT_LOG) {
      const more = h('button', { class: 'link-btn mods-more', type: 'button', id: 'mods-more', text: 'Show more' });
      more.addEventListener('click', () => paintOverview({ mods, log }, true));
      lines.push(more);
    }
    els.log.body.replaceChildren(...lines);
  }

  FC.tabs.mods = { mount, update, onShow };
})();
