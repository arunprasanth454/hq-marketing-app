'use strict';

// Optional remote state persistence through Supabase's REST API (PostgREST).
// Used on free hosts whose disk is wiped on every restart (Render free, etc.).
// The whole state document is stored as one JSONB row; no npm packages needed.

const config = require('./config');

function enabled() {
  return Boolean(config.supabaseUrl && config.supabaseKey);
}

function tableUrl() {
  return `${config.supabaseUrl}/rest/v1/${config.stateTable}`;
}

function headers(extra) {
  return Object.assign({
    apikey: config.supabaseKey,
    Authorization: `Bearer ${config.supabaseKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }, extra || {});
}

async function errorText(res) {
  try {
    return (await res.text()).slice(0, 300);
  } catch (e) {
    return '';
  }
}

/** Reads the saved state document. Returns null when no row exists yet. */
async function pull() {
  if (!enabled()) return null;
  const url = `${tableUrl()}?id=eq.${encodeURIComponent(config.stateId)}&select=data`;
  const res = await fetch(url, { headers: headers() });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${await errorText(res)}`.trim());
  }
  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.length) return null;
  const data = rows[0] && rows[0].data;
  return data && typeof data === 'object' ? data : null;
}

/** Creates or replaces the saved state document. */
async function push(data) {
  if (!enabled()) return false;
  const res = await fetch(tableUrl(), {
    method: 'POST',
    headers: headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify({ id: config.stateId, data, updated_at: new Date().toISOString() })
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${await errorText(res)}`.trim());
  }
  return true;
}

module.exports = { enabled, pull, push };
