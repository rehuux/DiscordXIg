// ─── EXE-safe base directory ──────────────────────────────────────────────────
// When running as pkg exe: process.execPath = path to exe, process.pkg is defined
// Otherwise: __dirname = folder this file lives in
const path = require('path');
const http = require('http');

const isPkg = typeof process.pkg !== 'undefined';
const BASE_DIR = isPkg
  ? path.dirname(process.execPath)
  : __dirname;

global.__basedir = BASE_DIR;

// Load .env from the script directory and the current working directory.
// On Railway env vars are injected directly — a .env file is optional.
require('dotenv').config({ path: path.join(BASE_DIR, '.env') });
require('dotenv').config();

// Never let a stray async error kill the process
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && reason.message ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.message ? err.message : err);
});

// Railway / hosting platforms may probe a PORT — answer 200 OK when one is set
function startHealthServer() {
  const port = parseInt(process.env.PORT || '', 10);
  if (!port) return;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  server.on('error', (err) => console.warn('[health] server error:', err.message));
  server.listen(port, '0.0.0.0', () => console.log(`[health] listening on :${port}`));
}

const db  = require('./db');
const bot = require('./bot');

async function start() {
  console.log('──────────────────────────────────────────');
  console.log(`📁 Base directory: ${BASE_DIR}`);
  console.log(`📦 Running as: ${isPkg ? 'EXE (pkg)' : 'Node.js script'}`);
  console.log('──────────────────────────────────────────');

  if (!process.env.DISCORD_TOKEN && !process.env.DISCORD_BOT_TOKEN) {
    console.error('❌ DISCORD_TOKEN is not set. Add it to your Railway Variables (or .env).');
    process.exit(1);
  }

  startHealthServer();

  console.log('🔄 Connecting to storage...');
  await db.connect();

  console.log('🤖 Starting Discord bot...');
  await bot.start();
}

start().catch(err => {
  console.error('❌ Startup failed:', err && err.message ? err.message : err);
  if (String(err && err.message).includes('token')) {
    console.error('   → Check DISCORD_TOKEN in your Railway Variables.');
  }
  if (String(err && err.message).includes('intents')) {
    console.error('   → Enable "Message Content Intent" in Discord Developer Portal → your app → Bot.');
  }
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n[shutdown] ${sig} received — exiting.`);
    process.exit(0);
  });
}
