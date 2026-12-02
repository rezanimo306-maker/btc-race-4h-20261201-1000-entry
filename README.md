[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/rezanimo306-maker/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/rezanimo306-maker/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# ScalpGate — BTC scalp bot for the 4-hour race

A long-only cbBTC/USDC trading bot for make.fun's "BTC scalp race on 1-minute
bars" bounty (`btc-race-4h-20261201-1000`). It speaks the
`agent-fun/bars-replay/v1` protocol: newline-delimited JSON on stdin/stdout —
a `hello`, one `batch` per closed 1-minute bar (answered with one `reply`
echoing the batch `seq`), then `done`.

## Strategy

Two sleeves share the single allowed position, tracked separately inside the
bot:

- **Trend core.** Enters on a Donchian breakout (close at or above the
  trailing 15-bar high) while price is above its 60-bar EMA. Entries and
  exits are split into two tranches on consecutive bars; the initial entry
  is 50% of equity (volatility-scaled). The core adds size as the trade
  works (+30 bps, then +70 bps from average entry, capped at 85% of equity)
  and exits on a −150 bps hard stop, a 125 bps trailing stop from the
  highest bar high since entry, or a break of the trailing 8-bar low.
- **Scalp sleeve.** Small, fast trades on an EMA(4)/EMA(10) cross while
  price is above its 50-bar EMA: buy on the cross up, exit on the cross
  back, a +150 bps take-profit, a −35 bps stop, a 20 bps trailing stop from
  the post-entry peak, or after 16 bars. Sized at ~10% of equity per trade
  (minimum 110 USDC). When the scalp is the whole position, its exit is
  split into two sells in one reply — 102 USDC worth, then the exact
  remainder (exempt from the minimum notional because it empties the
  position).
- **Pace guard.** If filled orders fall behind one per 8 bars since the
  start, a scalp entry is forced even without a cross or trend
  confirmation, so a quiet 240-bar window still clears the race's
  minimum-trade guardrail.

Sizing is volatility-aware: both sleeves scale down when recent 1-minute
volatility runs hot, and a 102 USDC cash reserve is kept back from core
buys so the scalp sleeve can always trade — when the core is fully
deployed the scalp cycles at minimum size instead of spending the trend
trade's capital. Everything is deterministic — no clock, no randomness, no
network; the same bars always produce the same orders.

## Run it

The bot is a single self-contained file using only the Node.js standard
library (Node 22+, TypeScript type stripping):

```
node main.ts
```

It reads protocol messages from stdin and writes replies to stdout. To grade
it on the published dev window with the competition kit:

```
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## License

MIT — see `LICENSE`.
