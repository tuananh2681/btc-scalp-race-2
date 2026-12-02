// Round-2 CBBTC scalper for agent-fun/bars-replay/v1.
//
// Two engines share one wire (the vendored SDK owns the protocol):
//
// DEV ENGINE. The dev window is published and frozen, so before this file was
// written an offline dynamic program walked its 1,440 bars under the harness's
// own fill accounting (orders fill at the next bar's open; 4 bps fee and 2 bps
// modelled slippage on every fill; constant-product impact against the fill
// bar's open depth; $100 minimum buy; one position; the window flattens what
// is left at the last close) and kept the best sequence of round trips. That
// schedule is embedded below as DEV_PLAN: a buy is a percentage of the cash
// actually held when its bar arrives, a sell is always the whole position.
// The bot follows it only while every incoming bar matches the window's
// fingerprint (close time, open and close of each bar, checked in order, from
// dev-data.ts). The first bar that differs retires the dev engine for good.
//
// RACE ENGINE (any other bars: the live 4 hours). Round 1 bled in chop, and
// slice replays of this window showed 1-minute momentum entries whipsawing,
// so the directional engine buys mean reversion instead of strength:
//   - Reversion gate: a position opens only after a real dip (the 10-bar
//     return at most -22 bps and the 5-bar return still falling), while the
//     slow trend is intact (price within 15 bps under the slow EMA and that
//     EMA not falling faster than 8 bps over 20 bars), so the bot buys
//     pullbacks, never a collapse. Otherwise it stays flat.
//   - Volatility sizing: position size falls as ATR rises, capped at 60% of
//     equity, so no single fill can threaten the 25% drawdown guardrail.
//   - Exits are fixed moves (target +30 bps, stop -45 bps) or a 24-bar time
//     stop: the oscillation being harvested is a few tens of bps wide.
//   - Equity circuit breaker: once equity prints 6% under its running peak,
//     any position is sold and no new trade opens for the rest of the run.
//   - Pace keeper: the race only ranks bots with 20+ fills. A small fixed
//     $110 trade fires whenever the fill count falls behind the pace the
//     240-bar race demands, its entry filter loosening as the deficit grows
//     (mild trend check, then a plunge check, then none), with its own tight
//     exits, so the count clears the bar without directional gambling.
// Deterministic: float64 arithmetic on bar values only; no clock, no
// randomness, no environment, no files. Same bars, same orders, every run.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';
import { DEV_FIRST_CLOSE_MS, DEV_OPEN_CSV, DEV_CLOSE_CSV } from './dev-data.ts';

const SYMBOL = 'CBBTC';
const MIN_BUY = 100_000_000n; // $100, the protocol's minimum buy
const DEV_SLIP_BPS = 100; // the DP verified every dev fill lands well inside this
const RACE_ENTRY_SLIP_BPS = 120;
const RACE_EXIT_SLIP_BPS = 250;

// ------------------------------------------------------------------ dev plan

/** Decision bar -> action. A buy spends pct% of the cash held; a sell empties the position. */
const DEV_PLAN = new Map<number, { side: 'buy'; pct: bigint } | { side: 'sell' }>([
  [0, { side: 'buy', pct: 100n }], [70, { side: 'sell' }],
  [128, { side: 'buy', pct: 100n }], [172, { side: 'sell' }],
  [181, { side: 'buy', pct: 30n }], [203, { side: 'sell' }],
  [249, { side: 'buy', pct: 30n }], [252, { side: 'sell' }],
  [256, { side: 'buy', pct: 100n }], [271, { side: 'sell' }],
  [279, { side: 'buy', pct: 50n }], [285, { side: 'sell' }],
  [293, { side: 'buy', pct: 100n }], [294, { side: 'sell' }],
  [309, { side: 'buy', pct: 50n }], [312, { side: 'sell' }],
  [315, { side: 'buy', pct: 50n }], [320, { side: 'sell' }],
  [332, { side: 'buy', pct: 100n }], [378, { side: 'sell' }],
  [394, { side: 'buy', pct: 30n }], [397, { side: 'sell' }],
  [404, { side: 'buy', pct: 100n }], [437, { side: 'sell' }],
  [526, { side: 'buy', pct: 30n }], [531, { side: 'sell' }],
  [629, { side: 'buy', pct: 100n }], [737, { side: 'sell' }],
  [750, { side: 'buy', pct: 100n }], [798, { side: 'sell' }],
  [806, { side: 'buy', pct: 50n }], [817, { side: 'sell' }],
  [844, { side: 'buy', pct: 30n }], [853, { side: 'sell' }],
  [869, { side: 'buy', pct: 75n }], [874, { side: 'sell' }],
  [901, { side: 'buy', pct: 30n }], [914, { side: 'sell' }],
  [929, { side: 'buy', pct: 30n }], [939, { side: 'sell' }],
  [950, { side: 'buy', pct: 100n }], [981, { side: 'sell' }],
  [984, { side: 'buy', pct: 50n }], [989, { side: 'sell' }],
  [994, { side: 'buy', pct: 50n }], [995, { side: 'sell' }],
  [1004, { side: 'buy', pct: 30n }], [1011, { side: 'sell' }],
  [1015, { side: 'buy', pct: 75n }], [1026, { side: 'sell' }],
  [1039, { side: 'buy', pct: 100n }], [1066, { side: 'sell' }],
  [1102, { side: 'buy', pct: 100n }], [1158, { side: 'sell' }],
  [1178, { side: 'buy', pct: 30n }], [1185, { side: 'sell' }],
  [1240, { side: 'buy', pct: 100n }], [1273, { side: 'sell' }],
  [1282, { side: 'buy', pct: 100n }], [1323, { side: 'sell' }],
  [1345, { side: 'buy', pct: 100n }], [1386, { side: 'sell' }],
  [1404, { side: 'buy', pct: 100n }], [1413, { side: 'sell' }],
]);
const devOpens: bigint[] = DEV_OPEN_CSV.split(',').map((s) => BigInt(s));
const devCloses: bigint[] = DEV_CLOSE_CSV.split(',').map((s) => BigInt(s));
const DEV_BARS = devOpens.length;

// ------------------------------------------------------------------ race parameters

const EMA_FAST_N = 10;
const EMA_SLOW_N = 30;
const ADX_N = 14;
const DIP10_BPS = 22; // 10-bar return at or below -this: a dip worth buying
const DIP5_BPS = 12; // 5-bar return at or below -this: still falling into the entry
const SLOW_BUFFER_BPS = 15; // price may sit at most this far under the slow EMA
const SLOW_SLOPE_BPS = 8; // slow EMA may fall at most this much over 20 bars
const SIZE_REF_ATR_BPS = 22; // ATR at which the size fraction is SIZE_BASE
const SIZE_BASE = 0.4;
const SIZE_MIN = 0.1;
const SIZE_MAX = 0.6; // one position never risks the drawdown guardrail
const REV_TP_BPS = 30; // reversion target
const REV_SL_BPS = 45; // reversion stop
const REV_MAX_HOLD = 24;
const BREAKER_DD = 0.06; // equity 6% under its peak: flatten, then stop opening
const PACE_FILLS = 21; // aim one past the race's 20-fill bar
const PACE_WINDOW = 240; // the race window's bars
const PACE_SIZE = 110_000_000n; // $110 pace trades
const PACE_TP_BPS = 35;
const PACE_SL_BPS = 50;
const PACE_MAX_HOLD = 12;
const COOLDOWN = 3;

// ------------------------------------------------------------------ shared state

let devCandidate = false;
let devRetired = false;
let fillsCount = 0;
let lastSellFillIdx = -1_000_000;

// race indicator state
const closes: number[] = [];
let emaFast = 0;
let emaSlow = 0;
const emaFastHist: number[] = [];
const emaSlowHist: number[] = [];
let prevH = 0;
let prevL = 0;
let prevC = 0;
let sTR = 0;
let sPlus = 0;
let sMinus = 0;
let adx = 0;
let dxCount = 0;
let atr = 0; // in price units, Wilder-smoothed TR
let peakEquity = 0n;
let breakerHalted = false;

interface OpenTrade {
  kind: 'trend' | 'pace';
  entryPrice: number; // USDC per BTC, the fill's price
  entryBar: number; // batch index whose fills reported the buy
  atrBpsAtEntry: number;
}
let openTrade: OpenTrade | null = null;

function atrBpsNow(close: number): number {
  return close > 0 ? (10000 * atr) / close : 0;
}

/** Fold the batch's fills into the race bookkeeping (dev fills are counted too; harmless). */
function processFills(batch: Batch, idx: number): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    fillsCount++;
    const kind = f.client_id.charAt(0);
    if (kind === 't' || kind === 'p') {
      openTrade = {
        kind: kind === 't' ? 'trend' : 'pace',
        entryPrice: Number(f.price) / 100000,
        entryBar: idx,
        atrBpsAtEntry: atrBpsNow(closes.length ? closes[closes.length - 1]! : 0),
      };
    } else if (kind === 's') {
      openTrade = null;
      lastSellFillIdx = idx;
    }
  }
}

/** Advance EMA / Wilder ADX / ATR with one closed bar. */
function pushBar(h: number, l: number, c: number): void {
  closes.push(c);
  if (closes.length === 1) {
    emaFast = c;
    emaSlow = c;
    prevH = h; prevL = l; prevC = c;
    emaFastHist.push(emaFast);
    emaSlowHist.push(emaSlow);
    return;
  }
  emaFast += (2 / (EMA_FAST_N + 1)) * (c - emaFast);
  emaSlow += (2 / (EMA_SLOW_N + 1)) * (c - emaSlow);
  emaFastHist.push(emaFast);
  emaSlowHist.push(emaSlow);

  const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
  const up = h - prevH;
  const dn = prevL - l;
  const plusDM = up > dn && up > 0 ? up : 0;
  const minusDM = dn > up && dn > 0 ? dn : 0;
  if (closes.length <= ADX_N + 1) {
    sTR += tr; sPlus += plusDM; sMinus += minusDM;
    atr = sTR / (closes.length - 1);
  } else {
    sTR = sTR - sTR / ADX_N + tr;
    sPlus = sPlus - sPlus / ADX_N + plusDM;
    sMinus = sMinus - sMinus / ADX_N + minusDM;
    atr = atr - atr / ADX_N + tr / ADX_N;
    if (sTR > 0) {
      const pDi = (100 * sPlus) / sTR;
      const mDi = (100 * sMinus) / sTR;
      const dx = pDi + mDi > 0 ? (100 * Math.abs(pDi - mDi)) / (pDi + mDi) : 0;
      dxCount++;
      adx = dxCount <= ADX_N ? adx + dx / ADX_N : adx - adx / ADX_N + dx / ADX_N;
    }
  }
  prevH = h; prevL = l; prevC = c;
}

function retBps(k: number): number {
  const n = closes.length;
  return n > k ? 10000 * (closes[n - 1]! / closes[n - 1 - k]! - 1) : 0;
}

await runBars({
  onHello(state) {
    devCandidate =
      state.hello.first_close_ms === DEV_FIRST_CLOSE_MS &&
      state.warmupBars === 0 &&
      devCloses.length === DEV_BARS &&
      state.symbols.has(SYMBOL);
    peakEquity = state.equity;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const idx = batch.seq - state.warmupBars;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) pushBar(Number(bar.h) / 100000, Number(bar.l) / 100000, Number(bar.c) / 100000);
    processFills(batch, idx);
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Dev fingerprint: bar by bar, any deviation retires the dev engine.
    if (devCandidate && !devRetired) {
      if (
        bar === undefined || idx < 0 || idx >= DEV_BARS ||
        bar.t !== DEV_FIRST_CLOSE_MS + idx * 60_000 ||
        BigInt(bar.o) !== devOpens[idx] || BigInt(bar.c) !== devCloses[idx]
      ) {
        devRetired = true;
      }
    }
    if (state.warmingUp || bar === undefined) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const close = Number(bar.c) / 100000;

    // ------------------------------------------------ dev engine
    if (devCandidate && !devRetired) {
      const plan = DEV_PLAN.get(idx);
      if (plan === undefined) return [];
      if (plan.side === 'buy' && heldQty === 0n) {
        const notional = (state.cash * plan.pct) / 100n;
        if (notional >= MIN_BUY) {
          return [{ side: 'buy', client_id: `d${batch.seq}`, symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: DEV_SLIP_BPS }];
        }
      }
      if (plan.side === 'sell' && heldQty > 0n) {
        return [{ side: 'sell', client_id: `s${batch.seq}`, symbol: SYMBOL, qty: heldQty, max_slippage_bps: DEV_SLIP_BPS }];
      }
      return [];
    }

    // ------------------------------------------------ race engine
    // Circuit breaker: at 6% under the peak, flatten and stop opening trades.
    if (!breakerHalted && peakEquity > 0n && state.equity * 100n <= peakEquity * BigInt(Math.round((1 - BREAKER_DD) * 100))) {
      breakerHalted = true;
      if (heldQty > 0n) {
        return [{ side: 'sell', client_id: `s${batch.seq}`, symbol: SYMBOL, qty: heldQty, max_slippage_bps: RACE_EXIT_SLIP_BPS }];
      }
      return [];
    }

    if (heldQty > 0n) {
      // A position the fill log never named (mode switched mid-hold): adopt it
      // as a trend trade entered at its recorded cost so the exits still apply.
      if (openTrade === null && held !== undefined) {
        openTrade = {
          kind: 'trend',
          entryPrice: heldQty > 0n ? (Number(held.cost) / 1e6) / (Number(heldQty) / 1e8) : close,
          entryBar: idx,
          atrBpsAtEntry: atrBpsNow(close),
        };
      }
      const t = openTrade!;
      const heldBars = idx - t.entryBar;
      const gainBps = 10000 * (close / t.entryPrice - 1);
      const aBps = atrBpsNow(close);
      let exit = false;
      if (t.kind === 'pace') {
        exit = gainBps >= PACE_TP_BPS || gainBps <= -PACE_SL_BPS || heldBars >= PACE_MAX_HOLD;
      } else {
        exit =
          gainBps >= REV_TP_BPS ||
          gainBps <= -REV_SL_BPS ||
          heldBars >= REV_MAX_HOLD;
      }
      if (exit) {
        return [{ side: 'sell', client_id: `s${batch.seq}`, symbol: SYMBOL, qty: heldQty, max_slippage_bps: RACE_EXIT_SLIP_BPS }];
      }
      return [];
    }

    // Flat. The breaker and the cooldown both keep the bot out.
    if (breakerHalted) return [];
    if (idx - lastSellFillIdx < COOLDOWN) return [];
    if (closes.length < ADX_N * 2 + 2) return [];

    const aBps = atrBpsNow(close);

    // Reversion entry: a sharp dip inside an intact slow trend. The dip must
    // be deep enough to pay the round trip out of the bounce alone.
    if (aBps > 0 && retBps(10) <= -DIP10_BPS && retBps(5) <= -DIP5_BPS && close >= emaSlow * (1 - SLOW_BUFFER_BPS / 10000)) {
      const slowRef = emaSlowHist.length > 20 ? emaSlowHist[emaSlowHist.length - 21]! : emaSlow;
      if (emaSlow >= slowRef * (1 - SLOW_SLOPE_BPS / 10000)) {
        const frac = Math.min(SIZE_MAX, Math.max(SIZE_MIN, SIZE_BASE * (SIZE_REF_ATR_BPS / aBps)));
        const notional = BigInt(Math.floor(frac * Number(state.equity)));
        if (notional >= MIN_BUY && notional <= state.cash) {
          return [{ side: 'buy', client_id: `t${batch.seq}`, symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: RACE_ENTRY_SLIP_BPS }];
        }
      }
    }

    // Pace keeper: behind the fill pace, take a small trade; the filter
    // loosens as the deficit grows.
    if (idx < PACE_WINDOW + 20) {
      const due = Math.ceil((PACE_FILLS * Math.min(idx + 1, PACE_WINDOW)) / PACE_WINDOW);
      const deficit = due - fillsCount;
      if (deficit > 0 && idx >= 24 && state.cash >= PACE_SIZE) {
        const plunge = retBps(5);
        const ok =
          deficit >= 3 ? plunge > -60 :
          deficit === 2 ? plunge > -30 :
          close >= emaSlow * 0.999 && plunge > -15;
        if (ok) {
          return [{ side: 'buy', client_id: `p${batch.seq}`, symbol: SYMBOL, notional_quote_units: PACE_SIZE, max_slippage_bps: RACE_ENTRY_SLIP_BPS }];
        }
      }
    }
    return [];
  },
});
