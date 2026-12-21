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

/* ---------------- the engine ---------------- */
// draw(ctx, t, dur, W, H) paints the overlay for time t (seconds) on top of the already-drawn video frame.
// size(srcW, srcH) returns [W, H] of the output. fit: 'fill' | 'cover' | 'contain'.
async function fastOK() {
  return typeof VideoEncoder === 'function' && typeof VideoDecoder === 'function' && typeof OffscreenCanvas === 'function';
}

async function renderFast({ file, size, fit, draw, onProgress, signal }) {
  const MB = await loadMB();
  const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw Object.assign(new Error('בקובץ הזה אין וידאו.'), { final: true });
    if (!(await vt.canDecode())) throw new Error('decode');
    const dur = await input.computeDuration();
    const [W, H] = size(vt.displayWidth, vt.displayHeight);
    const codec = await MB.getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: W, height: H });
    if (!codec) throw new Error('encode');
    const at = await input.getPrimaryAudioTrack();
    const aac = at ? await MB.canEncodeAudio('aac') : false;
    const output = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new MB.BufferTarget() });
    const cv = new OffscreenCanvas(W, H), c = cv.getContext('2d');
    const conv = await MB.Conversion.init({
      input, output, tracks: 'primary', showWarnings: false,
      video: {
        width: W, height: H, fit, codec, quality: MB.QUALITY_HIGH, forceTranscode: true,
        processedWidth: W, processedHeight: H,
        process: s => {
          c.setTransform(1, 0, 0, 1, 0, 0);
          c.globalAlpha = 1;
          c.fillStyle = '#000'; c.fillRect(0, 0, W, H);
          s.draw(c, 0, 0, W, H);
          draw(c, s.timestamp, dur, W, H);
          return new MB.VideoSample(cv, { timestamp: s.timestamp, duration: s.duration });
        }
      },
      audio: aac ? { codec: 'aac' } : {}
    });
    if (!conv.isValid) throw new Error('invalid');
    conv.onProgress = p => onProgress(p);
    const stop = () => conv.cancel();
    signal.addEventListener('abort', stop, { once: true });
    try { await conv.execute(); } finally { signal.removeEventListener('abort', stop); }
    if (signal.aborted) throw Object.assign(new Error('בוטל'), { canceled: true });
    return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), ext: 'mp4', W, H, dur, audio: !!at };
  } catch (e) {
    if (signal.aborted || (e && e.name === 'ConversionCanceledError')) throw Object.assign(new Error('בוטל'), { canceled: true });
    throw e;
  } finally {
    try { input.dispose(); } catch (e) { }
  }
}

// Fallback: play the video (silently: the sound only goes into the recording) and record the canvas.
async function renderRealtime({ file, size, fit, draw, onProgress, signal }) {
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) throw Object.assign(new Error('הדפדפן הזה לא יכול לייצא וידאו. נסו כרום או אדג׳ במחשב.'), { final: true });
  const v = document.createElement('video');
  const url = URL.createObjectURL(file);
  v.src = url; v.playsInline = true; v.muted = true; v.preload = 'auto';
  await new Promise((ok, no) => { v.onloadedmetadata = ok; v.onerror = () => no(Object.assign(new Error('לא הצלחתי לפתוח את הסרטון.'), { final: true })); });
  const [W, H] = size(v.videoWidth, v.videoHeight), dur = v.duration;
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const c = out.getContext('2d');
  const tracks = [...out.captureStream(30).getVideoTracks()];
  let actx = null;
  try {
    actx = new AudioContext();
    const src = actx.createMediaElementSource(v), dest = actx.createMediaStreamDestination();
    src.connect(dest); // not connected to the speakers: nothing is heard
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
    if (fit === 'fill') c.drawImage(v, 0, 0, W, H);
    else { const k = fit === 'cover' ? Math.max(W / vw, H / vh) : Math.min(W / vw, H / vh); c.drawImage(v, (W - vw * k) / 2, (H - vh * k) / 2, vw * k, vh * k); }
    draw(c, v.currentTime, dur, W, H);
    onProgress(clamp(v.currentTime / dur));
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
    loop();
    await new Promise((ok, no) => {
      v.addEventListener('ended', ok, { once: true });
      v.addEventListener('error', () => no(new Error('הסרטון נעצר באמצע.')), { once: true });
      signal.addEventListener('abort', ok, { once: true });
    });
    frame();
  } finally {
    on = false; clearInterval(tick); v.pause();
    await new Promise(r => { rec.onstop = r; rec.state !== 'inactive' ? rec.stop() : r(); });
    try { actx && actx.close(); } catch (e) { }
    URL.revokeObjectURL(url); v.removeAttribute('src'); v.load();
  }
  if (signal.aborted) throw Object.assign(new Error('בוטל'), { canceled: true });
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
window.STUDIO_ENGINE = { renderVideo, renderFast, renderRealtime };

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
    const t0 = performance.now();
    let mode = 'fast';
    status.textContent = 'מכין…';
    try {
      await document.fonts.ready;
      const r = await renderVideo({
        ...o, signal: ac.signal,
        onMode: m => { mode = m; },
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

/* ---------------- tool: lesson video ---------------- */
const LS = {
  file: null, W: 1080, H: 1920, logo: null,
  open: { on: true, title: 'שם השיעור', sub: 'שם המרצה · שם המוסד', secs: 4 },
  close: { on: true, title: 'תודה שצפיתם!', sub: 'נתראה בשיעור הבא', secs: 4 },
  look: { style: 'card', scheme: 'light', font: 'Heebo' },
  mark: { on: true, corner: 'tr', size: .16, op: .9 }
};
function lessonDraw(c, t, dur, W, H) {
  const f = .5, o = LS.open, z = LS.close;
  if (o.on) { const a = Math.min(t / f, (o.secs - t) / f, 1); if (t <= o.secs) drawTitle(c, W, H, { ...LS.look, title: o.title, sub: o.sub }, a); }
  if (z.on && dur > 0) { const s = Math.max(o.on ? Math.min(o.secs, dur / 2) : 0, dur - z.secs); const a = Math.min((t - s) / f, (dur - t) / f + .15, 1); if (t >= s) drawTitle(c, W, H, { ...LS.look, title: z.title, sub: z.sub }, a); }
  drawLogo(c, W, H, LS.logo, LS.mark); // last, so the logo stays visible over the titles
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
    LS.file = f; vid.src = URL.createObjectURL(f); vid.muted = true;
    $('lsEmpty').hidden = true; $('lsInfo').lastChild.textContent = f.name;
    $('lsGo').disabled = true;
  };
  vid.addEventListener('loadedmetadata', () => {
    [LS.W, LS.H] = srcSize(vid.videoWidth, vid.videoHeight);
    fitBox(wrap, LS.W, LS.H); $('lsGo').disabled = false;
    $('lsInfo').lastChild.textContent = `${fmtTime(vid.duration)} · ${LS.W}×${LS.H}`;
  });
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
  new ResizeObserver(() => LS.file && fitBox(wrap, LS.W, LS.H)).observe(wrap.parentElement);
  const loop = () => {
    if (!$('t-lesson').hidden && LS.file) { const c = sizeCanvas(cv, LS.W, LS.H); lessonDraw(c, vid.currentTime || 0, vid.duration || 0, LS.W, LS.H); }
    requestAnimationFrame(loop);
  };
  loop(); sync();
  exporter({
    go: $('lsGo'), stop: $('lsStop'), prog: $('lsProg'), status: $('lsStatus'),
    lock: on => { $('lsFileL').classList.toggle('dis', on); $('lsFile').disabled = on; if (on) vid.pause(); },
    name: () => (LS.file.name.replace(/\.[^.]+$/, '') || 'lesson') + '-edited',
    build: () => { if (!LS.file) { say('העלו קודם סרטון.'); return null; } sync(); return { file: LS.file, fit: 'fill', size: (w, h) => srcSize(w, h), draw: lessonDraw }; }
  });
}

/* ---------------- tool: video + grid ---------------- */
const GV = { file: null, src: 'gen', png: null, gridCv: null, W: 1080, H: 1920 };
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
    vid.style.objectFit = $('gvFit').value;
    $('gvInfo').lastChild.textContent = `${GV.W}×${GV.H}` + (GV.src === 'gen' ? ` · ${GS()?.st?.fmt || ''}` : '');
    $('gvGo').disabled = !GV.file || (GV.src === 'png' && !GV.png);
  };
  GV.redraw = redraw;
  $('gvSrc').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    [...$('gvSrc').children].forEach(x => x.setAttribute('aria-pressed', x === b));
    GV.src = b.dataset.v; $('gvPngBox').hidden = GV.src !== 'png'; $('gvGenBox').hidden = GV.src !== 'gen'; redraw();
  });
  $('gvFit').addEventListener('change', redraw);
  $('gvEdit').onclick = () => window.STUDIO.show('grid');
  $('gvPng').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    if (!isImage(f)) { say('זה לא נראה כמו תמונה.'); return; }
    try { GV.png = await loadImg(await readURL(f)); $('gvPngName').textContent = f.name; redraw(); } catch (err) { say('לא הצלחתי לפתוח את התמונה.'); }
  });
  const setVideo = f => {
    if (!isVideo(f)) { say('זה לא נראה כמו קובץ וידאו.'); return; }
    GV.file = f; vid.src = URL.createObjectURL(f); vid.muted = true; vid.hidden = false; $('gvEmpty').hidden = true; $('gvCtl').hidden = false; redraw();
  };
  // simple controls under the preview (the grid covers the video's own controls)
  $('gvPlay').onclick = () => { if (!GV.file) return; vid.paused ? vid.play().catch(() => { }) : vid.pause(); };
  vid.addEventListener('play', () => $('gvPlay').textContent = '⏸ עצירה');
  vid.addEventListener('pause', () => $('gvPlay').textContent = '▶ ניגון');
  vid.addEventListener('timeupdate', () => { if (vid.duration) $('gvSeek').value = Math.round(vid.currentTime / vid.duration * 1000); });
  $('gvSeek').addEventListener('input', e => { if (vid.duration) vid.currentTime = e.target.value / 1000 * vid.duration; });
  GV.setVideo = setVideo;
  vid.addEventListener('error', () => { if (GV.file) { say('הדפדפן לא מצליח לפתוח את הסרטון הזה. נסו קובץ MP4.'); $('gvGo').disabled = true; } });
  $('gvFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) setVideo(f); e.target.value = ''; });
  new ResizeObserver(() => !$('t-gv').hidden && redraw()).observe(wrap.parentElement);
  exporter({
    go: $('gvGo'), stop: $('gvStop'), prog: $('gvProg'), status: $('gvStatus'),
    lock: on => { $('gvFile').disabled = on; if (on) vid.pause(); },
    name: () => (GV.file.name.replace(/\.[^.]+$/, '') || 'video') + '-grid',
    build: () => {
      if (!GV.file) { say('העלו קודם סרטון.'); return null; }
      if (GV.src === 'png' && !GV.png) { say('העלו קודם קובץ גריד.'); return null; }
      gvGrid(); const W = GV.W, H = GV.H;
      return { file: GV.file, fit: $('gvFit').value, size: () => [W, H], draw: gvDraw };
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
