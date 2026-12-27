# Standby

**Live (read-only, Stellar testnet):** https://standby-phi.vercel.app (mirror: https://standby-t1ly.onrender.com)

**Guaranteed exit for permissioned real-world-asset collateral on Stellar.**

Tokenized funds such as money-market and T-bill tokens are issued with `AUTH_REQUIRED`: only wallets the issuer approves can hold them. That breaks liquidations. Anyone can fill a Blend auction, but a filler who isn't approved can't take the collateral, so the transaction reverts. A filler who fills without withdrawing gets stuck holding a pool position they can't exit. The result is that when a loan backed by a tokenized fund goes bad, nobody is allowed to buy the collateral, the auction decays, and lenders take bad debt.

Standby keeps **issuer-approved capital on call**. Approved providers commit USDC behind a quote ("I'll buy at NAV minus 1.5%"). When a liquidation auction meets those quotes, anyone can call `execute`, and the vault settles it from the queue in one transaction, with no change to the lending pool.

The app opens on that guarantee as an **exit depth curve**: eligible capital stacked by each provider's discount, against the debt it has to cover, read live from the vault. Below it, a **stress tool** answers what happens if the largest provider leaves, if NAV falls, or both.

Built for **Stellar Hacks: Full Orbit**. Everything below runs on **Stellar testnet** against new instances of the **exact Blend v2 code deployed on mainnet** (pool, backstop and factory matched by wasm hash).

---

## Why it matters

More than **$3 billion** of tokenized real-world assets lived on Stellar by July 2026, but just over **$2 million** sat in the Blend pools that accept them ([RedStone research, via crypto.news](https://crypto.news/stellars-3b-rwa-market-faces-a-2m-defi-gap/)). The funds are on the chain; they just aren't working.

That report blames pricing first: lending needs a trustworthy price around the clock. Pricing is necessary but not enough. Even with a perfect price, a pool can't list a token nobody is allowed to buy in a liquidation. Standby removes that second blocker.

**An example.** A small importer keeps its cash reserve in a tokenized Treasury fund on Stellar. A supplier wants paying in USDC on Friday. Today it redeems through the issuer and waits, or sells. With a pool that lists the fund behind Standby, it borrows the USDC against its shares in one transaction and keeps earning on the reserve.

| Who | What they do | What they get |
|---|---|---|
| Fund holders | Borrow stablecoins against fund shares | Liquidity without selling, while the shares keep earning |
| Lending pools | List the fund token, point Standby at the pool | A new collateral class with a live, visible exit |
| Fund issuers | Approve the vault and provider desks | A new use for the fund, allow-list and freezes intact |
| Capital providers | Commit stablecoins behind a quote ("NAV − 1.5%") | A standby fee while they wait, and fund shares at their quoted discount when they settle |
| Keepers | Call `execute` when `check` says ready | Nothing to trust: the vault enforces timing, quotes, capacity and freezes |

**Why Stellar:** the funds are already here, asset controls (`AUTH_REQUIRED`, `AUTH_REVOCABLE`, clawback) are enforced by the protocol and carried into Soroban by the Stellar Asset Contract, ~5 s ledgers make an auction a schedule rather than a race, a full fill costs well under 1 XLM, and Blend's `submit_with_allowance` composes without a fork.

**If it works:** every fund token that becomes collateral pulls stablecoin borrowing, lending volume and fees onto Stellar; issuers get a reason to issue here; Blend gets deeper markets backed by government debt; and "approved buyer of last resort" becomes a business any permissioned asset can reuse.

The app's docs cover use cases, the road to mainnet and the open risks in full.

## Two identical loans, one difference

Same collateral, same $8,000 loan, same fall in NAV from $1.00 to $0.85, neighbouring auctions in the same pool. The only difference is who tries to buy.

| | Cora: ordinary liquidation | Dario: Standby |
|---|---|---|
| Auction opened | [`86ca39e5…`](https://stellar.expert/explorer/testnet/tx/86ca39e55256d52a813209fffd55db85fa130e00491a003f7fd068667ce8c82c) | [`e554b318…`](https://stellar.expert/explorer/testnet/tx/e554b31879b4dae8026dcaf03a47603ba71731936406158880e2ed21e42f8215) |
| Attempt | An unapproved buyer at +197, with enough money | Vault v6 at +197 |
| Result | **Rejected on-chain** by the asset itself (`BalanceDeauthorized`) | **Settled** in one transaction |
| Debt repaid | 0 | 8,000 TUSDC |
| Debt still owed | 8,000 TUSDC | 0 |
| Paid by | Nobody | Northwind 5,920 at 1.50%, Meridian 2,080 at 3.00% |
| Returned to the borrower | 0 | 256 TBENJI |
| Receipt | [`728fc9a3…`](https://stellar.expert/explorer/testnet/tx/728fc9a3404f17ed147034536c34f07b2a082c3459d1c8ec0b204815486d40cb) | [`ae871583…`](https://stellar.expert/explorer/testnet/tx/ae8715836915f4788795ce7621d9c85f662c46d8a6f6f428d27b1675a55bbf45) |

The app replays both side by side on its **Proof** page.

## Stress tests

30 tests run the vault against Blend's real contracts inside Blend's own test suite, and all pass. They live in [`blend-tests/test_standby_spike.rs`](blend-tests/test_standby_spike.rs).

| Situation | What vault v6 does |
|---|---|
| A fake pool asks for the capital | Refuses. The same attack takes a provider's whole 10,000 from v5 |
| Three liquidations at once, capital for two | Settles two in full, refuses the third, settles it once new capital arrives |
| NAV falls 50% | Settles at +277 instead of +192. Lenders recover 4,920 of 8,000: what the collateral is worth, less the quote |
| NAV falls again during the auction | Moves its settlement ledger from +192 to +216 rather than underpay the provider |
| A provider gives notice, or raises its quote, during an auction | That auction still settles from its capital, at the old quote |
| The largest provider leaves first | Refuses: 6,000 can't settle 8,000. Nothing moves |
| The issuer freezes a provider, the vault or the pool | Skips the provider, or pauses until the freeze lifts |
| The price is over a day old | Refuses until the oracle updates |
| 200 random commits, notices, withdrawals, fees and claims | Holds at least what it owes after every step |

**What went wrong along the way.** The first vault's first settlement [failed on-chain](https://stellar.expert/explorer/testnet/tx/012169ec947268f2ab6f3d1dd2e3ad83f32adb75445a3e714636ac4d586f3070): it was simulated too early, so it asked for too few resources. Two first commits sent at the same moment [clashed](https://stellar.expert/explorer/testnet/tx/5becc873fe8a81fb1665b919e0801bd9e289a09e0ad25c0f77f9ec76afc4acad): the first made the shared provider list longer, so the second ran out of resources. Our first run of the two-loan comparison [settled late](https://stellar.expert/explorer/testnet/tx/1623e26258bee8dc096f16078bc47c8f3c4c4a3a701952972612d55f4e58f001): the vault said ready at +196, but our own script crashed before sending, and lenders lost 1,560 of 8,000. Coverage needs more than one keeper. And reviewing v5 turned up a real hole: `execute` accepted any contract as the pool, so a fake one could have taken providers' capital. v5 only ever held test tokens. v6 closes it.

## Earlier testnet runs (vaults v1 to v5)

| Case | What happened | Transaction |
|---|---|---|
| Vulture filler | Not approved by the issuer: atomic fill + withdraw **reverts**. Fill without withdraw **succeeds, then the vulture is stuck** with collateral it can't withdraw. | `afb5dab3…` |
| Iris, on time | Filled at +197: debt repaid in full, **0 bad debt** | [`e8d0c369…`](https://stellar.expert/explorer/testnet/tx/e8d0c3697af79169ef2e7ab73ce8338a6f96266c8837521ff018de3e5fd7cba6) |
| Ivy, 30 ledgers late | Filled at +225 after the bid decayed: **1,000 TUSDC bad debt** | [`da236504…`](https://stellar.expert/explorer/testnet/tx/da2365048164f6edc7dd363cc7cd7382c20429849e96f460cf90ca422aed7f0e) |
| Lena, vault v3 | Northwind paid 6,786 TUSDC, received exactly its 1.50% quote in TBENJI; **372 TBENJI returned to the borrower** | [`fe422713…`](https://stellar.expert/explorer/testnet/tx/fe4227130b10359e2c24adb948f3fab5b8436101edee4d80221e75859d65e40b) |
| Milo, vault v4 | **Split fill**: Northwind 40% at 1.50%, Meridian the rest at 3.00%, each share priced exactly at its own quote | [`28fa8ab5…`](https://stellar.expert/explorer/testnet/tx/28fa8ab5924b5a30a41322ca3470481784665fa5ac3914261d8dbb85c26a7387) |
| Nova, vault v5 | Issuer **froze Northwind** (the cheapest provider) before the fill. Standby skipped it and Meridian filled alone at 3.00%; under v4 this liquidation would have reverted | [`a782506f…`](https://stellar.expert/explorer/testnet/tx/a782506f1c06432f3a9437318ee24d687872bb8812e3a1c50c33bc4b27c60088) |
| Orin, vault v5 | Issuer **froze the Standby vault** at +180. The market paused and the keeper held from +195 with no failed transaction. The freeze was lifted at +200 and the fill went through at +204, split across both providers. The 9-ledger pause cost lenders about 136 TUSDC of bid decay | [`922cf467…`](https://stellar.expert/explorer/testnet/tx/922cf46769310ff818da69b593a2bbfa828885a7934cca6ab37e8882522c8d59) |

The app's **Proof** page lists every transaction from the run, grouped by scenario.

## How settlement works (vault v6)

1. A provider commits capital to **one market**: one Blend pool and one collateral asset. The pool must come from the Blend factory the vault was created with, and the issuer must already have approved the provider.
2. A Blend liquidation auction opens. The collateral on offer grows 0.5% per ledger. After ledger 200 the debt asked for starts to shrink, which becomes bad debt for lenders.
3. `check(pool, user, collateral)` says whether the vault would settle now, and if not, why and at which ledger. It works that ledger out from the oracle price, the auction and the pool's rates: the first one where the auction pays **every quote used**.
4. Anyone calls `execute(pool, user, collateral)`. It needs no signature and no provider keys. The vault:
   - works down the queue from the cheapest quote; each provider takes the largest whole percent of what is left that its capital covers;
   - for each share, fills, repays and withdraws in one `submit_with_allowance`, letting the pool pull only what that share costs;
   - pays each provider exactly `spent × price(debt) ÷ price(collateral) ÷ (1 − discount)`. If the auction gives less, everything reverts;
   - sends the rest back to the **borrower**, or holds it for `claim_refund` if the issuer has frozen them.

**What a provider can't do.** Notice takes 401 ledgers, longer than any Blend auction. Capital under notice stops counting for new loans at once but still settles auctions that are already open. A higher quote applies only to auctions that open later.

**What it refuses.** Pools it doesn't know, prices more than a day old, auctions it can't cover in full, frozen markets, and auctions with more than one debt or collateral asset.

**Standby fee.** `fund_fees` streams a fee, typically from the pool's operator, to eligible capital by the ledger. As an illustration, covering 50% of a pool's debt at a 2% yearly fee adds 1% a year to the cost of that debt. No provider has priced this yet.

## Issuer freezes

Regulated assets are `AUTH_REVOCABLE`: the issuer can freeze any holder at any time. Standby treats that as a first-class event:

| The issuer freezes | Standby |
|---|---|
| a provider | skips it; the fill routes to the next quote, and its capital stops counting as exit capacity |
| the Standby vault | pauses the market: `execute` returns `MarketPaused`, nothing moves, fills resume when the freeze is lifted |
| the Blend pool | pauses the market the same way |
| the borrower | liquidates anyway and holds the borrower's refund until `claim_refund` can deliver it |

`market(pool, collateral)` reports the state: paused or open, eligible and frozen providers, and eligible capacity. Before v5, freezing any single provider in the queue made the whole liquidation revert.

## Repo layout

| Path | What |
|---|---|
| `contracts/standby-vault/` | The Soroban vault (Rust, soroban-sdk 22). Git history has every version since v2. |
| `blend-tests/` | 30 tests against the real Blend v2 contracts. `setup.sh` clones Blend at a pinned commit and wires them in. |
| `app/` | Node server + vanilla JS UI reading testnet: Overview with exit depth and stress tool, auction desk, provider console with Freighter, issuer controls, proof, one-click live demo. `run-v6.js` is the record of the current testnet deployment. |
| `wasm/` | Built wasm for the deployed contracts, so the app runs without Rust. |
| `docs/` | Lab notes, the brand guide and the submission checklist. |
| `app/ui/assets/brand/` | Logo, app icon and social preview (SVG and PNG). The brand kit page is at `#/brand` in the app. |

## Run it

**The app** (Node 22.12+), reading the live testnet deployment:

```bash
cd app && npm install && node server.js   # → http://localhost:4173
```

Every view works as is, reading the live deployment. Anything signed by the deployment's own test accounts needs `app/state.json`, which holds their testnet-only keys and isn't in the repo. That covers acting as a demo provider, the live demo, and the issuer-approval step when you connect your own Freighter wallet. A fresh clone has no keys, so it runs read-only: the controls are hidden and the server refuses every write.

**Host it (Render).** `render.yaml` deploys a public, read-only copy with no secrets: in Render choose New > Blueprint, connect this repo and deploy. The server also forces read-only mode whenever other machines can reach it, even if keys are present.

**Host it (Vercel).** `vercel.json` runs the same server as one function (`api/index.mjs`), always read-only, with the assets on the edge. Deploy from a clean clone with `vercel deploy --prod`.

**The contract tests** (Rust 1.81 with the `wasm32-unknown-unknown` target):

```bash
./blend-tests/setup.sh
cd blend-tests/blend-contracts-v2 && cargo test -p test-suites --test test_standby_spike -- --nocapture
```

Set `BLEND_WASM=1` to run the same 30 tests against Blend's compiled contracts instead of its Rust source. Both pass.

**Build the vault:**

```bash
cd contracts/standby-vault && cargo build --target wasm32-unknown-unknown --release
```

## Testnet addresses

| Contract | Address |
|---|---|
| Blend v2 pool (mainnet code, wasm `a41fc53d…`) | `CCQTH3QLJOMIECCGYN4WDNHIICWXWLLMXQBXELRXOQF7UPWUXQ2JPPCI` |
| Blend pool factory (wasm `31328050…`) | `CBNU6E3FEUCSCK2C7LAQ2TDLP2XIKGTJ4TOSHLU3WXUMU7VE5WQTZKYT` |
| Standby vault v6 (current) | `CDSW5EE34RPDQKQ7D7KGZOQXDWGW2M7PBLDUGCX55KFKSSJUNXIGC4GE` |
| Oracle (mock SEP-40) | `CCH34RRHWMYCVVJ7UGQHPQGZBPSSRNEK2ANEY6S6FEOIVQWOAIII5726` |
| First market's Blend pool (our build of the public source) | `CBHFTHH3LBPYN7X7RESZ6OMVETEBZH36S3RSMDSIHVCQM6VT7PHMSMPP` |
| Standby vault v5 | `CB3SY4ZRLMS6FZPF5TBJPYTI6QSND5LSVZEI7IG2HC62SOQWFVTVTQMW` |
| Standby vault v4 | `CD6LLXKIT53A3VOZJR6RUBBHQXV5ZOBZ2A7F7OVTZFEH2XR6I5QU22ID` |
| Standby vault v3 | `CB33NVF26YH2CB4QJNFDMWBXPPSQ5I4472UPLG3X6GK2GPGQEVW3XQVK` |
| Standby vault v2 | `CC2PIQCG466T2CTFKDE7I46UX4LB36Z6ES3T5DWT6T5RB4MNQH3NU5PU` |
| TBENJI (restricted test asset, SAC) | `CATCPRE7RSBRUZ5JU3Q6VOQUILUTQZOMP2CCU2IKU5TG6QD24S3A2GRL` |
| TUSDC (test stablecoin, SAC) | `CBGSI25BBQAM7BXVX6XYK4N7GTO5MORM26MKVGKNZ5TS7CQPPDRJPTME` |
| First market's oracle | `CA2LABPLHQO5V5MYUUG5S2YRYGXNIGZMOBPHXM3SCPMNDC745CJTKPM2` |

## What's mocked, and the limits

This is a hackathon build. Here is everything that isn't production-grade:

- **TBENJI is a test stand-in**, not Franklin Templeton's BENJI. It's a Stellar asset with `AUTH_REQUIRED` and `AUTH_REVOCABLE`, issued by a test account that plays the fund issuer. No real issuer is involved.
- **The oracle is Blend's mock SEP-40 oracle.** NAV markdowns are set by hand to trigger liquidations. Production would read a real feed plus the issuer's published NAV. The vault already refuses old prices.
- **Issuer approval is one `set_trust_line_flags` call by the test issuer.** A real fund would run KYC first.
- **The keeper runs inside the demo server.** It holds no provider keys, since `execute` needs no auth, but it's one process on one machine.
- **The demo providers' testnet keys live on the demo server** so the UI can act as them. Wallet-connected providers sign in Freighter, and the server only relays transactions it built.
- **No audit.** No key can move vault funds, there is no upgrade path, and 30 tests cover it, but nobody independent has reviewed it.
- **All or nothing.** The vault settles an auction only if its capital covers the whole bid. With too little it refuses, and settles late if the bid shrinks enough to fit.
- **A late settlement favours the borrower over lenders.** After +200 Blend writes off part of the debt, but the vault still returns all leftover collateral to the borrower. In Bela's late run that was 2,300 TBENJI while lenders lost 1,560 TUSDC. That collateral should go to lenders first; Blend has no direct way to do that, so it is an open design question.
- **One debt asset per vault, at most 8 providers per market.** Shares are whole percents of what's left.
- **No real provider, issuer or pool has agreed to anything.** Northwind, Meridian and Atlas are test accounts, and no partnership is claimed.
- **`app/run.js` is the step-cached record of the first testnet deployment**, not a clean deployer. It also deployed the v1 spike vault, whose wasm isn't in this repo.
- **Freeze controls in the demo** are signed by the test issuer's key on the demo server, limited to the two demo providers and the vault.
- The ecosystem marks in the UI are generic glyphs, not official logos.

## Licence

MIT, see [LICENSE](LICENSE). Blend v2 contracts are MIT-licensed by their authors.

## Built with

Stellar · Soroban · Blend v2 · Stellar Asset Contracts · SEP-40 · Freighter · `@stellar/stellar-sdk`

Blend contracts © Blend, MIT-licensed, used unmodified.
