'use strict';
const { BLENDER_BACKENDS } = require('./protocol');
const { MICRO, toMicro, oneLine } = require('../util');

async function renderFrames({ cards, first, last, signal, load, render }) {
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > 250000
    || last <= first || last - first >= 8) {
    throw new Error('Choose 2 to 8 consecutive frames between 1 and 250000.');
  }
  const count = last - first + 1;
  if (!Array.isArray(cards) || !cards.length || cards.length > count) {
    throw new Error('Choose at least one graphics card and no more cards than frames.');
  }
  const devices = new Set();
  for (const card of cards) {
    if (typeof card?.device !== 'string' || !/^g[0-9a-f]{24}$/.test(card.device) || devices.has(card.device)
      || !BLENDER_BACKENDS.includes(card.backend) || !Number.isFinite(card.price) || card.price < 0 || card.price > 100) {
      throw new Error('Choose different graphics cards with valid Blender devices and prices.');
    }
    devices.add(card.device);
  }

  if (signal?.aborted) return { frames: [], credits: 0, gpuSeconds: 0, stopped: true, error: null };
  const meshes = await load(signal);
  if (meshes === null) return null;
  if (!Array.isArray(meshes) || meshes.length !== count || [...meshes].some((m) => !Buffer.isBuffer(m) || !m.length)) {
    throw new Error('Blender did not export all the requested frames.');
  }

  const frames = [];
  let next = 0, micro = 0, gpuSeconds = 0, error = null;
  await Promise.all(cards.map(async (card) => {
    while (next < count && !error && !signal?.aborted) {
      // Claim before awaiting: the next free card takes the next unassigned frame.
      const i = next++;
      try {
        const { image, gpuSeconds: seconds, credits } = await render(card, meshes[i], signal);
        frames[i] = { frame: first + i, device: card.device, backend: card.backend, image, gpuSeconds: seconds, credits };
        micro += toMicro(credits);
        gpuSeconds += seconds;
      } catch (e) {
        if (!error && !signal?.aborted) error = oneLine(e?.message || (typeof e === 'string' ? e : '')) || 'Rendering failed.';
      }
    }
  }));
  return { frames: frames.filter(Boolean), credits: micro / MICRO, gpuSeconds, stopped: !!signal?.aborted, error };
}

module.exports = { renderFrames };
