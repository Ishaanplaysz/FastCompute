'use strict';
// Demo engine add-on (mock-api.js, window.fcMockAddOns): rental.bootConsole for the "Starting your computer" window.
// boot.html?mock=1&id=demo-alpine | demo-ubuntu | demo-fail | demo-old [&at=<seconds>] plays a made-up start
// (alpine ~12 s, ubuntu ~16 s with "Getting Ubuntu ready"); at= freezes it at that second (for screenshots).
// demo-fail stops with an error at 6 s; demo-old is a host too old to show its screen. Other ids use the demo's rentals.
(function () {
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
  const UBUNTU = [
    'SeaBIOS (version rel-1.16.3)',
    'Booting from Hard Disk...',
    '[    0.000000] Linux version 6.8.0-49-generic (buildd@lcy02-amd64-103) #49-Ubuntu SMP PREEMPT_DYNAMIC',
    '[    0.000000] Command line: BOOT_IMAGE=/vmlinuz-6.8.0-49-generic root=/dev/vda1 ro console=ttyS0',
    '[    0.016230] Memory: 8012344K/8388088K available',
    '[    0.230118] smpboot: Allowing 4 CPUs, 0 hotplug CPUs',
    '[    1.441092] EXT4-fs (vda1): mounted filesystem with ordered data mode',
    '[    2.002311] systemd[1]: systemd 255.4-1ubuntu8 running in system mode',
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
    'Ubuntu 24.04.1 LTS minipc ttyS0',
    '',
    'minipc login:',
  ];

  // [from second, start] for each demo; null start = ready.
  function plan(os) {
    if (os === 'ubuntu') {
      return { total: 16, bootFrom: 6, bootTo: 14, steps: [[0, 'asking', 5, 'Asking the host'], [1, 'disk', 20, 'Making your disk'], [2, 'image', 20, 'Getting Ubuntu ready'], [6, 'booting', 70, 'Starting'], [14, 'connecting', 95, 'Connecting']] };
    }
    return { total: 12, bootFrom: 3, bootTo: 10, steps: [[0, 'asking', 5, 'Asking the host'], [1, 'disk', 20, 'Making your disk'], [3, 'booting', 70, 'Starting'], [10, 'connecting', 95, 'Connecting']] };
  }

  (window.fcMockAddOns = window.fcMockAddOns || []).push(({ methods, getState }) => {
    const params = new URLSearchParams(location.search);
    const frozen = params.get('at') !== null && Number.isFinite(Number(params.get('at'))) ? Number(params.get('at')) : null;
    const began = new Map();

    methods['rental.bootConsole'] = ({ rentalId } = {}) => {
      const id = String(rentalId || '');
      const demo = /^demo-(alpine|ubuntu|fail|old)$/.exec(id);
      const real = (getState().rentals || []).find((r) => r.id === id && r.kind === 'minipc');
      if (!demo && !real) {
        return { found: false, state: 'ended', ready: false, start: null, os: null, host: '', hostName: null, message: 'This computer is not in your list any more.', startedAt: null, screen: 'none', lines: [] };
      }
      if (!began.has(id)) began.set(id, Date.now());
      const t = frozen !== null ? frozen : (Date.now() - began.get(id)) / 1000;
      const os = demo ? (demo[1] === 'ubuntu' ? 'ubuntu' : 'alpine') : real.os || 'terminal';
      const p = plan(os);
      const text = os === 'ubuntu' ? UBUNTU : ALPINE;
      const shown = Math.max(0, Math.min(text.length, Math.round(((t - p.bootFrom) / (p.bootTo - p.bootFrom)) * text.length)));
      const base = {
        found: true, os, host: real ? real.host : 'Host #E5D2', hostName: real ? real.hostName : 'maya_pc', startedAt: new Date(began.get(id)).toISOString(),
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
      if (step[1] === 'image') pct = 20 + Math.round(Math.min(1, (t - 2) / 4) * 40);
      const start = real && real.start ? real.start : { pct, step: step[1], text: step[3] };
      const old = demo && demo[1] === 'old';
      return Object.assign(base, {
        state: ['asking', 'disk', 'image'].includes(start.step) ? 'starting' : 'booting', ready: false, start, message: '',
        screen: old ? 'none' : shown > 0 ? 'live' : 'waiting', lines: old ? [] : text.slice(0, shown),
      });
    };
  });
})();
