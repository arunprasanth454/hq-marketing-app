'use strict';

const config = require('./config');
const store = require('./store');
const meta = require('./meta');

const sleep = meta.sleep;
let running = false;

// How many accounts receive copies at the same time. 5 keeps a 1000-account
// fan-out to minutes instead of hours without tripping Meta rate limits.
const CONCURRENCY = Math.max(1, Math.min(20, Number(config.publishConcurrency) || 5));

/** Runs worker(item) over the list with at most `limit` calls in flight. */
async function pool(list, limit, worker) {
  let index = 0;
  const size = Math.min(Math.max(1, limit), list.length);
  const runners = Array.from({ length: size }, async () => {
    while (index < list.length) {
      const current = index;
      index += 1;
      await worker(list[current], current);
    }
  });
  await Promise.all(runners);
}

const RETRY_CODES = new Set([1, 2, 4, 17, 32, 341, 613, 80000, 80001]);

function isTransient(err) {
  if (!err) return false;
  const detail = err.detail || {};
  if (detail.code && RETRY_CODES.has(Number(detail.code))) return true;
  if (detail.is_transient === true) return true;
  return /network error|timed? ?out|econn|socket|rate limit|too many calls|temporarily|try again/i.test(err.message || '');
}

/** Retries temporary Meta / network failures with a growing pause. */
async function withRetry(fn, tries = 3) {
  let last;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (attempt === tries || !isTransient(err)) throw err;
      await sleep(1200 * attempt * attempt);
    }
  }
  throw last;
}

/* ---------------- normalisers ---------------- */

function igItem(m) {
  const isVideo = m.media_type === 'VIDEO' || m.media_type === 'REELS';
  const mediaUrl = m.media_url || '';
  return {
    remoteId: m.id,
    caption: m.caption || '',
    createdAt: m.timestamp || new Date().toISOString(),
    mediaType: m.media_type || 'IMAGE',
    imageUrl: isVideo ? '' : mediaUrl,
    videoUrl: isVideo ? mediaUrl : '',
    thumb: isVideo ? m.thumbnail_url || '' : mediaUrl,
    permalink: m.permalink || ''
  };
}

function fbItem(p) {
  const image = p.full_picture || '';
  return {
    remoteId: p.id,
    caption: p.message || '',
    createdAt: p.created_time || new Date().toISOString(),
    mediaType: image ? 'IMAGE' : 'TEXT',
    imageUrl: image,
    videoUrl: '',
    thumb: image,
    permalink: p.permalink_url || ''
  };
}

async function listRecent(account) {
  const raw = account.platform === 'instagram'
    ? await meta.igRecentMedia(account.remoteId, account.accessToken)
    : await meta.fbRecentPosts(account.remoteId, account.accessToken);
  return raw.map(account.platform === 'instagram' ? igItem : fbItem);
}

/* ---------------- basis ---------------- */

/** Remember current posts so a newly connected account does not re-post history. */
async function baseline(account) {
  try {
    const items = await listRecent(account);
    store.markSeen(account.id, items.map((i) => i.remoteId));
    return items.length;
  } catch (err) {
    return 0;
  }
}

/* ---------------- publishing ---------------- */

async function publishTo(account, item) {
  if (account.platform === 'instagram') {
    if (item.mediaType === 'CAROUSEL_ALBUM') throw new Error('Carousel posts are not supported yet');
    if (!item.imageUrl && !item.videoUrl) throw new Error('Source post has no image or video');
    return meta.igPublish(account.remoteId, account.accessToken, item);
  }
  return meta.fbPublish(account.remoteId, account.accessToken, item);
}

/* ---------------- sync ---------------- */

/** Syncs one business workspace. Accounts of other businesses are never touched. */
async function syncBusiness(businessId, opts = {}) {
  const summary = { campaigns: 0, delivered: 0, failed: 0, branchPosts: 0 };
  let lastSave = 0;

  // With a large fleet, writing the whole state file after every single copy
  // would be slow; throttle to one write per ~1.2 s (plus forced saves).
  const persist = (force) => {
    if (force || Date.now() - lastSave > 1200) {
      store.save();
      lastSave = Date.now();
    }
  };

  const s = store.load();
  const accounts = s.accounts.filter((a) => a.businessId === businessId);
  const hq = accounts.filter((a) => a.role === 'hq' && a.status === 'connected');

  for (const account of hq) {
    let items;
    try {
      items = await listRecent(account);
    } catch (err) {
      store.badToken(account, err.message);
      continue;
    }

    const seen = store.seenIds(account.id);
    // Accounts connected before this flag existed already have seen posts.
    const baselineDone = account.baselineDone !== undefined ? account.baselineDone : seen.size > 0;
    if (!baselineDone) {
      // First sync after an account becomes a head: remember its current posts
      // so old content is never copied to the member accounts.
      store.markSeenMany([{ accountId: account.id, ids: items.map((i) => i.remoteId) }]);
      account.baselineDone = true;
      account.lastSyncAt = Date.now();
      persist(true);
      continue;
    }
    if (account.baselineDone !== true) account.baselineDone = true;

    // Not marked as seen until the fan-out finishes, so a restart in the middle
    // of a big fan-out picks up where it stopped instead of losing the copies.
    const fresh = items.filter((item) => !seen.has(item.remoteId)).reverse();

    for (const item of fresh) {
      // Every other connected account on this platform gets a copy — including
      // other head accounts. Only the source account is excluded.
      const targets = accounts.filter(
        (b) => b.platform === account.platform && b.id !== account.id && b.status === 'connected'
      );

      // No member accounts for this platform: nothing to copy, so do not
      // clutter the dashboard with an empty campaign. The post still appears
      // under "Main account posts".
      if (!targets.length) {
        store.log(
          'HQ post detected',
          `"${(item.caption || item.remoteId).slice(0, 48)}" — no member accounts connected, nothing to copy`,
          'sync',
          businessId
        );
        store.markSeen(account.id, [item.remoteId]);
        continue;
      }

      // Resume an interrupted fan-out for the same source post instead of
      // creating a second campaign and duplicate copies.
      let campaign = s.campaigns.find(
        (c) => c.businessId === businessId
          && c.sourceAccountId === account.id
          && c.source && c.source.remoteId === item.remoteId
      );
      if (!campaign) {
        campaign = {
          id: store.uid('cmp'),
          businessId,
          sourceAccountId: account.id,
          source: item,
          detectedAt: Date.now(),
          deliveries: []
        };
        s.campaigns.unshift(campaign);
        summary.campaigns += 1;
        persist(true);
      }

      const already = new Map((campaign.deliveries || []).map((d) => [d.accountId, d.status]));
      const pending = targets.filter((t) => already.get(t.id) !== 'live');
      const record = (entry) => {
        const existing = campaign.deliveries.find((d) => d.accountId === entry.accountId);
        if (existing) Object.assign(existing, entry, { error: entry.error || undefined });
        else campaign.deliveries.push(entry);
      };

      if (pending.length) {
        await pool(pending, CONCURRENCY, async (target) => {
          try {
            const remoteId = await withRetry(() => publishTo(target, item));
            record({
              accountId: target.id,
              status: 'live',
              remotePostId: remoteId,
              error: undefined,
              at: Date.now()
            });
            summary.delivered += 1;
          } catch (err) {
            record({
              accountId: target.id,
              status: 'failed',
              error: err.message,
              at: Date.now()
            });
            summary.failed += 1;
          }
          persist(false);
        });
      }

      persist(true);
      store.markSeen(account.id, [item.remoteId]);
      store.log(
        'HQ post detected',
        `"${(item.caption || item.remoteId).slice(0, 48)}" → ${targets.length} member account(s)`,
        'sync',
        businessId
      );
    }

    account.lastSyncAt = Date.now();
    persist(true);
  }

  s.meta[businessId] = s.meta[businessId] || { lastSyncAt: 0, lastBranchRefreshAt: 0 };
  const refreshDue =
    Date.now() - (s.meta[businessId].lastBranchRefreshAt || 0) > config.branchRefreshMinutes * 60000;

  if (opts.full || refreshDue) {
    const connected = accounts.filter((a) => a.status === 'connected');
    summary.branchPosts = await refreshBranchPosts(businessId, connected);
    s.meta[businessId].lastBranchRefreshAt = Date.now();
  }

  s.meta[businessId].lastSyncAt = Date.now();
  store.save();

  store.log(
    'Sync finished',
    `${summary.campaigns} new HQ post(s) · ${summary.delivered} delivered · ${summary.failed} failed`,
    'sync',
    businessId
  );

  return summary;
}

/**
 * Runs a sync. Pass opts.businessId for one workspace (used by the dashboard
 * button); the background poller omits it and every business is synced.
 */
async function runSync(opts = {}) {
  if (running) return { skipped: true, reason: 'sync already running' };
  running = true;

  try {
    if (opts.businessId) return await syncBusiness(opts.businessId, opts);

    const results = {};
    for (const business of store.businesses()) {
      try {
        results[business.id] = await syncBusiness(business.id, opts);
      } catch (err) {
        results[business.id] = { error: err.message };
      }
    }
    return { businesses: results };
  } finally {
    running = false;
  }
}

async function refreshBranchPosts(businessId, accounts) {
  const s = store.load();
  const delivered = new Set();
  for (const campaign of s.campaigns) {
    if (campaign.businessId !== businessId) continue;
    for (const d of campaign.deliveries || []) {
      if (d.remotePostId) delivered.add(d.remotePostId);
    }
  }

  const known = new Set(s.posts.map((p) => `${p.accountId}|${p.remoteId}`));

  let added = 0;
  await pool(accounts, CONCURRENCY, async (account) => {
    try {
      const items = await listRecent(account);
      for (const item of items) {
        if (delivered.has(item.remoteId)) continue;
        const key = `${account.id}|${item.remoteId}`;
        const existing = s.posts.find((p) => p.accountId === account.id && p.remoteId === item.remoteId);
        if (existing) {
          // Keep the flag in sync if the account was promoted to HQ later.
          existing.isHq = account.role === 'hq';
          known.add(key);
          continue;
        }
        if (known.has(key)) continue;
        known.add(key);
        s.posts.push({
          id: store.uid('post'),
          businessId,
          accountId: account.id,
          remoteId: item.remoteId,
          caption: item.caption,
          mediaType: item.mediaType,
          thumb: item.thumb,
          imageUrl: item.imageUrl,
          createdAt: item.createdAt,
          permalink: item.permalink,
          isHq: account.role === 'hq',
          status: 'live'
        });
        added += 1;
      }
    } catch (err) {
      store.badToken(account, err.message);
    }
    await sleep(120);
  });

  store.save();
  return added;
}

/* ---------------- deletions ---------------- */

/**
 * Deletes a post with the best token for the account. Instagram uses the page
 * owner's user token; if Meta rejects it (for example after that Facebook
 * account signed out), fall back to the page token.
 */
async function deleteWithFallback(account, remoteId) {
  const primary = store.deleteTokenFor(account);
  try {
    return await meta.deletePost(remoteId, primary);
  } catch (err) {
    if (primary && account.accessToken && primary !== account.accessToken) {
      return meta.deletePost(remoteId, account.accessToken);
    }
    throw err;
  }
}

async function deleteCampaign(id) {
  const s = store.load();
  const campaign = s.campaigns.find((c) => c.id === id);
  if (!campaign) throw new Error('Campaign not found');

  let removed = 0;
  let failed = 0;

  const live = (campaign.deliveries || []).filter((d) => d.status === 'live' && d.remotePostId);
  await pool(live, 3, async (d) => {
    const account = s.accounts.find((a) => a.id === d.accountId);
    if (!account) {
      d.status = 'failed';
      d.error = 'Account disconnected';
      failed += 1;
      return;
    }
    try {
      await withRetry(() => deleteWithFallback(account, d.remotePostId));
      d.status = 'removed';
      removed += 1;
    } catch (err) {
      d.error = err.message;
      failed += 1;
    }
  });

  campaign.deletedAt = Date.now();
  store.save();
  store.log(
    'Member copies removed',
    `${removed} deleted${failed ? `, ${failed} failed` : ''} — main post is untouched`,
    'delete',
    campaign.businessId
  );
  return { removed, failed };
}

async function deleteBranchPost(id) {
  const s = store.load();
  const post = s.posts.find((p) => p.id === id);
  if (!post) throw new Error('Post not found');
  if (post.status === 'removed') return { removed: 0 };

  const account = s.accounts.find((a) => a.id === post.accountId);
  if (!account) throw new Error('Account is no longer connected');

  await withRetry(() => deleteWithFallback(account, post.remoteId));
  post.status = 'removed';
  post.removedAt = Date.now();
  store.save();
  store.log('Member post removed', `${account.name}: "${(post.caption || '').slice(0, 40)}"`, 'delete', post.businessId);
  return { removed: 1 };
}

module.exports = {
  runSync,
  baseline,
  pool,
  deleteCampaign,
  deleteBranchPost,
  refreshBranchPosts
};
