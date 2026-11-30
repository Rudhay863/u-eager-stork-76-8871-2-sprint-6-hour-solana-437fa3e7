// Launch sniper — 6-hour Solana memecoin paper-trading bot.
//
// Strategy (original design, written fresh in this session): buy tiny
// stakes in fresh pump.fun launches that pass a strict rug filter, then
// exit fast. The dev data shows momentum-chasing buys the top (v1:
// -3.15 SOL) and the kit's own pilots all lose on this window, so this
// bot optimises for survival: small size, many coins, quick exits, and
// a hard rule to leave the moment the creator sells.
//
//   * Watch every curve from its CreateEvent. While it is young
//     (<= 6 slots old, <= 12 trades) evaluate the opening tape:
//       - creator's own buys <= 0.05 SOL (a big creator buy is a dump setup)
//       - at least 6 distinct non-creator buyers, at most 8 (a launch
//         bundled by many wallets is a cluster waiting to dump)
//       - the creator has not sold anything yet
//       - buys outweigh sells 6:1 in the early tape (real demand, not churn)
//       - real SOL in the curve >= 0.05 SOL (some real money is in)
//       - price has not already run more than +100% off its create price
//   * Size is 0.08 SOL per coin, capped at 1% of the curve's real SOL
//     reserve (the harness cap) and floored at 0.01 SOL (the guardrail's
//     round-trip minimum). At most 5 open positions.
//   * Exits, first trigger wins: take profit at +20% over cost, stop
//     loss at -12% under cost, exit at once if the creator sells while
//     held, exit if the coin goes stale (no trade for 600s), or a hard
//     time exit after 900 seconds held. No re-entry after an exit:
//     a coin that already had its launch moment is not a fresh launch.
//   * Guardrail pacing: the run needs >= 20 coins with >= 0.01 SOL
//     round trips. If fills lag behind coins seen (fewer than 1 fill
//     per 3 coins seen once 300+ coins have appeared), buy tiny 0.01
//     SOL probe round trips on the most liquid fresh curve and sell as
//     soon as the buy lands, until back on pace.
//
// Dev grades (kit grade-local, 24 h dev window, driver process):
//   v1 momentum-chaser (entry +30% over 5th-trade ref, TP +40% / SL -20%):
//     -3.15 SOL, 223 round trips, DD 36.7%.
//   v2 launch sniper, 8 tuned variants (exits TP/SL, trailing, entry
//     filters): best is this one — net PnL -0.175 SOL over 204 round
//     trips, win rate 13.7%, max drawdown 1.9%, guardrails met.
//     Stress (20 rebuilt copies): median -0.19, p10 -0.33, p90 -0.04 SOL;
//     18 of 20 copies lost money, 2 positive (best +0.11). Small, bounded
//     losses; the final 6 h window is new data, so this is a lottery
//     ticket with the downside capped, not a guaranteed profit.
//   Kit pilots on the same window, for comparison: sniper -0.46 SOL,
//     reversion -4.07 SOL, momentum -9.49 SOL, hold-cash 0.00 SOL
//     (guardrails not met), equal-weight -0.02 SOL (guardrails not met).
//
// Everything is deterministic: decisions use only the replayed events
// (slots, timestamps and reserves that the harness delivers). No clock,
// no randomness, no network, no environment reads.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning

/** SOL spent per entry (before curve fees). */
const SIZE_LAMPORTS = 80_000_000n; // 0.08 SOL
/** Smallest buy worth placing (guardrail round-trip minimum). */
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL
/** Entry window: slots since CreateEvent. */
const MAX_ENTRY_AGE_SLOTS = 6;
/** Entry window: trades seen on the coin. */
const MAX_ENTRY_TRADES = 12;
/** Minimum trades seen before an entry is judged. */
const MIN_ENTRY_TRADES = 3;
/** Creator's own buys at most this much (dump-setup filter). */
const MAX_DEV_BUY_LAMPORTS = 50_000_000n; // 0.05 SOL
/** Distinct non-creator buyers: at least this many. */
const MIN_BUYERS = 6;
/** Distinct non-creator buyers: at most this many (bundle filter). */
const MAX_BUYERS = 8;
/** Real SOL in the curve at decision time, at least this much. */
const MIN_REAL_SOL_LAMPORTS = 50_000_000n; // 0.05 SOL
/** Price now over create price, at most this (bps over 10000). */
const MAX_RUNUP_BPS = 10000; // +100%
/** Take profit at cost * (1 + TP_BPS / 10000). */
const TP_BPS = 2000; // +20%
/** Stop loss at cost * (1 - SL_BPS / 10000). */
const SL_BPS = 1200; // -12%
/** Hard time exit, seconds held (event timestamps, deterministic). */
const MAX_HOLD_SEC = 900;
/** Exit if no trade has hit the coin for this many seconds. */
const STALE_SEC = 600;
/** Slippage allowance on buys. */
const BUY_SLIPPAGE_BPS = 500;
/** Slippage allowance on sells (always wide: exits must land). */
const SELL_SLIPPAGE_BPS = 10000;
/** Probe size for guardrail pacing. */
const PROBE_LAMPORTS = 10_000_000n; // 0.01 SOL
/** Start probing once this many coins have been seen. */
const PROBE_AFTER_COINS = 300;
/** Probe while fills are below coins seen / PROBE_RATIO. */
const PROBE_RATIO = 3;

// ------------------------------------------------------------------ helpers

/** A price as an exact rational quote/token (both bigint lamports/token). */
interface Price {
  q: bigint;
  t: bigint;
}

/** priceA >= priceB * num / den  (exact bigint cross-multiplication). */
function gteScaled(a: Price, b: Price, num: bigint, den: bigint): boolean {
  return a.q * b.t * den >= b.q * a.t * num;
}

/** Current value of `tokens` at `price`, in lamports (floored). */
function valueOf(tokens: bigint, price: Price): bigint {
  if (price.t === 0n) return 0n;
  return (tokens * price.q) / price.t;
}

// ------------------------------------------------------------------ per-mint state

interface Coin {
  createSlot: number;
  creator: string;
  createPrice: Price | null;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<string>;
  bought: bigint;
  sold: bigint;
  lastTradeTs: number;
  done: boolean;
}

interface Held {
  entryTs: number;
  cost: bigint;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
/** Mints whose open position is a guardrail probe (sell as soon as it lands). */
const probeMints = new Set<string>();
let nowTs = 0;
let fills = 0;
let coinsSeen = 0;
let probeSeq = 0;

function coinOf(mint: string): Coin | undefined {
  return coins.get(mint);
}

function priceOf(state: BotState, mint: string): Price | null {
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  if (c.virtual_quote_reserves <= 0n || c.virtual_token_reserves <= 0n) return null;
  return { q: c.virtual_quote_reserves, t: c.virtual_token_reserves };
}

// ------------------------------------------------------------------ the bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Fold this batch's events in: launches, tape, creator behaviour.
    for (const e of batch.events) {
      const ts = Number(BigInt(e.timestamp));
      if (ts > nowTs) nowTs = ts;
      if (e.event === "CreateEvent") {
        if (!coins.has(e.mint)) {
          coinsSeen += 1;
          coins.set(e.mint, {
            createSlot: e.slot,
            creator: e.creator,
            createPrice: {
              q: BigInt(e.virtual_quote_reserves),
              t: BigInt(e.virtual_token_reserves),
            },
            devBuy: 0n,
            devSold: false,
            trades: 0,
            buyers: new Set<string>(),
            bought: 0n,
            sold: 0n,
            lastTradeTs: ts,
            done: false,
          });
        }
      } else if (e.event === "TradeEvent") {
        let c = coins.get(e.mint);
        if (c === undefined) {
          coinsSeen += 1;
          c = {
            createSlot: e.slot,
            creator: e.creator,
            createPrice: null,
            devBuy: 0n,
            devSold: false,
            trades: 0,
            buyers: new Set<string>(),
            bought: 0n,
            sold: 0n,
            lastTradeTs: ts,
            done: false,
          };
          coins.set(e.mint, c);
        }
        c.trades += 1;
        c.lastTradeTs = ts;
        const sol = BigInt(e.sol_amount);
        if (e.user === c.creator) {
          if (e.is_buy) c.devBuy += sol;
          else c.devSold = true;
        } else if (e.is_buy) {
          c.buyers.add(e.user);
          c.bought += sol;
        } else {
          c.sold += sol;
        }
        // A creator sell while held is an exit signal (handled in step 3
        // via the coin record; the position's own exit check reads it).
      } else if (e.event === "CompleteEvent") {
        const c = coins.get(e.mint);
        if (c !== undefined) c.done = true;
      }
    }

    // 2. Fold this batch's fills in: record entries, forget closed positions.
    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      fills += 1;
      if (f.side === "buy") {
        const cost = BigInt(f.quote_lamports);
        held.set(f.mint, { entryTs: nowTs, cost });
        if (f.client_id.startsWith("probe")) probeMints.add(f.mint);
      } else {
        held.delete(f.mint);
        probeMints.delete(f.mint);
        const c = coins.get(f.mint);
        if (c !== undefined && !f.client_id.startsWith("probe")) {
          // A normal exit retires the coin: no re-entry on old launches.
          // (A probe exit leaves the coin eligible: it was never a real entry.)
          c.done = true;
        }
      }
    }

    const orders: OrderInput[] = [];
    const maxPositions = state.hello.caps.max_open_positions;
    const txFee = state.txFeeLamports();

    // 3. Exits first: free slots and cash before considering new entries.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (h === undefined || curve === undefined || curve.complete) continue;
      const price = priceOf(state, mint);
      if (price === null) continue;
      const value = valueOf(BigInt(pos.token_amount), price);
      const cost = h.cost > 0n ? h.cost : 1n;
      const hitTp = value * 10000n >= cost * BigInt(10000 + TP_BPS);
      const hitSl = value * 10000n <= cost * BigInt(10000 - SL_BPS);
      const timedOut = nowTs - h.entryTs >= MAX_HOLD_SEC;
      const stale = nowTs - (coinOf(mint)?.lastTradeTs ?? nowTs) >= STALE_SEC;
      const creatorDumped = coinOf(mint)?.devSold === true;
      if (hitTp || hitSl || timedOut || stale || creatorDumped) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // 4. Entries: fresh launches whose opening tape passes the rug filter.
    const selling = new Set<string>();
    for (const o of orders) if (o.side === "sell") selling.add(o.mint);
    let openAfterSells = state.committedPositionCount();
    for (const m of selling) if (state.positions.has(m)) openAfterSells -= 1;
    if (openAfterSells < maxPositions) {
      for (const [mint, curve] of state.curves) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (openAfterSells + countBuys(orders) >= maxPositions) break;
        if (curve.complete) continue;
        if (state.positions.has(mint)) continue;
        if (hasPendingBuy(state, mint)) continue;
        const c = coins.get(mint);
        if (c === undefined || c.done) continue;
        if (state.slot - c.createSlot > MAX_ENTRY_AGE_SLOTS) continue;
        if (c.trades < MIN_ENTRY_TRADES || c.trades > MAX_ENTRY_TRADES) continue;
        if (c.devBuy > MAX_DEV_BUY_LAMPORTS) continue;
        if (c.devSold) continue;
        if (c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) continue;
        if (c.bought < c.sold * 6n) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL_LAMPORTS) continue;
        const price = priceOf(state, mint);
        if (price === null) continue;
        if (c.createPrice !== null) {
          // Skip a coin that already ran more than +100% off its create
          // price: the launch pop is over, buying now is chasing the top.
          if (gteScaled(price, c.createPrice, BigInt(10000 + MAX_RUNUP_BPS), 10000n)) continue;
        }
        let size = SIZE_LAMPORTS;
        const cap = state.maxBuyLamports(mint);
        if (cap < size) size = cap;
        if (size < MIN_BUY_LAMPORTS) continue;
        if (state.freeCashLamports() - spentOnBuys(orders) < size + txFee) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    // 5. Guardrail pacing: tiny probe round trips if fills lag coins seen.
    if (
      coinsSeen >= PROBE_AFTER_COINS &&
      fills < Math.floor(coinsSeen / PROBE_RATIO) &&
      orders.length + 2 <= state.hello.caps.max_orders_per_batch
    ) {
      const probe = pickProbeTarget(state, orders);
      if (probe !== null) {
        let size = PROBE_LAMPORTS;
        const cap = state.maxBuyLamports(probe);
        if (cap < size) size = cap;
        if (size >= MIN_BUY_LAMPORTS && state.freeCashLamports() - spentOnBuys(orders) >= size + txFee) {
          probeSeq += 1;
          orders.push({
            side: "buy",
            mint: probe,
            quote_lamports: size,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
            client_id: `probe${probeSeq}`,
          });
        }
      }
    }

    // 6. Probe sells: any probe position sells as soon as its buy lands.
    for (const [mint, pos] of state.positions) {
      if (!isProbePosition(mint)) continue;
      if (selling.has(mint)) continue;
      const price = priceOf(state, mint);
      if (price === null) continue;
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }

    return orders;
  },
});

/** The freshest liquid curve with no position and no pending buy. */
function pickProbeTarget(state: BotState, orders: OrderInput[]): string | null {
  const ordered = new Set<string>();
  for (const o of orders) ordered.add(o.mint);
  let best: string | null = null;
  let bestReal = 0n;
  for (const [mint, curve] of state.curves) {
    if (curve.complete) continue;
    if (state.positions.has(mint)) continue;
    if (hasPendingBuy(state, mint)) continue;
    if (ordered.has(mint)) continue;
    const c = coins.get(mint);
    if (c !== undefined && c.done) continue;
    if (curve.real_quote_reserves > bestReal) {
      bestReal = curve.real_quote_reserves;
      best = mint;
    }
  }
  return best;
}

/** Probe positions are tracked by a marker set on their buy fill. */
function isProbePosition(mint: string): boolean {
  return probeMints.has(mint);
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "buy" && p.order.mint === mint) return true;
  }
  return false;
}

function countBuys(orders: OrderInput[]): number {
  let n = 0;
  for (const o of orders) if (o.side === "buy") n += 1;
  return n;
}

function spentOnBuys(orders: OrderInput[]): bigint {
  let total = 0n;
  for (const o of orders) {
    if (o.side === "buy") total += BigInt(o.quote_lamports);
  }
  return total;
}
