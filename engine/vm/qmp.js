'use strict';
// Minimal QMP (QEMU Machine Protocol) client over TCP.

const net = require('node:net');
const { EventEmitter } = require('node:events');

class Qmp extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.closed = false;
    this._buf = '';
    this._nextId = 1;
    this._pending = new Map();
    socket.setEncoding('utf8');
    socket.on('data', (d) => this._onData(d));
    socket.on('error', () => {});
    socket.on('close', () => {
      this.closed = true;
      for (const { reject, timer } of this._pending.values()) {
        clearTimeout(timer);
        reject(new Error('QMP connection closed'));
      }
      this._pending.clear();
      this.emit('close');
    });
  }

  /** Connects, reads the greeting and negotiates capabilities. */
  static connect(port, { host = '127.0.0.1', timeoutMs = 10_000 } = {}) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const qmp = new Qmp(socket);
      let done = false;
      const fail = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error('QMP handshake timed out')), timeoutMs);
      socket.once('error', fail);
      qmp.once('close', () => fail(new Error('QMP connection closed during handshake')));
      qmp.once('greeting', () => {
        qmp.execute('qmp_capabilities').then(() => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(qmp);
        }, fail);
      });
    });
  }

  _onData(chunk) {
    this._buf += chunk;
    let nl;
    while ((nl = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, nl).trim();
      this._buf = this._buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.QMP) {
        this.emit('greeting', msg.QMP);
      } else if (msg.event) {
        this.emit('event', msg);
      } else if (msg.id !== undefined && this._pending.has(msg.id)) {
        const { resolve, reject, timer } = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`QMP error: ${msg.error.desc || msg.error.class}`));
        else resolve(msg.return);
      }
    }
    if (this._buf.length > 1 << 20) this._buf = '';
  }

  execute(command, args, { timeoutMs = 10_000 } = {}) {
    if (this.closed) return Promise.reject(new Error('QMP connection closed'));
    const id = this._nextId++;
    const msg = { execute: command, id };
    if (args) msg.arguments = args;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`QMP ${command} timed out`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this.socket.write(`${JSON.stringify(msg)}\r\n`);
    });
  }

  close() {
    this.socket.destroy();
  }
}

module.exports = { Qmp };
