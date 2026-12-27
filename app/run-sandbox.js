// Deploys the practice-market contract behind the public demo and stocks it with test tokens.
//   node run-sandbox.js deploy | try
// Keys are TESTNET ONLY and stay in state-sandbox.json.
const fs = require('fs');
const crypto = require('crypto');
process.env.STANDBY_RUN = 'sandbox'; // own state and log files, so it can run beside the other scripts
if (!fs.existsSync(__dirname + '/state-sandbox.json')) fs.copyFileSync(__dirname + '/state.json', __dirname + '/state-sandbox.json');
const H = require('./run.js');
const { S, st, save, log, kp, pk, sleep, send, client, call, deploy, sac, addr, WASMS } = H;
const { Keypair, Operation, Asset } = S;
const step = (name, fn) => H.step('sandbox ' + name, fn);
const { tusdc, tblnd, comet, m6 } = st.ids;
const x = (st.ids.sandbox ||= {});
const T = (n) => BigInt(n) * 10_000_000n;
const SESSIONS = 400;
const who = 'sandboxAdmin', issuer = 'practiceIssuer';
const FUND = () => new Asset('PFUND', pk(issuer));

async function friend(name) {
  if (!st.keys[name]) { st.keys[name] = Keypair.random().secret(); save(); }
  const r = await fetch(`https://friendbot.stellar.org?addr=${pk(name)}`);
  if (!r.ok && r.status !== 400) throw new Error('friendbot ' + r.status);
}

async function deployAll() {
  await step('accounts', async () => {
    await Promise.all([who, issuer].map(friend));
    await send('practice issuer requires approval to hold its token', issuer, [Operation.setOptions({ setFlags: 3 })]); // AUTH_REQUIRED | AUTH_REVOCABLE
    await send('sandbox deployer adds trustlines', who, ['TUSDC', 'TBLND'].map((c) => Operation.changeTrust({ asset: new Asset(c, pk('mintIssuer')) })));
  });
  await step('token', async () => {
    await send('deploy the practice fund token contract', issuer, [Operation.createStellarAssetContract({ asset: FUND() })], { soroban: true });
    x.fund = FUND().contractId(H.PASS); save();
  });
  await step('upload', async () => {
    const wasm = fs.readFileSync(WASMS.sandbox);
    st.ids.hash_sandbox = crypto.createHash('sha256').update(wasm).digest('hex');
    await send('upload standby_sandbox.wasm', who, [Operation.uploadContractWasm({ wasm })], { soroban: true });
  });
  await step('contract', async () => {
    x.id = await deploy('deploy the practice-market contract', 'sandbox', who, { config: { factory: m6.factory, backstop: m6.backstop, lp: comet, debt: tusdc, fund: x.fund, blnd: tblnd, vault: m6.vault7,
      oracle_hash: Buffer.from(st.ids.hash_oracle, 'hex') } }, crypto.randomBytes(32)); save();
  });
  await step('admin', async () => {
    await send('practice issuer hands its token to the practice-market contract', issuer, [sac(x.fund, 'set_admin', [addr(x.id)])], { soroban: true });
    await call('practice market: approve itself and vault v7', client('sandbox', x.id, who), 'prepare', {});
  });
  await step('stock', async () => {
    await send('mint test tokens for the practice markets', 'mintIssuer', [
      Operation.payment({ destination: pk(who), asset: new Asset('TBLND', pk('mintIssuer')), amount: '20000000000' }),
      Operation.payment({ destination: pk(who), asset: new Asset('TUSDC', pk('mintIssuer')), amount: '2000000000' })]);
    const lp = T(25_000 * SESSIONS);
    await call(`join comet: LP shares for ${SESSIONS} practice pools`, client('comet', comet, who), 'join_pool', { pool_amount_out: lp, max_amounts_in: [T(20_000_000_000), T(1_900_000_000)], user: pk(who) });
    const move = (c, amt, n) => call(`stock the practice markets with ${n}`, client('comet', c, who), 'transfer', { from: pk(who), to: x.id, amount: amt });
    await move(comet, lp, 'LP shares');
    await move(tusdc, T(30_000 * SESSIONS), 'TUSDC');
  });
  const f = __dirname + '/contracts.json', pub = JSON.parse(fs.readFileSync(f));
  pub.sandbox = x.id; pub.pfund = x.fund; pub.pfundIssuer = pk(issuer);
  fs.writeFileSync(f, JSON.stringify(pub, null, 1));
}

/** Walk one visitor through every step, as the browser does. */
async function tryIt() {
  const v = 'visitor' + Date.now().toString(36);
  await friend(v);
  const b = client('sandbox', x.id, v), vault = client('vault7', m6.vault7, v), t0 = Date.now(), lap = (s) => console.log(`  ${((Date.now() - t0) / 1000).toFixed(0)}s ${s}`);
  const s = await call('practice: open', b, 'open', { visitor: pk(v) }); lap('open ' + s.pool);
  await call('practice: cover', b, 'cover', { visitor: pk(v) }); lap('cover');
  const mk = { pool: s.pool, collateral: x.fund };
  await send('practice: trustlines', v, [new Asset('TUSDC', pk('mintIssuer')), FUND()].map((asset) => Operation.changeTrust({ asset }))); lap('trust');
  const refused = await H.S && await vault.commit({ provider: pk(v), ...mk, amount: T(3_000), discount_bps: 100 }).then((q) => q.simulation.error?.slice(0, 80) || 'NOT REFUSED');
  lap('commit before approval: ' + refused);
  await call('practice: approve', b, 'approve', { visitor: pk(v) }); lap('approve');
  await call('practice: commit', vault, 'commit', { provider: pk(v), ...mk, amount: T(4_000), discount_bps: 100 }); lap('commit');
  await call('practice: crash', b, 'crash', { visitor: pk(v), nav: 8_500_000n }); lap('crash');
  const show = async (n) => lap(n + ' ' + JSON.stringify([(await vault.check({ ...mk, user: x.id })).result, (await vault.market(mk)).result], (k, y) => (typeof y === 'bigint' ? Number(y) / 1e7 : y)));
  await show('auction');
  await call('practice: freeze', b, 'freeze', { visitor: pk(v), frozen: true }); await show('frozen');
  await call('practice: unfreeze', b, 'freeze', { visitor: pk(v), frozen: false });
  await call('practice: set_nav', b, 'set_nav', { visitor: pk(v), nav: 7_500_000n }); await show('NAV 0.75');
}
const cmd = { deploy: deployAll, try: tryIt }[process.argv[2]];
if (!cmd) { console.log('usage: node run-sandbox.js deploy | try'); process.exit(1); }
cmd().then(() => process.exit(0), (e) => { console.error('FAILED:', String(e.message || e).slice(0, 1500)); process.exit(1); });
