// Pump.fun 6H paper bot: momentum with stop-loss.
//
// Entry point the grader runs as `node /bot/main.ts`. It hands every
// batch to the strategy in strategy.ts and returns the orders decided
// for that slot. All state lives in the strategy module; the harness
// owns the wire through the vendored SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import { decideOrders, printDiagnostics } from './strategy.ts';

await runBot({
  onBatch(state, batch) {
    return decideOrders(state, batch);
  },
  onDone() {
    printDiagnostics();
  },
});
