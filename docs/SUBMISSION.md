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
- [x] Public GitHub repo: https://github.com/successaje/standby
- [x] Live site, read-only: https://standby-phi.vercel.app (Vercel), mirror https://standby-t1ly.onrender.com (Render). Both redeploy on every push to `main`

## To do

- [x] Demo video, 3:11, built from [`video/`](../video/README.md)
- [x] Video uploaded and linked in the README: https://youtu.be/z2_mNao8G1A
- [ ] Add the video link to the BUIDL page.
- [x] A full practice market run on the public site, freeze included, [settled at +196](https://stellar.expert/explorer/testnet/tx/91337e06f784f9133248dfc3df657285f9e0fcb246bdccbc5311f84bdf037d8e)
- [ ] Give judges the Vercel link. The Render mirror sleeps after 15 idle minutes and takes about a minute to wake.
- [ ] Test the provider console with the real Freighter extension (only the API path has been tested).
- [ ] BUIDL page: title, the line, the two-sentence description, `standby-app-icon.png` as logo, `standby-og.png` as cover, repo link, video link, testnet addresses.

## What the video covers

Hook (two loans) · Standby · Stellar's growth and the lending gap · why ordinary liquidations fail · how Standby works · the live app: coverage, stress tool, practice market with a freeze, two-loan proof · 38 tests · who it's for · why Stellar · links.

Judging: working product 30, innovation 25, market fit 25, code quality 20. A video is optional; judges clone and run the project.
