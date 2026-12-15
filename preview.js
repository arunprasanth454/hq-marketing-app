/* Preview data — shown only when the local server is not running.
   Once `node server/server.js` is up, real data replaces this. */

(function () {
  const now = Date.now();
  const min = (n) => now - n * 60000;

  window.PREVIEW_STATE = {
    preview: true,
    configured: false,
    autoSync: false,
    pollSeconds: 120,
    redirectUri: '',
    accounts: [
      { id: 'acc_hq_ig', platform: 'instagram', name: 'Natural Official', username: 'natural.official', role: 'hq', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 12), lastSyncAt: min(4) },
      { id: 'acc_hq_fb', platform: 'facebook', name: 'Natural Official', username: 'Natural Official', role: 'hq', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 12), lastSyncAt: min(4) },
      { id: 'acc_cbe', platform: 'instagram', name: 'Natural Coimbatore', username: 'natural.coimbatore', role: 'branch', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 9), lastSyncAt: min(4) },
      { id: 'acc_chn', platform: 'instagram', name: 'Natural Anna Nagar', username: 'natural.annanagar', role: 'branch', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 8), lastSyncAt: min(4) },
      { id: 'acc_mdu', platform: 'instagram', name: 'Natural Madurai', username: 'natural.madurai', role: 'branch', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 7), lastSyncAt: min(4) },
      { id: 'acc_slm', platform: 'instagram', name: 'Natural Salem', username: 'natural.salem', role: 'branch', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 6), lastSyncAt: min(4) },
      { id: 'acc_blr', platform: 'instagram', name: 'Natural Whitefield', username: 'natural.whitefield', role: 'branch', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 5), lastSyncAt: min(4) },
      { id: 'acc_cbe_fb', platform: 'facebook', name: 'Natural Coimbatore', username: 'Natural Coimbatore', role: 'branch', status: 'connected', tokenDays: null, connectedAt: min(60 * 24 * 9), lastSyncAt: min(4) }
    ],

    campaigns: [
      {
        id: 'cmp_preview_1',
        sourceAccountId: 'acc_hq_ig',
        source: {
          remoteId: '1789000001',
          caption: 'Winter collection is live ❄️ Soft knitwear, warm colours, all new. Visit your nearest Natural store.',
          mediaType: 'IMAGE',
          imageUrl: '',
          videoUrl: '',
          thumb: '',
          permalink: 'https://instagram.com/p/example',
          createdAt: new Date(min(130)).toISOString()
        },
        detectedAt: min(128),
        deliveries: [
          { accountId: 'acc_cbe', status: 'live', remotePostId: '1789010001', at: min(127) },
          { accountId: 'acc_chn', status: 'live', remotePostId: '1789010002', at: min(126) },
          { accountId: 'acc_mdu', status: 'live', remotePostId: '1789010003', at: min(126) },
          { accountId: 'acc_slm', status: 'failed', error: 'Instagram rate limit reached, retry later', at: min(125) },
          { accountId: 'acc_blr', status: 'live', remotePostId: '1789010004', at: min(125) }
        ]
      },
      {
        id: 'cmp_preview_0',
        sourceAccountId: 'acc_hq_fb',
        source: {
          remoteId: '900002',
          caption: 'Store timings this weekend: 10am – 9pm. See you there!',
          mediaType: 'TEXT',
          imageUrl: '',
          videoUrl: '',
          thumb: '',
          permalink: 'https://facebook.com/example',
          createdAt: new Date(min(60 * 26)).toISOString()
        },
        detectedAt: min(60 * 26 - 1),
        deliveries: [
          { accountId: 'acc_cbe_fb', status: 'live', remotePostId: '900002_1', at: min(60 * 26 - 2) }
        ]
      }
    ],

    posts: [
      {
        id: 'post_preview_1',
        accountId: 'acc_cbe',
        remoteId: '1789020001',
        caption: 'Weekend styling session at our store ✨ Come try the new collection.',
        mediaType: 'IMAGE',
        thumb: '',
        imageUrl: '',
        permalink: 'https://instagram.com/p/example2',
        createdAt: new Date(min(300)).toISOString(),
        status: 'live'
      },
      {
        id: 'post_preview_2',
        accountId: 'acc_mdu',
        remoteId: '1789020002',
        caption: 'Our store family ❤️ Thank you for the love this month.',
        mediaType: 'IMAGE',
        thumb: '',
        imageUrl: '',
        permalink: 'https://instagram.com/p/example3',
        createdAt: new Date(min(60 * 20)).toISOString(),
        status: 'live'
      },
      {
        id: 'post_preview_3',
        accountId: 'acc_slm',
        remoteId: '1789020003',
        caption: 'Stock clearance sale – extra 40% off today only!',
        mediaType: 'IMAGE',
        thumb: '',
        imageUrl: '',
        permalink: 'https://instagram.com/p/example4',
        createdAt: new Date(min(60 * 8)).toISOString(),
        status: 'removed',
        removedAt: min(60 * 7)
      }
    ],

    log: [
      { id: 'l1', ts: min(4), action: 'Sync finished', detail: '1 new HQ post · 4 delivered · 1 failed', kind: 'sync' },
      { id: 'l2', ts: min(4), action: 'HQ post detected', detail: '"Winter collection is live ❄️" → 5 member accounts', kind: 'sync' },
      { id: 'l3', ts: min(60 * 7), action: 'Branch post removed', detail: 'Natural Salem: "Stock clearance sale – extra 40% off"', kind: 'delete' },
      { id: 'l4', ts: min(60 * 9), action: 'Accounts connected', detail: '8 page(s) authorised — 8 new account(s) added', kind: 'account' },
      { id: 'l5', ts: min(60 * 24), action: 'HQ main set', detail: 'Natural Official is now the main account for instagram', kind: 'account' }
    ],

    meta: { lastSyncAt: min(4), lastBranchRefreshAt: min(4) }
  };
})();
