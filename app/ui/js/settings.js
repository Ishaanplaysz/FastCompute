'use strict';
// Settings window: privacy (Tor), account, username, start with Windows, speed boost, storage folder, and About
// (version, updates, the legal texts, support).
(function () {
  const { h, setText, show, num, clamp, ui } = FC;
  let open = null;
  let rebootNeeded = false;
  // A username: 3-20 letters, numbers or _ (the engine and the hub check it too, and that it is free).
  const NAME_RULE = /^[A-Za-z0-9_]{3,20}$/;

  // A long folder path wraps after a \ or / (between two folder names) instead of in the middle of a name. <wbr> adds
  // no characters, so the path still reads and copies exactly as it is.
  function setPathText(el, text) {
    const t = String(text || '');
    if (el.textContent === t) return;
    const parts = t.split(/(?<=[\\/])/);
    el.replaceChildren(...parts.flatMap((p, i) => (i ? [document.createElement('wbr'), p] : [p])));
  }

  // A card: its heading (with a small icon), then the controls.
  function section(title, icon, ...children) {
    return h('section', { class: 'settings-section' },
      h('h3', { class: 'settings-title' },
        h('span', { class: 'settings-title-icon', aria: { hidden: 'true' } }, FC.icon(icon)),
        h('span', { class: 'settings-title-text', text: title })),
      children);
  }

  async function updateSettings(patch) {
    const res = await FC.call('settings.update', patch);
    if (res && typeof res === 'object') FC.patchState({ settings: Object.assign({}, FC.state.settings, res) });
    return true;
  }

  FC.openSettings = function () {
    if (open) return open;
    FC.closePopover();

    const privacy = ui.toggle({
      label: 'Hide my IP',
      icon: '',
      sub: 'Private mode: uses Tor, slower',
      id: 'set-private',
      onChange: (v) => updateSettings({ privateMode: v }),
    });
    const privacyStatus = h('div', { class: 'status-line', id: 'set-private-status' });
    const torBar = h('span', { class: 'progress-fill' });
    const torProgress = h('div', { class: 'progress progress-tor' }, torBar);

    const autostart = ui.toggle({
      label: 'Start FastCompute with Windows',
      icon: '',
      id: 'set-autostart',
      onChange: (v) => updateSettings({ startWithWindows: v }),
    });

    const speedTitle = h('div', { class: 'speed-title' });
    const speedNote = h('div', { class: 'speed-note' });
    const speedBtn = ui.button('Turn on Speed boost', { kind: 'soft', id: 'btn-speed-boost' });
    speedBtn.addEventListener('click', () => {
      ui.busy(speedBtn, async () => {
        const r = await FC.call('settings.enableSpeedBoost', {});
        if (r && r.ok) {
          rebootNeeded = !!r.rebootNeeded;
          FC.toast('success', rebootNeeded ? 'Speed boost is on! Restart your PC to finish.' : 'Speed boost is on!');
        } else {
          FC.toast('warn', 'Speed boost was not turned on.');
        }
        refresh(FC.state);
      }, 'Asking Windows…').catch(() => {});
    });
    const speedBox = h('div', { class: 'speed-box', id: 'set-speed' },
      h('span', { class: 'speed-icon', aria: { hidden: 'true' } }, FC.icon('sparkle')),
      h('div', { class: 'speed-texts' }, speedTitle, speedNote), speedBtn);

    const folderPath = h('div', { class: 'folder-path', id: 'set-folder-path' });
    const folderBtn = ui.button('Change', { kind: 'ghost', size: 'sm', icon: '', id: 'btn-settings-folder' });
    folderBtn.addEventListener('click', () => FC.chooseStorageFolder(folderBtn));
    const folderRow = h(
      'div',
      { class: 'folder-row' },
      h('span', { class: 'folder-icon', aria: { hidden: 'true' } }, FC.icon('folder')),
      h('div', { class: 'folder-texts' }, h('span', { class: 'folder-label', text: 'Storage folder' }), folderPath),
      folderBtn,
    );

    const account = h('div', { class: 'settings-account', id: 'set-account' });
    let accountKey = '';

    // Username: others see it instead of "Host #30BB" / "Renter #9C2B". Off = they see the ID (publicName '').
    let nameOn = false; // switched on here, maybe not saved yet
    let nameFor = null; // the account the box was filled for
    let nameShown = null; // the saved name last put in the box
    const nameError = h('p', { class: 'field-error', id: 'set-name-error', role: 'alert', hidden: true });
    const setNameError = (text) => {
      setText(nameError, text || '');
      show(nameError, !!text);
    };
    const nameInput = h('input', {
      class: 'text-input settings-name-input', type: 'text', id: 'set-name-input', maxLength: 20, placeholder: 'Type a username',
      autocomplete: 'off', spellcheck: false, aria: { describedby: 'set-name-hint' },
    });
    const nameSave = ui.button('Save', { kind: 'primary', size: 'sm', id: 'btn-set-name-save' });
    const nameSaved = h('p', { class: 'settings-note settings-name-saved', id: 'set-name-saved', hidden: true });
    const nameBox = h('div', { class: 'settings-name-box', id: 'set-name-box', hidden: true },
      h('label', { class: 'field-label', htmlFor: 'set-name-input', text: 'Your username' }),
      h('div', { class: 'settings-name-row' }, nameInput, nameSave),
      h('p', { class: 'settings-note', id: 'set-name-hint', text: '3 to 20 letters, numbers or _. Do not use your real name.' }),
      nameError, nameSaved);
    async function saveName(name) {
      const res = await FC.call('settings.update', { publicName: name }, { quiet: true });
      if (res && typeof res === 'object') FC.patchState({ settings: Object.assign({}, FC.state.settings, res) });
    }
    const nameSwitch = ui.toggle({
      label: 'Show a username instead of my ID',
      id: 'set-public-name',
      sub: 'Others see your ID.',
      onChange: async (on) => {
        setNameError('');
        if (on) {
          nameOn = true;
          show(nameBox, true);
          nameInput.focus();
          return true;
        }
        const saved = FC.state && FC.state.settings && FC.state.settings.publicName;
        if (saved) {
          try {
            await saveName('');
          } catch (e) {
            setNameError(e.message);
            return false;
          }
          FC.toast('success', 'Username removed. People see your ID again.');
        }
        nameOn = false;
        show(nameBox, false);
        return true;
      },
    });
    function submitName() {
      const name = nameInput.value.trim();
      if (!NAME_RULE.test(name)) {
        setNameError('Use 3 to 20 letters, numbers or _ (no spaces).');
        return;
      }
      setNameError('');
      ui.busy(nameSave, async () => {
        try {
          await saveName(name);
          FC.toast('success', `Saved. People now see ${name}.`);
        } catch (e) {
          setNameError(e.message);
        }
      }, 'Saving…').catch(() => {});
    }
    nameSave.addEventListener('click', submitName);
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitName();
    });
    nameInput.addEventListener('input', () => setNameError(''));
    const nameSection = section('Username', 'globe', nameSwitch.el, nameBox);
    nameSection.id = 'set-name-section';

    function paintName(s) {
      const u = s.user;
      // Old networks (hub before v10) have no usernames: the section stays hidden.
      const hubVersion = s.hub && Number.isFinite(Number(s.hub.version)) && s.hub.version !== null ? Number(s.hub.version) : null;
      show(nameSection, !!u && (hubVersion === null || hubVersion >= 10));
      if (!u) return;
      if (nameFor !== u.id) {
        nameFor = u.id;
        nameOn = false;
        nameShown = null;
        setNameError('');
      }
      const saved = s.settings && typeof s.settings.publicName === 'string' ? s.settings.publicName : '';
      if (saved !== nameShown && document.activeElement !== nameInput) {
        nameShown = saved;
        nameInput.value = saved;
      }
      const on = nameOn || !!saved;
      // With a saved username, the line under the box says "People see you as ...".
      nameSwitch.set(on, { sub: saved ? '' : `Others see Host #${u.alias || '????'}.` });
      show(nameBox, on);
      setText(nameSaved, saved ? `People see you as ${saved}.` : '');
      show(nameSaved, !!saved);
    }
    const termsBtn = ui.button('Terms and Privacy', { kind: 'soft', size: 'sm', id: 'btn-settings-terms' });
    termsBtn.addEventListener('click', () => FC.showTerms());
    const rulesBtn = ui.button('The rules', { kind: 'soft', size: 'sm', id: 'btn-settings-rules' });
    rulesBtn.addEventListener('click', () => FC.showRules());
    const hostBtn = ui.button('Rules for sharing', { kind: 'soft', size: 'sm', id: 'btn-settings-host' });
    hostBtn.addEventListener('click', () => FC.showHost());
    const licensesBtn = ui.button('Open-source licenses', { kind: 'soft', size: 'sm', id: 'btn-settings-licenses' });
    licensesBtn.addEventListener('click', () => FC.showLicenses());

    // About: this version, Check for updates, the legal texts and how to reach us.
    const versionText = h('span', { id: 'about-version-text' });
    const aboutVersion = h('div', { class: 'about-version', id: 'about-version' },
      h('img', { class: 'about-logo', src: 'img/logo-full.png', alt: 'FastCompute', width: 96, height: 66 }), versionText);
    const checkBtn = ui.button('Check for updates', { kind: 'soft', size: 'sm', icon: 'refresh', id: 'btn-check-updates' });
    const checkText = h('p', { class: 'settings-note', id: 'about-update-text', role: 'status' });
    checkBtn.addEventListener('click', () => FC.checkForUpdates(checkBtn, checkText));
    const emailBtn = h('button', { class: 'link-btn', type: 'button', id: 'btn-settings-email', text: FC.system ? FC.system.supportEmail() : 'Support.FastCompute@gmail.com' });
    emailBtn.addEventListener('click', () => FC.emailUs(emailBtn));
    const helpBtn = ui.button('Help', { kind: 'soft', size: 'sm', icon: 'help', id: 'btn-settings-help' });
    helpBtn.addEventListener('click', () => FC.openHelp());
    const aboutRow = h('div', { class: 'settings-legal' },
      aboutVersion,
      h('div', { class: 'settings-account-actions' }, checkBtn),
      checkText,
      h('div', { class: 'settings-account-actions settings-links' }, termsBtn, rulesBtn, hostBtn, licensesBtn),
      h('p', { class: 'settings-note' }, 'Questions? Write to ', emailBtn),
      h('div', { class: 'settings-account-actions' }, helpBtn));

    const body = h(
      'div',
      { class: 'settings-grid' },
      h('div', { class: 'settings-col' },
        section('Privacy', 'shield', privacy.el, privacyStatus, torProgress),
        section('Account', 'user', account),
        nameSection),
      h('div', { class: 'settings-col' },
        section('This PC', 'desktop', autostart.el, speedBox, folderRow),
        section('About', 'info', aboutRow)),
    );

    function paintAccount(s) {
      const u = s.user;
      const key = u ? `in|${u.id}|${u.name}|${u.email}|${FC.avatarSrc(u).length}` : `out|${s.hub && s.hub.mode}`;
      if (key === accountKey) return;
      accountKey = key;
      if (u) {
        const switchBtn = ui.button('Switch account', { kind: 'soft', size: 'sm', icon: 'refresh', id: 'btn-settings-switch' });
        switchBtn.addEventListener('click', () => {
          close();
          FC.openAccountMenu();
        });
        const out = ui.button('Sign out', { kind: 'soft', icon: 'signout', size: 'sm', id: 'btn-settings-signout' });
        out.addEventListener('click', () => FC.signOut(out));
        account.replaceChildren(
          h('div', { class: 'settings-account-main' },
            h('img', { class: 'account-avatar', src: FC.avatarSrc(u), alt: '' }),
            h('div', { class: 'account-names' },
              h('div', { class: 'account-name', text: u.name || 'You', title: u.name || '' }),
              h('div', { class: 'account-email', text: u.email || `Host #${u.alias || '????'}`, title: u.email || '' }))),
          h('div', { class: 'settings-account-actions' }, switchBtn, out),
        );
      } else {
        const reg = ui.button('Sign in', { kind: 'primary', size: 'sm', id: 'btn-settings-register' });
        reg.addEventListener('click', () => {
          close();
          FC.showRegisterPrompt();
        });
        account.replaceChildren(
          h('div', { class: 'settings-account-main' },
            h('img', { class: 'account-avatar', src: FC.avatarSrc(null), alt: '' }),
            h('div', { class: 'account-names' },
              h('div', { class: 'account-name', text: 'Not signed in' }),
              h('div', { class: 'account-email', text: 'New accounts get 200 free credits.' }))),
          h('div', { class: 'settings-account-actions' }, reg),
        );
      }
    }

    function refresh(s) {
      if (!s) return;
      const settings = s.settings || {};
      const p = s.privacy || {};
      const tor = p.tor || {};
      const privateOn = settings.privateMode !== undefined ? !!settings.privateMode : !!p.privateMode;
      privacy.set(privateOn);

      let status;
      let mode;
      if (!privateOn || tor.state === 'off') {
        status = 'Off — faster response time. The other PC can see your IP.';
        mode = 'off';
      } else if (tor.state === 'ready') {
        status = 'On — your IP is hidden (slower)';
        mode = 'ready';
      } else if (tor.state === 'error') {
        status = `Problem: ${tor.message || 'private mode could not start'}`;
        mode = 'error';
      } else {
        status = `Turning on… ${Math.round(clamp(num(tor.progress), 0, 100))}%`;
        mode = 'starting';
      }
      setText(privacyStatus, status);
      privacyStatus.dataset.mode = mode;
      show(torProgress, mode === 'starting');
      torBar.style.width = `${clamp(num(tor.progress), 0, 100)}%`;

      autostart.set(!!settings.startWithWindows);

      const fast = s.machine && s.machine.accel === 'whpx';
      const known = s.machine && (s.machine.accel === 'whpx' || s.machine.accel === 'tcg');
      if (!known) {
        setText(speedTitle, 'Checking how fast mini-PCs can run…');
        setText(speedNote, 'This takes a moment after FastCompute starts.');
      } else if (fast) {
        setText(speedTitle, 'Fast mode is ON');
        setText(speedNote, 'Mini-PCs run at full speed on this PC.');
      } else if (rebootNeeded) {
        setText(speedTitle, 'Restart your PC to finish');
        setText(speedNote, 'Speed boost turns on after a restart.');
      } else {
        setText(speedTitle, 'Mini-PCs run slower on this PC');
        setText(speedNote, 'Windows will ask for admin permission. A restart is needed after.');
      }
      show(speedBtn, known && !fast && !rebootNeeded);
      speedBox.dataset.mode = !known ? 'unknown' : fast ? 'fast' : rebootNeeded ? 'reboot' : 'slow';

      const folder = (s.sharing && s.sharing.storage && s.sharing.storage.folder) || '';
      setPathText(folderPath, folder || 'Not chosen yet');
      folderPath.title = folder;

      const version = s.app && s.app.version ? String(s.app.version).replace(/^v/i, '') : '';
      const fix = s.app && Number(s.app.hotfix) > 0 ? ` (hotfix ${Number(s.app.hotfix)})` : '';
      setText(versionText, version ? `FastCompute V${version}${fix}` : 'FastCompute');
      if (FC.system) setText(emailBtn, FC.system.supportEmail());

      paintAccount(s);
      paintName(s);
    }

    const d = FC.dialog({
      title: 'Settings',
      icon: '',
      body,
      className: 'dialog-settings',
      actions: [{ label: 'Done', kind: 'primary', value: true, id: 'btn-settings-done' }],
      onClose: () => {
        FC.live.delete(refresh);
        open = null;
      },
    });
    const close = () => d.close(undefined);
    FC.live.add(refresh);
    refresh(FC.state);
    open = d;
    return d;
  };
})();
