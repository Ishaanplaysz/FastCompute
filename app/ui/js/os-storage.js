'use strict';
// The main process owns the native picker and the pending path. Never send a path from the page.
(function () {
  const el = (id) => document.getElementById(`storage-${id}`);
  const browse = el('browse');
  const use = el('use');
  el('icon').append(FC.icon('storage', 28));
  el('privacy').prepend(FC.icon('lock'));
  browse.prepend(FC.icon('folder'));
  el('quit').onclick = () => window.close();
  browse.onclick = () => update('browseStorage');
  use.onclick = () => update('useStorage');

  async function update(action) {
    browse.disabled = use.disabled = true;
    if (action === 'useStorage') use.textContent = 'Checking…';
    try {
      const info = await window.fc.window(action);
      if (info.ready) {
        window.location.replace('index.html');
        return;
      }
      if (info.saved || info.damaged) {
        el('heading').textContent = info.damaged ? 'Choose a new Ubuntu folder' : 'Check your Ubuntu folder';
        el('about').textContent = info.damaged
          ? 'A new folder starts with empty disks. Your existing files will not be moved or deleted.'
          : 'FastCompute needs the original folder to open your disks safely.';
      }
      el('folder').textContent = info.folder || 'Folder not available';
      el('space').textContent = info.freeGb == null ? '' : `${info.freeGb.toLocaleString()} GB free · Full Ubuntu Desktop setup needs 29 GB free.`;
      el('error').textContent = info.error || '';
      el('error').hidden = !info.error;
      browse.hidden = browse.disabled = info.retry;
      use.textContent = info.retry ? 'Try again' : info.damaged ? 'Use new folder' : 'Continue';
      use.disabled = !info.canUse;
      if (action === 'storageInfo') (use.disabled ? browse : use).focus();
    } catch {
      el('error').textContent = 'FastCompute could not open the folder picker. Close the app and try again.';
      el('error').hidden = false;
      use.textContent = 'Try again';
      use.onclick = () => location.reload();
      use.disabled = false;
    }
  }

  update('storageInfo');
})();
