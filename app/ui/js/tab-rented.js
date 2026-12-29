'use strict';
// "Rented": every running rental this PC is part of, live: who rents it, who hosts it, who is the backup.
// Data: state.rented (app/shared/contract.js). Names, parts and pictures come from other people: they are cleaned,
// shortened and only ever shown as text. The moving parts (look/rented.css) use nothing but transform and opacity, and
// stand still while the page or the window is hidden and with "reduce motion".
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};

  // ---------------------------------------------------------------- the data
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  // Line breaks, control characters and marks that turn the reading direction around never reach the page.
  const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
  const clean = (v, max = 80) => [...(typeof v === 'string' ? v : '').replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
  const number = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim()) ? (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : null) : null);
  const when = (v) => {
    const ms = typeof v === 'number' ? v : Date.parse(v || '');
    return Number.isFinite(ms) ? ms : null;
  };
  const person = (v) => ({ name: clean(obj(v).name), avatar: obj(v).avatar });
  const partSizes = (v) => ({ cores: number(v.cores), ramMb: number(v.ramMb), diskGb: number(v.diskGb), gpuName: clean(v.gpuName) });

  function entryOf(raw) {
    const r = obj(raw);
    const id = clean(r.id, 100);
    if (!id) return null;
    const role = r.role === 'host' || r.role === 'backup' ? r.role : 'renter';
    const host = obj(r.host);
    const b = obj(r.backup);
    const ask = obj(r.ask);
    return {
      id,
      role,
      kind: clean(r.kind, 20),
      name: role === 'renter' ? clean(r.name) : '',
      state: r.state === 'starting' || r.state === 'failover' ? r.state : 'active',
      startedAt: when(r.startedAt),
      readyAt: when(r.readyAt),
      leavesAt: when(r.leavesAt),
      spec: partSizes(obj(r.spec)),
      renter: person(r.renter),
      host: { ...person(host), since: when(host.since), gone: when(host.goneSince), pc: { ...partSizes(obj(host.pc)), cpuModel: clean(obj(host.pc).cpuModel) } },
      price: number(r.pricePerHour),
      pay: clean(r.pay, 20),
      free: r.free === true,
      storage: { price: number(obj(r.storage).price), renewsAt: when(obj(r.storage).renewsAt) },
      backup: {
        ...person(b), on: b.on === true, why: clean(b.why, 20), since: when(b.since), until: when(b.until), ready: b.ready === true,
        copyAt: when(b.copyAt), price: number(b.pricePerHour), extra: number(b.extraPerHour) || 0, pct: number(b.extraPct) ?? FC.BACKUP.copyExtra, over: b.over === true,
      },
      ask: number(ask.after) === null ? null : { before: number(ask.before), after: number(ask.after) },
      switches: (Array.isArray(r.switches) ? r.switches : []).map(obj).map((x) => ({
        at: when(x.at), from: clean(x.fromName), to: clean(x.toName), reason: clean(x.reason, 60),
        before: number(x.priceBefore), after: number(x.priceAfter), copy: when(x.copyAt),
      })),
      old: false,
    };
  }

  // An older hub sends no list. Then my own running rentals still show, with what this PC knows about them.
  function ownRentals(s) {
    return (Array.isArray(s.rentals) ? s.rentals : [])
      .filter((r) => r && ['minipc', 'gpu', 'storage'].includes(r.kind) && ['starting', 'booting', 'active', 'failover'].includes(r.state))
      .map((r) => {
        const spec = obj(r.spec);
        const storage = r.kind === 'storage';
        const free = storage ? r.storageCost === 0 : r.ratePerHour === 0 && r.payWith !== 'cash_hours';
        const e = entryOf({
          id: r.id, kind: r.kind, state: r.state === 'booting' ? 'starting' : r.state, startedAt: r.startedAt,
          name: r.kind === 'minipc' ? FC.osName(r.os, r.edition) : '',
          spec: { cores: spec.cores, ramMb: number(spec.ramGb) === null ? null : number(spec.ramGb) * 1024, diskGb: storage ? spec.gb : spec.diskGb, gpuName: r.gpuName },
          renter: s.user, host: { name: r.hostName || r.host }, pricePerHour: storage ? null : r.ratePerHour, pay: r.payWith, free,
          storage: storage ? { price: r.storageCost, renewsAt: r.storageRenewsAt } : null,
          backup: { on: r.backup === true, why: r.kind !== 'minipc' ? '' : free ? 'free' : 'off' },
          switches: (Array.isArray(r.backupHistory) ? r.backupHistory : []).map((x) => ({ at: obj(x).at })).reverse(),
        });
        return e && Object.assign(e, { old: true });
      })
      .filter(Boolean);
  }

  function listOf(s) {
    if (!s) return [];
    const list = [];
    for (const raw of Array.isArray(s.rented) ? s.rented : []) {
      const e = entryOf(raw);
      if (e && !list.some((x) => x.id === e.id && x.role === e.role)) list.push(e);
    }
    return list.some((e) => e.role === 'renter') ? list : [...ownRentals(s), ...list];
  }

  // ---------------------------------------------------------------- words
  const two = (n) => String(n).padStart(2, '0');
  // 8049000 ms -> [['2', 'h'], ['14', 'min'], ['09', 's']]
  function clock(ms) {
    const total = Math.max(0, Math.floor(num(ms) / 1000));
    const days = Math.floor(total / 86400);
    const hours = Math.floor(total / 3600) % 24;
    const min = Math.floor(total / 60) % 60;
    const out = [];
    if (days) out.push([String(days), days === 1 ? 'day' : 'days']);
    if (total >= 3600) out.push([String(hours), 'h']);
    if (total >= 60) out.push([total >= 3600 ? two(min) : String(min), 'min']);
    out.push([total >= 60 ? two(total % 60) : String(total % 60), 's']);
    return out;
  }
  // 751000 ms -> "13 min"
  const countdown = (ms) => `${Math.max(1, Math.ceil(num(ms) / 60000))} min`;
  const cut = (text, max) => ([...text].length > max ? `${[...text].slice(0, max - 1).join('').trimEnd()}…` : text);
  // Two decimals, and four when it is less than 0.01.
  const neat = (v) => Number(num(v).toFixed(num(v) < 0.01 ? 4 : 2));
  const short = (v) => fmt.price(neat(v)).replace(/\.00$/, '');
  const same = (a, b) => a === null || b === null || neat(a) === neat(b);
  const perHour = (v) => `${short(v)} ${neat(v) === 1 ? 'credit' : 'credits'} per hour`;
  const gb = (v) => String(Math.round(v * 10) / 10);
  const thing = (e) => ({ gpu: 'graphics card', storage: 'storage' }[e.kind] || 'PC');
  // What the PC itself costs, without the extra for the backup copy.
  const ownPrice = (e) => (e.price === null ? null : Math.round((e.price - e.backup.extra) * 1e6) / 1e6);
  const nameOr = (name, other, max = 28) => cut(name, max) || other;
  const last = (e) => e.switches[e.switches.length - 1] || null;
  const atText = (ms, now = Date.now()) => {
    if (ms === null) return '';
    const day = fmt.date(ms);
    return new Date(ms).toDateString() === new Date(now).toDateString() ? fmt.time(ms) : `${day}, ${fmt.time(ms)}`;
  };

  // "Intel(R) Core(TM) i7-10700K CPU @ 3.80GHz" -> "Intel Core i7-10700K"
  const cpuName = (v) => v.replace(/\((R|TM|C)\)/gi, '').replace(/\s+@.*$/, '').replace(/\s+(\d+-Core\s+)?(Processor|CPU)\b.*$/i, '').replace(/\s+/g, ' ').trim();

  // "NVIDIA GeForce RTX 3060 Laptop GPU" -> "RTX 3060", "Intel(R) Arc(TM) Graphics" -> "Intel Arc Graphics"
  const cardName = (v) => v.replace(/\((R|TM|C)\)/gi, '').replace(/^NVIDIA\s+(GeForce\s+)?/i, '').replace(/^AMD\s+(?=Radeon)/i, '')
    .replace(/\s+with Max-Q Design$/i, '').replace(/\s+(Laptop\s+)?GPU$/i, '').replace(/\s+/g, ' ').trim();

  // The host's real parts and how much of each is rented. Rented parts come first (the lines start there).
  function partsOf(e) {
    const { pc } = e.host;
    const { spec } = e;
    const of = (mine, all, unit) => (mine ? `${all ? `${gb(mine)} of ${gb(all)}` : gb(mine)} ${unit} rented` : `${gb(all)} ${unit}`);
    // Nobody knows how big the whole disk is, only how much of it is shared. So the disk never says "10 of 20 GB".
    const disk = spec.diskGb ? `${gb(spec.diskGb)} GB rented` : 'Not rented';
    // Rented storage is only that: the other parts of the PC have nothing to do with it.
    if (e.kind === 'storage') return pc.diskGb || spec.diskGb ? [{ id: 'disk', icon: 'storage', name: 'Storage', sub: disk, on: !!spec.diskGb }] : [];
    const parts = [];
    if (pc.cpuModel || pc.cores || spec.cores) {
      const sub = pc.cores || spec.cores ? of(spec.cores, pc.cores, (pc.cores || spec.cores) === 1 ? 'core' : 'cores') : '';
      parts.push({ id: 'cpu', icon: 'cpu', name: cpuName(pc.cpuModel) || 'Processor', sub, on: !!spec.cores });
    }
    if (pc.ramMb || spec.ramMb) parts.push({ id: 'ram', icon: 'ram', name: 'Memory', sub: of((spec.ramMb || 0) / 1024, (pc.ramMb || 0) / 1024, 'GB'), on: !!spec.ramMb });
    if (pc.diskGb || spec.diskGb) parts.push({ id: 'disk', icon: 'storage', name: 'Disk', sub: disk, on: !!spec.diskGb });
    if (pc.gpuName || spec.gpuName) parts.push({ id: 'gpu', icon: 'gpu', name: cardName(spec.gpuName || pc.gpuName), sub: spec.gpuName ? 'Graphics, rented' : 'Graphics, not rented', on: !!spec.gpuName });
    return parts.sort((a, b) => Number(b.on) - Number(a.on));
  }

  // What the renter gets, as short chips.
  function rentedParts(e) {
    const { spec } = e;
    return [
      spec.cores ? fmt.plural(Number(gb(spec.cores)), 'core', 'cores') : '',
      spec.ramMb ? `${gb(spec.ramMb / 1024)} GB RAM` : '',
      spec.diskGb ? `${gb(spec.diskGb)} GB ${e.kind === 'storage' ? 'storage' : 'disk'}` : '',
      cardName(spec.gpuName),
    ].filter(Boolean);
  }

  // "Up for": since it could be used. While it moves or starts again it is not up, so the clock shows the whole rental.
  function clockLabel(e) {
    if (e.ask || e.kind === 'storage' || e.state === 'failover') return 'Rented for';
    if (e.state === 'active') return 'Up for';
    return e.switches.length || e.role === 'backup' ? 'Rented for' : 'Starting for'; // (the backup is not told about moves)
  }
  const upSince = (e) => (clockLabel(e) === 'Up for' && e.readyAt) || e.startedAt;

  function priceText(e) {
    if (e.ask) return 'Nothing is charged right now';
    if (e.free) return 'Free';
    if (e.pay === 'cash_hours') return 'Paid with Bonus hours';
    const mine = e.role === 'renter';
    if (e.kind === 'storage') {
      const { price } = e.storage;
      if (price === null) return mine && !e.old ? 'Already paid' : '';
      return `${mine ? 'You pay ' : ''}${short(price)} ${neat(price) === 1 ? 'credit' : 'credits'} every 30 days`;
    }
    // "up to": a PC that has little to do costs less.
    if (e.price === null) return '';
    if (e.role === 'host') return `You earn up to ${perHour(e.price)}`; // (after the platform fee)
    // While it starts or moves it costs nothing yet (the hub waits at most 15 minutes for the renter's app).
    return `${mine && e.state === 'active' ? 'You pay up to' : 'Up to'} ${perHour(e.price)}`;
  }

  // The small line under the price: what is in it, or what comes on top as soon as a backup PC keeps a copy.
  function priceNote(e) {
    if (e.role !== 'renter' || e.ask || e.free || e.pay === 'cash_hours') return '';
    if (e.kind === 'storage') return e.storage.price !== null && e.storage.renewsAt !== null ? `Next payment: ${fmt.date(e.storage.renewsAt)}` : '';
    if (e.old || !e.price) return '';
    const b = e.backup;
    // (the rest of the sum: the two numbers always add up to the one above)
    if (b.extra) return `${short(ownPrice(e))} for the PC, ${short(neat(e.price) - neat(ownPrice(e)))} for the backup copy`;
    if (b.on) return `${short(Math.round(e.price * (100 + b.pct) * 1e4) / 1e6)} when the backup PC has a copy`;
    return b.why === 'searching' ? `${b.pct}% more when a backup PC has a copy` : '';
  }

  function stateOf(e) {
    if (e.ask) return [e.role === 'renter' ? 'Waiting for your answer' : 'Waiting for the renter', 'amber'];
    if (e.host.gone !== null) return ['Not answering', 'amber'];
    if (e.state === 'starting') return ['Starting', 'amber'];
    if (e.state === 'failover') return [{ host: 'Moving to your PC', backup: 'Moving to a new host' }[e.role] || 'Moving to the backup PC', 'amber'];
    if (e.leavesAt !== null && e.role !== 'host') return ['Host leaves soon', 'amber'];
    return [e.kind === 'storage' ? 'Ready' : 'Running', 'green'];
  }

  // "21 more minutes"
  function minutesLeft(until, now) {
    const min = Math.ceil((until - now) / 60000);
    return min === 1 ? '1 more minute' : `${min} more minutes`;
  }
  const leaveCost = () => `you lose ${FC.BACKUP.leave} Trust Score points. From the ${FC.BACKUP.againFrom}rd time in a row, you lose ${FC.BACKUP.leaveAgain}.`;

  // The host's PC is silent. The hub moves a PC to its backup after a few minutes, and ends it after 15 without one.
  function goneText(e, host) {
    const start = `The PC of ${host} has not answered since ${atText(e.host.gone)}.`;
    if (e.kind === 'storage') return `${start} You can't open your files right now. If it stays away for 7 days, the rental ends and you get credits back for the days left.`;
    if (e.kind === 'gpu') return `${start} You pay nothing while it is away. If it stays away, the rental ends.`;
    if (e.backup.on) return `${start} If it stays away, your PC moves to the backup PC in a few minutes, and you pay nothing for this time.`;
    return `${start} If it is not back by ${atText(e.host.gone + 15 * 60000)}, the rental ends and you pay nothing for this time.`;
  }

  // The host said when it stops sharing (at most an hour before).
  function leavingText(e, host) {
    const start = `${host} stops sharing at ${fmt.time(e.leavesAt)}.`;
    if (e.kind === 'storage') return `${start} Then the rental ends. Download your files before that.`;
    if (e.kind === 'gpu') return `${start} Then this graphics card stops.`;
    if (!e.backup.on) return `${start} Then the rental ends. Save your files before that.`;
    return `${start} Then your PC moves to the backup PC by itself${e.free || e.pay === 'cash_hours' ? '' : ", and that PC's own price counts"}. Save your work before that.`;
  }

  // The two lines on top of the card, from the reader's side.
  function headOf(e, now = Date.now()) {
    const renter = nameOr(e.renter.name, 'Someone', 40);
    const host = nameOr(e.host.name, 'the host', 40);
    const backup = nameOr(e.backup.name, 'the backup PC', 40);
    const move = last(e);
    const here = move && move.to && move.to === e.host.name; // (an older hub doesn't say where it goes or if a copy was ready)
    if (e.role === 'backup') {
      const { until } = e.backup;
      const turn = until === null ? `Please keep your PC on. If you leave, ${leaveCost()}`
        : until <= now ? 'Your turn is over. The next backup PC is being picked.'
          : `You are the backup for ${minutesLeft(until, now)}. If you leave before that, ${leaveCost()}`;
      return {
        title: `You are the backup for ${nameOr(e.host.name, renter, 40)}`,
        // While it moves, the last backup is already the new host: this PC is the next backup.
        text: e.state === 'failover' ? `The PC is moving to a new host. Your PC is the next backup. ${turn}`
          : e.leavesAt !== null ? `${nameOr(e.host.name, 'The host', 40)} stops sharing at ${fmt.time(e.leavesAt)}. Then your PC takes over. ${turn}` : turn,
      };
    }
    if (e.role === 'host') {
      const keep = e.kind === 'storage' ? `Please keep your PC on, so ${renter} can reach the files.`
        : `Please keep your PC on. If it goes off, ${e.backup.on ? `${backup} takes over` : 'the rental ends'}.`;
      return {
        title: `${renter} rents your ${thing(e)}`,
        text: e.ask ? `${renter} must say yes to your price first. Please keep your PC on.`
          : e.leavesAt !== null ? `You stop sharing at ${fmt.time(e.leavesAt)}. Then ${e.backup.on ? `${backup} takes over` : 'the rental ends'}. Please keep your PC on until then.`
          : e.state === 'starting' ? `Your PC is getting it ready for ${renter}. Please keep it on.`
            : e.state === 'failover' ? 'It is moving to your PC right now. Please keep it on.'
              : move && move.from ? `You took over from ${nameOr(move.from, 'the first host')}. ${keep}` : keep,
      };
    }
    return {
      title: e.name || `Your rented ${thing(e)}`,
      text: e.ask ? 'It waits for your answer.' : e.host.gone !== null ? goneText(e, host)
        : e.leavesAt !== null ? leavingText(e, nameOr(e.host.name, 'The host', 40))
        : e.state === 'starting' ? `It is getting ready on the PC of ${host}.`
          : e.state === 'failover' ? `Your host left. ${!here ? 'It is moving to another PC.' : `It starts again on the PC of ${host}${
            move.copy === null ? '. The copy of your files was not ready, so the disk may be empty.' : ' with the last copy of your files.'}`}`
            : e.kind === 'storage' ? `Your files are kept on the PC of ${host}.`
              : e.kind === 'gpu' ? `You rent it from ${host}.` : `It runs on the PC of ${host}.`,
    };
  }

  // The third point: { mode: 'on' | 'searching' | 'none', ... }
  function backupOf(e, now = Date.now()) {
    const b = e.backup;
    if (e.kind === 'gpu' && !b.on) return { mode: 'none', title: 'No backup', text: 'Graphics cards have no backup.' };
    if (e.kind === 'storage' && !b.on) {
      return { mode: 'none', title: 'No backup PC for storage', text: e.role === 'host' ? 'The files stay on your PC the whole time.'
        : 'If this PC goes away for good, these files are gone. Two copies on two PCs are safer.' };
    }
    if (!b.on) {
      const ends = e.role === 'host' ? 'If your PC goes off, the rental ends.' : 'If this PC goes off, the rental ends.';
      if (b.why === 'searching') return { mode: 'searching', title: 'Looking for a backup PC…', text: 'We look for one that is most like this PC.' };
      if (b.why === 'free') return { mode: 'none', title: 'Free PCs have no backup', text: ends };
      if (b.why === 'off') return { mode: 'none', title: 'The backup is switched off', text: ends };
      return { mode: 'none', title: 'No backup right now', text: ends };
    }
    const mine = e.role === 'backup';
    const min = b.copyAt === null ? null : Math.max(0, Math.floor((now - b.copyAt) / 60000));
    const over = b.until !== null && b.until <= now;
    const own = ownPrice(e);
    return {
      mode: 'on',
      name: b.name || 'Backup PC',
      copy: e.old ? 'Another PC keeps a copy for you' : b.ready ? 'The copy is up to date' : 'The copy is not ready yet',
      copyAt: b.ready && min !== null ? (min < 1 ? 'Last copy just now' : `Last copy ${min < 60 ? `${min} min` : `${Math.floor(min / 60)} h`} ago`) : '',
      timer: b.until === null ? '' : over ? 'The next backup PC is being picked.' : mine ? 'Your turn ends in' : 'Backup for another',
      left: b.until === null || over ? '' : countdown(b.until - now),
      price: b.price === null || e.role !== 'renter' || e.free || e.pay === 'cash_hours' ? ''
        : `If ${nameOr(e.host.name, 'the host', 40)} leaves, you pay ${perHour(b.price)} for the PC${same(own, b.price) ? '' : ` (now ${short(own)})`}`,
      ask: b.over && e.role === 'renter' ? "We'll ask you first." : '',
    };
  }

  // Why a host left, in simple words ('' = the hub gave no reason).
  function whyText(reason) {
    const r = reason.toLowerCase();
    if (!r) return '';
    if (/offline|timeout|lost|unreachable|heartbeat/.test(r)) return 'went offline';
    if (/stop|quit|notice|unshar|left|leav/.test(r)) return 'stopped sharing';
    if (/fail|error|broke|crash/.test(r)) return 'had a problem';
    return 'left';
  }

  const MOVES_SHOWN = 4;
  // [{ at, text, price }] oldest first. Long lists keep the start and the newest moves.
  function movesOf(e) {
    const first = e.switches.length ? e.switches[0].from : e.host.name;
    const mine = (name, i) => (e.role === 'host' && i === e.switches.length - 1 && name === e.host.name ? 'your PC' : '');
    const steps = e.switches.map((x, i) => {
      const why = whyText(x.reason);
      return {
        at: x.at,
        text: `Moved to ${mine(x.to, i) || nameOr(x.to, 'a backup PC')}${why ? ` because ${nameOr(x.from, 'the host')} ${why}` : ''}`,
        price: x.after === null ? '' : `${same(x.before, x.after) ? '' : `${short(x.before)} → `}${perHour(x.after)} for the PC`,
      };
    });
    const hidden = Math.max(0, steps.length - MOVES_SHOWN);
    return [
      { at: e.startedAt, text: `Started on ${mine(first, -1) || nameOr(first, 'the first PC')}`, price: '' },
      ...(hidden ? [{ at: null, text: fmt.plural(hidden, 'earlier move', 'earlier moves'), price: '' }] : []),
      ...steps.slice(hidden),
    ];
  }

  // After a move to a PC that costs a lot more: nothing goes on before the renter says yes.
  function askOf(e) {
    const { before, after } = e.ask;
    const move = last(e);
    const to = nameOr((move && move.to) || e.host.name, '');
    const pc = to ? `${to}'s PC` : 'The backup PC';
    const costs = `costs ${neat(after) === after ? '' : 'about '}${perHour(after)}${before === null ? '' : ` instead of ${short(before)}`}`;
    // Nobody pays for files that may not be there without knowing it.
    const files = move && move.copy !== null ? `${pc} has a copy of your files from about ${atText(move.copy)}, but it ${costs}.`
      : `${pc} can take over. The copy of your files was not ready, so the disk may be empty. It ${costs}.`;
    return {
      title: 'Go on with a PC that costs more?',
      text: `${e.switches.length > 1 ? 'Your host' : 'Your first host'} left. ${files} Nothing is charged until you say yes.`,
      small: `If you don't answer within ${FC.BACKUP.answerMinutes} minutes, the rental ends without extra cost.${
        e.backup.on || e.backup.why === 'searching' ? ` Once a new backup PC has a copy, you pay ${e.backup.pct}% more.` : ''}`,
      yes: `Go on for ${perHour(after)}`,
    };
  }

  const waiting = (e) => e.role === 'renter' && !!e.ask;
  FC.rentedCount = (s) => listOf(s).length;
  FC.rentedWaiting = (s) => listOf(s).some(waiting);
  FC.rentedLogic = { listOf, clock, countdown, partsOf, rentedParts, headOf, backupOf, movesOf, askOf, priceText, priceNote, stateOf, clockLabel, whyText, cpuName, cardName, faceOf };

  // ---------------------------------------------------------------- the renter's answer
  const goOn = (e, btn) => ui.busy(btn, async () => {
    await FC.call('rental.acceptPrice', { id: e.id, price: e.ask.after });
    FC.toast('success', `Your PC goes on for ${short(e.ask.after)} credits per hour.`);
  }, 'Going on…');

  // My stuff's own Stop, with its own question first. Parts built together stop as one computer.
  function stop(e, btn) {
    const mine = (FC.state && FC.state.rentals) || [];
    const computer = FC.computerCard && FC.computerCard.stop && FC.rentalItems
      && FC.rentalItems(mine).find((x) => x.isComputer && x.parts.some((p) => p.id === e.id));
    if (computer) return FC.computerCard.stop(computer, btn);
    return FC.stopRental(mine.find((r) => r.id === e.id) || { id: e.id, kind: e.kind || 'minipc', state: e.state, host: e.host.name }, btn);
  }

  // On another page the same question comes as a window, once for every move.
  const asked = new Set();
  const askKey = (e) => `${e.id}|${e.switches.length}|${e.ask.after}`;
  let open = null;
  let retry = 0;
  function askElsewhere(s) {
    clearTimeout(retry);
    const list = listOf(s).filter(waiting);
    if (open && !list.some((e) => askKey(e) === open.key)) open.dialog.close('done');
    if (FC.currentTab() === 'rented') for (const e of list) asked.add(askKey(e));
    const e = list.find((x) => !asked.has(askKey(x)));
    if (!e || open || !s.ready || !s.user) return;
    if (FC.dialogCount() > 0) {
      retry = setTimeout(() => askElsewhere(FC.state), 3000);
      return;
    }
    asked.add(askKey(e));
    const words = askOf(e);
    const dialog = FC.dialog({
      title: words.title,
      className: 'dialog-small rented-ask-dialog',
      body: [h('p', { class: 'dialog-text', text: words.text }), h('p', { class: 'rented-ask-small', text: words.small })],
      actions: [
        { label: 'Stop', kind: 'danger', value: 'stop', id: 'btn-ask-stop' },
        { label: words.yes, kind: 'primary', value: 'go', id: 'btn-ask-go', onClick: (btn) => goOn(e, btn) },
      ],
    });
    open = { key: askKey(e), dialog };
    dialog.closed.then((answer) => {
      open = null;
      if (answer === 'stop') stop(e);
      else if (answer === undefined) FC.toast('info', 'Your question stays open on the Rented page.');
    });
  }

  // ---------------------------------------------------------------- one card
  const t = {};

  const TINTS = 6; // (look/rented.css)
  // The first letter of the name and one of the colours. The same name always gets the same colour.
  function faceOf(name) {
    const letter = (name.match(/[\p{L}\p{N}]/u) || ['?'])[0].toLocaleUpperCase('en-US');
    let sum = 0;
    for (const c of name) sum = (sum * 31 + c.codePointAt(0)) % 9973;
    return { letter: [...letter][0], tint: String(sum % TINTS) };
  }

  // Only my own picture is known here. Everybody else is a coloured circle with a letter.
  function setFace(face, img, letter, p, name) {
    const src = FC.avatarSrc(p);
    const blank = src === FC.avatarSrc(null);
    if (!blank && img.getAttribute('src') !== src) img.setAttribute('src', src);
    show(img, !blank);
    show(letter, blank);
    const { letter: text, tint } = faceOf(name);
    setText(letter, blank ? text : '');
    face.dataset.tint = blank ? tint : '';
  }

  // Picture, name, "You" and what this person does here.
  function who() {
    const img = h('img', { alt: '', hidden: true });
    const letter = h('span', { class: 'rented-letter' });
    const face = h('span', { class: 'avatar-img rented-face', aria: { hidden: 'true' } }, img, letter);
    const name = h('span', { class: 'rented-name' });
    const you = h('span', { class: 'rented-you', text: 'You', hidden: true });
    const role = h('div', { class: 'rented-role' });
    return {
      el: h('div', { class: 'rented-who' }, face, h('div', { class: 'rented-who-texts' }, h('div', { class: 'rented-name-row' }, name, you), role)),
      set(p, other, text, me) {
        const full = p.name || other;
        setFace(face, img, letter, p, full);
        setText(name, full);
        if (name.title !== full) name.title = full;
        show(you, me);
        setText(role, text);
      },
    };
  }

  const pieces = (count, cls) => Array.from({ length: count }, () => h('span', { class: cls }));

  function createCard(e) {
    const storage = e.kind === 'storage';
    const x = {
      title: h('h2', { class: 'rented-title' }),
      text: h('p', { class: 'rented-text' }),
      badge: ui.badge(),
      askTitle: h('h3', { class: 'rented-ask-title' }),
      askText: h('p', { class: 'rented-ask-text' }),
      askSmall: h('p', { class: 'rented-ask-small' }),
      clockLabel: h('div', { class: 'rented-label' }),
      clock: Array.from({ length: 4 }, () => [h('span', { class: 'rented-digits' }), h('span', { class: 'rented-unit' })]),
      price: h('div', { class: 'rented-price' }),
      priceNote: h('div', { class: 'rented-price-note', hidden: true }),
      renter: who(),
      host: who(),
      backup: who(),
      chips: h('div', { class: 'rented-chips' }),
      parts: h('ul', { class: 'rented-parts' }),
      linkText: h('span', { class: 'rented-link-text' }),
      copy: h('div', { class: 'rented-copy' }),
      copyAt: h('div', { class: 'rented-copy-at' }),
      timer: h('span', { class: 'rented-timer-label' }),
      left: h('span', { class: 'rented-timer' }),
      backupPrice: h('p', { class: 'rented-backup-price' }),
      noneTitle: h('div', { class: 'rented-none-title' }),
      noneText: h('div', { class: 'rented-none-text' }),
      movesTitle: h('h3', { class: 'rented-moves-title' }),
      steps: h('ul', { class: 'rented-steps' }),
      calm: h('p', { class: 'rented-calm', text: storage ? 'Storage always stays on the same PC.' : 'No switch so far. It is still on the first PC.' }),
      fair: h('p', { class: 'rented-calm', text: `If you finish your ${FC.BACKUP.turnMinutes} minutes, the times you left early are forgotten. Being offline for less than ${FC.BACKUP.graceMinutes} minutes doesn't count.` }),
    };
    const go = ui.button('Go on', { kind: 'primary', onClick: () => goOn(el.fcEntry, go).catch(() => {}) });
    const end = ui.button('Stop', { kind: 'danger', onClick: () => stop(el.fcEntry, end) });
    x.go = go;
    x.ask = h('div', { class: 'rented-ask', hidden: true },
      h('span', { class: 'rented-ask-icon', aria: { hidden: 'true' } }, FC.icon('alert', 18)),
      h('div', { class: 'rented-ask-texts' }, x.askTitle, x.askText, h('div', { class: 'rented-ask-actions' }, go, end), x.askSmall));
    x.beam = h('span', { class: 'rented-beam' });
    x.dots = h('span', { class: 'rented-dots' }, pieces(4, 'rented-dot'));
    x.wire = h('div', { class: 'rented-wire', aria: { hidden: 'true' } }, x.beam, x.dots);
    x.renterNode = h('div', { class: 'rented-node rented-renter' }, x.renter.el, x.chips);
    x.hostNode = h('div', { class: 'rented-node rented-host' }, h('span', { class: 'rented-rail', aria: { hidden: 'true' } }), x.host.el, x.parts);
    x.link = h('div', { class: 'rented-link' },
      h('span', { class: 'rented-packets', aria: { hidden: 'true' } }, pieces(3, 'rented-packet')), x.linkText);
    x.timerRow = h('div', { class: 'rented-timer-row' }, x.timer, x.left);
    x.backupOn = h('div', { class: 'rented-backup-on' }, x.backup.el,
      h('div', { class: 'rented-copy-row' }, h('span', { class: 'rented-copy-icon', aria: { hidden: 'true' } }, FC.icon('copy')), h('div', {}, x.copy, x.copyAt)),
      x.timerRow, x.backupPrice);
    x.backupNone = h('div', { class: 'rented-none' },
      h('span', { class: 'rented-none-icon', aria: { hidden: 'true' } }, FC.icon('copy', 18)), h('div', {}, x.noneTitle, x.noneText));
    x.backupNode = h('div', { class: 'rented-node rented-backup' }, x.backupOn, x.backupNone);
    x.toStuff = ui.button('Open My stuff', { kind: 'soft', size: 'sm', icon: 'box', onClick: () => FC.goTab('mystuff') });
    x.stage = h('div', { class: 'rented-stage' },
      h('div', { class: 'rented-stats' }, x.clockLabel, h('div', { class: 'rented-clock', role: 'timer' }, x.clock.map(([a, b]) => h('span', { class: 'rented-pair' }, a, b))), x.price, x.priceNote),
      x.wire, x.renterNode, h('div', { class: 'rented-side' }, x.hostNode, x.link, x.backupNode),
      h('div', { class: 'rented-moves' }, x.movesTitle, x.steps, x.calm, x.fair, x.toStuff));
    const el = h('article', { class: 'card rented-card' },
      x.ask, h('header', { class: 'rented-head' },
        h('span', { class: 'rented-kind', aria: { hidden: 'true' } }, FC.icon({ gpu: 'gpu', storage: 'storage' }[e.kind] || 'desktop', 20)),
        h('div', { class: 'rented-titles' }, x.title, x.text), x.badge.el), x.stage);
    el.fcRefs = x;
    if (t.seen) t.seen.observe(el);
    return el;
  }

  function createPart(p) {
    const el = h('li', { class: 'rented-part' },
      h('span', { class: 'rented-branch', aria: { hidden: 'true' } }, h('span', { class: 'rented-spark' })),
      h('span', { class: 'rented-part-icon', aria: { hidden: 'true' } }, FC.icon(p.icon)));
    const name = h('div', { class: 'rented-part-name' });
    const sub = h('div', { class: 'rented-part-sub' });
    el.append(h('div', { class: 'rented-part-texts' }, name, sub));
    el.fcRefs = { name, sub };
    return el;
  }

  function updatePart(el, p) {
    setText(el.fcRefs.name, p.name);
    if (el.fcRefs.name.title !== p.name) el.fcRefs.name.title = p.name;
    setText(el.fcRefs.sub, p.sub);
    el.dataset.on = p.on ? '1' : '0';
  }

  function updateStep(el, step) {
    const [text, sub] = el.fcRefs;
    setText(text, step.text);
    setText(sub, [atText(step.at), step.price].filter(Boolean).join(' · '));
    show(sub, sub.textContent !== '');
  }
  function createStep() {
    const refs = [h('div', { class: 'rented-step-text' }), h('div', { class: 'rented-step-sub' })];
    const el = h('li', { class: 'rented-step' }, refs);
    el.fcRefs = refs;
    return el;
  }

  // Everything that changes by itself while nothing arrives from the engine (once a second).
  function tickCard(el, now) {
    const e = el.fcEntry;
    const x = el.fcRefs;
    const since = upSince(e);
    const parts = since === null ? [] : clock(now - since);
    x.clock.forEach(([digits, unit], i) => {
      show(digits.parentNode, i < parts.length);
      if (i >= parts.length) return;
      setText(digits, parts[i][0]);
      setText(unit, parts[i][1]);
    });
    setText(x.text, headOf(e, now).text);
    const b = backupOf(e, now);
    if (b.mode !== 'on') return;
    setText(x.copyAt, b.copyAt);
    setText(x.timer, b.timer);
    setText(x.left, b.left);
    show(x.left, b.left !== '');
    show(x.timerRow, b.timer !== '');
  }

  function fillCard(el, e) {
    const x = el.fcRefs;
    el.dataset.role = e.role;
    el.dataset.flow = e.ask || e.host.gone !== null ? 'off' : { starting: 'slow', failover: 'moving' }[e.state] || 'on';
    setText(x.title, headOf(e).title);
    x.badge.set(...stateOf(e));
    show(x.ask, waiting(e));
    if (waiting(e)) {
      const words = askOf(e);
      setText(x.askTitle, words.title);
      setText(x.askText, words.text);
      setText(x.askSmall, words.small);
      if (!x.go.classList.contains('is-busy')) ui.setLabel(x.go, words.yes);
    }
    setText(x.clockLabel, clockLabel(e));
    show(x.clockLabel, upSince(e) !== null);
    setText(x.price, priceText(e));
    const note = priceNote(e);
    setText(x.priceNote, note);
    show(x.priceNote, note !== '');

    x.renter.set(e.renter, 'Someone', `Rents this ${thing(e)}`, e.role === 'renter');
    FC.syncList(x.chips, rentedParts(e), (text) => text, (text) => h('span', { class: 'rented-chip', text, title: text }), () => {});
    x.host.set(e.host, 'Host', `Hosts this ${thing(e)}`, e.role === 'host');
    const parts = partsOf(e);
    FC.syncList(x.parts, parts, (p) => p.id, createPart, updatePart);
    el.dataset.parts = String(parts.filter((p) => p.on).length);

    const b = backupOf(e);
    el.dataset.backup = b.mode;
    show(x.backupOn, b.mode === 'on');
    show(x.backupNone, b.mode !== 'on');
    setText(x.linkText, b.mode === 'searching' ? 'The copy starts when one is found' : b.mode !== 'on' ? ''
      : e.backup.ready || e.old ? 'Keeps a copy up to date' : e.state === 'active' ? 'Making a copy' : 'The copy starts when it runs');
    if (b.mode === 'on') {
      el.dataset.copy = e.backup.ready ? 'ready' : 'first';
      x.backup.set(e.backup, 'Backup PC', 'Backup PC', e.role === 'backup');
      setText(x.copy, b.copy);
      setText(x.backupPrice, [b.price, b.ask].filter(Boolean).join('. ').replace(/\.?$/, b.price ? '.' : ''));
      show(x.backupPrice, b.price !== '');
    } else {
      setText(x.noneTitle, b.title);
      setText(x.noneText, b.text);
    }

    const steps = movesOf(e);
    FC.syncList(x.steps, steps.map((step, i) => ({ ...step, key: step.at === null ? `more-${i}` : `${i ? 'move' : 'start'}-${step.at}` })), (s) => s.key, createStep, updateStep);
    // The backup PC is not told where the rental ran before.
    const backup = e.role === 'backup';
    setText(x.movesTitle, backup ? 'Good to know' : 'Host switches');
    show(x.steps, !backup);
    show(x.calm, !backup && !e.switches.length);
    show(x.fair, backup);
    show(x.toStuff, e.role === 'renter');
  }

  // ---------------------------------------------------------------- the live switch
  const calmMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const visible = () => FC.currentTab() === 'rented' && !document.hidden;

  function moved(a, b) {
    const name = a.host.name !== b.host.name;
    const since = a.host.since !== b.host.since;
    return (b.switches.length > a.switches.length && (name || since)) || (name && since);
  }

  // The line lets go of the old host, the backup moves up into its place, and the line connects again.
  function playMove(el, from) {
    const x = el.fcRefs;
    const ms = 2400;
    const run = (node, frames) => node.animate(frames.map((f) => ({ easing: 'cubic-bezier(.3, .7, .2, 1)', ...f })), { duration: ms, fill: 'backwards' });
    const { ghost } = from;
    x.stage.append(ghost);
    el.classList.add('is-moving');
    const lift = Math.round(from.backup.top - from.host.top);
    run(ghost, [{ transform: 'none', opacity: 1 }, { transform: 'none', opacity: 1, offset: 0.14 }, { transform: 'translateX(48px) scale(.97)', opacity: 0, offset: 0.4 }, { transform: 'translateX(48px) scale(.97)', opacity: 0 }]);
    run(x.beam, [{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)', offset: 0.2 }, { transform: 'scaleX(0)', offset: 0.7 }, { transform: 'scaleX(1)' }]);
    run(x.dots, [{ opacity: 1 }, { opacity: 0, offset: 0.08 }, { opacity: 0, offset: 0.94 }, { opacity: 1 }]);
    run(x.hostNode, [
      { transform: `translateY(${lift}px) scale(.96)`, opacity: 0 }, { transform: `translateY(${lift}px) scale(.96)`, opacity: 1, offset: 0.16 },
      { transform: `translateY(${lift}px) scale(.96)`, opacity: 1, offset: 0.3 }, { transform: 'none', opacity: 1, offset: 0.68 }, { transform: 'none', opacity: 1 }]);
    for (const node of [x.link, x.backupNode]) run(node, [{ opacity: 0 }, { opacity: 0, offset: 0.72 }, { opacity: 1 }]);
    run(x.badge.el, [{ opacity: 0.4 }, { opacity: 1 }]).finished.catch(() => {}).then(() => {
      ghost.remove();
      el.classList.remove('is-moving');
    });
  }

  function updateCard(el, e) {
    const before = el.fcEntry;
    let from = null;
    if (before && moved(before, e) && visible() && !calmMotion() && typeof el.animate === 'function' && !el.classList.contains('is-moving')) {
      const { hostNode, backupNode, stage } = el.fcRefs;
      const at = stage.getBoundingClientRect();
      from = { host: hostNode.getBoundingClientRect(), backup: backupNode.getBoundingClientRect(), ghost: hostNode.cloneNode(true) };
      const { style } = from.ghost;
      from.ghost.classList.add('rented-ghost');
      from.ghost.setAttribute('aria-hidden', 'true');
      style.left = `${from.host.left - at.left}px`;
      style.top = `${from.host.top - at.top - stage.clientTop}px`;
      style.width = `${from.host.width}px`;
      style.height = `${from.host.height}px`;
    }
    el.fcEntry = e;
    fillCard(el, e);
    tickCard(el, Date.now());
    if (from) playMove(el, from);
  }

  // ---------------------------------------------------------------- the page
  // One shared clock, only while somebody can see it.
  let timer = 0;
  function tick() {
    clearTimeout(timer);
    if (!visible()) return;
    const now = Date.now();
    for (const el of Array.from(t.list.children)) if (el.fcEntry) tickCard(el, now);
    timer = setTimeout(tick, 1000 - (Date.now() % 1000));
  }
  function wake() {
    t.list.classList.toggle('is-paused', !visible());
    tick();
  }

  function mount(panel) {
    t.list = h('div', { class: 'rented-list', id: 'rented-list' });
    t.empty = ui.empty({
      icon: 'rented',
      title: 'No PC is rented right now',
      text: 'Rent a PC, or let someone rent yours. Then you can watch it live here: who hosts it, who is the backup and how long it has been up.',
      actions: [
        ui.button('Find a PC to rent', { kind: 'primary', icon: 'search', id: 'rented-find', onClick: () => FC.goRent('all') }),
        ui.button('Share your PC', { kind: 'soft', icon: 'share', onClick: () => FC.goTab('rent', { view: 'share-pc' }) }),
      ],
    });
    // A small still picture of what this page shows: a person, a line and a PC.
    t.empty.querySelector('.empty-icon').replaceWith(h('div', { class: 'rented-picture', aria: { hidden: 'true' } },
      h('span', { class: 'rented-picture-end' }, FC.icon('user', 24)),
      h('span', { class: 'rented-picture-line' }),
      h('span', { class: 'rented-picture-end' }, FC.icon('desktop', 24))));
    t.signedOut = ui.empty({
      icon: 'user', title: 'Sign in to start', text: FC.welcomeGift,
      actions: [ui.button('Sign in', { kind: 'primary', onClick: () => FC.showRegisterPrompt() })],
    });
    if (typeof IntersectionObserver === 'function') {
      // Cards scrolled out of view don't move either.
      t.seen = new IntersectionObserver((list) => {
        for (const x of list) x.target.classList.toggle('is-away', !x.isIntersecting);
      });
    }
    panel.append(t.list, t.empty, t.signedOut);
    document.addEventListener('visibilitychange', wake);
    FC.live.add(askElsewhere);
  }

  function update(s) {
    const list = listOf(s);
    FC.syncList(t.list, list, (e) => `${e.role}:${e.id}`, createCard, updateCard);
    show(t.list, list.length > 0);
    show(t.empty, !!s.user && !list.length);
    show(t.signedOut, !s.user && !list.length);
  }

  FC.tabs.rented = {
    mount,
    update,
    onShow() {
      if (FC.state) askElsewhere(FC.state);
      wake();
    },
    onHide: wake,
  };
})();
