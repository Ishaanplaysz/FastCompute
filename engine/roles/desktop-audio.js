'use strict';
// One screen, one authenticated SSH login. Opus packets travel only in request/reply IPC, not the event feed.
const commands = require('./desktop-audio-guest');

const MAX_PACKET = 1275;
const WINDOW = 8;
const CLOSED = 'Desktop audio stopped. Check the desktop connection.';
const UNAVAILABLE = 'This Ubuntu desktop needs a running PulseAudio or PipeWire audio service, PulseAudio tools, Python 3 and Opus.';
const unsupported = (kind) => ({
  sound: 'This Ubuntu desktop cannot record its speaker output. Check its default output and PulseAudio tools.',
  mic: 'Ubuntu could not create a private microphone. This desktop needs PulseAudio module-pipe-source support.',
}[kind] || UNAVAILABLE);

function closeChannel(ch) {
  try { ch?.end(); } catch { /* transport gone */ }
  try { ch?.close(); } catch { /* transport gone */ }
}

class Stream {
  constructor(kind, id, onClose) {
    this.kind = kind;
    this.id = id;
    this.onClose = onClose;
    this.queue = [];
    this.partial = Buffer.alloc(0);
    this.pending = 0;
  }

  open(conn) {
    return new Promise((resolve, reject) => {
      this.start = { resolve, reject };
      const failed = () => this.close(this.start ? unsupported(this.kind) : CLOSED);
      this.timeout = setTimeout(failed, 12000);
      try {
        conn.exec(commands[this.kind], (err, ch) => {
          if (err) return failed();
          ch.on('error', failed);
          if (this.closed) return closeChannel(ch);
          this.channel = ch;
          ch.stderr?.resume();
          ch.once('end', failed);
          ch.once('close', failed);
          ch.on('data', (data) => {
            if (this.closed) return;
            try { this.receive(data); } catch { failed(); }
          });
        });
      } catch {
        failed();
      }
    });
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timeout);
    this.queue.length = 0;
    this.partial = Buffer.alloc(0);
    this.start?.reject(new Error(reason || CLOSED));
    if (reason) this.reader?.reject(new Error(reason));
    else this.reader?.resolve({ stopped: true });
    this.onClose(reason && !this.start && this.kind !== 'probe' ? reason : null);
    closeChannel(this.channel);
  }

  receive(data) {
    if (!Buffer.isBuffer(data) || !data.length) return this.close(CLOSED);
    if (this.start) {
      const code = data[0];
      if (this.kind === 'probe') {
        if (data.length !== 1 || code > 3) return this.close(UNAVAILABLE);
        this.start.resolve({ sound: !!(code & 1), mic: !!(code & 2) });
        this.start = null;
        return this.close();
      }
      if (code !== 1) return this.close(unsupported(this.kind));
      this.start.resolve({ ready: true });
      this.start = null;
      this.timeout.refresh();
      data = data.subarray(1);
      if (!data.length) return;
    }
    if (this.kind === 'mic') {
      if (data.length > this.pending || data.some((v) => v !== 1)) return this.close(CLOSED);
      this.pending -= data.length;
      this.timeout.refresh();
      return;
    }

    // An SSH chunk may split a length field or contain several complete packets.
    if (data.length + this.partial.length > WINDOW * (2 + MAX_PACKET)) return this.close(CLOSED);
    let buf = this.partial.length ? Buffer.concat([this.partial, data]) : data;
    let count = 0;
    while (buf.length >= 2) {
      const n = buf.readUInt16BE();
      if (!n || n > MAX_PACKET || ++count > WINDOW) return this.close(CLOSED);
      if (buf.length < n + 2) break;
      const packet = Uint8Array.from(buf.subarray(2, n + 2)).buffer;
      buf = buf.subarray(n + 2);
      if (this.reader) {
        this.reader.resolve({ data: packet });
        this.reader = null;
      } else {
        if (this.queue.length === 3) this.queue.shift();
        this.queue.push(packet);
      }
      if (!this.channel.write(Buffer.from([1]))) return this.close(CLOSED);
    }
    this.partial = buf;
  }

  read() {
    if (this.reader) throw new Error('Sound is already being read.');
    this.timeout.refresh();
    if (this.queue.length) return { data: this.queue.shift() };
    return new Promise((resolve, reject) => { this.reader = { resolve, reject }; });
  }

  write(data) {
    if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > MAX_PACKET) throw new Error('Invalid microphone packet.');
    // SSH's own window is measured in megabytes. Bound outstanding speech to 160 ms instead.
    if (this.pending >= WINDOW || this.channel.writableNeedDrain) return { sent: false };
    const packet = Buffer.alloc(2 + data.byteLength);
    packet.writeUInt16BE(data.byteLength);
    Buffer.from(data).copy(packet, 2);
    this.pending++;
    try {
      this.channel.write(packet);
    } catch {
      this.close(CLOSED);
      throw new Error(CLOSED);
    }
    return { sent: true };
  }
}

class DesktopAudio {
  constructor(conn, ws, screen, signal, notify) {
    this.conn = conn;
    this.ws = ws;
    this.notify = notify;
    this.streams = new Map();
    const stop = () => {
      if (this.closed) return;
      signal.removeEventListener('abort', stop);
      ws.off('close', stop);
      ws.off('error', stop);
      for (const event of ['end', 'close', 'error']) screen.off(event, stop);
      this.closed = true;
      for (const stream of this.streams.values()) stream.close(CLOSED);
    };
    signal.addEventListener('abort', stop, { once: true });
    ws.once('close', stop);
    ws.once('error', stop);
    for (const event of ['end', 'close', 'error']) screen.once(event, stop);
    this.close = stop;
  }

  async call({ action, direction, streamId, data }) {
    if (this.closed || this.ws.readyState !== 1) throw new Error(CLOSED);
    const kind = action === 'probe' ? 'probe' : direction;
    if (action !== 'probe' && (!['mic', 'sound'].includes(kind) || typeof streamId !== 'string' || !/^[\w-]{16,64}$/.test(streamId))) {
      throw new Error('Invalid desktop audio request.');
    }
    const current = this.streams.get(kind);
    if (action === 'probe' || action === 'start') {
      if (current) throw new Error('Desktop audio is already in use.');
      const stream = new Stream(kind, streamId, (error) => {
        this.streams.delete(kind);
        if (error) this.notify({ direction, streamId, error });
      });
      this.streams.set(kind, stream);
      return stream.open(this.conn);
    }
    if (!current || current.id !== streamId) throw new Error(CLOSED);
    if (action === 'stop') {
      current.close();
      return {};
    }
    if (current.start) throw new Error('Desktop audio is not ready.');
    if (action === 'read' && kind === 'sound') return current.read();
    if (action === 'write' && kind === 'mic') return current.write(data);
    throw new Error('Invalid desktop audio request.');
  }
}

module.exports = { DesktopAudio };
