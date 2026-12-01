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
  trailing 20-bar high) while price is above its 60-bar EMA. Entries and
  exits are split into two tranches on consecutive bars. The core adds size
  as the trade works (+30 bps, then +70 bps from average entry, capped at
  85% of equity) and exits on a −100 bps hard stop, a 90 bps trailing stop
  from the peak close since entry, or a break of the trailing 10-bar low.
- **Scalp sleeve.** Small, fast trades on an EMA(4)/EMA(10) cross in the
  direction of the 60-bar EMA trend: buy on the cross up, exit on the cross
  back, a +40 bps take-profit, a −35 bps stop, or after 15 bars. Sized at
  ~15% of equity per trade (minimum 100 USDC), so the round-trip cost stays
  low while the bot keeps trading often enough for a scalp race.

Sizing is volatility-aware: both sleeves scale down when recent 1-minute
volatility runs hot. Everything is deterministic — no clock, no randomness,
no network; the same bars always produce the same orders.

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
