# IG Monitor Bot V2 — Railway Ready

Discord bot that watches Instagram accounts for ban / unban / verify / follower changes and posts alerts (with a profile card image) to Discord.

---

## 1. Discord setup (do this first)

1. Go to https://discord.com/developers/applications → **New Application** → **Bot** → **Reset Token** → copy the token.
2. On the **Bot** page, turn ON **Message Content Intent** (Privileged Gateway Intents).
   - Without this the bot logs in but never sees commands.
3. Invite the bot to your server with **Administrator** permission (or at minimum: Send Messages, Embed Links, Attach Files, Read Message History, Manage Channels).
4. Copy your own Discord **User ID** (Discord → Settings → Advanced → Developer Mode → right-click your name → Copy User ID).
   Put it in `OWNER_ID_1` — only owner / allowed users can run owner commands, and servers must be authorized with `,guildaccess add <serverId>`.

## 2. Railway deploy

### Option A — GitHub
1. Push this folder to a GitHub repo.
2. Railway → **New Project** → **Deploy from GitHub repo** → pick the repo.
3. Railway auto-detects the `Dockerfile` (also declared in `railway.json`).
4. Go to **Variables** and add:

| Variable | Required | Description |
|---|---|---|
| `DISCORD_TOKEN` | ✅ | Bot token from Discord Developer Portal (`DISCORD_BOT_TOKEN` also accepted) |
| `OWNER_ID_1` | ✅ (recommended) | Your Discord user ID |
| `OWNER_ID_2` | – | Second owner ID |
| `ALLOWED_USER_IDS` | – | Extra user IDs, comma separated |
| `MONGODB_URI` | – | MongoDB connection string. **Optional** — if empty the bot stores data locally in `/app/data/db.json` |
| `CHECK_INTERVAL` | – | Check interval in ms (default `90000`) |
| `BAN_CHANNEL_ID` / `UNBAN_CHANNEL_ID` | – | Default alert channels (optional, can also be set with `,setchannel`) |
| `DATA_DIR` | – | Local storage folder (default `/app/data`) |

5. (Optional but recommended) Add a **Volume** mounted at `/app/data` so watches survive a redeploy.
6. Deploy. In **Deploy Logs** you should see:

```
[DB] MONGODB_URI not set — using local file storage.
[DB] Local storage ready: /app/data/db.json
✅ Logged in as YourBot#1234
```

### Option B — Railway CLI
```bash
npm i -g @railway/cli
railway login
railway init
railway up
railway variables --set DISCORD_TOKEN=your_token_here --set OWNER_ID_1=your_id
```

## 3. Discord commands (default prefix `,`)

```
,watch <user>            watch for ban/unban automatically
,banwatch <user>         watch for ban only
,unbanwatch <user>       watch for unban only
,multiwatch u1 u2 u3     watch several users
,unwatch <user>          stop watching
,check <user>            status + profile card screenshot
,status <user>           current status
,watchlist / ,banlist / ,unbanlist
,pause / ,resume <user>
,followers <user> [n]    track follower changes
,verifywatch <user>      alert when account gets verified
,history <user> / ,logs
,stats / ,watchstats / ,ping / ,uptime / ,botinfo / ,help
```

Owner commands:
```
,guildaccess add <serverId> [7d]
,givepremium add @user [30d]
,setchannel ban|unban|verify
,setping @role
,prefix <char>
,interval <seconds>
,setstatus <status|activity>
,update send <message>
,mon / ,moff
```

## 4. Notes for Railway

- **Memory:** Chromium is heavy. Use a plan with at least **512 MB** RAM. The bot runs only one browser at a time (a lock queue), blocks images/fonts to save memory, and closes the browser after every check.
- **Crash safety:** unhandled rejections / uncaught exceptions are logged instead of killing the process; Discord and Puppeteer calls are wrapped, failed checks are retried and skipped instead of crashing.
- **Data storage:** with `MONGODB_URI` set, MongoDB is used. Without it (or if MongoDB is unreachable) the bot automatically falls back to `/app/data/db.json`. Without a Railway Volume that file is reset on redeploy.
- **Healthcheck:** if Railway exposes a port (`PORT` variable), the bot answers `200 ok` on it automatically.
- **First run:** after invite, run `,guildaccess add <serverId>` from an owner account so the server is allowed to use commands.

## 5. What's new in 2.0.2 (profile card fix)

- The profile card image now **always** shows the three counters: **posts**, **followers**, **following** (with clear labels), even when a value is missing (shown as `—`). The old card clipped the stats on some layouts.
- Counters are read from **three sources** so they don't come back empty: `og:description` meta, `meta name="description"`, and the profile JSON embedded in the page (`edge_followed_by.count` / `edge_follow.count` / `edge_owner_to_timeline_media.count`).
- If Instagram serves a **login wall**, the bot now falls back to Instagram's web profile JSON endpoint and retries instead of reporting a fake "banned".
- Profile bio is extracted and shown on the card when available.
- New file: `card.js` (shared card renderer used by the bot).

## Local run (Windows / Linux)

```bash
npm install
npm run build        # downloads Chrome for Puppeteer (not needed on Railway/Docker)
npm start
```

## 6. What's new in 2.0.4 (banned-account detection fix)

- **Already-banned accounts are now detected correctly.** Counters used to be kept as strings, so a banned profile page reporting `0 Followers / 0 Following` counted as "has stats" and `/watch` showed it as active. Counters are now parsed to real numbers, and zero is treated as zero.
- **Suspicious pages are verified against Instagram's profile JSON.** When the page is a login wall, unavailable, or reports 0 counters, the bot asks `web_profile_info`; `404 / user_not_found` means the account is gone → `🔴 Currently Banned` (watch for recovery), while a real user object means the account is alive (even with 0 counters).
- `/watch` on a banned account now shows `🔴 Currently Banned` + recovery watch, same as before.

## 7. What's new in 2.0.3 (card text fix)

- **Emoji / Urdu / Arabic text on the card is no longer rendered as □ boxes.** The card uses a font fallback stack (`Noto Sans`, `Noto Sans Arabic`, `Noto Sans Devanagari`, `DejaVu Sans`, `Liberation Sans`, `Noto Color Emoji`) and the Dockerfile now installs `fonts-dejavu-core`, `fonts-noto-core` and `fonts-noto-color-emoji`, so emoji and right-to-left scripts draw as real glyphs.
- **Layout now fits the content:** stat columns are evenly spread across the full card width, avatar image uses cover-fit (never stretched), bio wraps with a divider line and the card height is computed from the number of bio lines (no dead space at the bottom, max 6 lines with `…`).
- No changes to commands, DB, or startup behaviour.

## 8. What's new in 2.0.5 (fake ban alerts fix)

**Why false bans happened:** from a datacenter IP (Railway, VPS, cloud), Instagram answers anonymous requests with a login redirect or a **404 HTML "Page Not Found"** — for *every* account, including `@instagram` and `@zuck`. The bot treated any `404` as "account banned", so every watch turned into a fake ban alert.

**What changed:**
- **Only a real JSON answer can mark an account banned.** `404 + HTML page`, login redirects, 401/403/429, timeouts and empty bodies are all classified as **blocked** (skip the check, no alert) instead of banned.
- **Canary guard:** before any ban verdict is accepted, a known-good control account (`CANARY_USERNAME`, default `instagram`) is checked. If the control account also reads as gone/blocked, Instagram is blocking the server and the verdict is thrown away.
- **Ban confirmation:** a ban is announced only after `BAN_CONFIRM_COUNT` (default 2) consecutive *gone* verdicts, at least `BAN_CONFIRM_GAP_MS` (default 45s) apart. Any healthy reading resets the counter.
- **Unconfirmed results never fire alerts** — including the "account recovered" side, so unban watches can't false-trigger either.
- **New `,diag [username]` command** shows exactly what Instagram returned (verdict, evidence, page HTTP, API HTTP + JSON?, canary status, auth mode).
- **Optional `IG_SESSIONID` (Instagram session cookie) and `IG_PROXY` (residential proxy)** — set either one and the checks become fully reliable from Railway.
- Watches restored on boot are now staggered, `,interval` minimum raised to 60s.

### Recommended setup on Railway
Add **one** of these variables:
- `IG_SESSIONID` — `sessionid` cookie of a throwaway Instagram account, or
- `IG_PROXY` — `http://user:pass@host:port`

Then run `,diag zuck` in Discord: you should see `Verdict: Active` and `Canary check: healthy`.


## 9. What's new in 2.0.6 (checks work without a login cookie)

**Why you still saw `Instagram blocked the check`:** 2.0.5 stopped the false ban alerts, but from Railway's IP the normal profile page (`instagram.com/<user>/`) and the JSON API are both behind Instagram's login wall. So every check came back **blocked** — `,unbanwatch` refused with *"Instagram blocked the check"* and no watch could be created.

**The fix — the embed page:** Instagram's embed view (`instagram.com/<user>/embed/`) is meant to be shown on third-party websites, so it is served **without login**, from datacenter IPs too. It renders a real verdict:

- live account -> header with followers / posts count + avatar
- banned or deleted -> *"The link to this profile may be broken, or the profile may have been removed."*

The bot now tries the normal profile page first, and whenever that comes back blocked/unclear it automatically falls back to the embed page. `IG_SESSIONID` and `IG_PROXY` are now **optional** — you can leave them out and checks still work.

**What it looks like now** (` ,diag zuck `):
- `Verdict: Active`
- `Evidence: embed:embed_profile`
- `Canary check: healthy`

And `,unbanwatch <user>` works: if the account is really gone it sets up the recovery watch (ban verdict still needs 2 checks + canary healthy, so no fake alerts).
