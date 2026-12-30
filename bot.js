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

async function checkOnce(username) {
  return withBrowserLock(() => checkOnceInner(username));
}

async function checkOnceInner(username) {
  let browser;
  try {
    const puppeteer = require('puppeteer');
    const chromePath = getChromePath();

    browser = await puppeteer.launch({
      headless: true,
      executablePath: chromePath,
      protocolTimeout: 120000,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-web-security',
        '--disable-features=IsolateOrigins,site-per-process',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--mute-audio',
        '--hide-scrollbars',
        '--window-size=1280,800'
      ]
    });

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
    await page.setViewport({ width: 1280, height: 800 });

    // Block heavy resources — keeps memory low; profile pic is fetched via XHR below
    await page.setRequestInterception(true).catch(() => {});
    page.on('request', (req) => {
      try {
        const type = req.resourceType();
        if (['image', 'media', 'font', 'stylesheet'].includes(type)) req.abort().catch(() => {});
        else req.continue().catch(() => {});
      } catch (_) {}
    });

    const resp = await page.goto(`https://www.instagram.com/${username}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });
    const httpStatus = resp ? resp.status() : 0;

    // Wait for meta tags to load
    await new Promise(r => setTimeout(r, 4000));

    const data = await page.evaluate(() => {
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
      try {
        unavailableHint = /page isn'?t available|Sorry, this page|link you followed may be broken|page may have been removed/i.test(pageText);
        inactiveFlag = /"is_active"\s*:\s*false|"user_not_found"/.test(html);
      } catch (_) {}
      return {
        unavailableHint,
        inactiveFlag,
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
    });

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
        posts:     pMatch  ? parseNum(pMatch[1].replace(/\s+/g, ''))     : null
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
    const flagInactive = !!data.inactiveFlag || httpStatus === 404;

    // Verify suspicious pages (login wall, missing/zero counters, "not available")
    // against Instagram's own profile JSON. A banned account returns 404 /
    // user_not_found (-> gone); a live account with 0 counters still returns a user.
    const suspicious =
      onLoginWall || pageUnavailable || flagInactive ||
      followers === null || following === null || posts === null ||
      (followers === 0 && following === 0);

    let apiState = null; // 'gone' | 'exists'
    if (suspicious) {
      const apiRes = await page.evaluate(async (user) => {
        try {
          const r = await fetch(`https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(user)}`, {
            headers: { 'x-ig-app-id': '936619743392459', 'x-requested-with': 'XMLHttpRequest' },
            credentials: 'include'
          });
          let j = null;
          try { j = await r.json(); } catch (_) {}
          const u = j && j.data && j.data.user;
          if (r.status === 404 || (j && /user_not_found/i.test(String(j.message || '')))) return { gone: true };
          if (u && u.is_active === false) return { gone: true };
          if (!u) return { gone: false, user: null, status: r.status };
          return {
            gone: false,
            status: r.status,
            user: {
              followers: u.edge_followed_by ? u.edge_followed_by.count : (u.follower_count ?? null),
              following: u.edge_follow ? u.edge_follow.count : (u.following_count ?? null),
              posts: u.edge_owner_to_timeline_media ? u.edge_owner_to_timeline_media.count : (u.media_count ?? null),
              pic: u.profile_pic_url_hd || u.profile_pic_url || '',
              bio: u.biography || '',
              verified: !!u.is_verified
            }
          };
        } catch (_) {
          return null;
        }
      }, username).catch(() => null);

      if (apiRes && apiRes.gone) {
        apiState = 'gone';
      } else if (apiRes && apiRes.user) {
        apiState = 'exists';
        const u = apiRes.user;
        if (followers === null && u.followers != null) followers = toInt(u.followers);
        if (following === null && u.following != null) following = toInt(u.following);
        if (posts === null && u.posts != null)         posts     = toInt(u.posts);
        if (!data.ogImg && u.pic) data.ogImg = u.pic;
        if (!bio && u.bio) bio = u.bio;
        if (u.verified) data.verified = true;
      }
    }

    console.log(`[check] ${username} parsed: followers=${followers}, following=${following}, posts=${posts}, api=${apiState}, unavailable=${pageUnavailable}, status=${httpStatus}`);

    // Fetch real profile pic using browser's XHR (uses browser session/cookies)
    let profilePic = null;
    if (data.ogImg) {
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

    await browser.close();
    browser = null;

    const hasPositiveStats = (followers || 0) > 0 || (following || 0) > 0;

    if (apiState === 'gone') {
      // Confirmed by Instagram: account is gone / banned.
      return { banned: true, followers: null, following: null, posts: null, profilePic: null, bio: '', isVerified: false };
    }

    if (apiState === null && !hasPositiveStats && !pageUnavailable && !flagInactive && onLoginWall) {
      // Login wall with no counters — treat as a fetch problem, not a ban.
      console.log(`[check] ${username} blocked by login wall, retrying later`);
      return null;
    }

    const banned = !hasPositiveStats && (pageUnavailable || flagInactive);

    return { banned, followers, following, posts, profilePic, bio, isVerified: !!data.verified };

  } catch (err) {
    console.error(`[check] Puppeteer error for ${username}:`, err.message);
    if (browser) await browser.close().catch(() => {});
    return null;
  }
}

// Retry wrapper
async function check(username, retries = 2) {
  for (let i = 0; i < retries; i++) {
    const result = await checkOnce(username);
    if (result !== null) return result;
    if (i < retries - 1) await new Promise(r => setTimeout(r, 3000));
  }
  return null;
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
      }, checkInterval);
      activeWatches.set(`ban_${username}`, intv);
    } else {
      let sent = false;
      const intv = setInterval(async () => {
        try {
          if (pausedWatches.has(`unban_${username}`)) return;
          const infoa = await check(username);
          if (!infoa) return; // network error � skip this tick
          if (!infoa.banned && !sent) {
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
      }, checkInterval);
      activeWatches.set(`unban_${username}`, intv);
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
  }, checkInterval);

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
  }, checkInterval);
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
    if (!secs || secs < 30) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Invalid').setDescription('Minimum 30 seconds.\nUsage: `,interval <seconds>`').setColor(0xFFFFFF)] });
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
    const info      = await check(username);
    const startTime = Date.now();
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not fetch **@${username}**. Instagram may be blocking requests. Try again.`).setColor(0xFFFFFF)] });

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
      }, checkInterval);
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
          if (!infoa.banned && !sent) {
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
      }, checkInterval);
      activeWatches.set(`unban_${username}`, intv);
    }
  }

  // ── banwatch ──────────────────────────────────────────────────────────────────
  else if (command === 'banwatch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}banwatch <username>\``).setColor(0xFFFFFF)] });
    if (activeWatches.has(`ban_${username}`)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('👀 Already Watching').setDescription(`**@${username}** already on ban list.`).setColor(0xFFFFFF)] });

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info      = await check(username);
    const startTime = Date.now();
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not fetch **@${username}**. Try again.`).setColor(0xFFFFFF)] });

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
    }, checkInterval);
    activeWatches.set(`ban_${username}`, intv);
  }

  // ── unbanwatch ────────────────────────────────────────────────────────────────
  else if (command === 'unbanwatch') {
    const username = rest[0]?.toLowerCase();
    if (!username) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Missing Username').setDescription(`Usage: \`${PREFIX}unbanwatch <username>\``).setColor(0xFFFFFF)] });
    if (activeWatches.has(`unban_${username}`)) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('👀 Already Watching').setDescription(`**@${username}** already on unban list.`).setColor(0xFFFFFF)] });

    const checking = await message.channel.send({ embeds: [new EmbedBuilder().setDescription(`${EM.load} Checking **@${username}**...`).setColor(0xFFFFFF)] });
    const info      = await check(username);
    const startTime = Date.now();
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not fetch **@${username}**. Try again.`).setColor(0xFFFFFF)] });

    if (!info.banned) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Not Banned').setDescription(`Use \`${PREFIX}banwatch ${username}\` instead.`).setColor(0xFFFFFF)] });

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
        if (!infoa.banned && !sent) {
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
    }, checkInterval);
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
    const info = await check(username);
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not fetch **@${username}**. Try again.`).setColor(0xFFFFFF)] });

    const acc = await db.getAccount(username);
    const watching = activeWatches.has(`ban_${username}`) || activeWatches.has(`unban_${username}`);

    return message.channel.send({ embeds: [
      new EmbedBuilder()
        .setTitle(`📊 Status | @${username}`)
        .setDescription(
          `**Status:** ${info.banned ? ' Banned' : ' Active'}\n` +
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
    const info    = await check(username);
    await loading.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not fetch **@${username}**. Instagram may be blocking. Try again.`).setColor(0xFFFFFF)] });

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
    const info = await check(username);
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
      const info = await check(username);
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
        }, checkInterval);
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
            if (!infoa.banned && !sent) {
              sent = true; clearInterval(intv); activeWatches.delete(`unban_${username}`);
              if (infoa.followers) await db.updateFollowers(username, infoa.followers);
              await db.removeAccount(username); await db.logEvent(username, 'recovered');
              const alertCh = message.guild ? await getAlertChannel(message.guild, 'unban') : message.channel;
              await sendRecoveredEmbed(alertCh || message.channel, username, infoa.followers, infoa.following, formatTimeTaken(startTime), infoa.profilePic, infoa.posts, infoa.bio);
              await notifyDmUsers(username, `${EM.unban} **@${username}** has been recovered!`);
            }
          } catch (err) { await db.incrementFail(username); }
        }, checkInterval);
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
    const info = await check(username);
    await checking.delete().catch(() => {});

    if (!info) return message.channel.send({ embeds: [new EmbedBuilder().setTitle('❌ Error').setDescription(`Could not fetch **@${username}**. Try again.`).setColor(0xFFFFFF)] });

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
          `**Version:** 2.0.0\n` +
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
      const info = await check(username);
      if (!info) {
        return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`⏰ Reminder | @${username}`).setDescription('Could not fetch account status. Try again.').setColor(0xFFFFFF)] });
      }
      await message.channel.send({ embeds: [
        new EmbedBuilder()
          .setTitle(`⏰ Reminder | @${username}`)
          .setDescription(
            `**Status:** ${info.banned ? ' Banned' : ' Active'}\n` +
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


