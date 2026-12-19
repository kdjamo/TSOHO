// TSOHO worker: visit tracking, private report, signed video tokens.
// Anything that is not /api/* or /report/* is served from ./public by the assets binding.

const TYPES = new Set(['pageview', 'perf', 'click', 'seen', 'scroll', 'video', 'rage', 'leave', 'first_action']);
const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|facebookcatalog|meta-external|preview|headless|lighthouse|pingdom|uptime|python-requests|curl\/|wget|httpclient/i;
const TZ = 'Australia/Sydney';

export default {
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

  let data = '{}';
  if (b.data && typeof b.data === 'object' && !Array.isArray(b.data)) {
    const s = JSON.stringify(b.data);
    if (s.length <= 1500) data = s;
  }
  const ua = request.headers.get('user-agent') || '';
  const cf = request.cf || {};
  const bot = BOT_RE.test(ua) || cf.verifiedBotCategory ? 1 : 0;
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

async function videoToken(request, env, id) {
  if (!/^[a-f0-9]{32}$/.test(id) || !env.STREAM_KEY_ID || !env.STREAM_JWK) return new Response('Not found', { status: 404 });
  if (env.ALLOWED_VIDEOS) {
    const ok = env.ALLOWED_VIDEOS.split(',').map(function (s) { return s.trim(); }).indexOf(id) !== -1;
    if (!ok) return new Response('Not found', { status: 404 });
  }
  const ref = request.headers.get('referer');
  if (ref) {
    let same = false;
    try { same = new URL(ref).host === new URL(request.url).host; } catch (e) {}
    if (!same) return new Response('Not found', { status: 404 });
  }
  const jwk = JSON.parse(atob(env.STREAM_JWK));
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', kid: env.STREAM_KEY_ID })));
  const body = b64url(enc.encode(JSON.stringify({ sub: id, kid: env.STREAM_KEY_ID, nbf: now - 60, exp: now + 3 * 3600 })));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + body));
  return new Response(JSON.stringify({ token: head + '.' + body + '.' + b64url(sig) }), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
  });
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
WHERE ts >= ? AND bot = 0 AND (? = '' OR page = ?)
GROUP BY visit_id, page
HAVING SUM(type='pageview') > 0
ORDER BY ts DESC
LIMIT 2000`;

function enrich(v) {
  v.vmax = Math.max(v.vmax || 0, v.vprog || 0);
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
      if (ev === 'pause') return [t, 'Paused at ' + (d.pct || 0) + '%'];
      if (ev === 'seek') return [t, 'Skipped forward or back in the video'];
      if (ev === 'buffering') return [t, 'Video stalled while loading'];
      if (ev === 'error') return [t, 'Video error'];
      if (ev === 'progress') return [t, 'Reached ' + d.pct + '% of the video'];
      return [t, 'Video: ' + (ev || '')];
    }
    case 'leave': return [t, 'Left the page (' + dur(d.active) + ' looking at it, watched ' + dur(d.vwatched) + ' of video)'];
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

  const page = (url.searchParams.get('page') || '').replace(/[^a-z0-9-]/g, '').slice(0, 40);
  const days = Math.min(Math.max(parseInt(url.searchParams.get('days'), 10) || 7, 1), 90);
  const since = Date.now() - days * 86400000;
  const res = await env.DB.prepare(VISITS_SQL).bind(since, page, page).all();
  const visits = (res.results || []).map(enrich);
  const file = parts[2] || '';
  const base = '/report/' + key;

  const headers = { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' };

  if (file === 'visits.csv') {
    const rows = visits.map(function (v) {
      return [fmtTime(v.ts), v.page, v.variant, v.adLabel, v.campaign, v.adset, v.ad_id, v.source, v.state, v.city, v.device,
        v.load_ms == null ? '' : Math.round(v.load_ms) / 1000, v.stay, v.scroll || 0, v.isPlayed ? 'yes' : 'no', v.vmax, v.vwatched || 0,
        v.isClick ? 'yes' : 'no', v.engaged ? 'yes' : 'no', v.outcome[0]];
    });
    return new Response(toCsv(['Time (Sydney)', 'Page', 'Version', 'Ad', 'Campaign', 'Ad set', 'Ad ID', 'Source', 'State', 'City', 'Device',
      'Load seconds', 'Seconds on page', 'Scroll %', 'Played video', 'Furthest video %', 'Seconds watched', 'Clicked Book', 'Engaged', 'Outcome'], rows),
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
  const card = function (num, label) { return '<div class="card"><div class="l">' + esc(label) + '</div><div class="n">' + esc(num) + '</div></div>'; };
  const table = function (title, rows, label) {
    return '<h2>' + esc(title) + '</h2><div class="sc"><table><tr><th>' + esc(label) + '</th><th>Visits</th><th>Engaged</th><th>Played</th><th>Avg watched</th><th>Clicked Book</th><th>Left &lt;5s</th><th>Load</th></tr>' +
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
    return '<details class="v"><summary><div class="r1"><b>' + esc(v.source) + '</b><span>' + esc(fmtTime(v.ts)) + '</span></div>' +
      '<div class="r2">' + esc(v.adLabel) + ' &middot; ' + esc(v.city ? v.city + ', ' + v.state : v.state) + ' &middot; ' + esc(v.device) + '</div>' +
      '<span class="pill p' + v.outcome[1] + '">' + esc(v.outcome[0]) + '</span>' + bar(v) +
      '<div class="r3">Video watched: ' + v.vmax + '%</div></summary><div class="tl">' + tl + '</div></details>';
  }).join('');

  const links = function (label, qs) { return '<a href="' + base + '?' + qs + '">' + label + '</a>'; };
  const html = '<!DOCTYPE html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow"><title>Visit report</title><style>' +
    'body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f8f8;color:#0b2b31;line-height:1.5}' +
    '.w{max-width:960px;margin:0 auto;padding:16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:26px 0 8px;color:#00505c}' +
    '.f a{display:inline-block;margin:6px 8px 0 0;padding:6px 12px;border-radius:8px;background:#fff;border:1px solid #d5e3e3;color:#00505c;text-decoration:none;font-size:14px}' +
    '.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:14px}@media(min-width:700px){.cards{grid-template-columns:repeat(5,minmax(0,1fr))}}' +
    '.card{background:#fff;border-radius:10px;padding:10px 12px}.card .l{font-size:12px;color:#5d7378}.card .n{font-size:22px;font-weight:600}' +
    '.sc{overflow-x:auto;background:#fff;border-radius:10px}table{border-collapse:collapse;width:100%;font-size:13px}th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #edf3f3;white-space:nowrap}th{color:#5d7378;font-weight:500}' +
    '.v{background:#fff;border-radius:12px;margin-bottom:8px;border:1px solid #e2eded}summary{list-style:none;padding:12px;cursor:pointer}summary::-webkit-details-marker{display:none}' +
    '.r1{display:flex;justify-content:space-between;gap:8px}.r1 span,.r3{font-size:12px;color:#5d7378}.r2{font-size:13px;color:#5d7378;margin:2px 0 8px}' +
    '.pill{display:inline-block;font-size:12px;padding:3px 10px;border-radius:8px}.ps{background:#e3f6ec;color:#17603a}.pw{background:#fdf3d6;color:#7a5a05}.pd{background:#fde6e6;color:#8a2323}.pn{background:#eef2f2;color:#4a5f63}' +
    '.bar{height:4px;background:#eef2f2;border-radius:2px;margin-top:10px}.bar div{height:4px;background:#2b9aa0;border-radius:2px}' +
    '.tl{border-top:1px solid #edf3f3;padding:8px 12px 12px}.st{display:flex;gap:10px;font-size:13px;padding:3px 0}.st span:first-child{min-width:54px;color:#7b8f93}' +
    '.note{font-size:12px;color:#5d7378;margin-top:20px}</style></head><body><div class="w">' +
    '<h1>Visit report</h1><div class="note" style="margin:0">' + esc(page || 'All pages') + ' &middot; last ' + days + (days === 1 ? ' day' : ' days') + ' &middot; times in Sydney &middot; bots left out</div>' +
    '<div class="f">' + links('Today', 'days=1' + (page ? '&page=' + page : '')) + links('7 days', 'days=7' + (page ? '&page=' + page : '')) + links('30 days', 'days=30' + (page ? '&page=' + page : '')) +
    (page ? links('All pages', 'days=' + days) : links('Refinance page', 'days=' + days + '&page=refinance')) + '</div>' +
    '<div class="f"><a href="' + base + '/visits.csv?days=' + days + (page ? '&page=' + page : '') + '">Download visits (spreadsheet)</a><a href="' + base + '/scorecard.csv?days=' + days + (page ? '&page=' + page : '') + '">Download ad scorecard</a></div>' +
    '<div class="cards">' + card(tot, 'Visits') + card(n(function (v) { return v.engaged; }), 'Engaged') + card(n(function (v) { return v.isPlayed; }), 'Played video') +
    card(n(function (v) { return v.isClick; }), 'Clicked Book') + card(n(function (v) { return v.quick; }), 'Left within 5s') + '</div>' +
    (tot ? table('By ad and placement', group(visits, function (v) { return v.adLabel + ' | ' + v.source; }), 'Ad | placement') +
      table('By placement', group(visits, function (v) { return v.source; }), 'Placement') +
      table('By state', group(visits, function (v) { return v.state; }), 'State') +
      table('By device', group(visits, function (v) { return v.device; }), 'Device') +
      '<h2>Visits (newest ' + shown.length + ', tap one to open it)</h2>' + list
      : '<p>No visits yet for this period.</p>') +
    '<p class="note">Engaged means the visitor played the video, scrolled halfway or stayed 10 seconds or more. A visit is one browser tab session.</p></div></body></html>';
  return new Response(html, { headers: Object.assign({ 'content-type': 'text/html; charset=utf-8' }, headers) });
}
