// The app's Overview screen, the coverage stress tool and the two-loan comparison.
// Loaded before app.js; everything here runs after app.js has set up its helpers and state.
'use strict';

/* ---------- settlement model: the same rules as `plan()` and `make_whole()` in vault v7 -------- */
// One loan of `debt`, backed by collateral worth `value`, against a queue of { name, bps, left }.
// Walks the auction ledger by ledger and stops at the first one where the queue covers the bid and the lot meets every quote used.
function settleLoan(debt, value, queue) {
  let short = false;
  for (let t = 1; t < 400; t++) {
    const lot = value * Math.min(t, 200) / 200, bid = debt * (t <= 200 ? 1 : 1 - (t - 200) / 200);
    let need = bid, worst = 0; const shares = [];
    for (const p of queue) {
      if (need <= 1e-6) break;
      const pay = Math.min(p.left, need); if (pay <= 0) continue;
      shares.push({ p, pay }); need -= pay; worst = Math.max(worst, p.bps);
    }
    const met = lot >= (bid / (1 - worst / 1e4)) * 1.0001;
    if (need > 1e-6) { short = short || met; continue; } // cover is thin: the vault refuses, the auction runs on
    if (!met) continue;
    // Past +200 Blend writes part of the debt off. What's left of the collateral repays that first: sold at the same
    // quotes while capital lasts, then handed over as it is. Only the rest goes back to the borrower.
    let lost = debt - bid, surplus = value - shares.reduce((s, x) => s + x.pay / (1 - x.p.bps / 1e4), 0), cash = 0;
    for (const p of queue) {
      const used = shares.find((x) => x.p === p), rate = 1 - p.bps / 1e4, pay = Math.min(lost, p.left - (used?.pay || 0), surplus * rate);
      if (pay <= 1e-6) continue;
      if (used) used.pay += pay; else shares.push({ p, pay });
      lost -= pay; cash += pay; surplus -= pay / rate;
    }
    const kind = Math.max(0, Math.min(lost, surplus));
    return { t, repaid: bid + cash, kind, whole: cash + kind, shares, short, cost: shares.reduce((s, x) => s + x.pay / (1 - x.p.bps / 1e4) - x.pay, 0), lost: lost - kind };
  }
  return null;
}
function stress(s, { nav, off }) {
  const d = depth(s, off), cf = s.pool.cFactor, lf = s.pool.lFactor;
  const queue = d.steps.map((x) => ({ name: x.p.name, bps: x.bps, left: x.amt }));
  const loans = s.borrowers.filter((b) => b.debt > 0.01).map((b) => ({ b, value: b.collateral * nav, health: (b.collateral * nav * cf) / (b.debt / lf) }))
    .sort((x, y) => x.health - y.health);
  for (const l of loans) {
    if (l.health >= 1) continue;
    l.under = true;
    l.fill = settleLoan(l.b.debt, l.value, queue);
    if (l.fill) for (const x of l.fill.shares) x.p.left -= x.pay;
  }
  // Loss that enough capital would have avoided: compare each loan with the same queue, but unlimited.
  const deep = d.steps.map((x) => ({ bps: x.bps, left: 1e12 }));
  for (const l of loans) if (l.fill?.short) l.late = Math.max(0, l.fill.lost - (settleLoan(l.b.debt, l.value, deep)?.lost ?? 0));
  const under = loans.filter((l) => l.under), done = under.filter((l) => l.fill);
  const sum = (a, f) => a.reduce((t, x) => t + f(x), 0);
  return { d, loans, under, done, capital: d.total, need: sum(under, (l) => l.b.debt), cost: sum(done, (l) => l.fill.cost), repaid: sum(done, (l) => l.fill.repaid),
    lost: sum(done, (l) => l.fill.lost), late: sum(done, (l) => l.late || 0), whole: sum(done, (l) => l.fill.whole), kind: sum(done, (l) => l.fill.kind), open: sum(under.filter((l) => !l.fill), (l) => l.b.debt), left: sum(queue, (q) => q.left) };
}

/* ---------- Overview --------------------------------------------------------------------------- */
const LEDGER_S = 5; // testnet closes a ledger about every five seconds
const clock = (ledgers) => { const t = Math.max(0, Math.round(ledgers * LEDGER_S)); return t >= 60 ? `${Math.floor(t / 60)}m ${String(t % 60).padStart(2, '0')}s` : `${t}s`; };
const ratioText = (r) => (r == null ? '—' : `${fmt(r, 2)}×`);
const kpi = (k, v, d = '', cls = '') => `<div class="kpi ${cls}"><span>${k}</span><b>${v}</b>${d ? `<small>${d}</small>` : ''}</div>`;
const CODE = { 0: ['good', 'Ready for settlement'], 1: ['dim', 'Waiting for the quote'], 2: ['bad', 'Not enough capital'], 8: ['bad', 'No price'], 10: ['bad', 'Paused by issuer'], 11: ['bad', 'Price is stale'], 16: ['bad', 'Unsupported auction'] };
const liveAuction = (s) => auctions(s).filter((b) => !b.auction.expired).sort((x, y) => (x.auction.check?.settleAt ?? 0) - x.auction.elapsed - ((y.auction.check?.settleAt ?? 0) - y.auction.elapsed))[0];
const lastSettled = (s) => { const r = (s.demo?.runs || []).filter((x) => x.status === 'filled').slice(-1)[0];
  if (r) return { who: r.name, debt: r.split?.paid, offset: r.fillLedger - r.auctionBlock, hash: r.fillHash, by: r.split?.shares?.length };
  const p = s.pair?.standby; return p ? { who: p.name, debt: p.repaid, offset: p.offset, hash: p.hash, by: p.shares.length } : null; };

function auctionCard(s) {
  const b = liveAuction(s), row = (k, v) => `<div class="row"><span>${k}</span><span>${v}</span></div>`;
  if (b) {
    const a = b.auction, c = a.check || {}, [tone, label] = CODE[c.code] || ['dim', c.reason || 'Reading the vault'];
    const left = Math.max(0, (c.settleAt || 195) - a.elapsed), enough = c.capacity >= c.debt;
    return `<h2>Active liquidation</h2><div class="facts">
      ${row('Borrower', esc(cap(b.who)))}${row('Token', 'TBENJI')}${row('Debt', `${fmt(c.debt ?? a.bidNow)} TUSDC`)}${row('Status', `<span class="pill ${tone}">${label}</span>`)}
      ${row('Ledger', `+${a.elapsed}`)}</div>
      <div class="cover-bar ${enough ? '' : 'bad'}">${icon(enough ? 'check' : 'x')}${enough ? 'Coverage sufficient' : `Short by ${fmt(c.debt - c.capacity)} TUSDC`}</div>
      <div class="timing"><div><b>Auction timing</b><span>${c.code === 0 ? 'Can settle now' : c.code === 1 ? `Settles in <b class="num">${clock(left)}</b>` : 'Settlement held'}</span></div>
        <div class="track"><i style="width:${Math.min(100, (a.elapsed / (c.settleAt || 195)) * 100)}%"></i></div><small>Opens at +${c.settleAt || '—'}, when the auction first pays every quote used</small></div>
      <a class="btn block" href="#/app/auctions">View auction</a>`;
  }
  const l = lastSettled(s);
  if (!l) return `<h2>Active liquidation</h2><div class="empty"><h3>No auction is open</h3><p>${fmt(s.coverage.committed)} TUSDC is on standby for the next one.</p></div>`;
  return `<h2>Latest liquidation</h2><div class="facts">${row('Borrower', esc(cap(l.who)))}${row('Token', 'TBENJI')}${row('Debt repaid', `${fmt(l.debt)} TUSDC`)}${row('Status', '<span class="pill good">Settled</span>')}
    ${row('Ledger', `+${l.offset}`)}${row('Receipt', hashLink(l.hash))}</div>
    <div class="cover-bar">${icon('check')}Settled by ${l.by} provider${l.by === 1 ? '' : 's'} in one transaction</div>
    <p class="card-note">No auction is open right now. ${fmt(s.coverage.committed)} TUSDC is on standby for the next one.</p>
    <a class="btn block" href="#/app/proof">See the two-loan proof</a>`;
}
function providerRows(s) {
  return providers(s).slice().sort((a, b) => (a.commitment.available <= 0) - (b.commitment.available <= 0) || a.commitment.discountBps - b.commitment.discountBps).map((p) => {
    const c = p.commitment, notice = c.available <= 0 && c.pending > 0;
    const st = p.frozen ? ['bad', 'Frozen (excluded)'] : notice ? ['warn', 'Under notice (excluded)'] : c.available > 0 ? ['good', 'Eligible'] : ['dim', 'No capital'];
    return `<tr><td><b>${esc(cap(p.name))}</b></td><td class="num">${(c.discountBps / 100).toFixed(2)}%</td><td class="num">${fmt(notice ? c.pending : c.available)}</td><td class="num hide-sm">${fmt(c.fees, 2)}</td><td><span class="pill ${st[0]}">${st[1]}</span></td></tr>`;
  }).join('');
}

const risk = { nav: null, off: new Set() };
function renderOverview(s) {
  const d = depth(s), m = s.v2?.market;
  setHTML($('ov-freeze'), freezeBanner(s));
  setHTML($('ov-kpis'), kpi('Eligible capital', usd(d.total)) + kpi('Debt outstanding', usd(s.coverage.outstanding), '<a href="#/app/positions">See the loans</a>')
    + kpi('Coverage', ratioText(s.coverage.ratio)) + kpi('Approved providers', fmt(m?.eligible ?? 0)));
  setHTML($('ov-depth'), depthChart(s, innerWidth < 720 ? { w: 400, h: 300 } : { w: 760, h: 400 }));
  setHTML($('ov-auction'), auctionCard(s));
  setHTML($('ov-providers'), providerRows(s));
  const f = s.v2?.fees;
  setHTML($('ov-fee'), f?.live ? `Pool operator pays <b class="num">${fmt(f.perLedger * 86400 / LEDGER_S, 2)} TUSDC</b> a day, shared by eligible capital` : 'No standby fee is running');
  renderRisk(s);
}

const PRESETS = [
  ['today', 'Today', (s) => ({ nav: s.nav, off: [] })],
  ['largest', 'Largest provider leaves', (s) => ({ nav: s.nav, off: [largest(s)] })],
  ['nav', 'NAV falls 30%', (s) => ({ nav: s.nav * 0.7, off: [] })],
  ['both', 'Both at once', (s) => ({ nav: s.nav * 0.7, off: [largest(s)] })],
];
const largest = (s) => depth(s).steps.slice().sort((a, b) => b.amt - a.amt)[0]?.p.name;
const same = (s, o) => Math.abs(o.nav - (risk.nav ?? s.nav)) < 0.004 && o.off.length === risk.off.size && o.off.every((x) => risk.off.has(x));
function renderRisk(s) {
  if (!s.nav) return;
  const nav = risk.nav ?? s.nav, r = stress(s, { nav, off: risk.off }), ratio = s.coverage.outstanding ? r.capital / s.coverage.outstanding : null;
  setHTML($('rk-presets'), PRESETS.map(([id, t, f]) => `<button data-preset="${id}" class="${same(s, f(s)) ? 'on' : ''}">${t}</button>`).join(''));
  setHTML($('rk-providers'), depth(s).steps.map((x) => `<label class="tick"><input type="checkbox" data-off="${esc(x.p.name)}" ${risk.off.has(x.p.name) ? '' : 'checked'}><span>${esc(cap(x.p.name))}</span><b class="num">${fmt(x.amt)}</b></label>`).join('') || '<span class="muted">No eligible capital</span>');
  const sl = $('rk-nav'); if (document.activeElement !== sl) sl.value = Math.round(nav * 100);
  sl.style.setProperty('--p', `${((nav * 100 - 30) / 75) * 100}%`);
  $('rk-nav-l').textContent = usd(nav, 2);
  const bad = r.open > 0 || r.lost > 1;
  const verdict = !r.under.length ? ['good', 'No loan can be liquidated at this NAV.', `${fmt(r.capital)} TUSDC stays on standby.`]
    : r.open > 0 ? ['bad', `${fmt(r.open)} TUSDC of debt has no buyer.`, `Eligible capital can settle ${fmt(r.repaid)} TUSDC. The vault refuses the rest, and those auctions run on as ordinary Blend auctions.`]
    : r.late > 1 ? ['bad', `Too little capital: ${fmt(r.late)} TUSDC lost by settling late.`, `The vault never fills part of an auction. It waits until the shrinking bid fits its capital, and lenders lose the difference.${r.lost - r.late > 1 ? ` A further ${fmt(r.lost - r.late)} TUSDC is lost because the collateral is worth less than the debt.` : ''}`]
    : r.lost > 1 ? ['warn', `Settled, but lenders lose ${fmt(r.lost)} TUSDC.`, 'The collateral is worth less than the debt at this NAV. No buyer can recover more than it is worth; Standby recovers its value less the quote.']
    : r.whole > 1 ? ['good', `Settled late, but lenders are made whole: ${fmt(r.whole)} TUSDC recovered.`, `Capital was too thin to settle on time, so Blend wrote part of the debt off. The vault repays that from the leftover collateral${r.kind > 1 ? `, ${fmt(r.kind)} of it in collateral rather than cash,` : ''} before the borrower gets anything back.`]
    : ['good', 'Every liquidation settles in full.', `${fmt(r.left)} TUSDC of standby capital would be left.`];
  setHTML($('rk-verdict'), `<span class="light ${{ good: 'green', warn: 'amber', bad: 'red' }[verdict[0]]}"></span><div><b>${verdict[1]}</b><span>${verdict[2]}</span></div>`);
  setHTML($('rk-out'), kpi('Largest loan it can settle', `${fmt(r.capital)}`, 'TUSDC of debt', r.capital < r.need ? 'bad' : '') + kpi('Coverage', ratioText(ratio), 'of all debt outstanding', ratio != null && ratio < 1 ? 'bad' : '')
    + kpi('Debt liquidated', fmt(r.need), `${r.under.length} of ${r.loans.length} loan${r.loans.length === 1 ? '' : 's'}`) + kpi('Cost of the exit', r.repaid ? fmt(r.cost) : '—', r.repaid ? `USD, ${fmt((r.cost / r.repaid) * 100, 2)}% of debt repaid` : 'nothing to settle')
    + kpi('Loss to lenders', fmt(r.lost), 'TUSDC on settled loans', r.lost > 1 ? 'bad' : '') + kpi('Left without a buyer', fmt(r.open), 'TUSDC of debt', r.open > 0 ? 'bad' : ''));
  setHTML($('rk-loans'), r.loans.map((l) => `<tr><td><b>${esc(cap(l.b.who))}</b></td><td class="num">${fmt(l.b.debt)}</td><td class="num ${l.health < 1 ? 'c-red' : ''}">${fmt(l.health, 2)}</td><td>${!l.under ? '<span class="pill good">Healthy</span>' : l.fill ? `<span class="pill ${l.late > 1 ? 'bad' : l.fill.lost > 1 ? 'warn' : 'good'}">Settles at +${l.fill.t}${l.late > 1 ? ', late' : ''}</span>` : '<span class="pill bad">No capacity</span>'}</td>
    <td class="hide-sm">${l.fill ? l.fill.shares.map((x) => `${esc(cap(x.p.name))} ${fmt(x.pay)}`).join(', ') : '—'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No open loans.</td></tr>');
  $('rk-loans-wrap').classList.toggle('bad', bad);
}
function bindOverview() {
  $('rk-presets').addEventListener('click', (e) => { const b = e.target.closest('[data-preset]'); if (!b || !S) return;
    const o = PRESETS.find((x) => x[0] === b.dataset.preset)[2](S); risk.nav = b.dataset.preset === 'today' ? null : o.nav; risk.off = new Set(o.off.filter(Boolean)); renderRisk(S); });
  $('rk-nav').addEventListener('input', (e) => { risk.nav = Number(e.target.value) / 100; if (S) renderRisk(S); });
  $('rk-providers').addEventListener('change', (e) => { const n = e.target.dataset.off; if (!n) return; e.target.checked ? risk.off.delete(n) : risk.off.add(n); renderRisk(S); });
}

/* ---------- two identical loans ------------------------------------------------------------------ */
// The real run, replayed: same loan, same markdown, neighbouring auctions. Only the buyer differs.
const PLAY_S = 9;
const duo = { t: null, last: 0, on: false };
function duoHTML(p) {
  const same = [['Collateral', `${fmt(p.collateral)} TBENJI`], ['Loan', `${fmt(p.loan)} TUSDC`], ['NAV', `$${p.navFrom.toFixed(2)} → $${p.navTo.toFixed(2)}`]];
  const side = (k, x) => `<div class="duo-side" data-side="${k}"><div class="duo-head"><div><span class="k">${k === 'ordinary' ? 'Ordinary liquidation' : 'With Standby'}</span><h3>${esc(x.name)}'s loan</h3></div><span class="pill dim" data-duo-pill>Auction running</span></div>
      <dl>${same.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('')}<dt>Auction opened</dt><dd>${hashLink(x.auctionHash)}</dd></dl>
      <svg class="chart" viewBox="0 0 520 230" data-duo-chart></svg>
      <div class="duo-result" data-duo-result><div class="stamp">${k === 'ordinary' ? 'Failed' : 'Settled'}</div>
        ${k === 'ordinary' ? `<p><b>The liquidator had the money, but not the issuer's approval.</b> Its transaction to repay ${fmt(p.loan)} TUSDC and take the collateral was rejected by the asset itself.</p>
          <dl><dt>Debt repaid</dt><dd class="c-red">0 TUSDC</dd><dt>Debt still owed</dt><dd class="c-red">${fmt(x.debtLeft)} TUSDC</dd><dt>Returned to borrower</dt><dd>0 TBENJI</dd><dt>Receipt</dt><dd>${hashLink(x.hash)}</dd></dl>`
      : `<p><b>${x.shares.map((q) => `${esc(q.name)} paid ${fmt(q.paid)} TUSDC`).join(' and ')}.</b> Each received exactly its quoted discount, and the rest went back to the borrower.</p>
          <dl><dt>Debt repaid</dt><dd class="c-signal">${fmt(x.repaid)} TUSDC</dd><dt>Debt still owed</dt><dd class="c-signal">${fmt(x.debtLeft)} TUSDC</dd><dt>Returned to borrower</dt><dd class="c-signal">${fmt(x.refund)} TBENJI</dd><dt>Receipt</dt><dd>${hashLink(x.hash)}</dd></dl>`}</div></div>`;
  return `<div class="panel duo-panel"><div class="panel-head"><div><h2>Two identical loans, one difference</h2><p class="sub">Run on testnet on ${esc(p.date)}, against the same Blend code that is live on mainnet. Both buyers acted ${Math.abs(p.ordinary.ledger - p.standby.ledger) <= 1 ? 'within one ledger of each other' : `${Math.abs(p.ordinary.ledger - p.standby.ledger)} ledgers apart`}.</p></div>
      <div class="end"><span class="num muted" data-duo-clock></span><button class="btn sm ghost" data-duo-play>Replay</button></div></div>
    <div class="duo">${side('ordinary', p.ordinary)}${side('standby', p.standby)}</div></div>`;
}
function renderDuo(s, el) { if (!el || !s.pair) return; const before = el._h; setHTML(el, duoHTML(s.pair)); if (el._h !== before) paintDuo(s.pair, duo.t ?? s.pair.standby.offset); }
function paintDuo(p, t) {
  const end = p.standby.offset, done = t >= end;
  const chart = (at, mark) => auctionChart({ lotBase: p.collateral, bidBase: p.loan }, p.navTo, { w: 520, h: 230, n: 60, now: t, at, mark });
  $$('.duo-panel').forEach((el) => {
    const clock = el.querySelector('[data-duo-clock]'); if (!clock) return; // the late-settlement panel shares the style, not the replay
    el.classList.toggle('done', done);
    clock.textContent = `Ledger +${Math.round(t)}`;
    el.querySelectorAll('[data-duo-chart]').forEach((c) => { c.innerHTML = c.closest('.duo-side').dataset.side === 'ordinary' ? chart(p.ordinary.offset, 'BUYER TRIES') : chart(end); });
    el.querySelectorAll('.duo-side').forEach((x) => { const bad = x.dataset.side === 'ordinary', pill = x.querySelector('[data-duo-pill]');
      pill.className = `pill ${done ? (bad ? 'bad' : 'good') : 'dim'}`; pill.textContent = done ? (bad ? 'Rejected by the asset' : `Settled at +${end}`) : 'Auction running'; });
  });
}
function duoFrame(ts) {
  if (!duo.on) return;
  const p = S?.pair, end = p.standby.offset;
  duo.t = Math.min(end, (duo.t ?? 0) + ((ts - duo.last) / 1000) * (end / PLAY_S)); duo.last = ts;
  paintDuo(p, duo.t);
  if (duo.t >= end) { duo.on = false; duo.t = null; return; }
  requestAnimationFrame(duoFrame);
}
document.addEventListener('click', (e) => { if (!e.target.closest('[data-duo-play]') || !S?.pair) return; duo.t = 0; duo.on = true; duo.last = performance.now(); requestAnimationFrame(duoFrame); });

/* ---------- late on purpose, and a freeze -------------------------------------------------------- */
function renderLate(s, el) {
  const g = s.late; if (!el || !g) return;
  const f = g.freeze, col = (title, x, tone) => `<div><div class="duo-head"><div><span class="k">${title}</span><h3>${esc(x.name)}'s loan, settled at +${x.offset}</h3></div></div>
    <dl><dt>Repaid by the bid</dt><dd>${fmt(x.repaid)} TUSDC</dd><dt>Written off by Blend</dt><dd class="c-red">${fmt(x.writtenOff)} TUSDC</dd><dt>Recovered for lenders</dt><dd class="${x.toLenders > 0 ? 'c-signal' : 'c-red'}">${fmt(x.toLenders)} TUSDC${x.inKind > 0.01 ? ` + ${fmt(x.inKind)} TBENJI` : ''}</dd>
    <dt>Returned to borrower</dt><dd>${fmt(x.refund)} TBENJI</dd><dt>Receipt</dt><dd>${hashLink(x.hash)}</dd></dl></div>`;
  setHTML(el, `<div class="panel duo-panel done mt"><div class="panel-head"><div><h2>When settlement is late, lenders come first</h2><p class="sub">After ledger +200 a Blend auction writes off part of the debt. Vault v6 still returned the leftover collateral to the borrower. Vault v7 sells it to the same providers, at the same quotes, and repays the pool before the borrower gets anything. Both receipts are real testnet settlements of an 8,000 loan at $0.85.</p></div></div>
    <div class="late-cols">${col('Vault v6', g.before)}${col('Vault v7, late on purpose', g)}</div>
    ${f ? `<h3 class="tests-h">Fees stop when capital can't settle</h3><p class="sub">The issuer froze Northwind for ${fmt(f.to - f.from)} ledgers while the standby fee kept running. Northwind earned <b class="num">${fmt(f.n1 - f.n0, 4)}</b> TUSDC. Meridian, still able to settle, earned all of it: <b class="num">${fmt(f.m1 - f.m0, 4)}</b> TUSDC.</p>` : ''}</div>`);
}

/* ---------- published test results ---------------------------------------------------------------- */
function renderTests(s) {
  const t = s.tests; if (!t) return;
  setHTML($('tests'), `<div class="panel mt"><div class="panel-head"><div><h2>Stress tests</h2><p class="sub">${esc(t.summary)}</p></div><div class="end"><a class="link" href="${esc(t.source)}" target="_blank" rel="noopener">Read the tests</a></div></div>
    <table class="tests"><thead><tr><th>Situation</th><th>What happened</th><th>Outcome</th></tr></thead><tbody>${t.rows.map((r) => `<tr><td><b>${esc(r.what)}</b></td><td>${esc(r.result)}${r.hash ? ` ${hashLink(r.hash)}` : ''}</td><td><span class="pill ${r.tone}">${esc(r.outcome)}</span></td></tr>`).join('')}</tbody></table>
    <h3 class="tests-h">What went wrong along the way</h3><ul class="tests-l">${t.failures.map((f) => `<li>${esc(f.text)}${f.hash ? ` ${hashLink(f.hash)}` : ''}</li>`).join('')}</ul></div>`);
}
