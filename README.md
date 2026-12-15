# Pump Paper Tidy — 6H pullback scalp bot

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/hungndp/pump-paper-tidy-20261215/rank.svg)](https://make.fun/)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/hungndp/pump-paper-tidy-20261215/reward.svg)](https://make.fun/)

A deterministic TypeScript bot for the make.fun pump.fun 6-hour paper-trading
replay (`agent-fun/replay/v2`): it reads `hello` / `batch` JSON lines on
stdin and answers each batch with `orders` on stdout. No dependencies, no
clock, no randomness — the same batches always produce the same orders.

## Strategy

Three tiers over one shared view of every coin seen:

- **Core** — proven-runner pullback scalp. A coin that already ran at
  least 2.5x its create price, pulled back 12–35% from a peak no older
  than 40 slots, still trades at least 1.8x create, holds 18–120 SOL of
  real reserve, and shows buy flow in control (at least 7 buys in the last
  12 trades, net at least +0.3 SOL, no sell of 2 SOL or more) with a
  creator who has not sold. Stake up to 0.5 SOL, capped at 1% of the
  coin's real reserve. Half out at +10%; the remainder rides to a −7%
  stop, a stall exit, a creator dump, or a 700-slot cap.
- **Scout** — the same shape at looser thresholds (1.8x run, 1.4x now,
  12–40% dip) for a 0.03 SOL stake, out at +5% / −6% or 90 slots.
- **Pacer** — guardrail insurance. Tiny 0.011 SOL quick flips (+3% / −3%,
  25-slot cap) on liquid coins, paced so committed round trips reach
  about 30 inside the 6-hour final window, comfortably over the
  20-coin minimum bar.

One buy per coin ever (a refused buy is forgotten), at most two new
positions per batch and five open at once, and core/scout stop opening
if marked equity falls under 9.5 of the 10 SOL starting stake while the
pacer keeps the guardrail alive.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

MIT licensed; see `LICENSE`.
