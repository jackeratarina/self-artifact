/* self-artifact: viewer shell — versions, share, passcode, rename, delete. Data comes from #sa-data. */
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
    onClose: () => {
      setStatus('');
      closePasscodeForm(false);
    },
  });

  function setStatus(text, kind) {
    clearTimeout(statusTimer);
    shareStatus.textContent = text;
    shareStatus.className = 'share-status' + (kind ? ' is-' + kind : '');
    if (kind === 'ok') statusTimer = setTimeout(() => setStatus(''), text.length > 40 ? 7000 : 2500);
  }

  // Same wording as shareTexts() in src/web/pages.js.
  function shareTexts(shared, passcode) {
    return {
      button: shared ? (passcode ? 'Anyone with the link and the passcode can view' : 'Anyone with the link can view') : 'Private — only you',
      icon: shared ? (passcode ? 'key' : 'globe') : 'lock',
      linkDesc: passcode ? 'Can view the latest version after entering the passcode' : 'Can view the latest version, no sign-in needed',
      passcode: passcode ? (shared ? 'On: viewers must enter it' : 'On: needed once you share the link') : 'Off',
      hint: shared
        ? (passcode
          ? 'Anyone with the link and the passcode can view the latest version. Send the passcode separately from the link. To shut out people who know it, change it or switch back to Private.'
          : 'Anyone with the link can view the latest version. Switch back to Private to revoke access.')
        : (passcode
          ? 'Only you can open this link. Once you share it, viewers will need the passcode.'
          : 'Only you can open this link. Others are asked to sign in.'),
    };
  }

  function reflectVisibility() {
    const shared = art.visibility === 'link';
    const passcode = art.hasPasscode === true;
    const t = shareTexts(shared, passcode);
    for (const r of radios) r.checked = r.value === (shared ? 'link' : 'private');
    shareBtn.classList.toggle('is-shared', shared);
    shareBtn.title = t.button;
    shareBtn.querySelector('.share-icon').replaceChildren(SA.icon(t.icon));
    $('vis-desc-link').textContent = t.linkDesc;
    $('pc-desc').textContent = t.passcode;
    $('pc-box').classList.toggle('is-on', passcode);
    $('pc-set').textContent = passcode ? 'Change' : 'Set';
    $('pc-remove').hidden = !passcode || !$('pc-form').hidden;
    $('share-hint').textContent = t.hint;
  }

  function applyResult(res) {
    if (!res) return;
    if (typeof res.visibility === 'string') art.visibility = res.visibility;
    if (typeof res.hasPasscode === 'boolean') art.hasPasscode = res.hasPasscode;
  }

  async function setVisibility(value) {
    if (saving || value === art.visibility) return;
    saving = true;
    for (const r of radios) r.disabled = true;
    setStatus('Saving…', 'saving');
    try {
      const res = await SA.api('PATCH', apiUrl, { visibility: value });
      art.visibility = value;
      applyResult(res);
      reflectVisibility();
      setStatus(art.visibility === 'link' ? (art.hasPasscode ? 'Link sharing is on, with the passcode' : 'Link sharing is on') : 'Now private', 'ok');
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

  // ---------------------------------------------------------- passcode

  const pcForm = $('pc-form');
  const pcInput = $('pc-input');
  const pcSet = $('pc-set');
  const pcRemove = $('pc-remove');
  const pcSave = $('pc-save');

  function openPasscodeForm() {
    pcForm.hidden = false;
    pcSet.hidden = true;
    pcRemove.hidden = true;
    pcInput.value = '';
    pcInput.removeAttribute('aria-invalid');
    pcInput.focus();
  }

  // The passcode is never kept in the page once the form closes.
  function closePasscodeForm(restoreFocus) {
    const wasOpen = !pcForm.hidden;
    pcForm.hidden = true;
    pcInput.value = '';
    pcInput.removeAttribute('aria-invalid');
    pcSet.hidden = false;
    pcRemove.hidden = art.hasPasscode !== true;
    if (wasOpen && restoreFocus) pcSet.focus();
  }

  function setPasscodeBusy(busy) {
    for (const el of [pcInput, pcSave, $('pc-cancel'), pcSet, pcRemove, ...radios]) el.disabled = busy;
  }

  async function savePasscode(value) {
    if (saving) return;
    saving = true;
    setPasscodeBusy(true);
    setStatus('Saving…', 'saving');
    const removing = value === null;
    let done = false;
    try {
      const res = await SA.api('PATCH', apiUrl, { passcode: value });
      art.hasPasscode = !removing;
      applyResult(res);
      closePasscodeForm(false);
      reflectVisibility();
      setStatus(removing ? 'Passcode removed'
        : 'Passcode saved. It can\'t be shown again, so send it now, separately from the link.', 'ok');
      done = true;
    } catch (err) {
      if (err && err.status === 401) return;
      if (!removing) pcInput.setAttribute('aria-invalid', 'true');
      setStatus((err && err.message) || "Couldn't update the passcode.", 'error');
    } finally {
      saving = false;
      setPasscodeBusy(false);
      if (done) pcSet.focus();
      else if (!pcForm.hidden) pcInput.focus();
    }
  }

  pcSet.addEventListener('click', openPasscodeForm);
  $('pc-cancel').addEventListener('click', () => {
    closePasscodeForm(true);
    setStatus('');
  });
  pcRemove.addEventListener('click', () => savePasscode(null));
  pcForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = pcInput.value.normalize('NFC').trim();
    const n = Array.from(value).length;
    if (n < 6 || n > 128) {
      pcInput.setAttribute('aria-invalid', 'true');
      setStatus(n < 6 ? 'Use at least 6 characters.' : 'Use at most 128 characters.', 'error');
      pcInput.focus();
      return;
    }
    savePasscode(value);
  });

  async function copyLink() {
    const ok = await SA.copyText(data.shareUrl);
    if (ok) {
      SA.toast(art.visibility !== 'link' ? 'Link copied. It is private, so only you can open it.'
        : art.hasPasscode ? 'Link copied. Viewers also need the passcode.' : 'Link copied');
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

  // ------------------------------------------------- link preview picture

  // Shown when cover pictures are set up (COVER_IMAGE_URL). Same wording as pages.js coverText().
  const lp = $('lp');
  if (lp) {
    const lpImg = $('lp-img');
    const lpStatus = $('lp-status');
    const lpNew = $('lp-new');
    const lpOff = $('lp-off');
    const coverUrl = apiUrl + '/cover';
    let cover = data.cover || {};
    let pollTimer = 0;
    let pollUntil = 0;
    let sending = false;

    const coverText = (c) => {
      switch (c.state) {
        case 'ready': return c.picture && c.picture.scene ? 'Picture: ' + c.picture.scene : 'Picture ready';
        case 'queued':
        case 'drawing': return 'Drawing a picture… This takes about 10 seconds.';
        case 'failed': return "Couldn't draw a picture: " + (c.error || 'unknown error');
        case 'off': return 'No picture on the card.';
        case 'disabled': return 'Cover pictures are turned off on this server.';
        default: return 'No picture yet. One will be drawn shortly.';
      }
    };
    const waiting = (c) => c.state === 'queued' || c.state === 'drawing' || c.state === 'missing';

    const renderCover = (c) => {
      cover = c || {};
      const busy = cover.state === 'queued' || cover.state === 'drawing';
      lp.classList.toggle('is-busy', busy);
      lpStatus.textContent = coverText(cover);
      lpNew.disabled = busy || sending || cover.state === 'disabled';
      lpOff.disabled = sending || cover.state === 'disabled';
      lpOff.textContent = cover.off ? 'Add picture' : 'Remove picture';
      if (lpImg && typeof cover.preview === 'string' && cover.preview.charAt(0) === '/' && lpImg.getAttribute('src') !== cover.preview) {
        lpImg.src = cover.preview;
      }
      clearTimeout(pollTimer);
      if (!waiting(cover)) {
        pollUntil = 0;
        return;
      }
      if (!pollUntil) pollUntil = Date.now() + 4 * 60 * 1000;
      if (Date.now() > pollUntil) return; // give up quietly; reopening the panel checks again
      pollTimer = setTimeout(refreshCover, 2000);
    };

    async function refreshCover() {
      try {
        renderCover(await SA.api('GET', coverUrl));
      } catch (err) {
        if (err && err.status === 401) return;
        clearTimeout(pollTimer);
        if (waiting(cover)) pollTimer = setTimeout(refreshCover, 5000);
      }
    }

    async function sendCover(body) {
      if (sending) return;
      sending = true;
      lpNew.disabled = true;
      lpOff.disabled = true;
      try {
        pollUntil = 0;
        const res = await SA.api('POST', coverUrl, body);
        sending = false;
        renderCover(res);
      } catch (err) {
        sending = false;
        if (err && err.status === 401) return;
        renderCover(cover);
        lpStatus.textContent = (err && err.message) || "Couldn't change the picture.";
      }
    }

    lpNew.addEventListener('click', () => sendCover({}));
    lpOff.addEventListener('click', () => sendCover(cover.off ? {} : { off: true }));
    // A rename or a new version may have started a new picture: check whenever the panel opens.
    shareBtn.addEventListener('click', () => {
      if (sharePanel.hidden) return;
      pollUntil = 0;
      refreshCover();
    });
    renderCover(cover);
  }

  reflectVisibility();
})();
