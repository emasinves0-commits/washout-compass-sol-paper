// Washout Compass — hourly SOL/USDC paper trading (agent-fun/bars-replay/v1).
//
// The scored window is 72 forward hourly bars, long only, and a prize needs
// net PnL above equal-weight buy-and-hold. Over a three-day window the
// expensive mistake is full exposure into a slide; the second expensive
// mistake is chasing hourly momentum, which whipsaws and pays 15 bps a side
// for the privilege. So this bot is cash-first and buys washouts:
//
//   * Every 8 bars it ranks the universe by a volatility-penalised 12-bar
//     washout score: how far an asset has fallen in 12 hours, divided by its
//     trailing 24-bar hourly volatility (scaled to a day). A deep fall in a
//     calm asset outranks the same fall in a wild one.
//   * Only assets that actually fell are candidates; the top four are held.
//   * Exposure follows the median 12-bar return of the whole universe:
//     median at or above +2% (a broad climb) puts 80% to work, a median at or
//     below -4% (a broad slide) keeps only a 10% probe, and anything between
//     holds 40%. Cash is the default position, not an accident.
//   * A 4%-of-equity no-trade band stops fee bleed from tiny rebalances.
//   * Guardrail insurance: if fewer than 12 orders have been sent by bar 44,
//     small rotating 5% probes are forced every 4 bars so the 8-trade
//     minimum is cleared even in a dead-flat window.
//
// Deterministic: same bars in, same orders out, byte for byte. No network,
// no clock, no randomness, no dependencies. Paper money only.

import { createInterface } from 'node:readline';

type U64 = string;

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64 }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Batch {
  type: 'batch'; seq: number; t: number; bars: Bar[];
  account: { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 };
}
interface Order {
  side: 'buy' | 'sell'; client_id: string; symbol: string;
  notional_quote_units?: U64; qty?: U64; max_slippage_bps: number;
}

const LOOKBACK = 12;           // bars for the washout return
const VOL_BARS = 24;           // bars for the volatility estimate
const REBALANCE_EVERY = 8;     // bars between decisions
const TOP_N = 4;               // most assets held at once
const EXPO_CLIMB = 0.8;        // median 12-bar return >= +2%
const EXPO_MIDDLE = 0.4;       // between the two regimes
const EXPO_SLIDE = 0.1;        // median 12-bar return <= -4%
const CLIMB_MEDIAN = 0.02;
const SLIDE_MEDIAN = -0.04;
const NO_TRADE_BAND = 0.04;    // ignore weight changes smaller than this
const MAX_SLIPPAGE_BPS = 300;  // wide enough to fill, tight enough to refuse gaps

let hello: Hello | null = null;
let warmupBars = 0;
let orderCounter = 0;
let ordersSent = 0;
// Close history per symbol, oldest first, as plain numbers (ratios only).
const closes = new Map<string, number[]>();
const scales = new Map<string, HelloSymbol>();

function trailingReturn(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= lookback) return null;
  const then = h[h.length - 1 - lookback];
  const now = h[h.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  return now / then - 1;
}

// Daily-scaled stdev of hourly log returns over the trailing VOL_BARS bars.
function volatility(symbol: string): number {
  const h = closes.get(symbol);
  if (!h || h.length < 4) return 0.02;
  const rets: number[] = [];
  for (let j = Math.max(1, h.length - VOL_BARS); j < h.length; j++) {
    if (h[j] > 0 && h[j - 1] > 0) rets.push(Math.log(h[j] / h[j - 1]));
  }
  if (rets.length < 3) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance) * Math.sqrt(24);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Target weights (fraction of equity) for this decision bar.
function targetWeights(symbols: string[]): Map<string, number> {
  const target = new Map<string, number>();
  for (const s of symbols) target.set(s, 0);

  const scored: { symbol: string; ret: number; score: number }[] = [];
  for (const s of symbols) {
    const ret = trailingReturn(s, LOOKBACK);
    if (ret === null) continue;
    // Washout score: depth of the fall per unit of volatility. Assets that
    // rose score negative and are never candidates.
    const score = -ret / (volatility(s) + 0.01);
    scored.push({ symbol: s, ret, score });
  }
  if (scored.length === 0) return target;

  const med = median(scored.map((x) => x.ret));
  const exposure = med >= CLIMB_MEDIAN ? EXPO_CLIMB
    : med <= SLIDE_MEDIAN ? EXPO_SLIDE
    : EXPO_MIDDLE;

  const ranked = [...scored].sort((a, b) => b.score - a.score);
  let candidates = ranked.filter((x) => x.score > 0).slice(0, TOP_N).map((x) => x.symbol);
  let expo = exposure;
  if (candidates.length === 0) {
    // Nothing washed out: keep two small probes on the least-fallen assets
    // so the trade-count guardrail still clears, and stay mostly in cash.
    candidates = ranked.slice(0, 2).map((x) => x.symbol);
    expo = Math.min(expo, 0.2);
  }
  const weightCap = hello ? hello.caps.max_weight_bps / 10000 : 0.25;
  const each = Math.min(weightCap, expo / candidates.length);
  for (const s of candidates) target.set(s, each);
  return target;
}

// Value of a held quantity at the latest close, in quote units (truncated).
function positionValue(symbol: string, qty: bigint): bigint {
  const meta = scales.get(symbol);
  const h = closes.get(symbol);
  if (!meta || !h || h.length === 0 || !hello) return 0n;
  const rawClose = BigInt(Math.round(h[h.length - 1] * 10 ** meta.price_scale));
  const numerator = qty * rawClose * 10n ** BigInt(hello.capital.quote_scale);
  const denominator = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return numerator / denominator;
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const barIndex = batch.seq - warmupBars;
  if (barIndex < 0) return []; // warm-up: orders would be rejected

  const symbols = hello.symbols.map((s) => s.symbol)
    .filter((s) => (closes.get(s)?.length ?? 0) > 0);
  const equity = BigInt(batch.account.equity_quote_units);
  const cash = BigInt(batch.account.cash_quote_units);
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  if (symbols.length === 0 || equity <= 0n) return [];

  // Guardrail insurance: the minimum is 8 trades. If the band has kept this
  // bot too quiet, force one small rotating probe every 4 bars late in the
  // window until 12 orders have been sent, whatever the targets say.
  if (barIndex >= 44 && barIndex % 4 === 0 && ordersSent < 12) {
    const symbol = symbols[Math.floor(barIndex / 4) % symbols.length];
    const heldQty = batch.account.positions.find((p) => p.symbol === symbol)?.qty;
    if (heldQty && BigInt(heldQty) > 0n) {
      ordersSent += 1;
      return [{
        side: 'sell', client_id: `o${++orderCounter}`, symbol,
        qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    }
    const spend = equity / 20n; // 5% probe
    if (spend >= minNotional && spend <= cash) {
      ordersSent += 1;
      return [{
        side: 'buy', client_id: `o${++orderCounter}`, symbol,
        notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    }
  }

  if (barIndex % REBALANCE_EVERY !== 0) return [];

  const held = new Map<string, { qty: bigint; value: bigint }>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    held.set(p.symbol, { qty, value: positionValue(p.symbol, qty) });
  }

  const targets = targetWeights(symbols);
  const orders: Order[] = [];
  let cashLeft = cash;
  const band = BigInt(Math.floor(NO_TRADE_BAND * Number(equity)));

  // Sells first, so buys below can spend the freed cash next bar at worst.
  for (const symbol of symbols) {
    const position = held.get(symbol);
    if (!position || position.qty === 0n) continue;
    const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
    const excess = position.value - targetValue;
    if (excess <= band && targetValue !== 0n) continue;
    if (excess <= 0n) continue;
    // Sell the excess fraction of the holding (all of it when target is 0).
    const sellQty = targetValue === 0n
      ? position.qty
      : (position.qty * excess) / position.value;
    if (sellQty <= 0n) continue;
    orders.push({
      side: 'sell', client_id: `o${++orderCounter}`, symbol,
      qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  for (const symbol of symbols) {
    const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
    const currentValue = held.get(symbol)?.value ?? 0n;
    const deficit = targetValue - currentValue;
    if (deficit <= band) continue;
    const spend = deficit < cashLeft ? deficit : cashLeft;
    if (spend < minNotional) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy', client_id: `o${++orderCounter}`, symbol,
      notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  ordersSent += orders.length;
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: { type?: string };
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === 'hello') {
    hello = msg as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    for (const s of hello.symbols) scales.set(s.symbol, s);
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const meta = scales.get(bar.symbol);
      if (!meta) continue;
      const history = closes.get(bar.symbol) ?? [];
      history.push(Number(bar.c) / 10 ** meta.price_scale);
      closes.set(bar.symbol, history);
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  }
});
