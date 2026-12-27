# Standby day-1 spike — results (16 Dec 2026)

**Verdict: the core mechanic works on unmodified Blend v2.** 6/6 spike tests pass.

Test file: `blend-contracts-v2/test-suites/tests/test_standby_spike.rs`. Blend source: blend-contracts-v2 @ 0bf9b74 (26 Oct 2026), soroban-sdk 22.0.7, test env protocol 22.

Run it with:
```
cd spike/blend-contracts-v2
# one-time: build WASMs (unoptimized is fine for tests)
for p in pool-factory backstop pool; do cargo rustc --manifest-path=$p/Cargo.toml --crate-type=cdylib --target=wasm32-unknown-unknown --release; done
mkdir -p target/wasm32-unknown-unknown/optimized && cp target/wasm32-unknown-unknown/release/{pool_factory,backstop,pool}.wasm target/wasm32-unknown-unknown/optimized/
CARGO_PROFILE_TEST_DEBUG=0 cargo test -p test-suites --test test_standby_spike -- --nocapture --test-threads=1
```

## What each test proved

| Test | Result |
|---|---|
| `spike_0` | A Blend pool **must itself be authorized** on an AUTH_REQUIRED asset. Supplying collateral fails until `set_authorized(pool)`. |
| `spike_1` | An unauthorized liquidator's atomic `[Fill 6, Repay 5, WithdrawCollateral 3]` **reverts** with SAC error #11 (BalanceDeauthorized), leaving the auction intact. An authorized filler clears the same auction **in one submit** and ends with no pool position. Repay overpayment is clamped to the actual debt, and over-withdraw is clamped to the position. |
| `spike_2` | An unauthorized liquidator that only fills `[6, 5]` **succeeds and is stuck**: it holds tBENJI collateral in the pool and can't withdraw it. Once the issuer authorizes it, the same withdraw works, so the gate is purely the issuer's allowlist. |
| `spike_3` | An **unauthorized filler can route the seized collateral to an authorized `to`**, so shares can land directly with an approved provider. Only the recipient needs issuer approval. |
| `spike_4` | A minimal `StandbyVault` contract fills with **real (non-mocked) auth**. It uses `approve(pool)` + `submit_with_allowance`, so the pool pulls funds via `transfer_from` with itself as spender. No `authorize_as_current_contract` is needed. |
| `spike_5` | Fill-timing P&L sweep (below). |

## Fill-timing economics (spike_5): the important finding

10,000 tBENJI collateral, 8,000 STABLE debt. P&L is the received collateral valued at the marked NAV, versus the STABLE paid.

| Markdown | Liq % | +50 | +100 | +150 | +200 | +250 | +300 |
|---|---|---|---|---|---|---|---|
| Deep (NAV 0.85) | 96 (forced full) | −74% | −47% | −21% | **+5.7%** | +41% | +110% |
| Mild (NAV 0.93) | 32 (partial) | −74% | −47% | −20% | **+6.7%** | +42% | +112% |

- Break-even is around ledger +190. **Before ledger 200 a filler loses money, and after 200 the discount explodes.**
- For restricted collateral with few authorized bidders, an unbacked auction drifts toward ledger 300+, where the borrower loses roughly half the collateral value, or the auction stales out at 500 and becomes bad debt.
- **Standby's real pitch, now with numbers:** a commitment to fill at the first ledger where P&L ≥ the committed discount (≈ ledger 195 at 2%) caps the borrower's loss at about 2% over NAV instead of 40–110%. That's a borrower-protection story, not just "a buyer exists."
- With 5-second ledgers, 200 ledgers ≈ 17 minutes.
- Deep markdowns force **full** liquidations (Blend can't bring health into 1.03–1.15 with a partial). Mild ones allow partial ones.

## Design changes for the deep dive
1. **Use `submit_with_allowance`, not `submit`**, from the vault. Approve the pool for the max repay with a short expiration.
2. **The vault doesn't need issuer authorization.** Withdraw with `to` = the provider (an authorized address). Simpler compliance story: the issuer approves *providers*, not our contract. You can still authorize the vault if you want pooled custody.
3. **`quote()` must compute the fill ledger:** the first `block_dif` where `lot × NAV × (1 − d) ≥ bid`. Use `get_auction` + the curve (0.5%/ledger lot ramp to 200, bid decay 200→400) and don't fill earlier.
4. **Listing a new reserve on an active pool has a 1-week timelock** (`queue_set_reserve` → `set_reserve`, unless pool status = 6 "setup"). For the demo, deploy a fresh pool and add tBENJI during setup.
5. **Pool contract needs `set_authorized`** on the RWA asset. Put it in the issuer setup checklist.

## Testnet (stellar.expert, 16 Dec)
- poolFactoryV2 CDV6RX4…NTF6, backstopV2 CBDVWXT…CLZA and oraclemock CAZOKR2…5PKI are live and source-verified at blend-contracts-v2 @ c19abee (older than 0bf9b74). Diff the pool source between the two commits before relying on testnet.
- Still unknown: the backstop deposit needed to activate a fresh testnet pool.

## Not yet verified
- **Behavior on the Protocol 30 host.** Tests ran with protocol 22 and SDK 22. Blend's WASM should run unchanged on P30, but confirm on testnet.
- A Standby vault built with SDK 30 calling the Blend pool WASM (cross-SDK contract calls are normal, but untested here).
- The testnet backstop threshold and pool activation cost.
- Real NAV feed behavior (RedStone BENJI on mainnet). Tests use a mock oracle.

## Testnet results (2026-12-18, Protocol 30)

Pool `CBHFTHH3LBPYN7X7RESZ6OMVETEBZH36S3RSMDSIHVCQM6VT7PHMSMPP` (unmodified Blend v2), TBENJI SAC with AUTH_REQUIRED.

| What | Tx | Result |
|---|---|---|
| Vault v1 execute right after auction opens | (simulation) | `Error(Contract, #1)` TooEarly |
| Unapproved liquidator: fill + repay + withdraw | (simulation) | `Error(Contract, #11)` BalanceDeauthorized: atomic exit impossible |
| Unapproved liquidator: fill + repay only | afb5dab3… | succeeds, then 9,950 TBENJI **stuck** (withdraw → #11) |
| First vault attempt | 012169ec… | **FAILED on-chain**: simulated while TooEarly, footprint missed pool storage. Keeper must simulate only after `wait() == 0` |
| Vault v1 fills Ivy at +225 | da236504… | 10,000 TBENJI to provider; bid had decayed to 87.5%, **1,000 TUSDC bad debt** to backstop |
| Vault v1 fills Iris at +197 (keeper) | e8d0c369… | repaid 7,000.0046 TUSDC in full, 9,850 TBENJI to provider, 150 TBENJI left with Iris, **no bad debt** |

Ivy (+225) and Iris (+197) side by side are the case for Standby's timing: filling near +195 is the difference between no write-off and a 12.5% write-off.

### Vault v2: provider commitments

`CC2PIQCG466T2CTFKDE7I46UX4LB36Z6ES3T5DWT6T5RB4MNQH3NU5PU` (24 KB). `commit(amount, discount_bps)`, `request_withdraw` (60-ledger notice; capital under notice stops counting immediately), `withdraw`, `coverage()`, and keeper-callable `execute`, which routes to the cheapest provider with enough available capital and sends shares straight to it.

- Local tests (against real Blend): cheapest provider fills and gets the shares; capital under notice is skipped even when cheaper; notice lock enforced; NoCapacity refuses. 3/3 pass.
- Testnet: Meridian 15,000 @ 3.00%, Northwind 12,000 @ 1.50%. Northwind gave 2,000 notice via the console (de209…a9d9).
- **Not yet done on testnet:** a v2 fill (needs a new markdown + auction, about 17 minutes). The discount orders the queue but is not enforced against an oracle price yet.

### Vault v2 fill on testnet (Iona)

| What | Tx | Result |
|---|---|---|
| NAV 0.75 → 0.55; Blend refuses a 100% liquidation (`InvalidLiqTooLarge`, #1213) | — | partial only: smallest valid is **80%** |
| Auction opened | 52ad42d4… | lot 7,800 TBENJI, bid 4,000 TUSDC |
| Keeper calls `execute` (no provider auth) at **+196** | e5f575b6… | routed to **Northwind (1.50%)**, skipping Meridian (3.00%); repaid 4,000.0046 TUSDC; **7,644 TBENJI pool → Northwind**; allowance reset to 0; `sb_fill` event; **no bad debt** |

Also via the console: Northwind gave 2,000 notice (de2096cc…) and withdrew it after notice (01547632…).
Keeper note: partial liquidations are the normal case for mild markdowns, so the keeper must search for a valid percent rather than assume 100%.

## Wallet connect (Freighter)

- Library: `@stellar/freighter-api` 6.0.2 (SDF). Its UMD build is served at `/vendor/freighter-api.js` and sets `window.freighterApi`. No bundler needed.
- Flow: the server builds and simulates each transaction for the connected address (`POST /api/wallet/build`), Freighter signs it in the browser, and `POST /api/wallet/submit` relays it. The relay accepts only transactions it built in the last 15 minutes (matched by hash, source must equal the wallet), so activity log labels are always the server's own.
- Onboarding (`/api/wallet/status/:address` reports each step):
  1. connect Freighter on Testnet;
  2. Friendbot funding (`/api/wallet/fund`);
  3. TUSDC + TBENJI trustlines (wallet-signed);
  4. demo issuer approval (`/api/wallet/approve`): `set_trust_line_flags` authorized + 25,000 test TUSDC, signed with the testnet-only issuer keys. Stands in for KYC.
- State now lists every address in `vault2.providers()`, not just the two demo providers; `demo: true` marks the named ones.
- Gotcha: in stellar-sdk 17, `tx.hash()` returns a `Uint8Array`, so `.toString('hex')` gives comma-separated decimals. Use `Buffer.from(tx.hash()).toString('hex')`.
- Gotcha: a `/api/state` read already in flight when a write confirmed could put stale data back in the cache. Fixed with a generation counter.
- Testnet run (throwaway test keys, signer standing in for Freighter):
  - GBEH…FF6L, server-only script: funded, trustlines, approved, committed 1,000 TUSDC at 5.00%. Its key was not kept, so that commitment stays in the queue (last, at 5%).
  - GBV4…6NRX, through the UI: funded, trustlines, approved, committed 3,000 at 4.00%, gave notice on all 3,000, then withdrew.

## Live demo trigger

- `POST /api/demo/start` (button on the auction desk) runs a real liquidation with a fresh testnet-only borrower. Its key is kept in `demo.json` and never served.
  1. Friendbot creates the account; trustlines; issuer approval plus 10,000 TBENJI.
  2. NAV reset to 1.00; the borrower supplies the TBENJI and borrows 7,800 TUSDC (health about 1.10).
  3. NAV markdown to 0.85 (health about 0.93).
  4. `new_auction` at the smallest valid percent (searched in steps of 5, then refined).
- Keeper: every 10 s, for each open demo auction, read `vault2.wait`; at 0, call `execute` with the admin account as keeper (no provider keys).
- One run at a time. A setup cut off by a restart is marked failed on boot.
- First run, Juno:
  - auction at ledger 6,318,190 for 87%;
  - fill tx cb09d12f…8328 at +196, routed to Meridian (3.00%) because Northwind's 6,000 available was under the 6,786 × 1.1 capacity check;
  - 6,786 TUSDC repaid; 8,391 TBENJI pool → Meridian; allowance reset to 0; `sb_fill` emitted.
- NAV resets are logged as `NAV reset TBENJI a -> b`, so the NAV chart shows them.
- Auto top-up (first step of each run): if Northwind (cheapest demo provider) has under 9,000 TUSDC available, it commits the difference at its current quote, signed with its demo key; the test issuer mints the shortfall to its wallet first if needed. Second run, Kai: top-up committed 3,000 (29c190…60e8), auction 87% at ledger 6,318,735.
  Kai filled at +197 by Northwind (b70d5080…cd39).

## Vault v3: fills priced at the winning quote

- Problem in v2: the quote only ordered the queue. The provider kept the whole lot, so its real edge was whatever Blend's auction gave at +195 (about 4.6% for Juno), not its quote.
- v3 `execute`:
  1. Fill + repay + withdraw the lot to the vault in one `submit_with_allowance`. The issuer approves the vault contract on TBENJI, as it did the pool.
  2. Provider share = spent × price(debt) ÷ price(collateral) ÷ (1 − bps), using the pool's own oracle, rescaled for token decimals and capped at the lot.
  3. The rest goes to the borrower. If that transfer fails (for example a frozen trustline), it's recorded as `owed(user, collateral)`, and anyone can call `claim_refund` later.
  4. Event `sb_fill`: (spent, provider_share, refund).
- New: `quote`, `owed`, `claim_refund`; errors 8 NoPrice, 9 NothingOwed.
- Tests: 11/11 pass. In the fill test, Northwind paid 8,000 and received exactly 9,555 TBENJI = 8,000 ÷ (0.85 × 0.985), and Ivy got 195 back. Also tested: a 10% quote above the lot's value takes the whole lot with no refund; a frozen borrower's refund is held, then claimed.
- Testnet: v3 at CB33NVF2…XQVK.
  - Meridian 15,000 at 3.00% and Northwind 9,000 at 1.50%, both freshly minted.
  - v2 keeps its old commitments as history.
  - The app's `vault2` name now points at v3; `vaultV2` is the old one.
- First live v3 fill, Lena: +198, Northwind paid 6,786 TUSDC and received 8,105 TBENJI (= 6,786 / (0.85 × 0.985)); 372 TBENJI returned to Lena. Tx fe422713…e40b.

## Vault v4: one fill split down the queue

- Problem in v3: a single provider had to cover the whole auction (bid × 1.1), so a large auction failed with NoCapacity even when total capital was enough.
- Blend v2 `fill` takes a percent (1–100) of the *remaining* auction; the remainder keeps the same start block. Each share is a separate `submit_with_allowance` inside one `execute` transaction.
- How the plan is built:
  1. Sort providers with available capital, cheapest first; ties keep commitment order.
  2. Each provider takes pct = floor(available × 100 ÷ remaining need), or 100 if it covers what's left.
  3. Remaining need −= ceil(remaining × pct ÷ 100), mirroring Blend's ceil on the bid.
  4. If anything is left after the queue, NoCapacity, checked before any fill.
- Each share is priced at that provider's own quote, capped at its slice of the lot. One refund to the borrower at the end, held via `owed` if frozen.
- Events: `sb_fill` (spent, seized, pct) per provider; `sb_refund` once.
- `execute` now returns `Vec<Address>`.
- Tests: 13/13 pass.
  - 3,000 at 1.50% plus 20,000 at 3.00%: the cheap provider fills 34% (2,720 for 3,249 TBENJI), the other fills the rest; each share matches `quote()`.
  - Two 5,000 providers together cover an ~8,000 debt neither could cover alone.
- Testnet: v4 at CD6LLXKI…22ID.
  - Demo tiers: Northwind 3,000 at 1.50% and Meridian 7,000 at 3.00%, topped back up before each run, so every demo run splits.
  - The app's `vault2` name now points at v4; `vaultV3` and `vaultV2` are kept as history.
- First live split fill, Milo: +198, tx 28fa8ab5…7387. Northwind paid 2,714.40 for 3,242.04 TBENJI (1.50%), Meridian paid 4,071.60 for 4,938.27 (3.00%), 296.40 TBENJI back to Milo. Both shares exact to their quotes at NAV 0.85.

## Vault v5: issuer freezes

- Bug found in v4 (confirmed by test): if the issuer froze any provider in the queue, `cl.transfer(vault → provider)` failed and the whole `execute` reverted. One frozen liquidator blocked every liquidation.
- v5 reads `authorized(id)` from the collateral SAC before filling:
  - frozen providers are skipped;
  - a frozen vault or pool gives `MarketPaused` (#10) before anything moves;
  - a failed read counts as not authorized, so a fill never routes collateral to someone who can't receive it.
- `market(pool, collateral)` reports paused (0 open, 1 vault frozen, 2 pool frozen), eligible and frozen providers, and eligible capacity.
- Tests: 17/17 pass, adding frozen provider routes around, frozen vault pauses then resumes, frozen pool pauses, and all providers frozen gives NoCapacity.
- Testnet: v5 at CB3SY4ZR…TQMW. Demo tiers are Northwind 3,000 at 1.50% and Meridian 9,000 at 3.00%, so Meridian alone can cover a run when Northwind is frozen.
- `POST /api/demo/freeze {target: northwind|meridian|vault, frozen}`: the test issuer signs SAC `set_authorized`. Nothing else can be targeted.
- Nova: Northwind frozen before the fill. Filled at +199 by Meridian alone (a782506f…0088).
- Orin:
  - vault frozen at +180 (ea75d8a0…), lifted at +200 (48698c49…);
  - the keeper read `market()` and held at +197..+200, sending no transaction;
  - filled at +204, split Northwind 2,660 for 3,177 TBENJI at 1.50% and Meridian 3,990 for 4,840 at 3.00%, with 546 TBENJI back to Orin (922cf467…8d59);
  - repaid 6,650 against 6,786 for an on-time fill. After +200 Blend's bid decays, so a pause that runs past +200 costs lenders. Who bears freeze losses needs a written rule (the review's point).
- Two bugs while wiring the server, both mine:
  1. I inserted new reads into `Promise.all` without matching the destructuring order, twice: market, then authorization.
  2. The first freeze-demo script sampled the slow /api/state and missed the +190..+195 window. The second reads the ledger from RPC and demo.json directly.
- The repo needs `rust-toolchain.toml` (1.81): newer Rust fails on soroban-sdk 22's ethnum for wasm.

## Vault v6: making the coverage enforceable (27 December 2026)

Review of v5 against "is this coverage a promise the contract keeps?" found five gaps:

1. `execute(pool, …)` took any address as the pool, from anyone, and approved it to pull a provider's whole available capital. A contract that imitates a pool could take it all. Confirmed by `v6_fake_pool_drains_v5_but_is_refused_by_v6`: v5 loses 10,000 of 10,000. v5 only ever held test tokens; treat its capital as unsafe.
2. A provider's share was `min(quote, lot)`, so a fill could pay less than quoted.
3. Notice (60 ledgers) was shorter than an auction, so cover could leave during a liquidation.
4. Committing more at a higher discount re-priced auctions that were already open.
5. No check on the age of the price, and a fixed +195.

What v6 does instead:

- Commitments are keyed by (pool, collateral). The pool must be one the configured Blend factory deployed (`is_pool`), and the provider must be authorized by the issuer.
- `plan()` computes everything and is shared by `check` and `execute`, so `check` can't disagree with `execute`. Tests assert that on every refusal.
- Settlement ledger: binary search for the first offset where the lot pays the worst quote used, plus 0.01% for rounding. Quotes of 0, 1.50 and 3.00% at NAV 0.85 give +189, +192 and +195. A 10% quote gives +209, past the point where the debt starts to shrink.
- Notice is at least 401 ledgers. Capital under notice covers auctions with block <= notice ledger + 1 (Blend stamps an auction with the next ledger).
- The pool's allowance is the share's cost plus 10 units, and is cleared after each share.
- Fee stream: one accumulator per market, with 12 decimals. A running stream can't be slowed, so nobody can dilute it with a tiny top-up.

Found while testing v6:

- Notice of exactly 400 let capital leave at offset 399, one ledger before the auction ends. The minimum is now 401.
- A provider whose capital was fully spent kept its place in the 8-provider list. It is now removed; its fees stay claimable.
- Blend's mock factory ignores the salt in tests, so a second pool has to be registered with `set_pool`.

Testnet, second market:

- Blend's deployed hashes are the same on testnet and mainnet: pool a41fc53d…, factory 31328050…, backstop c1f4502a…. Our first market used our own build of the source (pool f0e23a98…). The second one deploys new instances of the official hashes.
- Commits simulated at the same time conflict on the provider list. The deploy script now sends them one at a time.
- Failed receipts: an RPC won't prepare a transaction whose simulation fails. The script simulates the same calls for an approved account and swaps the account in the footprint, then sends it, so the rejection is recorded on-chain.

First pair, Asha and Bela:

- `check` said ready at +196. The script then crashed: this SDK version exposes XDR fields as properties, not methods, and that code path had never run. Bela settled at +239 and Asha at +241, by hand.
- Bela: Northwind paid 5,989.21 for 7,153.43 TBENJI (1.50%), Meridian 450.80 for 546.76 (3.00%), 2,299.82 TBENJI back to Bela. 1,560 TUSDC written off.
- The rejected buyer's receipt (764e30f9…) is `trapped` with the asset's own `BalanceDeauthorized` (#11). The script now refuses any other reason.
- Design gap this exposed: on a late settlement the borrower gets collateral back while lenders take a loss.

Second pair, Cora and Dario, with the fixed script:

- Cora: the unapproved buyer was rejected at +197, tx 728fc9a3…40cb. 8,000 TUSDC still owed.
- Dario: settled at +197, tx ae871583…bf45. Northwind paid 5,920.01 for 7,070.78 TBENJI (1.50%); Meridian paid 2,080.00 for 2,522.74 TBENJI (3.00%); 256.48 TBENJI back to Dario. No debt left. Fee 0.005 XLM.

## Vault v7, 27 December 2026

Two gaps from an outside review: a late settlement returned collateral to the borrower while lenders took the write-off, and frozen providers kept earning the standby fee.

- `make_whole` runs after the fills. The write-off is what the borrower owed less what was paid, and less whatever collateral they still have. Leftover lot is sold at the same quotes, cheapest first, from capital the fill didn't use, then given in kind. The tokens go to the pool and `gulp` credits `backstop_credit`.
- `gulp` is Blend's public function for tokens a pool holds beyond its books. It is the only way in: `repay` needs a position with debt, and there is none left.
- Fees are now shared out per provider at every call instead of through one accumulator. With at most 8 providers that is cheap, and it lets a frozen one be left out. If nobody can settle, the stream's end moves back.
- Tests: 38, against Blend's source and its compiled contracts.

Testnet:

- Freeze: Northwind frozen for 27 ledgers earned 0.0000; Meridian earned 0.0260.
- Elio: unapproved buyer rejected at +198, [`a217771f…`](https://stellar.expert/explorer/testnet/tx/a217771f65121bdc1d2564afc3413654130b4d43a7a7873afd3642ba7653ef54).
- Femi: settled at +197, [`f5f69e2c…`](https://stellar.expert/explorer/testnet/tx/f5f69e2c08517035449c1b251da1ac42d13124f70492ebc814955d3d48e6278d). Northwind 5,920 at 1.50%, Meridian 2,080 at 3.00%. 256.48 TBENJI back.
- Gala: held until +232 on purpose, [`34f5a80f…`](https://stellar.expert/explorer/testnet/tx/34f5a80f5e86fddbbf72b7304221afb4ea22a4fb821f756e71a765366069fda6). Bid 6,720.01, written off 1,279.99, repaid to the pool 1,280.00 TUSDC and 0.00 TBENJI, 407.95 TBENJI back. The pool's backstop credit rose by 1,280.00.
- Leftover loans: Elio's was cleared at +338, with 5,520 already written off. The vault filled the 2,480 bid, sold more collateral for 5,520.01 TUSDC, paid that to the pool and returned 407.95 TBENJI. Tx 781aa949….

Practice markets (`standby-sandbox`):

- The pool's constructor asks for its admin's approval, so the sandbox has to pre-authorize a contract that doesn't exist yet. It derives the pool address the way Blend's factory does.
- Salts must not be random: the simulated and the submitted transaction have to reach the same addresses.
- Our first deployment lost its keys: two scripts shared `state.json`, and the one that finished last wrote its older copy back. Each script now has its own file.
