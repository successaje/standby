# Demo film

The three-minute demo is built from code, so it can be changed and rendered again.

| File | What |
|---|---|
| `script.json` | The narration, line by line: scene, pause before the line, text |
| `split.mjs` | Cuts one recording of the script into lines, by matching its pauses to the text |
| `narrate.mjs` | Writes the timing every scene follows, from that recording or from a built-in Mac voice |
| `film.html`, `film.css`, `film.js` | The scenes. Each frame depends only on the time |
| `audio.mjs` | The voice track, transition and click sounds, and an original score |
| `score.mjs` | Extends a music track on its bar lines and mixes it under the voice |
| `render.mjs` | Photographs the page 30 times a second and encodes it |

App footage was filmed on the public site against Stellar testnet. The practice market in it ran in full: opened, refused, approved, committed, crashed, frozen, unfrozen and settled. Waits are sped up and marked so.

Figures on screen: tokenized assets on Stellar from about $785 million in January to more than $5 billion ([Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail)); just over $2 million in the Blend pools that accept them ([RedStone, 26 August 2026](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/)).

The Stellar logo belongs to the Stellar Development Foundation. It is used to show what Standby is built on and doesn't imply endorsement.

The narration in the film is an AI voice made with ElevenLabs. The music is from Pixabay: "Tech" by [Kulakovka](https://pixabay.com/music/ambient-tech-620590/) or "Business Technology" by [MiroMaxMusic](https://pixabay.com/music/corporate-business-technology-no-copyright-636611/), under the Pixabay Content License. The tracks themselves aren't in this repo.
