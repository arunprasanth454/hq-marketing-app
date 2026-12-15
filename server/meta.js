'use strict';

const config = require('./config');

const BASE = 'https://graph.facebook.com';
const VERSION = config.graphVersion || 'v21.0';
const SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_metadata',
  'instagram_basic',
  'instagram_content_publish',
  'instagram_manage_contents',
  'business_management'
];

class MetaError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'MetaError';
    this.detail = detail || null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function graph(pathname, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const params = Object.assign({}, opts.params);
  if (opts.token) params.access_token = opts.token;

  const url = new URL(`${BASE}/${VERSION}/${String(pathname).replace(/^\/+/, '')}`);
  const init = { method };

  if (method === 'GET' || method === 'DELETE') {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
  } else {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(params);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new MetaError(`Network error: ${err.message}`);
  }

  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }

  if (!res.ok || data.error) {
    const detail = data.error || null;
    const message = detail
      ? `${detail.message}${detail.code ? ` (code ${detail.code})` : ''}`
      : `Graph API HTTP ${res.status}`;
    throw new MetaError(message, detail);
  }

  return data;
}

/* ---------------- OAuth ---------------- */

function loginUrl(redirectUri, state, options = {}) {
  const url = new URL(`https://www.facebook.com/${VERSION}/dialog/oauth`);
  url.searchParams.set('client_id', config.appId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('scope', SCOPES.join(','));
  url.searchParams.set('response_type', 'code');
  // Used by "Connect a different account": forces Facebook to ask for a
  // password again instead of silently re-using whoever is signed in.
  if (options.reauth) url.searchParams.set('auth_type', 'reauthenticate');
  return url.toString();
}

async function exchangeCode(code, redirectUri) {
  const data = await graph('oauth/access_token', {
    params: {
      client_id: config.appId,
      client_secret: config.appSecret,
      redirect_uri: redirectUri,
      code
    }
  });
  return data.access_token;
}

async function longLivedToken(shortToken) {
  const data = await graph('oauth/access_token', {
    params: {
      grant_type: 'fb_exchange_token',
      client_id: config.appId,
      client_secret: config.appSecret,
      fb_exchange_token: shortToken
    }
  });
  return { token: data.access_token, expiresIn: Number(data.expires_in || 0) };
}

async function listPages(userToken) {
  const pages = [];
  let url = `${BASE}/${VERSION}/me/accounts?fields=${encodeURIComponent(
    'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}'
  )}&limit=100&access_token=${encodeURIComponent(userToken)}`;

  // Follow Meta's paging cursor so an owner with 100+ pages still gets every one.
  for (let guard = 0; guard < 60 && url; guard += 1) {
    let res;
    try {
      res = await fetch(url);
    } catch (err) {
      throw new MetaError(`Network error: ${err.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const message = data.error
        ? `${data.error.message}${data.error.code ? ` (code ${data.error.code})` : ''}`
        : `Graph API HTTP ${res.status}`;
      throw new MetaError(message, data.error || null);
    }
    pages.push(...(data.data || []));
    url = data.paging && data.paging.next ? data.paging.next : '';
  }
  return pages;
}

/** Ask Meta to push feed events for this page to our webhook (best effort). */
async function subscribePage(pageId, pageToken) {
  return graph(`${pageId}/subscribed_apps`, {
    method: 'POST',
    params: { subscribed_fields: 'feed' },
    token: pageToken
  });
}

/* ---------------- reading recent posts ---------------- */

async function igRecentMedia(igId, token) {
  const data = await graph(`${igId}/media`, {
    params: {
      fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp',
      limit: 25
    },
    token
  });
  return data.data || [];
}

async function fbRecentPosts(pageId, token) {
  const data = await graph(`${pageId}/posts`, {
    params: {
      fields: 'id,message,created_time,permalink_url,full_picture,attachments{media_type,type}',
      limit: 25
    },
    token
  });
  return data.data || [];
}

/* ---------------- publishing ---------------- */

async function igPublish(igId, token, item) {
  const caption = (item.caption || '').slice(0, 2200);
  const params = { caption };

  if (item.videoUrl) {
    params.media_type = 'REELS';
    params.video_url = item.videoUrl;
    params.share_to_feed = true;
  } else if (item.imageUrl) {
    params.image_url = item.imageUrl;
  } else {
    throw new MetaError('Source post has no usable media URL');
  }

  const container = await graph(`${igId}/media`, { method: 'POST', params, token });
  if (!container.id) throw new MetaError('Instagram did not return a container id');

  if (item.videoUrl) {
    let finished = false;
    for (let i = 0; i < 20; i += 1) {
      await sleep(4000);
      const status = await graph(container.id, {
        params: { fields: 'status_code,status' },
        token
      });
      if (status.status_code === 'FINISHED') { finished = true; break; }
      if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') {
        throw new MetaError(status.status || 'Instagram could not process the video');
      }
    }
    if (!finished) throw new MetaError('Instagram video processing timed out');
  }

  const published = await graph(`${igId}/media_publish`, {
    method: 'POST',
    params: { creation_id: container.id },
    token
  });
  return published.id;
}

async function fbPublish(pageId, token, item) {
  if (item.imageUrl) {
    const res = await graph(`${pageId}/photos`, {
      method: 'POST',
      params: { url: item.imageUrl, message: item.caption || '', published: 'true' },
      token
    });
    return res.post_id || res.id;
  }

  const res = await graph(`${pageId}/feed`, {
    method: 'POST',
    params: { message: item.caption || '' },
    token
  });
  return res.id;
}

async function deletePost(remoteId, token) {
  return graph(remoteId, { method: 'DELETE', token });
}

module.exports = {
  MetaError,
  graph,
  loginUrl,
  exchangeCode,
  longLivedToken,
  listPages,
  subscribePage,
  igRecentMedia,
  fbRecentPosts,
  igPublish,
  fbPublish,
  deletePost,
  sleep
};
