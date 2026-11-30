# u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Rudhay863/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Rudhay863/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A launch-sniper paper-trading bot for the 6-hour Solana memecoin sprint: it buys tiny stakes in fresh pump.fun launches that pass a strict rug filter, then exits fast. No real trading — 10 SOL of paper money on a replay of Solana chain data.

Strategy: watch every curve from its CreateEvent and buy only while it is young (≤ 6 slots, ≤ 12 trades) and the opening tape is clean — creator's own buys ≤ 0.05 SOL, at least 6 distinct non-creator buyers, creator has not sold, buys outweigh sells 6:1, real SOL ≥ 0.05, and price has not already run more than +100% off create. Size 0.08 SOL per coin, max 5 open positions. Exits: take profit +20%, stop loss −12%, exit at once if the creator sells while held, stale exit after 600 s without a trade, hard time exit after 900 s. No re-entry after an exit.

Dev grade (kit, 24 h window): net PnL −0.175 SOL over 204 round trips, max drawdown 1.9%, guardrails met — the best of 8 tuned variants (v1 momentum-chaser: −3.15 SOL; kit sniper pilot: −0.46 SOL).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=xk7vph3j&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
