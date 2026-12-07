'use strict';
// Demo add-on for the "Add to My Computer" page (loaded before mock-api.js in ?mock=1). Implements every computer.*
// method of app/shared/contract-computer.js with pretend parts, live graphs and packages that move through their steps.
(function () {
  (window.fcMockAddOns = window.fcMockAddOns || []).push(({ methods, emit, push, toast, getState, addStateFields, scenario }) => {
    const HOME = 'C:\\Users\\you';
    const RESULTS = `${HOME}\\Documents\\FastCompute\\Results`;
    const NOTE = "These parts live on other computers, so Windows Task Manager can't list them. This page is your task manager for them.";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const n = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
    const r4 = (v) => Math.round(v * 10000) / 10000;
    const fail = (m) => {
      throw new Error(m);
    };
    const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
    let seq = 0;
    const id = (p) => `${p}${(++seq).toString(16).padStart(6, '0')}`;

    const KINDS = [
      { id: 'ram', label: 'RAM', title: 'Memory', unit: 'GB', amounts: [1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128], start: 8 },
      { id: 'cpu', label: 'CPU', title: 'CPU', unit: 'cores', amounts: [1, 2, 4, 6, 8, 12, 16, 24, 32], start: 4 },
      { id: 'gpu', label: 'GPU', title: 'GPU', unit: '', amounts: [1], start: 1 },
      { id: 'storage', label: 'Storage', title: 'Storage', unit: 'GB', amounts: [5, 10, 20, 50, 100, 200, 500, 1000], start: 10 },
    ];
    const TOOLS = [
      { id: 'program', label: 'Run a program', sub: 'Runs a Python script or any command.', parts: ['ram', 'cpu'], input: 'files-or-folder', icon: 'code' },
      { id: 'video', label: 'Convert a video', sub: 'Makes small MP4 videos (ffmpeg).', parts: ['cpu'], input: 'files', icon: 'play' },
      { id: 'zip', label: 'Compress files', sub: 'Packs your files into one zip file.', parts: ['cpu', 'ram'], input: 'files-or-folder', icon: 'box' },
      { id: 'gpu-render', label: 'GPU render', sub: 'Draws a picture on the GPU.', parts: ['gpu'], input: 'none', icon: 'gpu' },
      { id: 'gpu-speed', label: 'GPU speed test', sub: 'Measures how fast the GPU is.', parts: ['gpu'], input: 'none', icon: 'activity' },
      { id: 'store', label: 'Store files', sub: 'Locked and kept on 2 hosts.', parts: ['storage'], input: 'files', icon: 'storage' },
    ];
    const toolOf = (tid) => TOOLS.find((x) => x.id === tid);
    const TITLE = { ram: 'Memory', cpu: 'CPU', gpu: 'GPU', storage: 'Storage' };

    // pretend hosts: Trust Score and prices per unit (credits). hours: the host takes Bonus hours.
    const HOSTS = [
      { alias: 'E5D2', trust: 48, fast: true, hours: true, cpu: 'AMD EPYC 7443P', gpu: 'NVIDIA GeForce RTX 4080', cores: 24, ramGb: 128, sGb: 4000, core: 1.9, ram: 0.4, disk: 0.07, gpuMin: 0.7, gbDay: 0.025 },
      { alias: 'A7F3', trust: 42, fast: true, hours: true, cpu: 'AMD Ryzen 9 7950X', gpu: 'NVIDIA GeForce RTX 4090', cores: 8, ramGb: 32, sGb: 2000, core: 1.2, ram: 0.3, disk: 0.05, gpuMin: 0.8, gbDay: 0.02 },
      { alias: 'B2C9', trust: 37, fast: true, hours: false, cpu: 'Intel Core i9-12900K', gpu: 'NVIDIA GeForce RTX 3080', cores: 16, ramGb: 64, sGb: 800, core: 1.45, ram: 0.32, disk: 0.06, gpuMin: 0.6, gbDay: 0.018 },
      { alias: 'C4B8', trust: 25, fast: true, hours: true, cpu: 'AMD Ryzen 5 5600X', gpu: 'AMD Radeon RX 7800 XT', cores: 6, ramGb: 12, sGb: 500, core: 1.35, ram: 0.28, disk: 0.05, gpuMin: 0.55, gbDay: 0.022 },
      { alias: '7A6C', trust: 9, fast: false, hours: false, cpu: 'Intel Core i5-8250U', gpu: null, cores: 4, ramGb: 8, sGb: 150, core: 0.7, ram: 0.2, disk: 0.03, gpuMin: 0, gbDay: 0.012 },
    ];
    function specFor(kind, amount, h) {
      if (kind === 'ram') return { cores: 1, ramGb: amount, diskGb: 1 };
      if (kind === 'cpu') return { cores: amount, ramGb: Math.max(1, Math.min(2 * amount, h.ramGb)), diskGb: 1 };
      if (kind === 'storage') return { gb: amount };
      return {};
    }
    function perHour(kind, spec, h) {
      if (kind === 'ram' || kind === 'cpu') return Math.max(0, n(spec.cores) - (kind === 'ram' ? 1 : 0)) * h.core + n(spec.ramGb) * h.ram + (n(spec.diskGb) * h.disk) / 24;
      if (kind === 'storage') return (n(spec.gb) * h.gbDay) / 24;
      return h.gpuMin * 60;
    }
    function fits(kind, amount, h) {
      if (kind === 'ram') return h.ramGb >= amount;
      if (kind === 'cpu') return h.cores >= amount;
      if (kind === 'gpu') return !!h.gpu;
      return h.sGb >= amount;
    }
    function option(kind, amount, hosts) {
      const specs = hosts.map((h) => specFor(kind, amount, h));
      const sum = hosts.reduce((a, h, i) => a + perHour(kind, specs[i], h), 0);
      const h = hosts[0];
      return {
        optionId: hosts.map((x) => `${kind}-${x.alias}`).join('+'),
        offerIds: hosts.map((x) => `${kind}-${x.alias}`),
        hosts: hosts.map((x) => `Host #${x.alias}`),
        trust: Math.min(...hosts.map((x) => x.trust)),
        fast: hosts.every((x) => x.fast),
        reliability: 0.98,
        cpuModel: kind === 'ram' || kind === 'cpu' ? h.cpu : null,
        gpuName: kind === 'gpu' ? h.gpu : null,
        available: { cores: h.cores, ramGb: h.ramGb, diskGb: 500, gb: h.sGb },
        spec: specs[0],
        copies: hosts.length,
        perHour: r4(sum),
        cashHours: kind !== 'storage' && hosts.every((x) => x.hours),
        hoursPerHour: hosts.length,
      };
    }
    function offers(kind, amount) {
      const list = HOSTS.filter((h) => fits(kind, amount, h));
      if (!list.length) return { recommended: [], cheapest: null, cheapestId: null };
      const price = (h) => option(kind, amount, [h]).perHour;
      const byTrust = list.slice().sort((a, b) => b.trust - a.trust || price(a) - price(b));
      const byPrice = list.slice().sort((a, b) => price(a) - price(b) || b.trust - a.trust);
      if (kind === 'storage') {
        const pair = (l) => option(kind, amount, l.slice(0, 2));
        const rec = pair(byTrust);
        const cheap = pair(byPrice);
        return { recommended: [rec], cheapest: cheap.optionId === rec.optionId ? null : cheap, cheapestId: cheap.optionId };
      }
      const recommended = byTrust.slice(0, 3).map((h) => option(kind, amount, [h]));
      const cheap = option(kind, amount, [byPrice[0]]);
      return { recommended, cheapest: recommended.some((o) => o.optionId === cheap.optionId) ? null : cheap, cheapestId: cheap.optionId };
    }

    // ---------------------------------------------------------------- parts
    // Parts and packages belong to the account that added them (owner). The demo's starting parts have no owner
    // yet: the first account that is signed in takes them.
    const parts = [];
    const pkgs = [];
    let watchUntil = 0;
    let resultsFolder = RESULTS;
    const me = () => (getState().user ? getState().user.id : null);
    const mineNow = (x) => !!me() && x.owner === me();
    function claimSeeds() {
      const uid = me();
      if (!uid) return;
      for (const x of [...parts, ...pkgs]) if (!x.owner) x.owner = uid;
    }

    function walk(start, lo, hi, step, count = 60) {
      const out = [];
      let v = start;
      for (let i = 0; i < count; i++) {
        v = Math.max(lo, Math.min(hi, v + (Math.random() - 0.5) * step));
        out.push(Math.round(v * 100) / 100);
      }
      return out;
    }

    function addPart(kind, amount, host, extra) {
      const h = HOSTS.find((x) => x.alias === host) || HOSTS[0];
      const spec = specFor(kind, amount, h);
      const p = Object.assign({
        id: kind === 'storage' ? 'storage' : id('r'), kind, host: `Host #${h.alias}`, hosts: [`Host #${h.alias}`], trust: h.trust,
        state: 'ready', message: 'Ready for packages', spec, rate: r4(perHour(kind, spec, h)), owner: me(),
        spent: 0, startedAt: ago(42), points: [], cpuPct: 12, memUsedGb: Math.min(amount, 1.2), usedGb: 0, files: 0, gpuSeconds: 0,
        gpuName: h.gpu, liveSource: 'live', payWith: 'platform', expiresAt: null,
      }, extra || {});
      if (kind === 'storage') {
        p.hosts = [`Host #${h.alias}`, 'Host #B2C9'];
        p.host = `${p.hosts[0]} and ${p.hosts[1]}`;
        p.rate = r4(p.rate * 2);
      }
      parts.push(p);
      return p;
    }

    function partView(p) {
      const watching = Date.now() < watchUntil;
      const mine = pkgs.filter((x) => x.partId === p.id);
      const base = {
        id: p.id, kind: p.kind, name: TITLE[p.kind], host: p.host, hosts: p.hosts, trust: p.trust, state: p.state, message: p.message,
        expiresAt: p.state === 'requested' ? p.expiresAt : null, payWith: p.payWith,
        spec: p.spec, rate: p.rate, spent: Math.round(p.spent * 100) / 100, startedAt: p.state === 'requested' || p.state === 'declined' ? null : p.startedAt,
        packagesDone: mine.filter((x) => x.state === 'done').length, packagesRunning: mine.filter((x) => x.state === 'running').length,
        tools: TOOLS.filter((x) => x.parts.includes(p.kind)).map((x) => x.id), rentalIds: [p.id],
      };
      const ready = p.state === 'ready';
      const live = ready ? (p.liveSource === 'host' ? 'host' : watching ? 'live' : 'none') : 'off';
      const liveText = !ready ? '' : live === 'live' ? (p.kind === 'gpu' ? 'Shows when your packages use the GPU.' : p.kind === 'storage' ? `Kept on ${p.host}` : 'Live, every 3 seconds')
        : live === 'host' ? 'Reported by the host every minute' : '';
      if (p.kind === 'ram' || p.kind === 'cpu') {
        const total = p.kind === 'ram' ? p.spec.ramGb * 0.96 : p.spec.ramGb * 0.96;
        return Object.assign(base, {
          size: p.kind === 'ram' ? `${p.spec.ramGb} GB` : `${p.spec.cores} ${p.spec.cores === 1 ? 'core' : 'cores'}`,
          live, liveText,
          numbers: { cpuPct: ready ? p.cpuPct : null, memUsedGb: ready ? p.memUsedGb : null, memTotalGb: Math.round(total * 100) / 100, cores: p.spec.cores },
          graph: p.kind === 'ram' ? { label: 'Memory in use', unit: 'GB', max: Math.round(total * 100) / 100, points: p.points } : { label: 'CPU use', unit: '%', max: 100, points: p.points },
          maxPackageBytes: Math.floor(p.spec.diskGb * 1e9 * 0.4),
        });
      }
      if (p.kind === 'gpu') {
        return Object.assign(base, {
          size: p.gpuName || '', live, liveText,
          numbers: { busyPct: base.packagesRunning ? 100 : 0, gpuSeconds: Math.round(p.gpuSeconds * 10) / 10 },
          graph: { label: 'Busy with your packages', unit: '%', max: 100, points: p.points }, maxPackageBytes: 0,
        });
      }
      const quota = p.spec.gb;
      return Object.assign(base, {
        size: `${quota} GB`, live, liveText,
        numbers: { usedGb: p.usedGb, quotaGb: quota, freeGb: Math.max(0, quota - p.usedGb), files: p.files },
        graph: { label: 'Space used', unit: 'GB', max: quota, points: p.points }, maxPackageBytes: Math.floor((quota - p.usedGb) * 1e9),
      });
    }

    // ---------------------------------------------------------------- packages (one package each way)
    const FLOWS = {
      mini: ['packing', 'sending', 'opening', 'computing', 'packing-results', 'receiving', 'unpacking', 'saved'],
      gpu: ['packing', 'sending', 'computing', 'receiving', 'saved'],
      store: ['packing', 'sending', 'stored'],
      fetch: ['packing', 'sending', 'stored', 'receiving', 'unpacking', 'saved'],
    };
    const MB = 1024 * 1024;
    const fmtB = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= MB ? `${(b / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
    const plural = (c, one) => `${c} ${c === 1 ? one : `${one}s`}`;
    const flowOf = (k) => (k.partKind === 'gpu' ? 'gpu' : k.partKind === 'storage' ? (k.fetch ? 'fetch' : 'store') : 'mini');
    function pkgView(k) {
      const flow = FLOWS[flowOf(k)];
      const at = Math.max(0, flow.indexOf(k.step));
      const failedAt = k.failedStep ? flow.indexOf(k.failedStep) : at;
      const label = (s) => ({
        packing: 'Packing', sending: 'Sending package (encrypted)', opening: `Opening on ${k.host}`,
        computing: k.partKind === 'gpu' ? `Computing on ${k.host}` : 'Computing', 'packing-results': 'Packing results',
        receiving: k.partKind === 'storage' ? 'Bringing the package back' : 'Bringing results back', unpacking: 'Unpacking',
        saved: k.resultPath ? `Saved to ${k.resultPath.split('\\').pop()}` : 'Saved on your PC', stored: k.copies ? `Kept on ${k.copies} hosts` : 'Kept safe',
      })[s];
      const steps = flow.map((s, i) => {
        let state = 'waiting';
        if (k.state === 'done') state = i <= at ? 'done' : 'waiting';
        else if (k.state === 'running') state = i < at ? 'done' : i === at ? 'active' : 'waiting';
        else if (i === failedAt) state = 'failed';
        else if (i <= at) state = 'done';
        return { id: s, label: label(s), detail: (k.details && k.details[s]) || '', state };
      });
      return {
        id: k.id, name: k.name, tool: k.tool, toolLabel: toolOf(k.tool).label, partId: k.partId, partKind: k.partKind, host: k.host,
        state: k.state, message: k.message, bytes: k.bytes, files: k.files, packageBytes: { in: k.inBytes || 0, out: k.outBytes || 0 },
        resultPath: k.resultPath, startedAt: k.startedAt, endedAt: k.endedAt, exitCode: k.exitCode, output: k.output,
        canRetry: k.state === 'failed' || k.state === 'offline', canFetch: k.partKind === 'storage' && k.state === 'done' && !!k.stored,
        progress: k.state === 'running' ? k.progress : null, inputs: k.inputs, steps,
      };
    }

    // pretend compression: text-like files shrink, media hardly at all
    const packedSize = (bytes, tool) => Math.max(900, Math.round(bytes * (tool === 'video' || tool === 'store' ? 0.97 : 0.38)));
    function newPkg(tool, part, inputs, extra) {
      const name = inputs.name;
      const inBytes = tool === 'gpu-render' || tool === 'gpu-speed' ? 0 : packedSize(inputs.bytes || 0, tool);
      const details = {};
      if (inBytes) {
        details.packing = `${plural(inputs.count || 0, 'file')} \u2192 1 package, ${fmtB(inBytes)}`;
        details.sending = fmtB(inBytes);
      } else if (part.kind === 'gpu') details.packing = '1 GPU job \u2192 1 package';
      const k = Object.assign({
        id: id('p'), name, tool, partId: part.id, partKind: part.kind, host: part.host, state: 'running', step: 'packing', progress: null, owner: part.owner,
        message: 'Packing…', bytes: inputs.bytes || 0, files: inputs.count || 0, inBytes, outBytes: 0, details,
        resultPath: tool === 'store' ? null : `${resultsFolder}\\2026-12-05 10.55 ${name.replace(/\.[a-z0-9]+$/i, '').replace(/ \+ \d+ more$/, '')}`,
        startedAt: new Date().toISOString(), endedAt: null, exitCode: null, output: '', copies: 0, failedStep: null, stored: null, fetch: false,
        inputs: { files: inputs.files || [], folder: inputs.folder || null, command: inputs.command || '' },
      }, extra || {});
      pkgs.unshift(k);
      return k;
    }

    const OUTPUT = {
      program: ['Loading the data…', 'Step 1 of 3: cleaning', 'Step 2 of 3: training', 'Step 3 of 3: saving model.pkl', 'Accuracy: 94.2%', 'Done in 41 s'],
      video: ['made holiday-small.mp4'],
      zip: ['made photos.zip'],
    };
    async function runPkg(k) {
      const part = () => parts.find((p) => p.id === k.partId && p.owner === k.owner);
      const set = (step, message, progress = null) => {
        if (k.state !== 'running') return false;
        k.step = step;
        k.message = message;
        k.progress = progress;
        push();
        return true;
      };
      const mini = k.partKind === 'ram' || k.partKind === 'cpu';
      if (k.partKind !== 'gpu') {
        for (let i = 0; i <= 100; i += 25) {
          if (!set('packing', `Packing ${plural(k.files, 'file')} into 1 package… ${i}%`, i)) return;
          await sleep(220);
        }
      }
      for (let i = 0; i <= 100; i += 20) {
        if (!set('sending', k.tool === 'store' ? 'Locking and sending the package…' : `Sending the package (encrypted)… ${fmtB((k.inBytes * i) / 100)} of ${fmtB(k.inBytes)}`, k.inBytes ? i : null)) return;
        await sleep(k.inBytes ? 280 : 120);
        if (!k.inBytes) break;
      }
      if (k.tool === 'store') {
        const p = part();
        if (p) {
          p.usedGb = Math.round((p.usedGb + k.inBytes / 1e9) * 1e6) / 1e6;
          p.files += 1;
        }
        k.copies = 2;
        k.state = 'done';
        k.step = 'stored';
        k.stored = { name: `${k.name.replace(/\.[a-z0-9]+$/i, '')}.tar.gz` };
        k.details.stored = `${k.stored.name} in your storage`;
        k.message = 'Kept safe on 2 hosts. Get the files back any time.';
        k.endedAt = new Date().toISOString();
        push();
        return;
      }
      if (mini) {
        if (!set('opening', `Checking and opening the package on ${k.host}…`)) return;
        await sleep(600);
      }
      if (!set('computing', `Computing on ${k.host}…`)) return;
      const lines = OUTPUT[k.tool] || [];
      for (const line of lines) {
        await sleep(600);
        if (k.state !== 'running') return;
        k.output += `${line}\n`;
        emit('computer.output', { packageId: k.id, data: `${line}\n` });
        push();
      }
      if (!mini) {
        await sleep(1200);
        const p = part();
        if (p) p.gpuSeconds += 1.8;
      }
      k.details.computing = mini ? `${(lines.length * 0.6).toFixed(1)} s` : '1.8 s';
      k.outBytes = mini ? Math.max(700, Math.round(k.inBytes * 0.4)) : 1.2e6;
      if (mini) {
        if (!set('packing-results', 'Packing the results into 1 package…')) return;
        await sleep(500);
        k.details['packing-results'] = `2 files \u2192 1 package, ${fmtB(k.outBytes)}`;
      }
      for (let i = 0; i <= 100; i += 25) {
        if (!set('receiving', `Bringing the results back… ${fmtB((k.outBytes * i) / 100)} of ${fmtB(k.outBytes)}`, i)) return;
        await sleep(250);
      }
      k.details.receiving = fmtB(k.outBytes);
      if (mini) {
        if (!set('unpacking', 'Checking and unpacking the results…', 50)) return;
        await sleep(400);
        k.details.unpacking = '2 files';
      }
      k.state = 'done';
      k.step = 'saved';
      k.endedAt = new Date().toISOString();
      k.message = k.tool === 'gpu-speed' ? '18.6 TFLOPS. About 25× faster than this PC.' : k.tool === 'gpu-render' ? 'Drew a 1920 × 1080 picture.' : 'Done! 2 files came back.';
      const mineStill = mineNow(k);
      if (mineStill) getState().user.credits = Math.max(0, getState().user.credits - 0.08);
      push();
      if (mineStill) toast('success', `Package done: ${k.name}`);
    }

    async function fetchPkg(k) {
      Object.assign(k, { state: 'running', fetch: true, step: 'receiving', progress: 0, endedAt: null, resultPath: `${resultsFolder}\\2026-12-05 11.20 ${k.name.replace(/\.[a-z0-9]+$/i, '')}` });
      for (let i = 0; i <= 100; i += 20) {
        k.progress = i;
        k.message = `Bringing the package back… ${i}%`;
        push();
        await sleep(250);
      }
      k.details.receiving = fmtB(k.inBytes);
      k.step = 'unpacking';
      k.message = 'Checking and unpacking your files…';
      push();
      await sleep(500);
      k.details.unpacking = plural(k.files, 'file');
      k.state = 'done';
      k.step = 'saved';
      k.message = `Your files are back: ${plural(k.files, 'file')}.`;
      k.endedAt = new Date().toISOString();
      push();
    }

    // ---------------------------------------------------------------- scenarios
    const done = (extra) => Object.assign({ state: 'done', step: 'saved', endedAt: ago(5) }, extra);
    function seedBusy() {
      const ram = addPart('ram', 32, 'A7F3', { points: walk(9.5, 6, 14, 1.2), memUsedGb: 9.8, cpuPct: 18, spent: 1.24, startedAt: ago(73) });
      const cpu = addPart('cpu', 8, 'B2C9', { points: walk(55, 20, 96, 14), cpuPct: 62, memUsedGb: 5.1, spent: 4.87, startedAt: ago(48) });
      const gpu = addPart('gpu', 1, 'E5D2', { points: walk(0, 0, 0, 0).map((v, i) => (i > 40 && i < 52 ? 100 : 0)), gpuSeconds: 41.5, payWith: 'cash_hours', rate: 1, spent: 0.33, startedAt: ago(20) });
      const st = addPart('storage', 10, 'E5D2', { points: walk(2.3, 2.3, 2.4, 0).map(() => 2.41), usedGb: 2.41, files: 4, spent: 0.31, startedAt: ago(3000) });
      newPkg('program', cpu, { name: 'train.py', bytes: 48.2e6, count: 37 }, { step: 'computing', message: `Computing on ${cpu.host}…`, output: 'Loading the data…\nStep 1 of 3: cleaning\n' });
      const v = newPkg('video', cpu, { name: 'birthday.mov', bytes: 312e6, count: 1 }, done({ message: 'Done! 1 file came back.', output: 'made birthday-small.mp4\n' }));
      Object.assign(v.details, { computing: '1 min 52 s', 'packing-results': `1 file \u2192 1 package, ${fmtB(41.6e6)}`, receiving: fmtB(41.6e6), unpacking: '1 file' });
      v.outBytes = 41.6e6;
      const g = newPkg('gpu-render', gpu, { name: 'GPU render', bytes: 0, count: 0 }, done({ message: 'Drew a 1920 × 1080 picture.', endedAt: ago(9) }));
      Object.assign(g.details, { computing: '0.4 s', receiving: fmtB(1.2e6) });
      newPkg('store', st, { name: 'tax papers + 3 more', bytes: 2.3e6, count: 4 }, done({ step: 'stored', copies: 2, stored: { name: 'tax papers + 3 more.tar.gz' }, message: 'Kept safe on 2 hosts. Get the files back any time.', endedAt: ago(30) }))
        .details.stored = 'tax papers + 3 more.tar.gz in your storage';
      newPkg('program', ram, { name: 'analyze.py', bytes: 2.1e6, count: 2 }, { state: 'failed', step: 'saved', failedStep: 'computing', exitCode: 1, message: 'Your program stopped with an error (code 1). See output.txt in the result folder.', endedAt: ago(12), output: 'Traceback (most recent call last):\n  File "analyze.py", line 12, in <module>\n    import pandas\nModuleNotFoundError: No module named \'pandas\'\n' });
      pkgs.reverse();
    }
    function seedErrors() {
      const ram = addPart('ram', 16, 'A7F3', { state: 'offline', message: 'Host went offline. Nothing on your PC depends on it, so your PC is fine.', points: walk(4, 3, 6, 0.8), spent: 2.4 });
      addPart('gpu', 1, 'C4B8', { state: 'error', message: "Couldn't start this part: the host stopped answering. Find another host or stop it.", points: [], spent: 0.05 });
      addPart('cpu', 2, 'B2C9', { state: 'starting', message: 'Unlocking your private disk…', points: [] });
      // Paid with Bonus hours: one still waiting for the host, one the host said no to.
      addPart('cpu', 4, 'E5D2', { state: 'requested', message: '', payWith: 'cash_hours', rate: 1, expiresAt: new Date(Date.now() + 6 * 60000).toISOString(), points: [] });
      addPart('gpu', 1, 'A7F3', { state: 'declined', message: 'Host #A7F3 said no. Nothing was used. Try another host.', payWith: 'cash_hours', rate: 1, points: [] });
      newPkg('program', ram, { name: 'render-frames.py', bytes: 18.4e6, count: 12 }, { state: 'offline', step: 'computing', message: 'Host #A7F3 went offline. Your files are safe on your PC.', endedAt: ago(1), output: 'frame 1 of 240\nframe 2 of 240\n' });
      newPkg('video', ram, { name: 'big-movie.mkv', bytes: 1.8e9, count: 1 }, { state: 'failed', step: 'packing', details: {}, inBytes: 0, message: "This host's mini-PC can't do video yet. Try another part.", endedAt: ago(3), resultPath: null });
    }
    if (scenario === 'busy') seedBusy();
    else if (scenario === 'errors') seedErrors();

    // ---------------------------------------------------------------- live graphs (pretend samples while the page watches)
    setInterval(() => {
      const watching = Date.now() < watchUntil;
      let changed = false;
      for (const p of parts) {
        if (p.state === 'requested' && p.expiresAt && Date.parse(p.expiresAt) <= Date.now()) {
          Object.assign(p, { state: 'declined', expiresAt: null, message: `${p.host} did not answer in time. Nothing was used.` });
          changed = true;
        }
        if (p.state !== 'ready') continue;
        // Bonus hours tick in real time; credits use the demo's 30x clock.
        p.spent += p.payWith === 'cash_hours' ? p.rate / 3600 : (p.rate * 30) / 3600;
        if (!watching || !mineNow(p)) continue;
        if (p.kind === 'ram') {
          p.memUsedGb = Math.max(0.4, Math.min(p.spec.ramGb * 0.9, p.memUsedGb + (Math.random() - 0.45) * 0.6));
          p.cpuPct = Math.max(1, Math.min(99, p.cpuPct + (Math.random() - 0.5) * 12));
          p.points = [...p.points, Math.round(p.memUsedGb * 100) / 100].slice(-60);
        } else if (p.kind === 'cpu') {
          p.cpuPct = Math.max(2, Math.min(99, p.cpuPct + (Math.random() - 0.5) * 22));
          p.memUsedGb = Math.max(0.3, Math.min(p.spec.ramGb * 0.9, p.memUsedGb + (Math.random() - 0.5) * 0.4));
          p.points = [...p.points, Math.round(p.cpuPct * 10) / 10].slice(-60);
        } else if (p.kind === 'gpu') {
          p.points = [...p.points, pkgs.some((k) => k.partId === p.id && k.state === 'running') ? 100 : 0].slice(-60);
        } else {
          p.points = [...p.points, p.usedGb].slice(-60);
        }
        changed = true;
      }
      if (changed) push();
    }, 1000);

    addStateFields(() => {
      const user = getState().user;
      const base = { note: NOTE, resultsFolder, tools: TOOLS, kinds: KINDS, sampleSeconds: 3 };
      if (!user) return { computer: Object.assign(base, { ready: false, watching: false, parts: [], packages: [] }) };
      claimSeeds();
      return { computer: Object.assign(base, { ready: true, watching: Date.now() < watchUntil, parts: parts.filter(mineNow).map(partView), packages: pkgs.filter(mineNow).map(pkgView) }) };
    });

    // ---------------------------------------------------------------- methods
    const needUser = () => {
      if (!getState().user) fail('Please sign in first (it is free and gives you 200 credits).');
    };
    const DEMO_FILES = {
      program: { files: [`${HOME}\\Projects\\model\\train.py`, `${HOME}\\Projects\\model\\data.csv`, `${HOME}\\Projects\\model\\settings.json`], names: ['train.py', 'data.csv', 'settings.json'], bytes: 48.2e6, command: "python3 'train.py'" },
      video: { files: [`${HOME}\\Videos\\holiday.mov`], names: ['holiday.mov'], bytes: 412e6, command: '' },
      zip: { files: [`${HOME}\\Pictures\\beach.jpg`, `${HOME}\\Pictures\\party.jpg`], names: ['beach.jpg', 'party.jpg'], bytes: 8.4e6, command: '' },
      store: { files: [`${HOME}\\Documents\\taxes-2026.pdf`], names: ['taxes-2026.pdf'], bytes: 2.3e6, command: '' },
    };

    // Lookups only see the signed-in account's parts and packages.
    const myPart = (pid) => parts.find((x) => x.id === pid && mineNow(x));
    const myPkg = (pid) => pkgs.find((x) => x.id === pid && mineNow(x));

    Object.assign(methods, {
      'computer.offers': async ({ kind, amount }) => {
        needUser();
        const k = KINDS.find((x) => x.id === kind);
        if (!k) fail('Pick RAM, CPU, GPU or storage.');
        const a = kind === 'gpu' ? 1 : n(amount);
        if (!k.amounts.includes(a)) fail(`Pick one of the ${k.label} amounts in the list.`);
        await sleep(350);
        const user = getState().user;
        return Object.assign({ kind, amount: a, hostsFound: HOSTS.length, balance: Math.round(user.credits * 100) / 100, cashHours: Math.round(n(user.cashHours) * 100) / 100 }, offers(kind, a));
      },
      'computer.addPart': async ({ kind, amount, offerIds, payWith, agreeRules }) => {
        needUser();
        // RAM, CPU and storage parts start a mini-PC: the FastCompute rules must be agreed to (like the engine).
        const rulesVersion = String(((getState().legal || {}).rulesVersion) || '');
        if (kind !== 'gpu' && (!rulesVersion || String(agreeRules || '') !== rulesVersion)) fail('Please agree to the FastCompute rules first.');
        const ids = Array.isArray(offerIds) ? offerIds : [];
        const h = HOSTS.find((x) => ids[0] && ids[0].endsWith(x.alias));
        if (!h) fail('That host is not free any more. Pick another one.');
        const hours = payWith === 'cash_hours';
        if (hours) {
          if (kind === 'storage') fail('Storage is paid with credits only.');
          if (!h.hours) fail(`Host #${h.alias} does not take Bonus hours. Pay with credits instead.`);
          if (n(getState().user.cashHours) < 0.25) fail('You need at least 0.25 Bonus hours (15 minutes) to pay with them.');
        } else if (getState().user.credits < 1) fail('You need at least 1 credit to start. Share your PC to earn more.');
        await sleep(400);
        if (hours) {
          const p = addPart(kind, kind === 'gpu' ? 1 : n(amount), h.alias, {
            state: 'requested', message: '', payWith: 'cash_hours', rate: 1, startedAt: null, points: [],
            expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
          });
          // The demo host says yes after a few seconds.
          setTimeout(() => {
            if (p.state !== 'requested') return;
            const slow = kind === 'ram' || kind === 'cpu';
            Object.assign(p, { state: slow ? 'starting' : 'ready', message: slow ? `${p.host} said yes. Starting your mini-PC…` : 'Ready for packages', expiresAt: null, startedAt: new Date().toISOString() });
            push();
            if (slow) {
              setTimeout(() => {
                if (p.state !== 'starting') return;
                Object.assign(p, { state: 'ready', message: 'Ready for packages', startedAt: new Date().toISOString() });
                push();
              }, 2500);
            }
          }, 5000);
          push();
          toast('info', `Asked ${p.host}. They have 10 minutes to say yes.`);
          return { partId: p.id, rentalIds: [p.id], state: 'requested' };
        }
        if (kind === 'storage') {
          const old = myPart('storage');
          if (old && old.state !== 'ended') {
            old.spec = { gb: old.spec.gb + n(amount) };
            push();
            toast('success', 'Your Storage part grew.');
            return { partId: 'storage', rentalIds: [id('r')], state: 'starting' };
          }
          if (old) parts.splice(parts.indexOf(old), 1);
        }
        const p = addPart(kind, kind === 'gpu' ? 1 : n(amount), h.alias, {
          state: kind === 'ram' || kind === 'cpu' ? 'starting' : 'ready',
          message: kind === 'ram' || kind === 'cpu' ? 'Starting your mini-PC…' : 'Ready for packages',
          startedAt: new Date().toISOString(), points: [],
        });
        if (kind === 'ram' || kind === 'cpu') {
          setTimeout(() => {
            if (p.state !== 'starting') return;
            p.state = 'ready';
            p.message = 'Ready for packages';
            p.startedAt = new Date().toISOString();
            push();
          }, 2500);
        }
        push();
        toast('success', `Adding your ${kind === 'storage' ? 'Storage' : kind.toUpperCase()} part.`);
        return { partId: p.id, rentalIds: [p.id], state: 'starting' };
      },
      'computer.removePart': ({ partId }) => {
        needUser();
        const p = myPart(partId);
        if (!p) fail('That part is already gone.');
        const asking = p.state === 'requested';
        p.state = 'ended';
        p.expiresAt = null;
        p.message = asking ? 'You cancelled the request. Nothing was used.' : 'You stopped it.';
        for (const k of pkgs) {
          if (k.partId === p.id && k.owner === p.owner && k.state === 'running') {
            k.state = 'failed';
            k.message = 'This part was stopped, so the package could not finish. Your files are safe on your PC.';
          }
        }
        push();
        return {};
      },
      'computer.dismissPart': ({ partId }) => {
        const p = myPart(partId);
        if (!p) return {};
        if (p.state !== 'ended' && p.state !== 'declined') fail('Stop this part first.');
        parts.splice(parts.indexOf(p), 1);
        push();
        return {};
      },
      'computer.watch': ({ on }) => {
        watchUntil = on ? Date.now() + 120000 : 0;
        push();
        return { watching: !!on, seconds: 3 };
      },
      'computer.pickFiles': async ({ tool }) => {
        needUser();
        await sleep(200);
        const d = DEMO_FILES[tool] || DEMO_FILES.program;
        return { files: d.files, folder: null, count: d.files.length, bytes: d.bytes, names: d.names, command: tool === 'program' ? d.command : '' };
      },
      'computer.pickFolder': async ({ tool }) => {
        needUser();
        await sleep(200);
        return { files: [], folder: `${HOME}\\Projects\\website`, count: 37, bytes: 21.7e6, names: ['index.html', 'build.py', 'css/site.css', 'img/logo.png', 'img/hero.jpg', 'README.md'], command: tool === 'program' ? "python3 'build.py'" : '' };
      },
      'computer.send': ({ tool, partId, files, folder, command }) => {
        needUser();
        const t = toolOf(tool);
        if (!t) fail('Pick what the package should do.');
        const p = myPart(partId);
        if (!p) fail('Pick a part to send the package to.');
        if (!t.parts.includes(p.kind)) fail(`${t.label} needs a ${t.parts.map((k) => KINDS.find((x) => x.id === k).label).join(' or ')} part.`);
        if (p.state !== 'ready') fail(p.state === 'offline' ? `${p.host} is offline right now. Try again when it is back.` : 'This part is not ready yet. Wait until it says Ready.');
        const list = Array.isArray(files) ? files : [];
        if (t.input !== 'none' && !list.length && !folder && !(tool === 'program' && String(command || '').trim())) fail('Pick the files to send first.');
        const base = (f) => String(f).split('\\').pop();
        let name = t.label;
        if (folder) name = base(folder);
        else if (list.length) name = list.length > 1 ? `${base(list[0])} + ${list.length - 1} more` : base(list[0]);
        else if (tool === 'program') name = String(command).trim().split(/\s+/)[0];
        const demo = DEMO_FILES[tool];
        const k = newPkg(tool, p, { name, bytes: folder ? 21.7e6 : demo ? demo.bytes : 0, count: folder ? 37 : list.length, files: list, folder, command });
        push();
        runPkg(k);
        return { packageId: k.id };
      },
      'computer.retry': ({ packageId }) => {
        const k = myPkg(packageId);
        if (!k) fail('That package is gone.');
        if (k.state === 'running') fail('That package is still running.');
        if (k.partKind === 'storage' && k.stored) {
          fetchPkg(k);
          return { packageId: k.id };
        }
        const p = myPart(k.partId);
        if (!p || p.state !== 'ready') fail(p && p.state === 'offline' ? `${p.host} is offline right now. Try again when it is back.` : 'This part is not ready yet.');
        pkgs.splice(pkgs.indexOf(k), 1);
        const again = newPkg(k.tool, p, { name: k.name, bytes: k.bytes, count: k.files, files: k.inputs.files, folder: k.inputs.folder, command: k.inputs.command });
        push();
        runPkg(again);
        return { packageId: again.id };
      },
      'computer.fetch': ({ packageId }) => {
        needUser();
        const k = myPkg(packageId);
        if (!k || k.partKind !== 'storage' || !k.stored) fail('That package is not in your storage.');
        if (k.state === 'running') fail('That package is busy right now.');
        fetchPkg(k);
        return { packageId: k.id };
      },
      'computer.removePackage': ({ packageId }) => {
        const k = myPkg(packageId);
        if (k && k.state === 'running') fail('Wait until the package is finished.');
        if (k) pkgs.splice(pkgs.indexOf(k), 1);
        push();
        return {};
      },
      'computer.openResult': ({ packageId }) => {
        const k = myPkg(packageId);
        if (!k || !k.resultPath) fail('This package has no result folder.');
        toast('info', `(Demo) Explorer would open ${k.resultPath}`);
        return {};
      },
      'computer.openResultsFolder': () => {
        toast('info', `(Demo) Explorer would open ${resultsFolder}`);
        return {};
      },
      'computer.chooseResultsFolder': async () => {
        needUser();
        await sleep(200);
        resultsFolder = 'D:\\FastCompute Results';
        push();
        return { folder: resultsFolder };
      },
    });
  });
})();
