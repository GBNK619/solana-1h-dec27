// Calm-Water Blend: a regime- and volatility-adaptive mean-reversion + trend bot for the
// solana-bars-1h template (hourly bars, long only, orders decided on a bar fill at the next open).
//
// Why a blend instead of one signal: over a 72-hour final window the same asset can range for a
// day and then trend hard for six hours. A pure RSI/Bollinger dip-buyer keeps catching the knife
// in the trend leg; a pure EMA-cross bot whipsaws in the range and pays the 10 bps fee plus
// slippage on every false cross. So each symbol is first classified by its own volatility regime,
// and only the playbook that fits that regime may open a position:
//
//   Regime (per symbol): ATR(14)/close compared with the median of its last 48 ATR% readings.
//     calm   atrPct <= 1.10 x median   -> mean-reversion entries allowed at full size
//     normal atrPct <= 1.60 x median   -> mean-reversion at reduced size, trend entries allowed
//     storm  atrPct >  1.60 x median   -> no new mean-reversion; only a strong trend dip, half size
//   The comparison is relative to the symbol's own history, so a quiet WETH hour and a quiet
//   FARTCOIN hour are both "calm" even though their absolute ATR% differ by multiples.
//
//   Entries (ranked by score, at most 4 open positions, 25% of equity kept as cash reserve):
//     A. Mean reversion (calm/normal): RSI(14) < 38 and Bollinger z(20) < -1.2, but only while the
//        close is still within 8% under EMA(18) -- a dip inside a structure, not a collapse.
//     B. Trend dip (any regime): EMA(6) > EMA(18), z between -1.5 and +0.2, RSI 40..62 -- buying
//        the pullback of an intact uptrend rather than chasing its extension.
//     C. Calm breakout (calm only): z > 1.0 with EMA(6) > EMA(18) and RSI < 72.
//   Position size is volatility-targeted: a 16%-of-equity base scaled by clamp(1.2%/atrPct,
//   0.5, 1.1), capped per asset (18% of equity; 12% for the meme names FARTCOIN/POPCAT/WIF),
//   halved in a storm, and skipped when the modelled pool impact of the order exceeds 60 bps.
//
//   Exits (whole position, re-sent while the reason holds):
//     - ATR stop: value at or below cost x (1 - max(4%, 2.2 x atrPct at entry)); hard stop -10%.
//     - Trailing stop: once the position has been up 6% over cost, exit on a fall from its peak
//       value of max(3%, 1.5 x current atrPct).
//     - Mean reached (mean-reversion entries): z back above -0.2 after at least 2 bars held,
//       but only once the position is up enough to clear round-trip fees (~10 bps each way
//       plus slippage); if it never clears that hurdle, the exit still fires after 8 bars so
//       capital is not trapped waiting for a fee-breakeven that may not come.
//     - Exhaustion: RSI > 74 or z > 1.9.  Trend break: EMA(6) < EMA(18) and z < 0.
//     - Time stop: 36 bars held, so capital cannot sit dead through half the final window.
//   A 3-bar cooldown after an exit stops immediate re-entry churn on the same symbol.
//
//   Guardrail pacing: the template needs >= 8 trades and max drawdown <= 25%. If 30 tradable
//   bars have passed with fewer than 6 fills, entry thresholds relax one notch (RSI < 45,
//   z < -0.8) so the bot trades rather than finishing ineligible; the cash reserve, per-asset
//   caps and ATR stops are what keep drawdown contained.
//
// Determinism: float64 + - * / and Math.sqrt only, no clock, no environment, no Math.random,
// no network. Warm-up batches (hello.warmup_bars) feed the indicators but send no orders.
// stdout carries replies only, via the vendored shim.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EMA_FAST = 6;
const EMA_SLOW = 18;
const RSI_BARS = 14;
const BAND_BARS = 20;
const ATR_BARS = 14;
const MAX_POSITIONS = 4;
const CASH_RESERVE_BPS = 2500n; // keep 25% of equity in cash
const BASE_WEIGHT_BPS = 1600; // 16% of equity before volatility scaling
const MEME_CAP_BPS = 1200n;
const MAJOR_CAP_BPS = 1800n;
const MEMES = new Set(['FARTCOIN', 'POPCAT', 'WIF']);
const COOLDOWN_BARS = 3;
const MAX_HOLD_BARS = 36;
const MAX_IMPACT_BPS = 60n;
// Fee-aware mean-reversion exit: ~10 bps fee each way plus a slippage buffer means a
// z-recovery exit below +0.25% over cost pays fees to lock in roughly nothing. Require
// that hurdle, but cap the wait so a flat position still exits on the mean signal.
const MR_FEE_HURDLE_RATIO = 1.0025;
const MR_FEE_WAIT_MAX_BARS = 8;

type Regime = 'calm' | 'normal' | 'storm';
type Kind = 'mr' | 'trend' | 'breakout';

interface Series {
  closes: number[];
  typical: number[];
  emaFast: number | null;
  emaSlow: number | null;
  warmFast: number[];
  warmSlow: number[];
  lastClose: number | null;
  rsiGain: number | null;
  rsiLoss: number | null;
  rsiFirst: number[];
  atr: number | null;
  trFirst: number[];
  atrPctHist: number[];
  lastSeq: number;
}

interface Holding {
  kind: Kind;
  entrySeq: number;
  entryAtrPct: number;
  peakRatio: number; // best value/cost seen at a close
}

const series = new Map<string, Series>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, { kind: Kind; atrPct: number }>();
const cooldownUntil = new Map<string, number>();
let fillsSeen = 0;
let tradableBars = 0;

function emaStep(s: Series, close: number): void {
  if (s.emaFast === null) {
    s.warmFast.push(close);
    if (s.warmFast.length === EMA_FAST) s.emaFast = s.warmFast.reduce((a, x) => a + x, 0) / EMA_FAST;
  } else s.emaFast += (2 / (EMA_FAST + 1)) * (close - s.emaFast);
  if (s.emaSlow === null) {
    s.warmSlow.push(close);
    if (s.emaSlow === null && s.warmSlow.length === EMA_SLOW) s.emaSlow = s.warmSlow.reduce((a, x) => a + x, 0) / EMA_SLOW;
  } else s.emaSlow += (2 / (EMA_SLOW + 1)) * (close - s.emaSlow);
}

function push(bar: Bar, seq: number): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      closes: [], typical: [], emaFast: null, emaSlow: null, warmFast: [], warmSlow: [],
      lastClose: null, rsiGain: null, rsiLoss: null, rsiFirst: [], atr: null, trFirst: [],
      atrPctHist: [], lastSeq: -1,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  emaStep(s, c);
  s.closes.push(c);
  if (s.closes.length > 64) s.closes.shift();
  s.typical.push((h + l + c) / 3);
  if (s.typical.length > BAND_BARS) s.typical.shift();
  if (s.lastClose !== null) {
    const change = c - s.lastClose;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (s.rsiGain === null || s.rsiLoss === null) {
      s.rsiFirst.push(change);
      if (s.rsiFirst.length === RSI_BARS) {
        s.rsiGain = s.rsiFirst.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_BARS;
        s.rsiLoss = s.rsiFirst.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_BARS;
      }
    } else {
      s.rsiGain = (s.rsiGain * (RSI_BARS - 1) + up) / RSI_BARS;
      s.rsiLoss = (s.rsiLoss * (RSI_BARS - 1) + down) / RSI_BARS;
    }
    const tr = Math.max(h - l, Math.abs(h - s.lastClose), Math.abs(l - s.lastClose));
    if (s.atr === null) {
      s.trFirst.push(tr);
      if (s.trFirst.length === ATR_BARS) s.atr = s.trFirst.reduce((a, x) => a + x, 0) / ATR_BARS;
    } else s.atr = (s.atr * (ATR_BARS - 1) + tr) / ATR_BARS;
    if (s.atr !== null && c > 0) {
      s.atrPctHist.push(s.atr / c);
      if (s.atrPctHist.length > 48) s.atrPctHist.shift();
    }
  }
  s.lastClose = c;
  s.lastSeq = seq;
  return s;
}

function rsi(s: Series): number | null {
  if (s.rsiGain === null || s.rsiLoss === null) return null;
  const moved = s.rsiGain + s.rsiLoss;
  return moved === 0 ? 50 : (100 * s.rsiGain) / moved;
}

/** Bollinger z of the close against the last BAND_BARS typical prices, or null while seeding. */
function zScore(s: Series): number | null {
  if (s.typical.length < BAND_BARS || s.lastClose === null) return null;
  const mean = s.typical.reduce((a, x) => a + x, 0) / BAND_BARS;
  const variance = s.typical.reduce((a, x) => a + (x - mean) * (x - mean), 0) / BAND_BARS;
  const sd = Math.sqrt(variance);
  return sd === 0 ? 0 : (s.lastClose - mean) / sd;
}

function atrPct(s: Series): number | null {
  return s.atr === null || s.lastClose === null || s.lastClose === 0 ? null : s.atr / s.lastClose;
}

function regime(s: Series): Regime {
  const now = atrPct(s);
  if (now === null || s.atrPctHist.length < 8) return 'normal';
  const sorted = [...s.atrPctHist].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  if (median <= 0) return 'normal';
  if (now <= 1.1 * median) return 'calm';
  if (now <= 1.6 * median) return 'normal';
  return 'storm';
}

interface Signal { symbol: string; kind: Kind; score: number; atrPct: number; regime: Regime }

function entrySignal(symbol: string, s: Series, relaxed: boolean): Signal | null {
  const r = rsi(s);
  const z = zScore(s);
  const ap = atrPct(s);
  if (r === null || z === null || ap === null || s.emaFast === null || s.emaSlow === null || s.lastClose === null) return null;
  const reg = regime(s);
  const uptrend = s.emaFast > s.emaSlow;
  // A: mean reversion, only outside a storm and only while structure roughly holds.
  const rsiCap = relaxed ? 45 : 38;
  const zCap = relaxed ? -0.8 : -1.2;
  if (reg !== 'storm' && r < rsiCap && z < zCap && s.lastClose > 0.92 * s.emaSlow) {
    return { symbol, kind: 'mr', score: -z + (rsiCap - r) / 20 + (reg === 'calm' ? 0.3 : 0), atrPct: ap, regime: reg };
  }
  // B: trend dip -- pullback inside an intact uptrend.
  if (uptrend && z >= -1.5 && z <= 0.2 && r >= 40 && r <= 62) {
    return { symbol, kind: 'trend', score: 1.2 - Math.abs(z + 0.6) + (reg === 'calm' ? 0.2 : 0), atrPct: ap, regime: reg };
  }
  // C: calm breakout.
  if (reg === 'calm' && uptrend && z > 1.0 && r < 72) {
    return { symbol, kind: 'breakout', score: 0.8 + z / 2, atrPct: ap, regime: reg };
  }
  return null;
}

function shouldExit(state: BarsState, symbol: string, s: Series, held: { qty: bigint; cost: bigint }): boolean {
  const h = holdings.get(symbol);
  const value = state.value(symbol, held.qty);
  if (held.cost <= 0n) return false;
  const ratio = Number(value) / Number(held.cost);
  if (h !== undefined && ratio > h.peakRatio) h.peakRatio = ratio;
  const ap = atrPct(s) ?? h?.entryAtrPct ?? 0.01;
  const heldBars = h === undefined ? 0 : state.seq - h.entrySeq;
  // Hard stop and ATR stop.
  if (ratio <= 0.9) return true;
  const stopDrop = Math.max(0.04, 2.2 * (h?.entryAtrPct ?? ap));
  if (ratio <= 1 - stopDrop) return true;
  // Trailing stop once meaningfully in profit.
  if (h !== undefined && h.peakRatio >= 1.06 && ratio <= h.peakRatio - Math.max(0.03, 1.5 * ap)) return true;
  const r = rsi(s);
  const z = zScore(s);
  if (r !== null && r > 74) return true;
  if (z !== null && z > 1.9) return true;
  if (
    h?.kind === 'mr' && z !== null && z > -0.2 && heldBars >= 2 &&
    (ratio >= MR_FEE_HURDLE_RATIO || heldBars >= MR_FEE_WAIT_MAX_BARS)
  ) return true;
  if (s.emaFast !== null && s.emaSlow !== null && s.emaFast < s.emaSlow && z !== null && z < 0 && heldBars >= 2) return true;
  if (heldBars >= MAX_HOLD_BARS) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar, batch.seq);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    tradableBars++;

    // Adopt fills into holdings bookkeeping; drop bookkeeping for positions that are gone.
    for (const symbol of [...holdings.keys()]) {
      if (!state.positions.has(symbol)) {
        holdings.delete(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }
    for (const [symbol, p] of [...pending.entries()]) {
      if (state.positions.has(symbol)) {
        holdings.set(symbol, { kind: p.kind, entrySeq: state.seq, entryAtrPct: p.atrPct, peakRatio: 1 });
        pending.delete(symbol);
      } else if (state.seq > 0 && !fresh.has(symbol)) {
        pending.delete(symbol); // rejected or unfilled; a fresh signal may retry later
      }
    }

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const signals: Signal[] = [];
    const relaxed = tradableBars >= 30 && fillsSeen < 6;
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (shouldExit(state, symbol, s, held)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MEMES.has(symbol) ? 150 : 100 });
        }
        continue;
      }
      if (pending.has(symbol)) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > state.seq) continue;
      const sig = entrySignal(symbol, s, relaxed);
      if (sig !== null) signals.push(sig);
    }
    signals.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const reserve = (CASH_RESERVE_BPS * state.equity) / BPS;
    let spendable = state.cash > reserve ? state.cash - reserve : 0n;
    let room = Math.min(MAX_POSITIONS, caps.max_open_positions) - state.positions.size - pending.size;
    const minNotional = BigInt(fees.min_notional_quote_units);
    for (const sig of signals) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const volScale = Math.min(1.1, Math.max(0.5, 0.012 / Math.max(sig.atrPct, 0.0001)));
      const regimeScale = sig.regime === 'storm' ? 0.5 : sig.regime === 'normal' && sig.kind === 'mr' ? 0.75 : 1;
      const weightBps = BigInt(Math.round(BASE_WEIGHT_BPS * volScale * regimeScale));
      let slice = (weightBps * state.equity) / BPS;
      const capBps = MEMES.has(sig.symbol) ? MEME_CAP_BPS : MAJOR_CAP_BPS;
      const cap = (capBps * state.equity) / BPS;
      if (slice > cap) slice = cap;
      const weightRoom = state.weightRoom(sig.symbol);
      if (slice > weightRoom) slice = weightRoom;
      if (slice > spendable) slice = spendable;
      if (slice < minNotional) continue;
      const impact = state.impactBps(sig.symbol, slice);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({
        side: 'buy', symbol: sig.symbol, notional_quote_units: slice,
        max_slippage_bps: MEMES.has(sig.symbol) ? 150 : 100,
      });
      pending.set(sig.symbol, { kind: sig.kind, atrPct: sig.atrPct });
      spendable -= slice;
      room--;
    }
    return orders;
  },
});
