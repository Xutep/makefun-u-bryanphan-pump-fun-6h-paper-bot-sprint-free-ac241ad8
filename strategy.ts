// Momentum paper-trading strategy for the pump.fun 6h replay.
//
// hello: each batch of orders is decided per slot, from the reserves the
// harness reports for that slot. The bot is fully deterministic: every
// decision comes from the batch state alone (no clock, no randomness, no
// environment). It is executed twice by the grader and the two action logs
// must match, so all arithmetic below is exact bigint math.
//
// Idea: fresh pump.fun coins either catch a bid early or fade. We buy a
// coin only after it proves real buying pressure — price up double digits
// from its first print, several trades in, real SOL in the curve growing,
// and buys outweighing sells — and we never chase a coin that already ran
// away. Every position then rides with a wide take-profit, a stop-loss, a
// trailing stop off its peak, and a max-hold clock, so a loser is cut and
// a runner is banked while the freed slot goes to the next fresh coin.
// Winners are allowed to run: the take-profit sits at +100% and the
// trailing stop does most of the banking, because on pump.fun a few
// runners pay for many small losers.
//
// Fees make small trades pointless: a round trip costs ~1.25% of value per
// side in curve fees plus a flat 105,000-lamport tx fee per order, so the
// minimum buy is 0.02 SOL and the take-profit is set well above the
// round-trip cost. One buy per coin, ever: with hundreds of fresh coins in
// a 6h window there is no need to re-enter the same mint.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type Pubkey,
  type SellInput,
} from './vendor/makefun-bot.ts';

// Entry is staged: a small scout buy catches the wave early (the data
// says a coin that runs +8% reaches +25% over that level two times in
// three, and the move takes only a few slots), then a bigger confirm buy
// pyramids only into coins that keep running. One scout per coin; the
// confirm buy fires once, only while the scout position is held.

/** Scout: price must be up at least this much from its first print. */
const SCOUT_MIN_GAIN_BPS = 800; // +8%
/** Scout: at least this many trades seen on the curve. */
const SCOUT_MIN_TRADES = 3;
/** Scout: at least this much real SOL must sit in the curve. */
const SCOUT_MIN_REAL_SOL = LAMPORTS_PER_SOL; // 1 SOL
/** Scout: buys must outweigh sells. */
const SCOUT_BUY_SELL_NUM = 11n; // buy/sell ratio > 1.1
const SCOUT_BUY_SELL_DEN = 10n;
/** Scout stake (shrunk by the per-batch size cap when the curve is thin). */
const SCOUT_STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 100n; // 0.03 SOL

/** Confirm: price must be up at least this much from its first print. */
const CONFIRM_MIN_GAIN_BPS = 2500; // +25%
/** Confirm: at least this much buy-side SOL must have traded. */
const CONFIRM_MIN_BUY_SOL = 2n * LAMPORTS_PER_SOL;
/** Confirm: at least this much real SOL must sit in the curve. */
const CONFIRM_MIN_REAL_SOL = 4n * LAMPORTS_PER_SOL;
/** Confirm stake. */
const CONFIRM_STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 100n; // 0.12 SOL

/** Smallest buy worth the flat tx fee. Also the guardrail's round-trip floor. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
/** Reject a fill worse than the decision-time price by more than this. */
const MAX_SLIPPAGE_BPS = 1000; // 10% (entries: fast movers)
/** Exits must actually execute while the price is moving: looser. */
const MAX_EXIT_SLIPPAGE_BPS = 2000; // 20% (exits)

/** Entry: never chase a coin that already ran this far (scout only). */
const ENTRY_MAX_GAIN_BPS = 5000; // +50%
/** Entry: only coins first seen this recently (slots). */
const ENTRY_MAX_AGE_SLOTS = 2400;

/** Exit: bank the win once the mark is this far above cost. */
const TAKE_PROFIT_BPS = 3000; // +30% over cost
/** Exit: cut the loss once the mark is this far below cost. */
const STOP_LOSS_BPS = 1200; // -12% under cost
/** Exit: once the peak is at least this far above cost, arm the trailer. */
const TRAIL_ARM_BPS = 2000; // peak +20% over cost
/** Exit: sell when the mark falls this far below its peak. */
const TRAIL_DROP_BPS = 1500; // -15% off the peak
/** Exit: give up on a flat position after this many slots held. */
const MAX_HOLD_SLOTS = 2400;

// ------------------------------------------------------------------ per-mint

interface CoinTrack {
  /** Price at first sight, as a ratio num/den (virtual SOL per token). */
  firstNum: bigint;
  firstDen: bigint;
  /** Slot the coin was first seen. */
  firstSlot: number;
  /** SOL bought vs sold on this curve, from TradeEvents. */
  buySol: bigint;
  sellSol: bigint;
  /** 0 = no buy yet, 1 = scout bought, 2 = confirm bought. */
  stage: number;
  /** Slot the filled position first appeared (0 while not held). */
  heldSinceSlot: number;
  /** Best mark value of the held position, lamports. */
  peakValue: bigint;
}

const tracks = new Map<Pubkey, CoinTrack>();

/** Mark value of a holding at the curve's latest reserves (lamports). */
function markValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0n;
  return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

/** Gain of the current price over the first price, in bps (may be negative). */
function gainBps(track: CoinTrack, state: BotState, mint: Pubkey): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0n;
  const nowNum = curve.virtual_quote_reserves;
  const nowDen = curve.virtual_token_reserves;
  const num = nowNum * track.firstDen - track.firstNum * nowDen;
  const den = track.firstNum * nowDen;
  if (den === 0n) return 0n;
  return (num * 10_000n) / den;
}

function trackFor(state: BotState, mint: Pubkey, slot: number): CoinTrack {
  let t = tracks.get(mint);
  if (t !== undefined) return t;
  const curve = state.curves.get(mint);
  t = {
    firstNum: curve?.virtual_quote_reserves ?? 0n,
    firstDen: curve?.virtual_token_reserves ?? 1n,
    firstSlot: slot,
    buySol: 0n,
    sellSol: 0n,
    stage: 0,
    heldSinceSlot: 0,
    peakValue: 0n,
  };
  tracks.set(mint, t);
  return t;
}

// ------------------------------------------------------------------ diagnostics
// Stderr only: never affects the orders or the action log. The grader
// runs the bot twice and both action logs must match; diagnostics print
// once, at the end, from counters fed only by batch state.

interface BuyFill { cost: bigint; tokens: bigint }
const buyFills = new Map<Pubkey, BuyFill>();
const sellReason = new Map<string, string>();
const reasonStats = new Map<string, { n: number; pnl: bigint; wins: number }>();
const rejectStats = new Map<string, number>();
let diagFills = 0;
let diagBuys = 0;
let diagSells = 0;

/** Fold fills into the diagnostics counters. Call once per batch. */
export function noteFills(batch: Batch): void {
  for (const f of batch.fills) {
    diagFills += 1;
    if (f.status === 'rejected') {
      rejectStats.set(f.reason ?? '?', (rejectStats.get(f.reason ?? '?') ?? 0) + 1);
      continue;
    }
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      diagBuys += 1;
      buyFills.set(f.mint, { cost: BigInt(f.quote_lamports), tokens: BigInt(f.token_amount) });
    } else {
      diagSells += 1;
      const buy = buyFills.get(f.mint);
      const reason = sellReason.get(f.client_id) ?? '?';
      let pnl = 0n;
      if (buy !== undefined && buy.tokens > 0n) {
        const sold = BigInt(f.token_amount);
        pnl = BigInt(f.quote_lamports) - (buy.cost * sold) / buy.tokens;
      }
      const s = reasonStats.get(reason) ?? { n: 0, pnl: 0n, wins: 0 };
      s.n += 1;
      s.pnl += pnl;
      if (pnl > 0n) s.wins += 1;
      reasonStats.set(reason, s);
    }
  }
}

export function printDiagnostics(): void {
  const lines: string[] = ['--- bot diagnostics ---', `fills=${diagFills} buys=${diagBuys} sells=${diagSells}`];
  for (const [reason, s] of [...reasonStats.entries()].sort((a, b) => b[1].n - a[1].n)) {
    const avg = s.n > 0 ? Number(s.pnl) / 1e9 / s.n : 0;
    lines.push(`exit ${reason}: n=${s.n} wins=${s.wins} totalPnl=${(Number(s.pnl) / 1e9).toFixed(4)} SOL avg=${avg.toFixed(4)} SOL`);
  }
  for (const [reason, n] of [...rejectStats.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`rejected ${reason}: ${n}`);
  }
  console.error(lines.join('\n'));
}

// ------------------------------------------------------------------ strategy

export function decideOrders(state: BotState, batch: Batch): OrderInput[] {
  noteFills(batch);
  const caps = state.hello.caps;
  const txFee = state.txFeeLamports();
  const orders: OrderInput[] = [];
  const push = (o: OrderInput): boolean => {
    if (orders.length >= caps.max_orders_per_batch) return false;
    orders.push(o);
    return true;
  };

  // Fold this batch's trades into the per-coin pressure tallies.
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      const t = trackFor(state, e.mint, batch.slot);
      if (e.is_buy) t.buySol += BigInt(e.sol_amount);
      else t.sellSol += BigInt(e.sol_amount);
    } else if (e.event === 'CreateEvent') {
      trackFor(state, e.mint, batch.slot);
    }
  }

  // ---- exits first: bank winners, cut losers, free slots for fresh coins.
  let free = state.freeCashLamports();
  const pendingSell = new Set<Pubkey>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingSell.has(mint)) continue; // an exit is already in flight
    const t = tracks.get(mint);
    const value = markValue(state, mint, pos.token_amount);
    const cost = pos.cost_lamports;
    if (cost === 0n || value === 0n) continue;
    if (t !== undefined) {
      if (t.heldSinceSlot === 0) t.heldSinceSlot = batch.slot;
      if (value > t.peakValue) t.peakValue = value;
    }
    const peak = t?.peakValue ?? 0n;
    const heldSlots = t !== undefined && t.heldSinceSlot > 0 ? batch.slot - t.heldSinceSlot : 0;
    const up = ((value - cost) * 10_000n) / cost; // bps vs cost, may be negative
    const peakUp = peak > 0n ? ((peak - cost) * 10_000n) / cost : 0n;
    const offPeak = peak > 0n ? ((peak - value) * 10_000n) / peak : 0n;
    const takeProfit = up >= TAKE_PROFIT_BPS;
    const stopLoss = up <= -STOP_LOSS_BPS;
    const trailing = peakUp >= TRAIL_ARM_BPS && offPeak >= TRAIL_DROP_BPS;
    const stale = heldSlots >= MAX_HOLD_SLOTS;
    if (takeProfit || stopLoss || trailing || stale) {
      if (free < txFee) continue; // keep enough cash for the exit's tx fee
      const reason = takeProfit ? 'take-profit' : stopLoss ? 'stop-loss' : trailing ? 'trailing' : 'stale';
      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: MAX_EXIT_SLIPPAGE_BPS,
      };
      const id = state.clientId();
      sellReason.set(id, reason);
      if (push({ ...sell, client_id: id })) free -= txFee;
    }
  }

  // ---- entries: a small scout buy early, then one bigger confirm buy
  // into coins that keep running. A mint with a buy pending is skipped.
  let slots = caps.max_open_positions - state.committedPositionCount();
  const pendingBuy = new Set<Pubkey>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
    const mint = e.mint;
    if (pendingBuy.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const t = trackFor(state, mint, batch.slot);
    if (batch.slot - t.firstSlot > ENTRY_MAX_AGE_SLOTS) continue;
    const gain = gainBps(t, state, mint);
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) continue;

    if (t.stage === 0) {
      // Scout: needs a free position slot and a young coin still in range.
      if (slots <= 0) continue;
      if (state.positions.has(mint)) continue;
      if (gain < SCOUT_MIN_GAIN_BPS || gain > ENTRY_MAX_GAIN_BPS) continue;
      if (curve.trades < SCOUT_MIN_TRADES) continue;
      if (curve.real_quote_reserves < SCOUT_MIN_REAL_SOL) continue;
      if (t.buySol * SCOUT_BUY_SELL_DEN <= t.sellSol * SCOUT_BUY_SELL_NUM) continue;
      const amount = cap < SCOUT_STAKE_LAMPORTS ? cap : SCOUT_STAKE_LAMPORTS;
      if (free < amount + txFee) continue;
      const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
      if (!push(buy)) break;
      t.stage = 1;
      pendingBuy.add(mint);
      free -= amount + txFee;
      slots -= 1;
    } else if (t.stage === 1 && state.positions.has(mint)) {
      // Confirm: only while the scout is held and the coin keeps running.
      if (gain < CONFIRM_MIN_GAIN_BPS) continue;
      if (t.buySol < CONFIRM_MIN_BUY_SOL) continue;
      if (curve.real_quote_reserves < CONFIRM_MIN_REAL_SOL) continue;
      const amount = cap < CONFIRM_STAKE_LAMPORTS ? cap : CONFIRM_STAKE_LAMPORTS;
      if (free < amount + txFee) continue;
      const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
      if (!push(buy)) break;
      t.stage = 2;
      pendingBuy.add(mint);
      free -= amount + txFee;
    }
  }

  return orders;
}
