// The practice market: every visitor gets their own Blend pool on testnet, covered by the same vault as the main market.
// No wallet and no server: this browser makes a throwaway key, signs with it and talks to testnet directly.
'use strict';

const PR_RPC = 'https://soroban-testnet.stellar.org', PR_KEY = 'standby.practice';
const PR_ERR = { 1: 'TooEarly', 2: 'NoCapacity', 3: 'BadAmount', 4: 'BadDiscount', 8: 'NoPrice', 10: 'MarketPaused', 11: 'StalePrice', 12: 'QuoteNotMet', 14: 'NotApproved', 15: 'MarketFull', 17: 'NoAuction' };
const HOUSE = { cap: 6000, bps: 300 };
const P = Object.assign({ secret: null, step: 0, pool: null, tx: {}, form: { amount: 4000, bps: 150, nav: 85 } }, JSON.parse(localStorage.getItem(PR_KEY) || '{}'));
const L = { busy: null, note: '', err: null, live: null, at: 0, kit: null, dragging: false }; // this tab only
const prSave = () => localStorage.setItem(PR_KEY, JSON.stringify(P));
let IDS = null; // contract addresses, from /api/ids: this page doesn't wait for the main market to load
const n7 = (v) => Number(v ?? 0) / 1e7;
const u7 = (v) => BigInt(Math.round(v * 1e7));

/* ---------- contracts ---------------------------------------------------------------------------- */
const loadScript = (src) => new Promise((ok, no) => { const el = document.createElement('script'); el.src = src; el.onload = ok; el.onerror = () => { el.remove(); no(new Error('Could not load the Stellar library. Check your connection and try again.')); }; document.head.append(el); });
// Starts downloading as soon as the page opens, so it is usually ready by the first click.
let libsP = null;
const libs = () => (libsP ||= Promise.all([loadScript('/assets/practice-spec.js?v=1'), loadScript('/vendor/stellar-sdk.js')]).catch((e) => { libsP = null; throw e; }));
async function kit() {
  if (L.kit) return L.kit;
  await libs();
  const K = window.StellarSdk, PASS = K.Networks.TESTNET, ids = IDS;
  if (!P.secret) { P.secret = K.Keypair.random().secret(); prSave(); }
  const kp = K.Keypair.fromSecret(P.secret), me = kp.publicKey();
  const make = (spec, id) => new K.contract.Client(new K.contract.Spec(window.PRACTICE_SPEC[spec]), { contractId: id, rpcUrl: PR_RPC, networkPassphrase: PASS, publicKey: me, ...K.contract.basicNodeSigner(kp, PASS) });
  return (L.kit = { K, PASS, kp, me, rpc: new K.rpc.Server(PR_RPC), box: make('sandbox', ids.sandbox), vault: make('vault', ids.vault2) });
}
const plainError = (e) => {
  const s = String(e?.message || e), m = /Error\(Contract, #(\d+)\)/.exec(s);
  if (/balance is not sufficient|resulting balance/i.test(s)) return 'There isn\'t enough balance for that.';
  if (m) return `The contract refused: ${PR_ERR[m[1]] || 'error #' + m[1]}.`;
  if (/Failed to fetch|NetworkError|Load failed/i.test(s)) return 'Testnet did not answer. Try again.';
  return s.split('\n')[0].slice(0, 180);
};
// The public testnet RPC is shared and sometimes too busy to simulate. That is safe to ask again: nothing has been sent yet.
async function prepare(client, method, args) {
  for (let i = 1; ; i++) {
    let tx, err;
    try { tx = await client[method](args); err = tx.simulation?.error; } catch (e) { err = e.message || String(e); if (i >= 5 || !/queue full|fetch|network|load failed|50\d/i.test(err)) throw e; }
    if (tx && !/queue full/i.test(err || '')) return tx;
    if (i >= 5) throw new Error('Testnet is busy right now. Try again in a moment.');
    await new Promise((r) => setTimeout(r, 600 * i));
  }
}
async function run(client, method, args) {
  const { K } = await kit();
  const tx = await prepare(client, method, args);
  if (K.rpc.Api.isSimulationError(tx.simulation)) throw new Error(tx.simulation.error);
  const sent = await tx.signAndSend();
  if (sent.getTransactionResponse?.status !== 'SUCCESS') throw new Error('The transaction failed on testnet. Try again.');
  return { hash: sent.sendTransactionResponse.hash, result: sent.result };
}
const peek = async (client, method, args) => { const { K } = await kit(); const tx = await prepare(client, method, args); return K.rpc.Api.isSimulationError(tx.simulation) ? null : tx.result; };
const mkt = () => ({ pool: P.pool, collateral: IDS.pfund });
const session = async () => { const k = await kit(); return peek(k.box, 'session', { visitor: k.me }); };

/* ---------- the steps ---------------------------------------------------------------------------- */
const say = (t) => { L.note = t; renderPractice(); };
const done = (step, key, hash) => { P.step = step; if (key) P.tx[key] = hash; prSave(); };
const ACTIONS = {
  // Picks up wherever a closed tab or a failed request left it.
  async open() {
    say('Creating a test account');
    const k = await kit();
    const acct = await k.rpc.getAccount(k.me).catch(() => null);
    if (!acct) { const r = await fetch(`https://friendbot.stellar.org?addr=${k.me}`); if (!r.ok) throw new Error('The testnet faucet is busy. Try again in a moment.'); }
    let s = await session();
    if (!s) { say('Deploying your Blend pool'); P.tx.open = (await run(k.box, 'open', { visitor: k.me })).hash; s = await session(); }
    P.pool = s.pool; prSave();
    if (s.step === 1) { say('Funding the pool and committing the house provider'); P.tx.cover = (await run(k.box, 'cover', { visitor: k.me })).hash; prSave(); }
    say('Setting up your account to hold the tokens');
    const { K } = k, ids = IDS;
    const tb = new K.TransactionBuilder(await k.rpc.getAccount(k.me), { fee: '10000', networkPassphrase: k.PASS }).setTimeout(60);
    for (const asset of [new K.Asset('TUSDC', ids.mintIssuer), new K.Asset('PFUND', ids.pfundIssuer)]) tb.addOperation(K.Operation.changeTrust({ asset }));
    const tx = tb.build(); tx.sign(k.kp);
    const sent = await k.rpc.sendTransaction(tx);
    const got = await k.rpc.pollTransaction(sent.hash, { attempts: 30 });
    if (got.status !== 'SUCCESS') throw new Error('Could not set up the account. Try again.');
    done(1);
  },
  async refuse() {
    say('Asking the vault to take your capital');
    const k = await kit();
    const tx = await prepare(k.vault, 'commit', { provider: k.me, ...mkt(), amount: u7(P.form.amount), discount_bps: P.form.bps });
    const m = /Error\(Contract, #(\d+)\)/.exec(tx.simulation?.error || '');
    if (m?.[1] !== '14') throw new Error(tx.simulation?.error || 'The vault did not refuse. Reload the page and try again.');
    done(2);
  },
  async approve() { say('The issuer is approving your account'); const k = await kit(); done(3, 'approve', (await run(k.box, 'approve', { visitor: k.me })).hash); },
  async commit() { say('Committing your capital'); const k = await kit();
    const { hash } = await run(k.vault, 'commit', { provider: k.me, ...mkt(), amount: u7(P.form.amount), discount_bps: P.form.bps }); done(Math.max(P.step, 4), 'commit', hash); },
  async crash() { say('Borrowing 8,000, cutting the price and opening the auction'); const k = await kit(); done(5, 'crash', (await run(k.box, 'crash', { visitor: k.me, nav: u7(P.form.nav / 100) })).hash); },
  async freeze() { say('The issuer is freezing your account'); const k = await kit(); done(P.step, 'freeze', (await run(k.box, 'freeze', { visitor: k.me, frozen: true })).hash); },
  async unfreeze() { say('The issuer is lifting the freeze'); const k = await kit(); done(P.step, 'unfreeze', (await run(k.box, 'freeze', { visitor: k.me, frozen: false })).hash); },
  async settle() {
    say('Settling the auction');
    const k = await kit();
    const { hash } = await run(k.vault, 'execute', { ...mkt(), user: IDS.sandbox });
    P.settledAt = L.live?.offset ?? null; done(6, 'settle', hash);
  },
};
async function act(name) {
  if (L.busy) return;
  L.busy = name; L.err = null; renderPractice(true);
  try { await ACTIONS[name](); await readPractice(); } catch (e) { console.error(e); L.err = { name, text: plainError(e) }; }
  L.busy = null; L.note = ''; renderPractice(true);
}
/** Everything shown on the right comes from the vault, not from what the page remembers. */
async function readPractice() {
  if (!P.pool || P.step < 1) return;
  const k = await kit(), of = (provider) => peek(k.vault, 'get_commitment', { provider, ...mkt() });
  const [mine, house, ck, s] = await Promise.all([of(k.me), of(IDS.sandbox), peek(k.vault, 'check', { ...mkt(), user: IDS.sandbox }), session()]);
  const c = (x) => x && { available: n7(x.amount - x.pending), bps: x.discount_bps, fees: n7(x.fees), filled: n7(x.filled), seized: n7(x.seized) };
  L.live = { mine: c(mine), house: c(house), frozen: !!s?.frozen, nav: n7(s?.nav), code: ck?.code, debt: n7(ck?.debt), capacity: n7(ck?.capacity), settleAt: ck?.settle_at, offset: ck?.offset, at: Date.now() };
  if (s && s.step === 3 && P.step < 5) P.step = 5;
  // someone else may have settled it: execute is open to anyone
  if (P.step === 5 && ck?.code === 17) P.step = 6;
  prSave();
}

/* ---------- drawing ------------------------------------------------------------------------------ */
const prBtn = (name, text, cls = '') => `<button class="btn ${cls}" data-pr="${name}" ${L.busy ? 'disabled' : ''}>${L.busy === name ? `<span class="spin"></span>${esc(L.note || 'Working')}` : text}</button>`;
const prErr = (...names) => (L.err && names.includes(L.err.name) ? `<p class="pr-err">${esc(L.err.text)}</p>` : '');
const prRange = (id, label, text, min, max, step) => `<div class="field"><label><span>${label}</span><b class="num" data-pr-l="${id}">${text}</b></label><input type="range" data-pr-in="${id}" min="${min}" max="${max}" step="${step}" value="${P.form[id]}" aria-label="${label}"></div>`;
const PR_TEXT = { amount: (v) => `${fmt(v)} TUSDC`, bps: (v) => `${(v / 100).toFixed(2)}%`, nav: (v) => `$${(v / 100).toFixed(2)}` };
const receipt = (key) => (P.tx[key] ? ` ${hashLink(P.tx[key])}` : '');

function auctionStep() {
  const v = L.live; if (!v) return '<p class="muted">Reading the vault…</p>';
  const short = v.debt - v.capacity, wait = Math.max(0, (v.settleAt || 0) - v.offset), over = v.code === 17;
  const text = v.code === 0 ? ['good', 'The vault is ready to settle this auction.', 'Anyone may press this. The vault pays every provider its own quote or does nothing.']
    : v.code === 2 ? ['bad', `Short by ${fmt(short)} TUSDC. The vault refuses to settle.`, v.frozen ? 'Your account is frozen, so your capital no longer counts. The vault never promises capital that can\'t settle.' : 'It never fills part of an auction. Commit more, or wait for the bid to shrink.']
    : v.code === 1 ? ['good', `Covered. Settles in about ${clock(wait)}.`, `At ledger +${v.settleAt} the collateral first pays every quote used. You can close this page and come back.`]
    : over ? ['dim', 'The auction is closed.', ''] : ['bad', `Held: ${PR_ERR[v.code] || 'the vault is waiting'}.`, ''];
  return `<div class="pr-verdict ${text[0]}"><b>${text[1]}</b><span>${text[2]}</span></div>
    <div class="timing"><div><b>Auction</b><span class="num">+${v.offset ?? 0} of 400 ledgers</span></div><div class="track"><i style="width:${Math.min(100, ((v.offset || 0) / (v.settleAt || 200)) * 100)}%"></i></div></div>
    <div class="pr-row">${v.code === 0 ? prBtn('settle', 'Settle the loan') : ''}${v.frozen ? prBtn('unfreeze', 'Lift the freeze', v.code === 0 ? 'ghost' : '') : prBtn('freeze', 'Have the issuer freeze me', 'ghost')}</div>
    ${v.code === 2 && !v.frozen ? `${prRange('amount', 'Commit more', PR_TEXT.amount(P.form.amount), 500, 6000, 500)}<div class="pr-row">${prBtn('commit', 'Commit')}</div>` : ''}${prErr('settle', 'freeze', 'unfreeze', 'commit')}`;
}
function resultStep() {
  const v = L.live; if (!v) return '<p class="muted">Reading the vault…</p>';
  const line = (n, c) => (c?.filled ? `<div class="row"><span>${n}</span><span>paid ${fmt(c.filled, 2)} TUSDC, received ${fmt(c.seized, 2)} PFUND</span></div>` : '');
  const gain = v.mine?.filled ? v.mine.seized * v.nav - v.mine.filled : null;
  return `<p>The debt was repaid and the collateral reached approved holders in one transaction.${receipt('settle')}</p><div class="facts">${line('You', v.mine)}${line('House provider', v.house)}
    ${gain != null ? `<div class="row"><span>Your discount, at $${v.nav.toFixed(2)}</span><span>$${fmt(gain, 2)}</span></div>` : ''}<div class="row"><span>Your standby fees</span><span>${fmt(v.mine?.fees, 4)} TUSDC</span></div></div>
    <div class="pr-row"><a class="btn" href="#/app/proof">See the main proof</a><button class="btn ghost" data-pr-reset>Start a new market</button></div>`;
}
const STEPS = [
  ['Open your own market', () => `<p>We deploy a new Blend pool just for you, lend 12,000 test dollars to it, and commit a house provider with 6,000 at a 3.00% discount. It takes about half a minute.</p><div class="pr-row">${prBtn('open', 'Open my market')}</div>${prErr('open')}`,
    () => `Your pool is live.${receipt('open')}`],
  ['Try to provide capital without approval', () => `<p>The fund token can only be held by accounts its issuer approves. You aren't approved yet, so the vault should say no.</p><div class="pr-row">${prBtn('refuse', 'Try to commit 4,000 TUSDC')}</div>${prErr('refuse')}`,
    () => 'Refused by the vault: <b>NotApproved</b>. It never counts capital that couldn\'t receive the collateral.'],
  ['Get approved by the issuer', () => `<p>A real issuer runs its own checks first. The practice issuer says yes to everyone, and sends you 10,000 test dollars.</p><div class="pr-row">${prBtn('approve', 'Request approval')}</div>${prErr('approve')}`,
    () => `Approved by the issuer.${receipt('approve')}`],
  ['Commit standby capital', () => `<p>You promise to buy collateral at your quoted discount. A lower quote fills first. The loan will be 8,000 and the house covers 6,000, so the rest is up to you.</p>${prRange('amount', 'Your capital', PR_TEXT.amount(P.form.amount), 500, 10000, 500)}${prRange('bps', 'Your discount to NAV', PR_TEXT.bps(P.form.bps), 0, 500, 25)}<div class="pr-row">${prBtn('commit', 'Commit capital')}</div>${prErr('commit')}`,
    () => `${L.live?.mine ? `On standby at ${(L.live.mine.bps / 100).toFixed(2)}%.` : 'Committed.'}${receipt('commit')}`],
  ['Crash the price', () => `<p>A borrower takes 8,000 against 10,000 fund shares. Then the fund's price drops and Blend opens a liquidation auction. All in one transaction.</p>${prRange('nav', 'New price per share, from $1.00', PR_TEXT.nav(P.form.nav), 50, 87, 1)}<div class="pr-row">${prBtn('crash', 'Crash the price')}</div>${prErr('crash')}`,
    () => `Price cut to $${(L.live?.nav || P.form.nav / 100).toFixed(2)}. Auction opened.${receipt('crash')}`],
  ['Watch the vault protect the exit', auctionStep, () => `Settled${P.settledAt ? ` at about +${P.settledAt}` : ''}.${receipt('settle')}`],
  ['Result', resultStep, () => ''],
];
function practiceState() { // the shape depthChart() reads
  const v = L.live, list = [];
  const add = (name, c, frozen) => c?.available > 0 && list.push({ name, frozen, commitment: { available: c.available, discountBps: c.bps } });
  if (P.step >= 1) add('house', v?.house || { available: HOUSE.cap, bps: HOUSE.bps });
  if (P.step >= 4) add('you', v?.mine, v?.frozen);
  else if (P.step === 3) add('you', { available: P.form.amount, bps: P.form.bps });
  return { v2: { market: { paused: 0 }, providers: list }, coverage: { outstanding: P.step === 5 ? v?.debt || 8000 : P.step >= 1 && P.step < 5 ? 8000 : 0 } };
}
function renderPractice(force) {
  if (page !== 'practice') return;
  if (!IDS) { if (!L.asked) { L.asked = true; fetch('/api/ids').then((r) => r.json()).then((x) => { IDS = x; renderPractice(true); libs().catch(() => {}); }).catch(() => { L.asked = false; setTimeout(renderPractice, 2000); }); } return; }
  if (!IDS.sandbox) { setHTML($('pr-steps'), '<div class="panel"><p>The practice market is not available on this copy.</p></div>'); return; }
  if (!L.busy && P.step >= 1 && Date.now() - L.at > 5500) { L.at = Date.now(); readPractice().then(() => renderPractice()).catch(() => {}); }
  if (force === true || !L.dragging) setHTML($('pr-steps'), STEPS.map(([title, body, past], i) => {
    const state = i < P.step ? 'done' : i === P.step ? 'now' : 'next';
    if (i === 6 && P.step < 6) return '';
    return `<li class="pr-step ${state}"><span class="pr-n">${state === 'done' ? icon('check') : i + 1}</span><div><h3>${title}</h3>${state === 'done' ? `<div class="pr-past">${past()}</div>` : state === 'now' ? body() : ''}</div></li>`;
  }).join(''));
  drawPracticeSide();
}
function drawPracticeSide() {
  const s = practiceState(), d = depth(s), v = L.live, preview = P.step === 3;
  setHTML($('pr-chart'), P.step < 1 ? '<div class="empty"><h3>No market yet</h3><p>Your coverage appears here once your pool is open.</p></div>' : depthChart(s, innerWidth < 720 ? { w: 400, h: 280 } : { w: 620, h: 330 }));
  $('pr-chart-h').textContent = preview ? 'Your coverage, if you commit this' : 'Your coverage';
  const r = d.debt ? d.total / d.debt : null;
  setHTML($('pr-kpis'), P.step < 1 ? '' : kpi('Can settle now', fmt(d.total), 'TUSDC', d.debt && d.total < d.debt ? 'bad' : '') + kpi('Loan to cover', d.debt ? fmt(d.debt) : 'None', d.debt ? 'TUSDC' : 'nothing is open') + kpi('Coverage', ratioText(r), '', r != null && r < 1 ? 'bad' : '')
    + kpi('Your fees', P.step >= 4 ? fmt(v?.mine?.fees, 4) : '0', v?.frozen ? 'stopped while frozen' : 'TUSDC, earned by the ledger', v?.frozen ? 'bad' : ''));
  const k = L.kit;
  setHTML($('pr-ids'), P.pool ? [['Your account', k?.me, acUrl], ['Your Blend pool', P.pool, ctUrl], ['Standby vault v7', IDS.vault2, ctUrl]].filter(([, id]) => id).map(([n, id, u]) => `<div class="row"><span>${n}</span><span><a class="hash" href="${u(id)}" target="_blank" rel="noopener">${short(id)}${icon('ext')}</a></span></div>`).join('') : '');
}
function bindPractice() {
  const box = $('pr-steps');
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pr]'); if (b && !b.disabled) act(b.dataset.pr);
    if (e.target.closest('[data-pr-reset]')) { localStorage.removeItem(PR_KEY); Object.assign(P, { secret: null, step: 0, pool: null, tx: {}, settledAt: null }); Object.assign(L, { kit: null, live: null, err: null }); renderPractice(true); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  });
  box.addEventListener('input', (e) => { const id = e.target.dataset.prIn; if (!id) return; P.form[id] = Number(e.target.value); box.querySelector(`[data-pr-l="${id}"]`).textContent = PR_TEXT[id](P.form[id]); prSave(); drawPracticeSide(); });
  box.addEventListener('pointerdown', (e) => { if (e.target.type === 'range') L.dragging = true; });
  window.addEventListener('pointerup', () => { L.dragging = false; });
}
