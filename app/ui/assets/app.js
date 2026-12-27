// Standby frontend. Marketing site (#/, #/docs) and app (#/app/*) in one hash-routed page.
// Data: /api/state (live testnet reads), /api/issuer (Horizon + asset contract), /api/provider/* (demo signer).
'use strict';

const FILL_AT = 195;
const POLL_MS = 6000;
// Iona's real auction on testnet, used for the replay and the scroll story.
const IONA = { lotBase: 7800, bidBase: 4000, nav: 0.55, filler: 'Northwind', fillAt: 196 };

const $ = (id) => document.getElementById(id);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const usd = (n, d = 0) => (n == null ? '—' : '$' + fmt(n, d));
const short = (a, n = 5) => (a ? `${a.slice(0, n)}…${a.slice(-4)}` : '');
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
const X = 'https://stellar.expert/explorer/testnet';
const txUrl = (h) => `${X}/tx/${h}`, ctUrl = (id) => `${X}/contract/${id}`, acUrl = (id) => `${X}/account/${id}`;
const icon = (name, cls = '') => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
const hashLink = (h, n = 6) => (h ? `<a class="hash" href="${txUrl(h)}" target="_blank" rel="noopener">${h.slice(0, n)}…${h.slice(-4)}${icon('ext')}</a>` : '<span class="muted">—</span>');
function setHTML(el, html) { if (el && el._h !== html) { el._h = html; el.innerHTML = html; } }

const RO = document.documentElement.hasAttribute('data-readonly'); // public copy: no signing controls
let S = null, I = null;               // latest /api/state and /api/issuer
let page = 'home';
let who = localStorage.getItem('standby.who') || 'northwind';
if (RO && who === 'wallet') who = 'northwind';
let actTab = 'commit', busy = false;

/* ---------- theme ------------------------------------------------------------------------- */
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('standby.theme', t);
  document.querySelector('meta[name=theme-color]').content = t === 'light' ? '#f5f2ea' : '#121110';
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-theme-toggle]')) setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
});

/* ---------- identity art -------------------------------------------------------------------- */
function hue(str) { let h = 0; for (const c of str || '') h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; }
function avatar(name, addr, size = 40) {
  const h = hue(addr || name);
  return `<span class="avatar" style="width:${size}px;height:${size}px;border-radius:50%;font-size:${size * 0.38}px;background:hsl(${h} 28% 40%)">${esc((name || '?')[0].toUpperCase())}</span>`;
}

/* ---------- derived data -------------------------------------------------------------------- */
const auctions = (s) => s.borrowers.filter((b) => b.auction);
const providers = (s) => (s.v2?.providers || []).filter((p) => p.commitment);
const queue = (s) => providers(s).slice().sort((a, b) => a.commitment.discountBps - b.commitment.discountBps);
const nextFiller = (s, need = 0) => s.v2?.market?.paused ? null : queue(s).find((p) => !p.frozen && p.commitment.available > 0 && p.commitment.available >= need);
// Mirrors the vault's plan: cheapest first, each provider fills the whole percent of what is left its capital covers.
const fillPlan = (s, bid) => {
  if (s.v2?.market?.paused) return null;
  let left = bid; const plan = [];
  for (const p of queue(s)) {
    if (left <= 0) break;
    const av = p.commitment.available; if (av <= 0 || p.frozen) continue;
    const pct = av >= left ? 100 : Math.floor(av * 100 / left); if (!pct) continue;
    plan.push({ p, pct }); left = pct === 100 ? 0 : left - Math.ceil(left * pct) / 100;
  }
  return left > 0 ? null : plan;
};
const planText = (plan) => !plan ? (S?.v2?.market?.paused ? '<span class="c-red">paused by issuer freeze</span>' : '<span class="c-red">no capacity</span>') : plan.map(({ p, pct }, i) =>
  `${esc(cap(p.name))} ${plan.length > 1 ? (i === plan.length - 1 && i > 0 ? 'rest ' : `${pct}% `) : ''}· ${(p.commitment.discountBps / 100).toFixed(2)}%`).join(' + ');
const fills = (s) => s.txlog.filter((t) => /StandbyVault.*execute/.test(t.step) && t.hash && t.status === 'SUCCESS');
function navHistory(s) {
  const pts = [];
  for (const t of s.txlog) {
    const m = /NAV (?:markdown|reset) TBENJI ([\d.?]+) -> ([\d.]+)/.exec(t.step);
    if (!m) continue;
    if (!pts.length && m[1] !== '?') pts.push({ v: +m[1] });
    if (pts[pts.length - 1].v !== +m[2]) pts.push({ v: +m[2] });
  }
  if (s.nav != null && (!pts.length || pts[pts.length - 1].v !== s.nav)) pts.push({ v: s.nav });
  return pts;
}
function curve(a, nav, t) {
  return { lot: a.lotBase * nav * Math.min(Math.max(t, 0) / 200, 1), bid: a.bidBase * (t <= 200 ? 1 : Math.max(0, 1 - (t - 200) / 200)) };
}
function status(b) {
  if (b.auction) return ['warn', 'In auction'];
  if (!b.debt && b.collateral < 1) return ['dim', 'Liquidated'];
  if (!b.debt) return ['dim', 'No debt'];
  if (b.health != null && b.health < 1) return ['bad', 'Liquidatable'];
  return ['good', 'Healthy'];
}
const roleOf = (name) => (S?.borrowers?.some((b) => b.demo && b.who === name) ? 'Borrower' : 0) || ({ meridian: 'Provider', northwind: 'Provider', atlas: 'Provider', cora: 'Borrower', dario: 'Borrower', asha: 'Borrower', bela: 'Borrower', vulture: 'Liquidator', hana: 'Borrower', elio: 'Borrower', femi: 'Borrower', gala: 'Borrower', ivy: 'Borrower', ivan: 'Borrower', iris: 'Borrower', iona: 'Borrower' }[name] || 'Holder');

/* ---------- charts -------------------------------------------------------------------------- */
/* ---------- exit depth: TUSDC you can exit, against discount ---------------------------------- */
// Eligible = available capital (not under notice) from providers the issuer hasn't frozen, in an open market.
function depth(s, off) {
  const m = s.v2?.market, paused = !!m?.paused;
  const ps = providers(s).filter((p) => p.commitment.available > 0).sort((a, b) => a.commitment.discountBps - b.commitment.discountBps);
  const ok = paused ? [] : ps.filter((p) => !p.frozen && !off?.has(p.name)), frozen = paused ? ps : ps.filter((p) => p.frozen);
  let cum = 0; const steps = ok.map((p) => ({ p, bps: p.commitment.discountBps, amt: p.commitment.available, from: cum, to: (cum += p.commitment.available) }));
  const within = (bps) => steps.filter((x) => x.bps <= bps).reduce((t, x) => t + x.amt, 0);
  return { steps, frozen, total: cum, paused, maxBps: steps.length ? steps[steps.length - 1].bps : 0, within, debt: s.coverage?.outstanding || 0 };
}
function depthHeadline(s) {
  const d = depth(s);
  if (d.paused) return `<div class="depth-head"><span class="k">Guaranteed exit · TBENJI</span><b class="c-red">Paused</b><small>${esc(s.v2.market.reason)}. No exit until the freeze is lifted.</small></div>`;
  return `<div class="depth-head"><span class="k">Guaranteed exit · TBENJI</span><b class="num">${fmt(d.total)}<small> TUSDC</small></b>
    <small>within <b class="num">${(d.maxBps / 100).toFixed(2)}%</b> of NAV · ${d.debt > 0 ? `<b class="num ${d.total >= d.debt ? 'c-signal' : 'c-amber'}">${fmt(d.total / d.debt, 2)}×</b> the TBENJI-backed debt · ` : ''}${d.steps.length} approved provider${d.steps.length === 1 ? '' : 's'}${d.within(200) && d.within(200) < d.total ? ` · ${fmt(d.within(200))} within 2.00%` : ''}${d.frozen.length ? ` · <span class="c-amber">${d.frozen.length} frozen, excluded</span>` : ''}</small></div>`;
}
function depthChart(s, o = {}) {
  const d = depth(s), W = o.w || 760, H = o.h || 300, sm = W < 500, P = { l: sm ? 46 : 74, r: 16, t: 40, b: 48 };
  const maxX = Math.max(400, Math.ceil((Math.max(d.maxBps, ...d.frozen.map((p) => p.commitment.discountBps)) + 100) / 100) * 100);
  const ghost = d.frozen.reduce((t, p) => t + p.commitment.available, 0);
  const { top, ticks: yt } = niceTicks(Math.max(d.total + ghost, d.debt, 1000) * 1.05);
  const x = (bps) => P.l + (bps / maxX) * (W - P.l - P.r), y = (v) => H - P.b - (v / top) * (H - P.t - P.b);
  // stepped path: flat at the running total, rising at each provider's quote
  let path = `M${x(0)},${y(0)}`; for (const st of d.steps) path += ` H${x(st.bps)} V${y(st.to)}`; path += ` H${x(maxX)}`;
  const area = d.steps.length ? `${path} V${y(0)} Z` : '';
  const xt = []; for (let b = 0; b <= maxX; b += 100) xt.push(b);
  const tag = (cx, ty, text, cls = '') => { const w = text.length * (sm ? 7.4 : 7) + 18, lx = Math.max(P.l + 4, Math.min(cx - w / 2, W - P.r - w));
    return `<g class="tag ${cls}"><rect x="${lx}" y="${ty}" width="${w}" height="24" rx="4"/><text x="${lx + w / 2}" y="${ty + 16}" text-anchor="middle">${text}</text></g>`; };
  const labels = d.steps.map((st) => `<circle class="depth-dot" cx="${x(st.bps)}" cy="${y(st.to)}" r="4"/>${tag(x(st.bps), Math.max(4, y(st.to) - 34), `${esc(cap(st.p.name))} ${(st.bps / 100).toFixed(2)}%`)}`).join('');
  // frozen capital: a ghost step on top, so you can see what the freeze took away
  let fz = '', base = d.total;
  for (const p of d.frozen) { const bps = p.commitment.discountBps, to = base + p.commitment.available;
    fz += `<path class="depth-frozen" d="M${x(bps)},${y(base)} V${y(to)} H${x(maxX)}"/>${tag(x(bps), Math.max(4, y(to) - 34), `${esc(cap(p.name))} ${d.paused ? 'paused' : 'frozen'}`, 'amber')}`; base = to; }
  const debt = d.debt > 0 ? `<line class="depth-debt" x1="${P.l}" x2="${W - P.r}" y1="${y(d.debt)}" y2="${y(d.debt)}"/><text class="depth-debt-l" x="${P.l + 10}" y="${y(d.debt) - 8}">Debt to cover · ${usd(d.debt)}</text>` : '';
  return `<svg class="chart depth" viewBox="0 0 ${W} ${H}" role="img" aria-label="Exit depth: ${fmt(d.total)} TUSDC within ${(d.maxBps / 100).toFixed(2)}% of NAV">
    <g class="axis">${yt.map((v) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${P.l - 10}" y="${y(v) + 4}" text-anchor="end">${sm ? kLabel(v) : fmt(v)}</text>`).join('')}
      ${xt.map((b) => `<line x1="${x(b)}" x2="${x(b)}" y1="${P.t}" y2="${H - P.b}"/><text x="${x(b)}" y="${H - P.b + 18}" text-anchor="middle">${(b / 100).toFixed(0)}%</text>`).join('')}
      <text class="ax" x="${(P.l + W - P.r) / 2}" y="${H - 6}" text-anchor="middle">Discount to NAV</text>${sm ? '' : `<text class="ax" transform="translate(12 ${(P.t + H - P.b) / 2}) rotate(-90)" text-anchor="middle">Available TUSDC</text>`}</g>
    ${area ? `<path class="depth-area" d="${area}"/>` : ''}${debt}${fz}
    ${d.steps.length ? `<path class="depth-line" d="${path}"/>` : `<text class="lbl ${d.paused ? 'red' : 'muted'}" x="${W / 2}" y="${H / 2}" text-anchor="middle">${d.paused ? 'Market paused: no eligible exit' : 'No committed capital'}</text>`}
    ${labels}</svg>`;
}
// hero certificate: the guarantee as a live document, numbered by ledger
function renderCert(s) {
  const d = depth(s), tone = d.paused ? 'red' : d.frozen.length ? 'amber' : 'green';
  $('hc-light').className = `light ${tone}`; $('hc-no').textContent = fmt(s.latestLedger); $('hc-vault').textContent = short(s.v2.id);
  $('hero-cert').classList.toggle('paused', d.paused);
  $('hc-label').textContent = d.paused ? 'Guarantee suspended' : 'Guaranteed exit, available now';
  $('hc-big').innerHTML = d.paused ? 'Paused' : `${fmt(d.total)}<small>TUSDC</small>`;
  $('hc-within').innerHTML = d.paused ? `${esc(s.v2.market.reason)}. No exit until the issuer lifts the freeze.` : `within <b>${(d.maxBps / 100).toFixed(2)}%</b> of NAV, filled in one transaction`;
  const r = d.debt ? d.total / d.debt : 0;
  $('hc-cover').textContent = d.debt ? `${fmt(r, 2)}×` : '—'; $('hc-cover').className = `v ${r >= 1 ? 'good' : 'warn'}`;
  $('hc-prov').textContent = `${d.steps.length}${d.frozen.length ? ` · ${d.frozen.length} frozen` : ''}`; $('hc-prov').className = `v ${d.frozen.length ? 'warn' : ''}`;
  $('hc-best').textContent = d.steps.length ? `${(d.steps[0].bps / 100).toFixed(2)}%` : '—';
  setHTML($('hc-chart'), depthChart(s, innerWidth < 720 ? { w: 400, h: 260 } : { w: 560, h: 230 }));
}
function depthPanel(s) {
  return `<div class="panel depth-panel"><div class="panel-head"><div>${depthHeadline(s)}</div>
      <div class="end"><span class="muted mono" style="font-size:11px">as of ledger ${fmt(s.latestLedger)} · <a class="hash" href="${ctUrl(s.v2.id)}" target="_blank" rel="noopener">vault ${short(s.v2.id)}</a></span></div></div>
    ${depthChart(s, innerWidth < 720 ? { w: 400, h: 300 } : innerWidth >= 1100 ? { w: 1120, h: 320 } : {})}
    <div class="legend"><span><i style="background:var(--signal)"></i>Eligible capital</span><span><i style="background:var(--muted)"></i>Debt to cover</span>${depth(s).frozen.length ? '<span><i style="background:var(--amber)"></i>Frozen by issuer, excluded</span>' : ''}</div></div>`;
}

// round axis ticks: 0, 2k, 4k, 6k rather than 0, 1.7k, 3.4k
function niceTicks(max, n = 4) {
  const raw = max / n, mag = 10 ** Math.floor(Math.log10(raw || 1));
  const step = [1, 2, 2.5, 4, 5, 10].map((k) => k * mag).find((k) => k >= raw) || 10 * mag;
  const top = Math.ceil(max / step) * step, out = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(v);
  return { top, ticks: out };
}
const kLabel = (v) => (v === 0 ? '0' : v >= 1000 ? `${+(v / 1000).toFixed(1)}k` : fmt(v));

function auctionChart(a, nav, o = {}) {
  const W = o.w || 760, H = o.h || 320, P = { l: 56, r: 16, t: 24, b: 34 }, AT = o.at ?? a.check?.settleAt ?? FILL_AT;
  const { top, ticks: yt } = niceTicks(Math.max(a.lotBase * nav, a.bidBase) * 1.08 || 1);
  const x = (t) => P.l + (t / 400) * (W - P.l - P.r);
  const y = (v) => H - P.b - (v / top) * (H - P.t - P.b);
  const N = o.n || 120, lot = [], bid = [], prof = [];
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * 400, c = curve(a, nav, t);
    lot.push(`${x(t).toFixed(1)},${y(c.lot).toFixed(1)}`); bid.push(`${x(t).toFixed(1)},${y(c.bid).toFixed(1)}`);
    if (c.lot >= c.bid) prof.push([t, c]);
  }
  const profit = prof.length > 1 ? `<polygon class="profit" points="${prof.map(([t, c]) => `${x(t)},${y(c.lot)}`).concat(prof.slice().reverse().map(([t, c]) => `${x(t)},${y(c.bid)}`)).join(' ')}"/>` : '';
  const now = Math.min(Math.max(o.now ?? a.elapsed ?? 0, 0), 400), cn = curve(a, nav, now);
  let loss = '';
  if (o.loss && now > 200) {
    const pts = []; for (let t = 200; t <= now; t += 4) pts.push([t, curve(a, nav, t).bid]);
    pts.push([now, cn.bid]);
    loss = `<polygon class="loss" points="${[`${x(200)},${y(a.bidBase)}`, ...pts.map(([t]) => `${x(t)},${y(a.bidBase)}`), ...pts.slice().reverse().map(([t, v]) => `${x(t)},${y(v)}`)].join(' ')}"/>
      <text class="lbl red" x="${x((200 + now) / 2)}" y="${y(a.bidBase) - 8}" text-anchor="middle">BAD DEBT ${fmt(a.bidBase - cn.bid)}</text>`;
  }
  const filled = o.filled ? `<circle class="core" cx="${x(o.filled)}" cy="${y(curve(a, nav, o.filled).lot)}" r="7" style="fill:var(--signal)"/><text class="lbl sig" x="${x(o.filled) + 12}" y="${y(curve(a, nav, o.filled).lot) + 4}">FILLED</text>` : '';
  return `<g class="axis">${yt.map((v) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${P.l - 10}" y="${y(v) + 4}" text-anchor="end">${v ? '$' : ''}${kLabel(v)}</text>`).join('')}
      ${[0, 100, 200, 300, 400].map((t) => `<text x="${x(t)}" y="${H - 10}" text-anchor="middle">+${t}</text>`).join('')}</g>
    <rect class="band" x="${x(AT - 5)}" y="${P.t}" width="${x(AT + 5) - x(AT - 5)}" height="${H - P.t - P.b}"/>
    <line class="band-line" x1="${x(AT)}" x2="${x(AT)}" y1="${P.t}" y2="${H - P.b}"/>
    <text class="lbl sig" x="${x(AT)}" y="${P.t - 8}" text-anchor="middle">${o.mark || 'STANDBY SETTLES'} · +${AT}</text>
    ${profit}${loss}
    <polyline class="bid ${o.animate ? 'draw' : ''}" points="${bid.join(' ')}"/>
    <polyline class="lot ${o.animate ? 'draw' : ''}" points="${lot.join(' ')}"/>
    ${o.hideNow ? '' : `<g class="now"><line x1="${x(now)}" x2="${x(now)}" y1="${P.t}" y2="${H - P.b}" stroke-dasharray="3 3"/>
      <circle class="halo" cx="${x(now)}" cy="${y(cn.lot)}" r="5"/><circle class="core" cx="${x(now)}" cy="${y(cn.lot)}" r="5"/>
      <text class="lbl" x="${x(now) + (now > 330 ? -8 : 8)}" y="${H - P.b - 8}" text-anchor="${now > 330 ? 'end' : 'start'}">NOW +${Math.round(now)}</text></g>`}
    ${filled}`;
}
function spark(vals) {
  if (!vals || vals.length < 2) return '';
  const W = 90, H = 34, mn = Math.min(...vals), mx = Math.max(...vals), r = mx - mn || 1, step = W / (vals.length - 1);
  let d = ''; vals.forEach((v, i) => { const yy = H - 3 - ((v - mn) / r) * (H - 6); d += i ? ` H${i * step} V${yy}` : `M0 ${yy}`; });
  return `<svg class="spark" viewBox="0 0 ${W} ${H}"><path d="${d}"/></svg>`;
}

/* ---------- toasts & modal ------------------------------------------------------------------ */
function toast(title, body, err) {
  const t = document.createElement('div');
  t.className = 'toast' + (err ? ' err' : '');
  t.innerHTML = `<span class="t-ic">${icon(err ? 'x' : 'check')}</span><div><b>${esc(title)}</b><span>${body}</span></div>`;
  $('toasts').appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, err ? 8000 : 6500);
}
function modal(html) {
  const scrim = document.createElement('div'); scrim.className = 'scrim';
  scrim.innerHTML = `<div class="modal">${html}</div>`; document.body.appendChild(scrim);
  return { el: scrim, close: () => scrim.remove() };
}

/* ---------- header live state --------------------------------------------------------------- */
function renderTop(s) {
  $$('.live-dot').forEach((d) => d.classList.remove('off'));
  $$('.live-txt').forEach((t) => (t.textContent = 'Stellar Testnet'));
  const l = $('ledger');
  if (l.textContent !== fmt(s.latestLedger)) { l.textContent = fmt(s.latestLedger); l.classList.add('bump'); setTimeout(() => l.classList.remove('bump'), 600); }
}
window.addEventListener('scroll', () => { $('site-top').classList.toggle('clear', window.scrollY < 20 && page === 'home'); }, { passive: true });

/* =========================== SITE =========================== */
// Hero product window: the live auction if one is open, else a replay of Iona's real fill.
let heroT = 0, heroHold = 0, heroLast = 0;
function heroFrame(ts) {
  requestAnimationFrame(heroFrame);
  if (page !== 'home' || ts - heroLast < 33) return;
  const dt = heroLast ? (ts - heroLast) / 1000 : 0; heroLast = ts;
  const live = S && liveAuction(S);
  let a, nav, t, filled = 0, label;
  if (live) {
    a = live.auction; nav = S.nav; t = a.elapsed;
    $('hw-title').textContent = `Live auction · ${cap(live.who)}`;
    $('hw-sub').textContent = `opened ledger ${fmt(a.block)} · settles in ${Math.max(0, (a.check?.settleAt || FILL_AT) - t)} ledgers`;
    $('hw-pill').innerHTML = '<span class="dot amber"></span>Live'; $('hw-pill').className = 'pill warn';
  } else {
    a = IONA; nav = IONA.nav;
    if (heroHold > 0) { heroHold -= dt; if (heroHold <= 0) heroT = 0; }
    else { heroT += dt * 30; if (heroT >= IONA.fillAt) { heroT = IONA.fillAt; heroHold = 3.2; } }
    t = heroT; if (t >= IONA.fillAt) filled = IONA.fillAt;
    $('hw-title').textContent = 'Liquidation replay';
    $('hw-sub').textContent = 'Iona · filled by vault v2 on Stellar testnet';
    $('hw-pill').innerHTML = '<span class="dot"></span>Replay'; $('hw-pill').className = 'pill good';
  }
  const svg = $('hw-chart');
  const r = svg.getBoundingClientRect(); if (r.bottom < 0 || r.top > innerHeight) return;
  svg.innerHTML = auctionChart(a, nav, { now: t, n: 80, filled, h: 300 });
  const c = curve(a, nav, t), edge = c.bid ? c.lot / c.bid - 1 : 0;
  setHTML($('hw-facts'), `
    <div class="row"><span>Ledger</span><span>+${Math.round(t)}</span></div>
    <div class="row"><span>Collateral value</span><span>${usd(c.lot)}</span></div>
    <div class="row"><span>Debt to repay</span><span>${usd(c.bid)}</span></div>
    <div class="row"><span>Filler edge</span><span class="${edge >= 0 ? 'c-signal' : 'c-red'}">${edge >= 0 ? '+' : ''}${fmt(edge * 100, 1)}%</span></div>
    <div class="row"><span>Vault says</span><span>${filled ? '<span class="pill good">Filled</span>' : t < FILL_AT ? '<span class="pill dim">TooEarly</span>' : '<span class="pill good">Ready</span>'}</span></div>
    <div class="row"><span>Filled by</span><span>${filled ? `${IONA.filler} · 1.50%` : live ? planText(fillPlan(S, a.bidBase)) : '—'}</span></div>
    <div class="row"><span>Bad debt</span><span class="c-signal">${filled ? '0 TUSDC' : '—'}</span></div>`);
}

// Scroll story: each step sets a target ledger; the chart eases toward it.
let storyT = 0, storyTarget = 2, storyLast = 0;
function storyFrame(ts) {
  requestAnimationFrame(storyFrame);
  const dt = storyLast ? Math.min(0.25, (ts - storyLast) / 1000) : 0.016; storyLast = ts;
  if (page !== 'home') return;
  const svg = $('st-chart'), r = svg.getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight) return;
  if (Math.abs(storyTarget - storyT) < 0.5 && svg._t === storyTarget) return;
  storyT += (storyTarget - storyT) * (1 - Math.exp(-dt * 5));
  if (Math.abs(storyTarget - storyT) < 0.5) storyT = storyTarget;
  svg._t = storyT === storyTarget ? storyTarget : null;
  const t = storyT, a = IONA, nav = IONA.nav, c = curve(a, nav, t);
  svg.innerHTML = auctionChart(a, nav, { now: t, n: 90, loss: true, filled: storyTarget === 196 && t > 194 ? 196 : 0 });
  $('st-pill').textContent = `Ledger +${Math.round(t)}`;
  const edge = c.bid ? c.lot / c.bid - 1 : 0, bad = Math.max(0, a.bidBase - c.bid);
  setHTML($('st-read'), `<div><span>Lot value</span><b>${usd(c.lot)}</b></div><div><span>Debt bid</span><b>${usd(c.bid)}</b></div>
    <div><span>Filler edge</span><b class="${edge >= 0 ? 'c-signal' : 'c-red'}">${edge >= 0 ? '+' : ''}${fmt(edge * 100, 0)}%</b></div>
    <div><span>Bad debt</span><b class="${bad > 0 ? 'c-red' : 'c-signal'}">${fmt(bad)}</b></div>`);
}
const stepObs = new IntersectionObserver((es) => {
  es.forEach((e) => { if (e.isIntersecting) { $$('.story .s').forEach((s) => s.classList.toggle('on', s === e.target)); storyTarget = Number(e.target.dataset.t); } });
}, { rootMargin: '-45% 0px -45% 0px' });
$$('.story .s').forEach((s) => stepObs.observe(s));
const revealObs = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); revealObs.unobserve(e.target); } }), { rootMargin: '0px 0px -8% 0px' });
$$('.reveal').forEach((el) => revealObs.observe(el));

$('aud-seg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-a]'); if (!b) return;
  $$('#aud-seg button').forEach((x) => x.classList.toggle('on', x === b));
  $$('[data-aud]').forEach((p) => { p.hidden = p.dataset.aud !== b.dataset.a; if (!p.hidden) p.classList.add('in'); });
});

function renderHome(s) {
  const items = [
    ...s.cases.map((c) => `<span class="${c.tone === 'good' ? '' : 'bad'}"><b>●</b>${esc(c.title)}</span>`),
    `<span><b>●</b>${fmt(s.v2?.coverage?.available)} TUSDC on standby</span>`, `<span><b>●</b>NAV ${usd(s.nav, 2)}</span>`, `<span><b>●</b>Ledger ${fmt(s.latestLedger)}</span>`,
  ];
  const tk = items.join(''); if ($('ticker').dataset.k !== tk) { $('ticker').dataset.k = tk; $('ticker').innerHTML = tk + tk; }
  const ratio = s.coverage.ratio;
  if (s.v2) setHTML($('home-depth'), depthPanel(s));
  if (s.v2) renderCert(s);
  setHTML($('live-stats'), [
    ['Standby capital', `${fmt(s.coverage.committed)}<small>TUSDC</small>`, `${s.v2?.market?.eligible ?? 0} approved providers on call`, 'good'],
    ['Debt at risk', `${fmt(s.coverage.outstanding)}<small>TUSDC</small>`, 'backed by restricted collateral', ''],
    ['Coverage', ratio == null ? '—' : `${fmt(ratio, 2)}×`, 'standby capital ÷ debt at risk', ''],
    ['Fills on testnet', fmt(fills(s).length), 'one transaction each', ''],
  ].map(([k, v, d, c]) => `<div class="stat ${c}"><div class="k">${k}</div><div class="v">${v}</div><div class="d">${d}</div></div>`).join(''));
  renderDuo(s, $('home-duo'));
  // audience art
  const q = queue(s).filter((p) => p.commitment.available > 0), nf = nextFiller(s);
  setHTML($('art-providers'), `<div class="muted mono" style="font-size:10.5px;letter-spacing:.14em">FILL QUEUE · VAULT V6</div>` + q.map((p, i) => `<div class="row">${avatar(p.name, p.address, 34)}<div><b>${cap(p.name)}</b><small>${fmt(p.commitment.available)} TUSDC available · ${p.commitment.fills} fills</small></div>
      <div class="end" style="text-align:right"><div class="num" style="font-weight:600">${(p.commitment.discountBps / 100).toFixed(2)}%</div>${p === nf ? '<span class="pill good">Next</span>' : `<span class="muted mono" style="font-size:11px">#${i + 1}</span>`}</div></div>`).join('')
    + (q.find((p) => p.commitment.fills) ? `<div class="row" style="border-color:var(--signal-line)"><span class="c-signal">${icon('checkc', 'i')}</span><div><b>${cap(q.find((p) => p.commitment.fills).name)} received ${fmt(q.find((p) => p.commitment.fills).tbenji)} TBENJI</b><small>below NAV, delivered in one transaction</small></div></div>` : ''));
  const r = s.coverage.ratio, pct = r == null ? 100 : Math.min(100, (1 / Math.max(r, 1)) * 100);
  setHTML($('art-pools'), `<div class="muted mono" style="font-size:10.5px;letter-spacing:.14em">COVERAGE · TBENJI LOANS</div>
    <div style="font:600 64px/1 var(--display);margin-top:6px" class="c-signal">${r == null ? '∞' : fmt(r, 2) + '×'}</div>
    <div class="muted">standby capital for every 1 TUSDC of debt at risk</div>
    <div style="margin-top:14px;height:14px;border-radius:99px;background:var(--signal-soft);overflow:hidden;border:1px solid var(--signal-line)"><div style="height:100%;width:${pct}%;background:var(--amber)"></div></div>
    <div class="legend"><span><i style="background:var(--amber)"></i>Debt at risk ${fmt(s.coverage.outstanding)}</span><span><i style="background:var(--signal)"></i>Standby ${fmt(s.v2?.coverage?.available)}</span></div>`);
  if (I) renderIssuerArt();
}
function renderIssuerArt() {
  const rows = I.holders.slice(0, 4).map((h) => `<div class="row">${avatar(h.name || '?', h.address, 34)}<div><b>${cap(h.name) || short(h.address)}</b><small>${roleOf(h.name)} · ${fmt(h.balance)} TBENJI</small></div>
      <span class="end pill ${h.authorized ? 'good' : 'bad'}">${h.authorized ? 'Approved' : 'Blocked'}</span></div>`).join('');
  const v = I.contracts.find((c) => c.label.includes('v7'));
  setHTML($('art-issuers'), `<div class="muted mono" style="font-size:10.5px;letter-spacing:.14em">TBENJI ALLOW-LIST · LIVE</div>${rows}
    ${v ? `<div class="row" style="border-color:var(--signal-line)"><span class="c-signal">${icon('shield', 'i')}</span><div><b>Standby vault v7</b><small>approved like the pool · holds ${fmt(v.balance)} TBENJI between fills</small></div><span class="end pill ${v.authorized ? 'good' : 'bad'}">${v.authorized ? 'Approved' : 'Frozen'}</span></div>` : ''}`);
  const maxFee = Math.max(...Object.values(I.fees || {}).filter((x) => x != null));
  if (Number.isFinite(maxFee)) $('fit-fee').textContent = `${fmt(I.fees.iona ?? maxFee, 2)} XLM`;
}

function renderDocs(s) {
  setHTML($('docs-ids'), [['Blend pool', s.ids.pool], ['Standby vault v7', s.ids.vault2], ['TBENJI (restricted SAC)', s.ids.tbenji], ['TUSDC', s.ids.tusdc], ['Oracle (mock SEP-40)', s.ids.oracle]]
    .filter(([, id]) => id).map(([n, id]) => `<div class="c-card"><span class="ic">${icon('cube')}</span><div><b>${n}</b><small class="mono">${id}</small></div><div class="acts"><button class="icon-btn" data-copy="${id}" title="Copy">${icon('copy')}</button><a class="icon-btn" href="${ctUrl(id)}" target="_blank">${icon('ext')}</a></div></div>`).join(''));
}

/* =========================== APP =========================== */
// Issuer freezes: a paused market, or providers the fill will route around.
function freezeBanner(s) {
  const m = s.v2?.market; if (!m) return '';
  const frozen = (s.v2.providers || []).filter((p) => p.frozen && p.commitment?.available > 0);
  if (m.paused) return `<div class="panel freeze-banner bad"><span class="big-ic">${icon('lock')}</span><div><span class="eyebrow">Freeze detected · market paused</span>
      <h2 style="margin:8px 0 4px">TBENJI liquidations are paused</h2><p class="sub" style="margin:0">${esc(m.reason)}. Standby will not fill while the issuer's freeze is in place, so no capital moves and no transaction fails halfway. Fills resume on their own when the freeze is lifted.</p></div>
      <div class="end"><a class="btn sm ghost" href="#/app/issuer">Issuer controls <span class="arrow">→</span></a></div></div>`;
  if (frozen.length) return `<div class="panel freeze-banner warn"><span class="big-ic">${icon('lock')}</span><div><span class="eyebrow">Freeze detected · routing around it</span>
      <h2 style="margin:8px 0 4px">${frozen.map((p) => esc(cap(p.name))).join(' and ')} ${frozen.length > 1 ? 'are' : 'is'} frozen by the issuer</h2><p class="sub" style="margin:0">A frozen provider can't receive TBENJI, so Standby skips it and fills from the next quote. Exit capacity still eligible: <b class="num">${fmt(m.capacity)} TUSDC</b> from ${m.eligible} provider${m.eligible === 1 ? '' : 's'}.</p></div>
      <div class="end"><a class="btn sm ghost" href="#/app/issuer">Issuer controls <span class="arrow">→</span></a></div></div>`;
  return '';
}
function demoPanel(s) {
  const d = s.demo?.current; if (!d) return '';
  const st = (x) => (x.status === 'done' ? 'ok' : x.status === 'run' ? 'run' : x.status === 'err' ? 'err' : '');
  const steps = `<div class="stages demo-steps">${d.steps.map((x) => `<div class="stage ${st(x)}"><span class="s-ic">${x.status === 'done' ? icon('check') : x.status === 'err' ? icon('x') : ''}</span><span>${esc(x.label)}</span>${x.hash ? hashLink(x.hash) : ''}</div>`).join('')}</div>`;
  if (d.status === 'setup') return `<div class="panel glow demo-panel"><div class="panel-head"><div><span class="eyebrow">Live demo</span><h2 style="margin-top:8px">Setting up ${esc(d.name)}'s liquidation</h2>
      <p class="sub">About a minute of real testnet transactions. The auction chart appears as soon as Blend opens it.</p></div><div class="end"><span class="pill warn"><span class="dot amber"></span>Step ${Math.min(d.step + 1, d.steps.length - 1)} of ${d.steps.length - 1}</span></div></div>${steps}</div>`;
  if (d.status === 'auction') {
    const b = s.borrowers.find((x) => x.address === d.address), el = b?.auction?.elapsed;
    return `<div class="demo-strip"><span class="pill good"><span class="dot"></span>Live demo · ${esc(d.name)}</span><span>Liquidating ${d.percent}% of the position. A keeper on this server calls <span class="mono">execute</span> the moment the vault allows it${el != null ? `, in about ${Math.max(0, (b?.auction?.check?.settleAt || FILL_AT) - el)} ledgers` : ''}. No one signs for the providers.</span>${d.held ? `<span class="pill bad">Held: ${esc(d.held)}</span>` : ''}${d.error ? `<span class="c-red mono" style="font-size:11.5px">last try: ${esc(d.error)}</span>` : ''}</div>`;
  }
  if (d.status === 'filled') {
    const off = d.fillLedger && d.auctionBlock ? d.fillLedger - d.auctionBlock : null;
    return `<div class="panel demo-panel done"><div class="demo-result"><span class="big-ic">${icon('checkc')}</span><div><span class="eyebrow">Live demo · result</span>
      <h2 style="margin:8px 0 4px">${esc(d.name)}'s auction was filled${off != null ? ` at +${off}` : ''}</h2>
      <p class="sub" style="margin:0">${d.split ? `${d.split.shares?.length > 1 ? `Split across ${d.split.shares.length} providers, each at its own quote: ${d.split.shares.map((x) => `${esc(cap(x.name))} paid ${fmt(x.paid)} TUSDC for ${fmt(x.got)} TBENJI at ${(x.bps / 100).toFixed(2)}%`).join('; ')}.` : `${esc(cap(d.filler))} paid ${fmt(d.split.paid)} TUSDC and received ${fmt(d.split.got)} TBENJI, priced at its ${(d.split.bps / 100).toFixed(2)}% quote.`} ${d.split.refund > 0 ? `The other ${fmt(d.split.refund)} TBENJI went back to ${esc(d.name)}.` : 'The lot was worth less than the quote, so nothing was left to return.'}` : `Routed to ${esc(cap(d.filler || 'a provider'))}, the cheapest approved providers with capacity. Debt repaid and collateral delivered in one transaction.`}</p></div>
      <div class="end demo-actions">${hashLink(d.fillHash, 8)}<button class="btn sm" data-demo-start>Run another <span class="arrow">→</span></button></div></div></div>`;
  }
  if (d.status === 'failed') return `<div class="panel demo-panel"><div class="panel-head"><div><span class="eyebrow">Live demo</span><h2 style="margin-top:8px">${esc(d.name)}'s setup stopped</h2>
      <p class="sub c-red">${esc(d.error || 'unknown error')}</p></div><div class="end"><button class="btn sm" data-demo-start>Try again <span class="arrow">→</span></button></div></div>${steps}</div>`;
  return '';
}
function startDemo() {
  const m = modal(`<h3>Start a live liquidation</h3><p>This runs a real liquidation on Stellar testnet, end to end. Nothing here is simulated.</p>
    <div class="summary facts"><div class="row"><span>Borrower</span><span>a new test account</span></div>
      <div class="row"><span>Position</span><span>10,000 TBENJI → 8,000 TUSDC</span></div>
      <div class="row"><span>Trigger</span><span>NAV $1.00 → $0.85</span></div>
      <div class="row"><span>Setup</span><span>~1 min · up to 9 transactions</span></div>
      <div class="row"><span>Capital</span><span>providers topped up to 15,000 TUSDC</span></div>
      <div class="row"><span>Settlement</span><span>when every quote is met · ~16 min</span></div></div>
    <div class="btns"><button class="btn ghost" data-x>Cancel</button><button class="btn" data-ok>Start <span class="arrow">→</span></button></div>`);
  m.el.querySelector('[data-x]').onclick = m.close;
  m.el.onclick = (e) => { if (e.target === m.el) m.close(); };
  m.el.querySelector('[data-ok]').onclick = async () => {
    try {
      const r = await api('/api/demo/start', {});
      m.close(); toast('Live liquidation started', `${esc(r.name)} is being set up on testnet.`);
      if (page !== 'auctions') location.hash = '#/app/auctions';
      poll();
    } catch (e) { m.close(); toast('Could not start', esc(e.message), true); }
  };
}
document.addEventListener('click', (e) => { if (e.target.closest('[data-demo-start]')) startDemo(); });
const FREEZE_COPY = {
  northwind: ['Northwind', 'Northwind can no longer receive TBENJI. Standby skips it and fills from the next quote.'],
  meridian: ['Meridian', 'Meridian can no longer receive TBENJI. Standby skips it and fills from the next quote.'],
  vault: ['the Standby vault', 'Standby can no longer hold TBENJI, so it pauses the market: no fills, no capital moved, until the freeze is lifted.'],
};
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-freeze]'); if (!b) return;
  const t = b.dataset.freeze, frozen = b.dataset.to === '1', [name, effect] = FREEZE_COPY[t];
  runFlow({
    title: frozen ? `Freeze ${name}` : `Lift the freeze on ${name}`,
    intro: frozen ? `The test issuer deauthorizes ${name} on TBENJI, the same <span class="mono">set_authorized</span> call a real fund issuer makes to freeze a holder.` : `The test issuer authorizes ${name} on TBENJI again.`,
    rows: [['Signed by', 'test issuer (demo key)'], ['Call', `TBENJI · set_authorized(${frozen ? 'false' : 'true'})`], ['Effect', frozen ? effect : 'back in the fill queue']],
    ok: frozen ? 'Freeze' : 'Unfreeze', stages: ['Issuer signs set_authorized', 'Confirmed on testnet', 'Standby re-reads the market'],
    exec: async (stage) => { const j = await api('/api/demo/freeze', { target: t, frozen }); stage(2); await poll(); pollIssuer?.(); return { ...j, label: frozen ? `${cap(name)} frozen` : `${cap(name)} unfrozen` }; },
  });
});

let chartKey = '';
function renderAuctions(s) {
  const list = auctions(s).filter((b) => !b.auction.expired), stale = auctions(s).filter((b) => b.auction.expired), body = $('auc-body'), fb = freezeBanner(s), demo = fb + (fb && demoPanel(s) ? '<div class="mt"></div>' : '') + demoPanel(s), d = s.demo?.current;
  if (!list.length) {
    const last = fills(s).slice(-1)[0], setting = d?.status === 'setup';
    setHTML(body, demo + (setting ? '' : `<div class="panel glow ${demo ? 'mt' : ''}"><div class="empty"><div class="ic">${icon('moon')}</div><h3>All quiet. No auction is open.</h3>
      <p>${fmt(s.coverage.committed)} TUSDC is on standby for the next one.</p>${stale.map((b) => `<p>${esc(cap(b.who))}'s auction ran its full 400 ledgers without a buyer. ${fmt(b.debt)} TUSDC is still owed.</p>`).join('')}
      ${last ? `<p class="mono" style="margin-top:16px;font-size:12px">Last fill · ${esc(last.step.split(':')[0])} · ${hashLink(last.hash)}</p>` : ''}
      <div style="display:flex;gap:10px;justify-content:center;margin-top:22px;flex-wrap:wrap"><a class="btn ghost" href="#/app/proof">Review past fills</a>${d?.status === 'filled' || d?.status === 'failed' ? '' : `<button class="btn" data-demo-start>Start a live liquidation <span class="arrow">→</span></button>`}</div>
      <p class="muted" style="margin-top:14px;font-size:12.5px">${RO ? 'This public copy is read-only. To open an auction yourself, <a class="link" href="#/app/practice">start a practice market</a>.' : 'Opens a real Blend auction on testnet. Standby fills it about 16 minutes later.'}</p></div></div>`));
    chartKey = ''; return;
  }
  const b = liveAuction(s), a = b.auction, nav = s.nav, ck = a.check || {}, AT = ck.settleAt || FILL_AT, left = Math.max(0, AT - a.elapsed);
  const atFill = curve(a, nav, AT), now = curve(a, nav, a.elapsed);
  const edge = atFill.bid ? atFill.lot / atFill.bid - 1 : 0, nowEdge = now.bid ? now.lot / now.bid - 1 : 0;
  const plan = fillPlan(s, a.bidBase), C = 2 * Math.PI * 92, prog = Math.min(1, a.elapsed / AT);
  const key = `${b.who}:${a.block}`, animate = chartKey !== key; chartKey = key;
  body.innerHTML = `${demo}
    <div class="grid g-main ${demo ? 'mt' : ''}">
      <div class="panel glow">
        <div class="panel-head"><div style="display:flex;align-items:center;gap:12px">${avatar(b.who, b.address)}<div><h2 style="margin:0">${esc(cap(b.who))}'s auction</h2>
          <div class="muted mono" style="font-size:11.5px">opened ledger ${fmt(a.block)} · ${short(b.address)}</div></div></div>
          <div class="end"><span class="pill warn"><span class="dot amber"></span>Live · +${a.elapsed}</span></div></div>
        <svg class="chart mt" viewBox="0 0 760 320">${auctionChart(a, nav, { animate })}</svg>
        <div class="legend"><span><i style="background:var(--ink)"></i>Collateral lot at NAV</span><span><i style="background:var(--amber)"></i>Debt to repay</span><span><i style="background:var(--signal)"></i>Filler profits</span></div>
      </div>
      <div class="panel"><h2>Standby status</h2>
        <div class="ring-wrap"><svg viewBox="0 0 210 210"><circle class="track" cx="105" cy="105" r="92"/><circle class="prog" cx="105" cy="105" r="92" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - prog)}"/></svg>
          <div class="center"><div>${left > 0 ? `<b class="num">${left}</b><small>ledgers to settle</small><small style="margin-top:2px">≈ ${clock(left)}</small>` : `<b class="${ck.code ? 'c-red' : 'c-signal'}" style="font-size:30px">${ck.code ? 'Held' : 'Ready'}</b><small>${ck.code ? esc(ck.reason) : 'can settle now'}</small>`}</div></div></div>
        <div class="facts">
          <div class="row"><span>Collateral lot now</span><span>${fmt(a.lotNow)} / ${fmt(a.lotBase)} TBENJI</span></div>
          <div class="row"><span>Vault check</span><span><span class="pill ${(CODE[ck.code] || ['dim'])[0]}">${(CODE[ck.code] || [0, '—'])[1]}</span></span></div>
          <div class="row"><span>Debt to repay</span><span>${fmt(a.bidNow)} TUSDC</span></div>
          <div class="row"><span>Filler edge now</span><span class="${nowEdge >= 0 ? 'c-signal' : 'c-red'}">${nowEdge >= 0 ? '+' : ''}${fmt(nowEdge * 100, 1)}%</span></div>
          <div class="row"><span>Filler edge at +${AT}</span><span class="c-signal">+${fmt(edge * 100, 1)}%</span></div>
          <div class="row"><span>Will be settled by</span><span>${planText(plan)}</span></div>
        </div></div>
    </div>
    <div class="grid g3 mt">
      <div class="stat"><div class="k">${icon('timer')}Why wait?</div><div class="d" style="margin-top:10px">Too early, the lot is worth less than the debt. At +${AT} it first pays every quote used. The vault works that ledger out from the oracle price, so it moves if NAV moves.</div></div>
      <div class="stat warn"><div class="k">Why not later?</div><div class="d" style="margin-top:10px">After +200 the debt bid decays. Whatever isn't repaid becomes bad debt: Ivy's +225 fill wrote off 1,000 TUSDC.</div></div>
      <div class="stat good"><div class="k">${icon('shield')}Who can fill</div><div class="d" style="margin-top:10px">TBENJI is AUTH_REQUIRED. Only an approved wallet can receive the lot, so the vault sends it straight to the provider.</div></div>
    </div>`;
}

/* ---------- wallet (Freighter) ------------------------------------------------------------- */
// The server builds and simulates each transaction for the connected address; Freighter signs it;
// the server relays only transactions it built. Keys never leave the wallet.
const TESTNET = 'Test SDF Network ; September 2015';
const FA = () => window.freighterApi;
const W = { address: localStorage.getItem('standby.wallet') || null, status: null, net: null, installed: null, watching: false };
const withTimeout = (p, ms, v) => Promise.race([p, new Promise((r) => setTimeout(() => r(v), ms))]);
const errMsg = (e) => (typeof e === 'string' ? e : e?.message || '');
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  const j = await r.json(); if (!r.ok) throw new Error(j.error || 'request failed'); return j;
}
async function detectWallet() {
  if (!FA()) return (W.installed = false);
  const r = await withTimeout(FA().isConnected().catch(() => null), 1500, null);
  return (W.installed = !!r?.isConnected);
}
const wrongNet = () => !!(W.address && W.net && W.net !== TESTNET);
async function checkNetwork() {
  const n = await withTimeout(FA()?.getNetworkDetails().catch(() => null), 1500, null);
  W.net = n?.networkPassphrase || W.net; renderWallet();
}
function watchWallet() {
  if (W.watching || !FA()?.WatchWalletChanges) return;
  try {
    new (FA().WatchWalletChanges)(3000).watch((ch) => {
      if (ch?.networkPassphrase && ch.networkPassphrase !== W.net) { W.net = ch.networkPassphrase; renderWallet(); render(); }
      if (W.address && ch?.address && ch.address !== W.address) {
        W.address = ch.address; W.status = null; localStorage.setItem('standby.wallet', ch.address);
        toast('Account switched', `Now using <span class="mono">${short(ch.address)}</span>`); refreshWallet();
      }
    });
    W.watching = true;
  } catch { /* older extension: no live updates */ }
}
async function connectWallet() {
  if (!(await detectWallet())) return noWalletModal();
  const r = await FA().requestAccess().catch((e) => ({ error: e }));
  if (r.error || !r.address) { toast('Not connected', esc(errMsg(r.error) || 'Access was not granted in Freighter'), true); return; }
  W.address = r.address; W.status = null; localStorage.setItem('standby.wallet', r.address);
  who = 'wallet'; localStorage.setItem('standby.who', who);
  await checkNetwork(); watchWallet();
  toast('Wallet connected', `<span class="mono">${short(r.address)}</span> · Freighter`);
  if (page !== 'providers') location.hash = '#/app/providers';
  await refreshWallet();
}
function disconnectWallet() {
  W.address = null; W.status = null; localStorage.removeItem('standby.wallet');
  if (who === 'wallet') { who = 'northwind'; localStorage.setItem('standby.who', who); }
  $('wallet-menu').hidden = true; renderWallet(); render();
  toast('Disconnected', 'Standby forgot this wallet. You can also revoke site access in Freighter.');
}
let walletLoad = null;
function refreshWallet() {
  if (!W.address) return Promise.resolve();
  if (walletLoad) return walletLoad;
  const addr = W.address;
  walletLoad = api('/api/wallet/status/' + addr).then((st) => { if (W.address === addr) W.status = st; }).catch(() => {}).finally(() => {
    walletLoad = null; renderWallet(); if (S && (page === 'providers' || page === 'issuer')) render();
  });
  return walletLoad;
}
function noWalletModal() {
  const m = modal(`<h3>Freighter not found</h3><p>Standby signs with Freighter, the Stellar Development Foundation's browser wallet. Install the extension, switch it to <b>Testnet</b>, then reload this page.</p>
    <div class="summary facts"><div class="row"><span>Get Freighter</span><span><a class="link" href="https://www.freighter.app/" target="_blank" rel="noopener">freighter.app ↗</a></span></div>
    <div class="row"><span>No wallet?</span><span>Try the console as a demo provider</span></div></div>
    <div class="btns"><button class="btn ghost" data-demo>Use a demo provider</button><button class="btn" data-x>Close</button></div>`);
  m.el.querySelector('[data-x]').onclick = m.close;
  m.el.querySelector('[data-demo]').onclick = () => { m.close(); who = 'northwind'; localStorage.setItem('standby.who', who); location.hash = '#/app/providers'; render(); };
  m.el.onclick = (e) => { if (e.target === m.el) m.close(); };
}
function renderWallet() {
  const b = $('wallet-btn');
  if (!W.address) { b.className = 'btn sm wallet-btn'; b.innerHTML = `${icon('wallet', 'i')}<span>Connect wallet</span>`; return; }
  if (wrongNet()) { b.className = 'btn sm wallet-btn warn'; b.innerHTML = `${icon('wallet', 'i')}<span>Switch to Testnet</span>`; return; }
  b.className = 'btn sm wallet-btn on'; b.innerHTML = `${avatar(W.address[1], W.address, 22)}<span class="mono">${short(W.address, 4)}</span>`;
  if (!$('wallet-menu').hidden) renderWalletMenu();
}
function renderWalletMenu() {
  const st = W.status;
  setHTML($('wallet-menu'), `<div class="who">${avatar(W.address[1], W.address, 38)}<div><b>Freighter · Testnet</b><small>${short(W.address, 6)}</small></div></div>
    <div class="bal"><div><span>XLM</span><b>${st ? fmt(st.xlm, 1) : '…'}</b></div><div><span>TUSDC</span><b>${st ? fmt(st.tusdc) : '…'}</b></div><div><span>TBENJI</span><b>${st ? fmt(st.tbenji) : '…'}</b></div></div>
    <a href="#/app/providers" data-menu-close>${icon('coins')}Provider console${st && !st.ready ? ' · finish setup' : ''}</a>
    <button data-copy="${W.address}">${icon('copy')}Copy address</button>
    <a href="${acUrl(W.address)}" target="_blank" rel="noopener">${icon('ext')}View on stellar.expert</a>
    <button data-disconnect>${icon('x')}Disconnect</button>`);
}
$('wallet-btn').addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!W.address) return connectWallet();
  if (wrongNet()) { await checkNetwork(); if (wrongNet()) toast('Wrong network', 'Open Freighter and switch the network to Testnet.', true); return; }
  const menu = $('wallet-menu'); menu.hidden = !menu.hidden; if (!menu.hidden) { renderWalletMenu(); refreshWallet(); }
});
document.addEventListener('click', (e) => {
  const menu = $('wallet-menu');
  if (e.target.closest('[data-disconnect]')) return disconnectWallet();
  if (!menu.hidden && (!e.target.closest('.wallet-wrap') || e.target.closest('[data-menu-close]'))) menu.hidden = true;
});
async function walletSign(op, body, stage) {
  stage(0); const b = await api('/api/wallet/build', { address: W.address, op, ...body });
  stage(1); const sig = await FA().signTransaction(b.xdr, { networkPassphrase: b.networkPassphrase, address: W.address }).catch((e) => ({ error: e }));
  if (sig.error || !sig.signedTxXdr) throw new Error(errMsg(sig.error) ? `Freighter: ${errMsg(sig.error)}` : 'The signature request was declined');
  stage(2); return api('/api/wallet/submit', { xdr: sig.signedTxXdr });
}

function walletProvider() {
  const st = W.status;
  return { name: 'You', isWallet: true, address: W.address, wallet: st?.tusdc ?? 0, tbenji: st?.tbenji ?? 0, commitment: st?.commitment || null };
}
function me(s) {
  if (who === 'wallet') return walletProvider();
  const demo = (s.v2?.providers || []).filter((p) => p.demo);
  return demo.find((p) => p.name === who) || demo[0];
}
const emptyC = () => ({ amount: 0, available: 0, pending: 0, unlock: 0, discountBps: null, filled: 0, seized: 0, fills: 0, fees: 0 });
function renderProviders(s) {
  if (!s.v2) return;
  const v = s.v2, p = me(s); if (!p) return;
  if (!p.isWallet) who = p.name;
  const c = p.commitment || emptyC();
  $('v2-link').href = ctUrl(v.id); $('v2-link').textContent = `Vault v7 · ${short(v.id)} ↗`;
  const st = W.status, wOn = who === 'wallet';
  const walletCard = W.address
    ? `<button class="id-card ${wOn ? 'on' : ''}" data-who="wallet">${avatar(W.address[1], W.address)}<div><b>Your wallet</b><small>${short(W.address)} · ${wrongNet() ? 'wrong network' : !st ? 'checking…' : st.ready ? 'issuer-approved' : 'setup needed'}</small></div><span class="check">${wOn ? icon('check') : ''}</span></button>`
    : `<button class="id-card connect ${wOn ? 'on' : ''}" data-who="wallet"><span class="avatar-ph">${icon('wallet')}</span><div><b>Your wallet</b><small>Connect Freighter</small></div><span class="check">${wOn ? icon('check') : ''}</span></button>`;
  setHTML($('identity'), (RO ? '' : walletCard) + v.providers.filter((x) => x.demo).map((x) => `<button class="id-card ${x.name === who ? 'on' : ''}" data-who="${x.name}">${avatar(x.name, x.address)}
    <div><b>${esc(cap(x.name))}</b><small>${short(x.address)} · demo provider</small></div><span class="check">${x.name === who ? icon('check') : ''}</span></button>`).join(''));
  const setup = p.isWallet && !(W.address && !wrongNet() && st?.ready);
  $('onboard').hidden = !setup; $('manage').hidden = setup;
  if (setup) renderOnboard();
  const left = c.pending > 0 ? Math.max(0, c.unlock - s.latestLedger) : 0;
  setHTML($('p-stats'), [
    ['Wallet', `${fmt(p.wallet)}<small>TUSDC</small>`, 'not committed', ''],
    ['On standby', `${fmt(c.available)}<small>TUSDC</small>`, c.discountBps == null ? 'no commitment yet' : `quoting ${(c.discountBps / 100).toFixed(2)}% below NAV`, 'good'],
    ['Under notice', `${fmt(c.pending)}<small>TUSDC</small>`, c.pending ? (left ? `unlocks in ${left} ledgers` : 'ready to withdraw') : 'nothing pending', c.pending ? 'warn' : ''],
    ['Fills', fmt(c.fills), `${fmt(c.filled)} TUSDC deployed`, ''],
    ['Standby fees', `${fmt(c.fees, 2)}<small>TUSDC</small>`, c.fees > 0 && !RO ? '<button class="linkish" data-claim>Claim to wallet</button>' : 'earned while on call', ''],
  ].map(([k, val, d, cls]) => `<div class="stat ${cls}"><div class="k">${k}</div><div class="v">${val}</div><div class="d">${d}</div></div>`).join(''));
  $('c-wallet').textContent = fmt(p.wallet); $('n-avail').textContent = fmt(c.available);
  updatePreviews();
  const total = v.notice || 1;
  if (c.pending > 0) {
    const done = left === 0;
    setHTML($('w-state'), `<div class="stat ${done ? 'good' : 'warn'}"><div class="k">${icon(done ? 'check' : 'timer')}${done ? 'Unlocked' : 'Notice period running'}</div><div class="v">${fmt(c.pending)}<small>TUSDC</small></div>
      <div class="d">${done ? 'Notice is over. Withdraw sends this back to your wallet.' : `Unlocks at ledger ${fmt(c.unlock)}, about ${Math.max(1, Math.ceil(left * 5 / 60))} min from now.`}</div></div>`);
    $('w-track').className = 'notice-track' + (done ? ' done' : '');
    $('w-track').firstElementChild.style.width = `${Math.min(100, ((total - left) / total) * 100)}%`;
    $('w-l').textContent = `notice ${total} ledgers`; $('w-r').textContent = done ? 'ready' : `${left} to go`;
    $('w-go').disabled = !done || busy;
  } else {
    setHTML($('w-state'), `<div class="empty" style="padding:18px 0 0"><div class="ic">${icon('lock')}</div><h3>Nothing under notice</h3><p>Give notice first. It stops covering new auctions at once, still covers any auction already open, and unlocks after ${total} ledgers.</p></div>`);
    $('w-track').className = 'notice-track'; $('w-track').firstElementChild.style.width = '0';
    $('w-l').textContent = ''; $('w-r').textContent = ''; $('w-go').disabled = true;
  }
  const q = queue(s), nf = nextFiller(s), maxAmt = Math.max(1, ...q.map((x) => x.commitment.amount));
  setHTML($('prov-depth'), depthPanel(s));
  setHTML($('queue'), q.map((x, i) => `<div class="q-row ${x === nf ? 'next' : ''}"><div class="rank">${i + 1}</div>
      <div><div style="display:flex;align-items:center;gap:10px">${avatar(x.name, x.address, 28)}<b style="font:600 14px var(--display)">${esc(cap(x.name))}</b>${x.address === p.address ? '<span class="pill dim">You</span>' : ''}${x.frozen ? '<span class="pill bad">Frozen by issuer</span>' : x === nf ? '<span class="pill good">Fills next</span>' : x.commitment.available === 0 ? '<span class="pill dim">Skipped</span>' : ''}</div>
        <div class="bar"><i class="a" style="width:${(x.commitment.available / maxAmt) * 100}%"></i><i class="p" style="width:${(x.commitment.pending / maxAmt) * 100}%"></i></div></div>
      <div style="text-align:right"><div class="num" style="font-size:16px;font-weight:600">${(x.commitment.discountBps / 100).toFixed(2)}%</div><div class="muted mono" style="font-size:11px">${fmt(x.commitment.available)} avail</div></div></div>`).join('') || '<div class="muted">No commitments yet.</div>');
  const mine = !p.address ? [] : s.txlog.filter((t) => t.addr === p.address || (!p.isWallet && t.step.toLowerCase().startsWith(p.name)) || (c.fills > 0 && /v[67]\.execute/.test(t.step))).reverse();
  setHTML($('p-log'), mine.map((t) => `<tr><td class="mono muted">${t.at.slice(11, 19)}</td><td>${esc(t.step)}</td><td class="r">${hashLink(t.hash)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No activity yet.</td></tr>');
}
function updatePreviews() {
  if (!S?.v2) return;
  const p = me(S), c = p.commitment || emptyC();
  const amt = Number($('c-amount').value) || 0, bps = Number($('c-bps').value);
  $('c-bps').style.setProperty('--p', `${(bps / 1000) * 100}%`); $('c-bps-l').textContent = `${(bps / 100).toFixed(2)}%`;
  const rank = 1 + providers(S).filter((x) => x.address !== p.address && x.commitment.available > 0 && x.commitment.discountBps < bps).length;
  const over = amt > p.wallet;
  setHTML($('c-preview'), `<div class="row"><span>Standby after</span><b>${fmt(c.available + amt)} TUSDC</b></div>
    <div class="row"><span>Your quote (whole commitment)</span><b>${(bps / 100).toFixed(2)}% below NAV</b></div>
    <div class="row"><span>Queue position</span><b class="${rank === 1 ? 'c-signal' : ''}">#${rank}${rank === 1 ? ' · fills next' : ''}</b></div>
    <div class="row"><span>Wallet after</span><b class="${over ? 'c-red' : ''}">${over ? 'insufficient balance' : fmt(p.wallet - amt) + ' TUSDC'}</b></div>`);
  $('c-go').disabled = busy || amt <= 0 || over;
  const n = Number($('n-amount').value) || 0, overN = n > c.available;
  setHTML($('n-preview'), `<div class="row"><span>Standby after</span><b class="${overN ? 'c-red' : ''}">${overN ? 'more than available' : fmt(c.available - n) + ' TUSDC'}</b></div>
    <div class="row"><span>Stops backing liquidations</span><b>for auctions that open later</b></div>
    <div class="row"><span>Unlocks at</span><b>ledger ≈ ${fmt(S.latestLedger + (S.v2.notice || 0))} · ~${Math.ceil((S.v2.notice || 0) * 5 / 60)} min</b></div>`);
  $('n-go').disabled = busy || n <= 0 || overN;
}
function renderOnboard() {
  const st = W.status, s = st?.steps || {};
  const steps = [
    { done: !!W.address && !wrongNet(), t: 'Connect Freighter', d: wrongNet() ? 'Freighter is on another network. Switch it to Testnet.' : 'Standby never sees your keys. You approve each transaction in the wallet.', by: 'You',
      btn: W.address ? (wrongNet() ? ['Check again', 'net'] : null) : ['Connect wallet', 'connect'] },
    { done: !!s.funded, t: 'Create your testnet account', d: 'Friendbot sends free test XLM to pay network fees.', by: 'Friendbot', btn: ['Fund with Friendbot', 'fund'] },
    { done: !!s.trustlines, t: 'Add TUSDC and TBENJI trustlines', d: 'TUSDC is the capital you provide. TBENJI is the collateral you receive when you fill.', by: 'You, in Freighter', btn: ['Add trustlines', 'trust'] },
    { done: !!s.approved && !!s.capital, t: 'Get approved by the issuer', d: "In production this is the fund's KYC. Here a demo issuer approves you at once and sends 25,000 test TUSDC.", by: 'Demo issuer', btn: ['Request approval', 'approve'] },
  ];
  const cur = steps.findIndex((x) => !x.done);
  const loading = W.address && !wrongNet() && !st;
  setHTML($('onboard'), `<div class="panel-head"><div><h2>Become a provider</h2><p class="sub">Four steps, about a minute. Your capital joins the fill queue as soon as you commit.</p></div>
      <div class="end"><span class="pill ${cur < 0 ? 'good' : 'dim'}">${Math.max(0, cur < 0 ? 4 : cur)}/4 done</span></div></div>
    ${loading ? '<div class="muted mt">Checking your account on testnet…</div>' : ''}
    <div class="ob-list">${steps.map((x, i) => `<div class="ob-step ${x.done ? 'done' : i === cur ? 'cur' : 'later'}">
      <span class="n">${x.done ? icon('check') : i + 1}</span>
      <div><b>${x.t}</b><small>${x.d}</small><span class="who-signs">Signed by · ${x.by}</span></div>
      ${!x.done && x.btn ? `<button class="btn sm ${i === cur ? '' : 'ghost'}" data-ob="${x.btn[1]}" ${i === cur && !busy && !loading ? '' : 'disabled'}>${x.btn[0]}${i === cur ? ' <span class="arrow">→</span>' : ''}</button>` : x.done ? '<span class="pill good">Done</span>' : ''}</div>`).join('')}</div>`);
}

// One modal flow for every signed action: review → stages → result.
function runFlow({ title, intro, rows, ok, stages, exec, after }) {
  const m = modal(`<h3>${esc(title)}</h3><p>${intro}</p>
    <div class="summary facts">${rows.map(([k, v]) => `<div class="row"><span>${k}</span><span>${v}</span></div>`).join('')}</div>
    <div class="btns"><button class="btn ghost" data-x>Cancel</button><button class="btn" data-ok>${ok}</button></div>`);
  m.el.querySelector('[data-x]').onclick = m.close;
  m.el.onclick = (e) => { if (e.target === m.el && !busy) m.close(); };
  m.el.querySelector('[data-ok]').onclick = async () => {
    busy = true; render();
    m.el.querySelector('.modal').innerHTML = `<h3>${esc(title)}</h3><div class="stages">${stages.map((t, i) => `<div class="stage" id="sg${i}"><span class="s-ic"></span>${t}</div>`).join('')}</div><div id="sg-out"></div>`;
    let at = 0;
    const stage = (i) => { for (let k = 0; k < stages.length; k++) { const el = $('sg' + k); if (k < i) { el.className = 'stage ok'; el.querySelector('.s-ic').innerHTML = icon('check'); } else if (k === i) el.className = 'stage run'; } at = i; };
    stage(0);
    try {
      const j = await exec(stage);
      stage(stages.length);
      $('sg-out').innerHTML = `${j.hash ? `<div class="summary facts"><div class="row"><span>Transaction</span><span>${hashLink(j.hash, 8)}</span></div></div>` : ''}<div class="btns"><button class="btn" data-done>Done</button></div>`;
      toast('Confirmed on testnet', `${esc(j.label || title)}${j.hash ? ' · ' + hashLink(j.hash) : ''}`);
      after?.(j);
    } catch (e) {
      const el = $('sg' + Math.min(at, stages.length - 1)); el.className = 'stage err'; el.querySelector('.s-ic').innerHTML = icon('x');
      $('sg-out').innerHTML = `<p class="c-red">${esc(e.message)}</p><div class="btns"><button class="btn ghost" data-done>Close</button></div>`;
      toast('Not completed', esc(e.message), true);
    }
    busy = false; m.el.querySelector('[data-done]').onclick = m.close;
    await Promise.all([poll(), refreshWallet()]);
  };
}
function runAction(action, body, rows, title) {
  const p = me(S);
  if (p.isWallet) {
    if (!W.address) return connectWallet();
    return runFlow({ title, rows, ok: 'Continue to Freighter',
      intro: `You'll review and sign this in Freighter as <span class="mono">${short(p.address)}</span>. Standby only relays the signed transaction.`,
      stages: ['Building and simulating on testnet', 'Waiting for your signature in Freighter', 'Submitting and waiting for a ledger'],
      exec: (stage) => walletSign(action, body, stage) });
  }
  return runFlow({ title, rows, ok: 'Sign &amp; submit',
    intro: `Signed with ${esc(cap(p.name))}'s testnet demo key and sent to vault v7.`,
    stages: ['Simulating, signing and submitting to testnet', 'Confirmed in a ledger'],
    exec: async () => api(`/api/provider/${p.name}/${action}`, body) });
}
async function onboardAction(kind) {
  if (kind === 'connect') return connectWallet();
  if (kind === 'net') { await checkNetwork(); render(); if (wrongNet()) toast('Still on another network', 'Open Freighter, choose Testnet, then try again.', true); return; }
  if (kind === 'trust') return runAction('trustlines', {}, [['Action', 'change_trust × 2'], ['Assets', 'TUSDC, TBENJI (restricted)'], ['Reserve', '1 XLM held by the network']], 'Add trustlines');
  if (kind === 'fund') return runFlow({ title: 'Fund with Friendbot', ok: 'Fund account',
    intro: 'Friendbot is the testnet faucet. It creates your account with free test XLM. Nothing to sign.',
    rows: [['Account', `<span class="mono">${short(W.address)}</span>`], ['Receives', '10,000 test XLM']],
    stages: ['Asking Friendbot', 'Account created'], exec: async () => { const j = await api('/api/wallet/fund', { address: W.address }); return { ...j, label: 'Testnet account funded' }; } });
  if (kind === 'approve') return runFlow({ title: 'Request issuer approval', ok: 'Request approval',
    intro: "TBENJI can only be held by accounts the issuer approves. A real fund would run KYC here; this demo issuer approves you straight away.",
    rows: [['Authorizes', 'your TBENJI trustline'], ['Sends', '25,000 test TUSDC'], ['Signed by', 'demo issuer (testnet key)']],
    stages: ['Issuer reviews and signs', 'Confirmed in a ledger'], exec: () => api('/api/wallet/approve', { address: W.address }),
    after: () => toast("You're approved", 'Commit capital to join the fill queue.') });
}
function bindProviders() {
  $('identity').addEventListener('click', (e) => {
    const b = e.target.closest('[data-who]'); if (!b) return; who = b.dataset.who; localStorage.setItem('standby.who', who);
    renderProviders(S); if (who === 'wallet') { if (!W.address) connectWallet(); else refreshWallet(); }
  });
  $('onboard').addEventListener('click', (e) => { const b = e.target.closest('[data-ob]'); if (b && !b.disabled) onboardAction(b.dataset.ob); });
  $('act-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-t]'); if (!b) return; actTab = b.dataset.t;
    $$('#act-tabs button').forEach((x) => x.classList.toggle('on', x === b)); $$('[data-pane]').forEach((x) => (x.hidden = x.dataset.pane !== actTab));
  });
  $$('.quick').forEach((q) => q.addEventListener('click', (e) => { if (e.target.tagName !== 'BUTTON') return; $(q.dataset.q).value = e.target.textContent.replace(/,/g, ''); updatePreviews(); }));
  $$('[data-max]').forEach((b) => b.addEventListener('click', () => { const p = me(S), c = p.commitment || emptyC(); if (b.dataset.max === 'c') $('c-amount').value = Math.floor(p.wallet); else $('n-amount').value = Math.floor(c.available); updatePreviews(); }));
  ['c-amount', 'c-bps', 'n-amount'].forEach((id) => $(id).addEventListener('input', updatePreviews));
  $('c-go').onclick = () => { const amt = Number($('c-amount').value), bps = Number($('c-bps').value); runAction('commit', { amount: amt, discount_bps: bps }, [['Action', 'commit'], ['Amount', `${fmt(amt)} TUSDC`], ['Discount to NAV', `${(bps / 100).toFixed(2)}%`], ['Moves from', `${me(S).isWallet ? 'your Freighter wallet' : 'provider wallet'} → vault v6`]], 'Commit standby capital'); };
  $('n-go').onclick = () => { const amt = Number($('n-amount').value); runAction('request_withdraw', { amount: amt }, [['Action', 'request_withdraw'], ['Amount', `${fmt(amt)} TUSDC`], ['Notice', `${S.v2.notice} ledgers`], ['Backing liquidations', 'stops for auctions that open later']], 'Give withdrawal notice'); };
  document.addEventListener('click', (e) => { if (e.target.closest('[data-claim]')) { const c = me(S).commitment || emptyC(); runAction('claim_fees', {}, [['Action', 'claim_fees'], ['Earned', `${fmt(c.fees, 2)} TUSDC`], ['To', 'your wallet']], 'Claim standby fees'); } });
  $('w-go').onclick = () => { const c = me(S).commitment || emptyC(); runAction('withdraw', {}, [['Action', 'withdraw'], ['Amount', `${fmt(c.pending)} TUSDC`], ['To', 'your wallet']], 'Withdraw capital'); };
}

function renderPositions(s) {
  if (s.v2) setHTML($('pos-depth'), depthPanel(s));
  const list = s.borrowers;
  const active = list.filter((b) => b.debt > 0);
  setHTML($('pos-kpis'), [
    ['Borrowers', fmt(list.length), `${active.length} with open debt`, ''],
    ['TBENJI collateral', fmt(list.reduce((t, b) => t + b.collateral, 0)), usd(list.reduce((t, b) => t + b.collateral, 0) * (s.nav || 0)) + ' at NAV', ''],
    ['Debt at risk', `${fmt(s.coverage.outstanding)}<small>TUSDC</small>`, 'borrowed against TBENJI', ''],
    ['Pool', s.pool.status === 0 ? 'Active' : `Status ${s.pool.status}`, `c-factor ${s.pool.cFactor} · Blend v2 mainnet code`, 'good'],
  ].map(([k, v, d, c]) => `<div class="stat ${c}"><div class="k">${k}</div><div class="v">${v}</div><div class="d">${d}</div></div>`).join(''));
  setHTML($('pos-grid'), list.map((b) => {
    const [tone, label] = status(b), h = b.health, pct = h == null ? 0 : Math.min(100, (h / 2) * 100);
    const col = h == null ? 'var(--muted)' : h < 1 ? 'var(--red)' : h < 1.15 ? 'var(--amber)' : 'var(--signal)';
    return `<div class="panel pos-card"><div class="top">${avatar(b.who, b.address)}<div><div class="name">${esc(b.who)}</div><a class="addr" href="${acUrl(b.address)}" target="_blank">${short(b.address)} ↗</a></div>
        <span class="pill ${tone}" style="margin-left:auto">${label}</span></div>
      <div class="gauge"><div class="fill" style="width:${pct}%;background:${col}"></div><div class="tick" style="left:50%"></div></div>
      <div class="facts mt"><div class="row"><span>Health</span><span style="color:${col}">${h == null ? '—' : fmt(h, 3)}</span></div>
        <div class="row"><span>TBENJI collateral</span><span>${fmt(b.collateral)} · ${usd(b.collateral * (s.nav || 0))}</span></div>
        <div class="row"><span>TUSDC debt</span><span>${fmt(b.debt, 2)}</span></div></div>
      ${b.auction ? `<a class="btn ghost sm block mt" href="#/app/auctions">${b.auction.expired ? 'Auction expired unsold' : `Watch auction · +${b.auction.elapsed}`} <span class="arrow">→</span></a>` : ''}</div>`;
  }).join(''));
  const v = s.stuck;
  setHTML($('vulture'), v ? `<div style="display:flex;gap:22px;align-items:center;flex-wrap:wrap">
      <div style="width:56px;height:56px;border-radius:16px;display:grid;place-items:center;background:var(--red-soft);color:var(--red)">${icon('lock', 'i')}</div>
      <div style="flex:1;min-width:260px"><span class="pill bad">Unapproved liquidator</span><h2 style="margin:10px 0 4px;text-transform:none;letter-spacing:0;font-size:20px">${fmt(v.collateral)} TBENJI stuck inside the first pool</h2>
      <p class="muted" style="margin:0">This wallet filled Ivan's auction and repaid the debt, but isn't on the issuer's allow-list. Every withdrawal reverts with <span class="mono">Error(Contract, #11)</span>.</p></div>
      <a class="btn ghost" href="#/app/proof">See the transactions</a></div>` : '');
}

function renderIssuer() {
  if (!I || !S) { setHTML($('iss-kpis'), '<div class="stat"><div class="k">Loading</div><div class="v">…</div></div>'); return; }
  $('iss-link').href = acUrl(I.issuer); $('iss-link').textContent = `ISSUER · ${short(I.issuer)} ↗`;
  setHTML($('iss-kpis'), [
    ['Supply held', fmt(I.holders.reduce((t, h) => t + h.balance, 0) + I.contracts.reduce((t, c) => t + (c.balance || 0), 0)), 'TBENJI across accounts and contracts', ''],
    ['Approved holders', fmt(I.holdersAuthorized), 'trustlines the issuer authorized', 'good'],
    ['Blocked holders', fmt(I.holdersUnauthorized), 'trustline exists, cannot receive', I.holdersUnauthorized ? 'warn' : ''],
    ['Coverage for loans', S.coverage.ratio == null ? '∞' : `${fmt(S.coverage.ratio, 2)}×`, 'standby capital ÷ TBENJI-backed debt', 'good'],
  ].map(([k, v, d, c]) => `<div class="stat ${c}"><div class="k">${k}</div><div class="v">${v}</div><div class="d">${d}</div></div>`).join(''));
  setHTML($('iss-holders'), I.holders.map((h) => `<tr><td><div style="display:flex;align-items:center;gap:10px">${avatar(h.name || h.address[1], h.address, 30)}<div><b style="font:600 13.5px var(--display)">${h.address === W.address ? 'Your wallet' : cap(h.name) || short(h.address, 4)}</b><div><a class="hash" href="${acUrl(h.address)}" target="_blank">${short(h.address)}</a></div></div></div></td>
      <td class="muted">${S.v2?.providers?.some((x) => x.address === h.address) ? 'Provider' : roleOf(h.name)}</td><td class="r num">${fmt(h.balance, h.balance % 1 ? 2 : 0)}</td>
      <td class="r"><span class="pill ${h.authorized ? 'good' : 'bad'}">${h.authorized ? 'Approved' : 'Blocked'}</span></td></tr>`).join(''));
  const f = I.flags || {};
  setHTML($('iss-flags'), [['AUTH_REQUIRED', f.auth_required, 'holders need approval'], ['AUTH_REVOCABLE', f.auth_revocable, 'approval can be withdrawn'], ['AUTH_CLAWBACK', f.auth_clawback_enabled, 'issuer can claw back'], ['AUTH_IMMUTABLE', f.auth_immutable, 'flags are locked']]
    .map(([k, on, d]) => `<div class="row"><span><span class="mono" style="color:var(--ink)">${k}</span><br><small>${d}</small></span><span class="pill ${on ? 'good' : 'dim'}">${on ? 'On' : 'Off'}</span></div>`).join(''));
  const m = S.v2?.market, prov = (n) => S.v2?.providers?.find((p) => p.name === n);
  const targets = [['northwind', 'Northwind', 'Provider · 1.50% quote', prov('northwind')?.frozen],
    ['meridian', 'Meridian', 'Provider · 3.00% quote', prov('meridian')?.frozen],
    ['vault', 'Standby vault v7', 'Freezing it pauses the market', m?.paused === 1]];
  setHTML($('iss-freeze'), `<div class="facts">${targets.map(([t, name, d, fz]) => `<div class="row"><span><span class="light ${fz ? 'red' : 'green'}"></span><b style="color:var(--ink)">${name}</b><br><small>${d}</small></span>
      <span style="display:flex;gap:8px;align-items:center"><span class="pill ${fz ? 'bad' : 'good'}">${fz ? 'Frozen' : 'Authorized'}</span><button class="btn sm ${fz ? '' : 'ghost'}" data-freeze="${t}" data-to="${fz ? 0 : 1}" ${busy ? 'disabled' : ''}>${fz ? 'Unfreeze' : 'Freeze'}</button></span></div>`).join('')}</div>
    <p class="muted" style="font-size:12.5px;margin-top:12px">${m ? `Market: <b class="${m.paused ? 'c-red' : 'c-signal'}">${m.paused ? 'paused' : 'open'}</b> · eligible exit capacity <b class="num">${fmt(m.capacity)} TUSDC</b> from ${m.eligible} provider${m.eligible === 1 ? '' : 's'}${m.frozen ? ` · ${m.frozen} frozen` : ''}` : ''}</p>`);
  setHTML($('iss-contracts'), I.contracts.map((c) => `<div class="c-card"><span class="ic">${icon('cube')}</span><div><b>${c.label}</b><small>${short(c.id, 6)} · holds ${fmt(c.balance, 0)} TBENJI</small></div>
      <div class="acts"><span class="pill ${c.authorized ? 'good' : 'dim'}">${c.authorized ? 'Authorized' : 'Not authorized'}</span></div></div>`).join(''));
}

const PHASES = [
  [/^del_auction: clear cora/, 'Vault v7 · clearing the loans nobody could buy'], [/^hana adds/, 'A healthy loan for the live market'], [/^upload standby_vault_v7/, 'Vault v7 · lenders before the borrower'], [/^elio adds|^femi adds|^gala adds/, 'Vault v7 · three identical loans, one settled late on purpose'],
  [/^asha adds|^bela adds|^(asha|bela): 10,000/, 'First pair of loans · our script crashed, both settled late'], [/^cora adds|^dario adds|^(cora|dario): 10,000/, 'Two identical loans, one difference'], [/^atlas adds/, 'Vault v6 · second market, on mainnet Blend code'],
  [/NAV markdown TBENJI 0\.75 -> 0\.55/, 'Round 3 · Iona via vault v2'], [/deploy StandbyVault v2|v2 providers|meridian \(provider\)/, 'Vault v2 · provider commitments'],
  [/NAV markdown TBENJI 0\.85 -> 0\.75/, 'Round 2 · Iris'], [/NAV markdown TBENJI 1\.00 -> 0\.85/, 'Round 1 · Ivy & Ivan'],
];
let showSetup = false;
function renderProof(s) {
  renderDuo(s, $('proof-duo')); renderLate(s, $('proof-late')); renderTests(s);
  setHTML($('cases'), s.cases.map((c) => `<div class="panel case ${c.tone}"><div class="bar-top"></div><div class="body">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">${c.offset ? `<span class="pill ${c.tone}">filled at +${c.offset}</span>` : `<span class="pill ${c.tone}">${c.tone === 'bad' ? 'failure mode' : 'evidence'}</span>`}${c.vault ? `<span class="pill dim">vault ${c.vault}</span>` : ''}${I?.fees?.[c.id] != null ? `<span class="pill dim">fee ${fmt(I.fees[c.id], 3)} XLM</span>` : ''}</div>
      <h3>${esc(c.title)}</h3><p>${esc(c.story)}</p>
      <div class="fgrid">${c.facts.map(([k, v]) => `<div class="f"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
      <div class="foot"><span class="muted mono" style="font-size:11px">FILL</span>${hashLink(c.hash)}${c.auctionHash ? `<span class="muted mono" style="font-size:11px">AUCTION</span>${hashLink(c.auctionHash)}` : ''}</div></div></div>`).join(''));
  const groups = []; let cur = { name: 'Deploy & seed', items: [] };
  for (const t of s.txlog) {
    const dm = /^Demo · ([^:]+): Friendbot/.exec(t.step);
    const ph = dm ? [null, `Live demo · ${dm[1]}`] : PHASES.find(([re]) => re.test(t.step));
    if (ph && cur.name !== ph[1] && !groups.some((g) => g.name === ph[1])) { groups.push(cur); cur = { name: ph[1], items: [] }; }
    cur.items.push(t);
  }
  groups.push(cur);
  const tone = (t) => (t.status === 'FAILED' ? 'bad' : /Error|revert|fails/.test(t.note + t.step) ? 'warn' : /execute/.test(t.step) && t.hash ? 'good' : '');
  setHTML($('trail'), groups.reverse().map((g) => {
    const setup = g.name === 'Deploy & seed', items = g.items.slice().reverse(), shown = setup && !showSetup ? [] : items;
    return `<div class="t-phase">${esc(g.name)} · ${items.length}</div>${shown.map((t) => `<div class="t-item ${tone(t)}"><div class="when">${t.at.slice(11, 19)} UTC</div><div class="what">${esc(t.step)}</div>
        <div class="meta">${t.hash ? hashLink(t.hash) : ''}${t.status === 'FAILED' ? '<span class="pill bad">failed on-chain</span>' : ''}${t.note && !/^C[A-Z0-9]{55}$/.test(t.note) ? `<span class="muted mono" style="font-size:11px">${esc(t.note.slice(0, 120))}</span>` : ''}</div></div>`).join('')}
      ${setup ? `<button class="btn ghost sm" data-setup style="margin:0 0 10px -2px">${showSetup ? 'Hide' : 'Show'} ${items.length} setup transactions</button>` : ''}`;
  }).join(''));
  setHTML($('contracts'), [['Blend pool', s.ids.pool, 'Same code as mainnet'], ['Standby vault v7', s.ids.vault2, 'Lenders before the borrower'], ['Practice markets', s.ids.sandbox, 'One pool per visitor'], ['Standby vault v6', s.ids.vaultV6, 'Bound capital, enforced quotes'], ['Blend pool, market 1', s.ids.pool1, 'Our build of Blend v2'], ['Standby vault v5', s.ids.vaultV5, 'Routes around issuer freezes'], ['Standby vault v4', s.ids.vaultV4, 'Split fills, each at its quote'], ['Standby vault v3', s.ids.vaultV3, 'Fills priced at the quote'], ['Standby vault v2', s.ids.vaultV2, 'Commitments + routing'], ['Standby vault v1', s.ids.vault, 'Spike vault'],
    ['TBENJI', s.ids.tbenji, 'Restricted SAC'], ['TUSDC', s.ids.tusdc, 'Debt asset'], ['Oracle', s.ids.oracle, 'Mock SEP-40'], ['Backstop', s.ids.backstop, 'Blend backstop'], ['Pool factory', s.ids.factory, 'Blend factory']]
    .filter(([, id]) => id).map(([n, id, d]) => `<div class="c-card"><span class="ic">${icon('cube')}</span><div><b>${n}</b><small>${short(id, 6)} · ${d}</small></div>
      <div class="acts"><button class="icon-btn" data-copy="${id}" title="Copy">${icon('copy')}</button><a class="icon-btn" href="${ctUrl(id)}" target="_blank" title="Open">${icon('ext')}</a></div></div>`).join(''));
  const pts = navHistory(s);
  if (pts.length > 1) {
    const W = 400, H = 160, P = 30, n = pts.length, x = (i) => P + (i / (n - 1)) * (W - P * 2), y = (v) => H - 26 - ((v - 0.4) / 0.7) * (H - 46);
    let d = `M${x(0)} ${y(pts[0].v)}`; pts.forEach((p, i) => { if (i) d += ` H${x(i)} V${y(p.v)}`; });
    setHTML($('nav-chart'), `<g class="axis">${[0.5, 0.75, 1].map((v) => `<line x1="${P}" x2="${W - P}" y1="${y(v)}" y2="${y(v)}"/><text x="${P - 6}" y="${y(v) + 4}" text-anchor="end">${v.toFixed(2)}</text>`).join('')}</g>
      <path d="${d}" class="navline draw"/>${pts.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.v)}" r="4" class="navdot"/><text x="${x(i)}" y="${y(p.v) - 10}" text-anchor="middle" class="lbl">$${p.v.toFixed(2)}</text>`).join('')}`);
  }
}
document.addEventListener('click', async (e) => {
  const c = e.target.closest('[data-copy]');
  if (c) { await navigator.clipboard?.writeText(c.dataset.copy).catch(() => {}); toast('Copied', `<span class="mono">${short(c.dataset.copy, 8)}</span>`); }
  if (e.target.closest('[data-setup]')) { showSetup = !showSetup; renderProof(S); }
});

/* =========================== ROUTER =========================== */
const APP = { overview: renderOverview, auctions: renderAuctions, providers: renderProviders, positions: renderPositions, issuer: renderIssuer, proof: renderProof, practice: renderPractice };
const SITE = { home: renderHome, docs: renderDocs, brand: () => {} };
const LEGACY = { auctions: 'app/auctions', console: 'app/providers', positions: 'app/positions', proof: 'app/proof' };
function render() { if (!S && page !== 'practice') return; (APP[page] || SITE[page])?.(S); }
function go() {
  let h = location.hash.replace(/^#\/?/, '');
  if (LEGACY[h]) { location.replace('#/' + LEGACY[h]); return; }
  if (h === 'app') { location.replace('#/app/overview'); return; }
  const [a, b] = h.split('/');
  const prev = page;
  page = a === 'app' ? (APP[b] ? b : 'overview') : a === 'docs' || a === 'brand' ? a : 'home';
  const isApp = !!APP[page];
  document.body.className = isApp ? 'app' : 'site';
  $$('.view').forEach((v) => v.classList.toggle('on', v.id === `v-${page}`));
  $$('#nav a, #tabbar a, .site-nav a[data-r]').forEach((x) => x.classList.toggle('on', x.dataset.r === page));
  if (prev !== page) window.scrollTo({ top: 0, behavior: 'instant' });
  $('site-top').classList.toggle('clear', window.scrollY < 20 && page === 'home');
  if (page === 'home') $$('#v-home .reveal').forEach((el) => { const r = el.getBoundingClientRect(); if (r.top < innerHeight) el.classList.add('in'); });
  render();
}
// In-page anchors that work with hash routing: <a href="#/" data-anchor="how">
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-anchor]'); if (!a) return;
  e.preventDefault();
  const target = a.getAttribute('href') || '#/';
  const scroll = () => document.getElementById(a.dataset.anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (location.hash !== target && !(target === '#/' && location.hash === '')) { location.hash = target; setTimeout(scroll, 60); } else scroll();
});

async function poll() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' }); if (!r.ok) throw new Error(r.status);
    S = await r.json(); renderTop(S); render();
    if (W.address && (page === 'providers' || !W.status)) refreshWallet();
  } catch { $$('.live-dot').forEach((d) => d.classList.add('off')); $$('.live-txt').forEach((t) => (t.textContent = 'Reconnecting')); }
}
async function pollIssuer() {
  try { const r = await fetch('/api/issuer', { cache: 'no-store' }); if (r.ok) { I = await r.json(); render(); } } catch { /* next time */ }
}
window.addEventListener('hashchange', go);
bindProviders(); bindOverview(); bindPractice();
renderWallet();
if (W.address) detectWallet().then((ok) => { if (ok) { checkNetwork(); watchWallet(); } });
go(); poll(); pollIssuer();
setInterval(() => { if (!busy) poll(); }, POLL_MS);
setInterval(pollIssuer, 30000);
requestAnimationFrame(heroFrame);
requestAnimationFrame(storyFrame);
