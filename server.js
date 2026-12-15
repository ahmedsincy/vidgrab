'use strict';
/**
 * VidGrab — mobile-first video downloader. Zero npm dependencies (pure Node http).
 * Platforms: TikTok (public API), Instagram / Facebook / X / YouTube (yt-dlp).
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 8099;
const PUB = __dirname;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';
const YTDLP = process.env.YTDLP || 'yt-dlp';

/* ------------------------------------------------------------------ utils */

function httpGet(url, { headers = {}, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { headers: Object.assign({ 'User-Agent': UA }, headers) }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
async function httpGetJson(url, opts) {
  const r = await httpGet(url, opts);
  if (r.status !== 200) throw new Error('upstream_' + r.status);
  return JSON.parse(r.body.toString('utf8'));
}
function httpHead(url, timeout = 8000) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, { method: 'HEAD', headers: { 'User-Agent': UA } }, (res) => {
      resolve(Number(res.headers['content-length']) || 0);
      res.resume();
    });
    req.setTimeout(timeout, () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
    req.end();
  });
}

function humanSize(bytes) {
  if (!bytes || bytes <= 0) return null;
  const u = ['بايت', 'كيلو', 'ميجا', 'جيجا'];
  let i = 0, n = bytes;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  const v = n >= 10 || i === 0 ? Math.round(n) : Number(n.toFixed(1));
  return v + ' ' + u[i];
}
function fmtDuration(sec) {
  if (!sec || sec <= 0) return null;
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}

/* ------------------------------------------------------- platform detect */

function detectPlatform(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return { platform: 'unknown', url: raw }; }
  const h = u.hostname.replace(/^www\./, '').replace(/^m\./, '');
  const url = u.toString();
  if (/(^|\.)youtube\.com$/.test(h) || h === 'youtu.be') return { platform: 'youtube', url };
  if (/(^|\.)tiktok\.com$/.test(h)) return { platform: 'tiktok', url };
  if (/(^|\.)instagram\.com$/.test(h) || h === 'instagr.am') return { platform: 'instagram', url };
  if (/(^|\.)facebook\.com$/.test(h) || h === 'fb.watch' || h === 'fb.com') return { platform: 'facebook', url };
  if (/(^|\.)twitter\.com$/.test(h) || h === 'x.com' || h === 't.co') return { platform: 'x', url };
  return { platform: 'unknown', url };
}

/* ------------------------------------------------------------- adapters */

async function tiktokInfo(url) {
  let j = null;
  try {
    j = await httpGetJson('https://www.tikwm.com/api/?url=' + encodeURIComponent(url) + '&hd=1', { timeout: 25000 });
  } catch (e) {
    j = null;
  }
  if (!j || j.code !== 0 || !j.data) {
    // fallback: some hosts are blocked by the public API, so extract directly
    const y = await ytdlpJson(url);
    const formats = await formatsFromYtdlp(y);
    const info = {
      platform: 'tiktok',
      title: y.title || 'فيديو تيك توك',
      thumb: y.thumbnail || null,
      duration: y.duration || null,
      durationText: fmtDuration(y.duration),
      author: y.uploader || y.uploader_id || null,
      formats,
      note: null,
    };
    await fillSizes(info, y);
    return info;
  }
  const d = j.data;
  const formats = [];
  if (d.hdplay) formats.push({ id: 'hd', kind: 'direct', label: 'HD — بدون علامة مائية', quality: 'HD', ext: 'mp4', sizeBytes: d.hd_size || d.size || null, url: d.hdplay, recommended: true });
  if (d.play) formats.push({ id: 'sd', kind: 'direct', label: 'جودة عادية — بدون علامة مائية', quality: 'SD', ext: 'mp4', sizeBytes: d.size || null, url: d.play, recommended: !d.hdplay });
  if (d.wmplay) formats.push({ id: 'wm', kind: 'direct', label: 'بالعلامة المائية', quality: 'SD', ext: 'mp4', sizeBytes: d.wm_size || null, url: d.wmplay });
  if (d.music_info && d.music_info.play) formats.push({ id: 'mp3', kind: 'direct', label: 'الصوت فقط', quality: 'صوت', ext: 'mp3', sizeBytes: null, url: d.music_info.play });
  return {
    platform: 'tiktok',
    title: (d.title || 'فيديو تيك توك').trim(),
    thumb: d.cover || d.origin_cover || null,
    duration: d.duration || null,
    durationText: fmtDuration(d.duration),
    author: d.author && d.author.unique_id ? '@' + d.author.unique_id : null,
    formats,
    note: null,
  };
}

function ytdlpJson(url) {
  return new Promise((resolve, reject) => {
    const args = ['--no-warnings', '--no-playlist', '--js-runtimes', 'node', '-J', url];
    execFile(YTDLP, args, { timeout: 75000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message);
        let code = 'extract_failed';
        if (/Sign in to confirm|not a bot|cookies/i.test(msg)) code = 'bot_blocked';
        else if (/login|rate-limit|429|requested content is not available/i.test(msg)) code = 'login_required';
        else if (/Unsupported URL|no video|There is no video/i.test(msg)) code = 'unsupported';
        return reject(Object.assign(new Error(code), { detail: msg.split('\n').filter(Boolean).slice(-2).join(' ') }));
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(Object.assign(new Error('parse_failed'))); }
    });
  });
}

// Build a clean, de-duplicated quality list from a yt-dlp info dict.
async function formatsFromYtdlp(j) {
  const all = (j.formats || []).filter((f) => f.url);
  const hasAudio = (f) => f.acodec && f.acodec !== 'none';
  const hasVideo = (f) => f.vcodec && f.vcodec !== 'none';
  // yt-dlp leaves codecs unknown for some extractors (Instagram): treat as progressive
  const OK_EXT = new Set(['mp4', 'm4a', 'webm', 'mov', 'mp3']);
  const progressive = all.filter((f) => ((!f.vcodec && !f.acodec) || (hasAudio(f) && hasVideo(f)))
    && OK_EXT.has((f.ext || '').toLowerCase())
    && !(f.filesize && f.filesize < 20000));
  const videoOnly = all.filter((f) => hasVideo(f) && !hasAudio(f));
  const audioOnly = all.filter((f) => hasAudio(f) && !hasVideo(f));

  const out = [];
  if (progressive.length) {
    // progressive renditions already carry audio: keep the distinct ones, largest first
    const seen = new Set();
    const uniq = [];
    for (const f of progressive.sort((a, b) => (b.filesize || 0) - (a.filesize || 0) || (b.height || 0) - (a.height || 0))) {
      const k = (f.filesize || 0) + ':' + (f.height || 0) + ':' + (f.ext || '');
      if (seen.has(k)) continue;
      seen.add(k); uniq.push(f);
    }
    uniq.slice(0, 3).forEach((f, i) => out.push({
      id: f.format_id, kind: 'ytdlp',
      label: i === 0 ? 'الفيديو الأصلي بالصوت' : 'نسخة أخف بالصوت',
      quality: f.height ? f.height + 'p' : (i === 0 ? 'أصلي' : 'أخف'),
      ext: f.ext || 'mp4', sizeBytes: f.filesize || f.filesize_approx || null,
      height: f.height || 0, recommended: i === 0,
    }));
  }
  // video-only renditions: highest few, merged with audio at download time
  if (!progressive.length && videoOnly.length) {
    const byH = new Map();
    for (const f of videoOnly) {
      const h = f.height || 0;
      if (!byH.has(h) || (f.tbr || 0) > (byH.get(h).tbr || 0)) byH.set(h, f);
    }
    const picked = [...byH.values()].sort((a, b) => (b.height || 0) - (a.height || 0)).slice(0, 4);
    for (const f of picked) {
      out.push({ id: f.format_id, kind: 'ytdlp-merge', label: (f.height ? f.height + 'p' : 'فيديو') + ' بالصوت (بعد الدمج)', quality: f.height ? f.height + 'p' : 'فيديو', ext: 'mp4', sizeBytes: f.filesize || f.filesize_approx || null, height: f.height || 0 });
    }
  }
  if (!out.length && audioOnly.length) {
    audioOnly.sort((a, b) => (b.abr || 0) - (a.abr || 0));
    const a = audioOnly[0];
    out.push({ id: a.format_id, kind: 'ytdlp', label: 'الصوت فقط', quality: 'صوت', ext: a.ext || 'm4a', sizeBytes: a.filesize || a.filesize_approx || null, height: 0 });
  }
  return out;
}

// Fill missing sizes by asking the CDN for content-length.
async function fillSizes(info, j) {
  const byId = {};
  for (const f of (j.formats || [])) byId[f.format_id] = f;
  await Promise.all(info.formats.map(async (f) => {
    if (f.sizeBytes) return;
    const src = byId[f.id];
    if (!src || !src.url) return;
    const len = await httpHead(src.url);
    if (len) f.sizeBytes = len;
  }));
  for (const f of info.formats) f.sizeText = humanSize(f.sizeBytes);
  return info;
}

/* --------------------------------------------------------------- server */

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

async function handleInfo(query, res) {
  const raw = (query.get('url') || '').trim();
  if (!raw) return json(res, 400, { error: 'no_url', message: 'حط لينك الفيديو الأول.' });
  const { platform, url } = detectPlatform(raw);
  if (platform === 'unknown') return json(res, 400, { error: 'unsupported_host', message: 'اللينك ده مش من يوتيوب أو تيك توك أو إنستجرام أو فيسبوك أو إكس.' });

  try {
    let info;
    if (platform === 'tiktok') {
      info = await tiktokInfo(url);
      for (const f of info.formats) f.sizeText = humanSize(f.sizeBytes);
    } else {
      const j = await ytdlpJson(url);
      info = {
        platform,
        title: j.title || j.description || 'فيديو',
        thumb: j.thumbnail || null,
        duration: j.duration || null,
        durationText: fmtDuration(j.duration),
        author: j.uploader || j.channel || j.uploader_id || null,
        formats: await formatsFromYtdlp(j),
        note: null,
      };
      await fillSizes(info, j);
    }
    // drop placeholder renditions whose real size turns out to be tiny
    info.formats = (info.formats || []).filter((f) => !(f.sizeBytes && f.sizeBytes < 20000));
    info.sourceUrl = url;
    if (!info.formats || !info.formats.length) return json(res, 422, { error: 'no_formats', platform, message: 'ملقيتش جودات قابلة للتنزيل للفيديو ده.' });
    return json(res, 200, info);
  } catch (e) {
    const code = e.message || 'error';
    const map = {
      bot_blocked: 'يوتيوب رافض التنزيل من سيرفر الموقع دلوقتي (بيطلب تسجيل دخول). القيد ده من يوتيوب نفسه مش من الموقع.',
      login_required: 'اللينك ده محتاج تسجيل دخول عشان يتنزّل (حساب خاص أو محتوى مش عام).',
      unsupported: 'اللينك مش مدعوم، أو الفيديو مش متاح للعامة.',
      tiktok_failed: 'تيك توك مردّش على اللينك ده. اتأكد إنه فيديو عام وشغال.',
      no_formats: 'ملقيتش جودات قابلة للتنزيل للفيديو ده.',
    };
    const message = map[code] || 'حصلت مشكلة وأنا بجيب جودات الفيديو. جرّب تاني أو بلينك تاني.';
    return json(res, 502, { error: code, platform, message, hint: code });
  }
}

function streamUrl(res, src, name) {
  let u;
  try { u = new URL(src); } catch { return json(res, 400, { error: 'bad_src' }); }
  if (!/^https?:$/.test(u.protocol)) return json(res, 400, { error: 'bad_src' });
  const mod = u.protocol === 'http:' ? http : https;
  const up = mod.get(u, { headers: { 'User-Agent': UA, 'Referer': u.origin + '/', 'Accept': '*/*' } }, (r) => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
      const next = new URL(r.headers.location, u).toString();
      res.writeHead(302, { Location: '/api/download?src=' + encodeURIComponent(next) + '&name=' + encodeURIComponent(name) });
      return res.end();
    }
    if (r.statusCode !== 200) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('تعذر تنزيل الملف من المصدر (' + r.statusCode + ')');
    }
    const headers = {
      'Content-Type': r.headers['content-type'] || 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Cache-Control': 'no-store',
    };
    if (r.headers['content-length']) headers['Content-Length'] = r.headers['content-length'];
    res.writeHead(200, headers);
    r.pipe(res);
    r.on('error', () => res.destroy());
  });
  up.setTimeout(120000, () => up.destroy(new Error('timeout')));
  up.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('تعذر الاتصال بالمصدر'); });
}

// Download via yt-dlp (handles merging video+audio), then stream the finished file.
function ytdlpDownload(res, pageUrl, fmtId, name) {
  const tmp = path.join(os.tmpdir(), 'vg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.mp4');
  const selector = fmtId ? `${fmtId}+bestaudio/${fmtId}/best` : 'best';
  const args = ['--no-warnings', '--no-playlist', '--js-runtimes', 'node', '-f', selector, '--merge-output-format', 'mp4', '-o', tmp, pageUrl];
  execFile(YTDLP, args, { timeout: 300000, maxBuffer: 8 * 1024 * 1024 }, (err) => {
    const file = fs.existsSync(tmp) ? tmp : null;
    if (err || !file) {
      try { if (file) fs.unlinkSync(file); } catch {}
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('مقدرتش أنزّل الفيديو من المصدر.');
    }
    let st;
    try { st = fs.statSync(file); } catch { st = null; }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Content-Length': st ? st.size : undefined,
      'Cache-Control': 'no-store',
    });
    const rs = fs.createReadStream(file);
    rs.pipe(res);
    rs.on('close', () => { try { fs.unlinkSync(file); } catch {} });
    rs.on('error', () => { res.destroy(); try { fs.unlinkSync(file); } catch {} });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = u.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); return res.end(); }
  if (p === '/api/info') return handleInfo(u.searchParams, res);
  if (p === '/api/download') {
    const name = (u.searchParams.get('name') || 'video.mp4').replace(/[^\w.\-\u0600-\u06FF]+/g, '_').slice(0, 80);
    const page = u.searchParams.get('page');
    if (page) return ytdlpDownload(res, page, u.searchParams.get('fmt'), name);
    return streamUrl(res, u.searchParams.get('src'), name);
  }
  if (p === '/health') return json(res, 200, { ok: true });

  const ALLOW = new Set(['/index.html']);
  const file = p === '/' ? '/index.html' : p;
  if (!ALLOW.has(file)) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<h1>404</h1>'); }
  const full = path.join(PUB, 'index.html');
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<h1>404</h1>'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

server.listen(PORT, () => console.log('VidGrab on http://localhost:' + PORT));
