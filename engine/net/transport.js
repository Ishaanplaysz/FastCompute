'use strict';
// How computers reach each other:
//   * 'tor'  - private mode: hosts publish an onion address, renters connect through Tor (IP stays hidden)
//   * 'tcp'  - direct mode / testing: hosts listen on a TCP port and publish ip:port. In direct mode the same listener
//              also gets an onion address once Tor is ready (addOnion): the backup way in when a router blocks the
//              direct line, and the way in for renters with Private mode on.
// Every connection is then wrapped in the encrypted, authenticated channel (secure-channel.js).
const net = require('node:net');
const { EventEmitter } = require('node:events');

// The open connections of each listener (they end when it closes: see close()).
const OPEN = new WeakMap();

const ONION_RE = /^[a-z2-7]{56}\.onion$/;
const NO_SAFE_WAY = 'This host has no safe way in (it would see your IP address). Rent another PC.';

function goodPort(p) {
  return Number.isInteger(p) && p >= 1 && p <= 65535;
}

// The onion address and port of a hub address, or null when it is not a real (v3) onion address on a normal port.
function onionTarget(address) {
  const onion = address?.onion;
  const port = address?.port === undefined || address?.port === null ? 443 : Number(address.port);
  if (typeof onion !== 'string' || !ONION_RE.test(onion) || !goodPort(port)) return null;
  return { onion, port };
}

class Transport extends EventEmitter {
  // allowTcp: plain TCP to a published ip:port shows this PC's IP address to the host, so it is only for tests on one
  // PC (FASTCOMPUTE_TRANSPORT=tcp). Otherwise a host that publishes only { tcp } is never connected to (a bad host
  // could use it to learn the IP address of a renter with Private mode on).
  constructor({ mode, tor, bindHost = '127.0.0.1', publicHost = '127.0.0.1', profile, allowTcp = false }) {
    super();
    this.mode = mode;
    this.tor = tor;
    this.allowTcp = !!allowTcp;
    this.bindHost = bindHost;
    this.publicHost = publicHost;
    this.profile = profile;
    this.server = null;
    this.address = null;
    this.onionId = null;
    this.gen = 0; // +1 on every close: an onion that was still being made for an old listener is taken down
  }

  // Starts accepting connections. Returns the address to publish in the hub. If the onion address could not be made
  // (Tor not ready), the listener stays and the next call tries again (it never returns a null address).
  async listen(onSocket) {
    if (this.server && this.address) return this.address;
    if (!this.server) {
      const open = new Set();
      const server = net.createServer({ pauseOnConnect: true }, (socket) => {
        open.add(socket);
        socket.once('close', () => open.delete(socket));
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 30000);
        onSocket(socket);
      });
      OPEN.set(server, open);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, this.bindHost, resolve);
      });
      this.server = server;
    }
    const port = this.server.address().port;
    if (this.mode === 'tor') {
      if (!this.tor) throw new Error('Private mode (Tor) is not running yet');
      this.onionId = await this.publishOnion(port, true);
      this.address = { onion: `${this.onionId}.onion`, port: 443 };
    } else {
      this.address = { tcp: `${this.publicHost}:${port}` };
    }
    return this.address;
  }

  // The onion service for this listener's port (the saved key keeps the address the same every time).
  async publishOnion(port, waitForUpload) {
    const saved = this.profile.readSecret('onion-key');
    const { serviceId, keyBlob } = await this.tor.publish(port, saved?.keyBlob || null, { waitForUpload });
    if (!saved || saved.keyBlob !== keyBlob) this.profile.writeSecret('onion-key', { keyBlob });
    return serviceId;
  }

  // Direct mode: give the open listener an onion address too. Resolves with the new address, or null when there is no
  // listener (or it closed while Tor was making the address). Renters' Tor keeps trying for a while, so the address is
  // published as soon as Tor has it (the directory upload follows within a minute or so).
  async addOnion() {
    const server = this.server;
    const gen = this.gen;
    if (!server || !this.address || !this.tor) return null;
    if (this.address.onion) return this.address;
    const serviceId = await this.publishOnion(server.address().port, false);
    if (gen !== this.gen || this.server !== server || !this.address) {
      // closed meanwhile: take this onion down, unless a newer listener already uses the same address
      if (this.onionId !== serviceId) await this.tor.unpublish(serviceId).catch(() => {});
      return null;
    }
    this.onionId = serviceId;
    this.address = { ...this.address, onion: `${serviceId}.onion`, port: 443 };
    return this.address;
  }

  async connect(address, timeoutMs = 180000) {
    if (address?.onion) {
      const target = onionTarget(address);
      if (!target) throw new Error('This host has a broken address. Rent another PC.');
      if (!this.tor) throw new Error('private mode (Tor) is needed to reach this host');
      return this.tor.connect(target.onion, target.port, timeoutMs);
    }
    if (address?.tcp && !this.allowTcp) throw new Error(NO_SAFE_WAY);
    if (address?.tcp) {
      const [host, portText] = String(address.tcp).split(/:(?=\d+$)/);
      const port = Number(portText);
      if (!host || !goodPort(port)) throw new Error('This host has a broken address. Rent another PC.');
      const socket = net.connect(port, host);
      socket.setNoDelay(true);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error('the host did not answer'));
        }, timeoutMs);
        socket.once('connect', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.once('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      socket.pause();
      return socket;
    }
    throw new Error('this host has no address yet (is it online?)');
  }

  // Stops taking connections and ends the open ones: a tunnel that stays open would otherwise keep the listener from
  // closing for as long as someone uses it (turning Private mode on or off, signing out and quitting waited for it).
  // Renters' apps reconnect by themselves, to the new way in.
  async close() {
    this.gen++;
    const id = this.onionId;
    this.onionId = null;
    if (id && this.tor) await this.tor.unpublish(id);
    const server = this.server;
    this.server = null;
    this.address = null;
    if (!server) return;
    const closed = new Promise((resolve) => server.close(() => resolve()));
    for (const socket of OPEN.get(server) || []) socket.destroy();
    await closed;
  }
}

module.exports = { Transport, onionTarget, ONION_RE };
