/* TSOHO visit tracking v2 (anonymous, no cookies, no names/emails/IPs).
   Page needs: <body data-page="name" data-variant="a"> and buttons marked data-track="button-name".
   Sends small events to /api/t. The worker adds country/state/city and bot flags on the server side. */
(function () {
  var ENDPOINT = '/api/t';
  var body0 = document.body;
  var page = body0.getAttribute('data-page') || location.pathname;
  var variant = body0.getAttribute('data-variant') || '';

  function rid() { return Math.random().toString(36).slice(2) + Date.now().toString(36); }
  var vid;
  try { vid = sessionStorage.getItem('tsoho_vid'); if (!vid) { vid = rid(); sessionStorage.setItem('tsoho_vid', vid); } }
  catch (e) { vid = rid(); }

  // Returning visitor (same browser): count visits, days since first
  var returning = { n: 1, days: 0 };
  // One random code per browser (no name, no IP address) so the report can tell a returning person from a new one.
  function newPid() {
    try { var a = new Uint8Array(8); crypto.getRandomValues(a); return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
    catch (e) { return rid().slice(0, 14); }
  }
  try {
    var pid = localStorage.getItem('tsoho_pid');
    if (!pid) { pid = newPid(); localStorage.setItem('tsoho_pid', pid); }
    returning.pid = pid;
  } catch (e) {}
  try {
    var first = parseInt(localStorage.getItem('tsoho_first') || '0', 10);
    var n = parseInt(localStorage.getItem('tsoho_n') || '0', 10);
    if (!sessionStorage.getItem('tsoho_counted')) { n++; localStorage.setItem('tsoho_n', String(n)); sessionStorage.setItem('tsoho_counted', '1'); }
    if (!first) { first = Date.now(); localStorage.setItem('tsoho_first', String(first)); }
    returning = { n: n, days: Math.floor((Date.now() - first) / 86400000), pid: returning.pid };
  } catch (e) {}

  // Ad details from the link
  var qs = new URLSearchParams(location.search);
  var utm = {};
  ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_adset',
   'c_id', 'as_id', 'ad_id', 'placement', 'site_source', 'fbclid'].forEach(function (k) {
    if (qs.get(k)) utm[k] = String(qs.get(k)).slice(0, 200);
  });

  var t0 = Date.now();
  // Shared state, also written to by video.js
  var vs = window.tsohoVideo = { state: 'before', watched: 0, max: 0, readyMs: null };

  function send(type, data) {
    var payload = JSON.stringify({ v: vid, page: page, variant: variant, type: type,
      t: Math.round((Date.now() - t0) / 1000), data: data || {} });
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(ENDPOINT, new Blob([payload], { type: 'application/json' }))) return;
    } catch (e) {}
    try { fetch(ENDPOINT, { method: 'POST', body: payload, keepalive: true, headers: { 'Content-Type': 'application/json' } }); } catch (e) {}
  }
  window.tsohoTrack = send;

  // ---- 1. Page view: who/what/how ----
  var ua = navigator.userAgent || '';
  var inapp = /FBAN|FBAV|FB_IAB/.test(ua) ? 'facebook' : (/Instagram/.test(ua) ? 'instagram' : '');
  var conn = navigator.connection || {};
  var tz = ''; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
  send('pageview', {
    utm: utm,
    ref: document.referrer ? document.referrer.slice(0, 200) : '',
    w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1,
    touch: ('ontouchstart' in window) || navigator.maxTouchPoints > 0,
    platform: (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '',
    inapp: inapp,
    net: conn.effectiveType || '', savedata: !!conn.saveData,
    lang: navigator.language || '', tz: tz,
    returning: returning
  });

  // ---- 2. Load speed (sent once the page has finished loading) ----
  window.addEventListener('load', function () {
    setTimeout(function () {
      try {
        var nav = performance.getEntriesByType('navigation')[0];
        if (nav) send('perf', {
          ttfb: Math.round(nav.responseStart), dcl: Math.round(nav.domContentLoadedEventEnd), load: Math.round(nav.loadEventEnd)
        });
      } catch (e) {}
    }, 0);
  });

  // ---- 3. Pass ad details on to Calendly so bookings can be matched to ads ----
  document.querySelectorAll('a[data-calendly]').forEach(function (a) {
    try {
      var u = new URL(a.href);
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'].forEach(function (k) { if (utm[k]) u.searchParams.set(k, utm[k]); });
      u.searchParams.set('utm_term', vid);
      a.href = u.toString();
    } catch (e) {}
  });

  // ---- 4. Button clicks (with what the video was doing at that moment) ----
  var firstAction = false;
  function noteFirst(kind) { if (!firstAction) { firstAction = true; send('first_action', { kind: kind }); } }
  document.addEventListener('click', function (e) {
    var el = e.target.closest ? e.target.closest('[data-track]') : null;
    if (el) {
      send('click', { button: el.getAttribute('data-track'), video: vs.state, pct: vs.max });
      // Booking buttons only: tell Meta once per visit that this person wants a session (a Lead).
      try {
        if (el.hasAttribute('data-calendly') && window.fbq && !sessionStorage.getItem('tsoho_lead')) {
          sessionStorage.setItem('tsoho_lead', '1');
          window.fbq('track', 'Lead');
        }
      } catch (err) {}
      noteFirst('click');
    }
  });

  // ---- 5. Which buttons were actually seen ----
  if ('IntersectionObserver' in window) {
    var seen = {};
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        var name = en.target.getAttribute('data-track');
        if (en.isIntersecting && !seen[name]) { seen[name] = true; send('seen', { button: name }); }
      });
    }, { threshold: 0.6 });
    document.querySelectorAll('[data-track]').forEach(function (el) { io.observe(el); });
  }

  // ---- 6. Frustration: 3+ quick taps in the same spot ----
  var taps = [];
  document.addEventListener('click', function (e) {
    var now = Date.now();
    taps = taps.filter(function (p) { return now - p.t < 1000; });
    taps.push({ t: now, x: e.clientX, y: e.clientY });
    if (taps.length >= 3) {
      var a = taps[0], b = taps[taps.length - 1];
      if (Math.abs(a.x - b.x) < 40 && Math.abs(a.y - b.y) < 40) {
        var tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
        send('rage', { tag: tag });
        taps = [];
      }
    }
  });

  // ---- 7. Scroll depth ----
  var marks = { 25: false, 50: false, 75: false, 100: false }, ticking = false;
  function checkScroll() {
    ticking = false;
    var doc = document.documentElement;
    var pct = Math.round(((window.scrollY + window.innerHeight) / Math.max(doc.scrollHeight, 1)) * 100);
    [25, 50, 75, 100].forEach(function (m) {
      if (!marks[m] && pct >= m - 1) { marks[m] = true; send('scroll', { pct: m }); }
    });
  }
  window.addEventListener('scroll', function () {
    noteFirst('scroll');
    if (!ticking) { ticking = true; requestAnimationFrame(checkScroll); }
  }, { passive: true });

  // ---- 8. Time actually spent looking at the page, plus video summary ----
  var active = 0;
  setInterval(function () { if (document.visibilityState === 'visible') active++; }, 1000);
  function leave() {
    send('leave', { active: active, vwatched: Math.round(vs.watched), vmax: vs.max, vstate: vs.state, vpos: Math.round(vs.pos || 0), vdur: Math.round(vs.dur || 0) });
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') leave(); });
  window.addEventListener('pagehide', leave);
})();
