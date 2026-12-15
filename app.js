'use strict';

/* ================= helpers ================= */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const TITLES = {
  dashboard: ['Dashboard', 'Post on your main account — the engine publishes it everywhere.'],
  posts: ['Posts', 'All posts from connected accounts. Delete member posts, HQ copies, or a main post (with warning).'],
  accounts: ['Accounts & Access', 'Connect accounts, mark any as a head account, cut access instantly.'],
  activity: ['Activity', 'Detection, publishing and deletion history.'],
  setup: ['Setup', 'Connect the Meta app and go live.']
};

const view = {
  data: null,
  live: false,
  filter: 'all',
  busy: false,
  previewShown: false,
  accShown: 200,
  businessId: localStorage.getItem('hq_business') || ''
};

// Fast account lookup for large workspaces (up to 1000+ accounts).
let accIndex = new Map();
let accIndexSource = null;
function accById(d, id) {
  const list = d.accounts || [];
  if (accIndexSource !== list) {
    accIndexSource = list;
    accIndex = new Map(list.map((a) => [a.id, a]));
  }
  return accIndex.get(id);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

const fmt = (n) => Number(n || 0).toLocaleString('en-IN');

function timeAgo(ts) {
  if (!ts) return 'never';
  const value = typeof ts === 'number' ? ts : new Date(ts).getTime();
  if (!value || Number.isNaN(value)) return '';
  const mins = Math.max(0, Math.round((Date.now() - value) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days}d ago`;
}

function hue(text) {
  let h = 0;
  for (const ch of String(text || 'x')) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.remove('show'), 3200);
}

/* ================= api ================= */

function businessUrl(path) {
  if (!view.businessId) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}business=${encodeURIComponent(view.businessId)}`;
}

function handleAuthError(res) {
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('Login required');
  }
}

async function apiGet(path) {
  const res = await fetch(businessUrl(path), { headers: { Accept: 'application/json' } });
  handleAuthError(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function apiSend(method, path, body) {
  const res = await fetch(businessUrl(path), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  handleAuthError(res);
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch (e) { data = {}; }
  if (!res.ok) throw new Error(data.error || text || `HTTP ${res.status}`);
  return data;
}

/* ================= data loading ================= */

async function refresh(opts = {}) {
  try {
    const data = await apiGet('/api/state');
    view.data = data;
    view.live = true;
    if (data.business && data.business.id !== view.businessId) {
      setBusiness(data.business.id, false);
    }
    if (!data.business && !(data.businesses || []).length && !view.autoBizTried) {
      view.autoBizTried = true;
      await createBusiness('My business', true);
      return;
    }
  } catch (err) {
    if (!window.PREVIEW_STATE) return;
    view.data = window.PREVIEW_STATE;
    view.live = false;
  }
  render();
  if (opts.announce && view.live) toast('Connected to server ✅');
}

function setBusiness(id, reload = true) {
  view.businessId = id || '';
  if (view.businessId) localStorage.setItem('hq_business', view.businessId);
  else localStorage.removeItem('hq_business');
  if (reload) refresh();
}

function applyState(payload) {
  if (payload && payload.state) {
    view.data = payload.state;
    view.live = true;
    render();
  }
}

/* ================= render: shell ================= */

function render() {
  const d = view.data;
  if (!d) return;

  const pill = $('#statusPill');
  if (!view.live) {
    pill.className = 'badge red';
    pill.textContent = '● Preview mode';
  } else if (!d.configured) {
    pill.className = 'badge amber';
    pill.textContent = '● Server up · Meta app not configured';
  } else if (!d.autoSync) {
    pill.className = 'badge amber';
    pill.textContent = '● Server up · auto-sync off';
  } else {
    pill.className = 'badge live';
    pill.textContent = '● Auto-sync active';
  }

  $('#previewNote').classList.toggle('hidden', view.live);
  $('#syncBtn').disabled = !view.live || view.busy;
  $('#connectBtn').classList.toggle('disabled', !view.live);
  $('#connectBtn').setAttribute('aria-disabled', view.live ? 'false' : 'true');
  $('#connectBtn').href = view.live ? businessUrl('/auth/facebook') : '#';

  const switchBtn = $('#switchBtn');
  if (switchBtn) {
    const switchReady = view.live && Boolean(d.configured);
    switchBtn.classList.toggle('disabled', !switchReady);
    switchBtn.setAttribute('aria-disabled', switchReady ? 'false' : 'true');
    switchBtn.href = switchReady ? businessUrl('/auth/facebook/switch') : '#';
  }

  const user = d.user ? (d.user.name || d.user.username || '') : '';
  $('#userChip').classList.toggle('hidden', !user);
  $('#userChip').textContent = user ? `👤 ${user}` : '';
  $('#logoutBtn').classList.toggle('hidden', !user || !d.loginRequired);

  renderBusiness(d);

  $('#syncMeta').textContent = view.live
    ? `Last check ${timeAgo(d.meta && d.meta.lastSyncAt)} · every ${d.pollSeconds || 120}s`
    : 'server offline — sample data';

  renderStats(d);
  renderRecent(d);
  renderPosts(d);
  renderAccounts(d);
  renderActivity(d);
  renderSetup(d);
}

function renderBusiness(d) {
  const select = $('#businessSelect');
  const businesses = d.businesses || [];
  const current = d.business && d.business.id;

  select.innerHTML = businesses.length
    ? businesses.map((b) => `<option value="${esc(b.id)}" ${b.id === current ? 'selected' : ''}>${esc(b.name)}</option>`).join('')
    : '<option value="">No business yet</option>';
  select.disabled = !view.live || !businesses.length;
  $('#renameBusinessBtn').disabled = !view.live || !current;

  const names = (d.accounts || []).filter((a) => a.role === 'hq').map((a) => a.name);
  $('#sideBrand').innerHTML = names.length
    ? `Brand: <b>${esc(names[0].replace(/ Official$/i, ''))}</b>`
    : 'Brand: —';
}

function renderStats(d) {
  const accounts = d.accounts || [];
  const campaigns = d.campaigns || [];
  const posts = d.posts || [];

  const connected = accounts.filter((a) => a.status === 'connected');
  const branches = connected.filter((a) => a.role === 'branch');
  const hq = connected.filter((a) => a.role === 'hq');

  const counts = d.counts || {};
  const deliveries = campaigns.flatMap((c) => c.deliveries || []);
  // Server totals cover every campaign; the delivered list is only a sample
  // when a workspace has hundreds of accounts.
  const liveCopies = counts.liveCopies !== undefined
    ? counts.liveCopies : deliveries.filter((x) => x.status === 'live').length;
  const failed = counts.failedCopies !== undefined
    ? counts.failedCopies : deliveries.filter((x) => x.status === 'failed').length;
  const removed = counts.removedCopies !== undefined
    ? counts.removedCopies
    : deliveries.filter((x) => x.status === 'removed').length + posts.filter((p) => p.status === 'removed').length;

  const card = (k, v, s, tone = '') =>
    `<div class="stat"><div class="k">${k}</div><div class="v ${tone}">${v}</div><div class="s">${s}</div></div>`;

  $('#stats').innerHTML = [
    card('Connected accounts', fmt(connected.length), `${hq.length} head · ${branches.length} member`),
    card('HQ posts detected', fmt(d.counts ? d.counts.campaigns : campaigns.length), 'new posts picked up from the main accounts'),
    card('Copies published', fmt(liveCopies), 'live right now on member accounts', liveCopies ? 'green' : ''),
    card('Failed copies', fmt(failed), failed ? 'check the delivery details' : 'nothing failing', failed ? 'red' : ''),
    card('Removed', fmt(removed), 'taken down from this dashboard', removed ? 'amber' : '')
  ].join('');
}

function renderRecent(d) {
  const icons = { sync: '🚀', delete: '🗑️', account: '🔗', error: '⚠️', info: '•' };
  const items = (d.log || []).slice(0, 6);
  $('#recent').innerHTML = items.length
    ? items.map((l) => `
        <li>
          <span class="ico">${icons[l.kind] || '•'}</span>
          <div><b>${esc(l.action)}</b><small>${esc(l.detail)} · ${timeAgo(l.ts)}</small></div>
        </li>`).join('')
    : '<li class="muted">No activity yet.</li>';
}

/* ================= render: posts ================= */

function mediaBlock(item) {
  const src = item.thumb || item.imageUrl;
  if (src) {
    return `<div class="media"><img src="${esc(src)}" alt="" loading="lazy"
      onerror="this.parentNode.classList.add('noimg');this.remove()" /></div>`;
  }
  const emoji = item.mediaType === 'VIDEO' || item.mediaType === 'REELS' ? '🎬' : '🖼️';
  return `<div class="media ph" style="--h:${hue(item.caption || item.remoteId)}">${emoji}<span>no preview</span></div>`;
}

function campaignCard(c, d) {
  const srcAcc = accById(d, c.sourceAccountId);
  const s = c.source || {};
  const deliveries = c.deliveries || [];
  const dc = c.deliveryCounts || {
    total: deliveries.length,
    live: deliveries.filter((x) => x.status === 'live').length,
    failed: deliveries.filter((x) => x.status === 'failed').length,
    removed: deliveries.filter((x) => x.status === 'removed').length
  };
  const live = dc.live || 0;
  const failed = dc.failed || 0;
  const removed = dc.removed || 0;
  const canDelete = view.live && live > 0;

  const rows = deliveries.map((x) => {
    const acc = accById(d, x.accountId) || { name: 'Unknown account' };
    const label = x.status === 'removed' ? 'Removed' : x.status === 'failed' ? 'Failed' : 'Live';
    return `<div class="drow">
      <span class="st ${x.status}"></span>
      <div><b>${esc(acc.name)}</b><small>${x.error ? esc(x.error) : (x.remotePostId ? `post ${esc(x.remotePostId)}` : '')}</small></div>
      <em class="${x.status}">${label}</em>
    </div>`;
  }).join('');

  const truncatedNote = c.deliveriesTruncated
    ? `<p class="muted small" style="margin:8px 0 0">Showing ${fmt(deliveries.length)} of ${fmt(dc.total || deliveries.length)} accounts — failed copies listed first.</p>`
    : '';

  return `<article class="card campaign">
    <div class="post-head">
      <span class="avatar">${esc((srcAcc ? srcAcc.name : 'H').charAt(0))}</span>
      <div>
        <b>${esc(srcAcc ? srcAcc.name : 'Main account')}</b>
        <small>detected ${timeAgo(c.detectedAt)} · copied to ${fmt(dc.total || deliveries.length)} account(s)</small>
      </div>
      <span class="badge blue">HQ copy</span>
    </div>
    ${mediaBlock(s)}
    <p class="caption">${esc(s.caption || '(no caption)')}</p>
    <div class="post-meta">
      <span class="badge green">${fmt(live)} live</span>
      ${failed ? `<span class="badge red">${fmt(failed)} failed</span>` : ''}
      ${removed ? `<span class="badge">${fmt(removed)} removed</span>` : ''}
    </div>
    <details class="deliveries">
      <summary>Delivery details</summary>
      ${rows || '<p class="muted small">No member accounts were connected at detection time.</p>'}
      ${truncatedNote}
    </details>
    <div class="post-actions">
      <button class="btn danger" data-act="delete-campaign" data-id="${c.id}" ${canDelete ? '' : 'disabled'}
        title="${view.live ? 'Delete the copies on member accounts' : 'Server offline'}">Remove member copies</button>
      ${s.permalink ? `<a class="btn ghost" href="${esc(s.permalink)}" target="_blank" rel="noopener">View main post</a>` : ''}
    </div>
  </article>`;
}

function branchCard(p, d) {
  const acc = accById(d, p.accountId) || {};
  const removed = p.status === 'removed';
  const isHq = Boolean(p.isHq);
  return `<article class="card post ${removed ? 'removed' : ''}">
    <div class="post-head">
      <span class="avatar">${esc((acc.name || 'F').charAt(0))}</span>
      <div>
        <b>${esc(acc.name || 'member account')}</b>
        <small>${acc.username ? `@${esc(acc.username)} · ` : ''}${timeAgo(p.createdAt)}</small>
      </div>
      <span class="badge">${acc.platform === 'facebook' ? '📘 FB' : '📸 IG'}</span>
    </div>
    ${mediaBlock(p)}
    <p class="caption">${esc(p.caption || '(no caption)')}</p>
    <div class="post-meta">
      ${removed ? '<span class="badge red">Removed</span>' : '<span class="badge green">Live</span>'}
      ${isHq ? '<span class="badge blue">Main account post</span>' : '<span class="badge">Member post</span>'}
    </div>
    <div class="post-actions">
      <button class="btn danger" data-act="delete-post" data-id="${p.id}" ${removed || !view.live ? 'disabled' : ''}>${isHq ? 'Delete main post' : 'Delete post'}</button>
      ${p.permalink && !removed ? `<a class="btn ghost" href="${esc(p.permalink)}" target="_blank" rel="noopener">View</a>` : ''}
    </div>
  </article>`;
}

function renderPosts(d) {
  const campaigns = d.campaigns || [];
  const posts = d.posts || [];
  const filter = view.filter;
  let items = [];

  if (filter === 'all' || filter === 'campaigns') {
    campaigns.forEach((c) => items.push({ at: c.detectedAt, html: campaignCard(c, d) }));
  }

  if (filter === 'all' || filter === 'branch') {
    posts.filter((p) => p.status !== 'removed' && !p.isHq)
      .forEach((p) => items.push({ at: new Date(p.createdAt).getTime() || 0, html: branchCard(p, d) }));
  }

  if (filter === 'all' || filter === 'main') {
    posts.filter((p) => p.status !== 'removed' && p.isHq)
      .forEach((p) => items.push({ at: new Date(p.createdAt).getTime() || 0, html: branchCard(p, d) }));
  }

  if (filter === 'removed') {
    posts.filter((p) => p.status === 'removed' && !p.isHq).forEach((p) => items.push({ at: p.removedAt || 0, html: branchCard(p, d) }));
    campaigns
      .filter((c) => (c.deliveryCounts ? c.deliveryCounts.removed > 0 : (c.deliveries || []).some((x) => x.status === 'removed')))
      .forEach((c) => items.push({ at: c.deletedAt || c.detectedAt, html: campaignCard(c, d) }));
  }

  items.sort((a, b) => b.at - a.at);

  $('#postsList').innerHTML = items.length
    ? `<div class="post-grid">${items.map((i) => i.html).join('')}</div>`
    : `<div class="card"><p class="muted" style="margin:0">${
        view.live
          ? 'Nothing here yet. Publish a post on your main account and press “Check for new posts”.'
          : 'Preview mode — start the server to see real posts.'
      }</p></div>`;
}

/* ================= render: accounts ================= */

function renderAccounts(d) {
  const accounts = [...(d.accounts || [])].sort((a, b) => {
    const rank = (x) => (x.role === 'hq' ? 0 : 1);
    return rank(a) - rank(b) || a.name.localeCompare(b.name);
  });

  if (!accounts.length) {
    $('#accountsTable').innerHTML = `<tbody><tr><td class="muted">
      No accounts connected yet. Use “Connect Facebook / Instagram” above.
    </td></tr></tbody>`;
    return;
  }

  const visible = accounts.slice(0, view.accShown);
  const rows = visible.map((a) => {
    const status = a.status === 'connected'
      ? '<span class="badge green">Connected</span>'
      : `<span class="badge red">Needs reconnect</span>`;

    const token = a.tokenDays === null || a.tokenDays === undefined
      ? '<span class="muted">no expiry</span>'
      : a.tokenDays > 0
        ? `${a.tokenDays} days`
        : '<span style="color:var(--red);font-weight:700">expired</span>';

    // Head / member can be changed at any time, for any account.
    const roleSelect = `<select class="role-select" data-act="role" data-id="${a.id}" ${view.live ? '' : 'disabled'}>
        <option value="hq" ${a.role === 'hq' ? 'selected' : ''}>Head account</option>
        <option value="branch" ${a.role === 'branch' ? 'selected' : ''}>Member</option>
      </select>`;

    return `<tr>
      <td class="acc-name">
        <b>${esc(a.name)} ${a.platform === 'facebook' ? '📘' : '📸'}${view.live ? '' : ' <span class="badge red">SAMPLE</span>'}</b>
        <small>${esc(a.username || '')}</small>
      </td>
      <td>${roleSelect}</td>
      <td>${status}${a.lastError ? `<div class="small" style="color:var(--red);margin-top:4px">${esc(a.lastError)}</div>` : ''}</td>
      <td>${token}</td>
      <td class="row-actions">
        <button class="btn ghost" data-act="disconnect" data-id="${a.id}">Disconnect</button>
      </td>
    </tr>`;
  }).join('');

  const more = accounts.length > visible.length
    ? `<tr><td colspan="5" style="text-align:center">
        <button class="btn ghost" data-act="more-accounts">Show more accounts (${fmt(accounts.length - visible.length)} remaining)</button>
      </td></tr>`
    : '';

  $('#accountsTable').innerHTML = `
    <thead><tr><th>Account${accounts.length > 200 ? ` <span class="muted small">(${fmt(accounts.length)} total)</span>` : ''}</th><th>Role</th><th>Status</th><th>Token</th><th></th></tr></thead>
    <tbody>${rows}${more}</tbody>`;
}

/* ================= render: activity ================= */

function renderActivity(d) {
  const rows = (d.log || []).slice(0, 120).map((l) => `
    <tr>
      <td class="muted" style="white-space:nowrap">${timeAgo(l.ts)}</td>
      <td><b>${esc(l.action)}</b></td>
      <td class="muted">${esc(l.detail)}</td>
    </tr>`).join('');

  $('#activityTable').innerHTML = `
    <thead><tr><th style="width:110px">When</th><th style="width:220px">Action</th><th>Detail</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="3" class="muted">No activity yet.</td></tr>'}</tbody>`;
}

/* ================= render: setup ================= */

function statusRow(label, ok, detail) {
  return `<div class="srow">
    <span class="dot ${ok ? 'ok' : 'bad'}"></span>
    <div><b>${esc(label)}</b><small>${esc(detail)}</small></div>
    <span class="badge ${ok ? 'green' : 'amber'}">${ok ? 'ready' : 'todo'}</span>
  </div>`;
}

function renderSetup(d) {
  const redirect = d.redirectUri || 'http://localhost:3000/auth/facebook/callback';
  $('#redirectUriText').textContent = redirect;

  const me = d.user || {};
  $('#profileUsername').value = me.username || '';
  // Never overwrite what the owner is typing while a poll refreshes the view.
  if (document.activeElement !== $('#profileEmail')) $('#profileEmail').value = me.email || '';
  if (document.activeElement !== $('#profileName')) $('#profileName').value = me.name || '';
  $('#resetViaEmail').hidden = !me.email;

  $('#setupStatus').innerHTML = [
    statusRow('Server running', view.live, view.live ? 'dashboard served by the local server' : 'open http://localhost:3000 after starting the server'),
    statusRow('Meta app credentials', Boolean(d.configured), d.configured ? 'META_APP_ID + META_APP_SECRET loaded' : 'add them to .env and restart'),
    statusRow('Auto-sync poller', Boolean(d.autoSync && d.configured), d.autoSync ? `checks every ${d.pollSeconds || 120}s` : 'disabled (AUTO_SYNC=0)'),
    statusRow('Accounts connected', (d.accounts || []).some((a) => a.status === 'connected'), `${(d.accounts || []).filter((a) => a.status === 'connected').length} account(s) authorised`),
    statusRow('Head account set', (d.accounts || []).some((a) => a.role === 'hq'), 'any head account\u2019s new posts are copied to member accounts')
  ].join('');
}

/* ================= actions ================= */

async function checkNow() {
  if (!view.live) { toast('Server offline — start it with node server/server.js'); return; }
  if (view.busy) return;

  view.busy = true;
  const btn = $('#syncBtn');
  btn.disabled = true;
  btn.textContent = 'Checking…';

  try {
    const res = await apiSend('POST', '/api/sync?full=1');
    applyState(res);
    const s = res.summary || {};
    if (s.skipped) toast('A sync is already running');
    else if (res.running) toast('Sync started — copies are going out in the background');
    else toast(`${fmt(s.campaigns)} new HQ post(s) · ${fmt(s.delivered)} delivered · ${fmt(s.failed)} failed`);
  } catch (err) {
    toast(`Check failed: ${err.message}`);
  } finally {
    view.busy = false;
    btn.disabled = !view.live;
    btn.textContent = 'Check for new posts';
    refresh();
  }
}

async function saveProfile() {
  const btn = $('#saveProfileBtn');
  const payload = {
    email: $('#profileEmail').value.trim(),
    name: $('#profileName').value.trim(),
    password: $('#profilePassword').value
  };
  if (!payload.email) { toast('Add an email first — it is used for password recovery'); return; }
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    const res = await apiSend('POST', '/api/profile', payload);
    applyState(res);
    $('#profilePassword').value = '';
    toast(payload.password ? 'Email and password saved' : 'Account saved');
  } catch (err) {
    toast(`Failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save account';
  }
}

async function changeRole(id, role) {
  try {
    const res = await apiSend('POST', `/api/accounts/${encodeURIComponent(id)}/role`, { role });
    applyState(res);
    toast(role === 'hq' ? 'Marked as head account' : 'Moved to member');
  } catch (err) {
    toast(`Failed: ${err.message}`);
  }
}

async function disconnect(id) {
  if (!confirm('This account is removed from the tool. The tool loses posting and deleting access for it. Continue?')) return;
  try {
    const res = await apiSend('DELETE', `/api/accounts/${encodeURIComponent(id)}`);
    applyState(res);
    toast('Account disconnected');
  } catch (err) {
    toast(`Failed: ${err.message}`);
  }
}

async function deleteCampaign(id) {
  if (!confirm('Delete the copies on every member account?\n\nYour main post is not touched.')) return;
  try {
    toast('Deleting copies…');
    const res = await apiSend('POST', `/api/campaigns/${encodeURIComponent(id)}/delete`);
    applyState(res);
    const r = res.result || {};
    toast(`Removed ${fmt(r.removed)} cop${r.removed === 1 ? 'y' : 'ies'}${r.failed ? ` · ${fmt(r.failed)} failed` : ''}`);
  } catch (err) {
    toast(`Delete failed: ${err.message}`);
  }
}

async function deleteBranchPost(id) {
  const post = ((view.data && view.data.posts) || []).find((p) => p.id === id) || {};
  const message = post.isHq
    ? 'This deletes the ORIGINAL post on your main account. It cannot be undone, and copies already published to member accounts are not removed.\n\nContinue?'
    : 'Delete this post from the member account?\n\nThis uses the API and cannot be undone.';
  if (!confirm(message)) return;
  try {
    const res = await apiSend('POST', `/api/posts/${encodeURIComponent(id)}/delete`);
    applyState(res);
    toast(post.isHq ? 'Main post deleted' : 'Post deleted');
  } catch (err) {
    toast(`Delete failed: ${err.message}`);
  }
}

async function createBusiness(name, silent = false) {
  const clean = name === undefined
    ? (prompt('Business name (e.g. Natural, Inaiyam):') || '').trim()
    : name;
  if (!clean) return;
  try {
    const res = await apiSend('POST', '/api/businesses', { name: clean });
    const id = res.business && res.business.id;
    if (id) {
      view.businessId = id;
      localStorage.setItem('hq_business', id);
    }
    applyState(res);
    if (!silent) toast(`Business “${clean}” ready`);
    else refresh();
  } catch (err) {
    toast(`Could not create business: ${err.message}`);
  }
}

async function renameBusiness() {
  const current = view.data && view.data.business;
  if (!current) return toast('No business selected');
  const name = (prompt('New business name:', current.name) || '').trim();
  if (!name || name === current.name) return;
  try {
    const res = await apiSend('POST', `/api/businesses/${encodeURIComponent(current.id)}/rename`, { name });
    applyState(res);
    toast('Business renamed');
  } catch (err) {
    toast(`Rename failed: ${err.message}`);
  }
}

async function logout() {
  try {
    await apiSend('POST', '/api/logout');
  } catch (err) {
    /* ignore */
  }
  localStorage.removeItem('hq_business');
  localStorage.removeItem('hq_user');
  location.href = '/login';
}

/* ================= events ================= */

function setTab(name) {
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
  const [title, sub] = TITLES[name] || TITLES.dashboard;
  $('#pageTitle').textContent = title;
  $('#pageSub').textContent = sub;
}

function bindEvents() {
  $$('.nav-btn').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  $('#resetViewBtn').addEventListener('click', () => refresh({ announce: true }));

  $('#businessSelect').addEventListener('change', (e) => setBusiness(e.target.value));
  $('#newBusinessBtn').addEventListener('click', () => createBusiness());
  $('#renameBusinessBtn').addEventListener('click', renameBusiness);
  $('#logoutBtn').addEventListener('click', logout);
  $('#saveProfileBtn').addEventListener('click', saveProfile);

  $('#syncBtn').addEventListener('click', checkNow);
  $('#refreshListBtn').addEventListener('click', () => refresh({ announce: true }));

  $('#postFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-btn');
    if (!btn) return;
    view.filter = btn.dataset.filter;
    $$('.filter-btn').forEach((b) => b.classList.toggle('on', b === btn));
    renderPosts(view.data);
  });

  $('#postsList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.act === 'delete-campaign') deleteCampaign(btn.dataset.id);
    if (btn.dataset.act === 'delete-post') deleteBranchPost(btn.dataset.id);
  });

  $('#accountsTable').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.act === 'disconnect') disconnect(btn.dataset.id);
    if (btn.dataset.act === 'more-accounts') {
      view.accShown += 300;
      renderAccounts(view.data);
    }
  });

  $('#accountsTable').addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-act="role"]');
    if (!sel) return;
    changeRole(sel.dataset.id, sel.value);
  });

  $('#connectBtn').addEventListener('click', (e) => {
    if (!view.live) {
      e.preventDefault();
      toast('Server offline — start it first, then connect');
    } else if (!view.data.configured) {
      e.preventDefault();
      toast('Add META_APP_ID / META_APP_SECRET to .env first');
    }
  });

  const switchBtn = $('#switchBtn');
  if (switchBtn) {
    switchBtn.addEventListener('click', (e) => {
      if (!view.live) {
        e.preventDefault();
        toast('Server offline — start it first, then connect');
      } else if (!view.data.configured) {
        e.preventDefault();
        toast('Add META_APP_ID / META_APP_SECRET to .env first');
      }
    });
  }

  const params = new URLSearchParams(location.search);
  const error = params.get('error');
  const connected = params.get('connected');
  const same = params.get('same');

  if (error) {
    const note = $('#errorNote');
    note.textContent = error;
    note.classList.remove('hidden');
    toast(error);
  }
  if (same) {
    const note = $('#errorNote');
    if (note) {
      note.innerHTML = `<b>Facebook still used the same account — no new pages were added.</b><br>
        Tap <b>Connect a different account</b> again: it logs this browser out of Facebook and asks for the
        password of the account you want to add. On a phone you can also open <b>${esc(location.origin)}</b>
        in an <b>Incognito / Private tab</b> (Chrome: ⋮ → New Incognito tab) and connect there.
        <br><small>If Facebook opens the Facebook app, open the link in Chrome/Safari instead (⋮ → Open in browser).
        While the Meta app is in Development mode, the other Facebook account must also be added as a Tester in the Meta app.</small>`;
      note.classList.remove('hidden');
      note.scrollIntoView({ block: 'center' });
    }
    toast('Facebook used the same account — see the steps above');
  } else if (connected) {
    toast(`${connected} account(s) connected 🔗`);
  }
  if (error || connected || same) {
    history.replaceState({}, '', location.pathname);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && view.live) refresh();
  });

  setInterval(() => {
    if (view.live && !document.hidden && !view.busy) refresh();
  }, 15000);
}

/* ================= boot ================= */

const bootParams = new URLSearchParams(location.search);
const bootBusiness = bootParams.get('business');
if (bootBusiness) {
  view.businessId = bootBusiness;
  localStorage.setItem('hq_business', bootBusiness);
}

refresh().finally(() => bindEvents());

// Manifest shortcuts like /?tab=posts
const bootTab = bootParams.get('tab');
if (bootTab) setTab(bootTab);
