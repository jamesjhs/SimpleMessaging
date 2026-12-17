'use strict';

let adminSettingsMeta = { vapidConfigured: false };
let csrfToken = null;

const COLOUR_SCHEME_CATALOG = {
  default: { name: 'Default', bg: '#2c2c2c', mine: '#206123', theirs: '#215e6d' },
  ocean:   { name: 'Ocean',   bg: '#1a2a3a', mine: '#1a4f6e', theirs: '#0d4d4d' },
  purple:  { name: 'Purple',  bg: '#1e1a2e', mine: '#533483', theirs: '#0f3460' },
  warm:    { name: 'Warm',    bg: '#2a1f0a', mine: '#7c4500', theirs: '#5c3d02' },
  forest:  { name: 'Forest',  bg: '#0d1f0d', mine: '#1b5e20', theirs: '#003d33' },
  midnight:{ name: 'Midnight',bg: '#101820', mine: '#2364aa', theirs: '#3d5a80' },
  rose:    { name: 'Rose',    bg: '#26161d', mine: '#a23e48', theirs: '#6d597a' },
  sage:    { name: 'Sage',    bg: '#18221b', mine: '#4f772d', theirs: '#31572c' },
  steel:   { name: 'Steel',   bg: '#20252b', mine: '#3a6ea5', theirs: '#546a7b' },
  sunset:  { name: 'Sunset',  bg: '#241b22', mine: '#c44536', theirs: '#5e548e' },
};

const FONT_OPTION_CATALOG = {
  system:   'Default Sans',
  serif:    'Serif',
  friendly: 'Friendly',
};

const MEDIA_SETTING_KEYS = [
  'video_recording_size',
  'video_recording_fps',
  'video_recording_video_bitrate',
  'video_recording_audio_bitrate',
  'video_conversion_size',
  'video_conversion_fps',
  'video_conversion_video_bitrate',
  'video_conversion_audio_bitrate',
  'image_max_dimension',
  'audio_upload_format',
  'audio_upload_bitrate',
  'audio_recording_sample_rate',
  'audio_recording_max_seconds',
];

// ── Navigation ────────────────────────────────────────────────────────────────

function showSection(name) {
  document.querySelectorAll('.admin-section').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
  document.getElementById(`section-${name}`).classList.add('active');
  document.querySelector(`.nav-tab[data-section="${CSS.escape(name)}"]`).classList.add('active');

  if (name === 'users')    loadUsers();
  if (name === 'messages') loadMessages();
  if (name === 'reports')  loadReports();
  if (name === 'settings') loadSettings();
  if (name === 'database') loadDatabaseStatus();
  if (name === 'connections') { connectionOffset = 0; loadConnections(); }
}

async function logout() {
  await apiFetch('/api/auth/logout', { method: 'POST' });
  window.location.href = '/admin/login';
}

// ── API helper ────────────────────────────────────────────────────────────────

function apiFetch(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken);
  }
  return fetch(url, { credentials: 'same-origin', ...options, headers });
}

async function refreshCsrfToken() {
  const res = await fetch('/api/auth/csrf', { credentials: 'same-origin' });
  if (!res.ok) return false;
  const data = await res.json();
  csrfToken = data.csrfToken || null;
  return !!csrfToken;
}

async function loadAdminShellName() {
  try {
    const res = await apiFetch('/api/config');
    if (!res.ok) return;
    const config = await res.json();
    const appName = (config.siteTitle || 'Messaging').trim() || 'Messaging';
    document.title = `${appName} - Admin Panel`;
    const brand = document.getElementById('admin-nav-brand');
    if (brand) brand.textContent = appName;
  } catch { /* keep static fallback */ }
}

function setError(id, msg) {
  const el = document.getElementById(id);
  if (el) el.textContent = msg || '';
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

function roleBadgeClass(role) {
  if (role === 'admin') return 'badge-yellow';
  if (role === 'adult') return 'badge-green';
  return 'badge-blue';
}

function renderAvailableColourSchemes(catalogIds, selectedValue) {
  const container = document.getElementById('available-colour-schemes');
  if (!container) return;

  const ids = catalogIds.filter(id => COLOUR_SCHEME_CATALOG[id]);
  const selectedIds = selectedValue ? String(selectedValue).split(',') : ids;
  const selected = new Set(selectedIds.map(id => id.trim()).filter(Boolean));
  container.innerHTML = '';

  ids.forEach(id => {
    const scheme = COLOUR_SCHEME_CATALOG[id];
    const label = document.createElement('label');
    label.className = 'colour-scheme-admin-option';
    label.innerHTML = `
      <input type="checkbox" value="${esc(id)}" ${selected.has(id) ? 'checked' : ''}>
      <span>${esc(scheme.name)}</span>
      <span class="colour-swatch">
        <span style="background:${scheme.bg}"></span>
        <span style="background:${scheme.mine}"></span>
        <span style="background:${scheme.theirs}"></span>
      </span>
    `;
    container.appendChild(label);
  });
}

function renderMediaSettingOptions(optionsByKey) {
  document.querySelectorAll('[data-media-options]').forEach(select => {
    const optionKey = select.dataset.mediaOptions;
    const options = Array.isArray(optionsByKey?.[optionKey]) ? optionsByKey[optionKey] : [];
    select.innerHTML = options.map(option =>
      `<option value="${esc(option.value)}">${esc(option.label)}</option>`
    ).join('');
  });
}

// ── Users ─────────────────────────────────────────────────────────────────────

async function loadUsers() {
  setError('users-error', '');
  const res  = await apiFetch('/api/admin/users');
  if (!res.ok) { setError('users-error', 'Failed to load users.'); return; }
  const users = await res.json();
  for (const id of ['messages-user-filter', 'export-user-filter']) {
    const select = document.getElementById(id);
    const selected = select.value;
    select.replaceChildren(new Option('All users', ''));
    users.forEach(user => select.add(new Option(`${user.display_name} (${user.username})`, String(user.id))));
    select.value = selected;
  }

  const tbody = document.getElementById('users-tbody');
  tbody.innerHTML = '';
  users.forEach(u => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${u.id}</td>
      <td>${esc(u.username)}</td>
      <td>${esc(u.display_name)}</td>
      <td>${esc(u.email || '—')}</td>
      <td><span class="badge ${roleBadgeClass(u.role)}">${u.role}</span></td>
      <td>${u.two_fa_enabled ? '✓' : '—'}</td>
      <td>
        <span class="badge ${u.enabled ? 'badge-green' : 'badge-red'}">${u.enabled ? 'Active' : 'Disabled'}</span>
        ${u.login_locked ? '<span class="badge badge-red badge-locked" title="Locked after too many failed login attempts">🔒 Locked</span>' : ''}
      </td>
      <td>${fmtDate(u.last_seen)}</td>
      <td>
        <button class="btn-sm btn-edit" data-action="edit-user" data-user-id="${u.id}">Edit</button>
        <button class="btn-sm btn-danger" data-action="disable-user" data-user-id="${u.id}" ${!u.enabled ? 'disabled' : ''}>Disable</button>
        ${u.login_locked ? `<button class="btn-sm btn-unlock" data-action="unlock-user" data-user-id="${u.id}">Unlock</button>` : ''}
        ${u.email ? `<button class="btn-sm btn-invite" data-action="quick-invite" data-user-id="${u.id}">Invite</button>` : ''}
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function openCreateUser() {
  document.getElementById('user-modal-title').textContent = 'Create User';
  document.getElementById('user-id').value         = '';
  document.getElementById('user-username').value   = '';
  document.getElementById('user-displayname').value= '';
  document.getElementById('user-email').value      = '';
  document.getElementById('user-role').value       = 'user';
  document.getElementById('user-password').value   = '';
  document.getElementById('user-twofa').checked    = false;
  document.getElementById('user-enabled').checked  = true;
  document.getElementById('password-label').textContent = 'Password *';
  document.getElementById('user-username').removeAttribute('readonly');
  document.getElementById('password-hint').style.display  = 'none';
  document.getElementById('invite-btn').style.display     = 'none';
  document.getElementById('user-locked-label').style.display = 'none';
  document.getElementById('user-locked').style.display       = 'none';
  setError('user-modal-error', '');
  document.getElementById('user-modal').style.display = 'flex';
}

async function openEditUser(id) {
  const res  = await apiFetch('/api/admin/users');
  const users = await res.json();
  const u     = users.find(x => x.id === id);
  if (!u) return;

  document.getElementById('user-modal-title').textContent = 'Edit User';
  document.getElementById('user-id').value          = u.id;
  document.getElementById('user-username').value    = u.username;
  document.getElementById('user-displayname').value = u.display_name;
  document.getElementById('user-email').value       = u.email || '';
  document.getElementById('user-role').value        = u.role;
  document.getElementById('user-password').value    = '';
  document.getElementById('user-twofa').checked     = !!u.two_fa_enabled;
  document.getElementById('user-enabled').checked   = !!u.enabled;
  // Show the locked toggle only when editing; uncheck means "unlock on save"
  document.getElementById('user-locked').checked              = !!u.login_locked;
  document.getElementById('user-locked-label').style.display = 'block';
  document.getElementById('user-locked').style.display       = 'block';
  document.getElementById('password-label').textContent = 'New Password';
  document.getElementById('user-username').setAttribute('readonly', 'true');
  document.getElementById('password-hint').style.display  = 'block';
  document.getElementById('invite-btn').style.display     = u.email ? 'block' : 'none';
  document.getElementById('invite-btn').dataset.userId    = u.id;
  setError('user-modal-error', '');
  document.getElementById('user-modal').style.display = 'flex';
}

function closeUserModal() {
  document.getElementById('user-modal').style.display = 'none';
}

async function saveUser(e) {
  e.preventDefault();
  const id          = document.getElementById('user-id').value;
  const isEdit      = !!id;
  const username    = document.getElementById('user-username').value.trim();
  const displayName = document.getElementById('user-displayname').value.trim();
  const email       = document.getElementById('user-email').value.trim();
  const role        = document.getElementById('user-role').value;
  const password    = document.getElementById('user-password').value;
  const twoFa       = document.getElementById('user-twofa').checked;
  const enabled     = document.getElementById('user-enabled').checked;
  const locked      = document.getElementById('user-locked').checked;

  if (!isEdit && !password) { setError('user-modal-error', 'Password is required for new users.'); return; }

  if (isEdit) {
    const body = { displayName, email: email || null, role, twoFaEnabled: twoFa, enabled, loginLocked: locked };
    if (password) body.newPassword = password;
    const res = await apiFetch(`/api/admin/users/${id}`, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError('user-modal-error', data.error || 'Update failed.');
      return;
    }
  } else {
    const res = await apiFetch('/api/admin/users', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ username, displayName, email: email || null, role, password }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError('user-modal-error', data.error || 'Create failed.');
      return;
    }
  }

  closeUserModal();
  loadUsers();
}

async function disableUser(id) {
  if (!confirm('Disable this user account?')) return;
  const res = await apiFetch(`/api/admin/users/${id}`, {
    method:  'DELETE',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    alert(data.error || 'Could not disable user.');
    return;
  }
  loadUsers();
}

async function unlockUser(id) {
  const res = await apiFetch(`/api/admin/users/${id}`, {
    method:  'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ loginLocked: false }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    alert(data.error || 'Could not unlock user.');
    return;
  }
  loadUsers();
}

async function sendInvite() {
  const id = document.getElementById('invite-btn').dataset.userId;
  if (!id) return;
  const res  = await apiFetch('/api/admin/invite', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ userId: parseInt(id, 10) }),
  });
  const data = await res.json().catch(() => ({}));
  alert(res.ok ? 'Invite email sent.' : (data.error || 'Failed to send invite.'));
}

async function quickInvite(id) {
  const res  = await apiFetch('/api/admin/invite', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ userId: id }),
  });
  const data = await res.json().catch(() => ({}));
  alert(res.ok ? 'Invite email sent.' : (data.error || 'Failed to send invite.'));
}

// ── Reports ───────────────────────────────────────────────────────────────────

let messagesOffset = 0;
let messagesBusy = false;
let messagesRequest = 0;

function messageFilterQuery(statusId, userId) {
  const query = new URLSearchParams({ status: document.getElementById(statusId).value });
  const user = document.getElementById(userId).value;
  if (user) query.set('userId', user);
  return query;
}

async function loadMessages(offset = 0) {
  const request = ++messagesRequest;
  setError('messages-error', '');
  try {
    const query = messageFilterQuery('messages-filter', 'messages-user-filter');
    query.set('offset', String(offset));
    const res = await apiFetch(`/api/admin/messages?${query}`);
    if (!res.ok) throw new Error('Failed to load messages.');
    const data = await res.json();
    if (request !== messagesRequest) return;
    if (offset > 0 && offset >= data.total) {
      return loadMessages(Math.max(0, Math.floor((data.total - 1) / 50) * 50));
    }
    messagesOffset = offset;
    const tbody = document.getElementById('messages-tbody');
    tbody.innerHTML = '';
    data.messages.forEach(message => {
      const tr = document.createElement('tr');
      const deleted = message.deleted_at !== null;
      tr.innerHTML = `<td>${fmtDate(message.created_at)}</td>
        <td>${esc(message.author_name)}</td>
        <td>${renderReportMessage(message)}</td>
        <td>${deleted
          ? `<span class="badge badge-yellow">Deleted</span><br><small>${fmtDate(message.deleted_at)}${message.deleted_by_name ? `<br>By ${esc(message.deleted_by_name)}` : ''}</small>`
          : '<span class="badge badge-green">Active</span>'}</td>
        <td>${deleted ? '—' : `<button type="button" class="btn-sm btn-edit" data-action="delete-message" data-message-id="${esc(message.id)}">Delete</button>`}</td>`;
      tbody.appendChild(tr);
    });
    document.getElementById('messages-status').textContent = data.total
      ? `${offset + 1}–${offset + data.messages.length} of ${data.total} messages`
      : 'No messages.';
    document.getElementById('messages-previous-btn').disabled = offset === 0;
    document.getElementById('messages-next-btn').disabled = offset + data.messages.length >= data.total;
    document.getElementById('delete-all-messages-btn').disabled = data.active_total === 0;
  } catch (err) {
    if (request === messagesRequest) setError('messages-error', err.message);
  }
}

async function deleteMessages(id = null) {
  if (messagesBusy) return;
  if (id) {
    if (!confirm('Delete this message from chat? Content is retained for audit.')) return;
  } else if (prompt('Delete every message from chat? Content is retained for audit. Type DELETE ALL MESSAGES to confirm:') !== 'DELETE ALL MESSAGES') {
    return;
  }
  messagesBusy = true;
  setError('messages-error', '');
  try {
    const res = await apiFetch(id ? `/api/messages/${encodeURIComponent(id)}` : '/api/admin/messages', {
      method: 'DELETE',
      ...(id ? {} : {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE ALL MESSAGES' }),
      }),
    });
    if (!res.ok) throw new Error('Failed to delete messages.');
    await loadMessages(id ? messagesOffset : 0);
  } catch (err) { setError('messages-error', err.message); }
  finally { messagesBusy = false; }
}

async function loadReports() {
  setError('reports-error', '');
  const res  = await apiFetch('/api/admin/reports');
  if (!res.ok) { setError('reports-error', 'Failed to load reports.'); return; }
  const reports = await res.json();

  const tbody = document.getElementById('reports-tbody');
  tbody.innerHTML = '';
  reports.forEach(r => {
    const tr = document.createElement('tr');
    const messageHtml = renderReportMessage(r);
    tr.innerHTML = `
      <td>${r.id}</td>
      <td>${fmtDate(r.reported_at)}</td>
      <td>${esc(r.reporter_name)}</td>
      <td>${esc(r.author_name)}</td>
      <td>${esc(r.reason || 'No reason supplied')}</td>
      <td>${messageHtml}</td>
      <td class="reports-status-cell">
        ${r.reviewed
          ? `<span class="badge badge-green">Completed</span><br><small>${esc(r.action_taken || 'Hidden from chat')}</small>${r.outcome_message ? `<br><small>Outcome: ${esc(r.outcome_message)}</small>` : ''}`
          : `<span class="badge badge-yellow">Pending</span>`}
      </td>
      <td>
        ${!r.reviewed
          ? `<button class="btn-sm btn-edit" data-action="review-report" data-report-id="${r.id}">Mark Hidden</button>`
          : '—'}
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function renderReportMessage(r) {
  const parts = [];
  if (r.message_text) {
    parts.push(`<div class="report-message-text">${linkifyAdmin(r.message_text)}</div>`);
  }
  const mediaPath = safeMediaPath(r.image_path);
  if (mediaPath) {
    const path = esc(mediaPath);
    const isVideo = /\.(mp4|webm)$/i.test(mediaPath);
    parts.push(isVideo
      ? `<video class="report-media" src="${path}" controls preload="metadata"></video>`
      : `<a href="${path}" target="_blank" rel="noopener noreferrer"><img class="report-media" src="${path}" alt="Reported media"></a>`);
  }
  if (parts.length === 0) return '—';
  return parts.join('');
}

async function reviewReport(id) {
  const outcome = prompt('Optional outcome to show to the reporting user:', 'This message has been sent for moderation and hidden from chat.');
  if (outcome === null) return; // cancelled
  const res = await apiFetch(`/api/admin/reports/${id}`, {
    method:  'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ actionTaken: 'Hidden from chat', outcomeMessage: outcome }),
  });
  if (!res.ok) { alert('Failed to update report.'); return; }
  loadReports();
}

// ── Settings ──────────────────────────────────────────────────────────────────

let connectionOffset = 0;
let connectionsLoading = false;
async function loadConnections() {
  if (connectionsLoading) return;
  connectionsLoading = true;
  setError('connections-error', '');
  try {
    const res = await apiFetch(`/api/admin/connections?offset=${connectionOffset}`);
    if (!res.ok) throw new Error('Failed to load connection requests.');
    const data = await res.json();
    const tbody = document.getElementById('connections-tbody');
    tbody.replaceChildren();
    for (const entry of data.connections) {
      const row = document.createElement('tr');
      for (const value of [new Date(entry.requested_at).toLocaleString(), entry.ip, entry.origin_ipv4, entry.target_url]) {
        const cell = document.createElement('td');
        cell.textContent = value || '';
        row.appendChild(cell);
      }
      tbody.appendChild(row);
    }
    document.getElementById('connections-status').textContent = data.total
      ? `${connectionOffset + 1}–${connectionOffset + data.connections.length} of ${data.total} requests`
      : 'No connection requests recorded.';
    document.getElementById('connections-previous').disabled = connectionOffset === 0;
    document.getElementById('connections-next').disabled = connectionOffset + 50 >= data.total;
  } catch (err) { setError('connections-error', err.message); }
  finally { connectionsLoading = false; }
}
document.getElementById('connections-previous').addEventListener('click', () => {
  if (connectionsLoading) return;
  connectionOffset = Math.max(0, connectionOffset - 50);
  loadConnections();
});
document.getElementById('connections-next').addEventListener('click', () => {
  if (connectionsLoading) return;
  connectionOffset += 50;
  loadConnections();
});
document.getElementById('connections-refresh').addEventListener('click', () => {
  if (connectionsLoading) return;
  connectionOffset = 0;
  loadConnections();
});

async function loadSettings() {
  setError('settings-error', '');
  const res  = await apiFetch('/api/admin/settings');
  if (!res.ok) { setError('settings-error', 'Failed to load settings.'); return; }
  const s   = await res.json();
  const form = document.getElementById('settings-form');
  adminSettingsMeta.vapidConfigured = s.vapid_configured === '1';
  const catalogIds = JSON.parse(s.colour_scheme_catalog || '[]');
  renderMediaSettingOptions(JSON.parse(s.media_setting_options || '{}'));
  JSON.parse(s.font_option_catalog || '[]').forEach(id => {
    if (!FONT_OPTION_CATALOG[id]) return;
    const option = form.elements.default_font_family?.querySelector(`option[value="${CSS.escape(id)}"]`);
    if (option) option.textContent = FONT_OPTION_CATALOG[id];
  });

  Object.entries(s).forEach(([key, val]) => {
    const el = form.elements[key];
    if (!el) return;
    if (el.type === 'checkbox') el.checked = val === '1' || val === 'true';
    else el.value = val ?? '';
  });
  renderAvailableColourSchemes(catalogIds, s.available_colour_schemes);

  // Update icon preview
  if (s.chat_icon_url) {
    const preview = document.getElementById('icon-preview');
    if (preview) preview.src = s.chat_icon_url + '?t=' + Date.now();
  }

  updatePushSettingsUi();
}

function updatePushSettingsUi() {
  const pwaToggle  = document.getElementById('pwa-enabled-toggle');
  const pushToggle = document.getElementById('push-enabled-toggle');
  const help       = document.getElementById('push-settings-help');
  if (!pwaToggle || !pushToggle || !help) return;

  const pwaEnabled      = !!pwaToggle.checked;
  const vapidConfigured = !!adminSettingsMeta.vapidConfigured;
  const pushAllowed     = pwaEnabled && vapidConfigured;

  pushToggle.disabled = !pushAllowed;
  if (!pushAllowed) pushToggle.checked = false;

  if (!vapidConfigured) {
    help.textContent = 'Push notifications stay disabled until VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are configured on the server.';
    return;
  }
  if (!pwaEnabled) {
    help.textContent = 'Enable the PWA first. Users can only opt in to push after installing the app on their device.';
    return;
  }
  help.textContent = 'Push is ready to be enabled. Users must still install the PWA and opt in individually from their settings panel.';
}

async function saveSettings(e) {
  e.preventDefault();
  setError('settings-error', '');
  const form = document.getElementById('settings-form');
  const body = {};

  ['site_title','main_header','delete_button','reply_button','read_status_unread','read_status_seen','default_font_family', ...MEDIA_SETTING_KEYS].forEach(k => {
    const el = form.elements[k];
    if (el) body[k] = el.value;
  });
  ['display_404','enable_delete_button','enable_view_once','enable_blur','enable_emergency_exit','report_enabled','pwa_enabled','push_notifications_enabled','audio_echo_cancellation','audio_noise_suppression','audio_auto_gain_control'].forEach(k => {
    const el = form.elements[k];
    if (el) body[k] = el.checked ? '1' : '0';
  });
  const selectedSchemes = Array.from(document.querySelectorAll('#available-colour-schemes input[type="checkbox"]:checked'))
    .map(el => el.value);
  body.available_colour_schemes = selectedSchemes.length > 0 ? selectedSchemes.join(',') : 'default';

  const res = await apiFetch('/api/admin/settings', {
    method:  'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    setError('settings-error', data.error || 'Failed to save settings.');
    return;
  }

  const msg = document.getElementById('settings-saved-msg');
  if (msg) {
    msg.style.display = 'inline';
    setTimeout(() => { msg.style.display = 'none'; }, 2500);
  }
  loadSettings();
}

// ── Import (two-step: preview → commit) ───────────────────────────────────────

let importPreviewToken  = null;
let importExistingUsers = [];

function getDownloadFilename(response) {
  const disposition = response.headers.get('content-disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/i) || disposition.match(/filename=([^;]+)/i);
  return match ? match[1].trim() : `posts-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

async function exportPosts() {
  setError('export-error', '');
  const btn = document.getElementById('export-posts-btn');
  if (btn) btn.disabled = true;

  try {
    const query = messageFilterQuery('export-status-filter', 'export-user-filter');
    const res = await apiFetch(`/api/admin/export/posts?${query}`);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError('export-error', data.error || 'Export failed.');
      return;
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = getDownloadFilename(res);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch {
    setError('export-error', 'Export failed.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function previewImport(e) {
  e.preventDefault();
  setError('import-error', '');

  const file = document.getElementById('import-file').files[0];
  if (!file) return;

  const form = new FormData();
  form.append('file', file);

  const res  = await apiFetch('/api/admin/import/preview', { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) { setError('import-error', data.error || 'Preview failed.'); return; }

  importPreviewToken  = data.previewToken;
  importExistingUsers = data.existingUsers || [];

  // Build the assignment table
  const tbody = document.getElementById('import-mapping-tbody');
  tbody.innerHTML = '';
  (data.uniqueNames || []).forEach(entry => {
    const tr = document.createElement('tr');
    const opts = importExistingUsers.map(u =>
      `<option value="${u.id}"${u.id === entry.suggestedUserId ? ' selected' : ''}>${esc(u.display_name)} (${esc(u.username)})</option>`
    ).join('');
    tr.innerHTML = `
      <td>${esc(entry.name)}</td>
      <td>
        <select class="import-user-select" data-name="${esc(entry.name)}">
          <option value="">— Auto-create new account —</option>
          ${opts}
        </select>
      </td>
    `;
    tbody.appendChild(tr);
  });

  document.getElementById('import-preview-count').textContent =
    `${data.postCount} message(s) found · ${(data.uniqueNames || []).length} unique name(s) identified`;

  document.getElementById('import-step-1').style.display = 'none';
  document.getElementById('import-step-2').style.display = 'block';
}

async function commitImport() {
  setError('import-error-2', '');

  const mapping = {};
  document.querySelectorAll('.import-user-select').forEach(sel => {
    const name = sel.dataset.name;
    mapping[name] = sel.value ? parseInt(sel.value, 10) : null;
  });

  const res  = await apiFetch('/api/admin/import/commit', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ previewToken: importPreviewToken, mapping }),
  });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) { setError('import-error-2', data.error || 'Import failed.'); return; }

  document.getElementById('import-result').textContent =
    `✓ Imported ${data.imported} message(s), skipped ${data.skipped}.`;

  if (data.createdUsers && data.createdUsers.length > 0) {
    const tbody = document.getElementById('created-users-tbody');
    tbody.innerHTML = '';
    data.createdUsers.forEach(u => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${esc(u.displayName)}</td><td>${esc(u.username)}</td><td><code>${esc(u.temporaryPassword)}</code></td>`;
      tbody.appendChild(tr);
    });
    document.getElementById('created-users-section').style.display = 'block';
  }

  document.getElementById('import-step-2').style.display = 'none';
  document.getElementById('import-step-3').style.display = 'block';
}

function resetImport() {
  importPreviewToken  = null;
  importExistingUsers = [];
  const fileInput = document.getElementById('import-file');
  if (fileInput) fileInput.value = '';
  setError('import-error', '');
  setError('import-error-2', '');
  document.getElementById('import-result').textContent = '';
  document.getElementById('created-users-section').style.display = 'none';
  document.getElementById('import-step-1').style.display = 'block';
  document.getElementById('import-step-2').style.display = 'none';
  document.getElementById('import-step-3').style.display = 'none';
}

// ── Icon upload ───────────────────────────────────────────────────────────────

async function uploadIcon() {
  const file = document.getElementById('icon-file').files[0];
  if (!file) { alert('Please choose an image file first.'); return; }

  const form = new FormData();
  form.append('icon', file);

  const res  = await apiFetch('/api/admin/icon', { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) { alert(data.error || 'Upload failed.'); return; }

  const preview = document.getElementById('icon-preview');
  if (preview) preview.src = data.url + '?t=' + Date.now();
  const msg = document.getElementById('icon-upload-msg');
  if (msg) { msg.textContent = '✓ Icon updated'; msg.style.display = 'block'; setTimeout(() => { msg.style.display = 'none'; }, 2500); }
}

// ── Utility ───────────────────────────────────────────────────────────────────

let databaseValidationToken = null;
let databaseBusy = false;
async function loadDatabaseStatus() {
  try {
    const res = await apiFetch('/api/admin/database/status');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Cannot load database status');
    document.getElementById('database-cancel').disabled = !data.pendingRestore;
    document.getElementById('database-restart').disabled = !data.restartEnabled;
    document.getElementById('database-status').textContent = data.pendingRestore
      ? 'A restore is pending. Restart to apply, or cancel it.' : 'No restore pending.';
  } catch (err) { document.getElementById('database-status').textContent = err.message; }
}

async function databaseAction(action) {
  if (databaseBusy) return;
  const status = document.getElementById('database-status');
  databaseBusy = true;
  try {
    let body;
    if (action === 'validate') {
      databaseValidationToken = null;
      document.getElementById('database-restore').disabled = true;
      const file = document.getElementById('database-file').files[0];
      if (!file || file.size > 256 * 1024 * 1024) throw new Error('Choose a database backup, maximum 256 MiB.');
      body = new FormData();
      body.append('database', file);
    } else {
      if (action === 'restore' && !document.getElementById('database-confirm').checked) throw new Error('Confirm that you understand the restore replaces database content.');
      if (action === 'restart' && !window.confirm('Restart the server now? Any pending restore will replace the database.')) return;
      body = JSON.stringify({
        password: document.getElementById('database-password').value,
        validationToken: databaseValidationToken,
        confirm: action === 'restore' ? 'RESTORE' : 'RESTART',
      });
    }
    status.textContent = 'Working…';
    const res = await apiFetch(`/api/admin/database/${action === 'cancel' ? 'restore' : action}`, {
      method: action === 'cancel' ? 'DELETE' : 'POST', body,
      ...(action !== 'validate' ? { headers: { 'Content-Type': 'application/json' } } : {}),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Database operation failed');
    if (action === 'validate') {
      databaseValidationToken = data.validationToken;
      document.getElementById('database-restore').disabled = false;
      status.textContent = `Validation passed: ${data.users} users, ${data.admins} enabled admins. Valid for 15 minutes. Media and configuration are separate backups.`;
    } else {
      document.getElementById('database-password').value = '';
      if (action === 'restore') {
        databaseValidationToken = null;
        document.getElementById('database-restore').disabled = true;
      }
      if (action !== 'restart') await loadDatabaseStatus();
      status.textContent = data.message || 'Pending restore cancelled.';
    }
  } catch (err) { status.textContent = err.message; }
  finally { databaseBusy = false; }
}
document.getElementById('database-file').addEventListener('change', () => {
  databaseValidationToken = null;
  document.getElementById('database-restore').disabled = true;
});
for (const action of ['validate', 'restore', 'cancel', 'restart']) {
  document.getElementById(`database-${action}`).addEventListener('click', () => databaseAction(action));
}

function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#039;');
}

function linkifyAdmin(text) {
  const escaped = esc(text);
  return escaped.replace(/(https?:\/\/[^\s"'<>)]+)/g, url =>
    `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
  );
}

function safeMediaPath(filePath) {
  const value = String(filePath || '');
  return /^\/uploads\/[0-9a-f-]+(?:\.blur)?\.(?:jpg|jpeg|png|gif|webp|mp4|webm|mkv|mov|weba|mp3|ogg|wav|m4a|aac)$/i.test(value)
    ? value
    : '';
}

// Close modal on outside click
document.getElementById('user-modal').addEventListener('click', e => {
  if (e.target === document.getElementById('user-modal')) closeUserModal();
});

document.querySelectorAll('.nav-tab[data-section]').forEach(tab => {
  tab.addEventListener('click', () => showSection(tab.dataset.section));
});

document.getElementById('admin-logout-btn')?.addEventListener('click', logout);
document.getElementById('new-user-btn')?.addEventListener('click', openCreateUser);
document.getElementById('delete-all-messages-btn').addEventListener('click', () => deleteMessages());
document.getElementById('messages-previous-btn').addEventListener('click', () => loadMessages(Math.max(0, messagesOffset - 50)));
document.getElementById('messages-next-btn').addEventListener('click', () => loadMessages(messagesOffset + 50));
document.getElementById('messages-refresh-btn').addEventListener('click', () => loadMessages(messagesOffset));
document.getElementById('messages-filter').addEventListener('change', () => loadMessages(0));
document.getElementById('messages-user-filter').addEventListener('change', () => loadMessages(0));
document.getElementById('settings-form')?.addEventListener('submit', saveSettings);
document.getElementById('import-form')?.addEventListener('submit', previewImport);
document.getElementById('user-form')?.addEventListener('submit', saveUser);
document.getElementById('upload-icon-btn')?.addEventListener('click', uploadIcon);
document.getElementById('export-posts-btn')?.addEventListener('click', exportPosts);
document.getElementById('commit-import-btn')?.addEventListener('click', commitImport);
document.querySelectorAll('.reset-import-btn').forEach(btn => btn.addEventListener('click', resetImport));
document.getElementById('close-user-modal-btn')?.addEventListener('click', closeUserModal);
document.getElementById('invite-btn')?.addEventListener('click', sendInvite);

document.addEventListener('click', e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;

  if (btn.dataset.action === 'delete-message') deleteMessages(btn.dataset.messageId);

  const userId = btn.dataset.userId ? Number(btn.dataset.userId) : null;
  const reportId = btn.dataset.reportId ? Number(btn.dataset.reportId) : null;
  if (btn.dataset.action === 'edit-user' && userId) openEditUser(userId);
  if (btn.dataset.action === 'disable-user' && userId) disableUser(userId);
  if (btn.dataset.action === 'unlock-user' && userId) unlockUser(userId);
  if (btn.dataset.action === 'quick-invite' && userId) quickInvite(userId);
  if (btn.dataset.action === 'review-report' && reportId) reviewReport(reportId);
});

const adminPwaToggle = document.getElementById('pwa-enabled-toggle');
if (adminPwaToggle) adminPwaToggle.addEventListener('change', updatePushSettingsUi);

// Load users on page open
(async () => {
  await refreshCsrfToken();
  loadAdminShellName();
  loadUsers();
})();
