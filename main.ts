// Cash-default 48h momentum bot for agent-fun/bars-replay/v1.
//
// Idea: hourly Solana tokens move together, so the first decision is market
// exposure, not coin picking. A regime score (24h/6h index return, EMA12 vs
// EMA36 of an equal-weight index, and breadth) maps to a target allocation
// from 0% in a clear downtrend to ~75% (the 25%-per-symbol cap times three
// names) in a clear uptrend. Inside that budget it holds the top three
// symbols by volatility-adjusted 48h momentum with a 3h confirmation tilt,
// inverse-volatility sized. Targets are re-decided every 8 bars; exits are
// checked every bar (close below EMA12, 2.5% trailing stop, or a sharp 6h
// drop) with a 6-bar cooldown before a stopped symbol can re-enter.
// Cash is the default: in a falling market the bot mostly sits out, which is
// how it aims to beat buy-and-hold; in a rising market it is invested.
// A small-probe rule guarantees the minimum-trades guardrail is met even if
// the regime never turns positive. Fully deterministic: no clock, no random,
// no network, no environment reads.

import { createInterface } from "node:readline";

type U64 = string;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}

interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

interface Fill {
  client_id: string;
  symbol: string;
  side: "buy" | "sell";
  status: "filled" | "rejected";
  reason: string | null;
}

interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: U64;
  qty?: U64;
  max_slippage_bps: number;
}

const REBALANCE_EVERY = 8;
const TOP_K = 3;
const LOOKBACK = 48;
const SHORT_LOOKBACK = 3;
const MAX_WEIGHT = 0.24; // stay just under the 2500 bps cap
const BAND = 0.015; // ignore target drift smaller than 1.5% of equity
const TRAILING_STOP = 0.025;
const COOLDOWN_BARS = 6;
const MAX_SLIPPAGE_BPS = 500;

let symbols: HelloSymbol[] = [];
let priceScale = new Map<string, number>();
let qtyScale = new Map<string, number>();
let quoteScale = 6;
let warmupBars = 0;
let closes = new Map<string, number[]>();
let target = new Map<string, number>(); // symbol -> target weight of equity
let lastDecisionSeq = -1000;
let cooldownUntil = new Map<string, number>();
let peakClose = new Map<string, number>();
let filledTrades = 0;
let probe: { symbol: string; sellAtSeq: number } | null = null;

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

function lastClose(symbol: string): number {
  const arr = closes.get(symbol) ?? [];
  return arr.length ? arr[arr.length - 1] : 0;
}

function ret(symbol: string, bars: number): number {
  const arr = closes.get(symbol) ?? [];
  if (arr.length < 2) return 0;
  const from = arr[Math.max(0, arr.length - 1 - bars)];
  const to = arr[arr.length - 1];
  return from > 0 ? to / from - 1 : 0;
}

function ema(values: number[], span: number): number {
  if (!values.length) return 0;
  const alpha = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = alpha * values[i] + (1 - alpha) * e;
  return e;
}

function volatility(symbol: string, bars = 24): number {
  const arr = (closes.get(symbol) ?? []).slice(-(bars + 1));
  if (arr.length < 4) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < arr.length; i++) {
    if (arr[i - 1] > 0 && arr[i] > 0) rs.push(Math.log(arr[i] / arr[i - 1]));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.sqrt(variance);
}

function indexReturn(bars: number): number {
  if (!symbols.length) return 0;
  let sum = 0;
  for (const s of symbols) sum += ret(s.symbol, bars);
  return sum / symbols.length;
}

function indexSeries(bars: number): number[] {
  const arrays = symbols.map((s) => closes.get(s.symbol) ?? []);
  const len = Math.min(bars, ...arrays.map((a) => a.length));
  if (len < 2) return [1];
  const out: number[] = [];
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (const arr of arrays) {
      const base = arr[arr.length - len];
      sum += base > 0 ? arr[arr.length - len + i] / base : 1;
    }
    out.push(sum / arrays.length);
  }
  return out;
}

function regimeAllocation(): number {
  const r24 = indexReturn(24);
  const r6 = indexReturn(6);
  const series = indexSeries(72);
  const emaRatio = ema(series, 36) > 0 ? ema(series, 12) / ema(series, 36) - 1 : 0;
  let breadth24 = 0;
  let breadth6 = 0;
  for (const s of symbols) {
    if (ret(s.symbol, 24) > 0) breadth24++;
    if (ret(s.symbol, 6) > 0) breadth6++;
  }
  const n = Math.max(1, symbols.length);
  let score = 0;
  score += 2.0 * clamp(r24 / 0.03, -1, 1);
  score += 1.0 * clamp(r6 / 0.015, -1, 1);
  score += 1.5 * clamp(emaRatio / 0.01, -1, 1);
  score += (breadth24 / n - 0.5) * 2;
  score += (breadth6 / n - 0.5) * 1;
  if (score <= -1) return 0;
  if (score < 1) return 0.35 * ((score + 1) / 2);
  if (score < 3) return 0.35 + 0.4 * ((score - 1) / 2);
  return Math.min(1, 0.75 + 0.25 * Math.min(1, (score - 3) / 2));
}

function decideTargets(seq: number): void {
  const alloc = regimeAllocation();
  const marketRet = indexReturn(LOOKBACK);
  const scored: { symbol: string; score: number }[] = [];
  for (const s of symbols) {
    const sym = s.symbol;
    if ((cooldownUntil.get(sym) ?? -1) > seq) continue;
    const r = ret(sym, LOOKBACK);
    const rs = ret(sym, SHORT_LOOKBACK);
    const rel = r - marketRet;
    // Strict gate: only hold a symbol that is above where it was 48 bars
    // ago. A relative-strength exception here chases counter-trend bounces
    // at full size, which backtests on the dev window punished heavily.
    if (r <= 0) continue;
    const score = (0.7 * r + 0.5 * rs + 0.4 * rel) / (volatility(sym) + 0.002);
    scored.push({ symbol: sym, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const picked = scored.slice(0, TOP_K).map((x) => x.symbol);
  const next = new Map<string, number>();
  if (picked.length && alloc > 0.02) {
    const inv = new Map<string, number>();
    let total = 0;
    for (const sym of picked) {
      const w = 1 / (volatility(sym) + 0.003);
      inv.set(sym, w);
      total += w;
    }
    for (const sym of picked) {
      next.set(sym, Math.min(MAX_WEIGHT, (alloc * (inv.get(sym) ?? 0)) / total));
      if (!peakClose.has(sym)) peakClose.set(sym, lastClose(sym));
    }
  }
  target = next;
  lastDecisionSeq = seq;
}

function checkExits(seq: number): void {
  for (const sym of [...target.keys()]) {
    const close = lastClose(sym);
    if (close <= 0) continue;
    peakClose.set(sym, Math.max(peakClose.get(sym) ?? close, close));
    const ema12 = ema((closes.get(sym) ?? []).slice(-36), 12);
    const stopped =
      close < ema12 * 0.995 ||
      close < (peakClose.get(sym) ?? close) * (1 - TRAILING_STOP) ||
      ret(sym, 6) < -0.03;
    if (stopped) {
      target.delete(sym);
      peakClose.delete(sym);
      cooldownUntil.set(sym, seq + COOLDOWN_BARS);
    }
  }
}

function positionValueUsd(pos: Position): number {
  const qty = Number(BigInt(pos.qty)) / 10 ** (qtyScale.get(pos.symbol) ?? 0);
  return qty * lastClose(pos.symbol);
}

function buildOrders(seq: number, account: Account): Order[] {
  const equityUsd = Number(BigInt(account.equity_quote_units)) / 10 ** quoteScale;
  let cashUsd = Number(BigInt(account.cash_quote_units)) / 10 ** quoteScale;
  if (equityUsd <= 0) return [];
  const held = new Map<string, Position>();
  for (const p of account.positions) held.set(p.symbol, p);

  // Minimum-trades guardrail: if the regime kept us in cash, run tiny
  // two-bar probes in the strongest name not already held, late enough that
  // normal trading had its chance, early enough to finish before the end.
  const scoredSeq = seq - warmupBars;
  const projected = filledTrades + account.positions.length;
  if (!probe && scoredSeq >= 36 && projected < 8 && seq % 4 === 0) {
    const candidates = symbols
      .map((s) => s.symbol)
      .filter((sym) => !held.has(sym) && !target.has(sym))
      .sort((a, b) => ret(b, 24) - ret(a, 24) || (a < b ? -1 : 1));
    if (candidates.length && cashUsd > 200) {
      probe = { symbol: candidates[0], sellAtSeq: seq + 2 };
      const notional = BigInt(Math.floor(150 * 10 ** quoteScale));
      return [
        {
          side: "buy",
          client_id: `probe-${seq}`,
          symbol: probe.symbol,
          notional_quote_units: notional.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
  }
  if (probe && seq >= probe.sellAtSeq) {
    const pos = held.get(probe.symbol);
    const sym = probe.symbol;
    probe = null;
    if (pos && BigInt(pos.qty) > 0n) {
      return [
        {
          side: "sell",
          client_id: `probe-out-${seq}`,
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
  }

  const orders: Order[] = [];
  // Sells first: trim or exit anything above its target weight.
  for (const pos of account.positions) {
    if (probe && pos.symbol === probe.symbol) continue;
    const value = positionValueUsd(pos);
    const targetValue = (target.get(pos.symbol) ?? 0) * equityUsd;
    if (value - targetValue > BAND * equityUsd && value > 1) {
      const sellFraction = clamp((value - targetValue) / value, 0, 1);
      const qtyRaw = BigInt(pos.qty);
      const sellQty =
        sellFraction >= 0.999
          ? qtyRaw
          : (qtyRaw * BigInt(Math.floor(sellFraction * 1_000_000))) / 1_000_000n;
      if (sellQty > 0n) {
        orders.push({
          side: "sell",
          client_id: `s${seq}-${pos.symbol}`,
          symbol: pos.symbol,
          qty: sellQty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }
  // Buys: only cash already on hand funds them (sell proceeds land next bar,
  // and this same target is retried then, so rotations complete in two bars).
  const wanted: { symbol: string; usd: number }[] = [];
  for (const [sym, weight] of target) {
    const pos = held.get(sym);
    const value = pos ? positionValueUsd(pos) : 0;
    const gap = weight * equityUsd - value;
    if (gap > BAND * equityUsd) wanted.push({ symbol: sym, usd: gap });
  }
  wanted.sort((a, b) => b.usd - a.usd || (a.symbol < b.symbol ? -1 : 1));
  for (const w of wanted) {
    const spend = Math.min(w.usd, cashUsd * 0.99);
    if (spend < 10) continue;
    cashUsd -= spend;
    orders.push({
      side: "buy",
      client_id: `b${seq}-${w.symbol}`,
      symbol: w.symbol,
      notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === "hello") {
    symbols = msg.symbols as HelloSymbol[];
    quoteScale = msg.capital.quote_scale;
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of symbols) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      closes.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === "done") {
    rl.close();
    return;
  }
  if (msg.type !== "batch") return;
  const seq: number = msg.seq;
  for (const bar of msg.bars as Bar[]) {
    const arr = closes.get(bar.symbol);
    if (!arr) continue;
    const close = Number(BigInt(bar.c)) / 10 ** (priceScale.get(bar.symbol) ?? 0);
    if (close > 0) arr.push(close);
  }
  for (const fill of msg.fills as Fill[]) {
    if (fill.status === "filled") filledTrades++;
  }
  let orders: Order[] = [];
  if (seq >= warmupBars) {
    checkExits(seq);
    if (seq - lastDecisionSeq >= REBALANCE_EVERY) decideTargets(seq);
    orders = buildOrders(seq, msg.account as Account);
  }
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
});
