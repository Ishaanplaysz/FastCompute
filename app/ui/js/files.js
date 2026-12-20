'use strict';
// "My safe files" box (shown in My stuff): quota, upload (button or drop), download, delete.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;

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
    card.body.append(t.noSpace, t.quota.el, t.drop, t.list, t.empty);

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
      // Sandboxed pages cannot read dropped file paths, so open the picker instead.
      upload();
    });

    async function upload() {
      if (!FC.requireAccount('Sign in to keep your files safe.')) return;
      try {
        const r = await ui.busy(t.upload, () => FC.call('files.upload', {}), 'Choose files…');
        const started = r && r.started;
        if (typeof started === 'number' && started > 0) FC.toast('info', `Uploading ${fmt.plural(started, 'file', 'files')}…`);
        else if (started === true) FC.toast('info', 'Uploading…');
      } catch (_) {
        // toast already shown
      }
    }

    function createFile() {
      const name = h('span', { class: 'file-name' });
      const meta = h('span', { class: 'file-meta' });
      const dl = ui.button('Download', { kind: 'soft', size: 'sm', icon: 'download', data: { act: 'download' } });
      const del = h('button', { class: 'icon-btn icon-btn-sm icon-btn-danger', type: 'button', title: 'Delete', data: { act: 'delete' } }, FC.icon('trash'));
      const el = h('div', { class: 'file' }, h('span', { class: 'list-row-icon' }, FC.icon('copy')), h('div', { class: 'file-texts' }, name, meta), h('div', { class: 'file-actions' }, dl, del));
      el.fcRefs = { name, meta, dl, del };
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
      setText(r.meta, [fmt.bytes(f.size), fmt.date(f.uploadedAt), fmt.plural(num(f.copies, 2), 'copy', 'copies')].filter(Boolean).join(' · '));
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
        FC.syncList(t.list, s.storage.files, (f) => f.id, createFile, updateFile);
        show(t.empty, hasSpace && !s.storage.files.length);
      },
    };
  };

  // GPU demo box: run a tiny job on a rented/available GPU and show the result.
  FC.gpuDemoBox = function () {
    const SAFE_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
    const card = ui.card({ icon: 'gpu', title: 'Try a GPU', sub: 'Run a short demo on a graphics card from another PC.' });
    const fractal = ui.button('Draw a fractal', { kind: 'soft', id: 'gpu-demo-fractal' });
    const speed = ui.button('Run a speed test', { kind: 'soft', id: 'gpu-demo-speed' });
    const result = h('div', { class: 'gpu-result', id: 'gpu-result', data: { mode: 'idle' } }, h('div', { class: 'gpu-placeholder', text: 'Results show up here.' }));
    const cost = h('div', { class: 'gpu-cost', id: 'gpu-cost', hidden: true });
    const inside = h('p', { class: 'card-note', text: 'To use a graphics card inside your computer, add it to your cart with the PC and press Assemble. Then type curl gpu.fastcompute.internal in the computer\'s terminal.' });
    card.body.append(h('div', { class: 'gpu-actions' }, fractal, speed), result, cost, inside);
    let working = false;
    let runId = 0;
    function reset() {
      runId++;
      working = false;
      fractal.disabled = false;
      speed.disabled = false;
      result.dataset.mode = 'idle';
      result.replaceChildren(h('div', { class: 'gpu-placeholder', text: 'Results show up here.' }));
      show(cost, false);
    }
    async function run(demo, btn) {
      if (working || !FC.requireAccount('Sign in to try a GPU.')) return;
      const me = ++runId;
      working = true;
      fractal.disabled = true;
      speed.disabled = true;
      result.dataset.mode = 'working';
      result.replaceChildren(h('div', { class: 'gpu-placeholder' }, h('div', { class: 'spinner' }), h('div', { text: 'Running on a remote GPU…' })));
      show(cost, false);
      try {
        const r = await ui.busy(btn, () => FC.call('gpu.runDemo', { demo }), 'Running…');
        if (me !== runId) return;
        if (r && typeof r.image === 'string' && SAFE_IMAGE.test(r.image)) {
          result.dataset.mode = 'image';
          result.replaceChildren(h('img', { class: 'gpu-image', src: r.image, alt: 'Fractal drawn by a remote GPU' }));
        } else {
          result.dataset.mode = 'text';
          result.replaceChildren(h('div', { class: 'gpu-text-result' }, h('div', { class: 'gpu-text', text: (r && r.text) || 'Done.' })));
        }
        const secs = num(r && r.gpuSeconds);
        setText(cost, [r && r.image && r.text ? r.text : '', `${secs.toFixed(secs < 10 ? 2 : 1)} GPU-seconds`, `${fmt.credits(r && r.credits)} credits`].filter(Boolean).join(' · '));
        show(cost, true);
      } catch (e) {
        if (me !== runId) return;
        result.dataset.mode = 'error';
        result.replaceChildren(h('div', { class: 'gpu-placeholder', text: e.message || "That didn't work. Try again." }));
      } finally {
        if (me === runId) {
          working = false;
          fractal.disabled = false;
          speed.disabled = false;
        }
      }
    }
    fractal.addEventListener('click', () => run('fractal', fractal));
    speed.addEventListener('click', () => run('speedtest', speed));
    // A result belongs to the account that ran it.
    if (FC.onAccount) FC.onAccount(() => reset());
    return { el: card.el, reset };
  };
})();
