'use strict';
// Demo engine add-on (mock-api.js, window.fcMockAddOns): rental.bootConsole and rental.useAlpine for the "Starting your
// computer" window. boot.html?mock=1&id=demo-alpine | demo-ubuntu | demo-ubuntu2604 | demo-ubuntu2610 | demo-fail | demo-old [&at=<seconds>] plays a made-up
// start (alpine ~12 s; ubuntu ~20 s: first "Getting Ubuntu ready" with the host's download and setup numbers, 2-10 s);
// at= freezes it at that second (for screenshots).
// demo-fail stops with an error at 6 s; demo-old is a host too old to show its screen. Other ids use the demo's rentals.
(function () {
  const NAME = { ubuntu: 'Ubuntu 24.04', ubuntu2604: 'Ubuntu 26.04', ubuntu2610: 'Ubuntu 26.10' };
  const isDesk = (os) => typeof os === 'string' && os.startsWith('ubuntu');
  // The login of a demo computer (rental.login): username fc and its own password; demo-old is a host too old to set one.
  const PASSWORD = 'k7pm-3xqd-9rtw';
  const ALPINE = [
    'SeaBIOS (version rel-1.16.3)',
    'Booting from Hard Disk...',
    '[    0.000000] Linux version 6.6.58-0-virt (gcc (Alpine 13.2.1)) #1-Alpine SMP PREEMPT_DYNAMIC',
    '[    0.000000] Command line: BOOT_IMAGE=vmlinuz-virt root=/dev/vda3 modules=sd-mod,ext4 console=ttyS0',
    '[    0.004512] Memory: 3985104K/4193784K available',
    '[    0.120931] smpboot: Allowing 2 CPUs, 0 hotplug CPUs',
    '[    0.512776] virtio_blk virtio1: [vda] 41943040 512-byte logical blocks (21.5 GB/20.0 GiB)',
    '[    0.733410] virtio_net virtio0 eth0: renamed from eth0',
    '[    1.102230] EXT4-fs (vda3): mounted filesystem with ordered data mode',
    '',
    '   OpenRC 0.54 is starting up Linux 6.6.58-0-virt (x86_64)',
    '',
    ' * Mounting /proc ... [ ok ]',
    ' * Mounting /run ... [ ok ]',
    ' * Checking local filesystems  ... [ ok ]',
    ' * Remounting root filesystem read/write ... [ ok ]',
    ' * Setting hostname ... [ ok ]',
    ' * Starting networking ...',
    ' *   eth0 ... [ ok ]',
    ' * Starting chronyd ... [ ok ]',
    ' * Starting sshd ... [ ok ]',
    '',
    'Welcome to Alpine Linux 3.20',
    'Kernel 6.6.58-0-virt on an x86_64 (/dev/ttyS0)',
    '',
    'minipc login:',
  ];
  // Each Ubuntu's own kernel, systemd and login line, as in FastCompute's real image builds (fc-ubuntu*.build.log).
  const BOOT_INFO = {
    ubuntu: { kernel: '6.8.0-147-generic', build: 'buildd@lcy02-amd64-081', n: 147, systemd: '255.4-1ubuntu8.18', login: 'Ubuntu 24.04.5 LTS' },
    ubuntu2604: { kernel: '7.0.0-44-generic', build: 'buildd@lcy02-amd64-068', n: 44, systemd: '259.9-0ubuntu0.1', login: 'Ubuntu 26.04.1 LTS' },
    ubuntu2610: { kernel: '7.3.0-11-generic', build: 'buildd@lcy02-amd64-053', n: 11, systemd: '261.3-0ubuntu3', login: 'Ubuntu 26.10' },
  };
  const ubuntuBoot = (os) => {
    const b = BOOT_INFO[os] || BOOT_INFO.ubuntu;
    return [
      'SeaBIOS (version rel-1.16.3)',
      'Booting from Hard Disk...',
      `[    0.000000] Linux version ${b.kernel} (${b.build}) #${b.n}-Ubuntu SMP PREEMPT_DYNAMIC`,
      `[    0.000000] Command line: BOOT_IMAGE=/vmlinuz-${b.kernel} root=LABEL=cloudimg-rootfs ro console=tty1 console=ttyS0`,
      '[    0.016230] Memory: 8012344K/8388088K available',
      '[    0.230118] smpboot: Allowing 4 CPUs, 0 hotplug CPUs',
      '[    1.441092] EXT4-fs (vda1): mounted filesystem with ordered data mode',
      `[    2.002311] systemd[1]: systemd ${b.systemd} running in system mode`,
      '[  OK  ] Created slice system-getty.slice.',
      '[  OK  ] Started Journal Service.',
      '[  OK  ] Finished Load Kernel Modules.',
      '[  OK  ] Reached target Local File Systems.',
      '         Starting Network Configuration...',
      '[  OK  ] Started Network Configuration.',
      '[  OK  ] Reached target Network.',
      '[  OK  ] Started OpenBSD Secure Shell server.',
      '[  OK  ] Started User Login Management.',
      '         Starting Light Display Manager...',
      '[  OK  ] Started Light Display Manager.',
      '[  OK  ] Reached target Graphical Interface.',
      '',
      `${b.login} minipc ttyS0`,
      '',
      'minipc login:',
    ];
  };

  // [from second, start] for each demo; null start = ready. Ubuntu first waits while the host gets Ubuntu ready (image:
  // the download, then the setup), with the host's own progress (prep), like a host that has never made it before.
  function plan(os) {
    if (isDesk(os)) {
      return { total: 20, bootFrom: 10, bootTo: 18, imageFrom: 2, imageTo: 10, steps: [[0, 'asking', 5, 'Asking the host'], [1, 'disk', 20, 'Making your disk'], [2, 'image', 20, `Getting ${NAME[os]} ready`], [10, 'booting', 70, 'Starting'], [18, 'connecting', 95, 'Connecting']] };
    }
    return { total: 12, bootFrom: 3, bootTo: 10, steps: [[0, 'asking', 5, 'Asking the host'], [1, 'disk', 20, 'Making your disk'], [3, 'booting', 70, 'Starting'], [10, 'connecting', 95, 'Connecting']] };
  }
  const SETUP = [
    'FCB:35:installing the desktop',
    '0 upgraded, 153 newly installed, 0 to remove and 96 not upgraded.',
    'Need to get 91.1 MB of archives.',
    'Get:1 http://archive.ubuntu.com/ubuntu noble/main amd64 xfwm4 amd64 4.18.0-1 [622 kB]',
    'Get:2 http://archive.ubuntu.com/ubuntu noble/main amd64 thunar amd64 4.18.8-1build4 [1,371 kB]',
    'Fetched 91.1 MB in 46s (1,961 kB/s)',
    'Selecting previously unselected package xfwm4.',
    'Unpacking xfwm4 (4.18.0-1) ...',
    'Unpacking thunar (4.18.8-1build4) ...',
    'Setting up xfwm4 (4.18.0-1) ...',
    'Setting up thunar (4.18.8-1build4) ...',
  ];
  // The host getting Ubuntu ready at second t (download 2-6 s, setup 6-10 s): { prep, lines }.
  function imageAt(p, t, os) {
    const name = NAME[os] || 'Ubuntu';
    const f = Math.max(0, Math.min(1, (t - p.imageFrom) / (p.imageTo - p.imageFrom)));
    const header = `FastCompute: this PC is getting ${name} ready (one time). Your computer starts right after.`;
    if (f < 0.5) {
      const mb = Math.round((f / 0.5) * 598);
      const pct = 1 + (f / 0.5) * 29;
      return {
        prep: { what: 'ubuntu', name, pct, label: `Downloading ${name}`, detail: `Downloaded ${mb} of 598 MB` },
        lines: [header, `Downloading ${name}: Downloaded ${mb} of 598 MB (${Math.floor(pct)}%)`],
      };
    }
    const g = (f - 0.5) / 0.5;
    const parts = Math.round(g * 153);
    return {
      prep: { what: 'ubuntu', name, pct: 30 + g * 69, label: `Setting up ${name}`, detail: `Installing the desktop: installed ${parts} of 153 parts` },
      lines: SETUP.slice(0, Math.max(1, Math.round(g * SETUP.length))),
    };
  }

  (window.fcMockAddOns = window.fcMockAddOns || []).push(({ methods, getState }) => {
    const params = new URLSearchParams(location.search);
    const frozen = params.get('at') !== null && Number.isFinite(Number(params.get('at'))) ? Number(params.get('at')) : null;
    const began = new Map();
    const switched = new Set(); // "Use Alpine instead" was clicked

    methods['rental.useAlpine'] = ({ rentalId } = {}) => {
      const id = String(rentalId || '');
      switched.add(id);
      began.set(id, Date.now() - 1000);
      const real = (getState().rentals || []).find((r) => r.id === id && r.kind === 'minipc');
      if (real) real.os = 'alpine';
      return { os: 'alpine' };
    };

    const consoleOf = ({ rentalId } = {}) => {
      const id = String(rentalId || '');
      const demo = /^demo-(alpine|ubuntu|ubuntu2604|ubuntu2610|fail|old)$/.exec(id);
      const real = (getState().rentals || []).find((r) => r.id === id && r.kind === 'minipc');
      if (!demo && !real) {
        return { found: false, state: 'ended', ready: false, start: null, os: null, host: '', hostName: null, message: 'This computer is not in your list any more.', startedAt: null, screen: 'none', lines: [], spentCredits: 0, canUseAlpine: false };
      }
      if (!began.has(id)) began.set(id, Date.now());
      const t = frozen !== null ? frozen : (Date.now() - began.get(id)) / 1000;
      let os = demo ? (isDesk(demo[1]) ? demo[1] : 'alpine') : real.os || 'terminal';
      if (switched.has(id)) os = 'alpine';
      const p = plan(os);
      const text = isDesk(os) ? ubuntuBoot(os) : ALPINE;
      const shown = Math.max(0, Math.min(text.length, Math.round(((t - p.bootFrom) / (p.bootTo - p.bootFrom)) * text.length)));
      const base = {
        found: true, os, host: real ? real.host : 'Host #E5D2', hostName: real ? real.hostName : 'maya_pc', startedAt: new Date(began.get(id)).toISOString(),
        spentCredits: real ? Number(real.spentCredits) || 0 : 0, canUseAlpine: false,
        storageOnStop: real?.storageOnStop, payWith: real?.payWith,
      };
      if (demo && demo[1] === 'fail' && t >= 6) {
        return Object.assign(base, { state: 'error', ready: false, start: null, message: 'The mini-PC stopped while it was starting. Please try again.', screen: 'waiting', lines: text.slice(0, shown) });
      }
      if (real && (real.state === 'active' || !real.start)) {
        return Object.assign(base, { state: real.state, ready: real.state === 'active', start: null, message: real.message || '', screen: 'waiting', lines: text.slice() });
      }
      if (!real && t >= p.total) {
        return Object.assign(base, { state: 'active', ready: true, start: null, message: 'Ready', screen: 'waiting', lines: demo[1] === 'old' ? [] : text.slice() });
      }
      let step = p.steps[0];
      for (const s of p.steps) if (t >= s[0]) step = s;
      let pct = step[2];
      let lines = text.slice(0, shown);
      let start = { pct, step: step[1], text: step[3] };
      if (step[1] === 'image') {
        const img = imageAt(p, t, os);
        pct = 20 + Math.round(img.prep.pct * 0.4);
        start = { pct, step: 'image', text: step[3], prep: img.prep };
        lines = img.lines;
        base.canUseAlpine = true;
      }
      if (real && real.start) start = real.start;
      const old = demo && demo[1] === 'old';
      return Object.assign(base, {
        state: ['asking', 'disk', 'image'].includes(start.step) ? 'starting' : 'booting', ready: false, start, message: '',
        screen: old ? 'none' : lines.length > 0 ? 'live' : 'waiting', lines: old ? [] : lines,
      });
    };

    // V0.0.1.9: the computer's login too (the ready view shows it; rental.login gives the password on Show or Copy).
    methods['rental.bootConsole'] = (p = {}) => {
      const res = consoleOf(p);
      if (!res.found) return res;
      const id = String(p.rentalId || '');
      const real = (getState().rentals || []).find((r) => r.id === id && r.kind === 'minipc');
      if (real && real.login !== undefined) res.login = real.login;
      else res.login = { username: 'fc', status: id === 'demo-old' ? 'unavailable' : res.ready ? 'ready' : 'pending' };
      return res;
    };
    const plainLogin = methods['rental.login'];
    methods['rental.login'] = (p = {}) => {
      const id = String((p && p.rentalId) || '');
      if (!/^demo-/.test(id) && plainLogin) return plainLogin(p);
      if (id === 'demo-old') return { username: 'fc', password: null, status: 'unavailable' };
      return { username: 'fc', password: PASSWORD, status: 'ready' };
    };
  });
})();
