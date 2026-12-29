import indexHtml from '../public/index.html';
import openHtml from '../public/open.html';

const SW_JS = `self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json(); } catch {}
  const title = data.title || 'Dealbuster Admin';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || '',
    tag: 'dealbuster-sync',
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow('/'));
});`;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

// ── Amazon Associates Tracking IDs ──────────────────────────────────────────
// dbiwb-21: Website (dealbuster.in)
// tgamzn-21: Telegram Channel (@dealbusterindia)
// dbiap-21: Mobile App (Play Store / Android)
const TAG_WEB = 'dbiwb-21';
const TAG_TG = 'tgamzn-21';
const TAG_APP = 'dbiap-21';

function getWebTag(env) {
  if (env?.WEB_PARTNER_TAG) return env.WEB_PARTNER_TAG;
  if (env?.PA_PARTNER_TAG && env.PA_PARTNER_TAG !== 'dealbuster002-21') return env.PA_PARTNER_TAG;
  return TAG_WEB;
}

function getTgTag(env) {
  if (env?.TG_PARTNER_TAG) return env.TG_PARTNER_TAG;
  return TAG_TG;
}

function getAppTag(env) {
  if (env?.APP_PARTNER_TAG) return env.APP_PARTNER_TAG;
  return TAG_APP;
}

// ── OAuth token ───────────────────────────────────────────────────────────────

const tokenCache = new Map();

async function getAccessToken(clientId, clientSecret) {
  const cached = tokenCache.get(clientId);
  if (cached && Date.now() < cached.expiry) return cached.token;
  const resp = await fetchWithTimeout('https://api.amazon.com/auth/o2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=client_credentials&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&scope=creatorsapi%3A%3Adefault`,
  });
  const data = await resp.json();
  if (!resp.ok || !data.access_token) throw new Error(data.error_description || data.error || 'Token fetch failed');
  tokenCache.set(clientId, {
    token: data.access_token,
    expiry: Date.now() + (data.expires_in - 60) * 1000,
  });
  return data.access_token;
}

// ── Creators API search ───────────────────────────────────────────────────────

async function handleSearch(query, env) {
  let token;
  try { token = await getAccessToken(env.PA_ACCESS_KEY, env.PA_SECRET_KEY); }
  catch (e) { return json({ error: `Auth failed: ${e.message}` }, 502); }

  let resp;
  try {
    resp = await Promise.race([
      fetch('https://creatorsapi.amazon/catalog/v1/searchItems', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'x-marketplace': 'www.amazon.in' },
        body: JSON.stringify({
          keywords: query, resources: ['images.primary.large','itemInfo.title','offersV2.listings.price','offersV2.listings.dealDetails'],
          partnerTag: env.PA_PARTNER_TAG, partnerType: 'Associates', marketplace: 'www.amazon.in', itemCount: 10,
        }),
      }),
      new Promise((_, r) => setTimeout(() => r(new Error('Search timeout')), 20000)),
    ]);
  } catch (e) { return json({ error: e.message }, 504); }

  const rawText = await resp.text();
  let data;
  try { data = JSON.parse(rawText); } catch { return json({ error: 'Invalid response from Amazon', raw: rawText.slice(0,500) }, 502); }
  if (!resp.ok) return json({ error: data.errors?.[0]?.message || data.message || 'Search failed', raw: rawText.slice(0,500), status: resp.status }, 502);

  const items = (data.searchResult?.items || []).map(item => {
    const listing = item.offersV2?.listings?.[0];
    const { amount: rawPrice, mrp: rawMrp } = extractCreatorsPrice(listing);
    const price = rawPrice || 0;
    const mrp = rawMrp && rawMrp >= price ? rawMrp : price;
    const disc = price && mrp && mrp > price ? Math.round((1 - price / mrp) * 100) : 0;
    return {
      asin: item.asin, title: decodeHtmlEntities(item.itemInfo?.title?.displayValue || ''),
      image: item.images?.primary?.large?.url || '',
      price: price ? `₹${Math.round(price)}` : '', mrp: mrp ? `₹${Math.round(mrp)}` : '',
      disc: disc ? `-${disc}%` : '0%', link: `https://www.amazon.in/dp/${item.asin}?tag=${env.PA_PARTNER_TAG}`,
    };
  });
  return json({ items });
}

// ── GitHub helpers ────────────────────────────────────────────────────────────

function encodeBase64Unicode(str) {
  // products.json crossed several MB; the old encodeURIComponent+regex-callback
  // approach invokes a JS callback per %XX triplet (3 per multi-byte char, e.g.
  // every ₹ in every price/priceHistory entry) — tens of thousands of calls per
  // write, enough to hit the Worker's CPU limit with no catchable error. This
  // does the same UTF-8 encode via TextEncoder (native, no per-char callback).
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function ghHeaders(env) {
  return { 'Authorization': `token ${(env.GITHUB_TOKEN || '').trim()}`, 'User-Agent': 'Dealbuster-Admin' };
}

async function getProductsFile(env) {
  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/products.json`;
  const resp = await fetchWithTimeout(apiUrl, { headers: ghHeaders(env) }, 25000);
  if (resp.status === 404) return { products: [], sha: null };
  if (!resp.ok) { const err = await resp.json().catch(() => ({})); throw new Error(err.message || `GitHub fetch failed: ${resp.status}`); }
  const file = await resp.json();

  // The Contents API only inlines file content for files <=1MB. products.json
  // crossed that line (grown past 1,048,576 bytes) — past it GitHub returns
  // content:"" + encoding:"none" instead of an error, so every reader silently
  // got an empty string, atob('') -> '', JSON.parse('') -> "Unexpected end of
  // JSON input". Every sync AND the admin dashboard read through here, so this
  // one crossing broke everything at once. Fall back to the Git Blobs API,
  // which returns base64 content regardless of size (up to 100MB).
  let base64 = file.content;
  if (!base64 || file.encoding === 'none') {
    const blobUrl = `https://api.github.com/repos/akshayjango/dealbuster/git/blobs/${file.sha}`;
    const blobResp = await fetchWithTimeout(blobUrl, { headers: ghHeaders(env) }, 35000);
    if (!blobResp.ok) { const err = await blobResp.json().catch(() => ({})); throw new Error(err.message || `GitHub blob fetch failed: ${blobResp.status}`); }
    base64 = (await blobResp.json()).content;
  }

  const rawBytes = atob(base64.replace(/\n/g, ''));
  const uint8 = new Uint8Array(rawBytes.length);
  for (let i = 0; i < rawBytes.length; i++) uint8[i] = rawBytes.charCodeAt(i);
  const products = JSON.parse(new TextDecoder('utf-8').decode(uint8));
  return { products: Array.isArray(products) ? products : [], sha: file.sha };
}

// Global cron lock — only ONE cron runs at a time to prevent products.json SHA conflicts
const GLOBAL_CRON_LOCK = 'cron_global';
async function withCronLock(cronName, ttlSeconds, env, fn) {
  if (!env.KV) return fn();
  const held = await env.KV.get(GLOBAL_CRON_LOCK);
  if (held) { console.log(`Global cron lock held (by ${held}), skipping ${cronName}`); return null; }
  await env.KV.put(GLOBAL_CRON_LOCK, cronName, { expirationTtl: ttlSeconds });
  try { return await fn(); }
  finally { await env.KV.delete(GLOBAL_CRON_LOCK).catch(() => {}); }
}

function mergeProducts(local, remote) {
  const remoteMap = new Map(remote.map(p => [p.id, p]));
  const localMap = new Map(local.map(p => [p.id, p]));

  const merged = [];
  
  // Keep the remote list's ordering as the base
  for (const r of remote) {
    const l = localMap.get(r.id);
    if (l) {
      const mergedProduct = { ...r };
      const lCheck = l.lastChecked || 0;
      const rCheck = r.lastChecked || 0;
      const lBadge = l.lastBadgeCheck || 0;
      const rBadge = r.lastBadgeCheck || 0;
      
      if (lCheck >= rCheck) {
        if (l.price !== undefined) mergedProduct.price = l.price;
        if (l.outOfStock !== undefined) mergedProduct.outOfStock = l.outOfStock;
        if (l.priceDrop !== undefined) mergedProduct.priceDrop = l.priceDrop;
        if (l.priceDropText !== undefined) mergedProduct.priceDropText = l.priceDropText;
        if (l.lastChecked !== undefined) mergedProduct.lastChecked = l.lastChecked;
        if (l.dead !== undefined) mergedProduct.dead = l.dead;
        if (l.hidden !== undefined) mergedProduct.hidden = l.hidden;
      }
      if (lBadge >= rBadge) {
        if (l.lowestPriceText !== undefined) mergedProduct.lowestPriceText = l.lowestPriceText;
        if (l.highlights !== undefined) mergedProduct.highlights = l.highlights;
        if (l.category !== undefined) mergedProduct.category = l.category;
        if (l.rating !== undefined) mergedProduct.rating = l.rating;
        if (l.reviewCount !== undefined) mergedProduct.reviewCount = l.reviewCount;
        if (l.lastBadgeCheck !== undefined) mergedProduct.lastBadgeCheck = l.lastBadgeCheck;
      }
      
      if (l.featured !== r.featured) mergedProduct.featured = l.featured;
      
      merged.push(mergedProduct);
    } else {
      merged.push(r);
    }
  }

  // Prepend newly added local products that do not exist in remote
  const newlyAdded = [];
  for (const l of local) {
    if (!remoteMap.has(l.id)) {
      newlyAdded.push(l);
    }
  }

  return [...newlyAdded, ...merged];
}

async function saveProductsFile(products, sha, message, env, _retry = true) {
  // Safety net: whichever code path built this array, never persist two entries
  // with the same ASIN. Keeps the first occurrence — the array is newest-first, so
  // that's the most relevant one — and re-indexes `order` to stay contiguous.
  const seenAsins = new Set();
  const deduped = products.filter(p => {
    if (!p.asin) return true;
    const key = p.asin.toUpperCase();
    if (seenAsins.has(key)) return false;
    seenAsins.add(key);
    return true;
  }).map((p, i) => ({ ...p, order: i }));
  if (deduped.length !== products.length) {
    console.log(`saveProductsFile: dropped ${products.length - deduped.length} duplicate-ASIN entries`);
  }

  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/products.json`;
  const rawJson = JSON.stringify(deduped, null, 2);
  console.log(`saveProductsFile: writing ${(rawJson.length / 1024 / 1024).toFixed(2)}MB, ${deduped.length} products`);
  const body = { message, content: encodeBase64Unicode(rawJson) };
  if (sha) body.sha = sha;
  const resp = await fetchWithTimeout(apiUrl, { method: 'PUT', headers: { ...ghHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 35000);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    const msg = err.message || `GitHub write failed: ${resp.status}`;
    // On SHA conflict, re-read fresh SHA and retry once silently
    if (_retry && (resp.status === 409 || resp.status === 422) && msg.includes('does not match')) {
      console.log('SHA conflict — retrying with fresh SHA and merged products');
      try {
        const { products: freshProducts, sha: freshSha } = await getProductsFile(env);
        const mergedProducts = mergeProducts(products, freshProducts);
        return await saveProductsFile(mergedProducts, freshSha, message, env, false);
      } catch (retryErr) {
        // Retry also failed — throw a clear message for notification
        throw new Error(`SHA conflict — retry also failed: ${retryErr.message}`);
      }
    }
    throw new Error(msg);
  }
  return resp.json();
}

async function getDeletedAsins(env) {
  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/deleted_asins.json`;
  const resp = await fetchWithTimeout(apiUrl, { headers: ghHeaders(env) });
  if (resp.status === 404) return { asins: [], sha: null };
  if (!resp.ok) { const err = await resp.json().catch(() => ({})); throw new Error(err.message || `GitHub fetch failed for deleted_asins: ${resp.status}`); }
  const file = await resp.json();
  const rawBytes = atob(file.content.replace(/\n/g, ''));
  const uint8 = new Uint8Array(rawBytes.length);
  for (let i = 0; i < rawBytes.length; i++) uint8[i] = rawBytes.charCodeAt(i);
  const asins = JSON.parse(new TextDecoder('utf-8').decode(uint8));
  return { asins: Array.isArray(asins) ? asins : [], sha: file.sha };
}

async function addDeletedAsin(asin, env) {
  try {
    const { asins, sha } = await getDeletedAsins(env);
    const upper = asin.toUpperCase();
    if (asins.includes(upper)) return;
    asins.push(upper);
    const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/deleted_asins.json`;
    const body = { message: `Add deleted ASIN: ${upper}`, content: encodeBase64Unicode(JSON.stringify(asins, null, 2)) };
    if (sha) body.sha = sha;
    await fetchWithTimeout(apiUrl, { method: 'PUT', headers: { ...ghHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) { console.error('Failed to save deleted ASIN:', e.message); }
}

async function restoreAsinIfDeleted(asin, env) {
  if (!asin) return;
  try {
    const { asins, sha } = await getDeletedAsins(env);
    const upper = asin.toUpperCase();
    if (!asins.includes(upper)) return;
    const remaining = asins.filter(a => a !== upper);
    await fetchWithTimeout(`https://api.github.com/repos/akshayjango/dealbuster/contents/deleted_asins.json`, {
      method: 'PUT',
      headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `Restore ASIN: ${upper}`, content: encodeBase64Unicode(JSON.stringify(remaining, null, 2)), sha }),
    });
  } catch (e) { console.error('Failed to restore ASIN:', e.message); }
}

// ── Store Banners helpers ───────────────────────────────────────────────────

async function getBannersFile(env) {
  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/store_banners.json`;
  const resp = await fetchWithTimeout(apiUrl, { headers: ghHeaders(env) });
  if (resp.status === 404) return { banners: [], sha: null };
  if (!resp.ok) { const err = await resp.json().catch(() => ({})); throw new Error(err.message || `GitHub fetch failed for store_banners: ${resp.status}`); }
  const file = await resp.json();
  let base64 = file.content;
  if (!base64 || file.encoding === 'none') {
    const blobUrl = `https://api.github.com/repos/akshayjango/dealbuster/git/blobs/${file.sha}`;
    const blobResp = await fetchWithTimeout(blobUrl, { headers: ghHeaders(env) });
    if (!blobResp.ok) { const err = await blobResp.json().catch(() => ({})); throw new Error(err.message || `GitHub blob fetch failed: ${blobResp.status}`); }
    base64 = (await blobResp.json()).content;
  }
  const rawBytes = atob(base64.replace(/\n/g, ''));
  const uint8 = new Uint8Array(rawBytes.length);
  for (let i = 0; i < rawBytes.length; i++) uint8[i] = rawBytes.charCodeAt(i);
  const banners = JSON.parse(new TextDecoder('utf-8').decode(uint8));
  return { banners: Array.isArray(banners) ? banners : [], sha: file.sha };
}

async function saveBannersFile(banners, sha, message, env) {
  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/store_banners.json`;
  const rawJson = JSON.stringify(banners, null, 2);
  const body = { message, content: encodeBase64Unicode(rawJson) };
  if (sha) body.sha = sha;
  const resp = await fetchWithTimeout(apiUrl, { method: 'PUT', headers: { ...ghHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 15000);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.message || `GitHub banner write failed: ${resp.status}`);
  }
  return resp.json();
}

// ── Home Banners helpers ────────────────────────────────────────────────────

async function getHomeBannersFile(env) {
  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/home_banners.json`;
  const resp = await fetchWithTimeout(apiUrl, { headers: ghHeaders(env) });
  if (resp.status === 404) return { showDefaultAnimatedBanner: true, banners: [], sha: null };
  if (!resp.ok) { const err = await resp.json().catch(() => ({})); throw new Error(err.message || `GitHub fetch failed for home_banners: ${resp.status}`); }
  const file = await resp.json();
  let base64 = file.content;
  if (!base64 || file.encoding === 'none') {
    const blobUrl = `https://api.github.com/repos/akshayjango/dealbuster/git/blobs/${file.sha}`;
    const blobResp = await fetchWithTimeout(blobUrl, { headers: ghHeaders(env) });
    if (!blobResp.ok) { const err = await blobResp.json().catch(() => ({})); throw new Error(err.message || `GitHub blob fetch failed: ${blobResp.status}`); }
    base64 = (await blobResp.json()).content;
  }
  const rawBytes = atob(base64.replace(/\n/g, ''));
  const uint8 = new Uint8Array(rawBytes.length);
  for (let i = 0; i < rawBytes.length; i++) uint8[i] = rawBytes.charCodeAt(i);
  const parsed = JSON.parse(new TextDecoder('utf-8').decode(uint8));
  const showDefault = (parsed && typeof parsed.showDefaultAnimatedBanner === 'boolean') ? parsed.showDefaultAnimatedBanner : true;
  const banners = (parsed && Array.isArray(parsed.banners)) ? parsed.banners : (Array.isArray(parsed) ? parsed : []);
  return { showDefaultAnimatedBanner: showDefault, banners, sha: file.sha };
}

async function saveHomeBannersFile(data, sha, message, env) {
  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/home_banners.json`;
  const payload = {
    showDefaultAnimatedBanner: data.showDefaultAnimatedBanner !== false,
    banners: Array.isArray(data.banners) ? data.banners : []
  };
  const rawJson = JSON.stringify(payload, null, 2);
  const body = { message, content: encodeBase64Unicode(rawJson) };
  if (sha) body.sha = sha;
  const resp = await fetchWithTimeout(apiUrl, { method: 'PUT', headers: { ...ghHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 15000);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.message || `GitHub home banner write failed: ${resp.status}`);
  }
  return resp.json();
}

async function deleteGithubFile(path, commitMsg, env) {
  try {
    let cleanPath = (path || '').trim().replace(/\\/g, '/').replace(/\.\./g, '');
    if (cleanPath.startsWith('/')) cleanPath = cleanPath.slice(1);
    if (!cleanPath) return false;
    const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/${cleanPath}`;
    const ghHdrs = ghHeaders(env);
    const getR = await fetchWithTimeout(apiUrl, { headers: ghHdrs }, 10000);
    if (!getR.ok) return false;
    const { sha } = await getR.json();
    if (!sha) return false;
    const delR = await fetchWithTimeout(apiUrl, {
      method: 'DELETE',
      headers: { ...ghHdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: commitMsg || `Delete file: ${cleanPath}`, sha })
    }, 15000);
    return delR.ok;
  } catch (e) {
    console.error('deleteGithubFile error:', path, e.message);
    return false;
  }
}

// ── KV-based blocked brands (autosync + Telegram filter) ─────────────────────

async function getBlockedBrands(env) {
  if (!env.KV) return [];
  const list = await env.KV.get('blocked_brands', 'json');
  return Array.isArray(list) ? list : [];
}

async function setBlockedBrands(brands, env) {
  if (!env.KV) throw new Error('KV not configured');
  await env.KV.put('blocked_brands', JSON.stringify(brands));
}

// Blocklist matches by substring against the product title — there's no
// structured brand field, titles just start with the brand name (e.g. "Xiaomi ...").
function isBrandBlocked(title, blockedBrands) {
  if (!title || !blockedBrands.length) return false;
  const t = title.toLowerCase();
  return blockedBrands.some(b => t.includes(b.toLowerCase()));
}

// ── KV-based sync error notifications ────────────────────────────────────────

async function saveSyncError(source, message, env) {
  const src = (source || '').toLowerCase();
  if (src === 'dealsheaven' || src === 'dealspy' || src === 'desidime') return;

  if (env.KV) {
    try {
      const existing = await env.KV.get('syncErrors', 'json') || [];
      existing.unshift({ id: Date.now().toString(), source, message, time: new Date().toISOString() });
      await env.KV.put('syncErrors', JSON.stringify(existing.slice(0, 20)));
    } catch (e) { console.error('Failed to save sync error:', e.message); }
  }

  await notifyAdminPush(`Sync error: ${source}`, message.slice(0, 180), env).catch(() => {});

  // Send Telegram Admin Alert with cooldown (max 1 alert per source every 45 min)
  try {
    const token = env.TELEGRAM_BOT_TOKEN;
    const adminId = env.TELEGRAM_ADMIN_ID || TG_ADMIN_ID;
    if (token && adminId && env.KV) {
      const alertKey = `tg_err_alert_${src}`;
      const lastAlert = parseInt(await env.KV.get(alertKey) || '0', 10);
      if (Date.now() - lastAlert > 45 * 60 * 1000) {
        await env.KV.put(alertKey, Date.now().toString(), { expirationTtl: 3600 });
        const text = `🚨 <b>Sync Alert [${escHtml(source)}]</b>\n\n<code>${escHtml(message.slice(0, 500))}</code>`;
        await tgSend(token, adminId, text, { parse_mode: 'HTML' }).catch(() => {});
      }
    }
  } catch (e) {
    console.error('Failed to send Telegram sync error notification:', e.message);
  }
}

async function getSyncErrors(env) {
  if (!env.KV) return [];
  try {
    return await env.KV.get('syncErrors', 'json') || [];
  }
  catch { return []; }
}

// Drop stale errors for a source once it succeeds again, so the dashboard's
// notification bell doesn't keep showing a 403/timeout from hours ago after
// the next cron tick already recovered on its own.
async function clearSyncError(source, env) {
  if (!env.KV) return;
  try {
    const existing = await env.KV.get('syncErrors', 'json') || [];
    const target = (source || '').toLowerCase();
    await env.KV.delete(`tg_err_alert_${target}`).catch(() => {});
    if (!existing.some(e => (e.source || '').toLowerCase() === target)) return;
    await env.KV.put('syncErrors', JSON.stringify(existing.filter(e => (e.source || '').toLowerCase() !== target)));
  } catch (e) { console.error('Failed to clear sync error:', e.message); }
}

async function recordScraperStatus(source, status, message, count, env) {
  if (!env.KV) return;
  try {
    const key = 'scraper_status';
    let current = {};
    try {
      const raw = await env.KV.get(key);
      if (raw) current = JSON.parse(raw);
    } catch {}
    const existing = current[source];
    // Optimize KV writes: if already working with 0 added deals and synced recently (<30m), skip redundant write
    if (existing && existing.status === 'working' && status === 'working' && (count || 0) === 0 && existing.lastSync) {
      const ageMs = Date.now() - new Date(existing.lastSync).getTime();
      if (ageMs < 30 * 60 * 1000) return;
    }
    current[source] = {
      status, // 'working' | 'error'
      message: message || '',
      lastSync: new Date().toISOString(),
      timestamp: Date.now(),
      addedCount: count || 0
    };
    await env.KV.put(key, JSON.stringify(current));
  } catch (e) { console.error('Failed to record scraper status:', e.message); }
}

async function getScraperStatus(env) {
  if (!env.KV) return {};
  try { return await env.KV.get('scraper_status', 'json') || {}; }
  catch { return {}; }
}


// ── Web Push (RFC 8291/8188 aes128gcm) — no npm deps, pure Web Crypto ───────
// One admin subscription stored in KV under 'pushSubscription'. Sending costs
// zero KV writes (read-only); only (re)subscribing writes.

function b64urlToBuf(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}
function bufToB64url(buf) {
  let bin = '';
  const arr = new Uint8Array(buf);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function concatBufs(...bufs) {
  const total = bufs.reduce((n, b) => n + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of bufs) { out.set(new Uint8Array(b), off); off += b.byteLength; }
  return out;
}
async function hmacSha256(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}
async function hkdf(salt, ikm, info, length) {
  const prk = await hmacSha256(salt, ikm);
  const t = await hmacSha256(prk, concatBufs(info, new Uint8Array([1])));
  return t.slice(0, length);
}

async function buildVapidHeader(env, endpoint) {
  const dest = new URL(endpoint);
  const aud = `${dest.protocol}//${dest.host}`;
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = { aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || 'mailto:admin@dealbuster.in' };
  const enc = (obj) => bufToB64url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = `${enc(header)}.${enc(payload)}`;
  const key = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_KEY_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${bufToB64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

async function encryptPushPayload(subscription, payloadObj) {
  const uaPublicRaw = b64urlToBuf(subscription.keys.p256dh);
  const authSecret = b64urlToBuf(subscription.keys.auth);

  const asKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  const uaPublicKey = await crypto.subtle.importKey('raw', uaPublicRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256));

  const keyInfo = concatBufs(new TextEncoder().encode('WebPush: info\0'), uaPublicRaw, asPublicRaw);
  const ikm = await hkdf(authSecret, sharedSecret, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);

  const plaintext = concatBufs(new TextEncoder().encode(JSON.stringify(payloadObj)), new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext));

  const rs = 4096;
  const header = concatBufs(
    salt,
    new Uint8Array([(rs >>> 24) & 0xff, (rs >>> 16) & 0xff, (rs >>> 8) & 0xff, rs & 0xff]),
    new Uint8Array([asPublicRaw.length]),
    asPublicRaw
  );
  return concatBufs(header, ciphertext);
}

async function sendWebPushNotification(subscription, payloadObj, env) {
  const body = await encryptPushPayload(subscription, payloadObj);
  const vapidHeader = await buildVapidHeader(env, subscription.endpoint);
  const resp = await fetchWithTimeout(subscription.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'TTL': '86400',
      'Authorization': vapidHeader,
    },
    body,
  }, 8000);
  // Gone/expired subscription — drop it so we stop trying (and don't leak a stale write later).
  if ((resp.status === 404 || resp.status === 410) && env.KV) {
    await env.KV.delete('pushSubscription').catch(() => {});
  }
  return resp;
}

async function notifyAdminPush(title, body, env) {
  if (!env.KV || !env.VAPID_PRIVATE_KEY_JWK) return;
  try {
    const sub = await env.KV.get('pushSubscription', 'json');
    if (!sub) return;
    await sendWebPushNotification(sub, { title, body }, env);
  } catch (e) { console.error('Push notify failed:', e.message); }
}

// ── Deal Push Notification to App (OneSignal) ────────────────────────────────
// ── Deal Push Notification to App (Firebase Cloud Messaging - FCM v1) ────────
function fcmBase64UrlEncode(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fcmPemToArrayBuffer(pem) {
  const b64 = (pem || '')
    .replace(/-----BEGIN[ A-Z0-9_-]+-----/g, '')
    .replace(/-----END[ A-Z0-9_-]+-----/g, '')
    .replace(/\\n/g, '')
    .replace(/[\r\n\s]/g, '');
  const raw = atob(b64);
  const buf = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    buf[i] = raw.charCodeAt(i);
  }
  return buf.buffer;
}

async function getGoogleOAuth2AccessToken(serviceAccount, env, forceRefresh = false) {
  if (env.KV && !forceRefresh) {
    const cached = await env.KV.get('fcm_oauth_token');
    if (cached) return cached;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now - 30
  };

  const encHeader = fcmBase64UrlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const encClaim = fcmBase64UrlEncode(new TextEncoder().encode(JSON.stringify(claim)));
  const signingInput = `${encHeader}.${encClaim}`;

  const keyBuffer = fcmPemToArrayBuffer(serviceAccount.private_key);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );

  const jwt = `${signingInput}.${fcmBase64UrlEncode(signature)}`;

  const tokenPayload = {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`
  };

  let tokenResp;
  try {
    tokenResp = await fetchWithTimeout('https://oauth2.googleapis.com/token', tokenPayload, 20000);
  } catch (firstErr) {
    console.warn(`OAuth token fetch attempt 1 failed (${firstErr.message}), retrying...`);
    tokenResp = await fetchWithTimeout('https://oauth2.googleapis.com/token', tokenPayload, 20000);
  }

  const tokenData = await tokenResp.json().catch(() => ({}));
  if (!tokenResp.ok || !tokenData.access_token) {
    throw new Error(tokenData.error_description || tokenData.error || `OAuth2 error HTTP ${tokenResp.status}`);
  }

  if (env.KV) {
    await env.KV.put('fcm_oauth_token', tokenData.access_token, { expirationTtl: 3000 }).catch(() => {});
  }

  return tokenData.access_token;
}

async function sendDealPushNotification(product, title, body, env) {
  let serviceAccount = null;
  if (env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      serviceAccount = typeof env.FIREBASE_SERVICE_ACCOUNT === 'string'
        ? JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)
        : env.FIREBASE_SERVICE_ACCOUNT;
    } catch (e) {
      console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT:', e.message);
    }
  }

  let imageUrl = null;
  if (product.image) {
    imageUrl = product.image.startsWith('http')
      ? product.image
      : `https://raw.githubusercontent.com/akshayjango/dealbuster/main/${product.image}`;
  }

  if (!serviceAccount || !serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
    return {
      success: true,
      simulated: true,
      message: 'Notification preview generated! Set FIREBASE_SERVICE_ACCOUNT in Worker secrets to broadcast live via Firebase.',
      deal: { id: product.id, title, body, imageUrl }
    };
  }

  try {
    let accessToken = await getGoogleOAuth2AccessToken(serviceAccount, env);

    const fcmMessage = {
      message: {
        topic: 'deals',
        notification: {
          title: title,
          body: body
        },
        data: {
          productId: String(product.id || ''),
          asin: String(product.asin || ''),
          link: String(product.link || '')
        },
        android: {
          priority: 'high',
          notification: {
            channel_id: 'deals_channel',
            icon: 'ic_launcher',
            color: '#FF5A3C',
            sound: 'default'
          }
        }
      }
    };

    if (imageUrl) {
      fcmMessage.message.notification.image = imageUrl;
      fcmMessage.message.data.image = imageUrl;
    }

    const fcmUrl = `https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`;
    const fcmOptions = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'Authorization': `Bearer ${accessToken}`
      },
      body: JSON.stringify(fcmMessage)
    };

    let resp;
    try {
      resp = await fetchWithTimeout(fcmUrl, fcmOptions, 20000);
    } catch (sendErr) {
      console.warn(`FCM send attempt 1 failed (${sendErr.message}), retrying...`);
      resp = await fetchWithTimeout(fcmUrl, fcmOptions, 20000);
    }

    // If 401 Unauthorized, token might have been revoked/expired - clear cache and retry once with fresh token
    if (resp.status === 401) {
      if (env.KV) await env.KV.delete('fcm_oauth_token').catch(() => {});
      console.log('FCM returned 401, obtaining fresh OAuth token and retrying...');
      accessToken = await getGoogleOAuth2AccessToken(serviceAccount, env, true);
      fcmOptions.headers['Authorization'] = `Bearer ${accessToken}`;
      resp = await fetchWithTimeout(fcmUrl, fcmOptions, 20000);
    }

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error?.message || `FCM HTTP ${resp.status}`);
    }

    return {
      success: true,
      messageId: data.name,
      message: 'Push notification broadcasted successfully to all devices via Firebase!'
    };
  } catch (err) {
    console.error('Failed to send FCM push notification:', err.message);
    return {
      error: `Failed to deliver via Firebase: ${err.message}`
    };
  }
}

// ── Amazon helpers ────────────────────────────────────────────────────────────

const AMZ_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'en-IN,en;q=0.9',
  'Accept': 'text/html',
};

// Hard-timeout wrapper for every third-party fetch (Amazon/DealsRadar/
// IndiaFreeStuff scraping — sites we have no SLA with). Without this, a slow
// or rate-limiting response hangs the fetch indefinitely, which hangs the
// whole cron invocation past Cloudflare's execution limit and gets killed
// silently: no catchable exception, no error logged, nothing committed. This
// is what froze syncs for hours on 2026-07-20/21 (DealsRadar's deals.js fetch
// hung inside the cron_hourly lock, which — being a GLOBAL lock shared with
// cron_10min — then blocked IndiaFreeStuff/price-check from ever acquiring it
// too, even though IFS's own code was fine). AbortError from the timeout is a
// normal catchable exception, so every existing try/catch around a fetch call
// handles it exactly like any other network failure.
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError' || err.message?.includes('aborted')) {
      const u = typeof url === 'string' ? url.split('?')[0].slice(0, 80) : '';
      const abortErr = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s (${u})`);
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchWithProxy(targetUrl, options = {}, timeoutMs = 20000, env = {}) {
  if (typeof timeoutMs === 'object' && timeoutMs !== null && (!env || Object.keys(env).length === 0)) {
    env = timeoutMs;
    timeoutMs = 20000;
  }
  if (!timeoutMs || typeof timeoutMs !== 'number') {
    timeoutMs = 20000;
  }
  env = env || {};
  const bdKey = env.BRIGHTDATA_API_KEY || '';
  const bdZone = env.BRIGHTDATA_ZONE || '';

  if (bdKey && bdZone) {
    try {
      console.log(`Routing request through Bright Data Web Unlocker (zone: ${bdZone})...`);
      const res = await fetchWithTimeout('https://api.brightdata.com/request', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${bdKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          zone: bdZone,
          url: targetUrl,
          format: 'raw'
        })
      }, timeoutMs);

      if (res.ok) {
        return res;
      }
      console.log(`Bright Data proxy returned status ${res.status}. Trying next proxy...`);
    } catch (e) {
      console.error(`Bright Data proxy request failed: ${e.message}. Trying next proxy...`);
    }
  }

  // For OfferTag & IndiaFreeStuff, try direct fetch first with browser headers
  if (targetUrl.includes('offertag.in') || targetUrl.includes('indiafreestuff.in')) {
    const isOfferTag = targetUrl.includes('offertag.in');

    const uasToTry = isOfferTag
      ? [
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15'
        ]
      : [
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
        ];

    const urlsToTry = [targetUrl];
    if (isOfferTag) {
      const altUrl = targetUrl.includes('www.offertag.in')
        ? targetUrl.replace('www.offertag.in', 'offertag.in')
        : targetUrl.replace('offertag.in', 'www.offertag.in');
      urlsToTry.push(altUrl);
    }

    for (const fetchU of urlsToTry) {
      for (const ua of uasToTry) {
        try {
          const directHeaders = {
            'User-Agent': ua,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'Accept-Language': 'en-IN,en;q=0.9',
            'Accept-Encoding': 'gzip, deflate, br',
            'sec-ch-ua': ua.includes('Safari') && !ua.includes('Chrome') ? undefined : '"Chromium";v="130", "Google Chrome";v="130", "Not-A.Brand";v="99"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': ua.includes('Mac') ? '"macOS"' : '"Windows"',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'sec-fetch-user': '?1',
            'upgrade-insecure-requests': '1',
            'Cache-Control': 'no-cache',
            ...(options?.headers || {})
          };
          if (isOfferTag) {
            directHeaders['User-Agent'] = ua; // Ensure chosen UA is preserved
          }

          const directRes = await fetchWithTimeout(fetchU, {
            ...options,
            headers: directHeaders
          }, Math.min(timeoutMs, 12000));

          const isRedirect = directRes.status >= 300 && directRes.status < 400;
          if (options?.redirect === 'manual' && isRedirect) {
            return directRes;
          }

          if (directRes.ok) {
            const text = await directRes.clone().text().catch(() => '');
            const isCfChallenge = text.includes('Just a moment...') ||
                                  text.includes('cf-browser-verification') ||
                                  text.includes('challenge-platform') ||
                                  text.includes('Attention Required');
            const hasExpectedContent = targetUrl.includes('indiafreestuff.in/deals') ? text.includes('product-item') : true;
            if (!isCfChallenge && hasExpectedContent && text.length > 500) {
              console.log(`Direct fetch for ${fetchU} succeeded with UA ${ua.slice(0, 30)} (${directRes.status})`);
              return directRes;
            }
          }
        } catch (e) {
          console.log(`Direct fetch attempt for ${fetchU} with UA ${ua.slice(0, 30)} failed: ${e.message}`);
        }
      }
    }
  }

  // 2. Decodo Web Data Scraper (Primary exclusive proxy for IndiaFreeStuff)
  const isIfs = targetUrl.includes('indiafreestuff.in');
  const isDealsPing = targetUrl.includes('dealsping.in');

  const decodoKeys = [...new Set(
    [env.DECODO_API_KEYS, env.DECODO_API_KEY]
      .filter(Boolean)
      .flatMap(s => s.split(',').map(k => k.trim()))
      .filter(Boolean)
  )];

  if (isIfs && decodoKeys.length > 0) {
    const startIdx = Math.floor(Math.random() * decodoKeys.length);
    for (let i = 0; i < decodoKeys.length; i++) {
      const idx = (startIdx + i) % decodoKeys.length;
      const key = decodoKeys[idx];
      try {
        console.log(`Trying Decodo proxy with key index ${idx} for ${targetUrl.slice(0, 60)}...`);
        const payload = JSON.stringify({ url: targetUrl });
        const res = await fetchWithTimeout('https://data.decodo.com/v1/scrape', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${key}`,
            'Content-Type': 'application/json'
          },
          body: payload
        }, Math.max(timeoutMs, 25000));

        if (!res.ok) {
          console.log(`Decodo key index ${idx} returned status ${res.status}. Rotating to next key...`);
          continue;
        }

        if (res.ok) {
          const jsonRes = await res.json().catch(() => null);
          const first = jsonRes?.results?.[0];
          if (first && first.content) {
            const canonM = first.content.match(/<link rel="canonical" href="([^"]+)"/i) ||
                           first.content.match(/<meta property="og:url" content="([^"]+)"/i);
            const canonicalUrl = canonM ? canonM[1] : '';
            const respHeaders = new Headers(first.headers || {});
            if (canonicalUrl) {
              respHeaders.set('decodo-resolved-url', canonicalUrl);
              respHeaders.set('scrape.do-resolved-url', canonicalUrl);
            }
            return new Response(first.content, {
              status: first.status_code || 200,
              headers: respHeaders
            });
          }
        }
      } catch (err) {
        console.log(`Decodo proxy key index ${idx} failed with error: ${err.message}. Rotating to next key...`);
      }
    }
  }

  // 2b. AlterLab Scraper (DealsPing + IndiaFreeStuff — bypasses Cloudflare with raw HTML)
  const alterlabKeysStr = env.ALTERLAB_API_KEYS || env.ALTERLAB_API_KEY || '';
  const alterlabKeys = alterlabKeysStr.split(',').map(k => k.trim()).filter(Boolean);

  if ((isDealsPing || isIfs) && alterlabKeys.length > 0) {
    const startIdx = Math.floor(Math.random() * alterlabKeys.length);
    for (let i = 0; i < alterlabKeys.length; i++) {
      const idx = (startIdx + i) % alterlabKeys.length;
      const key = alterlabKeys[idx];
      try {
        console.log(`Trying AlterLab proxy with key index ${idx} for DealsPing...`);
        const res = await fetchWithTimeout('https://api.alterlab.io/api/v1/scrape', {
          method: 'POST',
          headers: {
            'X-API-Key': key,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ url: targetUrl, formats: ['html'] })
        }, Math.max(timeoutMs, 25000));

        const isQuotaErr = res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429;
        if (isQuotaErr) {
          console.log(`AlterLab key index ${idx} quota/auth status ${res.status}. Rotating to next key...`);
          continue;
        }

        if (res.ok) {
          const jsonRes = await res.json().catch(() => null);
          const html = jsonRes?.content?.html || jsonRes?.data?.html || jsonRes?.html || jsonRes?.raw_html || '';
          const statusCode = jsonRes?.status_code || 200;
          if (html && statusCode < 400 && !html.includes('Just a moment...') && !html.includes('cf-browser-verification')) {
            return new Response(html, {
              status: statusCode,
              headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
          }
          console.log(`AlterLab key index ${idx} returned empty/blocked HTML (status_code=${statusCode}). Rotating to next key...`);
        }
      } catch (err) {
        console.log(`AlterLab proxy key index ${idx} failed with error: ${err.message}. Rotating to next key...`);
      }
    }
  }

  // 3. Scrape.do Proxy (General lookups + IndiaFreeStuff / DealsPing fallback)
  const sdKeysStr = env.SCRAPEDO_API_KEYS || env.SCRAPEDO_API_KEY || '';
  const sdKeys = sdKeysStr.split(',').map(k => k.trim()).filter(Boolean);

  if (sdKeys.length > 0) {
    const startIdx = Math.floor(Math.random() * sdKeys.length);
    for (let i = 0; i < sdKeys.length; i++) {
      const idx = (startIdx + i) % sdKeys.length;
      const key = sdKeys[idx];
      const proxyUrl = `http://api.scrape.do/?token=${key}&url=${encodeURIComponent(targetUrl)}`;
      const sdOptions = { ...(options || {}) };
      delete sdOptions.redirect;
      try {
        console.log(`Trying Scrape.do proxy with key index ${idx}...`);
        const res = await fetchWithTimeout(proxyUrl, sdOptions, Math.max(timeoutMs, 25000));
        
        const isQuotaErr = res.status === 401 || res.status === 403 || res.status === 429;
        if (isQuotaErr) {
          console.log(`Scrape.do key index ${idx} quota/auth status ${res.status}. Rotating to next key...`);
          continue;
        }

        if (res.ok) {
          return res;
        }
      } catch (err) {
        console.log(`Scrape.do proxy key index ${idx} failed with error: ${err.message}. Rotating to next key...`);
      }
    }
  }

  // Fallback for DealsPing / IndiaFreeStuff to ScraperAPI when Scrape.do is exhausted
  if (isDealsPing || isIfs) {
    const saKeysStr = env.SCRAPER_API_KEYS || '';
    const saKeys = saKeysStr.split(',').map(k => k.trim()).filter(Boolean);
    if (saKeys.length > 0) {
      const startIdx = Math.floor(Math.random() * saKeys.length);
      for (let i = 0; i < saKeys.length; i++) {
        const idx = (startIdx + i) % saKeys.length;
        const key = saKeys[idx];
        const proxyUrl = `http://api.scraperapi.com/?api_key=${key}&url=${encodeURIComponent(targetUrl)}`;
        try {
          console.log(`Trying ScraperAPI fallback proxy with key index ${idx} for DealsPing...`);
          const res = await fetchWithTimeout(proxyUrl, options, timeoutMs);
          const isQuotaErr = res.status === 401 || res.status === 403 || res.status === 429;
          if (isQuotaErr) {
            console.log(`ScraperAPI key index ${idx} quota status ${res.status}. Rotating to next key...`);
            continue;
          }

          if (res.ok) {
            const text = await res.clone().text().catch(() => '');
            if (!text.includes('Just a moment...') && !text.includes('cf-browser-verification')) {
              return res;
            }
            console.log(`ScraperAPI key index ${idx} returned Cloudflare WAF challenge. Rotating to next key...`);
            continue;
          }
        } catch (err) {
          console.log(`ScraperAPI proxy key index ${idx} failed with error: ${err.message}. Rotating to next key...`);
        }
      }
    }
    throw new Error('All configured AlterLab, Scrape.do, and ScraperAPI keys were exhausted or blocked for DealsPing');
  }

  // 3. Crawlbase Proxy (with key rotation and auto JS rendering for redirects)
  const cbKeysStr = env.CRAWLBASE_API_KEYS || env.CRAWLBASE_API_KEY || '';
  const cbKeys = cbKeysStr.split(',').map(k => k.trim()).filter(Boolean);

  if (cbKeys.length > 0) {
    const startIdx = Math.floor(Math.random() * cbKeys.length);
    for (let i = 0; i < cbKeys.length; i++) {
      const idx = (startIdx + i) % cbKeys.length;
      const key = cbKeys[idx];
      const isRedirectUrl = targetUrl.includes('?rto=') || targetUrl.includes('/amz/') || targetUrl.includes('/go/');
      const jsParam = isRedirectUrl ? '&javascript=true' : '';
      const proxyUrl = `https://api.crawlbase.com/?token=${key}&url=${encodeURIComponent(targetUrl)}${jsParam}`;
      const cbOptions = { ...(options || {}) };
      delete cbOptions.redirect;
      try {
        console.log(`Trying Crawlbase proxy with key index ${idx}...`);
        const res = await fetchWithTimeout(proxyUrl, cbOptions, Math.max(timeoutMs, 25000));
        
        const isQuotaErr = res.status === 401 || res.status === 403 || res.status === 429 || res.status === 503;
        if (isQuotaErr) {
          console.log(`Crawlbase key index ${idx} quota/status ${res.status}. Rotating to next key...`);
          continue;
        }

        if (res.ok) {
          return res;
        }
      } catch (err) {
        console.log(`Crawlbase proxy key index ${idx} failed with error: ${err.message}. Rotating to next key...`);
      }
    }
  }

  // 4. ZenRows Proxy (with key rotation and auto js_render for redirect URLs)
  const zrKeysStr = env.ZENROWS_API_KEYS || env.ZENROWS_API_KEY || '';
  const zrKeys = zrKeysStr.split(',').map(k => k.trim()).filter(Boolean);

  if (zrKeys.length > 0) {
    // Distribute load evenly across all keys (rotating/random start so one key isn't drained first)
    const startIdx = Math.floor(Math.random() * zrKeys.length);
    for (let i = 0; i < zrKeys.length; i++) {
      const idx = (startIdx + i) % zrKeys.length;
      const key = zrKeys[idx];
      const isRedirectUrl = targetUrl.includes('?rto=') || targetUrl.includes('/amz/') || targetUrl.includes('/go/');
      const jsParam = isRedirectUrl ? '&js_render=true' : '';
      const proxyUrl = `https://api.zenrows.com/v1/?apikey=${key}&url=${encodeURIComponent(targetUrl)}${jsParam}`;
      const zrOptions = { ...(options || {}) };
      delete zrOptions.redirect;
      try {
        console.log(`Trying ZenRows proxy with key index ${idx} (js_render=${isRedirectUrl})...`);
        const res = await fetchWithTimeout(proxyUrl, zrOptions, Math.max(timeoutMs, 25000));
        
        const isQuotaErr = res.status === 403 || res.status === 429 || res.status === 422;
        if (isQuotaErr) {
          console.log(`ZenRows key index ${idx} quota/concurrency/challenge status ${res.status}. Rotating to next key...`);
          continue;
        }

        if (res.ok) {
          return res;
        }
      } catch (err) {
        console.log(`ZenRows proxy key index ${idx} failed with error: ${err.message}. Rotating to next key...`);
      }
    }
  }

  // 3. ScrapingAnt Proxy (with key rotation and auto-retry on 403 / 429 / Quota / Cloudflare WAF)
  const saKeysStr = env.SCRAPINGANT_API_KEYS || '';
  const saKeys = saKeysStr.split(',').map(k => k.trim()).filter(Boolean);

  if (saKeys.length > 0) {
    for (let idx = 0; idx < saKeys.length; idx++) {
      const key = saKeys[idx];
      const proxyUrl = `https://api.scrapingant.com/v2/general?url=${encodeURIComponent(targetUrl)}&x-api-key=${key}&browser=false`;
      try {
        console.log(`Trying ScrapingAnt proxy with key index ${idx} (browser=false)...`);
        const res = await fetchWithTimeout(proxyUrl, options, timeoutMs);
        const text = await res.clone().text().catch(() => '');

        const isQuotaErr = res.status === 403 && (text.includes('quota limit') || text.includes('API token') || text.includes('out of request credits'));
        const isWafBlock = res.status === 403 || text.includes('Just a moment...') || text.includes('cf-browser-verification');

        if (isQuotaErr) {
          console.log(`ScrapingAnt key index ${idx} quota limit reached. Rotating to next key...`);
          continue;
        }

        if (isWafBlock) {
          console.log(`ScrapingAnt key index ${idx} hit Cloudflare WAF on browser=false. Retrying key index ${idx} with browser=true...`);
          const jsProxyUrl = `https://api.scrapingant.com/v2/general?url=${encodeURIComponent(targetUrl)}&x-api-key=${key}&browser=true`;
          const jsRes = await fetchWithTimeout(jsProxyUrl, options, Math.max(timeoutMs, 25000));
          const jsText = await jsRes.clone().text().catch(() => '');
          if (jsRes.ok && !jsText.includes('Just a moment...') && !jsText.includes('quota limit')) {
            return jsRes;
          }
          console.log(`ScrapingAnt key index ${idx} browser=true returned status ${jsRes.status}. Rotating to next key...`);
          continue;
        }

        if (res.ok) {
          return res;
        }
      } catch (err) {
        console.log(`ScrapingAnt proxy key index ${idx} failed with error: ${err.message}. Rotating to next key...`);
      }
    }
  }

  const keysStr = env.SCRAPER_API_KEYS || '';
  const keys = keysStr.split(',').map(k => k.trim()).filter(Boolean);

  function getProxyRequestUrl(key, target) {
    return `http://api.scraperapi.com/?api_key=${key}&url=${encodeURIComponent(target)}`;
  }

  // Fallback to legacy SCRAPER_API_URL if SCRAPER_API_KEYS is not configured
  if (keys.length === 0) {
    const primaryUrl = env.SCRAPER_API_URL;
    if (!primaryUrl) {
      throw new Error('Neither Bright Data, ScrapingAnt, nor SCRAPER_API_KEYS / SCRAPER_API_URL is configured');
    }
    let url = primaryUrl;
    if (!url.includes('url=')) {
      url += (url.includes('?') ? '&' : '?') + 'url=';
    }
    const proxyUrl = url + encodeURIComponent(targetUrl);
    return await fetchWithTimeout(proxyUrl, options, timeoutMs);
  }

  // Iterate through ScraperAPI keys in order
  for (let idx = 0; idx < keys.length; idx++) {
    const key = keys[idx];
    const proxyUrl = getProxyRequestUrl(key, targetUrl);
    try {
      console.log(`Trying ScraperAPI proxy with key index ${idx}...`);
      const res = await fetchWithTimeout(proxyUrl, options, timeoutMs);
      const isQuotaErr = res.status === 401 || res.status === 403 || res.status === 429;
      if (isQuotaErr) {
        console.log(`ScraperAPI proxy key index ${idx} quota status ${res.status}. Trying next key...`);
        continue;
      }

      if (res.ok) {
        const text = await res.clone().text().catch(() => '');
        if (!text.includes('Just a moment...') && !text.includes('cf-browser-verification')) {
          return res;
        }
        console.log(`ScraperAPI proxy key index ${idx} returned Cloudflare WAF challenge. Trying next key...`);
        continue;
      }
    } catch (err) {
      console.log(`ScraperAPI proxy key index ${idx} failed with error: ${err.message}. Trying next key...`);
      if (idx === keys.length - 1) {
        throw err;
      }
    }
  }
  
  throw new Error('All configured proxy keys were exhausted or blocked');
}

// Derive product image from ASIN — no subrequest needed
function asinImage(asin) {
  return `https://m.media-amazon.com/images/P/${asin}.01._SL500_.jpg`;
}

// Map Amazon breadcrumb text → our category
function mapAmazonBreadcrumbCategory(text) {
  const c = (text || '').toLowerCase();
  if (/electron|computer|laptop|mobile|phone|camera|television|\btv\b|headphone|speaker|tablet|software|video game|gps|printer|projector|router|networking/.test(c)) return 'Electronics';
  if (/cloth|fashion|shirt|shoe|jeans|kurta|saree|bag|wallet|jewel|watch|luggage|apparel|handbag|dress|skirt|sari|lehenga|kurti|ethnic/.test(c)) return 'Fashion';
  if (/home|kitchen|garden|outdoor|tool|furniture|lighting|pet|lawn|automotive|industrial|storage|cookware|bedding|bath|curtain|mattress|lamp|fan|iron|mixer|grinder|cooker|utensil|cleaning|mop|broom|bucket/.test(c)) return 'Home';
  if (/beauty|personal care|cosmetic|fragrance|perfume|makeup|skincare|haircare|shampoo|conditioner|lotion|serum|cream|face wash/.test(c)) return 'Beauty';
  if (/health|sport|fitness|gym|baby|grocery|supplement|protein|vitamin|medicine|yoga|cycle|bicycle|cricket|football|badminton|toy|game/.test(c)) return 'Health';
  return null;
}

// Detect category from product title (used at sync time)
function detectCategoryFromTitle(title) {
  const tl = (title || '').toLowerCase();
  if (/\bshirt\b|\bshoe\b|\bjeans\b|\bkurta\b|\bsaree\b|\bsari\b|\bkurti\b|\bwallet\b|\bjewel|\bwatch\b|\bluggage\b|\bdress\b|\bskirt\b|\bblouse\b|\bsandal\b|\bhandbag\b|\bpurse\b|\bclutch\b|\bsunglasses\b/.test(tl)) return 'Fashion';
  if (/\bserum\b|\bbeauty\b|\bperfume\b|\blotion\b|\bconditioner\b|\bfoundation\b|\blipstick\b|\beyeliner\b|\bmakeup\b|\bskincare\b|\bhaircare\b|\bface.?wash\b|\bmoisturi|\bshampoo\b/.test(tl)) return 'Beauty';
  if (/\bsupplement\b|\bprotein\b|\bvitamin\b|\bcapsule\b|\bhealth\b|\bmedical\b|\bglucose\b|\bbp.?monitor|\bsports?\b|\bfitness\b|\bgym\b|\byoga\b|\bcycle\b|\bbicycle\b|\bcricket\b|\bfootball\b|\bbadminton\b|\btoy\b|\bpuzzle\b|\bbaby\b|\bdiaper\b/.test(tl)) return 'Health';
  if (/\bkitchen\b|\bfurniture\b|\btowel\b|\bcurtain\b|\bbulb\b|\bmop\b|\bbroom\b|\bvacuum\b|\biron\b|\bmixer\b|\bgrinder\b|\bcooker\b|\bfan\b|\blamp\b|\bbucket\b|\bstorage\b|\bpillow\b|\bblanket\b|\bbedsheet\b|\bsofa\b|\bchair\b|\bwardrobe\b|\bshelf\b|\bgarden\b|\bplant\b|\bseed\b|\bdrill\b|\bhammer\b|\bwrench\b|\bsaw\b|\bmower\b|\bpruner\b|\bdetergent\b|\butensil\b|\bcookware\b/.test(tl)) return 'Home';
  return 'Electronics';
}

function isGenericOrLogoTitle(title) {
  if (!title || typeof title !== 'string') return true;
  const t = title.trim().toLowerCase();
  if (t === 'amazon logo' || t === 'amazon_logo' || t === 'amazonlogo' || t === 'logo' || t === 'amazon' || t === 'nav-logo' || t === 'non-amazon deal') return true;
  if (t.includes('amazon logo') || t.includes('amazon_logo')) return true;
  if (t.length < 4) return true;
  return false;
}

function isGenericOrLogoImage(url) {
  if (!url || typeof url !== 'string') return true;
  const u = url.trim().toLowerCase();
  if (u.includes('amazon-icon1') || u.includes('amazon_logo') || u.includes('amazon-logo') || u.includes('nav-logo') || u.includes('gno/images') || u.includes('user_action_prompt') || u.includes('transparent-pixel') || u.includes('nav-sprite') || u.includes('prime_logo') || u.includes('pixel') || u.includes('placeholder')) return true;
  return false;
}

function isStaleOrBadAmazonImage(url) {
  if (!url || typeof url !== 'string') return true;
  if (isGenericOrLogoImage(url)) return true;
  const u = url.trim().toLowerCase();
  if (u.includes('.webp')) return true;
  if (u.includes('dealsspy') || u.includes('dealsheaven')) return true;
  if (u.includes('/images/p/') || u.includes('.01._sl500_.jpg')) return true;
  return false;
}

// Used by hourly badge-check cron & auto-healing
// Returns { badge: string|null, highlights: string[], category: string|null, rating, reviewCount, lowStock, undeliverable, isOOS, title: string|null, image: string|null }
async function fetchAmazonPageData(asin) {
  try {
    const r = await fetchWithTimeout(`https://www.amazon.in/dp/${asin}?th=1&psc=1`, { headers: AMZ_HEADERS }, 5000);
    if (!r.ok) return { badge: null, highlights: [], category: null, rating: null, reviewCount: null, lowStock: false, undeliverable: false, isOOS: false, title: null, image: null };
    const html = await r.text();

    let title = null;
    const titleElemM = html.match(/id="productTitle"[^>]*>([\s\S]*?)<\/span>/i);
    if (titleElemM) {
      title = decodeHtmlEntities(titleElemM[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    }
    if (isGenericOrLogoTitle(title)) {
      const metaTitleM = html.match(/<meta\s+name=["']title["']\s+content=["']([^"']+)["']/i) ||
                         html.match(/<title>([^<]+)<\/title>/i);
      if (metaTitleM) {
        let t = metaTitleM[1].replace(/: Amazon\.in[\s\S]*/i, '').replace(/:\s*Buy\s+[\s\S]*/i, '').trim();
        if (t && !isGenericOrLogoTitle(t)) title = decodeHtmlEntities(t);
      }
    }

    let image = null;

    // 1. landingImage data-a-dynamic-image (JSON mapping url -> [w, h])
    const landingDynM = html.match(/id="landingImage"[^>]*data-a-dynamic-image=["']([^"']+)["']/i) ||
                        html.match(/data-a-dynamic-image=["']([^"']+)["'][^>]*id="landingImage"/i);
    if (landingDynM) {
      try {
        const imgs = JSON.parse(landingDynM[1].replace(/&quot;/g, '"'));
        const keys = Object.keys(imgs);
        for (const k of keys.reverse()) {
          if (k && !isGenericOrLogoImage(k)) { image = k; break; }
        }
      } catch (e) {}
    }

    // 2. data-old-hires
    if (!image || isGenericOrLogoImage(image)) {
      const hiresM = html.match(/id="landingImage"[^>]*data-old-hires=["']([^"']+)["']/i) ||
                     html.match(/data-old-hires=["']([^"']+)["']/i);
      if (hiresM && hiresM[1] && !isGenericOrLogoImage(hiresM[1])) image = hiresM[1];
    }

    // 3. landingImage or imgBlkFront src
    if (!image || isGenericOrLogoImage(image)) {
      const mainImgM = html.match(/<img[^>]+id="landingImage"[^>]+src=["']([^"']+)["']/i) ||
                       html.match(/<img[^>]+src=["']([^"']+)["'][^>]+id="landingImage"/i) ||
                       html.match(/<img[^>]+id="imgBlkFront"[^>]+src=["']([^"']+)["']/i) ||
                       html.match(/<img[^>]+src=["']([^"']+)["'][^>]+id="imgBlkFront"/i) ||
                       html.match(/id="(?:landingImage|imgBlkFront|main-image)"[^>]*src=["']([^"']+)["']/i);
      if (mainImgM && mainImgM[1] && !isGenericOrLogoImage(mainImgM[1])) image = mainImgM[1];
    }

    // 4. Any data-a-dynamic-image containing valid Amazon product images
    if (!image || isGenericOrLogoImage(image)) {
      for (const m of html.matchAll(/data-a-dynamic-image=["']([^"']+)["']/gi)) {
        try {
          const imgs = JSON.parse(m[1].replace(/&quot;/g, '"'));
          const keys = Object.keys(imgs);
          for (const k of keys.reverse()) {
            if (k && !isGenericOrLogoImage(k) && k.includes('/images/I/')) {
              image = k;
              break;
            }
          }
          if (image) break;
        } catch (e) {}
      }
    }

    // 5. Schema.org image
    if (!image || isGenericOrLogoImage(image)) {
      const schemaImgM = html.match(/"image"\s*:\s*\[?\s*"([^"]+)"/i);
      if (schemaImgM && schemaImgM[1] && !isGenericOrLogoImage(schemaImgM[1])) image = schemaImgM[1];
    }

    const badgeM = html.match(/(Lowest\s+price\s+(?:in\s+(?:the\s+|last\s+|past\s+)?\d+\s+days?|ever)|Best\s+price\s+in\s+(?:the\s+|last\s+|past\s+)?\d+\s+days?)/i);
    let badge = badgeM ? badgeM[1].trim() : null;
    if (!badge) {
      const altBadgeM = html.match(/class="[^"]*a-badge-text[^"]*"[^>]*>\s*([^<]*Lowest[^<]*)</i) ||
                        html.match(/"badgeText"\s*:\s*"([^"]*Lowest[^"]*)"/i);
      if (altBadgeM && altBadgeM[1].length < 40) badge = altBadgeM[1].trim();
    }

    const highlights = [];
    function extractBullets(sc) {
      for (const mm of sc.matchAll(/class="a-list-item"[^>]*>([\s\S]*?)<\/span>/g)) {
        const t = mm[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
          .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
        if (t.length > 15 && t.length < 250 && t.split(/\s+/).length >= 3 &&
            !t.toLowerCase().startsWith('make sure') && !t.toLowerCase().startsWith('click') &&
            !/^[\s\W]+$/.test(t)) {
          highlights.push(t);
        }
        if (highlights.length >= 5) break;
      }
    }
    const fbM = html.match(/id="feature-bullets"([\s\S]{0,6000})/);
    if (fbM) extractBullets(fbM[1]);
    if (!highlights.length) {
      const abM = html.match(/id="apex_desktop_feature_bullets[\w-]*"([\s\S]{0,6000})/);
      if (abM) extractBullets(abM[1]);
    }
    if (!highlights.length) {
      const ovM = html.match(/id="productOverview_feature_div"([\s\S]{0,4000})/);
      if (ovM) {
        for (const mm of ovM[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
          const cells = [...mm[1].matchAll(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/g)]
            .map(c => c[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
          if (cells.length >= 2) { highlights.push(`${cells[0]}: ${cells[1]}`); if (highlights.length >= 5) break; }
        }
      }
    }

    // Extract category from breadcrumb
    let category = null;
    const bcM = html.match(/id="wayfinding-breadcrumbs[^"]*"([\s\S]{0,3000})/);
    if (bcM) {
      const links = [...bcM[1].matchAll(/<a[^>]*>([^<]+)<\/a>/g)].map(m => m[1].trim());
      for (const link of links) {
        const mapped = mapAmazonBreadcrumbCategory(link);
        if (mapped) { category = mapped; break; }
      }
    }

    // Star rating + review count — multi-pattern JSON-LD & Regex parsing
    let rating = null;
    let reviewCount = null;

    // Only trust a JSON-LD block whose @type is (or includes) "Product" — the
    // page embeds several ld+json blocks (breadcrumbs, related/sponsored
    // items) and an untyped scan lets whichever one happens to sit later in
    // the HTML silently overwrite the real product's rating with a stranger's.
    const schemaRegex = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while (rating === null && (match = schemaRegex.exec(html)) !== null) {
      try {
        const data = JSON.parse(match[1].trim());
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          const type = item && item['@type'];
          const isProduct = type === 'Product' || (Array.isArray(type) && type.includes('Product'));
          if (isProduct && item.aggregateRating) {
            if (item.aggregateRating.ratingValue != null) rating = parseFloat(item.aggregateRating.ratingValue);
            if (item.aggregateRating.reviewCount || item.aggregateRating.ratingCount) {
              reviewCount = parseInt(item.aggregateRating.reviewCount || item.aggregateRating.ratingCount, 10);
            }
            break;
          }
        }
      } catch (e) {}
    }

    // Regex fallback — scoped to the customer-reviews widget only. An
    // unscoped html.match() grabs the FIRST "X out of 5 stars" anywhere on
    // the page, which can belong to a "customers also viewed" carousel item
    // rather than this product.
    const acrM = html.match(/id="(?:averageCustomerReviews|acrPopover)"([\s\S]{0,1500})/i);
    const acrScope = acrM ? acrM[1] : null;

    if ((rating === null || isNaN(rating)) && acrScope) {
      const ratingM = acrScope.match(/"ratingValue"\s*:\s*"?(\d(?:\.\d)?)"?/i) ||
                      acrScope.match(/(\d(?:\.\d)?)\s+out of 5 stars/i) ||
                      acrScope.match(/(\d(?:\.\d)?)\s+out of 5/i) ||
                      acrScope.match(/class="[^\"]*a-icon-star[^\"]*"[^\>]*>\s*<span[^\>]*>(\d(?:\.\d)?)/i) ||
                      acrScope.match(/a-star-(?:small-)?(\d)-(\d)/i);
      if (ratingM) {
        if (ratingM[2] !== undefined && ratingM[1].length === 1 && ratingM[2].length === 1) {
          rating = parseFloat(`${ratingM[1]}.${ratingM[2]}`);
        } else {
          rating = parseFloat(ratingM[1]);
        }
      }
    }

    if ((reviewCount === null || isNaN(reviewCount)) && acrScope) {
      const reviewM = acrScope.match(/id="acrCustomerReviewText"[^>]*>([\d,]+)\s*ratings?/i) ||
                      acrScope.match(/"ratingCount"\s*:\s*"?([\d,]+)"?/i) ||
                      acrScope.match(/([\d,]+)\s*customer ratings/i) ||
                      html.match(/id="acrCustomerReviewText"[^>]*>([\d,]+)\s*ratings?/i);
      if (reviewM) reviewCount = parseInt(reviewM[1].replace(/,/g, ''), 10);
    }

    // Check low stock (strictly "Only 1 left in stock")
    const lowStockM = html.match(/only\s+(?:1|one)\s+left\s+in\s+stock/i);
    const lowStock = !!lowStockM;

    // Check undeliverable message
    const undeliverable = html.toLowerCase().includes('cannot be shipped to your selected delivery location');

    // Check Out-of-Stock ("Currently unavailable", "We don't know when or if this item will be back in stock")
    // Scoped to the availability widget where possible — an unscoped full-page
    // scan can false-positive on an unrelated "Currently unavailable" related
    // item elsewhere on the page.
    const htmlLower = html.toLowerCase();
    const availM = html.match(/id="availability"([\s\S]{0,600})/i);
    const availLower = availM ? availM[1].toLowerCase() : htmlLower;
    const isOOS = availLower.includes('currently unavailable') ||
                  availLower.includes("don't know when or if this item will be back in stock") ||
                  html.includes('id="outOfStock"') ||
                  html.includes('schema.org/OutOfStock') ||
                  html.includes('schema.org/outOfStock') ||
                  html.includes('"availability":"OutOfStock"') ||
                  html.includes('"availability":"http://schema.org/OutOfStock"');

    // Check clippable Amazon coupons (e.g. "Apply 4% coupon", "Apply ₹50 coupon", "Save 10% with coupon")
    let couponText = null;
    const cLabelM = html.match(/(?:class=["'][^"']*couponLabelText[^"']*["']|id=["']couponText[^"']*["'])[^>]*>([^<]+)/i);
    if (cLabelM && cLabelM[1].trim()) {
      couponText = cLabelM[1].trim().replace(/\s+/g, ' ');
    } else {
      const cApplyM = html.match(/\b(Apply\s+(?:₹|Rs\.?\s*)?\d+(?:%|\s*₹)?\s+coupon)\b/i);
      if (cApplyM && cApplyM[1].trim()) {
        couponText = cApplyM[1].trim();
      } else {
        const cSaveM = html.match(/\b(Save\s+(?:₹|Rs\.?\s*)?\d+(?:%|\s*₹)?\s+(?:with|at\s+checkout\s+with)\s+coupon)\b/i);
        if (cSaveM && cSaveM[1].trim()) {
          couponText = cSaveM[1].trim();
        } else {
          const cPctOffM = html.match(/(\d+%\s*off\s*coupon)/i);
          if (cPctOffM && cPctOffM[1].trim()) {
            couponText = cPctOffM[1].trim();
          }
        }
      }
    }

    // Extract live price & MRP from product page
    let livePrice = null;
    const priceM = html.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i);
    if (priceM) {
      livePrice = parseInt(priceM[1].replace(/,/g, ''), 10);
    }

    let liveMrp = null;
    const mrpTagM = html.match(/class="[^"]*a-text-price[^"]*"[^>]*>[\s\S]*?class="a-offscreen"[^>]*>₹\s*([\d,]+)/i) ||
                    html.match(/class="[^"]*a-text-price[^"]*"[^>]*>[\s\S]*?₹\s*([\d,]+)/i) ||
                    html.match(/M\.R\.P\.[^₹\n]{0,40}₹\s*([\d,]+)/i);
    if (mrpTagM) {
      liveMrp = parseInt(mrpTagM[1].replace(/,/g, ''), 10);
    }

    return { badge, highlights, category, rating, reviewCount, lowStock, undeliverable, isOOS, title, image, couponText, price: livePrice, mrp: liveMrp };
  } catch { return { badge: null, highlights: [], category: null, rating: null, reviewCount: null, lowStock: false, undeliverable: false, isOOS: false, title: null, image: null, couponText: null, price: null, mrp: null }; }
}

// ── DealsPing & DealsHeaven Parsers ──────────────────────────────────────────

function parseDealsPingHtml(html) {
  if (!html) return [];
  // DealsPing embeds RSC chunks in self.__next_f.push([1,"..."])
  const rscMatches = [...html.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)];
  let payload = '';
  if (rscMatches.length > 0) {
    for (const m of rscMatches) {
      try {
        payload += JSON.parse(`"${m[1]}"`);
      } catch (e) {
        payload += m[1];
      }
    }
  } else {
    payload = html;
  }

  // Support both "latest": and legacy "initialDeals":
  let marker = '"latest":';
  let idx = payload.indexOf(marker);
  if (idx === -1) {
    marker = '"initialDeals":';
    idx = payload.indexOf(marker);
  }
  if (idx === -1) return [];

  const start = idx + marker.length;
  let depth = 0;
  let inString = false;
  let escape = false;
  let end = -1;
  for (let i = start; i < payload.length; i++) {
    const ch = payload[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
  }

  if (end === -1) return [];

  try {
    const rawDeals = JSON.parse(payload.slice(start, end));
    if (!Array.isArray(rawDeals)) return [];
    return rawDeals
      .map(d => {
        const store = (d.store || '').toLowerCase();
        const title = decodeHtmlEntities((d.title || '').replace(/\s+/g, ' ').trim());
        const price = typeof d.price === 'number' ? d.price : parseInt(String(d.price || 0).replace(/[^\d]/g, '')) || 0;
        const mrp = typeof d.mrp === 'number' ? d.mrp : parseInt(String(d.mrp || 0).replace(/[^\d]/g, '')) || price;
        const image = d.image || (Array.isArray(d.images) && d.images[0]) || '';
        const link = d.originalLink || d.affiliateLink || '';
        let asin = d.asin;
        if (!asin && link) {
          const m = link.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
          if (m) asin = m[1];
        }
        return {
          id: d.id,
          store,
          title,
          price,
          mrp,
          image,
          link,
          asin: asin ? asin.toUpperCase() : null,
          category: d.category || '',
          highlights: Array.isArray(d.highlights) ? d.highlights : []
        };
      })
      .filter(d => (d.store === 'amazon' || /amazon\.in|amzn\.to/i.test(d.link)) && !!d.asin);
  } catch (e) {
    console.error('Error parsing DealsPing initialDeals:', e.message);
    return [];
  }
}

function parseDealsAndDealsHtml(html) {
  if (!html) return [];
  const rscMatches = [...html.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)];
  let payload = '';
  if (rscMatches.length > 0) {
    for (const m of rscMatches) {
      try {
        payload += JSON.parse(`"${m[1]}"`);
      } catch (e) {
        payload += m[1];
      }
    }
  } else {
    payload = html;
  }

  const marker = '"initialCurrent":';
  const idx = payload.indexOf(marker);
  if (idx === -1) return [];

  const start = idx + marker.length;
  let depth = 0;
  let inString = false;
  let escape = false;
  let end = -1;
  for (let i = start; i < payload.length; i++) {
    const ch = payload[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
  }

  if (end === -1) return [];
  try {
    const parsed = JSON.parse(payload.slice(start, end).trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.error('Failed to parse DealsAndDeals deals JSON:', e.message);
    return [];
  }
}

function parseDealPrixHtml(html) {
  if (!html) return [];
  const cards = html.split(/<div\s+class="deal-card\s*"/i).slice(1);
  const parsed = [];
  for (const card of cards) {
    const endIdx = card.indexOf('</div>\n        </div>');
    const snippet = endIdx !== -1 ? card.slice(0, endIdx + 20) : card.slice(0, 3000);

    const storeM = snippet.match(/class="deal-store-tag[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const store = storeM ? storeM[1].replace(/<[^>]+>/g, '').trim() : '';

    const linkM = snippet.match(/<a[^>]+href="([^"]+)"[^>]*rel="nofollow noopener sponsored"/i) ||
                  snippet.match(/<h3\s+class="deal-title"[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"/i);
    const link = linkM ? decodeHtmlEntities(linkM[1].trim()) : '';

    const titleM = snippet.match(/<h3\s+class="deal-title"[^>]*title="([^"]+)"/i) ||
                   snippet.match(/<h3\s+class="deal-title"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);
    const title = titleM ? decodeHtmlEntities(titleM[1].replace(/<[^>]+>/g, '').trim()) : '';

    const priceM = snippet.match(/class="deal-current-price">₹?([\d,]+)/i);
    const price = priceM ? parseInt(priceM[1].replace(/,/g, ''), 10) : 0;

    const mrpM = snippet.match(/class="deal-mrp-price">₹?([\d,]+)/i);
    const mrp = mrpM ? parseInt(mrpM[1].replace(/,/g, ''), 10) : price;

    const imgM = snippet.match(/<img[^>]+src="([^"]+)"/i);
    const image = imgM ? imgM[1].trim() : '';

    let asin = '';
    const asinM = link.match(/(?:dp|gp\/product|\/d)\/([A-Z0-9]{10})/i);
    if (asinM) asin = asinM[1].toUpperCase();

    if (title && (price > 0 || asin)) {
      parsed.push({ title, price, mrp, link, asin, store, image });
    }
  }
  return parsed;
}

function decodeBase64Safe(str) {
  if (!str) return '';
  try {
    const normalized = decodeURIComponent(str)
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    return atob(normalized + '='.repeat(pad));
  } catch (e) {
    try {
      if (typeof Buffer !== 'undefined') {
        return Buffer.from(decodeURIComponent(str), 'base64').toString('utf8');
      }
    } catch (_) {}
    return '';
  }
}

function parseDealsHeavenHtml(html) {
  if (!html) return [];
  const dealCards = [...html.matchAll(/<article[^>]*class="[^"]*deal-card[^"]*"[^>]*>([\s\S]*?)<\/article>/gi)];
  const parsedDeals = [];
  const seenLinks = new Set();

  for (const match of dealCards) {
    const card = match[1];

    let outboundLink = '';
    const goMatch = card.match(/href="([^"]*\/go\/\?url=([^"&]+)[^"]*)"/i);
    if (goMatch) {
      try {
        outboundLink = decodeBase64Safe(goMatch[2]);
      } catch (e) {
        try { outboundLink = Buffer.from(decodeURIComponent(goMatch[2]), 'base64').toString('utf8'); } catch (_) {}
      }
    }
    if (!outboundLink) continue;

    const linkClean = outboundLink.trim();
    if (seenLinks.has(linkClean.toLowerCase())) continue;
    seenLinks.add(linkClean.toLowerCase());

    let title = '';
    const altMatch = card.match(/<img[^>]*alt="([^"]+)"/i);
    const titleTagMatch = card.match(/<(?:h[2-4]|a)[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/(?:h[2-4]|a)>/i);
    if (altMatch && altMatch[1].length > title.length) title = altMatch[1];
    if (titleTagMatch) {
      const cleanTitle = titleTagMatch[1].replace(/<[^>]+>/g, '').trim();
      if (cleanTitle.length > title.length) title = cleanTitle;
    }
    title = decodeHtmlEntities(title).replace(/\s+/g, ' ').trim();

    let image = '';
    const imgMatch = card.match(/<img[^>]*(?:src|data-src)="([^"]+)"/i);
    if (imgMatch) image = imgMatch[1].trim();

    const priceM = card.match(/class="[^"]*(?:final-price|deal-price|current-price|price-row|price)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/i);
    let price = 0;
    if (priceM) {
      const pm = priceM[1].match(/(?:₹|&#8377;|Rs\.?)\s*([0-9,]+)/i);
      if (pm) price = parseInt(pm[1].replace(/,/g, ''));
    }

    const mrpM = card.match(/class="[^"]*(?:original-price|deal-mrp|mrp|regular-price|old-price)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/i);
    let mrp = price;
    if (mrpM) {
      const mm = mrpM[1].match(/(?:₹|&#8377;|Rs\.?)\s*([0-9,]+)/i);
      if (mm) mrp = parseInt(mm[1].replace(/,/g, ''));
    }

    const isAmazon = /amazon\.in|amzn\.to|amazon\.com/i.test(outboundLink);
    let asin = null;
    if (isAmazon) {
      const asinM = outboundLink.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      if (asinM) asin = asinM[1].toUpperCase();
    }

    parsedDeals.push({
      title,
      link: outboundLink,
      image,
      price,
      mrp,
      isAmazon,
      asin
    });
  }

  return parsedDeals;
}

function parseDealsSpyHtml(html) {
  if (!html) return [];
  const rawArticles = html.split('<article').slice(1);
  const parsedDeals = [];
  const seenLinks = new Set();

  for (const raw of rawArticles) {
    const art = '<article' + raw.split('</article>')[0] + '</article>';

    let destUrl = '';
    const utmMatch = art.match(/utm_content=([A-Za-z0-9+/=]+)/i);
    if (utmMatch) {
      try {
        destUrl = decodeBase64Safe(utmMatch[1]);
      } catch (e) {
        try { destUrl = Buffer.from(utmMatch[1], 'base64').toString('utf8'); } catch (_) {}
      }
    }
    if (!destUrl) continue;

    const linkClean = destUrl.trim();
    if (seenLinks.has(linkClean.toLowerCase())) continue;
    seenLinks.add(linkClean.toLowerCase());

    let saveObj = null;
    const saveMatch = art.match(/data-ds-save='([^']+)'/i) || art.match(/data-save="([^"]+)"/i);
    if (saveMatch) {
      try {
        const decoded = saveMatch[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
        saveObj = JSON.parse(decoded);
      } catch {}
    }

    let title = saveObj?.title || '';
    if (!title) {
      const titleMatch = art.match(/<h3><a[^>]*>(.*?)<\/a><\/h3>/i);
      if (titleMatch) title = titleMatch[1].replace(/<[^>]+>/g, '').trim();
    }
    title = decodeHtmlEntities(title).replace(/\s+/g, ' ').trim();
    if (!title) continue;

    // Image URL: extract clean .webp image directly without any overlay/background classes
    let image = saveObj?.img || '';
    if (!image) {
      const imgMatch = art.match(/<img[^>]+src="([^">]+\.webp)"[^>]*>/i);
      if (imgMatch) image = imgMatch[1];
    }

    let price = 0;
    if (saveObj?.price) {
      price = parsePrice(saveObj.price) || 0;
    }
    if (!price) {
      const p1 = art.match(/class="c-pricepill">([^<]+)/i);
      const p2 = art.match(/class="c-card-row">[\s\S]*?<b>([^<]+)<\/b>/i);
      const p3 = art.match(/data-price="([^"]+)"/i);
      if (p1) price = parsePrice(p1[1]) || 0;
      else if (p2) price = parsePrice(p2[1]) || 0;
      else if (p3) price = parsePrice(p3[1]) || 0;
    }

    let mrp = 0;
    // 1. Explicit <s> tag (e.g. c-card top carousel)
    const sMatch = art.match(/class="ss-mrp"[^>]*>([\s\S]*?)<\/s>/i) ||
                   art.match(/<s>[\s\S]*?<span[^>]*>MRP\s*<\/span>([^<]+)<\/s>/i) ||
                   art.match(/<s>([\s\S]*?)<\/s>/i);
    if (sMatch) {
      const parsedMrp = parsePrice(sMatch[1]);
      if (parsedMrp && parsedMrp > price) mrp = parsedMrp;
    }

    // 2. ss-save tag (e.g. c-tile grid: <span class="ss-save">Save ₹11,369</span>)
    if (!mrp || mrp <= price) {
      const saveMatch = art.match(/class="ss-save"[^>]*>[\s\S]*?Save\s*₹?([\d,]+)/i);
      if (saveMatch && price > 0) {
        const savings = parsePrice(saveMatch[1]);
        if (savings > 0) mrp = price + savings;
      }
    }

    // 3. Discount percentage (data-pct="79", <em>−79%</em>, c-card-drop, or JSON pct)
    if (!mrp || mrp <= price) {
      let pct = 0;
      const pctAttr = art.match(/data-pct="(\d+)"/i);
      const pctEm = art.match(/<em>[−-]?(\d+)%<\/em>/i);
      const pctDrop = art.match(/class="c-card-drop">[\s\S]*?[−-](\d+)%/i);
      const pctJson = art.match(/"pct":\s*(\d+)/i);

      if (pctAttr) pct = parseInt(pctAttr[1], 10);
      else if (pctEm) pct = parseInt(pctEm[1], 10);
      else if (pctDrop) pct = parseInt(pctDrop[1], 10);
      else if (pctJson) pct = parseInt(pctJson[1], 10);

      if (pct > 0 && pct < 100 && price > 0) {
        mrp = Math.round(price / (1 - pct / 100));
      }
    }

    if (!mrp || mrp < price) mrp = price;

    const isAmazon = /amazon\.in|amzn\.to|amazon\.com/i.test(destUrl);
    let asin = null;
    if (isAmazon) {
      const asinM = destUrl.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      if (asinM) asin = asinM[1].toUpperCase();
    }

    parsedDeals.push({
      title,
      link: destUrl,
      image,
      price,
      mrp,
      isAmazon,
      asin
    });
  }

  return parsedDeals;
}

async function scrapeIfsNonAmazonDeals(env) {
  const targetUrls = [
    'https://www.indiafreestuff.in/deals',
    'https://www.indiafreestuff.in/trending'
  ];

  const candidateMap = new Map();
  for (const targetUrl of targetUrls) {
    try {
      const r = await fetchWithProxy(targetUrl, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } }, 20000, env);
      if (!r.ok) continue;
      const html = await r.text();
      const blocks = html.split(/<div class="product-item/g);
      
      for (let i = 1; i < blocks.length; i++) {
        const block = blocks[i];
        
        // Check if block contains any supported stores
        const storeMatch = block.match(/\/stores\/(flipkart|myntra|ajio|shopsy|meesho|nykaa|tatacliq)/i);
        if (!storeMatch) continue;
        const store = storeMatch[1].toLowerCase();

        const titleM = block.match(/class="item-title"[^>]*>\s*([^<]{5,}?)\s*<\/a>/i);
        if (!titleM) continue;
        let title = decodeHtmlEntities(titleM[1].replace(/\s+/g,' ').trim());
        title = title.replace(/\s*Rs\.\s*[\d,]+\s*[-–]\s*(?:Flipkart|Myntra|Ajio|Shopsy|Meesho|Nykaa|TataCliq)\s*$/i, '').trim();
        if (!title || title.length < 5) continue;

        const thumbM = block.match(/data-original="([^"]+)"/i) || block.match(/src="([^"]+)"/i);
        const image = thumbM ? thumbM[1] : '';

        const priceM = block.match(/class="new-price"[\s\S]*?fa-inr[^>]*><\/i>\s*([\d,]+)/i);
        const mrpM   = block.match(/class="old-price"[\s\S]*?fa-inr[^>]*><\/i>\s*([\d,]+)/i);
        const priceVal = priceM ? parseInt(priceM[1].replace(/,/g,'')) : 0;
        const mrpVal   = mrpM   ? parseInt(mrpM[1].replace(/,/g,''))   : priceVal;
        
        const price = priceVal > 0 ? '₹' + priceVal.toLocaleString('en-IN') : '';
        const mrp = mrpVal > 0 ? '₹' + mrpVal.toLocaleString('en-IN') : price;

        const rtoM = block.match(/href="https?:\/\/www\.indiafreestuff\.in\/\?rto=([^"]+)"/i);
        if (!rtoM) continue;
        const rtoParam = rtoM[1];

        if (!candidateMap.has(rtoParam)) {
          candidateMap.set(rtoParam, { title, image, price, mrp, rtoParam, store });
        }
      }
    } catch (e) {
      console.error(`Non-Amazon IFS fetch failed for ${targetUrl}:`, e.message);
    }
  }

  const candidates = Array.from(candidateMap.values());

  // Resolve target URLs (limit to 15 candidates to prevent hitting Cloudflare subrequest limits)
  const syncLimit = Math.min(candidates.length, 15);
  const targetCandidates = candidates.slice(0, syncLimit);

  const resolved = [];
  const chunkSize = 2;
  for (let i = 0; i < targetCandidates.length; i += chunkSize) {
    const chunk = targetCandidates.slice(i, i + chunkSize);
    const chunkResolved = await Promise.all(chunk.map(async (item) => {
      let resolvedUrl = '';
      const cacheKey = `ifs_rto:${item.rtoParam}`;
      if (env.KV) {
        try {
          const cached = await env.KV.get(cacheKey);
          if (cached) {
            const parsed = JSON.parse(cached);
            if (parsed.resolvedUrl || parsed.targetUrl) {
              return { ...item, link: parsed.resolvedUrl || parsed.targetUrl };
            }
          }
        } catch (e) {}
      }
      try {
        const redirTarget = `https://www.indiafreestuff.in/?rto=${item.rtoParam}`;
        const red = await fetchWithProxy(redirTarget, {
          headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] },
        }, 20000, env);
        resolvedUrl = red ? (red.headers.get('decodo-resolved-url') || red.headers.get('scrape.do-resolved-url') || red.headers.get('zr-final-url') || red.headers.get('sa-final-url') || red.headers.get('cb_url') || red.headers.get('location') || red.url || '') : '';
        if (env.KV && resolvedUrl) {
          await env.KV.put(cacheKey, JSON.stringify({ resolvedUrl }), { expirationTtl: 86400 }).catch(() => {});
        }
      } catch (err) {}
      return { ...item, link: resolvedUrl };
    }));
    resolved.push(...chunkResolved);
  }

  return resolved.filter(item => {
    if (!item.link) return false;
    const l = item.link.toLowerCase();
    return l.includes('flipkart.com') || l.includes('fkrt.it') || l.includes('fktr.in') ||
           l.includes('myntra.com') || l.includes('ajio.com') || l.includes('shopsy.in') ||
           l.includes('meesho.com') || l.includes('nykaa.com') || l.includes('tatacliq.com');
  });
}

async function scrapeOfferTagNonAmazonDeals(env) {
  const otPages = [
    'https://www.offertag.in/?_cb=' + Date.now(),
    'https://www.offertag.in/loot-deals?_cb=' + Date.now(),
    'https://www.offertag.in/top-deals?_cb=' + Date.now(),
  ];

  const otHeaders = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-IN,en;q=0.9',
    'Cache-Control': 'no-cache'
  };

  const results = await Promise.allSettled(
    otPages.map(async pageUrl => {
      try {
        let r = await fetchWithTimeout(pageUrl, { headers: otHeaders }, 15000);
        if (!r.ok) {
          r = await fetchWithProxy(pageUrl, { headers: otHeaders }, 15000, env);
        }
        if (!r.ok) return [];
        const html = await r.text();
        return parseOfferTagHtml(html);
      } catch (e) {
        console.error(`OfferTag Non-Amazon page fetch failed (${pageUrl}):`, e.message);
        return [];
      }
    })
  );

  const seenLinks = new Set();
  const nonAmzDeals = [];

  for (const res of results) {
    if (res.status !== 'fulfilled') continue;
    for (const deal of res.value) {
      if (!deal.link) continue;
      const linkLow = deal.link.toLowerCase();
      if (seenLinks.has(linkLow)) continue;
      seenLinks.add(linkLow);

      // Skip Amazon deals (handled by dedicated Amazon pipeline)
      if (linkLow.includes('amazon.in') || linkLow.includes('amazon.com') || linkLow.includes('amzn.to') || linkLow.includes('amazn.lt') || linkLow.includes('link.amazon')) continue;

      // Filter supported Non-Amazon stores
      const isSupportedStore = linkLow.includes('flipkart') || linkLow.includes('fkrt') ||
        linkLow.includes('myntra') || linkLow.includes('myntr.it') ||
        linkLow.includes('ajio') || linkLow.includes('ajiio.in') ||
        linkLow.includes('meesho') || linkLow.includes('shopsy') ||
        linkLow.includes('nykaa') || linkLow.includes('tatacliq') ||
        linkLow.includes('jiomart');

      if (!isSupportedStore) continue;

      nonAmzDeals.push({
        title: deal.title,
        link: deal.link,
        image: deal.image || 'images/dealbuster_icon.png',
        price: deal.price > 0 ? '₹' + deal.price.toLocaleString('en-IN') : '',
        mrp: deal.mrp > 0 ? '₹' + deal.mrp.toLocaleString('en-IN') : (deal.price > 0 ? '₹' + deal.price.toLocaleString('en-IN') : ''),
        store: deal.store || detectStore(deal.link),
        category: deal.category || detectCategoryFromTitle(deal.title)
      });
    }
  }

  return nonAmzDeals;
}

// Note: DealsPing is used exclusively for Amazon deals. Non-Amazon deals from DealsPing are omitted.

async function scrapeDealsHeavenNonAmazonDeals(env) {
  return [];
}

async function scrapeDealsSpyNonAmazonDeals(env) {
  return [];
}

async function scrapeAndSyncDealsPing(env, limit = 25) {
  let html;
  try {
    const targetUrl = 'https://dealsping.in/';
    const r = await fetchWithProxy(targetUrl, {
      headers: {
        'User-Agent': AMZ_HEADERS['User-Agent'],
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    }, 20000, env);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    html = await r.text();
  } catch (e) {
    const msg = `DealsPing fetch failed: ${e.message}`;
    console.error(msg);
    await saveSyncError('DealsPing', msg, env);
    await recordScraperStatus('dealsping', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  let allDeals = [];
  try {
    allDeals = parseDealsPingHtml(html);
  } catch (e) {
    const msg = `DealsPing parse failed: ${e.message}`;
    await saveSyncError('DealsPing', msg, env);
    await recordScraperStatus('dealsping', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const amazonDeals = allDeals.filter(d => (d.store === 'amazon' || /amazon\.in|amzn\.to/i.test(d.link)) && d.asin);

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const blockedBrands = await getBlockedBrands(env);

  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
  const seenThisRun = new Set();

  const TAG = getWebTag(env);
  const added = [];
  const updated = [];

  for (const deal of amazonDeals) {
    const asin = deal.asin;
    if (!asin) continue;
    const asinUpper = asin.toUpperCase();
    if (deletedSet.has(asinUpper)) continue;
    if (seenThisRun.has(asinUpper)) continue;
    seenThisRun.add(asinUpper);
    if (isBrandBlocked(deal.title, blockedBrands)) continue;

    const parsedPriceVal = parsePrice(deal.price);
    const price = parsedPriceVal || 0;
    if (price <= 0) continue;

    const parsedMrpVal = parsePrice(deal.mrp);
    const mrp = parsedMrpVal || price;
    if (!isValidDealPrice(price, mrp)) continue;
    const discNum = mrp > price ? Math.round((1 - price / mrp) * 100) : 0;
    if (discNum >= 100) continue;
    const priceStr = '₹' + price.toLocaleString('en-IN');
    const mrpStr = '₹' + mrp.toLocaleString('en-IN');
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const link = `${baseLink}?tag=${TAG}`;

    const category = detectCategoryFromTitle(deal.title);

    if (existingByAsin.has(asinUpper)) {
      const existing = existingByAsin.get(asinUpper);
      if (isDead(existing)) continue;
      const existingPrice = parsePrice(existing.price);
      const newPrice = parsePrice(priceStr);

      if (isValidPriceDrop(existingPrice, newPrice)) {
        const priceHistory = appendPriceHistory(existing, priceStr);
        const updatedProduct = { ...existing, price: priceStr, mrp: mrpStr, disc: discStr, link, outOfStock: false, priceHistory };
        const origPrice = parsePrice(existing.originalPrice || existing.price);
        if (origPrice && newPrice && shouldDemote(origPrice, newPrice)) {
          updatedProduct.priceIncreased = true;
        } else {
          delete updatedProduct.priceIncreased;
        }
        updated.push(updatedProduct);
      }
    } else {
      if (added.length >= limit) continue;
      const image = deal.image || asinImage(asin);
      const lowestText = extractLowestPriceText(deal.title) || null;

      added.push({
        id: `dp_${Date.now()}_${added.length}`,
        asin: asinUpper,
        title: deal.title,
        price: priceStr,
        mrp: mrpStr,
        disc: discStr,
        image,
        link,
        category,
        highlights: deal.highlights && deal.highlights.length ? deal.highlights : ['Great deal on Amazon'],
        lowestPriceText: lowestText,
        featured: false,
        outOfStock: false,
        order: 0,
        addedAt: new Date().toISOString(),
        originalPrice: priceStr,
        source: 'dealsping'
      });
    }
  }

  if (added.length === 0 && updated.length === 0) {
    await clearSyncError('DealsPing', env);
    await recordScraperStatus('dealsping', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'No new or updated DealsPing deals.' };
  }

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);

  const updatedAsinSet = new Set(updated.map(u => u.asin));
  const merged = products.map(p => updatedAsinSet.has(p.asin) ? updated.find(u => u.asin === p.asin) : p);
  const final = await capLiveAndBury([...added, ...merged], env);

  const msg = `DealsPing sync: +${added.length} new, ${updated.length} updated`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('DealsPing', env);
  await recordScraperStatus('dealsping', 'working', msg, added.length, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price DealsPing post failed:', e.message));
  }

  return { success: true, added: added.length, updated: updated.length, message: msg, addedProducts: added };
}

async function scrapeAndSyncDealsHeaven(env, limit = 25) {
  return { success: true, count: 0, message: 'DealsHeaven scraper has been retired.' };
}

async function _deprecated_scrapeAndSyncDealsHeaven(env, limit = 25) {
  let html;
  try {
    return { success: true, count: 0 };
  } catch (e) {
    const msg = `DealsHeaven fetch failed: ${e.message}`;
    console.error(msg);
    return { success: false, count: 0, message: msg };
  }

  let allDeals = [];
  try {
    allDeals = parseDealsHeavenHtml(html);
  } catch (e) {
    const msg = `DealsHeaven parse failed: ${e.message}`;
    await saveSyncError('DealsHeaven', msg, env);
    await recordScraperStatus('dealsheaven', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const amazonDeals = allDeals.filter(d => d.isAmazon && d.asin);

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const blockedBrands = await getBlockedBrands(env);

  // Build ASIN → product index
  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
  const seenThisRun = new Set();

  const TAG = getWebTag(env);
  const added = [];
  const updated = [];

  for (const deal of amazonDeals) {
    const asin = deal.asin;
    if (!asin) continue;
    const asinUpper = asin.toUpperCase();
    if (deletedSet.has(asinUpper)) continue;
    if (seenThisRun.has(asinUpper)) continue;
    seenThisRun.add(asinUpper);
    if (isBrandBlocked(deal.title, blockedBrands)) continue;

    const parsedPriceVal = parsePrice(deal.price);
    const price = parsedPriceVal || 0;
    if (price <= 0) continue;

    const parsedMrpVal = parsePrice(deal.mrp);
    const mrp = parsedMrpVal || price;
    if (!isValidDealPrice(price, mrp)) continue;
    const discNum = mrp > price ? Math.round((1 - price / mrp) * 100) : 0;
    if (discNum >= 100) continue;
    const priceStr = '₹' + price.toLocaleString('en-IN');
    const mrpStr = '₹' + mrp.toLocaleString('en-IN');
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const link = `${baseLink}?tag=${TAG}`;

    const category = detectCategoryFromTitle(deal.title);
    const highlights = [];

    if (existingByAsin.has(asinUpper)) {
      const existing = existingByAsin.get(asinUpper);
      if (isDead(existing)) continue;
      const existingPrice = parsePrice(existing.price);
      const newPrice = parsePrice(priceStr);

      if (isValidPriceDrop(existingPrice, newPrice)) {
        const priceHistory = appendPriceHistory(existing, priceStr);
        const updatedProduct = { ...existing, price: priceStr, mrp: mrpStr, disc: discStr, link, outOfStock: false, priceHistory };
        const origPrice = parsePrice(existing.originalPrice || existing.price);
        if (origPrice && newPrice && shouldDemote(origPrice, newPrice)) {
          updatedProduct.priceIncreased = true;
        } else {
          delete updatedProduct.priceIncreased;
        }
        updated.push(updatedProduct);
      }
    } else {
      if (added.length >= limit) break;
      const image = deal.image || asinImage(asin);

      const isUpto = hasUptoOffInTitle(deal.title);
      const lowestText = extractLowestPriceText(deal.title);
      added.push({
        id: `dh_${Date.now()}_${added.length}`,
        asin, title: deal.title || '', price: priceStr, mrp: mrpStr, disc: discStr,
        image, link, category, highlights, lowestPriceText: lowestText || null, featured: false,
        hidden: isUpto ? true : false,
        isUptoDeal: isUpto ? true : undefined,
        outOfStock: false,
        order: 0, addedAt: new Date().toISOString(), originalPrice: priceStr,
      });
    }
  }

  if (added.length === 0 && updated.length === 0) {
    await clearSyncError('DealsHeaven', env);
    await recordScraperStatus('dealsheaven', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'No new or updated DealsHeaven deals.' };
  }

  const updatedByAsin = new Map(updated.map(p => [p.asin.toUpperCase(), p]));
  const base = products.map(p => (p.asin && updatedByAsin.get(p.asin.toUpperCase())) || p);

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const final = await capLiveAndBury([...added, ...base], env);
  const msg = `DealsHeaven sync: +${added.length} new, ${updated.length} updated`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('DealsHeaven', env);
  await recordScraperStatus('dealsheaven', 'working', msg, added.length, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price DealsHeaven post failed:', e.message));
    for (const p of lowestDeals) {
      const b = p.lowestPriceText || 'Lowest Price Deal';
      notifyAdminPush(`🔥 DealsHeaven: ${b}!`, `${p.price ? p.price + ' - ' : ''}${p.title ? p.title.slice(0, 90) : ''}`, env).catch(() => {});
    }
  }

  return { success: true, added: added.length, updated: updated.length, message: msg, addedProducts: added };
}

async function scrapeAndSyncDealsSpy(env, limit = 25) {
  return { success: true, count: 0, message: 'DealSpy scraper has been retired.' };
}

async function _deprecated_scrapeAndSyncDealsSpy(env, limit = 25) {
  let html = '';
  try {
    return { success: true, count: 0 };
  } catch (e) {
    const msg = `DealsSpy fetch failed: ${e.message}`;
    console.error(msg);
    return { success: false, count: 0, message: msg };
  }

  let allDeals = [];
  try {
    allDeals = parseDealsSpyHtml(html);
  } catch (e) {
    const msg = `DealsSpy parse failed: ${e.message}`;
    await saveSyncError('DealsSpy', msg, env);
    await recordScraperStatus('dealspy', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const amazonDeals = allDeals.filter(d => d.isAmazon && d.asin);

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const blockedBrands = await getBlockedBrands(env);

  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
  const seenThisRun = new Set();

  const TAG = getWebTag(env);
  const added = [];
  const updated = [];

  for (const deal of amazonDeals) {
    const asin = deal.asin;
    if (!asin) continue;
    const asinUpper = asin.toUpperCase();
    if (deletedSet.has(asinUpper)) continue;
    if (seenThisRun.has(asinUpper)) continue;
    seenThisRun.add(asinUpper);
    if (isBrandBlocked(deal.title, blockedBrands)) continue;

    const parsedPriceVal = parsePrice(deal.price);
    const price = parsedPriceVal || 0;
    if (price <= 0) continue;

    const parsedMrpVal = parsePrice(deal.mrp);
    const mrp = parsedMrpVal || price;
    if (!isValidDealPrice(price, mrp)) continue;
    const discNum = mrp > price ? Math.round((1 - price / mrp) * 100) : 0;
    if (discNum >= 100) continue;
    const priceStr = '₹' + price.toLocaleString('en-IN');
    const mrpStr = '₹' + mrp.toLocaleString('en-IN');
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const link = `${baseLink}?tag=${TAG}`;

    const category = detectCategoryFromTitle(deal.title);
    const highlights = [];

    if (existingByAsin.has(asinUpper)) {
      const existing = existingByAsin.get(asinUpper);
      if (isDead(existing)) continue;
      const existingPrice = parsePrice(existing.price);
      const newPrice = parsePrice(priceStr);

      const isGoodDrop = isValidPriceDrop(existingPrice, newPrice);
      const needsDiscFix = (existing.disc === '0%' || existing.disc === '-0%' || parsePrice(existing.mrp) <= parsePrice(existing.price)) && discNum > 0 && newPrice && newPrice >= 10;
      if (isGoodDrop || needsDiscFix) {
        const priceHistory = isGoodDrop ? appendPriceHistory(existing, priceStr) : (existing.priceHistory || []);
        const updatedProduct = { ...existing, price: priceStr, mrp: mrpStr, disc: discStr, link, outOfStock: false, priceHistory };
        const origPrice = parsePrice(existing.originalPrice || existing.price);
        if (origPrice && newPrice && shouldDemote(origPrice, newPrice)) {
          updatedProduct.priceIncreased = true;
        } else {
          delete updatedProduct.priceIncreased;
        }
        updated.push(updatedProduct);
      }
    } else {
      if (added.length >= limit) break;
      const image = deal.image || asinImage(asin);

      const isUpto = hasUptoOffInTitle(deal.title);
      const lowestText = extractLowestPriceText(deal.title);
      added.push({
        id: `ds_${Date.now()}_${added.length}`,
        asin, title: deal.title || '', price: priceStr, mrp: mrpStr, disc: discStr,
        image, link, category, highlights, lowestPriceText: lowestText || null, featured: false,
        hidden: isUpto ? true : false,
        isUptoDeal: isUpto ? true : undefined,
        outOfStock: false,
        order: 0, addedAt: new Date().toISOString(), originalPrice: priceStr,
      });
    }
  }

  if (added.length === 0 && updated.length === 0) {
    await clearSyncError('DealsSpy', env);
    await recordScraperStatus('dealspy', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'No new or updated DealsSpy deals.' };
  }

  const updatedByAsin = new Map(updated.map(p => [p.asin.toUpperCase(), p]));
  const base = products.map(p => (p.asin && updatedByAsin.get(p.asin.toUpperCase())) || p);

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const final = await capLiveAndBury([...added, ...base], env);
  const msg = `DealsSpy sync: +${added.length} new, ${updated.length} updated`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('DealsSpy', env);
  await recordScraperStatus('dealspy', 'working', msg, added.length, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price DealsSpy post failed:', e.message));
    for (const p of lowestDeals) {
      const b = p.lowestPriceText || 'Lowest Price Deal';
      notifyAdminPush(`🔥 DealsSpy: ${b}!`, `${p.price ? p.price + ' - ' : ''}${p.title ? p.title.slice(0, 90) : ''}`, env).catch(() => {});
    }
  }

  return { success: true, added: added.length, updated: updated.length, message: msg, addedProducts: added };
}

// Helper to extract original URL from CueLinks URL
function getOriginalUrl(url) {
  if (url.includes('linksredirect.com')) {
    try {
      const u = new URL(url);
      return u.searchParams.get('url') || url;
    } catch (e) {
      return url;
    }
  }
  return url;
}

// Helper to strip feed error prefixes (e.g. "[Image Error]", "[MRP Error]", "[Error]") from titles
function sanitizeTitle(title) {
  if (!title || typeof title !== 'string') return '';
  return title
    .replace(/\[\s*[^\]]*Error\s*\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Helper to check if title contains "upto X% off", "min/minimum X% off", "% off from", etc.
function hasUptoOffInTitle(title) {
  if (!title || typeof title !== 'string') return false;
  return /\b(?:up\s*to|upto|min(?:imum)?)\s*\d+\s*(?:%|percent)?\s*(?:to\s*\d+\s*(?:%|percent)?)?\s*off\b/i.test(title) ||
         (/\b(?:up\s*to|upto|min(?:imum)?)\s*\d+\s*%\b/i.test(title) && /\boff\b/i.test(title)) ||
         /\b\d+\s*%\s*off\s*(?:from|onwards|starting)\b/i.test(title) ||
         /\b(?:starting\s*from|from)\s*₹?\s*\d+\s*(?:with|and)?\s*\d+\s*%\s*off\b/i.test(title) ||
         /\b\d+\s*%\s*to\s*\d+\s*%\s*off\b/i.test(title);
}

// Helper to check if a deal message/text indicates an "upto" or "minimum % off" deal
function isUptoDealText(text) {
  if (!text || typeof text !== 'string') return false;
  if (hasUptoOffInTitle(text)) return true;
  return /\b(?:up\s*to|upto|min(?:imum)?)\s*\d+\s*(?:%|percent)\b/i.test(text) ||
         /\b(?:up\s*to|upto|min(?:imum)?)\b[^\n]{0,40}\b(?:off|discount|starting|sale|deals?)\b/i.test(text) ||
         /\b(?:off|discount|sale)\b[^\n]{0,40}\b(?:up\s*to|upto|min(?:imum)?)\b/i.test(text);
}

// Universal link extractor: extracts ANY link (short, long, plain domain) without restriction
function extractAnyUrls(text, msg = {}) {
  const urls = [];
  const entities = msg.entities || msg.caption_entities || [];
  for (const ent of entities) {
    if (ent.type === 'text_link' && ent.url) {
      if (!urls.includes(ent.url)) urls.push(ent.url);
    } else if (ent.type === 'url') {
      const raw = (text || '').slice(ent.offset, ent.offset + ent.length).trim();
      if (raw && !urls.includes(raw)) urls.push(raw);
    }
  }
  for (const m of (text || '').matchAll(/https?:\/\/[^\s<>"')]+/gi)) {
    if (!urls.includes(m[0])) urls.push(m[0]);
  }
  if (!urls.length) {
    for (const m of (text || '').matchAll(/\b(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(?:\/[^\s<>"')]+)?/gi)) {
      const u = m[0].startsWith('http') ? m[0] : `https://${m[0]}`;
      if (!urls.includes(u)) urls.push(u);
    }
  }
  return urls;
}

// Hand-built fallback — used when CUELINKS_API_KEY isn't configured, or the
// real API call fails/errors (network issue, outage). Strictly no worse than
// what this function did before the real API integration existed.
function buildManualCueLink(url, env = {}) {
  const pubId = (env && env.CUELINKS_PUB_ID) || '268568';
  return `https://linksredirect.com/?pub_id=${pubId}&subid=dealbuster&url=${encodeURIComponent(url)}`;
}

// Converts a scraped merchant URL into a real tracked CueLinks affiliate link,
// and asks CueLinks' AI to clean up the (often SEO-stuffed) scraped title —
// via /links/monetize, a strict superset of /links/convert (same
// link/affiliated fields, plus title/ai_rewritten). Non-Amazon deals only —
// Amazon never touches CueLinks and this isn't wired into that pipeline.
// Returns { link, title, affiliated }:
//   affiliated === true  → real tracking_url from CueLinks, confirmed active campaign
//   affiliated === false → CueLinks' v3 API doesn't recognize this URL as
//                          affiliated for this key's channel. NOT currently
//                          trusted as "definitely a dead link" — verified
//                          2026-08-21 that even known-good, currently-live
//                          Flipkart product URLs (site already earns commission
//                          on Flipkart via the legacy pub_id-based link) come
//                          back affiliated:false here, meaning the v3 API key's
//                          channel likely isn't recognized/approved for Flipkart
//                          in CueLinks' newer campaign system yet, separate from
//                          the older pub_id auth. Falls back to the manual link
//                          wrap rather than skipping publishing — do NOT change
//                          this to skip-on-false until affiliated:true has been
//                          confirmed working on at least one real deal.
//   affiliated === null  → key not configured, or the API call itself failed —
//                          same link fallback either way.
// Title always falls back to the original scraped title on any uncertainty —
// per CueLinks' own docs, "If the AI service is unavailable, the original
// title is returned... the request never fails due to AI," so this mirrors
// ── EarnKaro Link Converter API ──────────────────────────────────────────────
async function convertToEarnKaro(dealText, env) {
  const token = (env.EARNKARO_API_TOKEN || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJfaWQiOiI2YTk0ZTM2Y2ZhNjMxOWMyMmVhMzkyMDkiLCJlYXJua2FybyI6IjEwMjk5MjIiLCJpYXQiOjE3ODgxODg1Mzl9.2XEPFAfOL8X9s7yoCu2aAMKB2-iBZF8g_BuDRXgoB_o').trim();
  if (!token || !dealText) return null;
  try {
    const res = await fetchWithTimeout('https://ekaro-api.affiliaters.in/api/converter/public', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        deal: dealText,
        convert_option: 'convert_only'
      })
    }, 15000);

    if (res.ok) {
      const data = await res.json();
      if (data?.success === 1 && data?.data) {
        return data.data;
      }
    } else {
      const errText = await res.text().catch(() => '');
      console.log(`EarnKaro API returned ${res.status}: ${errText.slice(0, 200)}`);
    }
  } catch (e) {
    console.error('EarnKaro conversion failed:', e.message);
  }
  return null;
}

async function resolveCanonicalProductUrl(inputUrl) {
  if (!inputUrl) return inputUrl;
  let currentUrl = inputUrl.trim();

  // 1. Direct dl= or url= extraction
  const dlMatch = currentUrl.match(/[?&](?:dl|url)=([^&]+)/i);
  if (dlMatch) {
    try {
      const decoded = decodeURIComponent(dlMatch[1]);
      if (decoded.startsWith('http') || decoded.includes('flipkart') || decoded.includes('myntra') || decoded.includes('ajio')) {
        currentUrl = decoded;
      }
    } catch(e) {}
  }

  // 2. Follow short link redirects (up to 4 hops)
  const isRedirectDomain = /fktr\.in|fkrt\.co|fkrt\.cc|ekaro\.in|bit\.ly|tinyurl\.com|myntr\.it|ajiio\.in|linkredirect\.in|linksredirect\.com/i.test(currentUrl);
  if (isRedirectDomain) {
    try {
      let hops = 0;
      while (hops < 4) {
        hops++;
        const res = await fetchWithTimeout(currentUrl, { redirect: 'manual' }, 5000);
        const loc = res.headers.get('location');
        if (loc) {
          const resolvedLoc = new URL(loc, currentUrl).href;
          currentUrl = resolvedLoc;
          const locDl = currentUrl.match(/[?&](?:dl|url)=([^&]+)/i);
          if (locDl) {
            try {
              const decoded = decodeURIComponent(locDl[1]);
              if (decoded.startsWith('http') || decoded.includes('flipkart') || decoded.includes('myntra') || decoded.includes('ajio')) {
                currentUrl = decoded;
                break;
              }
            } catch(e) {}
          }
        } else {
          break;
        }
      }
    } catch(e) {}
  }

  // 3. Second check for dl= or url=
  const dlMatch2 = currentUrl.match(/[?&](?:dl|url)=([^&]+)/i);
  if (dlMatch2) {
    try {
      const decoded = decodeURIComponent(dlMatch2[1]);
      if (decoded.startsWith('http') || decoded.includes('flipkart') || decoded.includes('myntra') || decoded.includes('ajio')) {
        currentUrl = decoded;
      }
    } catch(e) {}
  }

  // 4. Flipkart canonical normalization
  if (currentUrl.toLowerCase().includes('flipkart.com') || currentUrl.toLowerCase().includes('dl.flipkart.com')) {
    const pidMatch = currentUrl.match(/[?&]pid=([A-Z0-9]{16})/i);
    if (pidMatch) {
      currentUrl = `https://www.flipkart.com/product/p/itme?pid=${pidMatch[1]}`;
    } else {
      currentUrl = currentUrl.replace('dl.flipkart.com/dl/', 'www.flipkart.com/');
    }
  }

  return currentUrl;
}

async function convertToEarnKaroLink(url, env) {
  if (!url) return null;
  const canonical = await resolveCanonicalProductUrl(url);
  const convertedText = await convertToEarnKaro(canonical, env);
  if (convertedText) {
    const match = convertedText.match(/https?:\/\/[^\s]+/i);
    if (match) return match[0];
  }
  return null;
}

// ── ExtraPe Link Converter API (Primary for non-Amazon, EarnKaro backup) ─────
const DEFAULT_EXTRAPE_ACCESS_TOKEN = 'eyJraWQiOiJlYzc3YmE5YS1jNzhiLTQyOTQtYWIyOC0yNDIwYzc5YjMwMDUiLCJ0eXAiOiJKV1QiLCJhbGciOiJIUzUxMiJ9.eyJhdWQiOiI2YTk3ZTFkMDRkODY3ODAzYTYyMTExODQiLCJpc3MiOiJodHRwczovL3d3dy5leHRyYXBlLmNvbSIsIm5hbWUiOiJBa3NoYXkgViIsImV4cCI6MTgwMTE2MjYzOCwidXNlcklkIjoiNmE5N2UxZDA0ZDg2NzgwM2E2MjExMTg0IiwiaWF0IjoxNzk4NTcwNjM4fQ.jPA59wpVU9H_cDYAuBIjsydEr8cD_IQWOnPFVH1LF2dK-vocHYstY7Cu_tq6ZsePPkvkYhNWdPNkzDsx8rbFBg';
const DEFAULT_EXTRAPE_REMEMBER_TOKEN = '17985706381236a97e1d04d867803a62111848';

async function convertToExtraPe(dealText, env) {
  const accessToken = (env?.EXTRAPE_ACCESS_TOKEN || DEFAULT_EXTRAPE_ACCESS_TOKEN).trim();
  const rememberToken = (env?.EXTRAPE_REMEMBER_TOKEN || DEFAULT_EXTRAPE_REMEMBER_TOKEN).trim();
  if (!accessToken || !dealText) return null;
  try {
    const res = await fetchWithTimeout('https://www.extrape.com/handler/convertText', {
      method: 'POST',
      headers: {
        'accept': 'application/json, text/plain, */*',
        'accesstoken': accessToken,
        'remembermetoken': rememberToken,
        'content-type': 'application/json',
        'origin': 'https://www.extrape.com',
        'referer': 'https://www.extrape.com/link-converter',
        'user-agent': 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36'
      },
      body: JSON.stringify({
        inputText: encodeURIComponent(dealText),
        bitlyConvert: false,
        advanceMode: false
      })
    }, 15000);

    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.convertedText) {
        let decoded = data.convertedText;
        try { decoded = decodeURIComponent(decoded); } catch {}
        if (decoded && decoded.trim()) return decoded.trim();
      }
    } else {
      const errText = await res.text().catch(() => '');
      console.log(`ExtraPe API returned ${res.status}: ${errText.slice(0, 200)}`);
    }
  } catch (e) {
    console.error('ExtraPe conversion failed:', e.message);
  }
  return null;
}

async function convertToExtraPeLink(url, env) {
  if (!url) return null;
  const canonical = await resolveCanonicalProductUrl(url);
  const convertedText = await convertToExtraPe(canonical, env);
  if (convertedText) {
    const match = convertedText.match(/https?:\/\/[^\s]+/i);
    if (match) return match[0];
  }
  return null;
}

function getExtraPeTokenStatus(env) {
  const token = (env?.EXTRAPE_ACCESS_TOKEN || DEFAULT_EXTRAPE_ACCESS_TOKEN).trim();
  try {
    const parts = token.split('.');
    if (parts.length >= 2) {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(b64));
      if (payload?.exp) {
        const expMs = payload.exp * 1000;
        const daysLeft = Math.ceil((expMs - Date.now()) / 86400000);
        return {
          expiresAt: new Date(expMs).toISOString(),
          daysLeft,
          expired: expMs <= Date.now()
        };
      }
    }
  } catch {}
  return null;
}

/**
 * Primary non-Amazon affiliate link converter: tries ExtraPe first, falls back to EarnKaro.
 */
async function convertNonAmazonAffiliateLink(url, env) {
  if (!url) return null;
  const epLink = await convertToExtraPeLink(url, env);
  if (epLink) return epLink;
  return await convertToEarnKaroLink(url, env);
}

async function convertToCueLink(url, title, env, inputDescription, channelId, options = {}) {
  const apiKey = (env.CUELINKS_API_KEY || '').trim();
  if (!apiKey) return { link: buildManualCueLink(url, env), title, affiliated: null };

  try {
    const reqBody = { url, title, rewrite_using_ai: true, subid: 'dealbuster', shorten: true };
    if (inputDescription) reqBody.description = inputDescription;
    if (channelId) reqBody.channel_id = Number(channelId);
    const res = await fetchWithTimeout('https://developers.cuelinks.com/pub_api/v3/links/monetize', {
      method: 'POST',
      headers: {
        'Authorization': `Token ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(reqBody),
    // 20s, not 10s — rewriting both a title AND a description takes CueLinks'
    // AI noticeably longer than title-only rewrites (confirmed: a title+description
    // call timed out at 10s on 2026-08-21 while title-only calls consistently
    // completed well within it). Still falls back safely either way.
    }, 20000);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.log(`CueLinks monetize API returned ${res.status} for ${url} — falling back to manual wrap. Body: ${errBody.slice(0, 300)}`);
      return { link: buildManualCueLink(url, env), title, affiliated: null, debugError: `HTTP ${res.status}: ${errBody.slice(0, 300)}` };
    }

    const body = await res.json();
    const data = body?.data;
    // Keep original normal title for deals per user request (do not overwrite with CueLinks AI title)
    const responseDescription = data?.description || null;
    const effectiveLink = data?.short_url || data?.tracking_url;

    if (data?.affiliated === true && effectiveLink) {
      return { link: effectiveLink, title, affiliated: true, description: responseDescription };
    }
    // Not trusted as a real "dead link" signal yet — see comment above. Publish
    // using the manual wrap (same as always) so a channel/access mismatch on
    // CueLinks' side can't silently stop deal publishing.
    console.log(`CueLinks reports affiliated:false for ${url} — publishing via manual wrap anyway (see convertToCueLink comment).`);
    return { link: effectiveLink || buildManualCueLink(url, env), title, affiliated: false, description: responseDescription };
  } catch (e) {
    console.log(`CueLinks monetize API call failed for ${url}: ${e.message} — falling back to manual wrap.`);
    return { link: buildManualCueLink(url, env), title, affiliated: null, debugError: e.message };
  }
}

/**
 * Fast direct URL converter via CueLinks API that returns a clnk.in short link
 */
async function shortenWithCueLinks(url, env, options = {}) {
  const apiKey = (env.CUELINKS_API_KEY || '').trim();
  if (!apiKey) return buildManualCueLink(url, env);

  try {
    const reqBody = {
      url,
      subid: options.subid || 'dealbuster',
      shorten: true
    };
    if (options.channel_id) reqBody.channel_id = Number(options.channel_id);

    const res = await fetchWithTimeout('https://developers.cuelinks.com/pub_api/v3/links/convert', {
      method: 'POST',
      headers: {
        'Authorization': `Token ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(reqBody),
    }, 15000);

    if (res.ok) {
      const body = await res.json();
      const shortUrl = body?.data?.short_url || body?.data?.tracking_url;
      if (shortUrl) return shortUrl;
    } else {
      const errBody = await res.text().catch(() => '');
      console.log(`CueLinks convert API returned ${res.status} for ${url}. Body: ${errBody.slice(0, 300)}`);
    }
  } catch (e) {
    console.log(`CueLinks convert API failed for ${url}: ${e.message}`);
  }

  return buildManualCueLink(url, env);
}

// CueLinks' AI descriptions come back as several sentences run together with
// no separator ("Save as much as 60% on selected items!Offers are inclusive
// for every shopper." — confirmed from live /offers feed examples), rather
// than actual bullet points. Splits on sentence-ending punctuation so each
// sentence becomes one highlight, capped at 5 to match the site's highlights
// UI. Returns [] (not a fallback array) if there's nothing usable — callers
// already default to [] today, so this can't make things worse than before.
function splitDescriptionIntoHighlights(description) {
  if (!description) return [];
  return description
    .split(/(?<=[.!?])\s*(?=[A-Z])|(?<=[.!?])$/)
    .map(s => s.trim())
    .filter(s => s.length > 3)
    .slice(0, 5);
}

// CueLinks has no documented webhook/notification for access-request status
// changes (checked their docs — Getting Started/API Reference/Links/
// Campaigns/Reference Data, no Webhooks section). Polling is the only option.
// Checked twice daily (piggybacked on the existing Amazon-deals-sweep cron
// slot) rather than more often — approval is a human/business process on the
// advertiser's side, not something that resolves in minutes, and this avoids
// burning extra CueLinks API calls for no reason. Surfaces through the same
// syncErrors bell/push-notification path as every other admin alert tonight.
// One tracked campaign per store with a pending access request — add more
// here if other stores' access gets requested later.
const CUELINKS_TRACKED_CAMPAIGNS = [
  { id: 1, name: 'Flipkart' },
  { id: 101, name: 'Myntra' },
  { id: 2589, name: 'Ajio' },
];

async function checkCueLinksCampaignAccess(env) {
  const apiKey = (env.CUELINKS_API_KEY || '').trim();
  if (!apiKey) return;

  for (const { id, name } of CUELINKS_TRACKED_CAMPAIGNS) {
    let campaign;
    try {
      const res = await fetchWithTimeout(
        `https://developers.cuelinks.com/pub_api/v3/campaigns/${id}`,
        { headers: { 'Authorization': `Token ${apiKey}` } },
        10000
      );
      if (!res.ok) continue; // transient API issue — just try again next scheduled check
      const body = await res.json();
      campaign = body?.data;
    } catch (e) {
      console.log(`CueLinks campaign access check failed for ${name} (${id}): ${e.message}`);
      continue;
    }
    if (!campaign) continue;

    const kvKey = `cuelinks_${name.toLowerCase()}_access_status`;
    const prevStatus = await env.KV.get(kvKey);
    const currentStatus = campaign.access_status;
    if (currentStatus === prevStatus) continue; // no change — nothing to do, no KV write

    await env.KV.put(kvKey, currentStatus);

    if (currentStatus !== 'not_applied' && currentStatus !== 'pending') {
      // Genuinely resolved (approved/open, or rejected) — this is the actual
      // signal to act on: re-test /test-cuelink and, if approved, the
      // affiliated:true path in convertToCueLink starts being used automatically.
      await saveSyncError(
        `CueLinks${name}Access`,
        `${name} campaign access_status changed: ${prevStatus || '(unknown)'} → ${currentStatus}. Check /test-cuelink to confirm affiliated:true is now returned.`,
        env
      );
    }
  }
}

// Generic across Flipkart/Myntra/Ajio/Shopsy/Meesho/TataCliq/Nykaa product pages —
// checks the live listing (via the proxy, so JS-rendered stock/price blocks resolve)
// before it's ever published, instead of trusting the aggregator feed's stale snapshot.
const OOS_PHRASES = [
  'sold out', 'out of stock', 'currently unavailable', 'product unavailable',
  'no longer available', 'notify me', 'item is unavailable',
  'this product is currently unavailable', 'coming back soon',
  'cannot be delivered', 'not deliverable', 'item currently unavailable',
];

function extractPageListedPrice(html) {
  const patterns = [
    /property="product:price:amount"\s+content="([\d.]+)"/i,
    /itemprop="price"[^>]*content="([\d.]+)"/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) {
      const val = parseFloat(m[1]);
      if (val > 0) return val;
    }
  }
  return null;
}

// Flipkart's delivery-availability text ("Not deliverable at your location") only
// renders against a saved account address — an anonymous page load always shows
// "Location not set" regardless of the item's actual serviceability. Bright Data's
// Web Unlocker (tried first in fetchWithProxy) silently ignores custom cookies and
// explicitly disallows forwarding auth/session credentials, so it can't be used
// here — it would "succeed" while still checking anonymously. ScrapingAnt's
// `cookies` param does forward a real session cookie to the target site, and works
// in plain (browser=false) mode, so this stays at the normal 1-credit cost instead
// of the 10-125x premium that Puppeteer/JS-interaction modes would require.
async function fetchFlipkartWithSession(url, env, timeoutMs) {
  const rawCookie = env.FLIPKART_SESSION_COOKIE || '';
  const saKeysStr = env.SCRAPINGANT_API_KEYS || '';
  const saKeys = saKeysStr.split(',').map(k => k.trim()).filter(Boolean);
  if (!rawCookie || saKeys.length === 0) return null;

  const cookieParam = rawCookie.split(';').map(p => p.trim()).filter(Boolean).join(';');

  for (let idx = 0; idx < saKeys.length; idx++) {
    const key = saKeys[idx];
    const proxyUrl = `https://api.scrapingant.com/v2/general?url=${encodeURIComponent(url)}&x-api-key=${key}&browser=false&cookies=${encodeURIComponent(cookieParam)}`;
    try {
      const res = await fetchWithTimeout(proxyUrl, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } }, timeoutMs);
      if (res.status !== 403 && res.status !== 429) return res;
      console.log(`Flipkart authed check: ScrapingAnt key index ${idx} returned ${res.status}, trying next key...`);
    } catch (e) {
      console.log(`Flipkart authed check via ScrapingAnt key index ${idx} failed: ${e.message}`);
    }
  }
  return null;
}

function isFlipkartLink(url) {
  const l = (url || '').toLowerCase();
  return l.includes('flipkart.com') || l.includes('fkrt.it') || l.includes('fktr.in') || l.includes('fkrt.cc') || l.includes('fkrt.co');
}

async function checkListingAvailability(url, scrapedPrice, env) {
  // cookieHealth is null when this isn't an authed-Flipkart check at all (non-Flipkart
  // link, or FLIPKART_SESSION_COOKIE not configured) — the caller uses it to decide
  // whether to raise/clear the FlipkartSessionCookie dashboard notification.
  let cookieHealth = null;
  try {
    let r = null;
    const cookieConfigured = !!(env.FLIPKART_SESSION_COOKIE || '').trim();
    if (isFlipkartLink(url) && cookieConfigured) {
      r = await fetchFlipkartWithSession(url, env, 15000);
      cookieHealth = r ? 'pending' : 'request_failed';
    }
    if (!r) {
      r = await fetchWithProxy(url, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } }, 15000, env);
    }
    if (r.status === 404) return { available: false, reason: 'http_404', cookieHealth, rating: null, reviewCount: null };
    if (!r.ok) return { available: true, cookieHealth, rating: null, reviewCount: null }; // Trust aggregator feed on 403/WAF/SPA shells
    const html = await r.text();
    if (html.length < 200) return { available: false, reason: 'empty_page', cookieHealth, rating: null, reviewCount: null };

    // "Location not set" is what Flipkart shows an anonymous visitor
    if (cookieHealth === 'pending') {
      cookieHealth = html.toLowerCase().includes('location not set') ? 'expired' : 'ok';
    }

    // Only mark OOS if explicitly declared in JSON-LD schema or product availability block
    const isExplicitSchemaOOS = html.includes('schema.org/OutOfStock') || html.includes('schema.org/outOfStock') || html.includes('"availability":"OutOfStock"');
    if (isExplicitSchemaOOS) return { available: false, reason: 'schema_out_of_stock', cookieHealth, rating: null, reviewCount: null };

    // Extract Rating & Review Count (JSON-LD & Regex fallback)
    let rating = null;
    let reviewCount = null;
    const schemaRegex = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = schemaRegex.exec(html)) !== null) {
      try {
        const data = JSON.parse(match[1].trim());
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (item.aggregateRating) {
            rating = parseFloat(item.aggregateRating.ratingValue);
            reviewCount = parseInt(item.aggregateRating.reviewCount || item.aggregateRating.ratingCount, 10);
            break;
          }
        }
      } catch (e) {}
    }

    if (!rating) {
      const rM = html.match(/"ratingValue"\s*:\s*"?(\d(?:\.\d)?)"?/i) ||
                 html.match(/(\d\.\d)\s*★/i) ||
                 html.match(/class="[^"]*(?:_3LWZlK|XqP1W8)[^"]*"[^>]*>(\d\.\d)/i);
      if (rM) rating = parseFloat(rM[1]);
    }

    if (!reviewCount) {
      const rvM = html.match(/"ratingCount"\s*:\s*"?([\d,]+)"?/i) ||
                  html.match(/based on ([\d,]+) ratings/i);
      if (rvM) reviewCount = parseInt(rvM[1].replace(/,/g, ''), 10);
    }

    // Price variation check: flag price increases (>15% for >=₹500, >25% for <₹500)
    let priceIncreased = false;
    const pagePrice = extractPageListedPrice(html);
    if (pagePrice && pagePrice > 0) {
      if (scrapedPrice > 0 && shouldDemote(scrapedPrice, pagePrice)) {
        priceIncreased = true;
        console.log(`Non-Amazon deal price increased (${scrapedPrice} -> ${pagePrice}): ${url}`);
      }
    }

    return { available: true, cookieHealth, rating, reviewCount, priceIncreased };
  } catch (e) {
    return { available: true, cookieHealth, rating: null, reviewCount: null, priceIncreased: false };
  }
}


// ── Ajio Curated 4★+ Deals (Every 15 min, 8am-11pm IST, 7-day dedup, ExtraPe/EarnKaro) ─────
const PAUSE_AJIO_CURATED_SYNC = true;

async function syncAndPostAjioCuratedDeal(env, options = {}) {
  const isForce = options.force === true;
  if (PAUSE_AJIO_CURATED_SYNC && !isForce) {
    console.log('Ajio curated: paused temporarily.');
    return { success: true, skipped: 'paused' };
  }
  const now = Date.now();

  // Daytime check: 8:00 AM - 11:00 PM IST (UTC+5:30)
  const istDate = new Date(now + 5.5 * 60 * 60 * 1000);
  const istHour = istDate.getUTCHours();
  const istMinute = istDate.getUTCMinutes();
  const istMinutesSinceMidnight = istHour * 60 + istMinute;

  // Daytime: 8:00 AM (480 mins) to 11:00 PM (1380 mins)
  const isDaytime = istMinutesSinceMidnight >= 480 && istMinutesSinceMidnight < 1380;
  if (!isForce && !isDaytime) {
    console.log(`Ajio curated: outside daytime hours (${istHour}:${istMinute} IST). Pausing.`);
    return { success: true, skipped: 'nighttime' };
  }

  // Interval check: every 15 minutes (unless forced)
  const lastPostTimeStr = await env.KV.get('last_ajio_curated_post_time');
  const lastPostTime = lastPostTimeStr ? parseInt(lastPostTimeStr, 10) : 0;
  const FOURTEEN_MINS_MS = 14 * 60 * 1000;
  if (!isForce && (now - lastPostTime) < FOURTEEN_MINS_MS) {
    return { success: true, skipped: 'interval_not_elapsed' };
  }

  // 7-day dedup ledger: { [productCode]: timestamp }
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
  let ledger = {};
  try {
    const rawLedger = await env.KV.get('ajio_curated_posted_pids');
    if (rawLedger) ledger = JSON.parse(rawLedger);
  } catch (e) {
    console.error('Failed to parse ajio_curated_posted_pids:', e.message);
  }

  // Clean entries older than 7 days
  for (const [code, ts] of Object.entries(ledger)) {
    if (now - ts > SEVEN_DAYS_MS) {
      delete ledger[code];
    }
  }

  // Current page tracker in KV (0 to 2000)
  let page = 0;
  try {
    const pStr = await env.KV.get('ajio_curated_page');
    if (pStr) page = parseInt(pStr, 10) || 0;
  } catch {}

  const ajioHeaders = {
    'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 14; Pixel 7 Build/UQ1A.240105.004) AjioAndroid/9.0.0',
    'Accept': 'application/json',
    'Accept-Language': 'en-IN'
  };

  let selected = null;
  let attempts = 0;

  // Try current page and up to 4 subsequent pages to find unposted item
  while (!selected && attempts < 5) {
    const fetchUrl = `https://www.ajio.com/api/category/offer-deals-03022021?query=%3Arelevance%3Arating%3A4+star+%26+above&curated=true&curatedid=offer-deals-03022021&gridColumns=3&sort=relevance&currentPage=${page}&pageSize=15&format=json`;
    const resp = await fetchWithTimeout(fetchUrl, { headers: ajioHeaders }, 20000);
    if (!resp.ok) {
      throw new Error(`Ajio API returned HTTP ${resp.status}`);
    }

    const data = await resp.json();
    const products = data.products || [];
    if (!products.length) {
      page = 0;
      await env.KV.put('ajio_curated_page', '0');
      break;
    }

    for (const p of products) {
      const code = String(p.code);
      if (!ledger[code] && p.price?.value > 0) {
        selected = p;
        break;
      }
    }

    if (!selected) {
      page = (page + 1) % (data.pagination?.totalPages || 500);
      attempts++;
    }
  }

  if (!selected) {
    await env.KV.put('ajio_curated_page', String(page));
    return { success: false, message: 'No unposted product found across checked pages' };
  }

  // Convert raw product URL via ExtraPe (with EarnKaro fallback)
  const rawUrl = `https://www.ajio.com${selected.url.startsWith('/') ? '' : '/'}${selected.url}`;
  const ekaroLink = await convertNonAmazonAffiliateLink(rawUrl, env);
  const finalLink = ekaroLink || rawUrl;

  const brand = selected.fnlColorVariantData?.brandName || selected.brandName || '';
  const title = `${brand ? brand + ' ' : ''}${selected.name}`.trim();
  const priceVal = selected.price?.value;
  const priceStr = selected.price?.displayformattedValue?.replace('Rs.', '₹').replace(/\.00$/, '') || `₹${priceVal}`;
  const mrpVal = selected.wasPriceData?.value || priceVal;
  const mrpStr = selected.wasPriceData?.displayformattedValue?.replace('Rs.', '₹').replace(/\.00$/, '') || `₹${mrpVal}`;
  const discStr = selected.discountPercent ? `-${selected.discountPercent.replace(/\s*off/i, '').trim()}` : '';
  const imgUrl = selected.images?.find(img => img.format === 'product')?.url || selected.images?.[0]?.url;

  const newProduct = {
    id: `ajio_${selected.code}_${Date.now()}`,
    store: 'ajio',
    title,
    price: priceStr,
    mrp: mrpStr,
    disc: discStr,
    image: imgUrl,
    link: finalLink,
    category: 'Fashion',
    highlights: [
      `${brand ? brand + ' - ' : ''}${selected.name}`,
      'Rated 4★ & above on AJIO',
      `Curated offer with ${selected.discountPercent || 'special discount'}`
    ],
    lowestPriceText: null,
    featured: false,
    hidden: false,
    outOfStock: false,
    addedAt: new Date().toISOString(),
    originalPrice: priceStr
  };

  // Publish to site only (products.json) — normal 5-min TG cron picks qualifying deals naturally
  await publishProductToSite(newProduct, env);
  // Pre-claim in DO / posted ledger so TG cron NEVER posts curated Ajio deals to Telegram
  try {
    const items = [{ id: newProduct.id, asin: null }];
    await pendingApprovalsDO(env, '/posted/claim', { items, force: true });
  } catch (e) {}

  // Update KV ledger & last post timestamp & advance page if appropriate
  ledger[String(selected.code)] = now;
  await env.KV.put('ajio_curated_posted_pids', JSON.stringify(ledger));
  await env.KV.put('last_ajio_curated_post_time', String(now));
  await env.KV.put('ajio_curated_page', String(page));

  console.log(`Ajio curated: successfully published to site ${newProduct.title} (${newProduct.price})`);

  return {
    success: true,
    product: {
      id: newProduct.id,
      title: newProduct.title,
      price: newProduct.price,
      mrp: newProduct.mrp,
      disc: newProduct.disc,
      link: newProduct.link,
      image: newProduct.image
    }
  };
}

async function cronSyncAndPublishNonAmazonDeals(env, force = false) {
  // Save proxy credits: Do not run background crons between 2 AM and 7 AM IST unless forced
  if (!force) {
    const now = new Date();
    const istTime = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
    const hour = istTime.getUTCHours();
    if (hour >= 2 && hour < 7) {
      console.log(`Skipping background cron between 2 AM and 7 AM IST (Current IST hour: ${hour}) to conserve limits.`);
      return;
    }
  }

  // Scrape Non-Amazon deals from IndiaFreeStuff (10-min interval) and OfferTag (5-min)
  let ifsDeals = [];
  try {
    const lastIfsNonAmz = parseInt(await env.KV?.get('ifs_non_amz_last_sync') || '0', 10);
    if (Date.now() - lastIfsNonAmz >= 9 * 60 * 1000) {
      if (env.KV) await env.KV.put('ifs_non_amz_last_sync', Date.now().toString());
      ifsDeals = await scrapeIfsNonAmazonDeals(env).catch(() => []);
      ifsDeals.forEach(d => { d.source = 'indiafreestuff'; });
    }
  } catch (e) {
    console.error('Non-Amazon IFS cron fetch failed:', e.message);
  }

  let otDeals = [];
  try {
    otDeals = await scrapeOfferTagNonAmazonDeals(env).catch(() => []);
    otDeals.forEach(d => { d.source = 'offertag'; });
  } catch (e) {
    console.error('Non-Amazon OfferTag cron fetch failed:', e.message);
  }

  const scrapedDeals = [...ifsDeals, ...otDeals];
  if (!scrapedDeals.length) return;

  const { products, sha } = await getProductsFile(env);
  const liveOriginalLinks = new Set(
    products
      .filter(p => !isDead(p))
      .map(p => getOriginalUrl(p.link).toLowerCase().replace(/\?.*$/, '').replace(/#.*$/, '').trim())
  );
  const liveTitles = new Set(
    products
      .filter(p => !isDead(p))
      .map(p => (p.title || '').trim().toLowerCase())
  );
  
  let sentLinks = [];
  try {
    sentLinks = JSON.parse(await env.KV.get('fkart_sent_tg_urls') || '[]');
  } catch (e) {}
  const sentSet = new Set(sentLinks.map(l => getOriginalUrl(l).toLowerCase().replace(/\?.*$/, '').replace(/#.*$/, '').trim()));

  let dsAjioSent = [];
  try {
    dsAjioSent = JSON.parse(await env.KV.get('dealspy_ajio_sent_urls') || '[]');
  } catch (e) {}
  const dsAjioSentSet = new Set(dsAjioSent.map(l => getOriginalUrl(l).toLowerCase().replace(/\?.*$/, '').replace(/#.*$/, '').trim()));

  let deletedUrls = [];
  try {
    deletedUrls = JSON.parse(await env.KV.get('deleted_fkart_urls') || '[]');
  } catch (e) {}
  const deletedSet = new Set(deletedUrls.map(l => getOriginalUrl(l).toLowerCase().replace(/\?.*$/, '').replace(/#.*$/, '').trim()));

  const newProducts = [];
  const dealspyAjioDeals = [];
  const newSentLinks = [...sentLinks];
  const newDsAjioSent = [...dsAjioSent];

  const candidateDeals = [];
  for (const deal of scrapedDeals) {
    const rawOrig = getOriginalUrl(deal.link || '').toLowerCase().replace(/\?.*$/, '').replace(/#.*$/, '').trim();
    const titleNorm = (deal.title || '').trim().toLowerCase();

    if (rawOrig && liveOriginalLinks.has(rawOrig)) continue;
    if (titleNorm && liveTitles.has(titleNorm)) continue;
    if (rawOrig && sentSet.has(rawOrig)) continue;
    if (rawOrig && dsAjioSentSet.has(rawOrig)) continue;
    if (rawOrig && deletedSet.has(rawOrig)) continue;
    candidateDeals.push(deal);
  }

  // Verify each candidate's live listing (in stock, price still matches) before
  // publishing — the aggregator feeds (DealsSpy/IFS) lag reality by hours, which
  // is why unavailable/price-changed deals were getting auto-published. Checked
  // in small concurrent chunks to stay within Cloudflare's per-invocation
  // subrequest limit.
  const verifyChunkSize = 5;
  const flipkartCookieStatuses = [];
  for (let i = 0; i < candidateDeals.length && (newProducts.length < 10 || dealspyAjioDeals.length < 10); i += verifyChunkSize) {
    const chunk = candidateDeals.slice(i, i + verifyChunkSize);
    const checked = await Promise.all(chunk.map(async deal => {
      const availability = await checkListingAvailability(deal.link, parsePrice(deal.price) || 0, env);
      return { deal, availability };
    }));

    for (const { deal, availability } of checked) {
      if (availability.cookieHealth) flipkartCookieStatuses.push(availability.cookieHealth);
      if (newProducts.length >= 10 && dealspyAjioDeals.length >= 10) break;
      if (!availability.available) {
        console.log(`Skipping unavailable non-Amazon deal (${availability.reason}): ${deal.link}`);
        newSentLinks.push(deal.link); // don't re-check the same dead link every 5 min
        if (deal.source === 'dealspy' && isAjioDeal(deal)) newDsAjioSent.push(deal.link);
        continue;
      }

      // Convert link: ExtraPe is primary for non-Amazon stores, EarnKaro backup (with CueLinks fallback)
      const isShopsy = isShopsyDeal(deal) || /shopsy\.in|bitli\.in/i.test(deal.link || '');
      let finalAffiliateLink = null;
      let cleanedTitle = deal.title || '';
      let cleanedDescription = null;

      const ekaroLink = await convertNonAmazonAffiliateLink(deal.link, env);
      const { link: cueLink, title: cTitle, description: cDesc } =
        await convertToCueLink(deal.link, deal.title || '', env, deal.title || '');
      finalAffiliateLink = ekaroLink || cueLink;
      if (cDesc) cleanedDescription = cDesc;

      // Exclude DealsSpy Ajio deals from site; route to Telegram bot prompt with converted link
      const isDealspyAjio = deal.source === 'dealspy' && isAjioDeal(deal);
      if (isDealspyAjio) {
        if (dealspyAjioDeals.length < 10) {
          console.log(`DealSpy Ajio deal excluded from site, routing to TG bot: ${deal.title || ''}`);
          dealspyAjioDeals.push({
            title: deal.title || cleanedTitle || '',
            price: deal.price || '',
            mrp: deal.mrp || '',
            image: deal.image || 'images/dealbuster_icon.png',
            link: deal.link,
            convertedLink: finalAffiliateLink,
            isDealspyAjio: true
          });
        }
        newSentLinks.push(deal.link);
        newDsAjioSent.push(deal.link);
        continue;
      }

      if (newProducts.length >= 10) continue;

      const storeName = isShopsy ? 'shopsy' : (isAjioDeal(deal) ? 'ajio' : 'flipkart');
      const newProduct = {
        id: (isShopsy ? 'shopsy_' : 'fk_') + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
        asin: '',
        store: storeName,
        title: deal.title || cleanedTitle || '',
        price: deal.price || '',
        mrp: deal.mrp || '',
        disc: deal.mrp && deal.price ? `-${Math.round((1 - parsePrice(deal.price) / parsePrice(deal.mrp)) * 100)}%` : '0%',
        image: deal.image || 'images/dealbuster_icon.png',
        link: finalAffiliateLink,
        // Category detection stays on the original scraped title, not the
        // AI-rewritten one — keeps this independent of any rewrite quirks.
        category: deal.category || detectCategoryFromTitle(deal.title),
        highlights: splitDescriptionIntoHighlights(cleanedDescription),
        lowestPriceText: null,
        featured: false,
        hidden: false,
        outOfStock: false,
        order: 0,
        addedAt: new Date().toISOString(),
        originalPrice: deal.price || '',
        rating: availability.rating || null,
        reviewCount: availability.reviewCount || null,
        priceIncreased: availability.priceIncreased || false
      };

      newProducts.push(newProduct);
      newSentLinks.push(deal.link);
    }
  }

  if (newProducts.length > 0) {
    console.log(`Auto-publishing ${newProducts.length} new non-Amazon deals to site with CueLinks/EarnKaro...`);
    const updatedProducts = await capLiveAndBury([...newProducts, ...products], env);
    await saveProductsFile(updatedProducts, sha, `Auto-publish non-Amazon deals to site: ${newProducts.map(p => p.title.slice(0, 30)).join(', ')}`, env);
  }

  if (dealspyAjioDeals.length > 0) {
    console.log(`Routing ${dealspyAjioDeals.length} DealSpy Ajio deals to TG bot...`);
    for (const d of dealspyAjioDeals) {
      await sendNonAmazonDealPromptToAdmin(d, env)
        .catch(e => console.error('TG prompt DealSpy Ajio failed:', e.message));
    }
    await env.KV.put('dealspy_ajio_sent_urls', JSON.stringify(newDsAjioSent.slice(-2000)));
  }

  if (newSentLinks.length !== sentLinks.length) {
    await env.KV.put('fkart_sent_tg_urls', JSON.stringify(newSentLinks.slice(-2000)));
  }

  // Surface FLIPKART_SESSION_COOKIE health on the admin dashboard (same bell/push
  // path as every other sync error) so an expired/rotated cookie doesn't fail
  // silently back to anonymous deliverability checks. Only evaluated when this run
  // actually attempted an authed check (flipkartCookieStatuses empty means no new
  // Flipkart candidates this tick, not that the cookie is fine) — 'expired' wins
  // over 'ok'/'request_failed' since even one confirmed-anonymous response means
  // every check this run was unauthenticated.
  if (flipkartCookieStatuses.length > 0) {
    if (flipkartCookieStatuses.includes('ok')) {
      await clearSyncError('FlipkartSessionCookie', env);
    }
    // FlipkartSessionCookie error alerts to TG bot DM, push notifications, and dashboard panel disabled per user request.
  }
}

async function checkNonAmazonPricesAndOOS(env, limit = 12) {
  const { products, sha } = await getProductsFile(env);
  if (!products.length) return { success: true, message: 'No products.' };

  const nonAmz = products.filter(p => !p.asin && !isDead(p));
  if (!nonAmz.length) return { success: true, message: 'No active non-Amazon products to check.' };

  // Rotate oldest-checked first
  const sorted = [...nonAmz].sort((a, b) => (a.lastChecked || 0) - (b.lastChecked || 0));
  const toCheck = sorted.slice(0, limit);

  const productMap = new Map(products.map(p => [p.id, { ...p }]));
  let changed = false;
  let oosChanges = 0;
  const now = Date.now();

  const CHUNK_SIZE = 4;
  for (let i = 0; i < toCheck.length; i += CHUNK_SIZE) {
    const chunk = toCheck.slice(i, i + CHUNK_SIZE);
    await Promise.all(chunk.map(async (p) => {
      const item = productMap.get(p.id);
      if (!item) return;
      item.lastChecked = now;

      // Ensure non-Amazon deals NEVER retain priceDrop or priceDropText
      if (item.priceDropText) {
        delete item.priceDropText;
        changed = true;
      }
      if (item.priceDrop) {
        delete item.priceDrop;
        changed = true;
      }

      const currentPriceNum = parsePrice(item.price) || 0;
      const targetUrl = getOriginalUrl(item.link) || item.link;
      const availability = await checkListingAvailability(targetUrl, currentPriceNum, env);

      if (!availability.available) {
        if (!item.outOfStock) {
          item.outOfStock = true;
          changed = true;
          oosChanges++;
          console.log(`Non-Amazon item marked OOS (${availability.reason}): ${item.title.slice(0, 30)}`);
        }
      } else {
        if (item.outOfStock) {
          item.outOfStock = false;
          changed = true;
          oosChanges++;
          console.log(`Non-Amazon item back in stock: ${item.title.slice(0, 30)}`);
        }

        if (availability.rating && !item.rating) {
          item.rating = availability.rating;
          changed = true;
        }
        if (availability.reviewCount && !item.reviewCount) {
          item.reviewCount = availability.reviewCount;
          changed = true;
        }
      }
    }));
  }

  // Consistent ordering: featured first, live in-stock newest first, OOS at bottom, tombs at end
  const liveInStock = [], oos = [], tombs = [];
  for (const p of products) {
    const updated = productMap.get(p.id) || p;
    if (isDead(updated)) tombs.push(updated);
    else if (updated.outOfStock) oos.push(updated);
    else if (isZeroPrice(updated)) tombs.push(makeTombstone(updated));
    else liveInStock.push(updated);
  }

  liveInStock.sort((a, b) => {
    if (a.featured && !b.featured) return -1;
    if (!a.featured && b.featured) return 1;
    return Date.parse(b.addedAt || 0) - Date.parse(a.addedAt || 0);
  });
  oos.sort((a, b) => Date.parse(b.addedAt || 0) - Date.parse(a.addedAt || 0));

  const finalOrder = [...liveInStock, ...oos, ...tombs];
  const reordered = finalOrder.map((p, i) => ({ ...p, order: i }));

  const msg = `Non-Amazon check: checked ${toCheck.length}, ${oosChanges} stock changes`;
  await saveProductsFile(reordered, sha, msg, env);
  return { success: true, checked: toCheck.length, oosChanges, message: msg };
}

async function readHeadPrefix(res) {
  try {
    const text = await res.text();
    return text.slice(0, 20000);
  } catch (e) {
    return '';
  }
}

function isValidAsin(cand) {
  if (!cand || cand.length !== 10) return false;
  if (!/^[A-Z0-9]{10}$/.test(cand)) return false;
  if (!/\d/.test(cand)) return false;
  const invalidWords = new Set([
    'AUICLIENTS', 'HELPCENTRE', 'CATEGORIES', 'SUNGLASSES', 'COLLECTIONS',
    'PROMOTIONS', 'DISCOUNTS', 'BESTSELLER', 'NEWARRIVALS', 'SHOPONLINE',
    'ELECTRONIC', 'APPARELFAS', 'AUTOMOTIVE'
  ]);
  if (invalidWords.has(cand)) return false;
  if (cand.startsWith('NAV') || cand.startsWith('HEADER') || cand.startsWith('FOOTER')) return false;
  return cand.startsWith('B0') || cand.startsWith('B1') || cand.startsWith('B2') || /^\d/.test(cand);
}

function extractAsin(str) {
  if (!str || typeof str !== 'string') return null;

  const dpMatch = str.match(/(?:amazon\.[a-z.]+|amzn\.[a-z.]+)\/(?:[\w-]+\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})/i) ||
                  str.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i) ||
                  str.match(/[?&]asin=([A-Z0-9]{10})/i);
  if (dpMatch) {
    const cand = dpMatch[1].toUpperCase();
    if (isValidAsin(cand)) return cand;
  }

  // Only check generic matches if str is a short URL string (not raw HTML body)
  if (str.length < 500 && /(?:amazon|amzn)/i.test(str)) {
    const genericMatches = str.matchAll(/\/([A-Z0-9]{10})(?:\/|\?|#|$)/gi);
    for (const m of genericMatches) {
      const cand = (m[1] || '').toUpperCase();
      if (isValidAsin(cand)) return cand;
    }
  }

  return null;
}

function tagAmazonUrl(rawUrl, tag = TAG_WEB) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.searchParams.set('tag', tag);
    return u.toString();
  } catch (e) {
    if (/[?&]tag=[^&]*/i.test(rawUrl)) {
      return rawUrl.replace(/([?&]tag=)[^&]*/i, `$1${tag}`);
    }
    const sep = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${sep}tag=${tag}`;
  }
}

async function scrapeAndSyncIndiaFreeStuff(env, limit = 10) {
  if (!env.DECODO_API_KEYS && !env.DECODO_API_KEY && !env.ALTERLAB_API_KEYS && !env.ALTERLAB_API_KEY && !env.SCRAPEDO_API_KEYS && !env.SCRAPEDO_API_KEY && !env.CRAWLBASE_API_KEYS && !env.CRAWLBASE_API_KEY && !env.ZENROWS_API_KEYS && !env.ZENROWS_API_KEY && !env.SCRAPER_API_KEYS && !env.SCRAPER_API_URL && !env.SCRAPINGANT_API_KEYS && !env.BRIGHTDATA_API_KEY) {
    console.log('IndiaFreeStuff sync skipped: No proxy API configured.');
    return { success: true, count: 0, message: 'IndiaFreeStuff: sync skipped (no proxy API configured)' };
  }

  try {
    const matchesMap = new Map();
    const blockedBrands = await getBlockedBrands(env);
    let lastError = null;

    const targetUrls = [
      'https://www.indiafreestuff.in/deals'
    ];

    for (const targetUrl of targetUrls) {
      try {
        let r = await fetchWithProxy(targetUrl, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } }, 20000, env);
        if (!r.ok) {
          await new Promise(res => setTimeout(res, 2000));
          r = await fetchWithProxy(targetUrl, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } }, 20000, env);
        }
        if (!r.ok) continue;
        const html = await r.text();
        console.log(`IFS fetch ${targetUrl}: HTTP ${r.status}, HTML len ${html.length}`);

        const blocks = html.split(/<div class="product-item/g);
        console.log(`IFS blocks count for ${targetUrl}: ${blocks.length - 1}`);
        for (let i = 1; i < blocks.length; i++) {
          const block = blocks[i];

          // Title from item-title anchor
          const titleM = block.match(/class="item-title"[^>]*>\s*([^<]{5,}?)\s*<\/a>/i);
          if (!titleM) continue;
          let title = decodeHtmlEntities(titleM[1].replace(/\s+/g,' ').trim());
          title = title.replace(/\s*Rs\.?\s*[\d,]+.*$/i, '').trim();
          if (!title || title.length < 5) continue;
          if (isBrandBlocked(title, blockedBrands)) continue;

          const thumbM = block.match(/data-original="([^"]+)"/i)
            || block.match(/src="([^"]+)"/i);
          let image = '';
          if (thumbM && thumbM[1].includes('http')) {
            image = thumbM[1];
          }

          const priceM = block.match(/class="new-price"[\s\S]*?fa-inr[^>]*><\/i>\s*([\d,]+)/i);
          const mrpM   = block.match(/class="old-price"[\s\S]*?fa-inr[^>]*><\/i>\s*([\d,]+)/i);
          const price = priceM ? parseInt(priceM[1].replace(/,/g,'')) : 0;
          const mrp   = mrpM   ? parseInt(mrpM[1].replace(/,/g,''))   : price;

          const rtoM = block.match(/href="https?:\/\/www\.indiafreestuff\.in\/\?rto=([^"]+)"/i);
          if (!rtoM) continue;
          const rtoParam = rtoM[1];

          const key = rtoParam;
          if (!matchesMap.has(key)) {
            matchesMap.set(key, { title, image, price, mrp, rtoParam });
          }
        }
      } catch (e) {
        lastError = e;
        console.error(`IFS fetch failed for ${targetUrl}:`, e.message);
      }
    }

    if (matchesMap.size === 0) {
      const msg = lastError ? `IndiaFreeStuff fetch failed: ${lastError.message}` : 'IndiaFreeStuff: no deals found (structure may have changed)';
      await saveSyncError('IndiaFreeStuff', msg, env);
      await recordScraperStatus('indiafreestuff', 'error', msg, 0, env);
      return { success: false, count: 0, message: msg };
    }

    const { products, sha } = await getProductsFile(env);
    let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
    const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
    const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
    const existingTitles = new Set(products.map(p => p.title.toLowerCase().trim()));

    const candidates = [];
    for (const item of matchesMap.values()) {
      if (item.price <= 0) continue;

      // Skip only if the exact title already exists in products.json
      if (existingTitles.has(item.title.toLowerCase().trim())) continue;

      candidates.push(item);
    }

    // Resolve candidates up to limit
    const syncLimit = Math.min(candidates.length, limit || 20);
    const targetCandidates = candidates.slice(0, syncLimit);

    const TAG = getWebTag(env);
    const added = [];
    const dbg = [];

    // Resolve redirects in batches with KV caching (saves 90%+ proxy credits)
    const resolved = [];
    const chunkSize = 3;
    for (let i = 0; i < targetCandidates.length; i += chunkSize) {
      const chunk = targetCandidates.slice(i, i + chunkSize);
      const chunkResolved = await Promise.all(chunk.map(async (item) => {
        let asin = '';
        let targetUrl = '';
        const cacheKey = `ifs_rto:${item.rtoParam}`;
        if (env.KV) {
          try {
            const cached = await env.KV.get(cacheKey);
            if (cached) {
              const parsed = JSON.parse(cached);
              if (parsed.asin || parsed.targetUrl) {
                asin = parsed.asin || extractAsin(parsed.targetUrl) || '';
                targetUrl = parsed.targetUrl || '';
                if (dbg.length < 8) dbg.push(asin ? `cached:${asin}` : 'cached');
                return { ...item, asin, targetUrl };
              }
            }
          } catch (e) {}
        }
        try {
          const redirTarget = `https://www.indiafreestuff.in/?rto=${item.rtoParam}`;
          const red = await fetchWithProxy(redirTarget, {
            headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] },
          }, 20000, env);

          targetUrl = red ? (red.headers.get('decodo-resolved-url') || red.headers.get('scrape.do-resolved-url') || red.headers.get('zr-final-url') || red.headers.get('sa-final-url') || red.headers.get('cb_url') || red.headers.get('location') || red.url || '') : '';
          asin = extractAsin(targetUrl) || '';

          if (env.KV && (asin || targetUrl)) {
            await env.KV.put(cacheKey, JSON.stringify({ asin, targetUrl }), { expirationTtl: 86400 }).catch(() => {});
          }

          if (dbg.length < 8) dbg.push(asin ? `amz:${asin}` : (targetUrl ? 'resolved' : `miss:${red ? red.status : 'err'}`));
        } catch (err) {
          if (dbg.length < 8) dbg.push(`err:${err.message}`);
        }
        return { ...item, asin, targetUrl };
      }));
      resolved.push(...chunkResolved);
    }

    for (const item of resolved) {
      const { asin, targetUrl, title, image, price, mrp } = item;
      if (!isValidDealPrice(price, mrp)) continue;

      const discNum = mrp > price && price > 0 ? Math.round((1 - price / mrp) * 100) : 0;
      if (discNum >= 100) continue;
      const priceStr = price > 0 ? '₹' + price.toLocaleString('en-IN') : '';
      const mrpStr   = mrp   > 0 ? '₹' + mrp.toLocaleString('en-IN')   : priceStr;
      const discStr  = discNum > 0 ? `-${discNum}%` : '0%';
      const category = detectCategoryFromTitle(title);

      const isAmazon = (targetUrl && /(?:amazon\.[a-z.]+|amzn\.[a-z.]+)/i.test(targetUrl)) || !!asin;
      if (isAmazon) {
        if (asin && (deletedSet.has(asin) || existingByAsin.has(asin))) continue;

        const isUpto = hasUptoOffInTitle(title);
        const isPromoLanding = targetUrl && (targetUrl.includes('/amazonprime') || targetUrl.includes('/promotion/') || targetUrl.includes('/b?') || targetUrl.includes('/s?') || targetUrl.includes('/gp/goldbox'));

        // If it's a specific product ASIN and not a promo/landing page, use standard dp link:
        // Otherwise preserve the target promotional/category URL and tag with our partner tag:
        const link = (asin && !isUpto && !isPromoLanding)
          ? `https://www.amazon.in/dp/${asin}?tag=${TAG}`
          : tagAmazonUrl(targetUrl || `https://www.amazon.in/dp/${asin}`, TAG);

        const lowestText = extractLowestPriceText(title) || null;

        added.push({
          id: `ifs_${Date.now()}_${added.length}`,
          asin: isPromoLanding ? '' : (asin || ''),
          title, price: priceStr, mrp: mrpStr, disc: discStr,
          image, link, category, highlights: ['Great deal on Amazon'],
          lowestPriceText: lowestText, featured: false,
          hidden: isUpto ? true : false,
          isUptoDeal: isUpto ? true : undefined,
          outOfStock: false,
          order: 0, addedAt: new Date().toISOString(), originalPrice: priceStr,
        });
      }
    }

    console.log('IFS redir debug:', JSON.stringify(dbg));

    if (added.length === 0) {
      await clearSyncError('IndiaFreeStuff', env);
      await recordScraperStatus('indiafreestuff', 'working', 'No new deals', 0, env);
      return { success: true, count: 0, message: 'IndiaFreeStuff: no new deals found.' };
    }

    if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
    const final = await capLiveAndBury([...added, ...products], env);

    const msg = `IndiaFreeStuff sync: +${added.length} new`;
    await saveProductsFile(final, sha, msg, env);
    await clearSyncError('IndiaFreeStuff', env);
    await recordScraperStatus('indiafreestuff', 'working', msg, added.length, env);

    const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
    if (lowestDeals.length > 0) {
      postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
        .catch(e => console.error('TG lowest price IFS post failed:', e.message));
    }

    return { success: true, added: added.length, message: msg, addedProducts: added };
  } catch (err) {
    const errorMsg = `IndiaFreeStuff sync error: ${err.message}`;
    console.error(errorMsg);
    await saveSyncError('IndiaFreeStuff', err.message, env);
    await recordScraperStatus('indiafreestuff', 'error', err.message, 0, env);
    return { success: false, count: 0, message: errorMsg, error: err.message };
  }
}

function decodeHtmlEntities(str) {
  let prev;
  let decoded = str || '';
  do {
    prev = decoded;
    decoded = decoded
      .replace(/&amp;/g, '&')
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
  } while (decoded !== prev);
  return decoded;
}

// ── DealOfTheDayIndia sync (Amazon-only) ──────────────────────────────────────
// Their robots.txt disallows /go.php (their redirect/shortlink endpoint), so
// unlike IndiaFreeStuff/DealsRadar we never request it — the real Amazon URL
// (and ASIN) is already sitting in that link's own query string in plain text
// on the listing page itself, which robots.txt does allow. One fetch, no
// redirect-follow subrequest needed at all.
async function scrapeAndSyncDealOfTheDayIndia(env, limit = 10) {
  const blockedBrands = await getBlockedBrands(env);
  let html;
  const urlsToTry = [
    'https://dealofthedayindia.com/store/amazon/?_cb=' + Date.now(),
    'https://dealofthedayindia.com/?_cb=' + Date.now(),
    'https://dealofthedayindia.com/?s=amazon&_cb=' + Date.now()
  ];

  const matchesMap = new Map(); // asin -> { title, image, price, mrp }
  let lastError = null;

  for (const fetchUrl of urlsToTry) {
    try {
      let r = await fetchWithTimeout(fetchUrl, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } });
      if (!r.ok && fetchUrl.includes('/store/amazon/')) {
        // If /store/amazon/ 404s, quickly fall through to homepage and search endpoints
        continue;
      }
      if (!r.ok) {
        await new Promise(res => setTimeout(res, 2000));
        r = await fetchWithTimeout(fetchUrl, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } });
      }
      if (!r.ok) continue;

      const pageHtml = await r.text();
      const blocks = pageHtml.split('<div class="col_item offer_grid');

      for (let i = 1; i < blocks.length; i++) {
        const block = blocks[i];

        const asinM = block.match(/go\.php\?https?:\/\/(?:www\.)?amazon\.in\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
        if (!asinM) continue;
        const asin = asinM[1].toUpperCase();
        if (matchesMap.has(asin)) continue;

        // Extract img src and alt resiliently across attribute orders
        const srcM = block.match(/<img[^>]+src="([^"]+)"[^>]*>/i);
        const altM = block.match(/<img[^>]+alt="([^"]{5,}?)"[^>]*>/i);
        if (!srcM || !altM) continue;

        const title = decodeHtmlEntities(altM[1].replace(/\s+/g, ' ').trim());
        if (!title || title.length < 5) continue;
        if (isBrandBlocked(title, blockedBrands)) continue;

        const image = srcM[1].replace(/_S[XY]\d+_/, '_SL500_');

        const priceM = block.match(/rh_regular_price">([\d,]+)<\/span>\s*<del>([\d,]+)<\/del>/);
        const price = priceM ? parseInt(priceM[1].replace(/,/g, '')) : 0;
        const mrp = priceM ? parseInt(priceM[2].replace(/,/g, '')) : price;
        if (!(price > 0)) continue; // ₹0/blank price is unpostable

        matchesMap.set(asin, { title, image, price, mrp });
      }
    } catch (e) {
      lastError = e;
    }
  }

  if (matchesMap.size === 0) {
    const msg = lastError ? `DealOfTheDayIndia fetch failed: ${lastError.message}` : 'DealOfTheDayIndia: no Amazon deals found (structure may have changed)';
    await saveSyncError('DealOfTheDayIndia', msg, env);
    await recordScraperStatus('dealoftheday', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
  console.log('DOTD debug: matchesMap=' + matchesMap.size + ' productsLoaded=' + products.length + ' asins=' + [...matchesMap.keys()].join(',') + ' | alreadyExisting=' + [...matchesMap.keys()].filter(a => existingByAsin.has(a)).join(',') + ' | deleted=' + [...matchesMap.keys()].filter(a => deletedSet.has(a)).join(','));

  const TAG = getWebTag(env);
  const added = [];

  for (const [asin, { title, image, price, mrp }] of matchesMap) {
    if (added.length >= limit) break;
    if (deletedSet.has(asin) || existingByAsin.has(asin)) continue; // see IFS's same "leave it alone" note above

    let finalTitle = title;
    let finalImage = image;

    if (isGenericOrLogoTitle(finalTitle) || isGenericOrLogoImage(finalImage)) {
      const pageData = await fetchAmazonPageData(asin);
      if (pageData.title && !isGenericOrLogoTitle(pageData.title)) finalTitle = pageData.title;
      if (pageData.image && !isGenericOrLogoImage(pageData.image)) finalImage = pageData.image;

      if (isGenericOrLogoTitle(finalTitle) || isGenericOrLogoImage(finalImage)) {
        console.log(`Skipping DOTD deal for ${asin}: generic logo title or image could not be resolved.`);
        continue;
      }
    }

    if (!isValidDealPrice(price, mrp) || isSuspiciousFakePrice(finalTitle, price, mrp)) continue;
    const discNum = mrp > price && price > 0 ? Math.round((1 - price / mrp) * 100) : 0;
    if (discNum < 15 || discNum >= 100) continue;
    const priceStr = '₹' + price.toLocaleString('en-IN');
    const mrpStr = mrp > 0 ? '₹' + mrp.toLocaleString('en-IN') : priceStr;
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const isUpto = hasUptoOffInTitle(finalTitle);
    const link = `${baseLink}?tag=${TAG}`;
    const category = detectCategoryFromTitle(finalTitle);

    const lowestText = extractLowestPriceText(finalTitle) || null;

    added.push({
      id: `dotd_${Date.now()}_${added.length}`,
      asin, title: finalTitle, price: priceStr, mrp: mrpStr, disc: discStr,
      image: finalImage, link, category, highlights: ['Great deal on Amazon'],
      lowestPriceText: lowestText, featured: false,
      hidden: isUpto ? true : false,
      isUptoDeal: isUpto ? true : undefined,
      outOfStock: false,
      order: 0, addedAt: new Date().toISOString(), originalPrice: priceStr,
    });
  }

  if (added.length === 0) {
    await clearSyncError('DealOfTheDayIndia', env);
    await recordScraperStatus('dealoftheday', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'DealOfTheDayIndia: no new Amazon deals.' };
  }

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const final = await capLiveAndBury([...added, ...products], env);
  const msg = `DealOfTheDayIndia sync: +${added.length} new`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('DealOfTheDayIndia', env);
  await recordScraperStatus('dealoftheday', 'working', msg, added.length, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price DOTD post failed:', e.message));
  }

  return { success: true, added: added.length, message: msg, addedProducts: added };
}

// ── OfferTag Scraper ──────────────────────────────────────────────────────────

function parseOfferTagHtml(html) {
  const cards = html.split('<div class="featured-item-container').slice(1);
  const parsedDeals = [];
  for (const card of cards) {
    const linkM = card.match(/data-alt-href="([^"]+)"/i);
    if (!linkM) continue;
    const link = linkM[1].trim();

    const idM = card.match(/data-id="(\d+)"/i);
    const id = idM ? idM[1] : '';

    const slugM = card.match(/data-href="([^"]+)"/i);
    const slug = slugM ? slugM[1].trim() : '';

    const storeM = card.match(/class="[^"]*topDealTag[^"]*"[^>]*>([^<]+)<\/span>/i);
    const store = storeM ? storeM[1].trim() : '';

    const titleM = card.match(/<a[^>]+class="deal-title"[^>]*>[\s\S]*?<h4>\s*([\s\S]*?)\s*<\/h4>/i);
    let title = titleM ? decodeHtmlEntities(titleM[1].replace(/\s+/g, ' ').trim()) : '';

    // If card title is truncated with '..', recover full title from slug if possible
    if (title.endsWith('..') && slug) {
      const s = slug.replace(/^\/deal\//, '').replace(/-\d+$/, '');
      if (s && s.length > 10) {
        const words = s.split('-').map(w => w ? w.charAt(0).toUpperCase() + w.slice(1) : '');
        const slugTitle = words.join(' ').trim();
        if (slugTitle.length > title.length) {
          title = slugTitle;
        }
      }
    }

    const imgM = card.match(/<img[^>]+data-src="([^"]+)"[^>]*>/i) || card.match(/<img[^>]+src="([^"]+)"[^>]*>/i);
    const image = imgM ? imgM[1].trim() : '';

    const newPriceM = card.match(/class="new-price"[\s\S]*?<span>&#8377;([\d,]+)<\/span>/i);
    const oldPriceM = card.match(/class="old-price"[\s\S]*?<span>&#8377;([\d,]+)<\/span>/i);
    const price = newPriceM ? parseInt(newPriceM[1].replace(/,/g, '')) : 0;
    const mrp = oldPriceM ? parseInt(oldPriceM[1].replace(/,/g, '')) : price;

    const catM = card.match(/class="text-right rightDealTag"[^>]*>([^<]+)<\/span>/i);
    const category = catM ? decodeHtmlEntities(catM[1].trim()) : '';

    parsedDeals.push({ id, store, link, slug, title, image, price, mrp, category });
  }
  return parsedDeals;
}

async function scrapeAndSyncOfferTag(env, limit = 20) {
  const blockedBrands = await getBlockedBrands(env);
  const urlsToTry = [
    'https://www.offertag.in/?_cb=' + Date.now(),
    'https://www.offertag.in/loot-deals?_cb=' + Date.now(),
    'https://www.offertag.in/top-deals?_cb=' + Date.now()
  ];

  const matchesMap = new Map(); // asin -> { title, image, price, mrp, category }
  let lastError = null;

  const otHeaders = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-IN,en;q=0.9',
    'Cache-Control': 'no-cache'
  };

  for (const fetchUrl of urlsToTry) {
    try {
      let r = await fetchWithTimeout(fetchUrl, { headers: otHeaders }, 15000);
      if (!r.ok) {
        r = await fetchWithProxy(fetchUrl, { headers: otHeaders }, 15000, env);
      }
      if (!r.ok) continue;

      const pageHtml = await r.text();
      const parsedDeals = parseOfferTagHtml(pageHtml);

      for (const deal of parsedDeals) {
        // Amazon deals: extract ASIN
        const asinM = deal.link.match(/(?:dp|gp\/product|\/d)\/([A-Z0-9]{10})/i);
        if (!asinM) continue;
        const asin = asinM[1].toUpperCase();
        if (matchesMap.has(asin)) continue;

        const title = deal.title;
        if (!title || title.length < 5) continue;
        if (isBrandBlocked(title, blockedBrands)) continue;

        const price = deal.price;
        const mrp = deal.mrp > 0 ? deal.mrp : price;
        if (!(price > 0)) continue; // ₹0/blank price is unpostable

        const image = deal.image || asinImage(asin);
        const category = deal.category || detectCategoryFromTitle(title);

        matchesMap.set(asin, { title, image, price, mrp, category });
      }
    } catch (e) {
      lastError = e;
    }
  }

  if (matchesMap.size === 0) {
    const msg = lastError ? `OfferTag fetch failed: ${lastError.message}` : 'OfferTag: no Amazon deals found (structure may have changed)';
    await saveSyncError('OfferTag', msg, env);
    await recordScraperStatus('offertag', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));

  const TAG = getWebTag(env);
  const added = [];
  const updated = [];

  for (const [asin, { title, image, price, mrp, category: rawCat }] of matchesMap) {
    if (deletedSet.has(asin)) continue;

    let finalTitle = title;
    let finalImage = image;

    if (isGenericOrLogoTitle(finalTitle) || isGenericOrLogoImage(finalImage)) {
      const pageData = await fetchAmazonPageData(asin);
      if (pageData.title && !isGenericOrLogoTitle(pageData.title)) finalTitle = pageData.title;
      if (pageData.image && !isGenericOrLogoImage(pageData.image)) finalImage = pageData.image;

      if (isGenericOrLogoTitle(finalTitle) || isGenericOrLogoImage(finalImage)) {
        console.log(`Skipping OfferTag deal for ${asin}: generic logo title or image could not be resolved.`);
        continue;
      }
    }

    if (!isValidDealPrice(price, mrp) || isSuspiciousFakePrice(finalTitle, price, mrp)) continue;
    const discNum = mrp > price && price > 0 ? Math.round((1 - price / mrp) * 100) : 0;
    if (discNum < 15 || discNum >= 100) continue;
    const priceStr = '₹' + price.toLocaleString('en-IN');
    const mrpStr = mrp > 0 ? '₹' + mrp.toLocaleString('en-IN') : priceStr;
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const isUpto = hasUptoOffInTitle(finalTitle);
    const link = `${baseLink}?tag=${TAG}`;
    const category = detectCategoryFromTitle(finalTitle) || rawCat || 'Other';

    if (existingByAsin.has(asin)) {
      const existing = existingByAsin.get(asin);
      if (isDead(existing)) continue;
      const existingPrice = parsePrice(existing.price);
      const newPrice = parsePrice(priceStr);

      if (isValidPriceDrop(existingPrice, newPrice)) {
        const priceHistory = appendPriceHistory(existing, priceStr);
        const updatedProduct = { ...existing, price: priceStr, mrp: mrpStr, disc: discStr, link, outOfStock: false, priceHistory };
        const origPrice = parsePrice(existing.originalPrice || existing.price);
        if (origPrice && newPrice && shouldDemote(origPrice, newPrice)) {
          updatedProduct.priceIncreased = true;
        } else {
          delete updatedProduct.priceIncreased;
        }
        updated.push(updatedProduct);
      }
    } else {
      if (added.length >= limit) break;
      const lowestText = extractLowestPriceText(finalTitle) || null;
      added.push({
        id: `ot_${Date.now()}_${added.length}`,
        asin, title: finalTitle, price: priceStr, mrp: mrpStr, disc: discStr,
        image: finalImage, link, category, highlights: ['Great deal on Amazon'],
        lowestPriceText: lowestText, featured: false,
        hidden: isUpto ? true : false,
        isUptoDeal: isUpto ? true : undefined,
        outOfStock: false,
        order: 0, addedAt: new Date().toISOString(), originalPrice: priceStr,
      });
    }
  }

  if (added.length === 0 && updated.length === 0) {
    await clearSyncError('OfferTag', env);
    await recordScraperStatus('offertag', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'OfferTag: no new Amazon deals.' };
  }

  const updatedByAsin = new Map(updated.map(p => [p.asin.toUpperCase(), p]));
  const base = products.map(p => (p.asin && updatedByAsin.get(p.asin.toUpperCase())) || p);

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const final = await capLiveAndBury([...added, ...base], env);
  const msg = `OfferTag sync: +${added.length} new, ${updated.length} updated`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('OfferTag', env);
  await recordScraperStatus('offertag', 'working', msg, added.length, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price OfferTag post failed:', e.message));
  }

  return { success: true, added: added.length, updated: updated.length, message: msg, addedProducts: added };
}


// ── FreeKaaMaal Scraper ───────────────────────────────────────────────────────

async function scrapeAndSyncFreeKaaMaal(env, limit = 25) {
  const blockedBrands = await getBlockedBrands(env);
  const matchesMap = new Map(); // asin -> { title, image, price, mrp }
  let lastError = null;

  // 1. Homepage "Live Deals" feed (freshest live deals)
  try {
    const res = await fetchWithTimeout('https://freekaamaal.com/', {
      headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] }
    });
    if (res.ok) {
      const html = await res.text();
      const feedIdx = html.indexOf('id="deal-feed"');
      if (feedIdx !== -1) {
        const feedHtml = html.slice(feedIdx, feedIdx + 60000);
        const cardRegex = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        const candidateCards = [];

        while ((m = cardRegex.exec(feedHtml)) !== null) {
          const rawHref = m[1];
          const cardHtml = m[2];

          if (rawHref.startsWith('/') || rawHref.includes('how-cashback-works')) continue;

          const storeM = cardHtml.match(/class="[^"]*metaStore[^"]*"[^>]*>([^<]+)<\/span>/i);
          const storeName = storeM ? storeM[1].trim() : '';
          if (!storeName.toLowerCase().includes('amazon') && !rawHref.includes('amazon.in')) continue;

          const titleM = cardHtml.match(/<h3[^>]*>([^<]+)<\/h3>/i) || cardHtml.match(/alt="([^"]{5,})"/i);
          const rawTitle = titleM ? titleM[1].trim() : '';
          const title = decodeHtmlEntities(rawTitle.replace(/\s+/g, ' ').trim());
          if (!title || title.length < 5) continue;
          if (isBrandBlocked(title, blockedBrands)) continue;

          const priceM = cardHtml.match(/class="[^"]*price[^"]*"[^>]*>₹?\s*([\d,]+)/i) || cardHtml.match(/₹\s*([\d,]+)/);
          const delM = cardHtml.match(/<del[^>]*>[\s\S]*?₹\s*([\d,]+)/i);
          const price = priceM ? parseInt(priceM[1].replace(/,/g, ''), 10) : 0;
          const mrp = delM ? parseInt(delM[1].replace(/,/g, ''), 10) : price;
          if (!(price > 0)) continue;

          const imgM = cardHtml.match(/src="([^"]+)"/);
          let image = imgM ? imgM[1] : null;

          candidateCards.push({ rawHref, title, price, mrp, image });
        }

        for (const card of candidateCards) {
          if (matchesMap.size >= limit) break;
          let asin = null;
          const amzM = card.rawHref.match(/amazon\.in\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
          if (amzM) {
            asin = amzM[1].toUpperCase();
          } else if (card.rawHref.includes('fkm.asia/')) {
            try {
              const r = await fetchWithTimeout(card.rawHref, {
                method: 'GET',
                redirect: 'manual',
                headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] }
              });
              const loc = r.headers.get('location') || '';
              const locM = loc.match(/amazon\.in\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
              if (locM) asin = locM[1].toUpperCase();
            } catch {}
          }

          if (asin && !matchesMap.has(asin)) {
            const finalImage = (!card.image || card.image.includes('fkmlogo') || card.image.includes('.svg'))
              ? asinImage(asin)
              : card.image;
            matchesMap.set(asin, { title: card.title, image: finalImage, price: card.price, mrp: card.mrp });
          }
        }
      }
    }
  } catch (e) {
    lastError = e;
  }

  // 2. Fallback to /amazon-offers-today if more deals needed to reach limit
  if (matchesMap.size < limit) {
    try {
      const res = await fetchWithTimeout('https://www.freekaamaal.com/amazon-offers-today', {
        headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] }
      });
      if (res.ok) {
        const html = await res.text();
        const cardRegex = /<a[^>]+href="([^"]*amazon\.in\/(?:dp|gp\/product)\/([A-Z0-9]{10})[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
        let m;

        while ((m = cardRegex.exec(html)) !== null) {
          if (matchesMap.size >= limit) break;
          const asin = m[2].toUpperCase();
          if (matchesMap.has(asin)) continue;
          const cardHtml = m[3];

          const priceM = cardHtml.match(/class="[^"]*price[^"]*"[^>]*>₹?\s*([\d,]+)/i) || cardHtml.match(/₹\s*([\d,]+)/);
          const delM = cardHtml.match(/<del[^>]*>[\s\S]*?₹\s*([\d,]+)/i);
          const titleM = cardHtml.match(/<h3[^>]*>([^<]+)<\/h3>/i) || cardHtml.match(/alt="([^"]{5,})"/i);
          const imgM = cardHtml.match(/src="([^"]+)"/);

          const price = priceM ? parseInt(priceM[1].replace(/,/g, ''), 10) : 0;
          const mrp = delM ? parseInt(delM[1].replace(/,/g, ''), 10) : price;
          if (!(price > 0)) continue;

          const rawTitle = titleM ? titleM[1].trim() : '';
          const title = decodeHtmlEntities(rawTitle.replace(/\s+/g, ' ').trim());
          if (!title || title.length < 5) continue;
          if (isBrandBlocked(title, blockedBrands)) continue;

          let image = imgM ? imgM[1] : null;
          if (!image || image.includes('fkmlogo') || image.includes('.svg')) {
            image = asinImage(asin);
          }

          matchesMap.set(asin, { title, image, price, mrp });
        }
      }
    } catch (e) {
      if (!lastError) lastError = e;
    }
  }

  if (matchesMap.size === 0) {
    const msg = lastError ? `FreeKaaMaal fetch failed: ${lastError.message}` : 'FreeKaaMaal: no Amazon deals found (structure may have changed)';
    await saveSyncError('FreeKaaMaal', msg, env);
    await recordScraperStatus('freekaamaal', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));

  const TAG = getWebTag(env);
  const added = [];
  const updated = [];

  for (const [asin, { title, image, price, mrp }] of matchesMap) {
    if (deletedSet.has(asin)) continue;

    let finalTitle = title;
    let finalImage = image;

    // Fetch live Amazon page data to verify price, MRP, title, image, and stock
    const pageData = await fetchAmazonPageData(asin);
    if (pageData.title && !isGenericOrLogoTitle(pageData.title)) finalTitle = pageData.title;
    if (pageData.image && !isGenericOrLogoImage(pageData.image)) finalImage = pageData.image;

    if (isGenericOrLogoTitle(finalTitle) || isGenericOrLogoImage(finalImage)) {
      console.log(`Skipping FreeKaaMaal deal for ${asin}: generic logo title or image could not be resolved.`);
      continue;
    }

    if (pageData.isOOS || pageData.undeliverable) {
      console.log(`Skipping FreeKaaMaal deal for ${asin}: out of stock or undeliverable on Amazon.`);
      continue;
    }

    // Determine authoritative deal price & MRP:
    // If Amazon returns a live price, use Amazon's verified live price!
    let verifiedPrice = price;
    let verifiedMrp = mrp;

    if (pageData.price && pageData.price > 0) {
      verifiedPrice = pageData.price;
      verifiedMrp = (pageData.mrp && pageData.mrp > pageData.price) ? pageData.mrp : (mrp > pageData.price ? mrp : pageData.price);
    }

    if (!isValidDealPrice(verifiedPrice, verifiedMrp)) continue;
    const discNum = verifiedMrp > verifiedPrice && verifiedPrice > 0 ? Math.round((1 - verifiedPrice / verifiedMrp) * 100) : 0;
    // Discard any deal with no real discount (< 15% off) or 0% discount
    if (discNum < 15 || discNum >= 100) {
      console.log(`Skipping FreeKaaMaal deal for ${asin}: discount ${discNum}% is below threshold (${verifiedPrice}/${verifiedMrp}).`);
      continue;
    }

    // Sanity check for fake seller prices
    if (isSuspiciousFakePrice(finalTitle, verifiedPrice, verifiedMrp)) {
      console.log(`Skipping suspicious deal for ${asin}: ₹${verifiedPrice} / MRP ₹${verifiedMrp} - ${finalTitle}`);
      continue;
    }

    const priceStr = '₹' + verifiedPrice.toLocaleString('en-IN');
    const mrpStr = verifiedMrp > 0 ? '₹' + verifiedMrp.toLocaleString('en-IN') : priceStr;
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const isUpto = hasUptoOffInTitle(finalTitle);
    const link = `${baseLink}?tag=${TAG}`;
    const category = pageData.category || detectCategoryFromTitle(finalTitle);

    if (existingByAsin.has(asin)) {
      const existing = existingByAsin.get(asin);
      if (isDead(existing)) continue;
      const existingPrice = parsePrice(existing.price);
      const newPrice = parsePrice(priceStr);

      // Only allow price drop if verified on Amazon
      if (pageData.price && pageData.price === verifiedPrice && isValidPriceDrop(existingPrice, newPrice)) {
        const priceHistory = appendPriceHistory(existing, priceStr);
        const updatedProduct = { ...existing, price: priceStr, mrp: mrpStr, disc: discStr, link, outOfStock: false, priceHistory };
        const origPrice = parsePrice(existing.originalPrice || existing.price);
        if (origPrice && newPrice && shouldDemote(origPrice, newPrice)) {
          updatedProduct.priceIncreased = true;
        } else {
          delete updatedProduct.priceIncreased;
        }
        updated.push(updatedProduct);
      }
    } else {
      if (added.length >= limit) break;
      const lowestText = pageData.badge || extractLowestPriceText(finalTitle) || null;
      added.push({
        id: `fkm_${Date.now()}_${added.length}`,
        asin, title: finalTitle, price: priceStr, mrp: mrpStr, disc: discStr,
        image: finalImage, link, category,
        highlights: (pageData.highlights && pageData.highlights.length) ? pageData.highlights : ['Great deal on Amazon'],
        lowestPriceText: lowestText, featured: false,
        hidden: isUpto ? true : false,
        isUptoDeal: isUpto ? true : undefined,
        outOfStock: false,
        order: 0, addedAt: new Date().toISOString(), originalPrice: priceStr,
      });
    }
  }

  if (added.length === 0 && updated.length === 0) {
    await clearSyncError('FreeKaaMaal', env);
    await recordScraperStatus('freekaamaal', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'FreeKaaMaal: no new Amazon deals.' };
  }

  const updatedByAsin = new Map(updated.map(p => [p.asin.toUpperCase(), p]));
  const base = products.map(p => (p.asin && updatedByAsin.get(p.asin.toUpperCase())) || p);

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const final = await capLiveAndBury([...added, ...base], env);
  const msg = `FreeKaaMaal sync: +${added.length} new, ${updated.length} updated`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('FreeKaaMaal', env);
  await recordScraperStatus('freekaamaal', 'working', msg, added.length, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price FreeKaaMaal post failed:', e.message));
  }

  return { success: true, added: added.length, updated: updated.length, message: msg, addedProducts: added };
}

// ── DealsAndDeals Scraper (Direct fetch — 0 proxy credits) ───────────────────

async function scrapeAndSyncDealsAndDeals(env, limit = 25) {
  let html;
  try {
    const targetUrl = 'https://dealsanddeals.in/?view=all';
    const r = await fetchWithTimeout(targetUrl, {
      headers: {
        'User-Agent': AMZ_HEADERS['User-Agent'],
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    }, 15000);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    html = await r.text();
  } catch (e) {
    const msg = `DealsAndDeals fetch failed: ${e.message}`;
    console.error(msg);
    await saveSyncError('DealsAndDeals', msg, env);
    await recordScraperStatus('dealsanddeals', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  let allDeals = [];
  try {
    allDeals = parseDealsAndDealsHtml(html);
  } catch (e) {
    const msg = `DealsAndDeals parse failed: ${e.message}`;
    await saveSyncError('DealsAndDeals', msg, env);
    await recordScraperStatus('dealsanddeals', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const blockedBrands = await getBlockedBrands(env);

  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
  const seenThisRun = new Set();

  const TAG = getWebTag(env);
  const added = [];
  const updated = [];

  for (const deal of allDeals) {
    const dndId = deal.id;
    if (!dndId) continue;

    const title = (deal.title || '').trim();
    if (!title || title.length < 5) continue;
    if (isBrandBlocked(title, blockedBrands)) continue;

    const price = Math.round(deal.deal_price);
    const mrp = Math.round(deal.original_price > 0 ? deal.original_price : price);
    if (!(price > 0)) continue; // skip null or zero price items

    // Resolve merchant target link (cached in KV for 7 days)
    let loc = null;
    const kvKey = `dnd_go:${dndId}`;
    if (env.KV) {
      loc = await env.KV.get(kvKey).catch(() => null);
    }
    if (!loc) {
      try {
        const goUrl = `https://dealsanddeals.in/go/${dndId}`;
        const resp = await fetchWithTimeout(goUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] }
        }, 6000);
        loc = resp.headers.get('location') || '';
        if (loc && env.KV) {
          await env.KV.put(kvKey, loc, { expirationTtl: 7 * 86400 }).catch(() => {});
        }
      } catch (err) {
        console.log(`Failed to resolve DealsAndDeals /go/${dndId}: ${err.message}`);
        continue;
      }
    }

    if (!loc) continue;

    // Amazon deals: extract ASIN
    const asin = extractAsin(loc);
    if (!asin) continue;

    if (deletedSet.has(asin) || seenThisRun.has(asin)) continue;
    seenThisRun.add(asin);

    if (isGenericOrLogoTitle(title)) continue;
    if (!isValidDealPrice(price, mrp) || isSuspiciousFakePrice(title, price, mrp)) continue;

    const discNum = mrp > price && price > 0 ? Math.round((1 - price / mrp) * 100) : 0;
    if (discNum < 15 || discNum >= 100) continue;

    const priceStr = '₹' + price.toLocaleString('en-IN');
    const mrpStr = mrp > 0 ? '₹' + mrp.toLocaleString('en-IN') : priceStr;
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const isUpto = hasUptoOffInTitle(title);
    const link = `${baseLink}?tag=${TAG}`;
    const category = detectCategoryFromTitle(title) || 'Other';
    const image = deal.image_url || asinImage(asin);

    if (existingByAsin.has(asin)) {
      const existing = existingByAsin.get(asin);
      if (isDead(existing)) continue;
      const existingPrice = parsePrice(existing.price);
      const newPrice = parsePrice(priceStr);

      if (isValidPriceDrop(existingPrice, newPrice)) {
        const priceHistory = appendPriceHistory(existing, priceStr);
        const updatedProduct = {
          ...existing,
          price: priceStr,
          mrp: mrpStr,
          disc: discStr,
          link,
          outOfStock: false,
          priceHistory
        };
        const origPrice = parsePrice(existing.originalPrice || existing.price);
        if (origPrice && newPrice && shouldDemote(origPrice, newPrice)) {
          updatedProduct.priceIncreased = true;
        } else {
          delete updatedProduct.priceIncreased;
        }
        updated.push(updatedProduct);
      }
    } else {
      if (added.length >= limit) break;
      const lowestText = extractLowestPriceText(title) || null;
      added.push({
        id: `dnd_${Date.now()}_${added.length}`,
        asin,
        title,
        price: priceStr,
        mrp: mrpStr,
        disc: discStr,
        image,
        link,
        category,
        highlights: ['Great deal on Amazon'],
        lowestPriceText: lowestText,
        featured: false,
        hidden: isUpto ? true : false,
        isUptoDeal: isUpto ? true : undefined,
        outOfStock: false,
        order: 0,
        addedAt: new Date().toISOString(),
        originalPrice: priceStr,
        source: 'dealsanddeals'
      });
    }
  }

  if (added.length === 0 && updated.length === 0) {
    await clearSyncError('DealsAndDeals', env);
    await recordScraperStatus('dealsanddeals', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'No new or updated DealsAndDeals deals.' };
  }

  const updatedByAsin = new Map(updated.map(p => [p.asin.toUpperCase(), p]));
  const base = products.map(p => (p.asin && updatedByAsin.get(p.asin.toUpperCase())) || p);

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const final = await capLiveAndBury([...added, ...base], env);

  const msg = `DealsAndDeals sync: +${added.length} new, ${updated.length} updated`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('DealsAndDeals', env);
  await recordScraperStatus('dealsanddeals', 'working', msg, added.length, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price DealsAndDeals post failed:', e.message));
  }

  return { success: true, added: added.length, updated: updated.length, message: msg, addedProducts: added };
}

// ── DealPrix Scraper (Direct fetch — 0 proxy credits) ─────────────────────────

async function scrapeAndSyncDealPrix(env, limit = 25) {
  let allDeals = [];
  let fetchError = null;

  // 1. Try fetching the 500-deal JSON feed directly
  try {
    const jsonUrl = `https://dealprix.in/data/deals_live.json?v=${Math.floor(Date.now() / 300000)}`;
    const r = await fetchWithTimeout(jsonUrl, {
      headers: {
        'User-Agent': AMZ_HEADERS['User-Agent'],
        'Accept': 'application/json,text/plain,*/*'
      }
    }, 15000);
    if (r.ok) {
      const parsedJson = await r.json();
      if (Array.isArray(parsedJson) && parsedJson.length > 0) {
        allDeals = parsedJson;
      }
    }
  } catch (e) {
    fetchError = e;
    console.log(`DealPrix JSON fetch failed (${e.message}), trying HTML fallback...`);
  }

  // 2. Fallback to scraping deals.html if JSON feed failed
  if (allDeals.length === 0) {
    try {
      const htmlUrl = 'https://dealprix.in/deals.html';
      const r = await fetchWithTimeout(htmlUrl, {
        headers: {
          'User-Agent': AMZ_HEADERS['User-Agent'],
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      }, 15000);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const html = await r.text();
      allDeals = parseDealPrixHtml(html);
    } catch (e) {
      const msg = `DealPrix fetch failed: ${fetchError ? fetchError.message + ' | ' : ''}${e.message}`;
      console.error(msg);
      await saveSyncError('DealPrix', msg, env);
      await recordScraperStatus('dealprix', 'error', msg, 0, env);
      return { success: false, count: 0, message: msg };
    }
  }

  if (allDeals.length === 0) {
    const msg = 'DealPrix: no deals found in feed or HTML';
    await saveSyncError('DealPrix', msg, env);
    await recordScraperStatus('dealprix', 'error', msg, 0, env);
    return { success: false, count: 0, message: msg };
  }

  const { products, sha } = await getProductsFile(env);
  let { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
  const blockedBrands = await getBlockedBrands(env);

  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
  const seenThisRun = new Set();

  const TAG = getWebTag(env);
  const added = [];
  const updated = [];

  for (const deal of allDeals) {
    const rawLink = deal.url || deal.affiliateUrl || deal.link || '';
    const asinM = rawLink.match(/(?:dp|gp\/product|\/d)\/([A-Z0-9]{10})/i);
    if (!asinM) continue;
    const asin = asinM[1].toUpperCase();

    if (deletedSet.has(asin)) continue;
    if (seenThisRun.has(asin)) continue;
    seenThisRun.add(asin);

    const title = (deal.title || '').trim();
    if (!title || title.length < 5) continue;
    if (isBrandBlocked(title, blockedBrands)) continue;

    const price = Math.round(deal.price);
    const mrp = Math.round(deal.mrp > 0 ? deal.mrp : price);
    if (!(price > 0)) continue;

    if (!isValidDealPrice(price, mrp) || isSuspiciousFakePrice(title, price, mrp)) continue;
    const discNum = mrp > price && price > 0 ? Math.round((1 - price / mrp) * 100) : (deal.discount || 0);
    if (discNum < 15 || discNum >= 100) continue;

    const priceStr = '₹' + price.toLocaleString('en-IN');
    const mrpStr = mrp > 0 ? '₹' + mrp.toLocaleString('en-IN') : priceStr;
    const discStr = discNum > 0 ? `-${discNum}%` : '0%';
    const baseLink = `https://www.amazon.in/dp/${asin}`;
    const isUpto = hasUptoOffInTitle(title);
    const link = `${baseLink}?tag=${TAG}`;
    const category = detectCategoryFromTitle(title) || deal.category || 'Other';
    const image = (deal.image && !deal.image.includes('unsplash.com')) ? deal.image : asinImage(asin);

    if (existingByAsin.has(asin)) {
      const existing = existingByAsin.get(asin);
      if (isDead(existing)) continue;
      const existingPrice = parsePrice(existing.price);
      const newPrice = parsePrice(priceStr);

      if (isValidPriceDrop(existingPrice, newPrice)) {
        const priceHistory = appendPriceHistory(existing, priceStr);
        const updatedProduct = {
          ...existing,
          price: priceStr,
          mrp: mrpStr,
          disc: discStr,
          link,
          outOfStock: false,
          priceHistory
        };
        const origPrice = parsePrice(existing.originalPrice || existing.price);
        if (origPrice && newPrice && shouldDemote(origPrice, newPrice)) {
          updatedProduct.priceIncreased = true;
        } else {
          delete updatedProduct.priceIncreased;
        }
        updated.push(updatedProduct);
      }
    } else {
      if (added.length >= limit) break;
      const lowestText = extractLowestPriceText(title) || (deal.badge && /lowest|all-time/i.test(deal.badge) ? deal.badge : null);
      added.push({
        id: `dpx_${Date.now()}_${added.length}`,
        asin,
        title,
        price: priceStr,
        mrp: mrpStr,
        disc: discStr,
        image,
        link,
        category,
        highlights: ['Great deal on Amazon'],
        lowestPriceText: lowestText,
        featured: false,
        hidden: isUpto ? true : false,
        isUptoDeal: isUpto ? true : undefined,
        outOfStock: false,
        order: 0,
        addedAt: new Date().toISOString(),
        originalPrice: priceStr,
        source: 'dealprix'
      });
    }
  }

  if (added.length === 0 && updated.length === 0) {
    await clearSyncError('DealPrix', env);
    await recordScraperStatus('dealprix', 'working', 'No new deals', 0, env);
    return { success: true, count: 0, message: 'No new or updated DealPrix deals.' };
  }

  // DealPrix feed prices frequently reflect stale/bank-offer prices rather than live Amazon checkout prices.
  // Require live Amazon Creators API verification before saving new DealPrix deals or applying price drops.
  // Keep non-lowest-price DealPrix deals hidden by default; checkLowestPriceBadges will auto-unhide them
  // if Amazon's product page has a genuine lowest-price badge.
  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const verifiedAdded = [];
  for (const p of added) {
    const verified = p._verifiedByAmazon === true;
    delete p._verifiedByAmazon;
    if (!verified || p.outOfStock) continue;
    const discPct = parseInt(String(p.disc || '').replace(/[^0-9]/g, ''), 10) || 0;
    if (discPct < 15) continue;
    if (!p.isUptoDeal && !p.lowestPriceText) {
      p.hidden = true;
      p.dealprixAutoHidden = true;
    }
    verifiedAdded.push(p);
  }

  if (updated.length > 0) await enrichAndVerifyNewAmazonDeals(updated, env);
  const verifiedUpdated = [];
  for (const p of updated) {
    const verified = p._verifiedByAmazon === true;
    delete p._verifiedByAmazon;
    if (!verified || p.outOfStock) continue;
    const existing = existingByAsin.get(p.asin.toUpperCase());
    const existingPrice = existing ? parsePrice(existing.price) : null;
    const verifiedPrice = parsePrice(p.price);
    if (!isValidPriceDrop(existingPrice, verifiedPrice)) continue;
    verifiedUpdated.push(p);
  }

  if (verifiedAdded.length === 0 && verifiedUpdated.length === 0) {
    await clearSyncError('DealPrix', env);
    await recordScraperStatus('dealprix', 'working', 'No verified deals', 0, env);
    return { success: true, count: 0, message: 'No verified DealPrix deals or price drops.' };
  }

  const updatedByAsin = new Map(verifiedUpdated.map(p => [p.asin.toUpperCase(), p]));
  const base = products.map(p => (p.asin && updatedByAsin.get(p.asin.toUpperCase())) || p);
  const final = await capLiveAndBury([...verifiedAdded, ...base], env);

  const msg = `DealPrix sync: +${verifiedAdded.length} new, ${verifiedUpdated.length} updated`;
  await saveProductsFile(final, sha, msg, env);
  await clearSyncError('DealPrix', env);
  await recordScraperStatus('dealprix', 'working', msg, verifiedAdded.length, env);

  const lowestDeals = verifiedAdded.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price DealPrix post failed:', e.message));
  }

  return { success: true, added: verifiedAdded.length, updated: verifiedUpdated.length, message: msg, addedProducts: verifiedAdded };
}

// ── Price check + OOS detection (Creators API) ────────────────────────────────
function isValidDealPrice(price, mrp) {
  const p = parsePrice(price);
  if (!p || p < 10) return false;
  const m = parsePrice(mrp);
  if (m && m > 0) {
    if (m <= p) return false; // Must have genuine discount (mrp > price)
    const disc = Math.round((1 - p / m) * 100);
    if (disc < 10 || disc >= 100) return false;
    if (m >= 500 && p < 20) return false;
    if (m >= 5000 && p < 100) return false;
    if (m >= 50000 && p < 1000) return false;
  }
  return true;
}

function isSuspiciousFakePrice(title, price, mrp) {
  const p = parsePrice(price);
  const m = parsePrice(mrp);
  if (!p) return true;
  if (m && m <= p) return true; // 0% discount
  const lower = (title || '').toLowerCase();

  // Branded shoes (Adidas, Puma, Reebok, Nike, Asics, Fila) under ₹400 or MRP < ₹1,500
  if ((lower.includes('adidas') || lower.includes('puma') || lower.includes('reebok') || lower.includes('nike') || lower.includes('asics') || lower.includes('fila')) && (lower.includes('shoe') || lower.includes('sneaker'))) {
    if (p < 400 || (m && m < 1500)) return true;
  }

  // Water heaters / geysers under ₹1,000 or MRP < ₹2,500 (exclude rods / immersion heaters)
  if ((lower.includes('water heater') || lower.includes('geyser')) && !lower.includes('rod') && !lower.includes('immersion') && (p < 1000 || (m && m < 2500))) {
    return true;
  }

  // Actual Laptops under ₹15,000 (exclude laptop accessories)
  const isAccessory = /\b(?:bag|backpack|sleeve|cover|skin|stand|adapter|cable|mouse|mousepad|deskpad|cooling pad|cooler|battery|charger|headset|headphone|case|cabinet|hub|dock|mount|cleaner|screen protector)\b/i.test(lower);
  if (lower.includes('laptop') && !isAccessory && p < 15000) {
    return true;
  }

  // Electric chopper under ₹350
  if (lower.includes('chopper') && lower.includes('electric') && p < 350) return true;

  // Branded shirts/t-shirts under ₹100
  if ((lower.includes('spykar') || lower.includes('arrow') || lower.includes('levis') || lower.includes("levi's")) && (lower.includes('shirt') || lower.includes('jeans')) && p < 100) {
    return true;
  }

  return false;
}

function isValidPriceDrop(existingPrice, newPrice) {
  const oldP = parsePrice(existingPrice);
  const newP = parsePrice(newPrice);
  if (!oldP || !newP) return false;
  if (newP >= oldP) return false;
  if (newP < 10) return false;
  if (oldP >= 200 && newP < oldP * 0.20) return false;
  if (oldP >= 5000 && newP < 500) return false;
  if (oldP >= 50000 && newP < 5000) return false;
  return true;
}

function parsePrice(str) {
  if (str === null || str === undefined || str === '') return null;
  if (typeof str === 'number') return str > 0 ? Math.round(str) : null;
  const n = parseFloat(String(str).replace(/[^0-9.]/g,''));
  return n > 0 ? Math.round(n) : null;
}

/** Extract price and MRP from Creators API v1 offersV2 listing (handles both money.amount and legacy amount). */
function extractCreatorsPrice(listing, fallbackMrp = null) {
  const amount = listing?.price?.money?.amount ?? listing?.price?.amount ?? null;
  const mrp = listing?.price?.savingBasis?.money?.amount
    ?? listing?.price?.savingBasis?.amount
    ?? listing?.dealDetails?.originalPrice?.amount
    ?? fallbackMrp
    ?? amount;
  return { amount, mrp };
}

// Our own price-history tracker — no external API (Keepa is a paid product
// with real token limits; we already fetch prices ourselves via the Creators
// API and DR feed, this just stops throwing that data away). Only appends
// when the price actually changes, not on every check, so growth tracks real
// volatility instead of check frequency — most products change price rarely,
// keeping products.json's size increase small. Capped at 40 points/product as
// a hard ceiling regardless (products.json already crossed GitHub's 1MB
// Contents-API inline-read limit once; the Git-Blobs-API fallback handles any
// size now, but there's no reason to let this grow unbounded either).
const PRICE_HISTORY_CAP = 40;
function appendPriceHistory(product, newPriceStr) {
  const history = Array.isArray(product.priceHistory) ? [...product.priceHistory] : [];
  if (!history.length) {
    // Seed with the price the product started at, so the chart always has a
    // real first point instead of starting mid-story at the first change.
    history.push({ date: product.addedAt || new Date().toISOString(), price: product.price });
  }
  history.push({ date: new Date().toISOString(), price: newPriceStr });
  return history.slice(-PRICE_HISTORY_CAP);
}

function shouldDemote(origPrice, currentPrice) {
  if (!origPrice || !currentPrice) return false;
  const threshold = origPrice < 500 ? 1.25 : 1.15;
  return currentPrice >= origPrice * threshold;
}

// ── Enrich and verify newly discovered Amazon deals at ingestion ────────────
async function enrichAndVerifyNewAmazonDeals(newDeals, env) {
  if (!newDeals || !newDeals.length) return newDeals;
  const amzDeals = newDeals.filter(p => p && p.asin && !p.outOfStock && !p.hidden && !p.dead);
  if (!amzDeals.length) return newDeals;

  const accessKey = env.CREATOR_OOS_ACCESS_KEY || env.PA_ACCESS_KEY;
  const secretKey = env.CREATOR_OOS_SECRET_KEY || env.PA_SECRET_KEY;
  if (!accessKey || !secretKey) return newDeals;

  try {
    const token = await getAccessToken(accessKey, secretKey);
    const CHUNK = 10;
    for (let i = 0; i < amzDeals.length; i += CHUNK) {
      if (i > 0) await new Promise(r => setTimeout(r, 1100)); // Respect 1 TPS Creators API limit
      const chunk = amzDeals.slice(i, i + CHUNK);
      const asins = chunk.map(p => p.asin.trim().toUpperCase());
      const reqBody = JSON.stringify({
        itemIds: asins, itemIdType: 'ASIN', marketplace: 'www.amazon.in',
        partnerTag: getWebTag(env),
        resources: ['itemInfo.title','offersV2.listings.price','offersV2.listings.availability','offersV2.listings.dealDetails','images.primary.large'],
      });
      const reqInit = {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'x-marketplace': 'www.amazon.in' },
        body: reqBody,
      };
      let resp = await fetchWithTimeout('https://creatorsapi.amazon/catalog/v1/getItems', reqInit, 7000);
      if (resp.status === 429 || resp.status === 503) {
        await new Promise(r => setTimeout(r, 1500));
        resp = await fetchWithTimeout('https://creatorsapi.amazon/catalog/v1/getItems', reqInit, 7000);
      }

      if (!resp.ok) {
        console.warn(`enrichAndVerifyNewAmazonDeals chunk ${i} HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      const items = data.itemsResult?.items || [];
      const now = Date.now();

      for (const p of chunk) {
        const item = items.find(it => it.asin?.toUpperCase() === p.asin?.toUpperCase());
        if (!item) continue;
        p.lastChecked = now;

        // Stock check: mark OOS if unavailable or no active seller listings
        const listing = item?.offersV2?.listings?.[0];
        const availability = listing?.availability;
        const availMsg = (availability?.message || '').toLowerCase();
        const isOOS = availability?.type === 'OUT_OF_STOCK' ||
          availMsg.includes('currently unavailable') ||
          (!item.offersV2?.listings || item.offersV2.listings.length === 0);

        if (isOOS) {
          p.outOfStock = true;
          p._verifiedByAmazon = true;
          console.log(`[New Deal Ingest OOS] ${p.asin} is out of stock on Amazon, marked OOS`);
          continue;
        }

        // Image upgrade: replace low-res/scraped thumbnail with official Amazon large image
        const amImg = item?.images?.primary?.large?.url;
        if (amImg && (!p.image || p.image.includes('_SL150_') || p.image.includes('_AC_US40_') || p.image.includes('_SX150_') || p.image.includes('_SL75_') || p.image.includes('media-amazon.com/images/I/'))) {
          p.image = amImg;
        }

        // Live price verify: ensure live checkout price matches aggregator price
        const dbPrice = parsePrice(p.price);
        const dbMrp = parsePrice(p.mrp);
        const { amount: amPrice, mrp: rawAmMrp } = extractCreatorsPrice(listing, dbMrp || dbPrice);
        if (amPrice && amPrice > 0) {
          p._verifiedByAmazon = true;
          let amMrp = rawAmMrp && rawAmMrp >= amPrice ? rawAmMrp : amPrice;
          if (isValidDealPrice(amPrice, amMrp)) {
            const newDisc = amPrice && amMrp && amMrp > amPrice ? Math.round((1 - amPrice / amMrp) * 100) : 0;
            p.price = '₹' + Math.round(amPrice).toLocaleString('en-IN');
            p.mrp = '₹' + Math.round(amMrp).toLocaleString('en-IN');
            p.disc = newDisc > 0 ? `-${newDisc}%` : '0%';
          }
        }
      }
    }
  } catch (err) {
    console.warn('enrichAndVerifyNewAmazonDeals skipped on error:', err.message);
  }
  return newDeals;
}

async function checkAndCleanDeals(env, options = {}) {
  const { products, sha } = await getProductsFile(env);
  if (!products.length) return { success: true, message: 'No products to check.' };

  const accessKey = env.CREATOR_OOS_ACCESS_KEY || env.PA_ACCESS_KEY;
  const secretKey = env.CREATOR_OOS_SECRET_KEY || env.PA_SECRET_KEY;
  let token;
  try { token = await getAccessToken(accessKey, secretKey); }
  catch (e) { throw new Error(`Auth failed: ${e.message}`); }

  // Rotate through products: check oldest-checked first.
  // Dedicated key (CREATOR_OOS_ACCESS_KEY) allows higher batch sizes (150 per run = 15 chunks)
  // safely staying well below Cloudflare's 50 subrequest limit while completing sweeps faster.
  const live = products.filter(p => !isDead(p));
  const withAsin = live.filter(p => p.asin);
  // All ASIN deals can be checked for OOS. For deals with coupons, we protect their
  // discounted price from being overwritten with the higher non-coupon API base price.
  const sorted = [...withAsin].sort((a, b) => (a.lastChecked || 0) - (b.lastChecked || 0));
  const checkLimit = options.all ? sorted.length : (options.limit || 150);
  const toCheck = sorted.slice(0, checkLimit);

  const productMap = new Map(products.map(p => [p.id, { ...p }]));
  let priceDrops = 0;
  let upgradedImages = 0;
  let changed = false;

  const CHUNK = 10;
  for (let i = 0; i < toCheck.length; i += CHUNK) {
    const chunk = toCheck.slice(i, i + CHUNK);
    const asins = chunk.map(p => p.asin);
    const now = Date.now();

    try {
      const reqInit = {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'x-marketplace': 'www.amazon.in' },
        body: JSON.stringify({
          itemIds: asins, itemIdType: 'ASIN', marketplace: 'www.amazon.in',
          partnerTag: getWebTag(env),
          resources: ['itemInfo.title','offersV2.listings.price','offersV2.listings.availability','offersV2.listings.dealDetails','images.primary.large'],
        }),
      };
      let resp = await fetchWithTimeout('https://creatorsapi.amazon/catalog/v1/getItems', reqInit);
      if (resp.status === 429 || resp.status === 503) {
        await new Promise(r => setTimeout(r, 1500));
        resp = await fetchWithTimeout('https://creatorsapi.amazon/catalog/v1/getItems', reqInit);
      }
      if (!resp.ok) {
        console.error(`GetItems chunk ${i} HTTP ${resp.status}`);
        continue;
      }

      // Only update lastChecked when the API response succeeds to retry rate-limited items
      chunk.forEach(p => { const u = productMap.get(p.id); if (u) u.lastChecked = now; });
      const data = await resp.json();
      const items = data.itemsResult?.items || [];
      const returnedAsins = new Set(items.map(it => it.asin.toUpperCase()));

      for (const p of chunk) {
        const updated = productMap.get(p.id);
        const item = items.find(it => it.asin.toUpperCase() === p.asin.toUpperCase());

        // OOS detection: check availability flag, message, or missing offers
        const listing = item?.offersV2?.listings?.[0];
        const availability = listing?.availability;
        const availMsg = (availability?.message || '').toLowerCase();
        const isOOS = availability?.type === 'OUT_OF_STOCK' ||
          availMsg.includes('currently unavailable') ||
          (item && (!item.offersV2?.listings || item.offersV2.listings.length === 0));
        const isLowStockOrUndeliverable = !!availMsg.match(/only\s+[1-4]\s+left\s+in\s+stock/) ||
          availMsg.includes('cannot be shipped');

        if (isLowStockOrUndeliverable) {
          if (!updated.lowStock) { updated.lowStock = true; changed = true; }
        } else if (updated.lowStock) {
          delete updated.lowStock;
          changed = true;
        }

        // Auto-upgrade image to official high-resolution Amazon image if available
        const amImg = item?.images?.primary?.large?.url;
        if (amImg && (!updated.image || updated.image.includes('_SL150_') || updated.image.includes('_AC_US40_') || updated.image.includes('_SX150_') || updated.image.includes('_SL75_') || updated.image.includes('media-amazon.com/images/I/'))) {
          if (updated.image !== amImg) {
            updated.image = amImg;
            upgradedImages++;
            changed = true;
          }
        }

        if (isOOS) {
          if (!updated.outOfStock) {
            updated.outOfStock = true;
            changed = true;
          }
          continue;
        }

        // Back in stock
        if (updated.outOfStock) { updated.outOfStock = false; changed = true; }

        // Low stock detection (1-4 left in stock)
        const availMessage = (availability?.message || '').toLowerCase();
        const stockMatch = availMessage.match(/only (\d+) left in stock/);
        let isLowStock = false;
        if (stockMatch) {
          const qty = parseInt(stockMatch[1], 10);
          if (qty >= 1 && qty <= 4) {
            isLowStock = true;
          }
        }
        const lowStockStateChanged = (updated.lowStock === true) !== isLowStock;
        if (lowStockStateChanged) {
          if (isLowStock) {
            updated.lowStock = true;
          } else {
            delete updated.lowStock;
          }
          changed = true;
        }

        // No price from API — don't overwrite with NaN, skip price update
        const { amount: amPrice, mrp: rawAmMrp } = extractCreatorsPrice(listing, parsePrice(p.mrp));
        if (!amPrice || amPrice < 10 || Math.round(amPrice).toString().length > 7) continue;

        const dbPrice = parsePrice(p.price);
        // If this product is a coupon deal, the API base price will be higher than the scraped coupon price.
        // We do NOT overwrite the discounted coupon deal price with the higher base price.
        const isCouponDeal = (p.title || '').match(/\[[^\]]*coupon[^\]]*\]/i) || p.couponText || p.coupon;
        if (isCouponDeal && dbPrice !== null && amPrice >= dbPrice) {
          continue;
        }
        if (dbPrice !== null && amPrice < dbPrice && !isValidPriceDrop(dbPrice, amPrice)) {
          console.log(`priceCheck: skipping suspicious price collapse for ${p.asin}: ${p.price} -> ₹${amPrice}`);
          continue;
        }

        let amMrp = rawAmMrp || amPrice;
        if (Math.round(amMrp).toString().length > 7 || amMrp < amPrice) {
          amMrp = amPrice;
        }
        const newDisc = amPrice && amMrp && amMrp > amPrice ? Math.round((1 - amPrice / amMrp) * 100) : 0;
        const newPriceStr = '₹' + Math.round(amPrice).toLocaleString('en-IN');
        const newMrpStr = '₹' + Math.round(amMrp).toLocaleString('en-IN');
        const newDiscStr = newDisc > 0 ? `-${newDisc}%` : '0%';

        const priceStrChanged = updated.price !== newPriceStr;
        const priceChanged = priceStrChanged || updated.mrp !== newMrpStr || updated.disc !== newDiscStr;
        const priceDrop = dbPrice !== null && amPrice < dbPrice;

        if (priceStrChanged) {
          updated.priceHistory = appendPriceHistory(updated, newPriceStr);
        }
        if (priceChanged) {
          updated.price = newPriceStr;
          updated.mrp = newMrpStr;
          updated.disc = newDiscStr;
          changed = true;
        }

        // Price check original-price escalation detection
        const origPrice = parsePrice(p.originalPrice || p.price);
        if (origPrice && amPrice && shouldDemote(origPrice, amPrice)) {
          updated.priceIncreased = true;
        } else {
          delete updated.priceIncreased;
        }
        if ((updated.priceIncreased === true) !== (p.priceIncreased === true)) {
          changed = true;
        }

        // Price drop: update in place only — no position bump (deals age out
        // normally by time) and never touch addedAt, that's the deal's true
        // first-seen time. Refreshing either made old deals look brand new.
        if (priceDrop) {
          // Dashboard bell alert — rides this products.json commit, zero KV cost.
          // p.price is the pre-sync price (updated is a copy).
          updated.priceDropText = `${p.price} → ${newPriceStr}`;
          priceDrops++;
          changed = true;
        } else if (updated.priceDropText && dbPrice !== null && amPrice > dbPrice) {
          // Price climbed back up — the drop alert is stale, retire it
          delete updated.priceDropText;
          changed = true;
        }
      }
    } catch (err) {
      console.error(`Chunk ${i} error:`, err.message);
    }
    if (i + CHUNK < toCheck.length) {
      await new Promise(r => setTimeout(r, 1100)); // Respect 1 TPS strictly
    }
  }

  // Keep OOS products pinned to the bottom every cycle (same rule as the
  // dashboard's manual "Push OOS to Bottom" button). Zero-price products
  // become TOMBSTONES — hidden, off Telegram, but still in the array so the
  // source feeds (which keep listing dead products for days) can't re-add
  // them at the top as "new". Their TG-posted marks are deliberately KEPT:
  // clearing them is what let every re-add DM the admin again. OOS takes
  // priority when a product is somehow both, so an OOS item survives visible
  // (it has a real price to come back to).
  // Existing tombstones pass through untouched — capLiveAndBury (every sync
  // run) owns expiry, because expiry must also clear the TG ledger.
  const liveInStock = [], oos = [], tombs = [];
  for (const p of products) {
    const updated = productMap.get(p.id) || p;
    if (isDead(updated)) tombs.push(updated);
    else if (updated.outOfStock) oos.push(updated);
    else if (isZeroPrice(updated)) tombs.push(makeTombstone(updated));
    else liveInStock.push(updated);
  }
  // Keep live in-stock deals strictly ordered: featured first, then newest addedAt first
  liveInStock.sort((a, b) => {
    if (a.featured && !b.featured) return -1;
    if (!a.featured && b.featured) return 1;
    return Date.parse(b.addedAt || 0) - Date.parse(a.addedAt || 0);
  });
  const newlyDead = tombs.length - products.filter(isDead).length;
  const finalOrder = [...liveInStock, ...oos, ...tombs];
  const orderChanged = finalOrder.length !== products.length ||
    finalOrder.some((p, i) => p.id !== products[i]?.id || isDead(p) !== isDead(products[i]));

  if (!changed && !orderChanged) {
    return { success: true, message: 'Prices up to date. No changes.' };
  }

  const reordered = finalOrder.map((p, i) => ({ ...p, order: i }));
  const msg = `Price sync: ${priceDrops} price drops, ${oos.length} OOS at bottom, ${upgradedImages} images upgraded, ${newlyDead} tombstoned`;
  await saveProductsFile(reordered, sha, msg, env);

  return {
    success: true, checkedCount: toCheck.length, priceDrops, upgradedImages, oosAtBottom: oos.length, newlyTombstoned: newlyDead,
    oosCount: [...productMap.values()].filter(p => p.outOfStock).length,
    message: `Price sync done: checked ${toCheck.length} deals. ${priceDrops} price drops, ${upgradedImages} images upgraded, ${oos.length} OOS at bottom, ${newlyDead} newly tombstoned.`,
  };
}

// ── Lowest-price badge check + highlights fill (HTML, 8 products / hour) ─────

function needsHighlights(p) {
  return !p.highlights || p.highlights.length === 0 ||
    (p.highlights.length === 1 && p.highlights[0] === 'Great deal on Amazon');
}

async function checkLowestPriceBadges(env) {
  const { products, sha } = await getProductsFile(env);
  if (!products.length) return { success: true, message: 'No products.' };

  const withAsin = products.filter(p => p.asin && !p.outOfStock);

  // Products needing highlights go first, then sort by oldest badge check
  const needHL = withAsin.filter(needsHighlights).sort((a, b) => (a.lastBadgeCheck || 0) - (b.lastBadgeCheck || 0));
  const hasHL  = withAsin.filter(p => !needsHighlights(p)).sort((a, b) => (a.lastBadgeCheck || 0) - (b.lastBadgeCheck || 0));
  const toCheck = [...needHL, ...hasHL].slice(0, 60);

  const productMap = new Map(products.map(p => [p.id, { ...p }]));
  let changed = false;
  let badgeCount = 0;
  let highlightCount = 0;
  const newlyDetectedLowest = [];

  const CHUNK_SIZE = 5;
  for (let i = 0; i < toCheck.length; i += CHUNK_SIZE) {
    const chunk = toCheck.slice(i, i + CHUNK_SIZE);
    await Promise.all(chunk.map(async (p) => {
      const updated = productMap.get(p.id);
      if (!updated) return;
      updated.lastBadgeCheck = Date.now();

      const { badge, highlights, category, rating, reviewCount, lowStock, undeliverable, isOOS, title: pageTitle, image: pageImage, couponText } = await fetchAmazonPageData(p.asin);

      // Auto-heal logo, generic, webp, or stale images for existing products!
      const needsImageHeal = isStaleOrBadAmazonImage(updated.image);
      if (isGenericOrLogoTitle(updated.title) || needsImageHeal) {
        if (pageTitle && !isGenericOrLogoTitle(pageTitle)) {
          updated.title = pageTitle;
          updated.category = category || detectCategoryFromTitle(pageTitle);
          changed = true;
        } else if (updated.highlights && updated.highlights.length > 0) {
          const firstHl = updated.highlights[0].replace(/^Package contains :- /i, '').replace(/^Product: /i, '').split(';')[0].trim();
          if (firstHl && firstHl.length > 5 && !isGenericOrLogoTitle(firstHl)) {
            updated.title = firstHl;
            changed = true;
          }
        }
        if (pageImage && !isGenericOrLogoImage(pageImage) && (needsImageHeal || updated.image !== pageImage)) {
          updated.image = pageImage;
          changed = true;
        }
      }

      // Handle out of stock or low rating without permanently deleting or blacklisting
      if (isOOS || undeliverable) {
        if (!updated.outOfStock) { updated.outOfStock = true; changed = true; }
      } else if (updated.outOfStock) {
        updated.outOfStock = false;
        changed = true;
      }

      if (rating != null && rating < 3.6) {
        if (!updated.hidden) {
          updated.hidden = true;
          updated.dead = new Date().toISOString();
          changed = true;
        }
      }
      if (lowStock) {
        if (!updated.lowStock) { updated.lowStock = true; changed = true; }
      } else if (updated.lowStock) {
        delete updated.lowStock;
        changed = true;
      }

      // Fix wrong category: if Amazon breadcrumb says something different, update
      if (category && updated.category !== category) {
        updated.category = category;
        changed = true;
      }

      if (couponText && updated.couponText !== couponText) {
        updated.couponText = couponText;
        changed = true;
      } else if (!couponText && updated.couponText) {
        delete updated.couponText;
        changed = true;
      }

      if (badge && updated.lowestPriceText !== badge) {
        updated.lowestPriceText = badge;
        changed = true;
        badgeCount++;
        if (updated.dealprixAutoHidden && !updated.isUptoDeal && !isDead(updated) && !(updated.rating != null && updated.rating < 3.6)) {
          updated.hidden = false;
          delete updated.dealprixAutoHidden;
        }
        const isFreshToday = updated.addedAt && (Date.now() - Date.parse(updated.addedAt) <= 24 * 60 * 60 * 1000);
        if (isFreshToday && !updated.outOfStock && !updated.hidden && !isZeroPrice(updated) && !updated.priceIncreased) {
          newlyDetectedLowest.push({ ...updated });
        }
      }

      if (highlights.length > 0 && needsHighlights(updated)) {
        updated.highlights = highlights;
        changed = true;
        highlightCount++;
      }

      if (rating && (updated.rating !== rating || updated.reviewCount !== reviewCount)) {
        updated.rating = rating;
        updated.reviewCount = reviewCount;
        if (rating < 3.6) {
          updated.hidden = true;
          updated.dead = new Date().toISOString();
        }
        changed = true;
      }
    }));
  }

  // Only post fresh lowest price deals added today or tagged manually from today (never take from back / old list)
  const isAddedToday = (p) => p.addedAt && (Date.now() - Date.parse(p.addedAt) <= 24 * 60 * 60 * 1000);
  const freshTodayLowest = products.filter(p => (p.lowestPriceText || hasLowestPrice(p)) && isAddedToday(p) && !p.outOfStock && !p.hidden && !isZeroPrice(p) && !p.priceIncreased);

  // Combine, dedup by ID/ASIN, and ensure strictly chronological order (newest first, never from back)
  const candidateMap = new Map();
  for (const p of [...newlyDetectedLowest, ...freshTodayLowest]) {
    const key = (p.asin && p.asin.toUpperCase()) || p.id || p.link;
    if (key && !candidateMap.has(key)) {
      candidateMap.set(key, p);
    }
  }
  const candidatesToPost = [...candidateMap.values()].sort((a, b) => (Date.parse(b.addedAt || 0) || 0) - (Date.parse(a.addedAt || 0) || 0));

  if (candidatesToPost.length > 0) {
    console.log(`Lowest price check: found ${candidatesToPost.length} fresh lowest deal(s) from today. Triggering immediate TG post.`);
    postDealsAndTrack(candidatesToPost, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price deals post failed:', e.message));
    for (const p of candidatesToPost) {
      const b = p.lowestPriceText || 'Lowest Price Deal';
      notifyAdminPush(`🔥 ${b}!`, `${p.price ? p.price + ' - ' : ''}${p.title ? p.title.slice(0, 90) : ''}`, env).catch(() => {});
    }
  }

  if (!changed) return { success: true, message: `Checked ${toCheck.length} products. No changes from badge/highlight check.` };

  const reordered = [...productMap.values()].sort((a, b) => (a.order || 0) - (b.order || 0));
  await saveProductsFile(reordered, sha, `Badge/highlight check: ${badgeCount} badges, ${highlightCount} highlights`, env);

  return { success: true, checked: toCheck.length, badgeCount, highlightCount, message: `Checked ${toCheck.length} products: ${badgeCount} new badges, ${highlightCount} highlights filled.` };
}

// ── Amazon Deals page checker ─────────────────────────────────────────────────
// Fetches amazon.in/deals/, extracts ASINs, checks each for lowest-price badge.
// NOTE: Amazon's "View more" button requires JavaScript; this scrapes the SSR HTML
// and tries multiple paginated URLs to maximise coverage.

async function checkAmazonDeals(env) {
  const TAG = getWebTag(env);

  // Paginated URL builder — amazon.in/deals uses base64-encoded widget params
  const pageUrls = [
    'https://www.amazon.in/deals/',
    'https://www.amazon.in/deals/?deals-widget=' + btoa(JSON.stringify({ pageNumber: 2 })),
    'https://www.amazon.in/deals/?deals-widget=' + btoa(JSON.stringify({ pageNumber: 3 })),
    'https://www.amazon.in/deals/?deals-widget=' + btoa(JSON.stringify({ pageNumber: 4 })),
    'https://www.amazon.in/deals/?deals-widget=' + btoa(JSON.stringify({ pageNumber: 5 })),
  ];

  const asinSet = new Set();

  for (const pageUrl of pageUrls) {
    try {
      const r = await fetchWithTimeout(pageUrl, {
        headers: {
          ...AMZ_HEADERS,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Cache-Control': 'no-cache',
        },
      });
      if (!r.ok) continue;
      const html = await r.text();

      // ASIN extraction — multiple patterns
      for (const m of html.matchAll(/data-asin="([A-Z0-9]{10})"/g))              asinSet.add(m[1]);
      for (const m of html.matchAll(/\/dp\/([A-Z0-9]{10})[^A-Z0-9]/g))           asinSet.add(m[1]);
      for (const m of html.matchAll(/"asin"\s*:\s*"([A-Z0-9]{10})"/g))           asinSet.add(m[1]);
      for (const m of html.matchAll(/data-item-asin="([A-Z0-9]{10})"/g))         asinSet.add(m[1]);
      for (const m of html.matchAll(/\/gp\/product\/([A-Z0-9]{10})[^A-Z0-9]/g))  asinSet.add(m[1]);
      for (const m of html.matchAll(/"itemId"\s*:\s*"([A-Z0-9]{10})"/g))         asinSet.add(m[1]);
    } catch (e) {
      console.error(`Amazon deals page ${pageUrl} failed:`, e.message);
    }
  }

  if (asinSet.size === 0) {
    const msg = 'Amazon Deals: no ASINs found in page HTML (page may be fully JS-rendered)';
    await saveSyncError('AmazonDeals', msg, env);
    return { success: false, message: msg };
  }

  // Load existing alerts — skip ASINs already seen in the last 20 hours
  let existing = [];
  if (env.KV) {
    existing = await env.KV.get('amazonDealsAlerts', 'json') || [];
  }
  const recentCutoff = Date.now() - 20 * 60 * 60 * 1000;
  const recentAsins = new Set(
    existing.filter(a => new Date(a.detectedAt).getTime() > recentCutoff).map(a => a.asin)
  );

  const toCheck = [...asinSet].filter(a => !recentAsins.has(a)).slice(0, 40);

  const newAlerts = [];
  for (const asin of toCheck) {
    if (newAlerts.length >= 35) break; // Hard cap on subrequests

    try {
      const r = await fetchWithTimeout(`https://www.amazon.in/dp/${asin}?th=1&psc=1`, { headers: AMZ_HEADERS });
      if (!r.ok) continue;
      const html = await r.text();

      // Lowest price badge
      const badgeM = html.match(/(Lowest\s+price\s+(?:in\s+\d+\s+days|ever))/i);
      if (!badgeM) continue;
      const badge = badgeM[1].trim();

      // Title
      const titleM = html.match(/id="productTitle"[^>]*>\s*([\s\S]*?)\s*<\/span>/);
      let title = titleM ? titleM[1].replace(/\s+/g, ' ').trim() : asin;
      title = title.replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'");
      if (title.length > 80) title = title.slice(0, 80).replace(/\s+\S*$/, '').trim() + '…';

      // Price
      const priceM = html.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i);
      const price = priceM ? '₹' + priceM[1].replace(/,/g,'').replace(/\B(?=(\d{3})+(?!\d))/g,',') : '';

      // Image
      let image = '';
      const imgTagM = html.match(/<img[^>]*id="(?:landingImage|imgBlkFront)"[^>]*>/i);
      if (imgTagM) {
        const tag = imgTagM[0];
        const dynM = tag.match(/data-a-dynamic-image="([^"]+)"/i);
        if (dynM) { const urlM = dynM[1].match(/(https?:\/\/[^&"']+\.(?:jpg|png|jpeg))/i); if (urlM) image = urlM[1]; }
        if (!image) { const hM = tag.match(/data-old-hires="([^"]+)"/i); if (hM) image = hM[1]; }
        if (!image) { const sM = tag.match(/src="([^"]+)"/i); if (sM && !sM[1].includes('transparent-pixel') && !sM[1].startsWith('data:')) image = sM[1]; }
      }
      if (!image) { const hM = html.match(/"hiRes"\s*:\s*"([^"]+)"/i); if (hM) image = hM[1]; }

      newAlerts.push({
        id: `amzdeal_${asin}_${Date.now()}`,
        asin, title, price, image, badge,
        link: `https://www.amazon.in/dp/${asin}?tag=${TAG}`,
        detectedAt: new Date().toISOString(),
      });
    } catch (e) {
      console.error(`Amazon ASIN check ${asin}:`, e.message);
    }
  }

  if (newAlerts.length === 0) {
    return { success: true, count: 0, message: `Amazon Deals: checked ${toCheck.length} ASINs, no lowest-price badges found.` };
  }

  // Merge: keep new alerts at top, expire alerts older than 7 days, cap at 100
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const merged = [
    ...newAlerts,
    ...existing.filter(a => new Date(a.detectedAt).getTime() > sevenDaysAgo),
  ].slice(0, 100);

  if (env.KV) await env.KV.put('amazonDealsAlerts', JSON.stringify(merged));

  return { success: true, count: newAlerts.length, message: `Amazon Deals: found ${newAlerts.length} lowest-price deals from ${asinSet.size} ASINs checked.` };
}

// ── Amazon Deals → Products sync ─────────────────────────────────────────────
// Fetches amazon.in/deals, builds an ASIN queue in KV, adds limitPerRun deals per call.
// Hourly cron: limitPerRun=1 (1 deal/hour = 24/day). Manual button: limitPerRun=24.

async function syncAmazonDealsToProducts(env, limitPerRun = 1) {
  const TAG = getWebTag(env);
  const blockedBrands = await getBlockedBrands(env);

  // Load existing queue
  let queue = env.KV ? (await env.KV.get('amazonDealsQueue', 'json') || []) : [];

  // Rebuild queue if nearly empty
  if (queue.length < 5) {
    const pageUrls = [
      'https://www.amazon.in/deals/',
      'https://www.amazon.in/deals/?deals-widget=' + btoa(JSON.stringify({ pageNumber: 2 })),
      'https://www.amazon.in/deals/?deals-widget=' + btoa(JSON.stringify({ pageNumber: 3 })),
      'https://www.amazon.in/deals/?deals-widget=' + btoa(JSON.stringify({ pageNumber: 4 })),
    ];
    const asinSet = new Set();
    for (const pageUrl of pageUrls) {
      try {
        const r = await fetchWithTimeout(pageUrl, { headers: { ...AMZ_HEADERS, 'Cache-Control': 'no-cache' } });
        if (!r.ok) continue;
        const html = await r.text();
        for (const m of html.matchAll(/data-asin="([A-Z0-9]{10})"/g))             asinSet.add(m[1]);
        for (const m of html.matchAll(/\/dp\/([A-Z0-9]{10})[^A-Z0-9]/g))          asinSet.add(m[1]);
        for (const m of html.matchAll(/"asin"\s*:\s*"([A-Z0-9]{10})"/g))          asinSet.add(m[1]);
        for (const m of html.matchAll(/"itemId"\s*:\s*"([A-Z0-9]{10})"/g))        asinSet.add(m[1]);
        for (const m of html.matchAll(/data-item-asin="([A-Z0-9]{10})"/g))        asinSet.add(m[1]);
      } catch (e) {
        console.error(`AMZ deals page failed: ${e.message}`);
      }
    }
    if (asinSet.size === 0) {
      const msg = 'Amazon Deals sync: no ASINs found in page HTML (may be JS-rendered)';
      await saveSyncError('AmazonDealsSync', msg, env);
      return { success: false, count: 0, message: msg };
    }
    const { products } = await getProductsFile(env);
    const existingAsins = new Set(products.filter(p => p.asin).map(p => p.asin.toUpperCase()));
    const { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
    const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));
    const queueSet = new Set(queue.map(a => a.toUpperCase()));
    const fresh = [...asinSet].filter(a => !existingAsins.has(a) && !deletedSet.has(a) && !queueSet.has(a));
    queue = [...queue, ...fresh].slice(0, 48);
    if (env.KV) await env.KV.put('amazonDealsQueue', JSON.stringify(queue));
  }

  if (queue.length === 0) {
    return { success: true, count: 0, message: 'Amazon Deals sync: queue empty, will refill next run' };
  }

  const toProcess = queue.slice(0, limitPerRun);
  const remaining = queue.slice(limitPerRun);

  const { products, sha } = await getProductsFile(env);
  const existingByAsin = new Map(products.filter(p => p.asin).map(p => [p.asin.toUpperCase(), p]));
  const { asins: deletedAsins } = await getDeletedAsins(env).catch(() => ({ asins: [] }));
  const deletedSet = new Set(deletedAsins.map(a => a.toUpperCase()));

  const added = [];

  for (const asin of toProcess) {
    if (existingByAsin.has(asin) || deletedSet.has(asin)) continue;
    try {
      const r = await fetchWithTimeout(`https://www.amazon.in/dp/${asin}?th=1&psc=1`, { headers: AMZ_HEADERS });
      if (!r.ok) continue;
      const html = await r.text();

      // Title
      const titleM = html.match(/id="productTitle"[^>]*>\s*([\s\S]*?)\s*<\/span>/);
      let title = titleM ? titleM[1].replace(/\s+/g,' ').trim() : '';
      title = decodeHtmlEntities(title);
      if (!title || title.length < 5) continue;
      if (isBrandBlocked(title, blockedBrands)) continue;

      // Price
      const priceM = html.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i);
      const price = priceM ? parseInt(priceM[1].replace(/,/g,'')) : 0;
      if (!price) continue;

      // MRP
      const mrpM = html.match(/class="[^"]*a-text-price[^"]*"[^>]*><span[^>]*>₹([\d,]+)/i) ||
                   html.match(/M\.R\.P\.[^₹]*₹\s*([\d,]+)/i);
      let mrp = mrpM ? parseInt(mrpM[1].replace(/,/g,'')) : price;
      // Sanitize scraped MRP: if digits > 7, paise was accidentally concatenated (e.g. 124999.00 -> 12499900)
      if (String(mrp).length > 7 || String(price).length > 7) {
        mrp = price;
      }
      if (!isValidDealPrice(price, mrp)) continue;
      const discNum = mrp > price ? Math.round((1 - price / mrp) * 100) : 0;
      if (discNum < 10 || discNum >= 100) continue; // skip near-zero or impossible 100% discount

      // Image
      let image = '';
      const imgTagM = html.match(/<img[^>]*id="(?:landingImage|imgBlkFront)"[^>]*>/i);
      if (imgTagM) {
        const tag = imgTagM[0];
        const dynM = tag.match(/data-a-dynamic-image="([^"]+)"/i);
        if (dynM) { const urlM = dynM[1].match(/(https?:\/\/[^&"']+\.(?:jpg|png|jpeg))/i); if (urlM) image = urlM[1]; }
        if (!image) { const hM = tag.match(/data-old-hires="([^"]+)"/i); if (hM) image = hM[1]; }
        if (!image) { const sM = tag.match(/src="([^"]+)"/i); if (sM && !sM[1].includes('transparent-pixel') && !sM[1].startsWith('data:')) image = sM[1]; }
      }
      if (!image) { const hM = html.match(/"hiRes"\s*:\s*"([^"]+)"/i); if (hM) image = hM[1]; }

      // Highlights from bullet points
      const highlights = [];
      for (const m of html.matchAll(/<span class="a-list-item">([\s\S]*?)<\/span>/gi)) {
        const t = m[1].replace(/<[^>]*>/g,'').replace(/\s+/g,' ').trim();
        if (t.length > 15 && t.length < 250 && highlights.length < 5) highlights.push(t);
      }

      // Category — from breadcrumb if available, else title keywords
      const bcMa = html.match(/id="wayfinding-breadcrumbs[^"]*"([\s\S]{0,3000})/);
      let category = null;
      if (bcMa) {
        const links = [...bcMa[1].matchAll(/<a[^>]*>([^<]+)<\/a>/g)].map(m => m[1].trim());
        for (const link of links) { const mc = mapAmazonBreadcrumbCategory(link); if (mc) { category = mc; break; } }
      }
      if (!category) category = detectCategoryFromTitle(title);

      const badgeM = html.match(/(Lowest\s+price\s+(?:in\s+(?:the\s+|last\s+|past\s+)?\d+\s+days?|ever)|Best\s+price\s+in\s+(?:the\s+|last\s+|past\s+)?\d+\s+days?)/i);
      let lowestPriceText = badgeM ? badgeM[1].trim() : null;
      if (!lowestPriceText) {
        const altBadgeM = html.match(/class="[^"]*a-badge-text[^"]*"[^>]*>\s*([^<]*Lowest[^<]*)</i) ||
                          html.match(/"badgeText"\s*:\s*"([^"]*Lowest[^"]*)"/i);
        if (altBadgeM && altBadgeM[1].length < 40) lowestPriceText = altBadgeM[1].trim();
      }

      const isUpto = hasUptoOffInTitle(title);
      added.push({
        id: `amzdeal_${Date.now()}_${added.length}`,
        asin, title,
        price: '₹' + price.toLocaleString('en-IN'),
        mrp: '₹' + mrp.toLocaleString('en-IN'),
        disc: discNum > 0 ? `-${discNum}%` : '0%',
        image, link: `https://www.amazon.in/dp/${asin}?tag=${TAG}`,
        category, highlights: highlights.length ? highlights : ['Great deal on Amazon'],
        lowestPriceText: lowestPriceText || null, featured: false,
        hidden: isUpto ? true : false,
        isUptoDeal: isUpto ? true : undefined,
        outOfStock: false,
        order: 0, addedAt: new Date().toISOString(), originalPrice: '₹' + price.toLocaleString('en-IN'),
      });
    } catch (e) {
      console.error(`AMZ deal ASIN ${asin}: ${e.message}`);
    }
  }

  // Always save updated queue (remove processed items regardless of success)
  if (env.KV) await env.KV.put('amazonDealsQueue', JSON.stringify(remaining));

  if (added.length === 0) {
    return { success: true, count: 0, message: `Amazon Deals sync: processed ${toProcess.length} ASINs, 0 valid deals (low discount or no data)` };
  }

  if (added.length > 0) await enrichAndVerifyNewAmazonDeals(added, env);
  const trimmed = await capLiveAndBury([...added, ...products], env);
  await saveProductsFile(trimmed, sha, `Amazon deals sync: +${added.length}`, env);

  const lowestDeals = added.filter(p => p.lowestPriceText && !p.hidden && !p.outOfStock && !isZeroPrice(p));
  if (lowestDeals.length > 0) {
    console.log(`Amazon deals sync: found ${lowestDeals.length} lowest price deal(s). Triggering immediate TG post.`);
    postDealsAndTrack(lowestDeals, env, { isLowestPricePost: true })
      .catch(e => console.error('TG lowest price sync post failed:', e.message));
    for (const p of lowestDeals) {
      const b = p.lowestPriceText || 'Lowest Price Deal';
      notifyAdminPush(`🔥 Amazon Deals: ${b}!`, `${p.price ? p.price + ' - ' : ''}${p.title ? p.title.slice(0, 90) : ''}`, env).catch(() => {});
    }
  }

  return { success: true, count: added.length, message: `Amazon Deals sync: added ${added.length} deal${added.length > 1 ? 's' : ''} from amazon.in/deals`, addedProducts: added };
}

// ── handlePublish ─────────────────────────────────────────────────────────────

async function handlePublish(body, env) {
  const today = new Date().toISOString();
  const { product, category, highlights } = body;
  if (product.asin) await restoreAsinIfDeleted(product.asin, env);

  const { products, sha } = await getProductsFile(env);
  const cleanTitleStr = sanitizeTitle(product.title || '');
  let finalLink = product.link || '';
  if (hasUptoOffInTitle(cleanTitleStr)) {
    const isAmz = product.asin || (finalLink && /amazon\.(?:in|com)|amzn\.(?:to|in)|link\.amazon|a\.co/i.test(finalLink));
    if (!isAmz && !finalLink.includes('linksredirect.com')) {
      const rawUrl = getOriginalUrl(finalLink);
      if (rawUrl) finalLink = buildManualCueLink(rawUrl, env);
    } else if (isAmz) {
      finalLink = tagAmazonUrl(finalLink, getWebTag(env));
    }
  }

  const newProduct = {
    id: Date.now().toString(), asin: product.asin || '', title: cleanTitleStr,
    price: product.price || '', mrp: product.mrp || '', disc: product.disc || '0%',
    image: product.image || '', link: finalLink, category: category || '',
    highlights: highlights || [], lowestPriceText: product.lowestPriceText || null,
    featured: false, hidden: false, outOfStock: false, order: 0, addedAt: today,
  };
  let filtered = products;
  if (product.asin) {
    filtered = products.filter(p => !p.asin || p.asin.toUpperCase() !== product.asin.toUpperCase());
  } else if (product.link) {
    const linkLower = product.link.toLowerCase();
    filtered = products.filter(p => !p.link || p.link.toLowerCase() !== linkLower);
  }
  const updated = await capLiveAndBury([newProduct, ...filtered], env);
  await saveProductsFile(updated, sha, `Add deal: ${product.title.slice(0,60)}`, env);

  const isLowest = !!newProduct.lowestPriceText || hasLowestPrice(newProduct);
  postDealsAndTrack([newProduct], env, { isLowestPricePost: isLowest }).catch(e => console.error('TG post failed:', e.message));
  if (isLowest) {
    const b = newProduct.lowestPriceText || 'Lowest Price Deal';
    notifyAdminPush(`🔥 Published: ${b}!`, `${newProduct.price ? newProduct.price + ' - ' : ''}${newProduct.title ? newProduct.title.slice(0, 90) : ''}`, env).catch(() => {});
  }

  // Legacy: write card to index.html
  const params = new URLSearchParams({ title: product.title, cat: category, price: product.price, mrp: product.mrp, disc: product.disc, updated: today.slice(0,10), img: product.image, link: product.link, hl: (highlights||[]).join('|') });
  const cardHtml = `    <!-- Card added ${today.slice(0,10)} -->\n    <a class="product-card" data-cat="${category.toLowerCase()}" href="product.html?${params.toString()}">\n      <div class="card-img-wrap">\n        <img src="${product.image}" alt="${product.title}" style="width:100%;height:180px;object-fit:contain;display:block;background:#fff;">\n        <span class="discount-badge">${product.disc}</span>\n      </div>\n      <div class="card-body">\n        <p class="card-title">${product.title}</p>\n        <div class="card-prices" data-nosnippet>\n          <div class="price-original">${product.mrp}</div>\n          <div class="price-current">${product.price}</div>\n        </div>\n        <span class="btn-view">View More</span>\n      </div>\n    </a>`;

  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/index.html`;
  const ghHdrs = ghHeaders(env);
  const getResp = await fetch(apiUrl, { headers: ghHdrs });
  if (!getResp.ok) return json({ error: 'Could not fetch index.html' }, 502);
  const file = await getResp.json();
  const rawBytes = atob(file.content.replace(/\n/g,''));
  const uint8 = new Uint8Array(rawBytes.length);
  for (let i = 0; i < rawBytes.length; i++) uint8[i] = rawBytes.charCodeAt(i);
  const current = new TextDecoder('utf-8').decode(uint8);
  const marker = '  <div class="products-grid" id="productsGrid">\n';
  if (!current.includes(marker)) return json({ error: 'Products grid marker not found' }, 500);
  let cleanedHtml = current;
  if (product.asin) {
    const re = new RegExp(`\\s*(?:<!-- Card added [^>]* -->)?\\s*<a class="product-card"[^>]*href="[^"]*${product.asin.toUpperCase()}[^"]*"[^>]*>[\\s\\S]*?<\\/a>`, 'gi');
    cleanedHtml = cleanedHtml.replace(re, '');
  }
  const putResp = await fetch(apiUrl, { method: 'PUT', headers: { ...ghHdrs, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: `Add deal: ${product.title.slice(0,60)}`, content: encodeBase64Unicode(cleanedHtml.replace(marker, marker + '\n' + cardHtml + '\n\n')), sha: file.sha }) });
  if (!putResp.ok) { const err = await putResp.json().catch(()=>({})); return json({ error: 'GitHub commit failed', details: err.message }, 502); }
  return json({ success: true });
}

// ── handleUpload ──────────────────────────────────────────────────────────────

async function handleUpload(body, env) {
  const { filename, content } = body;
  if (!filename || !content) return json({ error: 'Missing filename or content' }, 400);
  let cleanPath = filename.replace(/\\/g,'/').replace(/\.\./g,'');
  if (cleanPath.startsWith('/')) cleanPath = cleanPath.slice(1);
  if (!cleanPath.startsWith('images/')) cleanPath = 'images/' + cleanPath;
  const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/${cleanPath}`;
  const putResp = await fetch(apiUrl, { method: 'PUT', headers: { ...ghHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ message: `Upload image: ${cleanPath}`, content: content.replace(/[^A-Za-z0-9+/=]/g,'') }) });
  const rawText = await putResp.text();
  if (!putResp.ok) { let m = rawText.slice(0,500); try { m = JSON.parse(rawText).message || m; } catch {} return json({ error: 'GitHub image upload failed', details: `HTTP ${putResp.status}: ${m}` }, 502); }
  return json({ success: true, path: cleanPath });
}

// ── handleDebug ───────────────────────────────────────────────────────────────

async function handleDebug(env) {
  const secrets = {
    PA_ACCESS_KEY: env.PA_ACCESS_KEY ? env.PA_ACCESS_KEY.slice(0,20)+'...' : 'NOT SET',
    PA_SECRET_KEY: env.PA_SECRET_KEY ? env.PA_SECRET_KEY.slice(0,10)+'...' : 'NOT SET',
    CREATOR_OOS_ACCESS_KEY: env.CREATOR_OOS_ACCESS_KEY ? env.CREATOR_OOS_ACCESS_KEY.slice(0,20)+'...' : 'NOT SET',
    CREATOR_OOS_SECRET_KEY: env.CREATOR_OOS_SECRET_KEY ? env.CREATOR_OOS_SECRET_KEY.slice(0,10)+'...' : 'NOT SET',
    PA_PARTNER_TAG: env.PA_PARTNER_TAG || 'NOT SET',
    ADMIN_PASSWORD: env.ADMIN_PASSWORD ? 'SET' : 'NOT SET',
    GITHUB_TOKEN: env.GITHUB_TOKEN ? { length: env.GITHUB_TOKEN.length, prefix: env.GITHUB_TOKEN.slice(0,10) } : 'NOT SET',
    KV: env.KV ? 'BOUND' : 'NOT BOUND',
  };
  let token, tokenStatus, tokenFull;
  try {
    cachedToken = null;
    const tResp = await fetchWithTimeout('https://api.amazon.com/auth/o2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=client_credentials&client_id=${encodeURIComponent(env.PA_ACCESS_KEY)}&client_secret=${encodeURIComponent(env.PA_SECRET_KEY)}&scope=creatorsapi%3A%3Adefault` });
    tokenStatus = tResp.status; const tData = await tResp.json(); tokenFull = JSON.stringify(tData).slice(0,200); token = tData.access_token;
  } catch (e) { return json({ secrets, tokenError: e.message }); }
  const reqPayload = { keywords:'boat', resources:['images.primary.large','itemInfo.title','offersV2.listings.price'], partnerTag: env.PA_PARTNER_TAG, partnerType:'Associates', marketplace:'www.amazon.in', itemCount:1 };
  let searchStatus, searchRaw;
  try {
    const sResp = await Promise.race([fetch('https://creatorsapi.amazon/catalog/v1/searchItems',{method:'POST',headers:{'Authorization':`Bearer ${token}`,'Content-Type':'application/json','x-marketplace':'www.amazon.in'},body:JSON.stringify(reqPayload)}),new Promise((_,r)=>setTimeout(()=>r(new Error('timeout')),15000))]);
    searchStatus = sResp.status; searchRaw = await sResp.text();
  } catch(e){ searchRaw = e.message; searchStatus = 0; }
  let ghStatus, ghResp;
  try { const r = await fetch('https://api.github.com/repos/akshayjango/dealbuster',{headers:ghHeaders(env)}); ghStatus = r.status; ghResp = await r.text(); } catch(e){ ghStatus=0; ghResp=e.message; }
  return json({ secrets, step1_token:{httpStatus:tokenStatus,response:tokenFull,tokenObtained:!!token}, step2_search:{httpStatus:searchStatus,rawResponse:searchRaw.slice(0,1000)}, step3_github:{httpStatus:ghStatus,rawResponse:ghResp.slice(0,500)} });
}

// ── Router ────────────────────────────────────────────────────────────────────

// ── Telegram Bot ──────────────────────────────────────────────────────────────

const TG_CHANNELS = ['@dealbusterindia'];
const TG_ADMIN_ID = 715667303;

async function tgSend(token, chatId, text, opts = {}) {
  const isChannel = typeof chatId === 'string' && (chatId.startsWith('@') || chatId.startsWith('-100'));
  const disableNotif = isChannel ? { disable_notification: true } : {};
  return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true, link_preview_options: { is_disabled: true }, ...disableNotif, ...opts }),
  });
}

async function tgSendPhoto(token, chatId, photo, caption, opts = {}) {
  const isChannel = typeof chatId === 'string' && (chatId.startsWith('@') || chatId.startsWith('-100'));
  const disableNotif = isChannel ? { disable_notification: true } : {};
  return fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, photo, caption, ...disableNotif, ...opts }),
  });
}

async function tgSendPhotoUpload(token, chatId, imageBuffer, caption, opts = {}, filename = 'deal.jpg', mimeType = 'image/jpeg') {
  const isChannel = typeof chatId === 'string' && (chatId.startsWith('@') || chatId.startsWith('-100'));
  const disableNotif = isChannel ? { disable_notification: true } : {};
  const formData = new FormData();
  formData.append('chat_id', chatId);
  formData.append('photo', new Blob([imageBuffer], { type: mimeType }), filename);
  if (caption) formData.append('caption', caption);
  for (const [k, v] of Object.entries(opts)) {
    if (k === 'caption' || k === 'photo' || k === 'chat_id') continue;
    if (typeof v === 'object') formData.append(k, JSON.stringify(v));
    else formData.append(k, String(v));
  }
  if (disableNotif.disable_notification) formData.append('disable_notification', 'true');
  return fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: 'POST',
    body: formData,
  });
}

async function tgSendDealWithPhoto(token, chatId, product, text, opts = {}, env = {}) {
  const isAmz = product?.store === 'amazon' || product?.asin || (product?.link && /amazon\.(?:in|com)|amzn\.(?:to|in)/i.test(product.link));
  
  // 1. If Amazon deal and image is missing, .webp, dealsspy, or placeholder, pre-heal from Amazon page
  if (isAmz && product.asin && isStaleOrBadAmazonImage(product.image)) {
    try {
      const pageData = await fetchAmazonPageData(product.asin);
      if (pageData?.image && !isGenericOrLogoImage(pageData.image)) {
        product.image = pageData.image;
      }
    } catch (e) {
      console.warn('Failed to pre-heal Amazon image before posting:', e.message);
    }
  }

  // 2. Try sending photo via URL if image exists and is not .webp (Telegram sendPhoto via URL rejects webp)
  if (product.image && !product.image.includes('.webp')) {
    try {
      const r = await tgSendPhoto(token, chatId, product.image, text, opts);
      if (r.ok) return r;
      const errText = await r.text().catch(() => '');
      console.warn(`Telegram photo post by URL failed for ${chatId} (${r.status}): ${errText}`);
    } catch (e) {
      console.warn(`tgSendPhoto exception for ${chatId}:`, e.message);
    }
  }

  // 3. If photo failed or wasn't tried because of .webp / invalid:
  // For Amazon deals, try fetchAmazonPageData to get the official Amazon JPG if not already fetched
  if (isAmz && product.asin) {
    try {
      const pageData = await fetchAmazonPageData(product.asin);
      if (pageData?.image && pageData.image !== product.image && !pageData.image.includes('.webp')) {
        product.image = pageData.image;
        const r2 = await tgSendPhoto(token, chatId, product.image, text, opts);
        if (r2.ok) return r2;
      }
    } catch (e) {}
  }

  // 4. Download image bytes in Cloudflare Worker and upload directly to Telegram
  if (product.image) {
    try {
      const imgRes = await fetchWithTimeout(product.image, { headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] } }, 5000);
      if (imgRes.ok) {
        const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
        if (!contentType.includes('webp') && !product.image.includes('.webp')) {
          const imgBuf = await imgRes.arrayBuffer();
          if (imgBuf.byteLength > 100) { // Skip dummy 43-byte GIFs
            const rUpload = await tgSendPhotoUpload(token, chatId, imgBuf, text, opts, 'deal.jpg', contentType);
            if (rUpload.ok) return rUpload;
            console.warn(`Telegram photo upload failed: ${rUpload.status}`);
          }
        }
      }
    } catch (e) {
      console.warn('tgSendPhotoUpload error:', e.message);
    }
  }

  // 5. Final fallback: text-only if all photo methods fail
  console.warn(`All photo attempts failed for ${chatId}, falling back to text-only`);
  return tgSend(token, chatId, text, opts);
}

function escTg(text) {
  return (text || '').replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

function escHtml(text) {
  return (text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function trimTitle(raw) {
  let rawTitle = sanitizeTitle(raw).slice(0, 200);
  const pipeIdx = rawTitle.indexOf(' | ');
  const commaIdx = rawTitle.indexOf(',');
  const cutIdx = [pipeIdx, commaIdx].filter(i => i > 0).sort((a, b) => a - b)[0];
  if (cutIdx) rawTitle = rawTitle.slice(0, cutIdx).trim();
  return rawTitle;
}

function dealLink(product, tag, env = {}) {
  const isAmz = product?.store === 'amazon' || product?.asin || (product?.link && /amazon\.(?:in|com)|amzn\.(?:to|in)|link\.amazon|a\.co|dealbuster\.in\/(?:open|go)/i.test(product.link));
  if (isAmz) {
    if (product.asin) {
      return tag === TAG_TG
        ? `https://www.amazon.in/gp/aw/d/${product.asin}?tag=${tag}`
        : `https://www.amazon.in/dp/${product.asin}?tag=${tag}`;
    }
    return tagAmazonUrl(product.link || '', tag);
  }
  return product.link || '';
}

function isAmazonSearchOrCategoryUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (/dealbuster\.in\/(?:open|go)\?url=/i.test(url)) return true;
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {}
  return /\/(?:s\?|b\?|gp\/(?:browse|goldbox)|stores?\/)/i.test(decoded) ||
         /[?&](?:k|node|rh|keywords|hidden-keywords)=/i.test(decoded) ||
         /%2F(?:s%3F|b%3F|gp%2Fbrowse)/i.test(url) ||
         /%26(?:k|node|rh|keywords|hidden-keywords)%3D/i.test(url);
}

const CHANNEL_ROTATING_EMOJIS = ['🔥', '⚡', '💥'];
let channelEmojiIndex = Math.floor(Date.now() / 60000) % 3;

function stripLeadingEmojis(str) {
  if (!str) return '';
  return str.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s•\-:–|]+/u, '').trim();
}

function getChannelLeadEmoji(productOrText, isLowest = false) {
  const isObj = typeof productOrText === 'object' && productOrText !== null;
  const couponText = isObj ? (productOrText.couponText || productOrText.coupon || '') : '';
  const title = isObj ? (productOrText.title || '') : String(productOrText || '');
  const lowestText = isObj ? (productOrText.lowestPriceText || '') : '';

  // 1. Coupon deals start with 🏷️
  if (couponText || /\bcoupons?\b|apply\s+(?:\d+%|₹?\s*\d+)\s*coupon|🎟️/i.test(title)) {
    return '🏷️';
  }

  // 2. Lowest price deals start with 🚨
  if (isLowest || lowestText || /\blowest\b|\ball[\s-]time[\s-]low\b|\batl\b/i.test(title)) {
    return '🚨';
  }

  // 3. Otherwise sequential rotation: 🔥 -> ⚡ -> 💥
  const emoji = CHANNEL_ROTATING_EMOJIS[channelEmojiIndex % CHANNEL_ROTATING_EMOJIS.length];
  channelEmojiIndex = (channelEmojiIndex + 1) % CHANNEL_ROTATING_EMOJIS.length;
  return emoji;
}

function formatWithLeadEmoji(text, leadEmoji) {
  if (!text) return '';
  const emoji = leadEmoji || getChannelLeadEmoji(text);
  const lines = text.split('\n');
  const firstNonEmptyIdx = lines.findIndex(l => l.trim().length > 0);
  if (firstNonEmptyIdx === -1) return `${emoji} ${text}`;

  const cleanFirstLine = stripLeadingEmojis(lines[firstNonEmptyIdx]);
  lines[firstNonEmptyIdx] = `${emoji} ${cleanFirstLine}`;
  return lines.join('\n');
}

function formatDealMsg(product, tag, isLowest = false, env = {}) {
  const link = dealLink(product, tag, env);
  const cleanRawTitle = stripLeadingEmojis(trimTitle(product.title));
  const leadEmoji = getChannelLeadEmoji(product, isLowest);
  const isLowestDeal = Boolean(isLowest || product.lowestPriceText);
  const lowestPrefix = (isLowestDeal && !/^lowest\b/i.test(cleanRawTitle)) ? 'Lowest ' : '';
  const title = `${leadEmoji} ${lowestPrefix}${escHtml(cleanRawTitle)}`;
  const price = product.price || '';
  const mrp = product.mrp || '';
  const disc = product.disc || '';
  const lowestRow = product.lowestPriceText ? `🏷️ <b>${escHtml(product.lowestPriceText)}</b>` : '';
  const couponRow = product.couponText ? `🎟️ <b>${escHtml(product.couponText)}</b>` : '';
  const priceRow = price ? `✅Deal Price: <b>${escHtml(price)}</b>` : '';
  const mrpRow = mrp ? `❌MRP: ${escHtml(mrp)}` : '';
  const discRow = disc ? `Discount: <b>${escHtml(disc)}</b>` : '';
  const detailsBlock = [lowestRow, couponRow, priceRow, mrpRow, discRow].filter(Boolean).join('\n');
  const isAmazon = product?.store === 'amazon' || /amazon\.(?:in|com)|amzn\.(?:to|in)|amazn\.lt|link\.amazon|a\.co|dealbuster\.in\/(?:open|go)/i.test(link);
  const isSearchOrCategory = isAmazonSearchOrCategoryUrl(link) || hasUptoOffInTitle(product?.title);
  const isLongLink = Boolean(isSearchOrCategory || (link && link.length > 75));
  const linkHtml = isLongLink ? `<a href="${escHtml(link)}">👉 Check Now</a>` : `👉 ${link}`;
  return detailsBlock ? `${title}\n${detailsBlock}\n\n${linkHtml}` : `${title}\n\n${linkHtml}`;
}

// Plain-text caption for pasting into the Facebook deals group. No HTML/markdown
// (FB ignores formatting) — emojis + blank lines only.
function formatFbCaption(product, tag, isLowest = false, env = {}) {
  const title = (isLowest ? 'Lowest ' : '') + trimTitle(product.title);
  const price = product.price || '';
  const link = dealLink(product, tag, env);
  const lowestBadge = product.lowestPriceText ? `🏷️ ${product.lowestPriceText}\n` : '';
  const couponBadge = product.couponText ? `🎟️ ${product.couponText}\n` : '';
  const priceBlock = price ? `💥 Deal Price @ ${price} 👇\n${link}` : `👇\n${link}`;
  return `🔥 ${title}\n${lowestBadge}${couponBadge}${priceBlock}`;
}

// Extract canonical store product identifier (Flipkart PID, Myntra ID, etc.) from product link
function extractStorePid(url) {
  if (!url) return null;
  let targetUrl = url;
  try {
    const m = url.match(/[?&](?:url|dl|target|destination)=([^&]+)/i);
    if (m) {
      const decoded = decodeURIComponent(m[1]);
      if (/https?:\/\//i.test(decoded)) targetUrl = decoded;
    }
  } catch {}

  const pidMatch = targetUrl.match(/[?&]pid=([A-Z0-9]{16})/i) ||
                   url.match(/[?&]pid=([A-Z0-9]{16})/i) ||
                   targetUrl.match(/\/p\/itm([a-z0-9]{10,16})/i) ||
                   url.match(/\/p\/itm([a-z0-9]{10,16})/i) ||
                   targetUrl.match(/\/p\/([a-z0-9]{16})/i) ||
                   url.match(/\/p\/([a-z0-9]{16})/i);
  if (pidMatch) return `flipkart_${pidMatch[1].toUpperCase()}`;

  const myntraMatch = targetUrl.match(/\/(\d{5,12})(?:\/buy|[?#]|$)/i) || url.match(/\/(\d{5,12})(?:\/buy|[?#]|$)/i);
  if (myntraMatch) return `myntra_${myntraMatch[1]}`;

  const ajioMatch = targetUrl.match(/\/p\/([a-zA-Z0-9_]+)/i) || url.match(/\/p\/([a-zA-Z0-9_]+)/i);
  if (ajioMatch) return `ajio_${ajioMatch[1]}`;

  return null;
}

// Tracks which products have already been posted — by id, by ASIN, AND by store PID.
// Durable keys survive cap eviction and re-sync across stores and forwarder bots.
function isAlreadyPosted(p, postedIds) {
  if (!p) return false;
  if (p.id && postedIds.has(p.id)) return true;
  if (p.asin && postedIds.has(p.asin.toUpperCase())) return true;
  const storePid = extractStorePid(p.link);
  if (storePid && postedIds.has(storePid)) return true;
  return false;
}
function markPosted(p, postedIds) {
  if (!p) return;
  if (p.id) postedIds.add(p.id);
  if (p.asin) postedIds.add(p.asin.toUpperCase());
  const storePid = extractStorePid(p.link);
  if (storePid) postedIds.add(storePid);
}

// Inline-keyboard row with the FB-caption button (and Keepa price history when
// the ASIN is known). Shown on approval DMs and autopost companion DMs alike.
function fbCaptionRow(p) {
  const row = [{ text: '📘 FB Caption', callback_data: `fbcap_${p.id}` }];
  if (p.asin) {
    // Keepa domain 10 = amazon.in; the page is buildable from ASIN alone.
    // (pricehistory.app can't do this — its product URLs are non-derivable slugs.)
    row.push({ text: '📈 Price History', url: `https://keepa.com/#!product/10-${p.asin.toUpperCase()}` });
  }
  return row;
}

// Same "no price" definition as the admin dashboard's ₹ N/A filter — keep in sync.
function isZeroPrice(p) {
  if (!p || !p.price || p.price === '₹0' || p.price === '₹') return true;
  const val = parsePrice(p.price);
  if (val === null || val < 10) return true;
  if (p.disc === '-100%' || p.disc === '100%') return true;
  const mrp = parsePrice(p.mrp);
  if (mrp && mrp >= 500 && val < 20) return true;
  if (mrp && mrp >= 5000 && val < 100) return true;
  if (mrp && mrp >= 50000 && val < 1000) return true;
  return false;
}

// ── Tombstones ────────────────────────────────────────────────────────────────
// Dead products (OOS / price gone) are kept in products.json as invisible
// tombstones instead of being deleted. The source feeds (DR newest-240, IFS
// trending) keep listing a product for days after it dies on Amazon; if we
// dropped it from the array, the very next sync would see it as "new" and
// re-add it at the top — and it recycled like that for DAYS (top of site →
// OOS/₹0 → bottom → evicted → re-added at top, with a Telegram DM on every
// lap; one geyser did 20 laps in two days). Tombstones block the re-add via
// the syncs' existingByAsin check while hidden:true keeps them off the site
// and out of the TG queue. They don't count toward the 720 live cap and are
// pruned after 3 days — the observed recycle window was ~2 days (the "20
// laps" case above), so 3 keeps a 1.5x margin above that (was 4/2x; dropped
// deliberately, not down to 2/zero-margin, since matching the worst
// observed case exactly is what caused this same spam loop to ship broken
// twice before) without sitting on dead weight for two full weeks like the
// original 14 did.
const TOMBSTONE_TTL_MS = 1 * 24 * 60 * 60 * 1000;
function isDead(p) {
  return !!p.dead;
}
function makeTombstone(p) {
  return { ...p, hidden: true, outOfStock: true, dead: new Date().toISOString() };
}
// Cap live products at 1440. EVERY evictee becomes a tombstone — in-stock
// ones too, not just dead ones. At current add volume the cap evicts in ~1-3
// days while the DR feed still lists a deal for ~2+ days, so clearing TG
// marks at eviction time re-DM'd even healthy deals when the feed re-added
// them the next cycle. The ledger clear now happens when a tombstone EXPIRES
// (4 days): by then the feeds have long dropped the deal, so if it ever
// comes back it's a genuine return and posts to Telegram as new.
// NOTE: price/OOS checking (checkAndCleanDeals) now rotates across ALL live
// products up to this cap — full-cycle check staleness scales with it
// (~72min at 720 -> ~2.4hr at 1440); see the comment there for the tradeoff.
async function capLiveAndBury(all, env, cap = 1800) {
  const now = Date.now();
  const liveDeals = [];
  const tombs = [];
  const expired = [];

  const seenAsins = new Set();
  const seenUrls = new Set();
  const seenTitles = new Set();

  for (const p of all) {
    if (!p) continue;

    // Deduplicate Amazon deals by ASIN
    if (p.asin && p.asin.trim().length > 0) {
      const asinUpper = p.asin.trim().toUpperCase();
      if (seenAsins.has(asinUpper)) continue;
      seenAsins.add(asinUpper);
    }

    // Deduplicate non-Amazon or all deals by canonical product URL
    const origUrl = getOriginalUrl(p.link || '').toLowerCase().replace(/\?.*$/, '').replace(/#.*$/, '').trim();
    if (origUrl && origUrl.length > 10) {
      if (seenUrls.has(origUrl)) continue;
      seenUrls.add(origUrl);
    }

    // Deduplicate by normalized title
    const titleNorm = (p.title || '').trim().toLowerCase();
    if (titleNorm && titleNorm.length > 5) {
      if (seenTitles.has(titleNorm)) continue;
      seenTitles.add(titleNorm);
    }

    // Low-rated Amazon deals get removed like any other departure — tombstoned,
    // not silently deleted. A bare `continue` here used to skip the tombstone
    // path entirely (no dead marker, no TG ledger clear on expiry), which is
    // the one removal path in this file that left no trace — see CLAUDE.md §5b.
    if (p.asin && typeof p.rating === 'number' && p.rating < 3.6 && !isDead(p)) {
      tombs.push(makeTombstone(p));
      continue;
    }

    if (isDead(p)) {
      const ttl = p.asin ? TOMBSTONE_TTL_MS : (1 * 24 * 60 * 60 * 1000);
      if (now - Date.parse(p.dead) < ttl) {
        tombs.push(p);
      } else {
        expired.push(p);
      }
    } else {
      liveDeals.push(p);
    }
  }

  // Sort all live deals: featured first, in-stock deals newest addedAt first, out-of-stock deals at bottom
  liveDeals.sort((a, b) => {
    if (a.featured && !b.featured) return -1;
    if (!a.featured && b.featured) return 1;
    if (a.outOfStock && !b.outOfStock) return 1;
    if (!a.outOfStock && b.outOfStock) return -1;
    return Date.parse(b.addedAt || 0) - Date.parse(a.addedAt || 0);
  });

  // Combined global cap of 1800 live deals across all stores
  let keptLive = liveDeals;
  if (liveDeals.length > cap) {
    keptLive = liveDeals.slice(0, cap);
    tombs.push(...liveDeals.slice(cap).map(makeTombstone));
  }

  if (expired.length) {
    await clearTgPostedMarks(expired, env).catch(e => console.error('Tombstone-expiry ledger clear failed:', e.message));
  }

  return [...keptLive, ...tombs].map((p, i) => ({ ...p, order: i }));
}

// ── Autopost mode + manual-approval queue ───────────────────────────────────
// Modes:
//  - 'enhanced': Auto-Post+ (rated >= 4.0, or lowest price/coupon with rated >= 3.8, or non-Amazon; 1 deal/3 min, 2-day dedup)
//  - 'all': Standard Auto-Post (all valid deals auto-posted directly to channels)
//  - 'manual': Manual approval (deals DM'd to admin with Approve/Reject buttons)

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000; // 48h cooldown for TG reposts
const TG_MIN_INTERVAL_MS = 3 * 60 * 1000; // 3 min pacing between channel posts

async function getAutopostMode(env) {
  if (!env.KV) return 'enhanced';
  const mode = await env.KV.get('autopost_mode');
  if (mode === 'enhanced' || mode === 'all' || mode === 'manual') return mode;
  // Fallback to legacy autopost_enabled if mode not set yet
  const legacy = await env.KV.get('autopost_enabled');
  if (legacy === 'false') return 'manual';
  return 'enhanced'; // default mode
}

async function isAutopostEnabled(env) {
  const mode = await getAutopostMode(env);
  return mode !== 'manual';
}

async function setAutopostMode(mode, env) {
  if (!env.KV) throw new Error('KV not configured');
  const validMode = (mode === 'enhanced' || mode === 'all' || mode === 'manual') ? mode : 'enhanced';
  await env.KV.put('autopost_mode', validMode);
  await env.KV.put('autopost_enabled', validMode !== 'manual' ? 'true' : 'false');
}

async function setAutopostEnabled(enabled, env) {
  await setAutopostMode(enabled ? 'all' : 'manual', env);
}

function extractLowestPriceText(txt) {
  if (!txt) return null;
  const m = String(txt).match(/(Lowest\s+[Pp]rice\s+(?:in\s+(?:the\s+year|\d+\s+days|30\s+days|7\s+days|90\s+days|365\s+days)|since\s+[A-Za-z0-9_]+|ever)|Best\s+[Pp]rice\s+in\s+(?:the\s+|last\s+|past\s+)?\d+\s+days?|Lowest\s+[Pp]rice)/i);
  return m ? m[1].trim() : null;
}

// ── Deal qualification for Auto-Post Plus ────────────────────────────────────
function hasLowestPrice(p) {
  if (p.lowestPriceText && String(p.lowestPriceText).trim().length > 0) return true;
  if (p.lowestPrice) return true;
  const title = (p.title || '').toLowerCase();
  if (title.includes('lowest price')) return true;
  if (Array.isArray(p.highlights) && p.highlights.some(h => String(h).toLowerCase().includes('lowest price'))) return true;
  return false;
}

function hasCoupon(p) {
  if (p.coupon || p.coupon_code || p.couponText) return true;
  if (p.offer_type && String(p.offer_type).toLowerCase() === 'coupon') return true;
  const title = (p.title || '').toLowerCase();
  if (title.includes('coupon')) return true;
  if (Array.isArray(p.highlights) && p.highlights.some(h => String(h).toLowerCase().includes('coupon'))) return true;
  return false;
}

function getProductRating(p) {
  if (p.rating !== undefined && p.rating !== null && p.rating !== '') {
    const num = parseFloat(p.rating);
    if (!isNaN(num)) return num;
  }
  const str = (p.title || '') + ' ' + (Array.isArray(p.highlights) ? p.highlights.join(' ') : '');
  const m = str.match(/(\d(?:\.\d)?)\s*(?:stars?|\/5|★)/i);
  if (m) {
    const num = parseFloat(m[1]);
    if (!isNaN(num)) return num;
  }
  return null;
}

// Temporary toggle: pause all Amazon deals/links from being auto-posted to @dealbusterindia
const PAUSE_AMAZON_TG_POSTS = true;

function isAmazonDeal(deal) {
  if (!deal) return false;
  if (deal.store === 'amazon') return true;
  if (deal.asin && /^[A-Z0-9]{10}$/i.test(String(deal.asin).trim())) return true;
  const link = (deal.link || '').toLowerCase();
  return /(?:amazon\.(?:in|com)|amzn\.(?:to|in)|amazn\.lt|link\.amazon|a\.co)/i.test(link);
}

function isAjioDeal(deal) {
  if (!deal) return false;
  if (deal.store === 'ajio') return true;
  const link = (deal.link || '').toLowerCase();
  const title = (deal.title || '').toLowerCase();
  if (link.includes('ajio.com') || link.includes('ajiio.in') || link.includes('ajiio.co') || link.includes('ajiio') || title.includes('ajio')) return true;
  return false;
}

function isShopsyDeal(deal) {
  if (!deal) return false;
  if (deal.store === 'shopsy') return true;
  const link = (deal.link || '').toLowerCase();
  const title = (deal.title || '').toLowerCase();
  if (link.includes('shopsy.in') || link.includes('bitli.in') || title.includes('shopsy')) return true;
  return false;
}

function isNonAmazonDeal(p) {
  if (isAjioDeal(p)) return false; // Per user rule: Ajio deals are site/app only, never auto-posted to Telegram channel
  if (p.asin && p.asin.length === 10) return false;
  const link = (p.link || '').toLowerCase();
  if (link.includes('amazon.in') || link.includes('amzn.to') || link.includes('link.amazon') || link.includes('amazon.com')) return false;

  // Shopsy deals converted via CueLinks (clnk.in, linksredirect.com) or bitli/ekaro are fully supported for Auto-Post+
  if (isShopsyDeal(p)) {
    return /(?:clnk\.in|linksredirect\.com|cuelinks\.com|linkredirect\.in|ekaro|earnkaro|bitli\.in|fktr\.in|fkrt\.(?:co|cc))/i.test(link);
  }

  // Other non-Amazon stores: exclude CueLinks until approved
  if (link.includes('linksredirect.com') || link.includes('cuelinks.com') || link.includes('clnk.in')) return false;
  return /(?:ekaro|earnkaro|fktr\.in|fkrt\.(?:co|cc)|myntr\.(?:it|in)|ajiio\.(?:in|co)|extp\.in)/i.test(link);
}

function meetsAutoPostPlusCriteria(p) {
  if (isAjioDeal(p)) return false; // Ajio deals are site/app only
  // Condition 3: all non-Amazon deals posted to site correctly
  if (isNonAmazonDeal(p)) return true;

  const rating = getProductRating(p);

  // Condition 1: rated 4.0 or greater (>= 4.0)
  if (rating !== null && rating >= 4.0) return true;

  // Condition 2: lowest price or coupon (rated 3.8+)
  const hasSpecial = hasLowestPrice(p) || hasCoupon(p);
  if (hasSpecial && rating !== null && rating >= 3.8) return true;

  return false;
}

function isRecentlyPosted(val, now = Date.now(), cooldownMs = TWO_DAYS_MS) {
  if (!val) return false;
  if (val === 1 || val === true) return false; // Legacy mark from before timestamps — considered expired (> 2 days)
  const timestamp = typeof val === 'number' ? val : parseInt(val, 10);
  if (isNaN(timestamp)) return false;
  return (now - timestamp) < cooldownMs;
}

const APPROVAL_TTL_MS = 4 * 60 * 60 * 1000; // 4h

// Pending approvals live in the TgPoster DO, NOT in KV. They used to be one
// shared KV JSON list, but three writers rewrite that list every few minutes
// (both 5-min schedulers queueing/sweeping, plus the Approve tap) and KV is
// last-write-wins across colos — a cron write that read the list before a deal
// was queued would write it back without that deal, leaving a DM in the admin
// chat whose buttons answered "Already handled or expired" minutes after it
// arrived. The DO serializes every mutation, so an entry only disappears when
// it is actually approved, rejected, or expired.
async function pendingApprovalsDO(env, path, body) {
  if (!env.TG_POSTER) throw new Error('TG_POSTER binding missing');
  const stub = env.TG_POSTER.get(env.TG_POSTER.idFromName('tg'));
  const r = await stub.fetch(`https://tg-poster${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  if (!r.ok) throw new Error(`TgPoster ${path}: ${r.status} ${await r.text().catch(() => '')}`);
  return r.json();
}

// Erase products from the TG posted ledger (DO authoritative + KV advisory
// mirror) so a genuine future appearance — manual add or any sync — goes to
// the channel/queue again like a brand-new deal. Two call sites:
//  1. Tombstone expiry (4 days after burial) — never call this AT eviction
//     time instead: the feeds still list freshly evicted deals, and clearing
//     then re-DM'd every re-add (the July 2026 spam loop).
//  2. Reject — a deliberate per-instance admin decision, not an unattended
//     timeout, so it shouldn't blacklist the ASIN forever; if the same
//     product resurfaces later it deserves a fresh look.
// Approval EXPIRY does NOT call this (see sweepExpiredApprovals) — an
// unanswered timeout is left permanently marked posted, same as approve.
// Best-effort: if either clear fails the deal just stays "posted" and a
// re-add is silently skipped (missed post, never a duplicate — the preferred
// failure mode).
async function clearTgPostedMarks(products, env) {
  const keys = [];
  for (const p of products || []) {
    if (p.id) keys.push(p.id);
    if (p.asin) keys.push(p.asin.toUpperCase());
  }
  if (!keys.length) return;
  try {
    await pendingApprovalsDO(env, '/posted/clear', { keys });
  } catch (e) {
    console.error('TG ledger clear (DO) failed:', e.message);
    return; // don't clear the mirror if the authoritative ledger still blocks
  }
  try {
    const ids = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));
    let changed = false;
    for (const k of keys) if (ids.delete(k)) changed = true;
    if (changed) await env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids)));
  } catch (e) {
    console.error('TG ledger clear (KV mirror) failed:', e.message);
  }
  try {
    const timesMap = JSON.parse(await env.KV.get('tg_posted_times') || '{}');
    let changedTimes = false;
    for (const k of keys) {
      if (timesMap[k]) { delete timesMap[k]; changedTimes = true; }
    }
    if (changedTimes) await env.KV.put('tg_posted_times', JSON.stringify(timesMap));
  } catch {}
}

async function queueForApproval(products, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) { console.error('Cannot queue for approval — TELEGRAM_BOT_TOKEN missing'); return; }

  const tag = getTgTag(env);
  const now = Date.now();

  // Claim in the DO ledger BEFORE DMing — authoritative and serialized, so a
  // deal can only ever be claimed once no matter how many schedulers race.
  // (The old KV-only claim raced: read-modify-write of one JSON value across
  // colos lost claims, and the same deals re-DM'd the admin on every tick.)
  // Claiming also covers reject/expire: those must never resurface either.
  // NOTE: approving a queued deal must therefore send with force:true — its
  // ledger marks already exist from this claim.
  const queued = [];
  try {
    const items = products.map(p => ({ id: p.id, asin: p.asin || null }));
    const { fresh } = await pendingApprovalsDO(env, '/posted/claim', { items });
    const freshSet = new Set(fresh);
    queued.push(...products.filter(p => freshSet.has(p.id)));
  } catch (e) {
    console.error('Approval claim failed — not queueing to avoid repeats:', e.message);
    return;
  }
  // Advisory KV mirror so the cron's cheap pre-check stops proposing these.
  // Mark EVERY requested product, not just the ones that came back fresh. If
  // the DO already held some of these as posted (e.g. a prior tick's mirror
  // write failed right after a successful DO claim), this is the only place
  // that heals the mirror for them. The old code returned early when nothing
  // came back fresh — skipping this block entirely — so once the mirror fell
  // behind the DO even once, getUnpostedTgFresh kept re-selecting the same
  // already-claimed ids forever: every tick got fresh:[] and bailed before
  // reaching here, permanently wedging the front of the queue and silently
  // starving all genuinely new deals behind it (no error logged either —
  // this is exactly how posting went quiet for 43 minutes with fresh deals
  // sitting in products.json the whole time).
  try {
    const ids = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));
    const times = JSON.parse(await env.KV.get('tg_posted_times') || '{}');
    products.forEach(p => {
      markPosted(p, ids);
      if (p.id) times[p.id] = now;
      if (p.asin) times[p.asin.toUpperCase()] = now;
    });
    await env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids).slice(-20000)));
    await env.KV.put('tg_posted_times', JSON.stringify(times));
  } catch (e) {
    console.error('KV mirror failed (advisory only):', e.message);
  }

  if (!queued.length) return;

  const entries = [];
  for (const p of queued) {
    const text = formatDealMsg(p, tag, !!p.lowestPriceText, env);
    const keyboard = { inline_keyboard: [
      [
        { text: '✅ Approve', callback_data: `tgappr_a_${p.id}` },
        { text: '❌ Reject', callback_data: `tgappr_r_${p.id}` },
      ],
      fbCaptionRow(p),
    ] };
    try {
      const r = await tgSendDealWithPhoto(token, TG_ADMIN_ID, p, text, { parse_mode: 'HTML', reply_markup: keyboard }, env);
      const data = await r.json().catch(() => null);
      const messageId = data?.result?.message_id ?? null;
      entries.push({ product: p, queuedAt: now, messageId });
    } catch (e) {
      console.error('Failed to queue deal for approval:', e.message);
    }
  }

  if (!entries.length) return;
  try {
    await pendingApprovalsDO(env, '/pending/put', { entries });
  } catch (e) {
    console.error('Failed to store pending approvals — Approve buttons for this batch will be dead:', e.message);
  }
}

async function tgAnswerCallback(token, id, text) {
  return fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: id, text: text || '', show_alert: false }),
  });
}

async function tgSetKeyboard(token, chatId, messageId, rows) {
  return fetch(`https://api.telegram.org/bot${token}/editMessageReplyMarkup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: rows || [] } }),
  });
}

async function tgEdit(token, chatId, msgId, htmlContent, isPhoto = false) {
  const method = isPhoto ? 'editMessageCaption' : 'editMessageText';
  const param = isPhoto ? 'caption' : 'text';
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: msgId,
        [param]: htmlContent,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      }),
    });
    if (!res.ok && isPhoto) {
      await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: msgId,
          text: htmlContent,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        }),
      });
    }
  } catch (err) {
    console.error('tgEdit failed:', err.message);
  }
}


function detectStoreFromUrl(url) {
  if (!url) return 'other';
  if (/amazon\.(?:in|com)|amzn\.(?:to|in)|link\.amazon|a\.co/i.test(url)) return 'amazon';
  if (/flipkart\.com|dl\.flipkart\.com|fktr\.in|fkrt\.(?:co|cc)/i.test(url)) return 'flipkart';
  if (/myntra\.com|myntr\.it|myntr\.in/i.test(url)) return 'myntra';
  if (/ajio\.com|ajiio\.(?:in|co)/i.test(url)) return 'ajio';
  if (/shopsy\.in|bitli\.in/i.test(url)) return 'shopsy';
  if (/meesho\.com/i.test(url)) return 'meesho';
  if (/tatacliq\.com/i.test(url)) return 'tatacliq';
  if (/nykaa\.com/i.test(url)) return 'nykaa';
  return 'other';
}

function formatStoreName(store) {
  const map = {
    amazon: 'Amazon',
    flipkart: 'Flipkart',
    myntra: 'Myntra',
    ajio: 'Ajio',
    shopsy: 'Shopsy',
    meesho: 'Meesho',
    tatacliq: 'Tata CLiQ',
    nykaa: 'Nykaa',
    other: 'Online'
  };
  return map[store] || 'Online';
}

function extractAllDealUrls(text, msg) {
  const urls = new Set();
  const entities = (msg && (msg.entities || msg.caption_entities)) || [];
  for (const ent of entities) {
    if (ent.type === 'text_link' && ent.url) {
      urls.add(ent.url.replace(/[.,!?]+$/, ''));
    } else if (ent.type === 'url' && text) {
      const raw = text.slice(ent.offset, ent.offset + ent.length);
      if (raw) urls.add(raw.replace(/[.,!?]+$/, ''));
    }
  }
  if (text) {
    const matches = text.match(/https?:\/\/[^\s<>"'()]+/gi) || [];
    for (const u of matches) {
      urls.add(u.replace(/[.,!?]+$/, ''));
    }
  }
  return Array.from(urls).filter(u => {
    return !/(?:t\.me|telegram\.me|whatsapp\.com|wa\.me|instagram\.com|twitter\.com|x\.com)\//i.test(u);
  });
}

function extractDealTitleFromText(text) {
  if (!text || typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let candidate = '';
  for (const line of lines) {
    if (/^https?:\/\//i.test(line)) continue;
    if (/^(?:use\s*coupon|coupon\s*code|code|apply\s*code)\s*[:\-]/i.test(line)) continue;
    if (/^(?:👉|🔗|🛒|🛍️)?\s*(?:buy|shop|check|link|order|grab|visit)\s*(?:here|now|link)?\s*[:\-]?\s*https?:\/\//i.test(line)) continue;
    if (/(?:deal\s*price|mrp|price|discount)\s*[:\-]/i.test(line)) continue;
    const withoutEmojis = line.replace(/[\p{Emoji}\p{Symbol}]/gu, '').trim();
    if (withoutEmojis.length < 4) continue;
    if (/^(?:loot|deal|deals|hot|mega|super|huge|hurry|lowest|special|offer|sale|flat\s*\d+%\s*off|upto\s*\d+%\s*off)+$/i.test(withoutEmojis.replace(/\s+/g, ''))) continue;
    candidate = line;
    break;
  }
  if (!candidate) candidate = lines[0] || '';
  let cleaned = candidate
    .replace(/<[^>]+>/g, ' ')
    .replace(/[*_~`]/g, ' ')
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/\b(?:at\s*)?(?:min|minimum|upto|up\s+to|flat|extra|save|off|discount)\s*\d+%\s*(?:off|discount|from|onwards)?(?:\s+(?:on|for))?\b/gi, ' ')
    .replace(/\b\d+%\s*(?:off|discount)?\b/gi, ' ')
    .replace(/(?:deal\s*price|mrp|price)\s*[:\-–—]?\s*(?:₹|Rs\.?|INR)?\s*[\d,]+/gi, ' ')
    .replace(/(?:@|at|just|only)\s*(?:₹|Rs\.?|INR)\s*[\d,]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitizeTitle(cleaned);
}

function extractDealDetailsFromText(text) {
  let dealPrice = '';
  let mrp = '';
  let discount = '';

  if (!text) return { dealPrice, mrp, discount };

  // 1. MRP
  const mrpM = text.match(/(?:~~|<s>|<strike>)[₹\s]*([0-9,]+)(?:~~|<\/s>|<\/strike>)/i) ||
               text.match(/(?:MRP|M\.R\.P\.?|Original\s*Price|Actual\s*Price|List\s*Price)\s*[:\-–—]?\s*(?:₹|Rs\.?|INR)?\s*([0-9,]+)/i);
  if (mrpM) {
    const val = parseInt(mrpM[1].replace(/,/g, ''), 10);
    if (val > 0 && val < 10000000) mrp = `₹${val.toLocaleString('en-IN')}`;
  }

  // 2. Deal Price
  const priceM = text.match(/(?:Deal\s*Price|Special\s*Price|Offer\s*Price|Selling\s*Price|Effective\s*Price|Price|Now|Sale\s*Price)\s*[:\-–—@]?\s*(?:₹|Rs\.?|INR)?\s*([0-9,]+)/i) ||
                 text.match(/(?:@|at|just|only)\s*(?:₹|Rs\.?|INR)\s*([0-9,]+)/i) ||
                 text.match(/(?:₹|Rs\.?)\s*([0-9,]+)/i);
  if (priceM) {
    const val = parseInt(priceM[1].replace(/,/g, ''), 10);
    if (val > 0 && val < 10000000) {
      const formatted = `₹${val.toLocaleString('en-IN')}`;
      if (formatted !== mrp) {
        dealPrice = formatted;
      }
    }
  }

  // 3. Discount %
  const discM = text.match(/([1-9][0-9]?)\s*%\s*(?:off|discount)?/i);
  if (discM) {
    discount = `${discM[1]}% OFF`;
  } else if (dealPrice && mrp) {
    const pVal = parseInt(dealPrice.replace(/[^\d]/g, ''), 10);
    const mVal = parseInt(mrp.replace(/[^\d]/g, ''), 10);
    if (mVal > pVal && pVal > 0) {
      discount = `-${Math.round((1 - pVal / mVal) * 100)}%`;
    }
  }

  return { dealPrice, mrp, discount };
}

async function resolveAmazonAsin(rawUrl) {
  let finalUrl = rawUrl;
  let asinM = rawUrl.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i) || rawUrl.match(/link\.amazon\/([A-Z0-9]{10})/i);
  if (!asinM && /amzn\.to|link\.amazon|a\.co/i.test(rawUrl)) {
    try {
      const redir = await fetchWithTimeout(rawUrl, { redirect: 'follow', headers: AMZ_HEADERS }, 6000);
      finalUrl = redir.url;
      asinM = finalUrl.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
    } catch (e) {
      console.warn('Amazon redirect resolution failed:', e.message);
    }
  }
  return { asinM, finalUrl };
}

async function fetchMetadataForDeal(asin, rawUrl, env) {
  let title = '';
  let price = null;
  let mrp = null;
  let image = '';
  let category = '';

  try {
    if (asin || (rawUrl && /amazon\.(?:in|com)|amzn\.(?:to|in)|link\.amazon|a\.co/i.test(rawUrl))) {
      let targetAsin = asin;
      if (!targetAsin && rawUrl) {
        const m = rawUrl.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i) || rawUrl.match(/link\.amazon\/([A-Z0-9]{10})/i);
        if (m) targetAsin = m[1].toUpperCase();
      }
      if (targetAsin) {
        const r = await fetchWithTimeout(`https://www.amazon.in/dp/${targetAsin}?th=1&psc=1`, { headers: AMZ_HEADERS }, 7000);
        if (r.ok) {
          const html = await r.text();
          const tM = html.match(/id="productTitle"[^>]*>\s*([\s\S]*?)\s*<\/span>/);
          if (tM) title = tM[1].replace(/\s+/g, ' ').trim();
          const imgM = html.match(/id="landingImage"[^>]*data-old-hires="([^"]+)"/i) ||
                       html.match(/id="landingImage"[^>]*src="([^"]+)"/i) ||
                       html.match(/data-a-dynamic-image="\{&quot;([^&]+)&quot;/i);
          if (imgM) image = imgM[1];
          const wholeM = html.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i);
          if (wholeM) price = parsePrice(wholeM[1]);
          const mrpM = html.match(/class="[^"]*a-text-price[^"]*"[^>]*>[\s\S]{0,300}?₹\s*([\d,]+\.?\d*)/i);
          if (mrpM) mrp = parsePrice(mrpM[1]);
        }
      }
    } else if (rawUrl) {
      const canonical = await resolveCanonicalProductUrl(rawUrl);
      let resp = null;
      try {
        resp = await fetchWithProxy(canonical, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } }, 8000, env);
      } catch {}
      if (!resp || !resp.ok) {
        resp = await fetchWithTimeout(canonical, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } }, 6000).catch(() => null);
      }
      if (resp && resp.ok) {
        const html = await resp.text();
        const tM = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
                   html.match(/<title>([^|<]+)/i);
        if (tM) title = tM[1].replace(/&amp;/g, '&').replace(/\s*-\s*Buy\s+.*$/i, '').trim();
        const imgM = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
        if (imgM && !imgM[1].includes('store_logo')) image = imgM[1].trim();
      }
    }
  } catch (e) {
    console.warn('fetchMetadataForDeal error:', e.message);
  }

  return { title, price, mrp, image, category };
}

async function publishProductToSite(product, env) {
  const today = new Date().toISOString();
  if (product.asin) await restoreAsinIfDeleted(product.asin, env);

  const { products, sha } = await getProductsFile(env);
  const cleanTitleStr = sanitizeTitle(product.title || '');
  let finalLink = product.link || '';
  if (hasUptoOffInTitle(cleanTitleStr)) {
    const isAmz = product.asin || (finalLink && /amazon\.(?:in|com)|amzn\.(?:to|in)|link\.amazon|a\.co/i.test(finalLink));
    if (!isAmz && !finalLink.includes('linksredirect.com')) {
      const rawUrl = getOriginalUrl(finalLink);
      if (rawUrl) finalLink = buildManualCueLink(rawUrl, env);
    } else if (isAmz) {
      finalLink = tagAmazonUrl(finalLink, getWebTag(env));
    }
  }

  const isUpto = hasUptoOffInTitle(cleanTitleStr);
  const newProduct = {
    id: Date.now().toString(),
    asin: product.asin || '',
    title: cleanTitleStr,
    price: product.price || '',
    mrp: product.mrp || '',
    disc: product.disc || '0%',
    image: product.image || 'images/dealbuster_icon.png',
    link: finalLink,
    category: product.category || detectCategoryFromTitle(cleanTitleStr) || 'other',
    highlights: product.highlights || [],
    lowestPriceText: product.lowestPriceText || null,
    featured: false,
    hidden: isUpto,
    outOfStock: false,
    order: 0,
    addedAt: today,
    originalPrice: product.price || '',
  };

  let filtered = products;
  if (product.asin) {
    filtered = products.filter(p => !p.asin || p.asin.toUpperCase() !== product.asin.toUpperCase());
  } else if (product.link) {
    const linkLower = product.link.toLowerCase();
    filtered = products.filter(p => !p.link || p.link.toLowerCase() !== linkLower);
  }
  const updated = await capLiveAndBury([newProduct, ...filtered], env);
  await saveProductsFile(updated, sha, `Add deal: ${cleanTitleStr.slice(0, 60)}`, env);
  return newProduct;
}

async function handleApprovalCallback(cq, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return new Response('ok');
  const adminIdStr = (env.TELEGRAM_ADMIN_ID || TG_ADMIN_ID)?.toString();
  if (cq.from?.id?.toString() !== adminIdStr) {
    await tgAnswerCallback(token, cq.id, '⛔ Unauthorized');
    return new Response('ok');
  }

  // FB caption request — look the product up fresh from products.json (no KV,
  // no DO storage) and send the caption in a <pre> block: tapping a monospace
  // block in Telegram copies it in one tap.
  const fb = (cq.data || '').match(/^fbcap_(.+)$/);
  if (fb) {
    const productId = fb[1];
    try {
      const { products } = await getProductsFile(env);
      const p = products.find(x => x.id === productId);
      if (!p) {
        await tgAnswerCallback(token, cq.id, 'Deal no longer in database');
        return new Response('ok');
      }
      const tag = getWebTag(env);
      const caption = formatFbCaption(p, tag, !!p.lowestPriceText, env);
      await tgSend(token, TG_ADMIN_ID, `<pre>${escHtml(caption)}</pre>`, { parse_mode: 'HTML' });
      await tgAnswerCallback(token, cq.id, '📘 Caption sent — tap it to copy');
    } catch (e) {
      console.error('FB caption failed:', e.message);
      await tgAnswerCallback(token, cq.id, '⚠️ Failed, try again');
    }
    return new Response('ok');
  }

  // ── Forwarded Deal Action Buttons (Site, Channel, Both, Cancel) ─────────────
  const fwdMatch = (cq.data || '').match(/^fwdpub_(site|chan|both|cancel):(.+)$/);
  if (fwdMatch) {
    const [, action, key] = fwdMatch;
    const chatId = cq.message?.chat?.id || TG_ADMIN_ID;
    const msgId = cq.message?.message_id;
    const isPhoto = !!cq.message?.photo;

    if (action === 'cancel') {
      if (env.KV) await env.KV.delete(key).catch(() => {});
      await tgAnswerCallback(token, cq.id, '❌ Cancelled');
      await tgEdit(token, chatId, msgId, '❌ Cancelled.', isPhoto);
      return new Response('ok');
    }

    let pending = null;
    try {
      pending = env.KV ? await env.KV.get(key, 'json') : null;
    } catch (e) {
      console.error('KV get error for pending forwarded deal:', e.message);
    }

    if (!pending || !pending.product) {
      await tgAnswerCallback(token, cq.id, '⏱️ Session expired. Please forward again.');
      await tgEdit(token, chatId, msgId, '⏱️ Session expired. Please forward again.', isPhoto);
      return new Response('ok');
    }

    const { product, channelText, photoId } = pending;
    const title = product.title || 'Deal';
    const price = product.price || '';
    const mrp = product.mrp || '';
    const disc = product.disc || '';

    try {
      let publishedSite = false;
      let postedChan = false;

      // ── 1. Publish to Site ──
      if (action === 'site' || action === 'both') {
        await publishProductToSite(product, env);
        publishedSite = true;
      }

      // ── 2. Post to Telegram Channel ──
      if (action === 'chan' || action === 'both') {
        const textToSend = channelText || formatDealMsg(product, getTgTag(env), false, env);
        for (const ch of TG_CHANNELS) {
          if (photoId) {
            await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: ch, photo: photoId, caption: textToSend, parse_mode: 'HTML', disable_notification: true }),
            });
          } else if (product.image && !product.image.includes('dealbuster_icon')) {
            await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: ch, photo: product.image, caption: textToSend, parse_mode: 'HTML', disable_notification: true }),
            });
          } else {
            await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: ch, text: textToSend, parse_mode: 'HTML', disable_notification: true, disable_web_page_preview: true, link_preview_options: { is_disabled: true } }),
            });
          }
        }
        // Claim in DO ledger so crons never double post this deal
        try {
          const items = [{ id: product.id || String(Date.now()), asin: product.asin || null }];
          await pendingApprovalsDO(env, '/posted/claim', { items, force: true });
        } catch (e) {
          console.error('DO claim failed on fwdpub_chan:', e.message);
        }
        postedChan = true;
      }

      if (env.KV) await env.KV.delete(key).catch(() => {});

      let successMsg = '';
      if (publishedSite && postedChan) {
        successMsg = `🚀 <b>Published to Both!</b>\n\n<b>${escHtml(title)}</b>\n${price ? `Price: <b>${escHtml(price)}</b>` : ''}${mrp ? `  <s>${escHtml(mrp)}</s>` : ''}${disc ? `  (<b>${escHtml(disc)}</b>)` : ''}\n\n✅ Live on dealbuster.in & posted to @dealbusterindia!`;
        await tgAnswerCallback(token, cq.id, '🚀 Published to Site & Channel!');
      } else if (publishedSite) {
        successMsg = `🌐 <b>Published to Site!</b>\n\n<b>${escHtml(title)}</b>\n${price ? `Price: <b>${escHtml(price)}</b>` : ''}${mrp ? `  <s>${escHtml(mrp)}</s>` : ''}${disc ? `  (<b>${escHtml(disc)}</b>)` : ''}\n\n✅ Live on dealbuster.in!`;
        await tgAnswerCallback(token, cq.id, '🌐 Published to Site!');
      } else {
        successMsg = `📢 <b>Posted to Channel!</b>\n\n<b>${escHtml(title)}</b>\n${price ? `Price: <b>${escHtml(price)}</b>` : ''}${mrp ? `  <s>${escHtml(mrp)}</s>` : ''}${disc ? `  (<b>${escHtml(disc)}</b>)` : ''}\n\n✅ Broadcast to @dealbusterindia!`;
        await tgAnswerCallback(token, cq.id, '📢 Posted to Channel!');
      }

      await tgEdit(token, chatId, msgId, successMsg, isPhoto);
    } catch (e) {
      console.error('Error handling fwdpub action:', e);
      await tgAnswerCallback(token, cq.id, `❌ Error: ${e.message}`);
    }
    return new Response('ok');
  }

  const m = (cq.data || '').match(/^tgappr_(a|r)_(.+)$/);
  if (!m) { await tgAnswerCallback(token, cq.id, ''); return new Response('ok'); }
  const [, action, productId] = m;

  // Atomic take from the DO — a second tap on the same button (or a concurrent
  // sweep) finds nothing and gets "already handled" instead of double-posting.
  let entry = null;
  try {
    ({ entry } = await pendingApprovalsDO(env, '/pending/take', { productId }));
  } catch (e) {
    console.error('Pending take failed:', e.message);
  }
  if (!entry) {
    await tgAnswerCallback(token, cq.id, 'Already handled or expired');
    return new Response('ok');
  }

  // Drop the Approve/Reject row but keep FB Caption / Price History usable
  // after the decision.
  if (entry.messageId) await tgSetKeyboard(token, TG_ADMIN_ID, entry.messageId, [fbCaptionRow(entry.product)]).catch(() => {});

  if (action === 'a') {
    // The approval snapshot (entry.product) is taken once at queue time and
    // can sit for up to APPROVAL_TTL_MS (4h). Price/badge/sync crons run every
    // 5-15 min in the meantime and can hide or evict the product before the
    // admin taps Approve — re-check against the live file so we don't tell
    // the admin "posted" for a deal that's already gone from the site.
    let stillLive = true;
    try {
      const { products } = await getProductsFile(env);
      const current = products.find(x => x.id === productId);
      stillLive = !!current && !current.hidden && !current.outOfStock && !isZeroPrice(current);
    } catch (e) {
      console.error('Approval live-check failed:', e.message);
    }
    if (!stillLive) {
      await tgAnswerCallback(token, cq.id, '⚠️ No longer live, not posted');
      await tgSend(token, TG_ADMIN_ID, escTg(`⚠️ Not posted (no longer live on site): ${entry.product.title.slice(0,60)}`));
      return new Response('ok');
    }

    // companionDm off: the approval DM above already carries these buttons.
    // force: the DO ledger already holds this deal's marks from queue time
    // (queueForApproval's /posted/claim) — without force the DO would skip it
    // as "already posted". Safe: /pending/take is atomic, single approve only.
    await sendToChannels([entry.product], env, { companionDm: false, force: true });
    await tgAnswerCallback(token, cq.id, '✅ Posted to channel');
    await tgSend(token, TG_ADMIN_ID, escTg(`✅ Approved & posted: ${entry.product.title.slice(0,60)}`));
  } else {
    // Clear the ledger mark this claim set — a reject means "not this listing",
    // not "never show this ASIN again". Without this, the product silently
    // stopped reaching Telegram on every future re-add, forever.
    await clearTgPostedMarks([entry.product], env).catch(e => console.error('Reject ledger clear failed:', e.message));
    await tgAnswerCallback(token, cq.id, '❌ Rejected');
    await tgSend(token, TG_ADMIN_ID, escTg(`❌ Rejected: ${entry.product.title.slice(0,60)}`));
  }
  return new Response('ok');
}

// Most recent 2:00 AM IST as a UTC timestamp — the daily cutoff below which
// pending approvals don't survive, so overnight backlogs don't greet the admin
// in the morning. Workers run on UTC; IST is UTC+5:30.
function lastDailyCutoff(now) {
  const IST_OFFSET = 330 * 60 * 1000;
  const DAY = 24 * 60 * 60 * 1000;
  const istNow = now + IST_OFFSET;
  let cutoffIst = Math.floor(istNow / DAY) * DAY + 2 * 60 * 60 * 1000;
  if (cutoffIst > istNow) cutoffIst -= DAY;
  return cutoffIst - IST_OFFSET;
}

// Drops queued deals older than 4h OR queued before the last 2 AM IST daily
// cutoff — piggybacks on the existing 5-min TG cron so this needs no extra
// Cron Trigger. The expiry itself happens inside the DO.
async function sweepExpiredApprovals(env) {
  const now = Date.now();
  const { expired } = await pendingApprovalsDO(env, '/pending/sweep', {
    now, ttlMs: APPROVAL_TTL_MS, cutoff: lastDailyCutoff(now),
  });
  if (!expired.length) return;

  // Expiry does NOT clear the posted-ledger mark — deliberately, as of
  // 2026-07-21. It used to (so a genuinely-missed deal wasn't blacklisted
  // forever), then got a one-free-requeue bound after that looped into an
  // all-night spam storm (2am-7am: expire -> mark cleared -> next tick
  // instantly re-queues it since nothing new exists to fill the slot ->
  // ignored -> expires again -> repeat). The bounded version barely helped
  // anyway: the second expiry window almost always falls in the same
  // overnight absence as the first. Simpler and safer to just treat an
  // unanswered expiry as final, same as if it had actually been posted.
  // The deal stays visible on the site regardless; it just won't get
  // re-DM'd for this ASIN again (same durability as approve). Reject is
  // unaffected — that's a deliberate per-instance admin decision, not an
  // unattended timeout, so it still clears the mark for a fresh look later.

  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  for (const e of expired) {
    if (e.messageId) await tgSetKeyboard(token, TG_ADMIN_ID, e.messageId, []).catch(() => {});
  }
  console.log(`Swept ${expired.length} expired approval(s), left marked posted (no re-queue)`);
}

// Single choke point for posting to Telegram. Every call site (manual publish,
// bot webhook, IFS manual sync, the cron, the external cron pinger) MUST go
// through this. All work is delegated to the TgPoster Durable Object — a single
// strongly-consistent instance that serializes every post batch globally. KV
// locks cannot do this job: KV is eventually consistent across data centers, so
// the internal cron and the external /cron-post-deals pinger (or a pinger retry)
// running in different colos could both read "not posted yet" and send the same
// batch twice. A DO has exactly one live instance worldwide, so that race is
// structurally impossible.
async function postDealsAndTrack(products, env, { isLowestPricePost = false } = {}) {
  const list = (products || []).filter(Boolean).filter(p => {
    if (isZeroPrice(p)) { console.log(`Skipping TG post (₹0/no price): ${p.title || p.id}`); return false; }
    if (p.priceIncreased) { console.log(`Skipping TG post (price increased >15%/25%): ${p.title || p.id}`); return false; }
    if (isAjioDeal(p)) { console.log(`Skipping TG post (Ajio deal — app/site only): ${p.title || p.id}`); return false; }
    if (PAUSE_AMAZON_TG_POSTS && isAmazonDeal(p)) { console.log(`Skipping TG post (Amazon TG posting paused): ${p.title || p.id}`); return false; }
    return true;
  });
  if (!list.length) return;

  // Respect sleep hours (2:00 AM - 7:00 AM IST) for channel posts
  const istHour = new Date(Date.now() + 5.5 * 60 * 60 * 1000).getUTCHours();
  if (istHour >= 2 && istHour < 7) {
    console.log('TG post: sleep hours (2am-7am IST), skipping Telegram posting');
    return;
  }

  const uptoDeals = list.filter(p => hasUptoOffInTitle(p.title));
  const normalDeals = list.filter(p => !hasUptoOffInTitle(p.title));

  if (uptoDeals.length > 0) {
    // Amazon "upto" deals must prompt admin to reply with custom link
    await promptAdminForUptoDeals(uptoDeals, env);
  }

  if (normalDeals.length > 0) {
    const mode = await getAutopostMode(env);
    if (mode === 'manual') {
      await queueForApproval(normalDeals, env);
      return;
    }
    if (mode === 'enhanced') {
      const qualifying = isLowestPricePost
        ? normalDeals.filter(p => !p.hidden && !p.outOfStock)
        : normalDeals.filter(meetsAutoPostPlusCriteria);
      if (!qualifying.length) {
        console.log('Auto-Post Plus: no deals in batch met criteria');
        return;
      }
      await sendToChannels(qualifying, env, { mode: 'enhanced', isLowestPricePost });
      return;
    }
    await sendToChannels(normalDeals, env, { mode: 'all', isLowestPricePost });
  }
}

async function promptAdminForUptoDeals(products, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) { console.error('Cannot prompt for upto deals — TELEGRAM_BOT_TOKEN missing'); return; }

  const queued = [];
  try {
    const items = products.map(p => ({ id: p.id, asin: p.asin || null }));
    const { fresh } = await pendingApprovalsDO(env, '/posted/claim', { items });
    const freshSet = new Set(fresh);
    queued.push(...products.filter(p => freshSet.has(p.id)));
  } catch (e) {
    console.error('Upto deal claim failed:', e.message);
    return;
  }

  try {
    const ids = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));
    const times = JSON.parse(await env.KV.get('tg_posted_times') || '{}');
    const now = Date.now();
    products.forEach(p => {
      markPosted(p, ids);
      if (p.id) times[p.id] = now;
      if (p.asin) times[p.asin.toUpperCase()] = now;
    });
    await env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids).slice(-20000)));
    await env.KV.put('tg_posted_times', JSON.stringify(times));
  } catch (e) {
    console.error('KV mirror failed (advisory only):', e.message);
  }

  if (!queued.length) return;

  const adminId = env.TELEGRAM_ADMIN_ID || TG_ADMIN_ID;

  for (const p of queued) {
    const rawUrl = p.asin ? `https://www.amazon.in/dp/${p.asin}` : getOriginalUrl(p.link || '');
    const promptText = `📦 <b>New Amazon Deal (Up to % off)</b>\n\n<b>${escHtml(p.title)}</b>\n${p.price ? `Deal Price: <b>${escHtml(p.price)}</b>\n` : ''}${p.mrp ? `MRP: ${escHtml(p.mrp)}\n` : ''}Original Link: ${escHtml(rawUrl)}\n\n👉 <b>Reply to this message with your link to publish to Telegram!</b>\n<i>(Accepts any link: short, long, EarnKaro, CueLinks, etc.)</i>`;

    try {
      let promptMsg = null;
      if (p.image) {
        const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: adminId, photo: p.image, caption: promptText, parse_mode: 'HTML' }),
        });
        promptMsg = await r.json().catch(() => null);
        if (!r.ok) {
          const r2 = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: adminId, text: promptText, parse_mode: 'HTML', disable_web_page_preview: true, link_preview_options: { is_disabled: true } }),
          });
          promptMsg = await r2.json().catch(() => null);
        }
      } else {
        const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: adminId, text: promptText, parse_mode: 'HTML', disable_web_page_preview: true, link_preview_options: { is_disabled: true } }),
        });
        promptMsg = await r.json().catch(() => null);
      }

      const promptMsgId = promptMsg?.result?.message_id;
      if (promptMsgId && env.KV) {
        await env.KV.put(`pending_scraped_upto_${promptMsgId}`, JSON.stringify({
          product: p,
          originalLink: rawUrl,
          promptedAt: Date.now(),
        }), { expirationTtl: 86400 });
      }
    } catch (e) {
      console.error('Failed to send upto deal prompt to admin:', e.message);
    }
  }
}

// Does the actual send — talks to the DO (or the KV fallback). Called by
// postDealsAndTrack's autopost path above, and directly by the approval
// callback once a queued deal is approved. Both routes end here, so the DO
// stays the single serialization point no matter which path a deal took.
// Returns how many actually went out (the DO skips already-posted ones unless
// force is set — force still claims before sending, it only bypasses the
// "seen before" check for deliberate manual re-posts).
async function sendToChannels(products, env, { force = false, companionDm = true, mode = 'all', isLowestPricePost = false } = {}) {
  const list = (products || []).filter(Boolean).filter(p => {
    if (!force && PAUSE_AMAZON_TG_POSTS && isAmazonDeal(p)) {
      console.log(`Skipping TG send (Amazon TG posting paused): ${p.title || p.id}`);
      return false;
    }
    return true;
  });
  if (!list.length) return 0;

  if (env.TG_POSTER) {
    const stub = env.TG_POSTER.get(env.TG_POSTER.idFromName('tg'));
    const r = await stub.fetch('https://tg-poster/post', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ products: list, force, companionDm, mode, isLowestPricePost }),
    });
    if (!r.ok) { console.error('TgPoster DO failed:', r.status, await r.text().catch(() => '')); return 0; }
    const { posted } = await r.json().catch(() => ({ posted: 0 }));
    console.log(`TgPoster: sent ${posted} of ${list.length} requested (mode: ${mode}, lowest: ${isLowestPricePost}, rest already posted or throttled)`);
    return posted;
  }

  // Fallback if the DO binding is missing (should not happen once deployed):
  // best-effort KV claim-before-send. Weaker than the DO — eventually-consistent
  // — but keeps posting alive rather than going silent.
  console.error('TG_POSTER binding missing — using weaker KV fallback');
  const postedIds = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));
  const toSend = force ? list : list.filter(p => !isAlreadyPosted(p, postedIds));
  if (!toSend.length) return 0;
  toSend.forEach(p => markPosted(p, postedIds));
  await env.KV.put('tg_posted_ids', JSON.stringify(Array.from(postedIds).slice(-20000)));
  for (const p of toSend) {
    await postDealToChannels(p, env, { companionDm }).catch(e => console.error('TG post failed:', e.message));
  }
  return toSend.length;
}

// ── TgPoster Durable Object ───────────────────────────────────────────────────
// One instance globally (idFromName('tg')). Every Telegram post batch flows
// through here, strictly one at a time via the promise chain, with the
// posted-ids ledger in DO storage (strongly consistent, unlike KV). Ids are
// stored one-per-key ("posted:<id>") because a single 20k-entry JSON value
// would blow the DO's 128 KiB per-value limit.
export class TgPoster {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.chain = Promise.resolve(); // serializes concurrent post requests
  }

  async fetch(request) {
    let body;
    try { body = await request.json(); } catch { return new Response('bad request', { status: 400 }); }
    const path = new URL(request.url).pathname;
    // Everything — posts and pending-approval mutations — runs through the one
    // promise chain, so no two requests ever interleave.
    const run = this.chain.then(() => this.dispatch(path, body));
    this.chain = run.then(() => {}, () => {});
    try {
      const result = await run;
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
  }

  async dispatch(path, body) {
    switch (path) {
      case '/post': return { ok: true, posted: await this.postBatch(body.products || [], !!body.force, body.companionDm !== false, body.mode || 'all', !!body.isLowestPricePost) };
      case '/posted/claim': return this.postedClaim(body.items || []);
      case '/posted/check': return this.postedCheck(body.keys || []);
      case '/posted/clear': return this.postedClear(body.keys || []);
      case '/pending/put': return this.pendingPut(body.entries || []);
      case '/pending/take': return this.pendingTake(body.productId);
      case '/pending/sweep': return this.pendingSweep(body);
      case '/pending/count': return this.pendingCount();
      case '/last-post-time': return { ok: true, time: await this.getLastPostTime() };
      default: throw new Error(`unknown path: ${path}`);
    }
  }

  async getLastPostTime() {
    const t = await this.ctx.storage.get('last_channel_post_time');
    return typeof t === 'number' ? t : 0;
  }

  // Atomically claim items for the approval queue: returns the ids that were
  // NOT already posted in the last 2 days and marks them, all inside the DO's
  // serialized chain. This is the authoritative dedup for admin DMs — the KV
  // mirror alone raced (two 5-min schedulers doing read-modify-write on one
  // JSON value across colos lost claims, and any ledger clear resurrected
  // everything), which is how the same dead deal DM'd the admin 30+ times.
  async postedClaim(items) {
    await this.migrateFromKV();
    const now = Date.now();
    const fresh = [];
    const claim = {};
    for (const it of items) {
      if (!it?.id && !it?.asin && !it?.pid) continue;
      const keys = [];
      if (it.id) keys.push(`posted:${it.id}`);
      if (it.asin) keys.push(`posted:${it.asin.toUpperCase()}`);
      if (it.pid) keys.push(`posted:${it.pid}`);
      const found = await this.ctx.storage.get(keys);
      const isRecent = [...found.values()].some(val => isRecentlyPosted(val, now, TWO_DAYS_MS));
      if (isRecent) continue;
      fresh.push(it.id || it.asin || it.pid);
      for (const k of keys) claim[k] = now;
    }
    if (Object.keys(claim).length) await this.ctx.storage.put(claim);
    return { ok: true, fresh };
  }

  // Which of these ids/asins are in the posted-to-channel ledger within 2 days. Batched
  // storage.get (128 keys/call), so ~1500 keys is a dozen cheap lookups.
  async postedCheck(keys) {
    await this.migrateFromKV();
    const now = Date.now();
    const posted = [];
    for (let i = 0; i < keys.length; i += 128) {
      const chunk = keys.slice(i, i + 128);
      const found = await this.ctx.storage.get(chunk.map(k => `posted:${k}`));
      for (const [k, v] of found) {
        if (isRecentlyPosted(v, now, TWO_DAYS_MS)) {
          posted.push(k.slice('posted:'.length));
        }
      }
    }
    return { ok: true, posted };
  }

  // Forget posted ids/asins — called when deals fall off the site's cap,
  // so a later re-add (sync or manual) posts to the channel again as new.
  async postedClear(keys) {
    await this.migrateFromKV();
    const full = [];
    for (const k of keys) {
      full.push(`posted:${k}`);
      full.push(`lowest_posted:${k}`);
    }
    for (let i = 0; i < full.length; i += 128) {
      await this.ctx.storage.delete(full.slice(i, i + 128));
    }
    return { ok: true, cleared: keys.length };
  }

  // ── Pending approvals (autopost OFF) ──────────────────────────────────────
  // Stored one-per-key ("pending:<productId>") in DO storage. Previously a
  // single KV JSON list, which the two 5-min schedulers and the Approve tap
  // all rewrote wholesale — last-write-wins races silently dropped entries and
  // made live Approve buttons answer "Already handled or expired".

  // One-time import of any approvals still queued in the old KV list.
  async migratePendingFromKV() {
    if (await this.ctx.storage.get('pending_migrated')) return;
    try {
      const old = (await this.env.KV.get('tg_pending_approvals', 'json')) || [];
      const batch = {};
      for (const e of old) if (e.product?.id) batch[`pending:${e.product.id}`] = e;
      if (Object.keys(batch).length) await this.ctx.storage.put(batch);
      await this.env.KV.delete('tg_pending_approvals');
    } catch (e) {
      console.error('Pending-approvals KV migration failed:', e.message);
    }
    await this.ctx.storage.put('pending_migrated', 1);
  }

  async pendingPut(entries) {
    await this.migratePendingFromKV();
    const batch = {};
    for (const e of entries) if (e.product?.id) batch[`pending:${e.product.id}`] = e;
    if (Object.keys(batch).length) await this.ctx.storage.put(batch);
    return { ok: true };
  }

  // Atomic get+delete — the caller either owns the entry exclusively or gets null.
  async pendingTake(productId) {
    await this.migratePendingFromKV();
    const key = `pending:${productId}`;
    const entry = await this.ctx.storage.get(key);
    if (entry) await this.ctx.storage.delete(key);
    return { ok: true, entry: entry ?? null };
  }

  async pendingSweep({ now, ttlMs, cutoff }) {
    await this.migratePendingFromKV();
    const expired = [];
    for (const [key, e] of await this.ctx.storage.list({ prefix: 'pending:' })) {
      if (now - e.queuedAt > ttlMs || e.queuedAt < cutoff) {
        expired.push(e);
        await this.ctx.storage.delete(key);
      }
    }
    return { ok: true, expired };
  }

  async pendingCount() {
    await this.migratePendingFromKV();
    return { ok: true, count: (await this.ctx.storage.list({ prefix: 'pending:' })).size };
  }

  keysFor(p) {
    const keys = [];
    if (p.id) keys.push(`posted:${p.id}`);
    if (p.asin) keys.push(`posted:${p.asin.toUpperCase()}`);
    const storePid = extractStorePid(p.link);
    if (storePid) keys.push(`posted:${storePid}`);
    return keys;
  }

  lowestKeysFor(p) {
    const keys = [];
    if (p.id) keys.push(`lowest_posted:${p.id}`);
    if (p.asin) keys.push(`lowest_posted:${p.asin.toUpperCase()}`);
    const storePid = extractStorePid(p.link);
    if (storePid) keys.push(`lowest_posted:${storePid}`);
    return keys;
  }

  // One-time import of the existing KV ledger so nothing already posted gets
  // re-sent when the DO takes over.
  async migrateFromKV() {
    if (await this.ctx.storage.get('migrated_from_kv')) return;
    const old = JSON.parse(await this.env.KV.get('tg_posted_ids') || '[]');
    for (let i = 0; i < old.length; i += 128) {
      const batch = {};
      for (const id of old.slice(i, i + 128)) batch[`posted:${id}`] = 1;
      await this.ctx.storage.put(batch);
    }
    await this.ctx.storage.put('migrated_from_kv', 1);
  }

  // force skips the already-posted check (deliberate manual re-post from the
  // dashboard) but still claims before sending, like every other post.
  // isLowestPricePost allows immediate channel posting for newly detected
  // lowest-price deals without being blocked by or resetting the 3-min/5-min schedule.
  async postBatch(list, force = false, companionDm = true, mode = 'all', isLowestPricePost = false) {
    await this.migrateFromKV();

    const now = Date.now();

    // In enhanced mode, enforce 3-min pacing if not force-posted and not an immediate lowest-price post
    if (mode === 'enhanced' && !force && !isLowestPricePost) {
      const lastPost = await this.getLastPostTime();
      if (now - lastPost < TG_MIN_INTERVAL_MS) {
        console.log(`TgPoster: 3m throttle active (${Math.round((TG_MIN_INTERVAL_MS - (now - lastPost)) / 1000)}s left)`);
        return 0;
      }
    }

    const toSend = [];
    const alreadyPostedItems = [];
    for (const p of list) {
      if (force) { toSend.push(p); continue; }
      if (isLowestPricePost) {
        // For lowest-price posts, check if already posted as lowest price recently
        const found = await this.ctx.storage.get(this.lowestKeysFor(p));
        const isRecentLowest = [...found.values()].some(val => isRecentlyPosted(val, now, TWO_DAYS_MS));
        if (!isRecentLowest) toSend.push(p);
        else alreadyPostedItems.push(p);
      } else {
        const found = await this.ctx.storage.get(this.keysFor(p));
        const isRecent = [...found.values()].some(val => isRecentlyPosted(val, now, TWO_DAYS_MS));
        if (!isRecent) toSend.push(p);
        else alreadyPostedItems.push(p);
      }
    }
    if (!toSend.length) {
      if (alreadyPostedItems.length && !isLowestPricePost) {
        try {
          const ids = new Set(JSON.parse(await this.env.KV.get('tg_posted_ids') || '[]'));
          let timesMap = {};
          try { timesMap = JSON.parse(await this.env.KV.get('tg_posted_times') || '{}'); } catch {}
          let changed = false;
          alreadyPostedItems.forEach(p => {
            markPosted(p, ids);
            if (p.id && !timesMap[p.id]) { timesMap[p.id] = now; changed = true; }
            if (p.asin && !timesMap[p.asin.toUpperCase()]) { timesMap[p.asin.toUpperCase()] = now; changed = true; }
            const storePid = extractStorePid(p.link);
            if (storePid && !timesMap[storePid]) { timesMap[storePid] = now; changed = true; }
          });
          await this.env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids).slice(-20000)));
          if (changed) await this.env.KV.put('tg_posted_times', JSON.stringify(timesMap));
        } catch (e) {}
      }
      return 0;
    }

    // In enhanced mode, post only 1 deal at a time (unless force or lowest-price post, capped at 3 for lowest-price)
    const batchToSend = isLowestPricePost
      ? toSend.slice(0, 3)
      : ((mode === 'enhanced' && !force) ? toSend.slice(0, 1) : toSend);

    // Claim in DO storage before sending — record timestamp for 2-day cooldown
    const claim = {};
    for (const p of batchToSend) {
      for (const k of this.keysFor(p)) claim[k] = now;
      if (isLowestPricePost) {
        for (const k of this.lowestKeysFor(p)) claim[k] = now;
      }
    }
    // Crucial: Lowest price immediate posts NEVER update last_channel_post_time,
    // so normal 3-5 min posting cadence is completely unaffected!
    if (!isLowestPricePost) {
      claim['last_channel_post_time'] = now;
    }
    await this.ctx.storage.put(claim);

    for (const p of batchToSend) {
      await postDealToChannels(p, this.env, { companionDm }).catch(e => console.error('TG post failed:', e.message));
    }

    // Mirror into KV — only the cron's cheap "anything new?" pre-check reads
    // this (getUnpostedTgFresh). Advisory only; the DO ledger is authoritative.
    try {
      if (!isLowestPricePost) {
        await this.env.KV.put('tg_last_posted_at', String(now));
      }
      let timesMap = {};
      try { timesMap = JSON.parse(await this.env.KV.get('tg_posted_times') || '{}'); } catch {}
      for (const p of batchToSend) {
        if (p.id) timesMap[p.id] = now;
        if (p.asin) timesMap[p.asin.toUpperCase()] = now;
        const storePid = extractStorePid(p.link);
        if (storePid) timesMap[storePid] = now;
      }
      const cutoff = now - TWO_DAYS_MS;
      for (const k in timesMap) {
        if (timesMap[k] < cutoff) delete timesMap[k];
      }
      await this.env.KV.put('tg_posted_times', JSON.stringify(timesMap));

      const ids = new Set(JSON.parse(await this.env.KV.get('tg_posted_ids') || '[]'));
      batchToSend.forEach(p => markPosted(p, ids));
      await this.env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids).slice(-20000)));
    } catch (e) {
      console.error('KV mirror failed:', e.message);
    }

    return batchToSend.length;
  }
}

async function getUnpostedTgFresh(env, mode) {
  if (!mode) mode = await getAutopostMode(env);
  const now = Date.now();

  let postedTimes = {};
  try {
    postedTimes = JSON.parse(await env.KV.get('tg_posted_times') || '{}');
  } catch {}
  const postedIds = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));

  const isRecentPost = (p) => {
    if (isAlreadyPosted(p, postedIds)) return true;
    const idTime = postedTimes[p.id];
    if (idTime && (now - idTime) < TWO_DAYS_MS) return true;
    if (p.asin && postedTimes[p.asin.toUpperCase()] && (now - postedTimes[p.asin.toUpperCase()]) < TWO_DAYS_MS) return true;
    const storePid = extractStorePid(p.link);
    if (storePid && postedTimes[storePid] && (now - postedTimes[storePid]) < TWO_DAYS_MS) return true;
    return false;
  };

  const { products } = await getProductsFile(env);
  // One-time fresh-start cutoff (KV `tg_fresh_start_cutoff`, ISO string): when
  // set, silently skips the entire existing backlog instead of working
  // through it — only products added AFTER the cutoff are eligible.
  const cutoff = await env.KV.get('tg_fresh_start_cutoff');
  const cutoffMs = cutoff ? Date.parse(cutoff) : null;

  if (mode === 'enhanced') {
    // 1) Prompt admin for any new upto deals (never blocks normal channel deals)
    const uptoCandidates = products.filter(p => {
      if (!hasUptoOffInTitle(p.title) || p.outOfStock || isZeroPrice(p) || p.priceIncreased) return false;
      if (PAUSE_AMAZON_TG_POSTS && isAmazonDeal(p)) return false;
      if (cutoffMs !== null && Date.parse(p.addedAt) < cutoffMs) return false;
      if (isRecentPost(p)) return false;
      return true;
    }).slice(0, 3);
    if (uptoCandidates.length > 0) {
      await promptAdminForUptoDeals(uptoCandidates, env).catch(e => console.error('Upto deal prompt failed:', e.message));
    }

    // 2) Find the topmost qualifying normal deal for the channel
    const topCandidates = products.filter(p => {
      if (p.hidden || p.outOfStock || isZeroPrice(p) || p.priceIncreased) return false;
      if (hasUptoOffInTitle(p.title)) return false;
      if (isAjioDeal(p)) return false; // Ajio deals are site/app only, never post to TG channel
      if (PAUSE_AMAZON_TG_POSTS && isAmazonDeal(p)) return false;
      if (cutoffMs !== null && Date.parse(p.addedAt) < cutoffMs) return false;
      return true;
    }).slice(0, 100);

    const fresh = [];
    for (const p of topCandidates) {
      if (isRecentPost(p)) continue;
      if (!meetsAutoPostPlusCriteria(p)) continue;
      fresh.push(p);
      break; // Pick the topmost qualifying deal (1 deal every 3 min)
    }

    return { postedIds, fresh };
  }

  // Standard 'all' mode: post up to 5 oldest unposted from last 12 hours
  const MAX_TG_POST_AGE_MS = 12 * 60 * 60 * 1000;
  const unposted = products.filter(p => {
    const isUpto = hasUptoOffInTitle(p.title);
    if ((p.hidden && !isUpto) || p.outOfStock || isZeroPrice(p) || isAlreadyPosted(p, postedIds) || isAjioDeal(p)) return false;
    if (PAUSE_AMAZON_TG_POSTS && isAmazonDeal(p)) return false;
    if (cutoffMs !== null && Date.parse(p.addedAt) < cutoffMs) return false;
    const addedTime = Date.parse(p.addedAt || 0);
    if (!addedTime || (now - addedTime) > MAX_TG_POST_AGE_MS) return false;
    return true;
  });
  // Oldest unposted deals sit at the end of the array — send oldest-of-batch
  // first, newest last.
  const fresh = unposted.slice(-5).reverse();
  return { postedIds, fresh };
}

async function postNewDealsToTelegram(env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;

  const mode = await getAutopostMode(env);
  if (mode === 'manual') {
    console.log('TG cron: mode is manual, auto-posting skipped');
    return;
  }

  if (mode === 'enhanced' && env.KV) {
    const lastPostedAt = parseInt(await env.KV.get('tg_last_posted_at') || '0', 10);
    if (Date.now() - lastPostedAt < TG_MIN_INTERVAL_MS) {
      console.log('TG cron: 3-min cooldown active, skipping this run');
      return;
    }
  }

  const { fresh } = await getUnpostedTgFresh(env, mode);
  if (!fresh.length) { console.log('TG cron: no new deals to post'); return; }

  const toPost = (mode === 'enhanced') ? fresh.slice(0, 1) : fresh;
  await postDealsAndTrack(toPost, env);
  console.log(`TG cron: posted ${toPost.length} deal(s) (mode: ${mode})`);
}

async function runDealScrapersLocked(env) {
  return withCronLock('cron_radar_dotd', 180, env, async () => {
    try {
      console.log('DealOfTheDayIndia sync start');
      const r = await scrapeAndSyncDealOfTheDayIndia(env, 10);
      console.log('DealOfTheDayIndia sync:', r.message);
    } catch (e) {
      console.error('DealOfTheDayIndia sync error:', e.message);
      await saveSyncError('DealOfTheDayIndia', e.message, env);
    }
    try {
      console.log('OfferTag sync start');
      const r = await scrapeAndSyncOfferTag(env, 20);
      console.log('OfferTag sync:', r.message);
    } catch (e) {
      console.error('OfferTag sync error:', e.message);
      await saveSyncError('OfferTag', e.message, env);
    }
    try {
      console.log('FreeKaaMaal sync start');
      const r = await scrapeAndSyncFreeKaaMaal(env, 25);
      console.log('FreeKaaMaal sync:', r.message);
    } catch (e) {
      console.error('FreeKaaMaal sync error:', e.message);
      await saveSyncError('FreeKaaMaal', e.message, env);
    }
    try {
      console.log('DealsAndDeals sync start');
      const r = await scrapeAndSyncDealsAndDeals(env, 25);
      console.log('DealsAndDeals sync:', r.message);
    } catch (e) {
      console.error('DealsAndDeals sync error:', e.message);
      await saveSyncError('DealsAndDeals', e.message, env);
    }
    try {
      console.log('DealPrix sync start');
      const r = await scrapeAndSyncDealPrix(env, 25);
      console.log('DealPrix sync:', r.message);
    } catch (e) {
      console.error('DealPrix sync error:', e.message);
      await saveSyncError('DealPrix', e.message, env);
    }
  });
}

// The actual send+track locking lives in postDealsAndTrack now. This wrapper is
// just a cheap pre-check (KV.get + a GitHub fetch, no KV write) so the 5-min
// cron doesn't touch GitHub/lock at all when there's nothing to post.
async function postNewDealsToTelegramLocked(env) {
  // Respect sleep hours (2:00 AM - 7:00 AM IST)
  const istHour = new Date(Date.now() + 5.5 * 60 * 60 * 1000).getUTCHours();
  if (istHour >= 2 && istHour < 7) {
    console.log('TG cron: sleep hours (2am-7am IST), skipping Telegram posting');
    return;
  }

  await sweepExpiredApprovals(env).catch(e => console.error('Approval sweep failed:', e.message));
  const mode = await getAutopostMode(env);
  if (mode === 'manual') return;

  if (mode === 'enhanced' && env.KV) {
    const lastPostedAt = parseInt(await env.KV.get('tg_last_posted_at') || '0', 10);
    if (Date.now() - lastPostedAt < TG_MIN_INTERVAL_MS) {
      console.log('TG cron: 3-min cooldown active, skipping pre-check');
      return;
    }
  }

  const { fresh } = await getUnpostedTgFresh(env, mode);
  if (!fresh.length) { console.log('TG cron: nothing to post, skipping'); return; }

  const toPost = (mode === 'enhanced') ? fresh.slice(0, 1) : fresh;
  await postDealsAndTrack(toPost, env);
  console.log(`TG cron: posted ${toPost.length} deal(s) (mode: ${mode})`);
}

async function postDealToChannels(product, env, { companionDm = true } = {}) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const noPrice = !product.price || product.price === '₹0' || product.price === '₹';
  if (noPrice) return;
  const tag = getTgTag(env);
  const msg = formatDealMsg(product, tag, !!product.lowestPriceText, env);
  for (const ch of TG_CHANNELS) {
    try {
      const r = await tgSendDealWithPhoto(token, ch, product, msg, { parse_mode: 'HTML' }, env);
      if (!r.ok) {
        console.error(`Telegram post failed for ${ch} (${r.status}): ${await r.text().catch(() => '')}`);
      }
    } catch (e) {
      console.error('Telegram post failed for', ch, e.message);
    }
  }

  // Companion DM to the admin with an FB-caption button, so any deal can be
  // hand-picked for the Facebook group. Best-effort — never blocks the channel
  // post. Skipped for approval-flow posts (companionDm=false): the approval DM
  // already carries the same buttons.
  if (!companionDm) return;
  try {
    const summary = [escHtml(trimTitle(product.title)), escHtml(product.price || '')].filter(Boolean).join('\n');
    await tgSend(token, TG_ADMIN_ID, summary, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [fbCaptionRow(product)] },
    });
  } catch (e) {
    console.error('FB-caption DM failed:', e.message);
  }
}

function getStoreNameFromTitleOrUrl(title, url) {
  const str = ((title || '') + ' ' + (url || '')).toLowerCase();
  if (str.includes('flipkart') || str.includes('fkrt.it') || str.includes('fktr.in') || str.includes('fkrt.cc') || str.includes('fkrt.co')) return 'Flipkart';
  if (str.includes('myntra')) return 'Myntra';
  if (str.includes('ajio') || str.includes('ajiio')) return 'Ajio';
  if (str.includes('meesho')) return 'Meesho';
  if (str.includes('shopsy')) return 'Shopsy';
  if (str.includes('tatacliq')) return 'TataCliq';
  if (str.includes('nykaa')) return 'Nykaa';
  if (str.includes('jiomart')) return 'JioMart';
  return 'Non-Amazon';
}

// duplicate isAjioDeal removed

async function sendNonAmazonDealPromptToAdmin(deal, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const adminId = env.TELEGRAM_ADMIN_ID || TG_ADMIN_ID;
  if (!token || !adminId) return;

  const isDsAjio = !!deal.isDealspyAjio;
  const storeName = getStoreNameFromTitleOrUrl(deal.title, deal.link) || 'Flipkart';

  let text = '';
  if (isDsAjio) {
    const convertedLink = deal.convertedLink || deal.link || '';
    const origLink = deal.link || '';
    text = `dealspy ajio\n\n📦 New Ajio Deal\n\nTitle: ${deal.title || ''}\nPrice: ${deal.price || ''}${deal.mrp ? ` (MRP: ${deal.mrp})` : ''}\nConverted Link: ${convertedLink}\nOriginal Link: ${origLink}\n${deal.image ? `Image: ${deal.image}\n` : ''}\n👉 Reply to this message with your affiliate link (or reply "publish" to use the converted link)!`;
  } else {
    text = `📦 New ${storeName} Deal\n\nTitle: ${deal.title || ''}\nPrice: ${deal.price || ''}${deal.mrp ? ` (MRP: ${deal.mrp})` : ''}\nOriginal Link: ${deal.link || ''}\n${deal.image ? `Image: ${deal.image}\n` : ''}\n👉 Reply to this message with your converted EarnKaro affiliate link to publish it!`;
  }

  if (deal.image) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: adminId, photo: deal.image, caption: text }),
      });
      if (res.ok) return;
    } catch (e) {}
  }

  await tgSend(token, adminId, text);
}


async function handleTelegramWebhook(request, env) {
  let update;
  try { update = await request.json(); } catch { return new Response('ok'); }

  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return new Response('ok');

  if (update.callback_query) {
    return handleApprovalCallback(update.callback_query, env);
  }

  const msg = update.message;
  if (!msg) return new Response('ok');

  const fromId = msg.from?.id;
  const adminIdStr = env.TELEGRAM_ADMIN_ID || TG_ADMIN_ID;
  if (fromId?.toString() !== adminIdStr?.toString()) {
    await tgSend(token, msg.chat.id, '⛔ Unauthorized');
    return new Response('ok');
  }

  const chatId = msg.chat.id;
  const text = msg.text || msg.caption || '';

  // ── 1. Reply to deal prompts ──────────────────────────────────────────────
  if (msg.reply_to_message) {
    const replyText = msg.reply_to_message.text || msg.reply_to_message.caption || '';
    const repliedMsgId = msg.reply_to_message.message_id;

    // A) Forwarded Amazon "Up to" deal reply
    const kvFwdKey = `pending_fwd_upto_${repliedMsgId}`;
    const kvFwdPending = env.KV ? await env.KV.get(kvFwdKey) : null;
    if (kvFwdPending || replyText.includes("Forwarded Amazon 'Up to' Deal Detected")) {
      const userUrls = extractAnyUrls(text, msg);
      if (!userUrls.length) {
        await tgSend(token, chatId, escTg('❌ Please reply with a valid link URL.'));
        return new Response('ok');
      }

      let fwdData = null;
      try { fwdData = JSON.parse(kvFwdPending || '{}'); } catch (e) {}

      const rawText = fwdData?.rawText || replyText;
      const links = fwdData?.links || [];
      const photoId = fwdData?.photoId || (msg.reply_to_message.photo ? msg.reply_to_message.photo[msg.reply_to_message.photo.length - 1].file_id : null);

      let htmlText = escHtml(rawText);
      htmlText = htmlText.replace(/^.*\bjoin\b.*@\w+.*\bdeals?\b.*$/gim, '📣 Join <a href="https://t.me/dealbusterindia">Deal Buster</a> for more deals!');

      if (links.length > 0) {
        links.forEach((l, idx) => {
          const affUrl = userUrls[idx] || userUrls[userUrls.length - 1];
          const isAmazon = /amazon\.(?:in|com)|amzn\.(?:to|in)|amazn\.lt|link\.amazon|a\.co/i.test(affUrl);
          const useButton = isAmazon && (links.length > 1 || affUrl.length > 60);
          const rendered = useButton ? `<a href="${escHtml(affUrl)}">👉 Check Now</a>` : escHtml(affUrl);
          htmlText = htmlText.split(l.placeholder).join(rendered);
          if (l.originalUrl) {
            htmlText = htmlText.split(escHtml(l.originalUrl)).join(rendered);
            htmlText = htmlText.split(l.originalUrl).join(rendered);
          }
        });
      } else {
        const fallbackUrl = userUrls[0];
        const isAmazon = /amazon\.(?:in|com)|amzn\.(?:to|in)|amazn\.lt|link\.amazon|a\.co/i.test(fallbackUrl);
        const btnHtml = isAmazon ? `<a href="${escHtml(fallbackUrl)}">👉 Check Now</a>` : `👉 ${escHtml(fallbackUrl)}`;
        htmlText += `\n\n${btnHtml}`;
      }

      htmlText = formatWithLeadEmoji(htmlText);
      for (const ch of TG_CHANNELS) {
        if (photoId) {
          await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: ch, photo: photoId, caption: htmlText, parse_mode: 'HTML', disable_notification: true }),
          });
        } else {
          await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: ch, text: htmlText, parse_mode: 'HTML', disable_notification: true, disable_web_page_preview: true, link_preview_options: { is_disabled: true } }),
          });
        }
      }

      if (env.KV) await env.KV.delete(kvFwdKey).catch(() => {});
      await tgSend(token, chatId, escTg('✅ Published deal to Telegram channel!'));
      return new Response('ok');
    }

    // B) Scraped Amazon "Up to % off" deal reply
    const kvScrapedKey = `pending_scraped_upto_${repliedMsgId}`;
    const kvScrapedPending = env.KV ? await env.KV.get(kvScrapedKey) : null;
    if (kvScrapedPending || replyText.includes('New Amazon Deal (Up to % off)')) {
      const userUrls = extractAnyUrls(text, msg);
      if (!userUrls.length) {
        await tgSend(token, chatId, escTg('❌ Please reply with a valid link URL.'));
        return new Response('ok');
      }
      const userLink = userUrls[0];

      let scrapedData = null;
      try { scrapedData = JSON.parse(kvScrapedPending || '{}'); } catch (e) {}
      const product = scrapedData?.product || {
        title: (replyText.match(/Title:\s*(.+)/i) || [,'Amazon Deal'])[1].trim(),
        price: (replyText.match(/Deal Price:\s*(₹[\d,]+)/i) || [,''])[1].trim(),
        mrp: (replyText.match(/MRP:\s*(₹[\d,]+)/i) || [,''])[1].trim(),
      };

      const cleanRawTitle = stripLeadingEmojis(trimTitle(product.title));
      const leadEmoji = getChannelLeadEmoji(product);
      const title = `${leadEmoji} ${escHtml(cleanRawTitle)}`;
      const price = product.price || '';
      const mrp = product.mrp || '';
      const disc = product.disc || '';
      const priceRow = price ? `✅Deal Price: <b>${escHtml(price)}</b>` : '';
      const mrpRow = mrp ? `❌MRP: ${escHtml(mrp)}` : '';
      const discRow = disc ? `Discount: <b>${escHtml(disc)}</b>` : '';
      const detailsBlock = [priceRow, mrpRow, discRow].filter(Boolean).join('\n');
      const isLongLink = Boolean(userLink.length > 75 || isAmazonSearchOrCategoryUrl(userLink));
      const linkHtml = isLongLink ? `<a href="${escHtml(userLink)}">👉 Check Now</a>` : `👉 ${userLink}`;
      const channelMsg = detailsBlock ? `${title}\n${detailsBlock}\n\n${linkHtml}` : `${title}\n\n${linkHtml}`;

      const photo = product.image || (msg.reply_to_message.photo ? msg.reply_to_message.photo[msg.reply_to_message.photo.length - 1].file_id : null);

      for (const ch of TG_CHANNELS) {
        if (photo) {
          const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: ch, photo: photo, caption: channelMsg, parse_mode: 'HTML', disable_notification: true }),
          });
          if (!r.ok) {
            await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: ch, text: channelMsg, parse_mode: 'HTML', disable_notification: true, disable_web_page_preview: true, link_preview_options: { is_disabled: true } }),
            });
          }
        } else {
          await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: ch, text: channelMsg, parse_mode: 'HTML', disable_notification: true, disable_web_page_preview: true, link_preview_options: { is_disabled: true } }),
          });
        }
      }

      if (env.KV) await env.KV.delete(kvScrapedKey).catch(() => {});
      await tgSend(token, chatId, escTg('✅ Published deal to Telegram channel!'));
      return new Response('ok');
    }

    const kvPendingKey = `pending_ml_${msg.reply_to_message.message_id}`;
    const kvPending = await env.KV.get(kvPendingKey);

    // Multi-Link EarnKaro Reply Handling
    if (kvPending || replyText.includes('Multi-Link Deal')) {
      const affiliateLinks = text.match(/https?:\/\/[^\s]+/gi) || [];
      if (!affiliateLinks.length) {
        await tgSend(token, chatId, escTg('❌ Please reply with valid converted EarnKaro link URLs.'));
        return new Response('ok');
      }

      let pending = null;
      try { pending = JSON.parse(kvPending || '{}'); } catch (e) {}

      const rawText = pending?.rawText;
      const NON_AMZ_RE = /https?:\/\/[^\s]+/gi;
      const origLinks = pending?.originalLinks || Array.from((msg.reply_to_message.text || '').matchAll(NON_AMZ_RE), m => m[0]);

      let htmlText = '';
      if (rawText && rawText.trim().length > 0) {
        htmlText = escHtml(rawText);
        htmlText = htmlText.replace(/^.*\bjoin\b.*@\w+.*\bdeals?\b.*$/gim, '📣 Join <a href="https://t.me/dealbusterindia">Deal Buster</a> for more deals!');

        origLinks.forEach((origUrl, idx) => {
          const affUrl = affiliateLinks[idx] || affiliateLinks[affiliateLinks.length - 1];
          const btnHtml = `<a href="${escHtml(affUrl)}">👉 Check Now</a>`;
          htmlText = htmlText.split(escHtml(origUrl)).join(btnHtml);
          htmlText = htmlText.split(origUrl).join(btnHtml);
        });
      } else {
        // Fallback: Construct clean multi-link deal message
        const lines = affiliateLinks.map((affUrl, idx) => `${idx + 1}. <a href="${escHtml(affUrl)}">👉 Check Now</a>`);
        htmlText = `🔥 <b>Non-Amazon Special Deals</b>\n\n${lines.join('\n')}\n\n📣 Join <a href="https://t.me/dealbusterindia">Deal Buster</a> for more deals!`;
      }

      const photoId = pending?.photoId || (msg.reply_to_message.photo ? msg.reply_to_message.photo[msg.reply_to_message.photo.length - 1].file_id : null);
      let sendError = null;

      htmlText = formatWithLeadEmoji(htmlText);
      for (const ch of TG_CHANNELS) {
        let r;
        if (photoId) {
          r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: ch, photo: photoId, caption: htmlText, parse_mode: 'HTML', disable_notification: true }),
          });
        } else {
          r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: ch,
              text: htmlText,
              parse_mode: 'HTML',
              disable_notification: true,
              disable_web_page_preview: true,
              link_preview_options: { is_disabled: true },
            }),
          });
        }

        const resJson = await r.json().catch(() => ({}));
        if (!r.ok || !resJson.ok) {
          console.error(`Telegram API send failed to ${ch}:`, resJson);
          sendError = resJson.description || `HTTP ${r.status}`;
        }
      }

      if (sendError) {
        await tgSend(token, chatId, escTg(`❌ Telegram API Error: ${sendError}`));
        return new Response('ok');
      }

      await tgSend(token, chatId, escTg(`✅ Published multi-link deal to ${TG_CHANNELS.length} channel(s) with ${affiliateLinks.length} EarnKaro links!`));
      return new Response('ok');
      return new Response('ok');
    }

    // Single-Link Non-Amazon EarnKaro Reply Handling
    if (replyText.includes('Reply to this message with your converted') ||
        replyText.includes('Reply to this message with your affiliate link') ||
        replyText.includes('New Flipkart Deal') ||
        replyText.includes('New Non-Amazon Deal') ||
        replyText.includes('dealspy ajio') ||
        replyText.includes('New Ajio Deal')) {
      const userUrls = extractAnyUrls(text, msg);
      let affiliateLink = userUrls[0];
      if (!affiliateLink) {
        const convertedM = replyText.match(/Converted Link:\s*(https?:\/\/[^\s]+)/i);
        if (convertedM && /^(publish|ok|post|approve|yes|send)$/i.test(text.trim())) {
          affiliateLink = convertedM[1];
        }
      }
      if (!affiliateLink) {
        await tgSend(token, chatId, escTg('❌ Please reply with a valid affiliate link URL (or reply "publish" to use the converted link).'));
        return new Response('ok');
      }

      const titleM = replyText.match(/Title:\s*(.+)/i);
      const priceM = replyText.match(/Price:\s*(₹[\d,]+)/i);
      const mrpM   = replyText.match(/MRP:\s*(₹[\d,]+)/i);
      const origLinkM = replyText.match(/Original Link:\s*(https?:\/\/[^\s]+)/i);
      const imageM = replyText.match(/Image:\s*(https?:\/\/[^\s]+)/i);

      const title = titleM ? titleM[1].trim() : 'Non-Amazon Deal';
      const price = priceM ? priceM[1].trim() : '';
      const mrp   = mrpM ? mrpM[1].trim() : price;
      const originalLink = origLinkM ? origLinkM[1].trim() : affiliateLink;
      let image = imageM ? imageM[1].trim() : '';

      const discNum = mrp && price ? Math.round((1 - parsePrice(price) / parsePrice(mrp)) * 100) : 0;
      const discStr = discNum > 0 ? `-${discNum}%` : '0%';

      const newProduct = {
        id: 'fk_' + Date.now(),
        asin: '',
        title: title,
        price: price,
        mrp: mrp,
        disc: discStr,
        image: image || 'images/dealbuster_icon.png',
        link: affiliateLink,
        category: detectCategoryFromTitle(title),
        highlights: [],
        lowestPriceText: null,
        featured: false,
        hidden: false,
        outOfStock: false,
        order: 0,
        addedAt: new Date().toISOString(),
        originalPrice: price
      };

      let sentLinks = [];
      try { sentLinks = JSON.parse(await env.KV.get('fkart_sent_tg_urls') || '[]'); } catch (e) {}
      sentLinks.push(originalLink);
      await env.KV.put('fkart_sent_tg_urls', JSON.stringify(sentLinks.slice(-2000)));

      await sendToChannels([newProduct], env, { force: true, companionDm: false }).catch(e => console.error('TG post Non-Amazon reply failed:', e.message));

      await tgSend(token, chatId, escTg('✅ Published deal to Telegram channel!'));
      return new Response('ok');
    }
  }

  // ── Admin Commands ──────────────────────────────────────────────────────────
  const trimmed = text.trim();
  if (trimmed === '/start' || trimmed === '/help') {
    await tgSend(token, chatId, escTg('👋 DealBuster Deal Bot\n\nForward any Amazon or Non-Amazon deal to me, or send a link!\nI will convert the affiliate links, format the deal in DealBuster style, and let you:\n• 🌐 Publish to Site\n• 📢 Post to Channel\n• 🚀 Publish Both\n\nCommands:\n/help — Show this message\n/sync_ifs — Trigger IndiaFreeStuff sync\n/sync_ot — Trigger OfferTag sync\n/clear_errors — Clear sync errors'));
    return new Response('ok');
  }

  if (trimmed === '/sync' || trimmed === '/sync_ifs') {
    await tgSend(token, chatId, escTg('⏳ Running IndiaFreeStuff sync...'));
    try {
      const r = await scrapeAndSyncIndiaFreeStuff(env, 30);
      await clearSyncError('IndiaFreeStuff', env);
      await tgSend(token, chatId, escTg(`✅ IndiaFreeStuff sync finished: ${r.message || 'success'}`));
    } catch (e) {
      await tgSend(token, chatId, escTg(`❌ IndiaFreeStuff sync error: ${e.message}`));
    }
    return new Response('ok');
  }

  if (trimmed === '/sync_ot' || trimmed === '/sync_offertag') {
    await tgSend(token, chatId, escTg('⏳ Running OfferTag sync...'));
    try {
      const r = await scrapeAndSyncOfferTag(env, 20);
      await clearSyncError('OfferTag', env);
      await tgSend(token, chatId, escTg(`✅ OfferTag sync finished: ${r.message || 'success'}`));
    } catch (e) {
      await tgSend(token, chatId, escTg(`❌ OfferTag sync error: ${e.message}`));
    }
    return new Response('ok');
  }

  if (trimmed === '/clear_errors') {
    await clearSyncError('IndiaFreeStuff', env);
    await clearSyncError('OfferTag', env);
    await tgSend(token, chatId, escTg('✅ Cleared sync errors from KV!'));
    return new Response('ok');
  }

  // ── 2. Unified Deal Treatment (Multi-Link Auto-Post & Single-Link Preview) ───
  const allUrls = extractAllDealUrls(text, msg);
  if (!allUrls.length) {
    await tgSend(token, chatId, escTg('❓ Send me any Amazon or non-Amazon deal link, or forward a deal message.'));
    return new Response('ok');
  }

  const TAG = getWebTag(env);
  const photoId = msg.photo && msg.photo.length > 0 ? msg.photo[msg.photo.length - 1].file_id : null;
  const isAmzUrlPattern = (u) => /amazon\.(?:in|com)|amzn\.(?:to|in)|amazn\.lt|link\.amazon|a\.co/i.test(u);

  // ═══════════════════════════════════════════════════════════════════════════
  // A) MULTI-LINK DEALS (allUrls.length > 1)
  // Non-Amazon: convert all via EarnKaro & post to TG channel directly (no buttons)
  // Amazon: convert all with dealbuster tag & embed in "👉 Check Now" & post to TG channel directly (no buttons)
  // ═══════════════════════════════════════════════════════════════════════════
  if (allUrls.length > 1) {
    let amzCount = 0;
    for (const u of allUrls) {
      if (isAmzUrlPattern(u)) amzCount++;
    }
    const isMultiAmazon = amzCount >= Math.ceil(allUrls.length / 2);

    let processedText = text;
    // Strip competitor Telegram links & mentions
    processedText = processedText.replace(/https?:\/\/(?:t\.me|telegram\.me)\/(?!dealbusterindia\b)[a-zA-Z0-9_+/]+/gi, '');
    processedText = processedText.replace(/(^|\s)@(?!dealbusterindia\b)[a-zA-Z0-9_]+/gi, '$1');
    processedText = processedText.replace(/^.*\b(?:join|subscribe|follow)\b.*@\w+.*\bdeals?\b.*$/gim, '');
    processedText = processedText.replace(/^.*\b(?:posted by|credit:|credits:|shared via)\b.*$/gim, '');

    const placeholders = [];

    if (isMultiAmazon) {
      // Amazon multi-link: convert all with DealBuster tag and embed in 👉 Check Now
      for (let i = 0; i < allUrls.length; i++) {
        const rawUrl = allUrls[i];
        let taggedUrl = '';
        const { asinM, finalUrl } = await resolveAmazonAsin(rawUrl);
        if (asinM) {
          taggedUrl = `https://www.amazon.in/dp/${asinM[1].toUpperCase()}?tag=${TAG}`;
        } else if (finalUrl && (finalUrl.includes('amazon.') || finalUrl.includes('amzn.'))) {
          taggedUrl = tagAmazonUrl(finalUrl, TAG);
        } else {
          taggedUrl = tagAmazonUrl(rawUrl, TAG);
        }

        const placeholder = `%%DBAMZLINK${i}%%`;
        const urlIdx = processedText.indexOf(rawUrl);
        if (urlIdx > 0) {
          const prefix = processedText.slice(Math.max(0, urlIdx - 6), urlIdx);
          const decorMatch = prefix.match(/(?:🔗|👉|👇|☝️|👆|🛍️|🛒)\s*$/);
          if (decorMatch) {
            processedText = processedText.slice(0, urlIdx - decorMatch[0].length) + placeholder + processedText.slice(urlIdx + rawUrl.length);
            placeholders.push({ placeholder, replacement: `<a href="${escHtml(taggedUrl)}">👉 Check Now</a>` });
            continue;
          }
        }
        processedText = processedText.split(rawUrl).join(placeholder);
        placeholders.push({ placeholder, replacement: `<a href="${escHtml(taggedUrl)}">👉 Check Now</a>` });
      }
    } else {
      // Non-Amazon multi-link: convert all via ExtraPe (with EarnKaro & CueLinks fallback)
      for (let i = 0; i < allUrls.length; i++) {
        const rawUrl = allUrls[i];
        let convertedUrl = await convertNonAmazonAffiliateLink(rawUrl, env);
        if (!convertedUrl) {
          const canonical = await resolveCanonicalProductUrl(rawUrl);
          convertedUrl = await convertNonAmazonAffiliateLink(canonical, env);
        }
        if (!convertedUrl) {
          convertedUrl = buildManualCueLink(rawUrl, env);
        }
        const placeholder = `%%DBNONAMZLINK${i}%%`;
        processedText = processedText.split(rawUrl).join(placeholder);
        placeholders.push({ placeholder, replacement: escHtml(convertedUrl || rawUrl) });
      }
    }

    let finalHtml = escHtml(processedText);
    placeholders.forEach(({ placeholder, replacement }) => {
      finalHtml = finalHtml.split(placeholder).join(replacement);
    });

    finalHtml = formatWithLeadEmoji(finalHtml.trim()) + '\n\n📣 Join <a href="https://t.me/dealbusterindia">Deal Buster</a> for more deals!';

    for (const ch of TG_CHANNELS) {
      if (photoId) {
        await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: ch, photo: photoId, caption: finalHtml, parse_mode: 'HTML', disable_notification: true }),
        });
      } else {
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: ch, text: finalHtml, parse_mode: 'HTML', disable_notification: true, disable_web_page_preview: true, link_preview_options: { is_disabled: true } }),
        });
      }
    }

    const reportType = isMultiAmazon ? 'Amazon (tagged & embedded in 👉 Check Now)' : 'non-Amazon (EarnKaro)';
    await tgSend(token, chatId, escTg(`✅ Auto-forwarded multi-link deal (${allUrls.length} links converted via ${reportType}) directly to Telegram channel!`));
    return new Response('ok');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // B) SINGLE-LINK DEALS (allUrls.length === 1) -> Ask Site / Channel / Both
  // ═══════════════════════════════════════════════════════════════════════════
  try {
    const rawUrl = allUrls[0];
    let isAmz = isAmzUrlPattern(rawUrl);
    let canonicalUrl = rawUrl;

    if (!isAmz) {
      canonicalUrl = await resolveCanonicalProductUrl(rawUrl);
      if (isAmzUrlPattern(canonicalUrl)) {
        isAmz = true;
      }
    }

    let finalAffiliateUrl = '';
    let store = 'other';
    let storeName = 'Online';
    let asin = null;

    if (isAmz) {
      store = 'amazon';
      storeName = 'Amazon';
      let { asinM, finalUrl } = await resolveAmazonAsin(rawUrl);
      if (!asinM && canonicalUrl !== rawUrl) {
        const res2 = await resolveAmazonAsin(canonicalUrl);
        if (res2.asinM) {
          asinM = res2.asinM;
          finalUrl = res2.finalUrl;
        }
      }

      if (asinM) {
        asin = asinM[1].toUpperCase();
        finalAffiliateUrl = `https://www.amazon.in/dp/${asin}?tag=${TAG}`;
      } else if (finalUrl && (finalUrl.includes('amazon.') || finalUrl.includes('amzn.') || finalUrl.includes('link.amazon') || finalUrl.includes('a.co'))) {
        finalAffiliateUrl = tagAmazonUrl(finalUrl, TAG);
      } else {
        finalAffiliateUrl = tagAmazonUrl(canonicalUrl || rawUrl, TAG);
      }
      // Never use CueLinks for Amazon deals!
    } else {
      store = detectStoreFromUrl(canonicalUrl);
      storeName = formatStoreName(store);

      try {
        const ekLink = await convertNonAmazonAffiliateLink(canonicalUrl, env);
        if (ekLink) finalAffiliateUrl = ekLink;
      } catch (e) {
        console.error('Non-Amazon affiliate conversion failed in bot:', e.message);
      }

      if (!finalAffiliateUrl && text.length > rawUrl.length) {
        try {
          const epText = await convertToExtraPe(rawUrl, env);
          if (epText && epText.startsWith('http')) finalAffiliateUrl = epText;
        } catch {}
      }

      if (!finalAffiliateUrl && text.length > rawUrl.length) {
        try {
          const ekText = await convertToEarnKaro(rawUrl, env);
          if (ekText && ekText.startsWith('http')) finalAffiliateUrl = ekText;
        } catch {}
      }

      if (!finalAffiliateUrl) {
        finalAffiliateUrl = buildManualCueLink(canonicalUrl, env);
      }
    }

    // Extract details from forwarded text
    let { dealPrice, mrp, discount } = extractDealDetailsFromText(text);
    let title = extractDealTitleFromText(text);
    let imageUrl = '';

    if (!title || !dealPrice || !imageUrl) {
      try {
        const meta = await fetchMetadataForDeal(asin, rawUrl, env);
        if (meta) {
          if (!title && meta.title) title = meta.title;
          if (!dealPrice && meta.price) dealPrice = `₹${meta.price.toLocaleString('en-IN')}`;
          if (!mrp && meta.mrp) mrp = `₹${meta.mrp.toLocaleString('en-IN')}`;
          if (meta.image) imageUrl = meta.image;
        }
      } catch (e) {
        console.warn('Metadata fetch fallback error:', e.message);
      }
    }

    if (!title) title = `${storeName} Deal`;
    if (!dealPrice && mrp) dealPrice = mrp;
    if (dealPrice && mrp && !discount) {
      const pVal = parseInt(dealPrice.replace(/[^\d]/g, ''), 10);
      const mVal = parseInt(mrp.replace(/[^\d]/g, ''), 10);
      if (mVal > pVal && pVal > 0) {
        discount = `${Math.round((1 - pVal / mVal) * 100)}% OFF`;
      }
    }

    const cleanRawTitle = stripLeadingEmojis(trimTitle(title));
    const isCouponDeal = Boolean(/\bcoupons?\b|apply\s+(?:\d+%|₹?\s*\d+)\s*coupon|🎟️/i.test(title || '') || /\bcoupons?\b|apply\s+(?:\d+%|₹?\s*\d+)\s*coupon|🎟️/i.test(text || ''));
    const isLowestDeal = Boolean(/\blowest\b|\ball[\s-]time[\s-]low\b|\batl\b/i.test(title || ''));
    const leadEmoji = getChannelLeadEmoji({ couponText: isCouponDeal ? 'coupon' : null }, isLowestDeal);
    const channelTitle = `${leadEmoji} ${escHtml(cleanRawTitle)}`;
    const priceRow = dealPrice ? `✅Deal Price: <b>${escHtml(dealPrice)}</b>` : '';
    const mrpRow = mrp ? `❌MRP: ${escHtml(mrp)}` : '';
    const discRow = discount ? `Discount: <b>${escHtml(discount)}</b>` : '';
    const detailsBlock = [priceRow, mrpRow, discRow].filter(Boolean).join('\n');

    // Normal conversion method for deals:
    // If Amazon search/category page, variable % off, or lengthy link (>75 chars), embed in 👉 Check Now; otherwise normal direct 👉 link
    const isSearchOrCategory = isAmazonSearchOrCategoryUrl(finalAffiliateUrl) || hasUptoOffInTitle(title);
    const isLongLink = Boolean(isSearchOrCategory || (finalAffiliateUrl && finalAffiliateUrl.length > 75));
    const linkHtml = isLongLink
      ? `<a href="${escHtml(finalAffiliateUrl)}">👉 Check Now</a>`
      : `👉 ${finalAffiliateUrl}`;
    const channelText = detailsBlock ? `${channelTitle}\n${detailsBlock}\n\n${linkHtml}` : `${channelTitle}\n\n${linkHtml}`;

    const previewLines = [
      `📦 <b>${escHtml(cleanRawTitle)}</b>`,
      dealPrice ? `✅ Deal Price: <b>${escHtml(dealPrice)}</b>` : '',
      mrp ? `❌ MRP: <s>${escHtml(mrp)}</s>${discount ? ` (<b>${escHtml(discount)}</b>)` : ''}` : '',
      `🛒 Store: <b>${escHtml(storeName)}</b>`,
      `\n🔗 ${escHtml(finalAffiliateUrl)}`
    ].filter(Boolean).join('\n');

    const key = `fwddeal_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const pendingData = {
      product: {
        asin: asin || '',
        title: cleanRawTitle,
        price: dealPrice || '',
        mrp: mrp || '',
        disc: discount || '0%',
        image: imageUrl || 'images/dealbuster_icon.png',
        link: finalAffiliateUrl,
        store: store
      },
      channelText,
      photoId,
      createdAt: Date.now()
    };
    if (env.KV) {
      await env.KV.put(key, JSON.stringify(pendingData), { expirationTtl: 86400 });
    }

    const keyboard = {
      inline_keyboard: [
        [
          { text: '🌐 Publish to Site', callback_data: `fwdpub_site:${key}` },
          { text: '📢 Post to Channel', callback_data: `fwdpub_chan:${key}` }
        ],
        [
          { text: '🚀 Publish Both', callback_data: `fwdpub_both:${key}` }
        ],
        [
          { text: '❌ Cancel', callback_data: `fwdpub_cancel:${key}` }
        ]
      ]
    };

    if (photoId) {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, photo: photoId, caption: previewLines, parse_mode: 'HTML', reply_markup: keyboard }),
      });
      if (!r.ok) {
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: previewLines, parse_mode: 'HTML', reply_markup: keyboard, disable_web_page_preview: true }),
        });
      }
    } else {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: previewLines, parse_mode: 'HTML', reply_markup: keyboard, disable_web_page_preview: true }),
      });
    }

    return new Response('ok');
  } catch (e) {
    await tgSend(token, chatId, escTg(`❌ Error: ${e.message}`));
  }

  return new Response('ok');
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    // ── Public: live products feed (no auth) ──────────────────────────────────
    const url0 = new URL(request.url);
    if (url0.pathname === '/public/products.json' && request.method === 'GET') {
      try {
        const { products } = await getProductsFile(env);
        const visible = products.filter(p => !p.hidden && !isZeroPrice(p) && !hasUptoOffInTitle(p.title) && !p.isDealspyAjio);
        // Detect client source: Mobile App (Flutter / Dart / OkHttp / source=app) vs Website (Browser)
        const userAgent = request.headers.get('user-agent') || '';
        const sourceParam = url0.searchParams.get('source');
        const isApp = sourceParam === 'app' ||
          (!sourceParam && (
            /^Dart\//i.test(userAgent) ||
            /dart:io/i.test(userAgent) ||
            /okhttp/i.test(userAgent) ||
            userAgent.toLowerCase().includes('dealbuster')
          ));

        const targetTag = isApp ? getAppTag(env) : getWebTag(env);

        // Transform Amazon links dynamically to the client-specific tag (dbiap-21 for app, dbiwb-21 for web)
        const taggedProducts = visible.map(p => {
          const isAmz = p.store === 'amazon' || p.asin || (p.link && /amazon\.(?:in|com)|amzn\.(?:to|in)/i.test(p.link));
          if (isAmz && p.link) {
            const newLink = tagAmazonUrl(p.link, targetTag);
            if (newLink !== p.link) {
              return { ...p, link: newLink };
            }
          }
          return p;
        });

        return new Response(JSON.stringify(taggedProducts), {
          headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
    }

    // ── Public: store banners feed (no auth) ──────────────────────────────────
    if (url0.pathname === '/public/banners' && request.method === 'GET') {
      try {
        const { banners } = await getBannersFile(env);
        const activeBanners = banners.filter(b => b.active !== false).map(b => {
          if ((!b.colors || !b.colors.length) && b.background) {
            const hexes = b.background.match(/#[0-9a-fA-F]{3,8}/g);
            if (hexes && hexes.length) return { ...b, colors: hexes };
          }
          return b;
        });
        return new Response(JSON.stringify({ success: true, banners: activeBanners }), {
          headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message, banners: [] }), {
          status: 502,
          headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }
    }

    // ── Public: home banners feed (no auth) ───────────────────────────────────
    if (url0.pathname === '/public/home-banners' && request.method === 'GET') {
      try {
        const { showDefaultAnimatedBanner, banners } = await getHomeBannersFile(env);
        const activeBanners = banners.filter(b => b.active !== false).map(b => {
          if ((!b.colors || !b.colors.length) && b.background) {
            const hexes = b.background.match(/#[0-9a-fA-F]{3,8}/g);
            if (hexes && hexes.length) return { ...b, colors: hexes };
          }
          return b;
        });
        return new Response(JSON.stringify({
          success: true,
          showDefaultAnimatedBanner,
          banners: activeBanners
        }), {
          headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message, showDefaultAnimatedBanner: true, banners: [] }), {
          status: 502,
          headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }
    }

    // ── Public: Hubble Gift Cards feed (no auth, edge-cached 30 min, 0 KV writes) ──
    if (url0.pathname === '/public/gift-cards' && request.method === 'GET') {
      try {
        const cache = caches.default;
        const cacheKey = new Request(`${url0.origin}/public/gift-cards`, { method: 'GET' });
        const cached = await cache.match(cacheKey);
        if (cached) return cached;

        const all = [];
        const seen = new Set();
        for (let pageNo = 1; pageNo <= 8; pageNo++) {
          const apiUrl = `https://api.myhubble.money/v3/store/products/search?q=&limit=100&pageNo=${pageNo}`;
          const res = await fetchWithTimeout(apiUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Accept': 'application/json',
              'Origin': 'https://offers.myhubble.money',
              'Referer': 'https://offers.myhubble.money/',
            },
          }, 8000);
          if (!res.ok) break;
          const data = await res.json().catch(() => null);
          const products = data?.data?.[0]?.products || [];
          for (const p of products) {
            const vp = p?.voucherProduct;
            if (!p?.brandKey || !vp || vp.status !== 'ACTIVE') continue;
            if (seen.has(p.brandKey)) continue;
            seen.add(p.brandKey);
            all.push({
              id: p.id || p.brandKey,
              brandKey: p.brandKey,
              title: String(vp.title || '').trim(),
              discount: Number(vp.discountPercentage) || 0,
              image: vp.iconImageUrl || vp.logoUrl || vp.sqLogoUrl || '',
              logo: vp.logoUrl || vp.sqLogoUrl || vp.plainLogoUrl || '',
              bg: vp.cardBackgroundColor || '#1a1a2e',
              category: p.category || '',
              tags: Array.isArray(p.displayTags) ? p.displayTags : [],
              url: `https://offers.myhubble.money/buy-gift-card/${encodeURIComponent(p.brandKey)}`,
            });
          }
          if (!data?.nextCursor || products.length === 0) break;
        }

        const resp = new Response(JSON.stringify({
          success: true,
          count: all.length,
          updatedAt: new Date().toISOString(),
          giftCards: all,
        }), {
          headers: {
            ...CORS,
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=1800',
          },
        });
        if (all.length > 0) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
        return resp;
      } catch (e) {
        return new Response(JSON.stringify({ success: false, error: e.message, giftCards: [] }), {
          status: 502,
          headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }
    }

    // ── Public CueLinks Offers endpoint for Mobile App ─────────────────────────
    if (url0.pathname === '/public/offers' && request.method === 'GET') {
      const apiKey = (env.CUELINKS_API_KEY || '').trim();
      if (!apiKey) {
        return new Response(JSON.stringify({ error: 'CUELINKS_API_KEY not configured', offers: [] }), {
          status: 500,
          headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }
      const q = url0.searchParams.get('q') || '';
      const campaignId = url0.searchParams.get('campaign_id') || '';
      const rawPerPage = parseInt(url0.searchParams.get('per_page') || '50', 10) || 50;
      const perPage = String(Math.min(Math.max(rawPerPage, 1), 50));
      const page = url0.searchParams.get('page') || '1';
      const type = (url0.searchParams.get('type') || '').toLowerCase();

      try {
        const params = new URLSearchParams({ per_page: perPage, page });
        if (q) params.set('q', q);
        if (campaignId) params.set('campaign_id', campaignId);

        const res = await fetchWithTimeout(
          `https://developers.cuelinks.com/pub_api/v3/offers?${params.toString()}`,
          { headers: { 'Authorization': `Token ${apiKey}` } },
          10000
        );
        const body = await res.json().catch(() => ({}));
        let rawData = (body && Array.isArray(body.data)) ? body.data : [];
        const rupeeRegex = /(?:₹|\b(?:rs\s*\.?|rupees?|inr)\b)/i;

        const filtered = rawData.filter(o => {
          if (!o) return false;
          const text = [o.title, o.description, o.terms, o.currency].filter(Boolean).join(' ');
          if (/\$|€|£|\busd\b|\beur\b|\bgbp\b/i.test(text)) return false;
          if (o.currency && !/^(?:inr|₹|rs\.?)$/i.test(String(o.currency).trim())) {
            if (/^(?:usd|\$|eur|€|gbp|£|cad|aud)$/i.test(String(o.currency).trim())) return false;
          }
          const isCoupon = (o.offer_type && String(o.offer_type).toLowerCase() === 'coupon') || Boolean(o.coupon_code && String(o.coupon_code).trim());
          if (isCoupon) {
            return type === 'deal' ? false : true;
          }
          if (type === 'coupon') return false;
          if (rupeeRegex.test(text)) return true;
          if (o.currency && /^(?:inr|₹|rs\.?)$/i.test(String(o.currency).trim())) return true;
          return false;
        });

        const mapped = filtered.map(o => {
          const isCoupon = (o.offer_type && String(o.offer_type).toLowerCase() === 'coupon') || Boolean(o.coupon_code && String(o.coupon_code).trim());
          return {
            id: o.id ? String(o.id) : '',
            title: o.title || '',
            description: o.description || '',
            campaign_name: o.campaign_name || o.campaign?.name || 'Partner Store',
            campaign_id: o.campaign_id ? String(o.campaign_id) : '',
            offer_type: isCoupon ? 'coupon' : 'deal',
            coupon_code: (o.coupon_code || '').trim(),
            original_price: o.original_price || null,
            discount_price: o.discount_price || null,
            percent_off: o.percent_off ? String(o.percent_off) : null,
            start_date: o.start_date || null,
            end_date: o.end_date || null,
            tracking_url: o.tracking_url || o.url || '',
            image_url: o.image_url || o.campaign_image || '',
            terms: o.terms || null,
            status: o.status || 'active',
          };
        });

        return new Response(JSON.stringify({
          success: true,
          offers: mapped,
          meta: body.meta || { page: Number(page), total_pages: 1, total_count: mapped.length },
        }), {
          headers: {
            ...CORS,
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=180',
          },
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message, offers: [] }), {
          status: 502,
          headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }
    }

    // ── Telegram webhook (public — Telegram doesn't send admin password) ────────
    if (url0.pathname === '/telegram-webhook' && request.method === 'POST') {
      return handleTelegramWebhook(request, env);
    }

    // ── External cron ping ───
    if (url0.pathname === '/cron-post-deals' && request.method === 'GET') {
      if (!env.CRON_SECRET) return json({ error: 'Unauthorized', reason: 'secret_not_set' }, 401);
      if (url0.searchParams.get('key') !== env.CRON_SECRET) return json({ error: 'Unauthorized', reason: 'key_mismatch' }, 401);
      const istHour = new Date(Date.now() + 5.5 * 60 * 60 * 1000).getUTCHours();
      if (istHour >= 2 && istHour < 7) {
        return json({ ok: true, skipped: 'sleep_hours_2am_7am_ist' });
      }
      try {
        await postNewDealsToTelegramLocked(env);
        if (ctx?.waitUntil) {
          ctx.waitUntil(cronSyncAndPublishNonAmazonDeals(env).catch(e => console.error('Non-Amazon sync error:', e.message)));
          ctx.waitUntil(runDealScrapersLocked(env).catch(e => console.error('Deal scrapers cron error:', e.message)));
        }
        return json({ ok: true });
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    // ── /post-ajio-curated (trigger 1 deal from curated 4★+ collection) ──────
    if (url0.pathname === '/post-ajio-curated' && (request.method === 'GET' || request.method === 'POST')) {
      try {
        const isForce = url0.searchParams.get('force') !== 'false';
        const res = await syncAndPostAjioCuratedDeal(env, { force: isForce });
        return json(res);
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    // ── /trigger-sync-sample (sync new deals from all scrapers) ──
    if (url0.pathname === '/trigger-sync-sample' && request.method === 'GET') {
      try {
        const limit = parseInt(url0.searchParams.get('limit') || '5', 10);
        console.log(`trigger-sync-sample: syncing DealsPing with limit ${limit}...`);
        const dp = await scrapeAndSyncDealsPing(env, limit);
        console.log(`trigger-sync-sample: syncing IndiaFreeStuff with limit ${limit}...`);
        const ifs = await scrapeAndSyncIndiaFreeStuff(env, limit);
        console.log(`trigger-sync-sample: syncing DealOfTheDayIndia with limit ${limit}...`);
        const dotd = await scrapeAndSyncDealOfTheDayIndia(env, limit);
        console.log(`trigger-sync-sample: syncing OfferTag with limit ${limit}...`);
        const ot = await scrapeAndSyncOfferTag(env, limit);
        console.log(`trigger-sync-sample: syncing FreeKaaMaal with limit ${limit}...`);
        const fkm = await scrapeAndSyncFreeKaaMaal(env, limit);
        console.log(`trigger-sync-sample: syncing DealsAndDeals with limit ${limit}...`);
        const dnd = await scrapeAndSyncDealsAndDeals(env, limit);
        console.log(`trigger-sync-sample: syncing DealPrix with limit ${limit}...`);
        const dpx = await scrapeAndSyncDealPrix(env, limit);
        return json({ success: true, dealsping: dp, indiafreestuff: ifs, dealoftheday: dotd, offertag: ot, freekaamaal: fkm, dealsanddeals: dnd, dealprix: dpx });
      } catch (e) {
        console.error('trigger-sync-sample error:', e.message);
        return json({ success: false, error: e.message }, 500);
      }
    }

    // Allow deal-forwarder-bot to check and claim posted marks without admin password
    if (url0.pathname === '/tg-posted/claim' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const items = body.items || [];
      if (!Array.isArray(items) || !items.length) return json({ error: 'items array required' }, 400);

      let r = { fresh: [] };
      try {
        r = await pendingApprovalsDO(env, '/posted/claim', { items, force: true });
      } catch (e) {
        console.error('DO /posted/claim failed:', e.message);
      }

      try {
        const ids = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));
        const times = JSON.parse(await env.KV.get('tg_posted_times') || '{}');
        const now = Date.now();
        for (const item of items) {
          if (item.id) { ids.add(item.id); times[item.id] = now; }
          if (item.asin) { ids.add(item.asin.toUpperCase()); times[item.asin.toUpperCase()] = now; }
          if (item.pid) { ids.add(item.pid); times[item.pid] = now; }
        }
        await env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids).slice(-20000)));
        await env.KV.put('tg_posted_times', JSON.stringify(times));
      } catch (e) {
        console.error('KV mirror update failed:', e.message);
      }

      return json({ success: true, claimed: r.fresh });
    }

    if (url0.pathname === '/tg-posted/check' && request.method === 'POST') {
      const { keys } = await request.json().catch(() => ({}));
      if (!Array.isArray(keys)) return json({ error: 'keys must be an array' }, 400);
      const r = await pendingApprovalsDO(env, '/posted/check', { keys: keys.slice(0, 4000) });
      return json({ posted: r.posted });
    }

    if (url0.pathname === '/tg-posted/unclaim' && request.method === 'POST') {
      const { keys } = await request.json().catch(() => ({}));
      if (!Array.isArray(keys) || !keys.length) return json({ error: 'keys must be a non-empty array' }, 400);
      try {
        await pendingApprovalsDO(env, '/posted/clear', { keys });
      } catch (e) {
        console.error('DO /posted/clear failed:', e.message);
      }
      try {
        const ids = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));
        let timesMap = {};
        try { timesMap = JSON.parse(await env.KV.get('tg_posted_times') || '{}'); } catch {}
        let changedIds = false;
        let changedTimes = false;
        for (const k of keys) {
          if (ids.delete(k)) changedIds = true;
          if (timesMap[k]) { delete timesMap[k]; changedTimes = true; }
        }
        if (changedIds) await env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids)));
        if (changedTimes) await env.KV.put('tg_posted_times', JSON.stringify(timesMap));
      } catch (e) {
        console.error('KV mirror unclaim failed:', e.message);
      }
      return json({ ok: true, cleared: keys.length });
    }

    // ── Public: static assets (dashboard HTML, smart opener HTML, service worker) ───────────
    if ((url0.pathname === '/open' || url0.pathname === '/open.html' || url0.pathname === '/go' || url0.pathname === '/go.html') && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : openHtml, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=UTF-8',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }

    if ((url0.pathname === '/' || url0.pathname === '/index.html') && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : indexHtml, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=UTF-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
          'Pragma': 'no-cache',
          'Expires': '0',
        },
      });
    }

    if (url0.pathname === '/sw.js' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : SW_JS, {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=UTF-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
        },
      });
    }

    // ── /convert-cuelink (public affiliate URL generator for forwarder bots and integrations) ──
    if (url0.pathname === '/convert-cuelink' && (request.method === 'POST' || request.method === 'GET')) {
      let targetUrl = '';
      if (request.method === 'GET') {
        targetUrl = url0.searchParams.get('url') || '';
      } else {
        const b = await request.json().catch(() => ({}));
        targetUrl = b.url || '';
      }
      if (!targetUrl) return json({ error: 'Missing url parameter' }, 400);
      try {
        const cleanForCue = await resolveCanonicalProductUrl(targetUrl);
        const cueLink = await shortenWithCueLinks(cleanForCue || targetUrl, env);
        if (cueLink) {
          return json({ success: true, link: cueLink });
        }
      } catch (e) {
        console.error('convert-cuelink failed:', e.message);
      }
      const pubId = env.CUELINKS_PUB_ID || '268568';
      const fallbackLink = `https://linksredirect.com/?pub_id=${pubId}&subid=dealbuster&url=${encodeURIComponent(targetUrl)}`;
      return json({ success: true, link: fallbackLink, fallback: true });
    }

    const password = request.headers.get('X-Admin-Password');
    if (password !== env.ADMIN_PASSWORD) return json({ error: 'Unauthorized' }, 401);

    const url = new URL(request.url);

    try {
      if (url.pathname === '/ping' && request.method === 'GET') return json({ ok: true });

      // ── POST /setup-telegram-webhook ─────────────────────────────────────────
      if (url.pathname === '/setup-telegram-webhook' && request.method === 'POST') {
        const token = env.TELEGRAM_BOT_TOKEN;
        if (!token) return json({ error: 'TELEGRAM_BOT_TOKEN not set' }, 500);
        const workerUrl = `${url.origin}/telegram-webhook`;
        const r = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: workerUrl, allowed_updates: ['message', 'callback_query'] }),
        });
        const data = await r.json();
        return json({ success: data.ok, webhook_url: workerUrl, telegram_response: data });
      }

      // ── /fetchtitle ──────────────────────────────────────────────────────────
      if (url.pathname === '/fetchtitle' && request.method === 'GET') {
        let asin = url.searchParams.get('asin');
        const shortUrl = url.searchParams.get('url');
        const converter = (url.searchParams.get('converter') || '').toLowerCase();
        if (!asin && !shortUrl) return json({ error: 'Missing asin or url' }, 400);
        try {
          let html = '';
          let finalUrl = shortUrl || (asin ? `https://www.amazon.in/dp/${asin}` : '');
          if (shortUrl) {
            const isNonAmazonShort = /flipkart|myntra|ajio|shopsy|meesho|nykaa|tatacliq|fktr\.in|fkrt\.co|ekaro|myntr|ajiio|linkredirect|linksredirect/i.test(shortUrl);
            if (isNonAmazonShort) {
              finalUrl = await resolveCanonicalProductUrl(shortUrl);
            } else {
              try {
                const redir = await fetchWithTimeout(shortUrl, { redirect: 'follow', headers: AMZ_HEADERS });
                finalUrl = redir.url;
                const asinM = finalUrl.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)
                           || (shortUrl && shortUrl.match(/link\.amazon\/([A-Z0-9]{10})/i));
                if (asinM) { asin = asinM[1]; html = await redir.text(); }
              } catch (e) {
                // Redirect follow failed, treat the link as is
              }
            }
          }

          const isAmazon = finalUrl.includes('amazon.in') || finalUrl.includes('amzn.to') || finalUrl.includes('amazon.com') || finalUrl.includes('link.amazon') || (shortUrl && shortUrl.includes('link.amazon')) || (asin && !shortUrl);

          if (!isAmazon) {
            finalUrl = await resolveCanonicalProductUrl(finalUrl || shortUrl);
            let scrapeUrl = finalUrl;

            let ekaroLink = null;
            let cuelink = null;

            if (converter === 'cuelinks') {
              try {
                cuelink = await shortenWithCueLinks(finalUrl, env);
              } catch (e) {
                console.error('CueLinks link conversion failed in /fetchtitle:', e.message);
              }
            }

            if (!cuelink || converter === 'earnkaro') {
              try {
                ekaroLink = await convertNonAmazonAffiliateLink(finalUrl, env);
              } catch (e) {
                console.error('ExtraPe/EarnKaro link conversion failed in /fetchtitle:', e.message);
              }
            }

            // Fetch via proxy (since Flipkart/Myntra/Ajio block standard CF fetch requests)
            let resp = null;
            try {
              resp = await fetchWithProxy(scrapeUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' } }, 15000, env);
            } catch (e) {
              console.error('Proxy fetch exception:', e.message);
            }

            if (!resp || !resp.ok) {
              const convertedLink = (converter === 'cuelinks' ? (cuelink || ekaroLink) : (ekaroLink || cuelink));
              if (convertedLink) {
                return json({
                  title: '',
                  price: null,
                  mrp: null,
                  image: '',
                  category: '',
                  highlights: [],
                  link: convertedLink,
                  ekaroLink: convertedLink,
                  asin: '',
                  fetchWarning: `Proxy fetch returned HTTP ${resp ? resp.status : 'timeout/error'}. Affiliate link converted successfully (${converter === 'cuelinks' && cuelink ? 'CueLinks' : 'EarnKaro'}) — please enter product details and upload image manually.`
                });
              }
              return json({ error: `Proxy fetch failed for external link (HTTP ${resp ? resp.status : 'unknown'})` }, 502);
            }
            html = await resp.text();
            
            let title = '';
            let price = null;
            let mrp = null;
            let image = '';
            let category = '';
            let highlights = [];

            // Parse structured JSON-LD data
            const regex = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
            let match;
            let dataObjFound = null;
            while ((match = regex.exec(html)) !== null) {
              try {
                const data = JSON.parse(match[1].trim());
                const items = Array.isArray(data) ? data : (data['@graph'] ? data['@graph'] : [data]);
                for (const item of items) {
                  if (item && (item['@type'] === 'Product' || item['@type']?.includes?.('Product'))) {
                    dataObjFound = item;
                    if (item.name && !title) title = item.name.trim();
                    if (item.image && !image) {
                      image = Array.isArray(item.image) ? item.image[0] : item.image;
                      if (typeof image === 'object' && image.url) image = image.url;
                    }
                    const offers = Array.isArray(item.offers) ? item.offers[0] : item.offers;
                    if (offers) {
                      const p = parsePrice(offers.price || offers.lowPrice);
                      if (p && p > 0) price = p;
                      const m = parsePrice(offers.highPrice || offers.priceSpecification?.price);
                      if (m && m > 0) mrp = m;
                    }
                    if (item.category && !category) {
                      category = typeof item.category === 'string' ? item.category : item.category.name || '';
                    }
                  }
                }
              } catch (e) {
                // ignore json parse errors
              }
            }

            // Fallback parsing if JSON-LD is missing or incomplete
            if (!title) {
              const tM = html.match(/<title>([^|<]+)/i);
              if (tM) title = tM[1].trim();
            }
            title = title.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&apos;/g,"'").split('|')[0].trim();
            title = title.replace(/\s*-\s*Buy\s+.*$/i, '').trim();
            if (title.length > 70) title = title.slice(0, 70).replace(/\s+\S*$/, '').trim();

            if (!image) {
              const ogImgM = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i)
                || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
              if (ogImgM) image = ogImgM[1].trim();
            }

            if (image && (image.includes('ckassets.com') || image.includes('store_logo') || image.includes('ogimage/flipkart-direct'))) {
              image = '';
            }
            if (title && (title.includes('Flipkart Direct') || title.includes('Growth Segment') || title.includes('visitretailer'))) {
              title = '';
            }

            // 2. Structured script variables (Flipkart, Myntra, Ajio, Shopsy, Meesho)
            if (!price) {
              const pPatterns = [
                /"(?:finalPrice|specialPrice|fsp|sellingPrice|discountedPrice|discounted_price|selling_price|special_price)"\s*:\s*([1-9]\d*)/i,
                /"(?:lp|fkfp|fktp|fkap)"\s*:\s*([1-9]\d*(?:\.\d+)?)/i,
                /"price"\s*:\s*([1-9]\d*(?:\.\d+)?)/i
              ];
              for (const pat of pPatterns) {
                const m = html.match(pat);
                if (m && parsePrice(m[1]) > 0) {
                  price = parsePrice(m[1]);
                  break;
                }
              }
            }

            // 3. MRP extraction patterns
            if (!mrp) {
              const mrpPatterns = [
                /"(?:mrp|originalPrice|crossedPrice|strikePrice|listingPrice|original_price)"\s*:\s*([1-9]\d*(?:\.\d+)?)/i,
                /(?:MRP|M\.R\.P\.?)\s*[:₹\s]+([1-9][\d,]*(?:\.\d+)?)/i,
                /for\s+Rs\.?\s*([1-9][\d,]*(?:\.\d+)?)\s+from\s+Flipkart/i,
                /Buy [^<]{5,100} for Rs\.?\s*([1-9][\d,]*(?:\.\d+)?)/i,
                /<(?:s|strike|del)[^>]*>₹?\s*([1-9][\d,]*)<\/(?:s|strike|del)>/i,
                /style=["'][^"']*line-through[^"']*["'][^>]*>₹?\s*([1-9][\d,]*)/i,
                /class=["'][^"']*(?:line-through|strike|strike-price|mrp)[^"']*["'][^>]*>₹?\s*([1-9][\d,]*)/i
              ];
              for (const pat of mrpPatterns) {
                const m = html.match(pat);
                if (m && parsePrice(m[1]) > 0) {
                  mrp = parsePrice(m[1]);
                  break;
                }
              }
            }

            // 4. Discount percentage check (e.g. "↓47%" or "47% off")
            let discountPct = null;
            const discM = html.match(/(?:↓|save\s+)?(\d{1,2})%\s*(?:off)?/i);
            if (discM) {
              const dVal = parseInt(discM[1], 10);
              if (dVal >= 5 && dVal <= 95) discountPct = dVal;
            }

            // 5. OpenGraph or meta tags
            if (!price) {
              const ogPriceM = html.match(/<meta[^>]+(?:property|name)=["'](?:product:price:amount|og:price:amount)["'][^>]+content=["']([^"']+)["']/i);
              if (ogPriceM && parsePrice(ogPriceM[1]) > 0) price = parsePrice(ogPriceM[1]);
            }

            // 6. Generic price regex for React Native Web / Flipkart price text elements
            if (!price) {
              const pMatches = [...html.matchAll(/(?:font=["'][^"']*["']|class=["'][^"']*["'])[^>]*>₹\s*([1-9][\d,]*)/gi)];
              for (const pm of pMatches) {
                const val = parsePrice(pm[1]);
                if (val && val !== mrp && val >= 50) {
                  price = val;
                  break;
                }
              }
            }

            // 7. Fallback DOM Rupee Candidates & Cross-validation
            const rupeeRegex = /₹\s*([1-9][\d,]*)/g;
            let rMatch;
            const rupeeCandidates = [];
            while ((rMatch = rupeeRegex.exec(html)) !== null) {
              const val = parsePrice(rMatch[1]);
              if (val && val >= 50) {
                rupeeCandidates.push(val);
              }
            }

            // If price is missing OR price equals mrp (which means deal price wasn't found separately)
            if (!price || (mrp && price >= mrp)) {
              if (mrp && rupeeCandidates.length > 0) {
                const lowerCandidates = rupeeCandidates.filter(c => c < mrp);
                if (lowerCandidates.length > 0) {
                  if (discountPct) {
                    const expectedPrice = mrp * (1 - discountPct / 100);
                    lowerCandidates.sort((a, b) => Math.abs(a - expectedPrice) - Math.abs(b - expectedPrice));
                  }
                  price = lowerCandidates[0];
                }
              }

              // If still no lower candidate, but discount percentage is known, calculate it
              if ((!price || (mrp && price >= mrp)) && mrp && discountPct) {
                price = Math.round(mrp * (1 - discountPct / 100));
              }
            }
            
            // Extract highlights if available
            if (dataObjFound?.description && typeof dataObjFound.description === 'string') {
              const desc = dataObjFound.description.replace(/<[^>]+>/g, '').trim();
              if (desc.length > 15 && desc.length < 500) {
                const parts = desc.split(/(?:\r?\n|•|\. )+/).map(p => p.trim()).filter(p => p.length >= 10 && p.length <= 150);
                if (parts.length > 0) highlights.push(...parts.slice(0, 4));
                else highlights.push(desc.slice(0, 150));
              }
            }
            if (!highlights.length) {
              const metaDescM = html.match(/<meta[^>]+(?:name|property)=["'](?:og:description|description)["'][^>]+content=["']([^"']+)["']/i)
                || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["'](?:og:description|description)["']/i);
              if (metaDescM && metaDescM[1]) {
                const cleanDesc = metaDescM[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();
                if (cleanDesc.length > 15 && cleanDesc.length < 300) {
                  highlights.push(cleanDesc);
                }
              }
            }

            if (category) {
              const catLower = category.toLowerCase();
              if (/electronic|mobile|phone|laptop|computer|camera|headphone|speaker|tv|tablet|watch|smart/.test(catLower)) category = 'Electronics';
              else if (/cloth|fashion|shoe|shirt|dress|jeans|apparel|wear|bag|wallet/.test(catLower)) category = 'Fashion';
              else if (/kitchen|home|furniture|decor|bed|bath|garden|tool|appliance/.test(catLower)) category = 'Home';
              else if (/beauty|skin|hair|makeup|cosmetic|perfume|grooming|face|lip/.test(catLower)) category = 'Beauty';
              else if (/health|medicine|supplement|vitamin|protein|fitness|sport|yoga|gym|ayurved|toothpaste|oral/.test(catLower)) category = 'Health';
              else category = '';
            }
            if (!category && title) {
              const tLower = title.toLowerCase();
              if (/electronic|mobile|phone|laptop|computer|camera|headphone|speaker|tv|tablet|watch|smart/.test(tLower)) category = 'Electronics';
              else if (/cloth|fashion|shoe|shirt|dress|jeans|apparel|wear|bag|wallet/.test(tLower)) category = 'Fashion';
              else if (/kitchen|home|furniture|decor|bed|bath|garden|tool|appliance/.test(tLower)) category = 'Home';
              else if (/beauty|skin|hair|makeup|cosmetic|perfume|grooming|face|lip/.test(tLower)) category = 'Beauty';
              else if (/health|medicine|supplement|vitamin|protein|fitness|sport|yoga|gym|ayurved|toothpaste|oral/.test(tLower)) category = 'Health';
            }

            // Extract rating and reviewCount from non-Amazon page HTML
            let rating = null;
            let reviewCount = null;
            const schemaRegex2 = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
            let match2;
            while ((match2 = schemaRegex2.exec(html)) !== null) {
              try {
                const data2 = JSON.parse(match2[1].trim());
                const items2 = Array.isArray(data2) ? data2 : [data2];
                for (const item of items2) {
                  if (item.aggregateRating) {
                    rating = parseFloat(item.aggregateRating.ratingValue);
                    reviewCount = parseInt(item.aggregateRating.reviewCount || item.aggregateRating.ratingCount, 10);
                    break;
                  }
                }
              } catch (e) {}
            }
            if (!rating) {
              const rM = html.match(/"ratingValue"\s*:\s*"?(\d(?:\.\d)?)"?/i) || html.match(/(\d\.\d)\s*★/i) || html.match(/class="[^"]*(?:_3LWZlK|XqP1W8)[^"]*"[^>]*>(\d\.\d)/i);
              if (rM) rating = parseFloat(rM[1]);
            }
            if (!reviewCount) {
              const rvM = html.match(/"ratingCount"\s*:\s*"?([\d,]+)"?/i) || html.match(/based on ([\d,]+) ratings/i);
              if (rvM) reviewCount = parseInt(rvM[1].replace(/,/g, ''), 10);
            }

            if (rating != null && rating < 3.6) {
              return json({ error: `Product rating is too low (${rating} stars, minimum requirement is 3.6 stars)` }, 400);
            }

            let parsedPrice = price ? parsePrice(price.toString()) : null;
            let parsedMrp = mrp ? parsePrice(mrp.toString()) : null;

            // If price > mrp, swap them
            if (parsedPrice && parsedMrp && parsedPrice > parsedMrp) {
              const tmp = parsedPrice;
              parsedPrice = parsedMrp;
              parsedMrp = tmp;
            }

            // If price and mrp are equal, and there's a discount, calculate deal price
            if (parsedPrice && parsedMrp && parsedPrice === parsedMrp && discountPct) {
              parsedPrice = Math.round(parsedMrp * (1 - discountPct / 100));
            }

            // Affiliate link generation via EarnKaro or CueLinks
            const pubId = env.CUELINKS_PUB_ID || '268568';
            const fallbackCue = `https://linksredirect.com/?pub_id=${pubId}&subid=dealbuster&url=${encodeURIComponent(finalUrl)}`;
            const finalCue = cuelink || fallbackCue;
            let affiliateUrl = '';
            if (converter === 'earnkaro' && ekaroLink) {
              affiliateUrl = ekaroLink;
            } else {
              affiliateUrl = finalCue;
            }

            return json({
              title,
              price: parsedPrice,
              mrp: parsedMrp,
              image,
              category,
              link: affiliateUrl,
              ekaroLink: ekaroLink || null,
              asin: "",
              rating,
              reviewCount,
              highlights: highlights.length ? highlights : []
            });
          }

          const isCaptcha = html && (html.includes('captcha') || html.includes('Robot Check'));
          const hasTitle = html && (html.includes('id="productTitle"') || html.includes('<title>'));
          if ((!html || isCaptcha || !hasTitle) && asin) {
            const r = await fetchWithTimeout(`https://www.amazon.in/dp/${asin}?th=1&psc=1`, { headers: AMZ_HEADERS });
            html = await r.text();
          }
          let title = '';
          const m = html.match(/id="productTitle"[^>]*>\s*([\s\S]*?)\s*<\/span>/);
          if (m) title = m[1].replace(/\s+/g,' ').trim();
          else { const t = html.match(/<title>([^|<]+)/); if (t) title = t[1].trim(); }
          title = title.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&apos;/g,"'").split('|')[0].trim();
          if (title.length > 70) title = title.slice(0,70).replace(/\s+\S*$/,'').trim();

          function extractOffscreen(scope) {
            const re = /<span[^>]*class="a-offscreen"[^>]*>(₹\s*[\d,]+\.?\d*)<\/span>/gi;
            let m2;
            while ((m2 = re.exec(scope)) !== null) {
              const val = parsePrice(m2[1]);
              const after = scope.slice(re.lastIndex, re.lastIndex + 80);
              if (/\/\s*\d/.test(after) || /\/\s*(?:ml|g|kg|count|item|unit|ltr)/i.test(after) || after.includes('priceperunit')) continue;
              return val;
            }
            return null;
          }

          const priceSectionM = html.match(/id="corePriceDisplay_desktop_feature_div"([\s\S]{0,6000})/);
          const apexSectionM  = html.match(/id="apex_desktop_newAccordionRow"([\s\S]{0,6000})/);
          const priceSection  = (priceSectionM?.[1]||'') + (apexSectionM?.[1]||'');
          let price = null, mrp = null;
          if (priceSection) { const wM = priceSection.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i); if(wM) price = parsePrice(wM[1]); }
          if (!price) { const wM = html.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i); if(wM) price = parsePrice(wM[1]); }
          const reSpan = /<span[^>]*class="([^"]*a-price[^"]*)"[^>]*>\s*<span[^>]*class="a-offscreen"[^>]*>(₹\s*[\d,]+\.?\d*)<\/span>/gi;
          let pM2;
          const scope = priceSection || html;
          while ((pM2 = reSpan.exec(scope)) !== null) {
            const classes = pM2[1], val = parsePrice(pM2[2]);
            if (val) {
              const after = scope.slice(reSpan.lastIndex, reSpan.lastIndex+80);
              if (/\/\s*\d/.test(after)||/\/\s*(?:ml|g|kg|count|item|unit|ltr)/i.test(after)||after.includes('priceperunit')||classes.includes('priceperunit')) continue;
              if (classes.includes('a-text-price')) { if(!mrp) mrp = val; } else { if(!price) price = val; }
            }
          }
          if (!price) { for (const re of [/priceToPay[\s\S]{0,400}?<span[^>]*class="a-offscreen"[^>]*>(₹\s*[\d,]+\.?\d*)<\/span>/i,/id="priceblock_ourprice"[^>]*>(₹\s*[\d,]+\.?\d*)/i,/"priceAmount"\s*:\s*([\d.]+)/i]) { const mm = scope.match(re); if(mm){price=parsePrice(mm[1]);if(price)break;} } }
          if (!price && priceSection) price = extractOffscreen(priceSection);
          if (!mrp) { const mm = scope.match(/M\.R\.P\.?[^₹\n]{0,30}₹\s*([\d,]+\.?\d*)/i); if(mm) mrp=parsePrice(mm[1]); }
          if (!mrp) { const mm = html.match(/class="[^"]*a-text-price[^"]*"[^>]*>[\s\S]{0,300}?₹\s*([\d,]+\.?\d*)/i); if(mm) mrp=parsePrice(mm[1]); }
          if (!mrp) { for (const mm of (priceSection||html).matchAll(/<span[^>]*class="[^"]*a-text-price[^"]*"[^>]*>([\s\S]{0,300}?)<\/span>\s*<\/span>/g)) { const inner=mm[1]; if(inner.includes('priceperunit'))continue; const v=parsePrice(inner.match(/₹\s*([\d,]+\.?\d*)/)?.[1]); if(v){mrp=v;break;} } }
          if (price && !mrp) mrp = price;

          const highlights = [];
          function extractBullets(sc) {
            for (const mm of sc.matchAll(/class="a-list-item"[^>]*>([\s\S]*?)<\/span>/g)) {
              const t2 = mm[1].replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim().replace(/&amp;/g,'&').replace(/&#39;/g,"'");
              if (t2.length>20 && t2.split(/\s+/).length>=3 && t2.length<300 && !t2.toLowerCase().startsWith('make sure') && !t2.toLowerCase().startsWith('click') && !/^[\s\W]+$/.test(t2)) { highlights.push(t2); }
              if (highlights.length>=5) break;
            }
          }
          const fbM = html.match(/id="feature-bullets"([\s\S]{0,6000})/); if(fbM) extractBullets(fbM[1]);
          if (!highlights.length) { const abM = html.match(/id="apex_desktop_feature_bullets[\w-]*"([\s\S]{0,6000})/); if(abM) extractBullets(abM[1]); }
          if (!highlights.length) { const ovM = html.match(/id="productOverview_feature_div"([\s\S]{0,4000})/); if(ovM) { for(const mm of ovM[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)){const cells=[...mm[1].matchAll(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/g)].map(c=>c[1].replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim()).filter(Boolean);if(cells.length>=2){highlights.push(`${cells[0]}: ${cells[1]}`);if(highlights.length>=5)break;}} } }

          let category = '';
          const bcM = html.match(/id="wayfinding-breadcrumbs_feature_div"([\s\S]{0,2000})/);
          const bc = bcM ? bcM[1].replace(/<[^>]+>/g,'').replace(/\s+/g,' ').toLowerCase() : title.toLowerCase();
          if (/electronic|mobile|phone|laptop|computer|camera|headphone|speaker|tv|tablet|watch|smart/.test(bc)) category='Electronics';
          else if (/cloth|fashion|shoe|shirt|dress|jeans|apparel|wear|bag|wallet/.test(bc)) category='Fashion';
          else if (/kitchen|home|furniture|decor|bed|bath|garden|tool|appliance/.test(bc)) category='Home';
          else if (/beauty|skin|hair|makeup|cosmetic|perfume|grooming|face|lip/.test(bc)) category='Beauty';
          else if (/health|medicine|supplement|vitamin|protein|fitness|sport|yoga|gym|ayurved|toothpaste|oral/.test(bc)) category='Health';

          let image = '';
          const imgTagM = html.match(/<img[^>]*id="(?:landingImage|imgBlkFront)"[^>]*>/i);
          if (imgTagM) {
            const tag = imgTagM[0];
            const dynM = tag.match(/data-a-dynamic-image="([^"]+)"/i); if(dynM){const urlM=dynM[1].match(/(https?:\/\/[^&"']+\.(?:jpg|png|jpeg|gif))/i);if(urlM)image=urlM[1];}
            if(!image){const hM=tag.match(/data-old-hires="([^"]+)"/i);if(hM)image=hM[1];}
            if(!image){const sM=tag.match(/src="([^"]+)"/i);if(sM&&!sM[1].includes('transparent-pixel')&&!sM[1].startsWith('data:'))image=sM[1];}
          }
          if(!image){const hM=html.match(/"hiRes"\s*:\s*"([^"]+)"/i);if(hM)image=hM[1];}
          if(!image){const lM=html.match(/"large"\s*:\s*"([^"]+)"/i);if(lM)image=lM[1];}
          if(image) image=image.replace(/&amp;/g,'&').replace(/&#39;/g,"'").replace(/&quot;/g,'"');

          function extractLowestPriceText(txt) {
            if (!txt) return null;
            const m = txt.match(/(Lowest\s+Price\s+(?:in\s+(?:the\s+year|\d+\s+days|30\s+days|7\s+days|90\s+days|365\s+days)|since\s+[A-Za-z0-9_]+|ever))/i);
            return m ? m[1].trim() : null;
          }

          const lowestPriceText = extractLowestPriceText(html);

          let couponText = null;
          const cLabelM = html.match(/(?:class=["'][^"']*couponLabelText[^"']*["']|id=["']couponText[^"']*["'])[^>]*>([^<]+)/i);
          if (cLabelM && cLabelM[1].trim()) {
            couponText = cLabelM[1].trim().replace(/\s+/g, ' ');
          } else {
            const cApplyM = html.match(/\b(Apply\s+(?:₹|Rs\.?\s*)?\d+(?:%|\s*₹)?\s+coupon)\b/i);
            if (cApplyM && cApplyM[1].trim()) {
              couponText = cApplyM[1].trim();
            } else {
              const cSaveM = html.match(/\b(Save\s+(?:₹|Rs\.?\s*)?\d+(?:%|\s*₹)?\s+(?:with|at\s+checkout\s+with)\s+coupon)\b/i);
              if (cSaveM && cSaveM[1].trim()) {
                couponText = cSaveM[1].trim();
              }
            }
          }

          if (title) return json({ title, price, mrp, highlights, category, asin, image, lowestPriceText, couponText });
          return json({ error: 'Title not found' }, 404);
        } catch (e) { return json({ error: e.message }, 502); }
      }


      // ── /convert-earnkaro ────────────────────────────────────────────────────
      if (url.pathname === '/convert-earnkaro' && (request.method === 'POST' || request.method === 'GET')) {
        let targetUrl = '';
        if (request.method === 'GET') {
          targetUrl = url.searchParams.get('url') || '';
        } else {
          const b = await request.json().catch(() => ({}));
          targetUrl = b.url || '';
        }
        if (!targetUrl) return json({ error: 'Missing url parameter' }, 400);

        try {
          const ekaroLink = await convertNonAmazonAffiliateLink(targetUrl, env);
          if (ekaroLink) {
            return json({ success: true, link: ekaroLink });
          }
        } catch (e) {
          console.error('convert-earnkaro failed:', e.message);
        }
        const pubId = env.CUELINKS_PUB_ID || '268568';
        const cleanForCue = await resolveCanonicalProductUrl(targetUrl);
        const fallbackLink = `https://linksredirect.com/?pub_id=${pubId}&subid=dealbuster&url=${encodeURIComponent(cleanForCue)}`;
        return json({ success: true, link: fallbackLink, fallback: true });
      }

      // ── /search ──────────────────────────────────────────────────────────────
      if (url.pathname === '/search' && request.method === 'GET') {
        const q = url.searchParams.get('q'); if (!q) return json({ error: 'Missing q' }, 400);
        return await handleSearch(q, env);
      }

      // ── /publish ─────────────────────────────────────────────────────────────
      if (url.pathname === '/publish' && request.method === 'POST') return await handlePublish(await request.json(), env);

      // ── POST /post-to-telegram (per-product button in the dashboard menu) ─────
      // An explicit admin tap is its own approval, so like the bot's Approve
      // button this goes straight to sendToChannels — still serialized and
      // deduped by the TgPoster DO. posted=0 means the DO skipped it as already
      // posted; the dashboard then offers a force re-post.
      if (url.pathname === '/post-to-telegram' && request.method === 'POST') {
        const { id, force } = await request.json();
        if (!id) return json({ error: 'Missing id' }, 400);
        const { products } = await getProductsFile(env);
        const product = products.find(p => p.id === id);
        if (!product) return json({ error: 'Product not found' }, 404);
        if (isZeroPrice(product)) return json({ error: 'Product has no price — refusing to post' }, 400);
        const posted = await sendToChannels([product], env, { force: !!force });
        return json({ success: true, posted, alreadyPosted: posted === 0 });
      }

      // ── POST /send-deal-push (Per-deal push notification to Android app) ─────
      if (url.pathname === '/send-deal-push' && request.method === 'POST') {
        const { id, title, body, product: clientProduct } = await request.json();
        if (!id && !clientProduct?.id) return json({ error: 'Missing deal id' }, 400);

        let product = clientProduct;
        if (!product || !product.id) {
          const { products } = await getProductsFile(env);
          product = products.find(p => p.id === id);
        }
        if (!product) return json({ error: 'Product not found' }, 404);

        const pushTitle = (title || '🏷️ Lowest Price Detected!').trim();
        const pushBody = (body || `${product.title || ''}${product.price ? ` - Now at ${product.price}` : ''}`).trim();

        const result = await sendDealPushNotification(product, pushTitle, pushBody, env);
        if (result.error) {
          return json({ error: result.error }, 502);
        }
        return json(result);
      }

      // ── /upload ──────────────────────────────────────────────────────────────
      if (url.pathname === '/upload' && request.method === 'POST') return await handleUpload(await request.json(), env);

      // ── /delete (image) ──────────────────────────────────────────────────────
      if (url.pathname === '/delete' && request.method === 'POST') {
        const { path } = await request.json(); if (!path) return json({ error: 'Missing path' }, 400);
        const ok = await deleteGithubFile(path, `Delete image: ${path}`, env);
        if (!ok) return json({ error: 'Delete failed or file not found' }, 502);
        return json({ success: true });
      }

      // ── GET /banners (admin: list all banners) ────────────────────────────────
      if (url.pathname === '/banners' && request.method === 'GET') {
        try {
          const { banners } = await getBannersFile(env);
          return json({ banners });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /banners (admin: create or update a banner) ──────────────────────
      if (url.pathname === '/banners' && request.method === 'POST') {
        try {
          const data = await request.json();
          const { banners, sha } = await getBannersFile(env);
          let updated;
          let oldImageToClean = null;
          if (data.id) {
            const idx = banners.findIndex(b => b.id === data.id);
            if (idx >= 0) {
              const oldBanner = banners[idx];
              if (oldBanner.imageUrl && data.imageUrl && oldBanner.imageUrl !== data.imageUrl) {
                let oldImg = oldBanner.imageUrl.trim().replace(/^\/+/, '');
                if (oldImg.startsWith('images/banners/') && !oldImg.includes('dealbuster_icon')) {
                  const usedElsewhere = banners.some(b => b.id !== data.id && (b.imageUrl || '').replace(/^\/+/, '') === oldImg);
                  if (!usedElsewhere) {
                    oldImageToClean = oldImg;
                  }
                }
              }
              banners[idx] = { ...banners[idx], ...data };
              updated = banners;
            } else {
              updated = [data, ...banners];
            }
          } else {
            const newBanner = {
              id: 'banner_' + Date.now(),
              store: data.store || 'myntra',
              storeName: data.storeName || (data.store ? data.store.charAt(0).toUpperCase() + data.store.slice(1) : 'Store'),
              badgeText: data.badgeText || '',
              lines: Array.isArray(data.lines) ? data.lines : [],
              imageUrl: data.imageUrl || '',
              link: data.link || '',
              active: data.active !== false,
              background: data.background || null,
              radialLight: data.radialLight || null,
              colors: Array.isArray(data.colors) ? data.colors : (data.background ? (data.background.match(/#[0-9a-fA-F]{3,8}/g) || []) : []),
              radialColor: data.radialColor || null,
              badgeBg: data.badgeBg || null,
              badgeTextColor: data.badgeTextColor || null,
              order: banners.length,
              createdAt: new Date().toISOString(),
            };
            updated = [newBanner, ...banners];
          }
          await saveBannersFile(updated, sha, `Update store banners (${data.id ? 'edit ' + data.id : 'add new'})`, env);
          if (oldImageToClean) {
            await deleteGithubFile(oldImageToClean, `Delete replaced banner image: ${oldImageToClean}`, env);
          }
          return json({ success: true, banners: updated });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /banners/reorder (admin: save new order of banners) ───────────────
      if (url.pathname === '/banners/reorder' && request.method === 'POST') {
        try {
          const { banners: newBanners } = await request.json();
          const { sha } = await getBannersFile(env);
          await saveBannersFile(newBanners, sha, `Reorder store banners`, env);
          return json({ success: true, banners: newBanners });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── DELETE /banners/:id (admin: delete a banner and its uploaded image) ────
      const delBannerMatch = url.pathname.match(/^\/banners\/([^/]+)$/);
      if (delBannerMatch && request.method === 'DELETE') {
        try {
          const bannerId = delBannerMatch[1];
          const { banners, sha } = await getBannersFile(env);
          const target = banners.find(b => b.id === bannerId);
          const filtered = banners.filter(b => b.id !== bannerId);
          await saveBannersFile(filtered, sha, `Delete store banner ${bannerId}`, env);

          // Auto-delete image from GitHub if stored in images/banners/ and not used by any other banner
          if (target && target.imageUrl) {
            let imgPath = target.imageUrl.trim().replace(/^\/+/, '');
            if (imgPath.startsWith('images/banners/') && !imgPath.includes('dealbuster_icon')) {
              const isUsedByOther = filtered.some(b => (b.imageUrl || '').replace(/^\/+/, '') === imgPath);
              if (!isUsedByOther) {
                await deleteGithubFile(imgPath, `Delete banner image for ${bannerId}: ${imgPath}`, env);
              }
            }
          }

          return json({ success: true, banners: filtered });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── GET /home-banners (admin: list all home banners and config) ─────────
      if (url.pathname === '/home-banners' && request.method === 'GET') {
        try {
          const { showDefaultAnimatedBanner, banners } = await getHomeBannersFile(env);
          return json({ showDefaultAnimatedBanner, banners });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /home-banners/config (admin: toggle default animated banner) ───
      if (url.pathname === '/home-banners/config' && request.method === 'POST') {
        try {
          const { showDefaultAnimatedBanner } = await request.json();
          const { banners, sha } = await getHomeBannersFile(env);
          const updated = {
            showDefaultAnimatedBanner: showDefaultAnimatedBanner !== false,
            banners
          };
          await saveHomeBannersFile(updated, sha, `Update home banner config: default banner ${updated.showDefaultAnimatedBanner ? 'enabled' : 'disabled'}`, env);
          return json({ success: true, showDefaultAnimatedBanner: updated.showDefaultAnimatedBanner });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /home-banners (admin: create or update a home banner) ──────────
      if (url.pathname === '/home-banners' && request.method === 'POST') {
        try {
          const data = await request.json();
          const { showDefaultAnimatedBanner, banners, sha } = await getHomeBannersFile(env);
          let updatedBanners;
          let oldImageToClean = null;
          if (data.id) {
            const idx = banners.findIndex(b => b.id === data.id);
            if (idx >= 0) {
              const oldBanner = banners[idx];
              if (oldBanner.imageUrl && data.imageUrl && oldBanner.imageUrl !== data.imageUrl) {
                let oldImg = oldBanner.imageUrl.trim().replace(/^\/+/, '');
                if (oldImg.startsWith('images/banners/') && !oldImg.includes('dealbuster_icon')) {
                  const usedElsewhere = banners.some(b => b.id !== data.id && (b.imageUrl || '').replace(/^\/+/, '') === oldImg);
                  if (!usedElsewhere) {
                    oldImageToClean = oldImg;
                  }
                }
              }
              banners[idx] = {
                ...oldBanner,
                store: data.store !== undefined ? data.store : (oldBanner.store || 'amazon'),
                storeName: data.storeName !== undefined ? data.storeName : (oldBanner.storeName || 'Amazon'),
                template: data.template !== undefined ? data.template : (oldBanner.template || 'full_bg'),
                badgeText: data.badgeText !== undefined ? data.badgeText : oldBanner.badgeText,
                applyEffect: data.applyEffect !== undefined ? (data.applyEffect === true) : (oldBanner.applyEffect === true),
                lines: Array.isArray(data.lines) ? data.lines : (oldBanner.lines || []),
                title: data.title !== undefined ? data.title : oldBanner.title,
                subtitle: data.subtitle !== undefined ? data.subtitle : oldBanner.subtitle,
                imageUrl: data.imageUrl !== undefined ? data.imageUrl : oldBanner.imageUrl,
                link: data.link !== undefined ? data.link : oldBanner.link,
                active: data.active !== undefined ? data.active : oldBanner.active,
                background: data.background !== undefined ? data.background : oldBanner.background,
                radialLight: data.radialLight !== undefined ? data.radialLight : oldBanner.radialLight,
                colors: Array.isArray(data.colors) ? data.colors : (oldBanner.colors || (data.background ? (data.background.match(/#[0-9a-fA-F]{3,8}/g) || []) : undefined)),
                radialColor: data.radialColor !== undefined ? data.radialColor : oldBanner.radialColor,
                badgeBg: data.badgeBg !== undefined ? data.badgeBg : oldBanner.badgeBg,
                badgeTextColor: data.badgeTextColor !== undefined ? data.badgeTextColor : oldBanner.badgeTextColor,
                updatedAt: new Date().toISOString(),
              };
              updatedBanners = [...banners];
            } else {
              return json({ error: 'Banner not found' }, 404);
            }
          } else {
            const newBanner = {
              id: 'hbanner_' + Date.now(),
              store: data.store !== undefined ? data.store : 'amazon',
              storeName: data.storeName || (data.store && data.store !== 'none' ? data.store.charAt(0).toUpperCase() + data.store.slice(1) : (data.store === 'none' ? 'No Tags' : 'Amazon')),
              template: data.template || 'full_bg',
              badgeText: data.badgeText || '',
              applyEffect: data.applyEffect === true,
              lines: Array.isArray(data.lines) ? data.lines : [],
              title: data.title || '',
              subtitle: data.subtitle || '',
              imageUrl: data.imageUrl || '',
              link: data.link || '',
              active: data.active !== false,
              background: data.background || null,
              radialLight: data.radialLight || null,
              colors: Array.isArray(data.colors) ? data.colors : (data.background ? (data.background.match(/#[0-9a-fA-F]{3,8}/g) || []) : []),
              radialColor: data.radialColor || null,
              badgeBg: data.badgeBg || null,
              badgeTextColor: data.badgeTextColor || null,
              order: banners.length,
              createdAt: new Date().toISOString(),
            };
            updatedBanners = [newBanner, ...banners];
          }
          await saveHomeBannersFile({ showDefaultAnimatedBanner, banners: updatedBanners }, sha, `Update home banners (${data.id ? 'edit ' + data.id : 'add new'})`, env);
          if (oldImageToClean) {
            await deleteGithubFile(oldImageToClean, `Delete replaced home banner image: ${oldImageToClean}`, env);
          }
          return json({ success: true, banners: updatedBanners, showDefaultAnimatedBanner });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /home-banners/reorder (admin: save new order of home banners) ──
      if (url.pathname === '/home-banners/reorder' && request.method === 'POST') {
        try {
          const { banners: newBanners } = await request.json();
          const { showDefaultAnimatedBanner, sha } = await getHomeBannersFile(env);
          await saveHomeBannersFile({ showDefaultAnimatedBanner, banners: newBanners }, sha, `Reorder home banners`, env);
          return json({ success: true, banners: newBanners });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── DELETE /home-banners/:id (admin: delete home banner and its uploaded image) ─
      const delHomeBannerMatch = url.pathname.match(/^\/home-banners\/([^/]+)$/);
      if (delHomeBannerMatch && request.method === 'DELETE') {
        try {
          const bannerId = delHomeBannerMatch[1];
          const { showDefaultAnimatedBanner, banners, sha } = await getHomeBannersFile(env);
          const target = banners.find(b => b.id === bannerId);
          const filtered = banners.filter(b => b.id !== bannerId);
          await saveHomeBannersFile({ showDefaultAnimatedBanner, banners: filtered }, sha, `Delete home banner ${bannerId}`, env);

          // Auto-delete image from GitHub if stored in images/banners/ and not used by any other banner
          if (target && target.imageUrl) {
            let imgPath = target.imageUrl.trim().replace(/^\/+/, '');
            if (imgPath.startsWith('images/banners/') && !imgPath.includes('dealbuster_icon')) {
              const isUsedByOther = filtered.some(b => (b.imageUrl || '').replace(/^\/+/, '') === imgPath);
              if (!isUsedByOther) {
                await deleteGithubFile(imgPath, `Delete home banner image for ${bannerId}: ${imgPath}`, env);
              }
            }
          }
          return json({ success: true, banners: filtered, showDefaultAnimatedBanner });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /fixencoding ─────────────────────────────────────────────────────────
      if (url.pathname === '/fixencoding' && request.method === 'POST') {
        function repairOnce(str) {
          const parts = []; let byteRun = [];
          for (let i = 0; i <= str.length; i++) {
            const code = i < str.length ? str.charCodeAt(i) : -1;
            if (code >= 0 && code <= 0xFF) { byteRun.push(code); } else {
              if (byteRun.length > 0) { try { parts.push(new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(byteRun))); } catch { parts.push(String.fromCharCode(...byteRun)); } byteRun = []; }
              if (code > 0xFF) parts.push(str[i]);
            }
          }
          return parts.join('');
        }
        const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/index.html`;
        const ghHdrs = ghHeaders(env);
        const getR = await fetch(apiUrl, { headers: ghHdrs }); if (!getR.ok) return json({ error: 'Could not fetch index.html' }, 502);
        const file = await getR.json();
        const raw = atob(file.content.replace(/\n/g,'')); const uint8 = new Uint8Array(raw.length); for(let i=0;i<raw.length;i++)uint8[i]=raw.charCodeAt(i);
        let content = new TextDecoder('utf-8').decode(uint8);
        for (let pass = 0; pass < 5; pass++) { const fixed = repairOnce(content); if (fixed === content) break; content = fixed; }
        const putR = await fetch(apiUrl, { method: 'PUT', headers: { ...ghHdrs, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Fix UTF-8 encoding', content: encodeBase64Unicode(content), sha: file.sha }) });
        if (!putR.ok) { const err = await putR.json().catch(()=>({})); return json({ error: 'GitHub write failed', details: err.message }, 502); }
        return json({ success: true });
      }

      // ── /migrate ─────────────────────────────────────────────────────────────
      if (url.pathname === '/migrate' && request.method === 'POST') {
        const apiUrl = `https://api.github.com/repos/akshayjango/dealbuster/contents/index.html`;
        const getR = await fetch(apiUrl, { headers: ghHeaders(env) }); if (!getR.ok) return json({ error: 'Could not fetch index.html' }, 502);
        const file = await getR.json(); const raw = atob(file.content.replace(/\n/g,'')); const bytes = new Uint8Array(raw.length); for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
        const html = new TextDecoder('utf-8').decode(bytes);
        const safeDecode = s => { try { return decodeURIComponent((s||'').replace(/\+/g,' ')); } catch { return s||''; } };
        const cardRe = /<a class="product-card" data-cat="([^"]*)" href="product\.html\?([^"]+)"/g;
        const { products: existing, sha } = await getProductsFile(env);
        const existingAsinSet = new Set(existing.map(p=>p.asin).filter(Boolean));
        const imported = []; let m2; let order = existing.length;
        while ((m2 = cardRe.exec(html)) !== null) {
          const cat = m2[1]; let params; try { params = new URLSearchParams(m2[2].replace(/&amp;/g,'&')); } catch { continue; }
          const link = safeDecode(params.get('link')||''); const asinM = link.match(/\/dp\/([A-Z0-9]{10})/i); const asin = asinM ? asinM[1] : null;
          if (asin && existingAsinSet.has(asin)) continue; if (asin) existingAsinSet.add(asin);
          imported.push({ id:`${Date.now()}${imported.length}`, asin:asin||'', title:safeDecode(params.get('title')||''), price:params.get('price')||'', mrp:params.get('mrp')||'', disc:params.get('disc')||'0%', image:safeDecode(params.get('img')||''), link, category:cat.charAt(0).toUpperCase()+cat.slice(1), highlights:params.get('hl')?safeDecode(params.get('hl')).split('|').filter(Boolean):[], featured:false, hidden:false, outOfStock:false, order:order++, addedAt:params.get('updated')||new Date().toISOString().slice(0,10) });
        }
        if (!imported.length) return json({ success: true, imported: 0, message: 'No new cards found' });
        const merged = [...existing, ...imported].map((p,i)=>({...p,order:i}));
        await saveProductsFile(merged, sha, `Migrate ${imported.length} cards from index.html`, env);
        return json({ success: true, imported: imported.length });
      }

      // ── /debug ───────────────────────────────────────────────────────────────
      if (url.pathname === '/debug' && request.method === 'GET') return await handleDebug(env);

      // ── /testgithub ──────────────────────────────────────────────────────────
      if (url.pathname === '/testgithub' && request.method === 'GET') {
        const ghHdrs = ghHeaders(env);
        const whoami = await fetch('https://api.github.com/user',{headers:ghHdrs}); const whoamiText = await whoami.text();
        const testPath = `images/test-${Date.now()}.txt`;
        const testR = await fetch(`https://api.github.com/repos/akshayjango/dealbuster/contents/${testPath}`,{method:'PUT',headers:{...ghHdrs,'Content-Type':'application/json'},body:JSON.stringify({message:'test upload',content:btoa('hi')})});
        return json({ tokenStatus:whoami.status, tokenUser:(()=>{try{return JSON.parse(whoamiText).login;}catch{return whoamiText.slice(0,100);}})(), testUploadStatus:testR.status });
      }

      // ── /sync-dealsping ──────────────────────────────────────────────────────
      if (url.pathname === '/sync-dealsping' && request.method === 'GET') {
        try {
          const r = await scrapeAndSyncDealsPing(env, 30);
          if (r.addedProducts?.length) {
            await postDealsAndTrack(r.addedProducts.slice(0, 5), env).catch(e => console.error('TG post DealsPing manual:', e.message));
          }
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-dealsheaven ────────────────────────────────────────────────────
      if (url.pathname === '/sync-dealsheaven' && request.method === 'GET') {
        try {
          return json({ success: false, message: 'DealsHeaven scraper has been retired.' });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-dealsradar (Legacy alias) ────────────────────────────────────
      if (url.pathname === '/sync-dealsradar' && request.method === 'GET') {
        try { return json({ success: false, message: 'DealsRadar scraper has been retired. Use /sync-dealsping instead.' }); } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /telegram-post-now ───────────────────────────────────────────────────
      if (url.pathname === '/telegram-post-now' && request.method === 'POST') {
        try {
          await env.KV.delete('tg_last_posted_at');
          await postNewDealsToTelegram(env);
          const lastPostedAt = await env.KV.get('tg_last_posted_at');
          return json({ success: true, posted: lastPostedAt ? 5 : 0 });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-indiafreestuff ─────────────────────────────────────────────────
      if (url.pathname === '/sync-indiafreestuff' && request.method === 'GET') {
        try {
          const r = await scrapeAndSyncIndiaFreeStuff(env, 30);
          if (r.addedProducts?.length) {
            await postDealsAndTrack(r.addedProducts.slice(0, 5), env).catch(e => console.error('TG post IFS manual:', e.message));
          }
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-non-amazon (manual test trigger, bypasses quiet hours) ──────────
      if (url.pathname === '/sync-non-amazon' && request.method === 'GET') {
        try {
          await cronSyncAndPublishNonAmazonDeals(env, true);
          return json({ success: true, message: 'Non-Amazon sync executed.' });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /check-non-amazon-prices (manual test trigger) ────────────────────────
      if (url.pathname === '/check-non-amazon-prices' && request.method === 'GET') {
        try {
          const limit = parseInt(url.searchParams.get('limit') || '12', 10);
          const r = await checkNonAmazonPricesAndOOS(env, limit);
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /test-cuelink (debug: isolate convertToCueLink from scraping/dedup noise) ──
      if (url.pathname === '/test-cuelink' && request.method === 'GET') {
        const testUrl = url.searchParams.get('url');
        const testTitle = url.searchParams.get('title') || 'Test Product Title';
        const testDescription = url.searchParams.get('description') || null;
        const testChannelId = url.searchParams.get('channel_id') || null;
        if (!testUrl) return json({ error: 'pass ?url=<merchant url to test>&title=<optional title>&description=<optional>&channel_id=<optional>' }, 400);
        try {
          const result = await convertToCueLink(testUrl, testTitle, env, testDescription, testChannelId);
          return json({ input: testUrl, inputTitle: testTitle, inputDescription: testDescription, inputChannelId: testChannelId, ...result, keyConfigured: !!(env.CUELINKS_API_KEY || '').trim() });
        } catch (e) {
          return json({ error: e.message }, 502);
        }
      }

      // ── /cuelink-ping (debug: confirm which CueLinks account this API key belongs to) ──
      if (url.pathname === '/cuelink-ping' && request.method === 'GET') {
        const apiKey = (env.CUELINKS_API_KEY || '').trim();
        if (!apiKey) return json({ error: 'CUELINKS_API_KEY not configured' }, 400);
        try {
          const res = await fetchWithTimeout(
            'https://developers.cuelinks.com/pub_api/v3/ping',
            { headers: { 'Authorization': `Token ${apiKey}` } },
            10000
          );
          const body = await res.json().catch(() => ({}));
          return json({ status: res.status, body });
        } catch (e) {
          return json({ error: e.message }, 502);
        }
      }

      // ── /cuelink-campaigns (debug: check a campaign's access_status, e.g. Flipkart) ──
      if (url.pathname === '/cuelink-campaigns' && request.method === 'GET') {
        const apiKey = (env.CUELINKS_API_KEY || '').trim();
        if (!apiKey) return json({ error: 'CUELINKS_API_KEY not configured' }, 400);
        const q = url.searchParams.get('q') || '';
        try {
          const res = await fetchWithTimeout(
            `https://developers.cuelinks.com/pub_api/v3/campaigns?q=${encodeURIComponent(q)}`,
            { headers: { 'Authorization': `Token ${apiKey}` } },
            10000
          );
          const body = await res.json().catch(() => ({}));
          return json({ status: res.status, body });
        } catch (e) {
          return json({ error: e.message }, 502);
        }
      }

      // ── /cuelink-offers (debug: browse live coupons/deals via CueLinks' own feed) ──
      if (url.pathname === '/cuelink-offers' && request.method === 'GET') {
        const apiKey = (env.CUELINKS_API_KEY || '').trim();
        if (!apiKey) return json({ error: 'CUELINKS_API_KEY not configured' }, 400);
        const q = url.searchParams.get('q') || '';
        const campaignId = url.searchParams.get('campaign_id') || '';
        const perPage = url.searchParams.get('per_page') || '50';
        const page = url.searchParams.get('page') || '1';
        try {
          const params = new URLSearchParams({ per_page: perPage, page });
          if (q) params.set('q', q);
          if (campaignId) params.set('campaign_id', campaignId);
          const res = await fetchWithTimeout(
            `https://developers.cuelinks.com/pub_api/v3/offers?${params.toString()}`,
            { headers: { 'Authorization': `Token ${apiKey}` } },
            10000
          );
          const body = await res.json().catch(() => ({}));
          if (body && Array.isArray(body.data)) {
            const rupeeRegex = /(?:₹|\b(?:rs\s*\.?|rupees?|inr)\b)/i;
            body.data = body.data.filter(o => {
              if (!o) return false;
              const text = [o.title, o.description, o.terms, o.currency].filter(Boolean).join(' ');
              if (/\$|€|£|\busd\b|\beur\b|\bgbp\b/i.test(text)) return false;
              if (o.currency && !/^(?:inr|₹|rs\.?)$/i.test(String(o.currency).trim())) {
                if (/^(?:usd|\$|eur|€|gbp|£|cad|aud)$/i.test(String(o.currency).trim())) return false;
              }
              const isCoupon = (o.offer_type && String(o.offer_type).toLowerCase() === 'coupon') || Boolean(o.coupon_code && String(o.coupon_code).trim());
              if (isCoupon) return true;
              // Deals require explicit Rupee indicator
              if (rupeeRegex.test(text)) return true;
              if (o.currency && /^(?:inr|₹|rs\.?)$/i.test(String(o.currency).trim())) return true;
              return false;
            });
          }
          return json({ status: res.status, body });
        } catch (e) {
          return json({ error: e.message }, 502);
        }
      }

      // ── /request-cuelink-access (debug: apply for a private campaign, e.g. Flipkart id 1) ──
      if (url.pathname === '/request-cuelink-access' && request.method === 'POST') {
        const apiKey = (env.CUELINKS_API_KEY || '').trim();
        if (!apiKey) return json({ error: 'CUELINKS_API_KEY not configured' }, 400);
        const campaignId = url.searchParams.get('id');
        if (!campaignId) return json({ error: 'pass ?id=<campaign id>' }, 400);
        try {
          const res = await fetchWithTimeout(
            `https://developers.cuelinks.com/pub_api/v3/campaigns/${encodeURIComponent(campaignId)}/request_access`,
            {
              method: 'POST',
              headers: {
                'Authorization': `Token ${apiKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                promotion_details: 'Dealbuster (dealbuster.in) — deal-aggregator site + Telegram channel (@dealbusterindia), publishing daily deals to an active subscriber base.',
              }),
            },
            10000
          );
          const body = await res.json().catch(() => ({}));
          return json({ status: res.status, body });
        } catch (e) {
          return json({ error: e.message }, 502);
        }
      }

      // ── /sync-dotd ───────────────────────────────────────────────────────────
      if (url.pathname === '/sync-dotd' && request.method === 'GET') {
        try {
          const r = await scrapeAndSyncDealOfTheDayIndia(env, 10);
          if (r.addedProducts?.length) {
            await postDealsAndTrack(r.addedProducts.slice(0, 5), env).catch(e => console.error('TG post DOTD manual:', e.message));
          }
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-offertag ────────────────────────────────────────────────────────
      if (url.pathname === '/sync-offertag' && request.method === 'GET') {
        try {
          const r = await scrapeAndSyncOfferTag(env, 20);
          if (r.addedProducts?.length) {
            await postDealsAndTrack(r.addedProducts.slice(0, 5), env).catch(e => console.error('TG post OfferTag manual:', e.message));
          }
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-freekaamaal ─────────────────────────────────────────────────────
      if (url.pathname === '/sync-freekaamaal' && request.method === 'GET') {
        try {
          const r = await scrapeAndSyncFreeKaaMaal(env, 25);
          if (r.addedProducts?.length) {
            await postDealsAndTrack(r.addedProducts.slice(0, 5), env).catch(e => console.error('TG post FreeKaaMaal manual:', e.message));
          }
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-dealsanddeals ───────────────────────────────────────────────────
      if (url.pathname === '/sync-dealsanddeals' && request.method === 'GET') {
        try {
          const r = await scrapeAndSyncDealsAndDeals(env, 25);
          if (r.addedProducts?.length) {
            await postDealsAndTrack(r.addedProducts.slice(0, 5), env).catch(e => console.error('TG post DealsAndDeals manual:', e.message));
          }
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-dealprix ───────────────────────────────────────────────────────
      if (url.pathname === '/sync-dealprix' && request.method === 'GET') {
        try {
          const r = await scrapeAndSyncDealPrix(env, 25);
          if (r.addedProducts?.length) {
            await postDealsAndTrack(r.addedProducts.slice(0, 5), env).catch(e => console.error('TG post DealPrix manual:', e.message));
          }
          return json(r);
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-all ────────────────────────────────────────────────────────────
      if (url.pathname === '/sync-all' && request.method === 'GET') {
        const results = await Promise.allSettled([
          scrapeAndSyncDealsPing(env, 25),
          scrapeAndSyncIndiaFreeStuff(env, 30),
          scrapeAndSyncDealOfTheDayIndia(env, 10),
          scrapeAndSyncOfferTag(env, 20),
          scrapeAndSyncFreeKaaMaal(env, 25),
          scrapeAndSyncDealsAndDeals(env, 25),
          scrapeAndSyncDealPrix(env, 25)
        ]);
        return json({
          success: true,
          results: results.map((r,i) => ({
            site: ['DealsPing','IndiaFreeStuff','DealOfTheDayIndia','OfferTag','FreeKaaMaal','DealsAndDeals','DealPrix'][i],
            status: r.status,
            result: r.status==='fulfilled'?r.value:{error:r.reason.message}
          }))
        });
      }

      // ── /clean-deals & /sweep-all-deals ──────────────────────────────────────
      if ((url.pathname === '/clean-deals' || url.pathname === '/sweep-all-deals') && (request.method === 'GET' || request.method === 'POST')) {
        const isAll = url.searchParams.get('all') === 'true' || url.pathname === '/sweep-all-deals';
        const limitParam = parseInt(url.searchParams.get('limit') || '150', 10);
        try { return json(await checkAndCleanDeals(env, { all: isAll, limit: limitParam })); } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /repair-nan-prices ────────────────────────────────────────────────────
      if (url.pathname === '/repair-nan-prices' && request.method === 'GET') {
        try {
          const { products, sha } = await getProductsFile(env);
          const nanProducts = products.filter(p => p.asin && (String(p.price).includes('NaN') || String(p.mrp).includes('NaN')));
          if (!nanProducts.length) return json({ success: true, fixed: 0, message: 'No NaN prices found.' });

          const productMap = new Map(products.map(p => [p.id, { ...p }]));
          let fixed = 0;

          for (const p of nanProducts) {
            try {
              const r = await fetchWithTimeout(`https://www.amazon.in/dp/${p.asin}?th=1&psc=1`, { headers: AMZ_HEADERS });
              if (!r.ok) continue;
              const html = await r.text();

              // Extract price using corePriceDisplay section first, then full page
              const priceSectionM = html.match(/id="corePriceDisplay_desktop_feature_div"([\s\S]{0,6000})/);
              const apexSectionM  = html.match(/id="apex_desktop_newAccordionRow"([\s\S]{0,6000})/);
              const priceSection  = (priceSectionM?.[1] || '') + (apexSectionM?.[1] || '');
              let price = null;
              if (priceSection) { const wM = priceSection.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i); if (wM) price = parsePrice(wM[1]); }
              if (!price) { const wM = html.match(/class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)/i); if (wM) price = parsePrice(wM[1]); }
              if (!price || price <= 0) continue;

              // Extract MRP (strikethrough price)
              let mrp = price;
              const mrpM = html.match(/class="[^"]*a-text-price[^"]*"[^>]*>\s*<span[^>]*class="a-offscreen"[^>]*>₹\s*([\d,]+)/i);
              if (mrpM) { const m = parsePrice(mrpM[1]); if (m && m > price) mrp = m; }

              const disc = mrp > price ? Math.round((1 - price / mrp) * 100) : 0;
              const updated = productMap.get(p.id);
              updated.price = '₹' + price.toLocaleString('en-IN');
              updated.mrp   = '₹' + mrp.toLocaleString('en-IN');
              updated.disc  = disc > 0 ? `-${disc}%` : '0%';
              fixed++;
            } catch { continue; }
          }

          if (!fixed) return json({ success: true, fixed: 0, message: 'Could not fetch prices for NaN products.' });
          const reordered = [...productMap.values()].sort((a, b) => (a.order || 0) - (b.order || 0));
          await saveProductsFile(reordered, sha, `Repair ${fixed} NaN prices`, env);
          return json({ success: true, fixed, message: `Repaired ${fixed} of ${nanProducts.length} NaN-priced products.` });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /check-badges ─────────────────────────────────────────────────────────
      if (url.pathname === '/check-badges' && request.method === 'GET') {
        try { return json(await checkLowestPriceBadges(env)); } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /sync-amazon-deals ────────────────────────────────────────────────────
      if (url.pathname === '/sync-amazon-deals' && request.method === 'GET') {
        try { return json(await syncAmazonDealsToProducts(env, 24)); } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── /check-amazon-deals ───────────────────────────────────────────────────
      if (url.pathname === '/check-amazon-deals' && request.method === 'GET') {
        try { return json(await checkAmazonDeals(env)); } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── GET /amazon-deals-alerts ──────────────────────────────────────────────
      if (url.pathname === '/amazon-deals-alerts' && request.method === 'GET') {
        const alerts = env.KV ? await env.KV.get('amazonDealsAlerts', 'json') || [] : [];
        return json({ alerts });
      }

      // ── DELETE /amazon-deals-alerts (clear all) ────────────────────────────────
      if (url.pathname === '/amazon-deals-alerts' && request.method === 'DELETE') {
        if (env.KV) await env.KV.put('amazonDealsAlerts', JSON.stringify([]));
        return json({ success: true });
      }

      // ── DELETE /amazon-deals-alerts/:id (dismiss one) ─────────────────────────
      const amzAlertMatch = url.pathname.match(/^\/amazon-deals-alerts\/([^/]+)$/);
      if (amzAlertMatch && request.method === 'DELETE') {
        if (env.KV) {
          const alerts = await env.KV.get('amazonDealsAlerts', 'json') || [];
          await env.KV.put('amazonDealsAlerts', JSON.stringify(alerts.filter(a => a.id !== amzAlertMatch[1])));
        }
        return json({ success: true });
      }

      // ── POST /tg-posted (which of these ids/asins reached the TG channel) ────
      // Checks the TgPoster DO ledger — the authoritative record of what was
      // actually SENT to the channel. The KV tg_posted_ids mirror is wrong for
      // this: queueForApproval claims every deal there when it's queued to the
      // approval bot, so it flags things the channel never saw. No KV usage.
      if (url.pathname === '/tg-posted' && request.method === 'POST') {
        const { keys } = await request.json();
        if (!Array.isArray(keys)) return json({ error: 'keys must be an array' }, 400);
        const r = await pendingApprovalsDO(env, '/posted/check', { keys: keys.slice(0, 4000) });
        return json({ posted: r.posted });
      }

      // ── POST /tg-posted/claim ──────────────────────────────────────────────────
      // Registers externally posted deals (e.g. from deal-forwarder-bot on Render)
      // into the authoritative DO ledger and KV mirror so crons never double-post them.
      if (url.pathname === '/tg-posted/claim' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const items = body.items || [];
        if (!Array.isArray(items) || !items.length) return json({ error: 'items array required' }, 400);

        let r = { fresh: [] };
        try {
          r = await pendingApprovalsDO(env, '/posted/claim', { items, force: true });
        } catch (e) {
          console.error('DO /posted/claim failed:', e.message);
        }

        try {
          const ids = new Set(JSON.parse(await env.KV.get('tg_posted_ids') || '[]'));
          const times = JSON.parse(await env.KV.get('tg_posted_times') || '{}');
          const now = Date.now();
          for (const item of items) {
            if (item.id) { ids.add(item.id); times[item.id] = now; }
            if (item.asin) { ids.add(item.asin.toUpperCase()); times[item.asin.toUpperCase()] = now; }
            if (item.pid) { ids.add(item.pid); times[item.pid] = now; }
          }
          await env.KV.put('tg_posted_ids', JSON.stringify(Array.from(ids).slice(-20000)));
          await env.KV.put('tg_posted_times', JSON.stringify(times));
        } catch (e) {
          console.error('KV mirror update failed:', e.message);
        }

        return json({ success: true, claimed: r.fresh });
      }

      // ── GET /autopost ─────────────────────────────────────────────────────────
      if (url.pathname === '/autopost' && request.method === 'GET') {
        const mode = await getAutopostMode(env);
        const pendingCount = await pendingApprovalsDO(env, '/pending/count').then(r => r.count).catch(() => 0);
        return json({ mode, enabled: mode !== 'manual', pending: pendingCount });
      }

      // ── POST /autopost ────────────────────────────────────────────────────────
      if (url.pathname === '/autopost' && request.method === 'POST') {
        const body = await request.json();
        const mode = body.mode || (body.enabled === false ? 'manual' : 'all');
        await setAutopostMode(mode, env);
        return json({ success: true, mode, enabled: mode !== 'manual' });
      }

      // ── GET /blocked-brands ───────────────────────────────────────────────────
      if (url.pathname === '/blocked-brands' && request.method === 'GET') {
        return json({ brands: await getBlockedBrands(env) });
      }

      // ── POST /blocked-brands (add) ────────────────────────────────────────────
      if (url.pathname === '/blocked-brands' && request.method === 'POST') {
        const { brand } = await request.json();
        const clean = (brand || '').trim();
        if (!clean) return json({ error: 'Missing brand' }, 400);
        const brands = await getBlockedBrands(env);
        if (!brands.some(b => b.toLowerCase() === clean.toLowerCase())) brands.push(clean);
        await setBlockedBrands(brands, env);
        return json({ success: true, brands });
      }

      // ── DELETE /blocked-brands/:brand (remove) ────────────────────────────────
      const blockedBrandMatch = url.pathname.match(/^\/blocked-brands\/([^/]+)$/);
      if (blockedBrandMatch && request.method === 'DELETE') {
        const target = decodeURIComponent(blockedBrandMatch[1]).toLowerCase();
        const brands = await getBlockedBrands(env);
        const remaining = brands.filter(b => b.toLowerCase() !== target);
        await setBlockedBrands(remaining, env);
        return json({ success: true, brands: remaining });
      }

      // ── GET /scraper-status ──────────────────────────────────────────────────
      if (url.pathname === '/scraper-status' && request.method === 'GET') {
        const [statuses, errors] = await Promise.all([
          getScraperStatus(env),
          getSyncErrors(env)
        ]);
        return json({ statuses, errors, extraPeToken: getExtraPeTokenStatus(env) });
      }

      // ── GET /sync-errors ─────────────────────────────────────────────────────
      if (url.pathname === '/sync-errors' && request.method === 'GET') {
        return json({ errors: await getSyncErrors(env) });
      }

      // ── DELETE /sync-errors ──────────────────────────────────────────────────
      if (url.pathname === '/sync-errors' && request.method === 'DELETE') {
        if (env.KV) {
          await env.KV.put('syncErrors', JSON.stringify([]));
          try {
            const current = await env.KV.get('scraper_status', 'json') || {};
            let changed = false;
            for (const k of Object.keys(current)) {
              if (current[k]?.status === 'error') {
                current[k].status = 'working';
                current[k].message = 'Error cleared by admin';
                changed = true;
              }
            }
            if (changed) await env.KV.put('scraper_status', JSON.stringify(current));
          } catch {}
        }
        return json({ success: true });
      }

      // ── GET /push/vapid-public-key ───────────────────────────────────────────
      if (url.pathname === '/push/vapid-public-key' && request.method === 'GET') {
        return json({ key: env.VAPID_PUBLIC_KEY || null });
      }

      // ── POST /push/subscribe ─────────────────────────────────────────────────
      if (url.pathname === '/push/subscribe' && request.method === 'POST') {
        const sub = await request.json();
        if (!sub || !sub.endpoint || !sub.keys) return json({ error: 'Invalid subscription' }, 400);
        if (env.KV) await env.KV.put('pushSubscription', JSON.stringify(sub));
        return json({ success: true });
      }

      // ── DELETE /push/subscribe ───────────────────────────────────────────────
      if (url.pathname === '/push/subscribe' && request.method === 'DELETE') {
        if (env.KV) await env.KV.delete('pushSubscription');
        return json({ success: true });
      }

      // ── GET /products ────────────────────────────────────────────────────────
      // ?live=1 excludes hidden/tombstoned products — the dashboard's default
      // view, so it doesn't have to download+parse+render dead weight (tombstones
      // are ~60% of the file and only need to exist for capLiveAndBury's 3-day
      // dedup window, not for the admin UI's normal product list).
      if (url.pathname === '/products' && request.method === 'GET') {
        try {
          const { products } = await getProductsFile(env);
          const live = url.searchParams.get('live') === '1';
          const filtered = live ? products.filter(p => !p.hidden) : products;
          return json({ products: filtered, totalCount: products.length, hiddenCount: products.filter(p => p.hidden).length });
        }
        catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products ───────────────────────────────────────────────────────
      if (url.pathname === '/products' && request.method === 'POST') {
        try {
          const body = await request.json(); const { product, category, highlights } = body;
          if (product.asin) await restoreAsinIfDeleted(product.asin, env);
          const { products, sha } = await getProductsFile(env);
          const today = new Date().toISOString();
          const newProduct = { id: Date.now().toString(), asin: product.asin||'', title: product.title||'', price: product.price||'', mrp: product.mrp||'', disc: product.disc||'0%', image: product.image||'', link: product.link||'', category: category||'', highlights: highlights||[], lowestPriceText: product.lowestPriceText||null, featured:false, hidden:false, outOfStock:false, order:0, addedAt:today, originalPrice: product.price||'' };
          const filtered = product.asin ? products.filter(p=>!p.asin||p.asin.toUpperCase()!==product.asin.toUpperCase()) : products;
          const updated = [newProduct, ...filtered].map((p,i)=>({...p,order:i}));
          await saveProductsFile(updated, sha, `Add deal: ${newProduct.title.slice(0,60)}`, env);
          return json({ success: true, product: newProduct });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── PUT /products/:id ────────────────────────────────────────────────────
      const putMatch = url.pathname.match(/^\/products\/([^/]+)$/);
      if (putMatch && request.method === 'PUT') {
        try {
          const id = putMatch[1]; const updates = await request.json();
          const { products, sha } = await getProductsFile(env);
          const idx = products.findIndex(p => p.id === id);
          if (idx === -1) return json({ error: 'Product not found' }, 404);
          if (updates.lowestPriceText !== undefined) {
            updates.lastBadgeCheck = Date.now();
          }
          if (updates.priceDrop !== undefined || updates.priceDropText !== undefined) {
            updates.lastChecked = Date.now();
          }
          products[idx] = { ...products[idx], ...updates };
          await saveProductsFile(products, sha, `Update product: ${products[idx].title.slice(0,60)}`, env);

          if (updates.lowestPriceText && !products[idx].outOfStock && !products[idx].hidden && !isZeroPrice(products[idx])) {
            postDealsAndTrack([products[idx]], env, { isLowestPricePost: true })
              .catch(e => console.error('TG lowest price post failed:', e.message));
          }

          return json({
            success: true,
            product: products[idx],
            message: updates.priceDrop ? 'Deal marked as Price Drop successfully!' :
                     updates.lowestPriceText ? 'Deal marked as Lowest Price successfully!' :
                     'Deal updated successfully!'
          });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── DELETE /products/:id ─────────────────────────────────────────────────
      const deleteMatch = url.pathname.match(/^\/products\/([^/]+)$/);
      if (deleteMatch && request.method === 'DELETE') {
        try {
          const id = deleteMatch[1]; const { products, sha } = await getProductsFile(env);
          const target = products.find(p => p.id === id);
          const filtered = products.filter(p => p.id !== id);
          if (filtered.length === products.length) return json({ error: 'Product not found' }, 404);
          await saveProductsFile(filtered.map((p,i)=>({...p,order:i})), sha, `Delete product ${id}`, env);
          if (target?.asin) await addDeletedAsin(target.asin, env);
          return json({ success: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/clear-lowest-prices ───────────────────────────────────
      if (url.pathname === '/products/clear-lowest-prices' && request.method === 'POST') {
        try {
          const { products, sha } = await getProductsFile(env);
          await saveProductsFile(products.map(p=>({...p,lowestPriceText:null})), sha, 'Dismiss all lowest price alerts', env);
          return json({ success: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /clear-cron-lock ─────────────────────────────────────────────────
      if (url.pathname === '/clear-cron-lock' && request.method === 'POST') {
        try {
          await env.KV.delete(GLOBAL_CRON_LOCK);
          return json({ success: true, message: 'Cron lock cleared' });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/clear-all-notifications ────────────────────────────────
      if (url.pathname === '/products/clear-all-notifications' && request.method === 'POST') {
        try {
          const { products, sha } = await getProductsFile(env);
          await saveProductsFile(products.map(p=>({...p,lowestPriceText:null,outOfStock:false,priceDropText:null})), sha, 'Dismiss all notifications', env);
          return json({ success: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/push-oos-to-bottom ────────────────────────────────────
      if (url.pathname === '/products/push-oos-to-bottom' && request.method === 'POST') {
        try {
          const { products, sha } = await getProductsFile(env);
          const inStock = products.filter(p => !p.outOfStock);
          const oos = products.filter(p => p.outOfStock);
          const reordered = [...inStock, ...oos].map((p, i) => ({ ...p, order: i }));
          await saveProductsFile(reordered, sha, `Pushed ${oos.length} OOS products to bottom`, env);
          return json({ success: true, moved: oos.length });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/push-zero-price-to-bottom ─────────────────────────────
      if (url.pathname === '/products/push-zero-price-to-bottom' && request.method === 'POST') {
        try {
          const { products, sha } = await getProductsFile(env);
          const priced = products.filter(p => !isZeroPrice(p));
          const zeroPrice = products.filter(p => isZeroPrice(p));
          const reordered = [...priced, ...zeroPrice].map((p, i) => ({ ...p, order: i }));
          await saveProductsFile(reordered, sha, `Pushed ${zeroPrice.length} zero-price products to bottom`, env);
          return json({ success: true, moved: zeroPrice.length });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/clear-oos-notifications ───────────────────────────────
      if (url.pathname === '/products/clear-oos-notifications' && request.method === 'POST') {
        try {
          const { products, sha } = await getProductsFile(env);
          const updated = products.map(p => p.outOfStock ? { ...p, outOfStock: false } : p);
          await saveProductsFile(updated, sha, 'Cleared OOS notifications', env);
          return json({ success: true });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/reorder ───────────────────────────────────────────────
      if (url.pathname === '/products/reorder' && request.method === 'POST') {
        try {
          const { orderedIds } = await request.json();
          if (!Array.isArray(orderedIds)) return json({ error: 'orderedIds must be an array' }, 400);
          const { products, sha } = await getProductsFile(env);
          const map = new Map(products.map(p => [p.id, p]));
          const seen = new Set();
          const reordered = [];
          for (let i = 0; i < orderedIds.length; i++) {
            const id = orderedIds[i];
            if (map.has(id) && !seen.has(id)) {
              seen.add(id);
              reordered.push({ ...map.get(id), order: reordered.length });
            }
          }
          for (const p of products) {
            if (!seen.has(p.id)) {
              reordered.push({ ...p, order: reordered.length });
            }
          }
          await saveProductsFile(reordered, sha, 'Reordered products', env);
          return json({ success: true, message: 'Products reordered successfully.' });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/:id/push-to-bottom ────────────────────────────────────
      const pushBottomMatch = url.pathname.match(/^\/products\/([^/]+)\/push-to-bottom$/);
      if (pushBottomMatch && request.method === 'POST') {
        try {
          const targetId = pushBottomMatch[1];
          const { products, sha } = await getProductsFile(env);
          const item = products.find(p => p.id === targetId || (p.asin && p.asin.toUpperCase() === targetId.toUpperCase()));
          if (!item) return json({ error: 'Product not found' }, 404);

          const others = products.filter(p => p.id !== item.id);
          const reordered = [...others, item].map((p, i) => ({ ...p, order: i }));

          await saveProductsFile(reordered, sha, `Pushed product ${item.id} to bottom`, env);
          return json({ success: true, message: 'Deal pushed to bottom successfully!' });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      // ── POST /products/:id/push-to-top ───────────────────────────────────────
      const pushTopMatch = url.pathname.match(/^\/products\/([^/]+)\/push-to-top$/);
      if (pushTopMatch && request.method === 'POST') {
        try {
          const targetId = pushTopMatch[1];
          const { products, sha } = await getProductsFile(env);
          const item = products.find(p => p.id === targetId || (p.asin && p.asin.toUpperCase() === targetId.toUpperCase()));
          if (!item) return json({ error: 'Product not found' }, 404);

          const others = products.filter(p => p.id !== item.id);
          const reordered = [item, ...others].map((p, i) => ({ ...p, order: i }));

          await saveProductsFile(reordered, sha, `Pushed product ${item.id} to top`, env);
          return json({ success: true, message: 'Deal pushed to top successfully!' });
        } catch (e) { return json({ error: e.message }, 502); }
      }

      if (url.pathname === '/debug-ifs-kurlon') {
        const rtoKurlon = 'MzAwNTM5NDk4Ng==';
        const rtoFlorance = 'MzAwNTM5Mjc2NA==';
        
        const testRes = async (rto) => {
          const redirTarget = `https://www.indiafreestuff.in/?rto=${rto}`;
          const redManual = await fetchWithProxy(redirTarget, {
            redirect: 'manual',
            headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] },
          }, 15000, env);
          const loc = redManual ? (redManual.headers.get('location') || '') : '';
          const bodyManual = redManual ? await redManual.text().catch(() => '') : '';
          const searchStr = loc + ' ' + bodyManual;
          const asin = extractAsin(searchStr);

          let finalUrl = loc;
          let asin2 = asin;
          if (!asin) {
            const redFollow = await fetchWithProxy(redirTarget, {
              headers: { 'User-Agent': AMZ_HEADERS['User-Agent'] },
            }, 15000, env);
            finalUrl = redFollow ? (redFollow.url || '') : '';
            const finalBody = redFollow ? await redFollow.text().catch(() => '') : '';
            asin2 = extractAsin(finalUrl + ' ' + finalBody.slice(0, 10000));
          }

          return { rto, status: redManual ? redManual.status : 'err', loc, asin, finalUrl, asin2 };
        };

        const kRes = await testRes(rtoKurlon);
        const fRes = await testRes(rtoFlorance);

        return json({ kurlon: kRes, florance: fRes });
      }

      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  },

  // ── Cron jobs ─────────────────────────────────────────────────────────────
  async scheduled(event, env, ctx) {
    // Helper to check if current time is within sleep hours (2:00 AM - 7:00 AM IST)
    const getIstHour = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).getUTCHours();

    // Every 10 min at :02,:12,:22,:32,:42,:52 — never overlaps with 5,35 cron
    if (event.cron === '2,12,22,32,42,52 * * * *') {
      if (getIstHour() >= 2 && getIstHour() < 7) {
        console.log('Skipping Price Check during sleep hours (2am-7am IST)');
        return;
      }
      ctx.waitUntil(
        withCronLock('cron_10min', 180, env, async () => {
          try {
            console.log('Price check start');
            const r = await checkAndCleanDeals(env);
            console.log('Price check:', r.message);
          } catch (e) {
            console.error('Price check error:', e.message);
          }
        })
      );
    }

    // Every 15 min (at :08,:23,:38,:53): 1 Amazon deal + badge check + Flipkart cron
    if (event.cron === '8,23,38,53 * * * *') {
      if (getIstHour() >= 2 && getIstHour() < 7) {
        console.log('Skipping Hourly checks during sleep hours (2am-7am IST)');
        return;
      }
      ctx.waitUntil(
        withCronLock('cron_hourly', 300, env, async () => {
          try {
            console.log('Amazon deals sync start (1/hr)');
            const r = await syncAmazonDealsToProducts(env, 1);
            console.log('Amazon deals sync:', r.message);
          } catch (e) {
            console.error('Amazon deals sync error:', e.message);
            await saveSyncError('AmazonDealsSync', e.message, env);
          }
          try {
            console.log('Badge check start');
            const r = await checkLowestPriceBadges(env);
            console.log('Badge check:', r.message);
          } catch (e) {
            console.error('Badge check error:', e.message);
          }
          try {
            console.log('Non-Amazon deals auto-publish start');
            await cronSyncAndPublishNonAmazonDeals(env);
            console.log('Non-Amazon deals auto-publish complete');
          } catch (e) {
            console.error('Non-Amazon auto-publish cron error:', e.message);
          }
          try {
            console.log('Non-Amazon price/stock check start');
            const r = await checkNonAmazonPricesAndOOS(env, 12);
            console.log('Non-Amazon price/stock check:', r.message);
          } catch (e) {
            console.error('Non-Amazon price/stock check error:', e.message);
          }
          try {
            console.log('Ajio curated deals sync start (15-min interval)');
            const r = await syncAndPostAjioCuratedDeal(env);
            console.log('Ajio curated deals sync:', r?.message || (r?.product ? `posted ${r.product.title}` : 'done'));
          } catch (e) {
            console.error('Ajio curated deals sync error:', e.message);
          }
        })
      );
    }

    // 8:01 AM, 1:01 PM, 6:01 PM, 10:01 PM IST (2:31, 7:31, 12:31, 16:31 UTC) — Deep sweep (All Deals) & Amazon deals
    if (event.cron === '31 2,7,12,16 * * *' || event.cron === '31 2,12 * * *') {
      ctx.waitUntil(
        withCronLock('cron_deep_sweep', 600, env, async () => {
          try {
            console.log('Deep Sweep (All Deals) start');
            const r = await checkAndCleanDeals(env, { all: true });
            console.log('Deep Sweep:', r.message);
          } catch (e) {
            console.error('Deep Sweep error:', e.message);
            await saveSyncError('DeepSweep', e.message, env);
          }
          try {
            console.log('Amazon Deals check start');
            const r = await checkAmazonDeals(env);
            console.log('Amazon Deals check:', r.message);
          } catch (e) {
            console.error('Amazon Deals check error:', e.message);
            await saveSyncError('AmazonDeals', e.message, env);
          }
          try {
            await checkCueLinksCampaignAccess(env);
          } catch (e) {
            console.error('CueLinks campaign access check error:', e.message);
          }
        })
      );
    }

    // Dedicated slot for Telegram posting and deal scrapers (DealsHeaven, DealsSpy, DealOfTheDay, OfferTag)
    if (event.cron === '*/5 * * * *' || event.cron === '0,5,10,20,25,30,35,40,50,55 * * * *') {
      if (getIstHour() >= 2 && getIstHour() < 7) {
        console.log('Skipping Telegram posting and deal syncs during sleep hours (2am-7am IST)');
        return;
      }
      ctx.waitUntil(
        postNewDealsToTelegramLocked(env).catch(e => console.error('TG cron error:', e.message))
      );

      ctx.waitUntil(
        runDealScrapersLocked(env).catch(e => console.error('Deal scrapers cron error:', e.message))
      );
    }

    // Dedicated non-overlapping 7-8 min slot for IndiaFreeStuff
    if (event.cron === '4,11,19,27,34,41,49,57 * * * *') {
      if (getIstHour() >= 2 && getIstHour() < 7) {
        console.log('Skipping IndiaFreeStuff during sleep hours (2am-7am IST)');
        return;
      }
      ctx.waitUntil(
        withCronLock('cron_ifs', 180, env, async () => {
          try {
            if (env.KV) await env.KV.put('ifs_last_sync_at', Date.now().toString());
            console.log('IndiaFreeStuff sync start (7-8 min dedicated cron)');
            const r = await scrapeAndSyncIndiaFreeStuff(env, 15);
            console.log('IndiaFreeStuff sync:', r.message);
          } catch (e) {
            console.error('IndiaFreeStuff sync error:', e.message);
            await saveSyncError('IndiaFreeStuff', e.message, env);
          }
        })
      );
    }
  },
};
