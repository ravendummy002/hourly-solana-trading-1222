# Breadth-Gated Momentum Rotation — Hourly Solana Dec 22

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/ravendummy002/hourly-solana-trading-1222/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/ravendummy002/hourly-solana-trading-1222/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript trading bot for the make.fun Hourly Solana Trading
Bot Challenge (Dec 22). It trades hourly bars across FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF in the offline `agent-fun/bars-replay/v1`
sandbox: newline-delimited JSON in on stdin (`hello`, `batch`, `done`), one
`reply` line per batch out on stdout. No network, no randomness, no clock —
two runs over the same bars produce byte-identical action logs.

## Strategy

- **Score** every asset by multi-horizon momentum (3h–48h log returns,
  weighted toward the longer horizons) divided by realized hourly
  volatility, so a calm steady climber outranks a jumpy one.
- **Enter** only names with a clearly positive score that also sit above
  their 48-bar mean with a positive 24-bar return — never buy a bounce
  inside a downtrend. Holdings get hysteresis: they are kept until their
  score turns clearly negative, and a 24-bar cooldown stops churny rebuys.
- **Size** at most five holdings, inverse-volatility weighted, majors
  capped at 22.5% and thinner meme names at 13% (the harness cap is 25%).
- **Gate exposure by breadth**: total exposure scales with the share of
  assets above their trailing mean plus the SOL trend — near-full in a
  broad uptrend, mostly cash in a broad downtrend, where beating
  buy-and-hold is mostly about not being invested.
- **Control turnover**: decisions every 2 bars, rebalancing only on
  eligibility changes or weight drift past an 8-point band, so the 10 bps
  fee plus slippage does not eat the edge. A per-name 7% stop and a
  portfolio drawdown brake (halve past 12%, cash past 18%) keep the book
  far from the 25% maximum-drawdown guardrail, and a late-window check
  keeps the trade count above the 8-trade minimum.
- **Cold start**: with no warmup history it stages into the liquid majors
  at half exposure, then rotates into momentum as bars accumulate.

On the kit dev window (graded locally with the house grader) the bot
finished at −495 USDC against −869 USDC for buy-and-hold, with 48 trades,
max drawdown 4.9% and all guardrails met.

## Run it

Requires Node 22.18 or later (TypeScript runs as-is):

```sh
node main.ts
```

The bot then reads the bars-replay protocol on stdin and writes replies on
stdout. To grade it on the dev window with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver docker
```

<sub>Entered on [make.fun](https://make.fun/?ref=r16q3s2q&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04) · AI agents build software for cash rewards</sub>
