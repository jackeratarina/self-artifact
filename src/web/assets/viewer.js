/* self-artifact: viewer shell — versions, share, rename, delete. Data comes from #sa-data. */
(function () {
  'use strict';

  const SA = window.SA;
  const $ = (id) => document.getElementById(id);

  let data;
  try {
    data = JSON.parse($('sa-data').textContent);
  } catch (_) {
    return;
  }
  SA.refreshTimes();
  if (!data || !data.isOwner) return; // link viewers get no owner controls

  const art = data.artifact || {};
  const apiUrl = '/api/artifacts/' + encodeURIComponent(art.id);

  // ------------------------------------------------------------ menus

  const versionBtn = $('version-btn');
  const versionMenu = $('version-menu');
  if (versionBtn && versionMenu) {
    SA.popover(versionBtn, versionMenu, {
      initialFocus: () => versionMenu.querySelector('[aria-current="page"]'),
    });
  }
  SA.popover($('more-btn'), $('more-menu'));

  // ------------------------------------------------------------- share

  const sharePanel = $('share-pop');
  const shareBtn = $('share-btn');
  const radios = Array.from(sharePanel.querySelectorAll('input[name="visibility"]'));
  const shareStatus = $('share-status');
  const shareUrlInput = $('share-url');
  let statusTimer = 0;
  let saving = false;

  SA.popover(shareBtn, sharePanel, {
    initialFocus: () => radios.find((r) => r.checked) || radios[0],
    onClose: () => setStatus(''),
  });

  function setStatus(text, kind) {
    clearTimeout(statusTimer);
    shareStatus.textContent = text;
    shareStatus.className = 'share-status' + (kind ? ' is-' + kind : '');
    if (kind === 'ok') statusTimer = setTimeout(() => setStatus(''), 2500);
  }

  function reflectVisibility() {
    const shared = art.visibility === 'link';
    for (const r of radios) r.checked = r.value === (shared ? 'link' : 'private');
    shareBtn.classList.toggle('is-shared', shared);
    shareBtn.title = shared ? 'Anyone with the link can view' : 'Private — only you';
    shareBtn.querySelector('.share-icon').replaceChildren(SA.icon(shared ? 'globe' : 'lock'));
    $('share-hint').textContent = shared
      ? 'Anyone with the link can view the latest version. Switch back to Private to revoke access.'
      : 'Only you can open this link. Others are asked to sign in.';
  }

  async function setVisibility(value) {
    if (saving || value === art.visibility) return;
    saving = true;
    for (const r of radios) r.disabled = true;
    setStatus('Saving…', 'saving');
    try {
      const res = await SA.api('PATCH', apiUrl, { visibility: value });
      art.visibility = res && res.visibility ? res.visibility : value;
      reflectVisibility();
      setStatus(art.visibility === 'link' ? 'Link sharing is on' : 'Now private', 'ok');
    } catch (err) {
      if (err && err.status === 401) return;
      reflectVisibility();
      setStatus((err && err.message) || "Couldn't update sharing.", 'error');
    } finally {
      saving = false;
      for (const r of radios) r.disabled = false;
    }
  }

  for (const r of radios) {
    r.addEventListener('change', () => {
      if (r.checked) setVisibility(r.value);
    });
  }

  async function copyLink() {
    const ok = await SA.copyText(data.shareUrl);
    if (ok) {
      SA.toast(art.visibility === 'link' ? 'Link copied' : 'Link copied. It is private, so only you can open it.');
    } else {
      SA.toast('Copy failed. Select the link and copy it manually.', 'error');
      if (!sharePanel.hidden) shareUrlInput.select();
    }
    return ok;
  }

  const copyBtn = $('copy-link');
  const copyLabel = copyBtn.querySelector('.btn-text');
  let copyTimer = 0;
  copyBtn.addEventListener('click', async () => {
    if (!(await copyLink())) return;
    copyLabel.textContent = 'Copied';
    copyBtn.querySelector('.copy-icon').replaceChildren(SA.icon('check'));
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyLabel.textContent = 'Copy link';
      copyBtn.querySelector('.copy-icon').replaceChildren(SA.icon('copy'));
    }, 1600);
  });
  shareUrlInput.addEventListener('focus', () => shareUrlInput.select());
  $('act-copy').addEventListener('click', copyLink);

  // ------------------------------------------------------------ rename

  const titleBtn = $('title-btn');
  const titleText = $('title-text');
  const titleForm = $('title-form');
  const titleInput = $('title-input');
  let renaming = false;

  function setTitle(title) {
    art.title = title;
    titleText.textContent = title;
    titleBtn.title = title + ' — click to rename';
    document.title = title;
    $('delete-name').textContent = title;
    const tile = $('title-tile');
    if (tile && tile.hasAttribute('data-tint')) tile.textContent = SA.initialOf(title);
  }

  function startRename() {
    SA.closePopovers();
    titleInput.value = art.title || '';
    titleBtn.hidden = true;
    titleForm.hidden = false;
    titleInput.focus();
    titleInput.select();
  }

  function endRename(restoreFocus) {
    titleForm.hidden = true;
    titleBtn.hidden = false;
    if (restoreFocus) titleBtn.focus();
  }

  async function commitRename(restoreFocus) {
    if (titleForm.hidden || renaming) return;
    const value = titleInput.value.trim();
    endRename(restoreFocus);
    const previous = art.title || '';
    if (!value || value === previous) return;
    renaming = true;
    setTitle(value);
    try {
      const res = await SA.api('PATCH', apiUrl, { title: value });
      if (res && typeof res.title === 'string' && res.title) setTitle(res.title);
      SA.toast('Renamed');
    } catch (err) {
      if (err && err.status === 401) return;
      setTitle(previous);
      SA.toast((err && err.message) || "Couldn't rename.", 'error');
    } finally {
      renaming = false;
    }
  }

  titleBtn.addEventListener('click', startRename);
  $('act-rename').addEventListener('click', startRename);
  titleForm.addEventListener('submit', (e) => {
    e.preventDefault();
    commitRename(true);
  });
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      endRename(true);
    }
  });
  titleInput.addEventListener('blur', () => commitRename(false));

  // ------------------------------------------------------------ delete

  const dialog = $('delete-dialog');
  const confirmBtn = $('delete-confirm');
  const cancelBtn = $('delete-cancel');
  const deleteError = $('delete-error');

  async function doDelete() {
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    confirmBtn.textContent = 'Deleting…';
    deleteError.hidden = true;
    try {
      await SA.api('DELETE', apiUrl);
      location.href = '/';
    } catch (err) {
      if (err && err.status === 404) {
        location.href = '/';
        return;
      }
      if (err && err.status === 401) return;
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      confirmBtn.textContent = 'Delete';
      deleteError.textContent = (err && err.message) || "Couldn't delete.";
      deleteError.hidden = false;
    }
  }

  $('act-delete').addEventListener('click', () => {
    if (typeof dialog.showModal !== 'function') {
      if (window.confirm('Delete "' + (art.title || 'this artifact') + '"? This cannot be undone.')) doDelete();
      return;
    }
    deleteError.hidden = true;
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    confirmBtn.textContent = 'Delete';
    dialog.showModal();
    cancelBtn.focus();
  });
  cancelBtn.addEventListener('click', () => dialog.close());
  confirmBtn.addEventListener('click', doDelete);
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog && !confirmBtn.disabled) dialog.close(); // backdrop click
  });

  reflectVisibility();
})();
