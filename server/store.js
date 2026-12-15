'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const remote = require('./remote');

let state = null;
let ready = false;
let pushTimer = null;
let pushing = false;
let dirty = false;
let pushFailures = 0;

function empty() {
  return {
    // Owner accounts that can sign in. Each business belongs to exactly one user.
    users: [],
    businesses: [],
    accounts: [],
    campaigns: [],
    posts: [],
    log: [],
    seen: {},
    // Per-business timestamps: { [businessId]: { lastSyncAt, lastBranchRefreshAt } }
    meta: {},
    // Long-lived USER token. Needed only for Instagram deletes
    // (instagram_manage_contents does not work with a page token).
    userToken: '',
    userTokenExpiresAt: 0
  };
}

function normalize() {
  state.users = state.users || [];
  state.businesses = state.businesses || [];
  state.accounts = state.accounts || [];
  state.campaigns = state.campaigns || [];
  state.posts = state.posts || [];
  state.log = state.log || [];
  state.seen = state.seen || {};
  state.meta = state.meta || {};
  migrate();
}

function load() {
  if (state) return state;
  try {
    // Strip a UTF-8 BOM: Notepad/PowerShell add one and JSON.parse would fail.
    const raw = fs.readFileSync(config.dataFile, 'utf8').replace(/^\uFEFF/, '');
    state = Object.assign(empty(), JSON.parse(raw));
  } catch (e) {
    if (fs.existsSync(config.dataFile)) {
      console.error('[store] state file could not be read, starting empty:', e.message);
    }
    state = empty();
  }
  normalize();
  return state;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Loads the state once at boot. When Supabase is configured the latest copy is
 * fetched from the database (so free hosts with an ephemeral disk keep their
 * tokens and history); otherwise the local JSON file is used.
 */
async function init() {
  if (ready || state) {
    ready = true;
    return load();
  }
  if (!remote.enabled()) {
    ready = true;
    return load();
  }

  let data = null;
  let lastError = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      data = await remote.pull();
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      console.error(`[store] Supabase load attempt ${attempt} failed: ${e.message}`);
      if (attempt < 4) await sleep(1200 * attempt);
    }
  }
  if (lastError) {
    throw new Error(`Could not load state from Supabase: ${lastError.message}`);
  }

  ready = true;
  if (data) {
    state = Object.assign(empty(), data);
    normalize();
  } else {
    // First run with Supabase: seed from the local file if there is one, then push.
    console.log('[store] no remote state yet — seeding from local file / empty state');
    load();
    scheduleRemotePush(0);
  }
  return state;
}

/** Older files had no users or businesses. Wrap existing data into one workspace. */
function migrate() {
  const s = state;
  if (!s.businesses.length && s.accounts.some((a) => !a.businessId)) {
    const hq = s.accounts.find((a) => a.role === 'hq');
    const name = (hq && hq.name) || 'My business';
    const business = { id: uid('biz'), name, createdAt: Date.now() };
    s.businesses.push(business);
    s.accounts.forEach((a) => { a.businessId = a.businessId || business.id; });
    s.campaigns.forEach((c) => { c.businessId = c.businessId || business.id; });
    s.posts.forEach((p) => { p.businessId = p.businessId || business.id; });
    s.log.forEach((l) => { l.businessId = l.businessId || business.id; });
    s.meta = { [business.id]: s.meta.lastSyncAt !== undefined ? s.meta : { lastSyncAt: 0, lastBranchRefreshAt: 0 } };
  }

  // A business with no owner belongs to the local/owner account.
  if (s.businesses.some((b) => !b.ownerId)) {
    const owner = s.users.find((u) => u.id === 'usr_local') || localUserRecord();
    if (!s.users.some((u) => u.id === owner.id)) s.users.push(owner);
    s.businesses.forEach((b) => { b.ownerId = b.ownerId || owner.id; });
  }

  // Drop anything that cannot be attributed to a business.
  s.accounts = s.accounts.filter((a) => a.businessId);
  s.campaigns = s.campaigns.filter((c) => c.businessId);
  s.posts = s.posts.filter((p) => p.businessId);
  s.log = s.log.filter((l) => l.businessId);
  save();
}

function save() {
  const s = load();

  // Keep the state file bounded even with hundreds of accounts.
  if (s.campaigns.length > 600) s.campaigns.length = 600;
  if (s.posts.length > 4000) s.posts.splice(0, s.posts.length - 4000);
  for (const key of Object.keys(s.seen)) {
    if (s.seen[key] && s.seen[key].length > 300) s.seen[key] = s.seen[key].slice(-300);
  }

  try {
    fs.mkdirSync(path.dirname(config.dataFile), { recursive: true });
    const tmp = `${config.dataFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, config.dataFile);
  } catch (e) {
    // A read-only disk should not stop remote saving.
    console.error('[store] local save failed:', e.message);
  }
  scheduleRemotePush();
}

/* ---------------- remote copy (Supabase) ---------------- */

function scheduleRemotePush(delay) {
  if (!remote.enabled()) return;
  dirty = true;
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    flushRemote();
  }, typeof delay === 'number' ? delay : 400);
  if (pushTimer.unref) pushTimer.unref();
}

async function flushRemote() {
  if (!remote.enabled() || pushing || !dirty || !state) return;
  dirty = false;
  pushing = true;
  try {
    await remote.push(state);
    pushFailures = 0;
  } catch (e) {
    pushFailures += 1;
    dirty = true;
    console.error(`[store] Supabase save failed (attempt ${pushFailures}): ${e.message}`);
    if (!pushTimer) {
      const wait = Math.min(30000, 1000 * Math.pow(2, Math.min(pushFailures, 5)));
      pushTimer = setTimeout(() => {
        pushTimer = null;
        flushRemote();
      }, wait);
      if (pushTimer.unref) pushTimer.unref();
    }
  } finally {
    pushing = false;
    if (dirty && !pushTimer) {
      pushTimer = setTimeout(() => {
        pushTimer = null;
        flushRemote();
      }, 250);
      if (pushTimer.unref) pushTimer.unref();
    }
  }
}

/** Waits for pending remote writes (used on shutdown). */
async function flush() {
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  if (!remote.enabled() || !dirty || !state) return;
  dirty = false;
  try {
    await remote.push(state);
    pushFailures = 0;
  } catch (e) {
    dirty = true;
    console.error('[store] final Supabase save failed:', e.message);
  }
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/* ---------------- users ---------------- */

function localUserRecord() {
  return {
    id: 'usr_local',
    username: (config.dashboardUser || 'owner').toLowerCase(),
    name: 'Owner',
    passwordHash: '',
    salt: '',
    createdAt: Date.now()
  };
}

function hashPassword(password, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password || ''), useSalt, 32).toString('hex');
  return { salt: useSalt, passwordHash: hash };
}

function verifyPassword(user, password) {
  if (!user || !user.passwordHash) return false;
  const hash = crypto.scryptSync(String(password || ''), user.salt, 32).toString('hex');
  const a = Buffer.from(hash);
  const b = Buffer.from(user.passwordHash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function users() {
  return load().users.slice();
}

function userById(id) {
  return load().users.find((u) => u.id === id) || null;
}

function userByName(username) {
  const name = String(username || '').trim().toLowerCase();
  return load().users.find((u) => u.username === name) || null;
}

function userByEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  if (!value) return null;
  return load().users.find((u) => String(u.email || '').toLowerCase() === value) || null;
}

/** Sign in with either the username or the email address. */
function findLoginUser(login) {
  return userByName(login) || userByEmail(login);
}

/** The implicit owner when no password is configured (local, single-user mode). */
function localUser() {
  const s = load();
  let user = s.users.find((u) => u.id === 'usr_local');
  if (!user) {
    user = localUserRecord();
    s.users.push(user);
    s.businesses.forEach((b) => { b.ownerId = b.ownerId || user.id; });
    save();
  }
  return user;
}

/**
 * Creates a user. Throws when the username is taken.
 * Returns the user record (never includes the password).
 */
function createUser(username, password, name, email) {
  const s = load();
  const clean = String(username || '').trim().toLowerCase().slice(0, 40);
  if (!/^[a-z0-9._-]{3,40}$/.test(clean)) {
    throw new Error('Username must be 3–40 characters: letters, numbers, . _ -');
  }
  if (String(password || '').length < 6) throw new Error('Password must be at least 6 characters');
  if (userByName(clean)) throw new Error('That username is already taken');
  const mail = String(email || '').trim().toLowerCase();
  if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new Error('Enter a valid email address');
  if (userByEmail(mail)) throw new Error('That email is already registered');
  const { salt, passwordHash } = hashPassword(password);
  const user = {
    id: uid('usr'),
    username: clean,
    name: String(name || clean).trim().slice(0, 60),
    email: mail,
    passwordHash,
    salt,
    createdAt: Date.now()
  };
  s.users.push(user);
  save();
  return user;
}

/** Returns the user when the credentials are valid, otherwise null. */
function authenticate(login, password) {
  const user = findLoginUser(login);
  if (user && user.passwordHash) {
    return verifyPassword(user, password) ? user : null;
  }
  return null;
}

/* ---------------- password reset ---------------- */

const RESET_MS = 60 * 60 * 1000; // one hour

/**
 * Creates a single-use reset token. Returns the raw token (only the hash is
 * stored). Returns null when the email is unknown.
 */
function createResetToken(email) {
  const s = load();
  const user = userByEmail(email);
  if (!user) return null;
  // One email per minute per account keeps the reset endpoint from being used
  // as a spam relay without locking anybody out.
  if ((user.resetRequestedAt || 0) > Date.now() - 60 * 1000) return null;
  const token = crypto.randomBytes(32).toString('hex');
  user.resetTokenHash = crypto.createHash('sha256').update(token).digest('hex');
  user.resetExpiresAt = Date.now() + RESET_MS;
  user.resetRequestedAt = Date.now();
  save();
  return token;
}

/** Sets a new password from a valid reset token. Returns the user. */
function resetPassword(token, password) {
  const s = load();
  if (String(password || '').length < 6) throw new Error('Password must be at least 6 characters');
  const hash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  const user = s.users.find((u) => u.resetTokenHash === hash && (u.resetExpiresAt || 0) > Date.now());
  if (!user) throw new Error('This reset link is invalid or has expired');
  const { salt, passwordHash } = hashPassword(password);
  user.salt = salt;
  user.passwordHash = passwordHash;
  delete user.resetTokenHash;
  delete user.resetExpiresAt;
  save();
  return user;
}

/** Updates the signed-in user's email / display name / password. */
function updateProfile(userId, data) {
  const s = load();
  const user = s.users.find((u) => u.id === userId);
  if (!user) throw new Error('Sign in again');

  const mail = String(data.email || '').trim().toLowerCase();
  if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new Error('Enter a valid email address');
  const other = s.users.find((u) => u.id !== user.id && String(u.email || '').toLowerCase() === mail);
  if (other) throw new Error('That email belongs to another account');

  if (data.name !== undefined) user.name = String(data.name || user.username).trim().slice(0, 60);
  user.email = mail;

  if (data.password) {
    if (String(data.password).length < 6) throw new Error('Password must be at least 6 characters');
    const { salt, passwordHash } = hashPassword(data.password);
    user.salt = salt;
    user.passwordHash = passwordHash;
  }

  save();
  return user;
}

/* ---------------- one-time codes (email OTP) ---------------- */

const OTP_MS = 10 * 60 * 1000; // 10 minutes
const OTP_COOLDOWN_MS = 60 * 1000;

function hashOtp(code, userId) {
  return crypto.createHash('sha256').update(`${String(code).trim()}:${userId}`).digest('hex');
}

/**
 * Creates a 6-digit code for the account with that email.
 * Returns { code } or { throttled: true } or null when the email is unknown.
 */
function createOtp(email) {
  const s = load();
  const user = userByEmail(email);
  if (!user) return null;
  if ((user.otpRequestedAt || 0) > Date.now() - OTP_COOLDOWN_MS) return { throttled: true };

  const code = String(crypto.randomInt(100000, 1000000));
  user.otpHash = hashOtp(code, user.id);
  user.otpExpiresAt = Date.now() + OTP_MS;
  user.otpAttempts = 0;
  user.otpRequestedAt = Date.now();
  save();
  return { code };
}

/** Checks the code and (when valid) sets the new password. Throws on failure. */
function verifyOtp(email, code, password) {
  const s = load();
  const user = userByEmail(email);
  if (!user || !user.otpHash) throw new Error('Request a new code first');
  if ((user.otpExpiresAt || 0) < Date.now()) {
    delete user.otpHash;
    delete user.otpExpiresAt;
    save();
    throw new Error('That code has expired. Request a new one.');
  }
  if ((user.otpAttempts || 0) >= 5) throw new Error('Too many wrong codes. Request a new one.');
  if (String(password || '').length < 6) throw new Error('Password must be at least 6 characters');

  const given = Buffer.from(hashOtp(code, user.id));
  const stored = Buffer.from(user.otpHash);
  const ok = given.length === stored.length && crypto.timingSafeEqual(given, stored);
  if (!ok) {
    user.otpAttempts = (user.otpAttempts || 0) + 1;
    save();
    throw new Error('Wrong code — check the email and try again');
  }

  const { salt, passwordHash } = hashPassword(password);
  user.salt = salt;
  user.passwordHash = passwordHash;
  delete user.otpHash;
  delete user.otpExpiresAt;
  delete user.otpAttempts;
  delete user.otpRequestedAt;
  save();
  return user;
}

/** Creates the account if missing (used for the .env owner and first local user). */
function ensureUser(username, password, name) {
  const s = load();
  const clean = String(username || 'owner').trim().toLowerCase().slice(0, 40);
  let user = s.users.find((u) => u.username === clean);
  if (user) {
    if (!user.passwordHash && password) {
      const { salt, passwordHash } = hashPassword(password);
      user.salt = salt;
      user.passwordHash = passwordHash;
      save();
    }
    return user;
  }
  const { salt, passwordHash } = hashPassword(password || '');
  user = {
    id: clean === 'owner' ? 'usr_local' : uid('usr'),
    username: clean,
    name: name || clean,
    passwordHash,
    salt,
    createdAt: Date.now()
  };
  s.users.push(user);
  s.businesses.forEach((b) => { b.ownerId = b.ownerId || user.id; });
  save();
  return user;
}

/* ---------------- businesses ---------------- */

function businesses() {
  return load().businesses.slice();
}

function businessesFor(userId) {
  return load().businesses.filter((b) => b.ownerId === userId);
}

function getBusiness(id) {
  return load().businesses.find((b) => b.id === id) || null;
}

function defaultBusinessId(userId) {
  const list = businessesFor(userId);
  return list.length ? list[0].id : null;
}

/** Resolve a requested business id, but only inside the owner's workspaces. */
function resolveBusiness(id, userId) {
  const list = businessesFor(userId || (load().users[0] || {}).id);
  if (id) {
    const match = list.find((b) => b.id === id);
    if (match) return match;
  }
  return list[0] || null;
}

function addBusiness(name, ownerId) {
  const s = load();
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) throw new Error('Business name is required');
  if (!ownerId || !userById(ownerId)) throw new Error('Sign in again to create a business');
  const business = { id: uid('biz'), ownerId, name: clean, createdAt: Date.now() };
  s.businesses.push(business);
  s.meta[business.id] = { lastSyncAt: 0, lastBranchRefreshAt: 0 };
  save();
  log('Business added', clean, 'account', business.id);
  return business;
}

function renameBusiness(id, name, ownerId) {
  const s = load();
  const business = s.businesses.find((b) => b.id === id && b.ownerId === ownerId);
  if (!business) throw new Error('Business not found');
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) throw new Error('Business name is required');
  business.name = clean;
  save();
  return business;
}

/** Removes a workspace and everything inside it (accounts are not touched on Meta). */
function removeBusiness(id, ownerId) {
  const s = load();
  const index = s.businesses.findIndex((b) => b.id === id && b.ownerId === ownerId);
  if (index === -1) throw new Error('Business not found');
  const [business] = s.businesses.splice(index, 1);
  const accountIds = new Set(s.accounts.filter((a) => a.businessId === id).map((a) => a.id));
  s.accounts = s.accounts.filter((a) => a.businessId !== id);
  s.campaigns = s.campaigns.filter((c) => c.businessId !== id);
  s.posts = s.posts.filter((p) => p.businessId !== id);
  s.log = s.log.filter((l) => l.businessId !== id);
  accountIds.forEach((accountId) => { delete s.seen[accountId]; });
  delete s.meta[id];
  save();
  return business;
}

/* ---------------- accounts ---------------- */

function accountsFor(businessId) {
  return load().accounts.filter((a) => a.businessId === businessId);
}

function findAccount(id, businessId) {
  const account = load().accounts.find((a) => a.id === id);
  if (!account) return null;
  if (businessId && account.businessId !== businessId) return null;
  return account;
}

/**
 * Adds or refreshes many Meta accounts in one write. Used by the OAuth
 * callback: an owner with 1000 pages would otherwise rewrite the whole state
 * file thousands of times and the login would time out.
 * Returns { added, updated }.
 */
function upsertAccounts(list, businessId) {
  const s = load();
  if (!businessId || !getBusiness(businessId)) throw new Error('Business not found');

  let added = 0;
  let updated = 0;

  for (const data of list || []) {
    const existing = s.accounts.find(
      (a) => a.platform === data.platform && a.remoteId === String(data.remoteId)
        && a.businessId === businessId
    );

    if (existing) {
      existing.name = data.name || existing.name;
      existing.username = data.username || existing.username;
      existing.accessToken = data.accessToken;
      // Keep the user token that belongs to THIS page's owner, so deleting an
      // Instagram post keeps working after another Facebook account connects.
      if (data.userAccessToken) existing.userAccessToken = data.userAccessToken;
      existing.tokenExpiresAt = data.tokenExpiresAt || 0;
      existing.status = 'connected';
      existing.lastError = '';
      updated += 1;
      continue;
    }

    s.accounts.push({
      id: uid('acc'),
      businessId,
      platform: data.platform,
      remoteId: String(data.remoteId),
      name: data.name || data.username || String(data.remoteId),
      username: data.username || '',
      role: data.role || 'branch',
      accessToken: data.accessToken,
      userAccessToken: data.userAccessToken || '',
      tokenExpiresAt: data.tokenExpiresAt || 0,
      status: 'connected',
      lastError: '',
      // First time this account becomes a head, its existing posts are marked
      // as seen instead of being copied to every member.
      baselineDone: data.baselineDone === true,
      connectedAt: Date.now(),
      lastSyncAt: 0
    });
    added += 1;
  }

  if (added || updated) save();
  return { added, updated };
}

/** Adds or refreshes one Meta account inside a business. Returns 1 when newly added. */
function upsertAccount(data, businessId) {
  return upsertAccounts([data], businessId).added;
}

function setRole(account, role) {
  const wasHead = account.role === 'hq';
  account.role = role;
  // Promoted from member to head: remember its current posts first so only
  // future posts are copied to the other accounts.
  if (role === 'hq' && !wasHead) account.baselineDone = false;
  save();
}

function markSeen(accountId, ids) {
  markSeenMany([{ accountId, ids }]);
}

/** Marks seen posts for many accounts with a single state write. */
function markSeenMany(entries) {
  const s = load();
  let dirty = false;
  for (const entry of entries || []) {
    if (!entry || !entry.accountId) continue;
    const list = s.seen[entry.accountId] || [];
    for (const id of entry.ids || []) {
      if (!list.includes(id)) {
        list.push(id);
        dirty = true;
      }
    }
    while (list.length > 300) list.shift();
    s.seen[entry.accountId] = list;
  }
  if (dirty) save();
}

function seenIds(accountId) {
  return new Set(load().seen[accountId] || []);
}

function badToken(acc, message) {
  acc.status = 'error';
  acc.lastError = message;
  log('Account needs reconnect', `${acc.name}: ${message}`, 'error', acc.businessId);
  save();
}

function saveUserToken(token, expiresIn) {
  const s = load();
  s.userToken = token || '';
  s.userTokenExpiresAt = expiresIn ? Date.now() + expiresIn * 1000 : 0;
  save();
}

/** Most recently saved Facebook user token (used by the "switch account" flow). */
function latestUserToken() {
  const s = load();
  if (s.userToken) return s.userToken;
  const withToken = s.accounts.find((a) => a.userAccessToken);
  return withToken ? withToken.userAccessToken : '';
}

/** Token to use when deleting a post. Instagram deletes need the user token. */
function deleteTokenFor(account) {
  const s = load();
  // Prefer the token of the Facebook account that owns THIS page; fall back to
  // the legacy global token for accounts connected before tokens were per-account.
  if (account.platform === 'instagram') return account.userAccessToken || s.userToken || account.accessToken;
  return account.accessToken;
}

/* ---------------- log ---------------- */

function log(action, detail, kind, businessId, userId) {
  const s = load();
  s.log.unshift({
    id: uid('log'),
    ts: Date.now(),
    businessId: businessId || null,
    userId: userId || null,
    action,
    detail: detail || '',
    kind: kind || 'info'
  });
  if (s.log.length > 400) s.log.length = 400;
  save();
}

/* ---------------- public view ---------------- */

function publicState(businessId, userId) {
  const s = load();
  const user = userId ? userById(userId) : null;
  const business = resolveBusiness(businessId, userId);
  const id = business ? business.id : null;
  const tracked = s.accounts
    .filter((a) => a.businessId === id)
    .map((a) => ({
      id: a.id,
      platform: a.platform,
      name: a.name,
      username: a.username,
      role: a.role,
      status: a.status,
      lastError: a.lastError || '',
      tokenDays: a.tokenExpiresAt
        ? Math.max(0, Math.round((a.tokenExpiresAt - Date.now()) / 86400000))
        : null,
      connectedAt: a.connectedAt,
      lastSyncAt: a.lastSyncAt || 0
    }));

  const allCampaigns = s.campaigns.filter((c) => c.businessId === id);
  const allPosts = s.posts.filter((p) => p.businessId === id);

  // A 1000-account workspace creates campaigns with 1000 deliveries each.
  // Sending all of them on every 15 s poll would be megabytes of JSON, so the
  // dashboard gets exact totals plus a short sample (failed copies first).
  const MAX_CAMPAIGNS = 30;
  const MAX_DELIVERIES = 40;
  const totals = { campaigns: allCampaigns.length, posts: allPosts.length, liveCopies: 0, failedCopies: 0, removedCopies: 0 };
  const statusRank = { failed: 0, live: 1, removed: 2 };

  const campaigns = allCampaigns.slice(0, MAX_CAMPAIGNS).map((c) => {
    const deliveries = c.deliveries || [];
    const deliveryCounts = { total: deliveries.length, live: 0, failed: 0, removed: 0 };
    for (const d of deliveries) {
      deliveryCounts[d.status] = (deliveryCounts[d.status] || 0) + 1;
      if (d.status === 'live') totals.liveCopies += 1;
      else if (d.status === 'failed') totals.failedCopies += 1;
      else if (d.status === 'removed') totals.removedCopies += 1;
    }
    let sample = deliveries;
    if (deliveries.length > MAX_DELIVERIES) {
      sample = deliveries
        .slice()
        .sort((a, b) => (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9))
        .slice(0, MAX_DELIVERIES);
    }
    return Object.assign({}, c, {
      deliveries: sample,
      deliveryCounts,
      deliveriesTruncated: sample.length < deliveries.length
    });
  });
  // Campaigns beyond the response window still count towards the totals.
  for (let i = MAX_CAMPAIGNS; i < allCampaigns.length; i += 1) {
    for (const d of allCampaigns[i].deliveries || []) {
      if (d.status === 'live') totals.liveCopies += 1;
      else if (d.status === 'failed') totals.failedCopies += 1;
      else if (d.status === 'removed') totals.removedCopies += 1;
    }
  }
  totals.removedCopies += allPosts.filter((p) => p.status === 'removed').length;

  return {
    configured: config.configured,
    loginRequired: Boolean(config.dashboardPassword) || s.users.length > 0,
    autoSync: config.autoSync,
    pollSeconds: config.pollSeconds,
    publishConcurrency: config.publishConcurrency,
    redirectUri: config.redirectUri,
    graphVersion: config.graphVersion,
    webhookVerifyToken: config.webhookVerifyToken,
    user: user ? { id: user.id, username: user.username, name: user.name, email: user.email || '' } : null,
    businesses: userId
      ? s.businesses.filter((b) => b.ownerId === userId).map((b) => ({ id: b.id, name: b.name }))
      : [],
    business: business ? { id: business.id, name: business.name } : null,
    accounts: tracked,
    // The dashboard only receives the newest slice so the poll stays fast when
    // a workspace has hundreds of accounts.
    counts: totals,
    campaigns,
    posts: allPosts.slice(-300),
    log: s.log.filter((l) => l.businessId === id || (userId && l.userId === userId)).slice(0, 200),
    meta: s.meta[id] || { lastSyncAt: 0, lastBranchRefreshAt: 0 },
    userTokenDays: s.userTokenExpiresAt
      ? Math.max(0, Math.round((s.userTokenExpiresAt - Date.now()) / 86400000))
      : null
  };
}

module.exports = {
  init,
  flush,
  load,
  save,
  uid,
  log,
  users,
  userById,
  userByName,
  userByEmail,
  findLoginUser,
  localUser,
  createUser,
  ensureUser,
  authenticate,
  createResetToken,
  resetPassword,
  createOtp,
  verifyOtp,
  updateProfile,
  businesses,
  businessesFor,
  getBusiness,
  defaultBusinessId,
  resolveBusiness,
  addBusiness,
  renameBusiness,
  removeBusiness,
  accountsFor,
  findAccount,
  upsertAccount,
  upsertAccounts,
  setRole,
  markSeen,
  markSeenMany,
  seenIds,
  badToken,
  saveUserToken,
  latestUserToken,
  deleteTokenFor,
  publicState
};
