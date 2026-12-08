// Momentum paper-trading strategy for the pump.fun 6h replay.
//
// hello: each batch of orders is decided per slot, from the reserves the
// harness reports for that slot. The bot is fully deterministic: every
// decision comes from the batch state alone (no clock, no randomness, no
// environment). It is executed twice by the grader and the two action logs
// must match, so all arithmetic below is exact bigint math.
//
// Idea: fresh pump.fun coins either catch a bid early or fade, and the
// move is fast. The fill lands 2 slots after the decision, so chasing
// the first tick is hopeless — but a coin that already ran +30% over its
// first print keeps running far more often than one that merely appears
// (on the dev data, 38% of them complete, vs under 1% of flat coins).
// So the bot buys only proven runners, one buy per coin, and exits fast
// with a tight take-profit (+12%), a stop-loss (-10%) and a short
// max-hold clock (150 slots), because these coins whipsaw hard and a
// wide exit just gives the gains back. The book is capped at 24 round
// trips: the per-trade edge after fees is thin, and hundreds of flips
// would grind it into a certain loss, while a small selective book
// keeps the variance a top-3 prize needs — and still clears the
// 20-coin guardrail with room for failed or rejected orders.
//
// Fees make small trades pointless: a round trip costs ~1.25% of value per
// side in curve fees plus a flat 105,000-lamport tx fee per order, so the
// minimum buy is 0.01 SOL and the take-profit is set above the
// round-trip cost. With hundreds of fresh coins in a 6h window there is
// no need to re-enter the same mint.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type Pubkey,
  type SellInput,
} from './vendor/makefun-bot.ts';

// Entry: only coins that already ran. The dev data says a coin that
// reaches +30% over its first print keeps running far more often than
// one that merely appears (38% of them complete, vs under 1% of flat
// coins), and buying at birth mostly buys noise that bleeds out. The
// fill lands 2 slots after the decision, so the entry bar is set where
// the move is already proven, not where it might start.
//
// The book is deliberately small: at most MAX_TRADES round trips. On the
// dev sample every rule's per-trade edge after fees is slightly
// negative, and hundreds of flips would grind that edge into a certain
// loss; a small book of the most selective setups keeps the variance
// that a top-3 prize needs, while still clearing the 20-coin guardrail
// with room for failed or rejected orders.

/** Entry: price must be up at least this much from its first print. */
const ENTRY_MIN_GAIN_BPS = 3000; // +30%
/** Entry: at least this much real SOL must sit in the curve. */
const ENTRY_MIN_REAL_SOL = LAMPORTS_PER_SOL; // 1 SOL
/** Target stake per coin (shrunk by the per-batch size cap). */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.10 SOL
/** Smallest buy worth the flat tx fee. Also the guardrail's round-trip floor. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
/** Reject a fill worse than the decision-time price by more than this. */
const MAX_SLIPPAGE_BPS = 1000; // 10% (entries: fast movers)
/** Exits must actually execute while the price is moving: looser. */
const MAX_EXIT_SLIPPAGE_BPS = 2000; // 20% (exits)

/** Entry: only coins first seen this recently (slots). */
const ENTRY_MAX_AGE_SLOTS = 1200;
/** Book cap: stop entering after this many buy fills. */
const MAX_TRADES = 24;

/** Exit: bank the win once the mark is this far above cost. */
const TAKE_PROFIT_BPS = 1200; // +12% over cost
/** Exit: cut the loss once the mark is this far below cost. */
const STOP_LOSS_BPS = 1000; // -10% under cost
/** Exit: give up on a flat position after this many slots held. */
const MAX_HOLD_SLOTS = 150;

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
/** Decision-time price (virtual SOL per token) recorded under the order's client_id. */
const decisionPrice = new Map<string, { num: bigint; den: bigint }>();
const reasonStats = new Map<string, { n: number; pnl: bigint; wins: number }>();
const rejectStats = new Map<string, number>();
/** Fill-vs-decision price slippage buckets, in percent. */
const buySlip = new Map<string, number>();
const sellSlip = new Map<string, number>();
let diagFills = 0;
let diagBuys = 0;
let diagSells = 0;

function slipBucket(ratio: number): string {
  // ratio = fill price / decision price; >1 means the fill was worse for a buy.
  const pct = (ratio - 1) * 100;
  if (pct < -5) return '<-5%';
  if (pct < 0) return '-5..0%';
  if (pct < 5) return '0..+5%';
  if (pct < 10) return '+5..+10%';
  if (pct < 20) return '+10..+20%';
  return '>+20%';
}

/** Record a decision-time price for an order id (call before pushing it). */
export function noteDecision(clientId: string, mint: Pubkey, state: BotState): void {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return;
  decisionPrice.set(clientId, { num: curve.virtual_quote_reserves, den: curve.virtual_token_reserves });
}

/** Fold fills into the diagnostics counters. Call once per batch. */
export function noteFills(batch: Batch): void {
  for (const f of batch.fills) {
    diagFills += 1;
    if (f.status === 'rejected') {
      rejectStats.set(f.reason ?? '?', (rejectStats.get(f.reason ?? '?') ?? 0) + 1);
      continue;
    }
    if (f.status !== 'filled') continue;
    const dec = decisionPrice.get(f.client_id);
    if (f.side === 'buy') {
      diagBuys += 1;
      buyFills.set(f.mint, { cost: BigInt(f.quote_lamports), tokens: BigInt(f.token_amount) });
      if (dec !== undefined && BigInt(f.token_amount) > 0n) {
        const fillPrice = Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount));
        const decPrice = Number(dec.num) / Number(dec.den);
        const b = slipBucket(fillPrice / decPrice);
        buySlip.set(b, (buySlip.get(b) ?? 0) + 1);
      }
    } else {
      diagSells += 1;
      const buy = buyFills.get(f.mint);
      const reason = sellReason.get(f.client_id) ?? '?';
      let pnl = 0n;
      if (buy !== undefined && buy.tokens > 0n) {
        const sold = BigInt(f.token_amount);
        pnl = BigInt(f.quote_lamports) - (buy.cost * sold) / buy.tokens;
      }
      if (dec !== undefined && BigInt(f.token_amount) > 0n) {
        const fillPrice = Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount));
        const decPrice = Number(dec.num) / Number(dec.den);
        const b = slipBucket(fillPrice / decPrice);
        sellSlip.set(b, (sellSlip.get(b) ?? 0) + 1);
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
  const slipLine = (name: string, m: Map<string, number>): void => {
    const order = ['<-5%', '-5..0%', '0..+5%', '+5..+10%', '+10..+20%', '>+20%'];
    lines.push(`${name} fill-vs-decision: ${order.map((k) => `${k}=${m.get(k) ?? 0}`).join(' ')}`);
  };
  slipLine('buy', buySlip);
  slipLine('sell', sellSlip);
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
    const takeProfit = up >= TAKE_PROFIT_BPS;
    const stopLoss = up <= -STOP_LOSS_BPS;
    const stale = heldSlots >= MAX_HOLD_SLOTS;
    if (takeProfit || stopLoss || stale) {
      if (free < txFee) continue; // keep enough cash for the exit's tx fee
      const reason = takeProfit ? 'take-profit' : stopLoss ? 'stop-loss' : 'stale';
      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: MAX_EXIT_SLIPPAGE_BPS,
      };
      const id = state.clientId();
      sellReason.set(id, reason);
      noteDecision(id, mint, state);
      if (push({ ...sell, client_id: id })) free -= txFee;
    }
  }

  // ---- entries: only coins that already ran +30%, one buy per coin,
  // and only until the book cap is reached (fills + buys in flight).
  let slots = caps.max_open_positions - state.committedPositionCount();
  const pendingBuy = new Set<Pubkey>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
  const bookFull = diagBuys + pendingBuy.size >= MAX_TRADES;
  for (const e of batch.events) {
    if (slots <= 0) break;
    if (bookFull) break;
    if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
    const mint = e.mint;
    if (pendingBuy.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const t = trackFor(state, mint, batch.slot);
    if (t.stage !== 0) continue;
    if (batch.slot - t.firstSlot > ENTRY_MAX_AGE_SLOTS) continue;
    if (curve.real_quote_reserves < ENTRY_MIN_REAL_SOL) continue;
    if (gainBps(t, state, mint) < ENTRY_MIN_GAIN_BPS) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (free < amount + txFee) continue;
    const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
    const buyId = state.clientId();
    noteDecision(buyId, mint, state);
    if (!push({ ...buy, client_id: buyId })) break;
    t.stage = 1;
    pendingBuy.add(mint);
    free -= amount + txFee;
    slots -= 1;
  }

  return orders;
}
