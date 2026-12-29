'use strict';
// "My safe files" box (shown in My stuff): quota, upload (button or drop), download, delete (one, several or all).
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  const HOLD_MS = 500;

  FC.filesBox = function () {
    const t = {};
    const card = ui.card({ icon: 'lock', title: 'My safe files' });
    t.quota = ui.meter({ label: 'Space used' });
    t.upload = ui.button('Upload files', { kind: 'primary', icon: 'upload', id: 'files-upload' });
    t.upload.addEventListener('click', () => upload());
    t.more = ui.button('Get more space', { kind: 'soft', id: 'files-more', onClick: () => FC.goRent('storage') });
    t.drop = h('div', { class: 'dropzone', id: 'files-dropzone' }, t.upload, h('span', { class: 'drop-hint', text: 'or drop files here' }), h('span', { class: 'spacer' }), t.more);
    t.list = h('div', { class: 'file-list', id: 'files-list' });
    t.empty = ui.empty({ icon: 'inbox', title: 'No files yet', text: 'Files you upload will show up here.', className: 'empty-small' });
    const getSpace = ui.button('Rent storage', { kind: 'primary', id: 'files-get-space', onClick: () => FC.goRent('storage') });
    t.noSpace = ui.empty({ icon: 'storage', title: 'No safe space yet', text: 'Rent some storage first, then upload your files.', actions: [getSpace], className: 'empty-small' });
    t.select = ui.button('Select', { size: 'sm', id: 'files-select', onClick: () => startPicking() });
    t.clearFailed = ui.button('Clear failed uploads', { size: 'sm', id: 'files-clear-failed', onClick: () => clearFailed() });
    t.clearAll = ui.button('Clear all', { kind: 'danger', size: 'sm', icon: 'trash', id: 'files-clear-all', onClick: () => remove(files, 'Delete all your files?') });
    t.hint = h('span', { class: 'drop-hint', text: 'Tap the files you want to delete.' });
    t.cancel = ui.button('Cancel', { kind: 'ghost', size: 'sm', id: 'files-cancel', onClick: () => stopPicking(true) });
    t.deletePicked = ui.button('Delete (0)', { kind: 'danger-solid', size: 'sm', icon: 'trash', id: 'files-delete-picked' });
    t.deletePicked.addEventListener('click', () => remove(files.filter((f) => picked.has(f.id)), picked.size === 1 ? 'Delete this file?' : 'Delete these files?'));
    t.tools = h('div', { class: 'file-tools' }, t.select, t.clearFailed, t.hint, h('span', { class: 'spacer' }), t.clearAll, t.cancel, t.deletePicked);
    card.body.append(t.noSpace, t.quota.el, t.drop, t.tools, t.list, t.empty);

    let files = [];
    let account = null;
    let picking = false; // hold a file or press Select: then every file can be tapped
    const picked = new Set(); // file ids
    let hold = 0;
    let skipClick = false; // letting go after a hold is a click too; it must not take the file off again

    let depth = 0;
    t.drop.addEventListener('dragenter', (e) => {
      e.preventDefault();
      depth++;
      t.drop.classList.add('is-over');
    });
    t.drop.addEventListener('dragover', (e) => e.preventDefault());
    t.drop.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) t.drop.classList.remove('is-over');
    });
    t.drop.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      t.drop.classList.remove('is-over');
      upload(Array.from(e.dataTransfer?.files || []));
    });

    // dropped: files from Explorer. Without them the file window opens.
    async function upload(dropped) {
      if (!FC.requireAccount('Sign in to keep your files safe.')) return;
      try {
        const send = dropped?.length && window.fc?.dropFiles
          ? () => window.fc.dropFiles(dropped).catch((e) => {
            const why = String(e?.message || e).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
            FC.toast('error', why);
            throw e;
          })
          : () => FC.call('files.upload', {});
        const r = await ui.busy(t.upload, send, dropped?.length ? 'Adding files…' : 'Choose files…');
        const started = r && r.started;
        if (typeof started === 'number' && started > 0) FC.toast('info', `Uploading ${fmt.plural(started, 'file', 'files')}…`);
        else if (started === true) FC.toast('info', 'Uploading…');
      } catch (_) {
        // toast already shown
      }
    }

    function startPicking(row) {
      const first = row || t.list.firstChild;
      if (!first) return;
      picking = true;
      picked.clear();
      if (row) picked.add(row.fcFile.id);
      draw();
      first.focus({ preventScroll: true });
    }

    function stopPicking(focus) {
      picking = false;
      picked.clear();
      draw();
      if (focus && !t.select.hidden) t.select.focus({ preventScroll: true });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !picking) return;
      e.preventDefault();
      stopPicking(true);
    });

    function toggle(row) {
      const { id } = row.fcFile;
      if (!picked.delete(id)) picked.add(id);
      draw();
    }

    function makePickable(row) {
      let from = null;
      const letGo = () => clearTimeout(hold);
      row.addEventListener('pointerdown', (e) => {
        letGo();
        skipClick = false;
        if (picking || e.button || e.target?.closest?.('button')) return;
        from = e;
        hold = setTimeout(() => {
          if (picking || !files.includes(row.fcFile)) return;
          skipClick = true;
          startPicking(row);
        }, HOLD_MS);
      });
      row.addEventListener('pointermove', (e) => {
        if (from && Math.hypot(e.clientX - from.clientX, e.clientY - from.clientY) > 8) letGo();
      });
      for (const name of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(name, letGo);
      row.addEventListener('click', () => {
        if (skipClick) skipClick = false;
        else if (picking) toggle(row);
      });
      row.addEventListener('keydown', (e) => {
        if (!picking || (e.key !== ' ' && e.key !== 'Enter')) return;
        e.preventDefault();
        if (!e.repeat) toggle(row);
      });
    }

    // The files are fixed before the question opens: one that is added meanwhile is never deleted with them.
    async function remove(list, title) {
      const fileIds = list.map((f) => f.id);
      const what = list.length === 1 ? `"${list[0].name}"` : `${list.length} files`;
      const ok = await FC.confirm({ title, text: `${what} will be removed from your safe space. This can't be undone.`, yes: 'Delete', danger: true });
      if (!ok) return;
      stopPicking(true);
      try {
        const r = await FC.call('files.deleteMany', { fileIds });
        if (r?.deleted) FC.toast('success', `${fmt.plural(r.deleted, 'file', 'files')} deleted.`);
      } catch (_) {
        // toast already shown
      }
    }

    async function clearFailed() {
      try {
        const r = await FC.call('files.clearFailed', {});
        if (r?.cleared) FC.toast('success', 'Failed uploads cleared.');
      } catch (_) {
        // toast already shown
      }
    }

    function draw() {
      card.el.classList.toggle('is-picking', picking);
      show(t.tools, files.length > 0);
      show(t.select, !picking && files.length > 1);
      show(t.clearFailed, !picking && files.some((f) => f.error || f.gone));
      show(t.clearAll, !picking);
      for (const el of [t.hint, t.cancel, t.deletePicked]) show(el, picking);
      ui.setLabel(t.deletePicked, `Delete (${picked.size})`);
      t.deletePicked.disabled = !picked.size;
      for (const row of t.list.children) {
        show(row.fcRefs.box, picking);
        show(row.fcRefs.actions, !picking);
        const attrs = { tabindex: '0', role: 'checkbox', 'aria-checked': String(picked.has(row.fcFile.id)) };
        for (const name of Object.keys(attrs)) {
          if (picking) row.setAttribute(name, attrs[name]);
          else row.removeAttribute(name);
        }
      }
    }

    function createFile() {
      const name = h('span', { class: 'file-name' });
      const meta = h('span', { class: 'file-meta' });
      const dl = ui.button('Download', { kind: 'soft', size: 'sm', icon: 'download', data: { act: 'download' } });
      const del = h('button', { class: 'icon-btn icon-btn-sm icon-btn-danger', type: 'button', title: 'Delete', data: { act: 'delete' } }, FC.icon('trash'));
      const box = h('span', { class: 'check-box' });
      const actions = h('div', { class: 'file-actions' }, dl, del);
      const el = h('div', { class: 'file' }, box, h('span', { class: 'list-row-icon' }, FC.icon('copy')), h('div', { class: 'file-texts' }, name, meta), actions);
      el.fcRefs = { name, meta, dl, del, box, actions };
      makePickable(el);
      dl.addEventListener('click', async () => {
        try {
          const r = await ui.busy(dl, () => FC.call('files.download', { fileId: el.fcFile.id }));
          if (r && r.savedTo) FC.toast('success', `Saved to ${r.savedTo}`);
        } catch (_) {
          // toast already shown
        }
      });
      del.addEventListener('click', async () => {
        const f = el.fcFile;
        const ok = await FC.confirm({ title: 'Delete this file?', text: `"${f.name}" will be removed from your safe space. This can't be undone.`, yes: 'Delete', danger: true });
        if (!ok) return;
        try {
          await ui.busy(del, () => FC.call('files.delete', { fileId: f.id }));
          FC.toast('success', 'File deleted.');
        } catch (_) {
          // toast already shown
        }
      });
      return el;
    }

    function updateFile(el, f) {
      el.fcFile = f;
      const r = el.fcRefs;
      setText(r.name, f.name || 'file');
      if (r.name.title !== f.name) r.name.title = f.name || '';
      const copies = num(f.copies, 2);
      const none = f.error ? 'upload failed' : f.progress !== undefined ? `uploading ${f.progress}%` : f.gone ? 'not stored any more' : 'checking…';
      show(r.dl, copies > 0); // (its storage ended or it isn't there yet: nothing to download)
      setText(r.meta, [fmt.bytes(f.size), fmt.date(f.uploadedAt), copies ? fmt.plural(copies, 'copy', 'copies') : none].filter(Boolean).join(' · '));
      r.del.setAttribute('aria-label', `Delete ${f.name}`);
    }

    return {
      el: card.el,
      update(s) {
        const quota = Math.max(0, num(s.storage.quotaGb));
        const used = Math.max(0, num(s.storage.usedGb));
        const hasSpace = quota > 0;
        t.quota.set(hasSpace ? (used / quota) * 100 : 0, `${fmt.gb(used)} of ${fmt.gb(quota)}`);
        show(t.quota.el, hasSpace);
        show(t.drop, hasSpace);
        show(t.noSpace, !hasSpace);
        files = s.storage.files;
        FC.syncList(t.list, files, (f) => f.id, createFile, updateFile);
        for (const id of picked) if (!files.some((f) => f.id === id)) picked.delete(id);
        const who = s.user ? s.user.id : null;
        if (who !== account || !files.length) stopPicking();
        else draw();
        account = who;
        show(t.empty, hasSpace && !files.length);
      },
    };
  };

  // Both a separate rental and a card in an assembled computer use the same paid action.
  FC.blenderButton = function (getRental) {
    const btn = ui.button('Blender preview', { size: 'sm', data: { act: 'blender' } });
    btn.addEventListener('click', async () => {
      const r = getRental();
      const account = FC.state.user?.id;
      if (!account || !r?.blender) return;
      const { backend, device, price } = r.blender;
      const source = await FC.dialog({
        title: `Blender preview on ${r.host}`,
        body: h('div', { class: 'form' },
          h('p', { class: 'dialog-text', text: `Both choices use credits. ${backend} costs ${fmt.price(price)} credits per GPU-minute. One picture uses at most 60 seconds.` }),
          h('p', { class: 'dialog-note', text: 'One 512 x 512 picture with simple colors and lighting. Use a trusted .blend file with a perspective camera and up to 8,192 triangles. Opening a file needs Blender 5.2 on this PC.' }),
          h('p', { class: 'flash flash-warn', text: 'The host can see your mesh, including parts outside the picture. Only positions, colors and camera angle are sent, not the .blend file. Do not send private work.' })),
        actions: [
          { label: 'Cancel', autofocus: true },
          { label: 'Render sample', id: 'blender-sample', value: 'sample' },
          { label: 'Choose file and render', id: 'blender-file', kind: 'primary', value: 'file' },
        ],
      }).closed;
      if (!source || FC.state.user?.id !== account) return;
      const requestId = crypto.randomUUID();
      const progress = FC.dialog({
        title: 'Rendering Blender preview',
        dismissible: false,
        body: h('p', { class: 'dialog-text', role: 'status', text: `Waiting for ${r.host} (${backend}). Cancelling this picture keeps your GPU rental.` }),
        actions: [{
          label: 'Cancel preview', id: 'blender-cancel',
          onClick: async (cancel) => {
            await ui.busy(cancel, () => FC.call('gpu.cancelBlender', { requestId }), 'Cancelling…');
            return false;
          },
        }],
      });
      let result;
      try {
        result = await ui.busy(btn, () => FC.call('gpu.renderBlender', { device, backend, price, source, requestId }), 'Rendering…');
      } catch (_) {
        return; // FC.call shows the error.
      } finally {
        progress.close();
      }
      if (!result || FC.state.user?.id !== account) return;
      const { image, gpuSeconds, credits } = result;
      if (!/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(image)) {
        FC.toast('error', 'Blender did not return a PNG.');
        return;
      }
      FC.dialog({
        title: `Blender Cycles (${backend})`,
        body: h('div', { class: 'form' },
          h('img', { class: 'blender-image', src: image, alt: 'Rendered Blender preview' }),
          h('p', { class: 'dialog-text', text: `${gpuSeconds.toFixed(2)} seconds of graphics card time · about ${FC.shortCredits(credits)} credits` }),
          h('a', { class: 'btn btn-soft', id: 'blender-save', href: image, download: 'FastCompute-preview.png', text: 'Save PNG' })),
        actions: [{ label: 'Done', kind: 'primary' }],
      });
    });
    return btn;
  };

  // A demo uses the quote for one ready, already rented GPU.
  FC.gpuDemoBox = function () {
    const SAFE_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
    const card = ui.card({ icon: 'gpu', title: 'Try a GPU', sub: 'Run a short demo on a graphics card you rent.' });
    const note = h('p', { id: 'gpu-demo-note', role: 'status' });
    const picker = ui.select({ id: 'gpu-demo-device', label: 'Rented GPU' });
    const rent = ui.button('Rent GPU', { kind: 'primary', id: 'gpu-demo-rent', onClick: () => FC.goRent('gpu') });
    const fractal = ui.button('Draw a fractal', { kind: 'soft', id: 'gpu-demo-fractal' });
    const speed = ui.button('Run a speed test', { kind: 'soft', id: 'gpu-demo-speed' });
    const result = h('div', { class: 'gpu-result', id: 'gpu-result', role: 'status', data: { mode: 'idle' } }, h('div', { class: 'gpu-placeholder', text: 'Results show up here.' }));
    const cost = h('div', { class: 'gpu-cost', id: 'gpu-cost', hidden: true });
    const jobs = h('p', { class: 'card-note', text: 'To send jobs from a rented PC, add the PC and GPU to one cart, press Assemble and choose Short remote jobs only. Then type curl gpu.fastcompute.internal in the terminal. The desktop won’t get a GPU.' });
    card.body.append(note, picker.el, h('div', { class: 'gpu-actions' }, rent, fractal, speed), result, cost, jobs);
    let account;
    let choices = [];
    let selected;
    let working = false;
    let runId = 0;
    function reset() {
      runId++;
      working = false;
      selected = undefined;
      result.dataset.mode = 'idle';
      result.replaceChildren(h('div', { class: 'gpu-placeholder', text: 'Results show up here.' }));
      setText(cost, '');
      show(cost, false);
    }

    function update(s) {
      if (account !== s?.user?.id) {
        reset();
        account = s?.user?.id;
      }
      choices = [];
      for (const r of account ? s.rentals : []) {
        if (r.kind !== 'gpu' || !r.gpuDemo) continue;
        const { device, price, payWith } = r.gpuDemo;
        if (typeof device !== 'string' || !device || !Number.isFinite(price) || price < 0 || !['platform', 'cash_hours'].includes(payWith)) continue;
        const rate = payWith === 'cash_hours' ? 'Bonus hours' : `${fmt.price(price)} credits per GPU-minute`;
        const label = [r.hostName || r.host || 'Rented GPU', rate, r.gpuName].filter(Boolean).join(' · ');
        choices.push({ device, price, payWith, label });
      }
      // Only default the first time. A lost or changed quote needs an explicit choice, even if just one card remains.
      if (selected === undefined) selected = choices[0];
      const current = selected && choices.find((c) => c.device === selected.device && c.price === selected.price && c.payWith === selected.payWith);
      if (selected && !current) {
        reset(); // Release the picker and ignore any late reply from the old card.
        selected = null;
      }
      const available = choices.length > 0;
      const choose = available && (!current || choices.length > 1);
      const options = available && !current ? [{ device: '', label: 'Choose a GPU' }, ...choices] : choices;
      FC.syncList(picker.select, options, (c) => c.device,
        (c) => h('option', { value: c.device, disabled: !c.device }), (el, c) => setText(el, c.label));
      const value = current?.device || '';
      if (picker.select.value !== value) picker.select.value = value;
      show(picker.el, choose);
      setText(note, !available ? 'No rented GPU is ready on this PC.' : current ? current.label : 'Your GPU or its rate changed. Choose a GPU for your next job.');
      show(note, !choose || !current);
      show(rent, !available);
      show(fractal, available);
      show(speed, available);
      show(result, !!current || result.dataset.mode !== 'idle');
      picker.select.disabled = working;
      fractal.disabled = speed.disabled = working || !current;
    }

    picker.select.addEventListener('change', () => {
      if (working) return;
      reset();
      selected = choices.find((c) => c.device === picker.select.value) || null;
      update(FC.state);
    });
    async function run(demo) {
      if (working || !FC.requireAccount('Sign in to try a GPU.')) return;
      // State pushes can arrive before the next paint. Never replace the quote under a click.
      const shown = selected;
      update(FC.state);
      if (!shown || selected !== shown) return;
      const { device, price, payWith } = shown;
      const me = ++runId;
      working = true;
      picker.select.disabled = fractal.disabled = speed.disabled = true;
      result.dataset.mode = 'working';
      result.replaceChildren(h('div', { class: 'gpu-placeholder' }, h('div', { class: 'spinner' }), h('div', { text: 'Running on a remote GPU…' })));
      show(cost, false);
      try {
        const r = await FC.call('gpu.runDemo', { demo, device, price, payWith }, { quiet: true });
        if (me !== runId || account !== FC.state.user?.id) return;
        if (r && typeof r.image === 'string' && SAFE_IMAGE.test(r.image)) {
          result.dataset.mode = 'image';
          result.replaceChildren(h('img', { class: 'gpu-image', src: r.image, alt: 'Fractal drawn by a remote GPU' }));
        } else {
          result.dataset.mode = 'text';
          result.replaceChildren(h('div', { class: 'gpu-text-result' }, h('div', { class: 'gpu-text', text: (r && r.text) || 'Done.' })));
        }
        const secs = num(r && r.gpuSeconds);
        const estimate = r.payWith === 'cash_hours' ? 'Paid with Bonus hours' : `about ${FC.shortCredits(r.credits)} credits`;
        setText(cost, [r.image && r.text ? r.text : '', `${secs.toFixed(secs < 10 ? 2 : 1)} seconds of graphics card time`, estimate].filter(Boolean).join(' · '));
        show(cost, true);
      } catch (e) {
        if (me !== runId || account !== FC.state.user?.id) return;
        result.dataset.mode = 'error';
        result.replaceChildren(h('div', { class: 'gpu-placeholder', text: e.message || "That didn't work. Try again." }));
      } finally {
        if (me === runId) {
          working = false;
          update(FC.state);
        }
      }
    }
    fractal.addEventListener('click', () => run('fractal'));
    speed.addEventListener('click', () => run('speedtest'));
    FC.live.add(update);
    update(FC.state);
    return { el: card.el, reset, update };
  };
})();
