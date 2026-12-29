'use strict';
// Blender frame previews use the renter's ready cards, including parts of assembled computers.
(function () {
  const { h, setText, show, fmt, ui } = FC;
  const PNG = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

  function offers(s) {
    if (!s.user?.id || s.gpuFarm !== true) return [];
    const hosts = new Map();
    for (const r of s.rentals) {
      if (r.kind !== 'gpu' || !r.host || !r.blender) continue;
      const { device, backend, price } = r.blender;
      if (!device || !backend || !Number.isFinite(price) || price < 0) continue;
      // Each host has one Blender worker. Offer its least expensive eligible rental.
      if (hosts.has(r.host) && hosts.get(r.host).card.price <= price) continue;
      hosts.set(r.host, { host: r.host, name: r.gpuName, card: { device, backend, price } });
    }
    return [...hosts.values()];
  }

  function choose(available) {
    const frameInput = (id, value) => h('input', { class: 'text-input', id, type: 'number', min: 1, max: 250000,
      step: 1, required: true, value, on: { input: review } });
    const first = frameInput('farm-first', 1);
    const last = frameInput('farm-last', 2);
    const checks = available.map(({ host, name, card }, i) => ui.checkbox({
      label: [host, name, card.backend].filter(Boolean).join(' · '),
      sub: `${fmt.price(card.price)} credits per GPU-minute`, checked: i < 2, onChange: review,
    }));
    const estimate = h('div', { class: 'estimate', role: 'status' });
    const dialog = FC.dialog({
      title: 'Blender render farm', className: 'dialog-farm', initialFocus: first,
      body: h('div', { class: 'form' },
        h('p', { class: 'dialog-text', text: 'Preview 2 to 8 consecutive frames as 512 x 512 PNGs. Simple colors and lighting only. Failed frames are not retried.' }),
        h('div', { class: 'farm-range' },
          h('label', { class: 'field' }, h('span', { class: 'field-label', text: 'First frame' }), first),
          h('label', { class: 'field' }, h('span', { class: 'field-label', text: 'Last frame (included)' }), last)),
        h('p', { class: 'field-label', id: 'farm-hosts', text: 'Choose up to 8 hosts, one card per host' }),
        h('div', { class: 'farm-grid', id: 'farm-cards', role: 'group', aria: { labelledby: 'farm-hosts' } }, checks.map((c) => c.el)),
        h('p', { class: 'dialog-note', text: 'The next free card takes the next frame. Each card charges its own rate.' }),
        estimate,
        h('p', { class: 'dialog-note', text: 'Choose a trusted .blend file on this PC. You need Blender 5.2, a perspective camera and at most 8,192 triangles per frame.' }),
        h('p', { class: 'flash flash-warn', text: 'The .blend file stays on this PC. Each selected host can see your geometry, including parts outside the camera view. Do not send private work.' })),
      actions: [
        { label: 'Cancel' },
        { label: 'Choose file and render', kind: 'primary', id: 'farm-start', onClick: () => {
          const order = review();
          if (order) dialog.close(order);
          return false;
        } },
      ],
    });
    const start = dialog.el.querySelector('#farm-start');

    function review() {
      const selected = available.filter((_, i) => checks[i].get());
      for (const c of checks) c.input.disabled = !c.get() && selected.length >= 8;
      const from = first.valueAsNumber;
      const to = last.valueAsNumber;
      const count = to - from + 1;
      let error = '';
      if (![from, to].every((n) => Number.isInteger(n) && n >= 1 && n <= 250000)) error = 'Enter whole frame numbers from 1 to 250,000.';
      else if (count < 2 || count > 8) error = 'Choose 2 to 8 frames, including the first and last.';
      else if (!selected.length) error = 'Choose at least one card.';
      else if (selected.length > count) error = 'Choose at least one frame for each selected card.';
      start.disabled = !!error;
      estimate.classList.toggle('field-error', !!error);
      if (error) {
        setText(estimate, error);
        return null;
      }
      const highest = Math.max(...selected.map((x) => x.card.price));
      setText(estimate, `${count} frames on ${fmt.plural(selected.length, 'card', 'cards')} · at most ${fmt.price(count * highest)} credits total (60 seconds per frame at the highest rate of ${fmt.price(highest)} credits per GPU-minute).`);
      return { selected, first: from, last: to };
    }

    review();
    return dialog;
  }

  function results({ frames, credits, gpuSeconds, stopped, error }, { first, last, selected }) {
    const previews = [];
    const missing = [];
    for (let frame = first; frame <= last; frame++) {
      const f = frames.find((x) => x.frame === frame);
      if (!f || typeof f.image !== 'string' || !PNG.test(f.image)) {
        missing.push(frame);
        continue;
      }
      const source = selected.find((x) => x.card.device === f.device);
      previews.push(h('div', { class: 'farm-frame' },
        h('img', { class: 'blender-image', src: f.image, alt: `Blender preview of frame ${frame}` }),
        h('strong', { text: `Frame ${frame}` }),
        h('p', { class: 'dialog-note', text: [source?.host, f.backend].filter(Boolean).join(' · ') }),
        h('p', { class: 'dialog-note', text: `${f.gpuSeconds.toFixed(2)} seconds of graphics card time · ${FC.shortCredits(f.credits)} credits` }),
        h('a', { class: 'btn btn-soft btn-sm', data: { frame }, href: f.image, download: `FastCompute-frame-${frame}.png`,
          aria: { label: `Download frame ${frame} as PNG` }, text: 'Download PNG' })));
    }
    return FC.dialog({
      title: stopped ? 'Rendering stopped' : error || missing.length ? 'Rendering interrupted' : 'Blender previews',
      className: 'dialog-farm',
      body: h('div', { class: 'form', id: 'farm-results' },
        h('p', { class: 'dialog-text', text: `${previews.length} of ${last - first + 1} frames ready · ${gpuSeconds.toFixed(2)} seconds of graphics card time · about ${FC.shortCredits(credits)} credits` }),
        error && h('p', { class: 'flash flash-warn', text: error }),
        missing.length > 0 && h('p', { class: 'dialog-note', text: `No PNG for frames: ${missing.join(', ')}. No automatic retries.` }),
        h('div', { class: 'farm-grid' }, previews)),
      actions: [{ label: 'Done', kind: 'primary' }],
    });
  }

  FC.renderFarm = function () {
    const el = ui.button('Blender render farm', { icon: 'gpu', size: 'sm', id: 'farm-open', onClick: open });
    el.hidden = true;
    let active = null;

    async function open() {
      const available = offers(FC.state);
      if (active || !available.length) return;
      const run = { account: FC.state.user.id, dialog: choose(available) };
      active = run;
      const current = () => active === run && FC.state.user?.id === run.account && FC.state.gpuFarm === true;
      try {
        const order = await run.dialog.closed;
        if (!order || !current()) return;
        const { selected, first, last } = order;
        const latest = offers(FC.state);
        if (!selected.every(({ host, card }) => latest.some((x) => x.host === host && x.card.device === card.device
          && x.card.backend === card.backend && x.card.price === card.price))) {
          FC.toast('warn', 'A card or price changed. Open the render farm again to review it.');
          return;
        }
        const requestId = crypto.randomUUID();
        const status = h('p', { class: 'dialog-text', role: 'status', text: `Preparing frames ${first} to ${last}. Cancelling keeps your rentals. Completed frames can still cost credits.` });
        run.dialog = FC.dialog({
          title: 'Rendering Blender previews', dismissible: false, body: status,
          actions: [{ label: 'Cancel rendering', id: 'farm-cancel', onClick: async (btn) => {
            if (!current()) return false;
            try {
              const reply = await ui.busy(btn, () => FC.call('gpu.cancelBlender', { requestId }, { quiet: true }), 'Cancelling…');
              btn.disabled = reply.stopped;
              setText(status, reply.stopped ? 'Stopping and collecting finished frames…' : 'No running batch found. Waiting for the result…');
            } catch (e) {
              setText(status, e.message);
            }
            return false;
          } }],
        });
        let result;
        try {
          result = await FC.call('gpu.renderFrames', { cards: selected.map((x) => x.card), first, last, requestId }, { quiet: true });
        } catch (e) {
          if (current()) FC.toast('error', e.message);
          return;
        }
        if (result === null || !current()) return;
        run.dialog.close();
        run.dialog = results(result, order);
        await run.dialog.closed;
      } finally {
        run.dialog.close();
        if (active === run) active = null;
      }
    }

    return {
      el,
      update(s) {
        if (active && (s.user?.id !== active.account || s.gpuFarm !== true)) {
          active.dialog.el.hidden = true;
          active.dialog.close();
          active = null;
        }
        show(el, offers(s).length > 0);
      },
    };
  };
})();
