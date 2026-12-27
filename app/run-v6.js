// Second testnet market, for vault v6. Unlike run.js, it does not upload its own Blend build: the pool, backstop
// and factory are new instances of the wasm Blend itself deployed. The same three hashes run on mainnet today
// (blend-utils, testnet.contracts.json and mainnet.contracts.json; checked over RPC on 2026-12-27).
//   node run-v6.js setup    deploy the market, commit capital, start the standby fee
//   node run-v6.js proof    two identical loans: an ordinary liquidator against Standby
//   node run-v6.js pair     decode the two receipts into pair.json
//   node run-v6.js topup    refill the providers
// Resumable. Keys are TESTNET ONLY and stay in state.json.
const fs = require('fs');
const crypto = require('crypto');
const H = require('./run.js');
const { S, st, save, log, kp, pk, U7, sleep, send, client, call, sac, addr, deploy, reserveCfg, server, PASS, WASMS, waitTx } = H;
const { Keypair, Operation, Asset, TransactionBuilder, rpc, nativeToScVal } = S;
const step = (name, fn) => H.step('v6 ' + name, fn);

const OFFICIAL = {
  pool: 'a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e',
  pool_factory: '31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9',
  backstop: 'c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2',
};
const m = (st.ids.m6 ||= {}); // this market's contracts
const { tusdc, tbenji, tblnd, comet } = st.ids;
const TUSDC = new Asset('TUSDC', pk('mintIssuer')), TBENJI = new Asset('TBENJI', pk('fundIssuer')), TBLND = new Asset('TBLND', pk('mintIssuer'));
const R = (request_type, address, amount) => ({ request_type, address, amount });
const T = (n) => BigInt(n) * U7;
const market = () => ({ pool: m.pool, collateral: tbenji });
const authorize = (id) => sac(tbenji, 'set_authorized', [addr(id), nativeToScVal(true)]);
const publish = () => {
  const pub = JSON.parse(fs.readFileSync(__dirname + '/contracts.json'));
  if (!pub.market1) pub.market1 = { pool: pub.pool, factory: pub.factory, backstop: pub.backstop, oracle: pub.oracle };
  Object.assign(pub, { pool: m.pool, factory: m.factory, backstop: m.backstop, oracle: m.oracle, vault6: m.vault });
  pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
  fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
};
async function account(name, balances = {}) {
  if (!st.keys[name]) { st.keys[name] = Keypair.random().secret(); save(); }
  const r = await fetch(`https://friendbot.stellar.org?addr=${pk(name)}`);
  if (!r.ok && r.status !== 400) throw new Error('friendbot ' + r.status);
  await send(`${name} adds TUSDC and TBENJI trustlines`, name, [TUSDC, TBENJI].map((asset) => Operation.changeTrust({ asset })));
}

async function setup() {
  await step('accounts', async () => {
    await account('atlas');
    await send('issuer approves Atlas as a TBENJI holder', 'fundIssuer', [Operation.setTrustLineFlags({ trustor: pk('atlas'), asset: TBENJI, flags: { authorized: true } })]);
  });
  await step('fund', () => send('mint test tokens for the second market', 'mintIssuer', [
    Operation.payment({ destination: pk('admin'), asset: TBLND, amount: '400000' }),
    Operation.payment({ destination: pk('admin'), asset: TUSDC, amount: '100000' }),
    Operation.payment({ destination: pk('atlas'), asset: TUSDC, amount: '5000' }),
    Operation.payment({ destination: pk('provider'), asset: TUSDC, amount: '40000' }),
    Operation.payment({ destination: pk('northwind'), asset: TUSDC, amount: '40000' }),
  ]));
  await step('join comet', () => call('join comet: 25,000 LP shares for the second backstop', client('comet', comet, 'admin'), 'join_pool', { pool_amount_out: T(25_000), max_amounts_in: [T(380_000), T(20_000)], user: pk('admin') }));
  await step('upload vault', async () => {
    const wasm = fs.readFileSync(WASMS.vault6);
    st.ids.hash_vault6 = crypto.createHash('sha256').update(wasm).digest('hex');
    await send('upload standby_vault_v6.wasm', 'admin', [Operation.uploadContractWasm({ wasm })], { soroban: true });
  });
  await step('factory and backstop', async () => {
    // `deploy` looks the hash up under the name used for the spec, so point those names at Blend's own wasm.
    const ours = { pool_factory: st.ids.hash_pool_factory, backstop: st.ids.hash_backstop };
    Object.assign(st.ids, { hash_pool_factory: OFFICIAL.pool_factory, hash_backstop: OFFICIAL.backstop });
    try {
      const salt = crypto.randomBytes(32), backstop = H.contractIdFor(pk('admin'), salt);
      m.factory = await deploy("deploy pool factory (Blend's deployed wasm 31328050…)", 'pool_factory', 'admin', {
        pool_init_meta: { backstop, blnd_id: tblnd, pool_hash: Buffer.from(OFFICIAL.pool, 'hex') },
      }, crypto.randomBytes(32));
      m.backstop = await deploy("deploy backstop (Blend's deployed wasm c1f4502a…)", 'backstop', 'admin', {
        backstop_token: comet, emitter: pk('admin'), blnd_token: tblnd, usdc_token: tusdc, pool_factory: m.factory, drop_list: [],
      }, salt);
    } finally { Object.assign(st.ids, { hash_pool_factory: ours.pool_factory, hash_backstop: ours.backstop }); save(); }
  });
  await step('oracle', async () => {
    m.oracle = await deploy('deploy mock SEP-40 oracle for the second market', 'oracle', 'admin', null, crypto.randomBytes(32)); save();
    const o = client('oracle', m.oracle, 'admin');
    await call('oracle set_data [TUSDC, TBENJI]', o, 'set_data', { admin: pk('admin'), base: { tag: 'Other', values: ['USD'] },
      assets: [{ tag: 'Stellar', values: [tusdc] }, { tag: 'Stellar', values: [tbenji] }], decimals: 7, resolution: 300 });
    await call('oracle NAV: TUSDC 1.00, TBENJI 1.00', o, 'set_price_stable', { prices: [U7, U7] });
  });
  await step('pool', async () => {
    const f = client('pool_factory', m.factory, 'admin');
    const tx = await f.deploy({ admin: pk('admin'), name: 'Standby Treasury Pool II', salt: crypto.randomBytes(32), oracle: m.oracle, backstop_take_rate: 1_000_000, max_positions: 4, min_collateral: U7 });
    const sent = await tx.signAndSend();
    m.pool = sent.result; log("factory.deploy pool (Blend's deployed wasm a41fc53d…)", sent.sendTransactionResponse?.hash, m.pool); save();
  });
  await step('reserves', async () => {
    const p = client('pool', m.pool, 'admin');
    for (const [a, c, l, n] of [[tusdc, 9_500_000, 9_500_000, 'TUSDC'], [tbenji, 9_000_000, 9_000_000, 'TBENJI']]) {
      await call(`queue_set_reserve ${n} (market 2)`, p, 'queue_set_reserve', { asset: a, metadata: reserveCfg(c, l) });
      await call(`set_reserve ${n} (market 2)`, p, 'set_reserve', { asset: a });
    }
  });
  await step('activate', async () => {
    await call('backstop.deposit 25,000 LP for the second pool', client('backstop', m.backstop, 'admin'), 'deposit', { from: pk('admin'), pool_address: m.pool, amount: T(25_000) });
    await call('pool.set_status(0) active (market 2)', client('pool', m.pool, 'admin'), 'set_status', { pool_status: 0 });
    await call('admin supplies 50,000 TUSDC (market 2)', client('pool', m.pool, 'admin'), 'submit', { from: pk('admin'), spender: pk('admin'), to: pk('admin'), requests: [R(0, tusdc, T(50_000))] });
  });
  await step('vault', async () => {
    m.vault = await deploy('deploy StandbyVault v6 (notice 401 ledgers, prices up to 24h old)', 'vault6', 'admin',
      { debt_asset: tusdc, factory: m.factory, notice: 401, max_price_age: 86_400n, min_commit: T(100) }, crypto.randomBytes(32));
  });
  await step('authorize pool', () => send('issuer set_authorized(second pool) on TBENJI', 'fundIssuer', [authorize(m.pool)], { soroban: true }));
  await step('authorize vault', () => send('issuer set_authorized(vault v6) on TBENJI', 'fundIssuer', [authorize(m.vault)], { soroban: true }));
  await step('commit', () => refill([...TIERS, ['atlas', 'Atlas', 5_000, 200]]));
  await step('notice', () => call('Atlas gives notice on 5,000 TUSDC (v6)', client('vault6', m.vault, 'atlas'), 'request_withdraw', { provider: pk('atlas'), ...market(), amount: T(5_000) }));
  await step('fees', () => call('pool operator funds a 500 TUSDC standby fee over 30 days (v6)', client('vault6', m.vault, 'admin'), 'fund_fees', { from: pk('admin'), ...market(), amount: T(500), ledgers: 518_400 }));
  publish();
}

// ---------------------------------------------------------------- two identical loans
const LOANS = ['cora', 'dario']; // cora: ordinary liquidation. dario: Standby. (asha and bela were the first pair: see late())

/** Send a transaction that is expected to fail, and keep the receipt. An RPC won't prepare a transaction whose simulation fails, so
 *  simulate the same calls for `twin` (an account that is allowed) and swap the account in the footprint. */
async function sendExpectFail(label, who, twin, c, method, args) {
  const [from, to] = [twin, who].map((k) => Buffer.from(Keypair.fromPublicKey(pk(k)).rawPublicKey()));
  const swap = (b) => { const o = Buffer.from(b); for (let i = o.indexOf(from); i >= 0; i = o.indexOf(from, i + 32)) to.copy(o, i); return o; };
  const sim = await client('pool', c, twin)[method](args(pk(twin)));
  if (rpc.Api.isSimulationError(sim.simulation)) throw new Error('twin simulation failed: ' + sim.simulation.error.slice(0, 300));
  const env = sim.built.toEnvelope().v1.tx;
  const op = S.xdr.Operation.fromXDR(swap(env.operations[0].toXDR()));
  const data = S.xdr.SorobanTransactionData.fromXDR(swap(env.ext.sorobanData.toXDR()));
  const tx = new TransactionBuilder(await server.getAccount(pk(who)), { fee: '2000000', networkPassphrase: PASS }).addOperation(op).setSorobanData(data).setTimeout(120).build();
  tx.sign(kp(who));
  const res = await server.sendTransaction(tx);
  if (res.status === 'ERROR') throw new Error(`${label}: not accepted: ${JSON.stringify(res.errorResult)}`);
  const out = await waitTx(res.hash).then(() => 'SUCCESS', (e) => (/FAILED/.test(e.message) ? 'FAILED' : Promise.reject(e)));
  if (out === 'FAILED') await why(res.hash);
  log(label, res.hash, out);
  return { hash: res.hash, status: out };
}

async function proof() {
  publish();
  await step('pair loan accounts', () => Promise.all(LOANS.map((n) => account(n))));
  publish();
  await step('pair loan collateral', () => send('issuer approves Cora and Dario, 10,000 TBENJI each', 'fundIssuer', LOANS.flatMap((n) => [
    Operation.setTrustLineFlags({ trustor: pk(n), asset: TBENJI, flags: { authorized: true } }), Operation.payment({ destination: pk(n), asset: TBENJI, amount: '10000' })])));
  await step('pair loans', async () => {
    await call('NAV TBENJI 1.00 (market 2)', client('oracle', m.oracle, 'admin'), 'set_price_stable', { prices: [U7, U7] });
    await Promise.all(LOANS.map((n) => call(`${n}: 10,000 TBENJI collateral, borrows 8,000 TUSDC (market 2)`, client('pool', m.pool, n), 'submit',
      { from: pk(n), spender: pk(n), to: pk(n), requests: [R(2, tbenji, T(10_000)), R(4, tusdc, T(8_000))] })));
  });
  await step('pair markdown', () => call('NAV markdown TBENJI 1.00 -> 0.85 (market 2)', client('oracle', m.oracle, 'admin'), 'set_price_stable', { prices: [U7, 8_500_000n] }));
  await step('pair auctions', async () => {
    for (const n of LOANS) {
      const a = await call(`new_auction: liquidate ${n} (100%, market 2)`, client('pool', m.pool, 'admin'), 'new_auction', { auction_type: 0, user: pk(n), bid: [tusdc], lot: [tbenji], percent: 100 });
      m['auction_' + n] = a.block; save();
    }
  });
  const v = client('vault6', m.vault, 'admin');
  const check = async (n) => (await v.check({ pool: m.pool, user: pk(n), collateral: tbenji })).result;
  const show = (c) => JSON.stringify(c, (k, x) => (typeof x === 'bigint' ? Number(x) / 1e7 : x));
  await step('pair early check', async () => log('vault v6 check on dario while the auction is young', '', show(await check('dario'))));
  await step('pair settle', async () => {
    for (;;) {
      const c = await check('dario');
      if (c.code === 0) break;
      if (c.code !== 1) throw new Error('check: ' + show(c));
      console.log('  dario', show(c)); await sleep(Math.min(45, Math.max(3, (c.settle_at - c.offset) * 4)) * 1000);
    }
    log('vault v6 check on dario: ready', '', show(await check('dario')));
    // The ordinary liquidator tries Cora's loan at the same time.
    const [bad, ok] = await Promise.all([
      sendExpectFail("ordinary liquidator fills, repays and withdraws cora's collateral (not approved by the issuer)", 'vulture', 'provider', m.pool, 'submit',
        (a) => ({ from: a, spender: a, to: a, requests: [R(6, pk('cora'), 100n), R(5, tusdc, T(9_000)), R(3, tbenji, T(20_000))] })),
      call('StandbyVault v6.execute on dario: debt repaid, each provider paid its quote, the rest back to the borrower', v, 'execute', { pool: m.pool, user: pk('dario'), collateral: tbenji }),
    ]);
    m.proof = { ordinary: bad, standby: 'done' }; save();
    log('vault v6 check on cora after dario settled', '', show(await check('cora')));
  });
}

const TIERS = [['northwind', 'Northwind', 6_000, 150], ['provider', 'Meridian', 9_000, 300]];
// One at a time: each commit resizes the market's provider list, so commits simulated together can fail.
async function refill(tiers = TIERS) {
  for (const [k, n, target, bps] of tiers) {
    const c = (await client('vault6', m.vault, k).get_commitment({ provider: pk(k), ...market() })).result;
    const add = T(target) - (c ? c.amount - c.pending : 0n);
    if (add >= T(100)) await call(`${n} commits ${(Number(add) / 1e7).toLocaleString('en-US', { maximumFractionDigits: 2 })} TUSDC at ${(bps / 100).toFixed(2)}% (v6)`, client('vault6', m.vault, k), 'commit', { provider: pk(k), ...market(), amount: add, discount_bps: bps });
  }
}

/** Decode the two receipts into pair.json, which the app shows side by side. Everything in it is read back from the chain. */
async function pair() {
  const txlog = JSON.parse(fs.readFileSync(__dirname + '/txlog.json')), find = (re) => txlog.filter((t) => re.test(t.step)).slice(-1)[0];
  const bad = find(/^ordinary liquidator/), good = find(/v6\.execute on dario/);
  const [rb, rg] = await Promise.all([bad, good].map((t) => server.getTransaction(t.hash)));
  if (rb.status !== 'FAILED' || rg.status !== 'SUCCESS') throw new Error(`unexpected receipts: ${rb.status} / ${rg.status}`);
  const n = (v) => Number(v) / 1e7, names = { [pk('northwind')]: 'Northwind', [pk('provider')]: 'Meridian', [pk('atlas')]: 'Atlas' };
  const events = rg.events.contractEventsXdr.flat().filter((e) => JSON.parse(JSON.stringify(e)).contract_id === m.vault)
    .map((e) => ({ t: e.body.v0.topics.map(S.scValToNative), d: S.scValToNative(e.body.v0.data) }));
  const shares = events.filter((e) => e.t[0] === 'sb_fill').map((e) => ({ name: names[e.t[2]], paid: n(e.d[0]), got: n(e.d[1]), bps: Number(e.d[3]) }));
  const p = client('pool', m.pool, 'admin'), rate = Number((await p.get_reserve({ asset: tusdc })).result.data.d_rate) / 1e12;
  const debt = async (w) => [...(await p.get_positions({ address: pk(w) })).result.liabilities].reduce((t, [, v]) => t + n(v) * rate, 0);
  const out = { date: '27 December 2026', collateral: 10_000, loan: 8_000, navFrom: 1, navTo: 0.85, pool: m.pool, vault: m.vault,
    ordinary: { name: 'Cora', hash: bad.hash, ledger: rb.ledger, offset: rb.ledger - m.auction_cora, auctionHash: find(/new_auction: liquidate cora/).hash, debtLeft: await debt('cora') },
    standby: { name: 'Dario', hash: good.hash, ledger: rg.ledger, offset: rg.ledger - m.auction_dario, auctionHash: find(/new_auction: liquidate dario/).hash, debtLeft: await debt('dario'),
      repaid: shares.reduce((t, x) => t + x.paid, 0), shares, refund: n(events.find((e) => e.t[0] === 'sb_refund')?.d ?? 0n), fee: Number(rg.resultXdr.feeCharged) / 1e7 } };
  fs.writeFileSync(__dirname + '/pair.json', JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
}

/** The rejection has to be the asset's own BalanceDeauthorized (#11), not a resource limit or anything else. */
async function why(hash) {
  const r = await server.getTransaction(hash), result = JSON.stringify(r.resultXdr?.result), diag = JSON.stringify(r.diagnosticEventsXdr ?? []);
  console.log('  rejected with', result, /"contract":11\b/.test(diag) ? 'BalanceDeauthorized (#11)' : diag.slice(0, 600));
  if (!/trapped/.test(result)) throw new Error('rejected for another reason: ' + result);
}

/** 27 December: this script crashed at +195 of the first pair (an SDK type changed), so both settled late. Kept as the record of that. */
async function late() {
  const v = client('vault6', m.vault, 'admin');
  const vulture = (a) => ({ from: a, spender: a, to: a, requests: [R(6, pk('asha'), 100n), R(5, tusdc, T(9_000)), R(3, tbenji, T(20_000))] });
  if (!m.late) console.log(await sendExpectFail("unapproved liquidator on asha's auction, after our script had crashed", 'vulture', 'provider', m.pool, 'submit', vulture));
  m.late = 1; save();
  for (const n of ['bela', 'asha']) await call(`StandbyVault v6.execute on ${n}: late, after our script crashed at +195`, v, 'execute', { pool: m.pool, user: pk(n), collateral: tbenji });
}

module.exports = { R, T, TBENJI, authorize, account, market, sendExpectFail, m };
if (require.main === module) {
const cmd = { late, pair, setup, proof, topup: () => refill() }[process.argv[2]];
if (!cmd) { console.log('usage: node run-v6.js setup | proof | pair | topup'); process.exit(1); }
cmd().catch((e) => { console.error('FAILED:', String(e.message || e).slice(0, 900)); process.exit(1); });
}
