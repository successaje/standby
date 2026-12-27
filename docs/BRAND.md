# Standby brand guide

The live version, with downloads, is the **Brand kit** page in the app (`#/brand`).

## Name and lines

- **Name:** Standby. One word, capital S.
- **Line:** Capital ready. When it matters.
- **Category:** Liquidity infrastructure for regulated assets on Stellar.
- **Two sentences:** Lenders only accept collateral they can sell when a loan fails. Standby is committed, issuer-approved capital that buys a restricted fund token out of a Blend liquidation at a quoted discount, in one transaction, and keeps working when the issuer freezes someone.

## Mark

Two slabs, one stepping in behind the other: capital already in place. The logo sets the name in lowercase with a full stop, **standby.**, in Newsreader.

Files in `app/ui/assets/brand/`: `standby-mark.svg` (on paper), `standby-mark-reversed.svg` (on evergreen), `standby-app-icon.svg`, each with a 512 px PNG, and `standby-og.png` (1200 × 630 social preview, rendered from `app/ui/og.html` with headless Chrome).

Keep clear space of one slab's height. Don't recolour, stretch or add effects.

## The capital structure

The glass staircase is drawn live by `app/ui/assets/glass.js`, a single ray-tracing shader with no library and no image. Blocks stand for committed capital. The gold line is the debt to cover, placed at its real share of the capital in the vault. On the Coverage page each block is one provider.

## Status light

| Light | Meaning |
|---|---|
| Green, slow pulse | Covered. Capital is on standby. |
| Amber | A provider is frozen; fills route around it. |
| Red | Market paused by an issuer freeze. |

## Colour

| Name | Light | Dark | Use |
|---|---|---|---|
| Paper / Night | `#F8F4EC` | `#0B1411` | Background |
| Ink | `#0C2219` | `#EEE9DB` | Text |
| Evergreen | `#0C2B1F` | | Buttons, logo |
| Deep | `#0A2219` | `#07100D` | Full-width bands, footer |
| Signal | `#26704A` | `#70C597` | Covered, settled |
| Gold | `#F0C661` | `#E6BD62` | The debt line, nothing else |
| Amber | `#A06A14` | `#DCAA52` | Freeze, warning |
| Red | `#B13A2C` | `#E06A5A` | Loss, paused |

## Layout

Hairlines and space instead of cards. One strong object per screen. Motion shows how the product works; it follows the reader's reduced-motion setting.

## Type

- **Newsreader**: headings and big figures.
- **Hanken Grotesk**: interface, body copy and tabular figures.
- **JetBrains Mono**: addresses and code only.

## Voice

Precise and calm, like a term sheet. Lead with the number, then what it means. Say what is proven on testnet and what is only tested.

- Write: "Covers 1.03× the debt, within 3.00% of NAV." "Filled at ledger +196. Zero bad debt."
- Avoid: "Revolutionary RWA liquidity layer." Exclamation marks, rockets.

TBENJI is a test stand-in for a restricted tokenized fund. Never present it as any issuer's real asset.
