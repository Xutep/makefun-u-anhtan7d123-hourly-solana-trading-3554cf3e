# makefun-u-anhtan7d123-hourly-solana-trading-3554cf3e

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Xutep/makefun-u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Xutep/makefun-u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Cash-default hourly Solana trading bot for the make.fun bars-replay harness.
A market-regime score (index returns, EMA trend, breadth) sets total
exposure from 0% in a downtrend to about 75% in an uptrend; inside that
budget it holds the top three symbols by volatility-adjusted 48-hour
momentum, inverse-volatility sized, re-decided every 8 bars with hourly
exit checks (EMA break, trailing stop, sharp drop) and a cooldown after
each stop. Deterministic, offline, standard library only.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol: hello/batch/done
JSON lines on stdin, one reply line per batch on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
