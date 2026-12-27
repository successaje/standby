'use strict';
const $ = (q, el = document) => el.querySelector(q), $$ = (q, el = document) => [...el.querySelectorAll(q)];
const cl = (x) => Math.min(1, Math.max(0, x)), out = (x) => 1 - (1 - cl(x)) ** 4, io = (x) => { x = cl(x); return x < .5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2; }, mix = (a, b, k) => a + (b - a) * k;
const at = (t, a, d = .8, e = out) => e((t - a) / d);
const css = (el, o) => Object.assign((typeof el === 'string' ? $(el) : el).style, o);
const rise = (el, k, y = 34) => css(el, { opacity: k, transform: `translateY(${(1 - k) * y}px)` });
/** Headlines rise word by word out of a mask. */
$$('[data-w]').forEach((h) => { h.innerHTML = h.innerHTML.split(/(<br>|\s+)/).map((w) => (/^(<br>)$/.test(w) || !w.trim() ? w : `<span class="w"><i>${w}</i></span>`)).join(''); });
const words = (h, t, a, step = .07) => $$('.w > i', h).forEach((w, i) => css(w, { transform: `translateY(${(1 - at(t, a + i * step, .95)) * 125}%)` }));
let T, L, A, PR, PO, scenes, glass = {}, META = {};
const PAPER = [.973, .957, .925], DEEP = [.039, .133, .098];

function framing(g, span, cx, base) { const w = 1920, h = 1080, asp = w / h, uw = 2 * asp * span; g.cam.fov = Math.max(.05, .84 / uw); g.cam.shift = [(cx - .5) * 2 * asp, 0]; const p = g.project([0, 0, 0]); g.cam.shift[1] = (p[1] / h - base) * 2; }
function stairs(id, blocks) { const g = new Glass($(`#${id} canvas`), blocks.map((b) => ({ ...b, grow: 0 })), { yaw: .56, pitch: .045, dist: 7.6, target: [.05, 1.1, 0] }); g.init(); return (glass[id] = g); }
const paint = (g, t, bg, dark) => { g.t0 = 0; g.draw(t * 1000, bg, dark); };

const SC = {
  hook(t) {
    const [l1, l2] = L.hook, r = l2.at + .55, b = l2.at + 1.75, m = l2.at + l2.dur * .62;
    $$('#hook .loan').forEach((el) => { const good = el.dataset.k === 'good', k = at(t, .25 + good * .12, 1);
      const gone = at(t, m, .6, io); css(el, { opacity: k * (1 - gone), transform: `translateY(${(1 - k) * 60 - gone * 70}px)` });
      $$('dt,dd', el).forEach((d, i) => rise(d, at(t, .7 + Math.floor(i / 2) * .45 + good * .06, .8), 20));
      const p = $('.fall', el); p.style.strokeDasharray = 700; p.style.strokeDashoffset = 700 * (1 - at(t, 2.6, 2.2, io));
      const s = at(t, good ? r : b, .5); css($('.stamp', el), { opacity: s, transform: `translateY(${(1 - s) * 26}px)` }); });
    words($('#hook .mid'), t, m + .35, .09);
  },
  title(t, s) {
    const g = glass.title, u = t - s.start; g.cam.yaw = .7 - u * .022; g.cam.pitch = .045; framing(g, .58 + u * .004, .70, .90);
    g.blocks.forEach((b, i) => (b.grow = at(u, .25 + i * .1, 1.5))); g.line = STAIR_TOP * .533; g.lineOn = at(u, 1.9, 1.1); paint(g, t, PAPER, 0);
    const a = at(u, .3, 1); css('#title .a', { transform: `translateX(${(1 - a) * -26}px)`, opacity: a }); css('#title .b', { transform: `translateX(${(1 - a) * 26}px)`, opacity: a });
    css('#title .lock span', { clipPath: `inset(-20% ${(1 - at(u, .6, 1.1)) * 100}% -30% 0)` }); words($('#title h1'), u, 1.35, .13);
  },
  stat(t, s) {
    const [l1, l2] = L.stat, u = t - s.start, two = at(t, l2.at - .1, 1.5, io), k = io((t - l1.at - 2.6) / 4.6), v = .785 * (5 / .785) ** k;
    rise('#stat .stl', at(u, .35)); css('#stat .lead', { opacity: at(u, .55) * (1 - two) }); rise('.when', at(u, .8) * (1 - two), 20);
    const big = $('#stat .big'); big.textContent = k >= .995 ? '$5B+' : v < 1 ? `$${Math.round(v * 1000)}M` : `$${v.toFixed(1)}B`;
    css(big, { opacity: at(u, .7), transform: `translate(${two * 10}px, ${two * -140}px) scale(${mix(1, .46, two)})`, transformOrigin: '0 0' });
    $('.when i').style.backgroundSize = `${k * 100}% 100%`;
    const side = 500, a = Math.sqrt(v / 5) * side, x1 = 1210, y1 = 860; // the block's area follows the number
    const w = mix(a, side, two), bx = mix(x1, 160, two), by = mix(y1, 930, two); css('.block', { left: bx + 'px', top: by - w + 'px', width: w + 'px', height: w + 'px', opacity: at(u, .9) });
    const d = side * Math.sqrt(2 / 5000), z = at(t, l2.at + 2.3, .8); css('.dot', { left: 1010 - d / 2 + 'px', top: 930 - d + 'px', width: d + 'px', height: d + 'px', opacity: z, transform: `scale(${mix(9, 1, z)})` });
    css('.cap2', { left: '1080px', top: '560px' }); rise('.cap2', at(t, l2.at + 2.6)); css('.src', { opacity: at(t, l2.at + .8), left: '1082px', top: '826px', width: '640px' });
  },
  why(t) {
    const [l1, l2] = L.why; words($('#why h2'), t, l1.at + .9, .09); const a = l2.at + .1;
    $$('.gate > div').forEach((d, i) => { const k = at(t, l1.at + 1.9 + i * .55), g = at(t, l2.at - .35, .5, io); css(d, { opacity: k * (1 - g), transform: `translateY(${(1 - k) * 30 - g * 40}px)` }); });
    [['.n1', a], ['.n2', a + 1.2], ['.n3', a + 2.4]].forEach(([q, s]) => rise(q, at(t, s)));
    [['.l1', a + .8, 130], ['.l2', a + 2, 280]].forEach(([q, s, n]) => css(q, { strokeDasharray: n, strokeDashoffset: n * (1 - at(t, s, .9, io)) }));
    css('.n3 .ok', { opacity: at(t, a + 2.9, .5) }); css('.n3 .no', { opacity: at(t, a + 3.7, .5) });
    const go = at(t, a + 3.1, .9, io), hit = t - (a + 3.9), back = hit > 0 ? Math.sin(Math.min(hit, .9) * 14) * Math.exp(-hit * 5) * 34 + at(hit, 0, .8) * 60 : 0, c = $('.tok');
    c.setAttribute('cx', 826 + go * 212 - back); c.setAttribute('cy', 172); css(c, { opacity: at(t, a + 2.2, .5) });
    css('#why .bar', { opacity: at(t, a + 3.4, .4), transform: `translateX(${hit > 0 ? Math.sin(hit * 40) * Math.exp(-hit * 6) * 7 : 0}px)` });
    rise('.loss', at(t, l2.at + 4.7)); css('.loss em', { opacity: at(t, l2.at + 5.7, .6) });
  },
  how(t, s) {
    const g = glass.how, u = t - s.start, [a, b, c] = L.how, m = at(t, b.at, 1, io), f = at(t, c.at + .2, 1.3, io); words($('#how h2'), u, .5, .08);
    $$('#how li').forEach((li, i) => { const on = [a.at + 2.4, b.at, c.at][i], nx = [b.at, c.at, 1e9][i], k = at(t, a.at + 1.3 + i * .18), lit = at(t, on, .5) * (1 - at(t, nx, .5)); css(li, { opacity: k * mix(.38, 1, lit), transform: `translateY(${(1 - k) * 30}px)` }); });
    g.cam.yaw = .60 + u * .008 - f * .12; framing(g, .66, .72, .86);
    g.blocks.forEach((q, i) => { const used = i < 3; q.grow = at(u, .6 + i * .14, 1.4) * (used ? mix(1, .1, f) : 1); q.glow = used ? m * (1 - f) : 0; q.alpha = used ? 1 : mix(1, .5, m * (1 - f)); });
    g.line = 1.02; g.lineOn = m * (1 - f); paint(g, t, PAPER, 0);
  },
  trust(t, s) {
    const u = t - s.start, a = L.trust[0], n = Math.round(38 * at(t, a.at + 1.4, 1.8)); $('.huge').textContent = n; rise('.huge', at(u, .5)); rise('#trust .l p', at(u, .9));
    const f = [.42, .53, .66, .74]; $$('#trust li').forEach((li, i) => { const w = a.at + a.dur * f[i] - (i === 2 ? .2 : 0); rise(li, at(t, w)); css($('span', li), { opacity: at(t, w + .5, .5) }); });
  },
  who(t, s) {
    const [a, b] = L.who; words($('#who h2'), t - s.start, .4, .07); const f = [a.at + 1, b.at, b.at + b.dur * .28, b.at + b.dur * .52];
    $$('.cols > div').forEach((d, i) => { rise(d, at(t, f[i])); $$('path', d).forEach((p) => { const n = p.__n ||= p.getTotalLength(); css(p, { strokeDasharray: n, strokeDashoffset: n * (1 - at(t, f[i] + .15, 1.4, io)) }); }); });
  },
  stellar(t, s) {
    const u = t - s.start, a = L.stellar[0]; rise('#stellar-s .stl', at(u, .4, 1), 50); $$('.g > div').forEach((d, i) => rise(d, at(t, a.at + a.dur * [.12, .3, .57, .76][i])));
  },
  close(t, s) {
    const g = glass.close, u = t - s.start, l = L.close[1], k = at(t, l.at - .75, .7, io); g.cam.yaw = .82 - u * .018; framing(g, .6, .76, .93);
    g.blocks.forEach((b, i) => (b.grow = at(u, .4 + i * .1, 1.6))); g.line = STAIR_TOP * .533; g.lineOn = at(u, 2, 1); paint(g, t, DEEP, 1);
    words($('#close h1'), u, .7, .1); css('#close h1', { opacity: 1 - k, transform: `translateY(${k * -50}px)` });
    rise('.lk', at(t, l.at - .15)); rise('.tag', at(t, l.at + .15)); rise('.url', at(t, l.at + 1.1)); rise('.git', at(t, l.at + 1.35)); css('.ft', { opacity: at(t, l.at + 1.7) });
  },
};

/* ---------- the MacBook: clips, camera, cursor ---------- */
let CLIPS, CAM, CUR, FAST, M0;
function plan() {
  const [c1, c2, c3] = L.cover, [t1, t2, t3, t4, t5] = L.try, [p1, p2, p3] = L.proof; M0 = scenes.cover.start; const e = (l) => l.at + l.dur, P = PR;
  const open = c1.at + .5, stress = c3.at + 2.6, o0 = t1.at - .8, o1 = t1.at + 1.5, o2 = t2.at - .9, rf = t2.at + 1.2;
  const ap = t3.at + .1, cm = t3.at + 1.45, cr = t3.at + 2.75, fz = t4.at + .35, un = t5.at, wt = t5.at + 1.35, st = wt + 1.5, d0 = p1.at - .9;
  const real = (n, k, a, click, fin, end) => ({ n, a, end, map: [[a, 0], [click, P[k].clickAt], [fin, P[k].doneAt], [end, P[k].t.at(-1)]] });
  const pose = (n, a, d) => ({ n, a, map: [[a, 0], [a + d, 1]], frac: true });
  CLIPS = [pose('home', M0 - 2, 0), pose('cov', open + .12, 0), pose('cov-down', c2.at - 1, 1.3), pose('cov-risk', c3.at - .7, 1.6), pose('risk2', stress + .1, 0),
    real('p-open', 'p-open', o0, o1, o2, o2 + .3), real('p-refuse', 'p-refuse', o2 + .4, rf, rf + 1, t3.at - .1), real('p-approve', 'p-approve', ap, ap + .45, ap + 1.05, ap + 1.25), real('p-commit', 'p-commit', cm, cm + .45, cm + 1.05, cm + 1.2),
    real('p-crash', 'p-crash', cr, cr + .4, cr + 1.05, cr + 1.3), real('p-freeze', 'p-freeze', fz - .1, fz + .7, fz + 1.7, un - .1), real('p-unfreeze', 'p-unfreeze', un, un + .5, un + 1.05, un + 1.25),
    { n: 'p-wait', a: wt, map: [[wt, 0], [st - .1, 1]], frac: true }, real('p-settle', 'p-settle', st, st + .5, st + 1.2, st + 1.6), pose('p-result', st + 1.8, .4),
    pose('duo', d0, 0), pose('duo-play', p1.at + .9, p1.dur - .9), pose('duo-down', p2.at - .35, .8)];
  const W = { z: .8, x: 720, y: 500 };
  CAM = [[M0, W], [open + .5, W], [open + 1.7, { z: 1.24, x: 720, y: 470 }], [c2.at - 1, { z: 1.24, x: 720, y: 470 }], [c2.at + .4, { z: 1.72, x: 500, y: 390 }], [e(c2) + .1, { z: 1.76, x: 510, y: 390 }], [c3.at + .5, { z: 1.16, x: 720, y: 430 }], [stress + .3, { z: 1.2, x: 700, y: 430 }], [stress + 1.6, { z: 1.5, x: 640, y: 390 }], [e(c3) + .3, { z: 1.5, x: 650, y: 390 }],
    [o0 + .5, W], [o1 - .5, W], [o1 + .9, { z: 1.2, x: 720, y: 560 }], [t2.at, { z: 1.45, x: 640, y: 560 }], [t3.at - .2, { z: 1.45, x: 640, y: 560 }], [ap + .9, { z: 1.2, x: 720, y: 520 }], [fz - .3, { z: 1.2, x: 720, y: 520 }], [fz + 1.6, { z: 1.5, x: 640, y: 490 }], [un, { z: 1.52, x: 640, y: 490 }], [st, { z: 1.45, x: 640, y: 500 }], [st + 2.2, { z: 1.2, x: 720, y: 520 }], [d0 - .5, { z: 1.2, x: 720, y: 520 }],
    [d0 + 1, { z: 1.12, x: 720, y: 540 }], [p2.at - .5, { z: 1.16, x: 720, y: 560 }], [p2.at + .7, { z: 1.95, x: 440, y: 690 }], [p3.at - .5, { z: 1.98, x: 440, y: 690 }], [p3.at + .6, { z: 1.95, x: 1000, y: 690 }], [e(p3) + .5, { z: 1.95, x: 1000, y: 690 }], [e(p3) + 1.7, W]];
  const xy = (k) => P[k].click.slice(0, 2), pre = PO.presets[3];
  CUR = [[M0 + 1, 760, 700], [open - .15, ...PO.explore.slice(0, 2), open], [open + .6, 330, 640], [c2.at - 1, 900, 620], [c2.at + 1, 1010, 600], [c3.at + 1, 800, 420], [stress - .25, pre[1], pre[2], stress], [stress + 1.2, 1180, 480], [o0, 620, 640], [o1 - .2, ...xy('p-open'), o1], [o1 + .6, ...xy('p-open')], [rf - .3, ...xy('p-refuse'), rf], [rf + .5, ...xy('p-refuse')],
    [ap + .35, ...xy('p-approve'), ap + .45], [cm + .35, ...xy('p-commit'), cm + .45], [cr + .3, ...xy('p-crash'), cr + .4], [fz + .55, ...xy('p-freeze'), fz + .7], [un + .4, ...xy('p-unfreeze'), un + .5], [st + .4, ...xy('p-settle'), st + .5], [st + 1.4, 500, 700], [p1.at + .7, PO.play[0], PO.play[1], p1.at + .85], [p1.at + 2, 1400, 420]];
  FAST = [[o1 + .1, o2], [ap + .5, fz], [fz + .75, fz + 1.7], [un + .5, st + 1.2]];
  window.CLICKS = CUR.filter((c) => c[3]).map((c) => c[3]);
}
const seg = (ks, t) => { let i = 0; while (i < ks.length - 1 && ks[i + 1][0] <= t) i++; return [ks[i], ks[i + 1] || ks[i], ks[i + 1] ? cl((t - ks[i][0]) / (ks[i + 1][0] - ks[i][0])) : 0]; };
const cache = new Map();
async function put(img, c, t) {
  const m = META[c.n === 'duo-play' ? 'duo' : c.n], [a, b, k] = seg(c.map, t), v = t >= c.map.at(-1)[0] ? c.map.at(-1)[1] : mix(a[1], b[1], k); let i;
  if (c.frac) i = c.map.at(-1)[0] <= c.map[0][0] ? 0 : Math.round(v * (m.n - 1)); else { const ts = PR[c.n].t; i = ts.findIndex((x) => x > v); i = i < 0 ? ts.length - 1 : Math.max(0, i - 1); }
  const src = `/clips/${m.dir}/${String(Math.max(0, i)).padStart(4, '0')}.jpg`; if (img.dataset.s !== src) { img.dataset.s = src; img.src = src; await img.decode(); }
}
async function mac(t) {
  const [a, b, k] = seg(CAM, t), e = k * k * (3 - 2 * k), q = (n) => mix(a[1][n], b[1][n], e); let z = Math.exp(mix(Math.log(a[1].z), Math.log(b[1].z), e)), x = q('x'), y = q('y');
  const inn = at(t, M0 + .05, 1.5), lid = at(t, M0 + .15, 1.5, io); y -= (1 - inn) * 260;
  css('.rig', { transform: `translate(${960 - (x + 22) * z}px, ${510 - (y + 26) * z}px) scale(${z})` }); css('.lid', { transform: lid >= 1 ? 'none' : `perspective(2600px) rotateX(${(1 - lid) * -86}deg)` });
  let i = CLIPS.findLastIndex((c) => c.a <= t); const c = CLIPS[i], prev = CLIPS[i - 1], f = cl((t - c.a) / (/duo-play|cov-down|cov-risk/.test(c.n) ? .001 : .22)), [A0, B0] = [$('#im0'), $('#im1')];
  await put(B0, c, t); css(B0, { opacity: f }); if (prev && f < 1) await put(A0, prev, c.a); css(A0, { opacity: prev && f < 1 ? 1 : 0 });
  $('.scr .bar span').textContent = 'standby-phi.vercel.app' + (t < CLIPS[1].a ? '' : c.n.startsWith('p-') ? '/#/app/practice' : c.n.startsWith('duo') ? '/#/app/proof' : '/#/app/overview');
  const [p, n, r] = seg(CUR, t), h = io(r), cx = mix(p[1], n[1], h), cy = mix(p[2], n[2], h), hit = [p[3], n[3]].filter((v) => v && t >= v).at(-1), pk = hit ? cl((t - hit) / .55) : 1;
  const show = at(t, M0 + 1.4, .4) * (1 - at(t, CUR.at(-1)[0], .5)); css('#cur', { opacity: show, transform: `translate(${cx - 3}px,${cy - 2}px) scale(${1 - .18 * Math.sin(Math.PI * cl(pk * 2))})` }); css('#ping', { opacity: pk < 1 ? 1 - pk : 0, transform: `translate(${cx}px,${cy}px) scale(${.2 + out(pk) * .9})` });
  css('.fast', { opacity: Math.max(...FAST.map(([u, v]) => at(t, u, .2) * (1 - at(t, v, .2)))) });
}

/* ---------- captions ---------- */
let CAPS;
function captions() { CAPS = T.lines.flatMap((l) => { const parts = []; for (const s of l.text.match(/[^.?!]+[.?!]+/g).map((x) => x.trim())) { const w = parts.at(-1); if (w && (w + ' ' + s).length < 80) parts[parts.length - 1] = w + ' ' + s; else parts.push(s); }
  const n = parts.join('').length; let a = l.at; return parts.map((p) => { const d = (l.dur * p.length) / n, r = [a, a + d, p]; a += d; return r; }); }); CAPS.forEach((c, i) => (c[1] = Math.min(c[1] + .45, CAPS[i + 1]?.[0] ?? 1e9))); }

const ORDER = [['hook', 'hook'], ['title', 'title'], ['stat', 'stat'], ['why', 'why'], ['how', 'how'], ['mac', 'cover', 'proof'], ['trust', 'trust'], ['who', 'who'], ['stellar-s', 'stellar'], ['close', 'close']];
window.seek = async (t) => {
  for (const [i, [id, a, b]] of ORDER.entries()) {
    const s = { start: scenes[a].start, end: scenes[b || a].end }, el = document.getElementById(id), W = .5, on = t >= s.start - W && t < s.end + W; el.style.visibility = on ? 'visible' : 'hidden'; if (!on) continue;
    const k = i ? io((t - s.start + W) / (2 * W)) : 1, X = mix(2320, -20, k); el.style.clipPath = k < 1 ? `polygon(${X}px 0, 100% 0, 100% 100%, ${X - 380}px 100%)` : 'none'; // wipes lean like the mark
    const g = i < ORDER.length - 1 ? io((t - s.end + W) / (2 * W)) : 0; el.style.transform = `translateX(${(1 - k) * 160 - g * 160}px)`;
    if (id === 'mac') await mac(t); else SC[a](t, s);
  }
  const c = CAPS.find((x) => t >= x[0] && t < x[1]), sp = $('#sub span'); sp.textContent = c ? c[2] : ''; sp.style.opacity = c ? cl((t - c[0]) / .12) : 0;
  const end = T.total; css('#film', { opacity: 1 - cl((t - end + .7) / .6) });
};
window.ready = (async () => {
  [T, PR, PO, META] = await Promise.all(['timing', 'practice', 'posed', 'clips'].map((f) => fetch(`/data/${f}.json`).then((r) => r.json()))); META.duo.dir = 'duo'; 
  L = {}; T.lines.forEach((l) => (L[l.scene] ||= []).push(l)); scenes = Object.fromEntries(T.scenes.map((s) => [s.id, s]));
  stairs('title', STAIR); stairs('how', STAIR.slice(2).map((b) => ({ ...b, x: b.x - .5 }))); stairs('close', STAIR); plan(); captions(); await document.fonts.ready; await Promise.all(['500 80px Newsreader', '400 60px Newsreader', '500 30px "Hanken Grotesk"', '600 30px "Hanken Grotesk"'].map((f) => document.fonts.load(f))); window.CAPTIONS = CAPS; return T.total;
})();
