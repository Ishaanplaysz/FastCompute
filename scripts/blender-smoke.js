'use strict';
// Windows, Node 22.6+ and Blender 5.2 already installed in Program Files.
// node scripts\blender-smoke.js --backend CUDA   (or --backend ONEAPI)
const assert = require('node:assert/strict');
const { duplexPair } = require('node:stream');
const { GpuHost } = require('../engine/gpu/host-gpu');
const { GpuClient } = require('../engine/gpu/client');
const { renderScene, sampleScene } = require('../engine/gpu/blender');
const { BLENDER_BACKENDS, BLENDER_OFF, cleanResult } = require('../engine/gpu/protocol');

async function main([flag, backend, ...extra]) {
  if (flag !== '--backend' || !BLENDER_BACKENDS.includes(backend) || extra.length) {
    throw new Error('Usage: node scripts\\blender-smoke.js --backend CUDA|ONEAPI');
  }
  if (process.platform !== 'win32' || !duplexPair) throw new Error('Requires Windows and Node 22.6 or later.');
  console.log(`Cycles ${backend}: single-host loopback, not a full installed rental. No hub or credits.`);

  const rental = { rental_id: 'blender-smoke', epoch: 1, blender: backend };
  const renders = [];
  const host = new GpuHost({
    log: console.log,
    async render(...args) {
      const result = await renderScene(...args);
      renders.push(result); // Compare the renter's PNG with the same render, not the free probe.
      return result;
    },
  });
  let tunnels = 0;
  const client = new GpuClient({
    async openTunnel(_rental, purpose) {
      assert.deepEqual(purpose, { kind: 'gpu', rental: rental.rental_id, epoch: rental.epoch });
      const [local, remote] = duplexPair();
      tunnels++;
      host.handle(remote, { rentalId: purpose.rental, canRender: () => true }).catch((err) => remote.destroy(err));
      return local;
    },
  });
  const run = () => client.runBlender(rental, backend, sampleScene());
  const started = performance.now();
  await host.enableBlender(backend);
  const device = host.blenderDevice;
  assert.equal(device.backend, backend);
  assert.equal(host.secondsFor(rental.rental_id), 0);
  console.log(`Free check: ${device.name} (${backend}), ${Math.round(performance.now() - started)} ms, 0 billable seconds.`);

  const sent = performance.now();
  const result = cleanResult(await run().finally(() => host.disableBlender()), 'blender');
  assert.deepEqual(renders[1].device, device);
  assert.ok(result.image === renders[1].image, 'Renter PNG differs from host PNG');
  const png = Buffer.from(result.image.split(',')[1], 'base64');
  const seconds = host.secondsFor(rental.rental_id);
  assert.ok(seconds > 0);
  assert.equal(result.gpuSeconds, seconds);
  console.log(`Matching PNG: ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}, ${Math.round(performance.now() - sent)} ms, ${seconds.toFixed(3)} host billable seconds.`);

  await assert.rejects(run(), { message: BLENDER_OFF });
  assert.equal(tunnels, 2);
  assert.equal(renders.length, 2);
  assert.equal(host.secondsFor(rental.rental_id), seconds);
  console.log('PASS: disabled host refused the next preview without rendering or billing.');
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
