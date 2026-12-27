// Standby testnet spike: deploys an unmodified Blend v2 stack (built from blend-contracts-v2 @ 0bf9b74)
// with our own test tokens, then runs: restricted-collateral borrow -> NAV markdown -> liquidation ->
// unauthorized liquidator blocked/stuck -> Standby vault fills in one tx.
// Resumable: every completed step is stored in state.json (TESTNET-ONLY keys; never use on mainnet).
const fs = require('fs');
const crypto = require('crypto');
const S = require('@stellar/stellar-sdk');
const { Keypair, Networks, TransactionBuilder, Operation, Asset, StrKey, xdr, Address, nativeToScVal, rpc, contract } = S;

const RPC = 'https://soroban-testnet.stellar.org';
const PASS = Networks.TESTNET;
const server = new rpc.Server(RPC);
// wasm paths in wasms.json are relative to this folder
const WASMS = Object.fromEntries(Object.entries(require('./wasms.json')).map(([k, p]) => [k, require('path').resolve(__dirname, p)]));
// Each running script needs its own files: they are held in memory and written back whole.
const STATE_FILE = __dirname + `/state${process.env.STANDBY_RUN ? '-' + process.env.STANDBY_RUN : ''}.json`;
const LOG_FILE = __dirname + `/txlog${process.env.STANDBY_RUN ? '-' + process.env.STANDBY_RUN : ''}.json`;
const st = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE)) : { keys: {}, ids: {}, done: {} };
const txlog = fs.existsSync(LOG_FILE) ? JSON.parse(fs.readFileSync(LOG_FILE)) : [];
const save = () => { fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 1)); fs.writeFileSync(LOG_FILE, JSON.stringify(txlog, null, 1)); };
const log = (step, hash, note = '') => { if (fs.existsSync(LOG_FILE)) txlog.splice(0, txlog.length, ...JSON.parse(fs.readFileSync(LOG_FILE))); txlog.push({ step, hash, note, at: new Date().toISOString() }); save(); console.log(`  ✓ ${step}${hash ? ' ' + hash : ''}${note ? ' — ' + note : ''}`); };
const kp = (n) => Keypair.fromSecret(st.keys[n]);
const pk = (n) => kp(n).publicKey();
const U7 = 10_000_000n; // 7 decimals
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  if (st.done[name]) return;
  console.log(`→ ${name}`);
  await fn();
  st.done[name] = true; save();
}

async function waitTx(hash) {
  for (let i = 0; i < 60; i++) {
    const r = await server.getTransaction(hash);
    if (r.status === 'SUCCESS') return r;
    if (r.status === 'FAILED') throw new Error(`tx ${hash} FAILED: ${JSON.stringify(r.resultXdr?.result)}`);
    await sleep(1500);
  }
  throw new Error('timeout ' + hash);
}

async function send(name, signerName, ops, { soroban = false } = {}) {
  const k = kp(signerName);
  const acct = await server.getAccount(k.publicKey());
  let b = new TransactionBuilder(acct, { fee: '100000', networkPassphrase: PASS });
  ops.forEach((o) => b.addOperation(o));
  let tx = b.setTimeout(120).build();
  if (soroban) tx = await server.prepareTransaction(tx);
  tx.sign(k);
  const res = await server.sendTransaction(tx);
  if (res.status === 'ERROR') throw new Error(`${name} send error: ${JSON.stringify(res.errorResult?.result()?.switch()?.name)}`);
  const done = await waitTx(res.hash);
  log(name, res.hash);
  return done;
}

function client(wasmName, contractId, signerName) {
  const k = kp(signerName);
  return new contract.Client(contract.Spec.fromWasm(fs.readFileSync(WASMS[wasmName])), {
    contractId, rpcUrl: RPC, networkPassphrase: PASS, publicKey: k.publicKey(),
    ...contract.basicNodeSigner(k, PASS),
  });
}

async function call(name, c, method, args) {
  const tx = await c[method](args);
  if (rpc.Api.isSimulationError(tx.simulation)) throw new Error(`${name}: simulation failed: ${tx.simulation.error}`);
  if (tx.result instanceof contract.Err) throw new Error(`${name}: simulated contract error ${JSON.stringify(tx.result.unwrapErr())}`);
  if (tx.isReadCall) return tx.result;
  const sent = await tx.signAndSend();
  const final = sent.getTransactionResponse;
  if (!final || final.status !== 'SUCCESS') throw new Error(`${name}: tx ${sent.sendTransactionResponse?.hash} status ${final?.status}`);
  log(name, sent.sendTransactionResponse?.hash);
  return sent.result;
}

// simulate only; return the error string if it fails
async function simulateExpectFail(c, method, args) {
  try {
    const tx = await c[method](args);
    return tx.simulation && rpc.Api.isSimulationError(tx.simulation) ? tx.simulation.error : 'NO ERROR (unexpected)';
  } catch (e) {
    return String(e.message || e).split('\n').slice(0, 3).join(' | ');
  }
}

const sac = (id, fn, args) => Operation.invokeContractFunction({ contract: id, function: fn, args });
const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: 'i128' });

function contractIdFor(deployer, salt) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: crypto.createHash('sha256').update(PASS).digest(),
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
      address: new Address(deployer).toScAddress(), salt,
    })),
  }));
  return StrKey.encodeContract(crypto.createHash('sha256').update(preimage.toXDR()).digest());
}

async function deploy(name, wasmName, signerName, args, salt) {
  const k = kp(signerName);
  const tx = await contract.Client.deploy(args, {
    wasmHash: st.ids['hash_' + wasmName], salt, rpcUrl: RPC, networkPassphrase: PASS,
    publicKey: k.publicKey(), ...contract.basicNodeSigner(k, PASS),
  });
  const sent = await tx.signAndSend();
  const id = sent.result.options.contractId;
  log(name, sent.sendTransactionResponse?.hash, id);
  return id;
}

const reserveCfg = (c, l) => ({
  decimals: 7, c_factor: c, l_factor: l, util: 7_500_000, max_util: 9_500_000,
  r_base: 100_000, r_one: 500_000, r_two: 5_000_000, r_three: 15_000_000, reactivity: 20,
  index: 0, supply_cap: 10n ** 18n, enabled: true,
});

// run-v6.js reuses these helpers; the steps below only run when this file is started directly.
module.exports = { S, st, save, log, kp, pk, U7, sleep, step, send, client, call, sac, addr, i128, contractIdFor, deploy, reserveCfg, server, RPC, PASS, WASMS, waitTx };
if (require.main !== module) return;

(async () => {
  const actors = ['mintIssuer', 'fundIssuer', 'admin', 'ivy', 'ivan', 'vulture', 'provider'];

  await step('accounts', async () => {
    for (const a of actors) {
      if (!st.keys[a]) st.keys[a] = Keypair.random().secret();
      const r = await fetch(`https://friendbot.stellar.org?addr=${pk(a)}`);
      if (!r.ok && r.status !== 400) throw new Error('friendbot ' + r.status);
    }
    save(); log('friendbot funded ' + actors.length + ' accounts', '');
  });

  const TBLND = new Asset('TBLND', pk('mintIssuer'));
  const TUSDC = new Asset('TUSDC', pk('mintIssuer'));
  const TBENJI = new Asset('TBENJI', pk('fundIssuer'));
  st.ids.tblnd = TBLND.contractId(PASS); st.ids.tusdc = TUSDC.contractId(PASS); st.ids.tbenji = TBENJI.contractId(PASS);

  await step('tbenji issuer flags', () => send('fundIssuer sets AUTH_REQUIRED|AUTH_REVOCABLE', 'fundIssuer', [
    Operation.setOptions({ setFlags: S.AuthRequiredFlag | S.AuthRevocableFlag }),
  ]));

  await step('trustlines', async () => {
    const lines = { admin: [TBLND, TUSDC], ivy: [TUSDC, TBENJI], ivan: [TUSDC, TBENJI], vulture: [TUSDC, TBENJI], provider: [TBENJI] };
    for (const [who, assets] of Object.entries(lines)) await send(`${who} trustlines`, who, assets.map((asset) => Operation.changeTrust({ asset })));
  });

  await step('sacs', async () => {
    for (const a of [TBLND, TUSDC, TBENJI]) await send(`deploy SAC ${a.code}`, a.issuer === pk('fundIssuer') ? 'fundIssuer' : 'mintIssuer', [Operation.createStellarAssetContract({ asset: a })], { soroban: true });
  });

  await step('fund balances', async () => {
    await send('mint TBLND/TUSDC to admin, TUSDC to vulture', 'mintIssuer', [
      Operation.payment({ destination: pk('admin'), asset: TBLND, amount: '400000' }),
      Operation.payment({ destination: pk('admin'), asset: TUSDC, amount: '100000' }),
      Operation.payment({ destination: pk('vulture'), asset: TUSDC, amount: '20000' }),
    ]);
    // issuer approves the KYC'd holders only: ivy, ivan, provider. NOT vulture.
    await send('issuer authorizes ivy/ivan/provider TBENJI trustlines + pays 10k to ivy and ivan', 'fundIssuer', [
      ...['ivy', 'ivan', 'provider'].map((w) => Operation.setTrustLineFlags({ trustor: pk(w), asset: TBENJI, flags: { authorized: true } })),
      Operation.payment({ destination: pk('ivy'), asset: TBENJI, amount: '10000' }),
      Operation.payment({ destination: pk('ivan'), asset: TBENJI, amount: '10000' }),
    ]);
  });

  await step('upload wasms', async () => {
    for (const w of ['comet', 'backstop', 'pool_factory', 'pool', 'oracle', 'vault']) {
      const bytes = fs.readFileSync(WASMS[w]);
      st.ids['hash_' + w] = crypto.createHash('sha256').update(bytes).digest('hex');
      await send(`upload ${w}.wasm`, 'admin', [Operation.uploadContractWasm({ wasm: bytes })], { soroban: true });
    }
  });

  await step('comet lp', async () => {
    st.ids.comet = await deploy('deploy comet LP', 'comet', 'admin', null, crypto.randomBytes(32)); save();
    const c = client('comet', st.ids.comet, 'admin');
    await call('comet init 80/20 TBLND:TUSDC', c, 'init', {
      controller: pk('admin'), tokens: [st.ids.tblnd, st.ids.tusdc], weights: [8_000_000n, 2_000_000n],
      balances: [1000n * U7, 25n * U7], swap_fee: 30_000n,
    });
    await call('join comet: 25,000 LP shares', c, 'join_pool', { pool_amount_out: 25_000n * U7, max_amounts_in: [300_000n * U7, 8_000n * U7], user: pk('admin') });
  });

  await step('backstop + factory', async () => {
    const bSalt = crypto.randomBytes(32);
    const backstopId = contractIdFor(pk('admin'), bSalt);
    st.ids.factory = await deploy('deploy pool factory', 'pool_factory', 'admin', {
      pool_init_meta: { backstop: backstopId, blnd_id: st.ids.tblnd, pool_hash: Buffer.from(st.ids.hash_pool, 'hex') },
    }, crypto.randomBytes(32)); save();
    st.ids.backstop = await deploy('deploy backstop', 'backstop', 'admin', {
      backstop_token: st.ids.comet, emitter: pk('admin'), blnd_token: st.ids.tblnd, usdc_token: st.ids.tusdc,
      pool_factory: st.ids.factory, drop_list: [],
    }, bSalt);
    if (st.ids.backstop !== backstopId) throw new Error('backstop address mismatch');
  });

  await step('oracle', async () => {
    st.ids.oracle = await deploy('deploy mock SEP-40 oracle', 'oracle', 'admin', null, crypto.randomBytes(32)); save();
    const o = client('oracle', st.ids.oracle, 'admin');
    await call('oracle set_data [TUSDC, TBENJI]', o, 'set_data', {
      admin: pk('admin'), base: { tag: 'Other', values: ['USD'] },
      assets: [{ tag: 'Stellar', values: [st.ids.tusdc] }, { tag: 'Stellar', values: [st.ids.tbenji] }], decimals: 7, resolution: 300,
    });
    await call('oracle NAV: TUSDC 1.00, TBENJI 1.00', o, 'set_price_stable', { prices: [U7, U7] });
  });

  await step('pool', async () => {
    const f = client('pool_factory', st.ids.factory, 'admin');
    const tx = await f.deploy({ admin: pk('admin'), name: 'Standby Treasury Pool', salt: crypto.randomBytes(32), oracle: st.ids.oracle, backstop_take_rate: 1_000_000, max_positions: 4, min_collateral: U7 });
    const sent = await tx.signAndSend();
    st.ids.pool = sent.result; log('factory.deploy pool', sent.sendTransactionResponse?.hash, st.ids.pool); save();
    const p = client('pool', st.ids.pool, 'admin');
    for (const [a, c, l, n] of [[st.ids.tusdc, 9_500_000, 9_500_000, 'TUSDC'], [st.ids.tbenji, 9_000_000, 9_000_000, 'TBENJI']]) {
      await call(`queue_set_reserve ${n}`, p, 'queue_set_reserve', { asset: a, metadata: reserveCfg(c, l) });
      await call(`set_reserve ${n} (no timelock: pool in setup status 6)`, p, 'set_reserve', { asset: a });
    }
  });

  await step('authorize pool on TBENJI', () => send('issuer set_authorized(pool) on TBENJI SAC', 'fundIssuer', [
    sac(st.ids.tbenji, 'set_authorized', [addr(st.ids.pool), nativeToScVal(true)]),
  ], { soroban: true }));

  await step('activate pool', async () => {
    const b = client('backstop', st.ids.backstop, 'admin');
    await call('backstop.deposit 25,000 LP for pool', b, 'deposit', { from: pk('admin'), pool_address: st.ids.pool, amount: 25_000n * U7 });
    const p = client('pool', st.ids.pool, 'admin');
    await call('pool.set_status(0) active', p, 'set_status', { pool_status: 0 });
    const cfg = await call('', p, 'get_config', {});
    console.log('  pool status:', cfg.status);
  });

  const R = (request_type, address, amount) => ({ request_type, address, amount });

  await step('liquidity + borrows', async () => {
    await call('admin supplies 50,000 TUSDC', client('pool', st.ids.pool, 'admin'), 'submit', { from: pk('admin'), spender: pk('admin'), to: pk('admin'), requests: [R(0, st.ids.tusdc, 50_000n * U7)] });
    for (const who of ['ivy', 'ivan']) {
      await call(`${who}: 10,000 TBENJI collateral, borrows 8,000 TUSDC`, client('pool', st.ids.pool, who), 'submit', {
        from: pk(who), spender: pk(who), to: pk(who), requests: [R(2, st.ids.tbenji, 10_000n * U7), R(4, st.ids.tusdc, 8_000n * U7)],
      });
    }
  });

  await step('vault', async () => {
    st.ids.vault = await deploy('deploy StandbyVault', 'vault', 'admin', null, crypto.randomBytes(32)); save();
    await send('provider capital: 20,000 TUSDC into vault', 'mintIssuer', [sac(st.ids.tusdc, 'mint', [addr(st.ids.vault), i128(20_000n * U7)])], { soroban: true });
  });

  await step('markdown + auctions', async () => {
    await call('NAV markdown TBENJI 1.00 -> 0.85', client('oracle', st.ids.oracle, 'admin'), 'set_price_stable', { prices: [U7, 8_500_000n] });
    const p = client('pool', st.ids.pool, 'admin');
    for (const who of ['ivy', 'ivan']) {
      const a = await call(`new_auction: liquidate ${who} (100%)`, p, 'new_auction', { auction_type: 0, user: pk(who), bid: [st.ids.tusdc], lot: [st.ids.tbenji], percent: 100 });
      st.ids['auction_block_' + who] = a.block; save();
    }
  });

  await step('too early', async () => {
    const v = client('vault', st.ids.vault, 'admin');
    const err = await simulateExpectFail(v, 'execute', { pool: st.ids.pool, user: pk('ivy'), debt_asset: st.ids.tusdc, collateral: st.ids.tbenji, max_repay: 20_000n * U7, to: pk('provider') });
    log('vault.execute right after auction opens (expected: TooEarly)', '', err.slice(0, 240));
  });

  await step('wait for fill ledger', async () => {
    const target = st.ids.auction_block_ivy + 195;
    for (;;) {
      const seq = (await server.getLatestLedger()).sequence;
      if (seq >= target) break;
      console.log(`  ledger ${seq}, waiting for ${target} (${target - seq} to go)`);
      await sleep(30_000);
    }
  });

  await step('vulture atomic blocked', async () => {
    const pv = client('pool', st.ids.pool, 'vulture');
    const err = await simulateExpectFail(pv, 'submit', { from: pk('vulture'), spender: pk('vulture'), to: pk('vulture'), requests: [R(6, pk('ivan'), 100n), R(5, st.ids.tusdc, 20_000n * U7), R(3, st.ids.tbenji, 20_000n * U7)] });
    log('vulture atomic fill+repay+withdraw on ivan (expected: reverts)', '', err.slice(0, 240));
  });

  await step('vulture stuck', async () => {
    const pv = client('pool', st.ids.pool, 'vulture');
    await call('vulture fills ivan auction + repays (no withdraw): succeeds', pv, 'submit', { from: pk('vulture'), spender: pk('vulture'), to: pk('vulture'), requests: [R(6, pk('ivan'), 100n), R(5, st.ids.tusdc, 20_000n * U7)] });
    const pos = await call('', pv, 'get_positions', { address: pk('vulture') });
    const err = await simulateExpectFail(pv, 'submit', { from: pk('vulture'), spender: pk('vulture'), to: pk('vulture'), requests: [R(3, st.ids.tbenji, 20_000n * U7)] });
    log('vulture withdraw of seized TBENJI (expected: fails, stuck)', '', `positions.collateral=${JSON.stringify(Object.fromEntries(pos.collateral ?? []), (k, v) => typeof v === 'bigint' ? v.toString() : v)} | ${err.slice(0, 200)}`);
  });

  await step('standby fills', async () => { // NOTE: this tx (012169ec…) failed on-chain; see iris steps
    const v = client('vault', st.ids.vault, 'admin');
    await call('StandbyVault.execute on ivy: fill + repay + withdraw to provider, ONE tx', v, 'execute', { pool: st.ids.pool, user: pk('ivy'), debt_asset: st.ids.tusdc, collateral: st.ids.tbenji, max_repay: 20_000n * U7, to: pk('provider') });
  });

  // --- first vault attempt (tx 012169ec…) FAILED on-chain: simulated while TooEarly, so its footprint only
  // covered the early-exit path. Fresh borrower Iris for a clean run; keeper simulates only once wait()==0.
  await step('iris setup', async () => {
    st.keys.iris = st.keys.iris || Keypair.random().secret(); save();
    await fetch(`https://friendbot.stellar.org?addr=${pk('iris')}`);
    await send('iris trustlines', 'iris', [Operation.changeTrust({ asset: TUSDC }), Operation.changeTrust({ asset: TBENJI })]);
    await send('issuer authorizes iris + pays 10k TBENJI', 'fundIssuer', [
      Operation.setTrustLineFlags({ trustor: pk('iris'), asset: TBENJI, flags: { authorized: true } }),
      Operation.payment({ destination: pk('iris'), asset: TBENJI, amount: '10000' }),
    ]);
    await call('iris: 10,000 TBENJI collateral (NAV 0.85), borrows 7,000 TUSDC', client('pool', st.ids.pool, 'iris'), 'submit', {
      from: pk('iris'), spender: pk('iris'), to: pk('iris'), requests: [R(2, st.ids.tbenji, 10_000n * U7), R(4, st.ids.tusdc, 7_000n * U7)],
    });
  });

  await step('iris markdown + auction', async () => {
    await call('NAV markdown TBENJI 0.85 -> 0.75', client('oracle', st.ids.oracle, 'admin'), 'set_price_stable', { prices: [U7, 7_500_000n] });
    const a = await call('new_auction: liquidate iris (100%)', client('pool', st.ids.pool, 'admin'), 'new_auction', { auction_type: 0, user: pk('iris'), bid: [st.ids.tusdc], lot: [st.ids.tbenji], percent: 100 });
    st.ids.auction_block_iris = a.block; save();
  });

  await step('iris too early', async () => {
    const v = client('vault', st.ids.vault, 'admin');
    const tx = await v.execute({ pool: st.ids.pool, user: pk('iris'), debt_asset: st.ids.tusdc, collateral: st.ids.tbenji, max_repay: 20_000n * U7, to: pk('provider') });
    const w = await v.wait({ pool: st.ids.pool, user: pk('iris') });
    log('vault.execute on iris right after auction opens', '', `simulated result: ${tx.result instanceof contract.Err ? 'Err ' + JSON.stringify(tx.result.unwrapErr()) : 'ok?!'} | wait() = ${w.result} ledgers`);
  });

  await step('iris keeper', async () => {
    const v = client('vault', st.ids.vault, 'admin');
    for (;;) {
      const w = (await v.wait({ pool: st.ids.pool, user: pk('iris') })).result;
      if (w === 0) break;
      console.log(`  vault.wait() = ${w} ledgers`);
      await sleep(Math.min(60, w * 5) * 1000);
    }
    const h0 = await (await fetch(`https://horizon-testnet.stellar.org/accounts/${pk('provider')}`)).json();
    st.ids.provider_tbenji_before = h0.balances.find((b) => b.asset_code === 'TBENJI')?.balance; save();
    await call('StandbyVault.execute on iris: fill + repay + withdraw to provider, ONE tx', v, 'execute', { pool: st.ids.pool, user: pk('iris'), debt_asset: st.ids.tusdc, collateral: st.ids.tbenji, max_repay: 20_000n * U7, to: pk('provider') });
  });

  await step('report2', async () => {
    const h = await (await fetch(`https://horizon-testnet.stellar.org/accounts/${pk('provider')}`)).json();
    const bal = h.balances.find((b) => b.asset_code === 'TBENJI')?.balance;
    const p = client('pool', st.ids.pool, 'admin');
    const iris = (await p.get_positions({ address: pk('iris') })).result;
    log('result', '', `provider TBENJI ${st.ids.provider_tbenji_before} -> ${bal} | iris positions: ${JSON.stringify(iris, (k, v) => typeof v === 'bigint' ? v.toString() : v instanceof Map ? Object.fromEntries(v) : v)}`);
    const pub = Object.fromEntries(Object.entries(st.ids).filter(([k]) => !k.startsWith('hash_')));
    pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
    fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
  });
  // --- vault v2: provider commitments (notice 60 ledgers ≈ 5 min) ------------------------------------
  await step('v2 providers', async () => {
    st.keys.northwind = st.keys.northwind || Keypair.random().secret(); save();
    await fetch(`https://friendbot.stellar.org?addr=${pk('northwind')}`);
    await send('meridian (provider) adds TUSDC trustline', 'provider', [Operation.changeTrust({ asset: TUSDC })]);
    await send('northwind trustlines', 'northwind', [Operation.changeTrust({ asset: TUSDC }), Operation.changeTrust({ asset: TBENJI })]);
    await send('issuer approves northwind as a TBENJI holder', 'fundIssuer', [Operation.setTrustLineFlags({ trustor: pk('northwind'), asset: TBENJI, flags: { authorized: true } })]);
    await send('fund providers: 30,000 TUSDC each', 'mintIssuer', [
      Operation.payment({ destination: pk('provider'), asset: TUSDC, amount: '30000' }),
      Operation.payment({ destination: pk('northwind'), asset: TUSDC, amount: '30000' }),
    ]);
  });

  await step('v2 deploy', async () => {
    const bytes = fs.readFileSync(WASMS.vault2);
    st.ids.hash_vault2 = crypto.createHash('sha256').update(bytes).digest('hex');
    await send('upload standby_vault_v2.wasm', 'admin', [Operation.uploadContractWasm({ wasm: bytes })], { soroban: true });
    st.ids.vault2 = await deploy('deploy StandbyVault v2 (TUSDC, notice 60 ledgers)', 'vault2', 'admin', { debt_asset: st.ids.tusdc, notice_ledgers: 60 }, crypto.randomBytes(32));
  });

  await step('v2 commits', async () => {
    await call('meridian commits 15,000 TUSDC at 3.00%', client('vault2', st.ids.vault2, 'provider'), 'commit', { provider: pk('provider'), amount: 15_000n * U7, discount_bps: 300 });
    await call('northwind commits 12,000 TUSDC at 1.50%', client('vault2', st.ids.vault2, 'northwind'), 'commit', { provider: pk('northwind'), amount: 12_000n * U7, discount_bps: 150 });
  });

  await step('v2 publish ids', async () => {
    const pub = Object.fromEntries(Object.entries(st.ids).filter(([k]) => !k.startsWith('hash_')));
    pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
    fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
  });
  await step('iona healthy borrower', async () => {
    st.keys.iona = st.keys.iona || Keypair.random().secret(); save();
    await fetch(`https://friendbot.stellar.org?addr=${pk('iona')}`);
    await send('iona trustlines', 'iona', [Operation.changeTrust({ asset: TUSDC }), Operation.changeTrust({ asset: TBENJI })]);
    await send('issuer authorizes iona + pays 10k TBENJI', 'fundIssuer', [
      Operation.setTrustLineFlags({ trustor: pk('iona'), asset: TBENJI, flags: { authorized: true } }),
      Operation.payment({ destination: pk('iona'), asset: TBENJI, amount: '10000' }),
    ]);
    await call('iona: 10,000 TBENJI collateral (NAV 0.75), borrows 5,000 TUSDC', client('pool', st.ids.pool, 'iona'), 'submit', {
      from: pk('iona'), spender: pk('iona'), to: pk('iona'), requests: [R(2, st.ids.tbenji, 10_000n * U7), R(4, st.ids.tusdc, 5_000n * U7)],
    });
    const pub = Object.fromEntries(Object.entries(st.ids).filter(([k]) => !k.startsWith('hash_')));
    pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
    fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
  });
  // --- v2 fill on iona -------------------------------------------------------------------------------
  await step('v2 iona markdown + auction', async () => {
    await call('NAV markdown TBENJI 0.75 -> 0.55', client('oracle', st.ids.oracle, 'admin'), 'set_price_stable', { prices: [U7, 5_500_000n] });
    // Blend only accepts a partial liquidation that lands health in 1.03-1.15: find the smallest valid percent.
    const pc = client('pool', st.ids.pool, 'admin');
    let pct = 0;
    for (let p = 5; p <= 100; p += 1) {
      const t = await pc.new_auction({ auction_type: 0, user: pk('iona'), bid: [st.ids.tusdc], lot: [st.ids.tbenji], percent: p });
      if (!rpc.Api.isSimulationError(t.simulation) && !(t.result instanceof contract.Err)) { pct = p; break; }
    }
    if (!pct) throw new Error('no valid liquidation percent');
    const a = await call(`new_auction: liquidate iona (${pct}%, smallest valid)`, pc, 'new_auction', { auction_type: 0, user: pk('iona'), bid: [st.ids.tusdc], lot: [st.ids.tbenji], percent: pct });
    st.ids.auction_block_iona = a.block; save();
    const pub = Object.fromEntries(Object.entries(st.ids).filter(([k]) => !k.startsWith('hash_')));
    pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
    fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
  });

  await step('v2 iona keeper', async () => {
    const v = client('vault2', st.ids.vault2, 'admin'); // keeper: any account, no provider auth
    for (;;) {
      const w = (await v.wait({ pool: st.ids.pool, user: pk('iona') })).result;
      if (w === 0) break;
      console.log(`  vault2.wait() = ${w} ledgers`);
      await sleep(Math.min(60, w * 5) * 1000);
    }
    const r = await call('StandbyVault v2.execute on iona: cheapest provider fills, shares to provider, ONE tx', v, 'execute', { pool: st.ids.pool, user: pk('iona'), collateral: st.ids.tbenji });
    console.log('  filled by', r);
  });
  // --- vault v3: fills priced at the winning quote; leftover collateral goes back to the borrower ---------
  await step('v3 deploy', async () => {
    const bytes = fs.readFileSync(WASMS.vault3);
    st.ids.hash_vault3 = crypto.createHash('sha256').update(bytes).digest('hex');
    await send('upload standby_vault_v3.wasm', 'admin', [Operation.uploadContractWasm({ wasm: bytes })], { soroban: true });
    st.ids.vault3 = await deploy('deploy StandbyVault v3 (TUSDC, notice 60 ledgers)', 'vault3', 'admin', { debt_asset: st.ids.tusdc, notice_ledgers: 60 }, crypto.randomBytes(32));
  });
  await step('authorize vault3 on TBENJI', () => send('issuer set_authorized(vault v3) on TBENJI SAC', 'fundIssuer', [
    sac(st.ids.tbenji, 'set_authorized', [addr(st.ids.vault3), nativeToScVal(true)]),
  ], { soroban: true }));
  await step('v3 fund providers', () => send('fund providers for v3: 15,000 TUSDC each', 'mintIssuer', [
    Operation.payment({ destination: pk('provider'), asset: TUSDC, amount: '15000' }),
    Operation.payment({ destination: pk('northwind'), asset: TUSDC, amount: '15000' }),
  ]));
  await step('v3 commits', async () => {
    await call('meridian commits 15,000 TUSDC at 3.00% (v3)', client('vault3', st.ids.vault3, 'provider'), 'commit', { provider: pk('provider'), amount: 15_000n * U7, discount_bps: 300 });
    await call('northwind commits 9,000 TUSDC at 1.50% (v3)', client('vault3', st.ids.vault3, 'northwind'), 'commit', { provider: pk('northwind'), amount: 9_000n * U7, discount_bps: 150 });
  });
  await step('v3 publish ids', async () => {
    const pub = Object.fromEntries(Object.entries(st.ids).filter(([k]) => !k.startsWith('hash_')));
    pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
    fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
  });
  // --- vault v4: one fill split down the queue, each provider at its own quote ----------------------------
  await step('v4 deploy', async () => {
    const bytes = fs.readFileSync(WASMS.vault4);
    st.ids.hash_vault4 = crypto.createHash('sha256').update(bytes).digest('hex');
    await send('upload standby_vault_v4.wasm', 'admin', [Operation.uploadContractWasm({ wasm: bytes })], { soroban: true });
    st.ids.vault4 = await deploy('deploy StandbyVault v4 (TUSDC, notice 60 ledgers)', 'vault4', 'admin', { debt_asset: st.ids.tusdc, notice_ledgers: 60 }, crypto.randomBytes(32));
  });
  await step('authorize vault4 on TBENJI', () => send('issuer set_authorized(vault v4) on TBENJI SAC', 'fundIssuer', [
    sac(st.ids.tbenji, 'set_authorized', [addr(st.ids.vault4), nativeToScVal(true)]),
  ], { soroban: true }));
  await step('v4 fund providers', () => send('fund providers for v4: 10,000 TUSDC each', 'mintIssuer', [
    Operation.payment({ destination: pk('provider'), asset: TUSDC, amount: '10000' }),
    Operation.payment({ destination: pk('northwind'), asset: TUSDC, amount: '10000' }),
  ]));
  await step('v4 commits', async () => {
    await call('meridian commits 7,000 TUSDC at 3.00% (v4)', client('vault4', st.ids.vault4, 'provider'), 'commit', { provider: pk('provider'), amount: 7_000n * U7, discount_bps: 300 });
    await call('northwind commits 3,000 TUSDC at 1.50% (v4)', client('vault4', st.ids.vault4, 'northwind'), 'commit', { provider: pk('northwind'), amount: 3_000n * U7, discount_bps: 150 });
  });
  await step('v4 publish ids', async () => {
    const pub = Object.fromEntries(Object.entries(st.ids).filter(([k]) => !k.startsWith('hash_')));
    pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
    fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
  });
  // --- vault v5: freeze-aware (skips frozen providers, pauses frozen markets) ----------------------------
  await step('v5 deploy', async () => {
    const bytes = fs.readFileSync(WASMS.vault5);
    st.ids.hash_vault5 = crypto.createHash('sha256').update(bytes).digest('hex');
    await send('upload standby_vault_v5.wasm', 'admin', [Operation.uploadContractWasm({ wasm: bytes })], { soroban: true });
    st.ids.vault5 = await deploy('deploy StandbyVault v5 (TUSDC, notice 60 ledgers)', 'vault5', 'admin', { debt_asset: st.ids.tusdc, notice_ledgers: 60 }, crypto.randomBytes(32));
  });
  await step('authorize vault5 on TBENJI', () => send('issuer set_authorized(vault v5) on TBENJI SAC', 'fundIssuer', [
    sac(st.ids.tbenji, 'set_authorized', [addr(st.ids.vault5), nativeToScVal(true)]),
  ], { soroban: true }));
  await step('v5 fund providers', () => send('fund providers for v5: 10,000 TUSDC each', 'mintIssuer', [
    Operation.payment({ destination: pk('provider'), asset: TUSDC, amount: '10000' }),
    Operation.payment({ destination: pk('northwind'), asset: TUSDC, amount: '10000' }),
  ]));
  await step('v5 commits', async () => {
    await call('meridian commits 9,000 TUSDC at 3.00% (v5)', client('vault5', st.ids.vault5, 'provider'), 'commit', { provider: pk('provider'), amount: 9_000n * U7, discount_bps: 300 });
    await call('northwind commits 3,000 TUSDC at 1.50% (v5)', client('vault5', st.ids.vault5, 'northwind'), 'commit', { provider: pk('northwind'), amount: 3_000n * U7, discount_bps: 150 });
  });
  await step('v5 publish ids', async () => {
    const pub = Object.fromEntries(Object.entries(st.ids).filter(([k]) => !k.startsWith('hash_')));
    pub.accounts = Object.fromEntries(Object.keys(st.keys).map((k) => [k, pk(k)]));
    fs.writeFileSync(__dirname + '/contracts.json', JSON.stringify(pub, null, 1));
  });
})().catch((e) => { console.error('FAILED:', e.message || e); process.exit(1); });
