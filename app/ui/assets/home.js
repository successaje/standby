'use strict';
/* Landing motion: three glass scenes, driven by load, scroll, pointer and the live vault. Uses helpers from app.js at call time. */
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const ease3 = (x) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3, mixn = (a, b, t) => a + (b - a) * t, clamp01 = (x) => Math.min(1, Math.max(0, x));
const LIVE = { cap: 0, debt: 0, frac: .53, paused: false, known: false };
const cssRGB = (name, el = document.documentElement) => { const h = getComputedStyle(el).getPropertyValue(name).trim().replace('#', ''); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255); };
let skin = null;
function readSkin() { skin = { bg: cssRGB('--bg'), deep: cssRGB('--deep'), dark: document.documentElement.dataset.theme === 'dark' ? 1 : 0 }; scenes.forEach((s) => (s.dirty = true)); }
new MutationObserver(() => readSkin()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

/** Frame the staircase: `span` of the canvas width, centred at `cx`, standing on `base` (fractions of the canvas). */
function frame(g, span, cx, base) {
  const w = g.c.clientWidth, h = g.c.clientHeight, asp = w / h, uw = 2 * asp * span;
  g.cam.fov = Math.max(.05, .84 / uw); g.cam.shift = [(cx - .5) * 2 * asp, 0];
  g.cam.shift[1] = 0; const p = g.project([0, 0, 0]); g.cam.shift[1] = (p[1] / h - base) * 2;
}
const CAM = () => ({ yaw: .56, pitch: .045, dist: 7.6, target: [.05, 1.1, 0] });
const scenes = [];
function scene(id, blocks, tick, opt = {}) {
  const c = document.getElementById(id); if (!c) return;
  const g = new Glass(c, blocks, CAM()); let tried = false;
  const s = { g, tick, on: false, dirty: true, born: 0, deep: opt.deep };
  new IntersectionObserver(([e]) => { s.on = e.isIntersecting; s.dirty = true;
    if (s.on && !tried) { tried = true; try { g.init(); } catch (err) { console.warn('glass', err.message); c.classList.add('no-gl'); } s.born = performance.now(); } }).observe(c);
  new ResizeObserver(() => (s.dirty = true)).observe(c);
  scenes.push(s);
}

/* hero: blocks rise in order, then the debt line crosses them */
scene('gl-hero', STAIR, (s, now, still) => {
  const g = s.g, t = still ? 9 : (now - s.born) / 1000, w = g.c.clientWidth, narrow = w < 900;
  const y = clamp01(scrollY / innerHeight);
  g.cam.yaw = .56 - y * .3; g.cam.pitch = .045 + y * .12;
  if (narrow) frame(g, .93, .5, .84); else frame(g, .57, .70, .90);
  const top = LIVE.debt > LIVE.cap && LIVE.cap ? LIVE.cap / LIVE.debt : 1; // short of capital: the stairs stop below the line
  g.blocks.forEach((b, i) => { b.grow = ease3((t - .15 - i * .085) / 1.15) * top; b.alpha = LIVE.paused ? .45 : 1; });
  g.lineTo = Math.min(1, LIVE.frac) * STAIR_TOP; g.line = still || !g.line ? g.lineTo : mixn(g.line, g.lineTo, .06);
  g.lineOn = ease3((t - 1.35) / .9);
  pinLabels(g, narrow, t);
  return t < 3 || Math.abs(g.line - g.lineTo) > .002 || Math.abs(g.mx - g.px) + Math.abs(g.my - g.py) > .004 || t < 1e9 && !still;
});
function pinLabels(g, narrow, t) {
  const L = document.getElementById('hx-labels'); if (!L) return;
  L.classList.toggle('in', t > 1.9);
  if (narrow) return;
  const put = (n, at, dx, dy) => { const [x, y] = g.project(at), el = document.getElementById(`hx-t${n}`), tx = x + dx, ty = y + dy;
    el.style.transform = `translate(${tx.toFixed(1)}px,${ty.toFixed(1)}px) translate(-100%,-50%)`;
    document.getElementById(`hx-l${n}`).setAttribute('d', `M${tx + 10} ${ty}L${x} ${y}`); const d = document.getElementById(`hx-d${n}`); d.setAttribute('cx', x); d.setAttribute('cy', y); };
  const h = g.c.clientHeight, b = g.blocks[7]; put(1, [b.x - .42, b.h * b.grow - .12, b.z + b.d / 2], -h * .13, -h * .07);
  const k = g.blocks.find((q) => q.h * q.grow > g.line + .02) || g.blocks[8]; put(2, [k.x - k.w / 2 + .1, g.line, k.z + k.d / 2], -h * .07, -h * .14);
}

/* mechanism: commit, match, settle */
let mechStep = 1; const MECH = ['', 'Capital waits in the vault', 'The cheapest quotes are matched to the debt', 'Debt repaid, collateral delivered, the rest still on call'];
scene('gl-mech', STAIR.slice(3).map((b) => ({ ...b, x: b.x - .75 })), (s, now, still) => {
  const g = s.g, k = still ? 1 : .055; frame(g, 1.2, .52, .78);
  const grow = [0, 1, 1, 1][mechStep]; let busy = false;
  g.blocks.forEach((b, i) => {
    const used = i < 2, late = still ? 1 : (now - s.born) / 1000 > i * .11;
    const to = !late ? 0 : mechStep === 3 && used ? .09 : grow, gl = mechStep === 2 && used ? 1 : 0, al = mechStep === 2 && !used ? .5 : 1;
    b.grow = mixn(b.grow, to, k); b.glow = mixn(b.glow, gl, k); b.alpha = mixn(b.alpha, al, k); if (Math.abs(b.grow - to) + Math.abs(b.glow - gl) + Math.abs(b.alpha - al) > .004) busy = true;
  });
  g.line = 1.02; const lo = mechStep === 2 ? 1 : 0; g.lineOn = mixn(g.lineOn, lo, k); if (Math.abs(g.lineOn - lo) > .004) busy = true;
  g.cam.yaw = mixn(g.cam.yaw, [.56, .62, .52, .42][mechStep], k * .7);
  return busy || !still;
});
scene('gl-close', STAIR, (s, now, still) => {
  const g = s.g, r = g.c.getBoundingClientRect(), p = still ? 1 : clamp01((innerHeight - r.top) / (innerHeight * .9)), n = g.c.clientWidth < 900;
  g.cam.yaw = .8 - p * .3; if (n) frame(g, 1.1, .56, .95); else frame(g, .6, .76, .93);
  g.blocks.forEach((b, i) => { b.grow = ease3((p * 1.5 - i * .06)); }); g.line = 1.4; g.lineOn = ease3((p - .6) * 2.5);
  return !still;
}, { deep: true });

/* coverage page: one block per provider, at its real cumulative capital */
scene('gl-ov', [], (s, now, still) => {
  const g = s.g; if (typeof S === 'undefined' || !S?.v2) return; const d = depth(S), out = S.coverage.outstanding, max = Math.max(d.total, out) || 1, n = Math.min(8, d.steps.length);
  d.steps.slice(0, n).forEach((q, i) => { const w = Math.min(1.7, 4.6 / n), h = 2.4 * q.to / max;
    g.blocks[i] = Object.assign(g.blocks[i] || { grow: 0, glow: 0 }, { x: (i - (n - 1) / 2) * w * .72, z: -i * .46 + n * .2, w, d: .42, h, tint: [.45, .95, .7, .3][i % 4], alpha: d.paused ? .45 : 1 }); });
  g.blocks.length = n; g.cam.yaw = .56; frame(g, .8, .5, .86); const k = still ? 1 : .05; g.blocks.forEach((b) => (b.grow = mixn(b.grow, 1, k)));
  g.line = out / max * 2.4; g.lineOn = mixn(g.lineOn, out ? 1 : 0, k);
});

let last = 0, slow = 0;
function glassLoop(now) {
  requestAnimationFrame(glassLoop);
  if (!skin) readSkin();
  const still = calm.matches; if (!still && now - last < 15) return;
  const dt = now - last; last = now;
  for (const s of scenes) {
    if (!s.on || !s.g.ok || (still && !s.dirty)) continue;
    s.dirty = false; try { s.tick(s, now, still); } catch (e) { s.on = false; console.warn('glass scene stopped:', e.message); continue; } s.g.draw(now, s.deep ? skin.deep : skin.bg, s.deep ? 1 : skin.dark);
    // weaker machines: fewer pixels before fewer frames
    if (dt > 34 && dt < 250) { if (++slow > 24 && s.g.q > .5) { scenes.forEach((x) => (x.g.q = Math.max(.5, x.g.q - .25))); slow = 0; } } else if (slow > 0) slow--;
  }
}
requestAnimationFrame(glassLoop);
addEventListener('pointermove', (e) => { if (calm.matches || e.pointerType === 'touch') return; scenes.forEach((s) => { s.g.mx = e.clientX / innerWidth * 2 - 1; s.g.my = e.clientY / innerHeight * 2 - 1; }); }, { passive: true });

/* the active mechanism step is the one crossing the middle of the screen */
const mechObs = new IntersectionObserver((es) => es.forEach((e) => { if (!e.isIntersecting) return;
  mechStep = Number(e.target.dataset.m); document.querySelectorAll('.ms').forEach((x) => x.classList.toggle('on', x === e.target)); document.getElementById('mech-cap').textContent = MECH[mechStep]; scenes.forEach((s) => (s.dirty = true)); }), { rootMargin: '-48% 0px -48% 0px' });
document.querySelectorAll('.ms').forEach((x) => mechObs.observe(x));
new IntersectionObserver(([e], o) => { if (e.isIntersecting) { e.target.classList.add('in'); o.disconnect(); } }, { threshold: .35 }).observe(document.getElementById('scale'));

/* live numbers from the vault */
function countTo(el, to) {
  const from = el._v ?? 0; if (el._v === to) return; el._v = to; if (calm.matches || document.hidden) { el.textContent = fmt(to); return; }
  const t0 = performance.now(), run = (n) => { if (el._v !== to) return; const k = ease3((n - t0) / 1100); el.textContent = fmt(mixn(from, to, k)); if (k < 1) requestAnimationFrame(run); }; requestAnimationFrame(run);
}
function renderLive(s) {
  if (!s.v2) return; const d = depth(s), out = s.coverage.outstanding, ratio = out ? d.total / out : null;
  Object.assign(LIVE, { cap: d.total, debt: out, paused: d.paused, known: true, frac: out && d.total ? Math.min(1, out / Math.max(d.total, out)) : 0 }); scenes.forEach((x) => (x.dirty = true));
  $('hx-cap').textContent = d.paused ? 'Paused by the issuer' : `${fmt(d.total)} TUSDC`; $('hx-debt').textContent = out ? `${fmt(out)} TUSDC` : 'None right now';
  $('hx-labels').classList.toggle('no-debt', !out);
  $('lv-light').className = `light ${d.paused ? 'red' : d.frozen.length ? 'amber' : 'green'}`;
  const big = $('lv-big'); if (d.paused) { big._v = null; big.textContent = 'Paused'; } else { if (!big.querySelector('b')) big.innerHTML = '<b>0</b><small>TUSDC</small>'; countTo(big.querySelector('b'), Math.round(d.total)); }
  $('lv-sub').innerHTML = d.paused ? `${esc(s.v2.market.reason)}. No exit until the issuer lifts the freeze.` : `can leave restricted collateral right now, within <b>${(d.maxBps / 100).toFixed(2)}%</b> of its value, in one transaction.`;
  setHTML($('lv-facts'), [['Debt to cover', `${fmt(out)} TUSDC`], ['Coverage', ratio == null ? 'No debt' : `${fmt(ratio, 2)}×`], ['Providers', `${d.steps.length}${d.frozen.length ? `, ${d.frozen.length} frozen` : ''}`], ['Best quote', d.steps.length ? `${(d.steps[0].bps / 100).toFixed(2)}%` : '—'], ['Read at ledger', fmt(s.latestLedger)]]
    .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join(''));
  setHTML($('lv-chart'), depthChart(s, innerWidth < 720 ? { w: 400, h: 300 } : { w: 1240, h: 380 }));
}
