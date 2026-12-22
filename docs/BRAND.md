# Standby brand guide

The live version, with downloads, is the **Brand kit** page in the app (`#/brand`).

## Name and lines

- **Name:** Standby. One word, capital S.
- **Line:** A guaranteed exit for tokenized fund collateral on Stellar.
- **Category:** Liquidation coverage for tokenized funds.
- **Two sentences:** Lenders only accept collateral they can sell when a loan fails. Standby is committed, issuer-approved capital that buys a restricted fund token out of a Blend liquidation at a quoted discount, in one transaction, and keeps working when the issuer freezes someone.

## Mark

A ring holding a light, like the standby lamp on a machine that is ready but idle. The light is also the status dot across the product:

| Light | Meaning |
|---|---|
| Green, slow pulse | Covered. Capital is on standby. |
| Amber | A provider is frozen; fills route around it. |
| Red | Market paused by an issuer freeze. |

Files in `app/ui/assets/brand/`: `standby-mark.svg` (on paper), `standby-mark-reversed.svg` (on ink), `standby-app-icon.svg`, each with a 512 px PNG, and `standby-og.png` (1200 × 630 social preview, rendered from `app/ui/og.html` with headless Chrome).

Keep clear space of half the ring's width. Don't recolour, stretch or add effects.

## Colour

| Name | Light | Dark | Use |
|---|---|---|---|
| Paper / Desk | `#F5F2EA` | `#121110` | Background |
| Card | `#FBF9F4` | `#1A1917` | Panels, the certificate |
| Ink | `#16150F` | `#ECE7DA` | Text, buttons, chart lines |
| Signal | `#1E7A4C` | `#5BBF8A` | Covered, live, standby |
| Amber | `#B4741A` | `#D9A14A` | Freeze, warning, bid line |
| Red | `#B13A2C` | `#E06A5A` | Loss, debt line, paused |

No gradients, no glow. Green only ever means covered.

## Type

- **Newsreader**: headings and big figures.
- **Inter**: interface and body copy.
- **JetBrains Mono**: data, addresses, ledgers. Numbers only, never decoration.

## Voice

Precise and calm, like a term sheet. Lead with the number, then what it means. Say what is proven on testnet and what is only tested.

- Write: "Covers 1.03× the debt, within 3.00% of NAV." "Filled at ledger +196. Zero bad debt."
- Avoid: "Revolutionary RWA liquidity layer." Exclamation marks, rockets.

TBENJI is a test stand-in for a restricted tokenized fund. Never present it as any issuer's real asset.
