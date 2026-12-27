# Submission checklist: Stellar Hacks: Full Orbit

Deadline: **29 December 2026, 21:00 UTC+1**. Check the hackathon page for its exact requirements before submitting; this list covers what the project itself needs.

## Ready

- [x] Contracts deployed on Stellar testnet, addresses in the README
- [x] Vault v7: lenders repaid before the borrower on late settlements, fees only for capital able to settle, capital bound to a market, enforced quotes, cover that holds through an auction, price-based timing, stale prices refused, standby fees
- [x] 38 tests, including stress tests, against the real Blend v2 contracts (`blend-tests/setup.sh`)
- [x] Two identical $8,000 loans on testnet, on mainnet's Blend code: the ordinary liquidator is rejected, Standby settles
- [x] A loan settled late on purpose: lenders made whole, against v6's 1,560 TUSDC loss
- [x] Try it yourself: a practice market in the browser, no wallet, on the public site
- [x] Earlier testnet runs: on-time fill, late fill, stuck liquidator, split fill, frozen provider, frozen vault
- [x] App: Overview with exit depth and stress tool, two-loan replay on Proof
- [x] README: problem, why it matters, proof table, how a fill works, run steps, limits
- [x] In-app docs: use cases, why Stellar, what it unlocks, road to mainnet, risks
- [x] Brand kit: mark, app icon, colours, type, voice, social preview (`#/brand`, `docs/BRAND.md`)
- [x] MIT licence
- [x] Live site, read-only: https://standby-phi.vercel.app (Vercel), mirror https://standby-t1ly.onrender.com (Render). Both redeploy on every push to `main`

## To do

- [ ] **Make the GitHub repo public** (owner's decision). Links to it from the site 404 until then.
- [ ] **Demo video**, about 3 minutes. Outline below.
- [ ] Give judges the Vercel link. The Render mirror sleeps after 15 idle minutes and takes about a minute to wake.
- [ ] Test the provider console with the real Freighter extension (only the API path has been tested).
- [ ] BUIDL page: title, the line, the two-sentence description, `standby-app-icon.png` as logo, `standby-og.png` as cover, repo link, video link, testnet addresses.

## Video outline (about 3 minutes)

1. **0:00 · Two loans.** Open Proof and press Replay. Two identical $8,000 loans, the same fall in NAV, the same auction. One stamps Failed, the other Settled. Click both receipts.
2. **0:35 · Why the first one failed.** The liquidator had the money. The fund's issuer hadn't approved it, so the token itself refused the transfer. $3B+ of tokenized assets on Stellar, about $2M in the lending pools that accept them.
3. **1:00 · The guarantee.** Overview: how much can be exited right now, at what discount, against how much debt.
4. **1:25 · Break it.** In the stress tool, take away the largest provider, then drop NAV 30%. Show it saying plainly what is not covered.
5. **1:55 · What the vault enforces.** Bound capital, quotes as minimums, cover that can't leave mid-auction. Show the fake-pool test: v5 loses 10,000, v6 refuses.
6. **2:20 · Why anyone commits capital.** Standby fee while waiting, quoted discount when settling. Show fees earned on the provider table.
7. **2:40 · Close.** Show `#/app/practice`: judges can run their own market. Same Blend code as mainnet, the live link, the repo.
