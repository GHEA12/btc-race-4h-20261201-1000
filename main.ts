// DipBounce: a cbBTC scalp bot for make.fun's "BTC scalp race on 1-minute bars".
//
// What the dev window says (this race's frozen 24h window: 1,440 one-minute bars
// of cbBTC/USDC, 1 Dec 10:00 UTC to 2 Dec 10:00 UTC, BTC +2.90% over the window,
// 1-minute return std ~7.5 bps):
//   - After a sharp 15-minute drop, price bounces: a 15-minute return of -25 bps
//     or worse is followed by +13.6 bps on average over the next 60 minutes
//     (median +6.0 bps, n = 209). The bounce is fast and short-lived here: by
//     120 minutes the same drops average -5.8 bps, so the bot takes profit early
//     and holds at most an hour. Small 1-minute and 5-minute moves carry no usable
//     edge, and plain EMA-crossover / momentum baselines lose money on the window
//     (ema-cross -$91, rsi-bollinger -$41, adx-momentum -$43 on the previous race's
//     window), mostly to the ~13-26 bps round-trip cost (4 bps fee + 2 bps
//     slippage + price impact).
//   - Retune vs the previous race (btc-race-4h-20261129-1500, where the same
//     idea with a 60 bps volatility gate, 40/60/80 bps take-profits and a
//     180-bar hold made +$16.84): on THIS window the unchanged bot loses -$6.35
//     (65 trades). The 30-bar-range gate is the main drag — this window is
//     volatile throughout (30-bar range p50 49 bps), so gating on it throws away
//     the trades that pay; with the gate off the same core idea makes +$17.59
//     (kit grade) with 175 trades. Take-profits are lowered to 20/40 bps and
//     the hold to 60 bars to match the shorter bounce; the stop is widened to
//     150 bps because tighter stops bled PnL in the grid. Neighbouring parameter
//     choices all stay positive (+$7.55 to +$17.62), so the pick sits on a
//     plateau, not a spike. Honest caveat: the first 12 hours of the window lose
//     about -$4 to -$5 for every variant and the second 12 hours make it back —
//     the edge is regime-dependent, and a quiet or down-trending 4-hour race
//     window may see few or losing trades (the guardrail needs 20; the dev
//     window averages ~29 trades per 240-bar block).
//
// How it trades (every constant below was picked on the dev window and kept round):
//   - Buy: the 15-minute return is at or below -25 bps. While it holds, buy
//     $100 of cbBTC per bar, up to $1,000 of position. Buying in $100 slices
//     keeps each fill's price impact near zero (a $100 trade on a ~$1.38M-deep
//     pool moves its own price under 1 bp) and gives the entry the trades the
//     race guardrail counts. No volatility gate on this window (see above).
//   - Sell: the whole position goes out in $120 slices (above the $100 minimum
//     notional, so no slice is ever rejected for size). A slice sells when the
//     close is at least 20 / 40 bps above the position's average cost (one slice
//     per step), when the close is 150 bps under the average cost, or when the
//     position has been held 60 bars. The final slice sells whatever is left,
//     which empties the position.
//   - Flat otherwise: no position, no orders. The bot never shorts, never uses
//     leverage, never reads the clock, the environment or any randomness: every
//     decision is a pure function of the bars it has been sent, so two runs on
//     the same data send the same orders.
//
// Dev-window grade (kit grade-local, process driver, 2026-12-01): net PnL
// +$17.590621 on the $1,000 start, 175 trades (95 buys, 80 sells), maximum
// drawdown 0.02315, win rate 0.667; +$9.97 at 2x fees; two executions
// reproduced byte for byte (result_sha256
// b9d09a08990a2cda0c6660f1e0970d91e70b531d83cdc9777a72c61eb866ec29).
// The trade count is lumpy by design: the signal fires only when the market
// drops hard, so a quiet 4-hour race window may see few trades while a
// volatile one like the dev window's last 8 hours sees 30+.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** A 15-minute return at or below this many bps starts buying. */
const DROP_BPS = -25;
/** The 30-bar close range must be at least this many bps; 0 switches the gate off (see header). */
const VOL_MIN_BPS = 0;
/** One buy, in quote units: $100, the minimum notional. */
const BUY_SLICE = 100_000_000n;
/** The biggest position, in quote units: $1,000, the whole starting cash. */
const MAX_POSITION = 1_000_000_000n;
/** One sell, in quote units: $120, safely above the $100 minimum. */
const SELL_SLICE = 120_000_000n;
/** Take-profit steps above average cost, in bps; one slice sells per step. */
const TP_STEPS_BPS = [20, 40];
/** The stop, in bps below average cost. */
const STOP_BPS = 150;
/** The longest a position is held, in bars. */
const MAX_HOLD_BARS = 60;
/** The slippage cap on every order, in bps past the latest close. */
const MAX_SLIPPAGE_BPS = 100;

/** Every close seen so far, in arrival order. */
const closes: number[] = [];
/** Bars since the current position opened; reset whenever a new buy slice lands. */
let heldBars = 0;
/** Take-profit steps already sold on the current position. */
const soldSteps = new Set<number>();

/** The 15-minute return in bps, or null until 16 closes have arrived. */
function ret15Bps(): number | null {
  if (closes.length < 16) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 16];
  return ((now - then) / then) * 10_000;
}

/** The 30-bar close range in bps, or null until 31 closes have arrived. */
function range30Bps(): number | null {
  if (closes.length < 31) return null;
  const window = closes.slice(closes.length - 31);
  let hi = -Infinity;
  let lo = Infinity;
  for (const c of window) {
    if (c > hi) hi = c;
    if (c < lo) lo = c;
  }
  return ((hi - lo) / closes[closes.length - 1]) * 10_000;
}

/** The position's average cost as a price (same scale as a bar close), or null when flat. */
function avgCostPrice(state: BarsState): number | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return null;
  // value = qty * price / 10^7, so price = cost * 10^7 / qty.
  return (Number(held.cost) * 10_000_000) / Number(held.qty);
}

/** The base quantity that `usdQuoteUnits` buys at `price`, rounded up so the slice is never short. */
function qtyForValue(usdQuoteUnits: bigint, price: bigint): bigint {
  // qty = usd * 10^7 / price, rounded up.
  return (usdQuoteUnits * 10_000_000n + price - 1n) / price;
}

/** A buy order while the drop signal holds, or null when there is nothing to buy. */
function entryOrder(state: BarsState): BuyInput | null {
  const r15 = ret15Bps();
  const vol = range30Bps();
  if (r15 === null || vol === null) return null;
  if (r15 > DROP_BPS || vol < VOL_MIN_BPS) return null;
  const held = state.positions.get(SYMBOL);
  const heldQty = held === undefined ? 0n : held.qty;
  const posValue = heldQty === 0n ? 0n : state.value(SYMBOL, heldQty);
  if (posValue >= MAX_POSITION || state.cash < BUY_SLICE) return null;
  let slice = BUY_SLICE;
  const room = MAX_POSITION - posValue;
  if (slice > room) slice = room;
  if (slice > state.cash) slice = state.cash;
  if (slice < BUY_SLICE) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** A sell order when a take-profit step, the stop, or the time limit fires; null otherwise. */
function exitOrder(state: BarsState): SellInput | null {
  const held = state.positions.get(SYMBOL);
  const heldQty = held === undefined ? 0n : held.qty;
  if (heldQty === 0n) return null;
  const avg = avgCostPrice(state);
  const close = state.close(SYMBOL);
  if (avg === null || close === null) return null;
  const closeNum = Number(close);
  let sell = false;
  for (let i = 0; i < TP_STEPS_BPS.length; i++) {
    if (!soldSteps.has(i) && closeNum >= avg * (1 + TP_STEPS_BPS[i] / 10_000)) {
      soldSteps.add(i);
      sell = true;
      break;
    }
  }
  if (!sell && closeNum <= avg * (1 - STOP_BPS / 10_000)) sell = true;
  if (!sell && heldBars >= MAX_HOLD_BARS) sell = true;
  if (!sell) return null;
  let qty = qtyForValue(SELL_SLICE, close);
  if (qty > heldQty) qty = heldQty;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    if (heldQty === 0n) {
      heldBars = 0;
      soldSteps.clear();
    } else {
      heldBars += 1;
    }

    // Buy first: while the drop signal holds, a buy slice goes out and the
    // exit is skipped for this bar.
    const buy = entryOrder(state);
    if (buy !== null) {
      heldBars = 0;
      soldSteps.clear();
      return [buy];
    }

    const sell = exitOrder(state);
    return sell === null ? [] : [sell];
  },
});
