# makefun-sol-hourly-dec21

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Normal520/makefun-sol-hourly-dec21/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Normal520/makefun-sol-hourly-dec21/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic, long-only paper-trading bot for the hourly SOL/USDC challenge
(`bars-replay/v1`, 72 hourly bars, 7-symbol Solana universe, 25% weight cap).
To beat equal-weight buy-and-hold it concentrates in the strongest names and
steps aside when the whole universe is falling:

- **Score** — each symbol is ranked by a volatility-penalised blend of its
  6h/12h/24h log returns (weights 0.3/0.4/0.3 over whichever lookbacks exist
  yet), minus half its hourly return volatility. Short lookbacks matter in a
  72-bar window with no warm-up.
- **Regime** — the universe median return and breadth set exposure: risk-on
  holds the top 4 at 24% of equity each; a negative median trims to the top 3
  at 13%; a falling, narrow market keeps only a 6%-each probe in the top 3, so
  the bot still participates (and clears the 8-trade guardrail) without
  betting the account on a downtrend.
- **Cadence** — first decision after 6 bars (or at warm-up end), rebalanced
  every 18 bars, two-phase (sells first, buys next bar once proceeds land).
  Between rebalances a position down more than 6% from cost is sold. Trades
  under 1.5% of equity are skipped so fees do not churn the account, and
  slippage is capped at 150 bps. A crash exit sells everything if the
  universe median 12h return drops below -3% between rebalances.

No network, no lookahead, no secrets: only closes already received are read,
and sizing is capped by the harness caps, cash on hand, and per-symbol weight
room. `vendor/makefun-bars.ts` is the kit SDK, vendored unchanged.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
(Node 22.18+ runs the TypeScript directly). To grade it on the dev window,
download the competition kit and run
`node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=02p3hej7&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
