# Clean Pump.fun 6H Paper Trading — ignition ladder + scout probes

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/shincanx/clean-pump-divaa-e2-m4k7x2/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/shincanx/clean-pump-divaa-e2-m4k7x2/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Entry for the [make.fun bounty "Clean Pump.fun 6H Paper Trading Benchmark (Dec 24)"](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
(`pumpfun-replay/v2`, 10 SOL paper capital, max 5 open positions, orders capped at 1% of real
reserve, guardrails: round trips on at least 20 mints, max drawdown 50%). The final window is
6 hours of fresh data starting at the deadline, so the configuration was chosen for robustness
(quarter-split of the 24-hour dev window, plateau neighbourhood) over a single best dev cell.

## Strategy

- **Ignition entry** (45-slot tape): at least 62 buys, buy flow at least 8 SOL and at least
  1.5x sell flow, real reserve up at least 18% over the window and currently 6-50 SOL, at
  least 25 first-seen buying wallets, curve age at most 1200 slots.
- **Ladder**: rungs of 90% of the 1%-of-reserve order cap, added only while the ignition tape
  still prints at 75% of entry thresholds (add-gate scale 0.75), virtual reserve has not
  slipped below 98.5% of the last rung, and the per-mint cost cap is not reached. The cap is
  tiered by ignition strength: 40% of equity for a qualifying burst up to 60% for an
  overwhelming one, clamped to 3-8 SOL. A 0.3 SOL cash reserve is held back unless the
  position is worth more than 1.25x its cost. Slippage tolerance is 10000 bps throughout;
  re-entry after an exit requires real reserve to break the exit peak by 8%.
- **Exits**: 15% trailing stop on virtual reserve from its peak, 900-slot time stop unless
  the position is worth at least 2.5x cost, 700-slot stall stop, and a ride override above
  74 SOL real reserve (completion is near; trailing out forfeits the last leg).
- **Scout probes**: 0.025 SOL probes on young liquid curves (real reserve 2.5-30 SOL, age
  under 900 slots), paced at one probe per eight creates, capped at 60, sold within 260 slots
  unless the curve ignites and the probe is promoted into a ladder position. This guarantees
  the 20-mint guardrail on a short final window even if few ignitions print.

## Dev metrics (grade-local, process driver)

| metric | value |
|---|---|
| net PnL | **+25.557 SOL** on 10 SOL |
| max drawdown | 27.9% |
| fills / coins / round trips | 424 / 100 / 101 |
| win rate | 19.8% |
| rejected / failed | 0 / 9 |
| net at 2x fees | +23.023 SOL |
| guardrails | met (100 coins with a >=0.01 SOL round trip) |
| determinism | L1 regrade reproduced byte for byte |

Top 3 coins made 66% of the gains (without them net is +4.23 SOL) — concentration is inherent
to this market; the quarter-split below is the robustness check that was actually optimised.

## Sweep summary (local sim on the dev window)

Reference configurations from the earlier sweep, re-implemented from spec, and the measured
neighbourhood of the shipped point. Quarters are PnL by close slot across the 24-hour dev window.

| variant | net SOL | DD | fills | mints | quarters q0-q3 |
|---|---|---|---|---|---|
| A spec (gate 0.70, 58 buys) | +13.07 | 70.6% | 472 | 106 | 5.93 / -5.24 / -3.08 / 15.46 |
| B spec (gate 0.50, cooldown 3, selective scout) | +7.29 | 79.4% | 442 | 96 | 5.81 / -7.08 / -3.31 / 11.87 |
| gate 0.75, 58 buys | +23.13 | 44.9% | 482 | 106 | 5.96 / 1.89 / -3.32 / 18.60 |
| gate 0.75, 62 buys | +26.22 | 29.3% | 429 | 99 | 6.55 / 1.66 / 0.21 / 17.80 |
| **shipped: gate 0.75, 62 buys, flow 1.5, 25 new buyers** | **+26.59 sim / +25.56 grade-local** | **27.7% / 27.9%** | 425 / 424 | 99 / 100 | **6.55 / 1.66 / 0.58 / 17.80** |
| shipped, flow 1.4 | +27.10 | 31.1% | 449 | 100 | 6.45 / 1.70 / 0.30 / 18.66 |
| shipped, flow 1.55 | +26.66 | 24.3% | 406 | 96 | 6.65 / 1.67 / 1.02 / 17.31 |
| shipped, minBuy 60 / 64 | +25.09 / +26.22 | 35.1% / 28.1% | 463 / 419 | 102 / 98 | all quarters except q2 (60) positive |
| shipped, trail 0.13 / 0.16 | +25.67 / +25.56 | 23.5% / 33.7% | 427 / 436 | 99 / 99 | q3 still dominant, no collapse |
| shipped, cooldown 3 | +21.38 | 24.6% | 382 | 99 | 6.17 / 1.55 / 0.58 / 13.07 |
| shipped, rMax 44 / 56 | +23.46 / +26.68 | 28.8% / 29.3% | 420 / 438 | 99 / 100 | — |
| shipped, no scout book | +27.00 | 28.5% | 321 | 42 | scout costs ~0.4 SOL on dev, kept for the 6h guardrail |
| shipped, cap 80% equity | +27.52 | 27.9% | 440 | 99 | rejected: sizing concentration not worth it on fresh data |

Other axes swept: add-step 0.975-1.01 (0.985 best plateau), reserve-up 0.15-0.22 (0.18 knee),
time-stop 450-1400 (900), stall 300-1100 (flat), ride threshold 60-80 (74 knee), scout
pace/size/exit/concurrency (flat within ~0.2 SOL), tier base/power and cash reserve (flat).
Failed-transaction seed sensitivity for the shipped family: 25.5-26.7 SOL across five seeds.

## Layout

- `main.ts` — the bot (strategy + parameters, fully commented).
- `vendor/makefun-bot.ts` — the kit SDK, vendored byte for byte.
- `prompt.txt` — the bounty brief.
- `LICENSE` — MIT, committed by `makefun init` together with the freshness anchor.

Run locally with the kit: `node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree`.
