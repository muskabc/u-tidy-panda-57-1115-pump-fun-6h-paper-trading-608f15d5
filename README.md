# Flowrider — Pump.fun 6H Paper Trading Sprint

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/muskabc/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/muskabc/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the pumpfun-replay/v2 harness. Holding
a typical bonding curve decays fast, so real size only goes where momentum
continuation actually shows up: high-reserve curves (35+ SOL) with strong
short-horizon momentum and buy-dominated flow from many wallets, sized up
across batches against the per-batch buy cap and exited on a tight stop, a
trailing stop, a time stop, or a flow reversal. Small quick flips on decent
setups cover the distinct-mint guardrail. At most five open mints; no clock,
no randomness, no network — the same batches always produce the same orders.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: it reads `hello`,
`batch` and `done` JSON lines and writes exactly one `reply` line per batch.

<sub>Built for the make.fun bounty above.</sub>
