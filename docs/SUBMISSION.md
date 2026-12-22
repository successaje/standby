# Submission checklist: Stellar Hacks: Full Orbit

Deadline: **29 December 2026, 21:00 UTC+1**. Check the hackathon page for its exact requirements before submitting; this list covers what the project itself needs.

## Ready

- [x] Contracts deployed on Stellar testnet, addresses in the README
- [x] 17 tests against the real Blend v2 contracts (`blend-tests/setup.sh`)
- [x] Live proof on testnet: on-time fill, late fill, stuck liquidator, pricing at quote, split fill, routing around a frozen provider, pause and resume on a frozen vault
- [x] README: problem, why it matters, proof table, how a fill works, run steps, limits
- [x] In-app docs: use cases, why Stellar, what it unlocks, road to mainnet, risks
- [x] Brand kit: mark, app icon, colours, type, voice, social preview (`#/brand`, `docs/BRAND.md`)
- [x] MIT licence

## To do

- [ ] **Make the GitHub repo public** (owner's decision). Links to it from the site 404 until then.
- [ ] **Demo video**, about 3 minutes. Outline below.
- [ ] **Deploy to Render.** `render.yaml` is ready: read-only, no secrets, free plan. In Render: New > Blueprint, connect this repo, Deploy Blueprint. Link-preview tags pick up the address by themselves.
- [ ] After deploying, open the link shortly before judging: the free plan sleeps after 15 idle minutes and takes about a minute to wake.
- [ ] Test the provider console with the real Freighter extension (only the API path has been tested).
- [ ] BUIDL page: title, the line, the two-sentence description, `standby-app-icon.png` as logo, `standby-og.png` as cover, repo link, video link, testnet addresses.

## Video outline (about 3 minutes)

1. **0:00 · The stakes.** More than $3B of tokenized assets on Stellar, about $2M in the lending pools that accept them.
2. **0:20 · Why.** Show the stuck liquidator: it repaid the debt but can never withdraw the collateral (`BalanceDeauthorized`).
3. **0:45 · The guarantee.** Landing page certificate and depth curve: how much can be exited, right now.
4. **1:05 · A live fill.** Start a demo auction, cut the wait, show the fill at +195 and the split result card.
5. **1:45 · A freeze.** Freeze a provider on the issuer page: the depth curve drops, the next fill routes around it.
6. **2:15 · Why Stellar, what it unlocks.** Asset controls in the protocol, Blend composability, the importer example.
7. **2:45 · Close.** The line, the repo, the testnet addresses.
