'use strict';
// The app side of mods: what this account may do, the calls behind the page "Mod" (app/ui/js/mods.js), and shares of
// this PC that a moderator stopped. The hub decides what is allowed and keeps the log (mod_... in supabase/setup.sql).
const { randomUUID } = require('node:crypto');
const { MICRO, toCredits, oneLine, sleep } = require('./util');
const { fetchAvatar } = require('./google-auth');

const RIGHTS = ['ban', 'stop_rental', 'stop_share', 'add_credits', 'remove_credits'];
const ACTIONS = [...RIGHTS, 'unban']; // ("ban" also allows unban)
const KINDS = ['minipc', 'storage', 'gpu'];
const MAX_CREDITS = 1_000_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TRIES = 3;
const TRY_FOR_MS = 25_000;
const SAME_CLICK_MS = 10 * 60_000; // pressing the same button again this soon after no answer is the same click
const PICTURE_MS = 3000;
// People can change the picture address of their account. Only Google's own is opened: another one would tell its
// owner the internet address of the mod who looks.
const GOOGLE_PICTURE = /^https:\/\/lh\d\.googleusercontent\.com\//;

const TOO_OLD = 'Mod tools start to work after the next online update.';
const STOPPED_BY_MOD = 'A moderator stopped this share. You can turn it on again.';
const STOPPED = {
  minipc: 'A moderator stopped sharing your PC. You can turn it on again.',
  storage: 'A moderator stopped sharing your space. You can turn it on again.',
  gpu: 'A moderator stopped sharing your graphics card. You can turn it on again.',
};

// profile.mod_permissions: ["owner"], a list of rights, or null (older hubs don't send it).
function roleOf(permissions) {
  const list = Array.isArray(permissions) ? permissions : [];
  if (list.includes('owner')) return { role: 'owner', rights: [...RIGHTS] };
  const rights = RIGHTS.filter((r) => list.includes(r));
  return { role: rights.length ? 'mod' : null, rights };
}

// The hub refuses with a code (the local test hub only with words). Any other error, or a code that says nothing was
// saved, means no answer: asking again is safe.
const NOTHING_SAVED = /^(?:40001|40P01|57014|57P0\d|53\d{3}|08\w{3}|PGRST00\d)$/;
const LOCAL_LOST = /lost connection to the hub|not connected to the hub|did not answer in time|can't reach the hub/;
const noAnswer = (e, hub) => !e.hubOld && (e.code ? NOTHING_SAVED.test(e.code) : hub.mode !== 'local' || LOCAL_LOST.test(e.message));

function plainError(e) {
  if (e.hubOld) return new Error(TOO_OLD); // (without hubOld: the rest of the app works, so it must not say "Updating")
  if (e.code === '42501') return new Error('You are not allowed to do this.');
  // An answer about somebody else's ban must not put this app on its own ban screen.
  if (e.blocked === 'account' && !/^This Google account is banned/.test(e.message)) return new Error(e.message);
  return e;
}

const text = (v, max = 200) => (v === null || v === undefined ? '' : oneLine(v, max));
const amount = (micro) => (micro === null || micro === undefined || !Number.isFinite(Number(micro)) ? null : toCredits(micro));
const rowsOf = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);

function idOf(v, missing) {
  if (typeof v !== 'string' || !UUID.test(v)) throw new Error(missing);
  return v.toLowerCase();
}

class Mods {
  constructor(engine) {
    this.engine = engine;
    this.clicks = new Map(); // what was clicked -> { request, at, running }
    this.pictures = new Map(); // Google picture address -> promise of a data: URL (or null)
    this.resuming = new Map(); // kind -> { mark, done }: the person turned a stopped share on again
    this.waitMs = 1000;
  }

  // ------------------------------------------------------------------ the page "Mod"

  // who: a user ID, or at least 3 letters of a name.
  async find({ who } = {}) {
    const q = text(who, 100);
    if (q.length < 3) throw new Error('Type at least 3 letters of the name, or the whole ID.');
    const r = await this.ask('mod_find_user', { p_who: UUID.test(q) ? q.toLowerCase() : q });
    return { users: await Promise.all(rowsOf(r?.users).slice(0, 10).map((u) => this.person(u))) };
  }

  async act({ action, userId, reason, credits, rentalId, offerId } = {}) {
    if (!ACTIONS.includes(action)) throw new Error('bad action');
    const args = { p_action: action, p_user: idOf(userId, 'Pick a person first.') };
    if (text(reason)) args.p_reason = text(reason);
    if (action === 'add_credits' || action === 'remove_credits') {
      if (!Number.isInteger(credits) || credits < 1 || credits > MAX_CREDITS) throw new Error('Enter whole credits from 1 to 1,000,000.');
      args.p_amount_micro = credits * MICRO;
    }
    if (action === 'stop_rental') args.p_resource = idOf(rentalId, 'Pick the rental to stop.');
    if (action === 'stop_share') args.p_resource = idOf(offerId, 'Pick the share to stop.');
    const r = await this.click('mod_act', args);
    return { ok: true, repeated: r?.repeated === true };
  }

  // rights: [] = not a mod any more. Owner only (the hub checks).
  async setRights({ userId, rights } = {}) {
    if (!Array.isArray(rights) || rights.some((r) => !RIGHTS.includes(r))) throw new Error('bad rights');
    const p = { p_user: idOf(userId, 'Pick a person first.'), p_rights: RIGHTS.filter((r) => rights.includes(r)) };
    const r = await this.click('mod_set_rights', p);
    return { ok: true, rights: roleOf(r?.rights || p.p_rights).rights };
  }

  async overview() {
    const r = await this.ask('mod_overview', { p_limit: 50 });
    return {
      mods: await Promise.all(rowsOf(r?.mods).map(async (m) => ({
        id: text(m.id, 40), name: text(m.name, 80), avatar: await this.picture(m.avatar), rights: roleOf(m.rights).rights,
      }))),
      log: rowsOf(r?.log).map((l) => ({
        at: text(l.at, 40), actorName: text(l.actor_name, 80), action: text(l.action, 40), targetId: text(l.target_id, 40) || null,
        targetName: text(l.target_name, 80), credits: amount(l.amount_micro), rights: Array.isArray(l.rights) ? roleOf(l.rights).rights : null,
        reason: text(l.reason),
      })),
    };
  }

  // Only these fields go to the window: whatever else the hub may send one day (an email address) stays here.
  async person(u) {
    const { role, rights } = u.role === 'owner' ? roleOf(['owner']) : roleOf(u.rights);
    return {
      id: text(u.id, 40), name: text(u.name, 80), avatar: await this.picture(u.avatar), role, rights,
      banned: u.banned === true, banReason: text(u.ban_reason) || null, credits: amount(u.credits_micro),
      rentals: rowsOf(u.rentals).map((x) => ({
        id: text(x.id, 40), kind: text(x.kind, 20), title: text(x.title, 120), side: x.side === 'host' ? 'host' : 'renter', state: text(x.state, 30),
      })),
      shares: rowsOf(u.shares).map((x) => ({
        id: text(x.id, 40), kind: text(x.kind, 20), title: text(x.title, 120), state: ['on', 'stopped'].includes(x.state) ? x.state : 'off',
      })),
    };
  }

  picture(url) {
    if (typeof url !== 'string' || !GOOGLE_PICTURE.test(url)) return null;
    if (!this.pictures.has(url)) {
      if (this.pictures.size > 100) this.pictures.clear();
      this.pictures.set(url, fetchAvatar(url).catch(() => null));
    }
    return Promise.race([this.pictures.get(url), sleep(PICTURE_MS).then(() => null)]);
  }

  // One click is one request ID, also when it is asked again. The hub does each ID only once, so a lost answer or a
  // double click never bans, stops or pays twice.
  async click(fn, args) {
    const now = Date.now();
    for (const [k, c] of this.clicks) if (!c.running && now - c.at > SAME_CLICK_MS) this.clicks.delete(k);
    const key = JSON.stringify([this.engine.user?.id, fn, args]);
    const before = this.clicks.get(key);
    if (before?.running) return before.running;
    const click = { request: before?.request || randomUUID(), at: now, running: null };
    this.clicks.set(key, click);
    click.running = this.ask(fn, { ...args, p_request: click.request }, 'No answer yet. Press the button again: it never counts twice.');
    try {
      const r = await click.running;
      this.clicks.delete(key);
      return r;
    } catch (e) {
      click.running = null;
      if (!e.noAnswer) this.clicks.delete(key);
      throw e;
    }
  }

  async ask(fn, args, lost = 'No answer yet. Please try again.') {
    const { identity } = this.engine;
    const startedAt = Date.now();
    for (let n = 1; ; n++) {
      try {
        return await this.engine.hub.rpc(fn, args);
      } catch (e) {
        if (!noAnswer(e, this.engine.hub)) throw plainError(e);
        if (n >= TRIES || Date.now() - startedAt > TRY_FOR_MS) throw Object.assign(new Error(lost), { noAnswer: true });
      }
      await sleep(this.waitMs * n);
      if (this.engine.identity !== identity) throw new Error('The account changed. Please look again.');
    }
  }

  // ------------------------------------------------------------------ shares of this PC that a moderator stopped

  // The mark of a stop (offers[].mod_stop) that the person did not answer yet by turning the share on again, or null.
  stopMark(kind) {
    const o = (this.engine.sync?.offers || []).find((x) => x.kind === kind && !x.gpu_unit && (x.share_as || 'pc') === 'pc');
    return o?.mod_stop && o.mod_stop !== this.resuming.get(kind)?.mark ? o.mod_stop : null;
  }

  status(kind) {
    return this.stopMark(kind) ? { kind: 'warn', text: STOPPED_BY_MOD } : null;
  }

  // The hub already took the share off the market. Here only the switch goes off: ending rentals from here would count
  // as leaving early and cost Trust Score.
  onSync() {
    const { profile } = this.engine;
    for (const kind of KINDS) {
      if (!profile.settings?.sharing?.[kind]?.enabled || !this.stopMark(kind)) continue;
      profile.updateSettings({ sharing: { [kind]: { enabled: false, stoppingAt: null } } });
      this.engine.log(`share ${kind}: stopped by a moderator`);
      this.engine.toast('warn', STOPPED[kind]);
    }
  }

  // The person used the switch of a share. Only that turns a stopped share on again, never a refresh by the app itself.
  shareTurned(kind, on, seen = this.stopMark(kind)) {
    const mark = on ? seen : null;
    if (mark) this.resuming.set(kind, { mark, done: false });
    else if (!this.resuming.get(kind)?.done) this.resuming.delete(kind);
  }

  // p_resume for upsert_offer, until the hub took it once.
  resumeMark(kind) {
    const r = this.resuming.get(kind);
    return r && !r.done ? r.mark : null;
  }

  resumed(kind, mark) {
    const r = this.resuming.get(kind);
    if (r?.mark === mark) r.done = true; // (kept: a slower sync may still bring the old mark)
  }
}

module.exports = { Mods, RIGHTS, roleOf };
