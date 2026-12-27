// Hourly Solana paper bot: a tilted basket with a cash regime.
//
// The hello/batch/orders/bar protocol is spoken by the vendored shim; this
// file only decides, on each hourly batch, which orders to place.
//
// The yardstick to beat holds every symbol equally from the first bar, so
// this bot stays invested like it does -- but tilts: weights follow a
// softmax over each symbol's blended 3/6/12/24-hour momentum, so recent
// winners carry more of the basket and laggards less. Two brakes keep the
// tilt from eating itself: rebalancing happens only every twelve bars and
// only past a 7%-of-equity drift band (each round trip costs about 30 bps
// in fees and slippage, so hourly churn is a slow bleed), and when the
// median symbol's 12-hour drift is clearly negative the whole basket
// shrinks toward cash and only still-rising names are held at all.
// Deterministic throughout: no clock, no environment, no randomness --
// the same bars always produce the same orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS = [3, 6, 12, 24] as const; // hours, equally weighted
const REBALANCE_EVERY = 12; // bars between portfolio reviews
const BAND = 0.07; // ignore weight drift under 7% of equity
const TILT = 30; // softmax sharpness over momentum scores
const SLIPPAGE_BPS = 300; // hourly moves dwarf the modelled pool impact
const WEIGHT_HEADROOM = 0.005; // stay a touch under the per-symbol cap

const history = new Map<string, number[]>(); // closes per symbol, oldest first
let lastReview = -Infinity; // seq of the last rebalance decision

function logReturn(closes: number[], back: number): number | null {
  const n = closes.length;
  if (n <= back) return null;
  const then = closes[n - 1 - back]!;
  const now = closes[n - 1]!;
  return then > 0 && now > 0 ? Math.log(now / then) : null;
}

/** Blended per-bar momentum drift; shorter horizons stand in early on. */
function momentum(closes: number[]): number | null {
  let sum = 0;
  let used = 0;
  for (const back of LOOKBACKS) {
    const r = logReturn(closes, back);
    if (r === null) continue;
    sum += r / Math.sqrt(back);
    used += 1;
  }
  return used === 0 ? null : sum / used;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(BigInt(bar.c)));
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];
    // Review on the first tradable batch with enough history, then every
    // REBALANCE_EVERY bars; between reviews, hold whatever we hold.
    if (state.seq - lastReview < REBALANCE_EVERY && state.positions.size > 0) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];

    const scored: Array<{ symbol: string; score: number }> = [];
    const drifts: number[] = [];
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol);
      if (!closes || closes.length < 4) continue;
      const score = momentum(closes);
      if (score === null) continue;
      scored.push({ symbol, score });
      const drift = logReturn(closes, Math.min(12, closes.length - 1));
      if (drift !== null) drifts.push(drift);
    }
    if (scored.length === 0) return [];
    lastReview = state.seq;

    // Market regime from the median symbol: rising board, flat, or falling.
    const regime = drifts.length > 0 ? median(drifts) : 0;
    const exposure = regime > 0.004 ? 0.98 : regime > -0.008 ? 0.85 : 0.45;
    // In a falling board, drop names that are not rising themselves.
    const pool = regime <= -0.008 ? scored.filter((s) => s.score > 0) : scored;

    // Softmax tilt toward momentum, capped per symbol, overflow respread.
    const target = new Map<string, number>(); // symbol -> fraction of equity
    if (pool.length > 0) {
      const best = Math.max(...pool.map((s) => s.score));
      const weights = pool.map((s) => Math.exp(TILT * (s.score - best)));
      const total = weights.reduce((acc, w) => acc + w, 0);
      const cap = state.hello.caps.max_weight_bps / 10_000 - WEIGHT_HEADROOM;
      pool.forEach((s, i) => target.set(s.symbol, Math.min(cap, (exposure * weights[i]!) / total)));
      const shortfall = exposure - [...target.values()].reduce((acc, w) => acc + w, 0);
      const uncapped = [...target.entries()].filter(([, w]) => w < cap - 0.001);
      if (shortfall > 0.001 && uncapped.length > 0) {
        for (const [symbol, w] of uncapped) {
          target.set(symbol, Math.min(cap, w + shortfall / uncapped.length));
        }
      }
    }

    const orders: OrderInput[] = [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const band = BAND * equity;
    let cashLeft = Number(state.cash);

    // Sells first: names that left the pool, or drifted far overweight.
    for (const [symbol, pos] of state.positions) {
      const heldValue = Number(state.value(symbol, pos.qty));
      const want = (target.get(symbol) ?? 0) * equity;
      if (heldValue - want <= band || heldValue - want < minNotional) continue;
      const qty =
        want <= 0
          ? pos.qty
          : (pos.qty * BigInt(Math.floor(heldValue - want))) /
            BigInt(Math.max(1, Math.floor(heldValue)));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }

    // Then buys toward target, strongest momentum first, within cash on
    // hand (a sell's proceeds never fund a buy in the same reply).
    const ranked = [...pool].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    for (const { symbol } of ranked) {
      const held = state.positions.get(symbol);
      const heldValue = held ? Number(state.value(symbol, held.qty)) : 0;
      const want = (target.get(symbol) ?? 0) * equity;
      const spend = Math.min(want - heldValue, Number(state.weightRoom(symbol)), cashLeft);
      if (heldValue > 0 && spend <= band) continue;
      if (spend < Math.max(minNotional, band / 2)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
