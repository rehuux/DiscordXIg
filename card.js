// ─── Profile card renderer (canvas, no external assets) ──────────────────────
// Always draws the stats row (posts / followers / following) so the counts are
// visible on the image even when one of the values is unknown (shown as "—").

let canvasLib = null;
function lib() {
  if (!canvasLib) canvasLib = require('@napi-rs/canvas');
  return canvasLib;
}

function fmtCardNum(n) {
  if (n === null || n === undefined || n === '') return '—';
  const num = typeof n === 'number' ? n : parseInt(String(n).replace(/,/g, ''), 10);
  if (!Number.isFinite(num)) return '—';
  if (num >= 1e9) return (num / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (num >= 1e6) return (num / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1e3) return (num / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return num.toLocaleString('en-US');
}

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + '…').width > maxWidth) t = t.slice(0, -1);
  return t + '…';
}

function wrapLines(ctx, text, maxWidth) {
  const out = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const words = rawLine.split(/\s+/).filter(Boolean);
    let line = '';
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > maxWidth && line) {
        out.push(line);
        line = w;
      } else {
        line = test;
      }
      if (out.length > 4) break;
    }
    if (line && out.length <= 4) out.push(line);
  }
  return out.slice(0, 5);
}

/**
 * @param {object} p
 * @param {string} p.username
 * @param {string|number|null} p.posts
 * @param {string|number|null} p.followers
 * @param {string|number|null} p.following
 * @param {Buffer|string|null} p.profilePic
 * @param {string} [p.bio]
 * @param {boolean} [p.verified]
 * @param {string} [p.badge]  optional status line e.g. "BANNED" / "RECOVERED"
 * @param {string} [p.badgeColor]
 * @returns {Promise<Buffer|null>}
 */
async function renderProfileCard(p) {
  try {
    const { createCanvas, loadImage } = lib();
    const {
      username = 'unknown',
      posts = null,
      followers = null,
      following = null,
      profilePic = null,
      bio = '',
      verified = false,
      badge = '',
      badgeColor = '#e74c3c'
    } = p || {};

    const W = 900;
    const PAD = 34;
    const AV = 112;
    const BG = '#000000';
    const CARD = '#0d0d0d';

    const measure = createCanvas(10, 10).getContext('2d');
    measure.font = '14px "Liberation Sans", "DejaVu Sans", "Noto Sans", Arial, sans-serif';
    const bioLines = bio ? wrapLines(measure, bio, W - PAD * 2) : [];

    const rx = PAD + AV + 26;
    const titleBaseline = PAD + 34;
    const statNumBaseline = PAD + 80;
    const statLabelBaseline = statNumBaseline + 19;
    const topBlockBottom = PAD + Math.max(AV, 104);
    const bioTop = topBlockBottom + 22;
    const bioHeight = bioLines.length ? bioLines.length * 20 + 6 : 0;
    const H = (bioLines.length ? bioTop + bioHeight : topBlockBottom) + PAD;

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    // Background
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);

    // Subtle card frame
    ctx.fillStyle = CARD;
    ctx.beginPath();
    ctx.roundRect(12, 12, W - 24, H - 24, 22);
    ctx.fill();

    // Avatar
    const avatarX = PAD, avatarY = PAD;
    ctx.save();
    ctx.beginPath();
    ctx.arc(avatarX + AV / 2, avatarY + AV / 2, AV / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    let drewPic = false;
    if (profilePic) {
      try {
        // Accept Buffer or URL/data-URL string
        const img = await loadImage(profilePic);
        ctx.drawImage(img, avatarX, avatarY, AV, AV);
        drewPic = true;
      } catch (_) {}
    }
    if (!drewPic) {
      const colors = ['#e74c3c', '#3498db', '#2ecc71', '#9b59b6', '#f39c12', '#1abc9c', '#e67e22'];
      const idx = (String(username).charCodeAt(0) || 65) % colors.length;
      ctx.fillStyle = colors[idx];
      ctx.fillRect(avatarX, avatarY, AV, AV);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 44px "Liberation Sans", Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(username).slice(0, 1).toUpperCase() || '?', avatarX + AV / 2, avatarY + AV / 2 + 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
    ctx.restore();

    // Avatar ring
    ctx.strokeStyle = '#3a3a3a';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(avatarX + AV / 2, avatarY + AV / 2, AV / 2 + 1, 0, Math.PI * 2);
    ctx.stroke();

    // Username
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 26px "Liberation Sans", "DejaVu Sans", Arial, sans-serif';
    ctx.textBaseline = 'alphabetic';
    const maxUserW = W - rx - PAD - (verified ? 34 : 0);
    const shownName = fitText(ctx, '@' + String(username), maxUserW);
    ctx.fillText(shownName, rx, titleBaseline);
    const nameW = ctx.measureText(shownName).width;

    // Verified badge
    if (verified) {
      const bx = rx + nameW + 12;
      const by = titleBaseline - 20;
      ctx.fillStyle = '#0095f6';
      ctx.beginPath();
      ctx.arc(bx + 11, by + 11, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(bx + 5.5, by + 11);
      ctx.lineTo(bx + 9.5, by + 15);
      ctx.lineTo(bx + 17, by + 7);
      ctx.stroke();
    }

    // Optional status badge (BANNED / RECOVERED / ...)
    if (badge) {
      ctx.font = 'bold 12px "Liberation Sans", Arial, sans-serif';
      const bw = ctx.measureText(badge).width + 22;
      const bx = W - PAD - bw;
      const by = 18;
      ctx.fillStyle = badgeColor;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, 24, 12);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(badge, bx + 11, by + 16);
    }

    // Stats row — always drawn, even when a value is missing
    const stats = [
      { num: fmtCardNum(posts), label: 'posts' },
      { num: fmtCardNum(followers), label: 'followers' },
      { num: fmtCardNum(following), label: 'following' }
    ];
    const colW = Math.min(150, Math.floor((W - rx - PAD) / 3));
    let sx = rx;
    for (const s of stats) {
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 24px "Liberation Sans", "DejaVu Sans", Arial, sans-serif';
      ctx.fillText(s.num, sx, statNumBaseline);
      ctx.fillStyle = '#a8a8a8';
      ctx.font = '14px "Liberation Sans", "DejaVu Sans", Arial, sans-serif';
      ctx.fillText(s.label, sx, statLabelBaseline);
      sx += colW;
    }

    // Bio
    if (bioLines.length) {
      ctx.fillStyle = '#e6e6e6';
      ctx.font = '14px "Liberation Sans", "DejaVu Sans", Arial, sans-serif';
      let by = bioTop;
      for (const line of bioLines) {
        ctx.fillText(fitText(ctx, line, W - PAD * 2), PAD, by);
        by += 20;
      }
    }

    return canvas.toBuffer('image/png');
  } catch (err) {
    console.error('[card] render failed:', err && err.message ? err.message : err);
    return null;
  }
}

module.exports = { renderProfileCard, fmtCardNum };
