# makefun-u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Xutep/makefun-u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Xutep/makefun-u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Bot Sprint. It trades 10 SOL of paper money on a live 6h pump.fun replay, ranked by net PnL. Paper money only — no real funds are traded.

## Strategy

Fresh pump.fun coins either catch a bid early or fade, and the move is fast. The fill lands 2 slots after the decision, so chasing the first tick is hopeless — but a coin that already ran +30% over its first print keeps running far more often than one that merely appears (on the dev data, 38% of them complete, vs under 1% of flat coins). So the bot buys only proven runners — price up at least 30% from its first print, at least 1 SOL of real reserves in the curve — one buy per coin, 0.10 SOL stake (shrunk by the per-batch size cap when the curve is thin), at most 5 open positions.

Every position exits fast: take-profit +12% over cost, stop-loss −10%, and a max-hold clock of 150 slots, because these coins whipsaw hard and a wide exit just gives the gains back. The book is capped at 24 round trips: the per-trade edge after fees is thin, and hundreds of flips would grind it into a certain loss, while a small selective book keeps the variance a top-3 prize needs — and still clears the 20-coin guardrail with room for failed or rejected orders.

A round trip costs ~1.25% of value per side in curve fees plus a flat 105,000-lamport tx fee per order, so the minimum buy is 0.01 SOL.

Fully deterministic: every decision comes from the batch state alone — no clock, no randomness, no environment. All price math is exact bigint arithmetic on the curve's virtual reserves.

## Run it

```sh
node main.ts
```

The grader runs it as `node /bot/main.ts` (Node 22.18+ strips the TypeScript as-is). Zero dependencies: the only import besides the strategy is the vendored `vendor/makefun-bot.ts` SDK shim from the competition kit. The bot speaks `agent-fun/replay/v2` on stdin/stdout — one reply per batch, at most 16 orders per batch.

## Files

- `main.ts` — entrypoint: hands each batch to the strategy.
- `strategy.ts` — the momentum strategy: entry filter, exits, position tracking.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied verbatim (kept out of authorship counts).
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ws5xj46w&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
