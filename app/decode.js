const S = require('@stellar/stellar-sdk'); const st = require('./state.json');
const names = {}; for (const k of ['tusdc', 'tbenji', 'tblnd', 'pool', 'vault', 'oracle', 'backstop', 'comet']) names[st.ids[k]] = k;
for (const k of Object.keys(st.keys)) names[S.Keypair.fromSecret(st.keys[k]).publicKey()] = k;
const sub = (t) => { for (const [a, n] of Object.entries(names)) t = t.split(a).join(n); return t; };
const j = (v) => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x);
(async () => {
  const s = new S.rpc.Server('https://soroban-testnet.stellar.org');
  const r = await s._getTransaction(process.argv[2]);
  console.log('status', r.status, 'ledger', r.ledger, 'closed', new Date(r.createdAt * 1000).toISOString());
  const evs = (r.events?.contractEventsXdr || []).flat();
  for (const b64 of evs) {
    const o = JSON.parse(j(S.xdr.ContractEvent.fromXDR(b64, 'base64')));
    const b = o.body?.v0 || o.body;
    const c = o.contract_id ? S.StrKey.encodeContract(Buffer.from(o.contract_id, 'hex')) : '?';
    console.log(sub(`${names[c] || c} ${j(b.topics)} ${j(b.data)}`).slice(0, 600));
  }
})();
