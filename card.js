// ─── Profile card renderer (canvas, no external assets) ──────────────────────
// Draws the stats row (posts / followers / following) and a wrapped bio.
// The font stack includes emoji + multi-script fallbacks so emoji / Urdu /
// Arabic / Hindi text renders as real glyphs instead of □ boxes.

const fs = require('fs');

let canvasLib = null;
function lib() {
  if (!canvasLib) canvasLib = require('@napi-rs/canvas');
  return canvasLib;
}

// Per-glyph fallback chain: first family that has the glyph wins.
const FONTS = [
  '"Noto Sans"',
  '"Noto Sans Arabic"',
  '"Noto Naskh Arabic"',
  '"Noto Sans Devanagari"',
  '"Noto Sans CJK JP"',
  '"DejaVu Sans"',
  '"Liberation Sans"',
  '"Noto Color Emoji"',
  'Arial',
  'sans-serif'
].join(', ');

let fontsChecked = false;
function ensureFonts() {
  if (fontsChecked) return;
  fontsChecked = true;
  try {
    const { GlobalFonts } = lib();
    if (typeof GlobalFonts.loadSystemFonts === 'function') {
      try { GlobalFonts.loadSystemFonts(); } catch (_) {}
    }
    const registerIf = (family, paths) => {
      try {
        if (GlobalFonts.has(family)) return;
        for (const p of paths) {
          if (fs.existsSync(p) && GlobalFonts.registerFromPath(p)) break;
        }
      } catch (_) {}
    };
    registerIf('DejaVu Sans', [
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      '/usr/share/fonts/dejavu/DejaVuSans.ttf'
    ]);
    registerIf('Noto Color Emoji', [
      '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
      '/usr/share/fonts/truetype/noto-emoji/NotoColorEmoji.ttf'
    ]);
    registerIf('Noto Sans', [
      '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
      '/usr/share/fonts/opentype/noto/NotoSans-Regular.ttf'
    ]);
    registerIf('Noto Sans Arabic', [
      '/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf'
    ]);
  } catch (_) {}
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

function wrapLines(ctx, text, maxWidth, maxLines = 6) {
  const out = [];
  const paragraphs = String(text).replace(/\r/g, '').split('\n');

  const pushLine = (line) => {
    if (out.length >= maxLines) return;
    out.push(line);
  };

  for (const para of paragraphs) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      if (out.length) pushLine(''); // keep blank lines from the bio
      continue;
    }
    let line = '';
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width <= maxWidth) {
        line = test;
        continue;
      }
      if (line) {
        pushLine(line);
        line = '';
      }
      if (ctx.measureText(w).width > maxWidth) {
        // single token wider than the card — hard break by characters
        let chunk = '';
        for (const ch of Array.from(w)) {
          if (chunk && ctx.measureText(chunk + ch).width > maxWidth) {
            pushLine(chunk);
            chunk = '';
          }
          chunk += ch;
        }
        line = chunk;
      } else {
        line = w;
      }
      if (out.length >= maxLines) break;
    }
    if (line && out.length < maxLines) pushLine(line);
    if (out.length >= maxLines) break;
  }

  // drop trailing blank lines
  while (out.length && !out[out.length - 1]) out.pop();

  if (out.length >= maxLines && out.length) {
    out[maxLines - 1] = fitText(ctx, out[maxLines - 1], maxWidth);
  }
  return out;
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
    ensureFonts();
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
    const M = 14;          // outer margin
    const PAD = 24;        // inner padding
    const AV = 112;

    const avX = M + PAD;
    const avY = M + PAD;
    const avCx = avX + AV / 2;
    const avCy = avY + AV / 2;
    const rx = avX + AV + 20;      // right block start
    const right = W - M - PAD;     // right edge of content
    const innerW = right - avX;    // full content width (avatar + text)
    const rightW = right - rx;     // width right of the avatar

    const titleFont = `bold 26px ${FONTS}`;
    const numFont = `bold 24px ${FONTS}`;
    const labelFont = `14px ${FONTS}`;
    const bioFont = `16px ${FONTS}`;
    const bioLH = 22;

    const measure = createCanvas(10, 10).getContext('2d');

    // bio lines (affects card height)
    measure.font = bioFont;
    const bioText = String(bio || '').replace(/\r/g, '').trim();
    const bioLines = bioText ? wrapLines(measure, bioText, innerW, 6) : [];

    // badge width
    let badgeW = 0;
    if (badge) {
      measure.font = `bold 12px ${FONTS}`;
      badgeW = Math.ceil(measure.measureText(String(badge)).width) + 22;
    }

    const titleBaseline = avY + 31;
    const statNumBaseline = avY + 80;
    const statLabelBaseline = statNumBaseline + 20;
    const headerBottom = Math.max(avY + AV, statLabelBaseline + 6);

    const dividerY = headerBottom + 14;
    const bioTop = headerBottom + 34;
    const bottomPad = PAD + M;

    const H = bioLines.length
      ? bioTop + (bioLines.length - 1) * bioLH + 8 + bottomPad
      : headerBottom + bottomPad;

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    // Background
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);

    // Card frame
    ctx.fillStyle = '#0d0d0d';
    ctx.beginPath();
    ctx.roundRect(M, M, W - M * 2, H - M * 2, 20);
    ctx.fill();

    // Avatar
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, AV / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    let drewPic = false;
    if (profilePic) {
      try {
        const img = await loadImage(profilePic);
        const iw = img.width || AV;
        const ih = img.height || AV;
        const scale = Math.max(AV / iw, AV / ih);
        const dw = iw * scale;
        const dh = ih * scale;
        ctx.drawImage(img, avX + (AV - dw) / 2, avY + (AV - dh) / 2, dw, dh);
        drewPic = true;
      } catch (_) {}
    }
    if (!drewPic) {
      const colors = ['#e74c3c', '#3498db', '#2ecc71', '#9b59b6', '#f39c12', '#1abc9c', '#e67e22'];
      const idx = (String(username).charCodeAt(0) || 65) % colors.length;
      ctx.fillStyle = colors[idx];
      ctx.fillRect(avX, avY, AV, AV);
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold 44px ${FONTS}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(username).slice(0, 1).toUpperCase() || '?', avCx, avCy + 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
    ctx.restore();

    // Avatar ring
    ctx.strokeStyle = '#2e2e2e';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(avCx, avCy, AV / 2 + 1, 0, Math.PI * 2);
    ctx.stroke();

    // Username
    ctx.fillStyle = '#ffffff';
    ctx.font = titleFont;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    const badgeReserve = badge ? badgeW + 14 : 0;
    const verifiedReserve = verified ? 30 : 0;
    const maxUserW = Math.max(80, rightW - 8 - badgeReserve - verifiedReserve);
    const shownName = fitText(ctx, '@' + String(username), maxUserW);
    ctx.fillText(shownName, rx, titleBaseline);
    const nameW = ctx.measureText(shownName).width;

    // Verified badge
    if (verified) {
      const cx = Math.min(rx + nameW + 16, right - badgeReserve - 12);
      const cy = titleBaseline - 9;
      ctx.fillStyle = '#0095f6';
      ctx.beginPath();
      ctx.arc(cx, cy, 10.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - 4.5, cy);
      ctx.lineTo(cx - 1, cy + 3.6);
      ctx.lineTo(cx + 5, cy - 3.8);
      ctx.stroke();
    }

    // Optional status badge (BANNED / RECOVERED / ...)
    if (badge) {
      ctx.font = `bold 12px ${FONTS}`;
      const bx = right - badgeW;
      const by = M + 6;
      ctx.fillStyle = badgeColor;
      ctx.beginPath();
      ctx.roundRect(bx, by, badgeW, 22, 11);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.fillText(String(badge), bx + badgeW / 2, by + 15);
      ctx.textAlign = 'left';
    }

    // Stats row — always drawn, evenly spread across the full right block
    const stats = [
      { num: fmtCardNum(posts), label: 'posts' },
      { num: fmtCardNum(followers), label: 'followers' },
      { num: fmtCardNum(following), label: 'following' }
    ];
    const colW = rightW / 3;
    ctx.textAlign = 'center';
    stats.forEach((s, i) => {
      const cx = rx + colW * (i + 0.5);
      ctx.fillStyle = '#ffffff';
      ctx.font = numFont;
      ctx.fillText(s.num, cx, statNumBaseline);
      ctx.fillStyle = '#a8a8a8';
      ctx.font = labelFont;
      ctx.fillText(s.label, cx, statLabelBaseline);
    });
    ctx.textAlign = 'left';

    // Bio
    if (bioLines.length) {
      ctx.strokeStyle = '#1f1f1f';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(avX, dividerY + 0.5);
      ctx.lineTo(right, dividerY + 0.5);
      ctx.stroke();

      ctx.fillStyle = '#e6e6e6';
      ctx.font = bioFont;
      let by = bioTop;
      for (const line of bioLines) {
        if (line) ctx.fillText(fitText(ctx, line, innerW), avX, by);
        by += bioLH;
      }
    }

    return canvas.toBuffer('image/png');
  } catch (err) {
    console.error('[card] render failed:', err && err.message ? err.message : err);
    return null;
  }
}

module.exports = { renderProfileCard, fmtCardNum };
