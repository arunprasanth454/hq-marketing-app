'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');

function loadEnv() {
  if (!fs.existsSync(ENV_FILE)) return;
  const text = fs.readFileSync(ENV_FILE, 'utf8').replace(/^\uFEFF/, '');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnv();

const DATA_DIR = process.env.DATA_DIR ? path.resolve(ROOT, process.env.DATA_DIR) : path.join(ROOT, 'data');

const config = {
  root: ROOT,
  dataDir: DATA_DIR,
  dataFile: path.join(DATA_DIR, 'state.json'),

  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  dashboardPassword: process.env.DASHBOARD_PASSWORD || '',
  dashboardUser: process.env.DASHBOARD_USER || 'hq',

  appId: process.env.META_APP_ID || '',
  appSecret: process.env.META_APP_SECRET || '',
  graphVersion: process.env.GRAPH_VERSION || 'v27.0',
  redirectUri: process.env.META_REDIRECT_URI || '',
  webhookVerifyToken: process.env.WEBHOOK_VERIFY_TOKEN || 'hq-marketing-manager',

  pollSeconds: Math.max(30, Number(process.env.POLL_SECONDS || 120)),
  branchRefreshMinutes: Math.max(5, Number(process.env.BRANCH_REFRESH_MINUTES || 10)),
  // How many accounts receive a copy at the same time (1–20, default 5).
  publishConcurrency: Math.max(1, Math.min(20, Number(process.env.PUBLISH_CONCURRENCY || 5))),
  autoSync: process.env.AUTO_SYNC !== '0',
  allowSignup: process.env.ALLOW_SIGNUP !== '0',

  // Optional email delivery for login codes (Brevo or Resend, no dependencies).
  brevoApiKey: process.env.BREVO_API_KEY || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  mailFrom: process.env.MAIL_FROM || '',

  // Optional remote state store (Supabase REST) for hosts without a disk.
  // Blank = keep state only in DATA_DIR/state.json.
  supabaseUrl: (process.env.SUPABASE_URL || '').replace(/\/+$/, ''),
  supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '',
  stateTable: /^[A-Za-z_][A-Za-z0-9_]*$/.test(process.env.SUPABASE_STATE_TABLE || '')
    ? (process.env.SUPABASE_STATE_TABLE || 'hq_state')
    : 'hq_state',
  stateId: process.env.SUPABASE_STATE_ID || 'default'
};

config.configured = Boolean(config.appId && config.appSecret);

module.exports = config;
