// Vault v7 on the second testnet market (see run-v6.js for the pool, which runs Blend's own deployed code).
//   node run-v7.js setup    deploy v7, commit capital, start the standby fee
//   node run-v7.js proof    three identical loans (rejected, settled on time, settled late) and a freeze that stops a fee
//   node run-v7.js pair     decode the receipts into pair.json and late.json
//   node run-v7.js topup    refill the providers
//   node run-v7.js healthy  open one healthy loan for the live app to show
//   node run-v7.js publish  point the app at v7
// Resumable. Keys are TESTNET ONLY and stay in state.json.
const fs = require('fs');
const crypto = require('crypto');
const H = require('./run.js');
const { R, T, TBENJI, authorize, account, market, sendExpectFail, m } = require('./run-v6.js');
const { S, st, save, log, pk, U7, sleep, send, client, call, deploy, server, WASMS } = H;
const { Operation } = S;
const { tusdc, tbenji } = st.ids;
const step = (name, fn) => H.step('v7 ' + name, fn);
const V = (who = 'admin') => client('vault7', m.vault7, who);
const n7 = (v) => Number(v) / 1e7;
const fmt = (v) => n7(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const TIERS = [['northwind', 'Northwind', 6_000, 150], ['provider', 'Meridian', 9_000, 300]];

// One at a time: each commit changes the market's shared provider list, so commits simulated together can fail.
async function refill(tiers = TIERS) {
  for (const [k, n, target, bps] of tiers) {
    const c = (await V(k).get_commitment({ provider: pk(k), ...market() })).result;
    const add = T(target) - (c ? c.amount - c.pending : 0n);
    if (add >= T(100)) await call(`${n} commits ${fmt(add)} TUSDC at ${(bps / 100).toFixed(2)}% (v7)`, V(k), 'commit', { provider: pk(k), ...market(), amount: add, discount_bps: bps });
  }
}

async function setup() {
  await step('upload', async () => {
    const wasm = fs.readFileSync(WASMS.vault7);
    st.ids.hash_vault7 = crypto.createHash('sha256').update(wasm).digest('hex');
    await send('upload standby_vault_v7.wasm', 'admin', [Operation.uploadContractWasm({ wasm })], { soroban: true });
  });
  await step('vault', async () => {
    m.vault7 = await deploy('deploy StandbyVault v7 (notice 401 ledgers, prices up to 24h old)', 'vault7', 'admin',
      { debt_asset: tusdc, factory: m.factory, notice: 401, max_price_age: 86_400n, min_commit: T(100) }, crypto.randomBytes(32));
    save();
  });
  await step('authorize vault', () => send('issuer set_authorized(vault v7) on TBENJI', 'fundIssuer', [authorize(m.vault7)], { soroban: true }));
  await step('fund', () => send('mint test tokens for vault v7', 'mintIssuer', ['atlas', 'provider', 'northwind'].map((k) =>
    Operation.payment({ destination: pk(k), asset: new S.Asset('TUSDC', pk('mintIssuer')), amount: k === 'atlas' ? '5000' : '40000' }))));
  await step('commit', () => refill([...TIERS, ['atlas', 'Atlas', 5_000, 200]]));
  await step('notice', () => call('Atlas gives notice on 5,000 TUSDC (v7)', V('atlas'), 'request_withdraw', { provider: pk('atlas'), ...market(), amount: T(5_000) }));
  await step('fees', () => call('pool operator funds a 500 TUSDC standby fee over 30 days (v7)', V(), 'fund_fees', { from: pk('admin'), ...market(), amount: T(500), ledgers: 518_400 }));
}

const LOANS = ['elio', 'femi', 'gala']; // rejected buyer, settled on time, settled late on purpose
const LATE_AT = 230;
const check = async (n) => (await V().check({ pool: m.pool, user: pk(n), collateral: tbenji })).result;
const show = (c) => JSON.stringify(c, (k, x) => (typeof x === 'bigint' ? n7(x) : x));
const fees = async (k) => (await V().get_commitment({ provider: pk(k), ...market() })).result.fees;
const credit = async () => (await client('pool', m.pool, 'admin').get_reserve({ asset: tusdc })).result.data.backstop_credit;
const freeze = (who, ok) => send(`issuer ${ok ? 'unfreezes' : 'freezes'} Northwind (v7)`, 'fundIssuer',
  [H.sac(tbenji, 'set_authorized', [H.addr(pk(who)), S.nativeToScVal(ok)])], { soroban: true });
const sync = (why) => call(`sync standby fees: ${why} (v7)`, V(), 'sync', market());
async function until(n, offset, code) {
  for (;;) {
    const c = await check(n);
    if (c.offset >= offset && (code === undefined || c.code === code)) return c;
    console.log(`  ${n}`, show(c)); await sleep(Math.min(40, Math.max(2, (offset - c.offset) * 4)) * 1000);
  }
}

async function proof() {
  await step('loan accounts', () => Promise.all(LOANS.map((n) => account(n))));
  await step('loan collateral', () => send('issuer approves Elio, Femi and Gala, 10,000 TBENJI each', 'fundIssuer', LOANS.flatMap((n) => [
    Operation.setTrustLineFlags({ trustor: pk(n), asset: TBENJI, flags: { authorized: true } }), Operation.payment({ destination: pk(n), asset: TBENJI, amount: '10000' })])));
  await step('more to lend', () => call('admin supplies 30,000 TUSDC (market 2)', client('pool', m.pool, 'admin'), 'submit', { from: pk('admin'), spender: pk('admin'), to: pk('admin'), requests: [R(0, tusdc, T(30_000))] }));
  await step('loans', async () => {
    await call('NAV TBENJI 1.00 (market 2)', client('oracle', m.oracle, 'admin'), 'set_price_stable', { prices: [U7, U7] });
    await Promise.all(LOANS.map((n) => call(`${n}: 10,000 TBENJI collateral, borrows 8,000 TUSDC (market 2)`, client('pool', m.pool, n), 'submit',
      { from: pk(n), spender: pk(n), to: pk(n), requests: [R(2, tbenji, T(10_000)), R(4, tusdc, T(8_000))] })));
  });
  await step('markdown', () => call('NAV markdown TBENJI 1.00 -> 0.85 (market 2)', client('oracle', m.oracle, 'admin'), 'set_price_stable', { prices: [U7, 8_500_000n] }));
  await step('auctions', async () => {
    for (const n of LOANS) {
      const a = await call(`new_auction: liquidate ${n} (100%, market 2)`, client('pool', m.pool, 'admin'), 'new_auction', { auction_type: 0, user: pk(n), bid: [tusdc], lot: [tbenji], percent: 100 });
      m['auction_' + n] = a.block; save();
    }
  });
  await step('freeze', async () => {
    const f = (m.freeze = {});
    await sync('before a freeze'); f.hash = (await freeze('northwind', false)).txHash; await sync('Northwind is frozen');
    f.n0 = n7(await fees('northwind')); f.m0 = n7(await fees('provider')); f.from = (await server.getLatestLedger()).sequence;
    await sleep(120_000);
    await sync('two minutes into the freeze');
    f.n1 = n7(await fees('northwind')); f.m1 = n7(await fees('provider')); f.to = (await server.getLatestLedger()).sequence;
    await freeze('northwind', true); await sync('the freeze is lifted'); save();
    log(`Northwind frozen for ${f.to - f.from} ledgers: it earned ${(f.n1 - f.n0).toFixed(4)}, Meridian ${(f.m1 - f.m0).toFixed(4)} TUSDC (v7)`, '');
  });
  await step('on time', async () => {
    console.log('  ready', show(await until('femi', 195, 0)));
    const vulture = (a) => ({ from: a, spender: a, to: a, requests: [R(6, pk('elio'), 100n), R(5, tusdc, T(9_000)), R(3, tbenji, T(20_000))] });
    await Promise.all([
      sendExpectFail("ordinary liquidator fills, repays and withdraws elio's collateral (not approved by the issuer, v7 run)", 'vulture', 'provider', m.pool, 'submit', vulture),
      call('StandbyVault v7.execute on femi: debt repaid, each provider paid its quote, the rest back to the borrower', V(), 'execute', { pool: m.pool, user: pk('femi'), collateral: tbenji }),
    ]);
  });
  await step('refill', () => refill());
  await step('late', async () => {
    console.log('  late', show(await until('gala', LATE_AT, 0)));
    m.credit0 = String(await credit()); save();
    await call('StandbyVault v7.execute on gala: late on purpose, lenders repaid before the borrower', V(), 'execute', { pool: m.pool, user: pk('gala'), collateral: tbenji });
    m.credit1 = String(await credit()); save();
  });
  await step('refill 2', () => refill());
}

/** Read the receipts back from the chain. Nothing in pair.json or late.json is typed by hand. */
async function pair() {
  const txlog = JSON.parse(fs.readFileSync(__dirname + '/txlog.json')), find = (re) => txlog.filter((t) => re.test(t.step)).slice(-1)[0];
  const names = { [pk('northwind')]: 'Northwind', [pk('provider')]: 'Meridian', [pk('atlas')]: 'Atlas' };
  const p = client('pool', m.pool, 'admin'), rate = Number((await p.get_reserve({ asset: tusdc })).result.data.d_rate) / 1e12;
  const debt = async (w) => [...(await p.get_positions({ address: pk(w) })).result.liabilities].reduce((t, [, v]) => t + n7(v) * rate, 0);
  const receipt = async (t, want) => { const r = await server.getTransaction(t.hash); if (r.status !== want) throw new Error(`${t.step}: ${r.status}`); return r; };
  const events = (r, vault) => r.events.contractEventsXdr.flat().filter((e) => JSON.parse(JSON.stringify(e)).contract_id === vault)
    .map((e) => ({ t: e.body.v0.topics.map(S.scValToNative), d: S.scValToNative(e.body.v0.data) }));
  const settled = async (who, re, vault = m.vault7) => {
    const t = find(re), r = await receipt(t, 'SUCCESS'), ev = events(r, vault), of = (k) => ev.filter((e) => e.t[0] === k);
    const shares = of('sb_fill').map((e) => ({ name: names[e.t[2]], paid: n7(e.d[0]), got: n7(e.d[1]), bps: Number(e.d[3]) }));
    return { name: who[0].toUpperCase() + who.slice(1), hash: t.hash, ledger: r.ledger, offset: r.ledger - m['auction_' + who], auctionHash: find(new RegExp(`new_auction: liquidate ${who}`)).hash,
      debtLeft: await debt(who), repaid: shares.reduce((a, x) => a + x.paid, 0), shares,
      extra: of('sb_extra').map((e) => ({ name: names[e.t[2]], paid: n7(e.d[0]), got: n7(e.d[1]), bps: Number(e.d[2]) })),
      toLenders: of('sb_whole').reduce((a, e) => a + n7(e.d[0]), 0), inKind: of('sb_whole').reduce((a, e) => a + n7(e.d[1]), 0),
      refund: n7(of('sb_refund')[0]?.d ?? 0n), fee: Number(r.resultXdr.feeCharged) / 1e7 };
  };
  const bad = find(/^ordinary liquidator.*v7 run/), rb = await receipt(bad, 'FAILED');
  const base = { date: '27 December 2026', collateral: 10_000, loan: 8_000, navFrom: 1, navTo: 0.85, pool: m.pool, vault: m.vault7 };
  const out = { ...base, ordinary: { name: 'Elio', hash: bad.hash, ledger: rb.ledger, offset: rb.ledger - m.auction_elio, auctionHash: find(/new_auction: liquidate elio/).hash, debtLeft: await debt('elio') },
    standby: await settled('femi', /v7\.execute on femi/) };
  const wo = (x) => ({ ...x, writtenOff: base.loan - x.repaid });
  const late = { ...base, before: wo(await settled('bela', /v6\.execute on bela/, m.vault)), ...wo(await settled('gala', /v7\.execute on gala/)), creditBefore: n7(m.credit0), creditAfter: n7(m.credit1), freeze: (({ from, to, n0, n1, m0, m1, hash, off }) => ({ from, to, n0, n1, m0, m1, hash: hash || off?.txHash }))(m.freeze) };
  fs.writeFileSync(__dirname + '/pair.json', JSON.stringify(out, null, 1));
  fs.writeFileSync(__dirname + '/late.json', JSON.stringify(late, null, 1));
  console.log(JSON.stringify({ out, late }, null, 1));
}

/** One healthy loan, so the live app shows a market at rest: 8,000 against 12,000 TBENJI at NAV 0.85, health 1.09. */
async function healthy() {
  await step('healthy loan', async () => {
    await account('hana');
    await send('issuer approves Hana, 12,000 TBENJI', 'fundIssuer', [Operation.setTrustLineFlags({ trustor: pk('hana'), asset: TBENJI, flags: { authorized: true } }), Operation.payment({ destination: pk('hana'), asset: TBENJI, amount: '12000' })]);
    await call('hana: 12,000 TBENJI collateral, borrows 8,000 TUSDC (market 2)', client('pool', m.pool, 'hana'), 'submit', { from: pk('hana'), spender: pk('hana'), to: pk('hana'), requests: [R(2, tbenji, T(12_000)), R(4, tusdc, T(8_000))] });
  });
  publish();
}

function publish() {
  const f = __dirname + '/contracts.json', pub = JSON.parse(fs.readFileSync(f));
  pub.vault7 = m.vault7;
  pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
  fs.writeFileSync(f, JSON.stringify(pub, null, 1));
}

const cmd = { setup, proof, pair, healthy, publish, topup: () => refill() }[process.argv[2]];
if (!cmd) { console.log('usage: node run-v7.js setup | proof | pair | healthy | topup | publish'); process.exit(1); }
Promise.resolve(cmd()).catch((e) => { console.error('FAILED:', String(e.message || e).slice(0, 900)); process.exit(1); });
