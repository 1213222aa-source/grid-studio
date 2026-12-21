// Studio tools: lesson video, video + grid, free music, and the shared video engine.
// The grid generator (inline script in index.html) exposes window.GS.
const $ = id => document.getElementById(id);
const GS = () => window.GS;
const say = t => GS()?.msg ? GS().msg(t) : console.log(t);
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const even = n => Math.max(2, Math.round(n / 2) * 2);
const MBURL = new URL('./vendor/mediabunny.min.mjs', import.meta.url).href;
let MBp = null;
const MBCDN = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';
const loadMB = () => (MBp ||= import(MBURL).catch(() => import(MBCDN)).catch(e => { MBp = null; throw e; }));

/* ---------------- size helpers ---------------- */
// Output size from the source: keep its shape, at most 1920 on the long side, even numbers for H.264.
function srcSize(w, h) {
  const k = Math.min(1, 1920 / Math.max(w, h));
  return [even(w * k), even(h * k)];
}
function fmtTime(s) {
  s = Math.max(0, Math.round(s));
  const m = Math.floor(s / 60), r = s % 60;
  return m ? `${m}:${String(r).padStart(2, '0')} דק'` : `${r} שנ'`;
}

/* ---------------- framing ---------------- */
// Where the video goes inside a W x H frame. fr = { fit: 'cover'|'contain'|'fill', zoom, x, y };
// x / y move the video by a fraction of half the frame (-1..1), positive = right / down.
const FRAME0 = { fit: 'cover', zoom: 1, x: 0, y: 0 };
function place(vw, vh, W, H, fr = FRAME0) {
  const z = fr.zoom || 1;
  let w, h;
  if (fr.fit === 'fill' || !vw || !vh) { w = W * z; h = H * z; }
  else { const k = (fr.fit === 'contain' ? Math.min(W / vw, H / vh) : Math.max(W / vw, H / vh)) * z; w = vw * k; h = vh * k; }
  return [(W - w) / 2 + (fr.x || 0) * W / 2, (H - h) / 2 + (fr.y || 0) * H / 2, w, h];
}

/* ---------------- music mixing ---------------- */
// M = { buf: AudioBuffer at 48 kHz, vol, orig, offset (s), loop, fade }
const MUSIC_RATE = 48000;
async function decodeMusic(file) {
  const ab = await file.arrayBuffer();
  // An offline context only decodes; nothing is played.
  return await new OfflineAudioContext(2, 1, MUSIC_RATE).decodeAudioData(ab);
}
// Adds the music into planar channels (Float32Array per channel) that start at time t0.
function mixMusic(planes, sr, t0, M, dur) {
  if (!M || !M.buf || !M.vol) return;
  const b = M.buf, len = b.length, r = b.sampleRate;
  const src = [b.getChannelData(0), b.getChannelData(b.numberOfChannels > 1 ? 1 : 0)];
  const off = Math.min(len - 1, Math.max(0, Math.round(M.offset * r))), L = len - off;
  if (L <= 0) return;
  const n = planes[0].length;
  for (let i = 0; i < n; i++) {
    const t = t0 + i / sr;
    if (t < 0) continue;
    let k = Math.round(t * r); // position inside the used part of the song
    if (k >= L) { if (!M.loop) break; k %= L; }
    let g = M.vol;
    if (M.fade) g *= Math.min(1, t / 1.5) * Math.min(1, Math.max(0, (dur - t) / 2));
    if (!g) continue;
    const a = src[0][off + k] * g, z = src[1][off + k] * g;
    planes[0][i] += a;
    for (let ch = 1; ch < planes.length; ch++) planes[ch][i] += z;
  }
}
const clip = planes => planes.forEach(p => { for (let i = 0; i < p.length; i++) p[i] = p[i] > 1 ? 1 : p[i] < -1 ? -1 : p[i]; });
const joinPlanes = planes => { const n = planes[0].length, out = new Float32Array(n * planes.length); planes.forEach((p, i) => out.set(p, i * n)); return out; };

/* ---------------- the engine ---------------- */
// draw(ctx, t, dur, W, H) paints the overlay for time t (seconds) on top of the already-drawn video frame.
// size(srcW, srcH) returns [W, H] of the output. fit: 'fill' | 'cover' | 'contain'. music: M or null.
async function fastOK() {
  return typeof VideoEncoder === 'function' && typeof VideoDecoder === 'function' && typeof OffscreenCanvas === 'function';
}
const canceled = () => Object.assign(new Error('בוטל'), { canceled: true });

async function renderFast({ file, size, fit, frame, draw, music, onProgress, signal }) {
  const fr = frame || { ...FRAME0, fit: fit || 'fill' };
  const MB = await loadMB();
  const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
  let conv = null, output = null, extra = null;
  const quiet = f => { try { const p = f(); p && p.catch && p.catch(() => { }); } catch (e) { } };
  const stop = () => { quiet(() => conv && conv.cancel()); if (extra) quiet(() => output.cancel()); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw Object.assign(new Error('בקובץ הזה אין וידאו.'), { final: true });
    if (!(await vt.canDecode())) throw new Error('video decode not supported');
    const dur = await input.computeDuration();
    const [W, H] = size(vt.displayWidth, vt.displayHeight);
    const [sw, sh] = srcSize(vt.displayWidth, vt.displayHeight); // upright source frames, drawn into place below
    const [dx, dy, dw, dh] = place(sw, sh, W, H, fr);
    const codec = await MB.getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: W, height: H });
    if (!codec) throw new Error('video encode not supported');
    const at = await input.getPrimaryAudioTrack();
    if (at && !(await at.canDecode())) throw new Error('audio decode not supported');
    const acodec = (await MB.canEncodeAudio('aac')) ? 'aac' : (await MB.canEncodeAudio('opus')) ? 'opus' : null;
    if ((at || music) && !acodec) throw new Error('audio encode not supported');
    output = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new MB.BufferTarget() });
    const cv = new OffscreenCanvas(W, H), c = cv.getContext('2d');
    const video = {
      width: sw, height: sh, fit: 'fill', codec, quality: MB.QUALITY_HIGH, forceTranscode: true,
      processedWidth: W, processedHeight: H,
      process: s => {
        c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1;
        c.fillStyle = '#000'; c.fillRect(0, 0, W, H);
        c.imageSmoothingQuality = 'high';
        s.draw(c, dx, dy, dw, dh);
        draw(c, s.timestamp, dur, W, H);
        return new MB.VideoSample(cv, { timestamp: s.timestamp, duration: s.duration });
      }
    };
    let audio;
    if (!music) audio = acodec === 'aac' ? { codec: 'aac' } : { codec: acodec };
    else if (at) {
      // mix the music into the video's own sound, sample block by sample block
      audio = {
        codec: acodec, quality: MB.QUALITY_HIGH, numberOfChannels: 2, sampleRate: MUSIC_RATE, forceTranscode: true,
        processedNumberOfChannels: 2, processedSampleRate: MUSIC_RATE,
        process: s => {
          const n = s.numberOfFrames, chs = s.numberOfChannels, planes = [];
          for (let ch = 0; ch < chs; ch++) { const p = new Float32Array(n); s.copyTo(p, { planeIndex: ch, format: 'f32-planar' }); if (music.orig !== 1) for (let i = 0; i < n; i++) p[i] *= music.orig; planes.push(p); }
          mixMusic(planes, s.sampleRate, s.timestamp, music, dur); clip(planes);
          return new MB.AudioSample({ data: joinPlanes(planes), format: 'f32-planar', numberOfChannels: chs, sampleRate: s.sampleRate, timestamp: s.timestamp });
        }
      };
    } else {
      // the video has no sound: the music becomes its sound track
      audio = { discard: true };
      extra = new MB.AudioSampleSource({ codec: acodec, quality: MB.QUALITY_HIGH });
    }
    conv = await MB.Conversion.init({ input, output, tracks: 'primary', showWarnings: false, video, audio, composable: !!extra });
    if (!conv.isValid) throw new Error('conversion not valid');
    if (at && !extra && !conv.utilizedTracks.some(t => t.type === 'audio')) throw new Error('audio track would be lost');
    conv.onProgress = p => onProgress(p);
    if (signal.aborted) throw canceled();
    if (!extra) await conv.execute();
    else {
      output.addAudioTrack(extra);
      await output.start();
      const feed = async () => {
        const block = 0.5, n = Math.round(block * MUSIC_RATE);
        for (let t = 0; t < dur && !signal.aborted; t += block) {
          const len = Math.min(n, Math.round((dur - t) * MUSIC_RATE)); if (len <= 0) break;
          const planes = [new Float32Array(len), new Float32Array(len)];
          mixMusic(planes, MUSIC_RATE, t, music, dur); clip(planes);
          const smp = new MB.AudioSample({ data: joinPlanes(planes), format: 'f32-planar', numberOfChannels: 2, sampleRate: MUSIC_RATE, timestamp: t });
          try { await extra.add(smp); } finally { smp.close(); } // samples we add are ours to close
        }
        extra.close();
      };
      await Promise.all([conv.execute(), feed()]);
      if (signal.aborted) throw canceled();
      await output.finalize();
    }
    if (signal.aborted) throw canceled();
    return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), ext: 'mp4', W, H, dur };
  } catch (e) {
    if (signal.aborted || (e && e.name === 'ConversionCanceledError')) throw canceled();
    throw e;
  } finally {
    signal.removeEventListener('abort', stop);
    try { input.dispose(); } catch (e) { }
  }
}

// Fallback: play the video (silently: the sound only goes into the recording) and record the canvas.
async function renderRealtime({ file, size, fit, frame: frameOpt, draw, music, onProgress, signal }) {
  const fr = frameOpt || { ...FRAME0, fit: fit || 'fill' };
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) throw Object.assign(new Error('הדפדפן הזה לא יכול לייצא וידאו. נסו כרום או אדג׳ במחשב.'), { final: true });
  const v = document.createElement('video');
  const url = URL.createObjectURL(file);
  v.src = url; v.playsInline = true; v.muted = true; v.preload = 'auto';
  await new Promise((ok, no) => { v.onloadedmetadata = ok; v.onerror = () => no(Object.assign(new Error('לא הצלחתי לפתוח את הסרטון.'), { final: true })); });
  const [W, H] = size(v.videoWidth, v.videoHeight), dur = isFinite(v.duration) ? v.duration : 0;
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const c = out.getContext('2d');
  const tracks = [...out.captureStream(30).getVideoTracks()];
  let actx = null, mnode = null, mgain = null;
  try {
    actx = new AudioContext();
    const dest = actx.createMediaStreamDestination(); // not connected to the speakers: nothing is heard
    const src = actx.createMediaElementSource(v), og = actx.createGain();
    og.gain.value = music ? music.orig : 1;
    src.connect(og); og.connect(dest);
    if (music && music.buf) {
      mnode = actx.createBufferSource(); mnode.buffer = music.buf;
      mnode.loop = !!music.loop; mnode.loopStart = Math.min(music.offset, music.buf.duration - .05); mnode.loopEnd = music.buf.duration;
      mgain = actx.createGain(); mgain.gain.value = music.fade ? 0 : music.vol;
      mnode.connect(mgain); mgain.connect(dest);
    }
    await actx.resume();
    const at = dest.stream.getAudioTracks();
    if (at.length) { tracks.push(...at); v.muted = false; }
  } catch (e) { /* no sound in the output, but still silent */ }
  const mime = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m)) || '';
  const rec = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, videoBitsPerSecond: 2e7 });
  const parts = []; rec.ondataavailable = e => e.data.size && parts.push(e.data);
  const frame = () => {
    const vw = v.videoWidth, vh = v.videoHeight;
    c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1;
    c.fillStyle = '#000'; c.fillRect(0, 0, W, H);
    const [x, y, w, h] = place(vw, vh, W, H, fr);
    c.drawImage(v, x, y, w, h);
    draw(c, v.currentTime, dur, W, H);
    onProgress(dur ? clamp(v.currentTime / dur) : 0);
  };
  v.currentTime = 0; await new Promise(r => v.addEventListener('seeked', r, { once: true }));
  let on = true;
  const rvfc = v.requestVideoFrameCallback?.bind(v);
  const loop = () => { if (!on) return; frame(); rvfc ? rvfc(loop) : requestAnimationFrame(loop); };
  const tick = setInterval(() => on && frame(), 40);
  frame(); rec.start(250);
  try {
    try { await v.play(); }
    catch (e) { v.muted = true; await v.play(); } // a browser that blocks playback with sound: export without it
    if (mnode) {
      const now = actx.currentTime;
      mnode.start(now, Math.min(music.offset, music.buf.duration - .05));
      if (music.fade && dur) { const g = mgain.gain; g.setValueAtTime(0, now); g.linearRampToValueAtTime(music.vol, now + 1.5); g.setValueAtTime(music.vol, now + Math.max(1.5, dur - 2)); g.linearRampToValueAtTime(0, now + dur); }
    }
    loop();
    await new Promise((ok, no) => {
      v.addEventListener('ended', ok, { once: true });
      v.addEventListener('error', () => no(new Error('הסרטון נעצר באמצע.')), { once: true });
      signal.addEventListener('abort', ok, { once: true });
    });
    frame();
  } finally {
    on = false; clearInterval(tick); v.pause();
    try { mnode && mnode.stop(); } catch (e) { }
    await new Promise(r => { rec.onstop = r; rec.state !== 'inactive' ? rec.stop() : r(); });
    try { actx && actx.close(); } catch (e) { }
    URL.revokeObjectURL(url); v.removeAttribute('src'); v.load();
  }
  if (signal.aborted) throw canceled();
  return { blob: new Blob(parts, { type: mime || 'video/webm' }), ext: /mp4/.test(mime) ? 'mp4' : 'webm', W, H, dur, realtime: true };
}

async function renderVideo(opts) {
  if (await fastOK()) {
    try { return { ...(await renderFast(opts)), mode: 'fast' }; }
    catch (e) {
      if (e && (e.canceled || e.final)) throw e;
      console.warn('fast export failed, falling back to real time', e);
      opts.onMode && opts.onMode('realtime');
    }
  } else opts.onMode && opts.onMode('realtime');
  return { ...(await renderRealtime(opts)), mode: 'realtime' };
}
window.STUDIO_ENGINE = { renderVideo, renderFast, renderRealtime, decodeMusic, place };

/* ---------------- shared export UI ---------------- */
let busy = null;
addEventListener('beforeunload', e => { if (busy) { e.preventDefault(); e.returnValue = ''; } });
function exporter({ go, stop, prog, status, lock, name, build }) {
  const bar = prog.firstElementChild;
  go.onclick = async () => {
    if (busy) { say('כבר רץ ייצוא אחר. חכו שיסתיים.'); return; }
    const o = build(); if (!o) return;
    const ac = new AbortController(); busy = ac;
    lock(true); go.disabled = true; stop.hidden = false; prog.hidden = false; bar.style.width = '0%';
    let t0 = performance.now();
    let mode = 'fast';
    status.textContent = 'מכין…';
    try {
      await Promise.all((o.fonts || []).map(f => document.fonts.load(f, 'אבג').catch(() => { })));
      await document.fonts.ready;
      const r = await renderVideo({
        ...o, signal: ac.signal,
        onMode: m => { mode = m; t0 = performance.now(); },
        onProgress: p => {
          bar.style.width = (p * 100).toFixed(1) + '%';
          const el = (performance.now() - t0) / 1000, left = p > .03 ? el / p - el : null;
          status.textContent = `${Math.round(p * 100)}%` + (left != null ? ` · נשארו בערך ${fmtTime(left)}` : '') + (mode === 'realtime' ? ' · מצב זמן אמת, השאירו את הלשונית פתוחה' : '');
        }
      });
      const secs = (performance.now() - t0) / 1000;
      status.textContent = `מוכן! ${fmtTime(r.dur)} של וידאו נוצרו ב-${fmtTime(secs)}` + (r.mode === 'fast' ? ` (פי ${Math.max(1, r.dur / secs).toFixed(1)} מזמן אמת)` : '') + '.';
      await GS().give(r.blob, `${name()}.${r.ext}`);
    } catch (e) {
      status.textContent = e && e.canceled ? 'הייצוא בוטל.' : 'הייצוא נכשל: ' + ((e && e.message) || 'שגיאה לא ידועה');
      if (!(e && e.canceled)) console.error(e);
    } finally {
      busy = null; lock(false); go.disabled = false; stop.hidden = true; prog.hidden = true;
    }
  };
  stop.onclick = () => busy && busy.abort();
}

/* ---------------- drawing helpers ---------------- */
function wrapLines(c, text, maxW) {
  const out = [];
  for (const para of String(text || '').split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = '';
    for (const w of words) {
      const t = line ? line + ' ' + w : w;
      if (line && c.measureText(t).width > maxW) { out.push(line); line = w; } else line = t;
    }
    if (line) out.push(line);
  }
  return out;
}
function rrect(c, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}
const ease = x => 1 - Math.pow(1 - clamp(x), 3);

// A title card: style 'bar' | 'card' | 'center'; scheme 'light' (white, black text) | 'dark'
function drawTitle(c, W, H, o, a) {
  if (a <= 0 || !(o.title || o.sub)) return;
  const u = Math.min(W, H) / 1080, portrait = H > W;
  const bg = o.scheme === 'dark' ? '#111111' : '#ffffff', fg = o.scheme === 'dark' ? '#ffffff' : '#111111';
  const ts = (portrait ? 76 : 70) * u, ss = (portrait ? 42 : 38) * u, gap = 14 * u, pad = 34 * u;
  const maxW = Math.min(W - 120 * u, o.style === 'bar' ? W - 120 * u : 1500 * u) - pad * 2;
  c.save();
  c.direction = 'rtl'; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
  c.font = `900 ${ts}px "${o.font}", Heebo, sans-serif`;
  const tl = wrapLines(c, o.title, maxW);
  c.font = `500 ${ss}px Heebo, sans-serif`;
  const sl = wrapLines(c, o.sub, maxW);
  const th = tl.length * ts * 1.12, sh = sl.length * ss * 1.25, blockH = th + (tl.length && sl.length ? gap : 0) + sh;
  let w = 0;
  c.font = `900 ${ts}px "${o.font}", Heebo, sans-serif`; tl.forEach(l => w = Math.max(w, c.measureText(l).width));
  c.font = `500 ${ss}px Heebo, sans-serif`; sl.forEach(l => w = Math.max(w, c.measureText(l).width));
  const boxW = o.style === 'bar' ? W : Math.min(W - 80 * u, w + pad * 2), boxH = blockH + pad * 2;
  const cx = W / 2;
  let y = o.style === 'center' ? (H - boxH) / 2 : portrait ? H * .64 - boxH / 2 : H - boxH - 90 * u;
  y += (1 - ease(a)) * 40 * u;
  c.globalAlpha = clamp(a);
  if (o.style === 'center') { c.fillStyle = 'rgba(0,0,0,.45)'; c.fillRect(0, 0, W, H); }
  c.fillStyle = bg;
  if (o.style === 'bar') c.fillRect(0, y, W, boxH);
  else { rrect(c, cx - boxW / 2, y, boxW, boxH, 28 * u); c.fill(); }
  c.fillStyle = fg;
  let ty = y + pad;
  c.font = `900 ${ts}px "${o.font}", Heebo, sans-serif`;
  tl.forEach(l => { ty += ts * 1.12; c.fillText(l, cx, ty - ts * .22); });
  if (tl.length && sl.length) ty += gap;
  c.font = `500 ${ss}px Heebo, sans-serif`;
  c.globalAlpha = clamp(a) * .85;
  sl.forEach(l => { ty += ss * 1.25; c.fillText(l, cx, ty - ss * .3); });
  c.restore();
}

function drawLogo(c, W, H, im, o) {
  if (!im || !im.naturalWidth || !o.on) return;
  const u = Math.min(W, H) / 1080, m = 44 * u;
  const lw = Math.min(W, H) * o.size, lh = lw * im.naturalHeight / im.naturalWidth;
  const x = o.corner.includes('r') ? W - m - lw : m, y = o.corner.includes('t') ? m : H - m - lh;
  c.save(); c.globalAlpha = o.op; c.imageSmoothingQuality = 'high';
  c.drawImage(GS()?.fitImg ? GS().fitImg(im, lw) : im, x, y, lw, lh);
  c.restore();
}

// Fit a preview box inside its parent, keeping W:H.
function fitBox(box, W, H, maxVH = .7) {
  const pw = box.parentElement.clientWidth, ph = innerHeight * maxVH;
  const k = Math.min(pw / W, ph / H);
  box.style.width = Math.floor(W * k) + 'px'; box.style.height = Math.floor(H * k) + 'px';
}
function sizeCanvas(cv, W, H) {
  const r = cv.getBoundingClientRect(), d = Math.min(2, devicePixelRatio || 1);
  const w = Math.max(1, Math.round(r.width * d)), h = Math.max(1, Math.round(r.height * d));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const c = cv.getContext('2d'); c.setTransform(w / W, 0, 0, h / H, 0, 0); c.clearRect(0, 0, W, H); return c;
}
function loadImg(src) { return new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = src; }); }
const readURL = f => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(f); });
const isVideo = f => f && (/^video\//.test(f.type) || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name));
const isImage = f => f && (/^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|svg)$/i.test(f.name));

/* ---------------- player controls (the preview has no native controls: zoom would crop them) ---------------- */
function playerControls(p, vid) {
  const play = $(p + 'Play'), seek = $(p + 'Seek'), snd = $(p + 'Snd');
  play.onclick = () => { if (!vid.currentSrc) return; vid.paused ? vid.play().catch(() => { }) : vid.pause(); };
  snd.onclick = () => { vid.muted = !vid.muted; };
  vid.addEventListener('volumechange', () => { snd.textContent = vid.muted ? '🔇 בלי צליל' : '🔊 עם צליל'; });
  vid.addEventListener('play', () => play.textContent = '⏸ עצירה');
  vid.addEventListener('pause', () => play.textContent = '▶ ניגון');
  vid.addEventListener('ended', () => play.textContent = '▶ ניגון');
  vid.addEventListener('timeupdate', () => { if (vid.duration) seek.value = Math.round(vid.currentTime / vid.duration * 1000); });
  seek.addEventListener('input', () => { if (vid.duration) vid.currentTime = seek.value / 1000 * vid.duration; });
}

/* ---------------- framing box: format, fit, zoom, position (shared by both video tools) ---------------- */
const FMTS = { '9:16': [1080, 1920], '4:5': [1080, 1350], '1:1': [1080, 1080], '16:9': [1920, 1080] };
function framingBox(p, { formats, fmt, onChange, wrap }) {
  const host = $(p + 'Frame');
  host.innerHTML = `<h2>גודל ומיקום הסרטון</h2>
    ${formats ? `<p class="small">הפורמט של הסרטון המוכן</p><div class="seg" id="${p}Fmt">${formats.map(([v, t]) => `<button type="button" data-v="${v}" aria-pressed="${v === fmt}">${t}</button>`).join('')}</div>` : ''}
    <label>התאמה למסגרת<select id="${p}Fit"><option value="cover">ממלא את כל המסך (חותך שוליים)</option><option value="contain">כולו בפנים (פסים שחורים)</option></select></label>
    <label>הגדלה / הקטנה<div class="rng"><input type="range" id="${p}Zoom" min="50" max="300" step="5" value="100"><span id="${p}ZoomV"></span></div></label>
    <label>הזזה לצדדים<div class="rng"><input type="range" class="ltr" id="${p}X" min="-100" max="100" step="1" value="0"><span id="${p}XV"></span></div></label>
    <label>הזזה למעלה ולמטה<div class="rng"><input type="range" class="ltr" id="${p}Y" min="-100" max="100" step="1" value="0"><span id="${p}YV"></span></div></label>
    <div class="row"><span class="small">אפשר גם לגרור את הסרטון בתצוגה המקדימה.</span><button class="btn sm" type="button" id="${p}Rst">איפוס</button></div>`;
  const F = { fmt, fit: 'cover', zoom: 1, x: 0, y: 0 };
  const q = id => $(p + id);
  const show = () => {
    q('Fit').value = F.fit; q('Zoom').value = Math.round(F.zoom * 100); q('X').value = Math.round(F.x * 100); q('Y').value = Math.round(F.y * 100);
    q('ZoomV').textContent = Math.round(F.zoom * 100) + '%'; q('XV').textContent = '\u2066' + Math.round(F.x * 100) + '\u2069'; q('YV').textContent = '\u2066' + Math.round(F.y * 100) + '\u2069';
  };
  const read = () => { F.fit = q('Fit').value; F.zoom = +q('Zoom').value / 100; F.x = +q('X').value / 100; F.y = +q('Y').value / 100; show(); onChange(); };
  ['Fit', 'Zoom', 'X', 'Y'].forEach(id => q(id).addEventListener('input', read));
  q('Fit').addEventListener('change', read);
  q('Rst').onclick = () => { Object.assign(F, { zoom: 1, x: 0, y: 0 }); show(); onChange(); };
  if (formats) q('Fmt').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    [...q('Fmt').children].forEach(x => x.setAttribute('aria-pressed', x === b));
    F.fmt = b.dataset.v; onChange('fmt');
  });
  // drag the video in the preview to move it
  let drag = null;
  wrap.style.touchAction = 'none';
  wrap.addEventListener('pointerdown', e => {
    if (F.locked || !wrap.querySelector('video').currentSrc) return;
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: F.x, y: F.y, r: wrap.getBoundingClientRect() };
    wrap.setPointerCapture(e.pointerId); wrap.style.cursor = 'grabbing';
  });
  wrap.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    F.x = clamp(drag.x + 2 * (e.clientX - drag.sx) / drag.r.width, -1, 1);
    F.y = clamp(drag.y + 2 * (e.clientY - drag.sy) / drag.r.height, -1, 1);
    show(); onChange();
  });
  const end = e => { if (drag && e.pointerId === drag.id) { drag = null; wrap.style.cursor = ''; } };
  wrap.addEventListener('pointerup', end); wrap.addEventListener('pointercancel', end);
  F.frame = () => ({ fit: F.fit, zoom: F.zoom, x: F.x, y: F.y });
  F.lock = on => { F.locked = on; host.querySelectorAll('input,select,button').forEach(el => el.disabled = on); };
  show();
  return F;
}
// Puts the preview <video> where the export will draw it.
function placeVideo(vid, W, H, fr) {
  if (!vid.videoWidth) return;
  const [x, y, w, h] = place(vid.videoWidth, vid.videoHeight, W, H, fr);
  Object.assign(vid.style, { inset: 'auto', left: x / W * 100 + '%', top: y / H * 100 + '%', width: w / W * 100 + '%', height: h / H * 100 + '%', objectFit: 'fill' });
}

/* ---------------- music box (shared by both video tools) ---------------- */
const isAudio = f => f && (/^audio\//.test(f.type) || /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i.test(f.name));
function musicFor(M) {
  if (!M || !M.buf) return null;
  return { buf: M.buf, vol: M.vol, orig: M.orig, offset: M.offset, loop: M.loop, fade: M.fade };
}
function musicBox(p, vid) {
  const host = $(p + 'Music');
  host.innerHTML = `<h2>מוזיקה לסרטון</h2>
    <label class="file" id="${p}MuL">העלאת שיר (MP3 / M4A / WAV)<input type="file" id="${p}MuF" accept="audio/*,.mp3,.m4a,.wav,.ogg,.aac"></label>
    <div class="row"><span class="small" id="${p}MuN">עוד לא נבחר שיר</span><button class="btn sm" type="button" id="${p}MuX" hidden>הסרת השיר</button></div>
    <div class="mu" id="${p}MuC" hidden>
      <label>עוצמת המוזיקה<div class="rng"><input type="range" id="${p}MuV" min="0" max="100" step="1" value="35"><span id="${p}MuVv"></span></div></label>
      <label>עוצמת הקול המקורי של הסרטון<div class="rng"><input type="range" id="${p}MuO" min="0" max="100" step="1" value="100"><span id="${p}MuOv"></span></div></label>
      <label>להתחיל את השיר מהשנייה<div class="rng"><input type="range" id="${p}MuS" min="0" max="0" step="1" value="0"><span id="${p}MuSv"></span></div></label>
      <label class="chk"><input type="checkbox" id="${p}MuLoop" checked>אם השיר קצר מהסרטון, להתחיל אותו שוב</label>
      <label class="chk"><input type="checkbox" id="${p}MuFade" checked>כניסה ויציאה הדרגתיות של המוזיקה</label>
      <p class="small">כדי לשמוע בתצוגה המקדימה, הפעילו צליל בנגן.</p>
    </div>`;
  const M = { file: null, buf: null, url: null, vol: .35, orig: 1, offset: 0, loop: true, fade: true, loading: false };
  const au = new Audio(); au.preload = 'auto';
  const q = id => $(p + id);
  const read = () => {
    M.vol = +q('MuV').value / 100; M.orig = +q('MuO').value / 100; M.offset = +q('MuS').value;
    M.loop = q('MuLoop').checked; M.fade = q('MuFade').checked;
    q('MuVv').textContent = q('MuV').value + '%'; q('MuOv').textContent = q('MuO').value + '%'; q('MuSv').textContent = fmtTime(M.offset);
    sync(true);
  };
  // keeps the preview song in step with the preview video
  const sync = force => {
    if (!M.url) { if (!au.paused) au.pause(); vid.volume = 1; return; }
    vid.volume = clamp(M.orig);
    const t = vid.currentTime || 0, L = M.buf ? M.buf.duration - M.offset : 0, dur = vid.duration || 0;
    let k = M.offset + t;
    if (L > 0 && t >= L) { if (!M.loop) { au.pause(); return; } k = M.offset + (t % L); }
    let g = M.vol;
    if (M.fade && dur) g *= Math.min(1, t / 1.5) * clamp((dur - t) / 2);
    au.volume = clamp(g); au.muted = vid.muted;
    if (force || Math.abs(au.currentTime - k) > .3) { try { au.currentTime = k; } catch (e) { } }
    if (!vid.paused && au.paused) au.play().catch(() => { });
    if (vid.paused && !au.paused) au.pause();
  };
  ['play', 'pause', 'seeked', 'volumechange', 'timeupdate', 'ended'].forEach(ev => vid.addEventListener(ev, () => sync(ev === 'seeked' || ev === 'play')));
  ['MuV', 'MuO', 'MuS', 'MuLoop', 'MuFade'].forEach(id => q(id).addEventListener('input', read));
  const clear = () => {
    au.pause(); if (M.url) URL.revokeObjectURL(M.url);
    Object.assign(M, { file: null, buf: null, url: null }); au.removeAttribute('src'); au.load();
    q('MuN').textContent = 'עוד לא נבחר שיר'; q('MuX').hidden = true; q('MuC').hidden = true; vid.volume = 1;
  };
  q('MuX').onclick = clear;
  q('MuF').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    if (!isAudio(f)) { say('זה לא נראה כמו קובץ שמע.'); return; }
    clear(); M.loading = true; q('MuN').textContent = 'טוען את השיר…';
    try {
      const buf = await decodeMusic(f);
      if (!buf.duration) throw new Error('empty');
      Object.assign(M, { file: f, buf, url: URL.createObjectURL(f) });
      au.src = M.url;
      q('MuS').max = Math.max(0, Math.floor(buf.duration) - 1); q('MuS').value = 0;
      q('MuN').textContent = `\u2068${f.name}\u2069 · ${fmtTime(buf.duration)}`; q('MuX').hidden = false; q('MuC').hidden = false;
      read();
    } catch (err) { clear(); say('לא הצלחתי לפתוח את השיר. נסו קובץ MP3.'); }
    finally { M.loading = false; }
  });
  M.lock = on => { q('MuF').disabled = on; q('MuL').classList.toggle('dis', on); q('MuX').disabled = on; };
  read();
  return M;
}

/* ---------------- tool: lesson video ---------------- */
const LS = {
  file: null, W: 1080, H: 1920, logo: null,
  open: { on: true, title: 'שם השיעור', sub: 'שם המרצה · שם המוסד', secs: 4 },
  close: { on: true, title: 'תודה שצפיתם!', sub: 'נתראה בשיעור הבא', secs: 4 },
  look: { style: 'card', scheme: 'light', font: 'Heebo' },
  mark: { on: true, corner: 'tr', size: .16, op: .9 },
  music: null, frame: null
};
function lessonDraw(c, t, dur, W, H, S = LS) {
  const f = .5, o = S.open, z = S.close;
  if (o.on) { const a = Math.min(t / f, (o.secs - t) / f, 1); if (t <= o.secs) drawTitle(c, W, H, { ...S.look, title: o.title, sub: o.sub }, a); }
  if (z.on && dur > 0) { const s = Math.max(o.on ? Math.min(o.secs, dur / 2) : 0, dur - z.secs); const a = Math.min((t - s) / f, (dur - t) / f + .15, 1); if (t >= s) drawTitle(c, W, H, { ...S.look, title: z.title, sub: z.sub }, a); }
  drawLogo(c, W, H, S.logo, S.mark); // last, so the logo stays visible over the titles
}
function lessonUI() {
  const vid = $('lsVid'), wrap = $('lsWrap'), cv = $('lsCv');
  const sync = () => {
    LS.open.on = $('lsOpenOn').checked; LS.open.title = $('lsOpenT').value; LS.open.sub = $('lsOpenS').value; LS.open.secs = +$('lsOpenSec').value;
    LS.close.on = $('lsCloseOn').checked; LS.close.title = $('lsCloseT').value; LS.close.sub = $('lsCloseS').value; LS.close.secs = +$('lsCloseSec').value;
    LS.look.font = $('lsFont').value;
    LS.mark.on = $('lsMarkOn').checked; LS.mark.size = +$('lsSize').value / 100; LS.mark.op = +$('lsOp').value / 100;
    $('lsOpenSecV').textContent = LS.open.secs + ' שנ\''; $('lsCloseSecV').textContent = LS.close.secs + ' שנ\'';
    $('lsSizeV').textContent = $('lsSize').value + '%'; $('lsOpV').textContent = $('lsOp').value + '%';
    $('lsOpenBox').classList.toggle('off', !LS.open.on); $('lsCloseBox').classList.toggle('off', !LS.close.on); $('lsMarkBox').classList.toggle('off', !LS.mark.on);
  };
  ['lsOpenOn', 'lsOpenT', 'lsOpenS', 'lsOpenSec', 'lsCloseOn', 'lsCloseT', 'lsCloseS', 'lsCloseSec', 'lsFont', 'lsMarkOn', 'lsSize', 'lsOp'].forEach(id => $(id).addEventListener('input', sync));
  const seg = (id, set) => $(id).addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; [...$(id).children].forEach(x => x.setAttribute('aria-pressed', x === b)); set(b.dataset.v); });
  seg('lsStyle', v => LS.look.style = v); seg('lsScheme', v => LS.look.scheme = v); seg('lsCorner', v => LS.mark.corner = v);
  // jump buttons show the titles in the preview
  $('lsSeeA').onclick = () => { if (!LS.file) return; vid.pause(); vid.currentTime = Math.min(1.2, LS.open.secs / 2); };
  $('lsSeeB').onclick = () => { if (!LS.file || !vid.duration) return; vid.pause(); vid.currentTime = Math.max(0, vid.duration - Math.min(1.5, LS.close.secs / 2)); };

  const setVideo = f => {
    if (!isVideo(f)) { say('זה לא נראה כמו קובץ וידאו.'); return; }
    if (vid.src) URL.revokeObjectURL(vid.src);
    LS.file = f; vid.src = URL.createObjectURL(f); vid.muted = true;
    $('lsEmpty').hidden = true; $('lsCtl').hidden = false; $('lsInfo').lastChild.textContent = f.name;
    $('lsGo').disabled = true;
  };
  const outSize = (w, h) => LS.frame.fmt === 'orig' ? srcSize(w, h) : FMTS[LS.frame.fmt];
  const layout = () => {
    if (!vid.videoWidth) return;
    [LS.W, LS.H] = outSize(vid.videoWidth, vid.videoHeight);
    fitBox(wrap, LS.W, LS.H); placeVideo(vid, LS.W, LS.H, LS.frame.frame());
    $('lsInfo').lastChild.textContent = `${fmtTime(vid.duration)} · \u2066${LS.W}×${LS.H}\u2069`;
  };
  LS.frame = framingBox('ls', {
    wrap, fmt: 'orig', onChange: layout,
    formats: [['orig', 'כמו המקור'], ['9:16', '9:16'], ['4:5', '4:5'], ['1:1', '1:1'], ['16:9', '16:9']]
  });
  playerControls('ls', vid);
  vid.addEventListener('loadedmetadata', () => { layout(); $('lsGo').disabled = false; });
  vid.addEventListener('error', () => { if (LS.file) { say('הדפדפן לא מצליח לפתוח את הסרטון הזה. נסו קובץ MP4.'); $('lsGo').disabled = true; } });
  $('lsFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) setVideo(f); e.target.value = ''; });
  $('lsLogo').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    if (!isImage(f)) { say('זה לא נראה כמו תמונה.'); return; }
    try { LS.logo = await loadImg(await readURL(f)); $('lsLogoName').textContent = f.name; } catch (err) { say('לא הצלחתי לפתוח את התמונה.'); }
  });
  $('lsFromGrid').onclick = async () => {
    const lib = GS()?.st?.lib || [];
    if (!lib.length) { say('עוד לא העליתם לוגו במחולל הגרידים.'); return; }
    LS.logo = await loadImg(lib[lib.length - 1].src); $('lsLogoName').textContent = 'הלוגו מהמחולל';
  };
  new ResizeObserver(() => requestAnimationFrame(() => LS.file && layout())).observe(wrap.parentElement);
  const loop = () => {
    if (!$('t-lesson').hidden && LS.file) { const c = sizeCanvas(cv, LS.W, LS.H); lessonDraw(c, vid.currentTime || 0, vid.duration || 0, LS.W, LS.H); }
    requestAnimationFrame(loop);
  };
  LS.music = musicBox('ls', vid);
  loop(); sync();
  exporter({
    go: $('lsGo'), stop: $('lsStop'), prog: $('lsProg'), status: $('lsStatus'),
    lock: on => { $('lsFileL').classList.toggle('dis', on); $('lsFile').disabled = on; LS.music.lock(on); LS.frame.lock(on); if (on) vid.pause(); },
    name: () => (LS.file.name.replace(/\.[^.]+$/, '') || 'lesson') + '-edited',
    build: () => {
      if (!LS.file) { say('העלו קודם סרטון.'); return null; }
      if (LS.music.loading) { say('המוזיקה עוד נטענת, רגע.'); return null; }
      sync();
      // a frozen copy: changing the fields during the export does not change the video
      const S = { open: { ...LS.open }, close: { ...LS.close }, look: { ...LS.look }, mark: { ...LS.mark }, logo: LS.logo };
      return {
        file: LS.file, frame: LS.frame.frame(), size: (fmt => (w, h) => fmt === 'orig' ? srcSize(w, h) : FMTS[fmt])(LS.frame.fmt), music: musicFor(LS.music),
        draw: (c, t, dur, W, H) => lessonDraw(c, t, dur, W, H, S),
        fonts: [`900 70px "${S.look.font}"`, '500 40px Heebo', '900 70px Heebo']
      };
    }
  });
}

/* ---------------- tool: video + grid ---------------- */
const GV = { file: null, src: 'gen', png: null, gridCv: null, W: 1080, H: 1920, music: null, frame: null };
function gvGrid() {
  // Renders the grid once at output size.
  const g = GS();
  if (GV.src === 'png' && GV.png) { [GV.W, GV.H] = srcSize(GV.png.naturalWidth, GV.png.naturalHeight); }
  else if (g) { [GV.W, GV.H] = g.dims(); }
  const cv = document.createElement('canvas'), c = cv.getContext('2d');
  if (GV.src === 'png') { cv.width = GV.W; cv.height = GV.H; if (GV.png) c.drawImage(GV.png, 0, 0, GV.W, GV.H); }
  else if (g) { g.renderDesign(c, g.st.layers, GV.W, GV.H, 1); }
  GV.gridCv = cv;
  return cv;
}
const gvDraw = (c, t, dur, W, H) => { if (GV.gridCv) c.drawImage(GV.gridCv, 0, 0, W, H); };
function gvUI() {
  const vid = $('gvVid'), wrap = $('gvWrap'), cv = $('gvCv');
  const redraw = () => {
    gvGrid(); fitBox(wrap, GV.W, GV.H);
    const c = sizeCanvas(cv, GV.W, GV.H); gvDraw(c, 0, 0, GV.W, GV.H);
    placeVideo(vid, GV.W, GV.H, GV.frame.frame());
    $('gvFrameFmt').hidden = GV.src !== 'gen';
    const f = GS()?.st?.fmt; if (f) [...$('gvFmt').children].forEach(x => x.setAttribute('aria-pressed', x.dataset.v === f));
    $('gvInfo').lastChild.textContent = `\u2066${GV.W}×${GV.H}\u2069` + (GV.src === 'gen' ? ` · \u2066${GS()?.st?.fmt || ''}\u2069` : '');
    $('gvGo').disabled = !GV.file || (GV.src === 'png' && !GV.png);
  };
  GV.redraw = redraw;
  $('gvSrc').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    [...$('gvSrc').children].forEach(x => x.setAttribute('aria-pressed', x === b));
    GV.src = b.dataset.v; $('gvPngBox').hidden = GV.src !== 'png'; $('gvGenBox').hidden = GV.src !== 'gen'; redraw();
  });
  GV.frame = framingBox('gv', {
    wrap, fmt: GS()?.st?.fmt || '9:16',
    formats: Object.keys(FMTS).map(k => [k, k]),
    onChange: what => {
      // the format belongs to the grid: change it in the generator too
      if (what === 'fmt') { const b = document.querySelector(`#fmt button[data-v="${GV.frame.fmt}"]`); if (b) b.click(); }
      redraw();
    }
  });
  { const seg = $('gvFmt'), note = document.createElement('div'); note.id = 'gvFrameFmt'; seg.previousElementSibling.before(note); note.append(seg.previousElementSibling, seg); }
  vid.addEventListener('loadedmetadata', redraw);
  $('gvEdit').onclick = () => window.STUDIO.show('grid');
  $('gvPng').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    if (!isImage(f)) { say('זה לא נראה כמו תמונה.'); return; }
    try { GV.png = await loadImg(await readURL(f)); $('gvPngName').textContent = f.name; redraw(); } catch (err) { say('לא הצלחתי לפתוח את התמונה.'); }
  });
  const setVideo = f => {
    if (!isVideo(f)) { say('זה לא נראה כמו קובץ וידאו.'); return; }
    if (vid.src) URL.revokeObjectURL(vid.src);
    GV.file = f; vid.src = URL.createObjectURL(f); vid.muted = true; vid.hidden = false; $('gvEmpty').hidden = true; $('gvCtl').hidden = false; redraw();
  };
  // simple controls under the preview (the grid covers the video's own controls)
  playerControls('gv', vid);
  GV.setVideo = setVideo;
  vid.addEventListener('error', () => { if (GV.file) { say('הדפדפן לא מצליח לפתוח את הסרטון הזה. נסו קובץ MP4.'); $('gvGo').disabled = true; } });
  $('gvFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) setVideo(f); e.target.value = ''; });
  GV.music = musicBox('gv', vid);
  new ResizeObserver(() => requestAnimationFrame(() => !$('t-gv').hidden && redraw())).observe(wrap.parentElement);
  exporter({
    go: $('gvGo'), stop: $('gvStop'), prog: $('gvProg'), status: $('gvStatus'),
    lock: on => { $('gvFile').disabled = on; GV.music.lock(on); GV.frame.lock(on); if (on) vid.pause(); },
    name: () => (GV.file.name.replace(/\.[^.]+$/, '') || 'video') + '-grid',
    build: () => {
      if (!GV.file) { say('העלו קודם סרטון.'); return null; }
      if (GV.src === 'png' && !GV.png) { say('העלו קודם קובץ גריד.'); return null; }
      if (GV.music.loading) { say('המוזיקה עוד נטענת, רגע.'); return null; }
      const grid = gvGrid(), W = GV.W, H = GV.H; // this canvas is not replaced during the export
      return { file: GV.file, frame: GV.frame.frame(), size: () => [W, H], music: musicFor(GV.music), draw: (c, t, dur, w, h) => c.drawImage(grid, 0, 0, w, h) };
    }
  });
}

/* ---------------- navigation ---------------- */
const HERO = {
  grid: ['מחולל <span>גרידים</span>', 'מסגרת ממותגת לסרטון בדקה: בוחרים תבנית, מעלים לוגו, גוררים, ומורידים PNG שקוף.'],
  lesson: ['סרטון <span>שיעור</span>', 'מעלים סרטון, מוסיפים כותרת פתיחה וסיום ולוגו לאורך כל הסרטון, ומורידים MP4 מוכן.'],
  gv: ['סרטון <span>+ גריד</span>', 'מחברים סרטון לגריד: מהמחולל או מקובץ PNG שלכם, ומורידים סרטון אחד מוכן לרשתות.'],
  music: ['מוזיקה <span>וכלים</span>', 'איפה מוצאים מוזיקה לסרטונים, ועוד כלים חינמיים שיעזרו לכם בעריכה.']
};
function show(tool) {
  if (busy && tool !== window.STUDIO.cur) say('הייצוא ממשיך לרוץ ברקע.');
  window.STUDIO.cur = tool;
  // a video left playing in a hidden tool would keep making sound
  if (tool !== 'lesson') $('lsVid').pause();
  if (tool !== 'gv') $('gvVid').pause();
  ['grid', 'lesson', 'gv', 'music'].forEach(t => { $('t-' + t).hidden = t !== tool; });
  [...$('tools').children].forEach(b => b.setAttribute('aria-selected', b.dataset.t === tool));
  $('heroH').innerHTML = HERO[tool][0]; $('heroP').textContent = HERO[tool][1];
  $('png').hidden = tool !== 'grid';
  if (tool === 'gv') GV.redraw && GV.redraw();
  if (tool === 'grid') GS()?.req?.();
  try { history.replaceState(null, '', '#' + tool); } catch (e) { }
}
window.STUDIO = {
  show, cur: 'grid',
  openGridVideo(file) { show('gv'); [...$('gvSrc').children].forEach(x => x.setAttribute('aria-pressed', x.dataset.v === 'gen')); GV.src = 'gen'; $('gvPngBox').hidden = true; $('gvGenBox').hidden = false; if (file) GV.setVideo(file); else GV.redraw(); }
};
$('tools').addEventListener('click', e => { const b = e.target.closest('button'); if (b) show(b.dataset.t); });
function start() {
  lessonUI(); gvUI();
  const h = (location.hash || '').slice(1);
  show(['grid', 'lesson', 'gv', 'music'].includes(h) ? h : 'grid');
}
if (window.GS && window.GS.st) start(); else addEventListener('gs-ready', start, { once: true });
