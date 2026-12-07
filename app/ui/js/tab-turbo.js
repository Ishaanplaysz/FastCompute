'use strict';
// Turbo tab: send heavy work to a host (folder, right-click, command line, app bridge, jobs).
(function () {
  const { h, setText, show, num, clamp, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};

  const PRESETS = [
    { value: 'python', label: 'Python script' },
    { value: 'video-mp4', label: 'Video → MP4' },
    { value: 'zip', label: 'Zip files' },
    { value: 'custom', label: 'Custom command' },
  ];
  const PRESET_ICONS = { python: 'code', 'video-mp4': 'play', zip: 'box', custom: 'terminal' };
  const JOB_STATES = {
    queued: ['', 'Waiting'],
    renting: ['', 'Finding a computer'],
    uploading: ['', 'Sending files'],
    running: ['', 'Working'],
    downloading: ['', 'Getting results'],
    done: ['', 'Done'],
    failed: ['', 'Failed'],
  };
  const DEFAULT_CLI = 'fc run python train.py';

  const t = {};
  let bridge = null; // { rentalId, info }
  let pcKey = '';

  function needAccount(reason) {
    return FC.requireAccount(reason || 'Make a free account to use Turbo.');
  }

  async function turboToggle(method, enabled) {
    if (!needAccount()) return false;
    await FC.call(method, { enabled });
    return true;
  }

  // Shared with My Stuff: shows how to connect apps to a rented mini-PC.
  FC.buildConnectInfo = function (info, rentalId) {
    const cmd = info.sshCommand || `ssh -p ${info.port} ${info.user}@${info.host}`;
    const box = ui.copyBox(cmd, { data: { act: 'copy-ssh' } });
    const vs = ui.button('Open in VS Code', { kind: 'soft', icon: 'code', data: { act: 'vscode' } });
    vs.addEventListener('click', () => {
      ui.busy(vs, () => FC.call('connect.openVSCode', { rentalId }), 'Opening…').catch(() => {});
    });
    return h(
      'div',
      { class: 'connect-info' },
      h('div', { class: 'field-label', text: 'Paste this into your app or terminal:' }),
      box.el,
      info.keyPath
        ? h('div', { class: 'connect-key' }, h('span', { text: 'Key file: ' }), h('code', { class: 'inline-code', text: info.keyPath }))
        : null,
      vs,
    );
  };

  function mount(panel) {
    const hero = h(
      'div',
      { class: 'hero' },
      h('h1', { class: 'hero-title', text: 'Make your PC feel like a supercomputer ' }),
      h('p', { class: 'hero-sub', text: 'Heavy work runs on a host. Results come back to you.' }),
    );

    // 1. Turbo Folder
    t.folderToggle = ui.toggle({
      label: 'Turbo Folder',
      id: 'turbo-folder-toggle',
      compact: true,
      onChange: (on) => turboToggle('turbo.setFolderEnabled', on),
    });
    const folderCard = ui.card({ icon: 'folder', title: 'Turbo Folder', extra: t.folderToggle.el, className: 'card-compact' });
    t.folderCard = folderCard.el;
    t.folderPath = h('div', { class: 'folder-path small', id: 'turbo-folder-path' });
    const openBtn = ui.button('Open folder', { kind: 'soft', icon: 'folder', id: 'turbo-open-folder' });
    openBtn.addEventListener('click', () => ui.busy(openBtn, () => FC.call('turbo.openFolder', {})).catch(() => {}));
    folderCard.body.append(
      h('p', { class: 'card-text', text: 'Drop files in this folder. They run on a host and the results come back.' }),
      t.folderPath,
      h('div', { class: 'card-foot' }, openBtn),
    );

    // 2. Right-click menu
    t.rightToggle = ui.toggle({
      label: "Show 'Compute on FastCompute' when I right-click a file",
      id: 'turbo-rightclick-toggle',
      compact: true,
      onChange: (on) => turboToggle('turbo.setRightClick', on),
    });
    const rightCard = ui.card({ icon: 'mouse', title: 'Right-click menu', extra: t.rightToggle.el, className: 'card-compact' });
    t.rightCard = rightCard.el;
    rightCard.body.append(
      h('p', { class: 'card-text', text: "Show 'Compute on FastCompute' when I right-click a file." }),
      h('div', { class: 'menu-preview', aria: { hidden: 'true' } },
        h('div', { class: 'menu-preview-item muted', text: 'Open' }),
        h('div', { class: 'menu-preview-item muted', text: 'Copy' }),
        h('div', { class: 'menu-preview-item hot', text: 'Compute on FastCompute' })),
    );

    // 3. Command line
    const cliCard = ui.card({ icon: 'terminal', title: 'Command line', className: 'card-compact' });
    t.cli = ui.copyBox(DEFAULT_CLI, { data: { act: 'copy-cli' } });
    cliCard.body.append(h('p', { class: 'card-text', text: 'Type this in a terminal to run a script on a host:' }), t.cli.el);

    // 4. Connect your apps
    const connectCard = ui.card({ icon: 'plug', title: 'Connect your apps', sub: 'Use your mini-PC from VS Code and other apps.' });
    t.pcSelect = h('select', { class: 'select', id: 'turbo-pc-select', aria: { label: 'Pick a mini-PC' } });
    t.pcSelect.addEventListener('change', () => {
      bridge = null;
      paintBridge();
    });
    t.connectBtn = ui.button('Connect', { kind: 'soft', icon: 'plug', id: 'turbo-connect' });
    t.connectBtn.addEventListener('click', () => connect());
    t.connectRow = h('div', { class: 'connect-row' }, h('div', { class: 'select-wrap' }, t.pcSelect), t.connectBtn);
    t.bridgeBox = h('div', { class: 'bridge-box', id: 'turbo-bridge' });
    const rentBtn = ui.button('Go to Rent', { kind: 'soft', onClick: () => FC.goRent('cpu') });
    t.noPc = ui.empty({ icon: 'plug', title: 'Nothing rented yet', text: 'Rent CPU and RAM first, then connect your apps.', actions: [rentBtn], className: 'empty-small' });
    connectCard.body.append(t.connectRow, t.bridgeBox, t.noPc);

    // 5. Send a job
    const jobCard = ui.card({ icon: 'send', title: 'Send a job', sub: 'Pick what to do, then pick your files.' });
    t.preset = ui.select({
      id: 'turbo-preset',
      label: 'What kind of work?',
      options: PRESETS,
      value: 'python',
      onChange: () => paintPreset(),
    });
    t.command = h('input', { class: 'text-input', type: 'text', id: 'turbo-command', placeholder: 'e.g. ffmpeg -i in.mov out.mp4', maxLength: 500, hidden: true });
    t.command.spellcheck = false;
    t.goBtn = ui.button('Pick files and start', { kind: 'primary', block: true, id: 'turbo-send' });
    t.goBtn.addEventListener('click', () => sendJob());
    jobCard.body.append(
      h('label', { class: 'field-label', htmlFor: 'turbo-preset', text: 'What kind of work?' }),
      t.preset.el,
      t.command,
      t.goBtn,
    );

    // Jobs
    const jobsCard = ui.card({ icon: 'list', title: 'My jobs', sub: 'Your work and its results.' });
    t.jobs = h('div', { class: 'job-list', id: 'turbo-jobs' });
    t.jobsEmpty = ui.empty({ icon: 'list', title: 'No jobs yet', text: 'Send a job above. It shows up here with its results.', className: 'empty-small' });
    jobsCard.body.append(t.jobs, t.jobsEmpty);

    panel.append(
      hero,
      h('div', { class: 'grid-2 grid-turbo' }, jobCard.el, jobsCard.el),
      h('h2', { class: 'section-title', text: 'More ways to use Turbo' }),
      h('div', { class: 'grid-3' }, folderCard.el, rightCard.el, cliCard.el),
      connectCard.el,
    );
    paintPreset();
  }

  function paintPreset() {
    show(t.command, t.preset.select.value === 'custom');
  }

  async function sendJob() {
    if (!needAccount('Make a free account to send jobs.')) return;
    const preset = t.preset.select.value;
    const params = { preset };
    if (preset === 'custom') {
      const command = t.command.value.trim();
      if (!command) {
        FC.toast('warn', 'Type a command first.');
        t.command.focus();
        return;
      }
      params.command = command;
    }
    try {
      const r = await ui.busy(t.goBtn, () => FC.call('turbo.sendJob', params), 'Pick your files…');
      if (r && r.jobId) FC.toast('success', 'Job sent! Watch it below.');
    } catch (_) {
      // toast already shown
    }
  }

  async function connect() {
    if (!needAccount()) return;
    const rentalId = t.pcSelect.value;
    if (!rentalId) return;
    try {
      const info = await ui.busy(t.connectBtn, () => FC.call('connect.bridge', { rentalId }), 'Connecting…');
      if (info && typeof info === 'object') {
        bridge = { rentalId, info };
        paintBridge();
      }
    } catch (_) {
      // toast already shown
    }
  }

  function paintBridge() {
    if (bridge && bridge.rentalId === t.pcSelect.value) {
      t.bridgeBox.replaceChildren(FC.buildConnectInfo(bridge.info, bridge.rentalId));
      show(t.bridgeBox, true);
      t.bridgeBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else {
      t.bridgeBox.replaceChildren();
      show(t.bridgeBox, false);
    }
  }

  function createJob() {
    const icon = h('span', { class: 'list-row-icon', aria: { hidden: 'true' } }, FC.icon('send'));
    const name = h('span', { class: 'job-name' });
    const stateEl = h('span', { class: 'job-state' });
    const bar = h('span', { class: 'progress-fill' });
    const pct = h('span', { class: 'job-pct' });
    const msg = h('span', { class: 'job-msg' });
    const open = ui.button('Open result', { kind: 'soft', size: 'sm', icon: 'folder', data: { act: 'open-result' } });
    const el = h('div', { class: 'job' },
      icon,
      h('div', { class: 'job-main' },
        h('div', { class: 'job-top' }, name, stateEl),
        h('div', { class: 'progress' }, bar),
        h('div', { class: 'job-bottom' }, msg, pct)),
      open);
    el.fcRefs = { icon, name, stateEl, bar, pct, msg, open };
    open.addEventListener('click', () => {
      ui.busy(open, () => FC.call('turbo.openResult', { jobId: el.fcJob.id })).catch(() => {});
    });
    return el;
  }

  function updateJob(el, j) {
    el.fcJob = j;
    const r = el.fcRefs;
    const st = JOB_STATES[j.state] || ['', String(j.state || 'Working')];
    const iconName = PRESET_ICONS[j.preset] || 'send';
    if (r.icon.dataset.icon !== iconName) {
      r.icon.dataset.icon = iconName;
      r.icon.replaceChildren(FC.icon(iconName));
    }
    setText(r.name, j.name || 'Job');
    setText(r.stateEl, `${st[0]} ${st[1]}`);
    if (el.dataset.state !== j.state) el.dataset.state = j.state || '';
    const p = j.state === 'done' ? 100 : clamp(num(j.progress), 0, 100);
    r.bar.style.width = `${p}%`;
    setText(r.pct, j.state === 'done' || j.state === 'failed' ? '' : `${Math.round(p)}%`);
    setText(r.msg, j.message || '');
    show(r.open, j.state === 'done' && !!j.resultPath);
  }

  function update(s) {
    const tb = s.turbo;
    t.folderToggle.set(!!tb.folderEnabled);
    t.folderCard.classList.toggle('is-on', !!tb.folderEnabled);
    setText(t.folderPath, tb.folder || '');
    if (t.folderPath.title !== (tb.folder || '')) t.folderPath.title = tb.folder || '';
    show(t.folderPath, !!tb.folder);
    t.rightToggle.set(!!tb.rightClick);
    t.rightCard.classList.toggle('is-on', !!tb.rightClick);
    t.cli.set(tb.cliCommand || DEFAULT_CLI);

    // Active mini-PCs for "Connect your apps".
    const pcs = s.rentals.filter((r) => r.kind === 'minipc' && r.state === 'active');
    const key = pcs.map((r) => `${r.id}|${r.host}|${r.spec && r.spec.cores}`).join(',');
    if (key !== pcKey) {
      pcKey = key;
      const keep = t.pcSelect.value;
      t.pcSelect.replaceChildren(
        ...pcs.map((r) => h('option', {
          value: r.id,
          text: `Mini-PC @ ${r.host}${r.spec && r.spec.cores ? ` (${fmt.plural(num(r.spec.cores), 'core', 'cores')})` : ''}`,
        })),
      );
      if (pcs.some((r) => r.id === keep)) t.pcSelect.value = keep;
      if (bridge && !pcs.some((r) => r.id === bridge.rentalId)) bridge = null;
      paintBridge();
    }
    show(t.connectRow, pcs.length > 0);
    show(t.noPc, pcs.length === 0);

    const jobs = tb.jobs;
    FC.syncList(t.jobs, jobs, (j) => j.id, createJob, updateJob);
    show(t.jobsEmpty, jobs.length === 0);
  }

  FC.tabs.turbo = { mount, update };
})();
