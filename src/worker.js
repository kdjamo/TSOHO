// TSOHO worker: visit tracking, private report, signed video tokens.
// Anything that is not /api/* or /report/* is served from ./public by the assets binding.

const TYPES = new Set(['pageview', 'perf', 'click', 'seen', 'scroll', 'video', 'rage', 'leave', 'first_action']);
const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|facebookcatalog|meta-external|preview|headless|lighthouse|pingdom|uptime|python-requests|curl\/|wget|httpclient/i;
const TZ = 'Australia/Sydney';

// Visits that come from these big data-centre networks are machines, not people
// (for example Meta's ad-review browsers). Meta, Amazon, Google, Microsoft, DigitalOcean,
// OVH, Hetzner, Akamai/Linode, Oracle, Alibaba, Vultr. They are kept but flagged as bots.
const DATA_CENTRE_ASNS = new Set([32934, 16509, 14618, 15169, 396982, 8075, 14061, 16276, 24940, 63949, 31898, 45102, 20473]);

// Stats older than this many days are cleared out automatically once a week.
const RETENTION_DAYS = 180;

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.DB.prepare('DELETE FROM events WHERE ts < ?').bind(Date.now() - RETENTION_DAYS * 86400000).run());
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/t' && request.method === 'POST') return await collect(request, env);
      if (p.startsWith('/api/video-token/') && request.method === 'GET') return await videoToken(request, env, p.slice('/api/video-token/'.length));
      if (p.startsWith('/report/')) return await report(request, env, url);
    } catch (e) {
      return new Response('Something went wrong', { status: 500 });
    }
    return env.ASSETS.fetch(request);
  }
};

/* ---------- 1. Receive tracking events ---------- */
// Pages whose recording has been switched off (settings rows named off:<page>). Cached for 30 seconds.
let pausedCache = { t: 0, set: new Set() };
async function pausedPages(env) {
  const now = Date.now();
  if (now - pausedCache.t < 30000) return pausedCache.set;
  let set = new Set();
  try {
    const r = await env.DB.prepare("SELECT k FROM settings WHERE k LIKE 'off:%'").bind().all();
    set = new Set((r.results || []).map(function (x) { return String(x.k).slice(4); }));
  } catch (e) {}
  pausedCache = { t: now, set: set };
  return set;
}

async function collect(request, env) {
  const origin = request.headers.get('origin');
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === new URL(request.url).host; } catch (e) {}
    if (!ok) return new Response(null, { status: 403 });
  }
  const text = await request.text();
  if (text.length > 4000) return new Response(null, { status: 413 });
  let b;
  try { b = JSON.parse(text); } catch (e) { return new Response(null, { status: 400 }); }
  if (!b || typeof b !== 'object' || !TYPES.has(b.type)) return new Response(null, { status: 400 });
  if (!/^[a-z0-9]{6,40}$/.test(String(b.v || ''))) return new Response(null, { status: 400 });
  if (!/^[a-z0-9-]{1,40}$/.test(String(b.page || ''))) return new Response(null, { status: 400 });
  if ((await pausedPages(env)).has(String(b.page))) return new Response(null, { status: 204 });

  let data = '{}';
  if (b.data && typeof b.data === 'object' && !Array.isArray(b.data)) {
    const s = JSON.stringify(b.data);
    if (s.length <= 1500) data = s;
  }
  const ua = request.headers.get('user-agent') || '';
  const cf = request.cf || {};
  const bot = BOT_RE.test(ua) || cf.verifiedBotCategory || DATA_CENTRE_ASNS.has(Number(cf.asn)) ? 1 : 0;
  const t = Math.min(Math.max(parseInt(b.t, 10) || 0, 0), 86400);

  await env.DB.prepare(
    'INSERT INTO events (ts,visit_id,page,variant,type,t,data,country,region,city,bot,ua) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(
    Date.now(), b.v, b.page, String(b.variant || '').slice(0, 20), b.type, t, data,
    String(cf.country || ''), String(cf.region || ''), String(cf.city || ''), bot, ua.slice(0, 200)
  ).run();
  return new Response(null, { status: 204 });
}

/* ---------- 2. Signed Cloudflare Stream tokens ---------- */
function b64url(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Videos this worker may give out play tokens for. Add a video ID here for each new video.
const VIDEOS = ['3de4a9355c12ed0845d590ec82d4d539'];

async function videoToken(request, env, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return new Response('Not found', { status: 404 });
  const allowed = env.ALLOWED_VIDEOS ? env.ALLOWED_VIDEOS.split(',').map(function (s) { return s.trim(); }) : VIDEOS;
  if (allowed.indexOf(id) === -1) return new Response('Not found', { status: 404 });
  const ref = request.headers.get('referer');
  if (ref) {
    let same = false;
    try { same = new URL(ref).host === new URL(request.url).host; } catch (e) {}
    if (!same) return new Response('Not found', { status: 404 });
  }
  const out = { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } };
  // Simplest route: the Stream binding makes the token for us, no signing key to look after.
  if (env.STREAM) {
    const token = await env.STREAM.video(id).generateToken();
    return new Response(JSON.stringify({ token: token }), out);
  }
  // Fallback: sign it ourselves with a Stream signing key, if one has been added as secrets.
  if (!env.STREAM_KEY_ID || !env.STREAM_JWK) return new Response('Not found', { status: 404 });
  const jwk = JSON.parse(atob(env.STREAM_JWK));
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', kid: env.STREAM_KEY_ID })));
  const body = b64url(enc.encode(JSON.stringify({ sub: id, kid: env.STREAM_KEY_ID, nbf: now - 60, exp: now + 3 * 3600 })));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + body));
  return new Response(JSON.stringify({ token: head + '.' + body + '.' + b64url(sig) }), out);
}

/* ---------- 3. Private report ---------- */
function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function fmtTime(ms) {
  return new Date(ms).toLocaleString('en-AU', { timeZone: TZ, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
}
function dur(s) {
  s = Math.round(s || 0);
  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
}

const VISITS_SQL = `
SELECT visit_id, page,
  MIN(ts) AS ts,
  MAX(variant) AS variant,
  MAX(country) AS country, MAX(region) AS region, MAX(city) AS city,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.utm_content') END) AS ad,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.utm_campaign') END) AS campaign,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.utm_adset') END) AS adset,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.ad_id') END) AS ad_id,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.placement') END) AS placement,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.site_source') END) AS site_source,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.utm_source') END) AS utm_source,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.utm.fbclid') END) AS fbclid,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.inapp') END) AS inapp,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.w') END) AS w,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.platform') END) AS platform,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.returning.n') END) AS visit_n,
  MAX(CASE WHEN type='pageview' THEN json_extract(data,'$.returning.pid') END) AS pid,
  MAX(CASE WHEN type='perf' THEN json_extract(data,'$.load') END) AS load_ms,
  SUM(type='click') AS clicks,
  SUM(type='rage') AS rages,
  MAX(CASE WHEN type='scroll' THEN json_extract(data,'$.pct') END) AS scroll,
  MAX(CASE WHEN type='video' AND json_extract(data,'$.event')='play' THEN 1 END) AS played,
  MAX(CASE WHEN type='video' AND json_extract(data,'$.event')='ready' THEN json_extract(data,'$.ms') END) AS ready_ms,
  MAX(CASE WHEN type='video' AND json_extract(data,'$.event')='progress' THEN json_extract(data,'$.pct') END) AS vprog,
  MAX(CASE WHEN type='leave' THEN json_extract(data,'$.active') END) AS active,
  MAX(CASE WHEN type='leave' THEN json_extract(data,'$.vmax') END) AS vmax,
  MAX(CASE WHEN type='leave' THEN json_extract(data,'$.vwatched') END) AS vwatched,
  MAX(t) AS last_t
FROM events
WHERE ts >= ? AND bot = 0 AND (? = 1 OR country = 'AU') AND (? = '' OR page = ?)
GROUP BY visit_id, page
HAVING SUM(type='pageview') > 0
ORDER BY ts DESC
LIMIT 2000`;

function enrich(v) {
  v.vmax = Math.max(v.vmax || 0, v.vprog || 0);
  v.person = v.pid ? String(v.pid) : 'v:' + v.visit_id;
  v.isPlayed = !!v.played || v.vmax > 0;
  v.isClick = (v.clicks || 0) > 0;
  const stay = v.active != null ? v.active : v.last_t;
  v.stay = stay || 0;
  v.engaged = v.isPlayed || (v.scroll || 0) >= 50 || v.stay >= 10;
  v.quick = v.stay < 5 && !(v.scroll > 0) && !v.isPlayed && !v.isClick;
  if (v.isClick && v.isPlayed) v.outcome = ['Watched and clicked Book', 's'];
  else if (v.isClick) v.outcome = ['Clicked Book, no video', 's'];
  else if (v.isPlayed && v.vmax >= 90) v.outcome = ['Watched all, no click', 'w'];
  else if (v.isPlayed) v.outcome = ['Started video, no click', 'w'];
  else if (v.quick) v.outcome = ['Left within 5 seconds', 'd'];
  else v.outcome = ['Browsed, no video', 'n'];
  v.source = v.placement || (v.site_source ? ({ fb: 'Facebook', ig: 'Instagram', an: 'Audience Network', msg: 'Messenger' }[v.site_source] || v.site_source) : '') ||
    v.utm_source || (v.fbclid ? 'Facebook or Instagram' : 'Direct or other');
  v.device = (v.inapp ? (v.inapp === 'instagram' ? 'Instagram app' : 'Facebook app') + ', ' : '') +
    ((v.w || 0) && v.w < 768 ? 'phone' : 'desktop') + (v.platform ? ' (' + v.platform + ')' : '');
  v.state = v.region || v.country || 'Unknown';
  v.adLabel = v.ad || v.ad_id || '(no ad details)';
  return v;
}

function median(a) {
  a = a.filter(function (x) { return x != null; }).sort(function (x, y) { return x - y; });
  return a.length ? a[Math.floor(a.length / 2)] : null;
}
function group(visits, keyFn) {
  const m = {};
  visits.forEach(function (v) { const k = keyFn(v); (m[k] = m[k] || []).push(v); });
  return Object.keys(m).map(function (k) {
    const a = m[k], n = a.length;
    const pl = a.filter(function (v) { return v.isPlayed; });
    const pct = function (c) { return Math.round((100 * c) / n); };
    return {
      key: k, visits: n,
      engaged: pct(a.filter(function (v) { return v.engaged; }).length),
      played: pct(pl.length),
      watch: pl.length ? Math.round(pl.reduce(function (s, v) { return s + v.vmax; }, 0) / pl.length) : null,
      clicked: pct(a.filter(function (v) { return v.isClick; }).length),
      quick: pct(a.filter(function (v) { return v.quick; }).length),
      load: (function () { const x = median(a.map(function (v) { return v.load_ms; })); return x == null ? null : Math.round(x / 100) / 10; })()
    };
  }).sort(function (x, y) { return y.visits - x.visits; });
}

function csvCell(x) {
  let s = String(x == null ? '' : x);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(head, rows) {
  return [head].concat(rows).map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
}

function describe(e) {
  let d = {};
  try { d = JSON.parse(e.data) || {}; } catch (x) {}
  const t = dur(e.t);
  switch (e.type) {
    case 'pageview': {
      const u = d.utm || {};
      const from = u.placement || u.site_source || u.utm_source || (u.fbclid ? 'Facebook or Instagram' : (d.ref ? 'a link' : 'direct'));
      return [t, 'Arrived from ' + from + (e.city ? ' (' + e.city + (e.region ? ', ' + e.region : '') + ')' : '') +
        (d.inapp ? ', in the ' + d.inapp + ' app browser' : '') + (d.returning && d.returning.n > 1 ? ', visit number ' + d.returning.n : '')];
    }
    case 'perf': return [t, 'Page loaded in ' + (Math.round((d.load || 0) / 100) / 10) + ' seconds'];
    case 'first_action': return [t, 'First action: ' + (d.kind || '')];
    case 'seen': return [t, 'Saw the "' + (d.button || '') + '" button'];
    case 'scroll': return [t, 'Scrolled to ' + d.pct + '% of the page'];
    case 'rage': return [t, 'Tapped the same spot repeatedly'];
    case 'click': return [t, 'Clicked Book ("' + (d.button || '') + '" button), video ' +
      (d.video === 'during' ? 'playing at ' + (d.pct || 0) + '%' : d.video === 'after' ? 'finished' : 'not started')];
    case 'video': {
      const ev = d.event;
      if (ev === 'ready') return [t, 'Video ready after ' + (Math.round((d.ms || 0) / 100) / 10) + ' seconds'];
      if (ev === 'play') return [t, 'Pressed play'];
      if (ev === 'pause') return [t, 'Paused at ' + (d.pct || 0) + '%' + (d.sec != null ? ' (' + dur(d.sec) + ' on timeline)' : '')];
      if (ev === 'seek') return [t, 'Skipped forward or back in the video'];
      if (ev === 'buffering') return [t, 'Video stalled while loading'];
      if (ev === 'error') return [t, 'Video error'];
      if (ev === 'progress') return [t, 'Reached ' + d.pct + '% of the video'];
      return [t, 'Video: ' + (ev || '')];
    }
    case 'leave': return [t, 'Left the page (' + dur(d.active) + ' looking at it, ' + dur(d.vwatched) + ' of video played' +
      (d.vpos ? ', stopped at ' + dur(d.vpos) + ' on timeline' : '') + ')'];
    default: return [t, e.type];
  }
}

async function report(request, env, url) {
  const parts = url.pathname.split('/').filter(Boolean); // report, KEY, [file]
  // The key comes from a worker secret if there is one, otherwise from the private settings table in the database.
  let key = env.REPORT_KEY || '';
  if (!key) {
    try {
      const kr = await env.DB.prepare("SELECT v FROM settings WHERE k = 'report_key'").bind().all();
      key = String(((kr.results || [])[0] || {}).v || '').trim();
    } catch (e) {}
  }
  if (key.length < 16 || !safeEq(parts[1] || '', key)) return new Response('Not found', { status: 404 });

  // Switches on the Manage pages section: pause, resume or reset one page. Only from this site.
  if (request.method === 'POST') {
    const o = request.headers.get('origin');
    let same = false;
    try { same = !o || new URL(o).host === url.host; } catch (e) {}
    if (!same || parts[2] !== 'action') return new Response('Not found', { status: 404 });
    const f = await request.formData();
    const pg = String(f.get('page') || '').replace(/[^a-z0-9-]/g, '').slice(0, 40);
    const op = String(f.get('op') || '');
    const dd = Math.min(Math.max(parseInt(f.get('days'), 10) || 7, 1), 90);
    const back = String(f.get('back') || '').replace(/[^a-z0-9-]/g, '').slice(0, 40);
    if (pg) {
      if (op === 'pause') await env.DB.prepare('INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)').bind('off:' + pg, '1').run();
      else if (op === 'resume') await env.DB.prepare('DELETE FROM settings WHERE k = ?').bind('off:' + pg).run();
      else if (op === 'reset') await env.DB.prepare('DELETE FROM events WHERE page = ?').bind(pg).run();
    }
    pausedCache = { t: 0, set: new Set() };
    return new Response(null, { status: 303, headers: { location: '/report/' + key + '?days=' + dd + (back ? '&page=' + back : ''), 'cache-control': 'no-store' } });
  }

  const page = (url.searchParams.get('page') || '').replace(/[^a-z0-9-]/g, '').slice(0, 40);
  const days = Math.min(Math.max(parseInt(url.searchParams.get('days'), 10) || 7, 1), 90);
  const since = Date.now() - days * 86400000;
  const all = url.searchParams.get('where') === 'all' ? 1 : 0; // 1 = also show visits from outside Australia
  const res = await env.DB.prepare(VISITS_SQL).bind(since, all, page, page).all();
  const visits = (res.results || []).map(enrich);
  const file = parts[2] || '';
  const base = '/report/' + key;

  const headers = { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' };

  if (file === 'visits.csv') {
    const rows = visits.map(function (v) {
      return [fmtTime(v.ts), v.page, v.variant, v.adLabel, v.campaign, v.adset, v.ad_id, v.source, v.state, v.city, v.device,
        v.load_ms == null ? '' : Math.round(v.load_ms) / 1000, v.stay, v.scroll || 0, v.isPlayed ? 'yes' : 'no', v.vmax, v.vwatched || 0,
        v.isClick ? 'yes' : 'no', v.engaged ? 'yes' : 'no', v.outcome[0], v.visit_n || 1, v.pid || ''];
    });
    return new Response(toCsv(['Time (Sydney)', 'Page', 'Version', 'Ad', 'Campaign', 'Ad set', 'Ad ID', 'Source', 'State', 'City', 'Device',
      'Load seconds', 'Seconds on page', 'Scroll %', 'Played video', 'Furthest video %', 'Seconds watched', 'Clicked Book', 'Engaged', 'Outcome', 'Visit number (this browser)', 'Anonymous person code'], rows),
      { headers: Object.assign({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="visits.csv"' }, headers) });
  }
  if (file === 'scorecard.csv') {
    const g = group(visits, function (v) { return v.adLabel + ' | ' + v.source; });
    const rows = g.map(function (r) { return [r.key, r.visits, r.engaged, r.played, r.watch == null ? '' : r.watch, r.clicked, r.quick, r.load == null ? '' : r.load]; });
    return new Response(toCsv(['Ad | placement', 'Visits', 'Engaged %', 'Played video %', 'Avg furthest watch %', 'Clicked Book %', 'Left within 5s %', 'Median load seconds'], rows),
      { headers: Object.assign({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="scorecard.csv"' }, headers) });
  }

  // timelines for the newest 60 visits
  const shown = visits.slice(0, 60);
  const timelines = {};
  if (shown.length) {
    const ids = shown.map(function (v) { return v.visit_id; });
    const q = 'SELECT visit_id, ts, type, t, data, city, region FROM events WHERE ts >= ? AND bot = 0 AND visit_id IN (' +
      ids.map(function () { return '?'; }).join(',') + ') ORDER BY ts ASC, id ASC LIMIT 3000';
    const er = await env.DB.prepare(q).bind(...[since].concat(ids)).all();
    (er.results || []).forEach(function (e) { (timelines[e.visit_id] = timelines[e.visit_id] || []).push(e); });
  }

  const tot = visits.length;
  const n = function (f) { return visits.filter(f).length; };
  const pc = function (a, b) { return b ? Math.round((100 * a) / b) : 0; };
  const nEng = n(function (v) { return v.engaged; });
  const nPlay = n(function (v) { return v.isPlayed; });
  const nMost = n(function (v) { return v.isPlayed && v.vmax >= 75; });
  const nClick = n(function (v) { return v.isClick; });
  const nQuick = n(function (v) { return v.quick; });
  const overall = { clicked: pc(nClick, tot), quick: pc(nQuick, tot) };
  const perPerson = {};
  visits.forEach(function (v) { perPerson[v.person] = (perPerson[v.person] || 0) + 1; });
  const nPeople = Object.keys(perPerson).length;
  const nBack = Object.keys(perPerson).filter(function (k) { return perPerson[k] > 1; }).length;
  const pageName = page === 'refinance' ? 'Refinance page' : (page || 'All pages');

  // Keep / watch / cut guide for one ad, placement, state or device (plain rules, no AI).
  const verdict = function (r) {
    if (r.visits < 10) return ['Too early', 'vn', 'Needs 10+ visits before it means much'];
    if (r.clicked > 0 && r.clicked >= overall.clicked) return ['Keep', 'vk', 'Booking clicks at or above average'];
    if (r.quick >= 60) return ['Consider cutting', 'vc', 'Most people leave within 5 seconds'];
    if (r.clicked === 0 && overall.clicked > 0 && r.visits >= 25) return ['Consider cutting', 'vc', 'No booking clicks, while others get some'];
    return ['Watch', 'vw', 'Middle of the pack'];
  };

  // What this tells you: simple rules worked out by the worker.
  const tips = [];
  if (tot) {
    if (tot < 20) tips.push(['i', 'Early days: only ' + tot + (tot === 1 ? ' visit' : ' visits') + ' so far. Treat this as a hint, not an answer. Around 50 visits per ad gives a fairer picture.']);
    if (nClick) tips.push(['g', nClick + ' of ' + tot + ' visitors (' + pc(nClick, tot) + '%) clicked Book.']);
    else if (tot >= 10) tips.push(['w', 'Nobody has clicked Book yet in this period.']);
    if (tot >= 10 && overall.quick >= 40) tips.push(['w', overall.quick + '% left within 5 seconds. That often points to a slow page, the wrong audience, or accidental taps from the ad.']);
    const ml = median(visits.map(function (v) { return v.load_ms; }));
    if (ml != null && ml > 3000) tips.push(['w', 'The page takes about ' + (Math.round(ml / 100) / 10) + ' seconds to load (typical visit). Slow pages lose people before they see anything.']);
    else if (ml != null) tips.push(['g', 'The page loads quickly: about ' + (Math.round(ml / 100) / 10) + ' seconds for a typical visit.']);
    if (nPlay) {
      const avgW = Math.round(visits.filter(function (v) { return v.isPlayed; }).reduce(function (s, v) { return s + v.vmax; }, 0) / nPlay);
      tips.push(['i', pc(nPlay, tot) + '% pressed play, and they watched on average ' + avgW + '% of the video.']);
    } else if (tot >= 10) tips.push(['w', 'Nobody has pressed play yet. If the video is not live on the page yet, that is expected.']);
    const pl = group(visits, function (v) { return v.source; }).filter(function (r) { return r.visits >= 10; });
    if (pl.length >= 2) {
      const sorted = pl.slice().sort(function (a, b) { return (b.clicked - a.clicked) || (b.played - a.played); });
      const best = sorted[0], worst = sorted[sorted.length - 1];
      if (best.clicked > worst.clicked) tips.push(['i', 'Best placement so far: ' + best.key + ' (' + best.clicked + '% clicked Book). Weakest: ' + worst.key + ' (' + worst.clicked + '%).']);
    }
    if (nBack) tips.push(['i', nBack + (nBack === 1 ? ' person' : ' people') + ' came back for more than one visit (' + tot + ' visits from ' + nPeople + ' people).']);
    const inapp = pc(n(function (v) { return v.inapp; }), tot);
    if (tot >= 10 && inapp >= 50) tips.push(['i', inapp + '% opened the page inside the Facebook or Instagram app, so the page needs to work well there.']);
  }
  const insights = tips.slice(0, 6).map(function (t) { return '<div class="it t' + t[0] + '"><i></i><span>' + esc(t[1]) + '</span></div>'; }).join('');

  // Funnel
  const steps = [
    ['Arrived', tot, 'Opened the page'],
    ['Stayed', nEng, 'Played the video, scrolled halfway, or stayed 10 seconds or more'],
    ['Played the video', nPlay, 'Pressed play'],
    ['Watched most of it', nMost, 'Got to 75% or more of the video'],
    ['Clicked Book', nClick, 'Pressed a Book button']
  ];
  const funnel = steps.map(function (s) {
    const p = pc(s[1], tot);
    return '<div class="fr"><div class="fl"><b>' + esc(s[0]) + '</b><span>' + esc(s[2]) + '</span></div><div class="ft"><div style="width:' + Math.max(s[1] ? 2 : 0, p) + '%"></div></div><div class="fv"><b>' + s[1] + '</b> <span>' + p + '%</span></div></div>';
  }).join('');

  const mrow = function (label, val, cls) {
    return '<div class="m"><span>' + label + '</span><div class="mb"><div class="' + (cls || '') + '" style="width:' + Math.min(val, 100) + '%"></div></div><b>' + val + '%</b></div>';
  };
  const cards = function (sub, rows) {
    return '<p class="sub">' + sub + '</p><div class="grid">' + rows.slice(0, 12).map(function (r) {
      const vd = verdict(r);
      return '<div class="gc"><div class="gh"><div class="gt">' + esc(r.key) + '</div><span class="vd ' + vd[1] + '">' + vd[0] + '</span></div>' +
        '<div class="gs">' + r.visits + (r.visits === 1 ? ' visit' : ' visits') + ' &middot; ' + vd[2] + '</div>' +
        mrow('Stayed', r.engaged) + mrow('Played video', r.played) + mrow('Clicked Book', r.clicked) + mrow('Left fast', r.quick, 'red') + '</div>';
    }).join('') + '</div>';
  };
  const blist = function (sub, rows) {
    const max = rows.length ? rows[0].visits : 1;
    return '<p class="sub">' + sub + '</p><div class="bl">' + rows.slice(0, 10).map(function (r) {
      return '<div class="br"><div class="bn">' + esc(r.key) + '</div><div class="bt"><div style="width:' + Math.max(4, Math.round((100 * r.visits) / max)) + '%"></div></div><div class="bv">' +
        r.visits + (r.visits === 1 ? ' visit' : ' visits') + ' &middot; ' + r.clicked + '% clicked</div></div>';
    }).join('') + '</div>';
  };
  const table = function (title, rows, label) {
    return '<h3>' + esc(title) + '</h3><div class="sc"><table><tr><th>' + esc(label) + '</th><th>Visits</th><th>Stayed</th><th>Played</th><th>Avg watched</th><th>Clicked Book</th><th>Left &lt;5s</th><th>Load</th></tr>' +
      rows.map(function (r) {
        return '<tr><td>' + esc(r.key) + '</td><td>' + r.visits + '</td><td>' + r.engaged + '%</td><td>' + r.played + '%</td><td>' +
          (r.watch == null ? '-' : r.watch + '%') + '</td><td>' + r.clicked + '%</td><td>' + r.quick + '%</td><td>' + (r.load == null ? '-' : r.load + 's') + '</td></tr>';
      }).join('') + '</table></div>';
  };
  const bar = function (v) { return '<div class="bar"><div style="width:' + Math.min(v.vmax, 100) + '%"></div></div>'; };

  const list = shown.map(function (v) {
    const tl = (timelines[v.visit_id] || []).map(function (e) {
      const d = describe(e);
      return '<div class="st"><span>' + esc(d[0]) + '</span><span>' + esc(d[1]) + '</span></div>';
    }).join('');
    return '<details class="v o' + v.outcome[1] + '"><summary><div class="r1"><b>' + esc(v.source) + '</b><span>' + esc(fmtTime(v.ts)) + '</span></div>' +
      '<div class="r2">' + esc(v.adLabel) + ' &middot; ' + esc(v.city ? v.city + ', ' + v.state : v.state) + ' &middot; ' + esc(v.device) + '</div>' +
      '<span class="pill p' + v.outcome[1] + '">' + esc(v.outcome[0]) + '</span>' + ((v.visit_n || 1) > 1 || perPerson[v.person] > 1 ? ' <span class="pill pn">Returning &middot; ' + (v.visit_n > 1 ? 'visit ' + v.visit_n : 'came back') + '</span>' : '') + bar(v) +
      '<div class="r3">Video watched: ' + v.vmax + '%</div></summary><div class="tl">' + tl + '</div></details>';
  }).join('');

  // A closed section with a one-line teaser, so the page stays calm.
  const acc = function (title, teaser, body) {
    return '<details class="fold"><summary><span class="ft1">' + esc(title) + '</span><span class="ft2">' + esc(teaser) + '</span></summary><div class="fb">' + body + '</div></details>';
  };

  // Pages that have data in this period, so new pages show up here by themselves.
  let pageList = [];
  try {
    const pr = await env.DB.prepare("SELECT page, COUNT(*) AS c FROM events WHERE ts >= ? AND bot = 0 AND (? = 1 OR country = 'AU') AND type = 'pageview' GROUP BY page ORDER BY c DESC LIMIT 12").bind(since, all).all();
    pageList = (pr.results || []).map(function (r) { return r.page; });
  } catch (e) {}
  if (page && pageList.indexOf(page) < 0) pageList.push(page);
  const pageLabel = function (p) { return p ? (p === 'refinance' ? 'Refinance page' : String(p).replace(/-/g, ' ').replace(/^./, function (c) { return c.toUpperCase(); }) + ' page') : 'All pages'; };
  const updatedAt = new Date().toLocaleTimeString('en-AU', { timeZone: TZ, hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
  const periodLabel = days === 1 ? 'Today' : 'Last ' + days + ' days';

  let overseas = 0;
  try {
    const orr = await env.DB.prepare("SELECT COUNT(DISTINCT visit_id) AS c FROM events WHERE ts >= ? AND bot = 0 AND type = 'pageview' AND country != 'AU' AND (? = '' OR page = ?)").bind(since, page, page).first();
    overseas = (orr && orr.c) || 0;
  } catch (e) {}
  const wq = all ? '&where=all' : '';
  const pq = (page ? '&page=' + page : '') + wq;
  const geoNote = all
    ? ' &middot; showing visits from outside Australia too (<a href="' + base + '?days=' + days + (page ? '&page=' + page : '') + '">Australia only</a>)'
    : (overseas ? ' &middot; ' + overseas + ' visit' + (overseas === 1 ? '' : 's') + ' from outside Australia left out (<a href="' + base + '?days=' + days + (page ? '&page=' + page : '') + '&where=all">show</a>)' : '');
  const pill = function (label, href, on) { return '<a class="' + (on ? 'on' : '') + '" href="' + href + '">' + label + '</a>'; };
  const pagePills = pageList.map(function (p) { return pill(esc(pageLabel(p)), base + '?days=' + days + '&page=' + p + wq, p === page); }).join('') + pill('All pages', base + '?days=' + days + wq, !page);
  const periodPills = pill('Today', base + '?days=1' + pq, days === 1) + pill('7 days', base + '?days=7' + pq, days === 7) + pill('30 days', base + '?days=30' + pq, days === 30);

  // Manage pages: every page that has data, whether it is recording, and the switches.
  let allPages = [];
  let offSet = new Set();
  try {
    const ar = await env.DB.prepare('SELECT page, COUNT(*) AS c, MAX(ts) AS last FROM events GROUP BY page ORDER BY last DESC LIMIT 30').bind().all();
    allPages = ar.results || [];
    const orr = await env.DB.prepare("SELECT k FROM settings WHERE k LIKE 'off:%'").bind().all();
    offSet = new Set((orr.results || []).map(function (r) { return String(r.k).slice(4); }));
  } catch (e) {}
  offSet.forEach(function (p) { if (!allPages.some(function (r) { return r.page === p; })) allPages.push({ page: p, c: 0, last: null }); });
  const pageForm = function (p, op, label, cls, confirmText) {
    return '<form method="post" action="' + base + '/action" class="mf"' + (confirmText ? ' onsubmit="return confirm(\'' + confirmText + '\')"' : '') + '>' +
      '<input type="hidden" name="page" value="' + esc(p) + '"><input type="hidden" name="op" value="' + op + '"><input type="hidden" name="days" value="' + days + '"><input type="hidden" name="back" value="' + esc(page) + '">' +
      '<button class="' + cls + '">' + label + '</button></form>';
  };
  const manageBody = allPages.length ? '<p class="sub">Pause stops new visits from being recorded. The page keeps working for visitors. Reset deletes all the stats for that page.</p>' + allPages.map(function (r) {
    const off = offSet.has(r.page);
    return '<div class="mp"><div class="mi"><b>' + esc(pageLabel(r.page)) + '</b><span>' + r.c + ' events recorded' + (r.last ? ' &middot; last ' + esc(fmtTime(r.last)) : '') + '</span></div>' +
      '<span class="vd ' + (off ? 'vw' : 'vk') + '">' + (off ? 'Paused' : 'Recording') + '</span>' +
      '<div class="mb2">' + (off ? pageForm(r.page, 'resume', 'Resume recording', 'bg') : pageForm(r.page, 'pause', 'Pause recording', 'bg')) +
      pageForm(r.page, 'reset', 'Reset stats', 'br2', 'Delete ALL stats for this page? This cannot be undone.') + '</div></div>';
  }).join('') + '<p class="sub" style="margin-top:12px">Stats older than ' + RETENTION_DAYS + ' days are cleared out automatically each week.</p>' : '<p class="sub">No pages have recorded anything yet.</p>';
  const pausedNote = page && offSet.has(page) ? '<div class="pn2"><b>Recording is paused for this page.</b> New visits are not being counted. Open "Manage pages" below to resume.</div>' : '';

  const chip = function (num, label) { return '<div class="chip"><b>' + num + '</b><span>' + esc(label) + '</span></div>'; };

  const html = '<!DOCTYPE html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow"><title>Visit report</title><style>' +
    '*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#eff5f5;color:#0b2b31;line-height:1.5}' +
    '.top{background:linear-gradient(135deg,#00505c,#1f8a90);color:#fff;padding:22px 16px 56px}' +
    '.w{max-width:980px;margin:0 auto;padding:0 16px}.top .w{padding:0}' +
    'h1{font-size:26px;margin:0 0 6px;letter-spacing:-.3px}.meta{font-size:13px;opacity:.85}.meta a{color:#6ee0d6}' +
    '.showing{display:inline-flex;flex-wrap:wrap;align-items:center;gap:8px;background:#fff;color:#00505c;border-radius:12px;padding:10px 16px;margin:8px 0 6px;font-size:20px;box-shadow:0 2px 8px rgba(0,40,50,.25)}.showing .sl{font-size:12px;text-transform:uppercase;letter-spacing:.8px;color:#5d7378}.showing .sd{color:#9bb}' +
    '.prow{margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}.prow .pl{font-size:12px;text-transform:uppercase;letter-spacing:.8px;opacity:.8;min-width:54px}' +
    '.prow a{padding:7px 14px;border-radius:999px;background:rgba(255,255,255,.14);color:#fff;text-decoration:none;font-size:14px;border:1px solid rgba(255,255,255,.28)}' +
    '.prow a.rf{background:#6ee0d6;color:#00505c;font-weight:700;border-color:#6ee0d6;padding:9px 20px;font-size:15px}.prow .up{font-size:13px;opacity:.85}' +
    '.prow a.on{background:#fff;color:#00505c;font-weight:700;box-shadow:0 0 0 3px rgba(255,255,255,.35)}.prow a.on:before{content:"\\2713  "}' +
    '.main{margin-top:-36px}' +
    '.chips{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:6px}@media(min-width:700px){.chips{grid-template-columns:repeat(4,minmax(0,1fr))}}' +
    '.chip{background:#fff;border-radius:14px;padding:10px 14px;box-shadow:0 1px 3px rgba(0,60,70,.08)}.chip b{display:block;font-size:24px;line-height:1.2}.chip span{font-size:12px;color:#5d7378}' +
    'h2{font-size:18px;margin:24px 0 4px;color:#00505c}h3{font-size:14px;margin:16px 0 6px;color:#00505c}' +
    '.sub{font-size:13px;color:#5d7378;margin:0 0 12px}' +
    '.it{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-top:1px solid #eef3f3;font-size:15px}.it:first-of-type{border-top:0}' +
    '.it i{flex:0 0 10px;height:10px;border-radius:50%;margin-top:7px;background:#2b9aa0}.tg i{background:#2fa56a}.tw i{background:#e0a21b}' +
    '.fr{display:grid;grid-template-columns:minmax(120px,210px) 1fr 76px;gap:12px;align-items:center;padding:7px 0}' +
    '.fl b{display:block;font-size:14px}.fl span{display:block;font-size:12px;color:#5d7378;line-height:1.3}' +
    '.ft{height:14px;background:#e6efef;border-radius:7px;overflow:hidden}.ft div{height:14px;background:linear-gradient(90deg,#2b9aa0,#00505c);border-radius:7px}' +
    '.fv{text-align:right;font-size:15px}.fv span{font-size:12px;color:#5d7378}' +
    '@media(max-width:560px){.fr{grid-template-columns:1fr 64px}.fr .ft{grid-column:1/3;order:3}}' +
    '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px}' +
    '.gc{background:#f6fafa;border-radius:14px;padding:14px 16px;border:1px solid #e2eded}' +
    '.gh{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}.gt{font-weight:600;font-size:15px;word-break:break-word}' +
    '.gs{font-size:12px;color:#5d7378;margin:2px 0 10px}' +
    '.vd{flex:0 0 auto;font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;white-space:nowrap}' +
    '.vk{background:#e0f5ea;color:#14673a}.vw{background:#fdf3d6;color:#7a5a05}.vc{background:#fde6e6;color:#8a2323}.vn{background:#eaf0f0;color:#4a5f63}' +
    '.m{display:grid;grid-template-columns:92px 1fr 38px;gap:8px;align-items:center;font-size:12px;color:#5d7378;padding:2px 0}' +
    '.m b{color:#0b2b31;text-align:right;font-size:12px}.mb{height:6px;background:#e6efef;border-radius:3px;overflow:hidden}.mb div{height:6px;background:#2b9aa0;border-radius:3px}.mb div.red{background:#d9696a}' +
    '.bl{background:#f6fafa;border-radius:14px;padding:4px 16px;border:1px solid #e2eded}' +
    '.br{display:grid;grid-template-columns:minmax(90px,200px) 1fr minmax(110px,150px);gap:12px;align-items:center;padding:8px 0;border-top:1px solid #e2eded;font-size:14px}.br:first-child{border-top:0}' +
    '.bt{height:10px;background:#e6efef;border-radius:5px;overflow:hidden}.bt div{height:10px;background:#2b9aa0;border-radius:5px}.bv{font-size:12px;color:#5d7378;text-align:right}' +
    '@media(max-width:560px){.br{grid-template-columns:1fr 1fr}.br .bt{grid-column:1/3;order:3}}' +
    '.dl{display:flex;flex-wrap:wrap;gap:8px}.dl a{padding:8px 14px;border-radius:10px;background:#fff;border:1px solid #cfe0e0;color:#00505c;text-decoration:none;font-size:14px}' +
    '.sc{overflow-x:auto;background:#fff;border-radius:10px;border:1px solid #e2eded}table{border-collapse:collapse;width:100%;font-size:13px}th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #edf3f3;white-space:nowrap}th{color:#5d7378;font-weight:500}' +
    '.fold{background:#fff;border-radius:14px;box-shadow:0 1px 3px rgba(0,60,70,.08);margin-top:8px}' +
    '.fold>summary{cursor:pointer;padding:14px 16px;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:12px}.fold>summary::-webkit-details-marker{display:none}' +
    '.ft1{font-weight:600;color:#00505c;font-size:16px}.ft2{font-size:13px;color:#5d7378;text-align:right;margin-left:auto}' +
    '.fold>summary:after{content:"+";font-size:20px;line-height:1;color:#2b9aa0;flex:0 0 auto;width:18px;text-align:center}.fold[open]>summary:after{content:"\\2212"}' +
    '.fb{padding:0 16px 16px}.fold dl{margin:0}.fold dt{font-weight:600;font-size:14px;margin-top:10px}.fold dd{margin:2px 0 0;font-size:13px;color:#4a5f63}' +
    '.vh{display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin:22px 0 4px}.vh h2{margin:0}.vh span{font-size:13px;color:#5d7378}' +
    '.v{background:#fff;border-radius:12px;margin-bottom:8px;border:1px solid #e2eded;border-left:4px solid #b9c9cb}.v.os{border-left-color:#2fa56a}.v.ow{border-left-color:#e0a21b}.v.od{border-left-color:#d9696a}' +
    '.v>summary{list-style:none;padding:12px;cursor:pointer}.v>summary::-webkit-details-marker{display:none}' +
    '.r1{display:flex;justify-content:space-between;gap:8px}.r1 span,.r3{font-size:12px;color:#5d7378}.r2{font-size:13px;color:#5d7378;margin:2px 0 8px}' +
    '.pill{display:inline-block;font-size:12px;padding:3px 10px;border-radius:8px}.ps{background:#e3f6ec;color:#17603a}.pw{background:#fdf3d6;color:#7a5a05}.pd{background:#fde6e6;color:#8a2323}.pn{background:#eef2f2;color:#4a5f63}' +
    '.bar{height:4px;background:#eef2f2;border-radius:2px;margin-top:10px}.bar div{height:4px;background:#2b9aa0;border-radius:2px}' +
    '.tl{border-top:1px solid #edf3f3;padding:8px 12px 12px}.st{display:flex;gap:10px;font-size:13px;padding:3px 0}.st span:first-child{min-width:54px;color:#7b8f93}' +
    '.more{margin:26px 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.8px;color:#5d7378}' +
    '.mp{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:12px 0;border-top:1px solid #eef3f3}.mp:first-of-type{border-top:0}.mi{flex:1 1 200px}.mi b{display:block}.mi span{font-size:12px;color:#5d7378}.mb2{display:flex;gap:8px;flex-wrap:wrap}.mf{margin:0}' +
    '.mf button{font:inherit;font-size:13px;padding:7px 12px;border-radius:10px;cursor:pointer;border:1px solid #cfe0e0;background:#fff;color:#00505c}.mf button.br2{color:#8a2323;border-color:#f0c9c9}' +
    '.pn2{background:#fdf3d6;color:#7a5a05;border-radius:14px;padding:12px 16px;margin-bottom:10px}' +
    '.note{font-size:12px;color:#5d7378;margin:24px 0 30px}.empty{background:#fff;border-radius:14px;padding:22px;text-align:center;color:#5d7378}' +
    '</style></head><body>' +
    '<div class="top"><div class="w"><h1>Visit report</h1><div class="showing"><span class="sl">Page:</span><b>' + esc(pageLabel(page)) + '</b><span class="sd">&middot;</span><b>' + esc(periodLabel) + '</b></div><div class="meta">Times in Sydney &middot; bots left out' + geoNote + '</div>' +
    '<div class="prow"><span class="pl">Page</span>' + pagePills + '</div><div class="prow"><span class="pl">Period</span>' + periodPills + '</div>' +
    '<div class="prow"><span class="pl"></span><a class="rf" href="' + base + '?days=' + days + pq + '">&#8635; Refresh</a><span class="up">Updated ' + esc(updatedAt) + '</span></div></div></div>' +
    '<div class="w main">' + pausedNote +
    (tot ?
      '<div class="chips">' + chip(tot, (tot === 1 ? 'Visit' : 'Visits') + (nPeople !== tot ? ' (' + nPeople + (nPeople === 1 ? ' person)' : ' people)') : '')) + chip(pc(nEng, tot) + '%', 'Stayed') + chip(pc(nPlay, tot) + '%', 'Played video') + chip(nClick, 'Clicked Book') + '</div>' +
      '<div class="vh"><h2>Individual visits</h2><span>Newest ' + shown.length + '</span></div><p class="sub">Tap a visit to see what that person did, step by step.</p>' + list +
      '<div class="more">More detail (tap to open)</div>' +
      acc('What this tells you', insights ? tips.length + (tips.length === 1 ? ' note' : ' notes') : '', insights || '<div class="it ti"><i></i><span>Not enough activity yet to say anything useful.</span></div>') +
      acc('From arriving to booking', pc(nClick, tot) + '% clicked Book', '<p class="sub">The steps are not strictly in order: someone can click Book without playing the video.</p>' + funnel) +
      acc('Which ads are working', group(visits, function (v) { return v.adLabel + ' | ' + v.source; }).length + ' ad and placement combinations', cards('One card per ad and placement. The tag is a guide, and it only judges once there are 10 or more visits.', group(visits, function (v) { return v.adLabel + ' | ' + v.source; }))) +
      acc('Which placements are working', group(visits, function (v) { return v.source; }).length + ' placements', cards('Where in Facebook or Instagram the ad was shown (Feed, Reels, Stories and so on).', group(visits, function (v) { return v.source; }))) +
      acc('Where visitors are', group(visits, function (v) { return v.state; }).length + ' states', blist('By state, with how many clicked Book.', group(visits, function (v) { return v.state; }))) +
      acc('What visitors use', group(visits, function (v) { return v.device; }).length + ' device types', blist('Phone or desktop, and whether they were inside the Facebook or Instagram app.', group(visits, function (v) { return v.device; }))) +
      acc('Downloads', 'Spreadsheets', '<div class="dl"><a href="' + base + '/visits.csv?days=' + days + pq + '">Every visit (spreadsheet)</a><a href="' + base + '/scorecard.csv?days=' + days + pq + '">Ad scorecard (spreadsheet)</a></div>') +
      acc('Full numbers table', 'For the detail lovers',
        table('By ad and placement', group(visits, function (v) { return v.adLabel + ' | ' + v.source; }), 'Ad | placement') +
        table('By placement', group(visits, function (v) { return v.source; }), 'Placement') +
        table('By state', group(visits, function (v) { return v.state; }), 'State') +
        table('By device', group(visits, function (v) { return v.device; }), 'Device'))
      : '<div class="empty" style="margin-top:20px">No visits yet for this period. Try a longer period above.</div>') +
    acc('Manage pages', 'Pause, resume or reset a page', manageBody) +
    acc('What the words mean', 'Glossary', '<dl>' +
    '<dt>Visit</dt><dd>One person opening the page in one browser tab. Nothing that identifies them is kept.</dd>' +
    '<dt>Stayed</dt><dd>They played the video, scrolled halfway down, or stayed 10 seconds or more.</dd>' +
    '<dt>Left fast</dt><dd>They left within 5 seconds without scrolling, playing or clicking.</dd>' +
    '<dt>Clicked Book</dt><dd>They pressed one of the booking buttons. It does not show whether they finished booking.</dd>' +
    '<dt>Placement</dt><dd>Where the ad appeared, such as Instagram Reels or Facebook Feed. It comes from the link on your Meta ad.</dd>' +
    '<dt>Keep, Watch, Consider cutting, Too early</dt><dd>A quick guide only. Too early means fewer than 10 visits. Keep means booking clicks at or above the average. Consider cutting means most people leave within 5 seconds, or there are no booking clicks while others get some. Everything else is Watch. Use your judgement, especially with small numbers.</dd>' +
    '<dt>Load</dt><dd>How many seconds the page took to appear, for a typical visit.</dd></dl>') +
    '</div><div class="w"><p class="note">This page is private. Please do not share its address.</p></div></body></html>';
  return new Response(html, { headers: Object.assign({ 'content-type': 'text/html; charset=utf-8' }, headers) });
}
