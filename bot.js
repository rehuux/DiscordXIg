require('dotenv').config();
const { Client, GatewayIntentBits, EmbedBuilder, AttachmentBuilder, PermissionFlagsBits, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const db   = require('./db');
const fs   = require('fs');
const path = require('path');

// ─── Custom Emojis ────────────────────────────────────────────────────────────
const EM = {
  online:   '🟢',
  idle:     '🌙',
  dnd:      '🔴',
  offline:  '⚫',
  ban:      '🔥',
  unban:    '✅',
  eye:      '👁️',
  active:   '🟢',
  banned:   '🔴',
  verify:   '🔵',
  ok:       '✅',
  err:      '❌',
  load:     '⏳',
  warn:     '⚠️',
  crown:    '👑',
  partner:  '🤝',
  premium:  '⭐',
  stats:    '📊',
  medal1:   '🥇',
  medal2:   '🥈',
  medal3:   '🥉',
  time:     '⏱️',
  announce: '📢',
  wrench:   '🔧',
  verified: '✅',
};

// ─── Config ───────────────────────────────────────────────────────────────────
const TOKEN            = process.env.DISCORD_TOKEN || process.env.DISCORD_BOT_TOKEN || '';
const ALLOWED_USER_IDS = process.env.ALLOWED_USER_IDS ? process.env.ALLOWED_USER_IDS.split(',') : [];

// Two owners — hardcoded + env
const OWNER_IDS = [
  process.env.OWNER_ID_1 || '',
  process.env.OWNER_ID_2 || ''
].filter(Boolean);

const allowedUserIds = [...ALLOWED_USER_IDS, ...OWNER_IDS];

// Channel IDs — loaded from MongoDB, fallback to env vars
// Use global.__basedir (set by index.js) so it works inside pkg exe too
const CHANNELS_PATH = path.join(global.__basedir || __dirname, 'channels.json');
let channelConfig   = { banChannelId: null, unbanChannelId: null, pingRoleId: null, verifyChannelId: null };

function loadChannels() {
  try { channelConfig = JSON.parse(fs.readFileSync(CHANNELS_PATH, 'utf8')); } catch (_) {}
}
async function loadChannelsFromDB() {
  try {
    const saved = await db.getConfig('channelConfig');
    if (saved) channelConfig = { ...channelConfig, ...saved };
    if (!channelConfig.banChannelId   && process.env.BAN_CHANNEL_ID)   channelConfig.banChannelId   = process.env.BAN_CHANNEL_ID;
    if (!channelConfig.unbanChannelId && process.env.UNBAN_CHANNEL_ID) channelConfig.unbanChannelId = process.env.UNBAN_CHANNEL_ID;
  } catch (_) {}
}
function saveChannels() {
  try { fs.writeFileSync(CHANNELS_PATH, JSON.stringify(channelConfig, null, 2)); } catch (_) {}
  db.setConfig('channelConfig', channelConfig).catch(() => {});
}
loadChannels();

// Track active intervals
const activeWatches = new Map();

// Dynamic settings
let PREFIX        = ',';
let checkInterval = parseInt(process.env.CHECK_INTERVAL) || 90000;

// Poll interval + up to 20% random jitter so several watches don't all hit
// Instagram at the same second (datacenter IPs get rate-limited fast).
function jitterInterval() {
  const jitter = Math.min(30000, Math.floor(checkInterval * 0.2));
  return checkInterval + Math.floor(Math.random() * jitter);
}


const BOT_START     = Date.now();
const pausedWatches = new Set();
let   MAINTENANCE   = false; // maintenance mode flag

// ─── Discord Client ───────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages
  ]
});

// Keep the process alive on transient Discord/network errors
client.on('error', (err) => console.error('[Discord] Client error:', err?.message || err));
client.on('shardError', (err) => console.error('[Discord] Shard error:', err?.message || err));
client.on('shardDisconnect', () => console.warn('[Discord] Shard disconnected — reconnecting automatically...'));
client.on('warn', (msg) => console.warn('[Discord] Warn:', msg));

// ─── Instagram Checker (Puppeteer — real Chrome browser) ─────────────────────
const IG_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'image/*'
};

function parseNum(str) {
  if (!str) return null;
  str = str.trim();
  if (/[Kk]$/.test(str)) return String(Math.round(parseFloat(str) * 1000));
  if (/[Mm]$/.test(str)) return String(Math.round(parseFloat(str) * 1000000));
  if (/[Bb]$/.test(str)) return String(Math.round(parseFloat(str) * 1000000000));
  return str.replace(/,/g, '');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Detection tuning ─────────────────────────────────────────────────────────
// Instagram does NOT answer anonymous requests normally from datacenter IPs
// (Railway / VPS / cloud). It redirects to the login page or replies "404 Page
// Not Found" — even for accounts that are perfectly alive (e.g. @instagram,
// @zuck). That "404" is a block, NOT a ban.
//
// Rules used below:
//   1. Only a real JSON answer from Instagram ({"message":"user_not_found"} /
//      user object with is_active:false) can mark an account as gone.
//   2. A 404 that is an HTML page, a login redirect, 401/403/429, a timeout, or
//      an empty body is treated as "blocked" -> no alert, retry later.
//   3. Before any "banned" verdict, a control account (CANARY_USERNAME) must
//      still read as active. If the control account also looks gone, the whole
//      network is blocked and the verdict is discarded.
//   4. A ban is only announced after CONFIRM_COUNT consecutive "gone" verdicts
//      (each separated by at least CONFIRM_GAP_MS).
//
//   The anonymous embed page (instagram.com/<user>/embed/) is the way out:
//   it is served without login even from datacenter IPs, and shows either the
//   profile header (live) or "link may be broken / profile may have been
//   removed" (banned / deleted). probeEmbed() below uses it whenever the
//   normal profile page comes back blocked.
//
// Optional env vars (no longer required):
//   IG_SESSIONID  – cookie of a (throwaway) Instagram account; enables the
//                   profile JSON endpoint and the real profile page.
//   IG_PROXY      – http://user:pass@host:port residential proxy to use.
const IG_SESSIONID    = (process.env.IG_SESSIONID || '').trim();
const IG_PROXY        = (process.env.IG_PROXY || '').trim();
const CANARY_USERNAME = (process.env.CANARY_USERNAME || 'instagram').trim().toLowerCase() || 'instagram';
const CONFIRM_COUNT   = Math.max(1, parseInt(process.env.BAN_CONFIRM_COUNT, 10) || 2);
const CONFIRM_GAP_MS  = Math.max(10000, parseInt(process.env.BAN_CONFIRM_GAP_MS, 10) || 45000);
const CANARY_TTL_MS   = Math.max(60000, parseInt(process.env.CANARY_TTL_MS, 10) || 10 * 60 * 1000);
const IG_UA           = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

console.log(`[checker] confirm=${CONFIRM_COUNT} verdicts / ${Math.round(CONFIRM_GAP_MS / 1000)}s gap · canary=@${CANARY_USERNAME} · session=${IG_SESSIONID ? 'yes' : 'no'} · proxy=${IG_PROXY ? 'yes' : 'no'}`);

// Only one Chromium at a time — container memory is limited and browsers are heavy
let browserChain = Promise.resolve();
function withBrowserLock(task) {
  const run = browserChain.then(task, task);
  browserChain = run.then(() => {}, () => {});
  return run;
}

function findChromeExecutable() {
  const envPath = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    );
    if (typeof process.pkg !== 'undefined') {
      const cacheChromeDir = path.join(path.dirname(process.execPath), '.cache', 'puppeteer', 'chrome');
      try {
        if (fs.existsSync(cacheChromeDir)) {
          for (const ver of fs.readdirSync(cacheChromeDir).sort().reverse()) {
            candidates.push(path.join(cacheChromeDir, ver, 'chrome-win64', 'chrome.exe'));
          }
        }
      } catch (_) {}
    }
  } else {
    candidates.push(
      '/usr/bin/chromium', '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/chrome', '/snap/bin/chromium'
    );
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }

  try {
    const puppeteer = require('puppeteer');
    const ep = puppeteer.executablePath();
    if (ep && fs.existsSync(ep)) return ep;
  } catch (_) {}
  return undefined;
}

let chromePathCache;
function getChromePath() {
  if (chromePathCache === undefined) chromePathCache = findChromeExecutable();
  return chromePathCache;
}

async function launchBrowser() {
  const puppeteer = require('puppeteer');
  return puppeteer.launch({
    headless: true,
    executablePath: getChromePath(),
    protocolTimeout: 120000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-features=IsolateOrigins,site-per-process',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--mute-audio',
      '--hide-scrollbars',
      '--window-size=1280,800',
      ...(IG_PROXY ? [`--proxy-server=${IG_PROXY}`, '--ignore-certificate-errors'] : [])
    ]
  });
}

async function newIgPage(browser) {
  const page = await browser.newPage();
  await page.setUserAgent(IG_UA);
  await page.setViewport({ width: 1280, height: 800 });

  if (IG_SESSIONID) {
    await page.setCookie({
      name: 'sessionid',
      value: IG_SESSIONID,
      domain: '.instagram.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'None'
    }).catch(() => {});
  }

  // Block heavy resources — keeps memory low; profile pic is fetched via XHR below
  await page.setRequestInterception(true).catch(() => {});
  page.on('request', (req) => {
    try {
      const type = req.resourceType();
      if (['image', 'media', 'font', 'stylesheet'].includes(type)) req.abort().catch(() => {});
      else req.continue().catch(() => {});
    } catch (_) {}
  });

  return page;
}

// ─── Anonymous embed page ────────────────────────────────────────────────────
// Instagram's normal profile URL (/<user>/) and the JSON endpoint both fall
// behind a login wall from datacenter IPs (Railway, VPS, cloud) — every
// account looks "blocked" there even when it is completely fine.
//
// The embed page (/<user>/embed/) is meant to be shown on third-party sites,
// so Instagram serves it WITHOUT login, from datacenter IPs too. It renders:
//   · live account  -> header with "<n> followers · <n> posts" + avatar
//   · banned / deleted -> "The link to this profile may be broken, or the
//                         profile may have been removed."
// That gives us a real verdict with no session cookie and no proxy.
async function probeEmbed(page, username) {
  let status = 0;
  try {
    const resp = await page.goto(`https://www.instagram.com/${encodeURIComponent(username)}/embed/`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });
    status = resp ? resp.status() : 0;
  } catch (e) {
    console.warn(`[embed] ${username} navigation warn:`, e.message);
  }

  // Wait until the embed actually rendered a verdict line
  await page.waitForFunction(() => {
    const t = document.body ? document.body.innerText : '';
    return t.length > 20 && /followers?|following|posts?|may be broken|may have been removed|isn'?t available|Sorry, this page|account is private/i.test(t);
  }, { timeout: 20000 }).catch(() => {});
  await sleep(1000);

  const d = await page.evaluate(() => {
    const text = document.body && document.body.innerText ? document.body.innerText.slice(0, 3000) : '';
    const html = document.documentElement ? document.documentElement.innerHTML : '';
    // Instagram stores the profile JSON inside a script tag with escaped quotes
    const clean = html.replace(/\\"/g, '"');
    const avatarImg = document.querySelector('img[alt*="profile picture" i]');
    const img = avatarImg || document.querySelector('img[src*="scontent"]') || document.querySelector('img[src^="http"]');
    // Avatar URL is also inside the page JSON (image requests are blocked, so
    // the avatar <img> may not exist in the DOM)
    let jsonPic = '';
    const pm = clean.match(/"profile_pic_url"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (pm) { try { jsonPic = JSON.parse('"' + pm[1] + '"').replace(/\\\//g, '/'); } catch (_) {} }
    const cnt = (re) => { const m = clean.match(re); return m ? m[1] : null; };
    const bioMatch = clean.match(/"biography"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    let bio = '';
    if (bioMatch) { try { bio = JSON.parse('"' + bioMatch[1] + '"'); } catch (_) {} }
    // Text fallback: "17.6M followers" / "452 posts"
    const tf = text.match(/([\d.,]+\s*[KMB]?)\s*followers?/i);
    const tp = text.match(/([\d.,]+\s*[KMB]?)\s*posts?/i);
    return {
      text,
      url: location.href,
      pic: (avatarImg && avatarImg.getAttribute('src')) || jsonPic || (img ? (img.getAttribute('src') || '') : ''),
      bio,
      verified: /"is_verified"\s*:\s*true/.test(clean) || /"verified"\s*:\s*true/.test(clean),
      followers: cnt(/"edge_followed_by"\s*:\s*\{\s*"count"\s*:\s*(\d+)/) || (tf ? tf[1].replace(/\s+/g, '') : null),
      following: cnt(/"edge_follow"\s*:\s*\{\s*"count"\s*:\s*(\d+)/),
      posts: cnt(/"edge_owner_to_timeline_media"\s*:\s*\{\s*"count"\s*:\s*(\d+)/) || (tp ? tp[1].replace(/\s+/g, '') : null)
    };
  }).catch(() => null);

  if (!d) return { state: 'unknown', evidence: 'embed_eval_failed', status };

  const t = d.text || '';
  const removed = /may be broken|may have been removed|page isn'?t available|Sorry, this page/i.test(t);
  const priv    = /this account is private|account is private/i.test(t);
  const statsText = /[\d.,]+\s*[KMB]?\s*(followers?|posts?|following)/i.test(t);

  let state = 'unknown';
  let evidence = 'embed_no_signal';

  if (removed) {
    state = 'gone';
    evidence = 'embed_removed';
  } else if (statsText || priv || d.followers !== null) {
    state = 'active';
    evidence = d.followers !== null ? 'embed_profile' : 'embed_text';
  }

  console.log(`[embed] ${username}: ${state} (${evidence}) http=${status} f=${d.followers ?? '-'} p=${d.posts ?? '-'}`);

  return {
    state,
    evidence,
    status,
    followers: d.followers,
    following: d.following,
    posts: d.posts,
    pic: d.pic,
    bio: d.bio,
    verified: d.verified
  };
}

// One probe -> { state: 'active' | 'gone' | 'blocked' | 'unknown', evidence, ...stats }
async function probeOnce(browser, username) {
  let page;
  try {
    page = await newIgPage(browser);

    let httpStatus = 0;
    try {
      const resp = await page.goto(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
      httpStatus = resp ? resp.status() : 0;
    } catch (e) {
      console.warn(`[probe] ${username} navigation warn:`, e.message);
    }

    await sleep(2500);

    const data = await page.evaluate((user) => {
      const contentOf = (sel) => {
        const el = document.querySelector(sel);
        return el ? (el.getAttribute('content') || '') : '';
      };
      const html = document.documentElement ? document.documentElement.innerHTML : '';
      const pageText = document.body && document.body.innerText ? document.body.innerText.slice(0, 2500) : '';
      const bioMatch = html.match(/"biography"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      let bio = '';
      if (bioMatch) {
        try { bio = JSON.parse('"' + bioMatch[1] + '"'); } catch (_) { bio = bioMatch[1].replace(/\\n/g, '\n'); }
      }
      const countFrom = (re) => {
        const m = html.match(re);
        return m ? m[1] : null;
      };
      let verified = false;
      try {
        if (/"is_verified"\s*:\s*true/.test(html)) verified = true;
        if (!verified && /"verified"\s*:\s*true/.test(html)) verified = true;
        if (!verified && document.querySelector('svg[aria-label="Verified"]')) verified = true;
      } catch (_) {}
      let unavailableHint = false;
      let inactiveFlag = false;
      let htmlHasProfile = false;
      try {
        unavailableHint = /page isn'?t available|Sorry, this page|link you followed may be broken|page may have been removed/i.test(pageText);
        inactiveFlag = /"is_active"\s*:\s*false|"user_not_found"/.test(html);
        const esc = String(user).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        htmlHasProfile = new RegExp('"username"\\s*:\\s*"' + esc + '"', 'i').test(html);
      } catch (_) {}
      return {
        unavailableHint,
        inactiveFlag,
        htmlHasProfile,
        ogDesc: contentOf('meta[property="og:description"]'),
        metaDesc: contentOf('meta[name="description"]'),
        ogImg: contentOf('meta[property="og:image"]'),
        url: location.href,
        pageText,
        bio,
        verified,
        jsonCounts: {
          followers: countFrom(/"edge_followed_by"\s*:\s*\{\s*"count"\s*:\s*(\d+)/) || countFrom(/"follower_count"\s*:\s*(\d+)/),
          following: countFrom(/"edge_follow"\s*:\s*\{\s*"count"\s*:\s*(\d+)/) || countFrom(/"following_count"\s*:\s*(\d+)/),
          posts: countFrom(/"edge_owner_to_timeline_media"\s*:\s*\{\s*"count"\s*:\s*(\d+)/) || countFrom(/"media_count"\s*:\s*(\d+)/)
        }
      };
    }, username).catch(() => null);

    if (!data) return { state: 'blocked', evidence: 'page_eval_failed', httpStatus, banned: false };

    const raw = data.ogDesc || data.metaDesc || '';
    console.log(`[check] ${username} description:`, raw.substring(0, 100));

    const numPat = '([\\d,.]+\\s*[KMBkmb]?)';
    const parseStats = (text) => {
      if (!text) return { followers: null, following: null, posts: null };
      const fMatch  = text.match(new RegExp(numPat + '\\s*Followers?', 'i'));
      const foMatch = text.match(new RegExp(numPat + '\\s*Following', 'i'));
      const pMatch  = text.match(new RegExp(numPat + '\\s*Posts?', 'i'));
      return {
        followers: fMatch  ? parseNum(fMatch[1].replace(/\s+/g, ''))  : null,
        following: foMatch ? parseNum(foMatch[1].replace(/\s+/g, '')) : null,
        posts:     pMatch  ? parseNum(pMatch[1].replace(/\s+/g, ''))   : null
      };
    };

    const fromOg   = parseStats(data.ogDesc);
    const fromMeta = parseStats(data.metaDesc);
    const jc       = data.jsonCounts || {};

    const toInt = (v) => {
      if (v === null || v === undefined || v === '') return null;
      const n = typeof v === 'number' ? v : parseNum(String(v));
      if (n === null || n === undefined || n === '') return null;
      const i = parseInt(n, 10);
      return Number.isFinite(i) ? i : null;
    };
    const pick = (...vals) => {
      for (const v of vals) {
        if (v !== null && v !== undefined && v !== '') return v;
      }
      return null;
    };

    let followers = toInt(pick(fromOg.followers, fromMeta.followers, jc.followers));
    let following = toInt(pick(fromOg.following, fromMeta.following, jc.following));
    let posts     = toInt(pick(fromOg.posts,     fromMeta.posts,     jc.posts));
    let bio       = data.bio || '';

    const onLoginWall = /\/accounts\/login/i.test(data.url || '') || /Log in to Instagram/i.test(data.pageText || '');
    const pageUnavailable = /page isn'?t available|Sorry, this page|link you followed may be broken|page may have been removed/i.test(
      (data.pageText || '') + ' ' + (data.ogDesc || '') + ' ' + (data.metaDesc || '')
    ) || !!data.unavailableHint;
    const hasPositiveStats = (followers || 0) > 0 || (following || 0) > 0 || (posts || 0) > 0;
    const hasAnyCounters   = followers !== null || following !== null || posts !== null;

    // Ask the profile JSON endpoint whenever the page looks incomplete
    const suspicious = onLoginWall || pageUnavailable || !!data.inactiveFlag || !hasAnyCounters || !hasPositiveStats;

    let api = null;
    if (suspicious) {
      api = await page.evaluate(async (user) => {
        try {
          const r = await fetch(`https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(user)}`, {
            headers: {
              'x-ig-app-id': '936619743392459',
              'x-requested-with': 'XMLHttpRequest',
              'accept': '*/*'
            },
            credentials: 'include'
          });
          const ct = (r.headers.get('content-type') || '').toLowerCase();
          const text = await r.text();
          let json = null;
          try { json = JSON.parse(text); } catch (_) {}
          const isJson = ct.includes('json') || json !== null;
          const msg = json ? String(json.message || '') : '';
          const u = (json && json.data && json.data.user) || null;
          return {
            status: r.status,
            isJson,
            contentType: ct,
            message: msg,
            requireLogin: !!(json && (json.require_login === true || /login_required/i.test(msg) || /checkpoint/i.test(String(json.error_type || '')))),
            userNotFound: /user_not_found/i.test(msg) || !!(json && json.status === 'fail' && /not.?found/i.test(msg)),
            userInactive: !!(u && u.is_active === false),
            user: u ? {
              followers: u.edge_followed_by ? u.edge_followed_by.count : (u.follower_count ?? null),
              following: u.edge_follow ? u.edge_follow.count : (u.following_count ?? null),
              posts: u.edge_owner_to_timeline_media ? u.edge_owner_to_timeline_media.count : (u.media_count ?? null),
              pic: u.profile_pic_url_hd || u.profile_pic_url || '',
              bio: u.biography || '',
              verified: !!u.is_verified
            } : null
          };
        } catch (e) {
          return { error: String((e && e.message) || e) };
        }
      }, username).catch(() => null);
    }

    let state = 'unknown';
    let evidence = '';

    if (api && api.user) {
      // Real JSON answer with a user object -> account is alive.
      state = 'active';
      evidence = 'api_user';
      const u = api.user;
      if (u.followers != null) followers = toInt(u.followers);
      if (u.following != null) following = toInt(u.following);
      if (u.posts != null)     posts     = toInt(u.posts);
      if (!data.ogImg && u.pic) data.ogImg = u.pic;
      if (!bio && u.bio) bio = u.bio;
      if (u.verified) data.verified = true;
    } else if (api && api.userInactive) {
      // Real JSON says the account is deactivated / disabled.
      state = 'gone';
      evidence = 'api_inactive';
    } else if (hasPositiveStats) {
      // Page itself carries follower counters -> definitely alive.
      state = 'active';
      evidence = 'page_stats';
    } else if (api && api.isJson && !api.requireLogin && (api.userNotFound || api.status === 404)) {
      // Real JSON "user_not_found" (only possible with a session cookie / proxy).
      state = 'gone';
      evidence = 'api_user_not_found';
    } else if (api && api.isJson && api.requireLogin) {
      state = 'blocked';
      evidence = 'api_login_required';
    } else if (onLoginWall) {
      // Instagram redirected us to the login page -> blocked, not banned.
      state = 'blocked';
      evidence = 'login_wall';
    } else if (pageUnavailable) {
      // Could be a real ban OR an anti-bot 404 — only the JSON answer above can
      // tell the difference, and we don't have one. Never alert on this alone.
      state = 'blocked';
      evidence = 'page_unavailable';
    } else if (!api || api.error || !api.isJson) {
      state = 'blocked';
      evidence = api ? `api_http_${api.status}_not_json` : 'no_api_reply';
    } else if (data.htmlHasProfile) {
      state = 'active';
      evidence = 'page_html';
    } else {
      state = 'unknown';
      evidence = 'no_signal';
    }

    // Normal profile page is login-walled from datacenter IPs -> ask the
    // anonymous embed page, which does give a real verdict (see probeEmbed).
    if (state === 'blocked' || state === 'unknown') {
      const emb = await probeEmbed(page, username).catch(() => null);
      if (emb && emb.state !== 'unknown') {
        state = emb.state;
        evidence = `embed:${emb.evidence}`;
        if (emb.followers !== null && emb.followers !== undefined) followers = toInt(emb.followers);
        if (emb.following !== null && emb.following !== undefined) following = toInt(emb.following);
        if (emb.posts !== null && emb.posts !== undefined)         posts     = toInt(emb.posts);
        if (emb.pic && !data.ogImg) data.ogImg = emb.pic;
        if (emb.bio && !bio) bio = emb.bio;
        if (emb.verified) data.verified = true;
      } else if (emb) {
        evidence = `embed:${emb.evidence}`;
      }
    }

    console.log(`[probe] ${username}: state=${state} (${evidence}) http=${httpStatus} api=${api ? api.status + (api.isJson ? '/json' : '/html') : 'n/a'} f=${followers} fo=${following} p=${posts}`);

    // Profile pic via the browser session (only useful when the account is alive)
    let profilePic = null;
    if (state === 'active' && data.ogImg) {
      try {
        const b64 = await page.evaluate(async (url) => {
          return new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', url, true);
            xhr.responseType = 'arraybuffer';
            xhr.onload = () => {
              if (xhr.status === 200) {
                const bytes = new Uint8Array(xhr.response);
                let binary = '';
                for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
                resolve(btoa(binary));
              } else {
                resolve(null);
              }
            };
            xhr.onerror = () => resolve(null);
            xhr.timeout = 8000;
            xhr.ontimeout = () => resolve(null);
            xhr.send();
          });
        }, data.ogImg);

        if (b64) {
          profilePic = Buffer.from(b64, 'base64');
          console.log(`[check] ${username} profile pic fetched via XHR (${profilePic.length} bytes)`);
        }
      } catch (e) {
        console.log(`[check] ${username} XHR pic failed:`, e.message);
      }
    }

    return {
      state,
      evidence,
      banned: state === 'gone',
      followers,
      following,
      posts,
      profilePic,
      bio,
      isVerified: !!data.verified,
      httpStatus,
      apiStatus: api ? api.status : null,
      apiIsJson: api ? !!api.isJson : false
    };
  } catch (err) {
    console.error(`[probe] ${username} failed:`, err.message);
    return null;
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

// ─── Canary: is Instagram answering us normally right now? ───────────────────
let canaryCache = { ok: false, at: 0, evidence: 'not_checked' };

async function canaryHealthy(browser, force = false) {
  if (!force && Date.now() - canaryCache.at < CANARY_TTL_MS) return canaryCache.ok;

  const r = await probeOnce(browser, CANARY_USERNAME).catch(() => null);
  const ok = !!(r && r.state === 'active');
  canaryCache = {
    ok,
    at: Date.now(),
    evidence: r ? `${r.state} (${r.evidence})` : 'probe_failed'
  };

  if (ok) {
    console.log(`[canary] @${CANARY_USERNAME} -> active — checker is healthy`);
  } else {
    console.warn(`[canary] @${CANARY_USERNAME} -> ${canaryCache.evidence} — Instagram is blocking this server, ban alerts paused`);
  }
  return ok;
}

// ─── Single check (with browser lock + canary guard) ─────────────────────────
async function checkOnce(username) {
  return withBrowserLock(async () => {
    let browser;
    try {
      browser = await launchBrowser();
      const r = await probeOnce(browser, username);
      if (!r) return null;

      if (r.state === 'gone') {
        const ok = await canaryHealthy(browser);
        if (!ok) {
          return {
            ...r,
            state: 'blocked',
            evidence: `canary_failed(${r.evidence})`,
            banned: false
          };
        }
      }
      return r;
    } catch (err) {
      console.error(`[check] Puppeteer error for ${username}:`, err.message);
      return null;
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  });
}

// ─── Confirmation state: never alert on a single "gone" verdict ──────────────
const goneStrikes = new Map(); // username -> { count, lastAt }

async function check(username, opts = {}) {
  const retries     = opts.retries || 2;
  const fastConfirm = !!opts.fastConfirm;

  let r = null;
  for (let i = 0; i < retries; i++) {
    r = await checkOnce(username);
    if (r && r.state !== 'unknown') break;
    if (i < retries - 1) await sleep(2500);
  }

  if (!r || r.state === 'unknown' || r.state === 'blocked') return null;

  if (r.state === 'active') {
    goneStrikes.delete(username);
    return { ...r, banned: false, pending: false, strikes: 0 };
  }

  // state === 'gone'
  const now  = Date.now();
  const prev = goneStrikes.get(username);
  let count  = prev ? prev.count : 0;

  if (fastConfirm) {
    // Commands (`,watch`, `,status`, `,check`…) ask twice in the same call so
    // the user gets a straight answer instead of a pending one.
    await sleep(3500);
    const again = await checkOnce(username);
    if (again && again.state === 'active') {
      goneStrikes.delete(username);
      return { ...again, banned: false, pending: false, strikes: 0 };
    }
    if (again && again.state === 'gone') count = CONFIRM_COUNT;
  } else if (!prev || now - prev.lastAt >= CONFIRM_GAP_MS) {
    count = Math.min(count + 1, CONFIRM_COUNT);
  }

  goneStrikes.set(username, { count, lastAt: now });

  const confirmed = count >= CONFIRM_COUNT;
  console.log(`[confirm] ${username}: gone verdict ${count}/${CONFIRM_COUNT}${confirmed ? ' -> CONFIRMED banned' : ' (waiting for next check)'}`);

  return { ...r, banned: confirmed, pending: !confirmed, strikes: count };
}

// ─── Diagnostic probe (for ,diag) ────────────────────────────────────────────
async function diagProbe(username) {
  return withBrowserLock(async () => {
    let browser;
    try {
      browser = await launchBrowser();
      const r = await probeOnce(browser, username);
      let canary = null;
      if (r && r.state === 'gone') canary = await canaryHealthy(browser, true);
      return { result: r, canary };
    } catch (e) {
      return { error: e.message };
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  });
}
// ─── Helpers ──────────────────────────────────────────────────────────────────
function formatTimestamp(date) {
  return `<t:${Math.floor(date.getTime() / 1000)}:f>`;
}

function formatTimeTaken(startTime) {
  const diff = Math.abs(Date.now() - startTime);
  const hrs  = Math.floor(diff / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  const secs = Math.floor((diff % 60000) / 1000);
  const parts = [];
  if (hrs > 0)  parts.push(`${hrs} hour${hrs !== 1 ? 's' : ''}`);
  if (mins > 0) parts.push(`${mins} minute${mins !== 1 ? 's' : ''}`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs} second${secs !== 1 ? 's' : ''}`);
  return parts.join(', ');
}

function fmtNum(n) {
  if (!n) return '0';
  const num = parseInt(n);
  if (isNaN(num)) return '0';
  if (num >= 1000000000) return (num / 1000000000).toFixed(1).replace(/\.0$/, '') + 'B';
  if (num >= 1000000)    return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1000)       return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return num.toLocaleString();
}

// Get or create alert channel
async function getAlertChannel(guild, type) {
  const id   = type === 'ban' ? channelConfig.banChannelId : channelConfig.unbanChannelId;
  const name = type === 'ban' ? '🔴ban-alerts' : '🟢unban-alerts';

  if (id) {
    const existing = guild.channels.cache.get(id);
    if (existing) return existing;
  }

  // Create channel
  try {
    const ch = await guild.channels.create({
      name,
      type: ChannelType.GuildText,
      permissionOverwrites: [
        { id: guild.roles.everyone, deny: [PermissionFlagsBits.SendMessages] }
      ]
    });
    if (type === 'ban')   channelConfig.banChannelId   = ch.id;
    else                  channelConfig.unbanChannelId = ch.id;
    saveChannels();
    return ch;
  } catch (err) {
    console.error(`[channel] Failed to create ${name}:`, err.message);
    return null;
  }
}

async function sendErrorDM(userId, errorMessage) {
  try {
    const user = await client.users.fetch(userId);
    await user.send({ embeds: [
      new EmbedBuilder()
        .setTitle('❌ Error')
        .setDescription(`\`\`\`${errorMessage}\`\`\``)
        .setColor(0xFFFFFF)
    ]});
  } catch (_) {}
}

// Notify all DM-enabled users
async function notifyDmUsers(username, text) {
  try {
    const users = await db.getDmUsers();
    for (const u of users) {
      try {
        const discordUser = await client.users.fetch(u.userId);
        await discordUser.send(text);
      } catch (_) {}
    }
  } catch (_) {}
}
// ─── Screenshot card (canvas-based, no Puppeteer needed) ─────────────────────
async function takeScreenshot(username, followers, following, profilePicUrl, posts, bio, verified = false, badge = '') {
  try {
    const { renderProfileCard } = require('./card');
    return await renderProfileCard({
      username,
      posts,
      followers,
      following,
      profilePic: profilePicUrl,
      bio: bio || '',
      verified: !!verified,
      badge
    });
  } catch (err) {
    console.error('[screenshot] Card failed:', err.message);
    return null;
  }
}

// Send recovered embed
async function sendRecoveredEmbed(channel, username, followers, following, timeTaken, profilePic, posts, bio) {
  const pingText = channelConfig.pingRoleId ? `<@&${channelConfig.pingRoleId}> ` : '';
  const f  = followers ? parseInt(followers).toLocaleString() : '0';
  const fo = following ? parseInt(following).toLocaleString() : '0';

  // Text outside embed — italic style like screenshot
  await channel.send(
    `${pingText}[Account Recovered | @${username}](https://www.instagram.com/${username}/) ✅\n` +
    `*Followers: ${f} | Following: ${fo}*\n` +
    `*⏱️ Time taken: ${timeTaken}*`
  );

  // Image in separate black embed
  const buf = await takeScreenshot(username, followers, following, profilePic, posts, bio);
  if (buf) {
    const att   = new AttachmentBuilder(buf, { name: `${username}.png` });
    const embed = new EmbedBuilder().setColor(0x000000).setImage(`attachment://${username}.png`);
    return channel.send({ embeds: [embed], files: [att] });
  }
}

// Send banned embed
async function sendBannedEmbed(channel, username, timeTaken, profilePic, followers, following, posts, bio) {
  const pingText = channelConfig.pingRoleId ? `<@&${channelConfig.pingRoleId}> ` : '';
  const f  = followers ? parseInt(followers).toLocaleString() : '0';
  const fo = following ? parseInt(following).toLocaleString() : '0';

  // Text outside embed — italic style
  await channel.send(
    `${pingText}[Account Has Been Smoked! | @${username}](https://www.instagram.com/${username}/) 🔥\n` +
    `*Followers: ${f} | Following: ${fo}*\n` +
    `*⏱️ Time taken: ${timeTaken}*`
  );

  // Image in separate black embed
  const buf = await takeScreenshot(username, followers, following, profilePic, posts, bio);
  if (buf) {
    const att   = new AttachmentBuilder(buf, { name: `${username}_banned.png` });
    const embed = new EmbedBuilder().setColor(0x000000).setImage(`attachment://${username}_banned.png`);
    return channel.send({ embeds: [embed], files: [att] });
  }
}

// ─── Ready ────────────────────────────────────────────────────────────────────
client.once('clientReady', () => {
  runReady().catch((err) => console.error('[Ready] setup failed:', err?.message || err));
});

async function runReady() {
  console.log(`✅ Logged in as ${client.user.tag}`);
  console.log(`[owners] OWNER_IDS: ${JSON.stringify(OWNER_IDS)}`);
  console.log(`[owners] allowedUserIds: ${JSON.stringify(allowedUserIds)}`);

  // Load channel config from MongoDB
  await loadChannelsFromDB();

  const accounts = await db.getAccounts();
  if (accounts.length > 0) console.log(`[Restore] Resuming ${accounts.length} watch(es)...`);

  for (const acc of accounts) {
    const username  = acc.username;
    const channelId = acc.channelId;
    const startTime = new Date(acc.startTime).getTime();
    const isBan     = acc.lastStatus === 'active';
    const watchKey  = isBan ? `ban_${username}` : `unban_${username}`;
    if (activeWatches.has(watchKey)) continue;

    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel) { await db.removeAccount(username); continue; }

    if (isBan) {
      const intv = setInterval(async () => {
        try {
          if (pausedWatches.has(`ban_${username}`)) return;
          const infoa = await check(username);
          if (!infoa) return; // network error � skip this tick
          if (infoa.banned) {
            clearInterval(intv); activeWatches.delete(`ban_${username}`);
            await db.updateStatus(username, 'banned'); await db.logEvent(username, 'banned');
            const alertCh = channel.guild ? await getAlertChannel(channel.guild, 'ban') : channel;
            await sendBannedEmbed(alertCh || channel, username, formatTimeTaken(startTime), null, acc.followers, null, null, null);
            await notifyDmUsers(username, `${EM.ban} **@${username}** has been banned!`);
          }
        } catch (err) {
          await db.incrementFail(username);
          const a = await db.getAccount(username);
          if (a && a.failCount >= 5) { clearInterval(intv); activeWatches.delete(`ban_${username}`); }
        }
      }, jitterInterval());
      activeWatches.set(`ban_${username}`, intv);
      await sleep(2500 + Math.floor(Math.random() * 2500));
    } else {
      let sent = false;
      const intv = setInterval(async () => {
        try {
          if (pausedWatches.has(`unban_${username}`)) return;
          const infoa = await check(username);
          if (!infoa) return; // network error � skip this tick
          if (!infoa.banned && !infoa.pending && !sent) {
            sent = true; clearInterval(intv); activeWatches.delete(`unban_${username}`);
            if (infoa.followers) await db.updateFollowers(username, infoa.followers);
            await db.removeAccount(username); await db.logEvent(username, 'recovered');
            const alertCh = channel.guild ? await getAlertChannel(channel.guild, 'unban') : channel;
            await sendRecoveredEmbed(alertCh || channel, username, infoa.followers, infoa.following, formatTimeTaken(startTime), infoa.profilePic, infoa.posts, infoa.bio);
            await notifyDmUsers(username, `${EM.unban} **@${username}** has been recovered!`);
          }
        } catch (err) {
          await db.incrementFail(username);
          const a = await db.getAccount(username);
          if (a && a.failCount >= 5) { clearInterval(intv); activeWatches.delete(`unban_${username}`); }
        }
      }, jitterInterval());
      activeWatches.set(`unban_${username}`, intv);
      await sleep(2500 + Math.floor(Math.random() * 2500));
    }
  }

  // Follower tracking interval
  setInterval(async () => {    try {
      const tracks = await db.getFollowerTracks();
      for (const track of tracks) {
        try {
          const info = await check(track.username);
          if (!info.followers) continue;
          const current = parseInt(info.followers), previous = track.followers;
          const diff = Math.abs(current - previous);
          if (diff >= track.threshold) {
            const ch = await client.channels.fetch(track.channelId).catch(() => null);
            if (ch) {
              const dir = current > previous ? '📈' : '📉';
              await ch.send({ embeds: [new EmbedBuilder().setTitle(`${dir} Follower Change | @${track.username}`).setDescription(`**${fmtNum(previous)}** → **${fmtNum(current)}** (${current > previous ? '+' : ''}${fmtNum(current - previous)})`).setColor(0xFFFFFF)] });
              await db.logEvent(track.username, 'followers_change', `${previous} → ${current}`);
            }
            await db.updateFollowerTrackCount(track.username, current);
          }
        } catch (_) {}
      }
    } catch (_) {}
  }, jitterInterval());

  // ── Verify tracking interval ────────────────────────────────────────────────
  setInterval(async () => {
    try {
      const tracks = await db.getVerifyTracks();
      for (const track of tracks) {
        try {
          const info = await check(track.username);
          if (!info) continue; // network error — skip
          if (info.isVerified) {
            // Account got verified!
            await db.removeVerifyTrack(track.username);
            await db.logEvent(track.username, 'verified', 'Account got verified');

            // Get verify alert channel
            let alertCh = null;
            if (channelConfig.verifyChannelId) {
              alertCh = await client.channels.fetch(channelConfig.verifyChannelId).catch(() => null);
            }
            if (!alertCh) {
              alertCh = await client.channels.fetch(track.channelId).catch(() => null);
            }
            if (!alertCh) continue;

            const pingText = channelConfig.pingRoleId ? `<@&${channelConfig.pingRoleId}> ` : '';
            await alertCh.send(
              `${pingText}Account Verified | ${track.username} ✅🔵\n` +
              `${EM.time} Time taken: ${formatTimeTaken(new Date(track.startTime).getTime())}`
            );

            // Send screenshot with blue tick
            const buf = await takeScreenshot(track.username, info.followers, info.following, info.profilePic, info.posts, info.bio, true);
            if (buf) {
              const att   = new AttachmentBuilder(buf, { name: `${track.username}_verified.png` });
              const embed = new EmbedBuilder().setColor(0xFFFFFF).setImage(`attachment://${track.username}_verified.png`);
              await alertCh.send({ embeds: [embed], files: [att] });
            }

            await notifyDmUsers(track.username, `✅🔵 **@${track.username}** got verified!`);
          }
        } catch (_) {}
      }
    } catch (_) {}
  }, jitterInterval());
}

// ─── Message Handler ──────────────────────────────────────────────────────────
client.on('messageCreate', (message) => {
  handleMessage(message).catch((err) => {
    console.error('[cmd] handler error:', err?.message || err);
  });
});

async function handleMessage(message) {
  if (message.author.bot) return;

  const isOwner   = OWNER_IDS.includes(message.author.id);
  const isAllowed = isOwner || allowedUserIds.includes(message.author.id);

  const hasPrefix = message.content.startsWith(PREFIX);

  // If no prefix — only owners and premium users can proceed
  if (!hasPrefix) {
    if (!isOwner) {
      const isPremium = await db.isPremium(message.author.id);
      if (!isPremium) return;
    }
    // Make sure it looks like a command word (not random chat)
    if (!message.content.match(/^\w/)) return;
  }

  const content = hasPrefix
    ? message.content.slice(PREFIX.length).trim()
    : message.content.trim();

  if (!content) return;

  const args    = content.split(/\s+/);
  const command = args[0].toLowerCase();
  const rest    = args.slice(1);

  console.log(`[cmd] user=${message.author.id} isOwner=${isOwner} guild=${message.guild?.id} cmd=${command}`);

  // Maintenance mode — only owners can use commands
  if (MAINTENANCE && !isOwner) {
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(' Bot Under Maintenance')
        .setDescription('The bot is currently under maintenance.\nPlease try again later.')
        .setColor(0xFFA500)
        .setFooter({ text: 'We\'ll be back soon!' })
    ]});
  }

  // Guild access check — owners bypass always, DMs bypass
  if (message.guild && !isOwner) {
    const guildOk = await db.hasGuildAccess(message.guild.id);
    console.log(`[cmd] guildAccess=${guildOk} for ${message.guild.id}`);
    if (!guildOk) {
      // Allow guildaccess command even without access so owner can authorize
      if (command !== 'guildaccess') return;
    }
  }

  // ── mon / moff — maintenance mode ────────────────────────────────────────────
  if (command === 'mon') {
    if (!isOwner) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Owner Only').setDescription('Only bot owners can use this.').setColor(0xFFFFFF)] });
    MAINTENANCE = true;
    // Update bot status to show maintenance
    client.user.setPresence({
      status: 'dnd',
      activities: [{ name: ' Under Maintenance', type: 4 }]
    });
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(' Maintenance Mode ON')
        .setDescription('Bot is now in maintenance mode.\nOnly owners can use commands.\n\nUse `,moff` to turn off.')
        .setColor(0xFFA500)
    ]});
  }

  else if (command === 'moff') {
    if (!isOwner) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Owner Only').setDescription('Only bot owners can use this.').setColor(0xFFFFFF)] });
    MAINTENANCE = false;
    // Restore normal status
    client.user.setPresence({
      status: 'online',
      activities: [{ name: 'Instagram Monitor', type: 3 }]
    });
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(' Maintenance Mode OFF')
        .setDescription('Bot is back online!\nAll commands are now available.')
        .setColor(0x00FF7F)
    ]});
  }

  // ── guildaccess ───────────────────────────────────────────────────────────────
  else if (command === 'guildaccess') {
    return require('./commands/guildaccess')({ message, rest, db, client, OWNER_IDS, PREFIX });
  }

  // ── invite ────────────────────────────────────────────────────────────────────
  else if (command === 'invite') {
    return require('./commands/invite')({ message, client, PREFIX });
  }

  // ── givepremium ───────────────────────────────────────────────────────────────
  else if (command === 'givepremium') {
    return require('./commands/premium')({ message, rest, db, client, OWNER_IDS, PREFIX });
  }

  // ── noprefix ──────────────────────────────────────────────────────────────────
  else if (command === 'noprefix') {
    return require('./commands/noprefix')({ message, rest, db, client, OWNER_IDS, PREFIX });
  }

  // ── price ─────────────────────────────────────────────────────────────────────
  else if (command === 'price') {
    return require('./commands/price')({ message });
  }

  // ── nick ──────────────────────────────────────────────────────────────────────
  else if (command === 'nick') {
    return require('./commands/nick')({ message, rest, OWNER_IDS, allowedUserIds });
  }

  // ── pfp ───────────────────────────────────────────────────────────────────────
  else if (command === 'pfp') {
    return require('./commands/pfp')({ message, rest, client, OWNER_IDS, PREFIX });
  }

  // ── setstatus ─────────────────────────────────────────────────────────────────
  else if (command === 'setstatus') {
    return require('./commands/setstatus')({ message, rest, client, OWNER_IDS, PREFIX });
  }

  // ── update ────────────────────────────────────────────────────────────────────
  else if (command === 'update') {
    return require('./commands/update')({ message, rest, db, client, OWNER_IDS, PREFIX });
  }

  // ── serverlist ────────────────────────────────────────────────────────────────
  else if (command === 'serverlist') {
    return require('./commands/serverlist')({ message, client, OWNER_IDS });
  }

  // ── serverinfo ────────────────────────────────────────────────────────────────
  else if (command === 'serverinfo') {
    return require('./commands/serverinfo')({ message, db });
  }

  // ── watchstats ────────────────────────────────────────────────────────────────
  else if (command === 'watchstats') {
    return require('./commands/watchstats')({ message, db, activeWatches, BOT_START });
  }

  // ── top ───────────────────────────────────────────────────────────────────────
  else if (command === 'top') {
    return require('./commands/top')({ message, db });
  }

  // ── owner ─────────────────────────────────────────────────────────────────────
  else if (command === 'owner') {
    return require('./commands/owner')({ message, client, OWNER_IDS });
  }

  // ── setchannel ────────────────────────────────────────────────────────────────
  else if (command === 'setchannel') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    const type = rest[0]?.toLowerCase();
    if (!type || !['ban', 'unban', 'verify'].includes(type)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Invalid').setDescription(`Usage: \`${PREFIX}setchannel ban/unban/verify\``).setColor(0xFFFFFF)] });
    if (type === 'ban')    channelConfig.banChannelId    = message.channel.id;
    else if (type === 'unban')  channelConfig.unbanChannelId  = message.channel.id;
    else if (type === 'verify') channelConfig.verifyChannelId = message.channel.id;
    saveChannels();
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('✅ Channel Set').setDescription(`This channel → **${type} alerts**.`).setColor(0xFFFFFF)] });
  }

  // ── setping ───────────────────────────────────────────────────────────────────
  else if (command === 'setping') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    const roleId = rest[0]?.replace(/[<@&>]/g, '');
    if (!roleId) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Role').setDescription(`Usage: \`${PREFIX}setping @role\``).setColor(0xFFFFFF)] });
    channelConfig.pingRoleId = roleId;
    saveChannels();
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('✅ Ping Role Set').setDescription(`<@&${roleId}> will be pinged on alerts.`).setColor(0xFFFFFF)] });
  }

  // ── prefix ────────────────────────────────────────────────────────────────────
  else if (command === 'prefix') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    const newPrefix = rest[0];
    if (!newPrefix || newPrefix.length > 3) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Invalid Prefix').setDescription('Prefix must be 1-3 characters.').setColor(0xFFFFFF)] });
    PREFIX = newPrefix;
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('✅ Prefix Updated').setDescription(`New prefix: \`${PREFIX}\``).setColor(0xFFFFFF)] });
  }

  // ── interval ──────────────────────────────────────────────────────────────────
  else if (command === 'interval') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    const secs = parseInt(rest[0]);
    if (!secs || secs < 60) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Invalid').setDescription('Minimum 60 seconds.\nUsage: `,interval <seconds>`').setColor(0xFFFFFF)] });
    checkInterval = secs * 1000;
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('✅ Interval Updated').setDescription(`Check interval: **${secs}s**\n⚠️ Applies to new watches only.`).setColor(0xFFFFFF)] });
  }

  // ── watch ─────────────────────────────────────────────────────────────────────
  else if (command === 'watch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}watch <username>\``).setColor(0xFFFFFF)] });
    if (await db.isBlacklisted(username)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('🚫 Blacklisted').setDescription(`**@${username}** is blacklisted.`).setColor(0xFFFFFF)] });

    if (activeWatches.has(`ban_${username}`) || activeWatches.has(`unban_${username}`)) {
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle('👀 Already Watching').setDescription(`**@${username}** is already being watched.`).setColor(0xFFFFFF)] });
    }

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info      = await check(username, { fastConfirm: true });
    const startTime = Date.now();
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not verify **@${username}** — Instagram blocked this check. Run \`,diag ${username}\` to see why.`).setColor(0xFFFFFF)] });

    if (!info.banned) {
      await db.addAccount(username, message.channel.id, 'active', info.followers, message.guild?.id);
      await message.channel.send({ embeds: [
        new EmbedBuilder()
          .setTitle(`${EM.eye} Monitoring @${username}`)
          .setDescription(`Will notify here when **banned** ${EM.ban}\n\n**Followers:** ${fmtNum(info.followers)} · **Following:** ${fmtNum(info.following)}\n${EM.active} Active · Started ${formatTimestamp(new Date())}`)
          .setColor(0xFFFFFF)
          .setFooter({ text: `Checking every ${checkInterval / 1000}s` })
      ]});

      const intv = setInterval(async () => {
        try {
          const infoa = await check(username);
          if (!infoa) return; // network error � skip this tick
          if (infoa.banned) {
            clearInterval(intv); activeWatches.delete(`ban_${username}`);
            await db.updateStatus(username, 'banned');
            await db.logEvent(username, 'banned');
            const alertCh = message.guild ? await getAlertChannel(message.guild, 'ban') : message.channel;
            await sendBannedEmbed(alertCh || message.channel, username, formatTimeTaken(startTime), info.profilePic, info.followers, info.following, info.posts, info.bio);
          }
        } catch (err) {
          await db.incrementFail(username);
          const acc = await db.getAccount(username);
          if (acc && acc.failCount >= 5) { clearInterval(intv); activeWatches.delete(`ban_${username}`); }
        }
      }, jitterInterval());
      activeWatches.set(`ban_${username}`, intv);

    } else {
      await db.addAccount(username, message.channel.id, 'banned', null, message.guild?.id);
      await message.channel.send({ embeds: [
        new EmbedBuilder()
          .setTitle(`${EM.eye} Monitoring @${username}`)
          .setDescription(`Will notify here when **recovered** ${EM.unban}\n\n${EM.banned} Currently Banned · Started ${formatTimestamp(new Date())}`)
          .setColor(0xFFFFFF)
          .setFooter({ text: `Checking every ${checkInterval / 1000}s` })
      ]});

      let sent = false;
      const intv = setInterval(async () => {
        try {
          const infoa = await check(username);
          if (!infoa) return; // network error � skip this tick
          if (!infoa.banned && !infoa.pending && !sent) {
            sent = true; clearInterval(intv); activeWatches.delete(`unban_${username}`);
            if (infoa.followers) await db.updateFollowers(username, infoa.followers);
            await db.removeAccount(username);
            await db.logEvent(username, 'recovered');
            const alertCh = message.guild ? await getAlertChannel(message.guild, 'unban') : message.channel;
            await sendRecoveredEmbed(alertCh || message.channel, username, infoa.followers, infoa.following, formatTimeTaken(startTime), infoa.profilePic, infoa.posts, infoa.bio);
          }
        } catch (err) {
          await db.incrementFail(username);
          const acc = await db.getAccount(username);
          if (acc && acc.failCount >= 5) { clearInterval(intv); activeWatches.delete(`unban_${username}`); }
        }
      }, jitterInterval());
      activeWatches.set(`unban_${username}`, intv);
    }
  }

  // ── banwatch ──────────────────────────────────────────────────────────────────
  else if (command === 'banwatch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}banwatch <username>\``).setColor(0xFFFFFF)] });
    if (activeWatches.has(`ban_${username}`)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('👀 Already Watching').setDescription(`**@${username}** already on ban list.`).setColor(0xFFFFFF)] });

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info      = await check(username, { fastConfirm: true });
    const startTime = Date.now();
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Could not verify').setDescription(`Instagram blocked the check for **@${username}** (or the request timed out). Run \`,diag ${username}\` for details.`).setColor(0xFFFFFF)] });

    if (info.banned) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Already Banned').setDescription(`Use \`${PREFIX}unbanwatch ${username}\` instead.`).setColor(0xFFFFFF)] });

    await db.addAccount(username, message.channel.id, 'active', info.followers, message.guild?.id);
    await message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`${EM.eye} Monitoring @${username}`)
        .setDescription(`Will notify here when **banned** ${EM.ban}\n\n**Followers:** ${fmtNum(info.followers)} · **Following:** ${fmtNum(info.following)}\n${EM.active} Active · Started ${formatTimestamp(new Date())}`)
        .setColor(0xFFFFFF)
        .setFooter({ text: `Checking every ${checkInterval / 1000}s` })
    ]});

    const intv = setInterval(async () => {
      try {
        const infoa = await check(username);
        if (!infoa) return; // network error � skip this tick
        if (infoa.banned) {
          clearInterval(intv); activeWatches.delete(`ban_${username}`);
          await db.updateStatus(username, 'banned');
          await db.logEvent(username, 'banned');
          const alertCh = message.guild ? await getAlertChannel(message.guild, 'ban') : message.channel;
          await sendBannedEmbed(alertCh || message.channel, username, formatTimeTaken(startTime), info.profilePic, info.followers, info.following, info.posts, info.bio);
        }
      } catch (err) {
        await db.incrementFail(username);
        const acc = await db.getAccount(username);
        if (acc && acc.failCount >= 5) { clearInterval(intv); activeWatches.delete(`ban_${username}`); }
      }
    }, jitterInterval());
    activeWatches.set(`ban_${username}`, intv);
  }

  // ── unbanwatch ────────────────────────────────────────────────────────────────
  else if (command === 'unbanwatch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}unbanwatch <username>\``).setColor(0xFFFFFF)] });
    if (activeWatches.has(`unban_${username}`)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('👀 Already Watching').setDescription(`**@${username}** already on unban list.`).setColor(0xFFFFFF)] });

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info      = await check(username, { fastConfirm: true });
    const startTime = Date.now();
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Could not verify').setDescription(`Instagram blocked the check for **@${username}** (or the request timed out). Run \`,diag ${username}\` for details.`).setColor(0xFFFFFF)] });

    if (!info.banned) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Banned').setDescription(`Use \`${PREFIX}banwatch ${username}\` instead.`).setColor(0xFFFFFF)] });
    if (info.pending) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('⏳ Unconfirmed').setDescription(`**@${username}** gave a ban signal, but the second check was blocked by Instagram so it is not confirmed yet. Use \`${PREFIX}banwatch ${username}\` to keep watching, or run \`${PREFIX}diag ${username}\`.`).setColor(0xFFFFFF)] });

    await db.addAccount(username, message.channel.id, 'banned', null, message.guild?.id);
    await message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`${EM.eye} Monitoring @${username}`)
        .setDescription(`Will notify here when **recovered** ${EM.unban}\n\n${EM.banned} Currently Banned · Started ${formatTimestamp(new Date())}`)
        .setColor(0xFFFFFF)
        .setFooter({ text: `Checking every ${checkInterval / 1000}s` })
    ]});

    let sent = false;
    const intv = setInterval(async () => {
      try {
        const infoa = await check(username);
        if (!infoa) return; // network error � skip this tick
        if (!infoa.banned && !infoa.pending && !sent) {
          sent = true; clearInterval(intv); activeWatches.delete(`unban_${username}`);
          if (infoa.followers) await db.updateFollowers(username, infoa.followers);
          await db.removeAccount(username);
          await db.logEvent(username, 'recovered');
          const alertCh = message.guild ? await getAlertChannel(message.guild, 'unban') : message.channel;
          await sendRecoveredEmbed(alertCh || message.channel, username, infoa.followers, infoa.following, formatTimeTaken(startTime), infoa.profilePic, infoa.posts, infoa.bio);
        }
      } catch (err) {
        await db.incrementFail(username);
        const acc = await db.getAccount(username);
        if (acc && acc.failCount >= 5) { clearInterval(intv); activeWatches.delete(`unban_${username}`); }
      }
    }, jitterInterval());
    activeWatches.set(`unban_${username}`, intv);
  }

  // ── unwatch ───────────────────────────────────────────────────────────────────
  else if (command === 'unwatch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}unwatch <username>\``).setColor(0xFFFFFF)] });

    const banKey = `ban_${username}`, unbanKey = `unban_${username}`;
    const wasBan = activeWatches.has(banKey), wasUnban = activeWatches.has(unbanKey);

    if (!wasBan && !wasUnban) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Watching').setDescription(`**@${username}** is not being watched.`).setColor(0xFFFFFF)] });

    if (wasBan)   { clearInterval(activeWatches.get(banKey));   activeWatches.delete(banKey); }
    if (wasUnban) { clearInterval(activeWatches.get(unbanKey)); activeWatches.delete(unbanKey); }
    await db.removeAccount(username);

    return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`🛑 Stopped | @${username}`).setDescription(`Watch stopped.`).setColor(0xFFFFFF)] });
  }

  // ── clearlist ─────────────────────────────────────────────────────────────────
  else if (command === 'clearlist') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    let count = 0;
    for (const [key, intv] of activeWatches) {
      clearInterval(intv);
      activeWatches.delete(key);
      count++;
    }
    const accounts = await db.getAccounts();
    for (const acc of accounts) await db.removeAccount(acc.username);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('🗑️ Cleared').setDescription(`Stopped **${count}** watches and cleared DB.`).setColor(0xFFFFFF)] });
  }

  // ── banlist ───────────────────────────────────────────────────────────────────
  else if (command === 'banlist') {
    const list = await db.getBanWatchList();
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(' Ban Watch List')
        .setDescription(list.length ? list.map((a, i) => `\`${i + 1}.\` @${a.username}`).join('\n') : '*Empty*')
        .setColor(0xFFFFFF)
        .setFooter({ text: `${list.length} account${list.length !== 1 ? 's' : ''}` })
    ]});
  }

  // ── unbanlist ─────────────────────────────────────────────────────────────────
  else if (command === 'unbanlist') {
    const list = await db.getUnbanWatchList();
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(' Unban Watch List')
        .setDescription(list.length ? list.map((a, i) => `\`${i + 1}.\` @${a.username}`).join('\n') : '*Empty*')
        .setColor(0xFFFFFF)
        .setFooter({ text: `${list.length} account${list.length !== 1 ? 's' : ''}` })
    ]});
  }

  // ── watchlist — both lists in one embed ───────────────────────────────────────
  else if (command === 'watchlist') {
    const banList   = await db.getBanWatchList();
    const unbanList = await db.getUnbanWatchList();
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle('📋 Watch List')
        .addFields(
          { name: `${EM.active} Ban Watch (${banList.length})`,   value: banList.length   ? banList.map(a   => `• @${a.username}`).join('\n') : '*Empty*', inline: true },
          { name: `${EM.banned} Unban Watch (${unbanList.length})`, value: unbanList.length ? unbanList.map(a => `• @${a.username}`).join('\n') : '*Empty*', inline: true }
        )
        .setColor(0xFFFFFF)
        .setFooter({ text: `Total: ${banList.length + unbanList.length}` })
    ]});
  }

  // ── status ────────────────────────────────────────────────────────────────────
  else if (command === 'status') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}status <username>\``).setColor(0xFFFFFF)] });

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info = await check(username, { fastConfirm: true });
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Could not verify').setDescription(`Instagram blocked the check for **@${username}** (or the request timed out). Run \`,diag ${username}\` for details.`).setColor(0xFFFFFF)] });

    const acc = await db.getAccount(username);
    const watching = activeWatches.has(`ban_${username}`) || activeWatches.has(`unban_${username}`);

    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`📊 Status | @${username}`)
        .setDescription(
          `**Status:** ${info.banned ? '🔴 Banned' : (info.pending ? '⏳ Unconfirmed' : '🟢 Active')}\n` +
          `**Followers:** ${fmtNum(info.followers)} · **Following:** ${fmtNum(info.following)} · **Posts:** ${fmtNum(info.posts)}\n` +
          `**Watching:** ${watching ? '✅ Yes' : '❌ No'}` +
          (acc ? `\n**Since:** ${formatTimestamp(new Date(acc.startTime))}` : '')
        )
        .setColor(0xFFFFFF)
    ]});
  }

  // ── check — info + screenshot, no watch ──────────────────────────────────────
  else if (command === 'check') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}check <username>\``).setColor(0xFFFFFF)] });

    const loading = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Fetching **@${username}**...`).setColor(0xFFFFFF)] });
    const info    = await check(username, { fastConfirm: true });
    await loading.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not verify **@${username}** — Instagram did not return a usable answer this time. Run \`,diag ${username}\` and try again in a minute.`).setColor(0xFFFFFF)] });

    if (info.banned) {
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`${EM.banned} Banned | @${username}`).setDescription('This account is currently banned.').setColor(0xFFFFFF)] });
    }

    await message.channel.send(
      `@${username} · ${fmtNum(info.followers)} followers · ${fmtNum(info.following)} following · ${fmtNum(info.posts)} posts`
    );
    const buf = await takeScreenshot(username, info.followers, info.following, info.profilePic, info.posts, info.bio);
    if (buf) {
      const att   = new AttachmentBuilder(buf, { name: `${username}.png` });
      const embed = new EmbedBuilder().setColor(0xFFFFFF).setImage(`attachment://${username}.png`);
      return message.channel.send({ embeds: [embed], files: [att] });
    }
  }

  // ── diag — show exactly what Instagram answered (used to verify the checker) ──
  else if (command === 'diag') {
    const username = (rest[0] || CANARY_USERNAME).toLowerCase();
    const loading  = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Probing **@${username}**...`).setColor(0xFFFFFF)] });
    const out = await diagProbe(username).catch((e) => ({ error: e.message }));
    await loading.delete().catch(() => {});

    if (out.error || !out.result) {
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Probe failed').setDescription(`\`\`\`${out.error || 'no result'}\`\`\``).setColor(0xFFFFFF)] });
    }

    const r = out.result;
    const verdict = { active: 'Active', gone: 'Gone (ban/deleted)', blocked: 'Blocked by Instagram', unknown: 'Unknown' }[r.state] || r.state;
    const lines = [
      `**Verdict:** ${verdict}`,
      `**Evidence:** \`${r.evidence || '-'}\``,
      `**Page HTTP:** ${r.httpStatus || '-'} · **API HTTP:** ${r.apiStatus ?? '-'}${r.apiIsJson ? ' (JSON)' : ' (not JSON)'}`,
      `**Stats:** ${fmtNum(r.followers)} / ${fmtNum(r.following)} / ${fmtNum(r.posts)}`,
      `**Canary check:** ${out.canary === null ? 'not needed' : (out.canary ? 'healthy' : 'FAILED — Instagram is blocking this server')}`,
      `**Auth:** session cookie: ${IG_SESSIONID ? 'yes' : 'no'} · proxy: ${IG_PROXY ? 'yes' : 'no'}`,
      `**Confirm rule:** ${CONFIRM_COUNT} gone verdicts, ${Math.round(CONFIRM_GAP_MS / 1000)}s apart`
    ];

    return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`🔬 Diag | @${username}`).setDescription(lines.join('\n')).setColor(0xFFFFFF)] });
  }

  // ── stats ─────────────────────────────────────────────────────────────────────
  else if (command === 'stats') {
    const s = await db.getStats();
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle('📈 Bot Stats')
        .setDescription(
          `**Currently Watching:** ${s.totalWatched}\n` +
          `**Total Banned:** ${s.totalBanned}\n` +
          `**Total Recovered:** ${s.totalRecovered}\n` +
          `**Active Intervals:** ${activeWatches.size}\n` +
          `**Check Interval:** ${checkInterval / 1000}s\n` +
          `**Prefix:** \`${PREFIX}\``
        )
        .setColor(0xFFFFFF)
    ]});
  }

  // ── watchtime ─────────────────────────────────────────────────────────────────
  else if (command === 'watchtime') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}watchtime <username>\``).setColor(0xFFFFFF)] });

    const acc = await db.getAccount(username);
    if (!acc) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Found').setDescription(`**@${username}** is not being watched.`).setColor(0xFFFFFF)] });

    const elapsed = formatTimeTaken(new Date(acc.startTime).getTime());
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`⏱️ Watch Time | @${username}`)
        .setDescription(`Watching for **${elapsed}**\nStarted: ${formatTimestamp(new Date(acc.startTime))}`)
        .setColor(0xFFFFFF)
    ]});
  }

  // ── retry ─────────────────────────────────────────────────────────────────────
  else if (command === 'retry') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}retry <username>\``).setColor(0xFFFFFF)] });
    const acc = await db.getAccount(username);
    if (!acc) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Found').setDescription(`**@${username}** not in DB.`).setColor(0xFFFFFF)] });
    await db.resetFail(username);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('🔄 Reset').setDescription(`Fail count reset for **@${username}**.`).setColor(0xFFFFFF)] });
  }

  else if (command === 'help') {
    return require('./commands/help')({ message, client, PREFIX, isOwner, checkInterval });
  }

  // ── verifywatch ───────────────────────────────────────────────────────────────
  else if (command === 'verifywatch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}verifywatch <username>\``).setColor(0xFFFFFF)] });

    // Check if already watching
    const existing = await db.getVerifyTrack(username);
    if (existing) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('👀 Already Watching').setDescription(`**@${username}** is already on verify watch.`).setColor(0xFFFFFF)] });

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info = await check(username, { fastConfirm: true });
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription('Could not fetch account. Try again.').setColor(0xFFFFFF)] });

    // Already verified — don't add
    if (info.isVerified) {
      return message.channel.send({ embeds: [
        new EmbedBuilder()
          .setTitle('✅ Already Verified')
          .setDescription(`**@${username}** is already verified. No need to watch.`)
          .setColor(0xFFFFFF)
      ]});
    }

    // Account doesn't exist / banned
    if (info.banned) {
      return message.channel.send({ embeds: [
        new EmbedBuilder()
          .setTitle('❌ Account Banned/Not Found')
          .setDescription(`**@${username}** is banned or doesn't exist.`)
          .setColor(0xFFFFFF)
      ]});
    }

    await db.addVerifyTrack(username, message.channel.id, message.guild?.id);
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`🔵 Verify Watch | @${username}`)
        .setDescription(
          `**${fmtNum(info.followers)}** followers · **${fmtNum(info.following)}** following\n` +
          `🔵 Not verified · Started ${formatTimestamp(new Date())}`
        )
        .setColor(0xFFFFFF)
        .setFooter({ text: `Every ${checkInterval / 1000}s` })
    ]});
  }

  // ── unverifywatch ─────────────────────────────────────────────────────────────
  else if (command === 'unverifywatch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}unverifywatch <username>\``).setColor(0xFFFFFF)] });
    const existing = await db.getVerifyTrack(username);
    if (!existing) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Watching').setDescription(`**@${username}** is not on verify watch.`).setColor(0xFFFFFF)] });
    await db.removeVerifyTrack(username);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('🛑 Stopped').setDescription(`Verify watch for **@${username}** stopped.`).setColor(0xFFFFFF)] });
  }

  // ── verifylist ────────────────────────────────────────────────────────────────
  else if (command === 'verifylist') {
    const list = await db.getVerifyTracks();
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle('🔵 Verify Watch List')
        .setDescription(list.length ? list.map((a, i) => `\`${i + 1}.\` @${a.username}`).join('\n') : '*Empty*')
        .setColor(0xFFFFFF)
        .setFooter({ text: `${list.length} account${list.length !== 1 ? 's' : ''}` })
    ]});
  }



  // ── multiwatch ────────────────────────────────────────────────────────────────
  else if (command === 'multiwatch') {
    if (rest.length === 0) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Usernames').setDescription(`Usage: \`${PREFIX}multiwatch user1 user2 user3\``).setColor(0xFFFFFF)] });
    const results = [];
    for (const u of rest) {
      const username = u.toLowerCase();
      if (await db.isBlacklisted(username)) { results.push(`❌ @${username} — blacklisted`); continue; }
      if (activeWatches.has(`ban_${username}`) || activeWatches.has(`unban_${username}`)) { results.push(`👀 @${username} — already watching`); continue; }
      const info = await check(username, { fastConfirm: true });
      if (!info) { results.push(`❌ @${username} — fetch failed, try again`); continue; }
      if (!info.banned) {
        await db.addAccount(username, message.channel.id, 'active', info.followers, message.guild?.id);
        const startTime = Date.now();
        const intv = setInterval(async () => {
          try {
            if (pausedWatches.has(`ban_${username}`)) return;
            const infoa = await check(username);
            if (!infoa) return; // network error � skip this tick
            if (infoa.banned) {
              clearInterval(intv); activeWatches.delete(`ban_${username}`);
              await db.updateStatus(username, 'banned'); await db.logEvent(username, 'banned');
              const alertCh = message.guild ? await getAlertChannel(message.guild, 'ban') : message.channel;
              await sendBannedEmbed(alertCh || message.channel, username, formatTimeTaken(startTime), info.profilePic, info.followers, info.following, info.posts, info.bio);
              await notifyDmUsers(username, `${EM.ban} **@${username}** has been banned!`);
            }
          } catch (err) { await db.incrementFail(username); }
        }, jitterInterval());
        activeWatches.set(`ban_${username}`, intv);
        results.push(`${EM.active} @${username} — ban watch started`);
      } else {
        await db.addAccount(username, message.channel.id, 'banned', null, message.guild?.id);
        const startTime = Date.now();
        let sent = false;
        const intv = setInterval(async () => {
          try {
            if (pausedWatches.has(`unban_${username}`)) return;
            const infoa = await check(username);
            if (!infoa) return; // network error � skip this tick
            if (!infoa.banned && !infoa.pending && !sent) {
              sent = true; clearInterval(intv); activeWatches.delete(`unban_${username}`);
              if (infoa.followers) await db.updateFollowers(username, infoa.followers);
              await db.removeAccount(username); await db.logEvent(username, 'recovered');
              const alertCh = message.guild ? await getAlertChannel(message.guild, 'unban') : message.channel;
              await sendRecoveredEmbed(alertCh || message.channel, username, infoa.followers, infoa.following, formatTimeTaken(startTime), infoa.profilePic, infoa.posts, infoa.bio);
              await notifyDmUsers(username, `${EM.unban} **@${username}** has been recovered!`);
            }
          } catch (err) { await db.incrementFail(username); }
        }, jitterInterval());
        activeWatches.set(`unban_${username}`, intv);
        results.push(`${EM.banned} @${username} — unban watch started`);
      }
    }
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`${EM.eye} Multi Watch (${rest.length})`).setDescription(results.join('\n')).setColor(0xFFFFFF)] });
  }

  // ── pause / resume ────────────────────────────────────────────────────────────
  else if (command === 'pause') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}pause <username>\``).setColor(0xFFFFFF)] });
    const banKey = `ban_${username}`, unbanKey = `unban_${username}`;
    if (!activeWatches.has(banKey) && !activeWatches.has(unbanKey)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Watching').setDescription(`**@${username}** is not being watched.`).setColor(0xFFFFFF)] });
    pausedWatches.add(banKey); pausedWatches.add(unbanKey);
    await db.setPaused(username, true);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`⏸️ Paused | @${username}`).setDescription('Watch paused. Use `,resume` to continue.').setColor(0xFFFFFF)] });
  }

  else if (command === 'resume') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}resume <username>\``).setColor(0xFFFFFF)] });
    const banKey = `ban_${username}`, unbanKey = `unban_${username}`;
    if (!activeWatches.has(banKey) && !activeWatches.has(unbanKey)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Watching').setDescription(`**@${username}** is not being watched.`).setColor(0xFFFFFF)] });
    pausedWatches.delete(banKey); pausedWatches.delete(unbanKey);
    await db.setPaused(username, false);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`▶️ Resumed | @${username}`).setDescription('Watch resumed.').setColor(0xFFFFFF)] });
  }

  // ── followers ─────────────────────────────────────────────────────────────────
  else if (command === 'followers') {
    const username  = rest[0]?.toLowerCase();
    const threshold = parseInt(rest[1]) || 100;
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}followers <username> [threshold]\``).setColor(0xFFFFFF)] });

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info = await check(username, { fastConfirm: true });
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Could not verify').setDescription(`Instagram blocked the check for **@${username}** (or the request timed out). Run \`,diag ${username}\` for details.`).setColor(0xFFFFFF)] });

    await db.addFollowerTrack(username, message.channel.id, info.followers, threshold, message.guild?.id);
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`📊 Follower Track | @${username}`)
        .setDescription(`Current: **${fmtNum(info.followers)}** followers\nAlert when change ≥ **${threshold}**`)
        .setColor(0xFFFFFF)
    ]});
  }

  // ── dmon / dmoff ──────────────────────────────────────────────────────────────
  else if (command === 'dmon') {
    await db.setDmUser(message.author.id, true);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('✅ DM Alerts On').setDescription('You will receive DM alerts for ban/unban events.').setColor(0xFFFFFF)] });
  }

  else if (command === 'dmoff') {
    await db.setDmUser(message.author.id, false);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('🔕 DM Alerts Off').setDescription('DM alerts disabled.').setColor(0xFFFFFF)] });
  }

  // ── history ───────────────────────────────────────────────────────────────────
  else if (command === 'history') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}history <username>\``).setColor(0xFFFFFF)] });
    const events = await db.getHistory(username);
    if (!events.length) return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`📜 History | @${username}`).setDescription('No history found.').setColor(0xFFFFFF)] });
    const lines = events.map(e => `${formatTimestamp(new Date(e.timestamp))} — **${e.event}**${e.detail ? ` (${e.detail})` : ''}`);
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`📜 History | @${username}`)
        .setDescription(lines.join('\n'))
        .setColor(0xFFFFFF)
        .setFooter({ text: `Last ${events.length} events` })
    ]});
  }

  // ── logs ──────────────────────────────────────────────────────────────────────
  else if (command === 'logs') {
    const events = await db.getLogs();
    if (!events.length) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('📋 Recent Logs').setDescription('No events yet.').setColor(0xFFFFFF)] });
    const lines = events.map(e => `${formatTimestamp(new Date(e.timestamp))} — **@${e.username}** ${e.event}${e.detail ? ` (${e.detail})` : ''}`);
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle('📋 Recent Logs')
        .setDescription(lines.join('\n'))
        .setColor(0xFFFFFF)
        .setFooter({ text: 'Last 10 events' })
    ]});
  }

  // ── export ────────────────────────────────────────────────────────────────────
  else if (command === 'export') {
    const accounts = await db.getAccounts();
    if (!accounts.length) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('📤 Export').setDescription('Nothing to export.').setColor(0xFFFFFF)] });
    const csv = ['username,status,followers,startTime,channelId',
      ...accounts.map(a => `${a.username},${a.lastStatus},${a.followers},${a.startTime?.toISOString()},${a.channelId}`)
    ].join('\n');
    const att = new AttachmentBuilder(Buffer.from(csv), { name: 'watchlist.csv' });
    return message.channel.send({ content: '📤 Watchlist export:', files: [att] });
  }

  // ── ping ──────────────────────────────────────────────────────────────────────
  else if (command === 'ping') {
    const start = Date.now();
    const msg   = await message.channel.send({ embeds: [new EmbedBuilder().setDescription('🏓 Pinging...').setColor(0xFFFFFF)] });
    await msg.edit({ embeds: [new EmbedBuilder().setTitle('🏓 Pong!').setDescription(`Latency: **${Date.now() - start}ms**\nWS: **${client.ws.ping}ms**`).setColor(0xFFFFFF)] });
  }

  // ── uptime ────────────────────────────────────────────────────────────────────
  else if (command === 'uptime') {
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('⏱️ Uptime').setDescription(`Bot running for **${formatTimeTaken(BOT_START)}**`).setColor(0xFFFFFF)] });
  }

  // ── botinfo ───────────────────────────────────────────────────────────────────
  else if (command === 'botinfo') {
    const s = await db.getStats();
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle('🤖 Bot Info')
        .setDescription(
          `**Version:** 2.0.5\n` +
          `**Uptime:** ${formatTimeTaken(BOT_START)}\n` +
          `**Prefix:** \`${PREFIX}\`\n` +
          `**Interval:** ${checkInterval / 1000}s\n` +
          `**Active Watches:** ${activeWatches.size}\n` +
          `**Total Watched:** ${s.totalWatched}\n` +
          `**Total Banned:** ${s.totalBanned}\n` +
          `**Total Recovered:** ${s.totalRecovered}`
        )
        .setColor(0xFFFFFF)
    ]});
  }

  // ── remind ────────────────────────────────────────────────────────────────────
  else if (command === 'remind') {
    const username = rest[0]?.toLowerCase();
    const timeStr  = rest[1];
    if (!username || !timeStr) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Args').setDescription(`Usage: \`${PREFIX}remind <username> <time>\`\nTime: 30s, 5m, 2h`).setColor(0xFFFFFF)] });

    const match = timeStr.match(/^(\d+)(s|m|h)$/);
    if (!match) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Invalid Time').setDescription('Use format: `30s`, `5m`, `2h`').setColor(0xFFFFFF)] });

    const mult = { s: 1000, m: 60000, h: 3600000 };
    const ms   = parseInt(match[1]) * mult[match[2]];

    await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`⏰ Will check **@${username}** in **${timeStr}**`).setColor(0xFFFFFF)] });

    setTimeout(async () => {
      const info = await check(username, { fastConfirm: true });
      if (!info) {
        return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`⏰ Reminder | @${username}`).setDescription('Could not fetch account status. Try again.').setColor(0xFFFFFF)] });
      }
      await message.channel.send({ embeds: [
        new EmbedBuilder()
          .setTitle(`⏰ Reminder | @${username}`)
          .setDescription(
            `**Status:** ${info.banned ? '🔴 Banned' : (info.pending ? '⏳ Unconfirmed' : '🟢 Active')}\n` +
            `**Followers:** ${fmtNum(info.followers)} · **Following:** ${fmtNum(info.following)}`
          )
          .setColor(0xFFFFFF)
      ]});
    }, ms);
  }

  // ── removeaccess ──────────────────────────────────────────────────────────────
  else if (command === 'removeaccess') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    const uid = rest[0];
    if (!uid) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing ID').setDescription(`Usage: \`${PREFIX}removeaccess <id>\``).setColor(0xFFFFFF)] });
    const idx = allowedUserIds.indexOf(uid);
    if (idx === -1) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Found').setDescription(`<@${uid}> does not have access.`).setColor(0xFFFFFF)] });
    allowedUserIds.splice(idx, 1);
    return message.channel.send({ embeds: [new EmbedBuilder().setTitle('✅ Access Removed').setDescription(`<@${uid}> access revoked.`).setColor(0xFFFFFF)] });
  }

  // ── accesslist ────────────────────────────────────────────────────────────────
  else if (command === 'accesslist') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle('👥 Access List')
        .setDescription(allowedUserIds.length ? allowedUserIds.map(id => `<@${id}>`).join('\n') : '*No users*')
        .setColor(0xFFFFFF)
        .setFooter({ text: `${allowedUserIds.length} user${allowedUserIds.length !== 1 ? 's' : ''}` })
    ]});
  }

  // ── blacklist ─────────────────────────────────────────────────────────────────
  else if (command === 'blacklist') {
    if (!allowedUserIds.includes(message.author.id)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Access Denied').setDescription('No permission.').setColor(0xFFFFFF)] });
    const sub      = rest[0]?.toLowerCase();
    const username = rest[1]?.toLowerCase();
    if (sub === 'add' && username) {
      await db.addBlacklist(username);
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle('🚫 Blacklisted').setDescription(`**@${username}** added to blacklist.`).setColor(0xFFFFFF)] });
    } else if (sub === 'remove' && username) {
      await db.removeBlacklist(username);
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle('✅ Removed').setDescription(`**@${username}** removed from blacklist.`).setColor(0xFFFFFF)] });
    } else if (sub === 'list') {
      const list = await db.getBlacklist();
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle('🚫 Blacklist').setDescription(list.length ? list.map(b => `• @${b.username}`).join('\n') : '*Empty*').setColor(0xFFFFFF)] });
    } else {
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Invalid').setDescription(`Usage:\n\`${PREFIX}blacklist add <user>\`\n\`${PREFIX}blacklist remove <user>\`\n\`${PREFIX}blacklist list\``).setColor(0xFFFFFF)] });
    }
  }
}

// ─── Login ────────────────────────────────────────────────────────────────────
module.exports = {
  start: async () => {
    if (!TOKEN) {
      throw new Error('No Discord bot token found. Set DISCORD_TOKEN (or DISCORD_BOT_TOKEN) in your environment / Railway variables.');
    }
    return client.login(TOKEN);
  }
};


