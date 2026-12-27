# Standby

**Live (read-only, Stellar testnet):** https://standby-t1ly.onrender.com

**Guaranteed exit for permissioned real-world-asset collateral on Stellar.**

Tokenized funds such as money-market and T-bill tokens are issued with `AUTH_REQUIRED`: only wallets the issuer approves can hold them. That breaks liquidations. Anyone can fill a Blend auction, but a filler who isn't approved can't take the collateral, so the transaction reverts. A filler who fills without withdrawing gets stuck holding a pool position they can't exit. The result is that when a loan backed by a tokenized fund goes bad, nobody is allowed to buy the collateral, the auction decays, and lenders take bad debt.

Standby keeps **issuer-approved capital on call**. Approved providers commit USDC behind a quote ("I'll buy at NAV minus 1.5%"). When an auction reaches the right ledger, anyone can call `execute`, and the vault fills it from the queue in one transaction, with no change to the lending pool.

The app shows that guarantee as an **exit depth curve**: eligible capital stacked by each provider's discount, read live from the vault, giving a headline such as *"Guaranteed exit: 5,351 TUSDC within 3.00% of NAV, 1.03× the debt."* Capital under notice and providers the issuer has frozen are left out.

Built for **Stellar Hacks: Full Orbit**. Everything below runs on **Stellar testnet** against an **unmodified Blend v2 pool**.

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
| Capital providers | Commit stablecoins behind a quote ("NAV − 1.5%") | Fund shares at a discount whenever they fill |
| Keepers | Call `execute` at ledger +195 | Nothing to trust: the vault enforces timing, capacity and freezes |

**Why Stellar:** the funds are already here, asset controls (`AUTH_REQUIRED`, `AUTH_REVOCABLE`, clawback) are enforced by the protocol and carried into Soroban by the Stellar Asset Contract, ~5 s ledgers make an auction a schedule rather than a race, a full fill costs well under 1 XLM, and Blend's `submit_with_allowance` composes without a fork.

**If it works:** every fund token that becomes collateral pulls stablecoin borrowing, lending volume and fees onto Stellar; issuers get a reason to issue here; Blend gets deeper markets backed by government debt; and "approved buyer of last resort" becomes a business any permissioned asset can reuse.

The app's docs cover use cases, the road to mainnet and the open risks in full.

## What's proven on testnet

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

## How a fill works (vault v5)

1. A Blend user-liquidation auction opens. The lot of restricted collateral grows 0.5% per ledger. After ledger 200 the debt bid starts to decay, which becomes bad debt for lenders.
2. `wait(pool, user)` returns the ledgers left until +195, the first ledger where the lot covers the debt. Before that, `execute` fails with `TooEarly`.
3. A keeper calls `execute(pool, user, collateral)`. It needs no auth and holds no provider keys. The vault:
   - works down the queue from the cheapest quote. Each provider fills the whole percent of the remaining auction its capital covers (Blend v2 supports partial fills);
   - for each share: `FillUserLiquidationAuction(pct)`, `Repay`, `WithdrawCollateral` in one `submit_with_allowance`;
   - pays each provider collateral worth the debt it repaid at **its own quote**, priced by the pool's own oracle: `spent × price(debt) ÷ price(collateral) ÷ (1 − discount)`;
   - sends what's left back to the **borrower**. If the issuer has frozen the borrower, the refund is held and `claim_refund` delivers it later.
   - reads authorization from the collateral's Stellar Asset Contract first (see below).
4. Providers withdraw capital only after a notice period, so committed capital is really on standby.

The issuer approves the vault contract to hold the collateral briefly, the same way it approves the Blend pool.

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
| `contracts/standby-vault/` | The Soroban vault (Rust, soroban-sdk 22). Git history has v2 → v3 → v4 → v5. |
| `blend-tests/` | 17 tests against the real Blend v2 contracts. `setup.sh` clones Blend at a pinned commit and wires them in. |
| `app/` | Node server + vanilla JS UI reading testnet: landing page, auction desk, provider console with Freighter, issuer and proof views, one-click live demo. |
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

**The contract tests** (Rust 1.81 with the `wasm32-unknown-unknown` target):

```bash
./blend-tests/setup.sh
cd blend-tests/blend-contracts-v2 && cargo test -p test-suites --test test_standby_spike -- --nocapture
```

**Build the vault:**

```bash
cd contracts/standby-vault && cargo build --target wasm32-unknown-unknown --release
```

## Testnet addresses

| Contract | Address |
|---|---|
| Blend v2 pool (unmodified) | `CBHFTHH3LBPYN7X7RESZ6OMVETEBZH36S3RSMDSIHVCQM6VT7PHMSMPP` |
| Standby vault v5 (current) | `CB3SY4ZRLMS6FZPF5TBJPYTI6QSND5LSVZEI7IG2HC62SOQWFVTVTQMW` |
| Standby vault v4 | `CD6LLXKIT53A3VOZJR6RUBBHQXV5ZOBZ2A7F7OVTZFEH2XR6I5QU22ID` |
| Standby vault v3 | `CB33NVF26YH2CB4QJNFDMWBXPPSQ5I4472UPLG3X6GK2GPGQEVW3XQVK` |
| Standby vault v2 | `CC2PIQCG466T2CTFKDE7I46UX4LB36Z6ES3T5DWT6T5RB4MNQH3NU5PU` |
| TBENJI (restricted test asset, SAC) | `CATCPRE7RSBRUZ5JU3Q6VOQUILUTQZOMP2CCU2IKU5TG6QD24S3A2GRL` |
| TUSDC (test stablecoin, SAC) | `CBGSI25BBQAM7BXVX6XYK4N7GTO5MORM26MKVGKNZ5TS7CQPPDRJPTME` |
| Oracle (mock SEP-40) | `CA2LABPLHQO5V5MYUUG5S2YRYGXNIGZMOBPHXM3SCPMNDC745CJTKPM2` |

## What's mocked, and the limits

This is a hackathon build. Here is everything that isn't production-grade:

- **TBENJI is a test stand-in**, not Franklin Templeton's BENJI. It's a Stellar asset with `AUTH_REQUIRED` and `AUTH_REVOCABLE`, issued by a test account that plays the fund issuer. No real issuer is involved.
- **The oracle is Blend's mock SEP-40 oracle.** NAV markdowns are set by hand to trigger liquidations. Production would read Reflector plus the issuer's published NAV, with staleness limits.
- **Issuer approval is one `set_trust_line_flags` call by the test issuer.** A real fund would run KYC first.
- **The keeper runs inside the demo server.** It holds no provider keys, since `execute` needs no auth, but it's one process on one machine.
- **The demo providers' testnet keys live on the demo server** so the UI can act as them. Wallet-connected providers sign in Freighter, and the server only relays transactions it built.
- **No audit, no fuzzing yet.** The vault has an admin-free design (no key can move vault funds), but it's spike code with 17 tests.
- **Shares are whole percents of what's left.** One debt asset per vault. Capacity uses 10% headroom over the bid for accrued interest.
- **`app/run.js` is the step-cached record of the testnet deployment**, not a clean deployer. It also deployed the v1 spike vault, whose wasm isn't in this repo.
- **Freeze controls in the demo** are signed by the test issuer's key on the demo server, limited to the two demo providers and the vault.
- The ecosystem marks in the UI are generic glyphs, not official logos.

## Licence

MIT, see [LICENSE](LICENSE). Blend v2 contracts are MIT-licensed by their authors.

## Built with

Stellar · Soroban · Blend v2 · Stellar Asset Contracts · SEP-40 · Freighter · `@stellar/stellar-sdk`

Blend contracts © Blend, MIT-licensed, used unmodified.
