'use strict';
// "Give my rented PC more space" in the renter's app: storage on the same PC as my mini-PC, as one more disk inside it.
// The host only adds an empty disk (engine/roles/host-space.js). This app locks it from inside the mini-PC, over SSH, with
// a key that only this PC has (engine/vm/guest/fc-extra), and opens it again after every start of the mini-PC.
// Only this PC knows that a storage rental is extra space, in its vault: { use: 'os', pc, gb, key, given, later, made }.
// given: the host has it (later: the mini-PC ran already, so it gets the disk at its next start). made: it was open once.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sleep, oneLine } = require('../util');

const SCRIPT_FILE = path.join(__dirname, '..', 'vm', 'guest', 'fc-extra');
const OVER = new Set(['ended', 'out_of_credit', 'denied']);
const ASK_MS = 60000;
const GIVE_MS = 30000;
const RUN_MS = 180000;
const OPEN_WAIT_MS = 20000; // then the mini-PC is ready, and its extra space opens a little later
const AGAIN_MS = 60000;
const LATER = "Your extra space is there after the host's PC starts it again.";
const NOT_NOW = 'Could not open your extra space. FastCompute tries again when your PC starts again.';
const NOT_THERE = 'Your extra space is not there right now. It may come back when your PC starts again.';

function within(promise, ms, text) {
  let timer;
  return Promise.race([promise, new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(text)), ms);
  })]).finally(() => clearTimeout(timer));
}

class RenterSpaces {
  // exec: runs a command in a rented PC (execWithInput in engine/roles/renter.js).
  constructor(role, exec) {
    this.role = role;
    this.exec = exec;
    this.records = new Map(); // storage rental id -> its vault record ({}: not extra space, or rented on another PC)
    this.held = new Set(); // new mini-PCs that must not start before their extra space is ready (engine/cart.js)
    this.adding = null; // the storage I had before the extra space that is being rented right now
    this.shown = new Map(); // mini-PC id -> { conn, now: { state, text } } of its extra space, for the screen
    this.askedAt = new Map(); // storage rental id -> when the host was last told about it
    this.lost = new Set(); // extra space whose mini-PC was not in the hub's last list
    this.ending = new Set();
  }

  clear() {
    this.adding = null;
    for (const list of [this.records, this.held, this.shown, this.askedAt, this.lost, this.ending]) list.clear();
  }

  log(id, line) {
    this.role.log(`extra space ${String(id).slice(0, 8)}: ${line}`);
  }

  record(id) {
    if (!this.records.has(id)) this.records.set(id, this.role.vaultRecord({ rental_id: id }));
    return this.records.get(id);
  }

  save(id, changes) {
    const rec = { ...this.record(id), ...changes };
    this.role.engine.profile.writeSecret(`rental-${id}`, rec);
    this.records.set(id, rec);
  }

  // Extra space is not for files (My safe files and My storage leave it alone).
  isSpace(r) {
    if (r?.kind !== 'storage') return false;
    return this.record(r.rental_id).use === 'os' || (!!this.adding && !this.adding.has(r.rental_id));
  }

  // The storage rental that is this mini-PC's extra space, or null.
  of(pcId) {
    return this.role.renting.find((r) => r.kind === 'storage' && !OVER.has(r.state) && this.record(r.rental_id).pc === pcId) || null;
  }

  show(pcId, state, text) {
    this.shown.set(pcId, { conn: this.role.sessions.get(pcId)?.conn, now: { state, text } });
    this.role.emit('changed');
  }

  // state.rentals of a mini-PC: { gb, state: 'waiting'|'opening'|'ready'|'later'|'error', text }, or null without extra space.
  stateOf(pc) {
    const r = this.of(pc.rental_id);
    if (!r) return null;
    const conn = this.role.sessions.get(pc.rental_id)?.conn;
    const shown = this.shown.get(pc.rental_id);
    const now = conn && shown?.conn === conn ? shown.now : { state: 'waiting', text: 'Your extra space comes when your PC starts.' };
    return { gb: Number(r.spec?.gb) || 0, ...now };
  }

  // ------------------------------------------------------------------ renting it, together with a new mini-PC

  hold(pcId) {
    this.held.add(pcId);
  }

  release(pcId) {
    if (this.held.delete(pcId)) this.role.engine.syncNow();
  }

  holds(pcId) {
    return this.held.has(pcId);
  }

  async say(pc, question, ms) {
    const stream = await within(this.role.openTunnel(pc, { kind: 'space', ...question }, ms), ms, 'The host did not answer.');
    stream.destroy();
    return stream.status;
  }

  /**
   * Rents the extra space of a mini-PC that was just rented and has not started yet (hold). The host is asked first, so
   * nobody pays for space it can't give. Never throws: without it the mini-PC starts as always, and the renter is told.
   * Returns the storage rental's id, or null.
   */
  async add(pcId, { gb, copies, agreeRules }) {
    const { role } = this;
    let pc;
    let id;
    try {
      await role.engine.freshSync();
      pc = role.renting.find((r) => r.rental_id === pcId);
      if (!pc) throw new Error('The host did not answer.');
      await this.say(pc, { gb }, ASK_MS);
      this.adding = new Set(role.renting.map((r) => r.rental_id));
      [id] = (await role.engine.rentStorage({ copies, agreeRules, use: 'os' }, pcId, false)).rentalIds;
      this.save(id, { use: 'os', pc: pcId, gb, key: crypto.randomBytes(32).toString('base64url') });
    } catch (e) {
      this.log(pcId, `not added: ${e.message}`);
      if (id) await this.end(id, 'Your PC has no extra space, because this PC could not save its key.');
      else role.engine.toast('warn', `Your PC starts without the extra space. You did not pay for it. ${e.message}`);
      return null;
    } finally {
      this.adding = null;
    }
    return (await this.give(pc, id, 3).catch(() => null)) === false ? null : id;
  }

  // Tells the host which storage is the extra space of this mini-PC. true: it knows. false: it said no, so that storage
  // ended. null: no clear answer (onSync asks again).
  async give(pc, id, tries = 1) {
    for (let i = 1; i <= tries; i++) {
      if (i > 1) await sleep(2000);
      this.askedAt.set(id, Date.now());
      try {
        const later = (await this.say(pc, { storage: id }, GIVE_MS)).later === true;
        this.save(id, { given: true, later });
        if (later) this.show(pc.rental_id, 'later', LATER);
        return true;
      } catch (e) {
        this.log(id, `the host did not take it: ${e.message}`);
        if (e.retry === false) {
          await this.end(id, `Your PC has no extra space. ${e.message}`);
          return false;
        }
      }
    }
    return null;
  }

  // Stops extra space that can't be used (any more), so nobody goes on paying for it.
  async end(id, why) {
    if (this.ending.has(id)) return;
    this.ending.add(id);
    try {
      await this.role.engine.endRental({ rentalId: id });
      this.role.engine.toast('warn', why);
    } catch (e) {
      this.log(id, `could not end it: ${e.message}`);
      this.ending.delete(id);
    }
  }

  // A new list from the hub. Extra space ends with its mini-PC, also when that moved to another host. The hub does not
  // know what the storage is for, so this app looks after it.
  onSync() {
    const { role } = this;
    if (!role.rentingLoaded || role.engine.creatingPCs || role.engine.cart?.busy) return;
    for (const r of role.renting) {
      if (r.kind !== 'storage' || OVER.has(r.state)) continue;
      const id = r.rental_id;
      const rec = this.record(id);
      if (rec.use !== 'os') continue;
      const pc = role.renting.find((x) => x.rental_id === rec.pc);
      if (!pc && !this.lost.has(id)) {
        this.lost.add(id);
        continue;
      }
      if (pc) this.lost.delete(id);
      if (!pc || OVER.has(pc.state)) this.end(id, 'Your PC has ended, so its extra space ended too.');
      else if (pc.host?.pubkey && r.host?.pubkey && pc.host.pubkey !== r.host.pubkey) {
        this.end(id, 'Your PC moved to another host. Its extra space could not come with it, so it ended.');
      } else if (!rec.given && r.host?.online !== false && Date.now() - (this.askedAt.get(id) || 0) > AGAIN_MS) {
        this.give(pc, id).catch((e) => this.log(id, e.message));
      }
    }
  }

  // ------------------------------------------------------------------ inside the mini-PC

  // The mini-PC is connected and has its password: opens its extra space. A problem with it never stops the mini-PC.
  async open(session, conn) {
    const r = this.of(session.id);
    if (!r) return;
    session.set('unlocking', 'Opening your extra space…');
    this.show(session.id, 'opening', 'Opening your extra space…');
    const work = this.openDisk(session, conn, r.rental_id).catch((e) => {
      this.log(r.rental_id, e.message);
      if (session.conn === conn) this.show(session.id, 'error', NOT_NOW);
    });
    await within(work, OPEN_WAIT_MS, 'later').catch(() => {});
  }

  async openDisk(session, conn, id) {
    if (this.role.loginState.get(session.id) !== 'ready') throw new Error('this mini-PC has no password');
    const { key, made, given, later } = this.record(id);
    let code;
    // (a new disk: tried again, in case the mini-PC was only too busy)
    for (let i = 0; i < (made ? 1 : 3); i++) {
      if (i) await sleep(3000);
      const ran = await this.run(conn, this.role.loginPassword(session.rental), key);
      if (session.closed || session.conn !== conn) return;
      code = ran.code;
      if (!Number.isInteger(code)) throw new Error('the connection ended');
      if (code === 0) {
        this.save(id, { given: true, later: false, made: true });
        this.show(session.id, 'ready', 'In the folder extra-space on your PC.');
        if (made && /^formatted$/m.test(ran.stdout)) {
          this.role.engine.toast('warn', "Your PC's extra space is new and empty. The host's PC lost the old one.");
        }
        return;
      }
      this.log(id, `fc-extra said ${code}: ${oneLine(ran.out, 200)}`);
      if (code === 2 || code === 5) break;
    }
    if (code === 5 && (!given || later)) {
      this.show(session.id, 'later', LATER);
    } else {
      this.show(session.id, 'error', code === 5 ? NOT_THERE : NOT_NOW);
      if (!made && code !== 2) await this.end(id, 'Your PC could not make its extra space, so FastCompute ended it. Your PC works as always.');
    }
  }

  // Runs fc-extra as root. The key goes in only after the script asks for it: sudo reads the password from the same input,
  // and some versions of it swallow what comes right after that.
  run(conn, password, key) {
    const script = fs.readFileSync(SCRIPT_FILE, 'utf8').replace(/\r\n/g, '\n').replaceAll("'", "'\\''");
    return this.exec(conn, `sudo -S -k -p '' sh -c '${script}'`, (ch) => {
      let seen = '';
      const onData = (d) => {
        seen += d;
        if (!/^key\?$/m.test(seen)) return;
        ch.removeListener('data', onData);
        ch.end(`${key}\n`);
      };
      ch.on('data', onData);
      ch.write(`${password}\n`);
    }, RUN_MS, undefined, 'Opening the extra space');
  }
}

module.exports = { RenterSpaces };
