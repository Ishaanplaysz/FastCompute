'use strict';
// Sidebar brand + bottom (wallet, privacy, settings, account). Also the account flows: sign in (with
// "Continue as" rows for accounts saved on this PC), test login, add another account, switch account,
// remove a saved account and sign out.
(function () {
  const { h, setText, show, num, clamp, fmt, ui } = FC;
  const BLANK_AVATAR = 'assets/avatar-blank.svg';
  // Only raster data: URLs (the Google picture arrives as one). Never load remote images.
  const SAFE_AVATAR = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

  let els = null;
  let lastUserId; // undefined until the first state arrives
  let lastSignedInId = null;
  let pending = null; // { id, name, signedIn } while auth.switchAccount runs (and until the state shows it)
  let pendingAdd = false; // an "Add another account" sign-in is running
  let registerDialog = null;
  const accountListeners = new Set();

  FC.avatarSrc = function (user) {
    return user && typeof user.avatar === 'string' && SAFE_AVATAR.test(user.avatar) ? user.avatar : BLANK_AVATAR;
  };
  const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';
  const nameOf = (a) => String((a && a.name) || '').trim() || 'this account';

  // Called with the new user id (or null) whenever another account becomes current or the user signs out.
  FC.onAccount = function (fn) {
    accountListeners.add(fn);
    return () => accountListeners.delete(fn);
  };

  // Accounts saved on this PC that are not the signed-in one (most recently used first).
  function otherAccounts(s) {
    const me = s && s.user ? s.user.id : null;
    return ((s && s.accounts) || []).filter((a) => !a.current && a.id !== me);
  }

  // Leaving an account (switch, add another, sign out) stops its rentals from this PC; stored files stay.
  // The engine counts them in the current account's stopsRentals. '' when nothing stops (then no confirm).
  function stopsText(s, verb) {
    const me = ((s && s.accounts) || []).find((a) => a.current);
    const n = me ? Math.round(num(me.stopsRentals)) : 0;
    if (n < 1) return '';
    return `${verb} stops ${fmt.plural(n, 'rental', 'rentals')} you started on this PC. Your stored files stay.`;
  }

  function confirmStop(title, text, yes, okId, cancelId) {
    const d = FC.dialog({
      title,
      body: h('p', { class: 'dialog-text', id: 'stop-confirm-text', text }),
      className: 'dialog-small dialog-switch',
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: cancelId },
        { label: yes, kind: 'danger-solid', value: true, id: okId },
      ],
    });
    return d.closed.then((v) => v === true);
  }

  function navButton(id, icon, label, extra) {
    return h('button', { class: 'nav-item', type: 'button', id },
      h('span', { class: 'nav-icon' }, FC.icon(icon)),
      h('span', { class: 'nav-label', text: label }),
      extra || null);
  }

  function mount(root) {
    document.getElementById('sidebar-brand').append(
      h('img', { class: 'brand-logo', src: 'img/logo-mark-64.png', alt: 'FastCompute', width: 26, height: 26 }),
      h('span', { class: 'brand-name', text: 'FastCompute', aria: { hidden: 'true' } }),
    );
    if (FC.isMock) {
      document.getElementById('titlebar').append(h('span', { class: 'badge demo-chip', data: { tone: 'grey' }, text: 'Demo data', title: 'Pretend data for trying the screens' }));
    }

    const privacyState = h('span', { class: 'privacy-state' });
    const privacy = navButton('privacy-pill', 'shield', 'Private mode', privacyState);
    privacy.dataset.mode = 'off';
    privacy.addEventListener('click', () => FC.openSettings());
    const settingsBtn = navButton('btn-settings', 'gear', 'Settings');
    settingsBtn.addEventListener('click', () => FC.openSettings());
    const walletAmount = h('span', { class: 'wallet-amount', id: 'wallet-amount' });
    const walletBtn = navButton('btn-wallet', 'wallet', 'Wallet', walletAmount);
    walletBtn.addEventListener('click', () => {
      if (FC.requireAccount('Sign in to see your wallet.')) FC.openWallet();
    });

    const avatarImg = h('img', { class: 'avatar-img', src: BLANK_AVATAR, alt: '' });
    const accountName = h('span', { class: 'account-row-name' });
    const credits = h('span', { class: 'account-row-credits', id: 'credits-pill', hidden: true });
    const accountSub = h('span', { class: 'account-row-sub' });
    const avatar = h('button', { class: 'account-row', type: 'button', id: 'avatar-btn', aria: { label: 'Account', haspopup: 'dialog', expanded: 'false' } },
      avatarImg,
      h('span', { class: 'account-row-texts' }, accountName, credits, accountSub));
    avatar.addEventListener('click', () => {
      if (pending) return;
      if (FC.state && FC.state.user) toggleAccountMenu();
      else FC.showRegisterPrompt();
    });
    const registerBtn = ui.button('Sign in', { kind: 'soft', size: 'sm', id: 'btn-register' });
    registerBtn.addEventListener('click', () => FC.showRegisterPrompt());
    const testLogin = h('button', { class: 'link-btn', type: 'button', id: 'btn-test-login', text: 'Test login', hidden: true });
    testLogin.addEventListener('click', () => FC.openTestLogin());
    const signedOut = h('div', { class: 'signed-out', id: 'signed-out' }, registerBtn, testLogin);

    root.append(walletBtn, privacy, settingsBtn, h('div', { class: 'account' }, avatar, signedOut));

    // Covers the page while another account loads, so nothing from the old account can be clicked.
    const coverText = h('span', { class: 'switch-cover-text', id: 'switch-cover-text' });
    const cover = h('div', { class: 'switch-cover', id: 'switch-cover', role: 'status', aria: { live: 'polite' }, hidden: true },
      h('div', { class: 'switch-cover-box' }, h('span', { class: 'spinner', aria: { hidden: 'true' } }), coverText));
    document.querySelector('.main').appendChild(cover);

    els = { privacy, privacyState, avatar, avatarImg, accountName, accountSub, credits, signedOut, testLogin, walletAmount, cover, coverText };
  }

  function paintPrivacy(s) {
    const p = s.privacy;
    const tor = p.tor || {};
    let mode;
    let label;
    if (!p.privateMode || tor.state === 'off' || !tor.state) {
      mode = 'off';
      label = 'Off';
    } else if (tor.state === 'ready') {
      mode = 'ready';
      label = 'On';
    } else if (tor.state === 'error') {
      mode = 'error';
      label = 'Problem';
    } else {
      mode = 'starting';
      label = `${Math.round(clamp(num(tor.progress), 0, 100))}%`;
    }
    if (els.privacy.dataset.mode !== mode) els.privacy.dataset.mode = mode;
    setText(els.privacyState, label);
    const titles = {
      off: 'Private mode is off: faster response time',
      ready: 'Private mode is on. Your IP address is hidden.',
      starting: 'Turning on private mode…',
      error: 'Private mode has a problem',
    };
    const title = tor.message ? `${titles[mode]} ${tor.message}` : titles[mode];
    if (els.privacy.title !== title) els.privacy.title = title;
  }

  // What the app is busy with while accounts change, or null: our switch (pending), the engine's switching flag,
  // or an "Add another account" sign-in that is swapping the accounts right now (the user is briefly null).
  function switchTarget(s) {
    const signedIn = !!(s && s.user);
    if (pending) return { name: pending.name, text: pending.signedIn ? `Switching to ${pending.name}…` : `Signing in as ${pending.name}…` };
    const a = ((s && s.accounts) || []).find((x) => x.switching);
    if (a) return { name: nameOf(a), text: lastUserId ? `Switching to ${nameOf(a)}…` : `Signing in as ${nameOf(a)}…` };
    if (pendingAdd && !signedIn && lastUserId) return { name: 'your new account', text: 'Adding your new account…' };
    return null;
  }

  function paintSwitching(s) {
    const target = switchTarget(s);
    show(els.cover, !!target);
    document.body.classList.toggle('is-switching', !!target);
    if (target) setText(els.coverText, target.text);
    if (target) els.avatar.setAttribute('aria-busy', 'true');
    else els.avatar.removeAttribute('aria-busy');
    return target;
  }

  function update(s) {
    const user = s.user;
    // After a failed switch the engine goes back to the account from before: done once a user is back.
    if (pending && pending.failed && user) pending = null;
    noticeAccount(s);
    const target = paintSwitching(s);
    show(els.signedOut, !user && !target);
    show(els.credits, !!user && !target);
    show(els.testLogin, !user && !target && s.hub.mode === 'local');
    show(els.accountSub, !user || !!target);
    setText(els.accountName, user ? user.name || 'You' : target ? target.name : 'Not signed in');
    setText(els.accountSub, target ? 'Switching…' : user ? '' : 'Get 200 free credits');
    if (user) setText(els.credits, `${fmt.credits(user.credits)} credits`);
    const tip = user ? [user.name, user.email].filter(Boolean).join('\n') : '';
    if (els.avatar.title !== tip) els.avatar.title = tip;
    setText(els.walletAmount, user ? fmt.credits(user.credits) : '');
    if (FC.updateWallet) FC.updateWallet(s);
    if (FC.checkTerms) FC.checkTerms(s);
    if (FC.checkHostNeeded) FC.checkHostNeeded(s);
    if (FC.system) FC.system.update(s);
    const src = FC.avatarSrc(user);
    if (els.avatarImg.getAttribute('src') !== src) els.avatarImg.src = src;
    paintPrivacy(s);
  }

  // Toasts and clean-up when the signed-in account changes. A switch may pass through "signed out" for a
  // moment; that does not count while it is running.
  function noticeAccount(s) {
    const user = s.user;
    const id = user ? String(user.id || '') || 'me' : null;
    if (id === lastUserId) return;
    if (!id && switchTarget(s)) return;
    const first = lastUserId === undefined;
    lastUserId = id;
    if (first) {
      if (id) lastSignedInId = id;
      return;
    }
    FC.closePopover();
    if (id) {
      const name = firstName(user.name);
      if (pending && pending.id === id) FC.toast('success', pending.signedIn ? `Switched to ${user.name || name}.` : `Welcome back, ${name}.`);
      else if (pendingAdd) FC.toast('success', `Added ${name}. You can switch back any time.`);
      else if (lastSignedInId && lastSignedInId !== id) FC.toast('success', `Switched to ${user.name || name}.`);
      else FC.toast('success', `Welcome, ${name}. You're signed in.`);
      pending = null;
      pendingAdd = false;
      lastSignedInId = id;
      if (registerDialog) registerDialog.close(true);
    } else {
      lastSignedInId = null;
    }
    for (const fn of accountListeners) {
      try {
        fn(id);
      } catch (e) {
        console.error(e);
      }
    }
  }

  // ---------------------------------------------------------------- flows
  // Google sign-in runs in the browser, after the Terms (FC.askTerms). Pressing a Google button again while it runs
  // opens the same Google page again (the engine answers both calls together).
  let signingIn = null; // { call, terms } while a Google sign-in runs
  FC.startRegister = async function (btn, opts) {
    const first = !signingIn;
    let terms = signingIn ? signingIn.terms : null;
    if (first) {
      terms = await FC.askTerms();
      if (!terms) return;
      if (signingIn) terms = signingIn.terms;
    }
    const starting = !signingIn;
    if (opts && opts.add) pendingAdd = true;
    FC.toast('info', 'Finish signing in with Google in your browser.');
    const call = FC.call('auth.signInGoogle', { acceptTerms: terms }, { quiet: !starting });
    if (starting) signingIn = { call, terms };
    try {
      await ui.busy(btn, () => call, 'Waiting for Google…');
    } catch (_) {
      if (starting) pendingAdd = false; // toast already shown
    } finally {
      if (starting) signingIn = null;
    }
  };

  FC.googleButton = function (id, onClick) {
    const b = ui.button('Continue with Google', { kind: 'register', icon: 'google', id, block: true });
    b.addEventListener('click', () => onClick(b));
    return b;
  };

  // A row button runs work() with a spinner and a busy text; clicks while it runs do nothing.
  async function rowBusy(row, label, work) {
    if (row.classList.contains('is-busy')) return undefined;
    const textEl = row.querySelector('[data-busy-text]');
    const old = textEl ? textEl.textContent : '';
    row.classList.add('is-busy');
    row.disabled = true;
    row.setAttribute('aria-busy', 'true');
    if (textEl) textEl.textContent = label;
    try {
      return await work();
    } finally {
      row.classList.remove('is-busy');
      row.disabled = false;
      row.removeAttribute('aria-busy');
      if (textEl) textEl.textContent = old;
    }
  }

  // "Continue as <name>" rows for the accounts saved on this PC (sign-in dialog and the Home welcome card).
  FC.savedAccounts = function (id) {
    const el = h('div', { class: 'saved-accounts', id, role: 'group', aria: { label: 'Accounts on this PC' }, hidden: true });
    let key = '';
    return {
      el,
      set(accounts) {
        const list = (accounts || []).filter((a) => !a.current);
        const k = list.map((a) => [a.id, a.name, a.email, FC.avatarSrc(a).length].join('|')).join(',');
        show(el, list.length > 0);
        if (k === key) return;
        key = k;
        el.replaceChildren(...list.map(savedRow));
      },
    };
  };

  function savedRow(a) {
    const name = nameOf(a);
    const row = h('button', { class: 'saved-account-row', type: 'button', data: { id: a.id }, title: [a.name, a.email].filter(Boolean).join('\n') },
      h('img', { class: 'avatar-img', src: FC.avatarSrc(a), alt: '' }),
      h('span', { class: 'saved-account-texts' },
        h('span', { class: 'saved-account-name', text: `Continue as ${name}`, data: { busyText: '1' } }),
        a.email ? h('span', { class: 'saved-account-email', text: a.email }) : null),
      h('span', { class: 'saved-account-go', aria: { hidden: 'true' } }, FC.icon('chevron')));
    row.addEventListener('click', () => {
      rowBusy(row, `Signing in as ${name}…`, () => switchTo(a)).catch(() => {});
    });
    return row;
  }

  FC.showRegisterPrompt = function (reason) {
    if (FC.state && FC.state.user) return null;
    if (registerDialog) return registerDialog;
    const s = FC.state || {};
    const local = !!(s.hub && s.hub.mode === 'local');
    let d = null;
    const google = FC.googleButton('btn-prompt-register', (b) => {
      d.close(true);
      FC.startRegister(b);
    });
    const saved = FC.savedAccounts('prompt-saved-accounts');
    saved.set(s.accounts);
    const hasSaved = !saved.el.hidden;
    const body = h('div', { class: 'register-prompt' },
      h('img', { class: 'register-logo', src: 'img/logo-full.png', alt: 'FastCompute', width: 132, height: 90 }),
      h('p', { class: 'dialog-text', text: reason || 'Sign in to rent and share computer power.' }),
      saved.el,
      hasSaved ? h('div', { class: 'or-line', text: 'or' }) : null,
      google,
      h('p', { class: 'dialog-note', text: 'New accounts get 200 free credits.' }),
      local ? h('button', { class: 'link-btn', type: 'button', id: 'btn-prompt-test-login', text: 'Use a test login instead',
        on: { click: () => d.close('test') } }) : null);
    d = FC.dialog({
      title: 'Sign in to FastCompute',
      body,
      className: 'dialog-small dialog-register',
      initialFocus: hasSaved ? saved.el.querySelector('.saved-account-row') : google,
      actions: [{ label: 'Not now', kind: 'soft', value: false, id: 'btn-prompt-later' }],
    });
    registerDialog = d;
    d.closed.then((v) => {
      if (registerDialog === d) registerDialog = null;
      if (v === 'test') FC.openTestLogin();
    });
    return d;
  };

  // opts.add: add another account while signed in (the current one stays saved).
  FC.openTestLogin = function (opts) {
    const add = !!(opts && opts.add);
    const input = h('input', { class: 'text-input', type: 'text', id: 'test-login-name', maxLength: 40, placeholder: 'Your name', autocomplete: 'off' });
    input.spellcheck = false;
    const error = h('div', { class: 'field-error', hidden: true });
    const body = h('div', { class: 'form' },
      h('label', { class: 'field-label', htmlFor: 'test-login-name', text: 'Name' }),
      input,
      error,
      h('p', { class: 'dialog-note', text: 'Only works with the local test hub. No Google account needed.' }));
    const submit = async (btn) => {
      const name = input.value.trim();
      if (!name) {
        error.textContent = 'Please type a name.';
        error.hidden = false;
        input.focus();
        return false;
      }
      // The Terms first (the name dialog stays open if they are not agreed to).
      const terms = await FC.askTerms();
      if (!terms) return false;
      if (add) pendingAdd = true;
      try {
        await ui.busy(btn, () => FC.call('auth.signInDev', { name, acceptTerms: terms }), 'Signing in…');
        return true;
      } catch (_) {
        pendingAdd = false;
        return false;
      }
    };
    const d = FC.dialog({
      title: add ? 'Add a test account' : 'Test login',
      body,
      className: 'dialog-small',
      initialFocus: input,
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'btn-test-login-cancel' },
        { label: add ? 'Add account' : 'Sign in', kind: 'primary', value: true, id: 'btn-test-login-go', onClick: submit },
      ],
    });
    input.addEventListener('input', () => {
      error.hidden = true;
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const go = d.el.querySelector('#btn-test-login-go');
        if (go) go.click();
      }
    });
    return d;
  };

  // Add another account: Google (and the test login with the local hub). The new account becomes current.
  FC.openAddAccount = async function () {
    FC.closePopover();
    const s = FC.state;
    if (!s || !s.user) return FC.showRegisterPrompt();
    const stops = stopsText(s, 'Switching');
    if (stops && !(await confirmStop('Add another account?', stops, 'Stop and switch', 'btn-switch-confirm', 'btn-switch-cancel'))) return null;
    const local = s.hub.mode === 'local';
    let d = null;
    const google = FC.googleButton('btn-add-account-google', (b) => {
      d.close(true);
      FC.startRegister(b, { add: true });
    });
    const body = h('div', { class: 'register-prompt' },
      h('p', { class: 'dialog-text', text: `Sign in with another account. ${nameOf(s.user)} stays saved on this PC, so you can switch back any time.` }),
      google,
      h('p', { class: 'dialog-note', text: 'New accounts get 200 free credits.' }),
      local ? h('button', { class: 'link-btn', type: 'button', id: 'btn-add-account-test', text: 'Use a test login instead',
        on: { click: () => d.close('test') } }) : null);
    d = FC.dialog({
      title: 'Add another account',
      body,
      className: 'dialog-small dialog-add-account',
      initialFocus: google,
      actions: [{ label: 'Cancel', kind: 'soft', value: false, id: 'btn-add-account-cancel' }],
    });
    d.closed.then((v) => {
      if (v === 'test') FC.openTestLogin({ add: true });
    });
    return d;
  };

  // Switches to a saved account (also "Continue as" while signed out). Returns true when it worked.
  // opts.confirm false: no "stops N rentals" question (the blocked notice covers every dialog).
  async function switchTo(a, opts) {
    if (!a || pending) return false;
    const s = FC.state || {};
    const signedIn = !!s.user;
    if (signedIn && s.user.id === a.id) return true;
    FC.closePopover();
    const stops = signedIn && !(opts && opts.confirm === false) ? stopsText(s, 'Switching') : '';
    if (stops && !(await confirmStop(`Switch to ${nameOf(a)}?`, stops, 'Stop and switch', 'btn-switch-confirm', 'btn-switch-cancel'))) return false;
    if (pending) return false;
    const me = { id: a.id, name: nameOf(a), signedIn };
    pending = me;
    paintSwitching(FC.state);
    try {
      await FC.call('auth.switchAccount', { id: a.id });
    } catch (_) {
      // Toast already shown. When we were signed in, the engine goes back to that account by itself: keep the
      // cover until it is back (or a few seconds pass) so the page does not flash "signed out".
      if (pending === me) {
        if (signedIn && !(FC.state && FC.state.user)) {
          me.failed = true;
          setTimeout(() => {
            if (pending !== me) return;
            pending = null;
            if (FC.state) update(FC.state);
          }, 4000);
        } else pending = null;
      }
      if (FC.state) update(FC.state);
      return false;
    }
    // Keep the cover until the new account's state arrives (or a few seconds pass).
    setTimeout(() => {
      if (pending !== me) return;
      pending = null;
      if (FC.state) update(FC.state);
    }, 4000);
    if (FC.state && FC.state.user && FC.state.user.id === a.id) update(FC.state);
    return true;
  }
  FC.switchAccount = switchTo;

  async function forget(a) {
    FC.closePopover();
    const name = nameOf(a);
    const ok = await FC.confirm({ title: 'Remove this account?', text: `Remove ${name} from this PC? You can sign in again any time.`, yes: 'Remove', danger: true });
    if (!ok) return;
    try {
      await FC.call('auth.forgetAccount', { id: a.id });
      FC.toast('success', `${name} was removed from this PC.`);
    } catch (_) {
      // toast already shown
    }
  }

  // opts.confirm false: no "stops N rentals" question (the blocked notice covers every dialog).
  FC.signOut = async function (btn, opts) {
    FC.closePopover();
    const stops = opts && opts.confirm === false ? '' : stopsText(FC.state, 'Signing out');
    if (stops && !(await confirmStop('Sign out?', stops, 'Stop and sign out', 'btn-signout-confirm', 'btn-signout-cancel'))) return;
    pendingAdd = false;
    try {
      await ui.busy(btn, () => FC.call('auth.signOut', {}), 'Signing out…');
      FC.toast('info', 'You signed out.');
    } catch (_) {
      // toast already shown
    }
  };

  // ---------------------------------------------------------------- account menu (popover)
  function switchItem(a) {
    const name = nameOf(a);
    const row = h('button', { class: 'account-switch-row', type: 'button', data: { id: a.id }, title: [a.name, a.email].filter(Boolean).join('\n') },
      h('img', { class: 'avatar-img', src: FC.avatarSrc(a), alt: '' }),
      h('span', { class: 'account-switch-texts' },
        h('span', { class: 'account-switch-name', text: name }),
        a.email ? h('span', { class: 'account-switch-email', text: a.email }) : null));
    row.addEventListener('click', () => switchTo(a));
    const remove = h('button', { class: 'account-remove', type: 'button', data: { id: a.id }, title: `Remove ${name} from this PC`, aria: { label: `Remove ${name} from this PC` } }, FC.icon('x'));
    remove.addEventListener('click', () => forget(a));
    return h('div', { class: 'account-switch-item', data: { id: a.id } }, row, remove);
  }

  function toggleAccountMenu() {
    if (FC.closePopover()) return;
    const s = FC.state;
    const u = s && s.user;
    if (!u || pending) return;
    const others = otherAccounts(s);
    const addBtn = ui.button('Add another account', { kind: 'soft', icon: 'plus', block: true, id: 'btn-add-account' });
    addBtn.addEventListener('click', () => FC.openAddAccount());
    const signOutBtn = ui.button('Sign out', { kind: 'soft', icon: 'signout', block: true, id: 'btn-signout' });
    signOutBtn.addEventListener('click', () => FC.signOut(signOutBtn));
    const content = h('div', { class: 'account-menu', id: 'account-menu' },
      h('div', { class: 'account-head' },
        h('img', { class: 'account-avatar', src: FC.avatarSrc(u), alt: '' }),
        h('div', { class: 'account-names' },
          h('div', { class: 'account-name', id: 'account-menu-name', text: u.name || 'You', title: u.name || '' }),
          u.email ? h('div', { class: 'account-email', text: u.email, title: u.email }) : null)),
      h('div', { class: 'menu-rows' },
        h('div', { class: 'menu-row' }, h('span', { class: 'muted', text: 'Credits' }), h('strong', { class: 'num', id: 'account-menu-credits', text: fmt.credits(u.credits) })),
        h('div', { class: 'menu-row' }, h('span', { class: 'muted', text: 'Bonus hours' }), h('strong', { class: 'num', id: 'account-menu-hours', text: String(Math.round(num(u.cashHours) * 100) / 100) })),
        h('div', { class: 'menu-row' }, h('span', { class: 'muted', text: 'Trust Score' }), h('strong', { class: 'num', text: String(num(u.trust)) })),
        h('div', { class: 'menu-row' }, h('span', { class: 'muted', text: 'Others see you as' }), h('strong', { text: `Host #${u.alias || '????'}` }))),
      others.length
        ? h('div', { class: 'account-switch' },
          h('div', { class: 'account-switch-title', id: 'account-switch-title', text: 'Switch account' }),
          h('div', { class: 'account-switch-list', id: 'account-switch-list', role: 'group', aria: { labelledby: 'account-switch-title' } }, ...others.map(switchItem)))
        : null,
      h('div', { class: 'account-actions' }, addBtn, signOutBtn));
    FC.popover(els.avatar, content, { className: 'popover-account' });
  }

  FC.openAccountMenu = function () {
    if (!FC.state || !FC.state.user) return FC.showRegisterPrompt();
    if (!document.getElementById('account-menu')) toggleAccountMenu();
    return null;
  };

  FC.topbar = { mount, update };
})();
