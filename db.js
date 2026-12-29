const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

// ─── Schemas (MongoDB mode) ───────────────────────────────────────────────────
const accountSchema = new mongoose.Schema({
  username:       { type: String, required: true, unique: true, lowercase: true },
  channelId:      { type: String, required: true },
  guildId:        { type: String, default: null },
  followers:      { type: Number, default: 0 },
  lastStatus:     { type: String, enum: ['active', 'banned'], default: 'active' },
  lastUsername:   { type: String, default: null },   // for username change detect
  isPrivate:      { type: Boolean, default: null },  // for private/public detect
  failCount:      { type: Number, default: 0 },
  paused:         { type: Boolean, default: false },
  startTime:      { type: Date, default: Date.now },
  lastChangeTime: { type: Date, default: null }
});

const statSchema = new mongoose.Schema({
  event:     { type: String, enum: ['banned', 'recovered', 'username_change', 'private', 'public', 'followers_change'] },
  username:  { type: String, lowercase: true },
  detail:    { type: String, default: '' },
  timestamp: { type: Date, default: Date.now }
});

const followerTrackSchema = new mongoose.Schema({
  username:    { type: String, required: true, unique: true, lowercase: true },
  channelId:   { type: String, required: true },
  guildId:     { type: String, default: null },
  followers:   { type: Number, default: 0 },
  threshold:   { type: Number, default: 0 },  // alert if change >= threshold
  paused:      { type: Boolean, default: false },
  startTime:   { type: Date, default: Date.now }
});

const dmUserSchema = new mongoose.Schema({
  userId:    { type: String, required: true, unique: true },
  enabled:   { type: Boolean, default: true }
});

const blacklistSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, lowercase: true }
});

const verifyTrackSchema = new mongoose.Schema({
  username:  { type: String, required: true, unique: true, lowercase: true },
  channelId: { type: String, required: true },
  guildId:   { type: String, default: null },
  startTime: { type: Date, default: Date.now }
});

// Update channel — stores channel ID per guild for bot updates
const updateChannelSchema = new mongoose.Schema({
  guildId:   { type: String, required: true, unique: true },
  channelId: { type: String, required: true }
});

const configSchema = new mongoose.Schema({
  key:   { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed }
});

// Guild access — which guilds are allowed to use the bot
const guildAccessSchema = new mongoose.Schema({
  guildId:   { type: String, required: true, unique: true },
  guildName: { type: String, default: '' },
  addedBy:   { type: String, default: '' },
  addedAt:   { type: Date, default: Date.now },
  expiresAt: { type: Date, default: null }  // null = permanent
});

// Premium users — noprefix + DM notification
const premiumSchema = new mongoose.Schema({
  userId:    { type: String, required: true, unique: true },
  guildId:   { type: String, default: null },
  addedBy:   { type: String, default: '' },
  addedAt:   { type: Date, default: Date.now },
  expiresAt: { type: Date, default: null }  // null = permanent
});

const Account        = mongoose.model('Account',        accountSchema);
const Stat           = mongoose.model('Stat',           statSchema);
const FollowerTrack  = mongoose.model('FollowerTrack',  followerTrackSchema);
const DmUser         = mongoose.model('DmUser',         dmUserSchema);
const Blacklist      = mongoose.model('Blacklist',      blacklistSchema);
const VerifyTrack    = mongoose.model('VerifyTrack',    verifyTrackSchema);
const Config         = mongoose.model('Config',         configSchema);
const GuildAccess    = mongoose.model('GuildAccess',    guildAccessSchema);
const Premium        = mongoose.model('Premium',        premiumSchema);
const UpdateChannel  = mongoose.model('UpdateChannel',  updateChannelSchema);

// ─── Local JSON fallback store ────────────────────────────────────────────────
// Used automatically when MONGODB_URI is not set or MongoDB is unreachable,
// so the bot runs on Railway with zero extra services.
let MODE = 'json'; // 'mongo' | 'json'
let JSON_PATH = null;
let data = null;
const MAX_STATS = 5000;

function emptyData() {
  return {
    accounts: [], stats: [], followerTracks: [], dmUsers: [], blacklist: [],
    verifyTracks: [], updateChannels: [], config: {}, guildAccess: [], premium: []
  };
}

function dataDir() {
  return process.env.DATA_DIR || path.join(global.__basedir || process.cwd(), 'data');
}

function loadJson() {
  const dir = dataDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  JSON_PATH = path.join(dir, 'db.json');
  try {
    if (fs.existsSync(JSON_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));
      data = { ...emptyData(), ...parsed };
    } else {
      data = emptyData();
      saveJson();
    }
  } catch (err) {
    console.error('[DB] Could not read local store (' + err.message + ') — starting fresh');
    data = emptyData();
  }
  const base = emptyData();
  for (const k of Object.keys(base)) if (data[k] === undefined || data[k] === null) data[k] = base[k];
}

function saveJson() {
  if (MODE !== 'json' || !JSON_PATH) return;
  try {
    const tmp = JSON_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, JSON_PATH);
  } catch (err) {
    console.error('[DB] Save failed:', err.message);
  }
}

const nowIso = () => new Date().toISOString();
const d = (v) => (v ? new Date(v) : v);
const lc = (v) => String(v || '').toLowerCase();
const accOut = (a) => (a ? { ...a, startTime: d(a.startTime), lastChangeTime: d(a.lastChangeTime) } : null);
const trackOut = (t) => (t ? { ...t, startTime: d(t.startTime) } : null);
const accessOut = (g) => (g ? { ...g, addedAt: d(g.addedAt), expiresAt: d(g.expiresAt) } : null);
const premiumOut = (p) => (p ? { ...p, addedAt: d(p.addedAt), expiresAt: d(p.expiresAt) } : null);
const statOut = (s) => ({ ...s, timestamp: d(s.timestamp) });
const verifyOut = (v) => (v ? { ...v, startTime: d(v.startTime) } : null);

function pushStat(username, event, detail = '') {
  data.stats.push({ event, username: lc(username), detail, timestamp: nowIso() });
  if (data.stats.length > MAX_STATS) data.stats.splice(0, data.stats.length - MAX_STATS);
}

function isExpired(rec) {
  return !!(rec && rec.expiresAt && new Date() > new Date(rec.expiresAt));
}

// ─── Connect ──────────────────────────────────────────────────────────────────
async function connect() {
  const uris = [process.env.MONGODB_URI, process.env.MONGODB_URI_BACKUP].filter(Boolean);

  for (const uri of uris) {
    try {
      await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
      mongoose.connection.on('error', (err) => console.error('[DB] MongoDB error:', err.message));
      mongoose.connection.on('disconnected', () => console.warn('[DB] MongoDB disconnected — driver will auto-reconnect'));
      MODE = 'mongo';
      console.log('[DB] Connected to MongoDB');
      return true;
    } catch (err) {
      console.warn('[DB] MongoDB connection failed:', err.message);
    }
  }

  if (uris.length) console.warn('[DB] MongoDB unreachable — using local file storage instead.');
  else console.log('[DB] MONGODB_URI not set — using local file storage.');

  MODE = 'json';
  loadJson();
  console.log('[DB] Local storage ready:', JSON_PATH);
  return true;
}

module.exports = {
  connect,
  get mode() { return MODE; },
  get storagePath() { return JSON_PATH; },

  // ── Accounts ────────────────────────────────────────────────────────────────
  addAccount: async (username, channelId, status, followers, guildId) => {
    if (MODE === 'mongo') {
      await Account.findOneAndUpdate(
        { username: username.toLowerCase() },
        { username: username.toLowerCase(), channelId, guildId: guildId || null, followers: followers ? parseInt(followers) : 0, lastStatus: status, failCount: 0, paused: false, startTime: new Date(), lastChangeTime: null },
        { upsert: true, new: true }
      );
      return;
    }
    const u = lc(username);
    const rec = {
      username: u, channelId, guildId: guildId || null, followers: parseInt(followers) || 0,
      lastStatus: status, lastUsername: null, isPrivate: null, failCount: 0, paused: false,
      startTime: nowIso(), lastChangeTime: null
    };
    const idx = data.accounts.findIndex(a => a.username === u);
    if (idx >= 0) data.accounts[idx] = rec; else data.accounts.push(rec);
    saveJson();
  },

  getAccounts: async () => {
    if (MODE === 'mongo') return Account.find({ failCount: { $lt: 5 } });
    return data.accounts.filter(a => (a.failCount || 0) < 5).map(accOut);
  },
  getBanWatchList: async () => {
    if (MODE === 'mongo') return Account.find({ lastStatus: 'active', failCount: { $lt: 5 } });
    return data.accounts.filter(a => a.lastStatus === 'active' && (a.failCount || 0) < 5).map(accOut);
  },
  getUnbanWatchList: async () => {
    if (MODE === 'mongo') return Account.find({ lastStatus: 'banned', failCount: { $lt: 5 } });
    return data.accounts.filter(a => a.lastStatus === 'banned' && (a.failCount || 0) < 5).map(accOut);
  },
  getAccount: async (u) => {
    if (MODE === 'mongo') return Account.findOne({ username: u.toLowerCase() });
    return accOut(data.accounts.find(a => a.username === lc(u)) || null);
  },
  removeAccount: async (u) => {
    if (MODE === 'mongo') { await Account.deleteOne({ username: u.toLowerCase() }); return; }
    data.accounts = data.accounts.filter(a => a.username !== lc(u));
    saveJson();
  },

  updateStatus: async (u, status) => {
    if (MODE === 'mongo') { await Account.findOneAndUpdate({ username: u.toLowerCase() }, { lastStatus: status, lastChangeTime: new Date(), failCount: 0 }); return; }
    const a = data.accounts.find(x => x.username === lc(u));
    if (a) { a.lastStatus = status; a.lastChangeTime = nowIso(); a.failCount = 0; saveJson(); }
  },
  incrementFail: async (u) => {
    if (MODE === 'mongo') { await Account.findOneAndUpdate({ username: u.toLowerCase() }, { $inc: { failCount: 1 } }); return; }
    const a = data.accounts.find(x => x.username === lc(u));
    if (a) { a.failCount = (a.failCount || 0) + 1; saveJson(); }
  },
  resetFail: async (u) => {
    if (MODE === 'mongo') { await Account.findOneAndUpdate({ username: u.toLowerCase() }, { failCount: 0 }); return; }
    const a = data.accounts.find(x => x.username === lc(u));
    if (a) { a.failCount = 0; saveJson(); }
  },
  updateFollowers: async (u, f) => {
    if (MODE === 'mongo') { await Account.findOneAndUpdate({ username: u.toLowerCase() }, { followers: parseInt(f) || 0 }); return; }
    const a = data.accounts.find(x => x.username === lc(u));
    if (a) { a.followers = parseInt(f) || 0; saveJson(); }
  },
  setPaused: async (u, paused) => {
    if (MODE === 'mongo') { await Account.findOneAndUpdate({ username: u.toLowerCase() }, { paused }); return; }
    const a = data.accounts.find(x => x.username === lc(u));
    if (a) { a.paused = !!paused; saveJson(); }
  },
  updateLastUsername: async (u, lastUsername) => {
    if (MODE === 'mongo') { await Account.findOneAndUpdate({ username: u.toLowerCase() }, { lastUsername }); return; }
    const a = data.accounts.find(x => x.username === lc(u));
    if (a) { a.lastUsername = lastUsername; saveJson(); }
  },
  updateIsPrivate: async (u, isPrivate) => {
    if (MODE === 'mongo') { await Account.findOneAndUpdate({ username: u.toLowerCase() }, { isPrivate }); return; }
    const a = data.accounts.find(x => x.username === lc(u));
    if (a) { a.isPrivate = isPrivate; saveJson(); }
  },

  // ── Stats / History ─────────────────────────────────────────────────────────
  logEvent: async (username, event, detail = '') => {
    if (MODE === 'mongo') { await Stat.create({ username: username.toLowerCase(), event, detail }); return; }
    pushStat(username, event, detail);
    saveJson();
  },

  getStats: async () => {
    if (MODE === 'mongo') {
      return {
        totalWatched:   await Account.countDocuments(),
        totalBanned:    await Stat.countDocuments({ event: 'banned' }),
        totalRecovered: await Stat.countDocuments({ event: 'recovered' })
      };
    }
    return {
      totalWatched:   data.accounts.length,
      totalBanned:    data.stats.filter(s => s.event === 'banned').length,
      totalRecovered: data.stats.filter(s => s.event === 'recovered').length
    };
  },

  getHistory: async (username) => {
    if (MODE === 'mongo') return Stat.find({ username: username.toLowerCase() }).sort({ timestamp: -1 }).limit(20);
    return data.stats
      .filter(s => s.username === lc(username))
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, 20)
      .map(statOut);
  },
  getLogs: async () => {
    if (MODE === 'mongo') return Stat.find().sort({ timestamp: -1 }).limit(10);
    return [...data.stats]
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, 10)
      .map(statOut);
  },

  // ── Follower Tracking ────────────────────────────────────────────────────────
  addFollowerTrack: async (username, channelId, followers, threshold, guildId) => {
    if (MODE === 'mongo') {
      await FollowerTrack.findOneAndUpdate(
        { username: username.toLowerCase() },
        { username: username.toLowerCase(), channelId, guildId: guildId || null, followers: parseInt(followers) || 0, threshold: threshold || 0, paused: false, startTime: new Date() },
        { upsert: true, new: true }
      );
      return;
    }
    const u = lc(username);
    const rec = {
      username: u, channelId, guildId: guildId || null, followers: parseInt(followers) || 0,
      threshold: threshold || 0, paused: false, startTime: nowIso()
    };
    const idx = data.followerTracks.findIndex(t => t.username === u);
    if (idx >= 0) data.followerTracks[idx] = rec; else data.followerTracks.push(rec);
    saveJson();
  },
  getFollowerTracks: async () => {
    if (MODE === 'mongo') return FollowerTrack.find({ paused: false });
    return data.followerTracks.filter(t => !t.paused).map(trackOut);
  },
  getFollowerTrack: async (u) => {
    if (MODE === 'mongo') return FollowerTrack.findOne({ username: u.toLowerCase() });
    return trackOut(data.followerTracks.find(t => t.username === lc(u)) || null);
  },
  removeFollowerTrack: async (u) => {
    if (MODE === 'mongo') { await FollowerTrack.deleteOne({ username: u.toLowerCase() }); return; }
    data.followerTracks = data.followerTracks.filter(t => t.username !== lc(u));
    saveJson();
  },
  updateFollowerTrackCount: async (u, f) => {
    if (MODE === 'mongo') { await FollowerTrack.findOneAndUpdate({ username: u.toLowerCase() }, { followers: parseInt(f) || 0 }); return; }
    const t = data.followerTracks.find(x => x.username === lc(u));
    if (t) { t.followers = parseInt(f) || 0; saveJson(); }
  },

  // ── DM Users ─────────────────────────────────────────────────────────────────
  setDmUser: async (userId, enabled) => {
    if (MODE === 'mongo') { await DmUser.findOneAndUpdate({ userId }, { userId, enabled }, { upsert: true }); return; }
    const u = data.dmUsers.find(x => x.userId === userId);
    if (u) u.enabled = !!enabled; else data.dmUsers.push({ userId, enabled: !!enabled });
    saveJson();
  },
  getDmUsers: async () => {
    if (MODE === 'mongo') return DmUser.find({ enabled: true });
    return data.dmUsers.filter(u => u.enabled);
  },
  isDmEnabled: async (userId) => {
    if (MODE === 'mongo') { const u = await DmUser.findOne({ userId }); return u?.enabled || false; }
    return !!(data.dmUsers.find(u => u.userId === userId && u.enabled));
  },

  // ── Blacklist ─────────────────────────────────────────────────────────────────
  addBlacklist: async (u) => {
    if (MODE === 'mongo') { await Blacklist.findOneAndUpdate({ username: u.toLowerCase() }, { username: u.toLowerCase() }, { upsert: true }); return; }
    if (!data.blacklist.some(b => b.username === lc(u))) data.blacklist.push({ username: lc(u) });
    saveJson();
  },
  removeBlacklist: async (u) => {
    if (MODE === 'mongo') { await Blacklist.deleteOne({ username: u.toLowerCase() }); return; }
    data.blacklist = data.blacklist.filter(b => b.username !== lc(u));
    saveJson();
  },
  isBlacklisted: async (u) => {
    if (MODE === 'mongo') return !!(await Blacklist.findOne({ username: u.toLowerCase() }));
    return data.blacklist.some(b => b.username === lc(u));
  },
  getBlacklist: async () => {
    if (MODE === 'mongo') return Blacklist.find();
    return data.blacklist.map(b => ({ ...b }));
  },

  // ── Config (persists channel IDs etc across restarts) ────────────────────────
  getConfig: async (key) => {
    if (MODE === 'mongo') {
      const doc = await Config.findOne({ key });
      return doc ? doc.value : null;
    }
    return data.config[key] === undefined ? null : JSON.parse(JSON.stringify(data.config[key]));
  },
  setConfig: async (key, value) => {
    if (MODE === 'mongo') { await Config.findOneAndUpdate({ key }, { key, value }, { upsert: true }); return; }
    data.config[key] = JSON.parse(JSON.stringify(value));
    saveJson();
  },

  // ── Verify Tracking ───────────────────────────────────────────────────────────
  addVerifyTrack: async (username, channelId, guildId) => {
    if (MODE === 'mongo') {
      await VerifyTrack.findOneAndUpdate(
        { username: username.toLowerCase() },
        { username: username.toLowerCase(), channelId, guildId: guildId || null, startTime: new Date() },
        { upsert: true, new: true }
      );
      return;
    }
    const u = lc(username);
    const rec = { username: u, channelId, guildId: guildId || null, startTime: nowIso() };
    const idx = data.verifyTracks.findIndex(v => v.username === u);
    if (idx >= 0) data.verifyTracks[idx] = rec; else data.verifyTracks.push(rec);
    saveJson();
  },
  getVerifyTracks: async () => {
    if (MODE === 'mongo') return VerifyTrack.find();
    return data.verifyTracks.map(verifyOut);
  },
  getVerifyTrack: async (u) => {
    if (MODE === 'mongo') return VerifyTrack.findOne({ username: u.toLowerCase() });
    return verifyOut(data.verifyTracks.find(v => v.username === lc(u)) || null);
  },
  removeVerifyTrack: async (u) => {
    if (MODE === 'mongo') { await VerifyTrack.deleteOne({ username: u.toLowerCase() }); return; }
    data.verifyTracks = data.verifyTracks.filter(v => v.username !== lc(u));
    saveJson();
  },

  // ── Update Channel ────────────────────────────────────────────────────────────
  setUpdateChannel: async (guildId, channelId) => {
    if (MODE === 'mongo') { await UpdateChannel.findOneAndUpdate({ guildId }, { guildId, channelId }, { upsert: true }); return; }
    const u = data.updateChannels.find(x => x.guildId === guildId);
    if (u) u.channelId = channelId; else data.updateChannels.push({ guildId, channelId });
    saveJson();
  },
  getUpdateChannel: async (guildId) => {
    if (MODE === 'mongo') return UpdateChannel.findOne({ guildId });
    return data.updateChannels.find(u => u.guildId === guildId) || null;
  },
  getAllUpdateChannels: async () => {
    if (MODE === 'mongo') return UpdateChannel.find();
    return data.updateChannels.map(u => ({ ...u }));
  },
  removeUpdateChannel: async (guildId) => {
    if (MODE === 'mongo') { await UpdateChannel.deleteOne({ guildId }); return; }
    data.updateChannels = data.updateChannels.filter(u => u.guildId !== guildId);
    saveJson();
  },

  // ── Guild Access ──────────────────────────────────────────────────────────────
  addGuildAccess: async (guildId, guildName, addedBy, expiresAt) => {
    if (MODE === 'mongo') {
      await GuildAccess.findOneAndUpdate(
        { guildId },
        { guildId, guildName: guildName || '', addedBy: addedBy || '', addedAt: new Date(), expiresAt: expiresAt || null },
        { upsert: true, new: true }
      );
      return;
    }
    const rec = { guildId, guildName: guildName || '', addedBy: addedBy || '', addedAt: nowIso(), expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null };
    const idx = data.guildAccess.findIndex(g => g.guildId === guildId);
    if (idx >= 0) data.guildAccess[idx] = rec; else data.guildAccess.push(rec);
    saveJson();
  },
  removeGuildAccess: async (guildId) => {
    if (MODE === 'mongo') { await GuildAccess.deleteOne({ guildId }); return; }
    data.guildAccess = data.guildAccess.filter(g => g.guildId !== guildId);
    saveJson();
  },
  hasGuildAccess: async (guildId) => {
    if (MODE === 'mongo') {
      const doc = await GuildAccess.findOne({ guildId });
      if (!doc) return false;
      if (doc.expiresAt && new Date() > new Date(doc.expiresAt)) {
        await GuildAccess.deleteOne({ guildId });
        return false;
      }
      return true;
    }
    const g = data.guildAccess.find(x => x.guildId === guildId);
    if (!g) return false;
    if (isExpired(g)) {
      data.guildAccess = data.guildAccess.filter(x => x.guildId !== guildId);
      saveJson();
      return false;
    }
    return true;
  },
  getGuildAccessList: async () => {
    if (MODE === 'mongo') return GuildAccess.find();
    return data.guildAccess.map(accessOut);
  },

  // ── Premium ───────────────────────────────────────────────────────────────────
  addPremium: async (userId, guildId, addedBy, expiresAt) => {
    if (MODE === 'mongo') {
      await Premium.findOneAndUpdate(
        { userId },
        { userId, guildId: guildId || null, addedBy: addedBy || '', addedAt: new Date(), expiresAt: expiresAt || null },
        { upsert: true, new: true }
      );
      return;
    }
    const rec = { userId, guildId: guildId || null, addedBy: addedBy || '', addedAt: nowIso(), expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null };
    const idx = data.premium.findIndex(p => p.userId === userId);
    if (idx >= 0) data.premium[idx] = rec; else data.premium.push(rec);
    saveJson();
  },
  removePremium: async (userId) => {
    if (MODE === 'mongo') { await Premium.deleteOne({ userId }); return; }
    data.premium = data.premium.filter(p => p.userId !== userId);
    saveJson();
  },
  isPremium: async (userId) => {
    if (MODE === 'mongo') {
      const doc = await Premium.findOne({ userId });
      if (!doc) return false;
      if (doc.expiresAt && new Date() > new Date(doc.expiresAt)) {
        await Premium.deleteOne({ userId });
        return false;
      }
      return true;
    }
    const p = data.premium.find(x => x.userId === userId);
    if (!p) return false;
    if (isExpired(p)) {
      data.premium = data.premium.filter(x => x.userId !== userId);
      saveJson();
      return false;
    }
    return true;
  },
  getPremiumList: async () => {
    if (MODE === 'mongo') return Premium.find();
    return data.premium.map(premiumOut);
  }
};
