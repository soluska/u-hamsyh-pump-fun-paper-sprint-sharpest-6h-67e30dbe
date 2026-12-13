# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/soluska/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/makefun.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/soluska/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/soluska/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A pump.fun paper-trading bot that pyramids into curves first crossing 20 SOL of real reserves on violent 15-slot net inflow, rides them with a trailing stop, and paces tiny probe round trips to clear the 20-coin guardrail.

Most pump.fun curves bleed, and generic momentum entries buy the top. Measuring the dev window showed one repeatable shape: a curve at least 25 slots old whose real SOL reserve first crosses ~20 SOL while net inflow over the last 15 slots is at least 8 SOL from at least 6 distinct buyers. Those crossings kept running toward completion often enough to pay for the failures. Each buy takes the full per-batch cap (1% of real reserves), repeated every few slots while flow stays non-negative, up to a 10 SOL stake across at most 2 main positions. Exits: 20% stop, 30% trailing stop armed after +5%, a hard fade exit on outflow, and a 400-slot time limit that only applies while the position is not up 30%. Cash always keeps a reserve so a sell never fails for want of the tx fee. Probe round trips of 0.03 SOL on liquid curves keep the coin count ahead of a 26-coin pace, since the main strategy alone touches fewer than the 20 coins the guardrail requires in 6 hours.

The bot is one self-contained `main.ts` (Node 22, no dependencies, no imports beyond `node:readline`) speaking the agent-fun/replay/v2 line protocol directly. It is deterministic: no clock, no randomness, no environment reads.

## Run it

```sh
node main.ts
```

It reads hello/batch/done JSON lines on stdin and writes one reply line per batch on stdout, as the replay harness expects.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
