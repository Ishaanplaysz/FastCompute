'use strict';
// How computers reach each other:
//   * 'tor'  - private mode: hosts publish an onion address, renters connect through Tor (IP stays hidden)
//   * 'tcp'  - direct mode / testing: hosts listen on a TCP port and publish ip:port
// Every connection is then wrapped in the encrypted, authenticated channel (secure-channel.js).
const net = require('node:net');
const { EventEmitter } = require('node:events');

class Transport extends EventEmitter {
  constructor({ mode, tor, bindHost = '127.0.0.1', publicHost = '127.0.0.1', profile }) {
    super();
    this.mode = mode;
    this.tor = tor;
    this.bindHost = bindHost;
    this.publicHost = publicHost;
    this.profile = profile;
    this.server = null;
    this.address = null;
    this.onionId = null;
  }

  // Starts accepting connections. Returns the address to publish in the hub.
  async listen(onSocket) {
    if (this.server) return this.address;
    this.server = net.createServer({ pauseOnConnect: true }, (socket) => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 30000);
      onSocket(socket);
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, this.bindHost, resolve);
    });
    const port = this.server.address().port;
    if (this.mode === 'tor') {
      const saved = this.profile.readSecret('onion-key');
      const { serviceId, keyBlob } = await this.tor.publish(port, saved?.keyBlob || null);
      if (!saved || saved.keyBlob !== keyBlob) this.profile.writeSecret('onion-key', { keyBlob });
      this.onionId = serviceId;
      this.address = { onion: `${serviceId}.onion`, port: 443 };
    } else {
      this.address = { tcp: `${this.publicHost}:${port}` };
    }
    return this.address;
  }

  async connect(address, timeoutMs = 180000) {
    if (address?.onion) {
      if (!this.tor) throw new Error('private mode (Tor) is needed to reach this host');
      return this.tor.connect(address.onion, address.port || 443, timeoutMs);
    }
    if (address?.tcp) {
      const [host, port] = String(address.tcp).split(/:(?=\d+$)/);
      const socket = net.connect(Number(port), host);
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

  async close() {
    if (this.onionId) await this.tor.unpublish(this.onionId);
    this.onionId = null;
    if (this.server) await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
    this.address = null;
  }
}

module.exports = { Transport };
