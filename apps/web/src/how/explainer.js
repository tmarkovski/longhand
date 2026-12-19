/**
 * The "how it works" page: an animated walk through the Graves model, from
 * recorded pen points to rows of offsets, through the network, and back out
 * as ink. Every figure is live: the page runs the same Cell the studio's
 * worker runs (on the main thread, instrumented so it can show attention,
 * mixture parameters and LSTM activations step by step), on the shipped
 * weights and the 13 recorded style lines in samples.json.
 *
 * Plain JS on purpose: it is canvas drawing over arrays, and the markup it
 * drives lives in explainer.html. mountExplainer() fills `root` with that
 * markup and returns a cleanup that stops every loop, observer and job, so
 * a remount (route change, StrictMode) starts from fresh DOM.
 */
import { Cell, MAX_CHARS, Rng, parseModelAssets } from "@longhand/ink-graves";
import { offsetsToLine } from "@longhand/ink-core";
import { lineToSvg, polishLine } from "@longhand/ink-render";

export function mountExplainer(root, { markup, modelUrl, samplesUrl }) {
root.innerHTML = markup;
const $ = (id) => root.querySelector('#' + id);
let dead = false, rafId = 0;
const live = () => !dead;
const cleanups = [];
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (v, d = 2) => (v < 0 ? '−' : '') + Math.abs(v).toFixed(d);
const STALE = Symbol('stale');
const tick = () => new Promise((r) => setTimeout(r, 0));
const MAXC = MAX_CHARS;
const M = 20;

/* ---------------- colours (canvas needs resolved values) ---------------- */
// The probe lives inside root because root is the .how element that defines
// these properties; anywhere else they resolve to the inherited text colour.
const C = {};
const SANS = '12px "Geist Variable", sans-serif';
const MONO = '12px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const probe = document.createElement('i');
probe.style.display = 'none';
root.append(probe);
const redraws = [];
function readColors() {
  for (const k of ['ink', 'mute', 'pen', 'red', 'line', 'soft']) {
    probe.style.color = `var(--${k})`;
    C[k] = getComputedStyle(probe).color;
  }
  // Pixel work (the activation grids, the training glow) needs channels.
  C.rgb = { soft: toRgb(C.soft), red: toRgb(C.red), pen: toRgb(C.pen) };
  for (const f of redraws) f();
}

/* ---------------- canvas helpers ---------------- */
function prep(cv, h) {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = cv.clientWidth || 600;
  h = Math.round(h);
  if (cv._w !== w || cv._h !== h || cv._d !== dpr) {
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); cv.style.height = h + 'px';
    cv._w = w; cv._h = h; cv._d = dpr;
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  return { ctx, w, h };
}
// y-up model coordinates to screen
function fit(pts, w, h, pad, maxS = Infinity) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (!isFinite(x0)) { x0 = y0 = 0; x1 = y1 = 1; }
  const s = Math.min((w - 2 * pad) / Math.max(x1 - x0, 1e-6), (h - 2 * pad) / Math.max(y1 - y0, 1e-6), maxS);
  const ox = (w - (x1 - x0) * s) / 2 - x0 * s;
  const oy = (h + (y1 - y0) * s) / 2 + y0 * s;
  return { s, X: (x) => ox + x * s, Y: (y) => oy - y * s };
}
function bounds(pts) { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return { x0, x1, y0, y1 }; }
// canvas height that fits the ink's own aspect ratio
function autoH(pts, w, pad, lo, hi) { const b = bounds(pts); return Math.max(lo, Math.min(hi, ((w - 2 * pad) * (b.y1 - b.y0)) / Math.max(b.x1 - b.x0, 1e-6) + 2 * pad)); }
// fixed height, ink fills it; x pans to keep focusX in view (for long recorded lines)
function cam(b, w, h, pad, focusX) {
  const s = (h - 2 * pad) / Math.max(b.y1 - b.y0, 1e-6), lw = (b.x1 - b.x0) * s;
  let ox = (w - lw) / 2 - b.x0 * s;
  if (lw > w - 2 * pad) ox = Math.min(pad - b.x0 * s, Math.max(w - pad - b.x1 * s, w * 0.62 - focusX * s));
  const oy = h - pad + b.y0 * s;
  return { s, X: (x) => ox + x * s, Y: (y) => oy - y * s };
}
function prefixMax(xs) { let m = -Infinity; return xs.map((x) => (m = Math.max(m, x))); }
function dot(ctx, x, y, r) { ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 7); }
function ellipse(ctx, T, cx, cy, sx, sy, rho, k) {
  const a = sx * sx, c = sy * sy, b = -rho * sx * sy;
  const hh = (a - c) / 2, r = Math.sqrt(hh * hh + b * b);
  const l1 = (a + c) / 2 + r, l2 = Math.max((a + c) / 2 - r, 1e-12);
  ctx.ellipse(T.X(cx), T.Y(cy), Math.max(1.2, Math.sqrt(l1) * k * T.s), Math.max(1.2, Math.sqrt(l2) * k * T.s), 0.5 * Math.atan2(2 * b, a - c), 0, 2 * Math.PI);
}

/* ---------------- mixture math (mirrors Cell.mdnParse) ---------------- */
function parseRaw(raw, bias, snap = true) {
  const q = { pi: new Float64Array(M), mx: new Float64Array(M), my: new Float64Array(M), sx: new Float64Array(M), sy: new Float64Array(M), rho: new Float64Array(M), eos: 0 };
  let mx = -Infinity;
  for (let m = 0; m < M; m++) { q.pi[m] = raw[m] * (1 + bias); if (q.pi[m] > mx) mx = q.pi[m]; }
  let tot = 0;
  for (let m = 0; m < M; m++) { q.pi[m] = Math.exp(q.pi[m] - mx); tot += q.pi[m]; }
  for (let m = 0; m < M; m++) {
    const p = q.pi[m] / tot;
    q.pi[m] = snap && p < 0.01 ? 0 : p;
    q.sx[m] = Math.max(Math.exp(raw[M + m] - bias), 1e-4);
    q.sy[m] = Math.max(Math.exp(raw[2 * M + m] - bias), 1e-4);
    q.rho[m] = Math.min(Math.max(Math.tanh(raw[3 * M + m]), 1e-8 - 1), 1 - 1e-8);
    q.mx[m] = raw[4 * M + m]; q.my[m] = raw[5 * M + m];
  }
  const e = Math.min(Math.max(1 / (1 + Math.exp(-raw[6 * M])), 1e-8), 1 - 1e-8);
  q.eos = snap && e < 0.01 ? 0 : e;
  return q;
}
function nll(q, tg) {
  let d = 0;
  for (let k = 0; k < M; k++) {
    if (q.pi[k] <= 0) continue;
    const sx = q.sx[k], sy = q.sy[k], r = q.rho[k], om = 1 - r * r;
    const zx = (tg[0] - q.mx[k]) / sx, zy = (tg[1] - q.my[k]) / sy;
    d += q.pi[k] * Math.exp(-(zx * zx + zy * zy - 2 * r * zx * zy) / (2 * om)) / (2 * Math.PI * sx * sy * Math.sqrt(om));
  }
  const e = Math.min(Math.max(q.eos, 1e-8), 1 - 1e-8);
  return -Math.log(Math.max(d, 1e-30)) - Math.log(tg[2] === 1 ? e : 1 - e);
}
function gauss() { let u = 0; while (!u) u = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random()); }
function sampleMix(q) {
  let t = Math.random() * q.pi.reduce((a, b) => a + b, 0), k = 0;
  for (; k < M - 1; k++) { t -= q.pi[k]; if (t < 0) break; }
  const z1 = gauss(), z2 = gauss(), r = q.rho[k];
  return [q.mx[k] + q.sx[k] * z1, q.my[k] + q.sy[k] * (r * z1 + Math.sqrt(1 - r * r) * z2)];
}

/* ---------------- the model, instrumented ---------------- */
let A = null, cell = null, idx = null, SAMPLES = [];
function encode(s) {
  const chars = new Int32Array(MAXC);
  for (let i = 0; i < s.length; i++) chars[i] = idx.get(s[i]) ?? 0;
  return { chars, len: s.length + 1 };
}
const tidy = (s) => [...s].filter((c) => idx.has(c) && c !== '\x00').join('').replace(/\s+/g, ' ').trim();
const ORDER = ['h1', 'c1', 'h2', 'c2', 'h3', 'c3', 'kappa', 'w'];
function restore(st, d) { let o = 0; for (const k of ORDER) { st[k].set(d.subarray(o, o + st[k].length)); o += st[k].length; } }
function cloneState(st) { const out = {}; for (const k in st) out[k] = st[k].slice(); return out; }
function argmax(a, n = a.length) { let b = 0; for (let i = 1; i < n; i++) if (a[i] > a[b]) b = i; return b; }
function snap(st, len, keepH) {
  const a = cell.attRaw;
  const r = { phi: st.phi.slice(0, Math.min(MAXC, len + 1)), am: argmax(st.phi), kappa: st.kappa.slice(), alpha: a.slice(0, 10), beta: a.slice(10, 20), raw: cell.gmmRaw.slice() };
  if (keepH) { r.h1 = st.h1.slice(); r.h2 = st.h2.slice(); r.h3 = st.h3.slice(); r.w = st.w.slice(); }
  return r;
}
function finish(run) {
  let mx = 1e-6;
  for (const r of run.recs) for (let u = 0; u < r.phi.length; u++) if (r.phi[u] > mx) mx = r.phi[u];
  run.phiMax = mx;
  run.done = true;
  return run;
}
// The write loop of GravesWriter.step, recording everything on the way.
async function writeLoop(run, st, rng, last, maxSteps, start, alive, keepH) {
  let ax = start[0], ay = start[1];
  const scratch = cell.newMdnParams();
  for (let t = 0; t < maxSteps; t++) {
    const x = last;
    cell.step(st, x[0], x[1], x[2], run.enc.chars, run.enc.len);
    cell.mdnParse(st.h3, run.bias, scratch);
    const r = snap(st, run.enc.len, keepH);
    const out = cell.mdnSample(scratch, rng);
    Object.assign(r, { x, out, ax, ay, nx: ax + out[0], ny: ay + out[1], ne: out[2], from: t > 0, link: t > 0 && x[2] === 0 });
    run.recs.push(r);
    ax = r.nx; ay = r.ny; last = out;
    if (r.am >= run.enc.len || (r.am >= run.enc.len - 1 && out[2] === 1)) break;
    if (t % 20 === 19) { await tick(); if (!alive()) throw STALE; }
  }
  return finish(run);
}
async function heroRun(o, alive, onStep) {
  const st = cell.initialState();
  const rng = new Rng(o.seed);
  let full = o.text, primerLen = 0, last = [0, 0, 1];
  if (o.style !== null) {
    const info = A.styles.find((s) => s.id === o.style);
    full = info.primer + ' ' + o.text; primerLen = info.primer.length + 1;
    restore(st, A.tensors.get(info.primed).data);
  }
  const run = { text: full, primerLen, enc: encode(full), recs: [], bias: o.bias, opts: o };
  if (o.style !== null) last = cell.mdnSample(cell.mdnParse(st.h3, o.bias, cell.newMdnParams()), rng);
  const timer = setInterval(() => onStep && onStep(run.recs.length), 120);
  try { return await writeLoop(run, st, rng, last, 40 * Math.max(o.text.length, 4), [0, 0], alive, true); }
  finally { clearInterval(timer); }
}
// Teacher-forced pass over a recorded line: a training forward pass, and the style bake.
async function forcedRun(sample, alive) {
  const st = cell.initialState();
  const run = { text: sample.text, primerLen: 0, enc: encode(sample.text), recs: [], bias: 0, sample };
  const rows = sample.rows;
  let ax = 0, ay = 0, total = 0, count = 0;
  for (let t = 0; t < rows.length; t++) {
    const x = rows[t];
    ax += x[0]; ay += x[1];
    cell.step(st, x[0], x[1], x[2], run.enc.chars, run.enc.len);
    cell.mdnParse(st.h3, 0, cell.newMdnParams());
    const r = snap(st, run.enc.len, false);
    Object.assign(r, { x, ax, ay, from: true, link: x[2] === 0 && t > 0, nx: null });
    const tg = rows[t + 1];
    if (tg) { r.nx = ax + tg[0]; r.ny = ay + tg[1]; r.ne = tg[2]; r.nll = nll(parseRaw(r.raw, 0, false), tg); total += r.nll; count++; }
    run.recs.push(r);
    if (t % 20 === 19) { await tick(); if (!alive()) throw STALE; }
  }
  run.meanNll = total / count;
  run.state = cloneState(st);
  const baked = A.tensors.get('primed_' + sample.id).data;
  let o = 0, diff = 0;
  for (const k of ORDER) for (let i = 0; i < st[k].length; i++, o++) diff = Math.max(diff, Math.abs(st[k][i] - baked[o]));
  run.diff = diff;
  return finish(run);
}
async function continueRun(fr, text, bias, seed, alive) {
  const st = cloneState(fr.state);
  const rng = new Rng(seed);
  const full = fr.sample.text + ' ' + text;
  const run = { text: full, primerLen: fr.sample.text.length + 1, enc: encode(full), recs: [], bias };
  const h = cell.mdnSample(cell.mdnParse(st.h3, bias, cell.newMdnParams()), rng);
  const end = fr.recs[fr.recs.length - 1];
  return writeLoop(run, st, rng, h, 40 * Math.max(text.length, 4), [end.ax + h[0], end.ay + h[1]], alive, false);
}
async function simpleRun(text, bias, seed, alive) {
  const st = cell.initialState();
  const run = { text, primerLen: 0, enc: encode(text), recs: [], bias };
  return writeLoop(run, st, new Rng(seed), [0, 0, 1], 40 * Math.max(text.length, 4), [0, 0], alive, false);
}

/* ---------------- shared drawing ---------------- */
function runPts(run) { const p = []; for (const r of run.recs) { if (r.from) p.push([r.ax, r.ay]); if (r.nx != null) p.push([r.nx, r.ny]); } return p; }
function drawInk(ctx, T, run, upto, o = {}) {
  const recs = run.recs, n = Math.min(upto, recs.length - 1);
  if (o.lifts !== false) {
    ctx.save(); ctx.setLineDash([2, 5]); ctx.strokeStyle = C.mute; ctx.globalAlpha = 0.55; ctx.lineWidth = 1; ctx.beginPath();
    for (let i = 0; i <= n; i++) { const r = recs[i]; if (r.from && !r.link && r.nx != null) { ctx.moveTo(T.X(r.ax), T.Y(r.ay)); ctx.lineTo(T.X(r.nx), T.Y(r.ny)); } }
    ctx.stroke(); ctx.restore();
  }
  ctx.strokeStyle = o.color || C.pen; ctx.lineWidth = o.width || 2.2; ctx.globalAlpha = o.alpha ?? 1;
  ctx.beginPath();
  let open = false;
  for (let i = 0; i <= n; i++) {
    const r = recs[i];
    if (r.nx == null || !r.link) { open = false; continue; }
    if (!open) { ctx.moveTo(T.X(r.ax), T.Y(r.ay)); open = true; }
    ctx.lineTo(T.X(r.nx), T.Y(r.ny));
  }
  ctx.stroke();
  if (o.dots) {
    ctx.fillStyle = o.dotColor || o.color || C.pen; ctx.globalAlpha = o.dotAlpha ?? 0.55; ctx.beginPath();
    for (let i = 0; i <= n; i++) { const r = recs[i]; if (i === 0 && r.from) dot(ctx, T.X(r.ax), T.Y(r.ay), o.dots); if (r.nx != null) dot(ctx, T.X(r.nx), T.Y(r.ny), o.dots); }
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}
function drawCloud(ctx, T, r, q, strong = 1) {
  ctx.fillStyle = C.red; ctx.strokeStyle = C.red;
  for (let k = 0; k < M; k++) {
    if (q.pi[k] <= 0) continue;
    const cx = r.ax + q.mx[k], cy = r.ay + q.my[k];
    ctx.globalAlpha = Math.min(0.5, 0.05 + q.pi[k] * 0.5) * strong;
    ctx.beginPath(); ellipse(ctx, T, cx, cy, q.sx[k], q.sy[k], q.rho[k], 2); ctx.fill();
    ctx.globalAlpha = Math.min(0.9, 0.2 + q.pi[k]) * strong; ctx.lineWidth = 1;
    ctx.beginPath(); ellipse(ctx, T, cx, cy, q.sx[k], q.sy[k], q.rho[k], 1); ctx.stroke();
  }
  ctx.globalAlpha = 1;
}
function nib(ctx, T, r, nextColor) {
  ctx.fillStyle = C.ink; ctx.beginPath(); dot(ctx, T.X(r.ax), T.Y(r.ay), 3.2); ctx.fill();
  if (r.nx == null) return;
  ctx.strokeStyle = nextColor || C.red; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(T.X(r.ax), T.Y(r.ay)); ctx.lineTo(T.X(r.nx), T.Y(r.ny)); ctx.stroke();
  ctx.fillStyle = nextColor || C.red; ctx.beginPath(); dot(ctx, T.X(r.nx), T.Y(r.ny), 3.6); ctx.fill();
}

/* ---------------- attention strip ---------------- */
function makeStrip(el) {
  let built = null, cells = [], u0 = 0;
  return (run, r) => {
    if (built !== run) {
      built = run;
      u0 = Math.max(0, run.primerLen - 3);
      const chars = [...run.text];
      let html = u0 > 0 ? '<span class="ch more">…</span>' : '';
      for (let u = u0; u <= chars.length; u++) {
        const c = u === chars.length ? 'end' : chars[u] === ' ' ? ' ' : chars[u];
        html += `<span class="ch${u < run.primerLen ? ' pr' : ''}${u === chars.length ? ' end' : ''}"><b></b><i>${esc(c)}</i></span>`;
      }
      el.innerHTML = html;
      cells = [...el.querySelectorAll('.ch:not(.more)')];
    }
    if (!r) return;
    const peak = Math.max(1e-6, r.phi[argmax(r.phi)]);
    cells.forEach((c, i) => {
      const u = i + u0;
      const v = u < r.phi.length ? r.phi[u] : 0;
      c.firstChild.style.height = Math.min(100, (100 * v) / peak) + '%';
      c.classList.toggle('on', u === r.am);
    });
    const on = cells[r.am - u0];
    if (on && el.scrollWidth > el.clientWidth) {
      const x = on.offsetLeft - el.clientWidth / 2;
      if (Math.abs(el.scrollLeft - x) > 40) el.scrollLeft = x;
    }
  };
}

/* ---------------- players ---------------- */
const players = [];
const chevron = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
// Range inputs paint their filled part from --p (see explainer.css).
const fillRange = (el) => el.style.setProperty('--p', `${(100 * (el.value - el.min)) / (el.max - el.min || 1)}%`);
function player(id, o) {
  const host = root.querySelector(`[data-p="${id}"]`);
  host.insertAdjacentHTML('afterbegin', `<button class="pill play" id="${id}-play" type="button">pause</button><button class="pill icon" id="${id}-prev" type="button" aria-label="previous step">${chevron('m15 18-6-6 6-6')}</button><button class="pill icon" id="${id}-next" type="button" aria-label="next step">${chevron('m9 18 6-6-6-6')}</button><input type="range" id="${id}-range" min="0" max="0" value="0" aria-label="step"><span class="count" id="${id}-t"></span>`);
  const p = Object.assign({ t: 0, playing: !reduce, visible: false, wait: 0, drawn: -1, hold: 2, rate: () => 40, ready: () => true }, o);
  const btn = $(id + '-play'), rng = $(id + '-range'), lab = $(id + '-t');
  const label = () => { btn.textContent = p.playing ? 'pause' : 'play'; };
  p.show = () => {
    const n = p.len();
    rng.max = Math.max(0, n - 1); rng.value = Math.floor(p.t); fillRange(rng);
    lab.textContent = n ? `step ${Math.floor(p.t) + 1} of ${n}` : '';
  };
  p.redraw = () => { const n = p.len(); if (n) { p.t = Math.min(p.t, n - 1); p.draw(Math.floor(p.t)); } p.show(); };
  p.reset = () => { p.t = reduce ? Math.max(0, p.len() - 1) : 0; p.wait = 0; p.drawn = -1; p.redraw(); };
  p.go = (t) => { p.playing = false; p.wait = 0; p.t = Math.max(0, Math.min(p.len() - 1, t)); label(); p.redraw(); };
  p.setPlaying = (b) => { p.playing = b; label(); };
  btn.onclick = () => { p.playing = !p.playing; if (p.playing && p.t >= p.len() - 1) p.t = 0; p.wait = 0; label(); };
  rng.oninput = () => p.go(+rng.value);
  $(id + '-prev').onclick = () => p.go(Math.floor(p.t) - 1);
  $(id + '-next').onclick = () => p.go(Math.floor(p.t) + 1);
  label();
  const io = new IntersectionObserver((es) => { p.visible = es[0].isIntersecting; });
  io.observe(o.el);
  cleanups.push(() => io.disconnect());
  players.push(p);
  return p;
}
let lastNow = performance.now();
function frame(now) {
  const dt = Math.min(0.1, (now - lastNow) / 1000);
  lastNow = now;
  for (const p of players) {
    if (!p.visible) continue;
    const n = p.len();
    if (!n) continue;
    if (p.playing) {
      if (p.wait > 0) { p.wait -= dt; if (p.wait <= 0) p.t = 0; }
      else {
        p.t += dt * p.rate();
        if (p.t >= n - 1) { p.t = n - 1; if (p.ready()) p.wait = p.hold; }
      }
    }
    const i = Math.floor(p.t);
    if (i !== p.drawn) { p.draw(i); p.drawn = i; p.show(); }
  }
  if (!dead) rafId = requestAnimationFrame(frame);
}

/* ================= hero ================= */
let HERO = null, heroVer = 0;
const heroStrip = makeStrip($('hstrip'));
const heroNums = $('hread').querySelectorAll('dd'); // reading, lift chance, last move, next move
const hp = player('hp', {
  el: $('hc'), len: () => (HERO ? HERO.recs.length : 0), rate: () => +$('hspeed').value, ready: () => HERO && HERO.done, hold: 2.5,
  draw: (t) => drawHero(t),
});
function heroH(w) { const pad = Math.max(18, w * 0.03); return HERO && HERO.recs.length ? autoH(runPts(HERO), w, pad, 160, 380) : 220; }
function drawHero(t) {
  const cv = $('hc');
  const { ctx, w, h } = prep(cv, heroH(cv.clientWidth));
  if (!HERO || !HERO.recs.length) return;
  if (!HERO.T || HERO.T.w !== w) { HERO.T = fit(runPts(HERO), w, h, Math.max(18, w * 0.03)); HERO.T.w = w; }
  const T = HERO.T, r = HERO.recs[t];
  drawInk(ctx, T, HERO, t - 1, { dots: 1.6, width: 2.4 });
  drawCloud(ctx, T, r, parseRaw(r.raw, HERO.bias));
  nib(ctx, T, r);
  heroStrip(HERO, r);
  const ch = HERO.text[r.am] ?? 'end';
  const q = parseRaw(r.raw, HERO.bias);
  const move = ([x, y]) => `${num(x)}, ${num(y).padStart(5)}`;
  [ch === ' ' ? 'a space' : ch === 'end' ? 'the end' : `“${ch}”`, `${(q.eos * 100).toFixed(0)}%`, move(r.x), move(r.out)]
    .forEach((v, i) => { heroNums[i].textContent = v; });
}
function heroOpts() {
  const v = $('hstyle').value;
  return { text: tidy($('htext').value) || 'hello there', style: v === '' ? null : +v, bias: +$('hbias').value, seed: Math.max(0, Math.floor(+$('hseed').value || 0)) };
}
let chain = Promise.resolve();
const queue = (fn) => { chain = chain.then(() => (dead ? undefined : fn())).catch((e) => { if (e !== STALE) console.error(e); }); return chain; };
function startHero() {
  if (!cell) return;
  const v = ++heroVer, o = heroOpts();
  $('hstatus').textContent = 'running the model…';
  queue(async () => {
    if (v !== heroVer) return;
    const run = await heroRun(o, () => live() && v === heroVer, (n) => { if (v === heroVer) $('hstatus').textContent = `running the model: step ${n}`; });
    if (v !== heroVer) return;
    HERO = run; $('hstatus').textContent = '';
    hp.setPlaying(!reduce); hp.reset();
    np.reset(); s4.reset(); s5Pick('mid'); drawS9();
  });
  queueS8();
}
$('hform').addEventListener('submit', (e) => { e.preventDefault(); startHero(); });
fillRange($('hbias')); fillRange($('s5bias'));
$('hbias').addEventListener('input', () => { fillRange($('hbias')); $('hbiasv').textContent = (+$('hbias').value).toFixed(2); });
$('hstyle').addEventListener('change', startHero);

/* ================= 1. recording ================= */
let S1 = null;
const s1 = player('s1', { el: $('s1c'), len: () => (S1 ? S1.rows.length : 0), rate: () => 40, draw: (t) => drawS1(t) });
function setS1(id) {
  const smp = SAMPLES[id];
  let x = 0, y = 0;
  const pts = smp.rows.map((r) => [(x += r[0]), (y += r[1])]);
  S1 = { smp, rows: smp.rows, pts, b: bounds(pts), fx: prefixMax(pts.map((p) => p[0])) };
  const lifts = smp.rows.reduce((a, r) => a + r[2], 0);
  const letters = smp.text.replace(/\s/g, '').length;
  $('s1facts').innerHTML = `<div class="fact"><b>${smp.rows.length}</b><span>rows for “${esc(smp.text)}”</span></div><div class="fact"><b>${(smp.rows.length / letters).toFixed(0)}</b><span>rows per letter</span></div><div class="fact"><b>${lifts}</b><span>pen lifts</span></div>`;
  s1.reset();
}
function drawS1(t) {
  const cv = $('s1c');
  const { ctx, w, h } = prep(cv, 210);
  if (!S1) return;
  const { pts, rows } = S1, T = cam(S1.b, w, h, 18, S1.fx[t]);
  ctx.strokeStyle = C.pen; ctx.lineWidth = 1.6; ctx.globalAlpha = 0.7; ctx.beginPath();
  for (let i = 1; i <= t; i++) { if (rows[i - 1][2] === 1) continue; ctx.moveTo(T.X(pts[i - 1][0]), T.Y(pts[i - 1][1])); ctx.lineTo(T.X(pts[i][0]), T.Y(pts[i][1])); }
  ctx.stroke();
  ctx.save(); ctx.setLineDash([2, 5]); ctx.strokeStyle = C.mute; ctx.lineWidth = 1; ctx.beginPath();
  for (let i = 1; i <= t; i++) { if (rows[i - 1][2] !== 1) continue; ctx.moveTo(T.X(pts[i - 1][0]), T.Y(pts[i - 1][1])); ctx.lineTo(T.X(pts[i][0]), T.Y(pts[i][1])); }
  ctx.stroke(); ctx.restore();
  ctx.globalAlpha = 1; ctx.fillStyle = C.pen; ctx.beginPath();
  for (let i = 0; i <= t; i++) dot(ctx, T.X(pts[i][0]), T.Y(pts[i][1]), 1.9);
  ctx.fill();
  ctx.fillStyle = C.red; ctx.beginPath();
  for (let i = 0; i <= t; i++) if (rows[i][2] === 1) dot(ctx, T.X(pts[i][0]), T.Y(pts[i][1]), 3);
  ctx.fill();
  ctx.strokeStyle = C.ink; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(T.X(pts[t][0]), T.Y(pts[t][1]), 6, 0, 7); ctx.stroke();
  const a = Math.max(0, t - 6);
  let html = '';
  for (let i = a; i <= Math.min(rows.length - 1, a + 6); i++) {
    const r = rows[i];
    html += `<tr class="${i === t ? 'now' : ''}${r[2] === 1 ? ' lift' : ''}"><td>${i}</td><td>${num(r[0])}</td><td>${num(r[1])}</td><td>${r[2]}</td></tr>`;
  }
  $('s1rows').tBodies[0].innerHTML = html;
}
$('s1sample').addEventListener('change', () => setS1(+$('s1sample').value));

/* ================= 2. cleaning ================= */
let S2 = null, s2stage = 0, s2from = 0, s2k = 1, s2anim = 0;
function mulberry(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function savgol(v) { const K = [-2, 3, 6, 7, 6, 3, -2]; return v.map((_, i) => K.reduce((s, k, j) => s + k * v[Math.min(Math.max(i + j - 3, 0), v.length - 1)], 0) / 21); }
function setS2() {
  const smp = SAMPLES[4];
  const rows = smp.rows;
  let cut = Math.floor(rows.length * 0.2);
  while (cut < rows.length - 2 && !(rows[cut][2] === 1 && rows[cut + 1][0] > 2.5)) cut++;
  let x = 0, y = 0;
  const clean = [], eos = [];
  for (let i = 0; i <= cut; i++) { x += rows[i][0]; y += rows[i][1]; if (i > 0) { clean.push([x, y]); eos.push(rows[i][2]); } }
  const rnd = mulberry(11), th = (8 * Math.PI) / 180, S = 28;
  const raw = clean.map(([x, y]) => [S * (x * Math.cos(th) - y * Math.sin(th)) + (rnd() - 0.5) * 0.55 * S, S * (x * Math.sin(th) + y * Math.cos(th)) + 300 + (rnd() - 0.5) * 0.55 * S]);
  // level: least-squares fit of y on x, rotate by -atan(slope), subtract offset (drawing.align)
  let n = raw.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [a, b] of raw) { sx += a; sy += b; sxx += a * a; sxy += a * b; }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx), off = (sy - slope * sx) / n, t = Math.atan(slope), co = Math.cos(t), si = Math.sin(t);
  const lvl = ([a, b]) => [a * co + b * si - off, b * co - a * si - off];
  const lev = raw.map(lvl);
  const xs = raw.map((p) => p[0]), x0 = Math.min(...xs), x1 = Math.max(...xs);
  const fitLine = [[x0, off + slope * x0], [x1, off + slope * x1]];
  // smooth each stroke (drawing.denoise: savgol 7/3)
  const sm = [];
  for (let i = 0; i < lev.length;) {
    let j = i; while (j < lev.length - 1 && eos[j] !== 1) j++;
    const seg = lev.slice(i, j + 1), a = savgol(seg.map((p) => p[0])), b = savgol(seg.map((p) => p[1]));
    seg.forEach((_, k) => sm.push([a[k], b[k]]));
    i = j + 1;
  }
  const d = sm.map((p, i) => (i ? [p[0] - sm[i - 1][0], p[1] - sm[i - 1][1]] : [0, 0]));
  const norms = d.map(([a, b]) => Math.hypot(a, b)).sort((a, b) => a - b);
  const med = norms[Math.floor(norms.length / 2)];
  S2 = { raw, lev, sm, d, eos, med, fitLine, lvl, slopeDeg: (t * 180) / Math.PI };
  drawS2();
}
function s2T(stage, w, h) {
  // one scale for every stage; each stage is centred on its own points
  const L = S2;
  if (!L.Ts || L.Ts.w !== w || L.Ts.h !== h) {
    const s = Math.min(fit(L.raw, w, h, 18).s, fit(L.lev, w, h, 18).s, fit(L.sm, w, h, 18).s);
    L.Ts = { w, h, raw: fit(L.raw, w, h, 18, s), lev: fit(L.lev, w, h, 18, s), sm: fit(L.sm, w, h, 18, s) };
  }
  return stage === 0 ? L.Ts.raw : stage === 1 ? L.Ts.lev : L.Ts.sm;
}
function s2layout(stage, w, h) {
  // every element i >= 1 is an arrow tail -> head in screen space
  const L = S2, P = stage === 0 ? L.raw : stage === 1 ? L.lev : L.sm;
  const T = s2T(stage, w, h), out = [];
  const R = Math.min(w, h) * 0.14, cx = w / 2, cy = h / 2;
  for (let i = 1; i < P.length; i++) {
    if (stage === 4) { const [dx, dy] = L.d[i]; out.push([cx, cy, cx + (dx / L.med) * R, cy - (dy / L.med) * R]); }
    else out.push([T.X(P[i - 1][0]), T.Y(P[i - 1][1]), T.X(P[i][0]), T.Y(P[i][1])]);
  }
  return { out, T, R, cx, cy };
}
function drawS2() {
  const cv = $('s2c');
  const { ctx, w, h } = prep(cv, Math.max(220, Math.min(330, cv.clientWidth * 0.5)));
  if (!S2) return;
  const k = s2k, e = k < 1 ? 0.5 - 0.5 * Math.cos(Math.PI * k) : 1;
  const a = s2layout(s2from, w, h), b = s2layout(s2stage, w, h);
  const segs = a.out.map((s, i) => s.map((v, j) => v + (b.out[i][j] - v) * e));
  const arrow = (s2from >= 3 ? 1 : 0) + ((s2stage >= 3 ? 1 : 0) - (s2from >= 3 ? 1 : 0)) * e;
  const clip = (s) => { const L = Math.hypot(s[2] - s[0], s[3] - s[1]), lim = Math.min(w, h) * 0.46; return L > lim && s2stage === 4 ? [s[0], s[1], s[0] + ((s[2] - s[0]) * lim) / L, s[1] + ((s[3] - s[1]) * lim) / L] : s; };
  // fitted slant line: drawn on the raw points, carried flat by the levelling
  if (s2stage === 1 || (s2from === 1 && k < 1)) {
    const f = S2.fitLine, g = f.map(S2.lvl), Tr = s2T(0, w, h), Tl = s2T(1, w, h);
    const A0 = f.map((q) => [Tr.X(q[0]), Tr.Y(q[1])]), A1 = g.map((q) => [Tl.X(q[0]), Tl.Y(q[1])]);
    const m = s2stage === 1 ? (s2from === 0 ? e : 1) : 1, show = s2stage === 1 ? 1 : 1 - e;
    const p = A0.map((q, i) => [q[0] + (A1[i][0] - q[0]) * m, q[1] + (A1[i][1] - q[1]) * m]);
    ctx.globalAlpha = show; ctx.strokeStyle = C.red; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(p[0][0], p[0][1]); ctx.lineTo(p[1][0], p[1][1]); ctx.stroke(); ctx.globalAlpha = 1;
  }
  if (s2stage === 4 && e > 0.5) {
    ctx.save(); ctx.globalAlpha = (e - 0.5) * 2; ctx.setLineDash([4, 4]); ctx.strokeStyle = C.red; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(b.cx, b.cy, b.R, 0, 7); ctx.stroke(); ctx.restore();
    ctx.fillStyle = C.red; ctx.font = SANS; ctx.globalAlpha = (e - 0.5) * 2; ctx.fillText('1 = median step', b.cx + b.R + 6, b.cy - b.R * 0.75); ctx.globalAlpha = 1;
  }
  for (let i = 0; i < segs.length; i++) {
    const s = clip(segs[i]), lift = S2.eos[i] === 1;
    ctx.strokeStyle = lift ? C.mute : C.pen; ctx.lineWidth = lift ? 1 : 1.5;
    ctx.globalAlpha = lift ? 0.7 : arrow > 0 ? 0.55 + 0.35 * arrow : 0.75;
    ctx.setLineDash(lift ? [3, 4] : []);
    ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(s[2], s[3]); ctx.stroke();
    ctx.setLineDash([]);
    if (arrow > 0) {
      const an = Math.atan2(s[3] - s[1], s[2] - s[0]), L = Math.hypot(s[2] - s[0], s[3] - s[1]), hl = Math.min(5, L * 0.45) * arrow;
      if (hl > 0.6) { ctx.beginPath(); ctx.moveTo(s[2], s[3]); ctx.lineTo(s[2] - hl * Math.cos(an - 0.5), s[3] - hl * Math.sin(an - 0.5)); ctx.moveTo(s[2], s[3]); ctx.lineTo(s[2] - hl * Math.cos(an + 0.5), s[3] - hl * Math.sin(an + 0.5)); ctx.stroke(); }
    }
  }
  ctx.globalAlpha = 1;
  if (arrow < 1) { ctx.fillStyle = C.pen; ctx.globalAlpha = 1 - arrow; ctx.beginPath(); for (const s of segs) dot(ctx, s[2], s[3], 1.7); ctx.fill(); ctx.globalAlpha = 1; }
  const info = [`sensor units · baseline slopes ${S2.slopeDeg.toFixed(1)}°`, 'levelled: slope 0°', 'smoothed per stroke', `${S2.d.length} rows of (Δx, Δy, eos)`, `median step ${S2.med.toFixed(1)} units → 1.00`][s2stage];
  ctx.fillStyle = C.mute; ctx.font = SANS; ctx.fillText(info, 12, h - 12);
}
function s2go(stage) {
  if (!S2 || stage === s2stage) return;
  s2from = s2stage; s2stage = stage; s2k = reduce ? 1 : 0;
  root.querySelectorAll('#s2segs button').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.s === stage)));
  root.querySelectorAll('#s2cap p').forEach((p) => { p.hidden = +p.dataset.s !== stage; });
  cancelAnimationFrame(s2anim);
  const t0 = performance.now();
  const step = (now) => { s2k = Math.min(1, (now - t0) / 750); drawS2(); if (s2k < 1) s2anim = requestAnimationFrame(step); };
  if (reduce) drawS2(); else s2anim = requestAnimationFrame(step);
}
root.querySelectorAll('#s2segs button').forEach((b) => b.addEventListener('click', () => s2go(+b.dataset.s)));

/* ================= 3. network ================= */
const np = player('np', { el: $('net'), len: () => (HERO ? HERO.recs.length : 0), rate: () => 8, draw: (t) => drawNet(t) });
function heat(cv, v) {
  const ctx = cv.getContext('2d'), img = ctx.createImageData(20, 20);
  for (let i = 0; i < 400; i++) {
    const x = Math.max(-1, Math.min(1, v[i])), a = Math.min(1, Math.sqrt(Math.abs(x)) * 1.15);
    const c = x >= 0 ? C.rgb.red : C.rgb.pen, z = C.rgb.soft;
    for (let j = 0; j < 3; j++) img.data[4 * i + j] = z[j] + (c[j] - z[j]) * a;
    img.data[4 * i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
function xrow(el, x) { el.innerHTML = `<span>${num(x[0])}</span><span>${num(x[1])}</span><span class="${x[2] ? 'lift' : ''}">${x[2]}</span>`; }
function drawNet(t) {
  if (!HERO) return;
  const r = HERO.recs[t], text = HERO.text;
  xrow($('nx'), r.x);
  heat($('nh1'), r.h1); heat($('nh2'), r.h2); heat($('nh3'), r.h3);
  const a = Math.max(HERO.primerLen, Math.min(r.am - 3, text.length - 6)), peak = Math.max(1e-6, r.phi[argmax(r.phi)]);
  let html = '';
  for (let u = Math.max(0, a); u < Math.min(text.length + 1, a + 7); u++) {
    const v = u < r.phi.length ? r.phi[u] : 0;
    html += `<div class="${u === r.am ? 'on' : ''}"><b style="height:${Math.min(100, (100 * v) / peak)}%"></b><i>${u === text.length ? '⏎' : text[u] === ' ' ? '␣' : esc(text[u])}</i></div>`;
  }
  $('nwin').innerHTML = html;
  const q = parseRaw(r.raw, HERO.bias, false);
  const top = Math.max(...q.pi);
  $('npi').innerHTML = [...q.pi].map((p) => `<b style="height:${(100 * p) / top}%"></b>`).join('') + `<b class="e" style="height:${100 * q.eos}%"></b>`;
  xrow($('nout'), r.out);
}
function weightBars() {
  const parts = [['LSTM 1', ['lstm1_kernel', 'lstm1_bias']], ['LSTM 2', ['lstm2_kernel', 'lstm2_bias']], ['LSTM 3', ['lstm3_kernel', 'lstm3_bias']], ['window', ['attention_weights', 'attention_biases']], ['mixture head', ['gmm_weights', 'gmm_biases']]];
  const rows = parts.map(([n, ks]) => [n, ks.reduce((s, k) => s + A.tensors.get(k).shape.reduce((a, b) => a * b, 1), 0)]);
  const top = Math.max(...rows.map((r) => r[1])), total = rows.reduce((s, r) => s + r[1], 0);
  $('wbars').innerHTML = rows.map(([n, c]) => `<span>${n}</span><i style="width:${Math.max(0.6, (100 * c) / top)}%"></i><em>${c.toLocaleString('en-US')}</em>`).join('') + `<span>total</span><span></span><em>${total.toLocaleString('en-US')}</em>`;
}

/* ================= 4. window ================= */
const s4strip = makeStrip($('s4strip'));
const s4 = player('s4', { el: $('s4c'), len: () => (HERO ? HERO.recs.length : 0), rate: () => 40, draw: (t) => drawS4(t) });
let s4cache = null;
function drawS4(t) {
  const cv = $('s4c');
  if (!HERO) { prep(cv, 200); return; }
  const recs = HERO.recs, n = recs.length, U = HERO.text.length + 1, u0 = Math.max(0, HERO.primerLen - 2), rowsN = U - u0;
  const w = cv.clientWidth, lab = 26, rh = Math.max(9, Math.min(18, 300 / rowsN)), h = rowsN * rh + 8;
  const { ctx } = prep(cv, h);
  const cw = (w - lab - 4) / n;
  if (!s4cache || s4cache.run !== HERO || s4cache.w !== w || s4cache.c !== C.red) {
    const off = document.createElement('canvas'), dpr = cv._d;
    off.width = cv.width; off.height = cv.height;
    const o = off.getContext('2d'); o.setTransform(dpr, 0, 0, dpr, 0, 0);
    o.fillStyle = C.soft; o.fillRect(lab, 0, w - lab - 4, rowsN * rh);
    o.fillStyle = C.red;
    // Columns meet on device pixels: overlapping translucent ones would band.
    const snapX = (i) => Math.round((lab + i * cw) * dpr) / dpr;
    for (let i = 0; i < n; i++) for (let u = u0; u < U; u++) {
      const v = u < recs[i].phi.length ? recs[i].phi[u] / HERO.phiMax : 0;
      if (v < 0.02) continue;
      o.globalAlpha = Math.min(1, Math.pow(v, 0.7)); o.fillRect(snapX(i), (u - u0) * rh, snapX(i + 1) - snapX(i), rh);
    }
    o.globalAlpha = 1; o.fillStyle = C.ink; o.font = MONO; o.textAlign = 'center'; o.textBaseline = 'middle';
    for (let u = u0; u < U; u++) { const c = u === U - 1 ? '⏎' : HERO.text[u] === ' ' ? '␣' : HERO.text[u]; o.fillStyle = u < HERO.primerLen ? C.mute : C.ink; o.fillText(c, lab / 2, (u - u0 + 0.5) * rh); }
    s4cache = { run: HERO, w, c: C.red, off };
  }
  ctx.drawImage(s4cache.off, 0, 0, cv.width / cv._d, cv.height / cv._d);
  ctx.strokeStyle = C.ink; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(lab + (t + 0.5) * cw, 0); ctx.lineTo(lab + (t + 0.5) * cw, rowsN * rh); ctx.stroke();
  // line coloured by window letter
  const lv = $('s4l');
  const L = prep(lv, Math.max(110, Math.min(170, lv.clientWidth * 0.22)));
  if (!HERO.T4 || HERO.T4.w !== L.w) { HERO.T4 = fit(runPts(HERO), L.w, L.h, 16); HERO.T4.w = L.w; }
  const T = HERO.T4, acc = {};
  for (let i = 0; i < n; i++) {
    const r = recs[i];
    (acc[r.am] ||= []).push(r.nx);
    if (!r.link) continue;
    L.ctx.strokeStyle = r.am % 2 ? C.red : C.pen; L.ctx.lineWidth = 2.4; L.ctx.globalAlpha = i <= t ? 1 : 0.18;
    L.ctx.beginPath(); L.ctx.moveTo(T.X(r.ax), T.Y(r.ay)); L.ctx.lineTo(T.X(r.nx), T.Y(r.ny)); L.ctx.stroke();
  }
  L.ctx.globalAlpha = 1; L.ctx.font = MONO; L.ctx.textAlign = 'center';
  for (const u in acc) { if (+u >= HERO.text.length || +u < HERO.primerLen) continue; const xs = acc[u]; L.ctx.fillStyle = u % 2 ? C.red : C.pen; L.ctx.fillText(HERO.text[u] === ' ' ? '' : HERO.text[u], T.X(xs.reduce((a, b) => a + b, 0) / xs.length), 12); }
  const r = recs[t];
  L.ctx.strokeStyle = C.ink; L.ctx.lineWidth = 2; L.ctx.beginPath(); L.ctx.arc(T.X(r.nx), T.Y(r.ny), 5, 0, 7); L.ctx.stroke();
  s4strip(HERO, r);
}
$('s4c').addEventListener('pointerdown', (e) => s4scrub(e));
$('s4c').addEventListener('pointermove', (e) => { if (e.buttons) s4scrub(e); });
function s4scrub(e) { if (!HERO) return; const b = $('s4c').getBoundingClientRect(); s4.go(Math.floor(((e.clientX - b.left - 26) / (b.width - 30)) * HERO.recs.length)); }

/* ================= 5. mixture ================= */
let s5dots = [];
const s5 = player('s5', { el: $('s5c'), len: () => (HERO ? HERO.recs.length : 0), rate: () => 6, draw: (t) => { s5dots = []; drawS5(t); } });
s5.setPlaying(false);
function drawS5(t) {
  const cv = $('s5c');
  const { ctx, w, h } = prep(cv, Math.max(240, Math.min(340, cv.clientWidth * 0.75)));
  if (!HERO) return;
  const r = HERO.recs[t], b = +$('s5bias').value, q = parseRaw(r.raw, b);
  let R = 3;
  for (let k = 0; k < M; k++) if (q.pi[k] > 0.03) R = Math.max(R, Math.hypot(q.mx[k], q.my[k]) + 2.2 * Math.max(q.sx[k], q.sy[k]));
  R = Math.min(R, 40);
  const s = Math.min(w, h) / (2 * R), T = { s, X: (x) => w / 2 + (x - r.ax) * s, Y: (y) => h / 2 - (y - r.ay) * s };
  ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.beginPath();
  const g = R > 12 ? 5 : 1;
  for (let v = 0; v * s <= w / 2; v += g) for (const d of [v, -v]) { ctx.moveTo(T.X(r.ax + d), 0); ctx.lineTo(T.X(r.ax + d), h); }
  for (let v = 0; v * s <= h / 2; v += g) for (const d of [v, -v]) { ctx.moveTo(0, T.Y(r.ay + d)); ctx.lineTo(w, T.Y(r.ay + d)); }
  ctx.stroke();
  ctx.fillStyle = C.mute; ctx.font = SANS; ctx.fillText(`grid: ${g} typical step${g > 1 ? 's' : ''}`, 12, h - 12);
  const past = { recs: HERO.recs.slice(Math.max(0, t - 60), t) };
  drawInk(ctx, T, past, past.recs.length - 1, { dots: 2.2, width: 2, lifts: true });
  drawCloud(ctx, T, r, q, 1.2);
  ctx.fillStyle = C.red; ctx.globalAlpha = 0.8; ctx.beginPath();
  for (const [dx, dy] of s5dots) dot(ctx, T.X(r.ax + dx), T.Y(r.ay + dy), 2.2);
  ctx.fill(); ctx.globalAlpha = 1;
  nib(ctx, T, r);
  const top = Math.max(...q.pi);
  $('s5pi').innerHTML = [...q.pi].map((p) => `<b style="height:${(100 * p) / top}%"></b>`).join('');
  $('s5eos').style.width = (100 * q.eos).toFixed(1) + '%';
  $('s5eost').textContent = `${(100 * q.eos).toFixed(1)}%`;
  const live = q.pi.filter((p) => p > 0).length;
  $('s5read').innerHTML = `<b>${live}</b> of 20 ovals weigh more than 1%, and the rest are ignored. The red dot was picked at the line’s own bias, <b>${HERO.bias.toFixed(2)}</b>; the cloud is drawn at <b>${b.toFixed(2)}</b>.`;
}
function s5Pick(kind) {
  if (!HERO) return;
  const recs = HERO.recs, mid = Math.floor(recs.length * 0.45);
  let best = mid;
  if (kind === 'lift') { let d = Infinity; recs.forEach((r, i) => { if (i > 0 && r.x[2] === 1 && Math.abs(i - mid) < d) { d = Math.abs(i - mid); best = i; } }); }
  else { for (let i = mid; i < recs.length - 3; i++) if (recs[i].link && recs[i + 1].link && recs[i - 1]?.link) { best = i; break; } }
  s5.go(best);
}
$('s5mid').onclick = () => s5Pick('mid');
$('s5lift').onclick = () => s5Pick('lift');
$('s5draw').onclick = () => { if (!HERO) return; const r = HERO.recs[Math.floor(s5.t)], q = parseRaw(r.raw, +$('s5bias').value); s5dots = Array.from({ length: 60 }, () => sampleMix(q)); drawS5(Math.floor(s5.t)); };
$('s5bias').addEventListener('input', () => { fillRange($('s5bias')); $('s5bv').textContent = (+$('s5bias').value).toFixed(2); s5dots = []; drawS5(Math.floor(s5.t)); });

/* ================= 6. training ================= */
const FORCED = new Map();
let S6 = null, s6ver = 0;
const s6nums = $('s6read').querySelectorAll('dd'); // loss, pen lifts
const s6 = player('s6', { el: $('s6c'), len: () => (S6 ? S6.recs.length - 1 : 0), rate: () => 40, draw: (t) => drawS6(t) });
function getForced(id, alive) {
  if (!FORCED.has(id)) FORCED.set(id, forcedRun(SAMPLES[id], alive).catch((e) => { FORCED.delete(id); throw e; }));
  return FORCED.get(id);
}
function setS6(id) {
  const v = ++s6ver;
  $('s6status').textContent = 'scoring the line…';
  queue(async () => {
    const run = await getForced(id, live);
    if (v !== s6ver) return;
    S6 = run; S6.heat = null; $('s6status').textContent = '';
    $('s6facts').innerHTML = `<div class="fact"><b>${num(run.meanNll)}</b><span>average loss per step</span></div><div class="fact"><b>${num(run.meanNll * (run.recs.length - 1), 0)}</b><span>loss for the whole line</span></div>`;
    s6.reset();
  });
}
function s6heat(w, h) {
  const run = S6, T = run.T6, W = Math.ceil(w), H = Math.ceil(h), acc = new Float32Array(W * H);
  for (const r of run.recs) {
    if (r.nx == null) continue;
    const q = parseRaw(r.raw, 0, false);
    for (let k = 0; k < M; k++) {
      if (q.pi[k] < 0.005) continue;
      const cx = T.X(r.ax + q.mx[k]), cy = T.Y(r.ay + q.my[k]), sx = q.sx[k] * T.s, sy = q.sy[k] * T.s, rho = -q.rho[k], om = 1 - rho * rho;
      const norm = q.pi[k] / (2 * Math.PI * sx * sy * Math.sqrt(om));
      const x0 = Math.max(0, Math.floor(cx - 3 * sx)), x1 = Math.min(W - 1, Math.ceil(cx + 3 * sx)), y0 = Math.max(0, Math.floor(cy - 3 * sy)), y1 = Math.min(H - 1, Math.ceil(cy + 3 * sy));
      for (let y = y0; y <= y1; y++) { const zy = (y + 0.5 - cy) / sy; for (let x = x0; x <= x1; x++) { const zx = (x + 0.5 - cx) / sx; acc[y * W + x] += norm * Math.exp(-(zx * zx + zy * zy - 2 * rho * zx * zy) / (2 * om)); } }
    }
  }
  const sorted = Array.from(acc).filter((v) => v > 0).sort((a, b) => a - b), top = sorted[Math.floor(sorted.length * 0.985)] || 1;
  const off = document.createElement('canvas'); off.width = W; off.height = H;
  const o = off.getContext('2d'), img = o.createImageData(W, H);
  const m = C.rgb.red;
  for (let i = 0; i < acc.length; i++) { const a = Math.min(1, Math.sqrt(acc[i] / top)); img.data[4 * i] = m[0]; img.data[4 * i + 1] = m[1]; img.data[4 * i + 2] = m[2]; img.data[4 * i + 3] = 200 * a; }
  o.putImageData(img, 0, 0);
  return off;
}
function drawS6(t) {
  const cv = $('s6c');
  const w0 = cv.clientWidth, { ctx, w, h } = prep(cv, S6 ? autoH(runPts(S6), w0, 16, 120, 300) : 160);
  if (!S6) return;
  if (!S6.T6 || S6.T6.w !== w) { S6.T6 = fit(runPts(S6), w, h, 16); S6.T6.w = w; S6.heat = null; }
  if (!S6.heat || S6.heatC !== C.red) { S6.heat = s6heat(w, h); S6.heatC = C.red; }
  const T = S6.T6, r = S6.recs[t];
  ctx.drawImage(S6.heat, 0, 0, w, h);
  drawInk(ctx, T, S6, S6.recs.length - 1, { width: 1.6, alpha: 0.28, lifts: false });
  drawInk(ctx, T, S6, t - 1, { width: 2.2, dots: 1.5, lifts: false });
  drawCloud(ctx, T, r, parseRaw(r.raw, 0, true), 1.1);
  nib(ctx, T, r, C.pen);
  // loss strip
  const lv = $('s6l'), L = prep(lv, 70), recs = S6.recs, n = recs.length - 1, lo = -4, hi = 14;
  const X = (i) => 4 + (i / Math.max(1, n - 1)) * (L.w - 8), Y = (v) => L.h - 6 - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (L.h - 12);
  L.ctx.strokeStyle = C.line; L.ctx.beginPath(); L.ctx.moveTo(0, Y(0)); L.ctx.lineTo(L.w, Y(0)); L.ctx.stroke();
  L.ctx.strokeStyle = C.red; L.ctx.lineWidth = 1.2; L.ctx.beginPath();
  for (let i = 0; i < n; i++) { const v = recs[i].nll; i ? L.ctx.lineTo(X(i), Y(v)) : L.ctx.moveTo(X(i), Y(v)); }
  L.ctx.stroke();
  L.ctx.strokeStyle = C.ink; L.ctx.lineWidth = 1.5; L.ctx.beginPath(); L.ctx.moveTo(X(t), 0); L.ctx.lineTo(X(t), L.h); L.ctx.stroke();
  L.ctx.fillStyle = C.mute; L.ctx.font = SANS; L.ctx.fillText('loss per step (the line marks 0)', 12, 16);
  s6nums[0].textContent = num(r.nll); s6nums[1].textContent = r.ne === 1 ? 'yes' : 'no';
}
$('s6sample').addEventListener('change', () => setS6(+$('s6sample').value));

/* ================= 7. bias ================= */
const BIAS = [0, 0.5, 1, 1.5];
let S7 = null;
const s7 = player('s7', { el: $('s7grid'), len: () => (S7 ? Math.max(...S7.map((r) => r.recs.length)) : 0), rate: () => 40, draw: (t) => drawS7(t) });
function queueS7() {
  queue(async () => {
    const runs = [];
    for (const b of BIAS) runs.push(await simpleRun('minimum', b, 3, live));
    S7 = runs; s7.reset();
  });
}
function drawS7(t) {
  if (!S7) return;
  S7.forEach((run, i) => {
    const cv = $('s7c' + i), pts = runPts(run), { ctx, w, h } = prep(cv, autoH(pts, cv.clientWidth, 10, 50, 120));
    if (!run.T || run.T.w !== w) { run.T = fit(pts, w, h, 10); run.T.w = w; }
    drawInk(ctx, run.T, run, Math.min(t, run.recs.length - 1), { width: 1.8, lifts: false });
  });
}

/* ================= 8. style ================= */
let S8 = null, s8ver = 0;
const s8strip = makeStrip($('s8strip'));
const s8 = player('s8', { el: $('s8c'), len: () => (S8 ? S8.f.recs.length + S8.c.recs.length : 0), rate: () => 60, draw: (t) => drawS8(t) });
function queueS8() {
  if (!cell) return;
  const v = ++s8ver, id = +$('s8sample').value, o = heroOpts();
  $('s8status').textContent = 'reading the recorded line…';
  queue(async () => {
    if (v !== s8ver) return;
    const f = await getForced(id, live);
    if (v !== s8ver) return;
    const c = await continueRun(f, o.text, o.bias, o.seed, () => live() && v === s8ver);
    if (v !== s8ver) return;
    S8 = { f, c }; $('s8status').textContent = '';
    $('s8facts').innerHTML = `<div class="fact"><b>${f.recs.length}</b><span>steps to read “${esc(f.text)}”</span></div><div class="fact"><b>${f.diff.toFixed(5)}</b><span>largest difference between this reading and the 2,483 numbers longhand ships for style ${f.sample.id}</span></div>`;
    s8.reset();
  });
}
function drawS8(t) {
  const cv = $('s8c');
  const { ctx, w, h } = prep(cv, 210);
  if (!S8) return;
  const { f, c } = S8, nF = f.recs.length;
  if (!S8.b) { S8.b = bounds([...runPts(f), ...runPts(c)]); S8.fx = prefixMax([...f.recs.map((r) => r.ax), ...c.recs.map((r) => r.ax)]); }
  const T = cam(S8.b, w, h, 18, S8.fx[t]);
  drawInk(ctx, T, f, Math.min(t, nF - 1), { color: C.mute, width: 1.8, lifts: false, alpha: 0.8 });
  if (t >= nF) {
    const k = t - nF, r = c.recs[k];
    drawInk(ctx, T, c, k - 1, { width: 2.4, lifts: false });
    drawCloud(ctx, T, r, parseRaw(r.raw, c.bias));
    nib(ctx, T, r);
    s8strip(c, r);
    $('s8read').innerHTML = `<b>writing</b> your text, step ${k + 1} of ${c.recs.length}. The full text it reads is “${esc(c.text)}”.`;
  } else {
    const r = f.recs[t];
    ctx.fillStyle = C.ink; ctx.beginPath(); dot(ctx, T.X(r.ax), T.Y(r.ay), 3.2); ctx.fill();
    s8strip(c, r);
    $('s8read').innerHTML = `<b>reading</b> the recorded line, step ${t + 1} of ${nF}. Every input is the person’s own row.`;
  }
}
$('s8sample').addEventListener('change', queueS8);

/* ================= 9. ink ================= */
function drawS9() {
  if (!HERO) return;
  const offs = HERO.recs.map((r) => r.out), line = offsetsToLine(offs), pol = polishLine(line);
  const flat = (l) => l.strokes.flatMap((s) => s.points);
  const fitDown = (pts, cv) => {
    const w = cv.clientWidth, rough = fit(pts.map(([x, y]) => [x, -y]), w, 1e9, 10), ys = pts.map((p) => p[1]);
    const h = Math.min(170, (Math.max(...ys) - Math.min(...ys)) * rough.s + 20);
    return { h, T: fit(pts.map(([x, y]) => [x, -y]), w, h, 10) };
  };
  // a: points (model space, y up)
  { const cv = $('s9a'), pts = flat(line), F = fitDown(pts, cv), { ctx } = prep(cv, F.h); ctx.fillStyle = C.pen; ctx.beginPath(); for (const [x, y] of pts) dot(ctx, F.T.X(x), F.T.Y(-y), 1.6); ctx.fill(); }
  // b: strokes split at eos, pen lifts dashed
  { const cv = $('s9b'), F = fitDown(flat(line), cv), { ctx } = prep(cv, F.h), T = F.T;
    ctx.save(); ctx.setLineDash([2, 5]); ctx.strokeStyle = C.mute; ctx.lineWidth = 1; ctx.beginPath();
    line.strokes.forEach((s, i) => { const nx = line.strokes[i + 1]; if (nx) { const a = s.points[s.points.length - 1], b = nx.points[0]; ctx.moveTo(T.X(a[0]), T.Y(-a[1])); ctx.lineTo(T.X(b[0]), T.Y(-b[1])); } });
    ctx.stroke(); ctx.restore();
    line.strokes.forEach((s, i) => { ctx.strokeStyle = i % 2 ? C.red : C.pen; ctx.lineWidth = 1.6; ctx.beginPath(); s.points.forEach(([x, y], j) => (j ? ctx.lineTo(T.X(x), T.Y(-y)) : ctx.moveTo(T.X(x), T.Y(-y)))); ctx.stroke(); }); }
  // c: polished
  { const cv = $('s9c'), F = fitDown(flat(pol), cv), { ctx } = prep(cv, F.h), T = F.T;
    ctx.strokeStyle = C.pen; ctx.lineWidth = 1.6; pol.strokes.forEach((s) => { ctx.beginPath(); s.points.forEach(([x, y], j) => (j ? ctx.lineTo(T.X(x), T.Y(-y)) : ctx.moveTo(T.X(x), T.Y(-y)))); ctx.stroke(); }); }
  // d: inked by ink-render
  { const el = $('s9d'), pts = flat(pol), xs = pts.map((p) => p[0]), wide = Math.max(...xs) - Math.min(...xs);
    const sc = Math.max(4, Math.min(40, 1100 / Math.max(wide, 1))); el.innerHTML = lineToSvg(pol, { renderer: 'pen', scale: sc, padding: 8, ink: 'currentColor', pen: { base: 0.26 * sc } }); }
}

/* ================= boot ================= */
function toRgb(color) {
  const c = document.createElement('canvas');
  c.width = c.height = 1;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = color; x.fillRect(0, 0, 1, 1);
  return x.getImageData(0, 0, 1, 1).data;
}
let roW = 0;
const ro = new ResizeObserver(() => { const w = root.clientWidth; if (w === roW) return; roW = w; for (const p of players) p.drawn = -1; drawS2(); drawS9(); });
ro.observe(root);
redraws.push(() => { for (const p of players) p.drawn = -1; s4cache = null; if (S6) S6.heat = null; drawS2(); drawS9(); });
readColors();
const mo = new MutationObserver(readColors);
mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
const scheme = matchMedia('(prefers-color-scheme: dark)');
scheme.addEventListener('change', readColors);
cleanups.push(() => { ro.disconnect(); mo.disconnect(); scheme.removeEventListener('change', readColors); });
// Section links scroll in place: a real hash change would leave this route.
root.querySelectorAll('.links a').forEach((a) => a.addEventListener('click', (e) => {
  e.preventDefault();
  root.querySelector(a.getAttribute('href'))?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth' });
}));
rafId = requestAnimationFrame(frame);
drawHero(0);

async function fetchBytes(url, onProgress, guess) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const total = +res.headers.get('content-length') || guess;
  const reader = res.body.getReader(), parts = [];
  let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onProgress(got, total); }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}
(async () => {
  try {
    SAMPLES = JSON.parse(new TextDecoder().decode(await fetchBytes(samplesUrl, () => {}, 150000)));
    if (dead) return;
    const opts = SAMPLES.map((s) => `<option value="${s.id}">style ${s.id}: ${esc(s.text)}</option>`).join('');
    for (const id of ['s1sample', 's6sample', 's8sample']) $(id).innerHTML = opts;
    $('s1sample').value = '7'; $('s6sample').value = '1'; $('s8sample').value = '1';
    $('hstyle').insertAdjacentHTML('beforeend', opts);
    setS1(7); setS2();
    const mb = (b) => (b / 1048576).toFixed(1);
    const bytes = await fetchBytes(modelUrl, (g, t) => { if (!dead) $('hstatus').textContent = `loading the weights: ${mb(g)} of ${mb(t)} MB`; }, 3800000);
    if (dead) return;
    $('hstatus').textContent = 'unpacking 3.6 million weights…';
    await tick();
    A = parseModelAssets(bytes.buffer);
    cell = new Cell(A);
    idx = new Map(A.alphabet.map((c, i) => [c, i]));
    weightBars();
    startHero();
    setS6(1);
    queueS7();
  } catch (e) {
    if (dead) return;
    console.error(e);
    $('hstatus').textContent = 'the model could not load: ' + e.message;
  }
})();

return () => {
  dead = true;
  cancelAnimationFrame(rafId);
  cancelAnimationFrame(s2anim);
  for (const f of cleanups) f();
};
}
