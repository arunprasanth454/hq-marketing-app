'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const config = require('./config');
const store = require('./store');
const remoteStore = require('./remote');
const meta = require('./meta');
const sync = require('./sync');

const ROOT = config.root;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

const oauthStates = new Map();
let webhookTimer = null;

/* ---------------- tiny helpers ---------------- */

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/** Length-safe, constant-time string comparison for secrets. */
function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isHttpsRequest(req) {
  if (String(config.publicUrl || '').startsWith('https://')) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

/** Baseline browser hardening headers applied to every response. */
function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://connect.facebook.net; "
    + "style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; "
    + "connect-src 'self' https://graph.facebook.com https://www.facebook.com https://connect.facebook.net; "
    + "frame-src https://www.facebook.com https://web.facebook.com; font-src 'self' data:; "
    + "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
}

/** JSON safe to embed inside an inline <script> block. */
function jsJson(value) {
  return JSON.stringify(value === undefined ? null : value).replace(/</g, '\\u003c');
}

const SESSION_COOKIE = 'hq_session';
const SESSION_MS = 12 * 60 * 60 * 1000; // 12 hours, refreshed on use
const sessions = new Map(); // token -> { userId, expiresAt }
const loginFails = new Map(); // ip -> { count, until }

function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i === -1) return;
    const key = part.slice(0, i).trim();
    if (!key) return;
    const value = part.slice(i + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch (e) {
      out[key] = value;
    }
  });
  return out;
}

function basicAuthOk(req) {
  if (!config.dashboardPassword) return false;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const index = decoded.indexOf(':');
  if (index === -1) return false;
  const user = decoded.slice(0, index);
  const pass = decoded.slice(index + 1);
  return safeEqual(user, config.dashboardUser) && safeEqual(pass, config.dashboardPassword);
}

function sessionUserId(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return '';
  const session = sessions.get(token);
  if (!session) return '';
  if (session.expiresAt < Date.now()) {
    sessions.delete(token);
    return '';
  }
  session.expiresAt = Date.now() + SESSION_MS;
  return session.userId;
}

/** The signed-in owner, or the implicit local owner when no login is configured. */
function currentUser(req) {
  const id = sessionUserId(req);
  if (id) return store.userById(id);
  if (!config.dashboardPassword) return store.localUser();
  if (basicAuthOk(req)) return ownerUser();
  return null;
}

/** Env-credential owner: reused for HTTP basic auth and bootstrap login. */
function ownerUser() {
  return store.ensureUser(config.dashboardUser, config.dashboardPassword || '');
}

function setSessionCookie(req, res, token, maxAgeSeconds) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clientIp(req) {
  // Use the address appended by the hosting proxy (the last entry), not a
  // client-supplied first value that could bypass rate limits.
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (forwarded.length) return forwarded[forwarded.length - 1];
  return String(req.socket.remoteAddress || 'unknown');
}

function loginLocked(ip) {
  const entry = loginFails.get(ip);
  if (entry && entry.until > Date.now()) return Math.ceil((entry.until - Date.now()) / 60000);
  return 0;
}

function recordLoginFail(ip) {
  const entry = loginFails.get(ip) || { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= 5) {
    entry.count = 0;
    entry.until = Date.now() + 5 * 60 * 1000;
  }
  loginFails.set(ip, entry);
  // Keep the in-memory map bounded so many IPs cannot exhaust memory.
  if (loginFails.size > 2000) {
    const now = Date.now();
    for (const [key, value] of loginFails) {
      if (value.until <= now) loginFails.delete(key);
    }
    if (loginFails.size > 4000) loginFails.clear();
  }
}

function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { userId: user.id, expiresAt: Date.now() + SESSION_MS });
  setSessionCookie(req, res, token, Math.floor(SESSION_MS / 1000));
  return user;
}

/** Ends every other session of a user after a password change/reset. */
function dropUserSessions(userId, keepToken) {
  for (const [token, session] of sessions) {
    if (session.userId === userId && token !== keepToken) sessions.delete(token);
  }
}

function pruneOAuthStates() {
  const now = Date.now();
  for (const [key, value] of oauthStates) {
    if (!value || value.expiresAt < now) oauthStates.delete(key);
  }
  while (oauthStates.size > 500) {
    const oldest = oauthStates.keys().next().value;
    oauthStates.delete(oldest);
  }
}

/** True when the user owns the business (or no business was requested). */
function ownsBusiness(user, businessId) {
  if (!businessId) return true;
  const business = store.getBusiness(businessId);
  return Boolean(business && user && business.ownerId === user.id);
}

function ownsAccount(user, accountId) {
  const account = store.load().accounts.find((a) => a.id === accountId);
  if (!account) return null;
  const business = store.getBusiness(account.businessId);
  if (!business || !user || business.ownerId !== user.id) return null;
  return account;
}

function baseUrl(req) {
  if (config.publicUrl) return config.publicUrl;
  const rawProto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  const host = String(req.headers.host || '');
  const safeHost = /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) ? host : `localhost:${config.port}`;
  return `${proto}://${safeHost}`;
}

function redirectUri(req) {
  return config.redirectUri || `${baseUrl(req)}/auth/facebook/callback`;
}

/**
 * True only for loopback development requests on a server with no public URL.
 * Never trust private proxy addresses: on a hosted server the reverse proxy
 * connects from a private IP, which must not unlock local-only debug output.
 */
function isLocalRequest(req) {
  if (config.publicUrl) return false;
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const remote = String(req.socket.remoteAddress || '');
  const loopback = remote === '::1' || remote === '127.0.0.1' || remote === '::ffff:127.0.0.1';
  return loopback && (host === 'localhost' || host === '127.0.0.1' || host === '[::1]');
}

/**
 * Sends one email through Brevo (recommended, free tier) or Resend.
 * Returns "brevo" / "resend" on success, "" when nothing is configured.
 */
async function sendMail(user, subject, html) {
  if (!config.mailFrom) return '';

  const fromEmail = (config.mailFrom.match(/<([^>]+)>/) || [])[1] || config.mailFrom;
  const fromName = (config.mailFrom.match(/^([^<]+)</) || [])[1];
  const senderName = (fromName || 'HQ Marketing Manager').trim();

  try {
    if (config.brevoApiKey) {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': config.brevoApiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          sender: { name: senderName, email: fromEmail },
          to: [{ email: user.email, name: user.name || user.username }],
          subject,
          htmlContent: html
        })
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`brevo ${res.status} ${text.slice(0, 160)}`);
      }
      return 'brevo';
    }

    if (config.resendApiKey) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.resendApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ from: config.mailFrom, to: [user.email], subject, html })
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`resend ${res.status} ${text.slice(0, 160)}`);
      }
      return 'resend';
    }
  } catch (err) {
    console.error('[mail] send failed:', err.message);
    store.log('Email failed', err.message, 'error', null, user.id);
  }
  return '';
}

function otpEmailHtml(user, code, minutes) {
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:480px">
  <p>Hi ${user.name || user.username},</p>
  <p>Your HQ Marketing Manager verification code is:</p>
  <p style="font-size:34px;letter-spacing:10px;font-weight:800;margin:14px 0;color:#1a56db">${code}</p>
  <p>The code works once and expires in ${minutes} minutes.</p>
  <p style="color:#666">If you did not ask to reset your password, you can ignore this email.</p>
</div>`;
}

function readRaw(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readRaw(req);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch (e) {
    return {};
  }
}

// Only these files may ever be served as static content. Everything else
// (secrets, server code, state, docs, deploy scripts) stays private.
const PUBLIC_ROOT_FILES = new Set([
  'index.html', 'login.html', 'download.html', 'styles.css', 'app.js',
  'preview.js', 'sw.js', 'manifest.webmanifest', 'favicon.ico'
]);

function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  } catch (e) {
    return false;
  }
  const rel = decoded.replace(/^\/+/, '').replace(/\\/g, '/');
  if (!rel || rel.includes('..') || rel.includes('\0')) return false;

  const allowed = rel.startsWith('assets/')
    ? /^assets\/[A-Za-z0-9._-]+$/.test(rel)
    : PUBLIC_ROOT_FILES.has(rel);
  if (!allowed) return false;

  const rootPath = path.resolve(ROOT);
  const file = path.resolve(rootPath, rel);
  if (!file.startsWith(rootPath + path.sep)) return false;

  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    return false;
  }
  if (!stat.isFile()) return false;

  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  fs.createReadStream(file).pipe(res);
  return true;
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function redirectError(res, message) {
  redirect(res, `/?error=${encodeURIComponent(message)}`);
}

function scheduleSync(reason) {
  clearTimeout(webhookTimer);
  webhookTimer = setTimeout(() => {
    sync.runSync().catch((err) => console.error('[sync]', reason, err.message));
  }, 3000);
}

/* ---------------- routes ---------------- */

async function handleApi(req, res, url, user) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const businessId = url.searchParams.get('business') || '';

  if (url.pathname === '/api/state' && req.method === 'GET') {
    return json(res, 200, store.publicState(businessId, user.id));
  }

  // ---- the signed-in owner's own account ----
  if (url.pathname === '/api/profile' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const updated = store.updateProfile(user.id, body);
      if (body.password) dropUserSessions(updated.id, parseCookies(req)[SESSION_COOKIE]);
      const biz = store.businessesFor(updated.id)[0];
      store.log('Profile updated', `${updated.username} updated their email / password`, 'login', biz ? biz.id : null, updated.id);
      return json(res, 200, {
        ok: true,
        state: store.publicState(businessId, user.id)
      });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // ---- businesses (owner can manage many) ----
  if (url.pathname === '/api/businesses' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const business = store.addBusiness(body.name, user.id);
      return json(res, 200, { ok: true, business, state: store.publicState(business.id, user.id) });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (parts[1] === 'businesses' && parts[2] && parts[3] === 'rename' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const business = store.renameBusiness(parts[2], body.name, user.id);
      return json(res, 200, { ok: true, business, state: store.publicState(business.id, user.id) });
    } catch (err) {
      return json(res, /not found/i.test(err.message) ? 404 : 400, { ok: false, error: err.message });
    }
  }

  if (parts[1] === 'businesses' && parts[2] && parts.length === 3 && req.method === 'DELETE') {
    try {
      const business = store.removeBusiness(parts[2], user.id);
      return json(res, 200, { ok: true, business, state: store.publicState(null, user.id) });
    } catch (err) {
      return json(res, /not found/i.test(err.message) ? 404 : 500, { ok: false, error: err.message });
    }
  }

  if (url.pathname === '/api/sync' && req.method === 'POST') {
    const target = businessId
      ? store.resolveBusiness(businessId, user.id)
      : store.resolveBusiness(null, user.id);
    if (!target) return json(res, 400, { ok: false, error: 'Create a business first' });
    try {
      const job = sync.runSync({
        full: url.searchParams.get('full') === '1',
        businessId: target.id
      });
      job.catch((err) => console.error('[manual sync]', err.message));

      // A fan-out to hundreds of accounts can take minutes. Reply after 20 s
      // and let the dashboard poll the progress instead of holding the request
      // open (tunnels cut long requests at ~100 s).
      let timer;
      const summary = await Promise.race([
        job,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 20000); })
      ]);
      clearTimeout(timer);
      if (!summary) {
        return json(res, 200, { ok: true, running: true, state: store.publicState(target.id, user.id) });
      }
      return json(res, 200, { ok: true, summary, state: store.publicState(target.id, user.id) });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // /api/accounts/:id/role
  if (parts[1] === 'accounts' && parts[2] && parts[3] === 'role' && req.method === 'POST') {
    const body = await readJson(req);
    const account = ownsAccount(user, parts[2]);
    if (!account) return json(res, 404, { error: 'Account not found' });
    if (businessId && account.businessId !== businessId) return json(res, 403, { error: 'Wrong business' });
    if (body.role !== 'hq' && body.role !== 'branch') return json(res, 400, { error: 'role must be hq or branch' });

    // Any account, any time: multiple head accounts are allowed. When ANY head
    // account posts, every other account on that platform receives a copy.
    // setRole() also makes a newly promoted head remember its current posts.
    store.setRole(account, body.role);
    store.log(
      'Role changed',
      `${account.name} → ${body.role === 'hq' ? 'Head account' : 'Member'}`,
      'account',
      account.businessId
    );
    return json(res, 200, { ok: true, state: store.publicState(account.businessId, user.id) });
  }

  // /api/accounts/:id (disconnect)
  if (parts[1] === 'accounts' && parts[2] && parts.length === 3 && req.method === 'DELETE') {
    const account = ownsAccount(user, parts[2]);
    if (!account) return json(res, 404, { error: 'Account not found' });
    const s = store.load();
    s.accounts = s.accounts.filter((a) => a.id !== account.id);
    delete s.seen[account.id];
    store.save();
    store.log('Account disconnected', `${account.name} was removed from the tool`, 'account', account.businessId);
    return json(res, 200, { ok: true, state: store.publicState(account.businessId, user.id) });
  }

  // /api/campaigns/:id/delete
  if (parts[1] === 'campaigns' && parts[2] && parts[3] === 'delete' && req.method === 'POST') {
    const campaign = store.load().campaigns.find((c) => c.id === parts[2]);
    if (!campaign || !ownsBusiness(user, campaign.businessId)) {
      return json(res, 404, { ok: false, error: 'Campaign not found' });
    }
    try {
      const result = await sync.deleteCampaign(parts[2]);
      return json(res, 200, { ok: true, result, state: store.publicState(campaign.businessId, user.id) });
    } catch (err) {
      return json(res, /not found/i.test(err.message) ? 404 : 500, { ok: false, error: err.message });
    }
  }

  // /api/posts/:id/delete
  if (parts[1] === 'posts' && parts[2] && parts[3] === 'delete' && req.method === 'POST') {
    const post = store.load().posts.find((p) => p.id === parts[2]);
    if (!post || !ownsBusiness(user, post.businessId)) {
      return json(res, 404, { ok: false, error: 'Post not found' });
    }
    try {
      const result = await sync.deleteBranchPost(parts[2]);
      return json(res, 200, { ok: true, result, state: store.publicState(post.businessId, user.id) });
    } catch (err) {
      return json(res, /not found/i.test(err.message) ? 404 : 500, { ok: false, error: err.message });
    }
  }

  if (url.pathname === '/api/config' && req.method === 'GET') {
    return json(res, 200, {
      configured: config.configured,
      autoSync: config.autoSync,
      pollSeconds: config.pollSeconds,
      redirectUri: config.redirectUri,
      graphVersion: config.graphVersion
    });
  }

  return json(res, 404, { error: 'Unknown API route' });
}

async function handler(req, res) {
  applySecurityHeaders(req, res);
  const url = new URL(req.url, 'http://localhost');

  // Meta webhook must stay public; it is verified by signature instead.
  if (url.pathname === '/webhook/facebook') {
    if (req.method === 'GET') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      if (mode === 'subscribe' && safeEqual(token, config.webhookVerifyToken)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(challenge || 'ok');
      }
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('forbidden');
    }

    if (req.method === 'POST') {
      // Always require Meta's HMAC signature; a missing header is not a pass.
      if (!config.appSecret) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('webhook not configured');
      }
      const raw = await readRaw(req).catch(() => Buffer.alloc(0));
      const signature = String(req.headers['x-hub-signature-256'] || '');
      const expected = `sha256=${crypto.createHmac('sha256', config.appSecret).update(raw).digest('hex')}`;
      if (!signature || !safeEqual(signature, expected)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('bad signature');
      }
      scheduleSync('webhook');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('EVENT_RECEIVED');
    }
  }

  if (url.pathname === '/health') {
    return json(res, 200, { ok: true, configured: config.configured, uptime: process.uptime() });
  }

  // ---- public auth endpoints ----
  if ((url.pathname === '/login' || url.pathname === '/login.html') && req.method === 'GET') {
    // A reset link must open even when someone is already signed in.
    if (currentUser(req) && !url.searchParams.get('reset')) return redirect(res, '/');
    return serveStatic(req, res, '/login.html');
  }

  // ---- download page (public, no sign-in needed) ----
  if ((url.pathname === '/download' || url.pathname === '/download/') && req.method === 'GET') {
    return serveStatic(req, res, '/download.html');
  }

  if (url.pathname === '/download/windows.bat' && req.method === 'GET') {
    const appUrl = baseUrl(req);
    const bat = [
      '@echo off',
      'setlocal',
      `set "URL=${appUrl}"`,
      'set "EDGE=%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe"',
      'if not exist "%EDGE%" set "EDGE=%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe"',
      'if exist "%EDGE%" (',
      '  start "" "%EDGE%" --app=%URL%',
      '  exit /b',
      ')',
      'set "CHROME=%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe"',
      'if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe"',
      'if not exist "%CHROME%" set "CHROME=%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe"',
      'if exist "%CHROME%" (',
      '  start "" "%CHROME%" --app=%URL%',
      '  exit /b',
      ')',
      'start "" %URL%',
      ''
    ].join('\r\n');

    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="HQ Marketing Manager.bat"',
      'Content-Length': Buffer.byteLength(bat),
      'Cache-Control': 'no-cache'
    });
    return res.end(bat);
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const lockMinutes = loginLocked(ip);
    if (lockMinutes) {
      return json(res, 429, { error: `Too many attempts. Try again in ${lockMinutes} min.` });
    }
    const body = await readJson(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');

    let user = store.authenticate(username, password);
    // The .env owner always works as a recovery login.
    if (!user && config.dashboardPassword
      && safeEqual(username.toLowerCase(), String(config.dashboardUser).toLowerCase())
      && safeEqual(password, config.dashboardPassword)) {
      user = store.ensureUser(config.dashboardUser, config.dashboardPassword);
    }
    // No login configured yet: open the local workspace.
    if (!user && !config.dashboardPassword && !store.users().length) {
      user = store.localUser();
    }
    if (!user) {
      recordLoginFail(ip);
      return json(res, 401, { error: 'Wrong username or password' });
    }

    loginFails.delete(ip);
    startSession(req, res, user);
    const biz = store.businessesFor(user.id)[0];
    store.log('Signed in', `${user.username} signed in`, 'login', biz ? biz.id : null, user.id);
    return json(res, 200, {
      ok: true,
      user: { id: user.id, username: user.username, name: user.name }
    });
  }

  if (url.pathname === '/api/forgot' && req.method === 'POST') {
    const ip = clientIp(req);
    const lockMinutes = loginLocked(ip);
    if (lockMinutes) {
      return json(res, 429, { error: `Too many attempts. Try again in ${lockMinutes} min.` });
    }
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return json(res, 400, { error: 'Enter the email on your account' });

    const created = store.createOtp(email);
    const owner = store.userByEmail(email);
    // Same answer for every email so accounts cannot be probed.
    const generic = {
      ok: true,
      message: 'If that email is registered, a 6-digit code is on its way. It expires in 10 minutes.'
    };
    if (!created || !owner) return json(res, 200, generic);
    if (created.throttled) {
      return json(res, 200, Object.assign({}, generic, {
        message: 'A code was sent moments ago — wait a minute before asking for another.'
      }));
    }

    const biz = store.businessesFor(owner.id)[0];
    store.log('Password reset requested', `${owner.username} requested a login code`, 'login', biz ? biz.id : null, owner.id);
    const sent = await sendMail(
      owner,
      'Your HQ Marketing Manager code',
      otpEmailHtml(owner, created.code, 10)
    );

    // The code is only echoed/logged on a loopback dev server with no mail
    // provider. On the public site it must never appear in logs or responses.
    const local = isLocalRequest(req);
    if (!sent && local) {
      console.log(`\n  Code for ${owner.username}: ${created.code}  (local dev, delivery: none)\n`);
    }
    return json(res, 200, Object.assign({}, generic, {
      emailed: Boolean(sent),
      provider: sent,
      providerMissing: !sent,
      devCode: sent || !local ? undefined : created.code
    }));
  }

  if (url.pathname === '/api/reset-otp' && req.method === 'POST') {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    try {
      const user = store.verifyOtp(email, body.code, body.password);
      dropUserSessions(user.id);
      const biz = store.businessesFor(user.id)[0];
      store.log('Password changed', `${user.username} signed in with an email code`, 'login', biz ? biz.id : null, user.id);
      return json(res, 200, { ok: true, username: user.username });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (url.pathname === '/api/reset' && req.method === 'POST') {
    const body = await readJson(req);
    try {
      const user = store.resetPassword(body.token, body.password);
      dropUserSessions(user.id);
      const biz = store.businessesFor(user.id)[0];
      store.log('Password changed', `${user.username} set a new password`, 'login', biz ? biz.id : null, user.id);
      return json(res, 200, { ok: true, username: user.username });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (url.pathname === '/api/register' && req.method === 'POST') {
    if (!config.allowSignup) {
      return json(res, 403, { error: 'Sign-up is disabled by the owner (ALLOW_SIGNUP=0)' });
    }
    const ip = clientIp(req);
    if (loginLocked(ip)) {
      return json(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
    }
    const body = await readJson(req);
    try {
      const user = store.createUser(body.username, body.password, body.name, body.email);
      const business = store.addBusiness(body.business || `${user.name}'s business`, user.id);
      store.log('Account created', `${user.username} started a workspace`, 'login', business.id, user.id);
      startSession(req, res, user);
      return json(res, 200, { ok: true, user: { id: user.id, username: user.username, name: user.name } });
    } catch (err) {
      recordLoginFail(ip);
      return json(res, 400, { error: err.message });
    }
  }

  if (url.pathname === '/api/logout' && req.method === 'POST') {
    const token = parseCookies(req)[SESSION_COOKIE];
    const leaving = currentUser(req);
    if (leaving) {
      const biz = store.businessesFor(leaving.id)[0];
      store.log('Signed out', `${leaving.username} signed out`, 'login', biz ? biz.id : null, leaving.id);
    }
    if (token) sessions.delete(token);
    clearSessionCookie(req, res);
    return json(res, 200, { ok: true });
  }

  // Static assets (logo, CSS, JS, manifest, service worker) are public: the
  // login screen needs them before anybody is signed in. Data stays behind
  // the API, which still requires a session.
  if (req.method === 'GET' && /\.(png|jpe?g|svg|ico|css|js|webmanifest|txt)$/i.test(url.pathname)) {
    if (serveStatic(req, res, url.pathname)) return;
  }

  const user = currentUser(req);
  if (!user) {
    if (url.pathname.startsWith('/api/')) {
      return json(res, 401, { error: 'Login required' });
    }
    return redirect(res, '/login');
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      return await handleApi(req, res, url, user);
    } catch (err) {
      return json(res, 500, { error: err.message });
    }
  }

  // "Connect a different Facebook account": Facebook reuses whoever is signed
  // in on facebook.com, so sign the browser out of Facebook first and then
  // start the normal OAuth flow. Existing page tokens keep working.
  if (url.pathname === '/auth/facebook/switch') {
    if (!config.configured) {
      return redirectError(res, 'Add META_APP_ID and META_APP_SECRET to .env first');
    }
    const business = store.resolveBusiness(url.searchParams.get('business') || '', user.id);
    const nextPath = `/auth/facebook?${business ? `business=${encodeURIComponent(business.id)}&` : ''}reauth=1`;
    const nextUrl = `${baseUrl(req)}${nextPath}`;
    const token = store.latestUserToken();
    // escape '<' so values can never close the inline <script> tag
    const scriptNext = jsJson(nextUrl);
    const fallbackUrl = token
      ? `https://www.facebook.com/logout.php?next=${encodeURIComponent(nextUrl)}&access_token=${encodeURIComponent(token)}`
      : nextUrl;
    const fallbackAttr = fallbackUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const buttonLabel = token ? 'Log out of Facebook &amp; continue' : 'Continue to Facebook login';
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Switch Facebook account — HQ Marketing Manager</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #f4f6fb; color: #14213d;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
  .box { background: #fff; border-radius: 16px; box-shadow: 0 10px 30px rgba(20,33,61,.12); padding: 28px 30px;
         max-width: 430px; width: 100%; text-align: center; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { color: #5b6785; font-size: 14px; line-height: 1.5; margin: 0 0 14px; }
  .hint { background: #fff7e6; border: 1px solid #f5d48a; border-radius: 10px; padding: 10px 12px; text-align: left;
          color: #6b4e00; font-size: 13px; }
  a { display: inline-block; background: #1a56db; color: #fff; text-decoration: none; font-weight: 700;
      padding: 12px 20px; border-radius: 10px; }
</style>
</head>
<body>
  <div class="box">
    <h1>Switching Facebook account…</h1>
    <p>Signing you out of Facebook in this browser so you can connect a different Facebook account.
       Your already connected pages stay connected.</p>
    <p class="hint"><b>Still seeing your old name on Facebook?</b> Make sure Facebook opens in Chrome/Safari
       (not the Facebook app). If it still uses the same account, open this dashboard in an
       <b>Incognito / Private tab</b> (Chrome: ⋮ → New Incognito tab) and connect there — that tab is not
       signed in to Facebook, so you can type the other account's email and password.</p>
    <a id="go" href="${fallbackAttr}">${buttonLabel}</a>
  </div>
<script>
  var NEXT = ${scriptNext};
  var FALLBACK = ${jsJson(fallbackUrl)};
  var APP_ID = ${jsJson(config.appId || '')};
  var VERSION = ${jsJson(config.graphVersion || 'v21.0')};
  var moved = false;
  function go(url) {
    if (moved) return;
    moved = true;
    location.replace(url || NEXT);
  }
  window.fbAsyncInit = function () {
    try {
      FB.init({ appId: APP_ID, cookie: true, xfbml: false, version: VERSION });
      FB.getLoginStatus(function (res) {
        if (res && res.status === 'connected') {
          // Official logout: ends the Facebook session in this browser.
          FB.logout(function () { go(NEXT); });
        } else {
          // Mobile browsers often hide the Facebook session from the SDK even
          // though facebook.com still remembers the account ("Continue as ...").
          // In that case use Facebook's own logout endpoint.
          go(FALLBACK);
        }
      }, true);
    } catch (e) {
      go(FALLBACK);
    }
  };
  setTimeout(function () { go(FALLBACK); }, 5000);
</script>
<script async defer crossorigin="anonymous" src="https://connect.facebook.net/en_US/sdk.js"></script>
<noscript><meta http-equiv="refresh" content="0;url=${fallbackAttr}" /></noscript>
</body>
</html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (url.pathname === '/auth/facebook') {
    if (!config.configured) {
      return redirectError(res, 'Add META_APP_ID and META_APP_SECRET to .env first');
    }
    let business = store.resolveBusiness(url.searchParams.get('business') || '', user.id);
    if (!business) {
      try {
        business = store.addBusiness('My business', user.id);
      } catch (err) {
        return redirectError(res, `Could not start a workspace: ${err.message}`);
      }
    }
    pruneOAuthStates();
    const state = crypto.randomBytes(16).toString('hex');
    oauthStates.set(state, {
      expiresAt: Date.now() + 10 * 60 * 1000,
      businessId: business.id,
      userId: user.id
    });
    const reauth = url.searchParams.get('reauth') === '1';
    return redirect(res, meta.loginUrl(redirectUri(req), state, { reauth }));
  }

  if (url.pathname === '/auth/facebook/callback') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const errorDescription = url.searchParams.get('error_description');

    if (errorDescription) return redirectError(res, errorDescription);
    const pending = oauthStates.get(state);
    if (!code || !pending || pending.expiresAt < Date.now()) {
      return redirectError(res, 'Login expired. Press Connect again.');
    }
    oauthStates.delete(state);

    const business = store.getBusiness(pending.businessId);
    if (!business || business.ownerId !== user.id) {
      return redirectError(res, 'Workspace not found. Sign in again.');
    }
    const businessId = business.id;

    try {
      const shortToken = await meta.exchangeCode(code, redirectUri(req));
      const { token, expiresIn } = await meta.longLivedToken(shortToken);
      store.saveUserToken(token, expiresIn);
      const pages = await meta.listPages(token);

      if (!pages.length) {
        return redirectError(res, 'No Facebook pages found for this login');
      }

      // Build every account first, then write the state file once. A login
      // with hundreds of pages stays fast instead of saving per account.
      const toUpsert = [];
      const toSubscribe = [];

      for (const page of pages) {
        toUpsert.push({
          platform: 'facebook',
          remoteId: page.id,
          name: page.name,
          username: page.name,
          accessToken: page.access_token,
          userAccessToken: token,
          tokenExpiresAt: 0,
          role: 'branch'
        });
        toSubscribe.push({ id: page.id, token: page.access_token });

        const ig = page.instagram_business_account;
        if (ig) {
          toUpsert.push({
            platform: 'instagram',
            remoteId: ig.id,
            name: ig.name || ig.username || `Instagram ${ig.id}`,
            username: ig.username || '',
            accessToken: page.access_token,
            userAccessToken: token,
            tokenExpiresAt: 0,
            role: 'branch'
          });
        }
      }

      const { added, updated } = store.upsertAccounts(toUpsert, businessId);

      // Webhook subscription runs in the background, a few pages at a time, so
      // a large page list never slows the login or floods Meta.
      sync.pool(toSubscribe, 4, async (p) => {
        try { await meta.subscribePage(p.id, p.token); } catch (e) { /* polling still works */ }
      }).catch(() => {});

      // Do NOT promote anyone automatically: every new account starts as a
      // normal member account. The owner picks the head account in the dashboard.
      store.log(
        'Accounts connected',
        `${pages.length} page(s) authorised — ${added} new account(s) added as member${updated ? `, ${updated} refreshed` : ''}`,
        'account',
        businessId
      );

      const s = store.load();
      const inBusiness = s.accounts.filter((a) => a.businessId === businessId);
      const missingHq = ['instagram', 'facebook'].filter(
        (platform) => !inBusiness.some((a) => a.platform === platform && a.role === 'hq' && a.status === 'connected')
      );
      if (missingHq.length) {
        store.log(
          'HQ main needed',
          `Pick one account as HQ main for ${missingHq.join(' + ')} before posts can fan out`,
          'account',
          businessId
        );
      }

      // New accounts are marked "baseline pending"; when one is made a head,
      // the first sync remembers its current posts. No need to fetch history
      // for hundreds of member accounts at connect time.
      const same = added === 0 && updated > 0 ? '&same=1' : '';
      return redirect(res, `/?connected=${added}&business=${encodeURIComponent(businessId)}${same}`);
    } catch (err) {
      return redirectError(res, `Connection failed: ${err.message}`);
    }
  }

  if (req.method === 'GET' && serveStatic(req, res, url.pathname)) return;

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

/* ---------------- boot ---------------- */

if (typeof fetch !== 'function') {
  console.error('\nThis server needs Node.js 18 or newer (global fetch is missing).');
  console.error('Install the LTS version from https://nodejs.org and run again.\n');
  process.exit(1);
}

async function boot() {
  // Load saved state (local file or Supabase) before accepting any request.
  try {
    await store.init();
  } catch (err) {
    console.error('[store] startup failed:', err.message);
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      console.error('[server]', err);
      if (!res.headersSent) json(res, 500, { error: err.message });
      else res.end();
    });
  });

  server.listen(config.port, () => {
    console.log('');
    console.log('  HQ Marketing Manager');
    console.log(`  Dashboard : http://localhost:${config.port}`);
    console.log(`  OAuth redirect to whitelist: ${config.redirectUri || `http://localhost:${config.port}/auth/facebook/callback`}`);
    console.log(`  Meta app  : ${config.configured ? 'configured' : 'NOT configured (.env)'}`);
    console.log(`  Auto-sync : ${config.autoSync && config.configured ? `every ${config.pollSeconds}s` : 'off until configured'}`);
    console.log(`  State     : ${remoteStore.enabled() ? 'Supabase (remote, cached in DATA_DIR)' : 'local data/state.json'}`);
    console.log('');

    if (config.autoSync && config.configured) {
      setTimeout(() => {
        sync.runSync().catch((err) => console.error('[startup sync]', err.message));
      }, 8000);

      setInterval(() => {
        sync.runSync().catch((err) => console.error('[poll]', err.message));
      }, config.pollSeconds * 1000);
    }
  });

  // Flush any pending remote state write before the host stops the process.
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await store.flush();
    } catch (e) {
      console.error('[store] flush failed:', e.message);
    }
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

boot();
