// Standby UI prototype server. Serves ui/ and /api/state, which reads the live testnet deployment
// (pool, vaults, oracle) over RPC. POST /api/provider/* signs provider actions with the TESTNET-ONLY demo
// keys in state.json and never returns key material. With keys it listens on this machine only. A public
// host always runs read-only: every POST is refused and the keeper is off (see READ_ONLY).
const http = require('http');
const fs = require('fs');
const path = require('path');
const S = globalThis.STELLAR_SDK || require('@stellar/stellar-sdk'); // set by vercel.mjs on Vercel
const { contract, rpc, Networks } = S;

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || (process.env.RENDER || process.env.VERCEL ? '0.0.0.0' : '127.0.0.1');
// Read-only when asked, when there are no keys, and whenever other machines can reach the server.
const READ_ONLY = process.env.READ_ONLY === '1' || !!process.env.VERCEL || !['127.0.0.1', 'localhost', '::1'].includes(HOST) || !fs.existsSync(path.join(__dirname, 'state.json'));
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '')).replace(/\/+$/, '');
const RPC = 'https://soroban-testnet.stellar.org';
const PASS = Networks.TESTNET;
const server = new rpc.Server(RPC);
// wasm paths in wasms.json are relative to this folder
const WASMS = Object.fromEntries(Object.entries(require('./wasms.json')).map(([k, p]) => [k, require('path').resolve(__dirname, p)]));
// The app runs on the newest vault. 'vault2' is the app-wide name for it; the older v2 stays listed as history.
const C = () => { const c = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts.json'))); c.vaultV2 = c.vault2; c.vaultV3 = c.vault3; c.vaultV4 = c.vault4; c.vaultV5 = c.vault5; c.vaultV6 = c.vault6; c.vault2 = c.vault7; return c; };
const market = (ids) => ({ pool: ids.pool, collateral: ids.tbenji }); // the vault binds capital to one pool and collateral
const KEYS = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'state.json'))).keys;
const PROVIDERS = { northwind: 'northwind', meridian: 'provider', atlas: 'atlas' }; // UI name -> state.json key name
const appendLog = (step, hash, note = '', addr) => {
  const log = TXLOG(); log.push({ step, hash, note, at: new Date().toISOString(), ...(addr ? { addr } : {}) });
  fs.writeFileSync(path.join(__dirname, 'txlog.json'), JSON.stringify(log, null, 1));
};
const ERRORS = { 1: 'TooEarly', 2: 'NoCapacity', 3: 'BadAmount', 4: 'BadDiscount', 5: 'NoticeNotOver', 6: 'NothingPending', 7: 'NotProvider', 8: 'NoPrice', 9: 'NothingOwed', 10: 'MarketPaused', 11: 'StalePrice', 12: 'QuoteNotMet', 13: 'UnknownPool', 14: 'NotApproved', 15: 'MarketFull', 16: 'UnsupportedAuction', 17: 'NoAuction', 18: 'BadConfig' };
const TXLOG = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'txlog.json')));
const spec = Object.fromEntries(Object.entries(WASMS).map(([k, p]) => [k, contract.Spec.fromWasm(fs.readFileSync(p))]));
spec.vault2 = spec.vault7;
// The public testnet RPC is shared and sometimes answers "preflight queue full": ask less at once, and ask again.
let inFlight = 0; const waiting = [];
async function simulate(tx) {
  if (inFlight >= 16) await new Promise((r) => waiting.push(r)); else inFlight++;
  try {
    for (let i = 1; ; i++) {
      let sim, err;
      try { sim = await server.simulateTransaction(tx); err = rpc.Api.isSimulationError(sim) ? sim.error : null; } catch (e) { err = e.message || String(e); if (i >= 4) throw e; }
      if (sim && !/queue full/i.test(err || '')) return sim;
      if (i >= 4) throw new Error(err);
      await new Promise((r) => setTimeout(r, 350 * i));
    }
  } finally { const next = waiting.shift(); if (next) next(); else inFlight--; }
}
// One round trip per read: simulations only need some existing source account, so it isn't fetched again each time.
const read = async (specName, contractId, method, args) => {
  const sp = spec[specName];
  const tx = new S.TransactionBuilder(await readSource(), { fee: '100', networkPassphrase: PASS })
    .addOperation(new S.Contract(contractId).call(method, ...sp.funcArgsToScVals(method, args || {}))).setTimeout(60).build();
  const sim = await simulate(tx);
  if (rpc.Api.isSimulationError(sim)) return null;
  return sp.funcResToNative(method, sim.result.retval);
};
const json = (f, none) => { const p = path.join(__dirname, f); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p)) : none; };
const num = (v, d = 7) => Number(v) / 10 ** d;
const SCALAR_12 = 1e12;
const mget = (m, k) => (m == null ? undefined : typeof m.get === 'function' ? m.get(k) : (m.find?.(([kk]) => String(kk) === String(k)) || [])[1]);

async function state() {
  const ids = C();
  const acct = ids.accounts;
  const latest = (await server.getLatestLedger()).sequence;
  const [navP, usdP, cfg, rUsdc, rBenji] = await Promise.all([
    read('oracle', ids.oracle, 'lastprice', { asset: { tag: 'Stellar', values: [ids.tbenji] } }),
    read('oracle', ids.oracle, 'lastprice', { asset: { tag: 'Stellar', values: [ids.tusdc] } }),
    read('pool', ids.pool, 'get_config', {}),
    read('pool', ids.pool, 'get_reserve', { asset: ids.tusdc }),
    read('pool', ids.pool, 'get_reserve', { asset: ids.tbenji }),
  ]);
  const nav = navP ? num(navP.price) : null;
  const dRate = Number(rUsdc.data.d_rate) / SCALAR_12;
  const bRate = Number(rBenji.data.b_rate) / SCALAR_12;
  const cf = num(rBenji.config.c_factor);
  const lf = num(rUsdc.config.l_factor);
  const iUsdc = rUsdc.config.index;
  const iBenji = rBenji.config.index;

  const borrowers = [];
  const runs = demoDb().runs.filter((r) => r.pool === ids.pool); // older runs used the first market
  const demoAddr = Object.fromEntries(runs.filter((r) => r.status !== 'failed').slice(-4).map((r) => [r.name.toLowerCase(), r.address]));
  const who2addr = { ...Object.fromEntries(['hana', 'cora', 'elio', 'femi', 'gala'].filter((w) => acct[w]).map((w) => [w, acct[w]])), ...demoAddr };
  const rows = await Promise.all(Object.keys(who2addr).map(async (who) => {
    const addr = who2addr[who];
    const [pos, auction] = await Promise.all([read('pool', ids.pool, 'get_positions', { address: addr }), read('pool', ids.pool, 'get_auction', { auction_type: 0, user: addr })]);
    const coll = num((mget(pos?.collateral, iBenji) ?? 0n)) * bRate;
    const debt = num((mget(pos?.liabilities, iUsdc) ?? 0n)) * dRate;
    let a = null;
    if (auction) {
      const elapsed = latest - auction.block;
      const lotBase = num(mget(auction.lot, ids.tbenji) ?? 0n) * bRate;
      const bidBase = num(mget(auction.bid, ids.tusdc) ?? 0n) * dRate;
      const lotMod = elapsed > 200 ? 1 : Math.max(0, elapsed) * 0.005;
      const bidMod = elapsed <= 200 ? 1 : elapsed < 400 ? 1 - (elapsed - 200) * 0.005 : 0;
      const c = await read('vault2', ids.vault2, 'check', { ...market(ids), user: addr });
      a = { block: auction.block, elapsed, lotBase, bidBase, lotNow: lotBase * lotMod, bidNow: bidBase * bidMod, expired: elapsed >= 400,
        check: c ? { code: c.code, reason: ERRORS[c.code] || null, settleAt: c.settle_at, debt: num(c.debt), capacity: num(c.capacity), providers: c.providers } : null };
    }
    const health = debt > 0 ? (coll * (nav ?? 0) * cf) / (debt / lf) : null;
    return { who, address: addr, demo: who in demoAddr, collateral: coll, debt, health, auction: a };
  }));
  borrowers.push(...rows);

  // The unapproved liquidator from the first market: it repaid a loan and its collateral is stuck in that pool.
  const vp = ids.market1 && await read('pool', ids.market1.pool, 'get_positions', { address: acct.vulture });
  const stuck = vp ? { address: acct.vulture, collateral: num(mget(vp.collateral, iBenji) ?? 0n) } : null;
  const outstanding = borrowers.reduce((s, b) => s + b.debt, 0);

  let v2 = null;
  if (ids.vault2) {
    const [cov, list, vcfg, mkt, fees] = await Promise.all([
      read('vault2', ids.vault2, 'coverage', market(ids)),
      read('vault2', ids.vault2, 'providers', market(ids)),
      read('vault2', ids.vault2, 'config', {}),
      read('vault2', ids.vault2, 'market', market(ids)),
      read('vault2', ids.vault2, 'fee_stream', market(ids)),
    ]);
    const notice = vcfg?.notice;
    const named = Object.entries(PROVIDERS).map(([name, key]) => [acct[key], name]).filter(([a]) => a);
    const byAddr = new Map(named);
    for (const a of list || []) if (!byAddr.has(a)) byAddr.set(a, null);
    const providers = (await Promise.all([...byAddr].map(async ([address, name]) => {
      const [c, auth, wallet, benji] = await Promise.all([
        read('vault2', ids.vault2, 'get_commitment', { provider: address, ...market(ids) }),
        sacAuthorized(ids.tbenji, address),
        read('comet', ids.tusdc, 'balance', { id: address }),
        read('comet', ids.tbenji, 'balance', { id: address }),
      ]);
      return {
        name: name || `${address.slice(0, 4)}…${address.slice(-4)}`, demo: !!name, address, frozen: auth === false, wallet: num(wallet ?? 0n), tbenji: num(benji ?? 0n),
        commitment: c ? { amount: num(c.amount), discountBps: c.discount_bps, pending: num(c.pending), unlock: c.unlock,
          available: num(c.amount - c.pending), filled: num(c.filled), seized: num(c.seized), fills: c.fills, fees: num(c.fees) } : null,
      };
    }))).filter(Boolean);
    const PAUSE = ['', 'The issuer froze the Standby vault on TBENJI', 'The issuer froze the Blend pool on TBENJI'];
    v2 = { id: ids.vault2, notice, maxPriceAge: vcfg ? Number(vcfg.max_price_age) : null, minCommit: vcfg ? num(vcfg.min_commit) : null,
      fees: fees ? { perLedger: num(fees.rate), end: fees.end, live: fees.end > latest && fees.rate > 0n } : null,
      market: mkt ? { paused: mkt.paused, reason: PAUSE[mkt.paused] || '', eligible: mkt.eligible, frozen: mkt.frozen, capacity: num(mkt.capacity), largest: num(mkt.largest) } : null, coverage: cov ? { committed: num(cov.committed), available: num(cov.available), underNotice: num(cov.under_notice), providers: cov.providers } : null, providers, listed: list?.length ?? 0 };
  }

  return {
    network: 'testnet', v2, latestLedger: latest, fetchedAt: new Date().toISOString(),
    demo: { current: publicRun(runs.slice().reverse().find((r) => r.status !== 'failed' || Date.now() - Date.parse(r.startedAt) < 10 * 60_000)), runs: runs.slice(-6).map(publicRun) },
    ids: { pool: ids.pool, vault: ids.vault, vault2: ids.vault2, vaultV2: ids.vaultV2, vaultV3: ids.vaultV3, vaultV4: ids.vaultV4, vaultV5: ids.vaultV5, vaultV6: ids.vaultV6, sandbox: ids.sandbox, pfund: ids.pfund, pfundIssuer: ids.pfundIssuer, mintIssuer: acct.mintIssuer, pool1: ids.market1?.pool, oracle: ids.oracle, tbenji: ids.tbenji, tusdc: ids.tusdc, backstop: ids.backstop, factory: ids.factory, comet: ids.comet },
    cases: json('cases.json', []), pair: json('pair.json', null), late: json('late.json', null), tests: json('tests.json', null),
    pool: { status: cfg.status, cFactor: cf, lFactor: lf, maxPositions: cfg.max_positions },
    nav, navTimestamp: navP ? Number(navP.timestamp) : null, usd: usdP ? num(usdP.price) : null,
    coverage: { committed: v2?.market?.capacity ?? 0, outstanding, ratio: outstanding > 0 ? (v2?.market?.capacity ?? 0) / outstanding : null },
    stuck,
    borrowers,
    txlog: await withStatus(TXLOG()),
  };
}

const txStatus = {};
async function withStatus(log) {
  // txlog.json carries statuses that are already final; the RPC only remembers recent transactions.
  for (const t of log) if (t.hash && t.status) txStatus[t.hash] = t.status;
  const todo = log.filter((t) => t.hash && !txStatus[t.hash]);
  await Promise.all(todo.map(async (t) => {
    try { const st = (await server.getTransaction(t.hash)).status; if (st !== 'NOT_FOUND') txStatus[t.hash] = st; } catch { /* retry next time */ }
  }));
  return log.map((t) => (t.hash ? { ...t, status: txStatus[t.hash] || 'UNKNOWN' } : t));
}

async function providerAction(name, action, body) {
  const key = PROVIDERS[name];
  if (!key) throw new Error('unknown provider');
  const ids = C();
  const kp = S.Keypair.fromSecret(KEYS()[key]);
  const c = new contract.Client(spec.vault2, { contractId: ids.vault2, rpcUrl: RPC, networkPassphrase: PASS, publicKey: kp.publicKey(), ...contract.basicNodeSigner(kp, PASS) });
  const U7 = 10_000_000;
  const amount = (v) => { const n = Number(v); if (!(n > 0) || n > 1e9) throw new Error('enter a positive amount'); return BigInt(Math.round(n * U7)); };
  let tx, label;
  if (action === 'commit') {
    const bps = Number(body.discount_bps);
    tx = await c.commit({ provider: kp.publicKey(), ...market(ids), amount: amount(body.amount), discount_bps: bps });
    label = `${name} commits ${Number(body.amount).toLocaleString()} TUSDC at ${(bps / 100).toFixed(2)}%`;
  } else if (action === 'request_withdraw') {
    tx = await c.request_withdraw({ provider: kp.publicKey(), ...market(ids), amount: amount(body.amount) });
    label = `${name} gives notice on ${Number(body.amount).toLocaleString()} TUSDC`;
  } else if (action === 'withdraw') {
    tx = await c.withdraw({ provider: kp.publicKey(), ...market(ids) });
    label = `${name} withdraws capital after notice`;
  } else if (action === 'claim_fees') {
    tx = await c.claim_fees({ provider: kp.publicKey(), ...market(ids) });
    label = `${name} claims standby fees`;
  } else throw new Error('unknown action');
  if (rpc.Api.isSimulationError(tx.simulation)) {
    const m = /Error\(Contract, #(\d+)\)/.exec(tx.simulation.error);
    throw new Error(m ? `Rejected by the vault: ${ERRORS[m[1]] || '#' + m[1]}` : tx.simulation.error.split('\n')[0]);
  }
  if (tx.result instanceof contract.Err) throw new Error(`Rejected by the vault: ${ERRORS[tx.result.unwrapErr().code] || JSON.stringify(tx.result.unwrapErr())}`);
  const sent = await tx.signAndSend();
  const st = sent.getTransactionResponse?.status;
  const hash = sent.sendTransactionResponse?.hash;
  if (st !== 'SUCCESS') throw new Error(`tx ${hash} ${st}`);
  appendLog(label, hash);
  invalidate();
  return { hash, label };
}

// --- issuer view: asset flags, every approved holder, contract authorization, fill fees ---------------
const HORIZON = 'https://horizon-testnet.stellar.org';
const hz = (p) => fetch(HORIZON + p).then((r) => (r.ok ? r.json() : null)).catch(() => null);
// Read-only simulations only need an existing source account, not a fresh sequence number,
// so fetch it once every few minutes instead of on every check (the public RPC rate-limits).
let readSrc = null, readSrcAt = 0;
async function readSource() {
  if (!readSrc || Date.now() - readSrcAt > 5 * 60_000) {
    readSrcAt = Date.now();
    readSrc = server.getAccount(C().accounts.admin).catch((e) => { readSrc = null; throw e; });
  }
  const a = await readSrc;
  return new S.Account(a.accountId(), a.sequenceNumber());
}
async function sacAuthorized(sac, id) {
  try {
    const src = await readSource();
    const tx = new S.TransactionBuilder(src, { fee: '100', networkPassphrase: PASS })
      .addOperation(new S.Contract(sac).call('authorized', S.nativeToScVal(id, { type: 'address' }))).setTimeout(30).build();
    const sim = await simulate(tx);
    if (!sim.result) console.error('sacAuthorized: no result', id.slice(0, 6), String(sim.error || '').slice(0, 160));
    return sim.result ? S.scValToNative(sim.result.retval) : null;
  } catch (e) { console.error('sacAuthorized threw', id.slice(0, 6), e.message); return null; }
}
const feeCache = {};
async function fee(hash) {
  if (!(hash in feeCache)) { const t = await hz(`/transactions/${hash}`); if (t) feeCache[hash] = Number(t.fee_charged) / 1e7; }
  return feeCache[hash] ?? null;
}
let issuerCache = { at: 0, body: null };
async function issuer() {
  if (Date.now() - issuerCache.at < 30_000 && issuerCache.body) return issuerCache.body;
  const ids = C(), acct = ids.accounts;
  const name = Object.fromEntries(Object.entries(acct).map(([k, v]) => [v, k === 'provider' ? 'meridian' : k]));
  for (const r of demoDb().runs) name[r.address] = r.name.toLowerCase();
  const code = 'TBENJI', iss = acct.fundIssuer;
  const [asset, holders, issAcct] = await Promise.all([
    hz(`/assets?asset_code=${code}&asset_issuer=${iss}`),
    hz(`/accounts?asset=${code}:${iss}&limit=100`),
    hz(`/accounts/${iss}`),
  ]);
  const a = asset?._embedded?.records?.[0];
  const list = (holders?._embedded?.records || []).map((r) => {
    const b = r.balances.find((x) => x.asset_code === code && x.asset_issuer === iss) || {};
    return { address: r.account_id, name: name[r.account_id] || null, balance: Number(b.balance || 0), authorized: !!b.is_authorized };
  }).sort((x, y) => Number(y.authorized) - Number(x.authorized) || y.balance - x.balance);
  const contracts = [];
  for (const [label, id] of [['Blend pool', ids.pool], ['Standby vault v7', ids.vault2], ['Standby vault v6', ids.vaultV6], ['Blend pool, market 1', ids.market1?.pool], ['Standby vault v5', ids.vaultV5], ['Standby vault v4', ids.vaultV4], ['Standby vault v3', ids.vaultV3], ['Standby vault v2', ids.vaultV2], ['Standby vault v1', ids.vault]]) {
    if (!id) continue;
    const [auth, bal] = await Promise.all([sacAuthorized(ids.tbenji, id), read('comet', ids.tbenji, 'balance', { id })]);
    contracts.push({ label, id, authorized: auth, balance: bal == null ? null : num(bal) });
  }
  const cases = fs.existsSync(path.join(__dirname, 'cases.json')) ? JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'))) : [];
  const fees = {};
  for (const c of cases) if (c.hash) fees[c.id] = await fee(c.hash);
  issuerCache = { at: Date.now(), body: {
    code, issuer: iss, sac: ids.tbenji,
    flags: a?.flags || issAcct?.flags || null,
    supply: a ? Number(a.balances?.authorized ?? a.amount ?? 0) : null,
    holdersAuthorized: a?.accounts?.authorized ?? list.filter((h) => h.authorized).length,
    holdersUnauthorized: a?.accounts?.unauthorized ?? list.filter((h) => !h.authorized).length,
    holders: list, contracts, fees,
  } };
  return issuerCache.body;
}


// --- connected wallets (Freighter) -------------------------------------------------------------------
// The server builds and simulates each transaction for the wallet's address and returns it unsigned.
// The browser signs it in the wallet. /api/wallet/submit relays only transactions built here, so the
// labels written to the activity log are always the server's own.
const U7 = 10_000_000;
const FAUCET = 25_000;
const shortA = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const assets = () => { const a = C().accounts; return { TUSDC: new S.Asset('TUSDC', a.mintIssuer), TBENJI: new S.Asset('TBENJI', a.fundIssuer) }; };
const built = new Map(); // tx hash -> { address, label, at }
const checkAddr = (a) => { if (!S.StrKey.isValidEd25519PublicKey(String(a || ''))) throw new Error('not a valid Stellar account address'); return a; };
const vaultError = (sim) => {
  const m = /Error\(Contract, #(\d+)\)/.exec(sim.error);
  // Token errors carry the same code numbers as the vault's own, so tell them apart by the message.
  if (/balance is not sufficient|resulting balance/i.test(sim.error)) return new Error('Not enough TUSDC in this wallet');
  return new Error(m ? `Rejected by the vault: ${ERRORS[m[1]] || '#' + m[1]}` : sim.error.split('\n')[0]);
};

async function walletStatus(address) {
  checkAddr(address);
  const ids = C();
  const [acc, c, benji] = await Promise.all([
    hz(`/accounts/${address}`),
    read('vault2', ids.vault2, 'get_commitment', { provider: address, ...market(ids) }),
    read('comet', ids.tbenji, 'balance', { id: address }),
  ]);
  const { TUSDC, TBENJI } = assets();
  const line = (a) => acc?.balances?.find((b) => b.asset_code === a.code && b.asset_issuer === a.issuer);
  const u = line(TUSDC), b = line(TBENJI);
  const xlm = Number(acc?.balances?.find((x) => x.asset_type === 'native')?.balance || 0);
  const steps = {
    funded: !!acc,
    trustlines: !!(u && b),
    approved: !!b?.is_authorized,
    capital: Number(u?.balance || 0) > 0 || !!c,
  };
  return {
    address, xlm, steps, ready: Object.values(steps).every(Boolean),
    tusdc: Number(u?.balance || 0), tbenji: benji == null ? Number(b?.balance || 0) : num(benji),
    commitment: c ? { amount: num(c.amount), discountBps: c.discount_bps, pending: num(c.pending), unlock: c.unlock,
      available: num(c.amount - c.pending), filled: num(c.filled), seized: num(c.seized), fills: c.fills, fees: num(c.fees) } : null,
  };
}

async function walletFund(address) {
  checkAddr(address);
  if (await hz(`/accounts/${address}`)) return { already: true };
  const r = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(address)}`);
  if (!r.ok) throw new Error(`Friendbot could not fund the account (${r.status})`);
  const j = await r.json().catch(() => ({}));
  appendLog(`Friendbot funds wallet ${shortA(address)}`, j.hash || j.id || '', '', address);
  return { hash: j.hash || null };
}

async function walletBuild(address, op, body = {}) {
  checkAddr(address);
  const ids = C();
  const amount = (v) => { const n = Number(v); if (!(n > 0) || n > 1e9) throw new Error('enter a positive amount'); return BigInt(Math.round(n * U7)); };
  let xdr, label;
  if (op === 'trustlines') {
    const st = await walletStatus(address);
    if (!st.steps.funded) throw new Error('fund the account first');
    const acc = await server.getAccount(address);
    const { TUSDC, TBENJI } = assets();
    const tb = new S.TransactionBuilder(acc, { fee: '1000', networkPassphrase: PASS }).setTimeout(300);
    const have = (await hz(`/accounts/${address}`)).balances;
    const missing = [TUSDC, TBENJI].filter((a) => !have.some((b) => b.asset_code === a.code && b.asset_issuer === a.issuer));
    if (!missing.length) throw new Error('both trustlines already exist');
    missing.forEach((asset) => tb.addOperation(S.Operation.changeTrust({ asset })));
    xdr = tb.build().toXDR();
    label = `Wallet ${shortA(address)} adds ${missing.map((a) => a.code).join(' + ')} trustline${missing.length > 1 ? 's' : ''}`;
  } else {
    const c = new contract.Client(spec.vault2, { contractId: ids.vault2, rpcUrl: RPC, networkPassphrase: PASS, publicKey: address });
    let tx;
    if (op === 'commit') {
      const bps = Number(body.discount_bps);
      tx = await c.commit({ provider: address, ...market(ids), amount: amount(body.amount), discount_bps: bps });
      label = `Wallet ${shortA(address)} commits ${Number(body.amount).toLocaleString()} TUSDC at ${(bps / 100).toFixed(2)}%`;
    } else if (op === 'request_withdraw') {
      tx = await c.request_withdraw({ provider: address, ...market(ids), amount: amount(body.amount) });
      label = `Wallet ${shortA(address)} gives notice on ${Number(body.amount).toLocaleString()} TUSDC`;
    } else if (op === 'withdraw') {
      tx = await c.withdraw({ provider: address, ...market(ids) });
      label = `Wallet ${shortA(address)} withdraws capital after notice`;
    } else if (op === 'claim_fees') {
      tx = await c.claim_fees({ provider: address, ...market(ids) });
      label = `Wallet ${shortA(address)} claims standby fees`;
    } else throw new Error('unknown action');
    if (rpc.Api.isSimulationError(tx.simulation)) throw vaultError(tx.simulation);
    if (tx.result instanceof contract.Err) throw new Error(`Rejected by the vault: ${ERRORS[tx.result.unwrapErr().code] || JSON.stringify(tx.result.unwrapErr())}`);
    xdr = tx.toXDR();
  }
  const hash = Buffer.from(S.TransactionBuilder.fromXDR(xdr, PASS).hash()).toString('hex');
  built.set(hash, { address, label, at: Date.now() });
  for (const [h, v] of built) if (Date.now() - v.at > 15 * 60_000) built.delete(h);
  return { xdr, hash, label, networkPassphrase: PASS };
}

async function walletSubmit(signedXdr) {
  let tx;
  try { tx = S.TransactionBuilder.fromXDR(String(signedXdr || ''), PASS); } catch { throw new Error('could not read the signed transaction'); }
  const hash = Buffer.from(tx.hash()).toString('hex');
  const b = built.get(hash);
  if (!b) throw new Error('this transaction was not built by this server, or it expired; try again');
  if (tx.source !== b.address) throw new Error('transaction source does not match the wallet');
  if (!tx.signatures.length) throw new Error('the transaction is not signed');
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`testnet rejected it: ${sent.errorResult?.result()?.switch()?.name || 'error'}`);
  let st;
  for (let i = 0; i < 30; i++) {
    st = await server.getTransaction(hash);
    if (st.status !== 'NOT_FOUND') break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (st.status !== 'SUCCESS') throw new Error(`transaction ${hash.slice(0, 8)}… ${st.status}`);
  built.delete(hash);
  appendLog(b.label, hash, '', b.address);
  invalidate();
  return { hash, label: b.label };
}

// Demo stand-in for the fund's KYC: the test issuer authorizes the wallet's TBENJI trustline, and the
// test stablecoin issuer sends faucet TUSDC once. Signed with the TESTNET-ONLY issuer keys.
const approvedOnce = new Set();
async function walletApprove(address) {
  const st = await walletStatus(address);
  if (!st.steps.trustlines) throw new Error('add the TUSDC and TBENJI trustlines first');
  const ids = C(), keys = KEYS(), { TUSDC, TBENJI } = assets();
  const fundKp = S.Keypair.fromSecret(keys.fundIssuer), mintKp = S.Keypair.fromSecret(keys.mintIssuer);
  const tb = new S.TransactionBuilder(await server.getAccount(ids.accounts.fundIssuer), { fee: '1000', networkPassphrase: PASS }).setTimeout(120);
  const parts = [];
  if (!st.steps.approved) { tb.addOperation(S.Operation.setTrustLineFlags({ trustor: address, asset: TBENJI, flags: { authorized: true } })); parts.push(`approves wallet ${shortA(address)} as a TBENJI holder`); }
  const faucet = !st.steps.capital && !approvedOnce.has(address);
  if (faucet) { tb.addOperation(S.Operation.payment({ source: ids.accounts.mintIssuer, destination: address, asset: TUSDC, amount: String(FAUCET) })); parts.push(`sends ${FAUCET.toLocaleString()} test TUSDC${st.steps.approved ? ` to wallet ${shortA(address)}` : ''}`); }
  if (!parts.length) return { already: true };
  const tx = tb.build(); tx.sign(fundKp); if (faucet) tx.sign(mintKp);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error('issuer transaction rejected');
  const hash = sent.hash; let r;
  for (let i = 0; i < 30; i++) { r = await server.getTransaction(hash); if (r.status !== 'NOT_FOUND') break; await new Promise((x) => setTimeout(x, 1000)); }
  if (r.status !== 'SUCCESS') throw new Error(`issuer transaction ${r.status}`);
  approvedOnce.add(address);
  const label = `Demo issuer ${parts.join(' and ')}`;
  appendLog(label, hash, '', address);
  issuerCache.at = 0; invalidate();
  return { hash, label };
}

let cache = { at: 0, body: null }, cacheGen = 0;

// --- demo mode: one click opens a real liquidation, and a keeper settles it through vault v7 -------------
// Each run makes a fresh TESTNET-ONLY borrower (key kept in demo.json, never served), resets NAV to 1.00,
// borrows against TBENJI, marks NAV down to 0.85 and opens a Blend auction. The keeper calls
// `execute` once the vault's `check` says it is ready; execute needs no provider signature.
const DEMO_FILE = path.join(__dirname, 'demo.json');
const NAMES = ['Juno', 'Kai', 'Lena', 'Milo', 'Nova', 'Orin', 'Pia', 'Quinn', 'Rhea', 'Soren'];
const RUNS_FILE = path.join(__dirname, 'runs.json'); // the same runs without their keys, for hosts that don't have demo.json
const demoDb = () => { const f = [DEMO_FILE, RUNS_FILE].find((x) => fs.existsSync(x)); return f ? JSON.parse(fs.readFileSync(f)) : { runs: [] }; };
const demoSave = (db) => {
  fs.writeFileSync(DEMO_FILE, JSON.stringify(db, null, 1));
  fs.writeFileSync(RUNS_FILE, JSON.stringify({ runs: db.runs.map(publicRun) }, null, 1));
};
const DEMO_STEPS = ['Make sure standby capital covers it', 'Create a test borrower', 'Trustlines and issuer approval', 'Reset NAV to $1.00', 'Borrow 8,000 TUSDC against 10,000 TBENJI', 'Mark NAV down to $0.85', 'Open the Blend liquidation auction', 'Standby settles when the auction meets every quote'];
const publicRun = (r) => r && { id: r.id, pool: r.pool, name: r.name, address: r.address, status: r.status, step: r.step, steps: r.steps, startedAt: r.startedAt,
  auctionBlock: r.auctionBlock, percent: r.percent, fillHash: r.fillHash, filler: r.filler, fillLedger: r.fillLedger, split: r.split, held: r.held || null, error: r.error };
function demoUpdate(id, patch) {
  const db = demoDb(), r = db.runs.find((x) => x.id === id); Object.assign(r, patch); demoSave(db); invalidate(); return r;
}
function demoStep(id, i, hash) {
  const db = demoDb(), r = db.runs.find((x) => x.id === id);
  r.steps[i] = { ...r.steps[i], status: 'done', hash: hash || null };
  if (r.steps[i + 1]) r.steps[i + 1].status = 'run';
  r.step = i + 1; demoSave(db); invalidate();
}
const waitOk = async (hash) => {
  for (let i = 0; i < 40; i++) { const r = await server.getTransaction(hash); if (r.status === 'SUCCESS') return r; if (r.status === 'FAILED') throw new Error(`tx ${hash.slice(0, 8)}… failed`); await new Promise((x) => setTimeout(x, 1500)); }
  throw new Error('timed out waiting for ' + hash.slice(0, 8));
};
async function sendOps(kps, source, ops, label, addr) {
  const tb = new S.TransactionBuilder(await server.getAccount(source), { fee: '100000', networkPassphrase: PASS }).setTimeout(120);
  ops.forEach((o) => tb.addOperation(o)); const tx = tb.build(); kps.forEach((k) => tx.sign(k));
  const sent = await server.sendTransaction(tx); if (sent.status === 'ERROR') throw new Error(`${label}: rejected`);
  await waitOk(sent.hash); appendLog(label, sent.hash, '', addr); return sent.hash;
}
async function invoke(specName, contractId, kp, method, args, label, addr) {
  const c = new contract.Client(spec[specName], { contractId, rpcUrl: RPC, networkPassphrase: PASS, publicKey: kp.publicKey(), ...contract.basicNodeSigner(kp, PASS) });
  const tx = await c[method](args);
  if (rpc.Api.isSimulationError(tx.simulation)) throw vaultError(tx.simulation);
  if (tx.result instanceof contract.Err) throw new Error(`${label}: contract error ${JSON.stringify(tx.result.unwrapErr())}`);
  const sent = await tx.signAndSend();
  const hash = sent.sendTransactionResponse?.hash;
  if (sent.getTransactionResponse?.status !== 'SUCCESS') throw new Error(`${label}: ${sent.getTransactionResponse?.status}`);
  appendLog(label, hash, '', addr); return { hash, result: sent.result, ledger: sent.getTransactionResponse?.ledger };
}
const R = (t, a, amt) => ({ request_type: t, address: a, amount: amt });
let demoBusy = false;
async function demoStart() {
  const db = demoDb();
  const live = db.runs.find((r) => ['setup', 'auction'].includes(r.status));
  if (live || demoBusy) throw new Error(`${live ? live.name + "'s" : 'A'} liquidation is already running`);
  const n = db.runs.length, base = NAMES[n % NAMES.length], name = n < NAMES.length ? base : `${base} ${Math.floor(n / NAMES.length) + 1}`;
  const kp = S.Keypair.random();
  const run = { id: Date.now().toString(36), pool: C().pool, name, address: kp.publicKey(), secret: kp.secret(), status: 'setup', step: 0, startedAt: new Date().toISOString(),
    steps: DEMO_STEPS.map((label, i) => ({ label, status: i === 0 ? 'run' : 'todo' })) };
  db.runs.push(run); demoSave(db); invalidate();
  demoBusy = true;
  demoSetup(run.id, kp).catch((e) => {
    const r = demoDb().runs.find((x) => x.id === run.id);
    if (r) { r.steps[r.step] = { ...r.steps[r.step], status: 'err' }; demoUpdate(run.id, { status: 'failed', error: String(e.message || e).split('\n')[0], steps: r.steps }); }
  }).finally(() => { demoBusy = false; });
  return publicRun(run);
}
async function demoSetup(id, kp) {
  const ids = C(), acct = ids.accounts, keys = KEYS(), { TUSDC, TBENJI } = assets();
  const admin = S.Keypair.fromSecret(keys.admin), fund = S.Keypair.fromSecret(keys.fundIssuer);
  const me = kp.publicKey(), tag = `Demo · ${demoDb().runs.find((r) => r.id === id).name}`;
  // Refill the queue. Northwind alone can't cover an 8,000 loan, so a full liquidation splits, each share at its own quote.
  const TIERS = [['northwind', 'Northwind', 6_000, 150], ['provider', 'Meridian', 9_000, 300]];
  const tops = [];
  let hTop = null;
  for (const [key, label, target, defBps] of TIERS) {
    const kpP = S.Keypair.fromSecret(keys[key]), a = kpP.publicKey();
    const [cm, bal] = await Promise.all([read('vault2', ids.vault2, 'get_commitment', { provider: a, ...market(ids) }), read('comet', ids.tusdc, 'balance', { id: a })]);
    const avail = cm ? num(cm.amount - cm.pending) : 0, bps = cm ? cm.discount_bps : defBps;
    if (avail >= target - 1) continue;
    const add = Math.max(100, Math.ceil(target - avail)); // the vault takes no commitment under 100
    if (num(bal ?? 0n) < add) {
      await sendOps([S.Keypair.fromSecret(keys.mintIssuer)], acct.mintIssuer, [S.Operation.payment({ destination: a, asset: TUSDC, amount: String(add) })],
        `${tag}: top-up mints ${add.toLocaleString()} test TUSDC to ${label}`, a);
    }
    hTop = (await invoke('vault2', ids.vault2, kpP, 'commit', { provider: a, ...market(ids), amount: BigInt(add) * BigInt(U7), discount_bps: bps },
      `${label.toLowerCase()} commits ${add.toLocaleString()} TUSDC at ${(bps / 100).toFixed(2)}% (demo top-up)`, a)).hash;
    tops.push(label);
  }
  { const db = demoDb(), r = db.runs.find((x) => x.id === id); r.steps[0].label = tops.length ? `Top up ${tops.join(' and ')} (6,000 at 1.50% · 9,000 at 3.00%)` : 'Standby capital is enough (6,000 at 1.50% · 9,000 at 3.00%)'; demoSave(db); }
  demoStep(id, 0, hTop);
  const f = await fetch(`https://friendbot.stellar.org?addr=${me}`); if (!f.ok) throw new Error('Friendbot is unavailable, try again shortly');
  const fj = await f.json().catch(() => ({})); appendLog(`${tag}: Friendbot creates the borrower account`, fj.hash || '', '', me); demoStep(id, 1, fj.hash);
  await sendOps([kp], me, [S.Operation.changeTrust({ asset: TUSDC }), S.Operation.changeTrust({ asset: TBENJI })], `${tag}: borrower trustlines`, me);
  const h1 = await sendOps([fund], acct.fundIssuer, [S.Operation.setTrustLineFlags({ trustor: me, asset: TBENJI, flags: { authorized: true } }), S.Operation.payment({ destination: me, asset: TBENJI, amount: '10000' })],
    `${tag}: issuer approves the borrower and sends 10,000 TBENJI`, me);
  demoStep(id, 2, h1);
  const navNow = (await read('oracle', ids.oracle, 'lastprice', { asset: { tag: 'Stellar', values: [ids.tbenji] } }))?.price;
  const fromNav = navNow ? (Number(navNow) / U7).toFixed(2) : '?';
  const h2 = (await invoke('oracle', ids.oracle, admin, 'set_price_stable', { prices: [BigInt(U7), BigInt(U7)] }, `NAV reset TBENJI ${fromNav} -> 1.00`)).hash;
  demoStep(id, 3, h2);
  const h3 = (await invoke('pool', ids.pool, kp, 'submit', { from: me, spender: me, to: me, requests: [R(2, ids.tbenji, 10_000n * BigInt(U7)), R(4, ids.tusdc, 8_000n * BigInt(U7))] },
    `${tag}: 10,000 TBENJI collateral, borrows 8,000 TUSDC`, me)).hash;
  demoStep(id, 4, h3);
  const h4 = (await invoke('oracle', ids.oracle, admin, 'set_price_stable', { prices: [BigInt(U7), 8_500_000n] }, 'NAV markdown TBENJI 1.00 -> 0.85')).hash;
  demoStep(id, 5, h4);
  // Blend accepts a partial liquidation only if it lands health in 1.03-1.15: use the smallest valid percent.
  const pc = new contract.Client(spec.pool, { contractId: ids.pool, rpcUrl: RPC, networkPassphrase: PASS, publicKey: admin.publicKey(), ...contract.basicNodeSigner(admin, PASS) });
  let pct = 0;
  for (let p = 5; p <= 100 && !pct; p += 5) {
    const t = await pc.new_auction({ auction_type: 0, user: me, bid: [ids.tusdc], lot: [ids.tbenji], percent: p });
    if (!rpc.Api.isSimulationError(t.simulation) && !(t.result instanceof contract.Err)) pct = p;
  }
  if (!pct) throw new Error('Blend found no valid liquidation size');
  for (let p = pct - 4; p < pct; p++) { // refine to the exact smallest percent
    const t = await pc.new_auction({ auction_type: 0, user: me, bid: [ids.tusdc], lot: [ids.tbenji], percent: p });
    if (p > 0 && !rpc.Api.isSimulationError(t.simulation) && !(t.result instanceof contract.Err)) { pct = p; break; }
  }
  const a = await invoke('pool', ids.pool, admin, 'new_auction', { auction_type: 0, user: me, bid: [ids.tusdc], lot: [ids.tbenji], percent: pct },
    `${tag}: new_auction liquidates ${pct}% of the position`, me);
  demoStep(id, 6, a.hash);
  demoUpdate(id, { status: 'auction', auctionBlock: a.result?.block ?? a.ledger, percent: pct });
}
// Keeper: settles any open demo auction through the vault as soon as the vault allows it.
// Issuer freeze controls for the demo. Only the demo's own accounts can be targeted: the two demo providers
// and the current Standby vault. The test issuer signs a SAC set_authorized, the same call a real issuer
// would make to freeze a holder of an AUTH_REVOCABLE asset.
const FREEZE_TARGETS = { northwind: 'Northwind', meridian: 'Meridian', vault: 'the Standby vault' };
async function demoFreeze({ target, frozen } = {}) {
  if (!FREEZE_TARGETS[target] || typeof frozen !== 'boolean') throw new Error('target must be northwind, meridian or vault; frozen must be true or false');
  const ids = C(), keys = KEYS();
  const id = target === 'vault' ? ids.vault2 : ids.accounts[PROVIDERS[target]];
  const fund = S.Keypair.fromSecret(keys.fundIssuer);
  const label = frozen ? `Issuer freezes ${FREEZE_TARGETS[target]} on TBENJI` : `Issuer lifts the freeze on ${FREEZE_TARGETS[target]} (TBENJI)`;
  const op = S.Operation.invokeContractFunction({ contract: ids.tbenji, function: 'set_authorized', args: [S.nativeToScVal(id, { type: 'address' }), S.nativeToScVal(!frozen)] });
  let tx = new S.TransactionBuilder(await server.getAccount(ids.accounts.fundIssuer), { fee: '100000', networkPassphrase: PASS }).addOperation(op).setTimeout(120).build();
  tx = await server.prepareTransaction(tx); tx.sign(fund);
  const sent = await server.sendTransaction(tx); if (sent.status === 'ERROR') throw new Error(`${label}: rejected`);
  await waitOk(sent.hash); appendLog(`${label} (demo)`, sent.hash, '', id);
  // Share out the standby fee right away, so the change in who can settle counts from this ledger.
  await invoke('vault2', ids.vault2, S.Keypair.fromSecret(keys.admin), 'sync', market(ids), `Sync standby fees: ${label.toLowerCase()}`).catch((e) => console.error('sync failed:', e.message));
  const out = { hash: sent.hash };
  invalidate();
  return { target, frozen, hash: out.hash };
}

let keeping = false;
async function keeperTick() {
  if (keeping) return; keeping = true;
  try {
    const ids = C(), admin = S.Keypair.fromSecret(KEYS().admin);
    for (const r of demoDb().runs.filter((x) => x.status === 'auction' && x.pool === ids.pool)) {
      const ck = await read('vault2', ids.vault2, 'check', { ...market(ids), user: r.address });
      if (!ck) continue;
      // Send nothing until the vault says it will settle: paused market, thin cover and stale prices all hold here.
      const held = ck.code === 0 || ck.code === 1 ? null : ERRORS[ck.code] || String(ck.code);
      if ((r.held || null) !== held) demoUpdate(r.id, { held });
      if (ck.code !== 0) continue;
      try {
        // Snapshot provider commitments and the borrower's TBENJI so the result card can show the split.
        const plist = (await read('vault2', ids.vault2, 'providers', market(ids))) || [];
        const before = Object.fromEntries(await Promise.all(plist.map(async (a) => [a, await read('vault2', ids.vault2, 'get_commitment', { provider: a, ...market(ids) })])));
        const bBefore = num((await read('comet', ids.tbenji, 'balance', { id: r.address })) ?? 0n);
        const out = await invoke('vault2', ids.vault2, admin, 'execute', { ...market(ids), user: r.address },
          `StandbyVault v7.execute on ${r.name.toLowerCase()} (demo): debt repaid, each provider paid its quote, the rest back to the borrower`, r.address);
        let fillers = out.result?.unwrap ? out.result.unwrap() : out.result;
        if (!Array.isArray(fillers)) fillers = [fillers];
        const nameOf = (a) => Object.entries(PROVIDERS).find(([, k]) => C().accounts[k] === a)?.[0] || `${a.slice(0, 4)}…${a.slice(-4)}`;
        const shares = [];
        for (const a of fillers) {
          const after = await read('vault2', ids.vault2, 'get_commitment', { provider: a, ...market(ids) }), b0 = before[a];
          const z = { filled: 0n, seized: 0n };
          if (after) shares.push({ name: nameOf(a), paid: num(after.filled - (b0 || z).filled), got: num(after.seized - (b0 || z).seized), bps: after.discount_bps });
        }
        const name = fillers.map(nameOf).join(' + ');
        const split = { shares, paid: shares.reduce((t, x) => t + x.paid, 0), got: shares.reduce((t, x) => t + x.got, 0), bps: shares[0]?.bps,
          refund: Math.max(0, num((await read('comet', ids.tbenji, 'balance', { id: r.address })) ?? 0n) - bBefore) };
        const db = demoDb(), rr = db.runs.find((x) => x.id === r.id);
        const last = rr.steps.length - 1;
        rr.steps[last] = { ...rr.steps[last], status: 'done', hash: out.hash };
        demoUpdate(r.id, { status: 'filled', step: last + 1, steps: rr.steps, fillHash: out.hash, filler: String(name), fillLedger: out.ledger, split, error: null });
      } catch (e) { demoUpdate(r.id, { error: String(e.message || e).split('\n')[0] }); }
    }
  } catch { /* next tick */ } finally { keeping = false; }
}
if (!READ_ONLY) setInterval(keeperTick, 10_000);
// A setup that was cut off by a restart can't be resumed: mark it failed so a new run can start.
if (!READ_ONLY) { const db = demoDb(); let changed = false; for (const r of db.runs) if (r.status === 'setup') { r.status = 'failed'; r.error = 'interrupted by a server restart'; changed = true; } if (changed) demoSave(db); }

const invalidate = () => { cache.at = 0; cacheGen++; };
// One testnet read at a time, however many visitors ask. A public host also serves the last copy while it refreshes.
let reading = null;
function refreshState() {
  if (reading?.gen === cacheGen) return reading.p;
  const gen = cacheGen;
  const p = state().then((s) => {
    const body = JSON.stringify(s, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
    if (gen === cacheGen) cache = { at: Date.now(), body }; // a write landed meanwhile: serve it, but don't keep it
    return body;
  }).finally(() => { if (reading?.p === p) reading = null; });
  reading = { gen, p };
  return p;
}
async function stateBody() {
  const age = Date.now() - cache.at;
  if (cache.body && age < (READ_ONLY ? 10_000 : 4000)) return cache.body;
  if (READ_ONLY && !process.env.VERCEL && cache.body && age < 120_000) { refreshState().catch((e) => console.error('refresh failed:', e.message)); return cache.body; }
  // If testnet doesn't answer, the last good copy is better than an error. It carries its own time and ledger.
  return refreshState().catch((e) => { if (!cache.body) throw e; console.error('refresh failed:', e.message); return cache.body; });
}
let issuerReading = null;
const issuerBody = () => (issuerReading ||= issuer().finally(() => { issuerReading = null; }));
const indexHtml = () => {
  let h = fs.readFileSync(path.join(__dirname, 'ui/index.html'), 'utf8');
  if (READ_ONLY) h = h.replace('<html ', '<html data-readonly ');
  if (PUBLIC_URL) h = h.replaceAll('content="/assets/brand/', `content="${PUBLIC_URL}/assets/brand/`);
  return h;
};
// On Vercel the edge keeps answers and refreshes them itself: a function is frozen once it has replied.
const edge = (seconds) => (process.env.VERCEL ? { 'cache-control': `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=300` } : {});
async function handler(req, res) {
  try {
    if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
    if (READ_ONLY && req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'This public copy is read-only. Run Standby locally to sign actions.' }));
    }
    const m = req.method === 'POST' && /^\/api\/provider\/(\w+)\/(\w+)$/.exec(req.url);
    if (m) {
      let raw = ''; for await (const chunk of req) raw += chunk;
      try {
        const out = await providerAction(m[1], m[2], raw ? JSON.parse(raw) : {});
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: String(e.message || e) }));
      }
    }
    const wm = /^\/api\/wallet\/(\w+)(?:\/([A-Z0-9]{56}))?$/.exec(req.url.split('?')[0]);
    if (wm) {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      try {
        const [, act, addr] = wm;
        const out = req.method === 'GET' && act === 'status' ? await walletStatus(addr)
          : req.method !== 'POST' ? (() => { throw new Error('use POST'); })()
          : act === 'fund' ? await walletFund(body.address)
          : act === 'build' ? await walletBuild(body.address, body.op, body)
          : act === 'submit' ? await walletSubmit(body.xdr)
          : act === 'approve' ? await walletApprove(body.address)
          : (() => { throw new Error('unknown wallet action'); })();
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: String(e.message || e) }));
      }
    }
    if (req.method === 'POST' && req.url === '/api/demo/freeze') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      try { const out = await demoFreeze(raw ? JSON.parse(raw) : {}); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(out)); }
      catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: String(e.message || e) })); }
    }
    if (req.method === 'POST' && req.url === '/api/demo/start') {
      try { const out = await demoStart(); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(out)); }
      catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: String(e.message || e) })); }
    }
    if (req.url.split('?')[0] === '/vendor/freighter-api.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=3600' });
      return fs.createReadStream(path.join(__dirname, 'node_modules/@stellar/freighter-api/build/index.min.js')).pipe(res);
    }
    if (req.url.split('?')[0] === '/vendor/stellar-sdk.js') { // the practice page signs in the browser
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=3600' });
      return fs.createReadStream(path.join(__dirname, 'node_modules/@stellar/stellar-sdk/dist/stellar-sdk.min.js')).pipe(res);
    }
    if (req.url.startsWith('/api/issuer')) {
      const body = await issuerBody();
      res.writeHead(200, { 'content-type': 'application/json', ...edge(30) }); return res.end(JSON.stringify(body));
    }
    if (req.url.split('?')[0] === '/api/ids') {
      const c = C();
      res.writeHead(200, { 'content-type': 'application/json', ...edge(60) });
      return res.end(JSON.stringify({ vault2: c.vault2, sandbox: c.sandbox, pfund: c.pfund, pfundIssuer: c.pfundIssuer, mintIssuer: c.accounts.mintIssuer }));
    }
    if (req.url.startsWith('/api/state')) {
      const body = await stateBody();
      res.writeHead(200, { 'content-type': 'application/json', ...edge(10) });
      return res.end(body);
    }
    const u = req.url.split('?')[0];
    if (u === '/' || u === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(indexHtml()); }
    const f = path.join(__dirname, 'ui', u === '/' ? 'index.html' : path.normalize(u).replace(/^(\.\.[/\\])+/, ''));
    if (!f.startsWith(path.join(__dirname, 'ui')) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('not found'); }
    const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'text/plain', 'cache-control': 'no-cache' });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(e.message || e) }));
  }
}
if (process.env.VERCEL) module.exports = handler;
else http.createServer(handler).listen(PORT, HOST, () => console.log(`Standby UI on http://localhost:${PORT}${READ_ONLY ? ' (read-only)' : ''}`));
