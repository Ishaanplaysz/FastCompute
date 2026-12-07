'use strict';
// Renter side of GPU sharing: sends one demo job through a 'gpu' tunnel and returns the result.
//
//   const client = new GpuClient({ openTunnel, log });
//   const { image, text, gpuSeconds } = await client.run(rental, 'fractal');   // image only for 'fractal'
//
// openTunnel(rental, purpose) must resolve to the encrypted stream after the host's {"ok":true}.
// The run fails if the host sends nothing for 90 s; a slow answer that keeps arriving (a ~1.2 MB
// picture over Tor) may take up to 5 min.
const { VERSION, DEMOS, MAX_RESPONSE_BYTES, fail, readLine, writeLine, cleanResult } = require('./protocol');

const RESPONSE_TIMEOUT_MS = 90 * 1000;
const RESPONSE_MAX_MS = 5 * 60 * 1000;
const CLOSE_GRACE_MS = 10 * 1000;

class GpuClient {
  constructor({ openTunnel, log = () => {}, timeoutMs = RESPONSE_TIMEOUT_MS, maxMs = RESPONSE_MAX_MS }) {
    this.openTunnel = openTunnel;
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.maxMs = maxMs;
  }

  async run(rental, demo) {
    if (!DEMOS.includes(demo)) throw fail('Unknown GPU job.');
    if (!rental || !rental.rental_id) throw fail('You are not renting a GPU.');
    const stream = await this.openTunnel(rental, { kind: 'gpu', rental: rental.rental_id, epoch: rental.epoch });
    stream.on('error', (e) => this.log(`gpu tunnel: ${e.message}`));
    let answered = false;
    try {
      if (!writeLine(stream, { v: VERSION, demo })) throw fail('The GPU host hung up.', true);
      let line;
      try {
        line = await readLine(stream, {
          maxBytes: MAX_RESPONSE_BYTES,
          timeoutMs: this.timeoutMs,
          maxMs: this.maxMs,
          timeoutMessage: 'The GPU host did not answer in time.',
        });
      } catch (e) {
        if (e.message === 'connection closed') throw fail('The GPU host hung up.', true);
        throw e;
      }
      answered = true;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        throw fail('The GPU host sent a bad answer.');
      }
      if (!msg || typeof msg !== 'object') throw fail('The GPU host sent a bad answer.');
      if (msg.ok !== true) throw fail(String(msg.error || 'The GPU job failed.').slice(0, 200), !!msg.retry);
      return cleanResult(msg.result, demo);
    } finally {
      if (answered) {
        // hang up politely (the host has already ended its side), so neither side sees an error
        stream.end();
        stream.resume();
        setTimeout(() => stream.destroy(), CLOSE_GRACE_MS).unref();
      } else {
        stream.destroy();
      }
    }
  }
}

module.exports = { GpuClient };
