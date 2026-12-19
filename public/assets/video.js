/* Cloudflare Stream video loader with tracking v2.
   <div class="video" id="video" data-video-id="STREAM_VIDEO_ID" data-signed="true"></div>
   - data-signed="true": asks the worker (/api/video-token/<id>) for a short-lived signed token first.
   - data-signed="false": plays the id directly (use while testing with an unsigned video). */
(function () {
  var box = document.getElementById('video');
  if (!box) return;
  var id = box.getAttribute('data-video-id') || '';
  var signed = box.getAttribute('data-signed') === 'true';
  var tStart = Date.now();

  function say(text) { box.innerHTML = '<div class="msg">' + text + '</div>'; }
  function track(type, data) { if (window.tsohoTrack) window.tsohoTrack(type, data); }
  var vs = window.tsohoVideo || (window.tsohoVideo = { state: 'before', watched: 0, max: 0, readyMs: null });

  if (!id || id.indexOf('PUT_') === 0) { say('Video coming soon'); return; }

  function start(src) {
    var f = document.createElement('iframe');
    var poster = box.getAttribute('data-poster');
    f.src = 'https://iframe.videodelivery.net/' + src + '?preload=metadata&primaryColor=%236ee0d6' +
      (poster ? '&poster=' + encodeURIComponent(new URL(poster, location.href).href) : '');
    f.allow = 'accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture; fullscreen';
    f.allowFullscreen = true;
    f.title = 'Video';
    box.innerHTML = '';
    box.appendChild(f);

    var s = document.createElement('script');
    s.src = 'https://embed.cloudflarestream.com/embed/sdk.latest.js';
    s.onload = function () {
      try {
        var player = window.Stream(f);
        var played = false, ready = false, lastT = null;
        var marks = { 25: false, 50: false, 75: false, 100: false };

        player.addEventListener('loadeddata', function () {
          if (!ready) { ready = true; vs.readyMs = Date.now() - tStart; track('video', { event: 'ready', ms: vs.readyMs }); }
        });
        player.addEventListener('play', function () {
          if (!played) { played = true; track('video', { event: 'play', ready_ms: vs.readyMs }); }
          if (vs.state !== 'after') vs.state = 'during';
        });
        player.addEventListener('pause', function () {
          var pt = player.currentTime, pd = player.duration;
          track('video', { event: 'pause', pct: pd ? Math.round((pt / pd) * 100) : 0, sec: Math.round(pt || 0) });
        });
        player.addEventListener('seeked', function () {
          lastT = null; // do not count skipped time as watched
          track('video', { event: 'seek' });
        });
        player.addEventListener('waiting', function () { track('video', { event: 'buffering' }); });
        player.addEventListener('error', function () { track('video', { event: 'error' }); });
        player.addEventListener('timeupdate', function () {
          var d = player.duration, t = player.currentTime;
          if (!d || !isFinite(d)) return;
          if (lastT !== null) { var dt = t - lastT; if (dt > 0 && dt < 2) vs.watched += dt; }
          lastT = t; vs.pos = t; vs.dur = d;
          var pct = Math.round((t / d) * 100);
          if (pct > vs.max) vs.max = pct;
          [25, 50, 75].forEach(function (m) {
            if (!marks[m] && pct >= m) { marks[m] = true; track('video', { event: 'progress', pct: m }); }
          });
        });
        player.addEventListener('ended', function () {
          vs.state = 'after'; vs.max = 100;
          if (!marks[100]) { marks[100] = true; track('video', { event: 'progress', pct: 100 }); }
        });
      } catch (e) {}
    };
    document.head.appendChild(s);
  }

  if (!signed) { start(id); return; }

  fetch('/api/video-token/' + encodeURIComponent(id))
    .then(function (r) { if (!r.ok) throw new Error('token'); return r.json(); })
    .then(function (j) { start(j.token); })
    .catch(function () { say('Sorry, the video could not load. Please refresh the page.'); });
})();
